import { describe, expect, test } from "bun:test";
import { summarizeScenario, gate, type ScenarioResult } from "../src/eval/harness.js";
import { formatEvalReportMarkdown, runEvalSuite } from "../src/eval/runner.js";
import {
  ABSENT_QUESTIONS,
  PLANTED_FACTS,
  contentWords,
  runScenarioS4,
} from "../src/eval/scenarios/s4-post-fold-recall.js";
import { runScenarioS5 } from "../src/eval/scenarios/s5-real-repo.js";
import { runScenarioS6 } from "../src/eval/scenarios/s6-cache-adversaries.js";

const failedGates = (result: ScenarioResult) => result.gates.filter((entry) => !entry.passed);

describe("S4 recall after a fold", () => {
  test("the questions are what they claim to be", () => {
    const asked = PLANTED_FACTS.filter((fact) => fact.question);
    expect(PLANTED_FACTS).toHaveLength(10);
    expect(asked).toHaveLength(7);
    expect(ABSENT_QUESTIONS).toHaveLength(2);
    for (const { statement, question, kind } of asked) {
      const shared = contentWords(question!).filter((word) =>
        statement.toLowerCase().includes(word),
      );
      if (kind === "paraphrase") expect(shared).toEqual([]);
      else expect(shared.length).toBeGreaterThan(0);
    }
  });

  test("reports literal recall honestly and fabricates nothing", async () => {
    const result = await runScenarioS4();
    expect(failedGates(result)).toEqual([]);
    const recall = Object.fromEntries(result.recall.map((entry) => [entry.arm, entry]));
    for (const entry of result.recall) {
      expect(entry.exactRecall).toBe(1);
      expect(entry.fabricatedAnswers).toBe(0);
    }
    expect(recall["A"]!.paraphraseRecall).toBe(1);
    expect(recall["B1"]!.paraphraseRecall).toBe(0);
    expect(recall["B3"]!.paraphraseRecall).toBe(0);
    const absent = result.answers.filter((entry) => entry.kind === "absent");
    expect(absent.every((entry) => !entry.answered)).toBe(true);
    expect(absent.some((entry) => entry.searches > 0)).toBe(true);
  }, 30_000);
});

describe("S5 TypeScript repository", () => {
  test("every arm finishes the task and offloading cuts trunk context by 40%", async () => {
    const result = await runScenarioS5();
    expect(failedGates(result)).toEqual([]);
    const peak = (arm: string) =>
      result.arms.find((entry) => entry.arm === arm)!.peakTrunkContext;
    expect(result.arms.every((entry) => entry.taskPassed)).toBe(true);
    expect(peak("B3")).toBeLessThanOrEqual(peak("A") * 0.6);
  }, 60_000);
});

describe("S6 cache adversaries", () => {
  test("each cache bug is reported with its reason and each control is clean", async () => {
    const result = await runScenarioS6();
    expect(failedGates(result)).toEqual([]);
    expect(result.adversaries).toHaveLength(5);
    for (const { faulty, control, expectedReason } of result.adversaries) {
      expect(faulty.avoidableMissTokens).toBeGreaterThan(0);
      expect(faulty.missReasons).toContain(expectedReason);
      expect(control.avoidableMissTokens).toBe(0);
    }
  });
});

describe("eval runner", () => {
  test("runs only the requested scenarios and arms", async () => {
    const report = await runEvalSuite({
      scenarios: ["S6", "S2"],
      arms: ["B3", "A"],
      includeConformance: false,
    });
    expect(Object.keys(report.scenarios)).toEqual(["S2", "S6"]);
    expect(report.scenarios.S2!.arms.map((entry) => entry.arm)).toEqual(["A", "B3"]);
    expect(report.conformance).toBeUndefined();
    expect(report.passed).toBe(true);
    const markdown = formatEvalReportMarkdown(report);
    for (const heading of [
      "Hit Rate %",
      "Cost USD",
      "Uncached Tokens",
      "Avoidable Misses",
      "Peak Trunk Context",
      "Context Area",
      "Recall %",
      "Validity Failures",
      "Pass Gates",
    ]) {
      expect(markdown).toContain(heading);
    }
    expect(markdown).toContain("Overall: **PASS**");
    expect(markdown).not.toContain("## Conformance");
  }, 30_000);

  test("reports the gates it cannot measure without arm A", async () => {
    const arms = ["B1", "B2"] as const;
    const report = await runEvalSuite({ scenarios: ["S1", "S3"], arms, includeConformance: false });
    const skipped = [report.scenarios.S1!, report.scenarios.S3!].flatMap(({ gates }) =>
      gates.filter((entry) => entry.skipped),
    );
    expect(skipped.map(({ passed, detail }) => [passed, detail])).toEqual([
      ...Array(3).fill([false, "needs arm A and B1"]),
      [false, "needs arm A"],
    ]);
    expect(report.passed).toBe(true);
    const markdown = formatEvalReportMarkdown(report);
    expect(markdown).toContain("Overall: **PASS** (4 gates skipped)");
    expect(markdown).toContain(
      "| S3 | B2 peak trunk context is at least 40% below A | needs arm A | SKIPPED |",
    );
  }, 30_000);

  test("stops when the signal aborts", async () => {
    await expect(runEvalSuite({ signal: AbortSignal.abort() })).rejects.toThrow("abort");
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 0);
    await expect(runEvalSuite({ scenarios: ["S6", "S5"], signal: abort.signal })).rejects.toThrow(
      "abort",
    );
  }, 30_000);

  test("rejects unknown scenarios and empty selections", async () => {
    await expect(runEvalSuite({ scenarios: ["S9" as "S1"] })).rejects.toThrow("Unknown scenario: S9");
    await expect(runEvalSuite({ arms: [] })).rejects.toThrow("Choose at least one arm");
  });

  test("shows failed gates in the report", () => {
    const S5 = summarizeScenario("S5", "failing", [], [gate("a | b", false, "0")]);
    const markdown = formatEvalReportMarkdown({ scenarios: { S5 }, passed: S5.passed });
    expect(markdown).toContain("Overall: **FAIL**");
    expect(markdown).toContain("| S5 | a \\| b | 0 | FAIL |");
  });

  test("the full suite with conformance passes", async () => {
    const report = await runEvalSuite();
    expect(Object.keys(report.scenarios)).toEqual(["S1", "S2", "S3", "S4", "S5", "S6"]);
    expect(report.conformance?.passed).toBe(true);
    expect(report.passed).toBe(true);
    expect(formatEvalReportMarkdown(report)).toContain("## Conformance");
  }, 120_000);
});
