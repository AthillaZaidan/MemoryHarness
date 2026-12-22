import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ContextNodeTree } from "../src/api-lane/node-tree.js";
import { FileSessionStore } from "../src/core/session-store.js";

let baseDir: string;
let store: FileSessionStore;
let tree: ContextNodeTree;

const open = () =>
  FileSessionStore.open({ projectRoot: "/work/p", sessionId: "s", baseDir, isGitRepo: false });

const user = (parentId: string | null, text: string, epoch?: number) =>
  tree.appendNode({
    parentId,
    irView: { role: "user", text },
    provider: "sim",
    modelId: "m",
    epoch,
  });

beforeEach(() => {
  baseDir = mkdtempSync(path.join(tmpdir(), "mh-tree-"));
  store = open();
  tree = new ContextNodeTree(store, "lane_1");
});

afterEach(async () => {
  await store.close();
  rmSync(baseDir, { recursive: true, force: true });
});

describe("ContextNodeTree", () => {
  test("appending never moves heads and paths walk parents to the root", () => {
    const a = user(null, "a");
    const b = user(a.nodeId, "b");
    const c = user(a.nodeId, "c");
    expect(tree.getActivePath()).toEqual([]);
    tree.moveHead("trunk", b.nodeId, "t");
    tree.moveHead("active", c.nodeId, "t");
    expect(tree.getTrunkPath().map((n) => n.irView.text)).toEqual(["a", "b"]);
    expect(tree.getActivePath().map((n) => n.irView.text)).toEqual(["a", "c"]);
    expect(tree.getPathTo(a.nodeId)).toEqual([a]);
  });

  test("reconstructs heads from head_move records instead of the last node", async () => {
    const a = user(null, "a");
    tree.moveBothHeads(a.nodeId, "t");
    user(a.nodeId, "orphan");
    new ContextNodeTree(store, "lane_2").appendNode({
      parentId: null,
      irView: { role: "user", text: "other lane" },
      provider: "sim",
      modelId: "m",
    });
    await store.close();
    store = open();
    const restored = ContextNodeTree.reconstructFromStore(store, "lane_1");
    expect(restored.trunkHeadId).toBe(a.nodeId);
    expect(restored.activeHeadId).toBe(a.nodeId);
    expect(restored.size).toBe(2);
    expect(restored.getActivePath()).toEqual([a]);
  });

  test("preserves raw provider blocks verbatim across a reload", async () => {
    const raw = [
      { type: "thinking", thinking: "", signature: "abc+/=" },
      { z: 1, a: { thoughtSignature: "x\u2028y", big: "12345678901234567890" } },
    ];
    const node = tree.appendNode({
      parentId: null,
      irView: { role: "assistant", text: "different projection" },
      rawProviderBlocks: raw,
      provider: "sim",
      modelId: "m",
    });
    tree.moveBothHeads(node.nodeId, "t");
    await store.close();
    store = open();
    const restored = ContextNodeTree.reconstructFromStore(store, "lane_1");
    expect(JSON.stringify(restored.getActivePath()[0]!.rawProviderBlocks)).toBe(
      JSON.stringify(raw),
    );
  });

  test("nodes are deeply immutable", () => {
    const node = tree.appendNode({
      parentId: null,
      irView: { role: "assistant", text: "x" },
      rawProviderBlocks: [{ text: "x" }],
      provider: "sim",
      modelId: "m",
    });
    expect(() => {
      (node.rawProviderBlocks[0] as { text: string }).text = "y";
    }).toThrow();
    expect(() => node.toolCallIds.push("z")).toThrow();
  });

  test("a new epoch starts at its own root", () => {
    const a = user(null, "a");
    const root = user(null, "summary", 2);
    const next = user(root.nodeId, "next");
    expect(next.epoch).toBe(2);
    expect(tree.getPathTo(next.nodeId)).toEqual([root, next]);
    expect(() => user(a.nodeId, "bad", 2)).toThrow("epoch");
  });

  test("rejects unknown parents and heads", () => {
    expect(() => user("missing", "x")).toThrow("Unknown context node");
    expect(() => tree.moveHead("active", "missing", "x")).toThrow("Unknown context node");
  });

  test("reports unanswered tool calls on the active path", () => {
    const call = tree.appendNode({
      parentId: null,
      irView: {
        role: "assistant",
        text: "",
        toolCalls: [
          { id: "c1", name: "grep", args: {} },
          { id: "c2", name: "glob", args: {} },
        ],
      },
      provider: "sim",
      modelId: "m",
    });
    const partial = tree.appendNode({
      parentId: call.nodeId,
      irView: {
        role: "user",
        text: "",
        toolResults: [{ toolUseId: "c1", content: "", isError: false, artifactRefs: ["out_1"] }],
      },
      provider: "sim",
      modelId: "m",
    });
    expect(partial.artifactRefs).toEqual(["out_1"]);
    tree.moveHead("active", partial.nodeId, "t");
    expect(tree.getUnansweredToolCallIds()).toEqual(["c2"]);
  });
});
