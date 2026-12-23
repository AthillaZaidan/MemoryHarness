import type { TermCaps } from "./caps.js";
import { breathe, glow } from "./motion.js";
import { graphemes, graphemeWidth, stripAnsi } from "./width.js";

const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const WORD = /[\p{L}\p{N}_]/u;

type Edit = (draft: Draft) => void;

const EDITS: Readonly<Record<string, Edit>> = {
  "\x7f": (draft) => draft.erase(-1),
  "\b": (draft) => draft.erase(-1),
  "\x1b[3~": (draft) => draft.erase(1),
  "\x1b[D": (draft) => draft.move(-1),
  "\x1bOD": (draft) => draft.move(-1),
  "\x1b[C": (draft) => draft.move(1),
  "\x1bOC": (draft) => draft.move(1),
  "\x1bb": (draft) => draft.moveTo(draft.wordStart),
  "\x1b[1;3D": (draft) => draft.moveTo(draft.wordStart),
  "\x1b[1;5D": (draft) => draft.moveTo(draft.wordStart),
  "\x1bf": (draft) => draft.moveTo(draft.wordEnd),
  "\x1b[1;3C": (draft) => draft.moveTo(draft.wordEnd),
  "\x1b[1;5C": (draft) => draft.moveTo(draft.wordEnd),
  "\x01": (draft) => draft.moveTo(draft.lineStart),
  "\x05": (draft) => draft.moveTo(draft.lineEnd),
  "\x15": (draft) => draft.cut(draft.lineStart),
  "\x0b": (draft) => draft.cut(draft.lineEnd),
  "\x17": (draft) => draft.cut(draft.wordStart),
  "\x1b\x7f": (draft) => draft.cut(draft.wordStart),
  "\x1b\r": (draft) => draft.insert("\n"),
  "\x1b\n": (draft) => draft.insert("\n"),
};
const SHIFT_ENTER = /^\x1b\[(?:13;[2-8]u|27;[2-8];13~)$/;

export class Draft {
  private letters: string[] = [];
  private at = 0;

  get text(): string {
    return this.letters.join("");
  }

  get isEmpty(): boolean {
    return this.letters.length === 0;
  }

  get isAtEnd(): boolean {
    return this.at === this.letters.length;
  }

  get wordStart(): number {
    let at = this.at;
    while (at > 0 && !WORD.test(this.letters[at - 1]!)) at -= 1;
    while (at > 0 && WORD.test(this.letters[at - 1]!)) at -= 1;
    return at;
  }

  get wordEnd(): number {
    const { letters } = this;
    let { at } = this;
    while (at < letters.length && !WORD.test(letters[at]!)) at += 1;
    while (at < letters.length && WORD.test(letters[at]!)) at += 1;
    return at;
  }

  get lineStart(): number {
    return this.letters.lastIndexOf("\n", this.at - 1) + 1;
  }

  get lineEnd(): number {
    const end = this.letters.indexOf("\n", this.at);
    return end === -1 ? this.letters.length : end;
  }

  clear(): void {
    this.letters = [];
    this.at = 0;
  }

  insert(text: string): void {
    const added = stripAnsi(text).replace(/\r\n?/g, "\n").replace(UNSAFE, "");
    const before = graphemes(this.letters.slice(0, this.at).join("") + added);
    this.letters = [...before, ...this.letters.slice(this.at)];
    this.at = before.length;
  }

  erase(step: 1 | -1): void {
    const from = step === 1 ? this.at : this.at - 1;
    if (from < 0 || from >= this.letters.length) return;
    this.letters.splice(from, 1);
    this.at = from;
  }

  cut(to: number): void {
    const from = Math.min(to, this.at);
    this.letters.splice(from, Math.abs(to - this.at));
    this.at = from;
  }

  move(step: 1 | -1): void {
    this.moveTo(this.at + step);
  }

  moveTo(at: number): void {
    this.at = Math.max(0, Math.min(this.letters.length, at));
  }

  press(key: string): boolean {
    const edit = EDITS[key];
    if (edit) edit(this);
    else if (SHIFT_ENTER.test(key)) this.insert("\n");
    else if (key >= " " && !key.startsWith("\x1b")) this.insert(key);
    else return false;
    return true;
  }

  render(caps: TermCaps, { width, rows, frame }: { width: number; rows: number; frame: number }): string[] {
    const cursor = glow(caps, "ember", 0.3 + 0.7 * breathe(frame), "▏");
    const lines = [""];
    let used = 0;
    let cursorRow = 0;
    const breakLine = (): void => {
      lines.push("");
      used = 0;
    };
    const put = (text: string, cells: number): void => {
      if (used + cells > width) breakLine();
      lines[lines.length - 1] += text;
      used += cells;
    };
    for (const [index, letter] of [...this.letters, ""].entries()) {
      const isHere = index === this.at;
      const isBlank = letter === "" || letter === "\n";
      if (isHere && isBlank) put(cursor, 1);
      if (letter === "\n") {
        if (isHere) cursorRow = lines.length - 1;
        breakLine();
        continue;
      }
      if (!isBlank) {
        const shown = letter === "\t" ? "  " : letter;
        put(isHere ? `\x1b[7m${shown}\x1b[27m` : shown, letter === "\t" ? 2 : graphemeWidth(letter));
      }
      if (isHere) cursorRow = lines.length - 1;
    }
    const from = Math.min(Math.max(0, lines.length - rows), cursorRow);
    return lines.slice(from, from + rows);
  }
}
