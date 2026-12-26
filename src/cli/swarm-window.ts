import type { PermissionDesk } from "./agent-window.js";
import type { InputController } from "./input.js";
import type { SwarmBoard } from "../runtime/swarm-board.js";
import { DEFAULT_SWARM_CHANNEL } from "../runtime/swarm-board.js";
import type { SwarmManager } from "../runtime/swarm.js";
import type { TermCaps } from "./ui/caps.js";
import { Draft } from "./ui/draft.js";
import { HIDE_CURSOR, SHOW_CURSOR } from "./ui/motion.js";
import { renderSwarmBoardScreen } from "./ui/swarm-board.js";

const ENTER_SCREEN = "\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[2J";
const LEAVE_SCREEN = "\x1b[?1006l\x1b[?1000l\x1b[?1049l";
const REFRESH_MS = 500;
const WHEEL_LINES = 3;
const KEYS =
  /\x1b\[200~[^]*?\x1b\[201~|\x1b\[<\d+;\d+;\d+[Mm]|\x1b\[[0-9;]*[A-Za-z~]|\x1bO[A-Z]|\x1b[\r\nbfs\x7f]|\x1b|[^]/gu;
const UNFINISHED = /\x1b\[[<0-9;]*$/;
const PASTE = /^\x1b\[200~([^]*)\x1b\[201~$/;
const MOUSE = /^\x1b\[<(\d+);\d+;(\d+)M$/;
const BOARD_EXIT_KEYS: ReadonlySet<string> = new Set(["\x1bs", "\x1b", "\x04"]);
const AGENTS_KEY = "\x14";
const UP_KEYS: ReadonlySet<string> = new Set(["\x1b[A", "\x1bOA", "\x10"]);
const DOWN_KEYS: ReadonlySet<string> = new Set(["\x1b[B", "\x1bOB", "\x0e"]);

export type SwarmBoardExit = "repl" | "agents";

export interface SwarmWindowState {
  activeChannel: string;
  scroll: number;
  draft: Draft;
}

export interface SwarmBoardWindowResult {
  switchTo: SwarmBoardExit;
}

export type SwarmBoardWindowManager = Pick<
  SwarmManager,
  "getBoardPicture" | "isActive" | "postMessage" | "status"
> & {
  board: Pick<SwarmBoard, "onPost">;
};

export interface SwarmWindowOptions {
  input: Pick<InputController, "streamKeys">;
  write: (text: string) => void;
  caps: TermCaps;
  signal: AbortSignal;
  state: SwarmWindowState;
  manager: SwarmBoardWindowManager;
  desk?: PermissionDesk;
  onPost?: (channel: string, text: string) => void;
}

export function createSwarmWindowState(activeChannel: string = DEFAULT_SWARM_CHANNEL): SwarmWindowState {
  return {
    activeChannel,
    scroll: 0,
    draft: new Draft(),
  };
}

function listCycleChannels(manager: SwarmBoardWindowManager): string[] {
  const seen = new Set<string>(["*"]);
  const out = ["*"];
  const channels = manager.status().channels;
  if (!channels.some((c) => c.name === DEFAULT_SWARM_CHANNEL)) {
    seen.add(DEFAULT_SWARM_CHANNEL);
    out.push(DEFAULT_SWARM_CHANNEL);
  }
  for (const ch of channels) {
    if (seen.has(ch.name)) continue;
    seen.add(ch.name);
    out.push(ch.name);
  }
  return out;
}

function clampScroll(scroll: number, maxScroll: number): number {
  if (!Number.isFinite(scroll)) return 0;
  return Math.max(0, Math.min(Math.floor(scroll), Math.max(0, maxScroll)));
}

export async function showSwarmBoardWindow(
  options: SwarmWindowOptions,
): Promise<SwarmBoardWindowResult> {
  const { input, write, caps, signal, state, manager, desk, onPost } = options;
  let painted: string[] = [];
  let size = "";
  let maxScroll = 0;
  let unfinished = "";
  let statusHint: string | undefined;
  let switchTo: SwarmBoardExit = "repl";
  let isClosed = false;

  const pageStep = (): number => Math.max(1, caps.rows - 8);

  const draw = (): void => {
    if (isClosed) return;
    const cols = Math.max(1, caps.columns);
    const rows = Math.max(1, caps.rows);
    const rawDraft = state.draft.text;
    const picture = manager.getBoardPicture(state.activeChannel, state.scroll, rawDraft);
    const screen = renderSwarmBoardScreen(
      {
        ...picture,
        draft: rawDraft,
        draftCursor: state.draft.isAtEnd ? rawDraft.length : undefined,
        ...(statusHint ? { statusHint } : {}),
      },
      caps,
      cols,
      rows,
    );
    maxScroll = screen.maxScroll;
    state.scroll = clampScroll(state.scroll, maxScroll);

    const nextSize = `${cols}x${rows}`;
    const isResized = nextSize !== size;
    size = nextSize;
    const changes = screen.lines.flatMap((line, row) =>
      isResized || line !== painted[row] ? [`\x1b[${row + 1};1H${line}\x1b[K`] : [],
    );
    painted = screen.lines;

    const cursorSeq =
      screen.cursorRow !== undefined && screen.cursorCol !== undefined
        ? `\x1b[${screen.cursorRow + 1};${screen.cursorCol + 1}H${SHOW_CURSOR}`
        : HIDE_CURSOR;
    if (changes.length > 0 || isResized) {
      write(`\x1b[?2026h${isResized ? "\x1b[2J" : ""}${changes.join("")}${cursorSeq}\x1b[?2026l`);
    }
  };

  const cycleChannel = (step: 1 | -1): void => {
    const channels = listCycleChannels(manager);
    const idx = channels.indexOf(state.activeChannel);
    const current = idx === -1 ? 0 : idx;
    state.activeChannel = channels[(current + step + channels.length) % channels.length]!;
    state.scroll = 0;
    statusHint = undefined;
  };

  const submit = (): void => {
    const text = state.draft.text.trim();
    if (!text) return;
    const channel = state.activeChannel === "*" ? DEFAULT_SWARM_CHANNEL : state.activeChannel;
    try {
      if (!manager.isActive()) {
        statusHint = "Swarm is not active.";
        return;
      }
      if (onPost) {
        onPost(channel, text);
      } else {
        manager.postMessage({ actor: "user", text, channel });
      }
      state.draft.clear();
      state.scroll = 0;
      statusHint = undefined;
    } catch (error) {
      statusHint = error instanceof Error ? error.message : String(error);
    }
  };

  const handleMouse = (key: string): boolean => {
    const [, button] = MOUSE.exec(key) ?? [];
    if (button === undefined) return key.startsWith("\x1b[<");
    if (button === "64") state.scroll = clampScroll(state.scroll + WHEEL_LINES, maxScroll);
    else if (button === "65") state.scroll = clampScroll(state.scroll - WHEEL_LINES, maxScroll);
    return true;
  };

  const press = (key: string): boolean => {
    if (handleMouse(key)) return true;
    if (BOARD_EXIT_KEYS.has(key)) {
      switchTo = "repl";
      return false;
    }
    if (key === AGENTS_KEY) {
      switchTo = "agents";
      return false;
    }
    if (key === "\x03") {
      if (state.draft.isEmpty) {
        switchTo = "repl";
        return false;
      }
      state.draft.clear();
      statusHint = undefined;
      return true;
    }
    if (key === "\t") {
      cycleChannel(1);
      return true;
    }
    if (key === "\x1b[Z") {
      cycleChannel(-1);
      return true;
    }
    if (UP_KEYS.has(key)) {
      state.scroll = clampScroll(state.scroll + 1, maxScroll);
      return true;
    }
    if (DOWN_KEYS.has(key)) {
      state.scroll = clampScroll(state.scroll - 1, maxScroll);
      return true;
    }
    if (key === "\x1b[5~") {
      state.scroll = clampScroll(state.scroll + pageStep(), maxScroll);
      return true;
    }
    if (key === "\x1b[6~") {
      state.scroll = clampScroll(state.scroll - pageStep(), maxScroll);
      return true;
    }
    if (key === "\x1b[H") {
      if (state.draft.isEmpty) state.scroll = maxScroll;
      else state.draft.moveTo(state.draft.lineStart);
      return true;
    }
    if (key === "\x1b[F") {
      if (state.draft.isEmpty) state.scroll = 0;
      else state.draft.moveTo(state.draft.lineEnd);
      return true;
    }
    if (key === "\r" || key === "\n") {
      submit();
      return true;
    }
    const pasted = PASTE.exec(key)?.[1];
    if (pasted !== undefined) {
      state.draft.insert(pasted.replace(/\r\n?/g, " ").replace(/\n/g, " "));
      statusHint = undefined;
      return true;
    }
    if (state.draft.press(key)) {
      statusHint = undefined;
    }
    return true;
  };

  write(`${ENTER_SCREEN}${HIDE_CURSOR}`);
  const unsubscribe = manager.board.onPost(() => draw());
  const localAbort = new AbortController();
  const forwardAbort = (): void => localAbort.abort();
  if (signal.aborted) localAbort.abort();
  else signal.addEventListener("abort", forwardAbort, { once: true });

  const timer = setInterval(() => {
    if (desk?.current) {
      switchTo = "repl";
      localAbort.abort();
      return;
    }
    draw();
  }, REFRESH_MS);

  try {
    if (desk?.current) {
      return { switchTo: "repl" };
    }
    draw();
    await input.streamKeys(localAbort.signal, (keys) => {
      if (desk?.current) {
        switchTo = "repl";
        return false;
      }
      const typed = unfinished + keys;
      unfinished = UNFINISHED.exec(typed)?.[0] ?? "";
      const whole = typed.slice(0, typed.length - unfinished.length);
      for (const [key] of whole.matchAll(KEYS)) {
        if (!press(key)) return false;
      }
      draw();
      return true;
    });
  } finally {
    isClosed = true;
    clearInterval(timer);
    unsubscribe();
    signal.removeEventListener("abort", forwardAbort);
    write(`${LEAVE_SCREEN}${SHOW_CURSOR}`);
  }

  return { switchTo };
}
