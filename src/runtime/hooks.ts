import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import type { ToolExecution } from "../api-lane/tools.js";
import type { ToolHooks } from "../api-lane/toolset.js";
import { matchesWildcard } from "../core/permission-rules.js";
import { registerChildProcess, unregisterChildProcess } from "../core/process-registry.js";
import type { ProjectTrust } from "../core/project-trust.js";
import { createUnattendedShellEnv } from "../core/shell-env.js";

export const HOOK_EVENTS = [
  "afterEdit",
  "beforeTool",
  "afterTool",
  "onTurnEnd",
  "onPermissionNeeded",
  "onAgentDone",
] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];
export type LifecycleHookEvent = "onTurnEnd" | "onPermissionNeeded" | "onAgentDone";
export type HookScope = "user" | "workspace";
export type HookStatus = "ready" | "untrusted";

export const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
export const MAX_HOOK_TIMEOUT_MS = 60_000;
export const MAX_HOOK_OUTPUT_BYTES = 2 * 1024;
const MAX_CAPTURE_BYTES = 64 * 1024;
const KILL_GRACE_MS = 200;

const HOOK_EVENT_SET: ReadonlySet<string> = new Set(HOOK_EVENTS);
const RULE_KEYS: ReadonlySet<string> = new Set(["command", "match", "tool", "timeoutMs"]);
const MH_ENV_KEYS = [
  "MH_EVENT",
  "MH_WORKSPACE",
  "MH_TOOL",
  "MH_PATH",
  "MH_AGENT_ID",
  "MH_STATUS",
] as const;

export interface HookRuleConfig {
  command: string;
  match?: string;
  tool?: string;
  timeoutMs?: number;
}

export type HookEventConfig = string | readonly (string | HookRuleConfig)[];
export type HooksConfig = Partial<Record<HookEvent, HookEventConfig>>;

export interface HookDefinition {
  readonly event: HookEvent;
  readonly command: string;
  readonly match?: string;
  readonly tool?: string;
  readonly timeoutMs: number;
  readonly scope: HookScope;
  readonly source: string;
}

export interface ParsedHooks {
  readonly hooks: readonly HookDefinition[];
  readonly warnings: readonly string[];
  readonly hasErrors: boolean;
  readonly fingerprint?: string;
}

export interface HookView extends HookDefinition {
  readonly status: HookStatus;
}

export interface HookEventContext {
  readonly tool?: string;
  readonly path?: string;
  readonly agentId?: string;
  readonly status?: string;
  readonly signal?: AbortSignal;
}

export interface ShellHookOutput {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
}

export interface HookRunResult extends ShellHookOutput {
  readonly hook: HookDefinition;
  readonly feedback?: string;
  readonly blockReason?: string;
}

export interface HookRunnerOptions {
  workspace: string;
  trust: ProjectTrust;
  userHooks?: readonly HookDefinition[];
  workspaceHooks?: readonly HookDefinition[];
  workspaceFingerprint?: string;
  env?: NodeJS.ProcessEnv;
  onLog?: (message: string) => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isValidTimeout(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_HOOK_TIMEOUT_MS
  );
}

function isValidRuleObject(value: unknown): value is HookRuleConfig {
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (!RULE_KEYS.has(key)) return false;
  }
  const { command, match, tool, timeoutMs } = value;
  return (
    isNonEmptyString(command) &&
    (match === undefined || isNonEmptyString(match)) &&
    (tool === undefined || isNonEmptyString(tool)) &&
    (timeoutMs === undefined || isValidTimeout(timeoutMs))
  );
}

export function isHooksConfig(value: unknown): value is HooksConfig {
  if (!isPlainObject(value)) return false;
  for (const [event, entry] of Object.entries(value)) {
    if (!HOOK_EVENT_SET.has(event)) return false;
    if (isNonEmptyString(entry)) continue;
    if (!Array.isArray(entry)) return false;
    for (const item of entry) {
      if (!isNonEmptyString(item) && !isValidRuleObject(item)) return false;
    }
  }
  return true;
}

export function computeHooksFingerprint(hooks: readonly HookDefinition[]): string {
  const canonical = hooks.map(({ event, command, match, tool, timeoutMs }) => [
    event,
    command,
    match ?? null,
    tool ?? null,
    timeoutMs,
  ]);
  return createHash("sha256")
    .update(JSON.stringify(["memoryharness-hooks-v1", canonical]))
    .digest("hex");
}

function normalizeRule(
  event: HookEvent,
  entry: unknown,
  scope: HookScope,
  source: string,
): HookDefinition | string {
  if (isNonEmptyString(entry)) {
    return {
      event,
      command: entry,
      timeoutMs: DEFAULT_HOOK_TIMEOUT_MS,
      scope,
      source,
    };
  }
  if (!isPlainObject(entry)) {
    return "expected a command string or hook object";
  }
  for (const key of Object.keys(entry)) {
    if (!RULE_KEYS.has(key)) return `unknown key "${key}"`;
  }
  const { command, match, tool, timeoutMs } = entry;
  if (!isNonEmptyString(command)) return "command must be a non-empty string";
  if (match !== undefined && !isNonEmptyString(match)) return "match must be a non-empty string";
  if (tool !== undefined && !isNonEmptyString(tool)) return "tool must be a non-empty string";
  if (timeoutMs !== undefined && !isValidTimeout(timeoutMs)) {
    return `timeoutMs must be an integer from 1 to ${MAX_HOOK_TIMEOUT_MS}`;
  }
  return {
    event,
    command,
    ...(match !== undefined ? { match } : {}),
    ...(tool !== undefined ? { tool } : {}),
    timeoutMs: timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
    scope,
    source,
  };
}

export function parseHooksConfig(
  value: unknown,
  { scope, source }: { scope: HookScope; source: string },
): ParsedHooks {
  if (value === undefined) return { hooks: [], warnings: [], hasErrors: false };
  if (!isPlainObject(value)) {
    return {
      hooks: [],
      warnings: [`${source}: hooks must be an object`],
      hasErrors: true,
    };
  }
  const hooks: HookDefinition[] = [];
  const warnings: string[] = [];
  let hasErrors = false;
  for (const [key, entry] of Object.entries(value)) {
    if (!HOOK_EVENT_SET.has(key)) {
      warnings.push(`${source}: ignored unknown hook event "${key.slice(0, 40)}"`);
      hasErrors = true;
      continue;
    }
    const event = key as HookEvent;
    const list = isNonEmptyString(entry) ? [entry] : Array.isArray(entry) ? entry : undefined;
    if (!list) {
      warnings.push(`${source}: ignored hook "${event}"; expected a command string or array`);
      hasErrors = true;
      continue;
    }
    for (const item of list) {
      const normalized = normalizeRule(event, item, scope, source);
      if (typeof normalized === "string") {
        warnings.push(`${source}: ignored invalid "${event}" hook (${normalized})`);
        hasErrors = true;
      } else {
        hooks.push(normalized);
      }
    }
  }
  const fingerprint =
    scope === "workspace" && hooks.length > 0 ? computeHooksFingerprint(hooks) : undefined;
  return { hooks, warnings, hasErrors, fingerprint };
}

function compilePathGlob(pattern: string): RegExp {
  const normalized = pattern.replaceAll("\\", "/").replace(/^\.\//, "");
  let source = "";
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          source += "(?:.*/)?";
          i += 2;
        } else {
          source += ".*";
          i += 1;
        }
      } else {
        source += "[^/]*";
      }
    } else if (ch === "?") {
      source += "[^/]";
    } else {
      source += ch.replace(/[.+^${}()|[\]\\]/, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

const globCache = new Map<string, RegExp>();

export function matchesPathGlob(pattern: string, filePath: string): boolean {
  const normalizedPattern = pattern.replaceAll("\\", "/").replace(/^\.\//, "");
  const normalizedPath = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  const target = normalizedPattern.includes("/")
    ? normalizedPath
    : path.posix.basename(normalizedPath);
  let regex = globCache.get(normalizedPattern);
  if (!regex) {
    regex = compilePathGlob(normalizedPattern);
    globCache.set(normalizedPattern, regex);
  }
  return regex.test(target);
}

function matchesHook(hook: HookDefinition, context: HookEventContext): boolean {
  if (hook.tool !== undefined) {
    if (!context.tool || !matchesWildcard(hook.tool, context.tool)) return false;
  }
  if (hook.match !== undefined) {
    if (!context.path || !matchesPathGlob(hook.match, context.path)) return false;
  }
  return true;
}

export function capUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const marker = "... [truncated]";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const budget = Math.max(0, maxBytes - markerBytes);
  if (budget === 0) return Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > budget) break;
    bytes += chBytes;
    end += ch.length;
  }
  return `${text.slice(0, end)}${marker}`;
}

export function buildHookEnv(
  baseEnv: NodeJS.ProcessEnv,
  {
    event,
    workspace,
    tool,
    path: relPath,
    agentId,
    status,
  }: HookEventContext & { event: HookEvent; workspace: string },
): NodeJS.ProcessEnv {
  const clean = createUnattendedShellEnv(baseEnv);
  for (const key of MH_ENV_KEYS) delete clean[key];
  clean["MH_EVENT"] = event;
  clean["MH_WORKSPACE"] = workspace;
  if (tool !== undefined) clean["MH_TOOL"] = tool;
  if (relPath !== undefined) clean["MH_PATH"] = relPath;
  if (agentId !== undefined) clean["MH_AGENT_ID"] = agentId;
  if (status !== undefined) clean["MH_STATUS"] = status;
  return clean;
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, signal);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EPERM") return;
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

export async function runShellHookCommand(
  hook: HookDefinition,
  workspace: string,
  context: HookEventContext = {},
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<ShellHookOutput> {
  const env = buildHookEnv(baseEnv, { ...context, event: hook.event, workspace });
  const timeoutMs = Math.min(Math.max(1, hook.timeoutMs || DEFAULT_HOOK_TIMEOUT_MS), MAX_HOOK_TIMEOUT_MS);

  if (context.signal?.aborted) {
    return { exitCode: null, timedOut: false, aborted: true, stdout: "", stderr: "" };
  }

  return new Promise<ShellHookOutput>((resolve) => {
    let stdoutChunks: Buffer[] = [];
    let stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const child = spawn(hook.command, {
      cwd: workspace,
      env,
      shell: true,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pid = child.pid;
    registerChildProcess(pid);

    const stopChild = (): void => {
      killProcessGroup(pid, "SIGTERM");
      killTimer ??= setTimeout(() => killProcessGroup(pid, "SIGKILL"), KILL_GRACE_MS);
      killTimer.unref?.();
    };

    const finish = (exitCode: number | null, error?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      context.signal?.removeEventListener("abort", onAbort);
      unregisterChildProcess(pid);
      resolve({
        exitCode,
        timedOut,
        aborted,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        ...(error !== undefined ? { error } : {}),
      });
    };

    const onAbort = (): void => {
      aborted = true;
      stopChild();
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      stopChild();
    }, timeoutMs);
    timeoutTimer.unref?.();

    context.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      const remaining = MAX_CAPTURE_BYTES - stdoutBytes;
      if (remaining <= 0) return;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const remaining = MAX_CAPTURE_BYTES - stderrBytes;
      if (remaining <= 0) return;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    child.on("error", (error) => {
      finish(null, error.message);
    });
    child.on("close", (code) => {
      finish(code);
    });
  });
}

function parseBlockJson(stdout: string): string | undefined {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (isPlainObject(parsed) && typeof parsed["block"] === "string") {
      return parsed["block"].trim() || "Blocked by hook";
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function combineFeedback(stdout: string, stderr: string): string | undefined {
  const out = stdout.trim();
  const err = stderr.trim();
  const combined = out && err ? `${out}\n${err}` : out || err;
  if (!combined) return undefined;
  return capUtf8Bytes(combined, MAX_HOOK_OUTPUT_BYTES);
}

function normalizeEditPath(workspace: string, args: Record<string, unknown>): string | undefined {
  const raw = args["path"];
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  if (!path.isAbsolute(raw)) return raw.replaceAll("\\", "/").replace(/^\.\//, "");
  const relative = path.relative(workspace, raw);
  if (!relative.startsWith("..") && !path.isAbsolute(relative)) {
    return relative.replaceAll("\\", "/");
  }
  return raw;
}

function describeFailure(hook: HookDefinition, output: ShellHookOutput): string {
  if (output.timedOut) return `Hook ${hook.event} timed out after ${hook.timeoutMs}ms: ${hook.command}`;
  if (output.aborted) return `Hook ${hook.event} aborted: ${hook.command}`;
  if (output.error) return `Hook ${hook.event} failed (${output.error}): ${hook.command}`;
  const detail = combineFeedback(output.stderr, output.stdout);
  const code = output.exitCode === null ? "signal" : `exit ${output.exitCode}`;
  return `Hook ${hook.event} failed (${code}): ${detail ? detail.split("\n", 1)[0] : hook.command}`;
}

export class HookRunner {
  onLog: (message: string) => void;
  private readonly workspace: string;
  private readonly trustStore: ProjectTrust;
  private readonly userHooks: readonly HookDefinition[];
  private readonly workspaceHooks: readonly HookDefinition[];
  private readonly workspaceFingerprint: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly messages: string[] = [];
  private readonly pending = new Set<Promise<unknown>>();

  constructor(options: HookRunnerOptions) {
    this.workspace = options.workspace;
    this.trustStore = options.trust;
    this.userHooks = options.userHooks ?? [];
    this.workspaceHooks = options.workspaceHooks ?? [];
    this.workspaceFingerprint =
      options.workspaceFingerprint ??
      (this.workspaceHooks.length > 0 ? computeHooksFingerprint(this.workspaceHooks) : undefined);
    this.env = options.env ?? process.env;
    this.onLog = options.onLog ?? ((message) => void this.messages.push(message));
  }

  private get isWorkspaceTrusted(): boolean {
    if (this.workspaceHooks.length === 0) return true;
    return this.workspaceFingerprint !== undefined && this.trustStore.has(this.workspaceFingerprint);
  }

  get hasUntrusted(): boolean {
    return this.workspaceHooks.length > 0 && !this.isWorkspaceTrusted;
  }

  takeMessages(): string[] {
    return this.messages.splice(0);
  }

  list(): HookView[] {
    const workspaceStatus: HookStatus = this.isWorkspaceTrusted ? "ready" : "untrusted";
    return [
      ...this.userHooks.map((hook) => ({ ...hook, status: "ready" as const })),
      ...this.workspaceHooks.map((hook) => ({ ...hook, status: workspaceStatus })),
    ];
  }

  trust(): HookView[] {
    if (!this.hasUntrusted || !this.workspaceFingerprint) return [];
    this.trustStore.add([this.workspaceFingerprint]);
    return this.workspaceHooks.map((hook) => ({ ...hook, status: "ready" as const }));
  }

  private activeHooksFor(event: HookEvent, context: HookEventContext): HookDefinition[] {
    const all = this.isWorkspaceTrusted
      ? [...this.userHooks, ...this.workspaceHooks]
      : [...this.userHooks];
    return all.filter((hook) => hook.event === event && matchesHook(hook, context));
  }

  async runEvent(
    event: HookEvent,
    context: HookEventContext = {},
  ): Promise<HookRunResult[]> {
    const hooks = this.activeHooksFor(event, context);
    const results: HookRunResult[] = [];
    for (const hook of hooks) {
      let output: ShellHookOutput;
      try {
        output = await runShellHookCommand(hook, this.workspace, context, this.env);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        output = { exitCode: null, timedOut: false, aborted: false, stdout: "", stderr: "", error: message };
      }
      const jsonBlock = event === "beforeTool" ? parseBlockJson(output.stdout) : undefined;
      const isExitBlock = event === "beforeTool" && output.exitCode === 2;
      const blockReason =
        jsonBlock ??
        (isExitBlock
          ? combineFeedback(output.stdout, output.stderr) ?? `Blocked by ${event} hook`
          : undefined);
      const feedback = blockReason ? undefined : combineFeedback(output.stdout, output.stderr);
      const failed =
        !blockReason && (output.timedOut || output.error !== undefined || (output.exitCode !== null && output.exitCode !== 0));
      if (failed) {
        this.onLog(describeFailure(hook, output));
      }
      results.push({
        hook,
        ...output,
        ...(feedback !== undefined ? { feedback } : {}),
        ...(blockReason !== undefined ? { blockReason } : {}),
      });
    }
    return results;
  }

  emitEvent(event: LifecycleHookEvent, context: HookEventContext = {}): void {
    const work = this.runEvent(event, context).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      this.onLog(`Hook ${event} failed: ${message}`);
    });
    this.pending.add(work);
    void work.finally(() => this.pending.delete(work));
  }

  async drain(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
  }

  hooksFor(agentId: string): ToolHooks {
    return {
      before: async ({ name, args }, signal) => {
        const relPath = name === "edit_file" ? normalizeEditPath(this.workspace, args) : undefined;
        const results = await this.runEvent("beforeTool", {
          tool: name,
          path: relPath,
          agentId,
          signal,
        });
        const blocked = results.find((result) => result.blockReason !== undefined);
        if (blocked) {
          return { block: `Blocked ${name}: ${blocked.blockReason}` };
        }
        return { args };
      },
      after: async ({ name, args }, execution: ToolExecution, signal) => {
        const relPath = name === "edit_file" ? normalizeEditPath(this.workspace, args) : undefined;
        const baseContext: HookEventContext = {
          tool: name,
          path: relPath,
          agentId,
          status: execution.isError ? "error" : "ok",
          signal,
        };
        const notes: string[] = [];
        const collect = (results: readonly HookRunResult[], event: HookEvent): void => {
          for (const result of results) {
            if (result.timedOut) {
              notes.push(`[Hook ${event} timed out after ${result.hook.timeoutMs}ms]`);
            } else if (result.error) {
              notes.push(`[Hook ${event} error: ${capUtf8Bytes(result.error, MAX_HOOK_OUTPUT_BYTES)}]`);
            } else if (result.feedback) {
              const label =
                result.exitCode !== null && result.exitCode !== 0
                  ? `Hook ${event} (exit ${result.exitCode})`
                  : `Hook ${event}`;
              notes.push(`[${label}]\n${result.feedback}`);
            } else if (result.exitCode !== null && result.exitCode !== 0) {
              notes.push(`[Hook ${event} exited with code ${result.exitCode}]`);
            }
          }
        };
        const afterToolResults = await this.runEvent("afterTool", baseContext);
        collect(afterToolResults, "afterTool");
        if (name === "edit_file" && !execution.isError && relPath) {
          const afterEditResults = await this.runEvent("afterEdit", baseContext);
          collect(afterEditResults, "afterEdit");
        }
        if (notes.length === 0) return execution;
        const combined = capUtf8Bytes(notes.join("\n"), MAX_HOOK_OUTPUT_BYTES);
        return {
          ...execution,
          rawText: execution.rawText ? `${execution.rawText.trimEnd()}\n\n${combined}` : combined,
        };
      },
    };
  }
}

export function composeToolHooks(...layers: (ToolHooks | undefined)[]): ToolHooks | undefined {
  const active = layers.filter((layer): layer is ToolHooks => layer !== undefined);
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  return {
    before: async (call, signal) => {
      let current = call.args;
      for (const layer of active) {
        const result = await layer.before({ ...call, args: current }, signal);
        if ("block" in result) return result;
        current = result.args;
      }
      return { args: current };
    },
    after: async (call, execution, signal) => {
      let current = execution;
      for (const layer of active) {
        current = await layer.after(call, current, signal);
      }
      return current;
    },
  };
}
