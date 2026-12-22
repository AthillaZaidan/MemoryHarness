import { layoutWidth, style, type StyleName, type TermCaps } from "./caps.js";
import { displayWidth, StreamSanitizer } from "./width.js";

export const MAX_PROSE_WIDTH = 100;
export const MAX_HELD_CHARACTERS = 80;

export interface MarkdownOptions {
  caps: TermCaps;
  width?: number;
}

type LineMode = "head" | "prose" | "raw" | "fence-info";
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
const BREAKS_ANYWHERE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const NO_STYLES: StyleSet = [];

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

  private accept(character: string): void {
    if (character === "\n") {
      this.finishLine();
      this.output += "\n";
      return;
    }
    switch (this.mode) {
      case "raw":
        this.output += character;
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

  private finishLine(): void {
    if (this.mode === "fence-info") this.finishFenceOpening();
    else if (this.mode === "head" && this.head) this.finishShortLine();
    if (this.mode === "prose") {
      if (CLOSED_CODE.test(this.held)) this.emitCode();
      while (this.held) this.releaseHeld();
      this.commitWord();
    }
    this.mode = "head";
    this.head = "";
    this.spaces = "";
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

  private acceptInline(character: string): void {
    if (!this.held) {
      const isMarker = this.caps.color && (character === "`" || character === "*");
      if (isMarker) this.held = character;
      else this.addToWord(character, this.lineStyles);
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

  private releaseHeld(): void {
    const marker = /^(?:\*{1,2}|`+)/.exec(this.held)![0];
    const rest = this.held.slice(marker.length);
    this.held = "";
    this.addText(marker, this.lineStyles);
    for (const character of rest) this.acceptInline(character);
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
      else this.addText(part, bold);
    }
  }

  private addText(text: string, styles: StyleSet): void {
    for (const character of text) this.addToWord(character, styles);
  }

  private addToWord(character: string, styles: StyleSet): void {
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
