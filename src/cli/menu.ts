import type { InputController } from "./input.js";
import { style, type TermCaps } from "./ui/caps.js";
import { breathe, FRAME_MS, glow } from "./ui/motion.js";
import { displayWidth, sanitizeLine, truncateWidth } from "./ui/width.js";

const MAX_ROWS = 10;
const RESERVED_ROWS = 5;
const MAX_LABEL_WIDTH = 44;
const UNFOLD_MS = 20;
const PULSE_FRAMES = 200;
const KEY = /\x1b\[[0-9;]*[A-Za-z~]|\x1bO[A-Z]|\x1b|[^]/gu;

export function splitKeys(chunk: string): string[] {
  return [...chunk.matchAll(KEY)].map(([key]) => key);
}

export interface MenuItem<T> {
  value: T;
  label: string;
  detail?: string;
  isCurrent?: boolean;
}

export interface MenuOptions {
  input: Pick<InputController, "readKeys" | "ask">;
  write: (text: string) => void;
  caps: TermCaps;
  signal?: AbortSignal;
}

type Move = "up" | "down" | "page-up" | "page-down" | "first" | "last";

const MOVES: Readonly<Record<string, Move>> = {
  "\x1b[A": "up",
  "\x1bOA": "up",
  "\x10": "up",
  "\x1b[Z": "up",
  "\x1b[B": "down",
  "\x1bOB": "down",
  "\x0e": "down",
  "\t": "down",
  "\x1b[5~": "page-up",
  "\x1b[6~": "page-down",
  "\x1b[H": "first",
  "\x1b[F": "last",
};
const CANCEL_KEYS: ReadonlySet<string> = new Set(["\x1b", "\x03", "\x04"]);

export function filterMenu<T>(items: readonly MenuItem<T>[], filter: string): MenuItem<T>[] {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter(({ label, detail = "" }) => {
    const text = `${label} ${detail}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export function renderMenuRow(
  { label, detail, isCurrent }: Omit<MenuItem<unknown>, "value">,
  { caps, isSelected, labelWidth, pulse }: { caps: TermCaps; isSelected: boolean; labelWidth: number; pulse?: number },
): string {
  const [pointer, dot] = caps.unicode ? ["❯", "●"] : [">", "*"];
  const name = truncateWidth(sanitizeLine(label), labelWidth, caps.unicode ? "…" : "...");
  const padded = `${name}${" ".repeat(Math.max(0, labelWidth - displayWidth(name)))}`;
  const row = [
    !isSelected ? " " : pulse === undefined ? style(caps, "ember", pointer!) : glow(caps, "ember", pulse, pointer!),
    isCurrent ? style(caps, "success", dot!) : " ",
    isSelected ? style(caps, "bold", padded) : padded,
    ...(detail ? [` ${style(caps, "muted", sanitizeLine(detail))}`] : []),
  ].join(" ");
  const line = truncateWidth(row, caps.columns - 1, caps.unicode ? "…" : "...");
  if (!isSelected) return line;
  return style(caps, "highlight", `${line}${" ".repeat(Math.max(0, Math.min(100, caps.columns - 1) - displayWidth(line)))}`);
}

export function menuLabelWidth(items: readonly { label: string }[]): number {
  return Math.min(MAX_LABEL_WIDTH, Math.max(1, ...items.map(({ label }) => displayWidth(sanitizeLine(label)))));
}

async function pickByNumber<T>(
  title: string,
  items: readonly MenuItem<T>[],
  { input, write, signal }: MenuOptions,
): Promise<T | undefined> {
  const lines = items.map(({ label, detail, isCurrent }, index) =>
    [`  ${index + 1}. ${sanitizeLine(label)}`, detail && sanitizeLine(detail), isCurrent && "(current)"]
      .filter(Boolean)
      .join("  "),
  );
  write(`${[title, ...lines].join("\n")}\n`);
  for (;;) {
    const answer = (await input.ask(`  1-${items.length} (Enter cancels): `, signal))?.trim();
    if (!answer) return undefined;
    const chosen =
      items[Number(answer) - 1] ?? items.find(({ label }) => label.toLowerCase() === answer.toLowerCase());
    if (chosen) return chosen.value;
    write(`  Use a number from 1 to ${items.length}.\n`);
  }
}

export async function pickFromMenu<T>(
  title: string,
  items: readonly MenuItem<T>[],
  options: MenuOptions,
): Promise<T | undefined> {
  const { input, write, caps, signal } = options;
  if (items.length === 0 || signal?.aborted) return undefined;
  if (!caps.cursor) return pickByNumber(title, items, options);
  const [ellipsis, rail, prompt] = caps.unicode ? ["…", "│", "❯"] : ["...", "|", ">"];
  const hint = caps.unicode ? "↑↓ move  ⏎ choose  esc cancel" : "arrows move, Enter chooses, Esc cancels";
  let filter = "";
  let shown = [...items];
  let selected = Math.max(0, shown.findIndex(({ isCurrent }) => isCurrent));
  let top = 0;
  let drawnRows = 0;

  const erase = (): string => (drawnRows > 1 ? `\x1b[${drawnRows - 1}A\r\x1b[J` : "\r\x1b[J");
  let frame = 0;
  const pulse = (): number | undefined => (caps.motion ? 0.35 + 0.65 * breathe(frame * 2) : undefined);
  const draw = (limit = Number.POSITIVE_INFINITY): void => {
    const rows = Math.max(3, Math.min(MAX_ROWS, caps.rows - RESERVED_ROWS));
    top = Math.max(0, Math.min(top, selected, shown.length - rows));
    if (selected >= top + rows) top = selected - rows + 1;
    const visible = shown.slice(top, top + Math.min(rows, limit));
    const labelWidth = menuLabelWidth(items);
    const width = caps.columns - 1;
    const position = shown.length > rows ? `  ${selected + 1}/${shown.length}` : "";
    const lines = [
      `${style(caps, "bough", caps.unicode ? "◆" : "?")} ${style(caps, "bold", title)}  ${style(caps, "muted", hint)}`,
      ...visible.map((item, index) =>
        renderMenuRow(item, { caps, isSelected: top + index === selected, labelWidth, pulse: pulse() }),
      ),
      ...(shown.length === 0 ? [style(caps, "muted", "    nothing matches")] : []),
      `${style(caps, "muted", rail!)} ${style(caps, "muted", `${position.trim()}${position ? " " : ""}filter`)} ${style(caps, "ember", prompt!)} ${filter}`,
    ].map((line) => truncateWidth(line, width, ellipsis));
    write(`${drawnRows > 0 ? erase() : ""}${lines.join("\n")}`);
    drawnRows = lines.length;
  };
  const move = (step: Move): void => {
    const last = shown.length - 1;
    if (last < 0) return;
    const targets: Readonly<Record<Move, number>> = {
      up: selected === 0 ? last : selected - 1,
      down: selected === last ? 0 : selected + 1,
      "page-up": Math.max(0, selected - MAX_ROWS),
      "page-down": Math.min(last, selected + MAX_ROWS),
      first: 0,
      last,
    };
    selected = targets[step];
  };
  const narrow = (next: string): void => {
    filter = next;
    shown = filterMenu(items, filter);
    selected = 0;
    top = 0;
  };

  let unfolded = caps.motion ? 1 : Number.POSITIVE_INFINITY;
  draw(unfolded);
  let timer: NodeJS.Timeout | undefined;
  const animate = (): void => {
    if (unfolded < Math.min(shown.length, MAX_ROWS)) unfolded += 2;
    else {
      unfolded = Number.POSITIVE_INFINITY;
      frame += 1;
    }
    draw(unfolded);
    if (frame < PULSE_FRAMES) timer = setTimeout(animate, unfolded < MAX_ROWS ? UNFOLD_MS : FRAME_MS);
  };
  if (caps.motion) timer = setTimeout(animate, UNFOLD_MS);
  try {
    for (;;) {
      const chunk = await input.readKeys(signal);
      if (chunk === undefined) return undefined;
      unfolded = Number.POSITIVE_INFINITY;
      for (const key of splitKeys(chunk)) {
        if (CANCEL_KEYS.has(key)) return undefined;
        const step = MOVES[key];
        if (step) move(step);
        else if (key === "\r" || key === "\n") {
          const chosen = shown[selected];
          if (chosen) return chosen.value;
        } else if (key === "\x7f" || key === "\b") narrow([...filter].slice(0, -1).join(""));
        else if (key === "\x15") narrow("");
        else if (key >= " " && !key.startsWith("\x1b")) narrow(filter + key);
      }
      draw();
    }
  } finally {
    clearTimeout(timer);
    write(erase());
  }
}
