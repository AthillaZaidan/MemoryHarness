import { style, type TermCaps } from "./caps.js";
import { easeOut, glow, type Hue, type Reveal } from "./motion.js";
import { displayWidth, truncateWidth } from "./width.js";

export type Leaf = "bud" | "turn" | "fold" | "discard";

const CENTER = 8;
const TEXT_COLUMN = 20;
const MIN_LEAVES = 4;
const MAX_LEAVES = 6;
const MIN_REACH = 2;
const MAX_REACH = 6;
const YOUNG = 0.06;
const TEXT_STARTS_AT = 0.35;

export const BONSAI_MIN_COLUMNS = 72;

interface Cell {
  x: number;
  y: number;
  glyph: string;
  hue: Hue | undefined;
  level: number;
  order: number;
}

const LEAVES: Readonly<Record<Leaf, { glyph: string; hue: Hue | undefined; level: number }>> = {
  bud: { glyph: "•", hue: "leaf", level: 0.35 },
  turn: { glyph: "●", hue: "leaf", level: 0.7 },
  fold: { glyph: "●", hue: "bough", level: 0.6 },
  discard: { glyph: "○", hue: undefined, level: 0 },
};

function randomFrom(seed: string): () => number {
  let state = 2_166_136_261;
  for (const character of seed) state = Math.imul(state ^ character.codePointAt(0)!, 16_777_619) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function growCells(seed: string, history: readonly Leaf[], isRooted: boolean): { cells: Cell[]; height: number } {
  const random = randomFrom(seed);
  const recent = history.slice(-MAX_LEAVES);
  const leaves: Leaf[] = [...recent, ...Array<Leaf>(Math.max(0, MIN_LEAVES - recent.length)).fill("bud")];
  const height = leaves.length + 2;
  const cells: Cell[] = [];
  const add = (x: number, y: number, glyph: string, hue: Hue | undefined, level: number, order: number): void =>
    void cells.push({ x, y, glyph, hue, level, order });
  for (let x = 0; x <= CENTER; x += 1) {
    const rooted = x === 0 ? "╭" : x === CENTER ? "╯" : "─";
    const ground = x === CENTER ? "┴" : "─";
    if (isRooted) add(x, height, rooted, "ember", 0.5, x);
    else for (const at of new Set([x, 2 * CENTER - x])) add(at, height, ground, "ember", 0.2 + (0.3 * x) / CENTER, x);
  }
  const trunkOrder = (y: number): number => CENTER + 1 + (height - y) * 2;
  const trunkLevel = (y: number): number => 0.2 + (0.35 * (height - y)) / height;
  add(CENTER, height - 1, "│", "ember", trunkLevel(height - 1), trunkOrder(height - 1));
  let side = random() < 0.5 ? -1 : 1;
  leaves.forEach((leaf, index) => {
    const y = height - 2 - index;
    const taper = 1 - (index / leaves.length) * 0.6;
    const reach = MIN_REACH + Math.round(random() * (MAX_REACH - MIN_REACH) * taper);
    const start = trunkOrder(y);
    add(CENTER, y, side > 0 ? "├" : "┤", "ember", trunkLevel(y), start);
    for (let step = 1; step <= reach; step += 1) {
      const isTip = step === reach;
      const glyph = isTip ? (side > 0 ? "╯" : "╰") : "─";
      add(CENTER + side * step, y, glyph, "ember", 0.45 + (0.2 * step) / reach, start + step);
    }
    const { glyph, hue, level } = LEAVES[leaf];
    add(CENTER + side * reach, y - 1, glyph, hue, level, start + reach + 2);
    if (leaf !== "discard" && random() < 0.7) {
      add(CENTER + side * (reach + 1), y - 1, leaf === "bud" ? "·" : "•", hue, level - 0.2, start + reach + 4);
    }
    side = -side;
  });
  add(CENTER, 0, "╵", "ember", 0.6, trunkOrder(0));
  return { cells, height: height + 1 };
}

export interface BonsaiState {
  seed: string;
  leaves: readonly Leaf[];
  text: readonly string[];
  isRooted?: boolean;
}

export function growBonsai({ seed, leaves, text, isRooted = true }: BonsaiState, caps: TermCaps): Reveal {
  const { cells, height } = growCells(seed, leaves, isRooted);
  const last = Math.max(...cells.map(({ order }) => order));
  const top = Math.max(0, Math.floor((height - text.length) / 2));
  const rows = Array.from({ length: height }, (_, y) =>
    cells.filter((cell) => cell.y === y).toSorted((left, right) => left.x - right.x),
  );
  return (progress) => {
    const grown = easeOut(progress) * (last + 1);
    const written = Math.max(0, (progress - TEXT_STARTS_AT) / (1 - TEXT_STARTS_AT));
    return rows
      .map((row, y) => {
        let line = "";
        let column = 0;
        for (const { x, glyph, hue, level, order } of row) {
          if (order > grown) continue;
          const isYoung = progress < 1 && grown - order < last * YOUNG;
          line += " ".repeat(x - column);
          line += hue ? glow(caps, hue, isYoung ? 1 : level, glyph) : style(caps, "muted", glyph);
          column = x + 1;
        }
        const words = text[y - top];
        if (!words || written === 0) return line;
        const shown = truncateWidth(words, Math.ceil(easeOut(written) * displayWidth(words)), "");
        return truncateWidth(`${line}${" ".repeat(TEXT_COLUMN - column)}${shown}`, caps.columns - 1);
      })
      .join("\n");
  };
}
