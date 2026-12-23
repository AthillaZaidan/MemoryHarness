import {
  ACCENTS,
  applyFont,
  FONT_COMMANDS,
  FUNCTIONS,
  IGNORED_COMMANDS,
  SPACES,
  SYMBOLS,
  type AtomKind,
} from "./latex-symbols.js";

export type MathNode =
  | { type: "atom"; text: string; kind: AtomKind }
  | { type: "text"; text: string }
  | { type: "space"; text: string }
  | { type: "row"; items: MathNode[] }
  | { type: "fraction"; top: MathNode; bottom: MathNode; hasBar: boolean }
  | { type: "root"; body: MathNode; index?: MathNode }
  | { type: "scripts"; base: MathNode; sup?: MathNode; sub?: MathNode; hasLimits: boolean }
  | { type: "fence"; open: string; close: string; body: MathNode }
  | { type: "grid"; rows: MathNode[][]; align: string; gap: number }
  | { type: "accent"; body: MathNode; mark: string }
  | { type: "line"; body: MathNode; side: "over" | "under"; character: string }
  | { type: "stack"; base: MathNode; over?: MathNode; under?: MathNode };

export class LatexError extends Error {}

type Token = { type: "command" | "character"; value: string; start: number; end: number };

const MAX_DEPTH = 40;
const TEXT_COMMANDS: ReadonlySet<string> = new Set([
  "text",
  "textrm",
  "textbf",
  "textit",
  "texttt",
  "textsf",
  "textnormal",
  "mbox",
  "hbox",
]);
const FRACTIONS: ReadonlySet<string> = new Set(["frac", "dfrac", "tfrac", "cfrac"]);
const BINOMIALS: ReadonlySet<string> = new Set(["binom", "dbinom", "tbinom"]);
const MATRICES: Readonly<Record<string, readonly [string, string]>> = {
  matrix: ["", ""],
  smallmatrix: ["", ""],
  pmatrix: ["(", ")"],
  bmatrix: ["[", "]"],
  Bmatrix: ["{", "}"],
  vmatrix: ["|", "|"],
  Vmatrix: ["‖", "‖"],
};
const LINED_UP: ReadonlySet<string> = new Set([
  "align",
  "aligned",
  "alignat",
  "alignedat",
  "split",
  "eqnarray",
  "flalign",
]);
const STACKED: ReadonlySet<string> = new Set([
  "equation",
  "gather",
  "gathered",
  "multline",
  "displaymath",
  "math",
]);
const CHARACTERS: Readonly<Record<string, { text: string; kind: AtomKind }>> = {
  "+": { text: "+", kind: "bin" },
  "-": { text: "−", kind: "bin" },
  "*": { text: "∗", kind: "bin" },
  "=": { text: "=", kind: "rel" },
  "<": { text: "<", kind: "rel" },
  ">": { text: ">", kind: "rel" },
  ":": { text: ":", kind: "rel" },
  "(": { text: "(", kind: "open" },
  "[": { text: "[", kind: "open" },
  ")": { text: ")", kind: "close" },
  "]": { text: "]", kind: "close" },
  ",": { text: ",", kind: "punct" },
  ";": { text: ";", kind: "punct" },
};
const NEGATIONS: Readonly<Record<string, string>> = { "=": "≠", "∈": "∉", "≡": "≢", "∼": "≁" };

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const pattern = /\\(?:[A-Za-z]+\*?|[^])|%[^\n]*|\s+|[^]/gu;
  for (const { 0: raw, index: start } of source.matchAll(pattern)) {
    const end = start + raw.length;
    if (raw.startsWith("%")) continue;
    if (raw.length > 1 && raw.startsWith("\\")) {
      const isStarred = /^\\(?:operatorname|tag|hspace)\*$/.test(raw);
      const value = raw.slice(1, isStarred ? -1 : undefined);
      if (!isStarred && value.length > 1 && value.endsWith("*")) {
        tokens.push({ type: "command", value: value.slice(0, -1), start, end: end - 1 });
        tokens.push({ type: "character", value: "*", start: end - 1, end });
      } else tokens.push({ type: "command", value: /^\s$/.test(value) ? " " : value, start, end });
      continue;
    }
    tokens.push({ type: "character", value: /^\s/.test(raw) ? " " : raw, start, end });
  }
  return tokens;
}

export function rowOf(items: MathNode[]): MathNode {
  return items.length === 1 ? items[0]! : { type: "row", items };
}

class LatexParser {
  private readonly source: string;
  private readonly tokens: Token[];
  private position = 0;
  private depth = 0;
  private font = "";

  constructor(source: string) {
    this.source = source;
    this.tokens = tokenize(source);
  }

  parse(): MathNode {
    const rows = this.parseRows(() => this.current === undefined);
    if (rows.length === 1 && rows[0]!.length === 1) return rows[0]![0]!;
    const isLinedUp = rows.some((cells) => cells.length > 1);
    return { type: "grid", rows, align: isLinedUp ? "rl" : "c", gap: 0 };
  }

  private get current(): Token | undefined {
    return this.tokens[this.position];
  }

  private is(type: Token["type"], value: string): boolean {
    return this.current?.type === type && this.current.value === value;
  }

  private take(): Token {
    const token = this.current;
    if (!token) throw new LatexError("the formula ends too early");
    this.position += 1;
    return token;
  }

  private skipSpaces(): void {
    while (this.is("character", " ")) this.position += 1;
  }

  private expect(value: string): void {
    this.skipSpaces();
    if (!this.is("character", value)) throw new LatexError(`expected ${value}`);
    this.position += 1;
  }

  private parseRows(isEnd: () => boolean): MathNode[][] {
    const rows: MathNode[][] = [[]];
    for (;;) {
      const cell = this.parseItems(
        () => isEnd() || this.is("character", "&") || this.is("command", "\\"),
      );
      rows.at(-1)!.push(rowOf(cell));
      if (isEnd()) break;
      if (this.take().value === "&") continue;
      if (this.is("character", "[")) this.readOptional();
      rows.push([]);
    }
    const isBlank = (cells: MathNode[]): boolean =>
      cells.every((cell) => cell.type === "row" && cell.items.length === 0);
    if (rows.length > 1 && isBlank(rows.at(-1)!)) rows.pop();
    return rows;
  }

  private parseItems(isEnd: () => boolean): MathNode[] {
    const items: MathNode[] = [];
    for (;;) {
      if (isEnd()) return items;
      if (!this.current) throw new LatexError("a group is not closed");
      const item = this.parseItem(items);
      if (item) items.push(item);
    }
  }

  private parseItem(before: MathNode[]): MathNode | undefined {
    if (this.is("character", " ")) {
      this.position += 1;
      return undefined;
    }
    if (this.is("character", "^") || this.is("character", "_") || this.is("character", "'")) {
      const previous = before.at(-1);
      const isAttachable = previous && previous.type !== "space";
      if (isAttachable) before.pop();
      return this.parseScripts(isAttachable ? previous : { type: "row", items: [] });
    }
    return this.parseAtom();
  }

  private parseScripts(base: MathNode): MathNode {
    let sup: MathNode | undefined;
    let sub: MathNode | undefined;
    let primes = "";
    for (;;) {
      const mark = this.position;
      this.skipSpaces();
      if (this.is("character", "'")) {
        this.position += 1;
        primes += "′";
      } else if (this.is("character", "^") && !sup) {
        this.position += 1;
        sup = this.parseArgument();
      } else if (this.is("character", "_") && !sub) {
        this.position += 1;
        sub = this.parseArgument();
      } else {
        this.position = mark;
        break;
      }
    }
    if (this.is("character", "^") || this.is("character", "_")) {
      throw new LatexError("a symbol has two scripts of one kind");
    }
    if (primes) {
      const prime: MathNode = { type: "atom", text: primes, kind: "ord" };
      sup = sup ? { type: "row", items: [prime, sup] } : prime;
    }
    const isLimited =
      (base.type === "atom" && base.kind === "big") ||
      (base.type === "atom" && base.kind === "function" && this.hasLimits(base.text)) ||
      base.type === "stack";
    return { type: "scripts", base, sup, sub, hasLimits: isLimited };
  }

  private hasLimits(text: string): boolean {
    return [...FUNCTIONS.values()].some((entry) => entry.text === text && entry.hasLimits);
  }

  private parseArgument(): MathNode {
    this.skipSpaces();
    return this.is("character", "{") ? this.parseGroup() : this.parseAtom();
  }

  private parseGroup(): MathNode {
    this.expect("{");
    this.enter();
    const items = this.parseItems(() => this.is("character", "}"));
    this.position += 1;
    this.depth -= 1;
    return rowOf(items);
  }

  private enter(): void {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) throw new LatexError("the formula is nested too deeply");
  }

  private readRaw(): string {
    this.expect("{");
    const start = this.current?.start ?? this.source.length;
    for (let depth = 1; ; ) {
      const token = this.take();
      if (token.type !== "character") continue;
      if (token.value === "{") depth += 1;
      if (token.value === "}") depth -= 1;
      if (depth === 0) return this.source.slice(start, token.start);
    }
  }

  private readOptional(): MathNode | undefined {
    this.skipSpaces();
    if (!this.is("character", "[")) return undefined;
    this.position += 1;
    const items = this.parseItems(() => this.is("character", "]"));
    this.position += 1;
    return rowOf(items);
  }

  private parseAtom(): MathNode {
    const token = this.take();
    if (token.type === "command") return this.parseCommand(token.value);
    const { value } = token;
    if (value === "{") {
      this.position -= 1;
      return this.parseGroup();
    }
    if (["}", "&", "^", "_"].includes(value)) throw new LatexError(`unexpected ${value}`);
    if (value === "~") return { type: "space", text: " " };
    const known = CHARACTERS[value];
    if (known) return { type: "atom", ...known };
    if (/^\d$/.test(value)) return this.parseNumber(value);
    return { type: "atom", text: applyFont(this.font, value), kind: "ord" };
  }

  private parseNumber(first: string): MathNode {
    let text = applyFont(this.font, first);
    if (this.isScriptArgument()) return { type: "atom", text, kind: "ord" };
    while (this.current?.type === "character" && /^[\d.]$/.test(this.current.value)) {
      const next = this.tokens[this.position + 1];
      if (this.current.value === "." && !/^\d$/.test(next?.value ?? "")) break;
      text += applyFont(this.font, this.take().value);
    }
    return { type: "atom", text, kind: "ord" };
  }

  private isScriptArgument(): boolean {
    const before = this.tokens[this.position - 2];
    return before?.type === "character" && (before.value === "^" || before.value === "_");
  }

  private parseCommand(name: string): MathNode {
    const symbol = SYMBOLS.get(name);
    if (symbol) return { type: "atom", ...symbol };
    const known = FUNCTIONS.get(name);
    if (known) return { type: "atom", text: known.text, kind: "function" };
    if (SPACES[name] !== undefined) return { type: "space", text: SPACES[name] };
    if (IGNORED_COMMANDS.has(name)) return { type: "space", text: "" };
    if (FONT_COMMANDS.has(name)) return this.parseWithFont(name);
    if (TEXT_COMMANDS.has(name)) return this.parseText();
    if (ACCENTS[name]) return this.parseAccent(ACCENTS[name]);
    if (FRACTIONS.has(name) || BINOMIALS.has(name)) {
      const top = this.parseArgument();
      const bottom = this.parseArgument();
      const hasBar = FRACTIONS.has(name);
      const fraction: MathNode = { type: "fraction", top, bottom, hasBar };
      return hasBar ? fraction : { type: "fence", open: "(", close: ")", body: fraction };
    }
    switch (name) {
      case "sqrt": {
        const index = this.readOptional();
        return { type: "root", index, body: this.parseArgument() };
      }
      case "left":
        return this.parseFence();
      case "begin":
        return this.parseEnvironment();
      case "operatorname":
        return { type: "atom", text: this.readRaw().replace(/\\[,;: ]/g, " "), kind: "function" };
      case "overline":
        return this.parseLine("over", "─");
      case "underline":
        return this.parseLine("under", "─");
      case "overbrace":
        return this.parseLine("over", "⏞");
      case "underbrace":
        return this.parseLine("under", "⏟");
      case "overset":
      case "stackrel": {
        const over = this.parseArgument();
        return { type: "stack", over, base: this.parseArgument() };
      }
      case "underset": {
        const under = this.parseArgument();
        return { type: "stack", under, base: this.parseArgument() };
      }
      case "xrightarrow":
      case "xleftarrow": {
        const under = this.readOptional();
        const arrow = name === "xrightarrow" ? "→" : "←";
        const over = this.parseArgument();
        return { type: "stack", over, under, base: { type: "atom", text: arrow, kind: "rel" } };
      }
      case "not":
        return this.parseNegation();
      case "pmod":
        return this.parseModulo();
      case "tag":
        return { type: "text", text: `  (${this.readRaw()})` };
      case "boxed":
      case "mathop":
      case "mathrel":
      case "mathbin":
      case "substack":
        return this.parseArgument();
      case "label":
      case "color":
      case "hspace":
      case "vspace":
        this.readRaw();
        return { type: "space", text: "" };
      case "textcolor":
        this.readRaw();
        return this.parseArgument();
      default:
        throw new LatexError(`unknown command \\${name}`);
    }
  }

  private parseWithFont(font: string): MathNode {
    const outer = this.font;
    this.font = font;
    const start = this.position;
    const body = this.parseArgument();
    this.font = outer;
    const isWord = /^\s*\{[A-Za-z]{2,}\}$/.test(
      this.source.slice(this.tokens[start]!.start, this.tokens[this.position - 1]!.end),
    );
    const isUpright = font === "mathrm" || font === "mathsf" || font === "mathtt";
    if (!isWord || !isUpright || body.type !== "row") return body;
    const text = body.items.map((item) => (item.type === "atom" ? item.text : "")).join("");
    return { type: "atom", text, kind: "ord" };
  }

  private parseText(): MathNode {
    const text = this.readRaw()
      .replace(/\\([$%&#_{} ])/g, "$1")
      .replace(/\$([^$]*)\$/g, "$1")
      .replace(/\s+/g, " ");
    return { type: "text", text };
  }

  private parseAccent(mark: string): MathNode {
    return { type: "accent", body: this.parseArgument(), mark };
  }

  private parseLine(side: "over" | "under", character: string): MathNode {
    const line: MathNode = { type: "line", body: this.parseArgument(), side, character };
    return character === "─" ? line : { type: "stack", base: line };
  }

  private parseNegation(): MathNode {
    const target = this.parseArgument();
    if (target.type !== "atom") throw new LatexError("\\not needs a symbol");
    return { ...target, text: NEGATIONS[target.text] ?? `${target.text}\u0338` };
  }

  private parseModulo(): MathNode {
    const mod: MathNode = { type: "text", text: "mod " };
    const body: MathNode = { type: "row", items: [mod, this.parseArgument()] };
    return {
      type: "row",
      items: [{ type: "space", text: " " }, { type: "fence", open: "(", close: ")", body }],
    };
  }

  private readDelimiter(): string {
    this.skipSpaces();
    const { type, value } = this.take();
    if (type === "character") return value === "." ? "" : value;
    const symbol = SYMBOLS.get(value);
    if (!symbol) throw new LatexError(`unknown delimiter \\${value}`);
    return symbol.text;
  }

  private parseFence(): MathNode {
    const open = this.readDelimiter();
    this.enter();
    const items = this.parseItems(() => this.is("command", "right"));
    this.depth -= 1;
    this.position += 1;
    return { type: "fence", open, close: this.readDelimiter(), body: rowOf(items) };
  }

  private parseEnvironment(): MathNode {
    const name = this.readRaw().replace(/\*$/, "");
    let columns = "";
    if (name === "array") columns = this.readRaw().replace(/[^lcr]/g, "");
    if (name === "alignat" || name === "alignedat") this.readRaw();
    this.enter();
    const rows = this.parseRows(() => this.is("command", "end"));
    this.depth -= 1;
    this.position += 1;
    if (this.readRaw().replace(/\*$/, "") !== name) throw new LatexError(`${name} is not closed`);
    const delimiters = MATRICES[name];
    if (delimiters) {
      const [open, close] = delimiters;
      return { type: "fence", open, close, body: { type: "grid", rows, align: "c", gap: 2 } };
    }
    if (name === "cases" || name === "dcases") {
      const body: MathNode = { type: "grid", rows, align: "l", gap: 2 };
      return { type: "fence", open: "{", close: "", body };
    }
    if (name === "array") return { type: "grid", rows, align: columns || "c", gap: 2 };
    if (LINED_UP.has(name)) return { type: "grid", rows, align: "rl", gap: 0 };
    if (STACKED.has(name)) return { type: "grid", rows, align: "c", gap: 0 };
    throw new LatexError(`unknown environment ${name}`);
  }
}

export function parseLatex(source: string): MathNode {
  return new LatexParser(source).parse();
}
