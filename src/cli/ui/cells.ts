import { mix, type Rgb, type Scene } from "./scene.js";

type Paint = Rgb | undefined;

export interface SplashCell {
  glyph: string;
  front: Paint;
  back: Paint;
}

export interface Caption {
  row: number;
  letters: readonly { column: number; letter: string; color: Rgb; share: number }[];
}

const QUARTERS = [" ", "▘", "▝", "▀", "▖", "▌", "▞", "▛", "▗", "▚", "▐", "▜", "▄", "▙", "▟", "█"];
const SAME_COLOR = 10;
const CUBE = [0, 95, 135, 175, 215, 255];

export const PIXELS_PER_CELL = 2;

const distanceOf = (left: number, right: number): number =>
  Math.abs((left & 255) - (right & 255)) +
  Math.abs(((left >>> 8) & 255) - ((right >>> 8) & 255)) +
  Math.abs(((left >>> 16) & 255) - ((right >>> 16) & 255));

function average(pixels: readonly number[]): Rgb {
  const sum = (shift: number): number =>
    Math.round(pixels.reduce((total, pixel) => total + ((pixel >>> shift) & 255), 0) / pixels.length);
  return [sum(0), sum(8), sum(16)];
}

function toCell(quarters: readonly number[]): SplashCell {
  const visible = quarters.filter((pixel) => pixel >>> 24 > 127);
  if (visible.length === 0) return { glyph: " ", front: undefined, back: undefined };
  if (visible.length < quarters.length) {
    const mask = quarters.reduce((bits, pixel, index) => bits | (pixel >>> 24 > 127 ? 1 << index : 0), 0);
    return { glyph: QUARTERS[mask]!, front: average(visible), back: undefined };
  }
  let widest = 0;
  let [front, back] = [quarters[0]!, quarters[0]!];
  for (const left of quarters) {
    for (const right of quarters) {
      const distance = distanceOf(left, right);
      if (distance > widest) [widest, front, back] = [distance, left, right];
    }
  }
  if (widest <= SAME_COLOR) return { glyph: " ", front: undefined, back: average(quarters) };
  const isFront = quarters.map((pixel) => distanceOf(pixel, front) < distanceOf(pixel, back));
  const mask = isFront.reduce((bits, isSet, index) => bits | (isSet ? 1 << index : 0), 0);
  return {
    glyph: QUARTERS[mask]!,
    front: average(quarters.filter((_, index) => isFront[index])),
    back: average(quarters.filter((_, index) => !isFront[index])),
  };
}

export function toCells({ pixels, size }: Scene, caption: Caption): SplashCell[][] {
  const { columns, rows, width } = size;
  const cells = Array.from({ length: rows }, (_, row) =>
    Array.from({ length: columns }, (_, column) => {
      const start = row * 2 * width + column * 2;
      return toCell([pixels[start]!, pixels[start + 1]!, pixels[start + width]!, pixels[start + width + 1]!]);
    }),
  );
  const line = cells[caption.row]!;
  for (const { column, letter, color, share } of caption.letters) {
    const cell = line[column];
    if (!cell?.back || share === 0) continue;
    const back = cell.front ? mix(cell.back, cell.front, 0.5) : cell.back;
    line[column] = { glyph: letter, front: mix(back, color, share), back };
  }
  return cells;
}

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

export function encodeCells(
  cells: readonly (readonly SplashCell[])[],
  before: readonly (readonly string[])[] | undefined,
  isTruecolor: boolean,
): { text: string; painted: string[][] } {
  const known = new Map<string, string>();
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
