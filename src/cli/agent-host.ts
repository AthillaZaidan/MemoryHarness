import { resolveBinaryOnPath } from "../cli-lane/cli-runner.js";
import { describeLimit } from "../core/limits.js";
import type { RulePermissionPolicy } from "../core/permission-policy.js";
import type { Clock } from "../core/types.js";
import type { AgentHost, AgentTarget } from "../runtime/agents.js";
import type { ClaudeModel } from "../customize/agents.js";
import type { HarnessRuntime } from "../runtime/harness-runtime.js";
import { listOtherProviders, providerOf } from "../runtime/second-opinion.js";
import { findApiVariable } from "./detect-lane.js";
import {
  findOllamaModel,
  resolveLaneTarget,
  resolveReadyTarget,
  type CreateLane,
  type LaneKind,
  type LaneSettings,
  type LaneTarget,
} from "./repl.js";

const API_KINDS = ["anthropic", "gemini", "openai"] as const;
const CLAUDE_KINDS: ReadonlySet<LaneKind> = new Set<LaneKind>(["anthropic", "claude-cli"]);
const CLAUDE_MODEL_IDS: Readonly<Record<ClaudeModel, string>> = {
  haiku: "claude-haiku-5-5",
  sonnet: "claude-sonnet-5-6",
  opus: "claude-opus-5-6",
};
const CLAUDE_WITH_EFFORT = /^claude-[a-z]+-5(?:-|$)/;
const CLI_BINARIES = { "claude-cli": "claude", "agy-cli": "agy" } as const;

export interface AgentHostOptions extends Pick<
  AgentHost<HarnessRuntime>,
  "onChange" | "onEvent"
> {
  createLane: CreateLane;
  activeTarget: () => LaneTarget;
  permissions: RulePermissionPolicy;
  settings: LaneSettings;
  instructions?: string;
  clock: Clock;
  lanes: readonly string[];
}

function isInstalled(binary: string): boolean {
  try {
    return Boolean(resolveBinaryOnPath(binary));
  } catch {
    return false;
  }
}

export function listReadyLanes(active?: LaneKind, env: NodeJS.ProcessEnv = process.env): LaneKind[] {
  const ready: LaneKind[] = [
    ...API_KINDS.filter((kind) => findApiVariable(kind, env) !== undefined),
    ...(Object.keys(CLI_BINARIES) as (keyof typeof CLI_BINARIES)[]).filter((kind) =>
      isInstalled(CLI_BINARIES[kind]),
    ),
  ];
  return active === undefined || ready.includes(active) ? ready : [active, ...ready];
}

const toAgentTarget = ({ kind, modelId }: LaneTarget): AgentTarget => ({
  lane: `${kind}:${modelId}`,
  modelId,
});

function chooseClaudeModel(target: LaneTarget, claudeModel: ClaudeModel | undefined): LaneTarget {
  const isSettled = !claudeModel || !CLAUDE_KINDS.has(target.kind) || target.modelId.includes(claudeModel);
  return isSettled ? target : { ...target, modelId: CLAUDE_MODEL_IDS[claudeModel] };
}

export function createAgentHost(options: AgentHostOptions): AgentHost<HarnessRuntime> {
  const { createLane, activeTarget, permissions, settings, instructions, clock, lanes } = options;
  return {
    lanes,
    mainTarget: () => toAgentTarget(activeTarget()),
    resolveTarget: async (lane, spawner, claudeModel) => {
      const active = resolveLaneTarget(spawner.lane);
      if (lane === undefined) return toAgentTarget(chooseClaudeModel(active, claudeModel));
      const target = resolveReadyTarget(lane, { active, ready: lanes });
      return toAgentTarget(lane === "ollama" ? await findOllamaModel(target) : target);
    },
    findRoomierLane: ({ lane, modelId }, claudeModel) => {
      const { limits } = settings;
      const own = limits?.tightest(lane, modelId);
      const roomier = limits?.findRoomier(lane, modelId, listOtherProviders(lanes, lane));
      if (!own || !roomier) return undefined;
      const target = chooseClaudeModel(resolveLaneTarget(roomier), claudeModel);
      return { lane: claudeModel ? toAgentTarget(target).lane : roomier, reason: `${providerOf(lane)} has ${describeLimit(own, clock.now())}` };
    },
    createLane: ({ target, laneId, store, permissions: policy, runtime, takeUpdates, readableRoots, effort }) => {
      const { kind, modelId } = resolveLaneTarget(target.lane);
      const main = activeTarget();
      return createLane({
        ...settings,
        effort: settings.effort || CLAUDE_WITH_EFFORT.test(modelId) ? (effort ?? settings.effort) : undefined,
        cacheRetention: settings.cacheRetention ?? "5m",
        instructions,
        ...runtime.laneExtensions,
        getSteering: takeUpdates,
        readableRoots,
        kind,
        modelId,
        endpoint: main.kind === kind ? main.endpoint : undefined,
        laneId,
        store,
        permissions: policy,
        clock,
      });
    },
    createPolicy: (request) => permissions.forAgent(request),
    onChange: options.onChange,
    onEvent: options.onEvent,
  };
}
