import { isUnreadableCall } from "../../core/tool-arguments.js";
import type { BranchExit, LaneEvent, ToolCall, ToolResult } from "../../core/types.js";
import { layoutWidth, style, type StyleName, type TermCaps } from "./caps.js";
import { expandTabs, sanitizeLine, sanitizeText, truncateWidth } from "./width.js";

export const SUCCESS_PREVIEW_LINES = 5;
export const ERROR_TAIL_LINES = 12;

export interface CardOptions {
  caps: TermCaps;
}

export interface ToolResultCard {
  toolResult: ToolResult;
  toolCall?: ToolCall;
  durationMs?: number;
  exitCode?: number;
}

export type BranchEvent = Extract<LaneEvent, { type: "branch_event" }>;

const PRIMARY_ARGUMENTS = [
  "command",
  "description",
  "message",
  "path",
  "pattern",
  "ref",
  "goal",
  "reason",
  "url",
  "query",
] as const;

const EXIT_WORDS: Readonly<Record<BranchExit, string>> = {
  fold: "folded",
  inline: "inlined",
  discard: "discarded",
  auto_folded: "auto-folded",
};

export function ellipsisFor(caps: TermCaps): string {
  return caps.unicode ? "…" : "...";
}

export function separatorFor(caps: TermCaps): string {
  return caps.unicode ? " · " : " | ";
}

export function formatDuration(durationMs: number): string {
  const ms = Math.max(0, durationMs);
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 59_950) return `${(ms / 1_000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1_000);
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

function firstQuestion({ questions }: ToolCall["args"]): string | undefined {
  const first = Array.isArray(questions) ? (questions[0] as { question?: unknown }) : undefined;
  return typeof first?.question === "string" ? sanitizeLine(first.question) : undefined;
}

export function describeToolCall({ name, args }: ToolCall): string {
  if (isUnreadableCall(args)) return "unreadable arguments";
  const question = firstQuestion(args);
  if (question) return question;
  if (name === "session") {
    return sanitizeLine([args["action"], args["argument"]].filter((part) => typeof part === "string").join(" "));
  }
  if (name === "agent" && typeof args["description"] === "string" && typeof args["lane"] === "string") {
    return sanitizeLine(`${args["description"]} (${args["lane"]})`);
  }
  const primary = PRIMARY_ARGUMENTS.map((name) => args[name]).find(
    (value) => typeof value === "string" && value.trim() !== "",
  );
  if (primary !== undefined) return sanitizeLine(primary as string);
  return Object.keys(args).length === 0 ? "" : sanitizeLine(JSON.stringify(args));
}

function fit(caps: TermCaps, text: string, reserved = 0): string {
  return truncateWidth(text, Math.max(1, layoutWidth(caps) - reserved), ellipsisFor(caps));
}

export function renderToolStart(toolCall: ToolCall, { caps }: CardOptions): string {
  const symbol = style(caps, "accent", caps.unicode ? "●" : "*");
  const name = style(caps, "bold", sanitizeLine(toolCall.name));
  const detail = describeToolCall(toolCall);
  return fit(caps, [`${symbol} running ${name}`, detail].filter(Boolean).join(" "));
}

function splitContent(content: string): string[] {
  const text = expandTabs(sanitizeText(content)).trimEnd();
  return text ? text.split("\n") : [];
}

function countLabel(count: number, qualifier: string): string {
  return `${count} ${qualifier} line${count === 1 ? "" : "s"}`;
}

function renderPreview(caps: TermCaps, { content, isError, lines }: ToolResult): string[] {
  const all = splitContent(content);
  const shown = isError ? all.slice(-ERROR_TAIL_LINES) : all.slice(0, SUCCESS_PREVIEW_LINES);
  const hidden = Math.max(all.length, lines ?? 0) - shown.length;
  const gutter = `  ${style(caps, isError ? "error" : "muted", caps.unicode ? "│" : "|")} `;
  const body = shown.map((line) => `${gutter}${fit(caps, line, 4)}`);
  if (hidden <= 0) return body;
  const label = countLabel(hidden, isError ? "earlier" : "more");
  const notice = `${gutter}${style(caps, "muted", `${ellipsisFor(caps)} ${label}`)}`;
  return isError ? [notice, ...body] : [...body, notice];
}

export function renderToolResult(card: ToolResultCard, { caps }: CardOptions): string {
  const { toolResult, toolCall, durationMs } = card;
  const { isError, artifactRefs = [] } = toolResult;
  const exitCode = card.exitCode ?? toolResult.exitCode;
  const symbols = caps.unicode ? { ok: "✓", failed: "✗" } : { ok: "+", failed: "x" };
  const status = isError ? `${symbols.failed} failed` : `${symbols.ok} ok`;
  const badges = [
    ...(durationMs === undefined ? [] : [style(caps, "muted", formatDuration(durationMs))]),
    ...(exitCode === undefined
      ? []
      : [style(caps, exitCode === 0 ? "muted" : "error", `exit ${exitCode}`)]),
    ...artifactRefs.map((ref) => style(caps, "accent", `[${sanitizeLine(ref)}]`)),
  ];
  const head = [
    style(caps, isError ? "error" : "success", status),
    ...(toolCall ? [style(caps, "bold", sanitizeLine(toolCall.name))] : []),
  ].join(" ");
  return [
    fit(caps, [head, ...badges].join(separatorFor(caps))),
    ...renderPreview(caps, toolResult),
  ].join("\n");
}

function describeBranchEvent({ action, exit }: BranchEvent): {
  symbols: readonly [string, string];
  word: string;
  color: StyleName;
} {
  if (action === "open") return { symbols: ["┌", "+"], word: "opened", color: "accent" };
  if (action === "pause") return { symbols: ["‖", "="], word: "paused", color: "warning" };
  return {
    symbols: ["└", "-"],
    word: exit ? EXIT_WORDS[exit] : "closed",
    color: exit === "discard" ? "warning" : "success",
  };
}

export function renderBranchEvent(
  event: BranchEvent,
  { caps, goal }: CardOptions & { goal?: string },
): string {
  const { symbols, word, color } = describeBranchEvent(event);
  const { branchId, renderedRef } = event;
  const details = [
    ...(goal ? [sanitizeLine(goal)] : []),
    ...(renderedRef ? [style(caps, "accent", `[${sanitizeLine(renderedRef)}]`)] : []),
  ];
  const head = style(
    caps,
    color,
    `${symbols[caps.unicode ? 0 : 1]} branch ${sanitizeLine(branchId)} ${word}`,
  );
  return fit(caps, [head, ...details].join(separatorFor(caps)));
}
