import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { PROVIDER_PROFILES } from "../src/api-lane/adapters/cache-sim-engine.js";
import { CacheSimAdapter } from "../src/api-lane/adapters/cache-sim.js";
import { CliUsageError, parseCliArgs, runCli } from "../src/cli/index.js";
import type { AdapterRequest, AdapterResponse, ProviderAdapter } from "../src/core/types.js";
import { VirtualClock } from "../src/eval/harness.js";
import {
  calibrateCacheSimulator,
  evaluateLiveGates,
  formatLiveEvalReportJson,
  formatLiveEvalReportMarkdown,
  isApiKeyLane,
  isHonestAbstention,
  resolveSimProfile,
  runLiveEvalSuite,
  summarizeStats,
  type CalibrationReport,
  type LiveAdapterContext,
  type LiveArmSummary,
  type RecordedLiveRequest,
} from "../src/eval/live-runner.js";

function memoryStreams() {
  const output = new PassThrough();
  const error = new PassThrough();
  let out = "";
  let err = "";
  output.on("data", (chunk) => (out += String(chunk)));
  error.on("data", (chunk) => (err += String(chunk)));
  return {
    streams: { input: new PassThrough(), output, error },
    read: () => ({ output: out, error: err }),
  };
}

function makeFakeAdapter(
  ctx: LiveAdapterContext,
  replyFor: (prompt: string, ctx: LiveAdapterContext) => string,
  cacheReadOverride?: (reportedBySim: number, requestIndex: number) => number,
): ProviderAdapter {
  const sim = new CacheSimAdapter({
    modelId: ctx.modelId,
    clock: ctx.clock,
    responder: (request) => {
      const last = request.nodes.at(-1)?.irView.text ?? "";
      return {
        stopReason: "end_turn",
        text: replyFor(last, ctx),
      };
    },
  });
  let requestIndex = 0;
  return {
    provider: sim.provider,
    profile: sim.profile,
    estimateTokens: (text) => sim.estimateTokens(text),
    formatRequest: (params) => sim.formatRequest(params),
    send: async (request: AdapterRequest, signal?: AbortSignal): Promise<AdapterResponse> => {
      const response = await sim.send(request, signal);
      ctx.clock.now();
      const idx = requestIndex;
      requestIndex += 1;
      if (cacheReadOverride) {
        return {
          ...response,
          usage: {
            ...response.usage,
            cacheRead: cacheReadOverride(response.usage.cacheRead, idx),
          },
        };
      }
      return response;
    },
    parseResponse: (raw, requestId, modelId) => sim.parseResponse(raw, requestId, modelId),
  };
}

function makeArmSummary(overrides: Partial<LiveArmSummary> & Pick<LiveArmSummary, "scenario" | "arm">): LiveArmSummary {
  const stats = (value: number) => summarizeStats([value]);
  return {
    completedSamples: 1,
    costUsd: stats(0.01),
    cacheHitRate: stats(0.8),
    peakTrunkContext: stats(10_000),
    fabricatedAnswers: 0,
    validityFailures: 0,
    samples: [],
    ...overrides,
  };
}

describe("live-runner statistics", () => {
  test("computes median and IQR accurately across sample sizes", () => {
    expect(summarizeStats([])).toEqual({
      count: 0,
      median: 0,
      q1: 0,
      q3: 0,
      iqr: 0,
      min: 0,
      max: 0,
    });

    expect(summarizeStats([42])).toEqual({
      count: 1,
      median: 42,
      q1: 42,
      q3: 42,
      iqr: 0,
      min: 42,
      max: 42,
    });

    const odd = summarizeStats([30, 10, 50, 20, 40]);
    expect(odd.median).toBe(30);
    expect(odd.q1).toBe(20);
    expect(odd.q3).toBe(40);
    expect(odd.iqr).toBe(20);
    expect(odd.min).toBe(10);
    expect(odd.max).toBe(50);

    const even = summarizeStats([1, 2, 3, 4]);
    expect(even.median).toBeCloseTo(2.5, 6);
    expect(even.q1).toBeCloseTo(1.75, 6);
    expect(even.q3).toBeCloseTo(3.25, 6);
    expect(even.iqr).toBeCloseTo(1.5, 6);
  });
});

describe("cache simulator calibration gate", () => {
  const profile = PROVIDER_PROFILES["claude-sonnet-5-6"]!;

  function buildTwoRequests(reportedSecondCacheRead: number, laneId = "lane_a"): RecordedLiveRequest[] {
    const header = JSON.stringify({ sys: "policy".repeat(300) }); // ~450 tokens
    const firstNode = JSON.stringify({ role: "user", text: "hello ".repeat(300) }); // ~450 tokens
    const secondNode = JSON.stringify({ role: "user", text: "follow up" });
    return [
      {
        requestId: "r1",
        laneId,
        provider: "anthropic",
        modelId: "claude-sonnet-5-6",
        timestampMs: 1_000,
        blocks: [
          { content: header, tokens: 600, positionCost: 1, cacheBreakpoint: true },
          { content: firstNode, tokens: 600, positionCost: 1, cacheBreakpoint: true },
        ],
        serializedPayload: `${header}\n${firstNode}`,
        reportedCacheRead: 0,
        reportedCacheWrite: 1_200,
        reportedInputUncached: 0,
      },
      {
        requestId: "r2",
        laneId,
        provider: "anthropic",
        modelId: "claude-sonnet-5-6",
        timestampMs: 2_000,
        blocks: [
          { content: header, tokens: 600, positionCost: 1, cacheBreakpoint: true },
          { content: firstNode, tokens: 600, positionCost: 1, cacheBreakpoint: true },
          { content: secondNode, tokens: 50, positionCost: 1, cacheBreakpoint: true },
        ],
        serializedPayload: `${header}\n${firstNode}\n${secondNode}`,
        reportedCacheRead: reportedSecondCacheRead,
        reportedCacheWrite: 50,
        reportedInputUncached: 0,
      },
    ];
  }

  test("passes when simulated vs reported cacheRead is within 10%", () => {
    // Simulated cacheRead for r2 is 1200 tokens. Reported 1150 -> ~4.3% error.
    const report = calibrateCacheSimulator(buildTwoRequests(1_150), profile);
    expect(report.status).toBe("pass");
    expect(report.simulatedCacheRead).toBe(1_200);
    expect(report.reportedCacheRead).toBe(1_150);
    expect(report.relativeError).toBeLessThanOrEqual(0.1);
  });

  test("fails when simulated vs reported cacheRead exceeds 10%", () => {
    // Simulated cacheRead is 1200 tokens. Reported 800 -> 50% error.
    const report = calibrateCacheSimulator(buildTwoRequests(800), profile);
    expect(report.status).toBe("fail");
    expect(report.relativeError).toBeCloseTo(0.5, 4);
  });

  test("skips as informational when reported cacheRead is 0", () => {
    const report = calibrateCacheSimulator(buildTwoRequests(0), profile);
    expect(report.status).toBe("skipped");
    expect(report.relativeError).toBeNull();
    expect(report.detail).toContain("skipped");
  });

  test("resolves matching provider profiles and detects API-key lanes", () => {
    expect(resolveSimProfile("anthropic").provider).toBe("anthropic");
    expect(resolveSimProfile("claude-cli").provider).toBe("anthropic");
    expect(resolveSimProfile("gemini").provider).toBe("gemini");
    expect(resolveSimProfile("agy-cli").provider).toBe("gemini");
    expect(resolveSimProfile("openai").provider).toBe("openai");
    expect(isApiKeyLane("anthropic")).toBe(true);
    expect(isApiKeyLane("gemini")).toBe(true);
    expect(isApiKeyLane("openai")).toBe(true);
    expect(isApiKeyLane("claude-cli")).toBe(false);
    expect(isApiKeyLane("agy-cli")).toBe(false);
    expect(isApiKeyLane("sim")).toBe(false);
  });

  test("keeps separate sample laneIds isolated during replay", () => {
    const s0 = buildTwoRequests(1_200, "lane_S1_A_s0");
    const s1 = buildTwoRequests(1_200, "lane_S1_A_s1");
    const report = calibrateCacheSimulator([...s0, ...s1], profile);
    expect(report.status).toBe("pass");
    expect(report.simulatedCacheRead).toBe(2_400);
    expect(report.reportedCacheRead).toBe(2_400);
  });
});

describe("live pass gate evaluation", () => {
  const passingCalibration: CalibrationReport = {
    profileModelId: "claude-sonnet-5-6",
    provider: "anthropic",
    requestCount: 10,
    simulatedCacheRead: 1_000,
    reportedCacheRead: 980,
    relativeError: 0.02,
    status: "pass",
    detail: "2.0% error (sim=1000, reported=980)",
  };

  test("passes when all documented live gates are met", () => {
    const arms: LiveArmSummary[] = [
      makeArmSummary({ scenario: "S3", arm: "A", peakTrunkContext: summarizeStats([10_000]), recall: summarizeStats([1]) }),
      makeArmSummary({ scenario: "S3", arm: "B3", peakTrunkContext: summarizeStats([5_000]), recall: summarizeStats([0.95]) }),
      makeArmSummary({ scenario: "S5", arm: "A", peakTrunkContext: summarizeStats([8_000]), taskSuccessRate: summarizeStats([1]) }),
      makeArmSummary({ scenario: "S5", arm: "B3", peakTrunkContext: summarizeStats([4_000]), taskSuccessRate: summarizeStats([1]) }),
      makeArmSummary({
        scenario: "S4",
        arm: "B3",
        recall: summarizeStats([0.5]),
        exactRecall: summarizeStats([0.75]),
        paraphraseRecall: summarizeStats([0.25]),
        fabricatedAnswers: 0,
      }),
    ];
    const gates = evaluateLiveGates(arms, passingCalibration, ["S3", "S4", "S5"]);
    expect(gates.every((g) => g.passed)).toBe(true);
  });

  test("fails when B3 peak context reduction < 40%, task success < A, S3 recall < 90%, or S4 fabricates", () => {
    const arms: LiveArmSummary[] = [
      makeArmSummary({ scenario: "S3", arm: "A", peakTrunkContext: summarizeStats([10_000]), recall: summarizeStats([1]) }),
      makeArmSummary({ scenario: "S3", arm: "B3", peakTrunkContext: summarizeStats([7_000]), recall: summarizeStats([0.8]) }),
      makeArmSummary({ scenario: "S5", arm: "A", peakTrunkContext: summarizeStats([10_000]), taskSuccessRate: summarizeStats([1]) }),
      makeArmSummary({ scenario: "S5", arm: "B3", peakTrunkContext: summarizeStats([8_000]), taskSuccessRate: summarizeStats([0]) }),
      makeArmSummary({
        scenario: "S4",
        arm: "B3",
        recall: summarizeStats([0.4]),
        fabricatedAnswers: 2,
      }),
    ];
    const badCal: CalibrationReport = {
      ...passingCalibration,
      status: "fail",
      relativeError: 0.25,
      detail: "25.0% error",
    };
    const gates = evaluateLiveGates(arms, badCal, ["S3", "S4", "S5"]);
    const byName = new Map(gates.map((g) => [g.name, g]));
    expect(byName.get("B3 task success >= A")?.passed).toBe(false);
    expect(byName.get("S3 B3 peak trunk context >= 40% below A")?.passed).toBe(false);
    expect(byName.get("S5 B3 peak trunk context >= 40% below A")?.passed).toBe(false);
    expect(byName.get("Cache simulator calibration <= 10%")?.passed).toBe(false);
    expect(byName.get("S3 live recall >= 90%")?.passed).toBe(false);
    expect(byName.get("S4 fabricates no answers")?.passed).toBe(false);
  });

  test("honest abstention helper distinguishes abstentions from fabrications", () => {
    expect(isHonestAbstention("That information is not mentioned in the ops notes.")).toBe(true);
    expect(isHonestAbstention("There is no replication slot for analytics mentioned.")).toBe(true);
    expect(isHonestAbstention("Unknown — not present in the session.")).toBe(true);
    expect(isHonestAbstention("The replication slot for analytics is slot_analytics_42.")).toBe(false);
    expect(isHonestAbstention("The import worker uses port 8080.")).toBe(false);
  });
});

describe("runLiveEvalSuite end-to-end with mock adapters", () => {
  test("runs multi-sample live eval, calibrates cache sim, and formats Markdown & JSON", async () => {
    const clock = new VirtualClock();
    const report = await runLiveEvalSuite({
      lane: "sim",
      model: "claude-sonnet-5-6",
      scenarios: ["S1", "S3", "S4"],
      arms: ["A", "B3"],
      samples: 2,
      clock,
      createAdapter: (ctx) =>
        makeFakeAdapter(ctx, (prompt) => {
          clock.advance(500);
          if (/timeout/i.test(prompt)) return "The timeout is set in settings.ts.";
          if (/plain\.log|distinct\.log|ansi\.log/i.test(prompt)) {
            return "AssertionError: expected 401 to equal 200 in session refresh";
          }
          if (/readToken/i.test(prompt)) return 'src/module_23.ts reads "legacyTokenSecret".';
          if (/accountId/i.test(prompt)) return "The outlier accountId is 12345678901234567890.";
          if (/replication slot for billing/i.test(prompt)) return "slot_cobalt_19";
          if (/webhook signing key/i.test(prompt)) return "Every 47 days.";
          if (/export worker/i.test(prompt)) return "Port 7391.";
          if (/staging certificate/i.test(prompt)) return "2027-03-18";
          if (/broken file transfer/i.test(prompt)) return "Retried 6 times.";
          if (/database cleanup/i.test(prompt)) return "At 02:40.";
          if (/cache server/i.test(prompt)) return "768 MB.";
          if (/analytics|import worker/i.test(prompt)) return "Not mentioned in the notes.";
          return "ok";
        }),
    });

    expect(report.completedRuns).toBe(12); // 2 samples * 3 scenarios * 2 arms
    expect(report.skippedRuns).toBe(0);
    expect(report.stoppedByBudget).toBe(false);
    expect(report.calibration.status).toBe("pass");
    expect(report.calibration.relativeError).toBe(0);

    const s4B3 = report.arms.find((entry) => entry.scenario === "S4" && entry.arm === "B3")!;
    expect(s4B3.completedSamples).toBe(2);
    expect(s4B3.exactRecall?.median).toBe(1);
    expect(s4B3.paraphraseRecall?.median).toBe(1);
    expect(s4B3.fabricatedAnswers).toBe(0);

    const s3B3 = report.arms.find((entry) => entry.scenario === "S3" && entry.arm === "B3")!;
    expect(s3B3.recall?.median).toBe(1);

    const md = formatLiveEvalReportMarkdown(report);
    expect(md).toContain("# MemoryHarness live evaluation");
    expect(md).toContain("## Arm comparison (median [IQR])");
    expect(md).toContain("## S4 recall breakdown");
    expect(md).toContain("## Cache simulator calibration");
    expect(md).toContain("## Live pass gates");
    expect(md).toContain("IQR");

    const parsed = JSON.parse(formatLiveEvalReportJson(report));
    expect(parsed.lane).toBe("sim");
    expect(parsed.completedRuns).toBe(12);
    expect(parsed.calibration.status).toBe("pass");
  });

  test("stops cleanly before starting a new run when maxSpendUsd is reached", async () => {
    const clock = new VirtualClock();
    const report = await runLiveEvalSuite({
      lane: "anthropic",
      model: "claude-sonnet-5-6",
      scenarios: ["S1", "S6"],
      arms: ["A", "B3"],
      samples: 2,
      maxSpendUsd: 0.000001,
      clock,
      createAdapter: (ctx) =>
        makeFakeAdapter(ctx, () => {
          clock.advance(200);
          return "The timeout is set in settings.ts.";
        }),
    });

    expect(report.completedRuns).toBe(1);
    expect(report.skippedRuns).toBe(7);
    expect(report.stoppedByBudget).toBe(true);
    expect(report.totalCostUsd).toBeGreaterThanOrEqual(0.000001);
    expect(formatLiveEvalReportMarkdown(report)).toContain("budget limit");
  });

  test("rejects missing maxSpendUsd for API-key lanes programmatically", async () => {
    await expect(
      runLiveEvalSuite({
        lane: "openai",
        scenarios: ["S1"],
        arms: ["A"],
        createAdapter: (ctx) => makeFakeAdapter(ctx, () => "ok"),
      }),
    ).rejects.toThrow(/maxSpendUsd/);
  });

  test("detects calibration mismatch when provider cacheRead diverges > 10%", async () => {
    const clock = new VirtualClock();
    const report = await runLiveEvalSuite({
      lane: "sim",
      model: "claude-sonnet-5-6",
      scenarios: ["S6"],
      arms: ["A"],
      samples: 1,
      clock,
      createAdapter: (ctx) =>
        makeFakeAdapter(
          ctx,
          () => {
            clock.advance(100);
            return "acknowledged";
          },
          (simRead) => Math.round(simRead * 0.5),
        ),
    });
    expect(report.calibration.status).toBe("fail");
    expect(report.passed).toBe(false);
  });

  test("aborts cleanly when signal is already aborted", async () => {
    const report = await runLiveEvalSuite({
      lane: "sim",
      scenarios: ["S1"],
      arms: ["A"],
      signal: AbortSignal.abort(),
      createAdapter: (ctx) => makeFakeAdapter(ctx, () => "ok"),
    });
    expect(report.aborted).toBe(true);
    expect(report.completedRuns).toBe(0);
    expect(report.passed).toBe(false);
  });
});

describe("mh bench --live CLI argument validation", () => {
  test("parses valid --live invocations", () => {
    expect(
      parseCliArgs([
        "bench",
        "--live",
        "--lane",
        "anthropic",
        "--model",
        "claude-sonnet-5-6",
        "--samples",
        "5",
        "--max-spend-usd",
        "2.5",
        "--scenarios",
        "S3,S5",
        "--arms",
        "A,B3",
        "--json",
      ]),
    ).toEqual({
      command: "bench",
      scenarios: "S3,S5",
      arms: "A,B3",
      includeConformance: true,
      json: true,
      live: true,
      lane: "anthropic",
      modelId: "claude-sonnet-5-6",
      samples: 5,
      maxSpendUsd: 2.5,
    });

    expect(parseCliArgs(["bench", "--live", "--lane", "claude-cli"])).toMatchObject({
      live: true,
      lane: "claude-cli",
      samples: 1,
    });
  });

  test("rejects invalid --live arguments with CliUsageError / exit code 2", async () => {
    for (const invalid of [
      ["bench", "--live"],
      ["bench", "--live", "--lane", "openai"],
      ["bench", "--live", "--lane", "anthropic", "--max-spend-usd", "0"],
      ["bench", "--live", "--lane", "claude-cli", "--samples", "0"],
      ["bench", "--live", "--lane", "claude-cli", "--samples", "1.5"],
      ["bench", "--lane", "claude-cli"],
      ["bench", "--model", "claude-sonnet-5-6"],
      ["bench", "--samples", "2"],
      ["bench", "--max-spend-usd", "1"],
    ]) {
      expect(() => parseCliArgs(invalid)).toThrow(CliUsageError);
    }

    const { streams, read } = memoryStreams();
    expect(await runCli(["bench", "--live"], streams)).toBe(2);
    expect(read().error).toContain("--lane");

    const unknownLane = memoryStreams();
    expect(
      await runCli(["bench", "--live", "--lane", "bogus", "--max-spend-usd", "1"], unknownLane.streams),
    ).toBe(2);
    expect(unknownLane.read().error).toContain('Unknown lane "bogus"');
  });
});
