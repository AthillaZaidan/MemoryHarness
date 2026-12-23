import { recordsOfKind } from "./session-store.js";
import type {
  RestoreResult,
  SessionRecord,
  SessionStore,
  SnapshotService,
  TurnStartRecord,
} from "./types.js";

export interface TurnHistoryOptions {
  store: SessionStore;
  snapshots: SnapshotService;
  capture: (label: string) => Promise<string | undefined>;
}

export interface RewindOptions {
  skipsLast?: boolean;
}

export interface RewindResult extends RestoreResult {
  text: string;
  filesError?: string;
}

interface TurnPoint {
  start: TurnStartRecord;
  endSnapshotId?: string;
  undoneTo?: number;
  undoneBefore?: TurnPoint[];
}

interface TurnStacks {
  done: TurnPoint[];
  undone: TurnPoint[];
}

const HISTORY_KINDS: ReadonlySet<SessionRecord["kind"]> = new Set([
  "turn_start",
  "turn_finish",
  "rewind",
  "lane_switch",
]);

function readStacks(records: readonly SessionRecord[], laneId: string): TurnStacks {
  let done: TurnPoint[] = [];
  let undone: TurnPoint[] = [];
  for (const record of records) {
    if (!HISTORY_KINDS.has(record.kind)) continue;
    if (record.kind === "lane_switch") {
      done = [];
      undone = [];
    } else if (record.kind === "turn_start" && record.laneId === laneId) {
      done.push({ start: record, undoneBefore: undone });
      undone = [];
    } else if (record.kind === "turn_finish") {
      const point = done.find(({ start }) => start.turn === record.turn);
      if (point) point.endSnapshotId = record.snapshotId;
    } else if (record.kind === "rewind" && record.laneId === laneId && record.isDropped) {
      undone = done.pop()?.undoneBefore ?? [];
    } else if (record.kind === "rewind" && record.laneId === laneId) {
      const [from, to] = record.direction === "undo" ? [done, undone] : [undone, done];
      const point = from.pop();
      if (point) to.push({ ...point, undoneTo: record.toSeq });
    }
  }
  return { done, undone };
}

const NO_FILES: RestoreResult = { restored: [], skipped: [], hasUnknownChanges: false };

export class TurnHistory {
  private readonly options: TurnHistoryOptions;

  constructor(options: TurnHistoryOptions) {
    this.options = options;
  }

  async begin(laneId: string, text: string): Promise<string> {
    const { store, capture } = this.options;
    const snapshotId = await capture("turn_start");
    const turn = `u_${store.getLastSeq() + 1}`;
    store.append({ kind: "turn_start", laneId, turn, text, snapshotId });
    return turn;
  }

  async finish(laneId: string, turn: string, capturedId?: string): Promise<void> {
    const { store, capture } = this.options;
    const snapshotId = capturedId ?? (await capture("turn_finish"));
    store.append({ kind: "turn_finish", laneId, turn, snapshotId });
  }

  async undo(laneId: string, { skipsLast = false }: RewindOptions = {}): Promise<RewindResult | undefined> {
    const { done } = this.stacks(laneId);
    const last = done.at(-1);
    if (!skipsLast) return last && this.takeBack(laneId, last);
    if (!last || done.length < 2) return undefined;
    await this.takeBack(laneId, last, true);
    return this.undo(laneId);
  }

  private async takeBack(laneId: string, point: TurnPoint, isDropped?: true): Promise<RewindResult> {
    const { store, capture } = this.options;
    const { start } = point;
    let { endSnapshotId } = point;
    if (endSnapshotId === undefined) {
      endSnapshotId = await capture("turn_finish");
      store.append({ kind: "turn_finish", laneId, turn: start.turn, snapshotId: endSnapshotId });
    }
    const files = await this.restore(endSnapshotId, start.snapshotId);
    store.append({
      kind: "rewind",
      laneId,
      turn: start.turn,
      direction: "undo",
      fromSeq: start.seq,
      toSeq: store.getLastSeq(),
      isDropped,
    });
    return { text: start.text, ...files };
  }

  async redo(laneId: string, { skipsLast = false }: RewindOptions = {}): Promise<RewindResult | undefined> {
    const { done, undone } = this.stacks(laneId);
    const last = done.at(-1);
    if (skipsLast) {
      if (!last?.undoneBefore?.length) return undefined;
      await this.takeBack(laneId, last, true);
      return this.redo(laneId);
    }
    const point = undone.at(-1);
    if (!point) return undefined;
    const { start, endSnapshotId, undoneTo } = point;
    const files = await this.restore(start.snapshotId, endSnapshotId);
    this.options.store.append({
      kind: "rewind",
      laneId,
      turn: start.turn,
      direction: "redo",
      fromSeq: start.seq,
      toSeq: undoneTo!,
    });
    return { text: start.text, ...files };
  }

  private stacks(laneId: string): TurnStacks {
    const { store } = this.options;
    const isEmpty = recordsOfKind(store, "turn_start").length === 0;
    return isEmpty ? { done: [], undone: [] } : readStacks(store.getRecords(), laneId);
  }

  private async restore(
    from: string | undefined,
    to: string | undefined,
  ): Promise<RestoreResult & { filesError?: string }> {
    const { snapshots } = this.options;
    if (from === undefined || to === undefined || !snapshots.restore) {
      return { ...NO_FILES, filesError: "no snapshot of the workspace is available" };
    }
    try {
      return await snapshots.restore(from, to);
    } catch (error) {
      return { ...NO_FILES, filesError: error instanceof Error ? error.message : String(error) };
    }
  }
}
