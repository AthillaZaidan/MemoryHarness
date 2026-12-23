import { readFileSync } from "node:fs";
import { recordsOfKind } from "./session-store.js";
import {
  type Clock,
  type NormalizedUsage,
  type PricingEntry,
  type PricingTable,
  type SessionStore,
  type UsageRecord,
  systemClock,
  totalInputTokens,
} from "./types.js";

const DEFAULT_PRICING_URL = new URL("./pricing.json", import.meta.url);

const MODEL_ALIASES: Readonly<Record<string, string>> = {
  "claude-sonnet-5.6": "claude-sonnet-5-6",
  "claude-opus-5.6": "claude-opus-5-6",
  "gpt-5.6": "gpt-5-6",
  "models/gemini-4": "gemini-4",
  "models/gemini-4-pro": "gemini-4-pro",
};

const DATE_SUFFIX = /-20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/;

let cachedDefaultPricing: PricingTable | null = null;

export function loadPricingTable(): PricingTable {
  if (cachedDefaultPricing !== null) {
    return cachedDefaultPricing;
  }
  const raw = readFileSync(DEFAULT_PRICING_URL, "utf8");
  const parsed = JSON.parse(raw) as PricingTable;
  cachedDefaultPricing = parsed;
  return parsed;
}

export interface PrefixDivergence {
  offset: number;
  prevLength: number;
  nextLength: number;
  prevSnippet: string;
  nextSnippet: string;
  prefixMatched: boolean;
}

function sliceSafeSnippet(text: string, center: number, radius = 40): string {
  let start = Math.max(0, center - radius);
  let end = Math.min(text.length, center + radius);

  // Avoid starting on a low surrogate
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) {
      start -= 1;
    }
  }
  // Avoid ending on a high surrogate
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end += 1;
    }
  }
  return text.slice(start, Math.min(text.length, end));
}

export function detectPrefixDivergence(
  prevSerialized: string,
  nextSerialized: string,
  snippetRadius = 40,
): PrefixDivergence | null {
  const minLen = Math.min(prevSerialized.length, nextSerialized.length);
  let i = 0;
  while (i < minLen && prevSerialized.charCodeAt(i) === nextSerialized.charCodeAt(i)) {
    i += 1;
  }

  if (i === prevSerialized.length && i === nextSerialized.length) {
    return null;
  }

  // If next is strictly an append onto prev, no prefix divergence occurred.
  if (i === prevSerialized.length && nextSerialized.length > prevSerialized.length) {
    return null;
  }

  return {
    offset: i,
    prevLength: prevSerialized.length,
    nextLength: nextSerialized.length,
    prevSnippet: sliceSafeSnippet(prevSerialized, i, snippetRadius),
    nextSnippet: sliceSafeSnippet(nextSerialized, i, snippetRadius),
    prefixMatched: false,
  };
}

export interface RecordUsageParams {
  laneId: string;
  requestId: string;
  provider: string;
  modelId: string;
  usage: NormalizedUsage;
  ttftMs?: number;
  avoidableMissTokens?: number;
  cacheWriteTtl?: "5m" | "1h";
  isTrunk?: boolean;
  timestampMs?: number;
}

export interface TelemetrySummary {
  requestCount: number;
  totalInputTokens: number;
  totalInputUncached: number;
  totalCacheWrite: number;
  totalCacheRead: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  totalAvoidableMissTokens: number;
  cacheHitRate: number;
  peakContext: number;
  peakTrunkContext: number;
  peakBranchContext: number;
  trunkContextArea: number;
}

export interface TelemetryTrackerOptions {
  store: SessionStore;
  pricingTable?: PricingTable;
  clock?: Clock;
}

function formatUtcDate(timestampMs: number): string {
  return new Date(timestampMs).toISOString().slice(0, 10);
}

export function resolveEffectiveCacheWriteRate(
  entry: PricingEntry,
  timestampMs: number,
  cacheWriteTtl: "5m" | "1h" = "5m",
): number {
  if (cacheWriteTtl === "1h" && entry.cacheWrite1hPerMTok !== undefined) {
    return entry.cacheWrite1hPerMTok;
  }
  if (
    entry.cacheWriteEffectiveDate !== undefined &&
    entry.cacheWriteBeforeDatePerMTok !== undefined
  ) {
    const dateStr = formatUtcDate(timestampMs);
    if (dateStr < entry.cacheWriteEffectiveDate) {
      return entry.cacheWriteBeforeDatePerMTok;
    }
  }
  return entry.cacheWrite5mPerMTok;
}

export function computeUsageCostUsd(
  entry: PricingEntry,
  usage: NormalizedUsage,
  timestampMs: number,
  cacheWriteTtl: "5m" | "1h" = "5m",
): number {
  const { longPrompt } = entry;
  const isLong = longPrompt !== undefined && totalInputTokens(usage) > longPrompt.aboveTokens;
  const rates = isLong ? { ...entry, ...longPrompt } : entry;
  const writeRate = resolveEffectiveCacheWriteRate(rates, timestampMs, cacheWriteTtl);
  const cost =
    (usage.inputUncached * rates.inputPerMTok +
      usage.cacheWrite * writeRate +
      usage.cacheRead * rates.cacheReadPerMTok +
      usage.outputTokens * rates.outputPerMTok) /
    1_000_000;
  return cost;
}

function readCacheWriteTtl(rawUsage: unknown): "5m" | "1h" {
  const { cache_creation: created } = (rawUsage ?? {}) as {
    cache_creation?: { ephemeral_1h_input_tokens?: unknown } | null;
  };
  return Number(created?.ephemeral_1h_input_tokens) > 0 ? "1h" : "5m";
}

export function findPricingEntry({ models }: PricingTable, modelId: string): PricingEntry | undefined {
  for (const candidate of [modelId, modelId.replace(DATE_SUFFIX, "")]) {
    const canonical = Object.hasOwn(MODEL_ALIASES, candidate) ? MODEL_ALIASES[candidate]! : candidate;
    for (const id of [candidate, canonical]) {
      if (Object.hasOwn(models, id)) return models[id];
    }
  }
  return undefined;
}

export class TelemetryTracker {
  private readonly store: SessionStore;
  private readonly pricingTable: PricingTable;
  private readonly clock: Clock;

  constructor(options: TelemetryTrackerOptions) {
    this.store = options.store;
    this.pricingTable = options.pricingTable ?? loadPricingTable();
    this.clock = options.clock ?? systemClock;
  }

  getPricingEntry(modelId: string, _provider?: string): PricingEntry | undefined {
    return findPricingEntry(this.pricingTable, modelId);
  }

  computeCostUsd(
    modelId: string,
    usage: NormalizedUsage,
    options?: { provider?: string; cacheWriteTtl?: "5m" | "1h"; timestampMs?: number },
  ): number {
    const entry = this.getPricingEntry(modelId, options?.provider);
    if (entry === undefined) {
      throw new Error(`Unknown pricing entry for model "${modelId}"`);
    }
    const ts = options?.timestampMs ?? this.clock.now();
    return computeUsageCostUsd(entry, usage, ts, options?.cacheWriteTtl ?? readCacheWriteTtl(usage.raw));
  }

  recordUsage(params: RecordUsageParams): UsageRecord {
    const timestampMs = params.timestampMs ?? this.clock.now();
    const costUsd = this.computeCostUsd(params.modelId, params.usage, {
      provider: params.provider,
      cacheWriteTtl: params.cacheWriteTtl,
      timestampMs,
    });
    return this.store.append({
      kind: "usage_record",
      laneId: params.laneId,
      requestId: params.requestId,
      provider: params.provider,
      modelId: params.modelId,
      inputUncached: params.usage.inputUncached,
      cacheWrite: params.usage.cacheWrite,
      cacheRead: params.usage.cacheRead,
      outputTokens: params.usage.outputTokens,
      contextTokens: params.usage.contextTokens,
      ttftMs: params.ttftMs ?? params.usage.ttftMs ?? 0,
      costUsd,
      avoidableMissTokens: params.avoidableMissTokens ?? 0,
      isTrunk: params.isTrunk ?? true,
    });
  }

  getSummary(laneId?: string): TelemetrySummary {
    let requestCount = 0;
    let totalInput = 0;
    let totalInputUncached = 0;
    let totalCacheWrite = 0;
    let totalCacheRead = 0;
    let totalOutputTokens = 0;
    let totalCostUsd = 0;
    let totalAvoidableMissTokens = 0;
    let peakContext = 0;
    let peakTrunkContext = 0;
    let peakBranchContext = 0;
    let trunkContextArea = 0;

    for (const rec of recordsOfKind(this.store, "usage_record")) {
      if (laneId !== undefined && rec.laneId !== laneId) {
        continue;
      }
      const reqInput = totalInputTokens(rec);
      requestCount += 1;
      totalInput += reqInput;
      totalInputUncached += rec.inputUncached;
      totalCacheWrite += rec.cacheWrite;
      totalCacheRead += rec.cacheRead;
      totalOutputTokens += rec.outputTokens;
      totalCostUsd += rec.costUsd;
      totalAvoidableMissTokens += rec.avoidableMissTokens;

      if (reqInput > peakContext) {
        peakContext = reqInput;
      }

      if (rec.isTrunk ?? true) {
        trunkContextArea += reqInput;
        if (reqInput > peakTrunkContext) {
          peakTrunkContext = reqInput;
        }
      } else if (reqInput > peakBranchContext) {
        peakBranchContext = reqInput;
      }
    }

    const cacheHitRate = totalInput === 0 ? 0 : totalCacheRead / totalInput;

    return {
      requestCount,
      totalInputTokens: totalInput,
      totalInputUncached,
      totalCacheWrite,
      totalCacheRead,
      totalOutputTokens,
      totalCostUsd,
      totalAvoidableMissTokens,
      cacheHitRate,
      peakContext,
      peakTrunkContext,
      peakBranchContext,
      trunkContextArea,
    };
  }
}
