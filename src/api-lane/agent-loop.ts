import { setTimeout as delay } from "node:timers/promises";
import {
  defaultContextBudgetTokens,
  FALLBACK_CONTEXT_BUDGET_TOKENS,
} from "../core/context-window.js";
import type { ContextContent } from "../core/context-parts.js";
import { estimateMediaTokens, type LoadMedia, type RawMedia } from "../core/media-store.js";
import { ensureArtifactRecorded, recordsOfKind, recordsOfLane } from "../core/session-store.js";
import { renderNodesAsBranchText, summarizeEpochDeterministic } from "../core/summarizer.js";
import {
  RENDERER_VERSION,
  systemClock,
  type AdapterRequest,
  type AdapterResponse,
  type ArtifactStore,
  type BranchBudget,
  type BranchState,
  type CanonicalMessageView,
  type Clock,
  type ContextNode,
  type LaneCreateRecord,
  type Lane,
  type LaneEvent,
  type LaneTurnInput,
  type MediaBlock,
  type NormalizedUsage,
  type ProviderAdapter,
  type SessionStore,
  type SnapshotService,
  type ToolCall,
  type ToolDefinition,
  type ToolResult,
  type TurnEventRecord,
  type UnfoldArgs,
  type UnfoldResult,
  type Warmth,
} from "../core/types.js";
import {
  BranchController,
  requestTokens,
  type BranchCloseOutcome,
  type CallDecision,
} from "./branch-controller.js";
import { ContextNodeTree } from "./node-tree.js";
import { CORE_TOOL_DEFINITIONS, type ToolExecution } from "./tools.js";
import type { ToolExecutor } from "./toolset.js";

export type { ToolExecutor } from "./toolset.js";

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_MS = 500;
const DEFAULT_MAX_STEPS_PER_TURN = 200;
const MAX_RETAINED_TOKENS = 20_000;
const RETAINED_BUDGET_SHARE = 0.25;
const MAX_RETRY_DELAY_MS = 60_000;
const RETRY_JITTER = 0.25;
const WAITING_STATUS_DELAY_MS = 50;
const MAX_PARALLEL_CALLS = 8;

const UNFOLD_TURN_CAP_BYTES = 32 * 1024;
const UNFOLD_NOTICE_BYTES = 256;
const MAX_NOTICE_REF_BYTES = 80;

const CONTEXT_OVERFLOW_STATUSES: ReadonlySet<number> = new Set([400, 413]);
const CONTEXT_OVERFLOW_MESSAGE =
  /(?:prompt|input) is too long|context[_ ]length[_ ]exceeded|maximum context length|exceeds?\b.{0,60}\bcontext (?:window|length|size)|input token count.{0,60}exceeds|request_too_large/i;
const ACCOUNT_STATUSES: ReadonlySet<number> = new Set([401, 402, 403, 429]);
const RECOVERABLE_CODES: ReadonlySet<string> = new Set([
  "missing_api_key",
  "cli_auth_required",
  "cli_not_found",
  "cli_unavailable",
  "cli_usage_limit",
]);

const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENETDOWN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ConnectionRefused",
  "ConnectionClosed",
]);

export interface ToolOutputMeta extends Omit<ToolExecution, "rawText"> {
  toolUseId: string;
  turnId: string;
  callIndex: number;
  callsInTurn: number;
}

export type OutputInterceptorCallback = (
  toolName: string,
  rawText: string,
  meta: ToolOutputMeta,
) => Promise<ToolResult>;

export interface RawToolOutput
  extends ToolResult, Omit<ToolExecution, "rawText" | "isError" | "media"> {
  toolName: string;
}

export type BatchOutputInterceptorCallback = (
  outputs: readonly RawToolOutput[],
) => Promise<ToolResult[]>;

export interface UsagePrice {
  costUsd: number;
  avoidableMissTokens: number;
}

export interface ApiLaneOptions {
  id: string;
  adapter: ProviderAdapter;
  store: SessionStore;
  artifacts: ArtifactStore;
  snapshots: SnapshotService;
  tools: ToolExecutor;
  modelId: string;
  effort: string;
  systemPrompt: string;
  ttlMs?: number;
  contextBudgetTokens?: number;
  foldThresholdTokens?: number;
  branchBudget?: Partial<BranchBudget>;
  interceptOutput?: OutputInterceptorCallback;
  interceptOutputBatch?: BatchOutputInterceptorCallback;
  unfold?: (args: UnfoldArgs) => Promise<UnfoldResult>;
  priceUsage?: (request: AdapterRequest, response: AdapterResponse) => UsagePrice;
  clock?: Clock;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  maxRetries?: number;
  retryBaseMs?: number;
  maxStepsPerTurn?: number;
  random?: () => number;
  endpoint?: string;
  getSteering?: () => string[];
  loadMedia?: LoadMedia;
  saveMedia?: (media: RawMedia) => MediaBlock;
}

type SendOutcome =
  | { kind: "ok"; request: AdapterRequest; response: AdapterResponse }
  | { kind: "aborted" }
  | {
      kind: "failed";
      message: string;
      code?: string;
      pausesBranch: boolean;
      contextOverflow: boolean;
    };

type Retention = "recent_turns" | "pending_prompt";

export interface CompactionResult {
  epochArtifactRef: string;
  summary: string;
}

type EventStream<T> = AsyncGenerator<LaneEvent, T, undefined>;

interface ErrorShape {
  status?: unknown;
  statusCode?: unknown;
  code?: unknown;
  retryable?: unknown;
  retryAfterMs?: unknown;
  cause?: unknown;
}

function readStatus(error: ErrorShape): number | undefined {
  const status = error.status ?? error.statusCode;
  return typeof status === "number" ? status : undefined;
}

function asErrorShape(error: unknown): ErrorShape {
  return error !== null && typeof error === "object" ? (error as ErrorShape) : {};
}

export function isTransientError(error: unknown): boolean {
  const shape = asErrorShape(error);
  if (typeof shape.retryable === "boolean") return shape.retryable;
  const status = readStatus(shape);
  if (status !== undefined) return status === 429 || (status >= 500 && status <= 599);
  if (typeof shape.code === "string" && TRANSIENT_CODES.has(shape.code)) return true;
  if (error instanceof TypeError && /fetch failed|network/i.test(error.message)) return true;
  return shape.cause !== undefined && shape.cause !== error && isTransientError(shape.cause);
}

function isAccountError(error: unknown): boolean {
  const shape = asErrorShape(error);
  const status = readStatus(shape);
  if (status !== undefined && ACCOUNT_STATUSES.has(status)) return true;
  return typeof shape.code === "string" && RECOVERABLE_CODES.has(shape.code);
}

export function isContextOverflowError(error: unknown): boolean {
  const status = readStatus(asErrorShape(error));
  if (status === 413) return true;
  if (status !== undefined && !CONTEXT_OVERFLOW_STATUSES.has(status)) return false;
  return CONTEXT_OVERFLOW_MESSAGE.test(errorMessage(error));
}

function isUserPrompt(node: ContextNode): boolean {
  const { text, toolResults = [] } = node.irView;
  return (
    node.role === "user" &&
    node.parentId !== null &&
    toolResults.length === 0 &&
    text.trim() !== ""
  );
}

function errorCode(error: unknown): string | undefined {
  const shape = asErrorShape(error);
  const status = readStatus(shape);
  if (status !== undefined) return `http_${status}`;
  return typeof shape.code === "string" ? shape.code : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal });
}

class AsyncEventQueue<T> {
  private readonly pending: T[] = [];
  private closed = false;
  private wake: (() => void) | undefined;

  push(item: T): void {
    if (this.closed) return;
    this.pending.push(item);
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  async *drain(): AsyncGenerator<T, void, undefined> {
    for (;;) {
      while (this.pending.length > 0) yield this.pending.shift()!;
      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }
}

function parseUnfoldArgs(args: Record<string, unknown>): UnfoldArgs {
  const { ref, pattern, mode, startLine, endLine, charOffset } = args;
  if (typeof ref !== "string" || !ref) throw new Error("ref must be a non-empty string");
  if (pattern !== undefined && typeof pattern !== "string") {
    throw new Error("pattern must be a string");
  }
  if (mode !== undefined && mode !== "literal" && mode !== "fts" && mode !== "regex") {
    throw new Error('mode must be "literal", "fts", or "regex"');
  }
  const integer = (name: string, value: unknown, minimum: number): number | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isInteger(value) || value < minimum) {
      throw new Error(`${name} must be an integer of at least ${minimum}`);
    }
    return value;
  };
  return {
    ref,
    pattern,
    mode,
    startLine: integer("startLine", startLine, 1),
    endLine: integer("endLine", endLine, 1),
    charOffset: integer("charOffset", charOffset, 0),
  };
}

function formatUnfold(result: UnfoldResult): string {
  const header = [
    `[${result.ref}] view=${result.view}`,
    ...(result.mode && result.mode !== "literal" ? [`mode=${result.mode}`] : []),
    `${result.totalLines} lines`,
    `${result.totalChars} chars`,
    ...(result.nextStartLine === undefined ? [] : [`nextStartLine=${result.nextStartLine}`]),
    ...(result.nextCharOffset === undefined ? [] : [`nextCharOffset=${result.nextCharOffset}`]),
  ].join(" | ");
  const { content, outline } = result;
  return [header, content, ...(outline && !content.includes(outline) ? [outline] : [])].join("\n");
}

function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.toString("utf8", 0, end);
}

class UnfoldBudget {
  private remainingBytes = UNFOLD_TURN_CAP_BYTES;
  private pendingCalls: number;

  constructor(calls: number) {
    this.pendingCalls = calls;
  }

  fit(result: ToolResult, ref: unknown): ToolResult {
    this.pendingCalls -= 1;
    const available = this.remainingBytes - this.pendingCalls * UNFOLD_NOTICE_BYTES;
    const content = this.fitContent(result.content, String(ref), available);
    this.remainingBytes -= Buffer.byteLength(content);
    return { ...result, content };
  }

  private fitContent(content: string, ref: string, available: number): string {
    if (Buffer.byteLength(content) <= available) return content;
    if (this.remainingBytes === UNFOLD_TURN_CAP_BYTES) {
      const notice = "\n[truncated at the turn output cap; continue from the last line shown]";
      return `${truncateUtf8(content, available - Buffer.byteLength(notice))}${notice}`;
    }
    const label = truncateUtf8(ref, MAX_NOTICE_REF_BYTES);
    return `[${label}] not shown: this turn reached its ${UNFOLD_TURN_CAP_BYTES / 1024} KB unfold cap. Repeat this unfold in a later turn.`;
  }
}

function nodeText(node: ContextNode): string {
  const { text, toolCalls = [], toolResults = [] } = node.irView;
  return [
    text,
    ...toolCalls.map((call) => `${call.name}${JSON.stringify(call.args)}`),
    ...toolResults.map((result) => result.content),
  ].join("\n");
}

export class ApiLane implements Lane {
  readonly id: string;
  readonly kind = "api" as const;
  readonly provider: string;
  readonly modelId: string;
  readonly ttlMs: number;
  readonly contextBudgetTokens: number;
  readonly endpoint: string | undefined;
  tree: ContextNodeTree;
  lastSeenSeq = 0;
  lastActiveAt = 0;
  estimatedTokens = 0;

  private readonly options: ApiLaneOptions;
  private readonly store: SessionStore;
  private readonly adapter: ProviderAdapter;
  private readonly clock: Clock;
  private branches: BranchController;
  private _effort: string;
  private systemPrompt = "";
  private tools: readonly ToolDefinition[] = [];
  private staticTokens = 0;
  private readonly contextTokensAt = new Map<string, number>();
  private running = false;

  constructor(options: ApiLaneOptions) {
    this.options = options;
    this.id = options.id;
    this.store = options.store;
    this.adapter = options.adapter;
    this.clock = options.clock ?? systemClock;
    const config = this.loadOrCreateConfig();
    this.provider = config.provider;
    this.modelId = config.modelId;
    this._effort = config.effort;
    this.endpoint = config.endpoint ?? options.endpoint;
    this.ttlMs = config.ttlMs;
    this.contextBudgetTokens =
      options.contextBudgetTokens ??
      (config.contextBudgetTokens === FALLBACK_CONTEXT_BUDGET_TOKENS
        ? defaultContextBudgetTokens(config.modelId, { provider: config.provider })
        : config.contextBudgetTokens);
    const laneConfigs = recordsOfKind(this.store, "lane_config").filter(
      ({ laneId }) => laneId === this.id,
    );
    this.applyPrefix(laneConfigs.at(-1) ?? config);
    const savedEffort = laneConfigs.findLast(({ effort }) => effort !== undefined)?.effort;
    if (savedEffort !== undefined) this._effort = savedEffort;
    this.tree = ContextNodeTree.reconstructFromStore(this.store, this.id);
    this.branches = this.createBranchController();
    this.restoreProgress();
  }

  reload(): void {
    if (this.running) throw new Error("Cannot reload a lane while a turn is running");
    this.tree = ContextNodeTree.reconstructFromStore(this.store, this.id);
    this.branches = this.createBranchController();
    this.lastSeenSeq = 0;
    this.estimatedTokens = 0;
    this.contextTokensAt.clear();
    this.restoreProgress();
  }

  get effort(): string {
    return this._effort;
  }

  setEffort(effort: string): void {
    if (this.running) throw new Error("Cannot change effort while a turn is running");
    if (effort === this._effort) return;
    this._effort = effort;
    this.store.append({
      kind: "lane_config",
      laneId: this.id,
      systemPrompt: this.systemPrompt,
      toolsJson: JSON.stringify(this.tools),
      effort,
    });
  }

  get activeBranch(): Readonly<BranchState> | null {
    return this.branches.activeBranch;
  }

  warmth(now: number = this.clock.now()): Warmth {
    if (this.lastActiveAt === 0) return "unknown";
    return now - this.lastActiveAt < this.ttlMs ? "likely_warm" : "likely_cold";
  }

  supportsMedia(mediaType: string): boolean | Promise<boolean> {
    return this.adapter.supportsMedia?.(mediaType) ?? false;
  }

  close(): void {
    this.adapter.dispose?.();
  }

  async closePausedBranch(exit: "fold" | "discard", reason?: string): Promise<BranchCloseOutcome> {
    if (this.running) throw new Error("Cannot close a branch while a turn is running");
    const outcome = await this.branches.closePausedBranch(exit, reason);
    this.recordToolResult(`t_${this.store.getLastSeq() + 1}`, outcome.toolResult);
    this.estimatedTokens = this.estimateContextTokens();
    return outcome;
  }

  async compactNow(focus?: string): Promise<CompactionResult | null> {
    if (this.running) throw new Error("Cannot compact while a turn is running");
    if (this.tree.getUnansweredToolCallIds().length > 0) {
      throw new Error("Cannot compact while a tool call is waiting for its result");
    }
    if (!this.canCompact()) return null;
    this.running = true;
    try {
      if (this.branches.activeBranch) {
        const { toolResult } = await this.branches.autoFold("manual_compaction");
        this.recordToolResult(`t_${this.store.getLastSeq() + 1}`, toolResult);
      }
      const result = await this.compactEpoch("recent_turns", focus);
      this.estimatedTokens = this.estimateContextTokens();
      this.recordProgress();
      return result;
    } finally {
      this.running = false;
    }
  }

  async *runTurn(input: LaneTurnInput, signal?: AbortSignal): AsyncIterable<LaneEvent> {
    if (this.running) throw new Error(`Lane ${this.id} is already running a turn`);
    this.running = true;
    const turnId = `t_${this.store.getLastSeq() + 1}`;
    let settled = false;
    try {
      let stopReason: string;
      try {
        const text = await this.composeUserText(input);
        this.refreshPrefix();
        this.branches.resumeActiveBranch();
        yield* this.compactIfNeeded(turnId, "recent_turns", this.adapter.estimateTokens(text));
        const { media } = input;
        this.appendNode({ role: "user", text, ...(media?.length ? { media } : {}) });
        this.recordEvent(turnId, { type: "user", text: input.text });
        stopReason = yield* this.runSteps(turnId, signal);
      } catch (error) {
        this.settleInterruptedWork(turnId, `Harness error: ${errorMessage(error)}`);
        yield {
          type: "error",
          message: errorMessage(error),
          retryable: false,
          code: errorCode(error),
        };
        stopReason = "error";
      }
      this.finishTurn(turnId, stopReason);
      settled = true;
      yield { type: "turn_end", stopReason, lastSeq: this.store.getLastSeq() };
    } finally {
      this.running = false;
      if (!settled) {
        this.settleInterruptedWork(turnId, "Turn interrupted before the tool outcome was recorded.");
        this.finishTurn(turnId, "aborted");
      }
    }
  }

  private createBranchController(): BranchController {
    const { artifacts, snapshots, foldThresholdTokens, branchBudget } = this.options;
    return new BranchController({
      tree: this.tree,
      store: this.store,
      artifacts,
      snapshots,
      provider: this.provider,
      modelId: this.modelId,
      foldThresholdTokens,
      budget: branchBudget,
    });
  }

  private loadOrCreateConfig(): LaneCreateRecord {
    const { adapter, options } = this;
    const existing = recordsOfKind(this.store, "lane_create").find(
      (record) => record.laneId === this.id,
    );
    if (!existing) {
      return this.store.append({
        kind: "lane_create",
        laneId: this.id,
        laneKind: "api",
        provider: adapter.provider,
        modelId: options.modelId,
        effort: options.effort,
        systemPrompt: options.systemPrompt,
        toolsJson: JSON.stringify(options.tools.definitions ?? CORE_TOOL_DEFINITIONS),
        ttlMs: options.ttlMs ?? adapter.profile.defaultTtlMs,
        contextBudgetTokens:
          options.contextBudgetTokens ??
          defaultContextBudgetTokens(options.modelId, { provider: adapter.provider }),
        endpoint: options.endpoint,
      });
    }
    if (
      existing.laneKind !== "api" ||
      existing.provider !== adapter.provider ||
      existing.modelId !== options.modelId
    ) {
      throw new Error(`Lane ${this.id} was created with a different provider or model`);
    }
    return existing;
  }

  private applyPrefix({
    systemPrompt,
    toolsJson,
  }: Pick<LaneCreateRecord, "systemPrompt" | "toolsJson">): void {
    this.systemPrompt = systemPrompt;
    this.tools = JSON.parse(toolsJson) as ToolDefinition[];
    this.staticTokens = this.adapter.estimateTokens(systemPrompt + toolsJson);
  }

  private refreshPrefix(): void {
    const { definitions } = this.options.tools;
    if (!definitions) return;
    const systemPrompt = this.options.systemPrompt;
    const toolsJson = JSON.stringify(definitions);
    if (systemPrompt === this.systemPrompt && toolsJson === JSON.stringify(this.tools)) return;
    const listNames = (tools: readonly ToolDefinition[]): string =>
      tools.map(({ name }) => name).join();
    const hasSameTools = listNames(definitions) === listNames(this.tools);
    if (hasSameTools && this.warmth() === "likely_warm") return;
    const record = this.store.append({
      kind: "lane_config",
      laneId: this.id,
      systemPrompt,
      toolsJson,
      effort: this._effort,
    });
    this.applyPrefix(record);
  }

  private restoreProgress(): void {
    let pendingUsage: NormalizedUsage | undefined;
    let recordedEstimate = 0;
    for (const record of recordsOfLane(this.store, this.id)) {
      switch (record.kind) {
        case "usage_record":
          pendingUsage = record;
          break;
        case "node_append":
          if (pendingUsage && record.role === "assistant") {
            this.contextTokensAt.set(record.nodeId, requestTokens(pendingUsage));
          }
          pendingUsage = undefined;
          recordedEstimate = 0;
          break;
        case "lane_update":
          this.lastSeenSeq = record.lastSeenSeq;
          this.lastActiveAt = record.lastActiveAt;
          recordedEstimate = record.estimatedTokens;
          break;
      }
    }
    const headId = this.tree.activeHeadId;
    if (headId === null) return;
    if (recordedEstimate > 0) this.contextTokensAt.set(headId, recordedEstimate);
    this.estimatedTokens = this.estimateContextTokens();
  }

  private async composeUserText(input: LaneTurnInput): Promise<string> {
    const parts: string[] = [];
    if (input.capsuleRef) {
      const capsule = await this.options.artifacts.readViewText(input.capsuleRef);
      parts.push(`[Handoff capsule ${input.capsuleRef}]\n${capsule}`);
    }
    if (input.deltaText) {
      parts.push(`[Changes since this lane was last active]\n${input.deltaText}`);
    }
    if (input.changedFiles?.length) {
      parts.push(`Files changed since this lane was last active: ${input.changedFiles.join(", ")}`);
    }
    if (input.context) parts.push(input.context);
    parts.push(input.text);
    return parts.join("\n\n");
  }

  private async *runSteps(turnId: string, signal?: AbortSignal): EventStream<string> {
    const maxSteps = this.options.maxStepsPerTurn ?? DEFAULT_MAX_STEPS_PER_TURN;
    let compactedForOverflow = false;
    for (let step = 0; step < maxSteps; step += 1) {
      if (signal?.aborted) return yield* this.pauseForAbort();
      if (step > 0) yield* this.compactIfNeeded(turnId, "pending_prompt");

      const sent = yield* this.send(signal);
      if (sent.kind === "aborted") return yield* this.pauseForAbort();
      if (sent.kind === "failed") {
        if (sent.contextOverflow && this.branches.activeBranch) {
          yield* this.autoFold(turnId, "context_overflow");
          continue;
        }
        if (sent.contextOverflow && !compactedForOverflow && this.canCompact()) {
          compactedForOverflow = true;
          yield* this.compactWithStatus("pending_prompt");
          continue;
        }
        yield { type: "error", message: sent.message, retryable: false, code: sent.code };
        if (!this.branches.activeBranch) return "error";
        if (sent.pausesBranch) {
          yield* this.pauseBranch();
          return "error";
        }
        yield* this.autoFold(turnId, "api_error");
        continue;
      }

      compactedForOverflow = false;
      const { response } = sent;
      yield this.recordUsage(sent.request, response);
      this.branches.recordStep(response.usage);
      const branch = this.branches.activeBranch;
      if (branch) {
        yield {
          type: "branch_progress",
          branchId: branch.branchId,
          step: branch.stepsUsed,
          maxSteps: branch.budget.maxSteps,
        };
      }
      this.acceptResponse(turnId, response);
      if (response.text) {
        yield { type: "text", text: response.text, messageId: sent.request.requestId };
      }

      const calls = response.toolCalls;
      if (calls.length === 0) {
        if (!this.branches.activeBranch) return response.stopReason;
        yield* this.autoFold(turnId, response.stopReason);
        continue;
      }
      for (const toolCall of calls) {
        this.recordEvent(turnId, {
          type: "tool_call",
          toolName: toolCall.name,
          toolCallId: toolCall.id,
          toolArgs: toolCall.args,
        });
        yield { type: "tool_call", toolCall };
      }

      if (response.stopReason === "max_tokens" || response.stopReason === "refusal") {
        yield* this.commitResults(
          turnId,
          calls.map((call) => ({
            toolUseId: call.id,
            content: `Not executed: the response ended early (${response.stopReason}).`,
            isError: true,
          })),
        );
        if (this.branches.activeBranch) yield* this.autoFold(turnId, response.stopReason);
        else if (response.stopReason === "refusal") return "refusal";
        continue;
      }

      yield* this.handleToolCalls(turnId, calls, response.usage, signal);
      if (signal?.aborted) return yield* this.pauseForAbort();
      const exhausted = this.branches.exhaustedBudget;
      if (exhausted) yield* this.autoFold(turnId, exhausted);
    }
    yield {
      type: "error",
      message: `Stopped after ${maxSteps} model requests in one turn`,
      retryable: false,
      code: "max_steps",
    };
    return "max_steps";
  }

  private async *send(signal?: AbortSignal): EventStream<SendOutcome> {
    const request = this.adapter.formatRequest({
      requestId: `req_${this.store.getLastSeq() + 1}`,
      laneId: this.id,
      modelId: this.modelId,
      effort: this.effort,
      systemPrompt: this.systemPrompt,
      tools: this.tools,
      nodes: this.tree.getActivePath(),
      forkNodeId: this.branches.activeBranch?.forkNodeId,
      loadMedia: this.options.loadMedia,
    });
    const maxRetries = this.options.maxRetries ?? DEFAULT_MAX_RETRIES;
    const sleep = this.options.sleep ?? defaultSleep;
    const reset: LaneEvent = { type: "message_reset", messageId: request.requestId };
    for (let attempt = 0; ; attempt += 1) {
      const progress = { streamed: false };
      let retryInMs: number;
      try {
        const response = yield* this.streamResponse(request, progress, signal);
        if (response.stopReason !== "error") return { kind: "ok", request, response };
        if (progress.streamed) yield reset;
        yield this.recordUsage(request, response);
        return {
          kind: "failed",
          message: response.text || "Provider returned an error response",
          code: "provider_error",
          pausesBranch: false,
          contextOverflow: isContextOverflowError(response.text),
        };
      } catch (error) {
        if (signal?.aborted) return { kind: "aborted" };
        if (progress.streamed) yield reset;
        const message = errorMessage(error);
        const code = errorCode(error);
        const transient = isTransientError(error);
        if (!transient || attempt >= maxRetries) {
          return {
            kind: "failed",
            message,
            code,
            pausesBranch: transient || isAccountError(error),
            contextOverflow: !transient && isContextOverflowError(error),
          };
        }
        retryInMs = this.retryDelayMs(error, attempt);
        yield { type: "error", message, retryable: true, code };
      }
      yield { type: "status", phase: "retrying", retryInMs };
      try {
        await sleep(retryInMs, signal);
      } catch (error) {
        if (!signal?.aborted) throw error;
      }
      if (signal?.aborted) return { kind: "aborted" };
    }
  }

  private async *streamResponse(
    request: AdapterRequest,
    progress: { streamed: boolean },
    signal?: AbortSignal,
  ): EventStream<AdapterResponse> {
    const messageId = request.requestId;
    const queue = new AsyncEventQueue<LaneEvent>();
    const consumer = new AbortController();
    const linked = signal ? AbortSignal.any([signal, consumer.signal]) : consumer.signal;
    let settled = false;
    let phase: "waiting" | "thinking" | "responding" | undefined;
    const enter = (next: NonNullable<typeof phase>): void => {
      if (phase === next) return;
      phase = next;
      queue.push({ type: "status", phase: next });
    };
    const waiting = setTimeout(() => {
      if (!phase) enter("waiting");
    }, WAITING_STATUS_DELAY_MS);
    const work = (async () => {
      try {
        return await this.adapter.send(request, linked, ({ type, text, retryInMs }) => {
          if (type === "retrying") {
            phase = undefined;
            queue.push({ type: "status", phase: "retrying", retryInMs });
            return;
          }
          enter(type === "text" ? "responding" : "thinking");
          if (!text) return;
          progress.streamed = true;
          queue.push({ type: `${type}_delta`, messageId, text });
        });
      } finally {
        settled = true;
        queue.close();
      }
    })();
    work.catch(() => undefined);
    try {
      yield* queue.drain();
      return await work;
    } finally {
      clearTimeout(waiting);
      if (!settled) consumer.abort();
    }
  }

  private retryDelayMs(error: unknown, attempt: number): number {
    const { retryAfterMs } = asErrorShape(error);
    const base =
      typeof retryAfterMs === "number"
        ? retryAfterMs
        : (this.options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS) * 2 ** attempt;
    const jitter = 1 + RETRY_JITTER * (this.options.random ?? Math.random)();
    return Math.min(MAX_RETRY_DELAY_MS, Math.round(base * jitter));
  }

  private async *handleToolCalls(
    turnId: string,
    calls: readonly ToolCall[],
    usage: NormalizedUsage,
    signal?: AbortSignal,
  ): EventStream<void> {
    const decisions = calls.map((call) => this.branches.decide(call, calls.length));
    const first = calls[0]!;
    const control = decisions[0]!;
    if (control.kind !== "execute" && control.kind !== "reject" && !signal?.aborted) {
      const headBefore = this.tree.activeHeadId;
      try {
        yield* this.runControl(turnId, first, control, usage);
        return;
      } catch (error) {
        if (this.tree.activeHeadId !== headBefore) throw error;
        yield* this.commitResults(turnId, [
          {
            toolUseId: first.id,
            content: `${first.name} failed: ${errorMessage(error)}`,
            isError: true,
          },
        ]);
        return;
      }
    }

    const results = new Map<string, ToolResult>();
    const executed = new Map<string, RawToolOutput>();
    const unfoldBudget = new UnfoldBudget(calls.filter(({ name }) => name === "unfold").length);
    const runnable: ToolCall[] = [];
    for (const [index, call] of calls.entries()) {
      const decision = decisions[index]!;
      if (decision.kind === "reject") results.set(call.id, decision.result);
      else runnable.push(call);
    }
    for (const group of this.groupCalls(runnable)) {
      if (signal?.aborted) {
        for (const { id } of group) {
          results.set(id, {
            toolUseId: id,
            content: "Not executed: interrupted by user.",
            isError: true,
          });
        }
        continue;
      }
      yield* this.runGroup(group, async (call) => {
        if (call.name === "unfold") {
          const result = unfoldBudget.fit(await this.runUnfold(call), call.args["ref"]);
          results.set(call.id, result);
          return result;
        }
        const { rawText, media = [], ...details } = await this.executeTool(call, signal);
        const { saveMedia } = this.options;
        const output: RawToolOutput = {
          ...details,
          toolUseId: call.id,
          toolName: call.name,
          content: rawText,
          ...(saveMedia && media.length > 0 ? { media: media.map(saveMedia) } : {}),
        };
        executed.set(call.id, output);
        return details;
      });
    }
    const outputs = calls.flatMap(({ id }) => executed.get(id) ?? []);
    for (const result of await this.interceptOutputs(turnId, outputs, calls)) {
      results.set(result.toolUseId, result);
    }
    yield* this.commitResults(
      turnId,
      calls.map((call) => results.get(call.id)!),
      signal?.aborted ? [] : this.takeSteering(),
    );
  }

  private groupCalls(calls: readonly ToolCall[]): ToolCall[][] {
    const isSafe = (call: ToolCall): boolean =>
      this.options.tools.isConcurrencySafe?.(call) === true;
    const groups: ToolCall[][] = [];
    for (const call of calls) {
      const group = groups.at(-1);
      const joins =
        group !== undefined &&
        group.length < MAX_PARALLEL_CALLS &&
        isSafe(call) &&
        group.every(isSafe);
      if (joins) group.push(call);
      else groups.push([call]);
    }
    return groups;
  }

  private async *runGroup(
    calls: readonly ToolCall[],
    run: (call: ToolCall) => Promise<{ isError: boolean; exitCode?: number }>,
  ): EventStream<void> {
    const queue = new AsyncEventQueue<LaneEvent>();
    const work = Promise.all(
      calls.map(async (call) => {
        queue.push({ type: "tool_start", toolCallId: call.id, toolName: call.name });
        const startedAt = this.clock.now();
        const { isError, exitCode } = await run(call);
        const durationMs = this.clock.now() - startedAt;
        queue.push({ type: "tool_end", toolCallId: call.id, durationMs, isError, exitCode });
      }),
    ).finally(() => queue.close());
    work.catch(() => undefined);
    yield* queue.drain();
    await work;
  }

  private takeSteering(): string[] {
    const messages = this.options.getSteering?.() ?? [];
    return messages.map((message) => message.trim()).filter((message) => /^[^/]/.test(message));
  }

  private async *runControl(
    turnId: string,
    call: ToolCall,
    control: Exclude<CallDecision, { kind: "execute" | "reject" }>,
    usage: NormalizedUsage,
  ): EventStream<void> {
    if (control.kind === "branch") {
      const inputTokensAtFork = requestTokens(usage) - usage.outputTokens;
      const opened = await this.branches.openBranch(call, control.goal, inputTokensAtFork);
      this.recordToolResult(turnId, opened.toolResult);
      yield { type: "branch_event", branchId: opened.branch.branchId, action: "open" };
      yield { type: "tool_result", toolResult: opened.toolResult };
      return;
    }
    const outcome =
      control.kind === "fold"
        ? await this.branches.fold(call, control.summary)
        : await this.branches.discard(control.reason);
    yield* this.reportClose(turnId, outcome);
  }

  private async *autoFold(turnId: string, reason: string): EventStream<void> {
    yield* this.reportClose(turnId, await this.branches.autoFold(reason));
  }

  private async *reportClose(turnId: string, outcome: BranchCloseOutcome): EventStream<void> {
    this.recordToolResult(turnId, outcome.toolResult);
    yield {
      type: "branch_event",
      branchId: outcome.branchId,
      action: "close",
      exit: outcome.exit,
      renderedRef: outcome.renderedRef,
    };
    yield { type: "tool_result", toolResult: outcome.toolResult };
  }

  private async *pauseForAbort(): EventStream<string> {
    yield* this.pauseBranch();
    return "aborted";
  }

  private async *pauseBranch(): EventStream<void> {
    const paused = this.branches.pauseActiveBranch();
    if (paused) yield { type: "branch_event", branchId: paused.branchId, action: "pause" };
  }

  private async *commitResults(
    turnId: string,
    toolResults: ToolResult[],
    steering: readonly string[] = [],
  ): EventStream<void> {
    this.appendNode({ role: "user", text: steering.join("\n\n"), toolResults });
    for (const text of steering) this.recordEvent(turnId, { type: "user", text });
    for (const toolResult of toolResults) {
      this.recordToolResult(turnId, toolResult);
      yield { type: "tool_result", toolResult };
    }
  }

  private async executeTool(call: ToolCall, signal?: AbortSignal): Promise<ToolExecution> {
    try {
      return await this.options.tools.execute(call, signal);
    } catch (error) {
      return { rawText: `${call.name} failed: ${errorMessage(error)}`, isError: true };
    }
  }

  private async runUnfold(call: ToolCall): Promise<ToolResult> {
    try {
      if (!this.options.unfold) throw new Error("unfold is not available in this session");
      const result = await this.options.unfold(parseUnfoldArgs(call.args));
      return { toolUseId: call.id, content: formatUnfold(result), isError: false };
    } catch (error) {
      return {
        toolUseId: call.id,
        content: `unfold failed: ${errorMessage(error)}`,
        isError: true,
      };
    }
  }

  private async interceptOutputs(
    turnId: string,
    outputs: readonly RawToolOutput[],
    calls: readonly ToolCall[],
  ): Promise<ToolResult[]> {
    const { interceptOutput, interceptOutputBatch } = this.options;
    const failure = (output: RawToolOutput, error: unknown): ToolResult => ({
      toolUseId: output.toolUseId,
      content: `${output.toolName} ran, but its output could not be processed: ${errorMessage(error)}`,
      isError: true,
      exitCode: output.exitCode,
    });
    if (interceptOutputBatch && outputs.length > 0) {
      try {
        const intercepted = await interceptOutputBatch(outputs);
        if (intercepted.length !== outputs.length) throw new Error("interceptor dropped results");
        return intercepted.map((result, index) => ({
          ...result,
          toolUseId: outputs[index]!.toolUseId,
          ...(outputs[index]!.media ? { media: outputs[index]!.media } : {}),
        }));
      } catch (error) {
        return outputs.map((output) => failure(output, error));
      }
    }
    const results: ToolResult[] = [];
    for (const output of outputs) {
      const { toolName, content, toolUseId, isError, exitCode, command, path, capture } = output;
      if (!interceptOutput) {
        results.push({ toolUseId, content, isError, exitCode });
        continue;
      }
      try {
        const result = await interceptOutput(toolName, content, {
          toolUseId,
          turnId,
          callIndex: calls.findIndex((call) => call.id === toolUseId),
          callsInTurn: calls.length,
          isError,
          exitCode,
          command,
          path,
          capture,
        });
        results.push({ ...result, toolUseId });
      } catch (error) {
        results.push(failure(output, error));
      }
    }
    return results;
  }

  private acceptResponse(turnId: string, response: AdapterResponse): void {
    this.lastActiveAt = this.clock.now();
    const { text, toolCalls, rawProviderBlocks } = response;
    if (!text && toolCalls.length === 0 && rawProviderBlocks.length === 0) return;
    const node = this.appendNode(
      { role: "assistant", text, toolCalls: toolCalls.length > 0 ? toolCalls : undefined },
      rawProviderBlocks,
    );
    this.contextTokensAt.set(node.nodeId, requestTokens(response.usage));
    if (text) this.recordEvent(turnId, { type: "assistant_text", text });
  }

  private appendNode(irView: CanonicalMessageView, rawProviderBlocks?: unknown[]): ContextNode {
    const branch = this.branches.activeBranch;
    const node = this.tree.appendNode({
      parentId: this.tree.activeHeadId,
      irView,
      rawProviderBlocks,
      provider: this.provider,
      modelId: this.modelId,
      linkedBranchId: branch?.branchId,
    });
    if (branch) this.tree.moveHead("active", node.nodeId, irView.role);
    else this.tree.moveBothHeads(node.nodeId, irView.role);
    return node;
  }

  private settleInterruptedWork(turnId: string, message: string): void {
    const unanswered = this.tree.getUnansweredToolCallIds();
    if (unanswered.length > 0) {
      const toolResults = unanswered.map((toolUseId) => ({
        toolUseId,
        content: message,
        isError: true,
      }));
      this.appendNode({ role: "user", text: "", toolResults });
      for (const result of toolResults) this.recordToolResult(turnId, result);
    }
  }

  private finishTurn(turnId: string, stopReason: string): void {
    this.branches.pauseActiveBranch();
    const { seq } = this.recordEvent(turnId, { type: "turn_end", text: stopReason });
    this.estimatedTokens = this.estimateContextTokens();
    if (stopReason === "error" || stopReason === "aborted") return;
    this.lastSeenSeq = seq;
    this.recordProgress();
  }

  private recordProgress(): void {
    this.store.append({
      kind: "lane_update",
      laneId: this.id,
      lastSeenSeq: this.lastSeenSeq,
      lastActiveAt: this.lastActiveAt,
      estimatedTokens: this.estimatedTokens,
    });
  }

  private recordEvent(
    turnId: string,
    event: Pick<TurnEventRecord, "type"> &
      Partial<Omit<TurnEventRecord, "kind" | "laneId" | "turnId" | "schemaVersion" | "seq" | "ts">>,
  ): TurnEventRecord {
    return this.store.append({ kind: "turn_event", laneId: this.id, turnId, ...event });
  }

  private recordToolResult(turnId: string, result: ToolResult): void {
    this.recordEvent(turnId, {
      type: "tool_result",
      toolCallId: result.toolUseId,
      toolResult: result.content,
      isError: result.isError,
      artifactRefs: result.artifactRefs,
    });
  }

  private recordUsage(request: AdapterRequest, response: AdapterResponse): LaneEvent {
    const { usage } = response;
    const price = this.options.priceUsage?.(request, response) ?? {
      costUsd: 0,
      avoidableMissTokens: 0,
    };
    const alreadyRecorded = recordsOfKind(this.store, "usage_record").some(
      (record) => record.requestId === request.requestId,
    );
    if (!alreadyRecorded) {
      this.store.append({
        kind: "usage_record",
        laneId: this.id,
        requestId: request.requestId,
        provider: this.provider,
        modelId: this.modelId,
        inputUncached: usage.inputUncached,
        cacheWrite: usage.cacheWrite,
        cacheRead: usage.cacheRead,
        outputTokens: usage.outputTokens,
        contextTokens: usage.contextTokens,
        ttftMs: usage.ttftMs ?? 0,
        costUsd: price.costUsd,
        avoidableMissTokens: price.avoidableMissTokens,
        isTrunk: request.forkNodeId === undefined,
      });
    }
    return { type: "usage", usage, ...price };
  }

  get contextContent(): ContextContent {
    return {
      systemPrompt: this.systemPrompt,
      tools: this.tools,
      nodes: this.tree.getActivePath(),
      countText: (text) => this.adapter.estimateTokens(text),
      countMedia: ({ irView }) =>
        estimateMediaTokens([...(irView.media ?? []), ...(irView.toolResults ?? []).flatMap(({ media }) => media ?? [])]),
    };
  }

  private estimateContextTokens(): number {
    let tokens = 0;
    for (const node of this.tree.getActivePath().reverse()) {
      const measured = this.contextTokensAt.get(node.nodeId);
      if (measured !== undefined) return tokens + measured;
      tokens += this.estimateNodeTokens(node);
    }
    return tokens + this.staticTokens;
  }

  private estimateNodeTokens(node: ContextNode): number {
    const { media = [], toolResults = [] } = node.irView;
    const attached = [...media, ...toolResults.flatMap((result) => result.media ?? [])];
    return this.adapter.estimateTokens(nodeText(node)) + estimateMediaTokens(attached);
  }

  private async *compactIfNeeded(
    turnId: string,
    retention: Retention,
    incomingTokens = 0,
  ): EventStream<void> {
    const overBudget = (): boolean =>
      this.estimateContextTokens() + incomingTokens > this.contextBudgetTokens;
    if (!overBudget()) return;
    if (this.branches.activeBranch) {
      yield* this.autoFold(turnId, "context_budget");
      if (!overBudget()) return;
    }
    if (this.canCompact()) yield* this.compactWithStatus(retention);
  }

  private canCompact(): boolean {
    return this.tree.getTrunkPath().some((node) => node.role === "assistant");
  }

  private async *compactWithStatus(retention: Retention): EventStream<void> {
    yield { type: "status", phase: "compacting" };
    await this.compactEpoch(retention);
  }

  private findRetainedStart(nodes: readonly ContextNode[], retention: Retention): number {
    const earliest = nodes[0]!.epoch > 1 ? 2 : 1;
    const last = nodes.length - 1;
    if (retention === "pending_prompt") {
      return last >= earliest && isUserPrompt(nodes[last]!) ? last : nodes.length;
    }
    const limit = Math.min(MAX_RETAINED_TOKENS, this.contextBudgetTokens * RETAINED_BUDGET_SHARE);
    let start = nodes.length;
    let tokens = 0;
    for (let index = last; index >= earliest; index -= 1) {
      const node = nodes[index]!;
      tokens += this.estimateNodeTokens(node);
      if (tokens > limit) break;
      if (isUserPrompt(node)) start = index;
    }
    return start;
  }

  private async compactEpoch(retention: Retention, focus?: string): Promise<CompactionResult> {
    const nodes = this.tree.getTrunkPath();
    const head = nodes.at(-1)!;
    const artifact = await this.options.artifacts.writeArtifact({
      kind: "epoch",
      view: "text",
      refPrefix: "ep",
      content: renderNodesAsBranchText(nodes),
      rendererVersion: RENDERER_VERSION,
    });
    ensureArtifactRecorded(this.store, artifact);
    const foldSummaries: string[] = [];
    const negativeMemory: string[] = [];
    for (const record of recordsOfLane(this.store, this.id)) {
      if (record.kind !== "branch_close") continue;
      if (record.exit === "discard") negativeMemory.push(record.reason ?? record.summary);
      else foldSummaries.push(record.summary);
    }
    const retainedStart = this.findRetainedStart(nodes, retention);
    const summary = summarizeEpochDeterministic(
      nodes.slice(0, retainedStart),
      artifact.ref,
      foldSummaries,
      negativeMemory,
      { focus, fileNodes: this.tree.getEpochNodes(head.epoch) },
    );
    const newEpoch = head.epoch + 1;
    const root = this.tree.appendNode({
      parentId: null,
      epoch: newEpoch,
      irView: { role: "user", text: summary },
      provider: this.provider,
      modelId: this.modelId,
    });
    const newHead = this.copyWithoutProviderBlocks(nodes.slice(retainedStart), root);
    this.store.append({
      kind: "epoch_compact",
      laneId: this.id,
      newEpoch,
      previousHeadNodeId: head.nodeId,
      newRootNodeId: root.nodeId,
      epochArtifactRef: artifact.ref,
      summary,
    });
    this.tree.moveBothHeads(newHead.nodeId, `epoch ${newEpoch}`);
    return { epochArtifactRef: artifact.ref, summary };
  }

  private copyWithoutProviderBlocks(
    nodes: readonly ContextNode[],
    parent: ContextNode,
  ): ContextNode {
    return nodes.reduce(
      (previous, { irView, provider, modelId, linkedBranchId }) =>
        this.tree.appendNode({
          parentId: previous.nodeId,
          irView,
          provider,
          modelId,
          linkedBranchId,
        }),
      parent,
    );
  }
}
