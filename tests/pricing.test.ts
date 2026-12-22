import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { PricingTable } from "../src/core/types.js";

function loadPricing(): PricingTable {
  const raw = readFileSync(resolve(import.meta.dir, "../src/core/pricing.json"), "utf8");
  return JSON.parse(raw) as PricingTable;
}

describe("pricing.json", () => {
  test("matches PricingTable schema with USD currency and update date", () => {
    const table = loadPricing();
    expect(table.currency).toBe("USD");
    expect(table.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(typeof table.models).toBe("object");
  });

  test("contains verified claude-sonnet-5-6 rates", () => {
    const entry = loadPricing().models["claude-sonnet-5-6"];
    expect(entry).toBeDefined();
    expect(entry?.provider).toBe("anthropic");
    expect(entry?.inputPerMTok).toBe(2.0);
    expect(entry?.outputPerMTok).toBe(10.0);
    expect(entry?.cacheWrite5mPerMTok).toBe(2.5);
    expect(entry?.cacheWrite1hPerMTok).toBe(4.0);
    expect(entry?.cacheReadPerMTok).toBe(0.1);
    expect(entry?.verifiedAt).toBe("2026-12-22");
  });

  test("contains claude-opus-5-6 reference rates with estimate note", () => {
    const entry = loadPricing().models["claude-opus-5-6"];
    expect(entry).toBeDefined();
    expect(entry?.provider).toBe("anthropic");
    expect(entry?.inputPerMTok).toBe(5.0);
    expect(entry?.outputPerMTok).toBe(25.0);
    expect(entry?.cacheWrite5mPerMTok).toBe(6.25);
    expect(entry?.cacheWrite1hPerMTok).toBe(10.0);
    expect(entry?.cacheReadPerMTok).toBe(0.25);
    expect(entry?.notes?.toLowerCase()).toContain("estimate");
  });

  test("contains gemini-4-pro and gemini-4 with effective date transition", () => {
    const table = loadPricing();
    for (const modelId of ["gemini-4-pro", "gemini-4"] as const) {
      const entry = table.models[modelId];
      expect(entry).toBeDefined();
      expect(entry?.provider).toBe("gemini");
      expect(entry?.inputPerMTok).toBe(1.25);
      expect(entry?.outputPerMTok).toBe(10.0);
      expect(entry?.cacheWrite5mPerMTok).toBe(1.5625);
      expect(entry?.cacheWriteEffectiveDate).toBe("2027-01-12");
      expect(entry?.cacheWriteBeforeDatePerMTok).toBe(1.25);
      expect(entry?.cacheReadPerMTok).toBe(0.0625);
    }
  });

  test("contains gpt-5-6 reference rates", () => {
    const entry = loadPricing().models["gpt-5-6"];
    expect(entry).toBeDefined();
    expect(entry?.provider).toBe("openai");
    expect(entry?.inputPerMTok).toBe(2.0);
    expect(entry?.outputPerMTok).toBe(8.0);
    expect(entry?.cacheWrite5mPerMTok).toBe(2.5);
    expect(entry?.cacheReadPerMTok).toBe(0.2);
  });

  test("all pricing entries have valid positive rates and ISO verifiedAt", () => {
    const table = loadPricing();
    for (const [key, entry] of Object.entries(table.models)) {
      expect(entry.modelId).toBe(key);
      expect(entry.inputPerMTok).toBeGreaterThan(0);
      expect(entry.outputPerMTok).toBeGreaterThan(0);
      expect(entry.cacheWrite5mPerMTok).toBeGreaterThan(0);
      expect(entry.cacheReadPerMTok).toBeGreaterThanOrEqual(0);
      expect(entry.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });
});
