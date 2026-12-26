import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { runConformanceSuite, type ConformanceReport } from "./conformance.js";
import {
  EVAL_ARMS,
  isFailedGate,
  type ArmMetrics,
  type EvalArm,
  type GateResult,
  type ScenarioId,
  type ScenarioResult,
} from "./harness.js";
import { runScenarioS1, type S1Result } from "./scenarios/s1-breakeven.js";
import { runScenarioS2, type S2Result } from "./scenarios/s2-discard-side-effects.js";
import { runScenarioS3, type S3Result } from "./scenarios/s3-mid-log-error.js";
import { runScenarioS4, type S4Result } from "./scenarios/s4-post-fold-recall.js";
import { runScenarioS5, type S5Result } from "./scenarios/s5-real-repo.js";
import { runScenarioS6, type S6Result } from "./scenarios/s6-cache-adversaries.js";

export interface EvalScenarioResults {
  S1?: S1Result;
  S2?: S2Result;
  S3?: S3Result;
  S4?: S4Result;
  S5?: S5Result;
  S6?: S6Result;
}

export interface EvalReport {
  scenarios: EvalScenarioResults;
  conformance?: ConformanceReport;
  passed: boolean;
}

export interface EvalSuiteOptions {
  scenarios?: readonly ScenarioId[];
  arms?: readonly EvalArm[];
  includeConformance?: boolean;
  signal?: AbortSignal;
}

export const SCENARIO_IDS: readonly ScenarioId[] = ["S1", "S2", "S3", "S4", "S5", "S6"];

const RUNNERS: {
  [Id in ScenarioId]: (arms: readonly EvalArm[]) => Promise<NonNullable<EvalScenarioResults[Id]>>;
} = {
  S1: runScenarioS1,
  S2: runScenarioS2,
  S3: runScenarioS3,
  S4: runScenarioS4,
  S5: runScenarioS5,
  S6: () => runScenarioS6(),
};

function pick<T extends string>(kind: string, wanted: readonly T[], known: readonly T[]): T[] {
  const unknown = wanted.filter((value) => !known.includes(value));
  if (unknown.length > 0) {
    throw new Error(`Unknown ${kind}: ${unknown.join(", ")}. Use ${known.join(", ")}.`);
  }
  if (wanted.length === 0) throw new Error(`Choose at least one ${kind}: ${known.join(", ")}.`);
  return known.filter((value) => wanted.includes(value));
}

export function listScenarioResults(report: EvalReport): ScenarioResult[] {
  return SCENARIO_IDS.flatMap((id) => report.scenarios[id] ?? []);
}

export async function runEvalSuite(options: EvalSuiteOptions = {}): Promise<EvalReport> {
  const ids = pick("scenario", options.scenarios ?? SCENARIO_IDS, SCENARIO_IDS);
  const arms = pick("arm", options.arms ?? EVAL_ARMS, EVAL_ARMS);
  const { signal } = options;
  const scenarios: EvalScenarioResults = {};
  for (const id of ids) {
    await yieldToEventLoop();
    signal?.throwIfAborted();
    Object.assign(scenarios, { [id]: await RUNNERS[id](arms) });
  }
  const conformance =
    options.includeConformance === false ? undefined : await runConformanceSuite(signal);
  signal?.throwIfAborted();
  const results = Object.values(scenarios) as ScenarioResult[];
  return {
    scenarios,
    conformance,
    passed: results.every((result) => result.passed) && conformance?.passed !== false,
  };
}

const status = (passed: boolean): string => (passed ? "PASS" : "FAIL");
const percent = (ratio: number): string => `${(ratio * 100).toFixed(1)}%`;
const count = (value: number): string => Math.round(value).toLocaleString("en-US");
const cell = (text: string): string => text.replaceAll("|", "\\|").replace(/\s*\n\s*/g, " ");

function table(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  return [headers, headers.map(() => "---"), ...rows]
    .map((row) => `| ${row.map(cell).join(" | ")} |`)
    .join("\n");
}

function armRow(result: ScenarioResult, metrics: ArmMetrics): string[] {
  const failedGates = result.gates.filter(isFailedGate).length;
  return [
    result.id,
    metrics.arm,
    percent(metrics.cacheHitRate),
    `$${metrics.costUsd.toFixed(4)}`,
    count(metrics.uncachedTokens),
    count(metrics.cacheWriteTokens),
    count(metrics.avoidableMissTokens),
    count(metrics.peakTrunkContext),
    count(metrics.trunkContextArea),
    metrics.recall === undefined ? "n/a" : percent(metrics.recall),
    metrics.taskPassed === undefined ? "n/a" : status(metrics.taskPassed),
    count(metrics.validityFailures),
    failedGates === 0 ? "PASS" : `FAIL (${failedGates})`,
  ];
}

function formatDetails({ S1, S3, S4, S6 }: EvalScenarioResults): string[] {
  const sections: string[] = [];
  if (S1?.breakEven.length) {
    sections.push(
      "## S1 break-even",
      table(
        ["Exploration tokens", "Measured requests", "Formula requests", "Difference"],
        S1.breakEven.map((entry) => [
          count(entry.explorationTokens),
          entry.empiricalRequests.toFixed(2),
          entry.theoreticalRequests.toFixed(2),
          percent(entry.relativeError),
        ]),
      ),
    );
  }
  if (S3) {
    sections.push(
      "## S3 recall",
      table(
        ["Arm", "Probe", "Recalled", "Visible without unfold", "Unfold calls"],
        S3.recall.map((entry) => [
          entry.arm,
          entry.probe,
          entry.recalled ? "yes" : "no",
          entry.visibleWithoutUnfold ? "yes" : "no",
          String(entry.unfoldCalls),
        ]),
      ),
    );
  }
  if (S4) {
    sections.push(
      "## S4 recall after a fold",
      "Paraphrase recall is reported, not gated: literal search is expected to miss these questions.",
      table(
        ["Arm", "Exact wording", "Paraphrased", "Fabricated answers"],
        S4.recall.map((entry) => [
          entry.arm,
          percent(entry.exactRecall),
          percent(entry.paraphraseRecall),
          String(entry.fabricatedAnswers),
        ]),
      ),
    );
  }
  if (S6) {
    sections.push(
      "## S6 cache adversaries",
      "The faulty run must report avoidable misses. The control must report none.",
      table(
        ["Adversary", "Faulty run", "Missed tokens", "Reasons", "Control run", "Missed tokens"],
        S6.adversaries.map(({ name, faulty, control }) => [
          name,
          faulty.label,
          count(faulty.avoidableMissTokens),
          faulty.missReasons.join(", ") || "none",
          control.label,
          count(control.avoidableMissTokens),
        ]),
      ),
    );
  }
  return sections;
}

export function formatEvalReportMarkdown(report: EvalReport): string {
  const results = listScenarioResults(report);
  const armRows = results.flatMap((result) =>
    result.arms.map((metrics) => armRow(result, metrics)),
  );
  const gateRows = results.flatMap((result) =>
    result.gates.map((entry: GateResult) => [
      result.id,
      entry.name,
      entry.detail,
      entry.skipped ? "SKIPPED" : status(entry.passed),
    ]),
  );
  const skipped = results.flatMap(({ gates }) => gates.filter((entry) => entry.skipped)).length;
  const skippedNote = skipped > 0 ? ` (${skipped} gate${skipped === 1 ? "" : "s"} skipped)` : "";
  return [
    "# MemoryHarness evaluation",
    `Overall: **${status(report.passed)}**${skippedNote}. Offline run with simulated caching and scripted replies.`,
    ...(armRows.length > 0
      ? [
          "## Arm comparison",
          table(
            [
              "Scenario",
              "Arm",
              "Hit Rate %",
              "Cost USD",
              "Uncached Tokens",
              "Cache Write Tokens",
              "Avoidable Misses",
              "Peak Trunk Context",
              "Context Area",
              "Recall %",
              "Task",
              "Validity Failures",
              "Pass Gates",
            ],
            armRows,
          ),
          "Pass Gates covers the whole scenario, so every arm in a scenario shows the same result.",
        ]
      : []),
    ...formatDetails(report.scenarios),
    ...(gateRows.length > 0
      ? ["## Pass gates", table(["Scenario", "Gate", "Measured", "Result"], gateRows)]
      : []),
    ...(report.conformance
      ? [
          "## Conformance",
          table(
            ["Check", "Cases", "Failures", "Result"],
            report.conformance.checks.map((check) => [
              check.name,
              count(check.casesChecked),
              check.failures.slice(0, 3).join("; ") || "none",
              status(check.passed),
            ]),
          ),
        ]
      : []),
  ].join("\n\n") + "\n";
}

export {
  calibrateCacheSimulator,
  evaluateLiveGates,
  formatLiveEvalReportJson,
  formatLiveEvalReportMarkdown,
  isApiKeyLane,
  isHonestAbstention,
  LIVE_SCENARIO_IDS,
  resolveSimProfile,
  runLiveEvalSuite,
  summarizeStats,
  type CalibrationReport,
  type DistributionStats,
  type LiveAdapterContext,
  type LiveArmSummary,
  type LiveEvalOptions,
  type LiveEvalReport,
  type LiveSampleMetrics,
  type RecordedLiveRequest,
} from "./live-runner.js";
