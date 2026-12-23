import type { Warmth } from "../../core/types.js";
import { describeAgentTime, type HelperView, renderTabBar, spread } from "./agent-tabs.js";
import { style, type TermCaps } from "./caps.js";
import type { Draft } from "./draft.js";
import { formatCost } from "./footer.js";
import type { FeedMark } from "./agent-feed.js";
import { breathe, glow } from "./motion.js";
import { type Period, renderTimeline, type TimeFrame, TIMELINE_MIN_COLUMNS, type TimelinePerson } from "./timeline.js";
import { describeWarmth, friendlyModel, heatStyle, renderMeter } from "./trunk.js";
import { displayWidth, sanitizeLine, truncateWidth } from "./width.js";

const TIMELINE_MIN_ROWS = 18;
const MAX_AGENT_ROWS = 8;
const MAX_DRAFT_ROWS = 4;
const MAX_QUEUED_ROWS = 2;
const MIN_BODY_ROWS = 4;
const FIXED_ROWS = 6;
const SPACIOUS_ROWS = 30;

export interface Person extends HelperView {
  ownerId?: string;
  periods: readonly Period[];
  marks: readonly FeedMark[];
  isAsking?: boolean;
  hasNews?: boolean;
  contextTokens?: number;
  contextBudgetTokens?: number;
  warmth?: Warmth;
  warmRemainingMs?: number;
  costUsd?: number;
  laneKind?: "api" | "cli";
}

export interface WindowCard {
  lines: readonly string[];
  question: string;
  isReady: boolean;
  waiting: number;
}

export interface AgentWindowView {
  people: readonly Person[];
  selected: string;
  top?: number;
  transcript: readonly string[];
  scroll: number;
  draft: Draft;
  suggestions: readonly string[];
  queued: readonly string[];
  card?: WindowCard;
  mode?: string;
  costUsd?: number;
  now: number;
  frame: number;
  time: TimeFrame;
}

export interface AgentWindowPicture {
  lines: string[];
  targets: ReadonlyMap<number, string>;
  scroll: number;
  page: number;
  timelineRows?: { first: number; last: number };
}

export function countShownAgents({ rows }: TermCaps): number {
  return Math.max(3, Math.min(MAX_AGENT_ROWS, Math.floor(rows / 5)));
}

function hasTimeline({ columns, rows }: TermCaps): boolean {
  return columns >= TIMELINE_MIN_COLUMNS && rows >= TIMELINE_MIN_ROWS;
}

export function toTimeline(person: Person, now: number, isMain: boolean): TimelinePerson {
  const { id, ownerId, modelId, status, periods, marks, isAsking, hasNews } = person;
  const isIdle = isMain && status !== "running";
  return {
    id,
    ownerId,
    name: friendlyModel(modelId),
    about: isMain ? "" : sanitizeLine(person.description),
    status,
    periods,
    marks,
    isAsking,
    hasNews,
    elapsed: isIdle ? "" : describeAgentTime(person, now),
  };
}

export function fitsCard(lines: readonly string[], caps: TermCaps): boolean {
  return lines.length <= caps.rows - FIXED_ROWS - MIN_BODY_ROWS - 4;
}

function renderSummary({ people, mode, costUsd }: AgentWindowView, caps: TermCaps): string {
  const muted = (text: string): string => style(caps, "muted", text);
  const agents = people.slice(1);
  const count = (wanted: (person: Person) => boolean): number => agents.filter(wanted).length;
  const working = count(({ status }) => status === "running");
  const queued = count(({ status }) => status === "queued");
  const asking = people.filter(({ isAsking }) => isAsking).length;
  const parts = [
    style(caps, "bold", `${agents.length} agent${agents.length === 1 ? "" : "s"}`),
    ...(working > 0 ? [style(caps, "bough", `${working} working`)] : []),
    ...(queued > 0 ? [muted(`${queued} queued`)] : []),
    ...(asking > 0 ? [style(caps, "warning", `${asking} need${asking === 1 ? "s" : ""} you`)] : []),
  ];
  const laneKind = people.some((person) => person.laneKind === "cli") ? "cli" : "api";
  const right = [
    ...(mode ? [style(caps, "warning", mode)] : []),
    ...(costUsd === undefined ? [] : [muted(formatCost(costUsd, laneKind))]),
  ].join("  ");
  return spread(parts.join("  "), right, caps.columns - 1);
}

function renderTitle(person: Person, isMain: boolean, caps: TermCaps): string {
  const muted = (text: string): string => style(caps, "muted", text);
  const { id, modelId, description, contextTokens, contextBudgetTokens = 0, warmth, requests } = person;
  const heat = heatStyle(warmth);
  const warm = describeWarmth(person);
  const facts = [
    ...(!contextTokens ? [] : [renderMeter(caps, contextTokens, contextBudgetTokens, heat)]),
    ...(warm ? [style(caps, heat, warm)] : []),
    ...(person.costUsd === undefined ? [] : [muted(formatCost(person.costUsd, person.laneKind))]),
    ...(isMain ? [] : [muted(`${requests} request${requests === 1 ? "" : "s"}`)]),
  ];
  const name = `${style(caps, ["bold", isMain ? "ember" : "bough"], id)} ${style(caps, "bold", friendlyModel(modelId))}`;
  const room = caps.columns - 1 - displayWidth(name) - 14;
  while (facts.length > 0 && displayWidth(facts.join("  ")) > room) facts.pop();
  const about = isMain ? "this conversation" : sanitizeLine(description);
  return spread(`${name}  ${muted(about)}`, facts.join("  "), caps.columns - 1);
}

function describeKeys(person: Person, isMain: boolean, caps: TermCaps): string {
  const isRunning = person.status === "running";
  const keys = [
    "↑↓ agent",
    "pgup scroll",
    ...(hasTimeline(caps) ? ["shift ←→↑↓ time"] : []),
    ...(isRunning || person.status === "queued" ? ["ctrl-x stop"] : []),
    ...(isRunning ? ["ctrl-b background"] : []),
    ...(isMain ? ["/ commands"] : ["/borrow another"]),
    "esc close",
  ];
  while (keys.length > 2 && displayWidth(keys.join("   ")) > caps.columns - 1) keys.splice(-2, 1);
  return style(caps, "muted", truncateWidth(keys.join("   "), caps.columns - 1, "…"));
}

function renderFoot(view: AgentWindowView, person: Person, isMain: boolean, caps: TermCaps): string[] {
  const { card, draft, suggestions, queued, frame } = view;
  const width = caps.columns - 1;
  const muted = (text: string): string => style(caps, "muted", text);
  const layout = { width: width - 3, rows: MAX_DRAFT_ROWS, frame };
  if (card) {
    const pulse = card.isReady ? glow(caps, "ember", 0.3 + 0.7 * breathe(frame * 2), "❯") : " ";
    const question = card.question.replace(/\x1b\[[\d;]*m❯\x1b\[39m$|❯$/, "");
    const waiting = card.waiting > 0 ? muted(`${card.waiting} more waiting  `) : "";
    const kept = draft.isEmpty ? [] : [`${muted("❯")} ${draft.render(caps, { ...layout, rows: 1 })[0]}`];
    return [...kept, ...card.lines, `${question}${pulse}`, `${waiting}${muted("↑↓ agent   esc says no")}`].map((line) =>
      truncateWidth(line, width, "…"),
    );
  }
  const isBusy = person.status === "running";
  const invite = isMain
    ? isBusy
      ? "add to the running turn"
      : `message ${friendlyModel(person.modelId)}`
    : `message ${person.id}`;
  const cursor = glow(caps, "ember", 0.3 + 0.7 * breathe(frame), "▏");
  const typed = draft.isEmpty
    ? [`${cursor}${muted(invite)}`]
    : draft.render(caps, layout);
  const waiting = isMain ? queued.slice(-MAX_QUEUED_ROWS) : [];
  return [
    ...waiting.map((line) => truncateWidth(muted(`❯ ${sanitizeLine(line)}  (waits for this step)`), width, "…")),
    ...typed.map((line, index) =>
      truncateWidth(`${index === 0 ? style(caps, "ember", "❯") : " "} ${line}`, width, "…"),
    ),
    ...(suggestions.length > 0 ? suggestions : [describeKeys(person, isMain, caps)]),
  ];
}

export function renderAgentWindow(view: AgentWindowView, caps: TermCaps): AgentWindowPicture {
  const { people, selected, transcript, now, frame, time } = view;
  const width = caps.columns - 1;
  const at = Math.max(0, people.findIndex(({ id }) => id === selected));
  const person = people[at]!;
  const isMain = at === 0;
  const isWide = hasTimeline(caps);
  const targets = new Map<number, string>();
  const head = [renderSummary(view, caps)];
  let timelineRows: AgentWindowPicture["timelineRows"];
  if (isWide) {
    if (caps.rows >= SPACIOUS_ROWS) head.push("");
    const rows = renderTimeline(
      {
        people: people.map((one, index) => toTimeline(one, now, index === 0)),
        selected: person.id,
        now,
        frame,
        time,
        maxAgents: countShownAgents(caps),
        top: view.top,
      },
      caps,
    );
    timelineRows = { first: head.length, last: head.length + rows.length - 1 };
    for (const { id, text } of rows) {
      if (id) targets.set(head.length, id);
      head.push(text);
    }
    if (caps.rows >= SPACIOUS_ROWS) head.push("");
  } else head.push(...renderTabBar({ people, selected: person.id, now, frame }, caps));
  head.push(renderTitle(person, isMain, caps));
  if (isWide) head.push(style(caps, "muted", "─".repeat(width)));
  const foot = renderFoot(view, person, isMain, caps);
  const room = Math.max(1, caps.rows - head.length - foot.length - 1);
  const scroll = Math.max(0, Math.min(view.scroll, transcript.length - room));
  const end = transcript.length - scroll;
  const body = transcript.slice(Math.max(0, end - room), end);
  const below = scroll > 0 ? style(caps, "muted", `↓ ${scroll} newer line${scroll === 1 ? "" : "s"}`) : "";
  const lines = [
    ...head,
    ...body,
    ...Array.from({ length: room - body.length }, () => ""),
    below,
    ...foot,
  ];
  return { lines: lines.slice(0, caps.rows), targets, scroll, page: room, timelineRows };
}
