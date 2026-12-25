import { spawn } from "node:child_process";
import { accessSync, constants, mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { sha256Hex } from "../core/artifact-store.js";
import { CapsuleCompiler } from "../core/capsule.js";
import {
  defaultContextBudgetTokens,
  FALLBACK_CONTEXT_BUDGET_TOKENS,
} from "../core/context-window.js";
import { WorkspaceSnapshotService } from "../core/snapshot.js";
import { registerChildProcess, unregisterChildProcess } from "../core/process-registry.js";
import { truncateText } from "../core/summarizer.js";
import { TelemetryTracker } from "../core/telemetry.js";
import {
  systemClock,
  type ArtifactStore,
  type Clock,
  type Lane,
  type LaneCreateRecord,
  type LaneEvent,
  type LaneTurnInput,
  type NormalizedUsage,
  type PermissionMode,
  type PricingTable,
  type SessionStore,
  type ToolCall,
  type TurnEventRecord,
  type UsageRecord,
  type Warmth,
} from "../core/types.js";

export const DEFAULT_CLI_TTL_MS = 3_600_000;
export const SHORT_CLI_TTL_MS = 300_000;
const STDERR_TAIL_CHARS = 2_000;
const MAX_INLINE_RESULT_BYTES = 16 * 1024;
const SPILLED_PREVIEW_CHARS = 2_000;
const EXIT_DRAIN_MS = 1_000;
const KILL_GRACE_MS = 2_000;
const MAX_PENDING_LINES = 1_024;
const MAX_PENDING_CHARS = 8 * 1024 * 1024;
const DEFAULT_AUTH_SILENCE_MS = 20_000;
const AUTH_REQUIRED_RE = /Authentication required/i;
const DEAD_RESUME_RE =
  /resume_target_not_found|no conversation found with session id|conversation \S+ not found/i;
const DEAD_RESUME_CODE = "cli_resume_target_missing";

export type JsonObject = Record<string, unknown>;

export interface CliSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdio: ["pipe", "pipe", "pipe"];
  detached: boolean;
}

export interface CliChildProcess {
  readonly pid?: number;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(
    event: "exit" | "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
}

export type SpawnImpl = (
  command: string,
  args: string[],
  options: CliSpawnOptions,
) => CliChildProcess;

export const nodeSpawn: SpawnImpl = (command, args, options) => spawn(command, args, options);

export class CliBinaryNotFoundError extends Error {
  readonly code = "cli_not_found";

  constructor(name: string, overridePath?: string) {
    super(
      overridePath === undefined
        ? `Could not find an executable "${name}" on PATH. Install it or configure its binary path.`
        : `Configured ${name} binary is not an executable file: ${overridePath}`,
    );
    this.name = "CliBinaryNotFoundError";
  }
}

function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function resolveBinaryOnPath(name: string, overridePath?: string): string {
  if (overridePath !== undefined) {
    const resolved = path.resolve(overridePath);
    if (!isExecutableFile(resolved)) throw new CliBinaryNotFoundError(name, overridePath);
    return resolved;
  }
  for (const directory of (process.env["PATH"] ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  throw new CliBinaryNotFoundError(name);
}

export function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseNdjsonLine(line: string): JsonObject | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isJsonObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function readText(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function readCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export interface ArtifactIntegrityIssue {
  ref: string;
  reason: "unknown_ref" | "unreadable" | "sha256_mismatch";
}

interface HashedFile {
  fileState: string;
  sha256: string;
}

export type ArtifactHashCache = Map<string, HashedFile>;

function describeFileState(filePath: string): string {
  const { size, mtimeMs, ctimeMs, ino } = statSync(filePath);
  return [size, mtimeMs, ctimeMs, ino].join(":");
}

function hashArtifact(ref: string, filePath: string, cache: ArtifactHashCache): string {
  const fileState = describeFileState(filePath);
  const cached = cache.get(ref);
  if (cached?.fileState === fileState) return cached.sha256;
  const sha256 = sha256Hex(readFileSync(filePath));
  cache.set(ref, { fileState, sha256 });
  return sha256;
}

export function verifyArtifactIntegrity(
  artifacts: ArtifactStore,
  refs: readonly string[] = artifacts.list().map((entry) => entry.ref),
  cache: ArtifactHashCache = new Map(),
): ArtifactIntegrityIssue[] {
  const issues: ArtifactIntegrityIssue[] = [];
  for (const ref of new Set(refs)) {
    const entry = artifacts.get(ref);
    if (!entry) {
      issues.push({ ref, reason: "unknown_ref" });
      continue;
    }
    try {
      const actual = hashArtifact(ref, artifacts.resolveSafePath(ref), cache);
      if (actual !== entry.sha256) issues.push({ ref, reason: "sha256_mismatch" });
    } catch {
      cache.delete(ref);
      issues.push({ ref, reason: "unreadable" });
    }
  }
  return issues;
}

export class LineScanner {
  private partial: string[] = [];

  push(chunk: string): string[] {
    const lines: string[] = [];
    let start = 0;
    for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
      this.partial.push(chunk.slice(start, end));
      lines.push(this.flush());
      start = end + 1;
    }
    if (start < chunk.length) this.partial.push(chunk.slice(start));
    return lines;
  }

  flush(): string {
    const line = this.partial.join("");
    this.partial = [];
    return line;
  }
}

export interface CliProcessOptions {
  binary: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdinText: string;
  signal?: AbortSignal;
  spawnImpl?: SpawnImpl;
  authSilenceMs?: number;
}

export interface CliProcessOutcome {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stderrTail: string;
  ignoredLines: number;
  spawnError?: Error;
  authRequired?: boolean;
}

export async function* streamCliProcess(
  options: CliProcessOptions,
): AsyncGenerator<JsonObject, CliProcessOutcome, undefined> {
  const child = (options.spawnImpl ?? nodeSpawn)(options.binary, options.args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  registerChildProcess(child.pid);
  const scanner = new LineScanner();
  const lines: string[] = [];
  let pendingChars = 0;
  let paused = false;
  let abandoned = false;
  let stderrTail = "";
  let ignoredLines = 0;
  let jsonLines = 0;
  let authMentioned = false;
  let authStalled = false;
  let authTimer: NodeJS.Timeout | undefined;
  let ended: Pick<CliProcessOutcome, "exitCode" | "signal" | "spawnError"> | undefined;
  let exited: typeof ended;
  let wake = (): void => {};
  let drainTimer: NodeJS.Timeout | undefined;

  const end = (outcome: NonNullable<typeof ended>): void => {
    clearTimeout(drainTimer);
    clearTimeout(authTimer);
    if (ended) return;
    ended = outcome;
    unregisterChildProcess(child.pid);
    const unterminated = scanner.flush();
    if (unterminated) lines.push(unterminated);
    wake();
  };
  const awaitDrain = (outcome: NonNullable<typeof ended>): void => {
    exited = outcome;
    clearTimeout(drainTimer);
    drainTimer = setTimeout(() => {
      if (!paused) end(outcome);
    }, EXIT_DRAIN_MS);
  };
  const resumeOutput = (): void => {
    if (!paused) return;
    paused = false;
    child.stdout.resume();
    if (exited && !ended) awaitDrain(exited);
  };
  const signalGroup = (signal: NodeJS.Signals): void => {
    try {
      if (child.pid === undefined) child.kill(signal);
      else process.kill(-child.pid, signal);
    } catch {
      child.kill(signal);
    }
  };
  const terminate = (): void => {
    if (ended) return;
    signalGroup("SIGTERM");
    setTimeout(() => {
      if (!ended) signalGroup("SIGKILL");
    }, KILL_GRACE_MS).unref();
  };

  const watchAuthSilence = (): void => {
    authTimer = setTimeout(() => {
      if (ended || jsonLines > 0) return;
      if (lines.length > 0) return watchAuthSilence();
      authStalled = true;
      terminate();
    }, options.authSilenceMs ?? DEFAULT_AUTH_SILENCE_MS);
  };
  const noteAuthMention = (text: string): void => {
    if (authMentioned || !AUTH_REQUIRED_RE.test(text)) return;
    authMentioned = true;
    if (jsonLines === 0) watchAuthSilence();
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    if (ended || abandoned) return;
    for (const line of scanner.push(chunk)) {
      lines.push(line);
      pendingChars += line.length;
    }
    if (lines.length >= MAX_PENDING_LINES || pendingChars >= MAX_PENDING_CHARS) {
      paused = true;
      child.stdout.pause();
    }
    if (lines.length > 0) wake();
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
    noteAuthMention(stderrTail);
  });
  child.on("error", (spawnError) => end({ exitCode: null, signal: null, spawnError }));
  child.on("exit", (exitCode, signal) => awaitDrain({ exitCode, signal }));
  child.on("close", (exitCode, signal) => end({ exitCode, signal }));
  child.stdin.on("error", () => {});
  child.stdin.end(options.stdinText);
  options.signal?.addEventListener("abort", terminate, { once: true });
  if (options.signal?.aborted) terminate();

  try {
    for (;;) {
      for (let line = lines.shift(); line !== undefined; line = lines.shift()) {
        pendingChars -= line.length;
        if (!line.trim()) continue;
        const message = parseNdjsonLine(line);
        if (message) {
          jsonLines += 1;
          yield message;
        } else {
          ignoredLines += 1;
          noteAuthMention(line);
        }
      }
      resumeOutput();
      if (ended) {
        const authRequired = authStalled || (authMentioned && ended.exitCode !== 0);
        return {
          ...ended,
          stderrTail: stderrTail.trim(),
          ignoredLines,
          ...(authRequired ? { authRequired: true } : {}),
        };
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  } finally {
    clearTimeout(authTimer);
    options.signal?.removeEventListener("abort", terminate);
    abandoned = true;
    resumeOutput();
    terminate();
  }
}

const ABANDONED_OUTCOME: CliProcessOutcome = {
  exitCode: null,
  signal: null,
  stderrTail: "",
  ignoredLines: 0,
};

type StatusPhase = Extract<LaneEvent, { type: "status" }>["phase"];

export type CliStreamItem = Extract<
  LaneEvent,
  {
    type:
      | "text"
      | "text_delta"
      | "thinking_delta"
      | "message_reset"
      | "status"
      | "tool_call"
      | "tool_result";
  }
>;

export interface CliTurnSummary {
  sessionId?: string;
  usage?: NormalizedUsage;
  contextTokens?: number;
  cumulativeCostUsd?: number;
  result?: { ok: true } | { ok: false; message: string };
}

export interface CliStreamParser {
  accept(message: JsonObject): CliStreamItem[];
  finish(): CliTurnSummary;
}

export interface CliInvocation {
  args: string[];
  stdinText: string;
}

export interface CliLaneOptions {
  id: string;
  modelId: string;
  store: SessionStore;
  artifacts: ArtifactStore;
  binaryPath?: string;
  permissionMode?: PermissionMode;
  pricingTable?: PricingTable;
  settings?: string | JsonObject;
  ttlMs?: number;
  contextBudgetTokens?: number;
  env?: NodeJS.ProcessEnv;
  clock?: Clock;
  spawnImpl?: SpawnImpl;
  authSilenceMs?: number;
}

function appendStderr(message: string, stderrTail: string): string {
  if (!stderrTail || message.includes(stderrTail)) return message;
  return stderrTail.includes(message) ? stderrTail : `${message}: ${stderrTail}`;
}

export type CliPermissionMode = Exclude<PermissionMode, "yolo">;

function requireCliPermissionMode(
  binaryName: string,
  mode: PermissionMode = "ask",
): CliPermissionMode {
  if (mode === "ask" || mode === "auto-read" || mode === "allow-session") return mode;
  if (mode === "yolo") {
    throw new Error(
      `Permission mode "yolo" is not available for ${binaryName}: official CLI lanes never pass permission bypass flags. Use "ask", "auto-read", or "allow-session".`,
    );
  }
  throw new Error(`Unknown permission mode for ${binaryName}: ${String(mode)}`);
}

interface TurnFailure {
  message: string;
  code: string;
}

export abstract class CliLane implements Lane {
  readonly id: string;
  readonly kind = "cli" as const;
  readonly provider: string;
  readonly modelId: string;
  readonly ttlMs: number;
  readonly contextBudgetTokens: number;
  vendorSessionId?: string;
  lastSeenSeq = 0;
  lastActiveAt = 0;
  estimatedTokens = 0;

  protected readonly options: CliLaneOptions;
  protected readonly permissionMode: CliPermissionMode;
  private readonly binaryName: string;
  private readonly store: SessionStore;
  private readonly clock: Clock;
  private readonly telemetry: TelemetryTracker;
  private readonly cumulativeCostBySession = new Map<string, number>();
  private readonly artifactHashes: ArtifactHashCache = new Map();
  private reportedIssues: ReadonlyMap<string, string> = new Map();
  private readonly toolCalls = new Map<string, { call: ToolCall; startedAt: number }>();
  private phase: StatusPhase | undefined;
  private running = false;

  protected constructor(options: CliLaneOptions, binaryName: string, provider: string) {
    this.permissionMode = requireCliPermissionMode(binaryName, options.permissionMode);
    this.options = options;
    this.binaryName = binaryName;
    this.id = options.id;
    this.store = options.store;
    this.clock = options.clock ?? systemClock;
    this.telemetry = new TelemetryTracker({
      store: this.store,
      clock: this.clock,
      pricingTable: options.pricingTable,
    });
    const config = this.loadOrCreateConfig(provider);
    this.provider = config.provider;
    this.modelId = config.modelId;
    this.ttlMs = config.ttlMs;
    this.contextBudgetTokens =
      options.contextBudgetTokens ??
      (config.contextBudgetTokens === FALLBACK_CONTEXT_BUDGET_TOKENS
        ? defaultContextBudgetTokens(config.modelId, {
            provider: config.provider,
            pricingTable: options.pricingTable,
          })
        : config.contextBudgetTokens);
    for (const record of this.store.getRecords()) {
      if (record.kind === "usage_record") this.restoreCumulativeCost(record);
      if (record.kind !== "lane_update" || record.laneId !== this.id) continue;
      this.vendorSessionId = record.vendorSessionId;
      this.lastSeenSeq = record.lastSeenSeq;
      this.lastActiveAt = record.lastActiveAt;
      this.estimatedTokens = record.estimatedTokens;
    }
  }

  protected abstract buildInvocation(prompt: string): CliInvocation;
  protected abstract createParser(turnId: string): CliStreamParser;

  warmth(now: number = this.clock.now()): Warmth {
    if (this.lastActiveAt === 0) return "unknown";
    return now - this.lastActiveAt < this.ttlMs ? "likely_warm" : "likely_cold";
  }

  async *runTurn(input: LaneTurnInput, signal?: AbortSignal): AsyncIterable<LaneEvent> {
    if (this.running) throw new Error(`Lane ${this.id} is already running a turn`);
    this.running = true;
    const turnId = `t_${this.store.getLastSeq() + 1}`;
    let settled = false;
    let parser = this.createParser(turnId);
    try {
      this.recordEvent(turnId, { type: "user", text: input.text });
      let failure = yield* this.attemptTurn(turnId, input, parser, signal);
      if (failure?.code === DEAD_RESUME_CODE) {
        this.vendorSessionId = undefined;
        this.recordProgress();
        parser = this.createParser(turnId);
        yield* this.changePhase("retrying");
        failure = yield* this.attemptTurn(turnId, input, parser, signal, true);
      }
      const summary = parser.finish();
      if (summary.usage) yield this.recordUsage(summary.usage, summary);
      yield* this.reportTampering();
      if (failure) yield { type: "error", retryable: false, ...failure };

      const stopReason = failure ? (signal?.aborted ? "aborted" : "error") : "end_turn";
      const { seq } = this.recordEvent(turnId, { type: "turn_end", text: stopReason });
      settled = true;
      if (failure) this.keepVendorSession(summary.sessionId);
      else this.acceptTurn(seq, summary);
      yield { type: "turn_end", stopReason, lastSeq: this.store.getLastSeq() };
    } finally {
      this.running = false;
      this.toolCalls.clear();
      this.phase = undefined;
      if (!settled) {
        this.recordEvent(turnId, { type: "turn_end", text: "aborted" });
        this.keepVendorSession(parser.finish().sessionId);
      }
    }
  }

  protected commonArgs(modelId: string, modeArgs: readonly string[]): string[] {
    const { settings } = this.options;
    return [
      "--output-format",
      "stream-json",
      "--model",
      modelId,
      ...modeArgs,
      "--add-dir",
      this.artifactDir("outputs"),
      "--add-dir",
      this.artifactDir("branches"),
      ...(this.vendorSessionId === undefined ? [] : ["--resume", this.vendorSessionId]),
      ...(settings === undefined
        ? []
        : ["--settings", typeof settings === "string" ? settings : JSON.stringify(settings)]),
    ];
  }

  private artifactDir(name: "outputs" | "branches"): string {
    return path.join(this.store.sessionDir, name);
  }

  private loadOrCreateConfig(provider: string): LaneCreateRecord {
    const { modelId, ttlMs, contextBudgetTokens } = this.options;
    const existing = this.store
      .getRecords()
      .find(
        (record): record is LaneCreateRecord =>
          record.kind === "lane_create" && record.laneId === this.id,
      );
    if (!existing) {
      return this.store.append({
        kind: "lane_create",
        laneId: this.id,
        laneKind: "cli",
        provider,
        modelId,
        effort: "default",
        systemPrompt: "",
        toolsJson: "[]",
        ttlMs: ttlMs ?? DEFAULT_CLI_TTL_MS,
        contextBudgetTokens:
          contextBudgetTokens ??
          defaultContextBudgetTokens(modelId, { provider, pricingTable: this.options.pricingTable }),
      });
    }
    if (
      existing.laneKind !== "cli" ||
      existing.provider !== provider ||
      existing.modelId !== modelId
    ) {
      throw new Error(`Lane ${this.id} was created with a different provider or model`);
    }
    return existing;
  }

  private async *attemptTurn(
    turnId: string,
    input: LaneTurnInput,
    parser: CliStreamParser,
    signal: AbortSignal | undefined,
    recovering = false,
  ): AsyncGenerator<LaneEvent, TurnFailure | undefined, undefined> {
    let emitted = false;
    try {
      const stream = this.streamTurn(turnId, input, parser, signal, recovering);
      let step = await stream.next();
      try {
        while (!step.done) {
          emitted ||= step.value.type !== "status";
          yield step.value;
          step = await stream.next();
        }
      } finally {
        if (!step.done) await stream.return(ABANDONED_OUTCOME);
      }
      const failure = this.findFailure(step.value, parser.finish(), signal);
      const resumeIsDead =
        failure?.code.startsWith("cli_") === true &&
        !emitted &&
        this.vendorSessionId !== undefined &&
        DEAD_RESUME_RE.test(failure.message);
      return resumeIsDead ? { ...failure, code: DEAD_RESUME_CODE } : failure;
    } catch (error) {
      return {
        message: error instanceof Error ? error.message : String(error),
        code: error instanceof CliBinaryNotFoundError ? error.code : "cli_failed",
      };
    }
  }

  private async *streamTurn(
    turnId: string,
    input: LaneTurnInput,
    parser: CliStreamParser,
    signal: AbortSignal | undefined,
    recovering: boolean,
  ): AsyncGenerator<LaneEvent, CliProcessOutcome, undefined> {
    const binary = resolveBinaryOnPath(this.binaryName, this.options.binaryPath);
    for (const name of ["outputs", "branches"] as const) {
      mkdirSync(this.artifactDir(name), { recursive: true, mode: 0o700 });
    }
    const invocation = this.buildInvocation(await this.composePrompt(input, recovering));
    yield* this.changePhase("waiting");
    const messages = streamCliProcess({
      ...invocation,
      binary,
      cwd: this.store.projectRoot,
      env: this.options.env ?? process.env,
      signal,
      spawnImpl: this.options.spawnImpl,
      authSilenceMs: this.options.authSilenceMs,
    });
    try {
      for (;;) {
        const next = await messages.next();
        if (next.done) return next.value;
        for (const parsed of parser.accept(next.value)) {
          const item = parsed.type === "tool_result" ? await this.spillResult(parsed) : parsed;
          yield* this.present(turnId, item);
        }
      }
    } finally {
      await messages.return(ABANDONED_OUTCOME);
    }
  }

  private async composePrompt(input: LaneTurnInput, recovering: boolean): Promise<string> {
    const { capsuleRef, deltaText, changedFiles } = input;
    const parts: string[] = [];
    if (capsuleRef) {
      const capsule = await this.options.artifacts.readViewText(capsuleRef);
      parts.push(`[Handoff capsule ${capsuleRef}]\n${capsule}`);
    }
    const lostHistory =
      this.vendorSessionId === undefined && (recovering || this.lastSeenSeq > 0);
    if (lostHistory && !capsuleRef) {
      parts.push(`[Handoff capsule]\n${await this.renderRecoveryCapsule()}`);
    }
    if (deltaText) parts.push(`[Changes since this lane was last active]\n${deltaText}`);
    if (changedFiles?.length) {
      parts.push(`Files changed since this lane was last active: ${changedFiles.join(", ")}`);
    }
    if (capsuleRef || deltaText) {
      parts.push(
        `Read-only artifacts: out_N and cap_N are ${this.artifactDir("outputs")}/<ref>.txt; br_N and ep_N are ${this.artifactDir("branches")}/<ref>.txt`,
      );
    }
    if (input.context) parts.push(input.context);
    return [...parts, input.text].join("\n\n");
  }

  private renderRecoveryCapsule(): Promise<string> {
    const { store } = this;
    return new CapsuleCompiler().previewCapsuleText({
      store,
      artifacts: this.options.artifacts,
      snapshots: new WorkspaceSnapshotService({ store }),
      targetKind: "cli",
    });
  }

  private findFailure(
    outcome: CliProcessOutcome,
    summary: CliTurnSummary,
    signal: AbortSignal | undefined,
  ): TurnFailure | undefined {
    const { binaryName } = this;
    const describe = (message: string): string => appendStderr(message, outcome.stderrTail);
    const rejection = summary.result?.ok === false ? summary.result.message : undefined;
    if (signal?.aborted) return { message: `${binaryName} was interrupted`, code: "aborted" };
    if (outcome.authRequired && (!rejection || AUTH_REQUIRED_RE.test(rejection))) {
      return {
        message: describe(
          `${binaryName} requires authentication. Run "${binaryName}" once interactively to sign in`,
        ),
        code: "cli_auth_required",
      };
    }
    if (outcome.spawnError) {
      return {
        message: `Could not start ${binaryName}: ${outcome.spawnError.message}`,
        code: "cli_spawn_failed",
      };
    }
    if (rejection) return { message: describe(rejection), code: "cli_error" };
    if (outcome.exitCode !== 0) {
      const status = outcome.signal ?? `code ${outcome.exitCode}`;
      return { message: describe(`${binaryName} exited with ${status}`), code: "cli_exit" };
    }
    if (!summary.result) {
      const ignored = outcome.ignoredLines > 0 ? ` (${outcome.ignoredLines} unparsed lines)` : "";
      return {
        message: describe(`${binaryName} exited without a result message${ignored}`),
        code: "cli_incomplete",
      };
    }
    return undefined;
  }

  private acceptTurn(turnEndSeq: number, summary: CliTurnSummary): void {
    this.vendorSessionId = summary.sessionId ?? this.vendorSessionId;
    this.lastSeenSeq = turnEndSeq;
    this.lastActiveAt = this.clock.now();
    this.estimatedTokens = summary.contextTokens ?? this.estimatedTokens;
    this.recordProgress();
  }

  private keepVendorSession(sessionId: string | undefined): void {
    if (sessionId === undefined || sessionId === this.vendorSessionId) return;
    this.vendorSessionId = sessionId;
    this.recordProgress();
  }

  private recordProgress(): void {
    this.store.append({
      kind: "lane_update",
      laneId: this.id,
      vendorSessionId: this.vendorSessionId,
      lastSeenSeq: this.lastSeenSeq,
      lastActiveAt: this.lastActiveAt,
      estimatedTokens: this.estimatedTokens,
    });
  }

  private *reportTampering(): Generator<LaneEvent> {
    const issues = verifyArtifactIntegrity(this.options.artifacts, undefined, this.artifactHashes);
    const previouslyReported = this.reportedIssues;
    this.reportedIssues = new Map(
      issues.map(({ ref, reason }) => [
        ref,
        `${reason}:${this.artifactHashes.get(ref)?.fileState ?? ""}`,
      ]),
    );
    for (const { ref, reason } of issues) {
      if (previouslyReported.get(ref) === this.reportedIssues.get(ref)) continue;
      yield {
        type: "error",
        message: `Artifact ${ref} failed its integrity check after the ${this.binaryName} turn (${reason})`,
        retryable: false,
        code: "artifact_integrity",
      };
    }
  }

  private *changePhase(phase: StatusPhase, retryInMs?: number): Generator<LaneEvent> {
    if (phase === this.phase && retryInMs === undefined) return;
    this.phase = phase;
    yield { type: "status", phase, ...(retryInMs === undefined ? {} : { retryInMs }) };
  }

  private *present(turnId: string, item: CliStreamItem): Generator<LaneEvent> {
    if (item.type === "status") {
      yield* this.changePhase(item.phase, item.retryInMs);
      return;
    }
    if (item.type === "thinking_delta") yield* this.changePhase("thinking");
    if (item.type === "text_delta") yield* this.changePhase("responding");
    this.recordItem(turnId, item);
    if (item.type === "tool_call") {
      const { id, name } = item.toolCall;
      this.toolCalls.set(id, { call: item.toolCall, startedAt: this.clock.now() });
      yield item;
      yield { type: "tool_start", toolCallId: id, toolName: name };
    } else if (item.type === "tool_result") {
      const { toolUseId, isError } = item.toolResult;
      const started = this.toolCalls.get(toolUseId);
      if (started) {
        const durationMs = Math.max(0, this.clock.now() - started.startedAt);
        yield { type: "tool_end", toolCallId: toolUseId, durationMs, isError };
      }
      yield item;
      yield* this.changePhase("waiting");
    } else {
      yield item;
    }
  }

  private async spillResult(
    item: Extract<CliStreamItem, { type: "tool_result" }>,
  ): Promise<CliStreamItem> {
    const { content, toolUseId } = item.toolResult;
    const bytes = Buffer.byteLength(content);
    if (bytes <= MAX_INLINE_RESULT_BYTES) return item;
    const call = this.toolCalls.get(toolUseId)?.call;
    const command = call?.args["command"] ?? call?.args["CommandLine"];
    const { ref, lines } = await this.options.artifacts.writeArtifact({
      kind: "output",
      view: "text",
      content,
      tool: call?.name,
      command: typeof command === "string" ? command : undefined,
    });
    const preview = truncateText(content, SPILLED_PREVIEW_CHARS);
    return {
      type: "tool_result",
      toolResult: {
        ...item.toolResult,
        content: `${preview}\n[full output: ${ref}, ${bytes} bytes, ${lines} lines]`,
        artifactRefs: [ref],
        bytes,
        lines,
      },
    };
  }

  private recordItem(turnId: string, item: CliStreamItem): void {
    if (item.type === "text") {
      this.recordEvent(turnId, { type: "assistant_text", text: item.text });
    } else if (item.type === "tool_call") {
      const { id, name, args } = item.toolCall;
      this.recordEvent(turnId, {
        type: "tool_call",
        toolName: name,
        toolCallId: id,
        toolArgs: args,
      });
    } else if (item.type === "tool_result") {
      const { toolUseId, content, isError, artifactRefs } = item.toolResult;
      this.recordEvent(turnId, {
        type: "tool_result",
        toolCallId: toolUseId,
        toolResult: content,
        isError,
        artifactRefs,
      });
    }
  }

  private recordEvent(
    turnId: string,
    event: Pick<TurnEventRecord, "type"> &
      Partial<Omit<TurnEventRecord, "kind" | "laneId" | "turnId" | "schemaVersion" | "seq" | "ts">>,
  ): TurnEventRecord {
    return this.store.append({ kind: "turn_event", laneId: this.id, turnId, ...event });
  }

  private restoreCumulativeCost(record: UsageRecord & { raw?: unknown }): void {
    if (!isJsonObject(record.raw)) return;
    const sessionId = readText(record.raw["session_id"]);
    const total = readCount(record.raw["total_cost_usd"]);
    if (sessionId && total > 0) this.cumulativeCostBySession.set(sessionId, total);
  }

  private takeMarginalCost(sessionId: string, currentTotal: number): number {
    const previousTotal = this.cumulativeCostBySession.get(sessionId) ?? 0;
    if (currentTotal > 0) this.cumulativeCostBySession.set(sessionId, currentTotal);
    return currentTotal < previousTotal ? currentTotal : currentTotal - previousTotal;
  }

  private recordUsage(
    usage: NormalizedUsage,
    { sessionId, cumulativeCostUsd }: CliTurnSummary,
  ): LaneEvent {
    const { provider, modelId } = this;
    const vendorSessionId = sessionId ?? this.vendorSessionId;
    const reportedCostUsd =
      cumulativeCostUsd === undefined || vendorSessionId === undefined
        ? cumulativeCostUsd
        : this.takeMarginalCost(vendorSessionId, cumulativeCostUsd);
    const priced = this.telemetry.getPricingEntry(modelId, provider) !== undefined;
    const costUsd =
      reportedCostUsd ?? (priced ? this.telemetry.computeCostUsd(modelId, usage, { provider }) : 0);
    this.store.append({
      kind: "usage_record",
      laneId: this.id,
      requestId: `req_${this.store.getLastSeq() + 1}`,
      provider,
      modelId,
      inputUncached: usage.inputUncached,
      cacheWrite: usage.cacheWrite,
      cacheRead: usage.cacheRead,
      outputTokens: usage.outputTokens,
      ttftMs: usage.ttftMs ?? 0,
      costUsd,
      avoidableMissTokens: 0,
      ...(cumulativeCostUsd === undefined
        ? {}
        : {
            raw: {
              ...(isJsonObject(usage.raw) ? usage.raw : {}),
              session_id: vendorSessionId,
              total_cost_usd: cumulativeCostUsd,
            },
          }),
    });
    return { type: "usage", usage, costUsd, avoidableMissTokens: 0 };
  }
}
