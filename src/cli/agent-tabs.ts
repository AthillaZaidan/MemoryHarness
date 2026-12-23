import type { InputController } from "./input.js";
import { splitKeys } from "./menu.js";
import { renderAgentTabs, transcriptRows, type HelperView } from "./ui/agent-tabs.js";
import type { TermCaps } from "./ui/caps.js";
import { FRAME_MS, HIDE_CURSOR, SHOW_CURSOR } from "./ui/motion.js";

const ENTER_SCREEN = "\x1b[?1049h\x1b[2J";
const LEAVE_SCREEN = "\x1b[?1049l";
const STILL_FRAME_MS = 500;
const CLOSE_KEYS: ReadonlySet<string> = new Set(["\x1b", "\x03", "\x04", "\x14"]);
const NEXT_KEYS: ReadonlySet<string> = new Set(["\x1b[C", "\x1bOC", "\t"]);
const PREVIOUS_KEYS: ReadonlySet<string> = new Set(["\x1b[D", "\x1bOD", "\x1b[Z"]);
const STOP_KEY = "\x18";

export interface TabsState {
  selected: string;
  scroll: number;
  draft: string;
}

export interface AgentTabsOptions {
  input: Pick<InputController, "readKeys">;
  write: (text: string) => void;
  caps: TermCaps;
  signal: AbortSignal;
  state: TabsState;
  listAgents: () => readonly HelperView[];
  transcriptOf: (id: string, frame: number) => readonly string[];
  tell: (id: string, text: string) => void;
  stop: (id: string) => void;
  now?: () => number;
}

export async function showAgentTabs(options: AgentTabsOptions): Promise<void> {
  const { input, write, caps, signal, state, listAgents, transcriptOf, now = Date.now } = options;
  let frame = 0;
  let painted: string[] = [];
  let size = "";
  const draw = (): void => {
    const agents = listAgents();
    if (!agents.some(({ id }) => id === state.selected)) state.selected = agents.at(-1)!.id;
    const transcript = transcriptOf(state.selected, frame);
    state.scroll = Math.max(0, Math.min(state.scroll, transcript.length - transcriptRows(caps)));
    const lines = renderAgentTabs({ ...state, agents, transcript, now: now(), frame }, caps);
    const nextSize = `${caps.columns}x${caps.rows}`;
    const isResized = nextSize !== size;
    size = nextSize;
    const changes = lines.flatMap((line, row) =>
      isResized || line !== painted[row] ? [`\x1b[${row + 1};1H${line}\x1b[K`] : [],
    );
    painted = lines;
    if (changes.length > 0) {
      write(`\x1b[?2026h${isResized ? "\x1b[2J" : ""}${changes.join("")}\x1b[?2026l`);
    }
  };
  const select = (step: 1 | -1): boolean => {
    const ids = listAgents().map(({ id }) => id);
    const next = ids.indexOf(state.selected) + step;
    if (next < 0) return false;
    state.selected = ids[Math.min(next, ids.length - 1)]!;
    state.scroll = 0;
    return true;
  };
  const press = (key: string): boolean => {
    if (CLOSE_KEYS.has(key)) return false;
    if (NEXT_KEYS.has(key)) return select(1);
    if (PREVIOUS_KEYS.has(key)) return select(-1);
    const page = transcriptRows(caps) - 1;
    if (key === "\x1b[A" || key === "\x1bOA") state.scroll += 1;
    else if (key === "\x1b[B" || key === "\x1bOB") state.scroll -= 1;
    else if (key === "\x1b[5~") state.scroll += page;
    else if (key === "\x1b[6~") state.scroll -= page;
    else if (key === "\x1b[H") state.scroll = Number.MAX_SAFE_INTEGER;
    else if (key === "\x1b[F") state.scroll = 0;
    else if (key === STOP_KEY) options.stop(state.selected);
    else if (key === "\r" || key === "\n") {
      const text = state.draft.trim();
      state.draft = "";
      state.scroll = 0;
      if (text) options.tell(state.selected, text);
    } else if (key === "\x7f" || key === "\b") state.draft = [...state.draft].slice(0, -1).join("");
    else if (key === "\x15") state.draft = "";
    else if (key >= " " && !key.startsWith("\x1b")) state.draft += key;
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
    for (;;) {
      const chunk = await input.readKeys(signal);
      if (chunk === undefined) return;
      for (const key of splitKeys(chunk)) if (!press(key)) return;
      draw();
    }
  } finally {
    clearInterval(timer);
    write(`${LEAVE_SCREEN}${SHOW_CURSOR}`);
  }
}
