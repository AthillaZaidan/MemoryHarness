import { stripAnsiAndCr } from "../../core/artifact-store.js";

const ANSI_SEQUENCE =
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const EMOJI = /\p{Emoji_Presentation}|\p{Extended_Pictographic}\ufe0f/u;
const KEYCAP = /^[0-9#*]\ufe0f\u20e3/;
const ZERO_WIDTH = /^[\p{Mn}\p{Me}\p{Cc}\p{Cf}\u1160-\u11ff]$/u;
const TAB_SPACES = "    ";

const WIDE_RANGES: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f],
  [0x2329, 0x232a],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xa960, 0xa97c],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x16fe0, 0x18dff],
  [0x1aff0, 0x1b2ff],
  [0x1f200, 0x1f251],
  [0x20000, 0x3fffd],
];

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function stripAnsi(text: string): string {
  return text.replace(ANSI_SEQUENCE, "");
}

function isWideCodePoint(codePoint: number): boolean {
  if (codePoint < WIDE_RANGES[0]![0]) return false;
  let low = 0;
  let high = WIDE_RANGES.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const [start, end] = WIDE_RANGES[middle]!;
    if (codePoint < start) high = middle - 1;
    else if (codePoint > end) low = middle + 1;
    else return true;
  }
  return false;
}

export function graphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), ({ segment }) => segment);
}

export function graphemeWidth(grapheme: string): number {
  if (EMOJI.test(grapheme) || KEYCAP.test(grapheme)) return 2;
  for (const character of grapheme) {
    if (ZERO_WIDTH.test(character)) continue;
    return isWideCodePoint(character.codePointAt(0)!) ? 2 : 1;
  }
  return 0;
}

export function displayWidth(text: string): number {
  const visible = stripAnsi(text);
  if (/^[\x20-\x7e]*$/.test(visible)) return visible.length;
  return graphemes(visible).reduce((total, grapheme) => total + graphemeWidth(grapheme), 0);
}

interface Piece {
  text: string;
  isAnsi: boolean;
}

function splitAnsi(text: string): Piece[] {
  const pieces: Piece[] = [];
  let offset = 0;
  for (const match of text.matchAll(ANSI_SEQUENCE)) {
    if (match.index > offset) pieces.push({ text: text.slice(offset, match.index), isAnsi: false });
    pieces.push({ text: match[0], isAnsi: true });
    offset = match.index + match[0].length;
  }
  if (offset < text.length) pieces.push({ text: text.slice(offset), isAnsi: false });
  return pieces;
}

export function truncateWidth(text: string, max: number, ellipsis = "…"): string {
  if (max <= 0) return "";
  if (displayWidth(text) <= max) return text;
  const marker = displayWidth(ellipsis) <= max ? ellipsis : "";
  const limit = max - displayWidth(marker);
  let result = "";
  let width = 0;
  let hasStyle = false;
  for (const { text: piece, isAnsi } of splitAnsi(text)) {
    if (isAnsi) {
      result += piece;
      hasStyle = true;
      continue;
    }
    for (const grapheme of graphemes(piece)) {
      const next = graphemeWidth(grapheme);
      if (width + next > limit) return `${result}${hasStyle ? "\x1b[0m" : ""}${marker}`;
      result += grapheme;
      width += next;
    }
  }
  return result;
}

function breakWord(word: string, max: number): string[] {
  const parts: string[] = [];
  let part = "";
  let width = 0;
  for (const { text, isAnsi } of splitAnsi(word)) {
    if (isAnsi) {
      part += text;
      continue;
    }
    for (const grapheme of graphemes(text)) {
      const next = graphemeWidth(grapheme);
      if (width > 0 && width + next > max) {
        parts.push(part);
        part = "";
        width = 0;
      }
      part += grapheme;
      width += next;
    }
  }
  return [...parts, part];
}

function wrapLine(line: string, max: number): string {
  if (displayWidth(line) <= max) return line;
  const indent = /^[ \t]*/.exec(line)![0];
  const lines: string[] = [];
  let current = displayWidth(indent) < max ? indent : "";
  let isEmpty = true;
  const available = max - displayWidth(current);
  const continuation = current;
  for (const [, spaces, word] of line.slice(indent.length).matchAll(/([ \t]*)([^ \t]+)/g)) {
    const candidate = isEmpty ? `${current}${word}` : `${current}${spaces}${word}`;
    if (displayWidth(candidate) <= max) {
      current = candidate;
      isEmpty = false;
      continue;
    }
    if (!isEmpty) lines.push(current);
    const parts = breakWord(word!, available);
    lines.push(...parts.slice(0, -1).map((part) => `${continuation}${part}`));
    current = `${continuation}${parts.at(-1)}`;
    isEmpty = false;
  }
  return [...lines, current].join("\n");
}

export function wrapProse(text: string, maxWidth: number): string {
  if (!Number.isFinite(maxWidth)) return text;
  const max = Math.max(1, Math.floor(maxWidth));
  return text
    .split("\n")
    .map((line) => wrapLine(line, max))
    .join("\n");
}

const UNSAFE_CHARACTER =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}\p{Cs}]/u;
const UNSAFE_CHARACTERS = new RegExp(UNSAFE_CHARACTER.source, "gu");

type EscapeState = "text" | "escape" | "csi" | "string" | "string-escape";

export class StreamSanitizer {
  private state: EscapeState = "text";
  private highSurrogate = "";

  push(chunk: string): string {
    let input = this.highSurrogate + chunk;
    this.highSurrogate = "";
    if (/[\ud800-\udbff]$/.test(input)) {
      this.highSurrogate = input.slice(-1);
      input = input.slice(0, -1);
    }
    let output = "";
    for (const character of input) output += this.accept(character);
    return output;
  }

  reset(): void {
    this.state = "text";
    this.highSurrogate = "";
  }

  private accept(character: string): string {
    if (character === "\n") {
      this.state = "text";
      return character;
    }
    if (character === "\x1b") {
      this.state = this.state === "string" ? "string-escape" : "escape";
      return "";
    }
    switch (this.state) {
      case "escape":
        if (character === "[") this.state = "csi";
        else if (/[\]PX^_]/.test(character)) this.state = "string";
        else if (!/[ -/]/.test(character)) this.state = "text";
        return "";
      case "csi":
        if (!/[ -?]/.test(character)) this.state = "text";
        return "";
      case "string":
        if (character === "\x07" || character === "\x9c") this.state = "text";
        return "";
      case "string-escape":
        this.state = character === "\\" ? "text" : "string";
        return "";
      default:
        if (character === "\x9b") this.state = "csi";
        else if (character === "\x9d" || character === "\x90") this.state = "string";
        return UNSAFE_CHARACTER.test(character) ? "" : character;
    }
  }
}

export function sanitizeText(text: string): string {
  return new StreamSanitizer().push(stripAnsiAndCr(text));
}

export function sanitizeLine(text: string): string {
  return sanitizeText(text).replace(/\s+/g, " ").trim();
}

export function escapeControls(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\t/g, TAB_SPACES)
    .replace(
      UNSAFE_CHARACTERS,
      (character) => `\\u${character.codePointAt(0)!.toString(16).padStart(4, "0")}`,
    );
}

export function expandTabs(text: string): string {
  return text.replace(/\t/g, TAB_SPACES);
}
