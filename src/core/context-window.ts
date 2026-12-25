import { findPricingEntry, loadPricingTable } from "./telemetry.js";
import type { PricingTable } from "./types.js";

export const FALLBACK_CONTEXT_BUDGET_TOKENS = 120_000;
export const OLLAMA_CONTEXT_BUDGET_TOKENS = 32_768;

const CHEAP_PROMPT_SHARE = 0.9;
const DATE_SUFFIX = /-20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/;

const MODEL_CONTEXT_WINDOWS: readonly { pattern: RegExp; tokens: number }[] = [
  // Claude 5.x (Sonnet, Opus, Haiku, Fable) and Claude 4.6–4.9 support 1M context.
  { pattern: /^claude-(?:opus|sonnet|haiku|fable)-(?:[5-9]|4[.-][6-9])(?:$|[.-])/, tokens: 1_000_000 },
  // Earlier Claude generations (4.5, 4, 3.x).
  { pattern: /^claude-/, tokens: 200_000 },
  // Gemini 1.5 Pro has a 2M window; Gemini 4, 3, 2.5, 2.0, 1.5 Flash have 1M (2^20).
  { pattern: /^gemini-1[.-]5-pro(?:$|[.-])/, tokens: 2_097_152 },
  { pattern: /^gemini-/, tokens: 1_048_576 },
  // GPT-5.4+ (including GPT-5.6) support 1.05M; GPT-5.0–5.3 / mini / nano support 400k.
  { pattern: /^gpt-(?:[6-9]|5[.-][4-9])(?:$|[.-])/, tokens: 1_050_000 },
  { pattern: /^gpt-5(?:$|[.-])/, tokens: 400_000 },
  { pattern: /^gpt-4[.-]1(?:$|[.-])/, tokens: 1_047_576 },
  { pattern: /^o[134](?:$|-)/, tokens: 200_000 },
  { pattern: /^gpt-4(?:o|-turbo)(?:$|[.-])/, tokens: 128_000 },
];

export interface DefaultContextBudgetOptions {
  provider?: string;
  pricingTable?: PricingTable;
  discoveredContextWindow?: number;
}

export function resolveModelContextWindow(
  modelId: string,
  pricingTable?: PricingTable,
): number | undefined {
  const entry = findPricingEntry(pricingTable ?? loadPricingTable(), modelId);
  if (entry?.contextWindowTokens !== undefined) return entry.contextWindowTokens;
  const normalized = modelId.trim().toLowerCase().replace(/^models\//, "").replace(DATE_SUFFIX, "");
  return MODEL_CONTEXT_WINDOWS.find(({ pattern }) => pattern.test(normalized))?.tokens;
}

export function defaultContextBudgetTokens(
  modelId: string,
  options: DefaultContextBudgetOptions = {},
): number {
  const table = options.pricingTable ?? loadPricingTable();
  const entry = findPricingEntry(table, modelId);
  if (options.provider === "ollama") {
    return entry?.contextWindowTokens ?? OLLAMA_CONTEXT_BUDGET_TOKENS;
  }
  const windowTokens =
    entry?.contextWindowTokens ??
    options.discoveredContextWindow ??
    resolveModelContextWindow(modelId, table);
  if (entry?.longPrompt) {
    const cheapCap = Math.floor(entry.longPrompt.aboveTokens * CHEAP_PROMPT_SHARE);
    return windowTokens === undefined ? cheapCap : Math.min(windowTokens, cheapCap);
  }
  return windowTokens ?? FALLBACK_CONTEXT_BUDGET_TOKENS;
}
