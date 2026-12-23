import { afterEach, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { CacheSimAdapter, type ScriptedResponderResult } from "../../src/api-lane/adapters/cache-sim.js";
import { createWiredApiLane } from "../../src/api-lane/factory.js";
import { runRepl, type CreateLaneRequest, type RunReplOptions } from "../../src/cli/repl.js";
import { stripAnsi } from "../../src/cli/ui/width.js";
import type { AdapterRequest, ProviderAdapter } from "../../src/core/types.js";

export type Reply = string | { name: string; args: Record<string, unknown> };
type Script = (input: string) => Reply | Promise<Reply>;

interface ScriptedRepl {
  scripts: Record<string, Script>;
  seen: Record<string, string[]>;
  written: string;
  thoughts?: { text: string; ms: number };
}

export const scriptedRoot = (): string => root;

export const repl: ScriptedRepl = { scripts: {}, seen: {}, written: "" };

let base: string;
let root: string;
let input: PassThrough;
let done: Promise<number> | undefined;
let savedTerm: string | undefined;

export function gate(): { opened: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => void (open = resolve));
  return { opened, open };
}

class ThinkingAdapter extends CacheSimAdapter {
  override async send(...[request, signal, onDelta]: Parameters<ProviderAdapter["send"]>) {
    if (repl.thoughts) {
      onDelta?.({ type: "thinking", text: repl.thoughts.text });
      await Bun.sleep(repl.thoughts.ms);
    }
    return super.send(request, signal);
  }
}

function createLane(request: CreateLaneRequest) {
  const id = /\.(ag_\d+)$/.exec(request.store.sessionId)?.[1] ?? "main";
  let calls = 0;
  return createWiredApiLane({
    ...request,
    projectRoot: root,
    adapter: new ThinkingAdapter({
      responder: async ({ nodes }: AdapterRequest): Promise<ScriptedResponderResult> => {
        const { text, toolResults = [] } = nodes.at(-1)!.irView;
        const heard = [text, ...toolResults.map(({ content }) => content)].filter(Boolean).join("\n");
        (repl.seen[id] ??= []).push(heard);
        const reply = (await repl.scripts[id]?.(heard)) ?? "ok";
        if (typeof reply === "string") return { stopReason: "end_turn", text: reply };
        calls += 1;
        return { stopReason: "tool_use", text: "", toolCalls: [{ id: `${id}_${calls}`, ...reply }] };
      },
    }),
  }).lane;
}

export const shown = (from = 0): string => stripAnsi(repl.written.slice(from));

export async function waitFor(needle: string | RegExp | (() => boolean), from = 0): Promise<void> {
  const isMet =
    typeof needle === "function"
      ? needle
      : () => (typeof needle === "string" ? shown(from).includes(needle) : needle.test(shown(from)));
  while (!isMet()) await Bun.sleep(10);
}

export async function start(options: Partial<RunReplOptions> = {}, prompt = "sonnet 5.6 yolo ❯ "): Promise<void> {
  input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => undefined });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 30 });
  output.on("data", (chunk) => (repl.written += String(chunk)));
  done = runRepl(
    { projectRoot: root, homeDir: base, permissionMode: "yolo", createLane, ...options },
    { input, output } as never,
  );
  send("\x01");
  await waitFor(prompt);
}

export const send = (keys: string): void => void input.write(keys);

export function useScriptedRepl(): void {
  beforeEach(() => {
    savedTerm = process.env["TERM"];
    process.env["TERM"] = "xterm-256color";
    base = mkdtempSync(path.join(tmpdir(), "mh-background-"));
    root = path.join(base, "repo");
    mkdirSync(root);
    Object.assign(repl, { scripts: {}, seen: {}, written: "", thoughts: undefined });
  });

  afterEach(async () => {
    if (done) {
      process.emit("SIGTERM", "SIGTERM");
      await done;
      done = undefined;
    }
    if (savedTerm === undefined) delete process.env["TERM"];
    else process.env["TERM"] = savedTerm;
    rmSync(base, { recursive: true, force: true });
  });
}
