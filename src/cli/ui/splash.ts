import type { TermCaps } from "./caps.js";
import { easeOut, HIDE_CURSOR, SHOW_CURSOR } from "./motion.js";

type Rgb = readonly [number, number, number];
type Paint = Rgb | undefined;

export interface SplashCell {
  glyph: string;
  front: Paint;
  back: Paint;
}

interface Palette {
  stem: Rgb;
  branch: Rgb;
  sun: Rgb;
  night: Rgb;
  ground: Rgb;
  text: Rgb;
  spark: Rgb;
  bands: readonly Rgb[];
}

export interface PlaySplashOptions {
  write: (text: string) => void;
  caps: TermCaps;
  isSkipped: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const DARK: Palette = {
  stem: [237, 125, 79],
  branch: [201, 93, 114],
  sun: [246, 180, 75],
  night: [50, 41, 57],
  ground: [46, 38, 54],
  text: [247, 234, 216],
  spark: [246, 180, 75],
  bands: [[128, 70, 58], [112, 61, 57], [97, 54, 57], [84, 49, 56], [73, 45, 56], [64, 43, 56], [57, 42, 57]],
};

const LIGHT: Palette = {
  stem: [224, 106, 53],
  branch: [184, 79, 99],
  sun: [227, 154, 20],
  night: [251, 246, 238],
  ground: [243, 230, 212],
  text: [58, 42, 51],
  spark: [224, 106, 53],
  bands: [[253, 220, 160], [252, 225, 175], [251, 230, 189], [251, 234, 202], [251, 238, 213], [251, 241, 223], [251, 244, 231]],
};

const NAME = "memoryharness";
const ACCENT_LETTER = NAME.indexOf("h");
const MARK_HEIGHT = 56;
const MARK_WIDTH = 52;
const CENTER_X = 32;
const CENTER_Y = 49;
const HORIZON = 60;
const STEM = { left: 6, right: 16 };
const OUTER = 26;
const INNER = 16;
const SUN = 11;
const ARC_SHARE = 0.85;
const HORIZON_SHARE = 0.7;
const SAMPLES = [0.25, 0.75];
const SPARK_COLUMNS = 7;
const MIN_COLUMNS = 44;
const MIN_ROWS = 16;
const FRAME_MS = 33;
const ENTER = `\x1b[?1049h${HIDE_CURSOR}\x1b[2J`;
const LEAVE = `\x1b[0m\x1b[?1049l${SHOW_CURSOR}`;
const BEGIN_SYNC = "\x1b[?2026h";
const END_SYNC = "\x1b[?2026l";

export const SPLASH_MS = 2_600;

const clamp = (value: number): number => Math.min(1, Math.max(0, value));
const phase = (progress: number, from: number, to: number): number => clamp((progress - from) / (to - from));
const fraction = (value: number): number => value - Math.floor(value);
const scatter = (seed: number): number => fraction(Math.sin(seed * 127.1 + 11.7) * 43_758.5453);
const mix = (from: Rgb, to: Rgb, share: number): Rgb => [
  Math.round(from[0] + (to[0] - from[0]) * share),
  Math.round(from[1] + (to[1] - from[1]) * share),
  Math.round(from[2] + (to[2] - from[2]) * share),
];

interface Moment {
  stem: number;
  branch: number;
  sun: number;
  light: number;
  name: number;
  iris: number;
  progress: number;
}

function momentAt(progress: number): Moment {
  return {
    stem: easeOut(phase(progress, 0, 0.2)),
    branch: easeOut(phase(progress, 0.14, 0.38)),
    sun: easeOut(phase(progress, 0.32, 0.62)),
    light: easeOut(phase(progress, 0.36, 0.78)),
    name: phase(progress, 0.55, 0.74),
    iris: 1 - phase(progress, 0.88, 1) ** 2,
    progress,
  };
}

function paintMark(x: number, y: number, { stem, branch, sun }: Moment, stemHeight: number, palette: Palette): Paint {
  if (y > HORIZON) return undefined;
  if (x >= STEM.left && x < STEM.right) {
    return y >= HORIZON - stemHeight * stem ? palette.stem : undefined;
  }
  const isArch = y < CENTER_Y;
  const distance = isArch ? Math.hypot(x - CENTER_X, y - CENTER_Y) : Math.abs(x - CENTER_X);
  if (distance >= INNER && distance <= OUTER && x > STEM.right - 1) {
    const reached = isArch
      ? (1 - Math.atan2(CENTER_Y - y, x - CENTER_X) / Math.PI) * ARC_SHARE
      : ARC_SHARE + ((1 - ARC_SHARE) * (y - CENTER_Y)) / (HORIZON - CENTER_Y);
    return reached <= branch ? palette.branch : undefined;
  }
  const sunY = y - (1 - sun) * (HORIZON - CENTER_Y + SUN);
  const sunDistance = sunY < CENTER_Y ? Math.hypot(x - CENTER_X, sunY - CENTER_Y) : Math.abs(x - CENTER_X);
  return sunDistance <= SUN && distance < INNER && sun > 0 ? palette.sun : undefined;
}

export function drawSplash(
  { columns, rows, theme }: Pick<TermCaps, "columns" | "rows" | "theme">,
  progress: number,
): SplashCell[][] {
  const palette = theme === "light" ? LIGHT : DARK;
  const moment = momentAt(clamp(progress));
  const height = rows * 2;
  const scale = Math.max(3, Math.round(Math.min((height * 0.52) / MARK_HEIGHT, (columns * 0.5) / MARK_WIDTH) * 10)) / 10;
  const stemHeight = Math.round(MARK_HEIGHT * scale) / scale;
  const horizon = Math.round((height * HORIZON_SHARE) / 2) * 2;
  const originX = Math.round((columns - MARK_WIDTH * scale) / 2) - STEM.left * scale;
  const originY = horizon - HORIZON * scale;
  const sunX = originX + CENTER_X * scale;
  const sunY = originY + CENTER_Y * scale;
  const reach = Math.hypot(Math.max(sunX, columns - sunX), Math.max(sunY, height - sunY));
  const bandWidth = reach / palette.bands.length;
  const sparks = new Map<number, number>();
  for (let index = 0; index < columns / SPARK_COLUMNS; index += 1) {
    const life = fraction(scatter(index) + moment.progress * (0.7 + scatter(index + 90) * 0.6));
    const sparkY = Math.floor(horizon - 1 - life * horizon * 0.9);
    const drift = Math.sin(life * 6 + index) * 2;
    const sparkX = Math.floor(scatter(index + 40) * columns + drift);
    sparks.set(sparkY * columns + sparkX, moment.light * (1 - life) ** 1.5);
  }

  const paintBack = (x: number, y: number): Rgb => {
    if (y >= horizon) return palette.ground;
    const distance = Math.hypot(x + 0.5 - sunX, y + 0.5 - sunY);
    if (distance > moment.light * reach) return palette.night;
    const ripple = Math.sin(moment.progress * 9 - distance / bandWidth) * 0.12;
    const band = Math.floor(distance / bandWidth + ripple);
    const color = palette.bands[Math.min(palette.bands.length - 1, Math.max(0, band))]!;
    const spark = sparks.get(y * columns + x);
    return spark ? mix(color, palette.spark, spark) : color;
  };

  const paintPixel = (x: number, y: number): Paint => {
    if (Math.hypot(x + 0.5 - sunX, y + 0.5 - sunY) > moment.iris * reach) return undefined;
    const back = paintBack(x, y);
    let covered = 0;
    let red = 0;
    let green = 0;
    let blue = 0;
    for (const down of SAMPLES) {
      for (const right of SAMPLES) {
        const mark = paintMark((x + right - originX) / scale, (y + down - originY) / scale, moment, stemHeight, palette);
        if (!mark) continue;
        covered += 1;
        red += mark[0];
        green += mark[1];
        blue += mark[2];
      }
    }
    if (covered === 0) return back;
    const total = SAMPLES.length ** 2;
    return mix(back, [red / covered, green / covered, blue / covered], covered / total);
  };

  const cells = Array.from({ length: rows }, (_, row) =>
    Array.from({ length: columns }, (_, x): SplashCell => {
      const front = paintPixel(x, row * 2);
      const back = paintPixel(x, row * 2 + 1);
      if (front?.join() === back?.join()) return { glyph: " ", front: undefined, back };
      return front ? { glyph: "▀", front, back } : { glyph: "▄", front: back, back: undefined };
    }),
  );
  const nameRow = cells[Math.min(rows - 2, horizon / 2 + Math.max(1, Math.round(rows * 0.08)))]!;
  const nameStart = Math.floor((columns - NAME.length * 2 + 1) / 2);
  [...NAME].forEach((letter, index) => {
    const cell = nameRow[nameStart + index * 2];
    const shown = clamp(moment.name * (NAME.length + 4) - index);
    if (!cell?.back || shown === 0) return;
    const color = index === ACCENT_LETTER ? palette.stem : palette.text;
    nameRow[nameStart + index * 2] = { glyph: letter, front: mix(cell.back, color, Math.min(1, shown / 2 + 0.2)), back: cell.back };
  });
  return cells;
}

const CUBE = [0, 95, 135, 175, 215, 255];

function indexColor([red, green, blue]: Rgb): number {
  const nearest = (value: number): number =>
    CUBE.reduce((best, step, index) => (Math.abs(step - value) < Math.abs(CUBE[best]! - value) ? index : best), 0);
  const cube = [nearest(red), nearest(green), nearest(blue)] as const;
  const gray = Math.min(23, Math.max(0, Math.round(((red + green + blue) / 3 - 8) / 10)));
  const distance = (one: number, two: number, three: number): number =>
    (one - red) ** 2 + (two - green) ** 2 + (three - blue) ** 2;
  const level = 8 + gray * 10;
  return distance(level, level, level) < distance(CUBE[cube[0]]!, CUBE[cube[1]]!, CUBE[cube[2]]!)
    ? 232 + gray
    : 16 + 36 * cube[0] + 6 * cube[1] + cube[2];
}

export function encodeSplash(
  cells: readonly (readonly SplashCell[])[],
  before: readonly (readonly string[])[] | undefined,
  isTruecolor: boolean,
): { text: string; painted: string[][] } {
  const known = new Map<Rgb | string, string>();
  const code = (paint: Paint, layer: 3 | 4): string => {
    if (!paint) return `${layer}9`;
    const key = `${layer}${paint.join()}`;
    let found = known.get(key);
    if (!found) {
      found = isTruecolor ? `${layer}8;2;${paint.join(";")}` : `${layer}8;5;${indexColor(paint)}`;
      known.set(key, found);
    }
    return found;
  };
  let text = "";
  const painted = cells.map((row, y) => {
    let column = -1;
    let active = "";
    return row.map(({ glyph, front, back }, x) => {
      const sgr = `${code(front, 3)};${code(back, 4)}`;
      const key = `${sgr}m${glyph}`;
      if (before?.[y]?.[x] === key) return key;
      if (column !== x) text += `\x1b[${y + 1};${x + 1}H`;
      if (active !== sgr) text += `\x1b[${sgr}m`;
      text += glyph;
      active = sgr;
      column = x + 1;
      return key;
    });
  });
  return { text, painted };
}

export function canPlaySplash({ motion, columns, rows }: TermCaps): boolean {
  return motion && columns >= MIN_COLUMNS && rows >= MIN_ROWS;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function playSplash(options: PlaySplashOptions): Promise<boolean> {
  const { write, caps, isSkipped, sleep = pause, now = Date.now } = options;
  if (!canPlaySplash(caps) || isSkipped()) return false;
  const { columns, rows } = caps;
  const startedAt = now();
  let painted: string[][] | undefined;
  write(ENTER);
  try {
    for (;;) {
      const frameAt = now();
      const progress = (frameAt - startedAt) / SPLASH_MS;
      if (progress >= 1 || isSkipped() || caps.columns !== columns || caps.rows !== rows) return true;
      const frame = encodeSplash(drawSplash(caps, progress), painted, caps.truecolor);
      painted = frame.painted;
      if (frame.text) write(`${BEGIN_SYNC}${frame.text}${END_SYNC}`);
      await sleep(Math.max(1, FRAME_MS - (now() - frameAt)));
    }
  } finally {
    write(LEAVE);
  }
}
