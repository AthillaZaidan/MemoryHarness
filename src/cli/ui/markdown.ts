import { layoutWidth, style, type StyleName, type TermCaps } from "./caps.js";
import { renderDisplayMath, renderInlineMath } from "./latex.js";
import { displayWidth, StreamSanitizer } from "./width.js";

export const MAX_PROSE_WIDTH = 100;
export const MAX_HELD_CHARACTERS = 80;
const MAX_LINK_CHARACTERS = 2_000;
const MAX_INLINE_MATH_CHARACTERS = 400;
const MAX_DISPLAY_MATH_CHARACTERS = 8_000;

export interface MarkdownOptions {
  caps: TermCaps;
  width?: number;
}

type LineMode = "head" | "prose" | "raw" | "table" | "fence-info";
type StyleSet = readonly StyleName[];

interface Segment {
  text: string;
  styles: StyleSet;
}

interface Fence {
  marker: string;
  length: number;
}

const UNDECIDED_HEAD = /^[ \t]*(?:#{1,6}|[-*+]|\d{1,9}[.)]?|`{1,2}|~{1,2})?$/;
const FENCE_HEAD = /^[ \t]*(`{3,}|~{3,})/;
const HEADING_HEAD = /^[ \t]*(#{1,6})[ \t]$/;
const LIST_HEAD = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]$/;
const INDENTED_CODE_HEAD = /^(?: {4}|\t)/;
const CLOSED_CODE = /^(`+)(?!`)([^]*?[^`])\1$/;
const CLOSED_BOLD = /^\*\*(\S|\S[^]*?\S)\*\*$/;
const OPEN_LINK = /^\[(?:[^[\]]*|[^[\]]+\](?:\([^\s()]*)?)$/;
const CLOSED_LINK = /^\[([^[\]]+)\]\(([^\s()]+)\)$/;
const LINK_TARGET = /^(?:[a-z][a-z+.-]*:|[#/.]|[^/]*[./])/i;
const BREAKS_ANYWHERE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const TABLE_MATH = /(`+)[^`]+\1|(?<![\p{L}\d\\$])\$(?![\s$])((?:[^$\\`|]|\\[^|])*?[^\s\\])\$(?![\p{L}\d$])/gu;
const NO_STYLES: StyleSet = [];

interface ClosedMath {
  source: string;
  isDisplay: boolean;
}

function readClosedMath(held: string): ClosedMath | undefined {
  const isDisplay = held.startsWith("$$") || held.startsWith("\\[");
  const isDollar = held.startsWith("$");
  const opener = isDollar && !isDisplay ? "$" : held.slice(0, 2);
  const closer = isDollar ? opener : isDisplay ? "\\]" : "\\)";
  if (held.length <= opener.length + closer.length || !held.endsWith(closer)) return undefined;
  const source = held.slice(opener.length, -closer.length);
  const isEscaped = /(?:^|[^\\])(?:\\\\)*\\$/.test(source.slice(-20));
  if (!source.trim() || isEscaped) return undefined;
  if (isDollar && !isDisplay && /^\s|\s$/.test(source)) return undefined;
  return { source, isDisplay };
}

function describeLink(label: string, target: string): { text: string; address?: string } {
  const text = label.replace(/^`+|`+$/g, "") || target;
  const line = /#L(\d+)/.exec(target)?.[1];
  if (/^https?:/i.test(target)) return text === target ? { text } : { text, address: target };
  return { text: line && !/:\d+$/.test(text) ? `${text}:${line}` : text };
}

function readFence(head: string): Fence | undefined {
  const run = FENCE_HEAD.exec(head)?.[1];
  if (!run) return undefined;
  const marker = run[0]!;
  const info = head.slice(head.indexOf(run) + run.length);
  return marker === "`" && info.includes("`") ? undefined : { marker, length: run.length };
}

export class StreamingMarkdownRenderer {
  private readonly caps: TermCaps;
  private readonly maxWidth: number | undefined;
  private readonly sanitizer = new StreamSanitizer();
  private output = "";
  private mode: LineMode = "head";
  private head = "";
  private fence: Fence | undefined;
  private isInList = false;
  private held = "";
  private lineStyles: StyleSet = NO_STYLES;
  private segments: Segment[] = [];
  private spaces = "";
  private hanging = "";
  private hangingWidth = 0;
  private column = 0;
  private isAfterBlock = false;
  private isAfterTallBlock = false;

  constructor(options: MarkdownOptions) {
    this.caps = options.caps;
    this.maxWidth = options.width;
  }

  push(chunk: string): string {
    for (const character of this.sanitizer.push(chunk)) this.accept(character);
    return this.takeOutput();
  }

  end(): string {
    this.finishLine();
    this.sanitizer.reset();
    this.fence = undefined;
    this.isInList = false;
    return this.takeOutput();
  }

  private get width(): number {
    return Math.min(this.maxWidth ?? layoutWidth(this.caps), this.proseLimit);
  }

  private get proseLimit(): number {
    return this.caps.isTTY || this.maxWidth !== undefined
      ? MAX_PROSE_WIDTH
      : Number.POSITIVE_INFINITY;
  }

  private takeOutput(): string {
    const { output } = this;
    this.output = "";
    return output;
  }

  private get hasMath(): boolean {
    return this.caps.unicode && this.caps.isTTY;
  }

  private get isHoldingDisplayMath(): boolean {
    return this.held.startsWith("$$") || this.held.startsWith("\\[");
  }

  private accept(character: string): void {
    if (character === "\n" && this.mode === "prose" && this.canHoldNewline()) {
      this.held += character;
      return;
    }
    if (character === "\n") {
      this.finishLine();
      this.output += "\n";
      return;
    }
    switch (this.mode) {
      case "raw":
        this.output += character;
        return;
      case "table":
        this.head += character;
        return;
      case "prose":
        this.acceptInline(character);
        return;
      case "fence-info":
        this.head += character;
        return;
      case "head":
        this.head += character;
        if (this.isHeadUndecided()) return;
        this.openLine();
    }
  }

  private isHeadUndecided(): boolean {
    if (!this.fence) return UNDECIDED_HEAD.test(this.head);
    const content = this.head.trim();
    return [...content].every((character) => character === this.fence!.marker);
  }

  private openLine(): void {
    const { head } = this;
    if (!this.fence && FENCE_HEAD.test(head)) {
      this.mode = "fence-info";
      return;
    }
    const isIndentedCode = !this.isInList && INDENTED_CODE_HEAD.test(head);
    const heading = HEADING_HEAD.exec(head);
    const list = LIST_HEAD.exec(head);
    const isTable = head.trimStart().startsWith("|");
    if (isTable && !this.fence && this.hasMath) {
      this.mode = "table";
      return;
    }
    if (this.fence || isTable || (isIndentedCode && !list && !heading)) {
      this.mode = "raw";
      this.output += head;
      this.head = "";
      return;
    }
    if (heading) this.openHeading(heading[1]!);
    else if (list) this.openListItem(list[1]!, list[2]!);
    else if (head.trimStart().startsWith(">")) this.openQuote(head);
    else this.openParagraph(head);
    this.head = "";
  }

  private openHeading(marker: string): void {
    this.isInList = false;
    if (!this.caps.color) {
      this.startProse(`${marker} `, "", NO_STYLES);
      return;
    }
    const isTitle = marker.length === 1;
    this.startProse("", "", isTitle ? ["bold", "underline", "accent"] : ["bold", "accent"]);
  }

  private openListItem(indent: string, marker: string): void {
    this.isInList = true;
    const isBullet = !/\d/.test(marker);
    const shown = isBullet && this.caps.color && this.caps.unicode ? "•" : marker;
    const prefix = `${indent}${style(this.caps, "accent", shown)} `;
    this.startProse(prefix, " ".repeat(displayWidth(prefix)), NO_STYLES);
  }

  private openQuote(head: string): void {
    this.isInList = false;
    const indent = /^[ \t]*/.exec(head)![0];
    const bar = this.caps.color && this.caps.unicode ? "│" : ">";
    const prefix = `${indent}${style(this.caps, "muted", bar)}`;
    this.startProse(prefix, `${prefix} `, this.caps.color ? ["muted"] : NO_STYLES);
  }

  private openParagraph(head: string): void {
    const indent = /^[ \t]*/.exec(head)![0];
    if (!indent) this.isInList = false;
    this.startProse(indent, indent, NO_STYLES);
    for (const character of head.slice(indent.length)) this.acceptInline(character);
  }

  private startProse(prefix: string, hanging: string, styles: StyleSet): void {
    this.mode = "prose";
    this.output += prefix;
    this.column = displayWidth(prefix);
    this.hanging = hanging;
    this.hangingWidth = Math.max(displayWidth(hanging), this.column);
    this.lineStyles = styles;
  }

  private settleHeld(): void {
    while (this.held) {
      if (CLOSED_CODE.test(this.held)) this.emitCode();
      else if (!this.emitClosedMath()) this.releaseHeld();
    }
  }

  private finishLine(): void {
    this.settleHeld();
    if (this.mode === "fence-info") this.finishFenceOpening();
    else if (this.mode === "table") this.output += this.renderTableMath(this.head);
    else if (this.mode === "head" && this.head) this.finishShortLine();
    if (this.mode === "prose") {
      this.settleHeld();
      this.commitWord();
    }
    this.mode = "head";
    this.head = "";
    this.spaces = "";
    this.isAfterBlock = false;
  }

  private finishFenceOpening(): void {
    this.fence = readFence(this.head);
    if (this.fence) this.output += style(this.caps, "muted", this.head);
    else this.openParagraph(this.head);
  }

  private finishShortLine(): void {
    const content = this.head.trim();
    if (this.fence) {
      const isClosing = content.length >= this.fence.length;
      if (isClosing) this.fence = undefined;
      this.output += isClosing ? style(this.caps, "muted", this.head) : this.head;
    } else if (content) {
      this.openParagraph(this.head);
    }
  }

  private canHoldNewline(): boolean {
    if (!this.isHoldingDisplayMath) return false;
    return !/\n[ \t]*$/.test(this.held) || /^(?:\$\$|\\\[)\s*$/.test(this.held);
  }

  private canOpenMath(): boolean {
    return this.hasMath && !/[\p{L}\d$\\]$/u.test(this.segments.at(-1)?.text ?? "");
  }

  private acceptInline(character: string): void {
    if (!this.held) {
      const isMarker = this.caps.color && (character === "`" || character === "*" || character === "[");
      const isMath = (character === "$" && this.canOpenMath()) || (character === "\\" && this.hasMath);
      if (isMarker || isMath) this.held = character;
      else this.addToWord(character, this.lineStyles);
      return;
    }
    if (this.held.startsWith("[")) {
      this.acceptLink(character);
      return;
    }
    if (this.held.startsWith("$") || this.held.startsWith("\\")) {
      this.acceptMath(character);
      return;
    }
    if (this.held.startsWith("`")) {
      if (character !== "`" && CLOSED_CODE.test(this.held)) {
        this.emitCode();
        this.acceptInline(character);
        return;
      }
      this.held += character;
    } else {
      const isUnopened =
        (this.held === "*" && character !== "*") || (this.held === "**" && /\s/.test(character));
      if (isUnopened) {
        this.releaseHeld();
        this.acceptInline(character);
        return;
      }
      this.held += character;
      const bold = CLOSED_BOLD.exec(this.held)?.[1];
      if (bold !== undefined) {
        this.emitBold(bold);
        return;
      }
    }
    if ([...this.held].length >= MAX_HELD_CHARACTERS) this.releaseHeld();
  }

  private acceptLink(character: string): void {
    const next = `${this.held}${character}`;
    const [, label, target] = CLOSED_LINK.exec(next) ?? [];
    if (label !== undefined && target !== undefined && LINK_TARGET.test(target)) {
      const { text, address } = describeLink(label, target);
      this.held = "";
      this.addText(text, ["accent"]);
      if (address) this.addText(` (${address})`, ["muted"]);
      return;
    }
    if (OPEN_LINK.test(next) && next.length < MAX_LINK_CHARACTERS) {
      this.held = next;
      return;
    }
    this.releaseHeld();
    this.acceptInline(character);
  }

  private acceptMath(character: string): void {
    if (this.held === "$" && /[\s.,;:)}\]]/.test(character)) {
      this.releaseHeld();
      this.acceptInline(character);
      return;
    }
    if (this.held === "\\" && !["(", "["].includes(character)) {
      this.held = "";
      if (character !== "$") this.addToWord("\\", this.lineStyles);
      if (character === "$") this.addToWord("$", this.lineStyles);
      else this.acceptInline(character);
      return;
    }
    const isInlineDollar = this.held.startsWith("$") && !this.isHoldingDisplayMath;
    const isDollarClosed = isInlineDollar && readClosedMath(this.held) !== undefined;
    if (isDollarClosed && !/[\p{L}\d]/u.test(character) && this.emitClosedMath()) {
      this.acceptInline(character);
      return;
    }
    this.held += character;
    const isDisplay = this.isHoldingDisplayMath;
    if ((isDisplay || this.held.startsWith("\\(")) && this.emitClosedMath()) return;
    const limit = isDisplay ? MAX_DISPLAY_MATH_CHARACTERS : MAX_INLINE_MATH_CHARACTERS;
    const isCode = !isDisplay && character === "`";
    if (isDollarClosed || isCode || this.held.length >= limit) this.releaseHeld();
  }

  private emitClosedMath(): boolean {
    if (!this.held || !this.hasMath) return false;
    const math = readClosedMath(this.held);
    if (!math) return false;
    if (math.isDisplay) {
      const lines = renderDisplayMath(math.source, this.width - this.hangingWidth - 2);
      if (!lines) return false;
      this.held = "";
      this.emitBlock(lines);
      return true;
    }
    const text = renderInlineMath(math.source);
    if (text === undefined) return false;
    this.held = "";
    this.addText(text, this.lineStyles);
    return true;
  }

  private emitBlock(lines: readonly string[]): void {
    this.commitWord();
    const isLineEmpty = this.column <= this.hangingWidth;
    const start = isLineEmpty ? "  " : `\n${this.hanging}  `;
    const styled = lines.map((line) => style(this.caps, this.lineStyles, line));
    this.output += `${start}${styled.join(`\n${this.hanging}  `)}`;
    this.spaces = "";
    this.isAfterBlock = true;
    this.isAfterTallBlock = lines.length > 1;
  }

  private startLineAfterBlock(): void {
    this.isAfterBlock = false;
    this.output += `\n${this.hanging}`;
    this.column = displayWidth(this.hanging);
    this.hangingWidth = this.column;
    this.spaces = "";
  }

  private renderTableMath(row: string): string {
    return row.replace(TABLE_MATH, (whole, code: string | undefined, source: string | undefined) => {
      const text = code || source === undefined ? undefined : renderInlineMath(source);
      if (text === undefined) return whole;
      return `${text}${" ".repeat(Math.max(0, displayWidth(whole) - displayWidth(text)))}`;
    });
  }

  private releaseHeld(): void {
    const marker = /^(?:\[|\*{1,2}|`+|\${1,2}|\\[([]?)/.exec(this.held)![0];
    const rest = this.held.slice(marker.length);
    this.held = "";
    this.addText(marker, this.lineStyles);
    for (const character of rest) {
      if (this.mode === "prose" && character !== "\n") this.acceptInline(character);
      else this.accept(character);
    }
  }

  private emitCode(): void {
    const content = CLOSED_CODE.exec(this.held)![2]!;
    this.held = "";
    this.addText(content, ["code"]);
  }

  private emitBold(content: string): void {
    this.held = "";
    const bold: StyleSet = [...new Set<StyleName>([...this.lineStyles, "bold"])];
    for (const part of content.split(/(`[^`]+`)/)) {
      const isCode = part.length > 2 && part.startsWith("`") && part.endsWith("`");
      if (isCode) this.addText(part.slice(1, -1), ["bold", "code"]);
      else this.addText(this.renderSpanMath(part), bold);
    }
  }

  private renderSpanMath(text: string): string {
    if (!this.hasMath) return text;
    return text.replace(TABLE_MATH, (whole, _code, source: string | undefined) =>
      source === undefined ? whole : (renderInlineMath(source) ?? whole),
    );
  }

  private addText(text: string, styles: StyleSet): void {
    for (const character of text) this.addToWord(character, styles);
  }

  private addToWord(character: string, styles: StyleSet): void {
    if (this.isAfterBlock && !/\s/.test(character)) {
      if (/[.,;:]/.test(character)) {
        if (!this.isAfterTallBlock) this.output += character;
        return;
      }
      this.startLineAfterBlock();
    }
    if (character === " " || character === "\t") {
      this.commitWord();
      this.spaces += character;
      return;
    }
    if (BREAKS_ANYWHERE.test(character)) this.commitWord();
    const last = this.segments.at(-1);
    if (last?.styles === styles) last.text += character;
    else this.segments.push({ text: character, styles });
  }

  private commitWord(): void {
    if (this.segments.length === 0) return;
    const wordWidth = displayWidth(this.segments.map(({ text }) => text).join(""));
    const isOverflowing = this.column + this.spaces.length + wordWidth > this.width;
    if (isOverflowing && this.column > this.hangingWidth) {
      this.output += `\n${this.hanging}`;
      this.column = displayWidth(this.hanging);
      this.hangingWidth = this.column;
    } else {
      this.output += this.spaces;
      this.column += this.spaces.length;
    }
    for (const { text, styles } of this.segments) this.output += style(this.caps, styles, text);
    this.column += wordWidth;
    this.segments = [];
    this.spaces = "";
  }
}

export function renderMarkdown(text: string, options: MarkdownOptions): string {
  const renderer = new StreamingMarkdownRenderer(options);
  return renderer.push(text) + renderer.end();
}
