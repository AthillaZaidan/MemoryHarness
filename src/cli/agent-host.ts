import { resolveBinaryOnPath } from "../cli-lane/cli-runner.js";
import { describeLimit } from "../core/limits.js";
import type { RulePermissionPolicy } from "../core/permission-policy.js";
import type { Clock } from "../core/types.js";
import type { AgentHost, AgentTarget } from "../runtime/agents.js";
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

export function createAgentHost(options: AgentHostOptions): AgentHost<HarnessRuntime> {
  const { createLane, activeTarget, permissions, settings, instructions, clock, lanes } = options;
  return {
    lanes,
    mainTarget: () => toAgentTarget(activeTarget()),
    resolveTarget: async (lane, spawner) => {
      if (lane === undefined) return spawner;
      const target = resolveReadyTarget(lane, { active: resolveLaneTarget(spawner.lane), ready: lanes });
      return toAgentTarget(lane === "ollama" ? await findOllamaModel(target) : target);
    },
    findRoomierLane: ({ lane, modelId }) => {
      const { limits } = settings;
      const own = limits?.tightest(lane, modelId);
      const roomier = limits?.findRoomier(lane, modelId, listOtherProviders(lanes, lane));
      if (!own || !roomier) return undefined;
      return { lane: roomier, reason: `${providerOf(lane)} has ${describeLimit(own, clock.now())}` };
    },
    createLane: ({ target, laneId, store, permissions: policy, runtime, takeUpdates, readableRoots }) => {
      const { kind, modelId } = resolveLaneTarget(target.lane);
      const main = activeTarget();
      return createLane({
        ...settings,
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
