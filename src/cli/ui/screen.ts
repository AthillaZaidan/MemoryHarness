import { style, type TermCaps } from "./caps.js";
import type { LiveView } from "./live-screen.js";
import type { Reveal } from "./motion.js";
import { sanitizeLine, stripAnsi, truncateWidth } from "./width.js";

export interface Screen {
  readonly caps: TermCaps;
  commit(text: string): void;
  stream(text: string): void;
  setStatus(text: string | undefined): void;
  flush(): void;
  hold(): () => void;
  close(): void;
  setLive?(view: LiveView | undefined): void;
  setPinned?(view: LiveView | undefined): void;
  reveal?(reveal: Reveal, durationMs: number): void;
  settled?(): Promise<void>;
}

export interface InlineScreenOptions {
  output: { write(text: string): unknown };
  caps: TermCaps;
  now?: () => number;
  every?: (callback: () => void, intervalMs: number) => () => void;
  frames?: readonly string[];
  showsElapsed?: boolean;
}

export const STATUS_INTERVAL_MS = 100;

export const SAP_FRAMES = ["╷", "│", "╽", "┃", "╿", "│", "╵", " "] as const;
const SHOWN_ELAPSED_MS = 3_000;

const BEGIN_SYNC = "\x1b[?2026h";
const END_SYNC = "\x1b[?2026l";
const CLEAR_LINE = "\r\x1b[2K";
const UNICODE_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const ASCII_FRAMES = ["|", "/", "-", "\\"] as const;

function startInterval(callback: () => void, intervalMs: number): () => void {
  const timer = setInterval(callback, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

export class InlineScreen implements Screen {
  readonly caps: TermCaps;

  private readonly output: InlineScreenOptions["output"];
  private readonly now: () => number;
  private readonly every: NonNullable<InlineScreenOptions["every"]>;
  private readonly frames: readonly string[];
  private readonly showsElapsed: boolean;
  private status: string | undefined;
  private statusSince = 0;
  private isStatusVisible = false;
  private isAtLineStart = true;
  private isClosed = false;
  private frame = 0;
  private lastPaintAt = Number.NEGATIVE_INFINITY;
  private stopSpinner: (() => void) | undefined;
  private held: (() => void)[] | undefined;

  constructor(options: InlineScreenOptions) {
    this.output = options.output;
    this.caps = options.caps;
    this.now = options.now ?? Date.now;
    this.every = options.every ?? startInterval;
    this.frames = options.frames ?? (options.caps.unicode ? UNICODE_FRAMES : ASCII_FRAMES);
    this.showsElapsed = options.showsElapsed ?? false;
  }

  commit(text: string): void {
    if (this.held) return void this.held.push(() => this.commit(text));
    const separator = this.isAtLineStart ? "" : "\n";
    this.writePermanent(`${separator}${text}${text.endsWith("\n") ? "" : "\n"}`, true);
  }

  stream(text: string): void {
    if (this.held) return void this.held.push(() => this.stream(text));
    if (text) this.writePermanent(text, false);
  }

  setStatus(text: string | undefined): void {
    if (this.isClosed || !this.caps.cursor) return;
    const next = text === undefined ? "" : sanitizeLine(text);
    if (!next) {
      this.clearStatus();
      return;
    }
    if (next !== this.status) this.statusSince = this.now();
    this.status = next;
    this.stopSpinner ??= this.every(() => this.tick(), STATUS_INTERVAL_MS);
    if (this.now() - this.lastPaintAt >= STATUS_INTERVAL_MS) this.paint();
  }

  flush(): void {
    this.paint();
  }

  hold(): () => void {
    if (this.held) throw new Error("The screen is already held");
    this.hideStatus();
    if (!this.isAtLineStart) this.writePermanent("\n", false);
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
    this.clearStatus();
    if (!this.isAtLineStart) this.writePermanent("\n", false);
    this.isClosed = true;
  }

  private writePermanent(text: string, repaint: boolean): void {
    const visible = stripAnsi(text);
    const wasStatusVisible = this.isStatusVisible;
    this.isStatusVisible = false;
    if (visible) this.isAtLineStart = visible.endsWith("\n");
    const body = this.caps.plain ? visible : text;
    const status = repaint ? this.renderStatus() : "";
    if (wasStatusVisible || status) {
      this.output.write(
        `${BEGIN_SYNC}${wasStatusVisible ? CLEAR_LINE : ""}${body}${status}${END_SYNC}`,
      );
    } else {
      this.output.write(body);
    }
  }

  private renderStatus(): string {
    if (this.status === undefined || !this.isAtLineStart || this.held) return "";
    const spinner = this.frames[this.frame % this.frames.length]!;
    const elapsedMs = this.now() - this.statusSince;
    const isSlow = this.showsElapsed && elapsedMs >= SHOWN_ELAPSED_MS;
    const text = truncateWidth(
      isSlow ? `${this.status}  ${Math.floor(elapsedMs / 1_000)}s` : this.status,
      this.caps.columns - 3,
      this.caps.unicode ? "…" : "...",
    );
    this.isStatusVisible = true;
    this.lastPaintAt = this.now();
    return `${style(this.caps, "accent", spinner)} ${style(this.caps, "muted", text)}`;
  }

  private paint(): void {
    const status = this.renderStatus();
    if (status) this.output.write(`${BEGIN_SYNC}${CLEAR_LINE}${status}${END_SYNC}`);
  }

  private tick(): void {
    this.frame += 1;
    this.paint();
  }

  private clearStatus(): void {
    this.stopSpinner?.();
    this.stopSpinner = undefined;
    this.status = undefined;
    this.hideStatus();
  }

  private hideStatus(): void {
    if (!this.isStatusVisible) return;
    this.isStatusVisible = false;
    this.output.write(`${BEGIN_SYNC}${CLEAR_LINE}${END_SYNC}`);
  }
}
