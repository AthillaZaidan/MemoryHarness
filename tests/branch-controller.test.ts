import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BranchController } from "../src/api-lane/branch-controller.js";
import { ContextNodeTree } from "../src/api-lane/node-tree.js";
import { FileSessionStore } from "../src/core/session-store.js";
import type { BranchCloseRecord, NormalizedUsage, ToolCall } from "../src/core/types.js";
import { FakeArtifactStore, FakeSnapshotService, findPairingErrors } from "./support/fakes.js";

const usage = (input: number, output = 0): NormalizedUsage => ({
  inputUncached: input - 2,
  cacheWrite: 1,
  cacheRead: 1,
  outputTokens: output,
});

const FOLD_ARGS = {
  findings: ["root cause is X"],
  rejected: ["Y"],
  evidence: ["out_1"],
  openQuestions: [],
};

let baseDir: string;
let store: FileSessionStore;
let tree: ContextNodeTree;
let artifacts: FakeArtifactStore;
let snapshots: FakeSnapshotService;
let branches: BranchController;

const open = () =>
  FileSessionStore.open({ projectRoot: "/work/p", sessionId: "s", baseDir, isGitRepo: false });

const controller = () =>
  new BranchController({ tree, store, artifacts, snapshots, provider: "sim", modelId: "m" });

function assistant(...calls: ToolCall[]) {
  const node = tree.appendNode({
    parentId: tree.activeHeadId,
    irView: { role: "assistant", text: `turn ${calls.map((c) => c.name)}`, toolCalls: calls },
    rawProviderBlocks: [{ type: "thinking", signature: "SIGNATURE" }],
    provider: "sim",
    modelId: "m",
  });
  if (branches.activeBranch) tree.moveHead("active", node.nodeId, "assistant");
  else tree.moveBothHeads(node.nodeId, "assistant");
  return node;
}

const call = (id: string, name: string, args: Record<string, unknown> = {}): ToolCall => ({
  id,
  name,
  args,
});

async function enterBranch() {
  const branchCall = call("call_15", "branch", { goal: "find it" });
  const fork = assistant(branchCall);
  const outcome = await branches.openBranch(branchCall, "find it", 1_000);
  return { fork, outcome };
}

const closeRecord = () =>
  store.getRecords().findLast((r): r is BranchCloseRecord => r.kind === "branch_close")!;

beforeEach(() => {
  baseDir = mkdtempSync(path.join(tmpdir(), "mh-branch-"));
  store = open();
  tree = new ContextNodeTree(store, "lane_1");
  artifacts = new FakeArtifactStore(store);
  snapshots = new FakeSnapshotService();
  branches = controller();
  const root = tree.appendNode({
    parentId: null,
    irView: { role: "user", text: "task" },
    provider: "sim",
    modelId: "m",
  });
  tree.moveBothHeads(root.nodeId, "user");
});

afterEach(async () => {
  await store.close();
  rmSync(baseDir, { recursive: true, force: true });
});

describe("fork divergence", () => {
  test("branch and trunk answer the same call with different results", async () => {
    const { fork } = await enterBranch();
    expect(tree.trunkHeadId).toBe(fork.nodeId);
    expect(tree.getActivePath().at(-1)!.irView.toolResults).toEqual([
      { toolUseId: "call_15", content: "Entered branch br_1: find it", isError: false },
    ]);

    snapshots.changedFiles = ["src/a.ts"];
    snapshots.unifiedDiff = "diff --git a b";
    const foldCall = call("call_f", "fold", FOLD_ARGS);
    assistant(foldCall);
    branches.recordStep(usage(5_900, 100));
    expect(branches.branchTokens).toBe(5_000);
    const outcome = await branches.fold(foldCall, FOLD_ARGS);

    expect(outcome.exit).toBe("fold");
    const trunk = tree.getTrunkPath();
    expect(tree.getActivePath()).toEqual(trunk);
    expect(trunk).toHaveLength(3);
    expect(trunk[1]).toEqual(fork);
    const result = trunk[2]!.irView.toolResults![0]!;
    expect(result.toolUseId).toBe("call_15");
    for (const part of ["root cause is X", "br_1", "src/a.ts", "NOT reverted", "out_1"]) {
      expect(result.content).toContain(part);
    }
    expect(JSON.stringify(trunk)).not.toContain("call_f");
    expect(findPairingErrors(trunk)).toEqual([]);
    expect(artifacts.contents.get("out_1")).toBe("diff --git a b");
    expect(artifacts.contents.get("br_1")).not.toContain("SIGNATURE");
    expect(branches.activeBranch).toBeNull();
  });
});

describe("solo-call and placement invariants", () => {
  const reason = (toolCall: ToolCall, count = 1) => {
    const decision = branches.decide(toolCall, count);
    return decision.kind === "reject" ? decision.result : decision.kind;
  };

  test("control tools with siblings are rejected while siblings execute", async () => {
    for (const name of ["branch", "fold", "discard"]) {
      expect(reason(call("c", name, { goal: "g", reason: "r" }), 2)).toMatchObject({
        toolUseId: "c",
        isError: true,
        content: expect.stringContaining("only tool call"),
      });
    }
    expect(reason(call("c", "grep"), 2)).toBe("execute");
  });

  test("rejects close calls on trunk and nested branches", async () => {
    expect(reason(call("c", "fold", FOLD_ARGS))).toMatchObject({ isError: true });
    expect(reason(call("c", "discard", { reason: "r" }))).toMatchObject({ isError: true });
    await enterBranch();
    expect(reason(call("c", "branch", { goal: "again" }))).toMatchObject({
      isError: true,
      content: expect.stringContaining("Nested"),
    });
  });

  test("asks again when the vendor CLI could not read the arguments", () => {
    const args = { __unparsedToolInput: { raw: "{,}", len: 3 } };
    for (const name of ["fold", "run_shell"]) {
      expect(reason(call("c", name, args))).toMatchObject({
        isError: true,
        content: expect.stringContaining("not valid JSON"),
      });
    }
  });

  test("rejects invalid arguments", async () => {
    for (const goal of [undefined, "", "  ", 3]) {
      expect(reason(call("c", "branch", { goal }))).toMatchObject({ isError: true });
    }
    await enterBranch();
    for (const value of [undefined, "", " \n", 1]) {
      expect(reason(call("c", "discard", { reason: value }))).toMatchObject({ isError: true });
    }
    for (const args of [{}, { findings: [] }, { findings: "x" }, { ...FOLD_ARGS, rejected: [1] }]) {
      expect(reason(call("c", "fold", args))).toMatchObject({ isError: true });
    }
    expect(reason(call("c", "fold", { findings: ["only"] }))).toBe("fold");
  });
});

describe("branch exits", () => {
  test("small successful folds stay inline and answer the fold call", async () => {
    const { fork } = await enterBranch();
    const foldCall = call("call_f", "fold", FOLD_ARGS);
    const foldNode = assistant(foldCall);
    branches.recordStep(usage(5_899, 100));
    snapshots.changedFiles = ["b.ts"];
    const outcome = await branches.fold(foldCall, FOLD_ARGS);
    expect(outcome.exit).toBe("inline");
    const trunk = tree.getTrunkPath();
    const last = trunk.at(-1)!;
    expect(last.parentId).toBe(foldNode.nodeId);
    expect(closeRecord().trunkResultNodeId).toBe(last.nodeId);
    expect(last.irView.toolResults![0]!.toolUseId).toBe("call_f");
    expect(last.irView.toolResults![0]!.content).toStartWith(
      "Branch kept inline (4999 tokens < threshold) — now continuing on trunk.",
    );
    expect(last.irView.toolResults![0]!.content).toContain("b.ts");
    expect(trunk.map((n) => n.nodeId)).toContain(fork.nodeId);
    expect(findPairingErrors(trunk)).toEqual([]);
    expect(closeRecord().summary).toContain("root cause is X");
  });

  test("discard is never inline and records negative memory plus the patch", async () => {
    const { fork } = await enterBranch();
    snapshots.changedFiles = ["a.ts"];
    snapshots.unifiedDiff = "patch";
    assistant(call("call_d", "discard", { reason: "dead end" }));
    branches.recordStep(usage(1_010));
    const outcome = await branches.discard("dead end");
    expect(outcome).toMatchObject({ exit: "discard", diffArtifactRef: "out_1" });
    const last = tree.getTrunkPath().at(-1)!;
    expect(last.parentId).toBe(fork.nodeId);
    const { content } = last.irView.toolResults![0]!;
    for (const part of [
      "dead end",
      "Context discarded. Files were NOT reverted",
      "a.ts",
      "out_1",
    ]) {
      expect(content).toContain(part);
    }
    expect(closeRecord().reason).toBe("dead end");
  });

  test("auto fold uses the deterministic summary even for small branches", async () => {
    const { fork } = await enterBranch();
    assistant(call("c1", "run_shell", { command: "make" }));
    const outcome = await branches.autoFold("end_turn");
    expect(outcome.exit).toBe("auto_folded");
    expect(outcome.toolResult.content).toContain('"make" no recorded outcome');
    expect(tree.getTrunkPath().at(-1)!.parentId).toBe(fork.nodeId);
    expect(findPairingErrors(tree.getTrunkPath())).toEqual([]);
  });

  test("reports step and token budget exhaustion", async () => {
    await enterBranch();
    branches.recordStep(usage(40_999));
    expect(branches.exhaustedBudget).toBeUndefined();
    branches.recordStep(usage(41_000));
    expect(branches.exhaustedBudget).toBe("token_budget");
    for (let step = 0; step < 13; step += 1) branches.recordStep(usage(1_100));
    expect(branches.exhaustedBudget).toBe("step_budget");
  });

  test("carries user messages typed inside a closed branch back to trunk", async () => {
    await enterBranch();
    const message = tree.appendNode({
      parentId: tree.activeHeadId,
      irView: { role: "user", text: "also keep the API stable" },
      provider: "sim",
      modelId: "m",
    });
    tree.moveHead("active", message.nodeId, "user");
    const outcome = await branches.discard("x");
    expect(outcome.toolResult.content).not.toContain("also keep the API stable");
    expect(tree.requireNode(outcome.trunkResultNodeId).irView.text).toBe(
      "I sent this while br_1 was open:\n\nalso keep the API stable",
    );
  });

  test("discloses unknown changes", async () => {
    await enterBranch();
    snapshots.unknownChanges = true;
    const outcome = await branches.discard("x");
    expect(outcome.toolResult.content).toContain("unknown");
  });
});

describe("durability", () => {
  test("writes close records in the strict commit order", async () => {
    await enterBranch();
    snapshots.unifiedDiff = "patch";
    const before = store.getLastSeq();
    await branches.discard("no");
    const records = store.getRecordsSince(before);
    expect(records.map((r) => r.kind)).toEqual([
      "artifact_register",
      "artifact_register",
      "snapshot_record",
      "node_append",
      "branch_close",
      "head_move",
      "head_move",
    ]);
    expect(
      records.flatMap((r) => (r.kind === "head_move" ? [r.target] : [])),
    ).toEqual(["trunk", "active"]);
  });

  test("a failed close leaves the branch open and retryable", async () => {
    await enterBranch();
    artifacts.failKind = "branch";
    await expect(branches.discard("no")).rejects.toThrow("cannot write branch");
    expect(branches.activeBranch?.branchId).toBe("br_1");
    artifacts.failKind = undefined;
    expect((await branches.discard("no")).exit).toBe("discard");
  });

  test("closes with unknown changes when the exit snapshot cannot be captured", async () => {
    await enterBranch();
    snapshots.failNext = true;
    const { toolResult } = await branches.discard("no");
    expect(toolResult.content).toContain("could not be compared: snapshot failed.");
    expect(toolResult.content).toContain("Other file changes are unknown.");
    expect(branches.activeBranch).toBeNull();
    expect(closeRecord().exitSnapshotId).toBe("snap_1");
  });

  test("falls back to file names, then to unknown, when the diff is too large", async () => {
    snapshots.changedFiles = ["big.bin"];
    snapshots.failFullDiff = true;
    await enterBranch();
    const named = await branches.autoFold("end_turn");
    expect(named.filesChanged).toEqual(["big.bin"]);
    expect(named.toolResult.content).toContain("maxBuffer");
    expect(closeRecord().exitSnapshotId).toBe("snap_2");

    snapshots.failNamesDiff = true;
    await enterBranch();
    const unknown = await branches.autoFold("end_turn");
    expect(unknown.filesChanged).toEqual([]);
    expect(unknown.toolResult.content).toContain("NOT reverted):\nunknown");
  });

  test("closes with a caveat when the patch cannot be stored", async () => {
    await enterBranch();
    snapshots.unifiedDiff = "patch";
    artifacts.failKind = "patch";
    const outcome = await branches.discard("no");
    expect(outcome.diffArtifactRef).toBeUndefined();
    expect(outcome.toolResult.content).toContain("could not be saved: cannot write patch.");
  });

  test("restores an open branch as paused after a restart", async () => {
    const { fork } = await enterBranch();
    assistant();
    store.append({
      kind: "usage_record",
      laneId: "lane_1",
      requestId: "r",
      provider: "sim",
      modelId: "m",
      ...usage(3_000, 50),
      ttftMs: 0,
      costUsd: 0,
      avoidableMissTokens: 0,
    });
    await store.close();
    store = open();
    tree = ContextNodeTree.reconstructFromStore(store, "lane_1");
    branches = controller();
    expect(branches.activeBranch).toMatchObject({
      branchId: "br_1",
      forkNodeId: fork.nodeId,
      stepsUsed: 1,
      lastRequestTokens: 3_050,
      paused: true,
    });
  });
});

describe("paused branches", () => {
  test("close only when paused, with fold recorded as auto_folded", async () => {
    await enterBranch();
    await expect(branches.closePausedBranch("fold")).rejects.toThrow("not paused");
    expect(branches.pauseActiveBranch()?.paused).toBe(true);
    expect((await branches.closePausedBranch("fold")).exit).toBe("auto_folded");
    await expect(branches.closePausedBranch("fold")).rejects.toThrow("No branch");
  });

  test("discard needs a reason", async () => {
    await enterBranch();
    branches.pauseActiveBranch();
    await expect(branches.closePausedBranch("discard", " ")).rejects.toThrow("non-empty reason");
    expect((await branches.closePausedBranch("discard", "wrong path")).exit).toBe("discard");
    expect(closeRecord().reason).toBe("wrong path");
  });
});
