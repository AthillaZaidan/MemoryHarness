import type { PermissionDecision } from "../core/types.js";
import type { InputController } from "./input.js";
import { menuLabelWidth, renderMenuRow } from "./menu.js";
import type { PermissionCard } from "./permission-prompt.js";
import type { SuggestionSet, Suggest } from "./suggest.js";
import {
  type AgentWindowPicture,
  countShownAgents,
  type Person,
  renderAgentWindow,
  toTimeline,
} from "./ui/agent-window.js";
import { type TermCaps } from "./ui/caps.js";
import { Draft } from "./ui/draft.js";
import { FRAME_MS, HIDE_CURSOR, SHOW_CURSOR } from "./ui/motion.js";
import {
  frameTime,
  moveTime,
  orderPeople,
  pickShown,
  type TimeFrame,
  type TimelinePerson,
  type TimeMove,
  type TimeView,
} from "./ui/timeline.js";

const ENTER_SCREEN = "\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[2J";
const LEAVE_SCREEN = "\x1b[?1006l\x1b[?1000l\x1b[?1049l";
const STILL_FRAME_MS = 500;
const WHEEL_LINES = 3;
const ZOOM_SPEED = 0.22;
const MAX_SUGGESTIONS = 6;
const CARD_QUIET_MS = 400;
const KEYS =
  /\x1b\[200~[^]*?\x1b\[201~|\x1b\[<\d+;\d+;\d+[Mm]|\x1b\[[0-9;]*[A-Za-z~]|\x1bO[A-Z]|\x1b[\r\nbfs\x7f]|\x1b|[^]/gu;
const UNFINISHED = /\x1b\[[<0-9;]*$/;
const PASTE = /^\x1b\[200~([^]*)\x1b\[201~$/;
const MOUSE = /^\x1b\[<(\d+);\d+;(\d+)M$/;
const LEAVE_KEYS: ReadonlySet<string> = new Set(["\x04", "\x14"]);
const BOARD_KEY = "\x1bs";
const UP_KEYS: ReadonlySet<string> = new Set(["\x1b[A", "\x1bOA", "\x10"]);
const DOWN_KEYS: ReadonlySet<string> = new Set(["\x1b[B", "\x1bOB", "\x0e"]);
const LEFT_KEYS: ReadonlySet<string> = new Set(["\x1b[D", "\x1bOD"]);
const RIGHT_KEYS: ReadonlySet<string> = new Set(["\x1b[C", "\x1bOC"]);
const STOP_KEY = "\x18";
const BACKGROUND_KEY = "\x02";
const TIME_KEYS: Readonly<Record<string, TimeMove>> = {
  "\x1b[1;2D": "earlier",
  "\x1b[1;2C": "later",
  "\x1b[1;2A": "closer",
  "\x1b[1;2B": "wider",
};
const TIME_WHEEL: Readonly<Record<string, TimeMove>> = { 66: "earlier", 67: "later", 68: "earlier", 69: "later" };

export interface WindowState {
  selected: string;
  scroll: number;
  drafts: Map<string, Draft>;
  top?: number;
  time?: TimeView;
}

interface PendingCard {
  agentId: string;
  card: PermissionCard;
  shownAt: number | undefined;
  settle(decision: PermissionDecision | undefined): void;
}

export class PermissionDesk {
  private readonly pending: PendingCard[] = [];
  private isClosed = false;

  get current(): PendingCard | undefined {
    return this.pending[0];
  }

  get waiting(): number {
    return Math.max(0, this.pending.length - 1);
  }

  isAsking(agentId: string): boolean {
    return this.pending.some((card) => card.agentId === agentId);
  }

  ask(agentId: string, card: PermissionCard, signal?: AbortSignal): Promise<PermissionDecision | undefined> {
    if (this.isClosed) return Promise.resolve(undefined);
    if (signal?.aborted) return Promise.resolve("deny");
    return new Promise((resolve) => {
      const onAbort = (): void => entry.settle("deny");
      const entry: PendingCard = {
        agentId,
        card,
        shownAt: undefined,
        settle: (decision) => {
          signal?.removeEventListener("abort", onAbort);
          const index = this.pending.indexOf(entry);
          if (index !== -1) this.pending.splice(index, 1);
          resolve(decision);
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.push(entry);
    });
  }

  close(): void {
    this.isClosed = true;
    for (const card of [...this.pending]) card.settle(undefined);
  }
}

export interface AgentWindowOptions {
  input: Pick<InputController, "streamKeys">;
  write: (text: string) => void;
  caps: TermCaps;
  signal: AbortSignal;
  state: WindowState;
  desk: PermissionDesk;
  listPeople: () => readonly Person[];
  transcriptOf: (id: string, frame: number) => readonly string[];
  queued: () => readonly string[];
  status: () => { mode?: string; costUsd?: number };
  suggest?: Suggest;
  send: (id: string, text: string) => void;
  stop: (id: string) => void;
  background: (id: string) => void;
  canOpenBoard?: () => boolean;
  onOpenBoard?: () => void;
  now?: () => number;
}

function renderSuggestions(found: SuggestionSet, chosen: number, caps: TermCaps): string[] {
  const top = Math.max(0, Math.min(chosen - MAX_SUGGESTIONS + 1, found.items.length - MAX_SUGGESTIONS));
  const visible = found.items.slice(top, top + MAX_SUGGESTIONS);
  const labelWidth = menuLabelWidth(visible.map(({ value }) => ({ label: value })));
  return visible.map(({ value, detail }, index) =>
    renderMenuRow({ label: value, detail }, { caps, isSelected: top + index === chosen, labelWidth }),
  );
}

export async function showAgentWindow(options: AgentWindowOptions): Promise<"board" | undefined> {
  const { input, write, caps, signal, state, desk, listPeople, transcriptOf, suggest, now = Date.now } = options;
  let frame = 0;
  let painted: string[] = [];
  let size = "";
  let page = 1;
  let targets: ReadonlyMap<number, string> = new Map();
  let timelineRows: AgentWindowPicture["timelineRows"];
  let time: TimeFrame | undefined;
  let found: SuggestionSet | undefined;
  let chosen = 0;
  let lastKeyAt = 0;
  let asked: PendingCard | undefined;
  let unfinished = "";
  let exitTarget: "board" | undefined;

  const draftOf = (id: string): Draft => {
    const draft = state.drafts.get(id) ?? new Draft();
    state.drafts.set(id, draft);
    return draft;
  };
  const isCardReady = (): boolean => {
    const card = desk.current;
    if (!card) return false;
    const quietSince = Math.max(card.shownAt ?? Number.POSITIVE_INFINITY, lastKeyAt);
    return Date.now() - quietSince >= CARD_QUIET_MS;
  };
  const lookAtPeople = (people: readonly Person[]): { everyone: TimelinePerson[]; shown: TimelinePerson[] } => {
    const everyone = people.map((person, index) => toTimeline(person, now(), index === 0));
    return { everyone, shown: pickShown(everyone, state.selected, countShownAgents(caps), state.top) };
  };
  const zoom = (people: readonly Person[]): TimeFrame => {
    const { everyone, shown } = lookAtPeople(people);
    const target = frameTime(everyone, shown, state.time, now());
    if (!time || !caps.motion) return target;
    const isClose = Math.abs(target.span - time.span) < target.span / 200 && Math.abs(target.from - time.from) < target.span / 200;
    if (isClose) return target;
    const ease = (from: number, to: number): number => from + (to - from) * ZOOM_SPEED;
    return { ...target, from: ease(time.from, target.from), span: ease(time.span, target.span) };
  };
  const moveThroughTime = (move: TimeMove): void => {
    const { everyone, shown } = lookAtPeople(listPeople());
    state.time = moveTime(everyone, shown, state.time, now(), move);
  };
  const scrollPeople = (step: 1 | -1): void => {
    const { everyone, shown } = lookAtPeople(listPeople());
    const top = shown.length > 1 ? orderPeople(everyone).indexOf(shown[1]!.id) - 1 : 0;
    state.top = Math.max(0, Math.min(everyone.length - shown.length, top + step));
  };

  const draw = (): void => {
    const card = desk.current;
    if (card && card !== asked) {
      card.shownAt = Date.now();
      choose(card.agentId);
    }
    asked = card;
    const people = listPeople();
    if (!people.some(({ id }) => id === state.selected)) state.selected = people[0]!.id;
    const isCardShown = card !== undefined;
    time = zoom(people);
    const picture = renderAgentWindow(
      {
        ...options.status(),
        people,
        selected: state.selected,
        top: state.top,
        transcript: transcriptOf(state.selected, frame),
        scroll: state.scroll,
        draft: draftOf(state.selected),
        suggestions: found && !isCardShown ? renderSuggestions(found, chosen, caps) : [],
        queued: options.queued(),
        ...(card ? { card: { ...card.card, isReady: isCardReady(), waiting: desk.waiting } } : {}),
        now: now(),
        frame,
        time,
      },
      caps,
    );
    ({ page, targets, timelineRows } = picture);
    state.scroll = picture.scroll;
    const nextSize = `${caps.columns}x${caps.rows}`;
    const isResized = nextSize !== size;
    size = nextSize;
    const changes = picture.lines.flatMap((line, row) =>
      isResized || line !== painted[row] ? [`\x1b[${row + 1};1H${line}\x1b[K`] : [],
    );
    painted = picture.lines;
    if (changes.length > 0) {
      write(`\x1b[?2026h${isResized ? "\x1b[2J" : ""}${changes.join("")}\x1b[?2026l`);
    }
  };

  const select = (step: 1 | -1): void => {
    const ids = orderPeople(listPeople().map((person, index) => toTimeline(person, now(), index === 0)));
    const next = (ids.indexOf(state.selected) + step + ids.length) % ids.length;
    choose(ids[next]!);
  };
  const choose = (id: string): void => {
    state.selected = id;
    state.scroll = 0;
    state.top = undefined;
    found = undefined;
  };
  const refreshSuggestions = (): void => {
    const draft = draftOf(state.selected);
    found = draft.isAtEnd && !draft.isEmpty ? suggest?.(draft.text) : undefined;
    chosen = 0;
  };
  const complete = (): void => {
    const draft = draftOf(state.selected);
    const { value } = found!.items[chosen]!;
    for (const _ of found!.fragment) draft.erase(-1);
    draft.insert(value);
    if (found!.kind === "command") draft.insert(" ");
    if (value.endsWith("/")) refreshSuggestions();
    else found = undefined;
  };
  const submit = (): void => {
    const draft = draftOf(state.selected);
    const text = draft.text.trim();
    if (!text) return;
    draft.clear();
    state.scroll = 0;
    options.send(state.selected, text);
  };
  const steerSuggestions = (key: string): boolean => {
    if (!found) return false;
    const { length } = found.items;
    if (UP_KEYS.has(key) || key === "\x1b[Z") chosen = (chosen - 1 + length) % length;
    else if (DOWN_KEYS.has(key)) chosen = (chosen + 1) % length;
    else if (key === "\x1b") found = undefined;
    else if (key === "\t") complete();
    else if (key === "\r" || key === "\n") {
      const isExact = found.items[chosen]!.value === found.fragment;
      const isCommand = found.kind === "command";
      if (isExact) found = undefined;
      else complete();
      if (isExact || isCommand) submit();
    } else return false;
    return true;
  };
  const click = (key: string): boolean => {
    const [, button, row] = MOUSE.exec(key) ?? [];
    if (button === undefined) return key.startsWith("\x1b[<");
    const at = Number(row) - 1;
    const isOnTimeline = timelineRows !== undefined && at >= timelineRows.first && at <= timelineRows.last;
    const move = TIME_WHEEL[button];
    if (move) moveThroughTime(move);
    else if (isOnTimeline && (button === "64" || button === "65")) scrollPeople(button === "64" ? -1 : 1);
    else if (button === "64") state.scroll += WHEEL_LINES;
    else if (button === "65") state.scroll -= WHEEL_LINES;
    else if (button === "0") {
      const id = targets.get(at);
      if (id) choose(id);
    }
    return true;
  };

  const press = (key: string): boolean => {
    if (click(key)) return true;
    if (key === BOARD_KEY) {
      const allowed = options.canOpenBoard
        ? options.canOpenBoard()
        : options.onOpenBoard !== undefined;
      if (allowed) {
        exitTarget = "board";
        options.onOpenBoard?.();
        return false;
      }
      return true;
    }
    if (LEAVE_KEYS.has(key)) return false;
    const card = desk.current;
    if (card && isCardReady()) {
      const decision = key === "\x1b" || key === "\x03" ? "deny" : card.card.decide(key);
      if (decision) {
        card.settle(decision);
        return true;
      }
      if (key >= " " && !key.startsWith("\x1b")) return true;
    }
    const move = TIME_KEYS[key];
    if (move) {
      moveThroughTime(move);
      return true;
    }
    lastKeyAt = Date.now();
    if (steerSuggestions(key)) return true;
    const draft = draftOf(state.selected);
    if (key === "\x1b") return false;
    if (key === "\x03") {
      if (draft.isEmpty) return false;
      draft.clear();
      found = undefined;
    } else if (UP_KEYS.has(key) || key === "\x1b[Z") select(-1);
    else if (DOWN_KEYS.has(key) || key === "\t") select(1);
    else if (draft.isEmpty && LEFT_KEYS.has(key)) select(-1);
    else if (draft.isEmpty && RIGHT_KEYS.has(key)) select(1);
    else if (key === "\x1b[5~") state.scroll += page - 1;
    else if (key === "\x1b[6~") state.scroll -= page - 1;
    else if (key === "\x1b[H") {
      if (draft.isEmpty) state.scroll = Number.MAX_SAFE_INTEGER;
      else draft.moveTo(draft.lineStart);
    } else if (key === "\x1b[F") {
      if (draft.isEmpty) state.scroll = 0;
      else draft.moveTo(draft.lineEnd);
    } else if (key === STOP_KEY) options.stop(state.selected);
    else if (key === BACKGROUND_KEY) options.background(state.selected);
    else if (key === "\r" || key === "\n") submit();
    else {
      const pasted = PASTE.exec(key)?.[1];
      if (pasted !== undefined) draft.insert(pasted.replace(/\r\n?/g, "\n").replace(/\n$/, ""));
      else draft.press(key);
      refreshSuggestions();
    }
    return true;
  };

  write(`${ENTER_SCREEN}${HIDE_CURSOR}`);
  const timer = setInterval(
    () => {
      frame += 1;
      draw();
    },
    caps.motion ? FRAME_MS : STILL_FRAME_MS,
  );
  try {
    draw();
    await input.streamKeys(signal, (keys) => {
      const typed = unfinished + keys;
      unfinished = UNFINISHED.exec(typed)?.[0] ?? "";
      const whole = typed.slice(0, typed.length - unfinished.length);
      for (const [key] of whole.matchAll(KEYS)) if (!press(key)) return false;
      draw();
      return true;
    });
  } finally {
    clearInterval(timer);
    write(`${LEAVE_SCREEN}${SHOW_CURSOR}`);
  }
  return exitTarget;
}


