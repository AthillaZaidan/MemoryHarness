import type { AnalyticsReport } from "../../core/analytics.js";
import { isRich, layoutWidth, style, type StyleName, type TermCaps } from "./caps.js";
import { shortCount } from "./stats.js";
import { displayWidth, sanitizeLine, truncateWidth } from "./width.js";

const BAR_WIDTH = 10;
const DAY_BAR_WIDTH = 14;
const LABEL_WIDTH = 16;

function formatUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${Math.round(bytes)} B`;
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KB`;
  return `${(bytes / (1_024 * 1_024)).toFixed(1)} MB`;
}

function plural(value: number, singular: string, pluralWord = `${singular}s`): string {
  return `${value} ${value === 1 ? singular : pluralWord}`;
}

function ratioBar(
  caps: TermCaps,
  rich: boolean,
  ratio: number,
  width: number,
  color: StyleName,
): string {
  const clamped = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
  const filled = Math.max(clamped > 0 ? 1 : 0, Math.round(clamped * width));
  const empty = Math.max(0, width - filled);
  if (rich) {
    return `${style(caps, color, "━".repeat(filled))}${style(caps, "muted", "╌".repeat(empty))}`;
  }
  return `[${"#".repeat(filled)}${"-".repeat(empty)}]`;
}

function formatScope(report: AnalyticsReport): string {
  const scope =
    report.scope === "all"
      ? `all projects (${plural(report.totals.projectsCount, "project")})`
      : "this project";
  return report.days !== undefined ? `${scope}, last ${plural(report.days, "day")}` : scope;
}

function renderOverview(report: AnalyticsReport, caps: TermCaps, rich: boolean): string[] {
  const { totals } = report;
  const muted = (text: string): string => style(caps, "muted", text);
  const bullet = rich ? `${style(caps, "ember", "├─")} ` : "  ";
  const label = (name: string): string =>
    rich ? style(caps, "accent", name.padEnd(LABEL_WIDTH)) : name.padEnd(LABEL_WIDTH);
  const pct =
    totals.totalInputTokens === 0
      ? "n/a"
      : `${(totals.overallCacheHitRate * 100).toFixed(1)}%`;
  const hitBar = ratioBar(caps, rich, totals.overallCacheHitRate, BAR_WIDTH, "ember");
  const lines = [
    rich ? style(caps, "bold", "Overview") : "Overview",
    `${bullet}${label("sessions")}${plural(totals.sessionsCount, "session")}  ${muted(`${plural(totals.turnsCount, "turn")}, ${plural(totals.requestsCount, "request")}`)}`,
    `${bullet}${label("cost")}${formatUsd(totals.totalCostUsd)}`,
    `${bullet}${label("cache reuse")}${hitBar} ${pct}  ${muted(`${shortCount(totals.totalCacheReadTokens)} of ${shortCount(totals.totalInputTokens)} input tokens`)}`,
    `${bullet}${label("tokens")}${shortCount(totals.totalInputUncached)} uncached, ${shortCount(totals.totalCacheWriteTokens)} write, ${shortCount(totals.totalCacheReadTokens)} read, ${shortCount(totals.totalOutputTokens)} out`,
  ];
  if (totals.totalAvoidableMissTokens > 0) {
    lines.push(
      `${bullet}${label("avoidable miss")}${shortCount(totals.totalAvoidableMissTokens)} tokens  ${muted("could have been reused")}`,
    );
  }
  return lines;
}

function renderSavings(report: AnalyticsReport, caps: TermCaps, rich: boolean): string[] {
  const { savings } = report;
  const { offloading, branches } = savings;
  const muted = (text: string): string => style(caps, "muted", text);
  const bullet = rich ? `${style(caps, "success", "├─")} ` : "  ";
  const label = (name: string): string =>
    rich ? style(caps, "accent", name.padEnd(LABEL_WIDTH)) : name.padEnd(LABEL_WIDTH);
  const cacheNote =
    savings.unpricedRequests > 0
      ? `est., excludes ${plural(savings.unpricedRequests, "unpriced request")}`
      : "est. vs uncached input rate";
  const branchDetail =
    branches.total === 0
      ? "none"
      : `${branches.fold} fold, ${branches.inline} inline, ${branches.discard} discard, ${branches.autoFolded} auto-folded`;
  const arrow = rich ? "→" : "->";
  const offloadText =
    offloading.spilledCount === 0
      ? "none"
      : `${formatBytes(offloading.bytesSaved)} (~${shortCount(offloading.estimatedTokensSaved)} tokens est.)`;
  const offloadDetail =
    offloading.spilledCount === 0
      ? ""
      : `${plural(offloading.spilledCount, "output")} spilled: ${formatBytes(offloading.rawBytesTotal)} ${arrow} ${formatBytes(offloading.previewBytesTotal)}`;

  return [
    rich ? `${style(caps, "bold", "Savings")} ${muted("(estimated)")}` : "Savings (estimated)",
    `${bullet}${label("cache savings")}${rich ? style(caps, "success", `~${formatUsd(savings.estimatedCacheSavingsUsd)}`) : `~${formatUsd(savings.estimatedCacheSavingsUsd)}`}  ${muted(cacheNote)}`,
    `${bullet}${label("offloading")}${offloadText}${offloadDetail ? `  ${muted(offloadDetail)}` : ""}`,
    `${bullet}${label("branches")}${plural(branches.total, "closed branch", "closed branches")}  ${muted(branchDetail)}`,
  ];
}

function renderModels(report: AnalyticsReport, caps: TermCaps, rich: boolean): string[] {
  if (report.byModel.length === 0) return [];
  const muted = (text: string): string => style(caps, "muted", text);
  const names = report.byModel.map((m) => sanitizeLine(`${m.provider}/${m.modelId}`));
  const nameWidth = Math.min(38, Math.max(12, ...names.map(displayWidth)));
  const maxReqs = Math.max(1, ...report.byModel.map((m) => m.requests));
  const sep = rich ? "  " : "  ";
  const rows = report.byModel.map((model, index) => {
    const rawName = truncateWidth(names[index]!, nameWidth, rich ? "…" : "...");
    const pad = " ".repeat(Math.max(0, nameWidth - displayWidth(rawName)));
    const bar = ratioBar(caps, rich, model.requests / maxReqs, BAR_WIDTH, "frost");
    const hitPct =
      model.inputTokens === 0 ? "n/a" : `${(model.cacheHitRate * 100).toFixed(0)}%`;
    return [
      `  ${rich ? style(caps, "bold", rawName) : rawName}${pad}`,
      `${bar} ${String(model.requests).padStart(4)} req`,
      `hit ${hitPct.padStart(4)}`,
      muted(`out ${shortCount(model.outputTokens).padStart(5)}`),
      formatUsd(model.costUsd),
    ].join(sep);
  });
  return [rich ? style(caps, "bold", "By Model") : "By Model", ...rows];
}

function renderTools(report: AnalyticsReport, caps: TermCaps, rich: boolean): string[] {
  if (report.topTools.length === 0) return [];
  const names = report.topTools.map((t) => sanitizeLine(t.name));
  const nameWidth = Math.min(24, Math.max(8, ...names.map(displayWidth)));
  const maxCalls = Math.max(1, ...report.topTools.map((t) => t.calls));
  const rows = report.topTools.map((tool, index) => {
    const rawName = truncateWidth(names[index]!, nameWidth, rich ? "…" : "...");
    const pad = " ".repeat(Math.max(0, nameWidth - displayWidth(rawName)));
    const bar = ratioBar(caps, rich, tool.calls / maxCalls, BAR_WIDTH, "bough");
    const errText =
      tool.errors > 0
        ? rich
          ? style(caps, "error", `${plural(tool.errors, "error")}`)
          : plural(tool.errors, "error")
        : rich
          ? style(caps, "muted", "0 errors")
          : "0 errors";
    return `  ${rawName}${pad}  ${bar} ${String(tool.calls).padStart(4)} calls  ${errText}`;
  });
  return [rich ? style(caps, "bold", "Top Tools") : "Top Tools", ...rows];
}

function renderDays(report: AnalyticsReport, caps: TermCaps, rich: boolean): string[] {
  if (report.byDay.length === 0) return [];
  const muted = (text: string): string => style(caps, "muted", text);
  const maxCost = Math.max(0, ...report.byDay.map((d) => d.costUsd));
  const maxReqs = Math.max(1, ...report.byDay.map((d) => d.requests));
  const rows = report.byDay.map((day) => {
    const ratio = maxCost > 0 ? day.costUsd / maxCost : day.requests / maxReqs;
    const bar = ratioBar(caps, rich, ratio, DAY_BAR_WIDTH, "ember");
    return `  ${day.date}  ${bar}  ${String(day.sessions).padStart(2)} sess  ${muted(`${String(day.requests).padStart(4)} req`)}  ${formatUsd(day.costUsd)}`;
  });
  return [rich ? style(caps, "bold", "Recent Days (UTC)") : "Recent Days (UTC)", ...rows];
}

export function renderAnalytics(report: AnalyticsReport, caps: TermCaps): string {
  const rich = isRich(caps);
  const width = Number.isFinite(layoutWidth(caps)) ? Math.max(20, caps.columns - 1) : Number.POSITIVE_INFINITY;
  const muted = (text: string): string => style(caps, "muted", text);
  const scopeText = formatScope(report);
  const header = rich
    ? `${style(caps, "ember", "◉")} ${style(caps, "bold", "Analytics")} ${muted(`· ${scopeText}`)}`
    : `Analytics (${scopeText})`;

  if (report.totals.sessionsCount === 0) {
    const hint =
      report.scope === "project"
        ? " No sessions found for this project (try --all for all projects)."
        : " No matching sessions found.";
    return [header, hint.trim()].map((line) => truncateWidth(line, width)).join("\n");
  }

  const sections = [
    renderOverview(report, caps, rich),
    renderSavings(report, caps, rich),
    renderModels(report, caps, rich),
    renderTools(report, caps, rich),
    renderDays(report, caps, rich),
  ].filter((section) => section.length > 0);

  return [header, ...sections.flatMap((section) => ["", ...section])]
    .map((line) => truncateWidth(line, width, rich ? "…" : "..."))
    .join("\n");
}
