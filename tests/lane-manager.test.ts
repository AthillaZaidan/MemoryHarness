import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CacheSimAdapter } from "../src/api-lane/adapters/cache-sim.js";
import { createWiredApiLane, getSessionServices } from "../src/api-lane/factory.js";
import {
  LaneManager,
  chooseReturnStrategy,
  type LaneManagerOptions,
} from "../src/core/lane-manager.js";
import { AllowAllPermissionPolicy } from "../src/core/permissions.js";
import { FileSessionStore } from "../src/core/session-store.js";
import type {
  AdapterRequest,
  Lane,
  LaneEvent,
  LaneTurnInput,
  SessionRecord,
  SnapshotService,
  Warmth,
} from "../src/core/types.js";

const TTL = 300_000;
let baseDir: string;
let root: string;
let now: number;
let store: FileSessionStore;
let created: FakeLane[];

type Script = "ok" | "error" | "aborted" | "throw" | "silent";

class FakeLane implements Lane {
  readonly provider = "fake";
  readonly modelId: string;
  readonly ttlMs = TTL;
  readonly contextBudgetTokens = 100_000;
  readonly inputs: LaneTurnInput[] = [];
  lastSeenSeq = 0;
  lastActiveAt = 0;
  estimatedTokens = 0;
  script: Script = "ok";
  reply = "reply";
  during: () => void = () => {};

  constructor(
    readonly id: string,
    readonly kind: "api" | "cli" = "cli",
  ) {
    this.modelId = `model-${id}`;
  }

  warmth(at = now): Warmth {
    if (this.lastActiveAt === 0) return "unknown";
    return at - this.lastActiveAt < TTL ? "likely_warm" : "likely_cold";
  }

  async *runTurn(input: LaneTurnInput): AsyncGenerator<LaneEvent> {
    this.inputs.push(input);
    const base = { kind: "turn_event", laneId: this.id, turnId: `t${this.inputs.length}` } as const;
    store.append({ ...base, type: "user", text: input.text });
    if (this.script === "throw") throw new Error("subprocess died");
    if (this.script === "silent") return;
    this.during();
    if (this.script === "error") {
      yield { type: "error", message: "rate limited", retryable: false };
      yield { type: "turn_end", stopReason: "error", lastSeq: store.getLastSeq() };
      return;
    }
    store.append({ ...base, type: "assistant_text", text: this.reply });
    yield { type: "text", text: this.reply };
    const { seq } = store.append({ ...base, type: "turn_end", text: this.script });
    const stopReason = this.script === "ok" ? "end_turn" : this.script;
    yield { type: "turn_end", stopReason, lastSeq: seq };
  }
}

const factory = (laneId: string): FakeLane => {
  const lane = new FakeLane(laneId);
  created.push(lane);
  return lane;
};
const records = <K extends SessionRecord["kind"]>(kind: K) =>
  store.getRecords().filter((r): r is Extract<SessionRecord, { kind: K }> => r.kind === kind);

async function makeManager(options: Partial<LaneManagerOptions> = {}) {
  const { artifacts, snapshots } = getSessionServices(store);
  const manager = new LaneManager({ store, artifacts, snapshots, clock: { now: () => now }, ...options });
  const a = new FakeLane("a");
  manager.register("a", { lane: a, createLane: factory });
  manager.register("b", { createLane: factory });
  await manager.activate("a");
  await send(manager, "original task");
  return { manager, a };
}

async function send(manager: LaneManager, text: string): Promise<void> {
  for await (const _event of manager.runTurn({ text })) continue;
}

beforeEach(() => {
  baseDir = mkdtempSync(path.join(tmpdir(), "mh-lanes-"));
  root = path.join(baseDir, "work");
  mkdirSync(root);
  Bun.spawnSync(["git", "init", "-q"], { cwd: root });
  now = 1_800_000_000_000;
  created = [];
  store = FileSessionStore.open({ projectRoot: root, baseDir, sessionId: "s" });
});

afterEach(async () => {
  await store.close();
  rmSync(baseDir, { recursive: true, force: true });
});

test("return policy boundaries", () => {
  const pick = (warmth: Warmth, estimatedTokens: number) =>
    chooseReturnStrategy({ warmth, estimatedTokens, contextBudgetTokens: 100_000 });
  expect(pick("likely_warm", 100_000)).toBe("resume_delta");
  expect(pick("likely_warm", 100_001)).toBe("fresh_capsule");
  for (const warmth of ["likely_cold", "unknown"] as const) {
    expect(pick(warmth, 30_000)).toBe("resume_delta");
    expect(pick(warmth, 30_001)).toBe("fresh_capsule");
  }
  expect(
    chooseReturnStrategy({ warmth: "unknown", estimatedTokens: 20_000, contextBudgetTokens: 10_000 }),
  ).toBe("fresh_capsule");
});

test("a failed session_start snapshot is disclosed instead of aborting startup", async () => {
  const { artifacts, snapshots } = getSessionServices(store);
  const notices: string[] = [];
  let failures = 1;
  const flaky: SnapshotService = {
    capture: async (label) => {
      if (failures-- > 0) throw new Error("git broke");
      return snapshots.capture(label);
    },
    diff: (...args) => snapshots.diff(...args),
    listChangedFiles: (id) => snapshots.listChangedFiles(id),
  };
  const { manager } = await makeManager({
    snapshots: flaky,
    onNotice: (notice) => notices.push(notice),
  });
  expect(notices).toEqual(["Workspace snapshot failed (session_start): git broke"]);
  const { capsuleRef } = await manager.switchTo("b");
  expect(await artifacts.readViewText(capsuleRef!)).toContain("Files changed: unknown");
});

describe("switchTo", () => {
  test("first entry gets a full capsule", async () => {
    const { manager } = await makeManager();
    const result = await manager.switchTo("b", { text: "take over" });
    expect(result).toMatchObject({
      accepted: true,
      laneId: "b_1",
      returnStrategy: "fresh_capsule",
      capsuleRef: "cap_1",
      text: "reply",
    });
    expect(manager.activeKey).toBe("b");
    expect(created[0]!.inputs[0]).toEqual({ text: "take over", capsuleRef: "cap_1" });
    expect(records("lane_switch")).toMatchObject([
      { fromLaneId: "a", toLaneId: "b_1", mode: "switch", capsuleRef: "cap_1" },
    ]);
    expect(records("lane_create").map((record) => record.laneId)).toEqual(["a", "b_1"]);
  });

  test("warm return resumes with a delta of what changed meanwhile", async () => {
    const { manager, a } = await makeManager();
    await manager.switchTo("b", { text: "take over" });
    created[0]!.during = () => writeFileSync(path.join(root, "new.ts"), "x\n");
    await send(manager, "please add new.ts");
    a.estimatedTokens = 90_000;
    const result = await manager.switchTo("a", { text: "back" });
    expect(result).toMatchObject({ accepted: true, laneId: "a", returnStrategy: "resume_delta" });
    const input = a.inputs.at(-1)!;
    expect(input.capsuleRef).toBeUndefined();
    expect(input.changedFiles).toEqual(["new.ts"]);
    expect(input.deltaText).toContain("please add new.ts");
    expect(input.deltaText).toMatch(/Diff: .*out_\d+\.txt/);
    expect(input.deltaText).not.toContain("original task");
    expect(records("lane_switch").at(-1)).toMatchObject({
      mode: "switch",
      returnStrategy: "resume_delta",
      lastSeenSeq: a.lastSeenSeq,
    });
  });

  test.each([
    ["cold and small resumes", 30_000, TTL, "resume_delta"],
    ["cold and large starts fresh", 30_001, TTL, "fresh_capsule"],
    ["over budget starts fresh even when warm", 100_001, 0, "fresh_capsule"],
  ] as const)("%s", async (_name, tokens, elapsed, strategy) => {
    const { manager, a } = await makeManager();
    await manager.switchTo("b");
    a.estimatedTokens = tokens;
    now += elapsed;
    const result = await manager.switchTo("a", { text: "back" });
    expect(result.returnStrategy).toBe(strategy);
    if (strategy === "resume_delta") {
      expect(result.laneId).toBe("a");
      return;
    }
    expect(result.laneId).toBe("a_1");
    expect(a.inputs).toHaveLength(1);
    expect(manager.activeLane).toBe(created[1]!);
    expect(created[1]!.inputs[0]!.capsuleRef).toBe("cap_2");
    expect(records("lane_switch").at(-1)!.mode).toBe("fresh_after_switch");
  });

  test("honours a forced strategy and a custom cold limit", async () => {
    const { manager, a } = await makeManager({ coldResumeMaxTokens: 10 });
    await manager.switchTo("b");
    a.estimatedTokens = 500_000;
    expect((await manager.switchTo("a", { forceStrategy: "resume_delta" })).laneId).toBe("a");
    a.estimatedTokens = 11;
    await manager.switchTo("b");
    now += TTL;
    expect((await manager.switchTo("a")).returnStrategy).toBe("fresh_capsule");
  });

  test.each(["error", "aborted", "throw", "silent"] as const)(
    "a turn ending in %s changes nothing",
    async (script) => {
      const { manager, a } = await makeManager();
      await manager.switchTo("b");
      const [updates, switches, seen] = [
        records("lane_update").length,
        records("lane_switch").length,
        a.lastSeenSeq,
      ];
      a.script = script;
      const result = await manager.switchTo("a", { text: "back" });
      expect(result.accepted).toBe(false);
      expect(result.error).toBeTruthy();
      expect(a.lastSeenSeq).toBe(seen);
      expect(records("lane_update")).toHaveLength(updates);
      expect(records("lane_switch")).toHaveLength(switches);
      expect(manager.activeKey).toBe("b");
      a.script = "ok";
      expect((await manager.switchTo("a", { text: "back" })).accepted).toBe(true);
      expect(a.lastSeenSeq).toBeGreaterThan(seen);
    },
  );

  test.each(["error", "throw", "listener"] as const)(
    "a first turn failing by %s leaves no orphan lane and is retried in place",
    async (failure) => {
      const { manager } = await makeManager();
      let script: Script = failure === "listener" ? "ok" : failure;
      manager.register("c", {
        createLane: (laneId) => {
          const lane = factory(laneId);
          lane.script = script;
          return lane;
        },
      });
      const fail = () => {
        throw new Error("ui");
      };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const switching = manager.switchTo("c", failure === "listener" ? { onEvent: fail } : {});
        if (failure === "listener") await expect(switching).rejects.toThrow("ui");
        else expect((await switching).accepted).toBe(false);
      }
      expect(manager.activeKey).toBe("a");
      expect(manager.getLane("c")).toBeUndefined();
      expect(records("lane_create").map((record) => record.laneId)).toEqual(["a"]);
      expect(records("lane_switch")).toHaveLength(0);
      expect(created).toHaveLength(1);
      created[0]!.script = "ok";
      expect(await manager.switchTo("c")).toMatchObject({ accepted: true, laneId: "c_1" });
      expect(records("lane_create").map((record) => record.laneId)).toEqual(["a", "c_1"]);
    },
  );

  test("a failed first turn that called tools stays on record and is not reused", async () => {
    const { manager } = await makeManager();
    manager.register("c", {
      createLane: (laneId) => {
        const lane = factory(laneId);
        if (created.length === 1) {
          lane.script = "error";
          lane.during = () => {
            store.append({
              kind: "turn_event",
              laneId,
              turnId: "t1",
              type: "tool_call",
              toolCallId: "c1",
              toolName: "run_shell",
            });
          };
        }
        return lane;
      },
    });
    expect((await manager.switchTo("c")).accepted).toBe(false);
    expect(records("lane_create").map((record) => record.laneId)).toEqual(["a", "c_1"]);
    expect(await manager.switchTo("c")).toMatchObject({ accepted: true, laneId: "c_2" });
  });

  test("an already aborted switch creates no lane", async () => {
    const { manager } = await makeManager();
    const snapshots = records("snapshot_record").length;
    const result = await manager.switchTo("b", { signal: AbortSignal.abort() });
    expect(result).toMatchObject({ accepted: false, stopReason: "aborted" });
    expect(created).toHaveLength(0);
    expect(records("snapshot_record")).toHaveLength(snapshots);
  });

  test("pending tool_use blocks switching and borrowing", async () => {
    let pending = true;
    const { manager } = await makeManager({ hasPendingToolUse: () => pending });
    await expect(manager.switchTo("b")).rejects.toThrow("pending tool_use");
    await expect(manager.borrow("b", "task")).rejects.toThrow("pending tool_use");
    pending = false;
    const call = { kind: "turn_event", laneId: "a", turnId: "t9", toolCallId: "c1" } as const;
    store.append({ ...call, type: "tool_call", toolName: "run_shell" });
    await expect(manager.switchTo("b")).rejects.toThrow("pending tool_use");
    store.append({ ...call, type: "tool_result", toolResult: "ok" });
    expect((await manager.switchTo("b")).accepted).toBe(true);
  });

  test("rejects switching mid-turn, to the active lane, and to unknown lanes", async () => {
    const { manager } = await makeManager();
    const turn = manager.runTurn({ text: "go" });
    await turn.next();
    await expect(manager.switchTo("b")).rejects.toThrow("while a turn is running");
    await turn.return();
    await expect(manager.switchTo("a")).rejects.toThrow("already active");
    await expect(manager.switchTo("zzz")).rejects.toThrow("Unknown lane");
  });

  test("a throwing listener does not wedge the manager", async () => {
    const { manager } = await makeManager();
    const onEvent = () => {
      throw new Error("ui");
    };
    await expect(manager.switchTo("b", { onEvent })).rejects.toThrow("ui");
    expect(manager.activeKey).toBe("a");
    expect((await manager.switchTo("b")).accepted).toBe(true);
  });

  test("asks for enrichment only while the outgoing lane is warm", async () => {
    let asked = 0;
    const optionalModelEnrichment = async () => {
      asked += 1;
      throw new Error("rate limited");
    };
    const { manager } = await makeManager();
    expect((await manager.switchTo("b", { optionalModelEnrichment })).accepted).toBe(true);
    now += TTL;
    await manager.switchTo("a", { optionalModelEnrichment, forceStrategy: "fresh_capsule" });
    expect(asked).toBe(1);
  });
});

describe("borrow", () => {
  const borrowWith = async (elapsed: number, tokens: number) => {
    const { manager, a } = await makeManager();
    a.estimatedTokens = tokens;
    manager.register("strong", {
      createLane: (laneId) => {
        const lane = factory(laneId);
        lane.reply = "the bug is in auth.ts";
        lane.during = () => {
          now += elapsed;
        };
        return lane;
      },
    });
    const result = await manager.borrow("strong", "find the bug");
    return { manager, a, result };
  };

  test("returns the answer to a warm primary as an appended delta turn", async () => {
    const { manager, a, result } = await borrowWith(0, 90_000);
    expect(result).toMatchObject({
      accepted: true,
      answer: "the bug is in auth.ts",
      borrowed: { capsuleRef: "cap_1", laneId: "strong_1" },
      returned: { returnStrategy: "resume_delta", laneId: "a" },
    });
    expect(manager.activeLane).toBe(a);
    expect(created[0]!.inputs[0]!.text).toContain("find the bug");
    expect(a.inputs).toHaveLength(2);
    expect(a.inputs[1]!.text).toContain("the bug is in auth.ts");
    expect(a.inputs[1]!.deltaText).not.toContain("the bug is in auth.ts");
    expect(records("lane_switch").map((record) => record.mode)).toEqual(["borrow", "return"]);
  });

  test("starts a fresh primary when its cache expired while large", async () => {
    const { manager, a, result } = await borrowWith(TTL, 90_000);
    expect(result.returned).toMatchObject({ returnStrategy: "fresh_capsule", laneId: "a_1" });
    expect(a.inputs).toHaveLength(1);
    const fresh = manager.activeLane as FakeLane;
    expect(fresh.id).toBe("a_1");
    expect(fresh.inputs[0]!.text).toContain("the bug is in auth.ts");
    const { artifacts } = getSessionServices(store);
    const capsule = await artifacts.readViewText(fresh.inputs[0]!.capsuleRef!);
    expect(capsule).toContain("## Active objective (latest user message)\noriginal task");
  });

  test("leaves the primary untouched when the borrowed lane fails", async () => {
    const { manager, a } = await makeManager();
    const helper = new FakeLane("helper");
    helper.script = "error";
    manager.register("helper", { lane: helper });
    const result = await manager.borrow("helper", "task");
    expect(result).toMatchObject({ accepted: false, borrowed: { error: "rate limited" } });
    expect(result.returned).toBeUndefined();
    expect(a.inputs).toHaveLength(1);
    expect(records("lane_switch")).toHaveLength(0);
  });
});

test("estimateSwitchCost recommends without writing records", async () => {
  const { manager, a } = await makeManager();
  await manager.switchTo("b");
  a.estimatedTokens = 45_000;
  created[0]!.estimatedTokens = 120_000;
  const seq = store.getLastSeq();
  const params = { fromLaneId: "b_1", targetLaneId: "a", mode: "switch" } as const;
  const warm = await manager.estimateSwitchCost(params);
  expect(warm).toMatchObject({
    rawTranscriptTokens: 120_000,
    warmth: "likely_warm",
    returnStrategy: "resume_delta",
  });
  expect(warm.capsuleTokens).toBeGreaterThan(0);
  expect(warm.deltaTokens).toBeGreaterThan(0);
  expect(warm.summary).toContain("switch b -> a: resume + delta");
  expect(warm.summary).not.toContain("\n");
  now += TTL;
  const cold = await manager.estimateSwitchCost(params);
  expect(cold).toMatchObject({ warmth: "likely_cold", returnStrategy: "fresh_capsule" });
  expect(store.getLastSeq()).toBe(seq);
});

test("a guarded switch reuses recorded snapshots and stays within six git calls", async () => {
  const { manager } = await makeManager();
  writeFileSync(path.join(root, "a.txt"), "x\n");
  await send(manager, "edit a.txt");
  const trace = path.join(baseDir, "git-trace.log");
  const previous = process.env["GIT_TRACE"];
  process.env["GIT_TRACE"] = trace;
  try {
    await manager.estimateSwitchCost({ fromLaneId: "a", targetLaneId: "b", mode: "switch" });
    expect((await manager.switchTo("b")).accepted).toBe(true);
  } finally {
    if (previous === undefined) delete process.env["GIT_TRACE"];
    else process.env["GIT_TRACE"] = previous;
  }
  const calls = readFileSync(trace, "utf8").match(/trace: built-in: git [\w-]+/g) ?? [];
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.length).toBeLessThanOrEqual(6);
  expect(created[0]!.inputs[0]!.capsuleRef).toBe("cap_1");
});

test("borrow keeps a real ApiLane prefix byte-identical", async () => {
  const requests: AdapterRequest[] = [];
  const createLane = (laneId: string) =>
    createWiredApiLane({
      projectRoot: root,
      store,
      laneId,
      permissions: new AllowAllPermissionPolicy(),
      clock: { now: () => now },
      adapter: new CacheSimAdapter({
        clock: { now: () => now },
        responder: (request) => {
          requests.push(request);
          return { stopReason: "end_turn", text: `answer from ${laneId}` };
        },
      }),
    }).lane;
  const { artifacts, snapshots } = getSessionServices(store);
  const manager = new LaneManager({ store, artifacts, snapshots, clock: { now: () => now } });
  manager.register("main", { createLane });
  manager.register("strong", { createLane });
  await manager.activate("main");
  await send(manager, "first");
  const result = await manager.borrow("strong", "help");
  expect(result).toMatchObject({ accepted: true, answer: "answer from strong_1" });
  const [before, borrowed, after] = requests;
  expect(after!.laneId).toBe(before!.laneId);
  expect(after!.serializedPayload).toStartWith(before!.serializedPayload);
  expect(borrowed!.serializedPayload).toContain("# Handoff capsule");
  expect(records("lane_update")).toHaveLength(3);
  expect(records("usage_record").every((record) => record.avoidableMissTokens === 0)).toBe(true);
});
