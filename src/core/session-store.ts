import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  RENDERER_VERSION,
  SCHEMA_VERSION,
  systemClock,
  type ArtifactEntry,
  type ArtifactRegisterRecord,
  type Clock,
  type ContextNode,
  type NodeAppendRecord,
  type SessionRecord,
  type SessionRecordInput,
  type SessionStore,
  type SnapshotEntry,
  type ToolResult,
} from "./types.js";

export const INTERRUPTED_TOOL_MESSAGE =
  "Process interrupted before tool outcome was recorded; state is unknown.";

const FSYNC_KINDS: ReadonlySet<SessionRecord["kind"]> = new Set([
  "lane_create",
  "lane_update",
  "branch_close",
  "lane_switch",
  "epoch_compact",
  "rewind",
] as const);

export const SESSION_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const UNREADABLE_LOCK_GRACE_MS = 5_000;
const NEWLINE_BYTE = 0x0a;
const PS_TIMEOUT_MS = 2_000;

export type RecordOfKind<K extends SessionRecord["kind"]> = Extract<SessionRecord, { kind: K }>;

export interface FileSessionStoreOptions {
  projectRoot: string;
  stateRoot?: string;
  sessionId?: string;
  baseDir?: string;
  isGitRepo?: boolean;
  parentSessionId?: string;
  clock?: Clock;
  onNotice?: (notice: string) => void;
  fsync?: boolean;
}

export class SessionLockedError extends Error {
  readonly lockPath: string;
  readonly pid: number | undefined;

  constructor(lockPath: string, pid: number | undefined) {
    super(
      pid === undefined
        ? `Session is locked by another process (${lockPath})`
        : `Session is locked by running process ${pid} (${lockPath})`,
    );
    this.name = "SessionLockedError";
    this.lockPath = lockPath;
    this.pid = pid;
  }
}

export class SessionCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionCorruptError";
  }
}

export function resolveSessionDir(
  projectRoot: string,
  sessionId: string,
  baseDir: string = path.join(homedir(), ".memoryharness"),
): string {
  const projectHash = createHash("sha256")
    .update(path.resolve(projectRoot))
    .digest("hex")
    .slice(0, 16);
  return path.join(baseDir, "projects", projectHash, sessionId);
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

function readProcessStart(pid: number): string | undefined {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const startTicks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      return startTicks ? `${bootId}:${startTicks}` : undefined;
    }
    if (process.platform === "win32") return undefined;
    const started = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { LC_ALL: "C", TZ: "UTC" },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: PS_TIMEOUT_MS,
    });
    return started.trim().replace(/\s+/g, " ") || undefined;
  } catch {
    return undefined;
  }
}

let ownProcessStart: { value: string | undefined } | undefined;

function readOwnProcessStart(): string | undefined {
  ownProcessStart ??= { value: readProcessStart(process.pid) };
  return ownProcessStart.value;
}

function isPidReused(pid: number, recordedStart: string | undefined): boolean {
  if (recordedStart === undefined) return false;
  const currentStart = pid === process.pid ? readOwnProcessStart() : readProcessStart(pid);
  return currentStart !== undefined && currentStart !== recordedStart;
}

function writeFully(fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) {
    offset += writeSync(fd, bytes, offset, bytes.length - offset);
  }
}

function writeDurably(filePath: string, bytes: Uint8Array): void {
  const fd = openSync(filePath, "wx", 0o600);
  try {
    writeFully(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

interface LockOwner {
  pid?: number;
  startedAt?: string;
}

function parseLockOwner(content: string): LockOwner {
  try {
    const { pid, startedAt } = (JSON.parse(content) ?? {}) as Record<keyof LockOwner, unknown>;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return {};
    return { pid, startedAt: typeof startedAt === "string" ? startedAt : undefined };
  } catch {
    return {};
  }
}

function readIfPresent(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

function clearStaleLock(lockPath: string, observed: string): void {
  const claimed = `${lockPath}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    renameSync(lockPath, claimed);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  const claimedContent = readFileSync(claimed, "utf8");
  if (claimedContent !== observed) {
    try {
      linkSync(claimed, lockPath);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
    unlinkSync(claimed);
    throw new SessionLockedError(lockPath, parseLockOwner(claimedContent).pid);
  }
  unlinkSync(claimed);
}

function acquireLock(lockPath: string, clock: Clock, notify: (notice: string) => void): string {
  const content = JSON.stringify({
    pid: process.pid,
    startedAt: readOwnProcessStart(),
    ts: new Date(clock.now()).toISOString(),
    token: randomBytes(8).toString("hex"),
  });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      writeDurably(lockPath, Buffer.from(content));
      return content;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
    const observed = readIfPresent(lockPath);
    if (observed === undefined) continue;
    const { pid, startedAt } = parseLockOwner(observed);
    const reused = pid !== undefined && isPidReused(pid, startedAt);
    if (pid === undefined) {
      const modifiedAt = statSync(lockPath, { throwIfNoEntry: false })?.mtimeMs;
      if (modifiedAt === undefined) continue;
      if (Date.now() - modifiedAt < UNREADABLE_LOCK_GRACE_MS) {
        throw new SessionLockedError(lockPath, undefined);
      }
    } else if (isProcessAlive(pid) && !reused) {
      throw new SessionLockedError(lockPath, pid);
    }
    clearStaleLock(lockPath, observed);
    notify(
      pid === undefined
        ? "Cleared unreadable stale session lock"
        : reused
          ? `Cleared stale session lock: process id ${pid} now belongs to another process`
          : `Cleared stale session lock held by dead process ${pid}`,
    );
  }
  throw new SessionLockedError(lockPath, undefined);
}

function releaseLock(lockPath: string, content: string): void {
  if (readIfPresent(lockPath) === content) unlinkSync(lockPath);
}

function detectGitRepo(projectRoot: string): boolean {
  let current = path.resolve(projectRoot);
  for (;;) {
    if (existsSync(path.join(current, ".git"))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function parseRecords(bytes: Buffer): SessionRecord[] {
  const records: SessionRecord[] = [];
  let lastSeq = 0;
  const lines = bytes.toString("utf8").split("\n");
  lines.pop();
  lines.forEach((line, index) => {
    let record: SessionRecord;
    try {
      record = JSON.parse(line) as SessionRecord;
    } catch {
      throw new SessionCorruptError(`session.jsonl line ${index + 1} is not valid JSON`);
    }
    if (record?.schemaVersion !== SCHEMA_VERSION) {
      throw new SessionCorruptError(
        `session.jsonl line ${index + 1} has unsupported schemaVersion`,
      );
    }
    if (!Number.isInteger(record.seq) || record.seq <= lastSeq) {
      throw new SessionCorruptError(`session.jsonl line ${index + 1} has non-monotonic seq`);
    }
    lastSeq = record.seq;
    records.push(record);
  });
  return records;
}

class RecordIndex {
  private readonly byKind = new Map<SessionRecord["kind"], SessionRecord[]>();
  private readonly byLane = new Map<string, SessionRecord[]>();
  private readonly artifacts = new Map<string, ArtifactRegisterRecord>();

  add(record: SessionRecord): void {
    this.push(this.byKind, record.kind, record);
    if ("laneId" in record) this.push(this.byLane, record.laneId, record);
    if (record.kind === "artifact_register") this.artifacts.set(record.ref, record);
  }

  ofKind(kind: SessionRecord["kind"]): readonly SessionRecord[] {
    return this.byKind.get(kind) ?? [];
  }

  ofLane(laneId: string): readonly SessionRecord[] {
    return this.byLane.get(laneId) ?? [];
  }

  artifact(ref: string): ArtifactRegisterRecord | undefined {
    return this.artifacts.get(ref);
  }

  private push<K>(index: Map<K, SessionRecord[]>, key: K, record: SessionRecord): void {
    const bucket = index.get(key);
    if (bucket) bucket.push(record);
    else index.set(key, [record]);
  }
}

export class FileSessionStore implements SessionStore {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly projectRoot: string;
  readonly recoveryNotices: string[] = [];

  private readonly clock: Clock;
  private readonly onNotice: ((notice: string) => void) | undefined;
  private readonly lockPath: string;
  private readonly lockContent: string;
  private readonly fd: number;
  private readonly fsyncEnabled: boolean;
  private readonly index = new RecordIndex();
  private records: SessionRecord[] = [];
  private size = 0;
  private closed = false;

  private constructor(options: FileSessionStoreOptions) {
    this.projectRoot = path.resolve(options.projectRoot);
    this.clock = options.clock ?? systemClock;
    this.onNotice = options.onNotice;
    this.fsyncEnabled = options.fsync ?? true;
    this.sessionId = options.sessionId ?? `sess_${randomBytes(8).toString("hex")}`;
    if (!SESSION_ID_PATTERN.test(this.sessionId)) {
      throw new Error(`Invalid session id: ${JSON.stringify(this.sessionId)}`);
    }
    this.sessionDir = resolveSessionDir(options.stateRoot ?? this.projectRoot, this.sessionId, options.baseDir);
    mkdirSync(this.sessionDir, { recursive: true, mode: 0o700 });
    chmodSync(this.sessionDir, 0o700);
    this.lockPath = path.join(this.sessionDir, "session.lock");
    this.lockContent = acquireLock(this.lockPath, this.clock, (notice) => this.notice(notice));

    let fd: number | undefined;
    try {
      const logPath = path.join(this.sessionDir, "session.jsonl");
      fd = openSync(logPath, "a+", 0o600);
      this.fd = fd;
      chmodSync(logPath, 0o600);
      this.load(logPath);
      if (this.records.length === 0) {
        this.append({
          kind: "session_init",
          sessionId: this.sessionId,
          projectRoot: this.projectRoot,
          isGitRepo: options.isGitRepo ?? detectGitRepo(this.projectRoot),
          rendererVersion: RENDERER_VERSION,
          parentSessionId: options.parentSessionId,
        });
      }
      for (const laneId of listNodeLaneIds(this.getRecordsByKind("node_append"))) {
        for (const notice of recoverActivePath(this, laneId)) this.notice(notice);
      }
    } catch (error) {
      if (fd !== undefined) closeSync(fd);
      releaseLock(this.lockPath, this.lockContent);
      throw error;
    }
  }

  static open(options: FileSessionStoreOptions): FileSessionStore {
    return new FileSessionStore(options);
  }

  append<T extends SessionRecordInput>(
    record: T,
  ): Extract<SessionRecord, { kind: T["kind"] }> {
    if (this.closed) throw new Error("Session store is closed");
    const line = JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      seq: this.getLastSeq() + 1,
      ts: new Date(this.clock.now()).toISOString(),
      ...record,
    });
    const bytes = Buffer.from(`${line}\n`, "utf8");
    try {
      writeFully(this.fd, bytes);
      if (this.fsyncEnabled && FSYNC_KINDS.has(record.kind)) fsyncSync(this.fd);
    } catch (error) {
      ftruncateSync(this.fd, this.size);
      throw error;
    }
    this.size += bytes.length;
    const stored = JSON.parse(line) as Extract<SessionRecord, { kind: T["kind"] }>;
    this.records.push(stored);
    this.index.add(stored);
    return stored;
  }

  getRecords(): readonly SessionRecord[] {
    return this.records.slice();
  }

  getLastSeq(): number {
    return this.records.at(-1)?.seq ?? 0;
  }

  getRecordsSince(seq: number): readonly SessionRecord[] {
    let low = 0;
    let high = this.records.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.records[middle]!.seq > seq) high = middle;
      else low = middle + 1;
    }
    return this.records.slice(low);
  }

  getRecordsByKind<K extends SessionRecord["kind"]>(kind: K): RecordOfKind<K>[] {
    return this.index.ofKind(kind).slice() as RecordOfKind<K>[];
  }

  getRecordsByLane(laneId: string): SessionRecord[] {
    return this.index.ofLane(laneId).slice();
  }

  getArtifactRecord(ref: string): ArtifactRegisterRecord | undefined {
    return this.index.artifact(ref);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.fsyncEnabled) fsyncSync(this.fd);
    } finally {
      closeSync(this.fd);
      releaseLock(this.lockPath, this.lockContent);
    }
  }

  private notice(notice: string): void {
    this.recoveryNotices.push(notice);
    this.onNotice?.(notice);
  }

  private load(logPath: string): void {
    let bytes = readFileSync(logPath);
    if (bytes.length > 0 && bytes[bytes.length - 1] !== NEWLINE_BYTE) {
      const keep = bytes.lastIndexOf(NEWLINE_BYTE) + 1;
      ftruncateSync(this.fd, keep);
      if (this.fsyncEnabled) fsyncSync(this.fd);
      this.notice(
        `Recovered session.jsonl: truncated ${bytes.length - keep} bytes of an unterminated final line`,
      );
      bytes = bytes.subarray(0, keep);
    }
    this.records = parseRecords(bytes);
    for (const record of this.records) this.index.add(record);
    this.size = bytes.length;
  }
}

function listNodeLaneIds(records: readonly NodeAppendRecord[]): string[] {
  return [...new Set(records.map((record) => record.laneId))];
}

export function recordsOfKind<K extends SessionRecord["kind"]>(
  store: SessionStore,
  kind: K,
): readonly RecordOfKind<K>[] {
  if (store instanceof FileSessionStore) return store.getRecordsByKind(kind);
  return store.getRecords().filter((record): record is RecordOfKind<K> => record.kind === kind);
}

const CONVERSATION_KINDS: ReadonlySet<SessionRecord["kind"]> = new Set([
  "turn_event",
  "node_append",
  "head_move",
  "branch_open",
  "branch_close",
  "epoch_compact",
  "lane_update",
]);

export function withoutUndoneTurns<T extends SessionRecord>(
  records: readonly T[],
  rewinds: readonly RecordOfKind<"rewind">[] = records.filter(
    (record): record is T & RecordOfKind<"rewind"> => record.kind === "rewind",
  ),
): readonly T[] {
  if (rewinds.length === 0) return records;
  const undone = new Map<string, RecordOfKind<"rewind">>();
  for (const rewind of rewinds) {
    if (rewind.direction === "undo") undone.set(rewind.turn, rewind);
    else undone.delete(rewind.turn);
  }
  const ranges = [...undone.values()];
  if (ranges.length === 0) return records;
  return records.filter(
    ({ kind, seq }) =>
      !CONVERSATION_KINDS.has(kind) ||
      !ranges.some(({ fromSeq, toSeq }) => seq >= fromSeq && seq <= toSeq),
  );
}

export function visibleRecords(store: SessionStore): readonly SessionRecord[] {
  return withoutUndoneTurns(store.getRecords(), recordsOfKind(store, "rewind"));
}

export function recordsOfLane(store: SessionStore, laneId: string): readonly SessionRecord[] {
  const records =
    store instanceof FileSessionStore
      ? store.getRecordsByLane(laneId)
      : store.getRecords().filter((record) => "laneId" in record && record.laneId === laneId);
  return withoutUndoneTurns(records, recordsOfKind(store, "rewind"));
}

export interface RepairResult {
  backupPath?: string;
  keptRecords: number;
  droppedLines: number;
}

class SalvageFilter {
  private lastSeq = 0;
  private readonly nodes = new Set<string>();
  private readonly branches = new Set<string>();

  accept(line: string): boolean {
    let record: SessionRecord;
    try {
      record = JSON.parse(line) as SessionRecord;
    } catch {
      return false;
    }
    if (record?.schemaVersion !== SCHEMA_VERSION) return false;
    if (!Number.isInteger(record.seq) || record.seq <= this.lastSeq) return false;
    if (!this.hasKnownReferences(record)) return false;
    this.lastSeq = record.seq;
    if (record.kind === "node_append") this.nodes.add(this.nodeKey(record, record.nodeId));
    if (record.kind === "branch_open") this.branches.add(record.branchId);
    return true;
  }

  private nodeKey(record: { laneId: string }, nodeId: string): string {
    return JSON.stringify([record.laneId, nodeId]);
  }

  private hasKnownReferences(record: SessionRecord): boolean {
    const knows = (owner: { laneId: string }, nodeId: string): boolean =>
      this.nodes.has(this.nodeKey(owner, nodeId));
    switch (record.kind) {
      case "node_append":
        return record.parentId === null || knows(record, record.parentId);
      case "head_move":
        return knows(record, record.nodeId);
      case "branch_open":
        return knows(record, record.forkNodeId);
      case "branch_close":
        return this.branches.has(record.branchId) && knows(record, record.trunkResultNodeId);
      case "epoch_compact":
        return knows(record, record.newRootNodeId);
      default:
        return true;
    }
  }
}

export function repairCorruptLog(sessionLogPath: string): RepairResult {
  const lockPath = path.join(path.dirname(sessionLogPath), "session.lock");
  const lockContent = acquireLock(lockPath, systemClock, () => undefined);
  try {
    const lines = readFileSync(sessionLogPath, "utf8").split("\n");
    if (lines.at(-1) === "") lines.pop();
    const filter = new SalvageFilter();
    const kept = lines.filter((line) => filter.accept(line));
    const droppedLines = lines.length - kept.length;
    if (droppedLines === 0) return { keptRecords: kept.length, droppedLines };

    const suffix = `${Date.now()}-${randomBytes(4).toString("hex")}`;
    const backupPath = `${sessionLogPath}.corrupt-${suffix}`;
    copyFileSync(sessionLogPath, backupPath, constants.COPYFILE_EXCL);
    chmodSync(backupPath, 0o600);
    const repairedPath = `${sessionLogPath}.repair-${suffix}`;
    writeDurably(repairedPath, Buffer.from(kept.map((line) => `${line}\n`).join("")));
    renameSync(repairedPath, sessionLogPath);
    return { backupPath, keptRecords: kept.length, droppedLines };
  } finally {
    releaseLock(lockPath, lockContent);
  }
}

export function findUnansweredToolCallIds(pathNodes: readonly ContextNode[]): string[] {
  const answered = new Set<string>();
  for (let index = pathNodes.length - 1; index >= 0; index -= 1) {
    const node = pathNodes[index]!;
    if (node.role === "assistant") {
      return node.toolCallIds.filter((id) => !answered.has(id));
    }
    for (const result of node.irView.toolResults ?? []) answered.add(result.toolUseId);
  }
  return [];
}

export function nextNodeId(store: SessionStore): string {
  return `n_${store.getLastSeq() + 1}`;
}

function collectPath(nodes: Map<string, NodeAppendRecord>, headId: string): NodeAppendRecord[] {
  const result: NodeAppendRecord[] = [];
  let current: string | null = headId;
  while (current !== null) {
    const node = nodes.get(current);
    if (!node) throw new SessionCorruptError(`Head path references unknown node ${current}`);
    result.push(node);
    current = node.parentId;
  }
  return result.reverse();
}

function lastNodeOfEpoch(
  nodes: ReadonlyMap<string, NodeAppendRecord>,
  epoch: number,
): string | undefined {
  const last = [...nodes.values()].at(-1);
  return last?.epoch === epoch ? last.nodeId : undefined;
}

export function recoverActivePath(store: SessionStore, laneId: string): string[] {
  const notices: string[] = [];
  const nodes = new Map<string, NodeAppendRecord>();
  const heads: { trunk?: string; active?: string } = {};
  let openBranch: Extract<SessionRecord, { kind: "branch_open" }> | undefined;
  let commit: { nodeId: string; label: string; missing: Set<"trunk" | "active"> } | undefined;

  for (const record of recordsOfLane(store, laneId)) {
    switch (record.kind) {
      case "node_append":
        nodes.set(record.nodeId, record);
        break;
      case "head_move":
        heads[record.target] = record.nodeId;
        commit?.missing.delete(record.target);
        break;
      case "branch_open":
        openBranch = record;
        break;
      case "branch_close":
        if (openBranch?.branchId === record.branchId) openBranch = undefined;
        commit = {
          nodeId: record.trunkResultNodeId,
          label: `branch_close ${record.branchId}`,
          missing: new Set(["trunk", "active"]),
        };
        break;
      case "epoch_compact":
        commit = {
          nodeId: lastNodeOfEpoch(nodes, record.newEpoch) ?? record.newRootNodeId,
          label: `epoch_compact ${record.epochArtifactRef}`,
          missing: new Set(["trunk", "active"]),
        };
        break;
    }
  }

  const moveHead = (target: "trunk" | "active", nodeId: string, reason: string): void => {
    store.append({ kind: "head_move", laneId, target, nodeId, reason });
    heads[target] = nodeId;
  };

  const appendResults = (
    parent: NodeAppendRecord,
    toolResults: ToolResult[],
    linkedBranchId: string | undefined,
  ): NodeAppendRecord => {
    const node = store.append({
      kind: "node_append",
      nodeId: nextNodeId(store),
      parentId: parent.nodeId,
      laneId,
      epoch: parent.epoch,
      role: "user",
      irView: { role: "user", text: "", toolResults },
      rawProviderBlocks: [],
      provider: parent.provider,
      modelId: parent.modelId,
      toolCallIds: toolResults.map((result) => result.toolUseId),
      linkedBranchId,
    });
    nodes.set(node.nodeId, node);
    return node;
  };

  if (commit) {
    for (const target of ["trunk", "active"] as const) {
      if (!commit.missing.has(target)) continue;
      moveHead(target, commit.nodeId, `recovery: replay after ${commit.label}`);
      notices.push(`Replayed missing ${target} head_move after ${commit.label}`);
    }
  }

  if (openBranch && heads.active === openBranch.forkNodeId) {
    const { branchId, forkNodeId, forkToolUseId, goal } = openBranch;
    const fork = nodes.get(forkNodeId);
    if (!fork) throw new SessionCorruptError(`Branch ${branchId} forks from an unknown node`);
    const entry =
      [...nodes.values()].find(
        (node) =>
          node.parentId === forkNodeId &&
          node.irView.toolResults?.some((result) => result.toolUseId === forkToolUseId),
      ) ??
      appendResults(
        fork,
        [
          {
            toolUseId: forkToolUseId,
            content: branchEntryText(branchId, goal),
            isError: false,
          },
        ],
        branchId,
      );
    moveHead("active", entry.nodeId, `recovery: enter ${branchId}`);
    notices.push(`Completed interrupted entry into branch ${branchId}`);
  }

  if (!openBranch && heads.trunk !== heads.active) {
    const extendsHead = (head?: string, ancestor?: string): boolean =>
      head !== undefined &&
      (ancestor === undefined || collectPath(nodes, head).some((node) => node.nodeId === ancestor));
    if (heads.trunk !== undefined && extendsHead(heads.trunk, heads.active)) {
      moveHead("active", heads.trunk, "recovery: align active head with trunk");
      notices.push("Aligned active head with trunk after an interrupted head update");
    } else if (heads.active !== undefined && extendsHead(heads.active, heads.trunk)) {
      moveHead("trunk", heads.active, "recovery: align trunk head with active");
      notices.push("Aligned trunk head with active after an interrupted head update");
    }
  }

  if (heads.active === undefined) return notices;
  const activePath = collectPath(nodes, heads.active);
  const dangling = findUnansweredToolCallIds(activePath);
  if (dangling.length > 0) {
    const repaired = appendResults(
      activePath.at(-1)!,
      dangling.map((toolUseId) => ({
        toolUseId,
        content: INTERRUPTED_TOOL_MESSAGE,
        isError: true,
      })),
      openBranch?.branchId,
    );
    const reason = "recovery: synthetic result for interrupted tool_use";
    if (!openBranch) moveHead("trunk", repaired.nodeId, reason);
    moveHead("active", repaired.nodeId, reason);
    notices.push(`Injected synthetic error results for interrupted tool calls: ${dangling.join(", ")}`);
  }
  return notices;
}

export function branchEntryText(branchId: string, goal: string): string {
  return `Entered branch ${branchId}: ${goal}`;
}

export function ensureSnapshotRecorded(store: SessionStore, entry: SnapshotEntry): void {
  const recorded = recordsOfKind(store, "snapshot_record").some(
    (record) => record.snapshotId === entry.snapshotId,
  );
  if (recorded) return;
  store.append({
    kind: "snapshot_record",
    snapshotId: entry.snapshotId,
    isGitRepo: entry.isGitRepo,
    treeSha: entry.treeSha,
    changedFiles: entry.changedFiles,
    nonGitBackups: entry.nonGitBackups,
  });
}

export function ensureArtifactRecorded(store: SessionStore, entry: ArtifactEntry): void {
  const recorded =
    store instanceof FileSessionStore
      ? store.getArtifactRecord(entry.ref) !== undefined
      : recordsOfKind(store, "artifact_register").some((record) => record.ref === entry.ref);
  if (recorded) return;
  const { kind: artifactKind, ...fields } = entry;
  store.append({ kind: "artifact_register", artifactKind, ...fields });
}
