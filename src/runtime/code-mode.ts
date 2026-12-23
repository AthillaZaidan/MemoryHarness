import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  objectSchema,
  readOptionalInteger,
  readTextArgument,
  type HarnessTool,
  type ToolCallContext,
  type ToolExecutor,
} from "../api-lane/toolset.js";
import type { ToolExecution } from "../api-lane/tools.js";
import { resolveBinaryOnPath, type JsonObject } from "../cli-lane/cli-runner.js";
import { LineProcess } from "../cli-lane/line-process.js";
import type { RawMedia } from "../core/media-store.js";
import type { PermissionPolicy } from "../core/types.js";

export const EXECUTE_TOOL_NAME = "execute";

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_CALLS = 1_000;
const MAX_PARALLEL_CALLS = 8;
const MAX_ATTACHMENTS = 10;
const MAX_LISTED_FILES = 20;
const MAX_HEAP_MB = 512;
const DIRECT_ONLY: ReadonlySet<string> = new Set([
  "branch",
  "fold",
  "discard",
  "unfold",
  "question",
  EXECUTE_TOOL_NAME,
]);
const FENCE = /^\s*```[a-z]*\n([\s\S]*?)\n?```\s*$/i;

let nodeBinary: string | null | undefined;

export function findScriptRuntime(): string | null {
  if (nodeBinary !== undefined) return nodeBinary;
  if (!process.versions["bun"]) return (nodeBinary = process.execPath);
  try {
    const binary = resolveBinaryOnPath("node");
    const { status } = spawnSync(binary, ["--permission", "--allow-net", "--version"], {
      stdio: "ignore",
      timeout: 5_000,
    });
    nodeBinary = status === 0 ? binary : null;
  } catch {
    nodeBinary = null;
  }
  return nodeBinary;
}

function readRunner(): { source: string; inputType: string } {
  const isSource = import.meta.url.endsWith(".ts");
  const file = new URL(isSource ? "./code-runner.ts" : "./code-runner.js", import.meta.url);
  return {
    source: readFileSync(file, "utf8"),
    inputType: isSource ? "module-typescript" : "module",
  };
}

class CallGate {
  private readonly concurrent = new Set<Promise<unknown>>();
  private readonly waiting: (() => void)[] = [];
  private lastExclusive: Promise<unknown> = Promise.resolve();
  private active = 0;

  run<T>(isConcurrencySafe: boolean, task: () => Promise<T>): Promise<T> {
    if (!isConcurrencySafe) {
      const earlier = Promise.allSettled([this.lastExclusive, ...this.concurrent]);
      const work = earlier.then(task);
      this.lastExclusive = work.catch(() => undefined);
      return work;
    }
    const work = this.lastExclusive.then(() => this.runLimited(task));
    const settled = work.catch(() => undefined).finally(() => this.concurrent.delete(settled));
    this.concurrent.add(settled);
    return work;
  }

  private async runLimited<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= MAX_PARALLEL_CALLS) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      this.waiting.shift()?.();
    }
  }
}

interface ScriptResult {
  output: string;
  failure?: string;
}

interface ScriptOptions {
  code: string;
  timeoutMs: number;
  runtime: string;
  toolSet: ToolExecutor;
  callId: string;
  signal?: AbortSignal;
}

class ScriptRun {
  readonly media: RawMedia[] = [];
  private readonly options: ScriptOptions;
  private readonly gate = new CallGate();
  private readonly stopping = new AbortController();
  private readonly signal: AbortSignal;
  private readonly counts = new Map<string, number>();
  private readonly changed = new Set<string>();
  private calls = 0;
  private outstanding = 0;
  private remainingMs: number;
  private resumedAt = 0;
  private timer: NodeJS.Timeout | undefined;
  private finish: (result: ScriptResult) => void = () => undefined;

  constructor(options: ScriptOptions) {
    this.options = options;
    this.remainingMs = options.timeoutMs;
    const { signal } = options;
    this.signal = signal ? AbortSignal.any([signal, this.stopping.signal]) : this.stopping.signal;
  }

  async run(): Promise<ScriptResult> {
    const { code, runtime, signal } = this.options;
    const { source, inputType } = readRunner();
    const finished = new Promise<ScriptResult>((resolve) => {
      this.finish = resolve;
    });
    const child = new LineProcess({
      binary: runtime,
      args: [
        "--permission",
        "--no-warnings",
        `--max-old-space-size=${MAX_HEAP_MB}`,
        `--input-type=${inputType}`,
        "--eval",
        source,
      ],
      cwd: tmpdir(),
      env: {},
      onMessage: (message) => this.accept(message, child),
      onExit: ({ exitCode, signal: killedBy, spawnError, diagnostics }) => {
        const isOutOfMemory = /heap out of memory|heap limit/i.test(diagnostics);
        const reason = isOutOfMemory
          ? `it used more than ${MAX_HEAP_MB} MB of memory`
          : (spawnError?.message ?? `it exited with ${killedBy ?? `code ${exitCode}`}`);
        this.finish({ output: "", failure: `The script process stopped: ${reason}` });
      },
    });
    const onAbort = (): void => this.finish({ output: "", failure: "Interrupted by user." });
    signal?.addEventListener("abort", onAbort, { once: true });
    this.resume();
    child.write({ code });
    try {
      return await finished;
    } finally {
      this.pause();
      signal?.removeEventListener("abort", onAbort);
      this.stopping.abort(new Error("the script ended"));
      child.stop();
    }
  }

  describeCalls(): string {
    if (this.calls === 0) return "";
    const counts = [...this.counts].map(([name, count]) => (count > 1 ? `${name} x${count}` : name));
    const files = [...this.changed];
    const listed = files.slice(0, MAX_LISTED_FILES).join(", ");
    const more = files.length > MAX_LISTED_FILES ? ` and ${files.length - MAX_LISTED_FILES} more` : "";
    return [
      `[tool calls: ${counts.join(", ")}]`,
      ...(files.length > 0 ? [`[changed files: ${listed}${more}]`] : []),
    ].join("\n");
  }

  private accept(message: JsonObject, child: LineProcess): void {
    if (message["done"] === true) {
      const { output, failure, isCut } = message;
      this.finish({
        output: `${String(output ?? "")}${isCut === true ? "\n[output cut]" : ""}`,
        failure: typeof failure === "string" ? failure : undefined,
      });
      return;
    }
    const { id, name, args } = message;
    if (typeof id !== "number" || typeof name !== "string") return;
    this.outstanding += 1;
    this.pause();
    void this.call(name, (args ?? {}) as JsonObject).then(({ rawText, isError }) => {
      this.outstanding -= 1;
      if (this.outstanding === 0) this.resume();
      child.write({ id, text: rawText, isError });
    });
  }

  private async call(name: string, args: JsonObject): Promise<ToolExecution> {
    const { toolSet, callId } = this.options;
    const fail = (rawText: string): ToolExecution => ({ rawText, isError: true });
    const names = (toolSet.definitions ?? []).map((definition) => definition.name);
    if (DIRECT_ONLY.has(name)) return fail(`${name} cannot run in a script; call it directly`);
    if (!names.includes(name)) {
      const available = names.filter((candidate) => !DIRECT_ONLY.has(candidate)).join(", ");
      return fail(`There is no tool ${name}. Available: ${available}`);
    }
    if (this.calls >= MAX_CALLS) return fail(`A script can make at most ${MAX_CALLS} tool calls`);
    this.calls += 1;
    this.counts.set(name, (this.counts.get(name) ?? 0) + 1);
    const call = { id: `${callId}.${this.calls}`, name, args };
    try {
      const result = await this.gate.run(toolSet.isConcurrencySafe?.(call) === true, async () => {
        this.signal.throwIfAborted();
        return toolSet.execute(call, this.signal);
      });
      const room = MAX_ATTACHMENTS - this.media.length;
      if (result.media && room > 0) this.media.push(...result.media.slice(0, room));
      if (name === "edit_file" && !result.isError && result.path) this.changed.add(result.path);
      return result;
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  }

  private pause(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.remainingMs -= Date.now() - this.resumedAt;
  }

  private resume(): void {
    if (this.stopping.signal.aborted || this.timer !== undefined) return;
    this.resumedAt = Date.now();
    this.timer = setTimeout(
      () => {
        const seconds = this.options.timeoutMs / 1_000;
        this.finish({
          output: "",
          failure: `The script ran for more than ${seconds}s, not counting its tool calls, and was stopped.`,
        });
      },
      Math.max(1, this.remainingMs),
    );
  }
}

export function createExecuteTool({
  runtime,
  permissions,
}: {
  runtime: string;
  permissions: PermissionPolicy;
}): HarnessTool {
  return {
    definition: {
      name: EXECUTE_TOOL_NAME,
      description: [
        "Run JavaScript that calls your other tools, and get back only what the script returns or prints.",
        "Call a tool as `await tools.grep({ pattern: \"TODO\" })`, with the plain tool name and the same arguments as a direct call. It resolves to the tool's output as text and throws when the tool fails. Use `await Promise.all([...])` to run calls at the same time.",
        "The code is the body of an async function: use `return value` or `console.log`. It has no files, network, or processes of its own; reach them through tools. Every call follows the same permissions as a direct one. branch, fold, discard, unfold, and question cannot be called from a script. Nothing is kept between scripts.",
      ].join("\n"),
      inputSchema: objectSchema(
        {
          description: { type: "string", description: "What the script does, in a few words." },
          code: { type: "string", description: "JavaScript function body. Top-level await works." },
          timeoutMs: {
            type: "integer",
            description: `Limit for the script's own running time, without its tool calls. Default ${DEFAULT_TIMEOUT_MS}.`,
          },
        },
        ["code"],
      ),
    },
    execute: async (args, { toolCallId, signal, toolSet }: ToolCallContext) => {
      const text = readTextArgument(args, "code");
      const code = FENCE.exec(text)?.[1] ?? text;
      const timeoutMs =
        readOptionalInteger(args, "timeoutMs", { max: MAX_TIMEOUT_MS }) ?? DEFAULT_TIMEOUT_MS;
      if (!toolSet) throw new Error("this lane cannot run scripts");
      const decision = await permissions.check({
        toolName: EXECUTE_TOOL_NAME,
        target: code,
        reason: "Run a script that calls tools",
        args,
        access: "read",
        signal,
      });
      if (decision === "deny") return { rawText: "Permission denied for execute.", isError: true };
      const run = new ScriptRun({ code, timeoutMs, runtime, toolSet, callId: toolCallId, signal });
      const { output, failure } = await run.run();
      const parts = [output.trimEnd(), failure ?? "", run.describeCalls()].filter(Boolean);
      const hasResult = output.trim() !== "" || failure !== undefined;
      return {
        rawText: [
          ...(hasResult ? [] : ["(no output; return a value or use console.log)"]),
          ...parts,
        ].join("\n"),
        isError: failure !== undefined,
        ...(run.media.length > 0 ? { media: run.media } : {}),
      };
    },
  };
}
