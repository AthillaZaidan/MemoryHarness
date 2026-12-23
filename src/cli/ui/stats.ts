import type { TelemetrySummary } from "../../core/telemetry.js";
import type { Warmth } from "../../core/types.js";
import { style, type TermCaps } from "./caps.js";
import { friendlyModel, heatStyle, renderBar, renderMeter } from "./trunk.js";
import { displayWidth, sanitizeLine, truncateWidth } from "./width.js";

const NAME_WIDTH = 9;
const TEMPERATURES: Readonly<Record<string, string>> = { likely_warm: "warm", likely_cold: "cold" };

export interface LaneStats {
  modelId: string;
  source: string;
  isActive: boolean;
  warmth: Warmth;
  contextTokens: number;
  contextBudgetTokens: number;
  requestCount: number;
}

export interface LimitStats {
  provider: string;
  window: string;
  left: number;
  reset: string;
}

export interface TrunkStatsState {
  summary: TelemetrySummary;
  unpricedRequests: number;
  agents: { costUsd: number; requests: number };
  lanes: readonly LaneStats[];
  limits?: readonly LimitStats[];
}

export function shortCount(value: number): string {
  if (value < 1_000) return String(Math.round(value));
  if (value < 999_950) return `${(value / 1_000).toFixed(1)}k`;
  return `${(value / 1_000_000).toFixed(1)}M`;
}

const requests = (value: number): string => `${value} request${value === 1 ? "" : "s"}`;

function describeCost({ summary, unpricedRequests }: TrunkStatsState): [string, string] {
  const priced = summary.requestCount - unpricedRequests;
  if (summary.requestCount > 0 && priced === 0) {
    return ["unknown", `${requests(unpricedRequests)} without a known price`];
  }
  const missing = unpricedRequests > 0 ? `, ${unpricedRequests} more without a known price` : "";
  return [`$${summary.totalCostUsd.toFixed(4)}`, `${requests(priced)}${missing}`];
}

export function renderTrunkStats(state: TrunkStatsState, caps: TermCaps, growth = 1): string {
  const { summary, agents, lanes, limits = [] } = state;
  const muted = (text: string): string => style(caps, "muted", text);
  const trunk = (shape: string): string => style(caps, "ember", shape);
  const row = (name: string, value: string, detail = ""): string =>
    `${trunk("├─")} ${style(caps, "accent", name.padEnd(NAME_WIDTH))}${value}${detail ? `  ${muted(detail)}` : ""}`;
  const input = summary.totalInputUncached + summary.totalCacheWrite + summary.totalCacheRead;
  const [cost, priced] = describeCost(state);
  const names = lanes.map(
    ({ modelId, source }) =>
      `${style(caps, "bold", friendlyModel(modelId))} ${muted(sanitizeLine(source))}`,
  );
  const nameWidth = Math.max(0, ...names.map(displayWidth));
  return [
    `${style(caps, "ember", "◉")} ${style(caps, "bold", "This session")}`,
    row(
      "reused",
      renderBar(caps, summary.cacheHitRate * growth, "ember"),
      `${shortCount(summary.totalCacheRead)} of ${shortCount(input)} input tokens`,
    ),
    row("cost", cost, priced),
    row("written", `${shortCount(summary.totalOutputTokens)} tokens`),
    row("peak", `${shortCount(summary.peakContext)} tokens of context`),
    ...(summary.totalAvoidableMissTokens > 0
      ? [row("missed", `${shortCount(summary.totalAvoidableMissTokens)} tokens`, "could have been reused")]
      : []),
    ...(agents.requests > 0
      ? [row("agents", `$${agents.costUsd.toFixed(4)}`, `${requests(agents.requests)}, not counted above`)]
      : []),
    ...limits.map(({ provider, window, left, reset }, index) =>
      row(
        index === 0 ? "limits" : "",
        renderBar(caps, (left / 100) * growth, left <= 10 ? "error" : left <= 25 ? "warning" : "success"),
        [`left of ${provider}'s ${window}`, reset].filter(Boolean).join(", "),
      ),
    ),
    trunk("│"),
    ...lanes.map((lane, index) => {
      const heat = heatStyle(lane.warmth);
      const name = names[index]!;
      const fork = index === lanes.length - 1 ? "╰─" : "├─";
      return [
        `${trunk(fork)}${style(caps, heat, lane.isActive ? "◉" : "○")} ${name}${" ".repeat(nameWidth - displayWidth(name))}`,
        renderMeter(caps, lane.contextTokens * growth, lane.contextBudgetTokens, heat),
        style(caps, heat, TEMPERATURES[lane.warmth] ?? "new"),
        muted(requests(lane.requestCount)),
      ].join("  ");
    }),
  ]
    .map((line) => truncateWidth(line, caps.columns - 1))
    .join("\n");
}
