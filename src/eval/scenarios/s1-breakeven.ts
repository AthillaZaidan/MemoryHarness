import { loadPricingTable } from "../../core/telemetry.js";
import type { PricingEntry } from "../../core/types.js";
import {
  EVAL_ARMS,
  armBranches,
  estimateTokens,
  gate,
  payloadLines,
  summarizeScenario,
  toolCall,
  skippedGate,
  withEvalSession,
  type ArmMetrics,
  type EvalArm,
  type ScenarioResult,
  type ScriptStep,
} from "../harness.js";

const PREFIX_TOKENS = 50_000;
const STATIC_TOKENS = 2_000;
const EXPLORATION_TOKENS = [2_000, 10_000, 40_000] as const;
const LATER_REQUESTS = [1, 5, 20, 50] as const;
const MAX_LATER_REQUESTS = 60;
const EXPLORATION_READS = 4;
const EXTRA_BRANCH_REQUESTS = 2;
const TOLERANCE = 0.1;
const ANSWER = "The timeout is set in settings.ts.";

export interface BreakEvenInputs {
  prefixTokens: number;
  explorationTokens: number;
  callTokens: number;
  summaryTokens: number;
}

export interface S1Point {
  arm: EvalArm;
  explorationTokens: number;
  laterRequests: number;
  costUsd: number;
}

export interface S1BreakEven {
  explorationTokens: number;
  empiricalRequests: number;
  theoreticalRequests: number;
  relativeError: number;
}

export interface S1Result extends ScenarioResult {
  surface: S1Point[];
  breakEven: S1BreakEven[];
}

export function theoreticalBreakEven(inputs: BreakEvenInputs, price: PricingEntry): number {
  const { prefixTokens, explorationTokens, callTokens, summaryTokens } = inputs;
  const overhead =
    EXTRA_BRANCH_REQUESTS * prefixTokens * price.cacheReadPerMTok +
    callTokens * price.outputPerMTok +
    (callTokens + summaryTokens) * price.cacheWrite5mPerMTok;
  const savedPerRequest = (explorationTokens - summaryTokens) * price.cacheReadPerMTok;
  return savedPerRequest > 0 ? overhead / savedPerRequest : Number.POSITIVE_INFINITY;
}

export function empiricalBreakEven(
  linearCosts: readonly number[],
  branchCosts: readonly number[],
): number {
  const gaps = linearCosts.map((cost, index) => branchCosts[index]! - cost);
  const crossing = gaps.findIndex((gap) => gap <= 0);
  if (crossing < 1) return crossing === 0 ? 0 : Number.POSITIVE_INFINITY;
  const before = gaps[crossing - 1]!;
  return crossing - 1 + before / (before - gaps[crossing]!);
}

function fillerText(tokens: number, label: string): string {
  const line = `${label} records a routine configuration value for the service layer.\n`;
  return line.repeat(Math.ceil((tokens * 4) / line.length)).slice(0, tokens * 4 - 1);
}

interface CostCurve {
  costs: number[];
  metrics: ArmMetrics;
  inputs: BreakEvenInputs;
}

async function runArm(arm: EvalArm, explorationTokens: number): Promise<CostCurve> {
  const files = Object.fromEntries(
    Array.from({ length: EXPLORATION_READS }, (_, index) => [
      `area_${index}.txt`,
      fillerText(explorationTokens / EXPLORATION_READS, `area ${index}`),
    ]),
  );
  return withEvalSession(
    {
      arm,
      files,
      lane: {
        contextBudgetTokens: 1_000_000,
        foldThresholdTokens: 0,
        branchBudget: { maxTokens: 100_000, maxSteps: 100 },
      },
    },
    async (session) => {
      const reads: ScriptStep[] = Object.keys(files).map((path) => ({
        calls: [toolCall("read_file", { path })],
      }));
      const steps = armBranches(arm)
        ? [
            { calls: [toolCall("branch", { goal: "Find where the timeout is set." })] },
            ...reads,
            { calls: [toolCall("fold", { findings: [ANSWER] })] },
            { text: ANSWER },
          ]
        : [...reads, { text: ANSWER }];
      const task = `Find where the timeout is set.\n${fillerText(PREFIX_TOKENS - STATIC_TOKENS, "background")}`;
      await session.runTurn(task, steps);
      for (let index = 1; index <= MAX_LATER_REQUESTS; index += 1) {
        await session.runTurn(`Follow-up ${index}`, [{ text: "ok" }]);
      }
      let spent = 0;
      const totals = session.store
        .getRecords()
        .flatMap((record) => (record.kind === "usage_record" ? [(spent += record.costUsd)] : []));
      const costs = totals.slice(steps.length - 1);
      const { requests } = session;
      const lineTokens = (payload: string, from: number, to?: number): number =>
        payloadLines(payload)
          .slice(from, to)
          .reduce((sum, line) => sum + estimateTokens(line), 0);
      const prefixTokens = lineTokens(requests[0]!.serializedPayload, 0);
      const final = requests[steps.length - 1]!.serializedPayload;
      const branching = armBranches(arm);
      return {
        costs,
        metrics: session.metrics(),
        inputs: {
          prefixTokens,
          explorationTokens: branching ? 0 : lineTokens(final, 2),
          callTokens: branching ? lineTokens(final, 2, 3) : 0,
          summaryTokens: branching ? lineTokens(final, 3, 4) : 0,
        },
      };
    },
  );
}

export async function runScenarioS1(arms: readonly EvalArm[] = EVAL_ARMS): Promise<S1Result> {
  const price = loadPricingTable().models["claude-sonnet-5-6"]!;
  const surface: S1Point[] = [];
  const breakEven: S1BreakEven[] = [];
  let metrics: ArmMetrics[] = [];
  let sweepProblems = 0;
  for (const explorationTokens of EXPLORATION_TOKENS) {
    const curves = new Map<EvalArm, CostCurve>();
    for (const arm of arms) {
      const curve = await runArm(arm, explorationTokens);
      curves.set(arm, curve);
      for (const laterRequests of LATER_REQUESTS) {
        surface.push({
          arm,
          explorationTokens,
          laterRequests,
          costUsd: curve.costs[laterRequests]!,
        });
      }
    }
    const linear = curves.get("A");
    const branched = curves.get("B1");
    if (linear && branched) {
      const theoreticalRequests = theoreticalBreakEven(
        { ...branched.inputs, explorationTokens: linear.inputs.explorationTokens },
        price,
      );
      const empiricalRequests = empiricalBreakEven(linear.costs, branched.costs);
      breakEven.push({
        explorationTokens,
        empiricalRequests,
        theoreticalRequests,
        relativeError: Math.abs(empiricalRequests - theoreticalRequests) / theoreticalRequests,
      });
    }
    metrics = [...curves.values()].map((curve) => curve.metrics);
    for (const { validityFailures, avoidableMissTokens } of metrics) {
      sweepProblems += validityFailures + avoidableMissTokens;
    }
  }
  return {
    ...summarizeScenario(
      "S1",
      "Explore then fold break-even",
      metrics,
      [
        gate("every sweep size is valid with no avoidable misses", sweepProblems === 0, sweepProblems),
        ...EXPLORATION_TOKENS.map((explorationTokens) => {
          const name = `break-even within 10% of formula at D=${explorationTokens}`;
          const measured = breakEven.find((entry) => entry.explorationTokens === explorationTokens);
          if (!measured) return skippedGate(name, ["A", "B1"]);
          const { relativeError } = measured;
          return gate(name, relativeError <= TOLERANCE, `${(relativeError * 100).toFixed(1)}% off`);
        }),
      ],
    ),
    surface,
    breakEven,
  };
}
