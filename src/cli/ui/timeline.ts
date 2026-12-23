import type { AgentStatus } from "../../core/types.js";
import type { FeedMark } from "./agent-feed.js";
import { style, type StyleName, type TermCaps } from "./caps.js";
import { formatDuration } from "./cards.js";
import { breathe, glow, type Hue, waveCells } from "./motion.js";
import { displayWidth, truncateWidth } from "./width.js";

const LABEL_WIDTH = 23;
const WIDE_LABEL_WIDTH = 42;
const WIDE_COLUMNS = 110;
const ID_WIDTH = 7;
const TIME_WIDTH = 8;
const MAX_CHART_WIDTH = 110;
const CLUSTER_GAP_MS = 60_000;
const LEAD = 0.06;
const FILL = 0.94;
const MIN_WAVE_CELLS = 4;
const MAX_TICKS = 5;
const TICK_STEPS = [5, 10, 20, 30, 60, 120, 300, 600, 900, 1_800, 3_600].map((seconds) => seconds * 1_000);
const SPANS = [30, 60, 90, 120, 180, 300, 450, 600, 900, 1_200, 1_800, 2_700, 3_600, 5_400, 7_200].map(
  (seconds) => seconds * 1_000,
);

const ZOOMS = [5_000, 10_000, 20_000, ...SPANS];
const PAN_SHARE = 0.25;

export const TIMELINE_MIN_COLUMNS = 72;

export interface Period {
  startedAt: number;
  endedAt?: number;
  isQueued?: boolean;
}

export interface TimelinePerson {
  id: string;
  ownerId?: string;
  name: string;
  about?: string;
  status: AgentStatus | "idle";
  periods: readonly Period[];
  marks: readonly FeedMark[];
  elapsed: string;
  isAsking?: boolean;
  hasNews?: boolean;
}

export interface TimeFrame {
  from: number;
  span: number;
  origin?: number;
}

export interface TimeView {
  span: number;
  end?: number;
  isZoomed: boolean;
}

export type TimeMove = "earlier" | "later" | "closer" | "wider";

export interface TimelineRow {
  text: string;
  id?: string;
}

type Look = StyleName | { hue: Hue; level: number };

interface Cell {
  text: string;
  look: Look;
}

const ENDS: Readonly<Record<string, Cell>> = {
  done: { text: "✓", look: "success" },
  failed: { text: "✗", look: "error" },
  stopped: { text: "■", look: "muted" },
};

export function fitTimeFrame(people: readonly TimelinePerson[], now: number): TimeFrame {
  const [main, ...agents] = people;
  const endOf = ({ endedAt }: Period): number => endedAt ?? now;
  const cluster = (periods: readonly Period[]): Period[] => {
    const kept: Period[] = [];
    let start = Number.POSITIVE_INFINITY;
    for (const period of periods.toSorted((left, right) => endOf(right) - endOf(left))) {
      if (kept.length > 0 && start - endOf(period) > CLUSTER_GAP_MS) break;
      kept.push(period);
      start = Math.min(start, period.startedAt);
    }
    return kept;
  };
  const own = main?.periods ?? [];
  const led = cluster(agents.flatMap(({ periods }) => periods));
  const shown = led.length > 0 ? led : cluster(own);
  if (shown.length === 0) return { from: now, span: SPANS[0]! };
  const first = Math.min(...shown.map(({ startedAt }) => startedAt));
  const last = Math.max(...shown.map(endOf), ...own.map(endOf));
  const needed = (last - first) / (FILL - LEAD);
  const span = SPANS.find((candidate) => candidate >= needed) ?? Math.ceil(needed / 3_600_000) * 3_600_000;
  return { from: first - span * LEAD, span };
}

function endOfTime(people: readonly TimelinePerson[], now: number): { first: number; last: number } {
  const periods = people.flatMap((person) => person.periods);
  return {
    first: Math.min(now, ...periods.map(({ startedAt }) => startedAt)),
    last: periods.length === 0 ? now : Math.max(...periods.map(({ endedAt }) => endedAt ?? now)),
  };
}

export function frameTime(
  people: readonly TimelinePerson[],
  shown: readonly TimelinePerson[],
  view: TimeView | undefined,
  now: number,
): TimeFrame {
  if (!view) return fitTimeFrame(shown, now);
  const { first, last } = endOfTime(people, now);
  return { from: (view.end ?? last) - view.span * FILL, span: view.span, origin: first };
}

export function moveTime(
  people: readonly TimelinePerson[],
  shown: readonly TimelinePerson[],
  view: TimeView | undefined,
  now: number,
  move: TimeMove,
): TimeView | undefined {
  const { first, last } = endOfTime(people, now);
  const fitted = fitTimeFrame(shown, now).span;
  const { span, end = last, isZoomed } = view ?? { span: fitted, isZoomed: false };
  if (move === "closer" || move === "wider") {
    const covered = span * (FILL - LEAD) >= last - first;
    const next =
      move === "closer"
        ? (ZOOMS.findLast((candidate) => candidate < span) ?? span)
        : covered
          ? span
          : (ZOOMS.find((candidate) => candidate > span) ?? span * 2);
    if (next === fitted && view?.end === undefined) return undefined;
    const kept = Math.max(end, first + next * (FILL - LEAD));
    return { span: next, end: kept < last ? kept : undefined, isZoomed: true };
  }
  const earliest = Math.min(last, first + span * (FILL - LEAD));
  const moved = Math.max(earliest, end + (move === "later" ? 1 : -1) * span * PAN_SHARE);
  if (moved < last) return { span, end: moved, isZoomed };
  return isZoomed && span !== fitted ? { span, isZoomed } : undefined;
}

function paint(caps: TermCaps, cells: readonly Cell[]): string {
  const same = (left: Look, right: Look): boolean =>
    typeof left === "string" || typeof right === "string"
      ? left === right
      : left.hue === right.hue && left.level === right.level;
  let output = "";
  for (let from = 0; from < cells.length; ) {
    const { look } = cells[from]!;
    let to = from + 1;
    while (to < cells.length && same(cells[to]!.look, look)) to += 1;
    const text = cells.slice(from, to).map((cell) => cell.text).join("");
    if (!text.trim()) output += text;
    else output += typeof look === "string" ? style(caps, look, text) : glow(caps, look.hue, look.level, text);
    from = to;
  }
  return output;
}

function pad(text: string, width: number): string {
  const shown = truncateWidth(text, width, "…");
  return `${shown}${" ".repeat(Math.max(0, width - displayWidth(shown)))}`;
}

function describeTick(ms: number): string {
  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;
  return seconds % 60 === 0 ? `${seconds / 60}m` : formatDuration(seconds * 1_000);
}

function sortByOwner(agents: readonly TimelinePerson[]): TimelinePerson[] {
  const ids = new Set(agents.map(({ id }) => id));
  const under = (owner: string): TimelinePerson[] =>
    agents.filter(({ ownerId }) => ownerId === owner).flatMap((agent) => [agent, ...under(agent.id)]);
  const roots = agents.filter(({ ownerId }) => !ownerId || !ids.has(ownerId));
  return roots.flatMap((agent) => [agent, ...under(agent.id)]);
}

export function orderPeople(people: readonly TimelinePerson[]): string[] {
  const [main, ...agents] = people;
  return [...(main ? [main.id] : []), ...sortByOwner(agents).map(({ id }) => id)];
}

export function pickShown(
  people: readonly TimelinePerson[],
  selected: string,
  maxAgents: number,
  top?: number,
): TimelinePerson[] {
  const [main, ...ids] = orderPeople(people);
  const chosen = ids.indexOf(selected);
  const last = Math.max(0, ids.length - maxAgents);
  const wanted = top ?? (chosen === -1 ? last : chosen - Math.floor(maxAgents / 2));
  const first = Math.max(0, Math.min(last, wanted));
  const byId = new Map(people.map((person) => [person.id, person]));
  return [main!, ...ids.slice(first, first + maxAgents)].map((id) => byId.get(id)!);
}

function drawBar(
  person: TimelinePerson,
  { width, x, now, frame, isMain, isSelected, reach }: {
    reach: number;
    width: number;
    x: (at: number) => number;
    now: number;
    frame: number;
    isMain: boolean;
    isSelected: boolean;
  },
): Cell[] {
  const cells: Cell[] = Array.from({ length: width }, () => ({ text: " ", look: "muted" as const }));
  const put = (at: number, text: string, look: Look): void => {
    if (at >= 0 && at < width) cells[at] = { text, look };
  };
  const { periods, marks, status } = person;
  const first = periods[0];
  const isRunning = status === "running";
  const isQueued = status === "queued";
  const isNowShown = x(now) < width;
  const quiet: Look = isMain ? "muted" : isSelected ? "bough" : "muted";
  const tip = Math.min(width - 1, Math.max(x(now), first && !isMain ? x(first.startedAt) + 2 : 1, reach));
  const lastEnd = isMain || isRunning || isQueued ? tip : x(periods.at(-1)?.endedAt ?? now);
  const start = isMain ? 0 : Math.max(0, first ? x(first.startedAt) : 0);
  for (let at = start; at <= lastEnd; at += 1) put(at, isMain ? "─" : "╌", "muted");
  for (const { startedAt, endedAt, isQueued: isWait } of periods) {
    if (isWait) continue;
    const to = endedAt === undefined ? tip : x(endedAt);
    for (let at = Math.max(0, x(startedAt)); at <= to; at += 1) {
      put(at, isMain ? "━" : "─", isMain ? "ember" : quiet);
    }
  }
  for (const mark of marks) {
    const from = x(mark.at);
    const isLive = isRunning && mark.until === undefined;
    const to = isLive ? tip : x(mark.until ?? mark.at);
    if (to < 0 || from >= width) continue;
    if (mark.kind === "thought") {
      const length = tip - Math.max(0, from) - 1;
      if (!isLive || length < MIN_WAVE_CELLS) continue;
      const wave = waveCells(frame, length, 1);
      for (const [index, { text, level }] of wave.entries()) {
        put(Math.max(0, from) + 1 + index, text, { hue: "ember", level });
      }
      continue;
    }
    for (let at = Math.max(0, from + 1); at < to; at += 1) put(at, "━", mark.color);
    if (mark.kind === "told") put(from, "◆", "ember");
    else if (from >= 0) put(from, "●", mark.color);
  }
  if (first && !isMain && x(first.startedAt) < 0) put(0, "‹", "muted");
  const isCut = isMain || isRunning || isQueued ? !isNowShown : lastEnd >= width;
  if (isCut) put(width - 1, "›", "muted");
  else if (isRunning) {
    if (person.isAsking) put(tip, "?", { hue: "ember", level: 0.4 + 0.6 * breathe(frame * 2) });
    else put(tip, "●", { hue: isMain ? "ember" : "bough", level: 0.3 + 0.7 * breathe(frame) });
  } else if (isQueued) put(tip, "◌", "muted");
  else if (isMain) put(tip, "●", "muted");
  else if (lastEnd >= 0) {
    const end = ENDS[status];
    if (end) put(Math.min(width - 1, Math.max(0, lastEnd + 1)), end.text, end.look);
  }
  return cells;
}

function listReturns({ periods, status }: TimelinePerson, x: (at: number) => number): number[] {
  return periods.flatMap(({ endedAt, isQueued }, index) => {
    if (endedAt === undefined || isQueued) return [];
    if (index < periods.length - 1) return [x(endedAt)];
    return status === "done" ? [Math.max(0, x(endedAt) + 1) + 1] : [];
  });
}

function connect(rows: Cell[][], from: number, to: number, column: number, look: Look): void {
  const top = rows[from]![column]!;
  if ("━─╌".includes(top.text)) {
    rows[from]![column] = { text: top.text === "━" ? "┯" : "┬", look: top.look === "muted" ? look : top.look };
  }
  for (let row = from + 1; row < to; row += 1) {
    const cell = rows[row]![column]!;
    if (cell.text === " ") rows[row]![column] = { text: "│", look };
    else if (cell.text === "╰") rows[row]![column] = { text: "├", look };
    else if (cell.text === "╯") rows[row]![column] = { text: "┤", look };
    else if ("━─╌".includes(cell.text)) rows[row]![column] = { text: "┼", look };
  }
}

export function renderTimeline(
  {
    people,
    selected,
    now,
    frame,
    time,
    maxAgents,
    top,
  }: {
    people: readonly TimelinePerson[];
    selected: string;
    now: number;
    frame: number;
    time: TimeFrame;
    maxAgents: number;
    top?: number;
  },
  caps: TermCaps,
): TimelineRow[] {
  const isWide = caps.columns >= WIDE_COLUMNS;
  const labelWidth = isWide ? WIDE_LABEL_WIDTH : LABEL_WIDTH;
  const width = Math.min(MAX_CHART_WIDTH, caps.columns - 1 - labelWidth - TIME_WIDTH);
  const x = (at: number): number => {
    const column = Math.floor(((at - time.from) / time.span) * width);
    return Math.max(-1, Math.min(width, column));
  };
  const shown = pickShown(people, selected, maxAgents, top);
  const ownerOf = ({ ownerId }: TimelinePerson): number => Math.max(0, shown.findIndex(({ id }) => id === ownerId));
  const returns = shown.flatMap((person, index) =>
    index === 0
      ? []
      : listReturns(person, x)
          .filter((column) => column > 0 && column < width)
          .map((column) => ({ index, column, owner: ownerOf(person) })),
  );
  const rows = shown.map((person, index) => {
    const reach = Math.max(-1, ...returns.filter(({ owner }) => owner === index).map(({ column }) => column));
    const isMain = index === 0;
    return drawBar(person, { width, x, now, frame, isMain, isSelected: person.id === selected, reach: isMain ? reach : -1 });
  });
  const links = shown.flatMap((person, index) => {
    const startedAt = person.periods[0]?.startedAt;
    if (index === 0 || startedAt === undefined || x(startedAt) < 0 || x(startedAt) >= width) return [];
    return [{ index, column: x(startedAt), owner: ownerOf(person) }];
  });
  const lookOf = (owner: number): Look => (owner === 0 ? "ember" : "bough");
  for (const { index, column, owner } of links) rows[index]![column] = { text: "╰", look: lookOf(owner) };
  for (const { index, column } of returns) {
    const isEnd = rows[index]![column]!.text === " ";
    rows[index]![column] = { text: isEnd ? "╯" : "┴", look: "success" };
  }
  for (const { index, column, owner } of returns) connect(rows, owner, index, column, "success");
  for (const { index, column, owner } of links) connect(rows, owner, index, column, lookOf(owner));

  const lines = shown.map((person, index): TimelineRow => {
    const isSelected = person.id === selected;
    const pointer = isSelected ? style(caps, "ember", "❯") : " ";
    const id = pad(person.id, ID_WIDTH);
    const tint: StyleName = index === 0 ? "ember" : person.status === "running" ? "bough" : "muted";
    const room = labelWidth - ID_WIDTH - 3;
    const name = truncateWidth(person.name, room, "…");
    const about = pad(isWide && person.about ? `  ${person.about}` : "", room - displayWidth(name));
    const label = `${pointer} ${style(caps, isSelected ? ["bold", tint] : tint, id)}${isSelected ? style(caps, "bold", name) : name}${style(caps, "muted", about)} `;
    const news = person.hasNews ? style(caps, "ember", "•") : " ";
    const elapsed = style(caps, "muted", person.elapsed.padStart(TIME_WIDTH - 2));
    return { id: person.id, text: `${label}${paint(caps, rows[index]!)}${news}${elapsed}` };
  });

  const step = TICK_STEPS.find((candidate) => candidate >= time.span / MAX_TICKS) ?? time.span / MAX_TICKS;
  const axis = Array.from({ length: width }, () => " ");
  const origin = time.origin ?? time.from + time.span * LEAD;
  const firstTick = Math.max(0, Math.ceil((time.from - origin) / step));
  for (let tick = firstTick; tick <= firstTick + MAX_TICKS; tick += 1) {
    const at = x(origin + tick * step);
    const text = describeTick(tick * step);
    if (at < 0 || at + text.length > width) continue;
    axis.splice(at, text.length, ...text);
  }
  const above = shown.length > 1 ? orderPeople(people).indexOf(shown[1]!.id) - 1 : 0;
  const below = people.length - shown.length - above;
  const hidden = [...(above > 0 ? [`↑ ${above}`] : []), ...(below > 0 ? [`↓ ${below}`] : [])];
  const more = pad(hidden.length > 0 ? `  ${hidden.join("  ")} more` : "", labelWidth);
  return [...lines, { text: style(caps, "muted", `${more}${axis.join("")}`.trimEnd()) }];
}
