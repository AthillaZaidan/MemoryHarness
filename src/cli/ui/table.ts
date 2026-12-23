import { style, type StyleName, type TermCaps } from "./caps.js";
import { displayWidth, stripAnsi } from "./width.js";

export type RenderCell = (text: string, width: number, styles: readonly StyleName[]) => string;
type Align = "left" | "right" | "center";

export interface TableOptions {
  caps: TermCaps;
  width: number;
  renderCell: RenderCell;
}

const GAP = "  ";
const HEADER: readonly StyleName[] = ["bold", "accent"];
const BODY: readonly StyleName[] = [];
const DELIMITER = /^:?-+:?$/;

export function splitRow(row: string): string[] {
  const cells: string[] = [];
  let cell = "";
  const text = row.trim().replace(/^\|/, "");
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (character === "\\" && index + 1 < text.length) {
      index += 1;
      cell += text[index] === "|" ? "|" : `\\${text[index]}`;
    } else if (character === "|") {
      cells.push(cell.trim());
      cell = "";
    } else cell += character;
  }
  return cell.trim() ? [...cells, cell.trim()] : cells;
}

function readAligns(row: string | undefined): Align[] | undefined {
  if (row === undefined) return undefined;
  const cells = splitRow(row);
  if (cells.length === 0 || !cells.every((cell) => DELIMITER.test(cell))) return undefined;
  return cells.map((cell) => (!cell.endsWith(":") ? "left" : cell.startsWith(":") ? "center" : "right"));
}

function pad(text: string, width: number, align: Align): string {
  const room = Math.max(0, width - displayWidth(text));
  const before = align === "right" ? room : align === "center" ? Math.floor(room / 2) : 0;
  return `${" ".repeat(before)}${text}${" ".repeat(room - before)}`;
}

const widest = (text: string): number => Math.max(...text.split("\n").map(displayWidth));
const longestWord = (text: string): number => Math.max(...stripAnsi(text).split(/\s+/).map(displayWidth));

function fitColumns(natural: readonly number[], least: readonly number[], room: number): number[] | undefined {
  const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);
  if (sum(least) > room) return undefined;
  const widths = [...natural];
  for (let excess = sum(widths) - room; excess > 0; excess -= 1) {
    let widestColumn = -1;
    widths.forEach((width, column) => {
      if (width > least[column]! && (widestColumn < 0 || width > widths[widestColumn]!)) widestColumn = column;
    });
    widths[widestColumn]! -= 1;
  }
  return widths;
}

export function renderTable(rows: readonly string[], { caps, width, renderCell }: TableOptions): string[] | undefined {
  const aligns = readAligns(rows[1]);
  if (!aligns) return undefined;
  const header = splitRow(rows[0]!);
  const count = header.length;
  if (count !== aligns.length) return undefined;
  const body = rows.slice(2).map((row) => {
    const cells = splitRow(row);
    return Array.from({ length: count }, (_, column) => (cells[column] ?? "").replace(/<br\s*\/?>/gi, "\n"));
  });
  const whole = [
    header.map((cell) => renderCell(cell, Number.POSITIVE_INFINITY, HEADER)),
    ...body.map((row) => row.map((cell) => renderCell(cell, Number.POSITIVE_INFINITY, BODY))),
  ];
  const measure = (of: (text: string) => number): number[] =>
    header.map((_, column) => Math.max(1, ...whole.map((row) => of(row[column]!))));
  const widths = fitColumns(measure(widest), measure(longestWord), width - GAP.length * (count - 1));
  const rule = (length: number, glyph: string): string => style(caps, "muted", glyph.repeat(length));

  if (!widths) {
    const separator = rule(Math.min(width, 24), "╌");
    return body.flatMap((row, index) => [
      ...(index > 0 ? [separator] : []),
      ...row.flatMap((cell, column) => {
        const label = renderCell(header[column]!, width, HEADER);
        const value = renderCell(cell, Math.max(8, width - 2), BODY);
        const isShort = !value.includes("\n") && displayWidth(label) + displayWidth(value) + 2 <= width;
        if (!cell) return [];
        if (isShort) return [label ? `${label}  ${value}` : value];
        return [...(label ? label.split("\n") : []), ...value.split("\n").map((line) => `  ${line}`)];
      }),
    ]);
  }

  const layRow = (cells: readonly string[], styles: readonly StyleName[]): string[] => {
    const columns = cells.map((cell, column) => renderCell(cell, widths[column]!, styles).split("\n"));
    const height = Math.max(...columns.map((lines) => lines.length));
    return Array.from({ length: height }, (_, line) =>
      columns.map((lines, column) => pad(lines[line] ?? "", widths[column]!, aligns[column]!)).join(GAP).trimEnd(),
    );
  };
  const shown = body.map((row) => layRow(row, BODY));
  const isWrapped = shown.some((lines) => lines.length > 1);
  const total = widths.reduce((sum, value) => sum + value, GAP.length * (count - 1));
  return [
    ...(header.some(Boolean) ? layRow(header, HEADER) : []),
    widths.map((length) => rule(length, "─")).join(GAP),
    ...shown.flatMap((lines, index) => (isWrapped && index > 0 ? [rule(total, "╌"), ...lines] : lines)),
  ];
}
