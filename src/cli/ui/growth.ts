import { style, type TermCaps } from "./caps.js";
import { easeOut, glow, type Hue, type Reveal } from "./motion.js";
import { displayWidth, truncateWidth } from "./width.js";

const YOUNG = 0.06;
const TEXT_STARTS_AT = 0.35;

export interface Cell {
  x: number;
  y: number;
  glyph: string;
  hue: Hue | undefined;
  level: number;
  order: number;
}

export interface Drawing {
  cells: readonly Cell[];
  height: number;
  textColumn: number;
  text: readonly string[];
}

export function growDrawing({ cells, height, textColumn, text }: Drawing, caps: TermCaps): Reveal {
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
        return truncateWidth(`${line}${" ".repeat(textColumn - column)}${shown}`, caps.columns - 1);
      })
      .join("\n");
  };
}
