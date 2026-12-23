import type { AgentStatus } from "../../core/types.js";
import { style, type StyleName, type TermCaps } from "./caps.js";
import { formatDuration } from "./cards.js";
import { breathe, glow, renderSap } from "./motion.js";
import { friendlyModel } from "./trunk.js";
import { displayWidth, sanitizeLine, truncateWidth } from "./width.js";

const MAX_STRIP_ROWS = 3;
const MAX_WIDTH = 100;
const MODEL_WIDTH = 14;
const CHROME_ROWS = 7;

const MARKS: Readonly<Record<Exclude<AgentStatus, "running">, { text: string; color: StyleName }>> = {
  done: { text: "✓", color: "success" },
  failed: { text: "✗", color: "error" },
  stopped: { text: "■", color: "muted" },
};

export interface HelperView {
  id: string;
  modelId: string;
  status: AgentStatus;
  description: string;
  activity: string;
  startedAt: number;
  endedAt?: number;
  requests: number;
}

export interface AgentTabsView {
  agents: readonly HelperView[];
  selected: string;
  transcript: readonly string[];
  scroll: number;
  draft: string;
  now: number;
  frame: number;
}

function describeSeconds({ startedAt, endedAt }: HelperView, now: number): string {
  const seconds = Math.max(0, Math.floor(((endedAt ?? now) - startedAt) / 1_000));
  return seconds < 60 ? `${seconds}s` : formatDuration(seconds * 1_000);
}

function spread(left: string, right: string, width: number): string {
  const head = truncateWidth(left, Math.max(1, width - displayWidth(right) - 2), "…");
  return `${head}${" ".repeat(Math.max(1, width - displayWidth(head) - displayWidth(right)))}${right}`;
}

export function renderAgentStrip(
  agents: readonly HelperView[],
  caps: TermCaps,
  { now, frame, hint }: { now: number; frame: number; hint: string },
): string[] {
  const muted = (text: string): string => style(caps, "muted", text);
  const shown = agents.length > MAX_STRIP_ROWS ? agents.slice(0, MAX_STRIP_ROWS - 1) : agents;
  const width = Math.min(MAX_WIDTH, caps.columns - 1);
  const rows = shown.map((agent, index) => {
    const model = truncateWidth(friendlyModel(agent.modelId), MODEL_WIDTH, "…");
    const doing = sanitizeLine(agent.activity || agent.description);
    const left = `${renderSap(caps, "bough", frame + index * 5, 4)} ${style(caps, "bough", agent.id)} ${style(caps, "bold", model)}  ${muted(doing)}`;
    const meta = [describeSeconds(agent, now), ...(index === 0 ? [hint] : [])].join("  ");
    return spread(left, muted(meta), width);
  });
  const hidden = agents.length - shown.length;
  return [...rows, ...(hidden > 0 ? [muted(`     and ${hidden} more`)] : [])].map((row) => `${row}\x1b[K`);
}

export function transcriptRows(caps: Pick<TermCaps, "rows">): number {
  return Math.max(1, caps.rows - CHROME_ROWS);
}

function renderTabs({ agents, selected, now, frame }: AgentTabsView, caps: TermCaps): [string, string] {
  const width = caps.columns - 1;
  const tabs = [
    { id: "", text: style(caps, "muted", "main") },
    ...agents.map((agent) => {
      const mark =
        agent.status === "running"
          ? glow(caps, "bough", 0.3 + 0.7 * breathe(frame), "●")
          : style(caps, MARKS[agent.status].color, MARKS[agent.status].text);
      const isSelected = agent.id === selected;
      const name = style(caps, isSelected ? "bold" : "muted", `${agent.id} ${friendlyModel(agent.modelId)}`);
      return { id: agent.id, text: `${mark} ${name} ${style(caps, "muted", describeSeconds(agent, now))}` };
    }),
  ];
  const widths = tabs.map(({ text }) => displayWidth(text) + 3);
  const at = Math.max(0, tabs.findIndex(({ id }) => id === selected));
  let first = 0;
  const span = (from: number): number =>
    widths.slice(from, at + 1).reduce((total, cells) => total + cells, 0);
  while (first < at && span(first) + 4 > width) first += 1;
  const before = widths.slice(first, at).reduce((total, cells) => total + cells, 0) + (first > 0 ? 2 : 0) + 1;
  const bar = `${first > 0 ? style(caps, "muted", "‹ ") : ""} ${tabs.slice(first).map(({ text }) => text).join("   ")}`;
  const lit = Math.min(widths[at]! - 3, width - before);
  const rule = [
    style(caps, "muted", "─".repeat(before)),
    style(caps, "ember", "━".repeat(Math.max(0, lit))),
    style(caps, "muted", "─".repeat(Math.max(0, width - before - lit))),
  ].join("");
  return [truncateWidth(bar, width, "…"), rule];
}

export function renderAgentTabs(view: AgentTabsView, caps: TermCaps): string[] {
  const { agents, selected, transcript, draft, frame } = view;
  const width = caps.columns - 1;
  const muted = (text: string): string => style(caps, "muted", text);
  const agent = agents.find(({ id }) => id === selected)!;
  const rows = transcriptRows(caps);
  const end = Math.max(Math.min(rows, transcript.length), transcript.length - view.scroll);
  const body = transcript.slice(Math.max(0, end - rows), end);
  const hidden = transcript.length - end;
  const requests = `${agent.requests} request${agent.requests === 1 ? "" : "s"}`;
  const keys = [
    "←→ switch",
    "↑↓ scroll",
    ...(agent.status === "running" ? ["ctrl-x stop"] : []),
    "esc back to main",
  ];
  const cursor = glow(caps, "ember", 0.3 + 0.7 * breathe(frame), "▏");
  const typed = draft
    ? `${truncateWidth(sanitizeLine([...draft].slice(-(width - 4)).join("")), width - 4, "…")}${cursor}`
    : `${cursor}${muted(`message ${agent.id}`)}`;
  return [
    ...renderTabs(view, caps),
    spread(sanitizeLine(agent.description), muted(requests), width),
    "",
    ...body,
    ...Array.from({ length: rows - body.length }, () => ""),
    hidden > 0 ? muted(`↓ ${hidden} newer line${hidden === 1 ? "" : "s"}`) : "",
    `${style(caps, "ember", "❯")} ${typed}`,
    muted(truncateWidth(keys.join("   "), width, "…")),
  ].slice(0, caps.rows);
}
