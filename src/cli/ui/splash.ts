import type { TermCaps } from "./caps.js";
import { encodeCells, PIXELS_PER_CELL, toCells, type Caption, type SplashCell } from "./cells.js";
import { easeOut, HIDE_CURSOR, SHOW_CURSOR } from "./motion.js";
import { clearPixels, encodeCaption, encodePixels } from "./pixels.js";
import { clamp, paletteOf, phase, Scene, type Moment } from "./scene.js";

export interface PlaySplashOptions {
  write: (text: string) => void;
  caps: TermCaps;
  isSkipped: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface Film {
  durationMs: number;
  caption: string;
  accent?: number;
  momentAt: (progress: number) => Moment;
  captionAt: (progress: number) => number;
}

const MIN_COLUMNS = 44;
const MIN_ROWS = 16;
const CELL_FRAME_MS = 33;
const PIXEL_FRAME_MS = 22;
const MAX_PIXELS = 1_000_000;
const MIN_PIXELS = 120_000;
const MAX_PIXELS_PER_COLUMN = 16;
const SLOW_FRAME_MS = 45;
const ENTER = `\x1b[?1049h${HIDE_CURSOR}\x1b[2J`;
const LEAVE = `\x1b[0m\x1b[?1049l${SHOW_CURSOR}`;
const BEGIN_SYNC = "\x1b[?2026h";
const END_SYNC = "\x1b[?2026l";

export const OPENING: Film = {
  durationMs: 2_600,
  caption: "memoryharness",
  accent: "memoryharness".indexOf("h"),
  momentAt: (progress) => ({
    stem: easeOut(phase(progress, 0, 0.2)),
    branch: easeOut(phase(progress, 0.14, 0.38)),
    sun: easeOut(phase(progress, 0.32, 0.62)),
    light: easeOut(phase(progress, 0.36, 0.78)),
    dusk: 0,
    iris: 1 - phase(progress, 0.88, 1) ** 2,
    opening: 1,
    clock: progress,
  }),
  captionAt: (progress) => phase(progress, 0.55, 0.74),
};

const easeInOut = (progress: number): number => progress * progress * (3 - 2 * progress);

export const CLOSING: Film = {
  durationMs: 2_200,
  caption: "see you soon",
  momentAt: (progress) => ({
    stem: 1 - easeInOut(phase(progress, 0.62, 0.84)),
    branch: 1 - easeInOut(phase(progress, 0.48, 0.74)),
    sun: 1 - easeInOut(phase(progress, 0.16, 0.56)),
    light: 1 - easeInOut(phase(progress, 0.18, 0.56)),
    dusk: easeInOut(phase(progress, 0.2, 0.54)),
    iris: 1,
    opening: Math.min(easeOut(phase(progress, 0, 0.16)), 1 - easeInOut(phase(progress, 0.84, 1))),
    clock: progress * 0.85,
  }),
  captionAt: (progress) => Math.min(phase(progress, 0.24, 0.46), 1 - phase(progress, 0.76, 0.84)),
};

function captionOf({ caption, accent, captionAt }: Film, scene: Scene, progress: number, theme: TermCaps["theme"]): Caption {
  const { stem, text } = paletteOf(theme);
  const start = Math.floor((scene.size.columns - caption.length * 2 + 1) / 2);
  const letters = [...caption].flatMap((letter, index) => {
    if (letter === " ") return [];
    const shown = clamp(captionAt(progress) * (caption.length + 4) - index);
    const share = shown === 0 ? 0 : Math.min(1, shown / 2 + 0.2);
    const color = index === accent ? stem : text;
    return [{ column: start + index * 2, letter, color, share: shown === 1 ? 1 : share }];
  });
  return { row: scene.captionRow, letters };
}

function cellScene({ columns, rows, theme }: Pick<TermCaps, "columns" | "rows" | "theme">): Scene {
  return new Scene({ columns, rows, width: columns * PIXELS_PER_CELL, height: rows * PIXELS_PER_CELL }, theme);
}

function pixelScene({ columns, rows, theme }: TermCaps, budget: number): Scene {
  const perColumn = Math.min(MAX_PIXELS_PER_COLUMN, Math.sqrt(budget / (columns * rows * 2)));
  const width = Math.round(columns * perColumn);
  return new Scene({ columns, rows, width, height: Math.round(rows * 2 * perColumn) }, theme);
}

export function drawSplash(
  caps: Pick<TermCaps, "columns" | "rows" | "theme">,
  progress: number,
  film = OPENING,
): SplashCell[][] {
  const scene = cellScene(caps);
  scene.render(film.momentAt(clamp(progress)));
  return toCells(scene, captionOf(film, scene, progress, caps.theme));
}

type DrawFrame = (progress: number, lastCostMs: number) => Promise<string>;

function drawInCells(film: Film, caps: TermCaps): DrawFrame {
  const scene = cellScene(caps);
  let painted: string[][] | undefined;
  return async (progress) => {
    scene.render(film.momentAt(progress));
    const cells = toCells(scene, captionOf(film, scene, progress, caps.theme));
    const frame = encodeCells(cells, painted, caps.truecolor);
    painted = frame.painted;
    return frame.text;
  };
}

function drawInPixels(film: Film, caps: TermCaps): DrawFrame {
  let budget = MAX_PIXELS;
  let scene = pixelScene(caps, budget);
  let frame = 0;
  return async (progress, lastCostMs) => {
    if (lastCostMs > SLOW_FRAME_MS && frame > 1 && budget > MIN_PIXELS) {
      budget /= 2;
      scene = pixelScene(caps, budget);
    }
    scene.render(film.momentAt(progress));
    const image = await encodePixels(scene, frame);
    frame += 1;
    return `${image}${encodeCaption(scene, captionOf(film, scene, progress, caps.theme))}`;
  };
}

export function canPlaySplash({ motion, columns, rows }: TermCaps): boolean {
  return motion && columns >= MIN_COLUMNS && rows >= MIN_ROWS;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function playSplash(film: Film, options: PlaySplashOptions): Promise<boolean> {
  const { write, caps, isSkipped, sleep = pause, now = Date.now } = options;
  if (!canPlaySplash(caps) || isSkipped()) return false;
  const { columns, rows, pixels } = caps;
  const frameMs = pixels ? PIXEL_FRAME_MS : CELL_FRAME_MS;
  const draw = pixels ? drawInPixels(film, caps) : drawInCells(film, caps);
  const startedAt = now();
  let costMs = 0;
  write(ENTER);
  try {
    for (;;) {
      const frameAt = now();
      const progress = (frameAt - startedAt) / film.durationMs;
      const isResized = caps.columns !== columns || caps.rows !== rows;
      if (progress >= 1 || isSkipped() || isResized) return true;
      const text = await draw(progress, costMs);
      if (text) write(`${BEGIN_SYNC}${text}${END_SYNC}`);
      costMs = now() - frameAt;
      await sleep(Math.max(1, frameMs - costMs));
    }
  } finally {
    write(`${pixels ? clearPixels() : ""}${LEAVE}`);
  }
}
