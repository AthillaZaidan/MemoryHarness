import { describe, expect, test } from "bun:test";
import { CacheSimAdapter } from "../src/api-lane/adapters/cache-sim.js";
import {
  CacheSimEngine,
  PROVIDER_PROFILES,
  type SimCacheBlock,
} from "../src/api-lane/adapters/cache-sim-engine.js";
import type { Clock, ContextNode } from "../src/core/types.js";

function createVirtualClock(startMs = 1_700_000_000_000): Clock & { advance(ms: number): void } {
  let now = startMs;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function makeBlocks(specs: Array<[string, number, boolean?]>): SimCacheBlock[] {
  return specs.map(([content, tokens, cacheBreakpoint]) => ({
    content,
    tokens,
    positionCost: 1,
    cacheBreakpoint: cacheBreakpoint ?? false,
  }));
}

function makeNode(nodeId: string, role: ContextNode["role"], text: string, parentId: string | null): ContextNode {
  return {
    nodeId,
    parentId,
    laneId: "lane_1",
    epoch: 1,
    role,
    irView: { role, text },
    rawProviderBlocks: [{ type: "text", text }],
    provider: "anthropic",
    modelId: "claude-sonnet-5-6",
    toolCallIds: [],
  };
}

describe("CacheSimEngine", () => {
  test("exact append hits prior cached prefix with zero avoidable misses", () => {
    const clock = createVirtualClock();
    const engine = new CacheSimEngine({
      profile: PROVIDER_PROFILES["claude-sonnet-5-6"]!,
      clock,
    });

    const r1 = engine.simulateRequest(
      "lane_1",
      makeBlocks([
        ["system-prompt", 2000, true],
        ["user-1", 500, true],
      ]),
      "system-prompt|user-1",
    );
    expect(r1.cacheRead).toBe(0);
    expect(r1.cacheWrite).toBe(2500);
    expect(r1.inputUncached).toBe(0);
    expect(r1.avoidableMissTokens).toBe(0);

    clock.advance(10_000);
    const r2 = engine.simulateRequest(
      "lane_1",
      makeBlocks([
        ["system-prompt", 2000, true],
        ["user-1", 500, true],
        ["assistant-1", 400, false],
        ["user-2", 300, true],
      ]),
      "system-prompt|user-1|assistant-1|user-2",
    );
    expect(r2.cacheRead).toBe(2500);
    expect(r2.cacheWrite).toBe(700);
    expect(r2.inputUncached).toBe(0);
    expect(r2.avoidableMissTokens).toBe(0);
  });

  test("mid-history edit causes 0% cache hit and detects avoidable mutation miss", () => {
    const clock = createVirtualClock();
    const engine = new CacheSimEngine({
      profile: PROVIDER_PROFILES["claude-sonnet-5-6"]!,
      clock,
    });

    engine.simulateRequest(
      "lane_1",
      makeBlocks([
        ["sys-v1", 2000, true],
        ["turn-1", 1000, false],
        ["turn-2", 1000, true],
      ]),
      "sys-v1|turn-1|turn-2",
    );

    // Mutate block 0 (sys-v1 -> sys-v2) while keeping turn-1 and turn-2 byte-identical.
    const r2 = engine.simulateRequest(
      "lane_1",
      makeBlocks([
        ["sys-v2", 2000, true],
        ["turn-1", 1000, false],
        ["turn-2", 1000, true],
      ]),
      "sys-v2|turn-1|turn-2",
    );
    expect(r2.cacheRead).toBe(0);
    expect(r2.cacheWrite).toBe(4000);
    expect(r2.avoidableMissTokens).toBe(2000);
    expect(r2.missReasons).toContain("prefix_mutation");
    expect(r2.prefixDivergence?.offset).toBe(5);
  });

  test(">20-block lookback misses fork prefix without fork breakpoint and hits with fork breakpoint", () => {
    const clock = createVirtualClock();
    const engineNoForkBp = new CacheSimEngine({
      profile: PROVIDER_PROFILES["claude-sonnet-5-6"]!,
      clock,
    });
    const engineWithForkBp = new CacheSimEngine({
      profile: PROVIDER_PROFILES["claude-sonnet-5-6"]!,
      clock,
    });

    const baseBlocks = makeBlocks([
      ["sys", 1000, false],
      ["t1", 1000, false],
      ["forkA", 1000, true],
    ]);
    engineNoForkBp.simulateRequest("lane_1", baseBlocks);
    engineWithForkBp.simulateRequest("lane_1", baseBlocks);

    // Add 25 branch blocks (> 20 lookback positions).
    const branchBlocks = Array.from({ length: 25 }, (_, i) =>
      makeBlocks([[`br_${i}`, 100, i === 24]])[0]!,
    );

    const noFork = engineNoForkBp.simulateRequest("lane_1", [
      ...makeBlocks([
        ["sys", 1000, false],
        ["t1", 1000, false],
        ["forkA", 1000, false],
      ]),
      ...branchBlocks,
    ]);
    expect(noFork.cacheRead).toBe(0);
    expect(noFork.avoidableMissTokens).toBe(3000);
    expect(noFork.missReasons).toContain("lookback_or_breakpoint_miss");

    const withFork = engineWithForkBp.simulateRequest("lane_1", [
      ...makeBlocks([
        ["sys", 1000, false],
        ["t1", 1000, false],
        ["forkA", 1000, true],
      ]),
      ...branchBlocks,
    ]);
    expect(withFork.cacheRead).toBe(3000);
    expect(withFork.avoidableMissTokens).toBe(0);
  });

  test("6-minute virtual clock pause expires 5m TTL and reports avoidable miss", () => {
    const clock = createVirtualClock();
    const engine = new CacheSimEngine({
      profile: PROVIDER_PROFILES["claude-sonnet-5-6"]!,
      clock,
    });
    const blocks = makeBlocks([["sys", 2000, true]]);
    engine.simulateRequest("lane_1", blocks);

    // 4 minutes later: still warm and refreshes TTL.
    clock.advance(4 * 60 * 1000);
    const warm = engine.simulateRequest("lane_1", blocks);
    expect(warm.cacheRead).toBe(2000);
    expect(warm.avoidableMissTokens).toBe(0);

    // 6 minutes later: expired!
    clock.advance(6 * 60 * 1000);
    const expired = engine.simulateRequest("lane_1", blocks);
    expect(expired.cacheRead).toBe(0);
    expect(expired.cacheWrite).toBe(2000);
    expect(expired.avoidableMissTokens).toBe(2000);
    expect(expired.missReasons).toContain("ttl_expired");
  });

  test("Gemini 4 enforces 4096 min prefix and leaves trailing 2,050 tokens uncached", () => {
    const clock = createVirtualClock();
    const engine = new CacheSimEngine({
      profile: PROVIDER_PROFILES["gemini-4"]!,
      clock,
    });

    // Under 4,096 min prefix: no cache write.
    const small = engine.simulateRequest("g_lane", makeBlocks([["small", 3000]]));
    expect(small.cacheRead).toBe(0);
    expect(small.cacheWrite).toBe(0);
    expect(small.inputUncached).toBe(3000);

    // Large request: 6000 prefix + 2100 tail = 8100 total; ceiling = 6050 -> only 6000 block fits.
    const r1 = engine.simulateRequest(
      "g_lane",
      makeBlocks([
        ["prefix_6000", 6000],
        ["tail_2100", 2100],
      ]),
    );
    expect(r1.cacheRead).toBe(0);
    expect(r1.cacheWrite).toBe(6000);
    expect(r1.inputUncached).toBe(2100);

    // Next turn appends 500 -> prefix_6000 is warm hit; tail_2100 + new_500 = 2600 > 2050.
    const r2 = engine.simulateRequest(
      "g_lane",
      makeBlocks([
        ["prefix_6000", 6000],
        ["tail_2100", 2100],
        ["new_500", 500],
      ]),
    );
    expect(r2.cacheRead).toBe(6000);
    expect(r2.inputUncached).toBe(2600);
    expect(r2.avoidableMissTokens).toBe(0);
  });

  test("OpenAI GPT-5.6 rounds cached tokens down to multiples of 128", () => {
    const clock = createVirtualClock();
    const engine = new CacheSimEngine({
      profile: PROVIDER_PROFILES["gpt-5-6"]!,
      clock,
    });

    // 1350 tokens rounds down to 1280 (10 * 128); remainder 70 uncached.
    const r1 = engine.simulateRequest("o_lane", makeBlocks([["prefix", 1350]]));
    expect(r1.cacheWrite).toBe(1280);
    expect(r1.inputUncached).toBe(70);

    const r2 = engine.simulateRequest(
      "o_lane",
      makeBlocks([
        ["prefix", 1350],
        ["turn", 200],
      ]),
    );
    expect(r2.cacheRead).toBe(1280);
    expect(r2.cacheWrite).toBe(256); // floor(1550/128)*128 = 1536 -> 1536 - 1280 = 256
    expect(r2.inputUncached).toBe(14); // 1550 - 1536
  });
});

describe("CacheSimAdapter", () => {
  test("implements ProviderAdapter with deterministic serialization and fork breakpoints", async () => {
    const clock = createVirtualClock();
    const adapter = new CacheSimAdapter({
      modelId: "claude-sonnet-5-6",
      clock,
      responder: () => ({ stopReason: "end_turn", text: "done", outputTokens: 12 }),
    });

    const systemPrompt = "S".repeat(2400);
    const n1 = makeNode("n1", "user", "U".repeat(1200), null);
    const n2 = makeNode("n2", "assistant", "A".repeat(1200), "n1");

    const req1 = adapter.formatRequest({
      requestId: "req_1",
      laneId: "lane_1",
      modelId: "claude-sonnet-5-6",
      effort: "medium",
      systemPrompt,
      tools: [],
      nodes: [n1, n2],
      forkNodeId: "n2",
    });
    const res1 = await adapter.send(req1);
    expect(res1.stopReason).toBe("end_turn");
    expect(res1.usage.cacheWrite).toBeGreaterThan(0);

    const req2 = adapter.formatRequest({
      requestId: "req_2",
      laneId: "lane_1",
      modelId: "claude-sonnet-5-6",
      effort: "medium",
      systemPrompt,
      tools: [],
      nodes: [n1, n2, makeNode("n3", "user", "follow-up", "n2")],
      forkNodeId: "n2",
    });
    const res2 = await adapter.send(req2);
    expect(res2.usage.cacheRead).toBe(res1.usage.cacheWrite);
  });
});
