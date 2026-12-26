import { percentLeft, type LimitWindow } from "../../core/limits.js";
import type { Warmth } from "../../core/types.js";
import { layoutWidth, style, type StyleName, type TermCaps } from "./caps.js";
import { ellipsisFor, separatorFor } from "./cards.js";
import { displayWidth, sanitizeLine, truncateWidth } from "./width.js";

const BAR_CELLS = 8;

export interface FooterState {
  lane: string;
  modelId: string;
  laneKind: "api" | "cli";
  contextTokens: number;
  contextBudgetTokens: number;
  cacheHitRate?: number;
  warmth?: Warmth;
  warmRemainingMs?: number;
  costUsd?: number;
  pausedBranchId?: string;
  planMode?: boolean;
  runningAgents?: number;
  queuedAgents?: number;
  limit?: LimitWindow;
}

const SHOWN_WHEN_LEFT = 25;

export function describeTightLimit({ limit }: Pick<FooterState, "limit">): string | undefined {
  if (!limit || percentLeft(limit) > SHOWN_WHEN_LEFT) return undefined;
  return `${limit.name}: ${percentLeft(limit)}% left`;
}

export function formatCost(costUsd: number | undefined, laneKind: "api" | "cli" = "api"): string {
  if (costUsd === undefined || !Number.isFinite(costUsd)) return "$?";
  const isTiny = costUsd > 0 && costUsd < 0.01;
  return `${laneKind === "cli" ? "~$" : "$"}${costUsd.toFixed(isTiny ? 4 : 2)}`;
}

function usageStyle(ratio: number): StyleName {
  if (ratio >= 0.9) return "error";
  return ratio >= 0.7 ? "warning" : "success";
}

export function renderContextBar(caps: TermCaps, tokens: number, budget: number): string {
  const ratio = budget > 0 ? Math.max(0, tokens / budget) : 0;
  const filled = Math.min(BAR_CELLS, Math.round(ratio * BAR_CELLS));
  const [full, empty] = caps.unicode ? ["█", "░"] : ["#", "-"];
  const bar = `${style(caps, usageStyle(ratio), full.repeat(filled))}${style(caps, "muted", empty.repeat(BAR_CELLS - filled))}`;
  return `[${bar}] ${Math.round(ratio * 100)}%`;
}

function formatWarmth({ warmth, warmRemainingMs }: FooterState): string | undefined {
  if (warmth === undefined || warmth === "unknown") return undefined;
  if (warmth === "likely_cold") return "cold";
  if (warmRemainingMs === undefined) return "warm";
  const minutes = Math.floor(warmRemainingMs / 60_000);
  return minutes < 1 ? "warm <1m" : `warm ${minutes}m`;
}

export function renderFooter(state: FooterState, { caps }: { caps: TermCaps }): string {
  const { cacheHitRate, pausedBranchId, runningAgents = 0, queuedAgents = 0 } = state;
  const warmth = formatWarmth(state);
  const limit = describeTightLimit(state);
  const segments: { name: string; text: string | undefined }[] = [
    { name: "lane", text: style(caps, "accent", sanitizeLine(state.lane)) },
    { name: "model", text: sanitizeLine(state.modelId) },
    { name: "plan", text: state.planMode ? style(caps, "accent", "[PLAN]") : undefined },
    {
      name: "context",
      text: renderContextBar(caps, state.contextTokens, state.contextBudgetTokens),
    },
    {
      name: "cache",
      text: cacheHitRate === undefined ? undefined : `cache ${Math.round(cacheHitRate * 100)}%`,
    },
    {
      name: "warmth",
      text: warmth && (warmth === "cold" ? style(caps, "warning", warmth) : warmth),
    },
    { name: "cost", text: formatCost(state.costUsd, state.laneKind) },
    { name: "limit", text: limit && style(caps, "warning", limit) },
    {
      name: "branch",
      text: pausedBranchId && style(caps, "warning", `${sanitizeLine(pausedBranchId)} paused`),
    },
    {
      name: "agents",
      text:
        runningAgents > 0
          ? style(caps, "accent", `${runningAgents} agent${runningAgents === 1 ? "" : "s"} running${queuedAgents > 0 ? `, ${queuedAgents} queued` : ""}`)
          : undefined,
    },
  ];
  const width = layoutWidth(caps);
  const dropped = new Set<string>();
  const render = (): string =>
    segments
      .filter(({ name, text }) => text && !dropped.has(name))
      .map(({ text }) => text)
      .join(style(caps, "muted", separatorFor(caps)));
  for (const name of ["cache", "warmth", "cost"]) {
    if (displayWidth(render()) <= width) break;
    dropped.add(name);
  }
  return truncateWidth(render(), width, ellipsisFor(caps));
}
