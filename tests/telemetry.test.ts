import { describe, expect, test } from "bun:test";
import {
  TelemetryTracker,
  computeUsageCostUsd,
  detectPrefixDivergence,
  loadPricingTable,
} from "../src/core/telemetry.js";
import {
  SCHEMA_VERSION,
  type Clock,
  type SessionRecord,
  type SessionRecordInput,
  type SessionStore,
} from "../src/core/types.js";

function createMockStore(): SessionStore {
  const records: SessionRecord[] = [];
  return {
    sessionId: "sess_test",
    sessionDir: "/tmp/mock-session",
    projectRoot: "/tmp/mock-project",
    append<T extends SessionRecordInput>(
      record: T,
    ): Extract<SessionRecord, { kind: T["kind"] }> {
      const full = {
        ...record,
        schemaVersion: SCHEMA_VERSION,
        seq: records.length + 1,
        ts: "2026-12-22T00:00:00.000Z",
      } as unknown as Extract<SessionRecord, { kind: T["kind"] }>;
      records.push(full);
      return full;
    },
    getRecords: () => records,
    getLastSeq: () => records.length,
    getRecordsSince: (seq: number) => records.filter((r) => r.seq > seq),
    close: async () => {},
  };
}

function createFakeClock(iso: string): Clock & { set(nextIso: string): void } {
  let current = Date.parse(iso);
  return {
    now: () => current,
    set: (nextIso: string) => {
      current = Date.parse(nextIso);
    },
  };
}

describe("TelemetryTracker", () => {
  test("charges a long Haiku prompt more, cache included", () => {
    const entry = loadPricingTable().models["claude-haiku-5-5"]!;
    const cost = (cacheRead: number, ttl: "5m" | "1h" = "5m") =>
      computeUsageCostUsd(entry, { inputUncached: 0, cacheWrite: 10_000, cacheRead, outputTokens: 1_000 }, 0, ttl);
    expect(cost(90_000)).toBeCloseTo(0.00125 + 0.0009 + 0.0005, 10);
    expect(cost(90_001)).toBeCloseTo(0.00625 + 0.00450005 + 0.0025, 10);
    expect(cost(90_001, "1h")).toBeCloseTo(0.01 + 0.00450005 + 0.0025, 10);
  });

  test("loads pricing table and computes Claude Sonnet 5.6 5m and 1h costs", () => {
    const store = createMockStore();
    const clock = createFakeClock("2026-12-22T10:00:00.000Z");
    const tracker = new TelemetryTracker({ store, pricingTable: loadPricingTable(), clock });

    const usage = {
      inputUncached: 100_000,
      cacheWrite: 200_000,
      cacheRead: 700_000,
      outputTokens: 10_000,
    };
    // 5m: (0.1*2.0) + (0.2*2.5) + (0.7*0.1) + (0.01*10.0) = 0.2 + 0.5 + 0.07 + 0.1 = 0.87
    expect(tracker.computeCostUsd("claude-sonnet-5-6", usage)).toBeCloseTo(0.87, 10);

    // 1h: (0.1*2.0) + (0.2*4.0) + (0.7*0.1) + (0.01*10.0) = 0.2 + 0.8 + 0.07 + 0.1 = 1.17
    expect(
      tracker.computeCostUsd("claude-sonnet-5-6", usage, { cacheWriteTtl: "1h" }),
    ).toBeCloseTo(1.17, 10);
    const raw = { cache_creation: { ephemeral_1h_input_tokens: 200_000 } };
    expect(tracker.computeCostUsd("claude-sonnet-5-6", { ...usage, raw })).toBeCloseTo(1.17, 10);
  });

  test("respects cacheWriteEffectiveDate for gemini-4 via injectable clock", () => {
    const store = createMockStore();
    const clock = createFakeClock("2027-01-11T23:59:59.000Z");
    const tracker = new TelemetryTracker({ store, clock });

    const usage = {
      inputUncached: 0,
      cacheWrite: 1_000_000,
      cacheRead: 0,
      outputTokens: 0,
    };

    // Before 2027-01-12: $1.25 / MTok
    expect(tracker.computeCostUsd("gemini-4", usage)).toBeCloseTo(1.25, 10);

    // On 2027-01-12: $1.5625 / MTok
    clock.set("2027-01-12T00:00:00.000Z");
    expect(tracker.computeCostUsd("gemini-4", usage)).toBeCloseTo(1.5625, 10);
    expect(tracker.computeCostUsd("gemini-4-pro", usage)).toBeCloseTo(1.5625, 10);
  });

  test("records usage_record and computes cumulative metrics accurately", () => {
    const store = createMockStore();
    const clock = createFakeClock("2026-12-22T10:00:00.000Z");
    const tracker = new TelemetryTracker({ store, clock });

    const r1 = tracker.recordUsage({
      laneId: "lane_1",
      requestId: "req_1",
      provider: "anthropic",
      modelId: "claude-sonnet-5-6",
      usage: { inputUncached: 1_000, cacheWrite: 9_000, cacheRead: 0, outputTokens: 200, ttftMs: 120 },
      isTrunk: true,
    });
    expect(r1.kind).toBe("usage_record");
    expect(r1.seq).toBe(1);

    tracker.recordUsage({
      laneId: "lane_1",
      requestId: "req_2",
      provider: "anthropic",
      modelId: "claude-sonnet-5-6",
      usage: { inputUncached: 500, cacheWrite: 500, cacheRead: 9_000, outputTokens: 300, ttftMs: 80 },
      avoidableMissTokens: 0,
      isTrunk: true,
    });

    tracker.recordUsage({
      laneId: "lane_1",
      requestId: "req_3",
      provider: "anthropic",
      modelId: "claude-sonnet-5-6",
      usage: { inputUncached: 1_000, cacheWrite: 5_000, cacheRead: 10_000, outputTokens: 100, ttftMs: 90 },
      avoidableMissTokens: 2_000,
      isTrunk: false,
    });

    const summary = tracker.getSummary();
    expect(summary.requestCount).toBe(3);
    expect(summary.totalInputTokens).toBe(36_000);
    expect(summary.totalInputUncached).toBe(2_500);
    expect(summary.totalCacheWrite).toBe(14_500);
    expect(summary.totalCacheRead).toBe(19_000);
    expect(summary.totalOutputTokens).toBe(600);
    expect(summary.totalAvoidableMissTokens).toBe(2_000);
    expect(summary.cacheHitRate).toBeCloseTo(19_000 / 36_000, 10);
    expect(summary.peakContext).toBe(16_000);
    expect(summary.peakTrunkContext).toBe(10_000);
    expect(summary.peakBranchContext).toBe(16_000);
    expect(summary.trunkContextArea).toBe(20_000);
  });

  test("prices exact ids, aliases, and dated snapshots but never sibling models", () => {
    const tracker = new TelemetryTracker({ store: createMockStore() });
    const priced = (modelId: string, provider?: string) =>
      tracker.getPricingEntry(modelId, provider)?.modelId;
    expect(priced("gpt-5-6")).toBe("gpt-5-6");
    expect(priced("gpt-5.6")).toBe("gpt-5-6");
    expect(priced("gpt-5-6-20261101", "openai")).toBe("gpt-5-6");
    expect(priced("gemini-4-pro-20261101")).toBe("gemini-4-pro");
    expect(priced("models/gemini-4")).toBe("gemini-4");
    for (const [modelId, provider] of [
      ["gpt-5-6-mini", "openai"],
      ["gemini-4-flash", "gemini"],
      ["gpt-5-6-mini-20261101", "openai"],
      ["gpt-5-60", "openai"],
      ["gpt-5-6-20269999", "openai"],
      ["constructor", undefined],
    ] as const) {
      expect(priced(modelId, provider)).toBeUndefined();
    }
  });

  test("keeps the trunk and branch split in a tracker created after a resume", () => {
    const store = createMockStore();
    const before = new TelemetryTracker({ store });
    const record = (requestId: string, inputUncached: number, isTrunk: boolean) =>
      before.recordUsage({
        laneId: "lane_1",
        requestId,
        provider: "openai",
        modelId: "gpt-5-6",
        usage: { inputUncached, cacheWrite: 0, cacheRead: 0, outputTokens: 1 },
        isTrunk,
      });
    expect(record("req_1", 100, true).isTrunk).toBe(true);
    expect(record("req_2", 900, false).isTrunk).toBe(false);
    const after = new TelemetryTracker({ store }).getSummary();
    expect(after).toEqual(before.getSummary());
    expect(after).toMatchObject({
      peakTrunkContext: 100,
      peakBranchContext: 900,
      trunkContextArea: 100,
    });
  });

  test("throws on unknown model pricing entry", () => {
    const tracker = new TelemetryTracker({ store: createMockStore() });
    expect(() =>
      tracker.computeCostUsd("nonexistent-model-xyz", {
        inputUncached: 100,
        cacheWrite: 0,
        cacheRead: 0,
        outputTokens: 0,
      }),
    ).toThrow(/Unknown pricing entry/);
  });

  test("handles empty store summary with zero hit rate", () => {
    const tracker = new TelemetryTracker({ store: createMockStore() });
    const summary = tracker.getSummary();
    expect(summary.requestCount).toBe(0);
    expect(summary.cacheHitRate).toBe(0);
    expect(summary.trunkContextArea).toBe(0);
  });
});

describe("detectPrefixDivergence", () => {
  test("returns null for identical strings", () => {
    expect(detectPrefixDivergence("abc123", "abc123")).toBeNull();
  });

  test("returns null when next string is a pure append", () => {
    expect(detectPrefixDivergence("system+turn1", "system+turn1+turn2")).toBeNull();
  });

  test("detects exact UTF-16 offset and snippets for mid-prefix mutation", () => {
    const prev = '{"a":1,"ts":"2026-12-22T00:00:00Z","body":"ok"}';
    const next = '{"a":1,"ts":"2026-12-22T00:01:00Z","body":"ok"}';
    const div = detectPrefixDivergence(prev, next, 10);
    expect(div).not.toBeNull();
    expect(div?.offset).toBe(28);
    expect(div?.prevSnippet).toContain("00:00");
    expect(div?.nextSnippet).toContain("00:01");
    expect(div?.prefixMatched).toBe(false);
  });

  test("detects truncation as a prefix divergence", () => {
    const div = detectPrefixDivergence("abcdef", "abc");
    expect(div).not.toBeNull();
    expect(div?.offset).toBe(3);
    expect(div?.prevLength).toBe(6);
    expect(div?.nextLength).toBe(3);
  });
});
