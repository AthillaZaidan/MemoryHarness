import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileSessionStore,
  INTERRUPTED_TOOL_MESSAGE,
  SessionCorruptError,
  SessionLockedError,
  recordsOfKind,
  recordsOfLane,
  recoverActivePath,
  repairCorruptLog,
} from "../src/core/session-store.js";
import type {
  CanonicalMessageView,
  HeadMoveRecord,
  NodeAppendRecord,
  SessionRecordInput,
} from "../src/core/types.js";

const LANE = "lane_1";
const PROJECT = "/work/project";
let baseDir: string;

beforeEach(() => {
  baseDir = mkdtempSync(path.join(tmpdir(), "mh-store-"));
});

afterEach(() => {
  rmSync(baseDir, { recursive: true, force: true });
});

const open = (): FileSessionStore =>
  FileSessionStore.open({ projectRoot: PROJECT, sessionId: "s1", baseDir, isGitRepo: false });

function node(
  nodeId: string,
  parentId: string | null,
  view: CanonicalMessageView,
): SessionRecordInput {
  return {
    kind: "node_append",
    nodeId,
    parentId,
    laneId: LANE,
    epoch: 1,
    role: view.role,
    irView: view,
    rawProviderBlocks: [],
    provider: "sim",
    modelId: "m",
    toolCallIds: [
      ...(view.toolCalls ?? []).map((call) => call.id),
      ...(view.toolResults ?? []).map((result) => result.toolUseId),
    ],
  };
}

const assistant = (nodeId: string, parentId: string | null, ...calls: [string, string][]) =>
  node(nodeId, parentId, {
    role: "assistant",
    text: "",
    toolCalls: calls.map(([id, name]) => ({ id, name, args: {} })),
  });

const result = (nodeId: string, parentId: string, toolUseId: string) =>
  node(nodeId, parentId, {
    role: "user",
    text: "",
    toolResults: [{ toolUseId, content: "ok", isError: false }],
  });

const head = (target: "trunk" | "active", nodeId: string): SessionRecordInput => ({
  kind: "head_move",
  laneId: LANE,
  target,
  nodeId,
  reason: "test",
});

const openBranchRecords: SessionRecordInput[] = [
  node("u", null, { role: "user", text: "hi" }),
  assistant("A", "u", ["call_b", "branch"]),
  head("trunk", "A"),
  head("active", "A"),
  result("entry", "A", "call_b"),
  {
    kind: "branch_open",
    branchId: "br_1",
    laneId: LANE,
    forkNodeId: "A",
    forkToolUseId: "call_b",
    goal: "explore",
    entrySnapshotId: "snap_1",
    inputTokensAtFork: 10,
    budget: { maxSteps: 15, maxTokens: 40_000 },
  },
  head("active", "entry"),
];

const closeRecord: SessionRecordInput = {
  kind: "branch_close",
  branchId: "br_1",
  laneId: LANE,
  exit: "fold",
  exitSnapshotId: "snap_2",
  renderedRef: "br_1",
  rendererVersion: 1,
  summary: "done",
  trunkResultNodeId: "R",
};

async function reopenWith(records: SessionRecordInput[]): Promise<FileSessionStore> {
  const store = open();
  for (const record of records) store.append(record);
  await store.close();
  return open();
}

const heads = (store: FileSessionStore) => {
  const state: { trunk?: string; active?: string } = {};
  for (const record of store.getRecords()) {
    if (record.kind === "head_move") state[record.target] = record.nodeId;
  }
  return state;
};

const findNode = (store: FileSessionStore, nodeId: string | undefined) =>
  store
    .getRecords()
    .find((r): r is NodeAppendRecord => r.kind === "node_append" && r.nodeId === nodeId);

describe("FileSessionStore persistence", () => {
  test("round-trips records with monotonic seq in a private project directory", async () => {
    const store = open();
    const hash = createHash("sha256").update(PROJECT).digest("hex").slice(0, 16);
    expect(store.sessionDir).toBe(path.join(baseDir, "projects", hash, "s1"));
    const raw = [{ type: "thinking", signature: "sig==", nested: { z: 1, a: [null, "é😀\n"] } }];
    const input = { ...node("u", null, { role: "user", text: "hi" }), rawProviderBlocks: raw };
    store.append(input as SessionRecordInput);
    store.append(head("active", "u"));
    store.append(head("trunk", "u"));
    const before = store.getRecords();
    expect(before.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
    expect(before[0]!.kind).toBe("session_init");
    expect(new Date(before[1]!.ts).toISOString()).toBe(before[1]!.ts);
    expect(statSync(store.sessionDir).mode & 0o777).toBe(0o700);
    for (const file of readdirSync(store.sessionDir)) {
      expect(statSync(path.join(store.sessionDir, file)).mode & 0o777).toBe(0o600);
    }
    await store.close();
    expect(existsSync(path.join(store.sessionDir, "session.lock"))).toBe(false);

    const reopened = open();
    expect(reopened.getRecords()).toEqual(before);
    expect(JSON.stringify(findNode(reopened, "u")!.rawProviderBlocks)).toBe(JSON.stringify(raw));
    expect(reopened.recoveryNotices).toEqual([]);
    expect(reopened.append(head("active", "u")).seq).toBe(5);
    expect(reopened.getRecordsSince(3).map((r) => r.seq)).toEqual([4, 5]);
    await reopened.close();
  });

  test("isolates stored records from later caller mutation", async () => {
    const store = open();
    const blocks = [{ text: "original" }];
    store.append({
      ...node("u", null, { role: "user", text: "hi" }),
      rawProviderBlocks: blocks,
    } as SessionRecordInput);
    blocks[0]!.text = "changed";
    expect(findNode(store, "u")!.rawProviderBlocks).toEqual([{ text: "original" }]);
    await store.close();
  });

  test("rejects session ids that could escape the project directory", () => {
    for (const sessionId of ["..", "../x", "a/b", ""]) {
      expect(() => FileSessionStore.open({ projectRoot: PROJECT, sessionId, baseDir })).toThrow(
        "Invalid session id",
      );
    }
  });

  test("refuses mid-file corruption and releases the lock", async () => {
    const store = open();
    await store.close();
    const log = path.join(store.sessionDir, "session.jsonl");
    appendFileSync(log, "{broken}\n");
    expect(open).toThrow(SessionCorruptError);
    expect(existsSync(path.join(store.sessionDir, "session.lock"))).toBe(false);
  });

  test("rejects appends after close", async () => {
    const store = open();
    await store.close();
    expect(() => store.append(head("active", "u"))).toThrow("closed");
  });
});

describe("session lock", () => {
  test("refuses a second writer while the owner is alive", async () => {
    const store = open();
    expect(open).toThrow(SessionLockedError);
    await store.close();
    await open().close();
  });

  test("clears a lock left by a dead process", async () => {
    const store = open();
    await store.close();
    const dead = spawnSync(process.execPath, ["--version"]).pid;
    const lock = path.join(store.sessionDir, "session.lock");
    writeFileSync(lock, JSON.stringify({ pid: dead, ts: "2026-01-01T00:00:00.000Z" }));
    const reopened = open();
    expect(reopened.recoveryNotices[0]).toContain(`dead process ${dead}`);
    expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(process.pid);
    await reopened.close();
  });

  test("treats a fresh unreadable lock as held and an old one as stale", async () => {
    const store = open();
    await store.close();
    const lock = path.join(store.sessionDir, "session.lock");
    writeFileSync(lock, "");
    expect(open).toThrow(SessionLockedError);
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    await open().close();
  });
});

describe("record indexes", () => {
  test("match a full scan before and after a reload", async () => {
    const store = await reopenWith(openBranchRecords);
    const artifact = {
      kind: "artifact_register",
      ref: "out_1",
      artifactKind: "output",
      view: "text",
      relPath: "outputs/out_1.txt",
      sha256: "x",
      bytes: 1,
      lines: 1,
    } as const;
    const registered = store.append(artifact);
    for (const kind of ["node_append", "head_move", "branch_open"] as const) {
      expect(recordsOfKind(store, kind)).toEqual(
        store.getRecords().filter((r) => r.kind === kind) as never,
      );
    }
    expect(recordsOfLane(store, LANE)).toEqual(
      store.getRecords().filter((r) => "laneId" in r && r.laneId === LANE),
    );
    expect(recordsOfLane(store, "missing")).toEqual([]);
    expect(store.getArtifactRecord("out_1")).toEqual(registered);
    expect(store.getArtifactRecord("out_2")).toBeUndefined();
    await store.close();
  });

  test("getRecordsSince handles every boundary and gaps in seq", async () => {
    const store = open();
    store.append({ ...head("trunk", "u"), seq: 5 } as unknown as SessionRecordInput);
    store.append(head("active", "u"));
    const since = (seq: number) => store.getRecordsSince(seq).map((r) => r.seq);
    expect([0, 1, 3, 5, 6, 99].map(since)).toEqual([[1, 5, 6], [5, 6], [5, 6], [6], [], []]);
    await store.close();
  });

  test("callers cannot corrupt an index through a returned array", async () => {
    const store = open();
    store.getRecordsByKind("session_init").length = 0;
    expect(store.getRecordsByKind("session_init")).toHaveLength(1);
    await store.close();
  });

  test("persists without fsync when it is disabled", async () => {
    const options = { projectRoot: PROJECT, sessionId: "fast", baseDir, fsync: false };
    const store = FileSessionStore.open(options);
    store.append(head("trunk", "u"));
    await store.close();
    const reopened = FileSessionStore.open(options);
    expect(reopened.getRecords()).toHaveLength(2);
    await reopened.close();
  });
});

describe("pid reuse", () => {
  const writeLock = async (owner: object) => {
    const store = open();
    await store.close();
    const lock = path.join(store.sessionDir, "session.lock");
    writeFileSync(lock, JSON.stringify({ ts: "2026-01-01T00:00:00.000Z", ...owner }));
  };

  test("clears a lock whose live pid belongs to a different process", async () => {
    await writeLock({ pid: process.pid, startedAt: "Thu Jan 1 00:00:00 1970" });
    const store = open();
    expect(store.recoveryNotices[0]).toContain("now belongs to another process");
    await store.close();
  });

  test("respects a live pid when the lock has no start time", async () => {
    await writeLock({ pid: process.pid });
    expect(open).toThrow(SessionLockedError);
  });
});

describe("repairCorruptLog", () => {
  const corruptLog = async (edit: (lines: string[]) => string[]) => {
    const store = open();
    for (const record of openBranchRecords.slice(0, 4)) store.append(record);
    await store.close();
    const log = path.join(store.sessionDir, "session.jsonl");
    const lines = readFileSync(log, "utf8").trimEnd().split("\n");
    writeFileSync(log, `${edit(lines).join("\n")}\n`);
    return { log, original: readFileSync(log, "utf8") };
  };

  test("backs the log up, then keeps every valid line", async () => {
    const { log, original } = await corruptLog((lines) => [
      ...lines.slice(0, 2),
      "{broken}",
      "null",
      ...lines.slice(2),
      lines[1]!,
    ]);
    expect(open).toThrow(SessionCorruptError);
    const repaired = repairCorruptLog(log);
    expect(repaired).toMatchObject({ keptRecords: 5, droppedLines: 3 });
    expect(readFileSync(repaired.backupPath!, "utf8")).toBe(original);
    expect(statSync(repaired.backupPath!).mode & 0o777).toBe(0o600);
    const store = open();
    expect(findNode(store, heads(store).trunk)!.parentId).toBe("A");
    await store.close();
  });

  test("drops records that depend on a lost line so the session reopens", async () => {
    const { log } = await corruptLog((lines) => [...lines.slice(0, 2), "x", ...lines.slice(3)]);
    expect(repairCorruptLog(log)).toMatchObject({ keptRecords: 2, droppedLines: 3 });
    const store = open();
    expect(store.getRecords()).toHaveLength(2);
    await store.close();
  });

  test("leaves a healthy log alone and refuses a session in use", async () => {
    const { log, original } = await corruptLog((lines) => lines);
    expect(repairCorruptLog(log)).toEqual({ keptRecords: 5, droppedLines: 0 });
    expect(readFileSync(log, "utf8")).toBe(original);
    const store = open();
    expect(() => repairCorruptLog(log)).toThrow(SessionLockedError);
    await store.close();
  });
});

describe("torn final line", () => {
  for (const [label, tail] of [
    ["partial JSON", '{"schemaVersion":1,"seq":'],
    [
      "valid JSON",
      '{"schemaVersion":1,"seq":2,"ts":"2026-01-01T00:00:00.000Z","kind":"head_move","laneId":"l","target":"trunk","nodeId":"é","reason":"x"}',
    ],
  ] as const) {
    test(`truncates ${label} without a trailing newline`, async () => {
      const store = open();
      await store.close();
      const log = path.join(store.sessionDir, "session.jsonl");
      const intact = readFileSync(log, "utf8");
      appendFileSync(log, tail);
      const reopened = open();
      expect(reopened.getRecords()).toHaveLength(1);
      expect(reopened.recoveryNotices[0]).toContain("truncated");
      expect(readFileSync(log, "utf8")).toBe(intact);
      expect(reopened.append(head("trunk", "x")).seq).toBe(2);
      await reopened.close();
      expect(readFileSync(log, "utf8").endsWith("\n")).toBe(true);
    });
  }
});

describe("commit-point replay", () => {
  const committed = [...openBranchRecords, result("R", "A", "call_b"), closeRecord];
  const moves = [head("trunk", "R"), head("active", "R")];
  for (const [label, present] of [
    ["both head moves", []],
    ["the active head move", [moves[0]!]],
    ["the trunk head move", [moves[1]!]],
  ] as const) {
    test(`replays ${label} when branch_close committed`, async () => {
      const store = await reopenWith([...committed, ...present]);
      expect(heads(store)).toEqual({ trunk: "R", active: "R" });
      const replayed = store
        .getRecords()
        .filter((r): r is HeadMoveRecord => r.kind === "head_move" && r.reason.startsWith("recovery"));
      expect(replayed).toHaveLength(2 - present.length);
      expect(recoverActivePath(store, LANE)).toEqual([]);
      await store.close();
    });
  }

  test("ignores an uncommitted trunk result node", async () => {
    const store = await reopenWith([...openBranchRecords, result("R", "A", "call_b")]);
    expect(heads(store)).toEqual({ trunk: "A", active: "entry" });
    expect(store.recoveryNotices).toEqual([]);
    await store.close();
  });

  test("replays head moves after a committed epoch compaction", async () => {
    const store = await reopenWith([
      node("u", null, { role: "user", text: "hi" }),
      head("trunk", "u"),
      head("active", "u"),
      node("root2", null, { role: "user", text: "summary" }),
      {
        kind: "epoch_compact",
        laneId: LANE,
        newEpoch: 2,
        previousHeadNodeId: "u",
        newRootNodeId: "root2",
        epochArtifactRef: "ep_1",
        summary: "summary",
      },
    ]);
    expect(heads(store)).toEqual({ trunk: "root2", active: "root2" });
    await store.close();
  });
});

test("replays retained turns after a committed epoch compaction", async () => {
  const inEpoch2 = (record: SessionRecordInput) => ({ ...record, epoch: 2 }) as SessionRecordInput;
  const store = await reopenWith([
    node("u", null, { role: "user", text: "hi" }),
    head("trunk", "u"),
    head("active", "u"),
    inEpoch2(node("root2", null, { role: "user", text: "summary" })),
    inEpoch2(node("kept", "root2", { role: "user", text: "latest" })),
    {
      kind: "epoch_compact",
      laneId: LANE,
      newEpoch: 2,
      previousHeadNodeId: "u",
      newRootNodeId: "root2",
      epochArtifactRef: "ep_1",
      summary: "summary",
    },
  ]);
  expect(heads(store)).toEqual({ trunk: "kept", active: "kept" });
  await store.close();
});

describe("active-head repair", () => {
  test("repairs a dangling branch call only on the branch, leaving trunk at A", async () => {
    const store = await reopenWith([
      ...openBranchRecords,
      assistant("B1", "entry", ["call_x", "run_shell"], ["call_y", "grep"]),
      head("active", "B1"),
    ]);
    const state = heads(store);
    expect(state.trunk).toBe("A");
    const repaired = findNode(store, state.active)!;
    expect(repaired.parentId).toBe("B1");
    expect(repaired.irView.toolResults).toEqual(
      ["call_x", "call_y"].map((toolUseId) => ({
        toolUseId,
        content: INTERRUPTED_TOOL_MESSAGE,
        isError: true,
      })),
    );
    expect(
      store.getRecords().filter((r) => r.kind === "node_append" && r.parentId === "A"),
    ).toHaveLength(1);
    await store.close();
    const again = open();
    expect(again.recoveryNotices).toEqual([]);
    await again.close();
  });

  test("moves both heads when the dangling call is on trunk", async () => {
    const store = await reopenWith([
      node("u", null, { role: "user", text: "hi" }),
      assistant("a1", "u", ["call_1", "run_shell"]),
      head("trunk", "a1"),
      head("active", "a1"),
    ]);
    const state = heads(store);
    expect(state.trunk).toBe(state.active!);
    expect(findNode(store, state.active)!.irView.toolResults![0]!.isError).toBe(true);
    await store.close();
  });

  test("never repairs a closed branch", async () => {
    const store = await reopenWith([
      ...openBranchRecords,
      assistant("B1", "entry", ["call_d", "discard"]),
      head("active", "B1"),
      result("R", "A", "call_b"),
      closeRecord,
      head("trunk", "R"),
      head("active", "R"),
    ]);
    expect(store.recoveryNotices).toEqual([]);
    await store.close();
  });

  test("completes an interrupted branch entry without repairing trunk", async () => {
    const store = await reopenWith(openBranchRecords.slice(0, -1));
    expect(heads(store)).toEqual({ trunk: "A", active: "entry" });
    await store.close();
  });

  test("aligns heads when a crash separates the paired head moves", async () => {
    const store = await reopenWith([
      node("u", null, { role: "user", text: "hi" }),
      head("trunk", "u"),
      head("active", "u"),
      node("a1", "u", { role: "assistant", text: "done" }),
      head("trunk", "a1"),
    ]);
    expect(heads(store)).toEqual({ trunk: "a1", active: "a1" });
    await store.close();
  });
});
