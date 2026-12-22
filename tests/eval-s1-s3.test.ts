import { describe, expect, test } from "bun:test";
import { EVAL_ARMS, type ScenarioResult } from "../src/eval/harness.js";
import {
  empiricalBreakEven,
  runScenarioS1,
  theoreticalBreakEven,
} from "../src/eval/scenarios/s1-breakeven.js";
import { runScenarioS2 } from "../src/eval/scenarios/s2-discard-side-effects.js";
import { runScenarioS3 } from "../src/eval/scenarios/s3-mid-log-error.js";

const PRICE = {
  provider: "test",
  modelId: "test",
  verifiedAt: "2026-12-22",
  inputPerMTok: 1,
  cacheReadPerMTok: 0.1,
  cacheWrite5mPerMTok: 1.25,
  outputPerMTok: 5,
};

const failedGates = (result: ScenarioResult) => result.gates.filter((entry) => !entry.passed);

describe("S1 break-even", () => {
  test("measured break-even stays within 10% of the formula", async () => {
    const result = await runScenarioS1();
    expect(failedGates(result)).toEqual([]);
    expect(result.passed).toBe(true);
    expect(result.arms.map((entry) => entry.arm)).toEqual([...EVAL_ARMS]);
    expect(result.breakEven.map((entry) => entry.explorationTokens)).toEqual([2_000, 10_000, 40_000]);
    for (const entry of result.breakEven) expect(entry.relativeError).toBeLessThanOrEqual(0.1);
  }, 30_000);

  test("break-even helpers follow the cost curves", () => {
    expect(empiricalBreakEven([10, 20, 30], [15, 20, 25])).toBeCloseTo(1, 6);
    expect(empiricalBreakEven([10, 20], [15, 25])).toBe(Number.POSITIVE_INFINITY);
    const sizes = { prefixTokens: 1_000, callTokens: 0, summaryTokens: 100 };
    expect(theoreticalBreakEven({ ...sizes, explorationTokens: 1_100 }, PRICE)).toBeCloseTo(3.25, 6);
    expect(theoreticalBreakEven({ ...sizes, explorationTokens: 100 }, PRICE)).toBe(
      Number.POSITIVE_INFINITY,
    );
  });
});

describe("S2 discard after side effects", () => {
  test("discloses tracked edits and lets the trunk repair from disk", async () => {
    const result = await runScenarioS2();
    expect(failedGates(result)).toEqual([]);
    expect(result.disclosures.map((entry) => entry.arm)).toEqual(["B1", "B3"]);
    for (const disclosure of result.disclosures) {
      expect([...disclosure.files].sort()).toEqual(["src/config.mjs", "src/total.mjs"]);
      expect(disclosure.patchRef).toMatch(/^out_\d+$/);
      expect(disclosure.mentionsIgnoredFile).toBe(false);
    }
  }, 30_000);
});

describe("S3 error in the middle of a large output", () => {
  test("offloading cuts trunk context by 40% and keeps every fact recoverable", async () => {
    const result = await runScenarioS3();
    expect(failedGates(result)).toEqual([]);
    const peak = (arm: string) =>
      result.arms.find((entry) => entry.arm === arm)!.peakTrunkContext;
    expect(peak("B2")).toBeLessThanOrEqual(peak("A") * 0.6);
    expect(peak("B3")).toBeLessThanOrEqual(peak("A") * 0.6);
    expect(result.recall.every((entry) => entry.recalled)).toBe(true);
    expect(
      result.recall.some((entry) => entry.arm === "B2" && !entry.visibleWithoutUnfold),
    ).toBe(true);
  }, 30_000);
});
