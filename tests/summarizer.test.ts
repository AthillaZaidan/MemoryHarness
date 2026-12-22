import { describe, expect, test } from "bun:test";
import {
  renderNodesAsBranchText,
  summarizeBranchDeterministic,
  summarizeEpochDeterministic,
  truncateText,
} from "../src/core/summarizer.js";
import type { CanonicalMessageView, ContextNode } from "../src/core/types.js";

const node = (
  nodeId: string,
  irView: CanonicalMessageView,
  extra: Partial<ContextNode> = {},
): ContextNode => ({
  nodeId,
  parentId: "p",
  laneId: "lane_1",
  epoch: 1,
  role: irView.role,
  irView,
  rawProviderBlocks: [],
  provider: "sim",
  modelId: "m",
  toolCallIds: [],
  ...extra,
});

const nodes: ContextNode[] = [
  node("n_1", { role: "user", text: "fix the bug\nplease" }, { parentId: null }),
  node(
    "n_2",
    {
      role: "assistant",
      text: "running tests",
      toolCalls: [
        { id: "c1", name: "run_shell", args: { command: "bun test" } },
        { id: "c2", name: "read_file", args: { path: "a.ts" } },
      ],
    },
    { rawProviderBlocks: [{ type: "thinking", thinking: "SECRET_THOUGHT", signature: "SIG" }] },
  ),
  node("n_3", {
    role: "user",
    text: "",
    toolResults: [
      {
        toolUseId: "c1",
        content: "HUGE_PREVIEW",
        isError: true,
        exitCode: 1,
        artifactRefs: ["out_4"],
      },
      { toolUseId: "c2", content: "alpha\r\nbeta", isError: false },
    ],
  }),
];

describe("renderNodesAsBranchText", () => {
  test("is deterministic with physical line numbers", () => {
    const text = renderNodesAsBranchText(nodes);
    expect(renderNodesAsBranchText(structuredClone(nodes))).toBe(text);
    const lines = text.split("\n");
    expect(lines.pop()).toBe("");
    lines.forEach((line, index) => expect(line.startsWith(`L${index + 1}: `)).toBe(true));
    expect(text).toContain("L3: fix the bug\nL4: please\n");
    expect(text).not.toContain("\r");
  });

  test("renders spilled outputs as refs and excludes thinking and signatures", () => {
    const text = renderNodesAsBranchText(nodes);
    expect(text).toContain("exit=1 refs=out_4");
    expect(text).not.toContain("HUGE_PREVIEW");
    expect(text).not.toContain("SECRET_THOUGHT");
    expect(text).not.toContain("SIG");
    expect(text).toContain("alpha");
  });

  test("keeps closed-branch summaries that carry branch refs", () => {
    const closed = node("n_9", {
      role: "user",
      text: "",
      toolResults: [
        { toolUseId: "b", content: "FINDINGS", isError: false, artifactRefs: ["br_1", "out_2"] },
      ],
    });
    expect(renderNodesAsBranchText([closed])).toContain("FINDINGS");
  });

  test("rejects unknown renderer versions", () => {
    expect(() => renderNodesAsBranchText(nodes, 2)).toThrow("renderer version");
  });
});

describe("deterministic summaries", () => {
  test("branch summary lists commands, exit codes, files, diff, and last text", () => {
    const summary = summarizeBranchDeterministic(nodes, ["src/a.ts"], "out_7", "br_1");
    for (const part of [
      "branchRef: br_1",
      '"bun test" error exit=1 refs=out_4',
      "NOT reverted",
      "- src/a.ts",
      "diffArtifactRef: out_7",
      "running tests",
    ]) {
      expect(summary).toContain(part);
    }
    expect(summarizeBranchDeterministic([], "unknown", undefined, "br_2")).toContain("unknown");
  });

  test("epoch summary keeps objective, folds, negative memory, and recall ref", () => {
    const summary = summarizeEpochDeterministic(nodes, "ep_1", ["fold A"], ["tried B"]);
    for (const part of ["ep_1", "fix the bug\nplease", "- fold A", "- tried B", "beta"]) {
      expect(summary).toContain(part);
    }
  });

  test("epoch summary carries the previous epoch root forward", () => {
    const root = node(
      "r2",
      { role: "user", text: "ORIGINAL OBJECTIVE" },
      { parentId: null, epoch: 2 },
    );
    const summary = summarizeEpochDeterministic([root], "ep_2", [], []);
    expect(summary).toContain("Carried forward from the previous epoch:\nORIGINAL OBJECTIVE");
  });

  test("epoch summary stays bounded for long histories", () => {
    const many = Array.from({ length: 2_000 }, (_, index) =>
      node(`n_${index}`, { role: "user", text: `m${index} ${"x".repeat(5_000)}` }),
    );
    const ledger = Array.from({ length: 500 }, () => "y".repeat(5_000));
    expect(summarizeEpochDeterministic(many, "ep_1", ledger, ledger).length).toBeLessThan(120_000);
  });

  test("truncation never splits a surrogate pair", () => {
    expect(truncateText("ab😀cd", 3)).toBe("ab… [4 chars omitted]");
  });
});
