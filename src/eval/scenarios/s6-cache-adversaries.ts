import type { SimRequestResult } from "../../api-lane/adapters/cache-sim-engine.js";
import { CacheSimAdapter } from "../../api-lane/adapters/cache-sim.js";
import type { ContextNode, ToolDefinition } from "../../core/types.js";
import {
  VirtualClock,
  estimateTokens,
  gate,
  summarizeScenario,
  withEvalSession,
  type GateResult,
  type ScenarioResult,
} from "../harness.js";

const MINUTE_MS = 60_000;
const SMALL_TURN_TOKENS = 400;

export type CacheMissReason =
  | "ttl_expired"
  | "lookback_or_breakpoint_miss"
  | "breakpoint_gap"
  | "prefix_mutation";

export interface CacheObservation {
  label: string;
  avoidableMissTokens: number;
  cacheReadTokens: number;
  missReasons: string[];
}

export interface AdversaryResult {
  name: string;
  expectedReason: CacheMissReason;
  faulty: CacheObservation;
  control: CacheObservation;
}

export interface S6Result extends ScenarioResult {
  adversaries: AdversaryResult[];
}

interface DirectRequest {
  nodes: readonly ContextNode[];
  forkNodeId?: string;
  effort?: string;
  tools?: readonly ToolDefinition[];
}

const TOOL: ToolDefinition = {
  name: "read_file",
  description: "Read a file.",
  inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};
const REORDERED_TOOL: ToolDefinition = {
  inputSchema: { required: ["path"], properties: { path: { type: "string" } }, type: "object" },
  description: TOOL.description,
  name: TOOL.name,
};

const words = (tokens: number, seed: string): string =>
  `${seed} `.repeat(Math.ceil((tokens * 4) / (seed.length + 1))).slice(0, tokens * 4);

function buildNodes(count: number, tokensEach: number, offset = 0): ContextNode[] {
  return Array.from({ length: count }, (_, position) => {
    const index = offset + position;
    const role = index % 2 === 0 ? "user" : "assistant";
    const text = words(tokensEach, `message-${index}`);
    return {
      nodeId: `node_${index}`,
      parentId: index === 0 ? null : `node_${index - 1}`,
      laneId: "lane_direct",
      epoch: 1,
      role,
      irView: { role, text },
      rawProviderBlocks: [{ type: "text", text }],
      provider: "sim",
      modelId: "sim",
      toolCallIds: [],
    };
  });
}

async function observeDirect(
  label: string,
  modelId: string,
  requests: readonly DirectRequest[],
  headerTokens = 1_000,
): Promise<CacheObservation> {
  const clock = new VirtualClock();
  const adapter = new CacheSimAdapter({ modelId, clock, estimateTokens });
  const systemPrompt = words(headerTokens, "policy");
  const results: SimRequestResult[] = [];
  for (const [index, { nodes, forkNodeId, effort = "medium", tools = [TOOL] }] of requests.entries()) {
    const request = adapter.formatRequest({
      requestId: `req_${index}`,
      laneId: "lane_direct",
      modelId,
      effort,
      systemPrompt,
      tools,
      nodes,
      forkNodeId,
    });
    results.push((await adapter.send(request)).usage.raw as SimRequestResult);
    clock.advance(1_000);
  }
  return summarizeObservations(label, results);
}

function summarizeObservations(
  label: string,
  results: readonly SimRequestResult[],
): CacheObservation {
  return {
    label,
    avoidableMissTokens: results.reduce((sum, result) => sum + result.avoidableMissTokens, 0),
    cacheReadTokens: results.at(-1)!.cacheRead,
    missReasons: [...new Set(results.flatMap((result) => result.missReasons))],
  };
}

async function observePause(minutes: number): Promise<CacheObservation> {
  return withEvalSession({ arm: "A" }, async (session) => {
    const results: SimRequestResult[] = [];
    for (const text of [words(4_000, "design"), "Continue."]) {
      if (results.length > 0) session.clock.advance(minutes * MINUTE_MS);
      await session.runTurn(text, [{ text: "Understood." }]);
      results.push(session.adapter.engine.getLastResult(session.lane.id)!);
    }
    return summarizeObservations(`${minutes}-minute pause`, results);
  });
}

function longBranch(withForkBreakpoint: boolean): Promise<CacheObservation> {
  const nodes = buildNodes(31, 300);
  const trunk = nodes.slice(0, 7);
  return observeDirect(
    withForkBreakpoint ? "24-block branch, fork breakpoint" : "24-block branch, no fork breakpoint",
    "claude-sonnet-5-6",
    [{ nodes: trunk }, { nodes, forkNodeId: withForkBreakpoint ? trunk.at(-1)!.nodeId : undefined }],
  );
}

function smallTurns(modelId: string): Promise<CacheObservation> {
  const nodes = buildNodes(13, SMALL_TURN_TOKENS);
  const requests = [1, 3, 5, 7, 9, 11, 13].map((count) => ({ nodes: nodes.slice(0, count) }));
  return observeDirect(`${SMALL_TURN_TOKENS}-token turns on ${modelId}`, modelId, requests, 6_000);
}

function reorderedHistory(): Promise<CacheObservation> {
  const nodes = buildNodes(7, 300);
  const rewritten = nodes.map((node, index) =>
    index === 1 ? { ...node, rawProviderBlocks: [{ text: node.irView.text, type: "text" }] } : node,
  );
  return observeDirect("message keys reordered", "claude-sonnet-5-6", [
    { nodes: nodes.slice(0, 5) },
    { nodes: rewritten },
  ]);
}

function reorderedTools(): Promise<CacheObservation> {
  const nodes = buildNodes(7, 300);
  return observeDirect("tool schema keys reordered", "claude-sonnet-5-6", [
    { nodes: nodes.slice(0, 5) },
    { nodes, tools: [REORDERED_TOOL] },
  ]);
}

function effortChange(nextEffort: string): Promise<CacheObservation> {
  const nodes = buildNodes(7, 300);
  return observeDirect(`effort medium to ${nextEffort}`, "claude-sonnet-5-6", [
    { nodes: nodes.slice(0, 5), effort: "medium" },
    { nodes, effort: nextEffort },
  ]);
}

function adversaryGates({ name, expectedReason, faulty, control }: AdversaryResult): GateResult[] {
  return [
    gate(
      `${name}: the miss is reported`,
      faulty.avoidableMissTokens > 0 && faulty.missReasons.includes(expectedReason),
      `${faulty.avoidableMissTokens} tokens, ${faulty.missReasons.join(", ") || "no reason"}`,
    ),
    gate(
      `${name}: the control stays clean`,
      control.avoidableMissTokens === 0 && control.cacheReadTokens > 0,
      `${control.avoidableMissTokens} tokens missed, ${control.cacheReadTokens} read`,
    ),
  ];
}

export async function runScenarioS6(): Promise<S6Result> {
  const adversaries: AdversaryResult[] = [
    {
      name: "pause past the cache lifetime",
      expectedReason: "ttl_expired",
      faulty: await observePause(6),
      control: await observePause(4),
    },
    {
      name: "branch longer than the lookback",
      expectedReason: "lookback_or_breakpoint_miss",
      faulty: await longBranch(false),
      control: await longBranch(true),
    },
    {
      name: "small turns on Gemini",
      expectedReason: "breakpoint_gap",
      faulty: await smallTurns("gemini-4"),
      control: await smallTurns("claude-sonnet-5-6"),
    },
    {
      name: "changed JSON key order",
      expectedReason: "prefix_mutation",
      faulty: await reorderedHistory(),
      control: await reorderedTools(),
    },
    {
      name: "effort change",
      expectedReason: "prefix_mutation",
      faulty: await effortChange("high"),
      control: await effortChange("medium"),
    },
  ];
  return {
    ...summarizeScenario("S6", "Cache adversaries", [], adversaries.flatMap(adversaryGates)),
    adversaries,
  };
}
