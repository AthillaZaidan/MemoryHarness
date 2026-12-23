import type { TermCaps } from "./caps.js";
import { growDrawing, type Cell } from "./growth.js";
import type { Reveal } from "./motion.js";

const ROWS = ["██", "██ ▄▄▄▄▄", "███▀▀▀▀██▄", "██ ▄██▄ ██", "██ ████ ██"];
const STEM_WIDTH = 2;
const SUN_TOP = 3;
const SUN_END = 7;
const TEXT_COLUMN = 14;

function placeCell(glyph: string, x: number, y: number): Cell {
  if (x < STEM_WIDTH) return { x, y, glyph, hue: "ember", level: 0.57, order: (ROWS.length - y) * 2 };
  if (y >= SUN_TOP && x < SUN_END) return { x, y, glyph, hue: "leaf", level: 0.71, order: 28 - y * 2 };
  return { x, y, glyph, hue: "bough", level: 0.43, order: 8 + x + y };
}

export function growLogo(text: readonly string[], caps: TermCaps): Reveal {
  const cells = ROWS.flatMap((row, y) =>
    [...row].flatMap((glyph, x) => (glyph === " " ? [] : [placeCell(glyph, x, y)])),
  );
  return growDrawing({ cells, height: ROWS.length, textColumn: TEXT_COLUMN, text }, caps);
}
