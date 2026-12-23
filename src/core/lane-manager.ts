import { CapsuleCompiler, HARNESS_TEXT_PREFIX, TAKE_OVER_NOTE, type ModelSection } from "./capsule.js";
import { ensureSnapshotRecorded, visibleRecords } from "./session-store.js";
import { truncateText } from "./summarizer.js";
import { TurnHistory, type RewindOptions, type RewindResult } from "./turn-history.js";
import {
  systemClock,
  type ArtifactStore,
  type Clock,
  type Lane,
  type LaneEvent,
  type LaneSwitchRecord,
  type LaneTurnInput,
  type SessionRecord,
  type SessionStore,
  type SnapshotService,
  type Warmth,
} from "./types.js";

export const DEFAULT_COLD_RESUME_MAX_TOKENS = 30_000;

const UNAVAILABLE_SNAPSHOT_ID = "snap_unavailable";
const MAX_BORROWED_ANSWER_CHARS = 8_000;
const MAX_TASK_ECHO_CHARS = 500;
const DEFAULT_CONTINUE_TEXT = `${HARNESS_TEXT_PREFIX}Continue the task from the handoff above.`;
const UNACCEPTED_STOP_REASONS: ReadonlySet<string> = new Set(["error", "aborted"]);

export type ReturnStrategy = "resume_delta" | "fresh_capsule";
export type SwitchMode = "switch" | "borrow" | "return";
export type LaneFactory = (laneId: string) => Lane | Promise<Lane>;

export interface LaneRegistration {
  lane?: Lane;
  createLane?: LaneFactory;
}

export interface LaneManagerOptions {
  store: SessionStore;
  artifacts: ArtifactStore;
  snapshots: SnapshotService;
  compiler?: CapsuleCompiler;
  clock?: Clock;
  coldResumeMaxTokens?: number;
  hasPendingToolUse?: (lane: Lane) => boolean;
  estimateTokens?: (text: string) => number;
  onNotice?: (notice: string) => void;
}

export interface TransferOptions {
  signal?: AbortSignal;
  onEvent?: (event: LaneEvent, lane: Lane) => void;
  forceStrategy?: ReturnStrategy;
  optionalModelEnrichment?: () => Promise<ModelSection | undefined>;
}

export interface SwitchOptions extends TransferOptions {
  text?: string;
}

export interface SwitchCostEstimate {
  fromLaneId: string;
  targetLaneId: string;
  mode: SwitchMode;
  rawTranscriptTokens: number;
  capsuleTokens: number;
  deltaTokens: number;
  targetEstimatedTokens: number;
  warmth: Warmth;
  returnStrategy: ReturnStrategy;
  summary: string;
}

export interface TransferResult {
  accepted: boolean;
  laneId: string;
  returnStrategy: ReturnStrategy;
  stopReason: string;
  text: string;
  capsuleRef?: string;
  error?: string;
}

export interface DeferredSwitch {
  laneId: string;
  returnStrategy: ReturnStrategy;
}

export interface BorrowResult {
  accepted: boolean;
  answer: string;
  borrowed: TransferResult;
  returned?: TransferResult;
}

interface LaneSlot {
  key: string;
  lane?: Lane;
  createLane?: LaneFactory;
  candidate?: Lane;
}

interface TurnOutcome {
  accepted: boolean;
  stopReason: string;
  text: string;
  error?: string;
}

interface TransferPlan {
  slot: LaneSlot;
  from: Lane;
  strategy: ReturnStrategy;
  mode: LaneSwitchRecord["mode"];
  text: string;
  excludeLaneIds?: string[];
}

export function chooseReturnStrategy(params: {
  warmth: Warmth;
  estimatedTokens: number;
  contextBudgetTokens: number;
  coldResumeMaxTokens?: number;
}): ReturnStrategy {
  const { warmth, estimatedTokens, contextBudgetTokens } = params;
  if (estimatedTokens > contextBudgetTokens) return "fresh_capsule";
  if (warmth === "likely_warm") return "resume_delta";
  const limit = params.coldResumeMaxTokens ?? DEFAULT_COLD_RESUME_MAX_TOKENS;
  return estimatedTokens <= limit ? "resume_delta" : "fresh_capsule";
}

function isUnused(lane: Lane): boolean {
  return lane.lastSeenSeq === 0 && lane.lastActiveAt === 0;
}

function formatCount(tokens: number): string {
  return tokens.toLocaleString("en-US");
}

export class LaneManager {
  private readonly options: LaneManagerOptions;
  private readonly store: SessionStore;
  private readonly compiler: CapsuleCompiler;
  private readonly clock: Clock;
  private readonly history: TurnHistory;
  private readonly slots = new Map<string, LaneSlot>();
  private readonly startSeq: number;
  private activeKeyValue: string | undefined;
  private busy = false;

  constructor(options: LaneManagerOptions) {
    this.options = options;
    this.store = options.store;
    this.compiler = options.compiler ?? new CapsuleCompiler();
    this.clock = options.clock ?? systemClock;
    this.startSeq = options.store.getLastSeq();
    this.history = new TurnHistory({
      store: options.store,
      snapshots: options.snapshots,
      capture: async (label) =>
        (await this.captureSnapshot(label)) ? this.latestSnapshotId() : undefined,
    });
  }

  get activeKey(): string | undefined {
    return this.activeKeyValue;
  }

  get activeLane(): Lane | undefined {
    return this.activeKeyValue === undefined ? undefined : this.slots.get(this.activeKeyValue)?.lane;
  }

  getLane(key: string): Lane | undefined {
    return this.slots.get(key)?.lane;
  }

  listLanes(): { key: string; lane?: Lane }[] {
    return [...this.slots.values()].map(({ key, lane }) => ({ key, lane }));
  }

  register(key: string, { lane, createLane }: LaneRegistration): void {
    if (this.slots.has(key)) throw new Error(`Lane ${key} is already registered`);
    if (!lane && !createLane) throw new Error(`Lane ${key} needs a lane or a createLane factory`);
    if (lane) this.adopt(lane);
    this.slots.set(key, { key, lane, createLane });
  }

  async activate(key: string): Promise<Lane> {
    if (this.busy) throw new Error("A lane is still running a turn");
    if (this.activeKeyValue !== undefined && this.activeKeyValue !== key) {
      throw new Error("A lane is already active; use switchTo");
    }
    const slot = this.requireSlot(key);
    if (!slot.lane) {
      slot.lane = await this.createFresh(slot);
      this.adopt(slot.lane);
    }
    if (this.latestSnapshotId() === undefined && !(await this.captureSnapshot("session_start"))) {
      this.recordUnavailableBaseline();
    }
    this.activeKeyValue = key;
    return slot.lane;
  }

  async *runTurn(
    input: LaneTurnInput,
    signal?: AbortSignal,
  ): AsyncGenerator<LaneEvent, void, undefined> {
    const lane = this.requireActive().lane;
    if (this.busy) throw new Error("A lane is still running a turn");
    this.busy = true;
    try {
      const handOver = await this.composeHandOver(lane, input);
      const turn = await this.history.begin(lane.id, input.typed ?? input.text);
      let isCaptured = false;
      try {
        isCaptured = (yield* this.drive(lane, { ...input, ...handOver }, signal)).accepted;
      } finally {
        await this.history.finish(lane.id, turn, isCaptured ? this.latestSnapshotId() : undefined);
      }
    } finally {
      this.busy = false;
    }
  }

  undo(options?: RewindOptions): Promise<RewindResult | undefined> {
    return this.rewind("undo", options);
  }

  redo(options?: RewindOptions): Promise<RewindResult | undefined> {
    return this.rewind("redo", options);
  }

  private rewind(direction: "undo" | "redo", options?: RewindOptions): Promise<RewindResult | undefined> {
    const { lane } = this.requireActive();
    if (this.busy) throw new Error("A lane is still running a turn");
    if (!lane.reload) {
      throw new Error(`Lane ${lane.id} cannot ${direction}: its vendor CLI holds the transcript`);
    }
    return this.exclusively(async () => {
      const result = await this.history[direction](lane.id, options);
      if (result) lane.reload!();
      return result;
    });
  }

  async estimateSwitchCost(params: {
    fromLaneId: string;
    targetLaneId: string;
    mode: SwitchMode;
  }): Promise<SwitchCostEstimate> {
    const { mode } = params;
    const from = this.findLane(params.fromLaneId);
    const target = this.findLane(params.targetLaneId);
    if (!from.lane) throw new Error(`Lane ${params.fromLaneId} has not been started`);
    const { lane } = target;
    const { artifacts, snapshots } = this.options;
    const sources = {
      store: this.store,
      artifacts,
      snapshots,
      targetKind: lane?.kind ?? from.lane.kind,
    };
    const capsuleTokens = this.countTokens(await this.compiler.previewCapsuleText(sources));
    const deltaTokens = this.countTokens(
      await this.compiler.previewDeltaText({
        ...sources,
        sinceSeq: lane?.lastSeenSeq ?? 0,
        sinceSnapshotId: lane && this.lastActiveSnapshotId(lane, lane.lastSeenSeq),
        excludeLaneIds: lane ? [lane.id] : [],
      }),
    );
    const rawTranscriptTokens = this.estimateTranscript(from.lane);
    const warmth = lane?.warmth(this.clock.now()) ?? "unknown";
    const targetEstimatedTokens = lane?.estimatedTokens ?? 0;
    const returnStrategy = mode === "borrow" ? "fresh_capsule" : this.recommend(lane);
    const chosen =
      returnStrategy === "resume_delta"
        ? `resume + delta ~${formatCount(deltaTokens)} tok`
        : `fresh lane + capsule ~${formatCount(capsuleTokens)} tok`;
    return {
      fromLaneId: from.lane.id,
      targetLaneId: lane?.id ?? target.key,
      mode,
      rawTranscriptTokens,
      capsuleTokens,
      deltaTokens,
      targetEstimatedTokens,
      warmth,
      returnStrategy,
      summary: `${mode} ${from.key} -> ${target.key}: ${chosen} (raw transcript ~${formatCount(rawTranscriptTokens)} tok; target ${warmth}, ~${formatCount(targetEstimatedTokens)} tok held)`,
    };
  }

  async switchTo(targetKey: string, opts: SwitchOptions = {}): Promise<TransferResult> {
    const { slot, primary } = this.prepareTransfer(targetKey);
    return this.exclusively(async () => {
      const result = await this.transfer(
        {
          slot,
          from: primary.lane,
          strategy: opts.forceStrategy ?? this.recommend(slot.lane),
          mode: "switch",
          text: opts.text ?? DEFAULT_CONTINUE_TEXT,
        },
        opts,
      );
      if (result.accepted) this.activeKeyValue = targetKey;
      return result;
    });
  }

  async switchBeforeNextTurn(
    targetKey: string,
    { forceStrategy }: Pick<SwitchOptions, "forceStrategy"> = {},
  ): Promise<DeferredSwitch | undefined> {
    const { slot, primary } = this.prepareTransfer(targetKey);
    return this.exclusively(async () => {
      const returnStrategy = forceStrategy ?? this.recommend(slot.lane);
      const previous = slot.lane;
      const { lane, resumes } = await this.chooseLane(slot, returnStrategy);
      if (!lane.reload) return undefined;
      this.adopt(lane);
      slot.lane = lane;
      if (slot.candidate === lane) slot.candidate = undefined;
      const strategy: ReturnStrategy = resumes ? "resume_delta" : "fresh_capsule";
      this.store.append({
        kind: "lane_switch",
        fromLaneId: primary.lane.id,
        toLaneId: lane.id,
        mode: previous && previous !== lane ? "fresh_after_switch" : "switch",
        returnStrategy: strategy,
        lastSeenSeq: lane.lastSeenSeq,
        snapshotId: this.latestSnapshotId() ?? "none",
        isDeferred: true,
      });
      this.activeKeyValue = targetKey;
      return { laneId: lane.id, returnStrategy: strategy };
    });
  }

  async borrow(borrowKey: string, task: string, opts: TransferOptions = {}): Promise<BorrowResult> {
    if (!task.trim()) throw new Error("borrow requires a non-empty task");
    const { slot, primary } = this.prepareTransfer(borrowKey);
    return this.exclusively(async () => {
      const borrowed = await this.transfer(
        {
          slot,
          from: primary.lane,
          strategy: "fresh_capsule",
          mode: "borrow",
          text: `${HARNESS_TEXT_PREFIX}Scoped task from another model. Complete only this and reply with a compact answer:\n${task}`,
        },
        opts,
      );
      if (!borrowed.accepted) return { accepted: false, answer: "", borrowed };
      const helper = slot.lane!;
      const answer = truncateText(
        borrowed.text.trim() || `(no answer text; stop reason ${borrowed.stopReason})`,
        MAX_BORROWED_ANSWER_CHARS,
      );
      const returned = await this.transfer(
        {
          slot: primary,
          from: helper,
          strategy: opts.forceStrategy ?? this.recommend(primary.lane),
          mode: "return",
          text: `${HARNESS_TEXT_PREFIX}Borrowed answer from ${helper.modelId} for the task ${JSON.stringify(truncateText(task, MAX_TASK_ECHO_CHARS))}:\n${answer}`,
          excludeLaneIds: [helper.id],
        },
        { signal: opts.signal, onEvent: opts.onEvent },
      );
      return { accepted: returned.accepted, answer, borrowed, returned };
    });
  }

  private async transfer(plan: TransferPlan, opts: TransferOptions): Promise<TransferResult> {
    const { slot, from, strategy, text } = plan;
    const { artifacts, snapshots } = this.options;
    const previous = slot.lane;
    const returnStrategy: ReturnStrategy = strategy === "resume_delta" && previous !== undefined ? "resume_delta" : "fresh_capsule";
    if (opts.signal?.aborted) {
      return {
        accepted: false,
        laneId: previous?.id ?? slot.key,
        returnStrategy,
        stopReason: "aborted",
        text: "",
        error: "Aborted before the lane started",
      };
    }
    const { lane, resumes } = await this.chooseLane(slot, strategy);
    const input: LaneTurnInput = { text };
    if (resumes) Object.assign(input, await this.composeDelta(lane, lane.lastSeenSeq, plan.excludeLaneIds));
    else {
      const sources = { store: this.store, artifacts, snapshots, targetKind: lane.kind };
      const canEnrich = from.warmth(this.clock.now()) === "likely_warm";
      const capsule = await this.compiler.compileCapsule({
        ...sources,
        optionalModelEnrichment: canEnrich ? opts.optionalModelEnrichment : undefined,
      });
      input.capsuleRef = capsule.ref;
    }

    const turn = this.drive(lane, input, opts.signal);
    let step = await turn.next();
    try {
      while (!step.done) {
        opts.onEvent?.(step.value, lane);
        step = await turn.next();
      }
    } catch (error) {
      await turn.return({ accepted: false, stopReason: "aborted", text: "" });
      this.settleRejected(slot, lane);
      throw error;
    }
    const outcome = step.value;
    if (outcome.accepted) {
      this.adopt(lane);
      slot.lane = lane;
      if (slot.candidate === lane) slot.candidate = undefined;
      this.store.append({
        kind: "lane_switch",
        fromLaneId: from.id,
        toLaneId: lane.id,
        mode: plan.mode === "switch" && previous && previous !== lane ? "fresh_after_switch" : plan.mode,
        returnStrategy,
        capsuleRef: input.capsuleRef,
        lastSeenSeq: lane.lastSeenSeq,
        snapshotId: this.latestSnapshotId() ?? "none",
      });
    } else {
      this.settleRejected(slot, lane);
    }
    return {
      ...outcome,
      laneId: lane.id,
      returnStrategy,
      capsuleRef: input.capsuleRef,
    };
  }

  private async chooseLane(
    slot: LaneSlot,
    strategy: ReturnStrategy,
  ): Promise<{ lane: Lane; resumes: boolean }> {
    const previous = slot.lane;
    if (previous && strategy === "resume_delta") return { lane: previous, resumes: true };
    if (previous && isUnused(previous)) return { lane: previous, resumes: false };
    return { lane: (slot.candidate ??= await this.createFresh(slot)), resumes: false };
  }

  private async composeDelta(
    lane: Lane,
    sinceSeq: number,
    excludeLaneIds: readonly string[] = [],
  ): Promise<Pick<LaneTurnInput, "deltaText" | "changedFiles">> {
    const { artifacts, snapshots } = this.options;
    const { text, changedFiles } = await this.compiler.compileDelta({
      store: this.store,
      artifacts,
      snapshots,
      targetKind: lane.kind,
      sinceSeq,
      sinceSnapshotId: this.lastActiveSnapshotId(lane, sinceSeq),
      excludeLaneIds: [lane.id, ...excludeLaneIds],
    });
    return { deltaText: text, ...(changedFiles === "unknown" ? {} : { changedFiles }) };
  }

  get unprovenSwitchFrom(): string | undefined {
    const id = this.activeLane?.id;
    const records = visibleRecords(this.store);
    const at = records.findLastIndex((record) => record.kind === "lane_switch" && record.toLaneId === id);
    const change = records[at];
    if (change?.kind !== "lane_switch" || !change.isDeferred) return undefined;
    const hasCompleted = records
      .slice(at + 1)
      .some(
        (record) =>
          record.kind === "turn_event" &&
          record.laneId === id &&
          record.type === "turn_end" &&
          !UNACCEPTED_STOP_REASONS.has(record.text ?? ""),
      );
    if (hasCompleted) return undefined;
    return [...this.slots.values()].find(({ lane }) => lane?.id === change.fromLaneId)?.key;
  }

  private async composeHandOver(lane: Lane, { context }: LaneTurnInput): Promise<Partial<LaneTurnInput>> {
    const records = visibleRecords(this.store);
    const at = records.findLastIndex(
      (record) => record.kind === "lane_switch" && record.toLaneId === lane.id,
    );
    const change = records[at];
    if (change?.kind !== "lane_switch" || !change.isDeferred) return {};
    const isMessage = (record: SessionRecord, isOwn: boolean): boolean =>
      record.kind === "turn_event" && record.type === "user" && (record.laneId === lane.id) === isOwn;
    if (records.slice(at + 1).some((record) => isMessage(record, true))) return {};
    const resumes = change.returnStrategy === "resume_delta";
    const since = resumes ? change.lastSeenSeq : 0;
    if (!records.some((record) => record.seq > since && isMessage(record, false))) return {};
    const note = { context: [TAKE_OVER_NOTE, context].filter(Boolean).join("\n\n") };
    if (resumes) return { ...(await this.composeDelta(lane, since)), ...note };
    const { artifacts, snapshots } = this.options;
    const { ref } = await this.compiler.compileCapsule({
      store: this.store,
      artifacts,
      snapshots,
      targetKind: lane.kind,
    });
    return { capsuleRef: ref, ...note };
  }

  private settleRejected(slot: LaneSlot, lane: Lane): void {
    if (slot.candidate !== lane || !this.hasCalledTools(lane)) return;
    this.adopt(lane);
    slot.candidate = undefined;
  }

  private hasCalledTools(lane: Lane): boolean {
    return this.store
      .getRecords()
      .some(
        (record) =>
          record.kind === "turn_event" && record.type === "tool_call" && record.laneId === lane.id,
      );
  }

  private async *drive(
    lane: Lane,
    input: LaneTurnInput,
    signal?: AbortSignal,
  ): AsyncGenerator<LaneEvent, TurnOutcome, undefined> {
    const startSeq = this.store.getLastSeq();
    let text = "";
    let error: string | undefined;
    let end: Extract<LaneEvent, { type: "turn_end" }> | undefined;
    try {
      for await (const event of lane.runTurn(input, signal)) {
        if (event.type === "text") text = event.text;
        else if (event.type === "error" && !event.retryable) error = event.message;
        else if (event.type === "turn_end") end = event;
        yield event;
      }
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
      end = undefined;
      yield { type: "error", message: error, retryable: false, code: "lane_failure" };
    }
    if (!end || UNACCEPTED_STOP_REASONS.has(end.stopReason)) {
      const stopReason = end?.stopReason ?? "error";
      return { accepted: false, stopReason, text, error: error ?? `Turn ended with ${stopReason}` };
    }
    this.recordProgress(lane, startSeq, end.lastSeq);
    await this.captureSnapshot("turn_end");
    return { accepted: true, stopReason: end.stopReason, text };
  }

  private recordProgress(lane: Lane, startSeq: number, lastSeq: number): void {
    const selfRecorded = this.store
      .getRecordsSince(startSeq)
      .some((record) => record.kind === "lane_update" && record.laneId === lane.id);
    if (selfRecorded) return;
    lane.lastSeenSeq = lastSeq;
    lane.lastActiveAt = this.clock.now();
    this.store.append({
      kind: "lane_update",
      laneId: lane.id,
      vendorSessionId: lane.vendorSessionId,
      lastSeenSeq: lane.lastSeenSeq,
      lastActiveAt: lane.lastActiveAt,
      estimatedTokens: lane.estimatedTokens,
    });
  }

  private prepareTransfer(targetKey: string): { slot: LaneSlot; primary: LaneSlot & { lane: Lane } } {
    const primary = this.requireActive();
    const slot = this.requireSlot(targetKey);
    if (slot.key === primary.key) throw new Error(`Lane ${targetKey} is already active`);
    if (this.busy) throw new Error("Cannot switch lanes while a turn is running");
    for (const lane of [primary.lane, slot.lane]) {
      if (lane && this.isToolUsePending(lane)) {
        throw new Error(`Cannot switch lanes while ${lane.id} has a pending tool_use`);
      }
    }
    return { slot, primary };
  }

  private async exclusively<T>(action: () => Promise<T>): Promise<T> {
    this.busy = true;
    try {
      return await action();
    } finally {
      this.busy = false;
    }
  }

  private isToolUsePending(lane: Lane): boolean {
    if (this.options.hasPendingToolUse?.(lane)) return true;
    const pending = new Set<string | undefined>();
    for (const record of this.store.getRecordsSince(this.startSeq)) {
      if (record.kind !== "turn_event" || record.laneId !== lane.id) continue;
      if (record.type === "tool_call") pending.add(record.toolCallId);
      else if (record.type === "tool_result") pending.delete(record.toolCallId);
      else if (record.type === "turn_end") pending.clear();
    }
    return pending.size > 0;
  }

  private recommend(lane: Lane | undefined): ReturnStrategy {
    if (!lane || isUnused(lane)) return "fresh_capsule";
    return chooseReturnStrategy({
      warmth: lane.warmth(this.clock.now()),
      estimatedTokens: lane.estimatedTokens,
      contextBudgetTokens: lane.contextBudgetTokens,
      coldResumeMaxTokens: this.options.coldResumeMaxTokens,
    });
  }

  private async createFresh(slot: LaneSlot): Promise<Lane> {
    if (!slot.createLane) {
      throw new Error(`Lane ${slot.key} has no createLane factory for a fresh lane`);
    }
    const used = new Set(
      this.store
        .getRecords()
        .flatMap((record) => ("laneId" in record ? [record.laneId] : [])),
    );
    let number = 1;
    while (used.has(`${slot.key}_${number}`)) number += 1;
    const lane = await slot.createLane(`${slot.key}_${number}`);
    if (used.has(lane.id)) throw new Error(`createLane for ${slot.key} reused lane id ${lane.id}`);
    return lane;
  }

  private adopt(lane: Lane): void {
    const records = this.store.getRecords();
    if (!records.some((record) => record.kind === "lane_create" && record.laneId === lane.id)) {
      this.store.append({
        kind: "lane_create",
        laneId: lane.id,
        laneKind: lane.kind,
        provider: lane.provider,
        modelId: lane.modelId,
        effort: "",
        systemPrompt: "",
        toolsJson: "[]",
        ttlMs: lane.ttlMs,
        contextBudgetTokens: lane.contextBudgetTokens,
      });
    }
    if (!isUnused(lane)) return;
    const progress = visibleRecords(this.store).findLast(
      (record) => record.kind === "lane_update" && record.laneId === lane.id,
    );
    if (progress?.kind !== "lane_update") return;
    lane.lastSeenSeq = progress.lastSeenSeq;
    lane.lastActiveAt = progress.lastActiveAt;
    lane.estimatedTokens = progress.estimatedTokens;
    lane.vendorSessionId ??= progress.vendorSessionId;
  }

  private lastActiveSnapshotId(lane: Lane, sinceSeq: number): string | undefined {
    let latest: string | undefined;
    let known: string | undefined;
    let awaitingSnapshot = false;
    for (const record of this.store.getRecords()) {
      if (record.kind === "snapshot_record") {
        latest = record.snapshotId;
        if (awaitingSnapshot) known = latest;
        awaitingSnapshot = false;
      } else if (record.kind === "turn_event") {
        awaitingSnapshot = record.laneId === lane.id && record.seq <= sinceSeq;
        if (awaitingSnapshot) known = latest;
      }
    }
    return known;
  }

  private latestSnapshotId(): string | undefined {
    const record = this.store.getRecords().findLast((item) => item.kind === "snapshot_record");
    return record?.kind === "snapshot_record" ? record.snapshotId : undefined;
  }

  private async captureSnapshot(label: string): Promise<boolean> {
    try {
      ensureSnapshotRecorded(this.store, await this.options.snapshots.capture(label));
      return true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.options.onNotice?.(`Workspace snapshot failed (${label}): ${reason}`);
      return false;
    }
  }

  private recordUnavailableBaseline(): void {
    const session = this.store.getRecords().find((record) => record.kind === "session_init");
    this.store.append({
      kind: "snapshot_record",
      snapshotId: UNAVAILABLE_SNAPSHOT_ID,
      isGitRepo: session?.kind === "session_init" && session.isGitRepo,
      unknownChanges: true,
    });
  }

  private countTokens(text: string): number {
    return this.options.estimateTokens?.(text) ?? Math.ceil(text.length / 4);
  }

  private estimateTranscript(lane: Lane): number {
    if (lane.estimatedTokens > 0) return lane.estimatedTokens;
    return this.store.getRecords().reduce((total, record) => {
      if (record.kind !== "turn_event" || record.laneId !== lane.id) return total;
      const args = record.toolArgs ? JSON.stringify(record.toolArgs) : "";
      return total + this.countTokens(`${record.text ?? ""}${args}${record.toolResult ?? ""}`);
    }, 0);
  }

  private findLane(idOrKey: string): LaneSlot {
    const slot =
      [...this.slots.values()].find(({ lane }) => lane?.id === idOrKey) ?? this.slots.get(idOrKey);
    if (!slot) throw new Error(`Unknown lane ${idOrKey}`);
    return slot;
  }

  private requireSlot(key: string): LaneSlot {
    const slot = this.slots.get(key);
    if (!slot) throw new Error(`Unknown lane ${key}`);
    return slot;
  }

  private requireActive(): LaneSlot & { lane: Lane } {
    const slot = this.activeKeyValue === undefined ? undefined : this.slots.get(this.activeKeyValue);
    if (!slot?.lane) throw new Error("No lane is active; call activate first");
    return slot as LaneSlot & { lane: Lane };
  }
}
