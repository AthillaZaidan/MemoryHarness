import type { AgentStatus } from "../../core/types.js";
import { style, type StyleName, type TermCaps } from "./caps.js";
import { formatDuration } from "./cards.js";
import { breathe, glow, renderSap } from "./motion.js";
import { friendlyModel } from "./trunk.js";
import { displayWidth, sanitizeLine, truncateWidth } from "./width.js";

const MAX_STRIP_ROWS = 3;
const MAX_WIDTH = 100;
const MODEL_WIDTH = 14;

const MARKS: Readonly<Record<Exclude<AgentStatus, "running">, { text: string; color: StyleName }>> = {
  queued: { text: "◌", color: "muted" },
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

export function describeSeconds({ startedAt, endedAt }: HelperView, now: number): string {
  const seconds = Math.max(0, Math.floor(((endedAt ?? now) - startedAt) / 1_000));
  return seconds < 60 ? `${seconds}s` : formatDuration(seconds * 1_000);
}

export function describeAgentTime(agent: HelperView, now: number): string {
  return agent.status === "queued" ? "queued" : describeSeconds(agent, now);
}

export function spread(left: string, right: string, width: number): string {
  const head = truncateWidth(left, Math.max(1, width - displayWidth(right) - 2), "…");
  const gap = " ".repeat(Math.max(1, width - displayWidth(head) - displayWidth(right)));
  return truncateWidth(`${head}${gap}${right}`, width, "…");
}

export function renderAgentStrip(
  agents: readonly HelperView[],
  caps: TermCaps,
  { now, frame, hint, queued = 0 }: { now: number; frame: number; hint: string; queued?: number },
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
  const rest = [...(hidden > 0 ? [`and ${hidden} more`] : []), ...(queued > 0 ? [`${queued} queued`] : [])].join(", ");
  return [...rows, ...(rest ? [muted(`     ${rest}`)] : [])].map((row) => `${row}\x1b[K`);
}

export function renderTabBar(
  { people, selected, now, frame }: {
    people: readonly HelperView[];
    selected: string;
    now: number;
    frame: number;
  },
  caps: TermCaps,
): [string, string] {
  const width = caps.columns - 1;
  const tabs = people.map((person, index) => {
    const mark =
      person.status === "running"
        ? glow(caps, index === 0 ? "ember" : "bough", 0.3 + 0.7 * breathe(frame), "●")
        : index === 0
          ? style(caps, "muted", "●")
          : style(caps, MARKS[person.status].color, MARKS[person.status].text);
    const isSelected = person.id === selected;
    const name = style(caps, isSelected ? "bold" : "muted", `${person.id} ${friendlyModel(person.modelId)}`);
    const time = index === 0 ? "" : ` ${style(caps, "muted", describeAgentTime(person, now))}`;
    return { id: person.id, text: `${mark} ${name}${time}` };
  });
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
  return [truncateWidth(bar, width, "…"), truncateWidth(rule, width, "")];
}
