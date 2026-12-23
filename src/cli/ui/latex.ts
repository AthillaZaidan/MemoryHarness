import { LatexError, parseLatex, type MathNode } from "./latex-parser.js";
import { toScript, type AtomKind } from "./latex-symbols.js";
import { displayWidth } from "./width.js";

interface Box {
  lines: string[];
  width: number;
  baseline: number;
}

type ItemKind = AtomKind | "space" | "text" | "none";

const TALL_FENCES: Readonly<Record<string, { top: string; middle: string; bottom: string; center?: string }>> = {
  "(": { top: "⎛", middle: "⎜", bottom: "⎝" },
  ")": { top: "⎞", middle: "⎟", bottom: "⎠" },
  "[": { top: "⎡", middle: "⎢", bottom: "⎣" },
  "]": { top: "⎤", middle: "⎥", bottom: "⎦" },
  "{": { top: "⎧", middle: "⎪", bottom: "⎩", center: "⎨" },
  "}": { top: "⎫", middle: "⎪", bottom: "⎭", center: "⎬" },
  "|": { top: "│", middle: "│", bottom: "│" },
  "‖": { top: "║", middle: "║", bottom: "║" },
  "⌈": { top: "⎡", middle: "⎢", bottom: "⎢" },
  "⌉": { top: "⎤", middle: "⎥", bottom: "⎥" },
  "⌊": { top: "⎢", middle: "⎢", bottom: "⎣" },
  "⌋": { top: "⎥", middle: "⎥", bottom: "⎦" },
};

function kindOf(node: MathNode): ItemKind {
  switch (node.type) {
    case "atom":
      return node.kind;
    case "scripts":
    case "stack":
      return kindOf(node.base);
    case "space":
      return node.text === "" ? "none" : "space";
    case "text":
      return "text";
    default:
      return "ord";
  }
}

function isUnary(kind: ItemKind, before: ItemKind | undefined): boolean {
  if (kind !== "bin") return false;
  return before === undefined || ["bin", "rel", "open", "punct", "function", "big"].includes(before);
}

function gapBetween(left: ItemKind, right: ItemKind, isTight: boolean): string {
  if (left === "space" || right === "space" || left === "text" || right === "text") return "";
  if (isTight && [left, right].some((kind) => ["rel", "bin", "punct"].includes(kind))) return "";
  if (left === "rel" || right === "rel" || left === "bin" || right === "bin") return " ";
  if (left === "punct") return right === "close" ? "" : " ";
  if (["function", "big", "integral"].includes(left)) return right === "open" ? "" : " ";
  const isBeforeOperator = ["function", "big", "integral"].includes(right);
  return isBeforeOperator && left !== "open" ? " " : "";
}

function spacedItems(items: readonly MathNode[], isTight: boolean): { gap: string; node: MathNode }[] {
  let before: ItemKind | undefined;
  const spaced: { gap: string; node: MathNode }[] = [];
  for (const node of items) {
    let kind = kindOf(node);
    if (kind === "none") continue;
    if (isUnary(kind, before)) kind = "ord";
    const isAfterSign = before === "ord" && spaced.at(-1)?.node.type === "atom" && kind === "ord";
    spaced.push({ gap: before === undefined || isAfterSign ? "" : gapBetween(before, kind, isTight), node });
    before = kind;
  }
  return spaced;
}

function itemsOf(node: MathNode): readonly MathNode[] {
  return node.type === "row" ? node.items : [node];
}

function markText(text: string, mark: string): string {
  return [...text].map((character) => `${character}${mark}`).join("");
}

function isSingle(text: string): boolean {
  return displayWidth(text) <= 1 || /^[\p{L}\d.]+$/u.test(text);
}

function isLoose(node: MathNode): boolean {
  let depth = 0;
  return itemsOf(node).some((item, index) => {
    const kind = kindOf(item);
    if (kind === "open") depth += 1;
    if (kind === "close") depth -= 1;
    if (depth > 0) return false;
    if (item.type === "text") return item.text.includes(" ");
    return ["rel", "function", "big", "integral"].includes(kind) || (kind === "bin" && index > 0);
  });
}

function isBareProduct(node: MathNode, text: string): boolean {
  if (itemsOf(node).length < 2) return false;
  const isDifferential = /^[∂d]\p{L}\p{M}*[⁰-⁹²³]?$/u.test(text);
  const isApplication = /^\p{L}*\([^()]*\)$/u.test(text);
  return !isDifferential && !isApplication;
}

function scriptText(node: MathNode, position: "sup" | "sub"): string {
  const text = flatten(node, true);
  const mapped = toScript(text, position);
  if (mapped !== undefined) return mapped;
  const sign = position === "sup" ? "^" : "_";
  return [...text].length === 1 ? `${sign}${text}` : `${sign}(${text})`;
}

function flatten(node: MathNode, isTight = false): string {
  switch (node.type) {
    case "atom":
    case "text":
    case "space":
      return node.text;
    case "row":
      return spacedItems(node.items, isTight)
        .map(({ gap, node: item }) => `${gap}${flatten(item, isTight)}`)
        .join("");
    case "fraction": {
      const top = flatten(node.top, isTight);
      const bottom = flatten(node.bottom, isTight);
      if (!node.hasBar) return `${top} choose ${bottom}`;
      const needsParens = isLoose(node.bottom) || isBareProduct(node.bottom, bottom);
      return `${isLoose(node.top) ? `(${top})` : top}/${needsParens ? `(${bottom})` : bottom}`;
    }
    case "root": {
      const body = flatten(node.body, isTight);
      const index = node.index ? (toScript(flatten(node.index), "sup") ?? `${flatten(node.index)}`) : "";
      return `${index}√${isSingle(body) ? body : `(${body})`}`;
    }
    case "scripts": {
      const base = flatten(node.base, isTight);
      const isTall = !["atom", "row", "fence", "accent", "scripts"].includes(node.base.type);
      return [
        isTall ? `(${base})` : base,
        node.sub ? scriptText(node.sub, "sub") : "",
        node.sup ? scriptText(node.sup, "sup") : "",
      ].join("");
    }
    case "fence":
      return `${node.open}${flatten(node.body, isTight)}${node.close}`;
    case "grid": {
      const rows = node.rows.map(flattenRow);
      return rows.join("; ");
    }
    case "accent": {
      return markText(flatten(node.body, isTight), node.mark);
    }
    case "line":
      if (node.character !== "─") return flatten(node.body, isTight);
      return markText(flatten(node.body, isTight), node.side === "over" ? "\u0305" : "\u0332");
    case "stack": {
      const parts = [
        flatten(node.base, isTight),
        node.under ? scriptText(node.under, "sub") : "",
        node.over ? scriptText(node.over, "sup") : "",
      ];
      return parts.join("");
    }
  }
}

function flattenRow(cells: readonly MathNode[]): string {
  return cells
    .map((cell) => flatten(cell))
    .filter(Boolean)
    .join(" ")
    .trim();
}

function textBox(text: string): Box {
  return { lines: [text], width: displayWidth(text), baseline: 0 };
}

function padLine(line: string, width: number, align = "l"): string {
  const missing = Math.max(0, width - displayWidth(line));
  const left = align === "r" ? missing : align === "c" ? Math.floor(missing / 2) : 0;
  return `${" ".repeat(left)}${line}${" ".repeat(missing - left)}`;
}

function widen(box: Box, width: number, align = "c"): Box {
  return { ...box, width, lines: box.lines.map((line) => padLine(padLine(line, box.width), width, align)) };
}

function stackBoxes(boxes: readonly Box[], baselineOf: number, align = "c"): Box {
  const width = Math.max(...boxes.map((box) => box.width));
  const above = boxes.slice(0, baselineOf).reduce((total, { lines }) => total + lines.length, 0);
  return {
    width,
    lines: boxes.flatMap((box) => widen(box, width, align).lines),
    baseline: above + boxes[baselineOf]!.baseline,
  };
}

function joinBoxes(boxes: readonly Box[]): Box {
  const baseline = Math.max(0, ...boxes.map((box) => box.baseline));
  const below = Math.max(0, ...boxes.map((box) => box.lines.length - 1 - box.baseline));
  const lines = Array.from({ length: baseline + below + 1 }, (_, row) =>
    boxes
      .map((box) => padLine(box.lines[row - baseline + box.baseline] ?? "", box.width))
      .join(""),
  );
  return { lines, baseline, width: boxes.reduce((total, box) => total + box.width, 0) };
}

function fenceBox(delimiter: string, { lines, baseline }: Box): Box {
  const height = lines.length;
  const parts = TALL_FENCES[delimiter];
  if (!delimiter) return { lines: [""], width: 0, baseline: 0 };
  if (height === 1 || !parts) return textBox(delimiter);
  const center = height > 2 && parts.center ? Math.floor((height - 1) / 2) : -1;
  return {
    width: 1,
    baseline,
    lines: lines.map((_, row) => {
      if (row === center) return parts.center!;
      if (row === 0) return parts.top;
      return row === height - 1 ? parts.bottom : parts.middle;
    }),
  };
}

function layoutScripts(node: Extract<MathNode, { type: "scripts" }>, isTight: boolean): Box {
  const base = layout(node.base, isTight);
  const { sup, sub } = node;
  if (node.hasLimits) {
    const boxes = [...(sup ? [layout(sup, true)] : []), base, ...(sub ? [layout(sub, true)] : [])];
    return stackBoxes(boxes, sup ? 1 : 0);
  }
  const compact = (script: MathNode | undefined, position: "sup" | "sub"): string | undefined =>
    script ? toScript(flatten(script, true), position) : "";
  const upper = compact(sup, "sup");
  const lower = compact(sub, "sub");
  if (base.lines.length === 1 && upper !== undefined && lower !== undefined) {
    return joinBoxes([base, textBox(`${lower}${upper}`)]);
  }
  const supBox = sup ? layout(sup, true) : undefined;
  const subBox = sub ? layout(sub, true) : undefined;
  const width = Math.max(supBox?.width ?? 0, subBox?.width ?? 0);
  const blank = " ".repeat(width);
  const lines = [
    ...(supBox ? widen(supBox, width, "l").lines : []),
    ...base.lines.map(() => blank),
    ...(subBox ? widen(subBox, width, "l").lines : []),
  ];
  return joinBoxes([
    base,
    { lines, width, baseline: (supBox?.lines.length ?? 0) + base.baseline },
  ]);
}

function layoutRoot({ body, index }: Extract<MathNode, { type: "root" }>, isTight: boolean): Box {
  const inner = layout(body, isTight);
  const height = inner.lines.length;
  if (height === 1 && !index && isSingle(inner.lines[0]!)) return textBox(`√${inner.lines[0]!}`);
  const lines = [
    `${" ".repeat(height + 1)}${"_".repeat(inner.width)}`,
    ...inner.lines.map((line, row) => {
      const slope = `${" ".repeat(height - row)}╱${" ".repeat(row)}`;
      const sign = row === height - 1 ? `╲${slope.slice(1)}` : slope;
      return `${sign}${padLine(line, inner.width)}`;
    }),
  ];
  const root: Box = { lines, width: height + 1 + inner.width, baseline: inner.baseline + 1 };
  if (!index) return root;
  const label = layout(index, true);
  const degree = { ...label, baseline: label.lines.length + inner.lines.length - 1 - inner.baseline };
  const lifted = [...label.lines, ...inner.lines.map(() => " ".repeat(label.width))];
  return joinBoxes([{ ...degree, lines: lifted }, root]);
}

function layoutGrid({ rows, align, gap }: Extract<MathNode, { type: "grid" }>): Box {
  const boxes = rows.map((cells) => cells.map((cell) => layout(cell)));
  const count = Math.max(...rows.map((cells) => cells.length));
  const widths = Array.from({ length: count }, (_, column) =>
    Math.max(0, ...boxes.map((cells) => cells[column]?.width ?? 0)),
  );
  const isTall = boxes.some((cells) => cells.some(({ lines }) => lines.length > 1));
  const lines = boxes.flatMap((cells, row) => {
    const aligned = widths.flatMap((width, column) => {
      const isNewPair = gap === 0 && column > 0 && column % 2 === 0;
      const space = column === 0 ? "" : " ".repeat(isNewPair ? 3 : gap);
      const needsGap = gap === 0 && align === "rl" && column % 2 === 1;
      const cell = widen(cells[column] ?? textBox(""), width, align[column % align.length]);
      return [textBox(needsGap ? " " : space), cell];
    });
    const line = joinBoxes(aligned).lines;
    return row > 0 && isTall ? ["", ...line] : line;
  });
  const width = Math.max(...lines.map(displayWidth));
  return { lines, width, baseline: Math.floor((lines.length - 1) / 2) };
}

function layout(node: MathNode, isTight = false): Box {
  switch (node.type) {
    case "atom":
    case "text":
    case "space":
      return textBox(node.text);
    case "row":
      return joinBoxes(
        spacedItems(node.items, isTight).flatMap(({ gap, node: item }) => [
          textBox(gap),
          layout(item, isTight),
        ]),
      );
    case "fraction": {
      const top = layout(node.top, isTight);
      const bottom = layout(node.bottom, isTight);
      if (!node.hasBar) return stackBoxes([top, textBox(""), bottom], 1);
      const width = Math.max(top.width, bottom.width) + 2;
      return stackBoxes([top, textBox("─".repeat(width)), bottom], 1);
    }
    case "root":
      return layoutRoot(node, isTight);
    case "scripts":
      return layoutScripts(node, isTight);
    case "fence": {
      const body = layout(node.body, isTight);
      const isGrid = node.body.type === "grid" && body.lines.length > 1;
      const space = textBox(isGrid ? " " : "");
      const inner = isGrid || body.lines.length > 1 ? [space, body, space] : [body];
      return joinBoxes([fenceBox(node.open, body), ...inner, fenceBox(node.close, body)]);
    }
    case "grid":
      return layoutGrid(node);
    case "accent": {
      const body = layout(node.body, isTight);
      if (body.lines.length > 1) return body;
      return { ...body, lines: [markText(body.lines[0]!, node.mark)] };
    }
    case "line": {
      const body = layout(node.body, isTight);
      const width = Math.max(1, body.width);
      const isBrace = node.character !== "─";
      const over = isBrace ? `╭${"─".repeat(Math.max(0, width - 2))}╮` : "─".repeat(width);
      const under = isBrace ? `╰${"─".repeat(Math.max(0, width - 2))}╯` : "─".repeat(width);
      return node.side === "over"
        ? stackBoxes([textBox(over), body], 1)
        : stackBoxes([body, textBox(under)], 0);
    }
    case "stack": {
      const boxes = [
        ...(node.over ? [layout(node.over, true)] : []),
        layout(node.base, isTight),
        ...(node.under ? [layout(node.under, true)] : []),
      ];
      return stackBoxes(boxes, node.over ? 1 : 0);
    }
  }
}

function parseOrUndefined(source: string): MathNode | undefined {
  try {
    return parseLatex(source);
  } catch (error) {
    if (error instanceof LatexError) return undefined;
    throw error;
  }
}

export function renderInlineMath(source: string): string | undefined {
  const node = parseOrUndefined(source);
  return node && (flatten(node).trim() || undefined);
}

export function renderDisplayMath(source: string, maxWidth: number): string[] | undefined {
  const node = parseOrUndefined(source);
  if (!node) return undefined;
  const { lines, width } = layout(node);
  if (width <= maxWidth) return lines.map((line) => line.trimEnd());
  const rows = node.type === "grid" ? node.rows : [[node]];
  return rows.map(flattenRow);
}
