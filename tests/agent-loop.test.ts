import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ApiLane, isTransientError, type ApiLaneOptions } from "../src/api-lane/agent-loop.js";
import { CORE_TOOL_DEFINITIONS, CodingTools } from "../src/api-lane/tools.js";
import { AllowAllPermissionPolicy } from "../src/core/permissions.js";
import { FileSessionStore } from "../src/core/session-store.js";
import type {
  AdapterRequest,
  AdapterResponse,
  BranchCloseRecord,
  LaneEvent,
  ProviderAdapter,
  SessionRecord,
  ToolCall,
} from "../src/core/types.js";
import { FakeArtifactStore, FakeSnapshotService, findPairingErrors } from "./support/fakes.js";

type Reply = Partial<Omit<AdapterResponse, "usage">> & { input?: number; output?: number };
type Step = Reply | Error | ((request: AdapterRequest, signal?: AbortSignal) => Promise<Reply>);

class ScriptedAdapter implements ProviderAdapter {
  readonly provider = "sim";
  readonly profile = {
    provider: "sim",
    modelId: "m",
    minPrefixTokens: 0,
    maxBreakpoints: 4,
    lookbackPositions: 20,
    trailingUncachedTokens: 0,
    cacheReadMultiplier: 0.05,
    cacheWriteMultiplier: 1.25,
    defaultTtlMs: 300_000,
    roundingQuantumTokens: 1,
    supportsExplicitBreakpoints: true,
  };
  readonly requests: AdapterRequest[] = [];
  readonly steps: Step[];

  constructor(steps: Step[]) {
    this.steps = steps;
  }

  formatRequest(params: Omit<AdapterRequest, "serializedPayload">): AdapterRequest {
    const serializedPayload = params.nodes
      .map((node) => JSON.stringify([node.role, node.rawProviderBlocks, node.irView]))
      .join("\n");
    return { ...params, serializedPayload };
  }

  async send(request: AdapterRequest, signal?: AbortSignal): Promise<AdapterResponse> {
    expect(findPairingErrors(request.nodes)).toEqual([]);
    expect(request.nodes.at(-1)!.role).toBe("user");
    this.requests.push(request);
    const step = this.steps.shift();
    if (!step) throw new Error("Script exhausted");
    if (step instanceof Error) throw step;
    const reply = typeof step === "function" ? await step(request, signal) : step;
    const toolCalls = reply.toolCalls ?? [];
    return {
      requestId: request.requestId,
      provider: "sim",
      modelId: "m",
      stopReason: reply.stopReason ?? (toolCalls.length > 0 ? "tool_use" : "end_turn"),
      text: reply.text ?? "",
      toolCalls,
      rawProviderBlocks: reply.rawProviderBlocks ?? [{ native: reply.text ?? "", toolCalls }],
      usage: {
        inputUncached: reply.input ?? 100,
        cacheWrite: 0,
        cacheRead: 0,
        outputTokens: reply.output ?? 10,
      },
    };
  }

  parseResponse(): AdapterResponse {
    throw new Error("unused");
  }

  estimateTokens(text: string): number {
    return Math.ceil(text.length / 4);
  }
}

let baseDir: string;
let root: string;
let store: FileSessionStore;
let artifacts: FakeArtifactStore;
let snapshots: FakeSnapshotService;
let sleeps: number[];

const openStore = () =>
  FileSessionStore.open({ projectRoot: root, sessionId: "s", baseDir, isGitRepo: false });

function makeLane(steps: Step[], options: Partial<ApiLaneOptions> = {}) {
  const adapter = new ScriptedAdapter(steps);
  const lane = new ApiLane({
    id: "lane_1",
    adapter,
    store,
    artifacts,
    snapshots,
    tools: new CodingTools({
      workspaceRoot: root,
      permissions: new AllowAllPermissionPolicy(),
    }),
    modelId: "m",
    effort: "medium",
    systemPrompt: "system",
    sleep: async (ms) => void sleeps.push(ms),
    clock: { now: () => 1_000 },
    ...options,
  });
  return { lane, adapter };
}

async function collect(
  lane: ApiLane,
  text = "do the task",
  signal?: AbortSignal,
): Promise<LaneEvent[]> {
  const events: LaneEvent[] = [];
  for await (const event of lane.runTurn({ text }, signal)) events.push(event);
  return events;
}

const call = (id: string, name: string, args: Record<string, unknown> = {}): ToolCall => ({
  id,
  name,
  args,
});
const uses = (...toolCalls: ToolCall[]): Reply => ({ toolCalls });
const records = <K extends SessionRecord["kind"]>(kind: K) =>
  store.getRecords().filter((r): r is Extract<SessionRecord, { kind: K }> => r.kind === kind);
const exits = () => records("branch_close").map((r: BranchCloseRecord) => r.exit);
const stopReason = (events: LaneEvent[]) => {
  const last = events.at(-1)!;
  return last.type === "turn_end" ? last.stopReason : undefined;
};
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
const openBranch = uses(call("b1", "branch", { goal: "look" }));

beforeEach(() => {
  baseDir = mkdtempSync(path.join(tmpdir(), "mh-loop-"));
  root = path.join(baseDir, "work");
  mkdirSync(root);
  writeFileSync(path.join(root, "a.txt"), "alpha");
  store = openStore();
  artifacts = new FakeArtifactStore(store);
  snapshots = new FakeSnapshotService();
  sleeps = [];
});

afterEach(async () => {
  await store.close();
  rmSync(baseDir, { recursive: true, force: true });
});

describe("basic turns", () => {
  test("runs tools and records shared turn events", async () => {
    const { lane, adapter } = makeLane([
      { text: "reading", toolCalls: [call("c1", "read_file", { path: "a.txt" })] },
      { text: "done" },
    ]);
    const events = await collect(lane);
    expect(events.map((e) => e.type)).toEqual([
      "usage",
      "text",
      "tool_call",
      "tool_result",
      "usage",
      "text",
      "turn_end",
    ]);
    expect(records("turn_event").map((r) => r.type)).toEqual([
      "user",
      "assistant_text",
      "tool_call",
      "tool_result",
      "assistant_text",
      "turn_end",
    ]);
    expect(records("turn_event")[3]).toMatchObject({ toolCallId: "c1", toolResult: "alpha" });
    expect(adapter.requests[0]!.tools).toEqual([...CORE_TOOL_DEFINITIONS]);
    expect(adapter.requests[1]!.serializedPayload).toStartWith(
      adapter.requests[0]!.serializedPayload,
    );
    expect(lane.lastSeenSeq).toBe(records("turn_event").at(-1)!.seq);
    expect(records("lane_update")).toHaveLength(1);
    expect(lane.warmth(2_000)).toBe("likely_warm");
    expect(lane.warmth(400_000)).toBe("likely_cold");
  });

  test("routes output through the interceptor and unfold around it", async () => {
    const seen: string[] = [];
    const { lane, adapter } = makeLane(
      [
        uses(call("c1", "read_file", { path: "a.txt" }), call("c2", "unfold", { ref: "out_1" })),
        {},
      ],
      {
        interceptOutput: async (toolName, rawText, meta) => {
          seen.push(`${toolName}:${rawText}:${meta.callIndex}/${meta.callsInTurn}`);
          return { toolUseId: "x", content: "preview", isError: false, artifactRefs: ["out_9"] };
        },
        unfold: async (args) => ({
          ref: args.ref,
          view: "text",
          totalLines: 1,
          totalChars: 5,
          matched: true,
          content: "UNFOLDED",
        }),
      },
    );
    await collect(lane);
    expect(seen).toEqual(["read_file:alpha:0/2"]);
    const node = adapter.requests[1]!.nodes.at(-1)!;
    expect(node.artifactRefs).toEqual(["out_9"]);
    expect(node.irView.toolResults!.map((r) => [r.toolUseId, r.content.split("\n").at(-1)])).toEqual(
      [
        ["c1", "preview"],
        ["c2", "UNFOLDED"],
      ],
    );
  });

  test("bounds parallel unfold results to one turn cap without losing a call", async () => {
    const calls = Array.from({ length: 6 }, (_, i) => call(`u${i}`, "unfold", { ref: `out_${i}` }));
    const { lane, adapter } = makeLane([uses(...calls), {}], {
      unfold: async ({ ref }) => ({
        ref,
        view: "text",
        totalLines: 1,
        totalChars: 1,
        matched: true,
        content: "é".repeat(5_000),
      }),
    });
    await collect(lane);
    const results = adapter.requests[1]!.nodes.at(-1)!.irView.toolResults!;
    const bytes = results.reduce((sum, r) => sum + Buffer.byteLength(r.content), 0);
    expect(bytes).toBeLessThanOrEqual(32 * 1024);
    expect(results.map((r) => r.content.includes("not shown"))).toEqual([
      false, false, false, true, true, true,
    ]);
    expect(results[5]!.content).toStartWith("[out_5]");
  });

  test("truncates a single oversized unfold on a character boundary", async () => {
    const { lane, adapter } = makeLane([uses(call("u", "unfold", { ref: "out_1" })), {}], {
      unfold: async ({ ref }) => ({
        ref,
        view: "text",
        totalLines: 1,
        totalChars: 1,
        matched: true,
        content: "é".repeat(40_000),
      }),
    });
    await collect(lane);
    const { content } = adapter.requests[1]!.nodes.at(-1)!.irView.toolResults![0]!;
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(32 * 1024);
    expect(content).toContain("truncated at the turn output cap");
    expect(content).not.toContain("\ufffd");
  });

  test("shows the no-match outline once", async () => {
    const { lane, adapter } = makeLane([uses(call("u", "unfold", { ref: "out_1" })), {}], {
      unfold: async ({ ref }) => ({
        ref,
        view: "text",
        totalLines: 1,
        totalChars: 1,
        matched: false,
        outline: "OUTLINE",
        content: "no match for 'x'\nOUTLINE",
      }),
    });
    await collect(lane);
    const { content } = adapter.requests[1]!.nodes.at(-1)!.irView.toolResults![0]!;
    expect(content.split("OUTLINE")).toHaveLength(2);
  });

  test("hands a whole turn to the batch interceptor and survives its failure", async () => {
    const sizes: number[] = [];
    const reads = uses(
      call("c1", "read_file", { path: "a.txt" }),
      call("c2", "read_file", { path: "a.txt" }),
    );
    const { lane, adapter } = makeLane([reads, reads, {}], {
      interceptOutputBatch: async (outputs) => {
        sizes.push(outputs.length);
        if (sizes.length === 2) throw new Error("disk full");
        return outputs.map(({ toolUseId, isError }) => ({ toolUseId, isError, content: "p" }));
      },
    });
    expect(stopReason(await collect(lane))).toBe("end_turn");
    expect(sizes).toEqual([2, 2]);
    expect(adapter.requests[2]!.nodes.at(-1)!.irView.toolResults![0]!.content).toContain(
      "disk full",
    );
  });

  test("composes handoff context into the prompt but logs only the user text", async () => {
    await artifacts.writeArtifact({ kind: "capsule", view: "text", content: "CAPSULE" });
    const { lane, adapter } = makeLane([{}]);
    for await (const _ of lane.runTurn({
      text: "go",
      capsuleRef: "cap_1",
      deltaText: "DELTA",
      changedFiles: ["x.ts"],
    }));
    const { text } = adapter.requests[0]!.nodes[0]!.irView;
    for (const part of ["CAPSULE", "DELTA", "x.ts", "go"]) expect(text).toContain(part);
    expect(records("turn_event")[0]!.text).toBe("go");
  });

  test("does not execute truncated tool calls", async () => {
    const { lane, adapter } = makeLane([
      {
        toolCalls: [call("c1", "run_shell", { command: "touch ran" })],
        stopReason: "max_tokens",
      },
      {},
    ]);
    await collect(lane);
    expect(existsSync(path.join(root, "ran"))).toBe(false);
    expect(adapter.requests[1]!.nodes.at(-1)!.irView.toolResults![0]!.isError).toBe(true);
  });

  test("stops runaway turns", async () => {
    const loopStep = uses(call("c", "glob", { pattern: "*" }));
    const { lane } = makeLane([loopStep, loopStep, loopStep], { maxStepsPerTurn: 2 });
    expect(stopReason(await collect(lane))).toBe("max_steps");
  });
});

describe("branching", () => {
  test("folds large branches and keeps the trunk prefix byte-identical", async () => {
    const { lane, adapter } = makeLane([
      openBranch,
      uses(call("c1", "read_file", { path: "a.txt" })),
      { ...uses(call("f1", "fold", { findings: ["alpha found"] })), input: 9_000 },
      { text: "answer" },
    ]);
    const events = await collect(lane);
    expect(events.filter((e) => e.type === "branch_event")).toEqual([
      { type: "branch_event", branchId: "br_1", action: "open" },
      {
        type: "branch_event",
        branchId: "br_1",
        action: "close",
        exit: "fold",
        renderedRef: "br_1",
      },
    ]);
    expect(records("usage_record").map((r) => r.isTrunk)).toEqual([true, false, false, true]);
    const [, inside, , after] = adapter.requests;
    expect(inside!.forkNodeId).toBe(inside!.nodes[1]!.nodeId);
    expect(after!.forkNodeId).toBeUndefined();
    expect(after!.nodes).toHaveLength(3);
    const shared = inside!.serializedPayload.split("\n").slice(0, 2).join("\n");
    expect(after!.serializedPayload).toStartWith(shared);
    expect(after!.serializedPayload).toContain("alpha found");
    expect(after!.serializedPayload).not.toContain("f1");
  });

  test("keeps small folds inline", async () => {
    const { lane, adapter } = makeLane([
      openBranch,
      uses(call("f1", "fold", { findings: ["tiny"] })),
      {},
    ]);
    await collect(lane);
    expect(exits()).toEqual(["inline"]);
    expect(adapter.requests[2]!.serializedPayload).toStartWith(
      adapter.requests[1]!.serializedPayload,
    );
  });

  test("rejects control calls with siblings while running the siblings", async () => {
    const { lane, adapter } = makeLane([
      uses(call("b1", "branch", { goal: "g" }), call("c1", "read_file", { path: "a.txt" })),
      openBranch,
      uses(call("d1", "discard", { reason: "r" }), call("c2", "read_file", { path: "a.txt" })),
      uses(call("b2", "branch", { goal: "nested" })),
      uses(call("d2", "discard", { reason: "" })),
      uses(call("d3", "discard", { reason: "bad idea" })),
      uses(call("f1", "fold", { findings: ["late"] })),
      {},
    ]);
    await collect(lane);
    const answers = adapter.requests
      .slice(1)
      .map((r) => r.nodes.at(-1)!.irView.toolResults!.map((t) => [t.toolUseId, t.isError]));
    expect(answers).toEqual([
      [["b1", true], ["c1", false]],
      [["b1", false]],
      [["d1", true], ["c2", false]],
      [["b2", true]],
      [["d2", true]],
      [["b1", false]],
      [["f1", true]],
    ]);
    expect(exits()).toEqual(["discard"]);
  });

  test("auto-folds on plain end_turn and continues on trunk", async () => {
    const { lane } = makeLane([openBranch, { text: "forgot to fold" }, { text: "final" }]);
    const events = await collect(lane);
    expect(exits()).toEqual(["auto_folded"]);
    expect(events.filter((e) => e.type === "text").at(-1)).toEqual({ type: "text", text: "final" });
    expect(records("branch_close")[0]!.summary).toContain("forgot to fold");
  });

  test("auto-folds when the step budget runs out", async () => {
    const read = uses(call("c", "read_file", { path: "a.txt" }));
    const { lane } = makeLane([openBranch, read, read, {}], { branchBudget: { maxSteps: 2 } });
    await collect(lane);
    expect(records("branch_close")[0]).toMatchObject({
      exit: "auto_folded",
      reason: "step_budget",
    });
  });

  test("turns a failed close into an error result and keeps the branch open", async () => {
    const { lane } = makeLane([
      openBranch,
      async () => {
        artifacts.failKind = "branch";
        return uses(call("d1", "discard", { reason: "r" }));
      },
      async () => {
        artifacts.failKind = undefined;
        return uses(call("c1", "read_file", { path: "a.txt" }));
      },
      uses(call("d2", "discard", { reason: "r" })),
      {},
    ]);
    const events = await collect(lane);
    expect(
      events.some((e) => e.type === "tool_result" && e.toolResult.content.includes("cannot write branch")),
    ).toBe(true);
    expect(exits()).toEqual(["discard"]);
  });
});

describe("retries", () => {
  test("retries transient errors with backoff before anything else", async () => {
    const reset = Object.assign(new Error("reset"), { code: "ECONNRESET" });
    const { lane, adapter } = makeLane([
      openBranch,
      httpError(429),
      httpError(503),
      reset,
      uses(call("d1", "discard", { reason: "r" })),
      {},
    ]);
    const events = await collect(lane);
    expect(sleeps).toEqual([500, 1_000, 2_000]);
    expect(events.filter((e) => e.type === "error").every((e) => e.retryable)).toBe(true);
    expect(exits()).toEqual(["discard"]);
    expect(adapter.requests[1]).toBe(adapter.requests[4]!);
  });

  test("auto-folds a branch after retries are exhausted", async () => {
    const { lane } = makeLane([
      openBranch,
      ...Array.from({ length: 4 }, () => httpError(500)),
      { text: "recovered" },
    ]);
    const events = await collect(lane);
    expect(records("branch_close")[0]).toMatchObject({ exit: "auto_folded", reason: "api_error" });
    expect(stopReason(events)).toBe("end_turn");
  });

  test("does not retry permanent errors on trunk", async () => {
    const { lane, adapter } = makeLane([httpError(400)]);
    const events = await collect(lane);
    expect(adapter.requests).toHaveLength(1);
    expect(events.at(-2)).toMatchObject({ type: "error", retryable: false, code: "http_400" });
    expect(stopReason(events)).toBe("error");
    expect(records("lane_update")).toHaveLength(0);
    expect(lane.lastSeenSeq).toBe(0);
  });

  test("classifies transient errors", () => {
    expect(isTransientError(httpError(529))).toBe(true);
    expect(isTransientError(httpError(401))).toBe(false);
    expect(isTransientError(new TypeError("fetch failed"))).toBe(true);
    expect(isTransientError(new Error("x", { cause: { code: "ETIMEDOUT" } }))).toBe(true);
    expect(isTransientError(new Error("bug"))).toBe(false);
    expect(isTransientError(undefined)).toBe(false);
  });
});

describe("interruption", () => {
  test("pauses a branch on abort, then supports both harness closes and resuming", async () => {
    const abort = new AbortController();
    const { lane, adapter } = makeLane([
      openBranch,
      async () => {
        setTimeout(() => abort.abort(), 100);
        return uses(
          call("c1", "run_shell", { command: "sleep 20" }),
          call("c2", "run_shell", { command: "touch ran" }),
        );
      },
    ]);
    const events = await collect(lane, "go", abort.signal);
    expect(stopReason(events)).toBe("aborted");
    expect(events.at(-2)).toEqual({ type: "branch_event", branchId: "br_1", action: "pause" });
    expect(existsSync(path.join(root, "ran"))).toBe(false);
    expect(lane.activeBranch?.paused).toBe(true);
    expect(lane.tree.getUnansweredToolCallIds()).toEqual([]);

    adapter.steps.push(async () => {
      expect(lane.activeBranch?.paused).toBe(false);
      throw Object.assign(new Error("cancelled"), { name: "AbortError" });
    });
    adapter.steps.push({ text: "trunk" });
    await collect(lane, "continue");
    expect(exits()).toEqual(["auto_folded"]);
  });

  test("harness close commands act on the paused branch", async () => {
    const abort = new AbortController();
    const { lane, adapter } = makeLane([
      openBranch,
      async () => {
        abort.abort();
        throw new Error("aborted");
      },
    ]);
    await collect(lane, "go", abort.signal);
    const outcome = await lane.closePausedBranch("discard", "user said no");
    expect(outcome.exit).toBe("discard");
    adapter.steps.push({ text: "ok" });
    expect(stopReason(await collect(lane, "next"))).toBe("end_turn");
    expect(adapter.requests.at(-1)!.serializedPayload).toContain("user said no");
  });

  test("a consumer that stops early leaves a valid, resumable lane", async () => {
    const { lane, adapter } = makeLane([uses(call("c1", "run_shell", { command: "touch ran" }))]);
    for await (const event of lane.runTurn({ text: "go" })) {
      if (event.type === "tool_call") break;
    }
    expect(existsSync(path.join(root, "ran"))).toBe(false);
    expect(lane.tree.getUnansweredToolCallIds()).toEqual([]);
    adapter.steps.push({ text: "fine" });
    expect(stopReason(await collect(lane, "again"))).toBe("end_turn");
  });

  test("resumes from disk with a locked configuration and identical history", async () => {
    const first = makeLane([
      openBranch,
      uses(call("c1", "read_file", { path: "a.txt" })),
      Object.assign(new Error("bad"), { status: 400 }),
      httpError(400),
    ]);
    await collect(first.lane);
    const before = first.lane.tree.getActivePath();
    await store.close();
    store = openStore();
    expect(store.recoveryNotices).toEqual([]);
    const second = makeLane([{ text: "back" }], { systemPrompt: "changed" });
    expect(second.lane.tree.getActivePath()).toEqual(before);
    await collect(second.lane, "resume");
    expect(second.adapter.requests[0]!.systemPrompt).toBe("system");
    expect(() => makeLane([], { effort: "high" })).toThrow("different provider, model, or effort");
  });
});

describe("epoch compaction", () => {
  test("compacts mid-turn once results are recorded and preserves the objective", async () => {
    const { lane, adapter } = makeLane(
      [{ ...uses(call("c1", "read_file", { path: "a.txt" })), input: 50_000 }, { text: "done" }],
      { contextBudgetTokens: 20_000 },
    );
    await collect(lane, "ORIGINAL TASK");
    const [compaction] = records("epoch_compact");
    expect(compaction).toMatchObject({ newEpoch: 2, epochArtifactRef: "ep_1" });
    const request = adapter.requests[1]!;
    expect(request.nodes).toHaveLength(1);
    expect(request.nodes[0]).toMatchObject({
      nodeId: compaction!.newRootNodeId,
      parentId: null,
      epoch: 2,
    });
    for (const part of ["ORIGINAL TASK", "ep_1", "alpha"]) {
      expect(request.nodes[0]!.irView.text).toContain(part);
    }
    expect(artifacts.get("ep_1")?.kind).toBe("epoch");
    expect(artifacts.contents.get("ep_1")).toContain("alpha");
  });

  test("auto-folds an open branch first and skips compaction if that is enough", async () => {
    const { lane } = makeLane(
      [
        { ...openBranch, input: 5_000 },
        { ...uses(call("c1", "read_file", { path: "a.txt" })), input: 25_000 },
        {},
      ],
      { contextBudgetTokens: 20_000 },
    );
    await collect(lane);
    expect(records("branch_close")[0]).toMatchObject({
      exit: "auto_folded",
      reason: "context_budget",
    });
    expect(records("epoch_compact")).toHaveLength(0);
  });

  test("folds and then compacts when trunk alone is over budget", async () => {
    const { lane, adapter } = makeLane(
      [
        { ...openBranch, input: 30_000 },
        {},
      ],
      { contextBudgetTokens: 20_000 },
    );
    await collect(lane);
    const kinds = store.getRecords().map((r) => r.kind);
    expect(kinds.indexOf("branch_close")).toBeGreaterThan(-1);
    expect(kinds.indexOf("epoch_compact")).toBeGreaterThan(kinds.indexOf("branch_close"));
    expect(adapter.requests[1]!.nodes).toHaveLength(1);
  });

  test("compacts before a new prompt so the prompt itself survives verbatim", async () => {
    const { lane, adapter } = makeLane([{ text: "one", input: 30_000 }, { text: "two" }], {
      contextBudgetTokens: 20_000,
    });
    await collect(lane, "first");
    await collect(lane, "second");
    expect(adapter.requests[1]!.nodes.map((n) => n.epoch)).toEqual([2, 2]);
    expect(adapter.requests[1]!.nodes[1]!.irView.text).toBe("second");
  });
});

test("a crash after any record reloads to a valid, continuable lane", async () => {
  const { lane } = makeLane(
    [
      uses(call("c1", "read_file", { path: "a.txt" })),
      openBranch,
      uses(call("c2", "run_shell", { command: "echo hi" })),
      uses(call("d1", "discard", { reason: "no" })),
      uses(call("b2", "branch", { goal: "again" })),
      uses(call("f2", "fold", { findings: ["x"] })),
      { ...uses(call("c3", "read_file", { path: "a.txt" })), input: 50_000 },
      { text: "end" },
    ],
    { contextBudgetTokens: 20_000 },
  );
  await collect(lane);
  expect(exits()).toEqual(["discard", "inline"]);
  expect(records("epoch_compact")).toHaveLength(1);
  await store.close();
  const log = path.join(store.sessionDir, "session.jsonl");
  const lines = (await Bun.file(log).text()).trimEnd().split("\n");

  for (let kept = 2; kept <= lines.length; kept += 1) {
    for (const tail of ["", (lines[kept] ?? "").trimEnd()]) {
      writeFileSync(log, `${lines.slice(0, kept).join("\n")}\n${tail}`);
      store = openStore();
      artifacts = new FakeArtifactStore(store);
      const open = store
        .getRecords()
        .filter((r) => r.kind === "branch_open" || r.kind === "branch_close").length % 2;
      const resumed = makeLane([{ text: "ok" }, { text: "ok" }]);
      expect(Boolean(resumed.lane.activeBranch)).toBe(open === 1);
      const events = await collect(resumed.lane, "continue");
      expect({ kept, errors: events.filter((e) => e.type === "error") }).toEqual({
        kept,
        errors: [],
      });
      expect(stopReason(events)).toBe("end_turn");
      expect(findPairingErrors(resumed.lane.tree.getTrunkPath())).toEqual([]);
      await store.close();
    }
  }
}, 60_000);
