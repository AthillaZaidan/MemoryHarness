export const SCHEMA_VERSION = 1 as const;
export const RENDERER_VERSION = 1 as const;

export interface Clock {
  now(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
};

export type Warmth = "likely_warm" | "likely_cold" | "unknown";

export type ArtifactKind = "output" | "branch" | "patch" | "capsule" | "epoch";

export type ArtifactView = "text" | "json_pretty";

export type BranchExit = "fold" | "inline" | "discard" | "auto_folded";

export interface NormalizedUsage {
  inputUncached: number;
  cacheWrite: number;
  cacheRead: number;
  outputTokens: number;
  contextTokens?: number;
  ttftMs?: number;
  raw?: unknown;
}

export function totalInputTokens(usage: NormalizedUsage): number {
  return usage.inputUncached + usage.cacheWrite + usage.cacheRead;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface MediaBlock {
  ref: string;
  mediaType: string;
  bytes: number;
  name?: string;
  pages?: number;
}

export interface ToolResult {
  toolUseId: string;
  content: string;
  isError: boolean;
  artifactRefs?: string[];
  exitCode?: number;
  bytes?: number;
  lines?: number;
  startLine?: number;
  media?: MediaBlock[];
}

export type MessageRole = "system" | "developer" | "user" | "assistant" | "tool";

export interface CanonicalMessageView {
  role: MessageRole;
  text: string;
  toolCalls?: ToolCall[];
  toolResults?: ToolResult[];
  media?: MediaBlock[];
}

export interface ContextNode {
  nodeId: string;
  parentId: string | null;
  laneId: string;
  epoch: number;
  role: MessageRole;
  irView: CanonicalMessageView;
  rawProviderBlocks: unknown[];
  provider: string;
  modelId: string;
  toolCallIds: string[];
  linkedBranchId?: string;
  artifactRefs?: string[];
}

export interface BranchBudget {
  maxSteps: number;
  maxTokens: number;
}

export interface BranchFoldSummary {
  findings: string[];
  rejected: string[];
  evidence: string[];
  openQuestions: string[];
}

export interface BranchState {
  branchId: string;
  laneId: string;
  forkNodeId: string;
  forkToolUseId: string;
  goal: string;
  entrySnapshotId: string;
  inputTokensAtFork: number;
  lastRequestTokens: number;
  stepsUsed: number;
  budget: BranchBudget;
  paused: boolean;
}

export interface ArtifactEntry {
  ref: string;
  kind: ArtifactKind;
  view: ArtifactView;
  relPath: string;
  sha256: string;
  bytes: number;
  lines: number;
  tool?: string;
  command?: string;
  exitCode?: number;
  previewSent?: string;
}

export interface WriteArtifactOptions {
  kind: ArtifactKind;
  view: ArtifactView;
  content: string | Uint8Array;
  viewText?: string;
  lines?: number;
  refPrefix?: "out" | "br" | "cap" | "ep";
  tool?: string;
  command?: string;
  exitCode?: number;
  previewSent?: string;
  rendererVersion?: number;
}

export interface RegisterArtifactOptions {
  ref: string;
  kind: ArtifactKind;
  view: ArtifactView;
  relPath: string;
  sha256: string;
  bytes: number;
  lines: number;
  tool?: string;
  command?: string;
  exitCode?: number;
  previewSent?: string;
}

export interface ArtifactStore {
  writeArtifact(options: WriteArtifactOptions): Promise<ArtifactEntry>;
  registerExisting(options: RegisterArtifactOptions): Promise<ArtifactEntry>;
  get(ref: string): ArtifactEntry | undefined;
  list(kind?: ArtifactKind): ArtifactEntry[];
  readViewText(ref: string): Promise<string>;
  resolveSafePath(ref: string): string;
}

export type UnfoldMode = "literal" | "fts" | "regex";

export interface UnfoldArgs {
  ref: string;
  pattern?: string;
  mode?: UnfoldMode;
  startLine?: number;
  endLine?: number;
  charOffset?: number;
}

export interface UnfoldResult {
  ref: string;
  view: ArtifactView | "multi";
  totalLines: number;
  totalChars: number;
  matched: boolean;
  mode?: UnfoldMode;
  outline?: string;
  content: string;
  nextStartLine?: number;
  nextCharOffset?: number;
}

export interface SnapshotNonGitEntry {
  relPath: string;
  status: "present" | "absent";
  backupRelPath?: string;
  postSha256?: string;
}

export interface SnapshotEntry {
  snapshotId: string;
  isGitRepo: boolean;
  treeSha?: string;
  changedFiles?: string[];
  nonGitBackups?: SnapshotNonGitEntry[];
  unknownChanges?: boolean;
}

export interface SnapshotDiffResult {
  entrySnapshotId: string;
  exitSnapshotId: string;
  isGitRepo: boolean;
  changedFiles: string[];
  unknownChanges: boolean;
  unifiedDiff: string;
  diffArtifactRef?: string;
  caveats: string[];
}

export interface RestoreOptions {
  force?: boolean;
  conflictReason?: string;
}

export interface RestoreResult {
  restored: string[];
  skipped: { path: string; reason: string }[];
  hasUnknownChanges: boolean;
}

export interface SnapshotService {
  capture(label: string): Promise<SnapshotEntry>;
  restore?(
    fromSnapshotId: string,
    toSnapshotId: string,
    options?: RestoreOptions,
  ): Promise<RestoreResult>;
  diff(
    entrySnapshotId: string,
    exitSnapshotId: string,
    options?: { namesOnly?: boolean },
  ): Promise<SnapshotDiffResult>;
  listChangedFiles(sinceSnapshotId: string): Promise<string[] | "unknown">;
  verifySnapshotObjects?(snapshotId: string): { ok: true } | { ok: false; missing: string[] };
}

interface SessionRecordBase {
  schemaVersion: typeof SCHEMA_VERSION;
  seq: number;
  ts: string;
}

export interface SessionInitRecord extends SessionRecordBase {
  kind: "session_init";
  sessionId: string;
  projectRoot: string;
  isGitRepo: boolean;
  rendererVersion: typeof RENDERER_VERSION;
  parentSessionId?: string;
  forkedFrom?: {
    sessionId: string;
    seq: number;
  };
}

export type AgentOutcome = "done" | "failed" | "stopped";
export type AgentStatus = "queued" | "running" | AgentOutcome;

export interface AgentStartRecord extends SessionRecordBase {
  kind: "agent_start";
  agentId: string;
  ownerId: string;
  depth: number;
  sessionId: string;
  description: string;
  definition: string;
  lane: string;
  modelId: string;
  isUserLed?: boolean;
  copy?: "merge" | "keep";
  queuedPrompt?: string;
}

export interface AgentFinishRecord extends SessionRecordBase {
  kind: "agent_finish";
  agentId: string;
  status: AgentOutcome;
  report: string;
  requests: number;
  costUsd: number;
}

export interface LaneCreateRecord extends SessionRecordBase {
  kind: "lane_create";
  laneId: string;
  laneKind: "api" | "cli";
  provider: string;
  modelId: string;
  effort: string;
  systemPrompt: string;
  toolsJson: string;
  ttlMs: number;
  contextBudgetTokens: number;
  endpoint?: string;
}

export interface LaneConfigRecord extends SessionRecordBase {
  kind: "lane_config";
  laneId: string;
  systemPrompt: string;
  toolsJson: string;
  effort?: string;
}

export interface LaneUpdateRecord extends SessionRecordBase {
  kind: "lane_update";
  laneId: string;
  vendorSessionId?: string;
  lastSeenSeq: number;
  lastActiveAt: number;
  estimatedTokens: number;
}

export type TurnEventType =
  | "user"
  | "assistant_text"
  | "tool_call"
  | "tool_result"
  | "turn_end";

export interface TurnEventRecord extends SessionRecordBase {
  kind: "turn_event";
  laneId: string;
  turnId: string;
  type: TurnEventType;
  text?: string;
  toolName?: string;
  toolCallId?: string;
  toolArgs?: Record<string, unknown>;
  toolResult?: string;
  isError?: boolean;
  artifactRefs?: string[];
}

export interface NodeAppendRecord extends SessionRecordBase {
  kind: "node_append";
  nodeId: string;
  parentId: string | null;
  laneId: string;
  epoch: number;
  role: MessageRole;
  irView: CanonicalMessageView;
  rawProviderBlocks: unknown[];
  provider: string;
  modelId: string;
  toolCallIds: string[];
  linkedBranchId?: string;
  artifactRefs?: string[];
}

export interface HeadMoveRecord extends SessionRecordBase {
  kind: "head_move";
  laneId: string;
  target: "trunk" | "active";
  nodeId: string;
  reason: string;
}

export interface BranchOpenRecord extends SessionRecordBase {
  kind: "branch_open";
  branchId: string;
  laneId: string;
  forkNodeId: string;
  forkToolUseId: string;
  goal: string;
  entrySnapshotId: string;
  inputTokensAtFork: number;
  budget: BranchBudget;
}

export interface BranchCloseRecord extends SessionRecordBase {
  kind: "branch_close";
  branchId: string;
  laneId: string;
  exit: BranchExit;
  exitSnapshotId: string;
  diffArtifactRef?: string;
  renderedRef: string;
  rendererVersion: typeof RENDERER_VERSION;
  summary: string;
  reason?: string;
  trunkResultNodeId: string;
}

export interface LaneSwitchRecord extends SessionRecordBase {
  kind: "lane_switch";
  fromLaneId?: string;
  toLaneId: string;
  mode: "switch" | "borrow" | "return" | "fresh_after_switch";
  returnStrategy?: "resume_delta" | "fresh_capsule";
  capsuleRef?: string;
  lastSeenSeq: number;
  snapshotId: string;
  isDeferred?: boolean;
}

export interface SnapshotRecord extends SessionRecordBase {
  kind: "snapshot_record";
  snapshotId: string;
  isGitRepo: boolean;
  treeSha?: string;
  changedFiles?: string[];
  nonGitBackups?: SnapshotNonGitEntry[];
  unknownChanges?: boolean;
}

export interface ArtifactRegisterRecord extends SessionRecordBase {
  kind: "artifact_register";
  ref: string;
  artifactKind: ArtifactKind;
  view: ArtifactView;
  relPath: string;
  sha256: string;
  bytes: number;
  lines: number;
  tool?: string;
  command?: string;
  exitCode?: number;
  previewSent?: string;
}

export interface UsageRecord extends SessionRecordBase {
  kind: "usage_record";
  laneId: string;
  requestId: string;
  provider: string;
  modelId: string;
  inputUncached: number;
  cacheWrite: number;
  cacheRead: number;
  outputTokens: number;
  contextTokens?: number;
  ttftMs: number;
  costUsd: number;
  avoidableMissTokens: number;
  isTrunk?: boolean;
}

export interface EpochCompactRecord extends SessionRecordBase {
  kind: "epoch_compact";
  laneId: string;
  newEpoch: number;
  previousHeadNodeId: string;
  newRootNodeId: string;
  epochArtifactRef: string;
  summary: string;
}

export interface TurnStartRecord extends SessionRecordBase {
  kind: "turn_start";
  laneId: string;
  turn: string;
  text: string;
  snapshotId?: string;
}

export interface TurnFinishRecord extends SessionRecordBase {
  kind: "turn_finish";
  laneId: string;
  turn: string;
  snapshotId?: string;
}

export interface RewindRecord extends SessionRecordBase {
  kind: "rewind";
  laneId: string;
  turn: string;
  direction: "undo" | "redo";
  fromSeq: number;
  toSeq: number;
  isDropped?: boolean;
}

export type SessionRecord =
  | AgentStartRecord
  | AgentFinishRecord
  | SessionInitRecord
  | LaneCreateRecord
  | LaneConfigRecord
  | LaneUpdateRecord
  | TurnEventRecord
  | NodeAppendRecord
  | HeadMoveRecord
  | BranchOpenRecord
  | BranchCloseRecord
  | LaneSwitchRecord
  | SnapshotRecord
  | ArtifactRegisterRecord
  | UsageRecord
  | EpochCompactRecord
  | TurnStartRecord
  | TurnFinishRecord
  | RewindRecord;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type SessionRecordInput = DistributiveOmit<
  SessionRecord,
  "schemaVersion" | "seq" | "ts"
>;

export interface SessionStore {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly projectRoot: string;
  append<T extends SessionRecordInput>(
    record: T,
  ): Extract<SessionRecord, { kind: T["kind"] }>;
  getRecords(): readonly SessionRecord[];
  getLastSeq(): number;
  getRecordsSince(seq: number): readonly SessionRecord[];
  close(): Promise<void>;
}

export interface ProviderProfile {
  provider: string;
  modelId: string;
  minPrefixTokens: number;
  maxBreakpoints: number;
  lookbackPositions: number;
  trailingUncachedTokens: number;
  cacheReadMultiplier: number;
  cacheWriteMultiplier: number;
  cacheWriteLongMultiplier?: number;
  defaultTtlMs: number;
  roundingQuantumTokens: number;
  supportsExplicitBreakpoints: boolean;
}

export interface AdapterRequest {
  requestId: string;
  laneId: string;
  modelId: string;
  effort: string;
  systemPrompt: string;
  tools: readonly ToolDefinition[];
  nodes: readonly ContextNode[];
  forkNodeId?: string;
  serializedPayload: string;
  headers?: Record<string, string>;
  loadMedia?: (ref: string) => string | undefined;
}

export interface AdapterResponse {
  requestId: string;
  provider: string;
  modelId: string;
  stopReason: "end_turn" | "tool_use" | "max_tokens" | "refusal" | "error";
  text: string;
  toolCalls: ToolCall[];
  rawProviderBlocks: unknown[];
  usage: NormalizedUsage;
}

export interface AdapterDelta {
  type: "text" | "thinking" | "retrying";
  text: string;
  retryInMs?: number;
}

export interface ProviderAdapter {
  readonly provider: string;
  readonly profile: ProviderProfile;
  formatRequest(params: {
    requestId: string;
    laneId: string;
    modelId: string;
    effort: string;
    systemPrompt: string;
    tools: readonly ToolDefinition[];
    nodes: readonly ContextNode[];
    forkNodeId?: string;
    loadMedia?: (ref: string) => string | undefined;
  }): AdapterRequest;
  send(
    request: AdapterRequest,
    signal?: AbortSignal,
    onDelta?: (delta: AdapterDelta) => void,
  ): Promise<AdapterResponse>;
  parseResponse(raw: unknown, requestId: string, modelId: string): AdapterResponse;
  estimateTokens(text: string): number;
  supportsMedia?(mediaType: string): boolean | Promise<boolean>;
  dispose?(): void;
}

export interface LaneTurnInput {
  text: string;
  typed?: string;
  context?: string;
  media?: MediaBlock[];
  capsuleRef?: string;
  deltaText?: string;
  changedFiles?: string[];
}

export type LaneEvent =
  | { type: "text"; text: string; messageId?: string }
  | {
      type: "status";
      phase: "waiting" | "thinking" | "responding" | "compacting" | "retrying";
      retryInMs?: number;
    }
  | { type: "text_delta"; messageId: string; text: string }
  | { type: "thinking_delta"; messageId: string; text: string }
  | { type: "message_reset"; messageId: string }
  | { type: "tool_start"; toolCallId: string; toolName: string }
  | {
      type: "tool_end";
      toolCallId: string;
      durationMs: number;
      isError: boolean;
      exitCode?: number;
    }
  | { type: "branch_progress"; branchId: string; step: number; maxSteps: number }
  | { type: "tool_call"; toolCall: ToolCall }
  | { type: "tool_result"; toolResult: ToolResult }
  | {
      type: "branch_event";
      branchId: string;
      action: "open" | "close" | "pause";
      exit?: BranchExit;
      renderedRef?: string;
    }
  | { type: "usage"; usage: NormalizedUsage; costUsd: number; avoidableMissTokens: number }
  | { type: "turn_end"; stopReason: string; lastSeq: number }
  | { type: "error"; message: string; retryable: boolean; code?: string };

export interface Lane {
  readonly id: string;
  readonly kind: "api" | "cli";
  readonly provider: string;
  readonly modelId: string;
  readonly ttlMs: number;
  readonly contextBudgetTokens: number;
  vendorSessionId?: string;
  lastSeenSeq: number;
  lastActiveAt: number;
  estimatedTokens: number;
  warmth(now?: number): Warmth;
  runTurn(input: LaneTurnInput, signal?: AbortSignal): AsyncIterable<LaneEvent>;
  supportsMedia?(mediaType: string): boolean | Promise<boolean>;
  reload?(): void;
  compactNow?(focus?: string): Promise<{ epochArtifactRef: string; summary: string } | null>;
  close?(): void;
}

export interface Capsule {
  ref: string;
  compiledAtSeq: number;
  text: string;
  cliRenderedText?: string;
  constraints: string[];
  objective: string;
  foldSummaries: string[];
  negativeMemory: string[];
  changedFiles: string[];
  diffRef?: string;
  recentCommands: string[];
  recallRefs: string[];
  modelSection?: {
    goal: string;
    decisions: string[];
    rejected: string[];
    nextStep: string;
  };
}

export interface DeltaPayload {
  sinceSeq: number;
  toSeq: number;
  text: string;
  cliRenderedText?: string;
  changedFiles: string[] | "unknown";
  diffRef?: string;
  turnEventsCount: number;
  branchCloses: string[];
  recallRefs: string[];
}

export type PermissionMode = "ask" | "auto-read" | "allow-session" | "yolo";

export type PermissionAccess = "read" | "write" | "execute" | "network" | "external";

export interface PermissionRequest {
  toolName: string;
  target: string;
  reason: string;
  args: Record<string, unknown>;
  grantScope?: string;
  preview?: { diff: string; added: number; removed: number };
  access?: PermissionAccess;
  subjects?: readonly string[];
  agent?: string;
  signal?: AbortSignal;
}

export type PermissionDecision = "allow" | "allow_session" | "allow_project" | "deny";

export interface PermissionPolicy {
  check(req: PermissionRequest): Promise<PermissionDecision>;
}

export interface TokenRates {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheWrite5mPerMTok: number;
  cacheWrite1hPerMTok?: number;
  cacheReadPerMTok: number;
}

export interface PricingEntry extends TokenRates {
  provider: string;
  modelId: string;
  contextWindowTokens?: number;
  longPrompt?: TokenRates & { aboveTokens: number };
  cacheWriteEffectiveDate?: string;
  cacheWriteBeforeDatePerMTok?: number;
  verifiedAt: string;
  notes?: string;
}

export interface PricingTable {
  updatedAt: string;
  currency: "USD";
  models: Record<string, PricingEntry>;
}
