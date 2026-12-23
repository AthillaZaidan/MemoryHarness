import type { TermCaps } from "./caps.js";
import {
  breathe,
  FRAME_MS,
  glow,
  GLOW_CELLS,
  glowTail,
  HIDE_CURSOR,
  renderSap,
  type Reveal,
  shimmer,
  SHOW_CURSOR,
} from "./motion.js";
import type { Screen } from "./screen.js";
import { displayWidth, sanitizeLine, truncateWidth } from "./width.js";

const BEGIN_SYNC = "\x1b[?2026h";
const END_SYNC = "\x1b[?2026l";
const MAX_LIVE_LINES = 8;
const MAX_REVEAL_LINES = 40;
const MAX_TAIL_ROWS = 3;
const COOLING_CELLS_PER_FRAME = 2;
const SHOWN_ELAPSED_MS = 2_000;
const QUIET_MS = 600;

export type LiveView = (frame: number) => readonly string[];

export interface LiveScreenOptions {
  output: { write(text: string): unknown };
  caps: TermCaps;
  now?: () => number;
  every?: (callback: () => void, intervalMs: number) => () => void;
}

interface Showing {
  final: string;
  reveal: Reveal;
  startedAt: number;
  durationMs: number;
}

function startInterval(callback: () => void, intervalMs: number): () => void {
  const timer = setInterval(callback, intervalMs);
  return () => clearInterval(timer);
}

export class LiveScreen implements Screen {
  readonly caps: TermCaps;

  private readonly output: LiveScreenOptions["output"];
  private readonly now: () => number;
  private readonly every: NonNullable<LiveScreenOptions["every"]>;
  private live: LiveView | undefined;
  private pinned: LiveView | undefined;
  private statusText: string | undefined;
  private showing: Showing | undefined;
  private tail = "";
  private litCells = 0;
  private isRaw = false;
  private quietUntil = 0;
  private painted: number[] = [];
  private isCursorHidden = false;
  private frame = 0;
  private stopTimer: (() => void) | undefined;
  private held: (() => void)[] | undefined;
  private isClosed = false;
  private readonly settling: (() => void)[] = [];

  constructor({ output, caps, now = Date.now, every = startInterval }: LiveScreenOptions) {
    this.output = output;
    this.caps = caps;
    this.now = now;
    this.every = every;
  }

  commit(text: string): void {
    if (this.held) return void this.held.push(() => this.commit(text));
    this.paint(`${this.settle()}${text}${text.endsWith("\n") ? "" : "\n"}`);
  }

  reveal(reveal: Reveal, durationMs: number): void {
    if (this.held) return void this.held.push(() => this.reveal(reveal, durationMs));
    const final = reveal(1);
    const lines = final.split("\n");
    const limit = Math.min(MAX_REVEAL_LINES, this.caps.rows - MAX_LIVE_LINES - 2);
    if (this.isClosed || lines.length > limit || lines.some((line) => displayWidth(line) >= this.caps.columns)) {
      this.commit(final);
      return;
    }
    const permanent = this.settle();
    this.showing = { final, reveal, startedAt: this.now(), durationMs };
    this.paint(permanent);
  }

  settled(): Promise<void> {
    if (!this.showing) return Promise.resolve();
    return new Promise((resolve) => this.settling.push(resolve));
  }

  stream(text: string): void {
    if (this.held) return void this.held.push(() => this.stream(text));
    if (!text || this.isClosed) return;
    this.quietUntil = this.now() + QUIET_MS;
    if (this.isRaw) return this.streamRaw(text);
    const settled = this.showing ? this.settle() : "";
    const whole = this.tail + text;
    const lineEnd = whole.lastIndexOf("\n") + 1;
    this.tail = whole.slice(lineEnd);
    this.litCells = Math.min(GLOW_CELLS, this.litCells + displayWidth(text));
    const isTooLong = displayWidth(this.tail) >= this.caps.columns * MAX_TAIL_ROWS;
    this.paint(settled + whole.slice(0, lineEnd), isTooLong);
    if (!isTooLong) return;
    this.output.write(this.tail);
    this.tail = "";
    this.isRaw = true;
  }

  private streamRaw(text: string): void {
    const lineEnd = text.lastIndexOf("\n") + 1;
    this.output.write(text.slice(0, lineEnd) || text);
    if (lineEnd === 0) return;
    this.isRaw = false;
    this.tail = text.slice(lineEnd);
    this.paint();
  }

  setStatus(text: string | undefined): void {
    const next = text === undefined ? "" : sanitizeLine(text);
    if (next && next === this.statusText) return;
    this.statusText = next;
    if (!next) return this.setLive(undefined);
    const since = this.now();
    this.setLive((frame) => {
      const elapsed = this.now() - since;
      const seconds = elapsed >= SHOWN_ELAPSED_MS ? `  ${Math.floor(elapsed / 1_000)}s` : "";
      return [`${renderSap(this.caps, "ember", frame)} ${shimmer(this.caps, "ember", frame, `${next}${seconds}`)}`];
    });
  }

  setLive(view: LiveView | undefined): void {
    if (this.isClosed) return;
    if (!view) this.statusText = undefined;
    this.live = view;
    this.paint();
  }

  setPinned(view: LiveView | undefined): void {
    this.pinned = view;
  }

  flush(): void {
    this.paint();
  }

  hold(): () => void {
    if (this.held) throw new Error("The screen is already held");
    this.paint(this.settle(), true);
    const held: (() => void)[] = [];
    this.held = held;
    return () => {
      if (this.held !== held) return;
      this.held = undefined;
      for (const write of held) write();
      this.paint();
    };
  }

  close(): void {
    if (this.isClosed) return;
    this.held = undefined;
    this.live = undefined;
    this.pinned = undefined;
    this.paint(this.settle());
    this.isClosed = true;
  }

  private settle(): string {
    const { showing, tail, isRaw } = this;
    this.showing = undefined;
    this.tail = "";
    this.litCells = 0;
    this.quietUntil = 0;
    this.isRaw = false;
    for (const resolve of this.settling.splice(0)) resolve();
    if (isRaw) this.output.write("\n");
    return [showing?.final, tail].filter(Boolean).map((text) => `${text}\n`).join("");
  }

  private tick(): void {
    this.frame += 1;
    this.litCells = Math.max(0, this.litCells - COOLING_CELLS_PER_FRAME);
    const { showing } = this;
    if (showing && this.now() - showing.startedAt >= showing.durationMs) this.paint(this.settle());
    else this.paint();
  }

  private region(): string[] {
    const { caps, live, pinned, frame } = this;
    const fixed = live && pinned ? pinned(frame).map((line) => truncateWidth(line, caps.columns - 1)) : [];
    return [...this.moving(), ...fixed];
  }

  private moving(): string[] {
    const { caps, showing, live, tail } = this;
    if (tail) return [this.drawTail(tail)];
    const lines = showing
      ? showing.reveal(Math.min(1, (this.now() - showing.startedAt) / showing.durationMs)).split("\n")
      : [];
    if (live && this.now() >= this.quietUntil) {
      const shown = live(this.frame).slice(0, MAX_LIVE_LINES);
      lines.push(...shown.map((line) => truncateWidth(line, caps.columns - 1)));
    }
    return lines;
  }

  private drawTail(tail: string): string {
    const lit = glowTail(this.caps, "ember", tail, this.litCells);
    if (displayWidth(tail) + 2 >= this.caps.columns) return lit;
    return `${lit}${glow(this.caps, "ember", 0.3 + 0.7 * breathe(this.frame * 2), "●")}`;
  }

  private erase(): string {
    if (this.painted.length === 0) return "";
    const rows = this.painted.reduce(
      (total, width) => total + Math.max(1, Math.ceil(width / this.caps.columns)),
      0,
    );
    return `${rows > 1 ? `\x1b[${rows - 1}A` : ""}\r\x1b[J`;
  }

  private paint(permanent = "", isPausing = false): void {
    if (this.isClosed || this.held || this.isRaw) return;
    const region = isPausing ? [] : this.region();
    const erase = this.erase();
    const isAnimated = region.length > 0;
    const body = `${erase}${permanent}${region.join("\n")}`;
    if (isAnimated) this.output.write(`${BEGIN_SYNC}${HIDE_CURSOR}${body}${END_SYNC}`);
    else if (this.isCursorHidden) this.output.write(`${BEGIN_SYNC}${body}${SHOW_CURSOR}${END_SYNC}`);
    else if (body) this.output.write(body);
    this.painted = region.map(displayWidth);
    this.isCursorHidden = isAnimated;
    if (!isPausing && (isAnimated || this.live)) this.stopTimer ??= this.every(() => this.tick(), FRAME_MS);
    else {
      this.stopTimer?.();
      this.stopTimer = undefined;
    }
  }
}
