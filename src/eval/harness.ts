import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ApiLane, type ApiLaneOptions, type ToolExecutor } from "../api-lane/agent-loop.js";
import type { SimRequestResult } from "../api-lane/adapters/cache-sim-engine.js";
import { CacheSimAdapter } from "../api-lane/adapters/cache-sim.js";
import { interceptToolOutputs } from "../api-lane/output-interceptor.js";
import { CodingTools } from "../api-lane/tools.js";
import { FileArtifactStore } from "../core/artifact-store.js";
import { AllowAllPermissionPolicy } from "../core/permissions.js";
import { FileSessionStore } from "../core/session-store.js";
import { WorkspaceSnapshotService } from "../core/snapshot.js";
import { TelemetryTracker } from "../core/telemetry.js";
import type {
  AdapterRequest,
  AdapterResponse,
  Clock,
  LaneEvent,
  ToolCall,
  ToolResult,
} from "../core/types.js";
import { executeUnfold } from "../core/unfold.js";

export type EvalArm = "A" | "B1" | "B2" | "B3";
export const EVAL_ARMS: readonly EvalArm[] = ["A", "B1", "B2", "B3"];
export const armBranches = (arm: EvalArm): boolean => arm === "B1" || arm === "B3";
export const armOffloads = (arm: EvalArm): boolean => arm === "B2" || arm === "B3";

const EVAL_EPOCH_MS = Date.UTC(2026, 11, 22);
const EVAL_LANE_ID = "lane_eval";
const REQUEST_LATENCY_MS = 1_000;
const EVAL_SYSTEM_PROMPT = "You are a coding agent working in a local repository.";

export class VirtualClock implements Clock {
  private ms = EVAL_EPOCH_MS;

  now(): number {
    return this.ms;
  }

  advance(ms: number): void {
    this.ms += ms;
  }
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function toolCall(name: string, args: Record<string, unknown> = {}): Omit<ToolCall, "id"> {
  return { name, args };
}

export interface ScriptedReply {
  text?: string;
  calls?: Omit<ToolCall, "id">[];
  stopReason?: AdapterResponse["stopReason"];
}

export interface StepView {
  request: AdapterRequest;
  results: readonly ToolResult[];
}

export type ScriptStep = ScriptedReply | ((view: StepView) => ScriptedReply);

export interface EvalWorkspace {
  baseDir: string;
  root: string;
  dispose(): void;
}

export function createWorkspace(files: Record<string, string> = {}): EvalWorkspace {
  const baseDir = mkdtempSync(path.join(tmpdir(), "mh-eval-"));
  const root = path.join(baseDir, "work");
  mkdirSync(root);
  for (const [relPath, content] of Object.entries(files)) {
    const target = path.join(root, relPath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return {
    baseDir,
    root,
    dispose: () => rmSync(baseDir, { recursive: true, force: true }),
  };
}

export function stateDir(workspace: EvalWorkspace): string {
  return path.join(workspace.baseDir, "state");
}

export interface EvalSessionOptions {
  workspace: EvalWorkspace;
  arm: EvalArm;
  sessionId?: string;
  systemPrompt?: string;
  clock?: VirtualClock;
  lane?: Pick<
    ApiLaneOptions,
    "contextBudgetTokens" | "foldThresholdTokens" | "branchBudget"
  >;
}

export interface EvalSession {
  readonly store: FileSessionStore;
  readonly artifacts: FileArtifactStore;
  readonly adapter: CacheSimAdapter;
  readonly lane: ApiLane;
  readonly clock: VirtualClock;
  readonly requests: AdapterRequest[];
  readonly executedTools: ToolCall[];
  runTurn(
    text: string,
    steps: readonly ScriptStep[],
    options?: { signal?: AbortSignal; allowUnusedSteps?: boolean },
  ): Promise<LaneEvent[]>;
  metrics(): ArmMetrics;
  close(): Promise<void>;
}

export interface ArmMetrics {
  arm: EvalArm;
  requestCount: number;
  costUsd: number;
  cacheHitRate: number;
  uncachedTokens: number;
  cacheWriteTokens: number;
  avoidableMissTokens: number;
  peakTrunkContext: number;
  peakBranchContext: number;
  trunkContextArea: number;
  validityFailures: number;
}

export function openEvalSession(options: EvalSessionOptions): EvalSession {
  const { workspace, arm } = options;
  const clock = options.clock ?? new VirtualClock();
  const store = FileSessionStore.open({
    projectRoot: workspace.root,
    sessionId: options.sessionId ?? "eval",
    baseDir: stateDir(workspace),
    clock,
  });
  const artifacts = new FileArtifactStore(store);
  const snapshots = new WorkspaceSnapshotService({ store, artifactStore: artifacts });
  const telemetry = new TelemetryTracker({ store, clock });
  const codingTools = new CodingTools({
    workspaceRoot: workspace.root,
    permissions: new AllowAllPermissionPolicy(),
  });
  const requests: AdapterRequest[] = [];
  const executedTools: ToolCall[] = [];
  const script: ScriptStep[] = [];
  let callCount = 0;
  let laneErrors = 0;

  const tools: ToolExecutor = {
    execute: (call, signal) => {
      executedTools.push(call);
      return codingTools.execute(call, signal);
    },
  };
  const adapter = new CacheSimAdapter({
    clock,
    estimateTokens,
    responder: (request) => {
      requests.push(request);
      clock.advance(REQUEST_LATENCY_MS);
      const step = script.shift();
      if (!step) throw new Error("Eval script exhausted");
      const reply =
        typeof step === "function"
          ? step({ request, results: request.nodes.at(-1)?.irView.toolResults ?? [] })
          : step;
      const text = reply.text ?? "";
      const toolCalls = (reply.calls ?? []).map((call) => {
        callCount += 1;
        return { id: `call_${requests.length}_${callCount}`, ...call };
      });
      const rawProviderBlocks = [
        ...(text ? [{ type: "text", text }] : []),
        ...toolCalls.map(({ id, name, args }) => ({ type: "tool_use", id, name, input: args })),
      ];
      return {
        text,
        toolCalls,
        rawProviderBlocks,
        stopReason: reply.stopReason ?? (toolCalls.length > 0 ? "tool_use" : "end_turn"),
        outputTokens: estimateTokens(JSON.stringify(rawProviderBlocks)),
      };
    },
  });
  const lane = new ApiLane({
    id: EVAL_LANE_ID,
    adapter,
    store,
    artifacts,
    snapshots,
    tools,
    clock,
    modelId: adapter.profile.modelId,
    effort: "medium",
    systemPrompt: options.systemPrompt ?? EVAL_SYSTEM_PROMPT,
    maxRetries: 0,
    unfold: (args) => executeUnfold(artifacts, args),
    interceptOutputBatch: armOffloads(arm)
      ? (outputs) => interceptToolOutputs(artifacts, outputs)
      : undefined,
    priceUsage: (request, response) => {
      const { avoidableMissTokens } = response.usage.raw as SimRequestResult;
      const { costUsd } = telemetry.recordUsage({
        laneId: request.laneId,
        requestId: request.requestId,
        provider: response.provider,
        modelId: response.modelId,
        usage: response.usage,
        avoidableMissTokens,
        isTrunk: request.forkNodeId === undefined,
      });
      return { costUsd, avoidableMissTokens };
    },
    ...options.lane,
  });

  return {
    store,
    artifacts,
    adapter,
    lane,
    clock,
    requests,
    executedTools,
    runTurn: async (text, steps, { signal, allowUnusedSteps = false } = {}) => {
      script.splice(0, script.length, ...steps);
      const events: LaneEvent[] = [];
      for await (const event of lane.runTurn({ text }, signal)) events.push(event);
      laneErrors += events.filter((event) => event.type === "error").length;
      if (script.length > 0 && !allowUnusedSteps) {
        throw new Error(`Eval script left ${script.length} unused steps`);
      }
      return events;
    },
    metrics: () => {
      const summary = telemetry.getSummary(lane.id);
      return {
        arm,
        requestCount: summary.requestCount,
        costUsd: summary.totalCostUsd,
        cacheHitRate: summary.cacheHitRate,
        uncachedTokens: summary.totalInputUncached,
        cacheWriteTokens: summary.totalCacheWrite,
        avoidableMissTokens: summary.totalAvoidableMissTokens,
        peakTrunkContext: summary.peakTrunkContext,
        peakBranchContext: summary.peakBranchContext,
        trunkContextArea: summary.trunkContextArea,
        validityFailures:
          laneErrors +
          requests.flatMap((request) => findPairingErrors(request.serializedPayload)).length,
      };
    },
    close: () => store.close(),
  };
}

export async function withEvalSession<T>(
  options: Omit<EvalSessionOptions, "workspace"> & { files?: Record<string, string> },
  run: (session: EvalSession, workspace: EvalWorkspace) => Promise<T>,
): Promise<T> {
  const workspace = createWorkspace(options.files);
  try {
    const session = openEvalSession({ ...options, workspace });
    try {
      return await run(session, workspace);
    } finally {
      await session.close();
    }
  } finally {
    workspace.dispose();
  }
}

interface WireMessage {
  role: string;
  blocks?: { type?: string; id?: string }[];
  toolResults?: ToolResult[];
}

export function payloadLines(payload: string): string[] {
  return payload.split("\n");
}

export function findPairingErrors(payload: string): string[] {
  const messages = payloadLines(payload)
    .slice(1)
    .map((line) => JSON.parse(line) as WireMessage);
  const callIds = (message: WireMessage | undefined): string[] =>
    message?.role === "assistant"
      ? (message.blocks ?? []).flatMap((block) => (block.type === "tool_use" ? [block.id!] : []))
      : [];
  const resultIds = (message: WireMessage | undefined): string[] =>
    (message?.toolResults ?? []).map((result) => result.toolUseId);
  const errors: string[] = [];
  if (messages.at(-1)?.role !== "user") errors.push("request does not end with a user message");
  const seen = new Set<string>();
  for (let index = 0; index <= messages.length; index += 1) {
    const calls = callIds(messages[index - 1]);
    const results = resultIds(messages[index]);
    if ([...calls].sort().join() !== [...results].sort().join()) {
      errors.push(`message ${index}: calls [${calls}] are answered by [${results}]`);
    }
    for (const id of calls) {
      if (seen.has(id)) errors.push(`message ${index - 1}: duplicate tool_use id ${id}`);
      seen.add(id);
    }
  }
  return errors;
}

export function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}
