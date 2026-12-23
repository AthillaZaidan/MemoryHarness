import type { TermCaps } from "./caps.js";
import { displayWidth, graphemes, graphemeWidth, stripAnsi, truncateWidth } from "./width.js";

export type Hue = "ember" | "frost" | "bough" | "leaf";
export type Reveal = (progress: number) => string;

const DARK_RAMPS: Readonly<Record<Hue, readonly number[]>> = {
  ember: [94, 130, 166, 202, 209, 215, 221, 229],
  frost: [60, 61, 67, 68, 110, 111, 153, 189],
  bough: [53, 89, 96, 132, 175, 182, 218, 225],
  leaf: [58, 94, 100, 136, 178, 215, 221, 229],
};

const LIGHT_RAMPS: Readonly<Record<Hue, readonly number[]>> = {
  ember: [223, 216, 215, 209, 202, 166, 130, 94],
  frost: [153, 111, 110, 68, 67, 61, 60, 17],
  bough: [218, 182, 175, 132, 132, 96, 89, 53],
  leaf: [186, 185, 179, 178, 142, 136, 94, 58],
};

const COOLING: readonly number[] = [209, 209, 209, 173, 138, 139, 103, 110];
const COOLING_LIGHT: readonly number[] = [166, 166, 166, 130, 131, 96, 60, 61];
const SAP_CELLS = 10;
const SAP_REACH = 3;
const SHIMMER_REACH = 4;
const BREATH_FRAMES = 28;
const WAVE_SPEED = 0.7;
const WAVE_TWIST = 0.5;
const WAVE_TAPER_DOTS = 5;
const WAVE_FLAT = 0.3;
const WAVE_LIGHT_SPEED = 0.45;
const WAVE_LIGHT_REACH = 5;
const BRAILLE_DOTS: readonly (readonly number[])[] = [
  [0x01, 0x02, 0x04, 0x40],
  [0x08, 0x10, 0x20, 0x80],
];

export const FRAME_MS = 70;
export const GLOW_CELLS = 12;

const clamp = (value: number): number => Math.min(1, Math.max(0, value));

export function easeOut(progress: number): number {
  return 1 - (1 - clamp(progress)) ** 3;
}

export function glow(caps: Pick<TermCaps, "color" | "theme">, hue: Hue, level: number, text: string): string {
  if (!caps.color || !text) return text;
  const ramp = (caps.theme === "light" ? LIGHT_RAMPS : DARK_RAMPS)[hue];
  return paint(ramp[Math.round(clamp(level) * (ramp.length - 1))]!, text);
}

function paint(color: number, text: string): string {
  return `\x1b[38;5;${color}m${text}\x1b[39m`;
}

function paintCells(caps: TermCaps, hue: Hue, cells: readonly { text: string; level: number }[]): string {
  let output = "";
  let run = "";
  let runLevel = -1;
  for (const { text, level } of cells) {
    const step = Math.round(clamp(level) * 7) / 7;
    if (step !== runLevel) {
      output += glow(caps, hue, runLevel, run);
      run = "";
      runLevel = step;
    }
    run += text;
  }
  return output + glow(caps, hue, runLevel, run);
}

export function renderSap(caps: TermCaps, hue: Hue, frame: number, length = SAP_CELLS, shown = length): string {
  const head = frame % (length + SAP_REACH * 2);
  const cells = Array.from({ length: Math.min(length, shown) }, (_, index) => {
    const distance = head - index;
    const heat = distance >= 0 && distance <= SAP_REACH ? 1 - distance / (SAP_REACH + 1) : 0;
    return { text: heat > 0.4 ? "━" : "─", level: 0.15 + heat * 0.85 };
  });
  return paintCells(caps, hue, cells);
}

function waveCell(column: number, cells: number, frame: number, openness: number): string {
  let bits = 0;
  let height = 0;
  for (const side of [0, 1]) {
    const x = column * 2 + side;
    const taper = clamp(Math.min(x + 1, cells * 2 - x) / WAVE_TAPER_DOTS);
    height = taper * clamp(openness * 2 - x / (cells * 2));
    const y = height * Math.sin((x - frame * WAVE_SPEED) * WAVE_TWIST);
    bits |= BRAILLE_DOTS[side]![Math.min(3, Math.floor((y + 1) * 2))]!;
  }
  return height < WAVE_FLAT ? "─" : String.fromCodePoint(0x2800 + bits);
}

export function waveCells(frame: number, cells: number, openness: number): { text: string; level: number }[] {
  const head = ((frame * WAVE_LIGHT_SPEED) % (cells + WAVE_LIGHT_REACH * 2)) - WAVE_LIGHT_REACH;
  return Array.from({ length: cells }, (_, column) => ({
    text: waveCell(column, cells, frame, openness),
    level: 0.3 + 0.7 * clamp(1 - Math.abs(head - column) / WAVE_LIGHT_REACH),
  }));
}

export function renderWave(caps: TermCaps, hue: Hue, frame: number, cells: number, openness: number): string {
  return paintCells(caps, hue, waveCells(frame, cells, openness));
}

export function shimmer(caps: TermCaps, hue: Hue, frame: number, text: string): string {
  const letters = graphemes(text);
  const head = (frame % (letters.length + SHIMMER_REACH * 4)) - SHIMMER_REACH;
  return paintCells(
    caps,
    hue,
    letters.map((letter, index) => ({
      text: letter,
      level: 0.45 + 0.55 * clamp(1 - Math.abs(head - index) / SHIMMER_REACH),
    })),
  );
}

export function breathe(frame: number): number {
  return 0.5 + 0.5 * Math.sin((frame / BREATH_FRAMES) * Math.PI * 2);
}

export function renderEmber(caps: TermCaps, remaining: number, frame: number, text: string): string {
  const cooling = caps.theme === "light" ? COOLING_LIGHT : COOLING;
  const age = 1 - clamp(remaining);
  if (remaining > 0.5 && frame >= 0) return glow(caps, "ember", 0.35 + 0.5 * breathe(frame), text);
  return paint(cooling[Math.round(age * (cooling.length - 1))]!, text);
}

export function glowTail(caps: TermCaps, hue: Hue, line: string, cells: number): string {
  const width = displayWidth(line);
  if (cells <= 0 || width === 0) return line;
  const tail: string[] = [];
  let tailWidth = 0;
  for (const letter of graphemes(stripAnsi(line)).toReversed()) {
    if (tail.length >= cells) break;
    tail.unshift(letter);
    tailWidth += graphemeWidth(letter);
  }
  const head = width > tailWidth ? truncateWidth(line, width - tailWidth, "") : "";
  const lit = tail.map((text, index) => ({ text, level: 0.5 + (0.5 * (index + 1)) / tail.length }));
  return `${head}${paintCells(caps, hue, lit)}`;
}

export function wipe(caps: TermCaps, hue: Hue, text: string): Reveal {
  const lines = text.replace(/\n$/, "").split("\n");
  const widest = Math.max(...lines.map(displayWidth));
  return (progress) => {
    const edge = Math.ceil(easeOut(progress) * widest);
    return lines
      .map((line) =>
        displayWidth(line) <= edge ? line : glowTail(caps, hue, truncateWidth(line, edge, ""), GLOW_CELLS),
      )
      .join("\n");
  };
}

export function cascade(caps: TermCaps, hue: Hue, text: string): Reveal {
  const lines = text.replace(/\n$/, "").split("\n");
  const wipes = lines.map((line) => wipe(caps, hue, line));
  return (progress) => {
    const reached = clamp(progress) * (lines.length + 3);
    return wipes
      .slice(0, Math.max(1, Math.ceil(reached)))
      .map((reveal, index) => reveal(clamp((reached - index) / 3)))
      .join("\n");
  };
}

export interface PlayOptions {
  write: (text: string) => void;
  caps: TermCaps;
  durationMs: number;
  isSkipped?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export const HIDE_CURSOR = "\x1b[?25l";
export const SHOW_CURSOR = "\x1b[?25h";
const BEGIN_SYNC = "\x1b[?2026h";
const END_SYNC = "\x1b[?2026l";

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function play(reveal: Reveal, options: PlayOptions): Promise<void> {
  const { write, caps, durationMs, isSkipped = () => false, sleep = pause, now = Date.now } = options;
  const final = reveal(1);
  const lines = final.split("\n");
  const fits =
    caps.motion && lines.length < caps.rows && lines.every((line) => displayWidth(line) < caps.columns);
  if (!fits) return write(`${final}\n`);
  const startedAt = now();
  const { columns } = caps;
  let up = 0;
  const draw = (text: string): void => {
    write(`${BEGIN_SYNC}${HIDE_CURSOR}${up > 0 ? `\x1b[${up}A` : ""}\r\x1b[J${text}${END_SYNC}`);
    up = text.split("\n").length - 1;
  };
  while (now() - startedAt < durationMs && !isSkipped() && caps.columns === columns) {
    draw(reveal((now() - startedAt) / durationMs));
    await sleep(FRAME_MS / 2);
  }
  draw(final);
  write(`\n${SHOW_CURSOR}`);
}
