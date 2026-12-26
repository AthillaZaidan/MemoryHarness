import readline from "node:readline";
import { Transform, type TransformCallback } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { Completer } from "./complete.js";
import { createMemoryHistory, MAX_HISTORY_ENTRIES, type InputHistory } from "./history.js";
import { SuggestionList, type Suggest } from "./suggest.js";
import type { TermCaps } from "./ui/caps.js";
import { FRAME_MS, SHOW_CURSOR } from "./ui/motion.js";
import { displayWidth, stripAnsi } from "./ui/width.js";

export const ENABLE_BRACKETED_PASTE = "\x1b[?2004h";
export const DISABLE_BRACKETED_PASTE = "\x1b[?2004l";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const PARTIAL_ESCAPE_MS = 50;
const QUIET_INPUT_MS = 150;
const MAX_DRAIN_MS = 1_500;
const MAX_TYPE_AHEAD = 1 << 20;
const INTERRUPT = "\x03";
export const WATCH_KEY = "\x14";
export const SWARM_BOARD_KEY = "\x1bs";
export const BACKGROUND_KEY = "\x02";
const SHORTCUTS: Readonly<Record<FilterMode, readonly string[]>> = {
  line: [WATCH_KEY, SWARM_BOARD_KEY],
  idle: [WATCH_KEY, SWARM_BOARD_KEY, BACKGROUND_KEY],
  key: [],
};
const RESTING_AFTER_MS = 20_000;
const LINE_BREAK = /\x1b\[13;[2-8]u|\x1b\[27;[2-8];13~|\x1b[\r\n]|\r\n|\r|\n/g;
const TYPED_AHEAD =
  /\x1b\[200~([\s\S]*?)\x1b\[201~|(\x1b\[13;[2-8]u|\x1b\[27;[2-8];13~|\x1b[\r\n]|\n)|(\r\n?)|([\x7f\b])|([^\x1b\r\n\x7f\b]+|\x1b)/g;
const PLACEHOLDER = /\[(?:paste|history) #\d+ \+\d+ lines?\]/g;
const EDIT_KEYS = /^(?:[^\x00-\x1f\x7f]+|[\x7f\b])$/;
const SUGGESTION_STEPS: Readonly<Record<string, 1 | -1>> = {
  "\x1b[A": -1,
  "\x1bOA": -1,
  "\x10": -1,
  "\x1b[Z": -1,
  "\x1b[B": 1,
  "\x1bOB": 1,
  "\x0e": 1,
};
const UNSAFE_PASTED = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export type InputSource = NodeJS.ReadableStream & {
  isTTY?: boolean;
  setRawMode?: (enabled: boolean) => unknown;
};

export interface InputControllerOptions {
  input: InputSource;
  output: NodeJS.WritableStream & { isTTY?: boolean };
  terminal?: boolean;
  history?: InputHistory;
  completer?: Completer;
  onInterrupt?: () => void;
  quietMs?: number;
  suggest?: Suggest;
  caps?: TermCaps;
  onShortcut?: (key: string) => void;
  onQueue?: () => void;
}

export interface TypedAhead {
  lines: readonly string[];
  draft: string;
}

export interface ReadOptions {
  signal?: AbortSignal;
  continuationPrompt?: string;
  keepDraft?: boolean;
  animate?: (frame: number) => string;
  header?: (frame: number) => readonly string[];
}

export interface InputController {
  readonly isInteractive: boolean;
  readonly lastInputAt: number;
  read(prompt: string, options?: ReadOptions): Promise<string | undefined>;
  ask(question: string, signal?: AbortSignal): Promise<string | undefined>;
  readKey(signal?: AbortSignal): Promise<string | undefined>;
  readKeys(signal?: AbortSignal): Promise<string | undefined>;
  streamKeys(signal: AbortSignal, accept: (keys: string) => boolean): Promise<void>;
  drain(): Promise<void>;
  takeQueuedLines(): string[];
  takeQueuedCommand(isWanted: (line: string) => boolean): string | undefined;
  readonly typedAhead: TypedAhead;
  prefill(text: string): void;
  enqueue(line: string): void;
  interject<T>(run: () => Promise<T>): Promise<T>;
  handOver<T>(run: () => Promise<T>): Promise<T>;
  readonly isHandedOver: boolean;
  redraw(): void;
  close(): void;
}

type FilterMode = "line" | "key" | "idle";

interface FilterHandlers {
  onEdit(text: string): string;
  onKey(key: string): void;
  onKeyPaste(text: string): void;
  onInterrupt(): void;
  onPaste(text: string): string;
  setRawMode(enabled: boolean): void;
  onShortcut(key: string): void;
  onQueue(): void;
}

interface QueuedLine {
  text: string;
  start: number;
  end: number;
}

function heldSuffixLength(text: string): number {
  for (let length = Math.min(PASTE_START.length - 1, text.length); length > 0; length -= 1) {
    if (PASTE_START.startsWith(text.slice(-length))) return length;
  }
  return 0;
}

class TerminalInputFilter extends Transform {
  readonly isTTY = true;
  readonly continuations: boolean[] = [];
  lastInputAt = 0;

  private readonly handlers: FilterHandlers;
  private readonly decoder = new StringDecoder("utf8");
  private mode: FilterMode = "idle";
  private held = "";
  private pasted: string | undefined;
  private typeAhead = "";
  private flushTimer: NodeJS.Timeout | undefined;

  constructor(handlers: FilterHandlers) {
    super();
    this.handlers = handlers;
  }

  setRawMode(enabled: boolean): this {
    this.handlers.setRawMode(enabled);
    return this;
  }

  setMode(mode: FilterMode, { usesTypeAhead = false } = {}): void {
    this.mode = mode;
    if (!usesTypeAhead || !this.typeAhead) return;
    const { typeAhead } = this;
    this.typeAhead = "";
    this.accept(typeAhead);
  }

  enqueue(line: string): void {
    const at = this.parse().lines.at(-1)?.end ?? 0;
    const entry = `${PASTE_START}${line}${PASTE_END}\r`;
    this.typeAhead = `${this.typeAhead.slice(0, at)}${entry}${this.typeAhead.slice(at)}`;
    this.handlers.onQueue();
  }

  prepend(draft: string): void {
    this.typeAhead = `${draft}${this.typeAhead}`;
  }

  takeLines(): string[] {
    const lines: string[] = [];
    let consumed = 0;
    for (const { text, end } of this.parse().lines) {
      if (/^\s*[/!]/.test(text)) break;
      if (text.trim()) lines.push(text);
      consumed = end;
    }
    this.typeAhead = this.typeAhead.slice(consumed);
    return lines;
  }

  takeLine(isWanted: (line: string) => boolean): string | undefined {
    const found = this.parse().lines.find(({ text }) => isWanted(text));
    if (!found) return undefined;
    this.typeAhead = this.typeAhead.slice(0, found.start) + this.typeAhead.slice(found.end);
    return found.text;
  }

  parse(): { lines: QueuedLine[]; draft: string } {
    const lines: QueuedLine[] = [];
    let draft = "";
    let start = 0;
    for (const match of this.typeAhead.matchAll(TYPED_AHEAD)) {
      const [token, paste, continuation, submit, erase, typed] = match;
      if (paste !== undefined) draft += cleanPaste(paste);
      else if (continuation) draft += "\n";
      else if (erase) draft = [...draft].slice(0, -1).join("");
      else if (typed) draft += typed;
      else if (submit) {
        if (endsWithContinuation(draft)) {
          draft = `${draft.slice(0, -1)}\n`;
          continue;
        }
        const end = match.index + token.length;
        lines.push({ text: cleanDraft(draft), start, end });
        draft = "";
        start = end;
      }
    }
    return { lines, draft: cleanDraft(draft) };
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.lastInputAt = Date.now();
    this.accept(this.decoder.write(chunk));
    callback();
  }

  override _flush(callback: TransformCallback): void {
    this.releaseHeld();
    if (this.pasted !== undefined) this.finishPaste(this.pasted);
    callback();
  }

  private accept(chunk: string): void {
    clearTimeout(this.flushTimer);
    let text = this.held + chunk;
    this.held = "";
    while (text) {
      if (this.pasted !== undefined) {
        const searchFrom = Math.max(0, this.pasted.length - PASTE_END.length);
        const buffered = this.pasted + text;
        const end = buffered.indexOf(PASTE_END, searchFrom);
        if (end === -1) {
          this.pasted = buffered;
          return;
        }
        text = buffered.slice(end + PASTE_END.length);
        this.finishPaste(buffered.slice(0, end));
        continue;
      }
      const start = text.indexOf(PASTE_START);
      if (start === -1) {
        const heldLength = heldSuffixLength(text);
        this.held = text.slice(text.length - heldLength);
        this.route(text.slice(0, text.length - heldLength));
        break;
      }
      this.route(text.slice(0, start));
      this.pasted = "";
      text = text.slice(start + PASTE_START.length);
    }
    if (this.held) {
      this.flushTimer = setTimeout(() => this.releaseHeld(), PARTIAL_ESCAPE_MS);
    }
  }

  private releaseHeld(): void {
    clearTimeout(this.flushTimer);
    const { held } = this;
    this.held = "";
    this.route(held);
  }

  private finishPaste(text: string): void {
    this.pasted = undefined;
    if (this.mode === "line") this.push(this.handlers.onPaste(text));
    else if (this.mode === "idle") this.keepForLater(`${PASTE_START}${text}${PASTE_END}`);
    else this.handlers.onKeyPaste(`${PASTE_START}${text}${PASTE_END}`);
  }

  private route(text: string): void {
    if (!text) return;
    if (SHORTCUTS[this.mode].includes(text)) {
      this.handlers.onShortcut(text);
      return;
    }
    if (this.mode === "line") {
      const edit = this.handlers.onEdit(text);
      if (!edit) return;
      this.push(
        edit.replace(LINE_BREAK, (sequence) => {
          this.continuations.push(sequence !== "\r" && sequence !== "\r\n");
          return "\r";
        }),
      );
      return;
    }
    const interruptAt = text.lastIndexOf(INTERRUPT);
    if (interruptAt !== -1) {
      this.typeAhead = "";
      this.handlers.onInterrupt();
      return;
    }
    if (this.mode === "key") this.handlers.onKey(text);
    else {
      this.keepForLater(text.replaceAll("\x04", ""));
      if (/[\r\n]/.test(text)) this.handlers.onQueue();
    }
  }

  private keepForLater(text: string): void {
    if (this.typeAhead.length + text.length <= MAX_TYPE_AHEAD) this.typeAhead += text;
  }
}

interface Waiter {
  kind: "prompt" | "answer" | "key";
  acceptsSequences?: boolean;
  accept?: (keys: string) => boolean;
  prompt: string;
  continuationPrompt: string;
  parts: string[];
  header: readonly string[];
  isCancelled?: boolean;
  settle(value: string | undefined): void;
}

interface PendingLine {
  text: string;
  isContinued: boolean;
}

function cleanDraft(draft: string): string {
  return stripAnsi(draft).replace(UNSAFE_PASTED, "");
}

function endsWithContinuation(text: string): boolean {
  return /\\*$/.exec(text)![0].length % 2 === 1;
}

function composePrompt({ parts, header, prompt, continuationPrompt }: Waiter): string {
  return parts.length > 0 ? continuationPrompt : [...header, prompt].join("\n");
}

function cleanPaste(raw: string): string {
  const text = stripAnsi(raw).replace(/\r\n?/g, "\n").replace(UNSAFE_PASTED, "");
  return text.replace(/\n$/, "");
}

class ReadlineInputController implements InputController {
  readonly isInteractive: boolean;

  private readonly options: InputControllerOptions;
  private readonly rl: readline.Interface;
  private readonly filter: TerminalInputFilter | undefined;
  private readonly history: InputHistory;
  private readonly placeholders = new Map<string, string>();
  private readonly recall: string[];
  private readonly pending: PendingLine[] = [];
  private liveHistory: string[];
  private pasteCount = 0;
  private historyCount = 0;
  private waiter: Waiter | undefined;
  private isClosed = false;
  private isReleased = false;
  private suggestions: SuggestionList | undefined;
  private canSuggest = false;
  private isSuggestionDue = false;
  private readonly restoreTerminal = (): void => this.restore();

  constructor(options: InputControllerOptions) {
    this.options = options;
    const { input, output, completer } = options;
    this.isInteractive =
      options.terminal ??
      (input.isTTY === true && output.isTTY === true && process.env["TERM"] !== "dumb");
    this.history = options.history ?? createMemoryHistory();
    this.recall = this.isInteractive
      ? this.history.entries.map((entry) => this.toRecallLine(entry)).reverse()
      : [];
    this.liveHistory = [...this.recall];
    if (this.isInteractive) {
      this.filter = this.createFilter();
      this.rl = readline.createInterface({
        input: this.filter,
        output,
        completer,
        terminal: true,
        history: this.liveHistory,
        historySize: MAX_HISTORY_ENTRIES,
        escapeCodeTimeout: PARTIAL_ESCAPE_MS,
      });
      this.filter.on("keypress", () => this.scheduleSuggestions());
      output.write(ENABLE_BRACKETED_PASTE);
      process.once("exit", this.restoreTerminal);
      input.pipe(this.filter);
    } else {
      this.rl = readline.createInterface({
        input,
        output,
        terminal: false,
        crlfDelay: Number.POSITIVE_INFINITY,
      });
    }
    this.rl.on("history", (history) => (this.liveHistory = history));
    this.rl.on("line", (line) => this.acceptLine(line));
    this.rl.on("SIGINT", () => this.interruptLine());
    this.rl.on("SIGCONT", () => {
      output.write(ENABLE_BRACKETED_PASTE);
      this.redraw();
    });
    this.rl.on("close", () => this.handleClose());
  }

  get lastInputAt(): number {
    return this.filter?.lastInputAt ?? 0;
  }

  async read(prompt: string, options: ReadOptions = {}): Promise<string | undefined> {
    const reading = this.readLine(prompt, options);
    const { waiter } = this;
    const { animate, header } = options;
    if (!animate || !waiter || !this.options.caps?.motion) return reading;
    const startedAt = Date.now();
    let frame = 0;
    let last = "";
    const timer = setInterval(() => {
      const isResting = Date.now() - Math.max(startedAt, this.lastInputAt) > RESTING_AFTER_MS;
      frame += 1;
      if (this.waiter !== waiter) return;
      const rows = header?.(frame) ?? [];
      const next = animate(isResting ? -1 : frame);
      const shown = [...rows, next].join("\n");
      if (shown !== last && this.repaintPrompt(waiter, next, rows)) last = shown;
    }, FRAME_MS);
    try {
      return await reading;
    } finally {
      clearInterval(timer);
    }
  }

  private repaintPrompt(waiter: Waiter, prompt: string, header: readonly string[]): boolean {
    const { rl, options, isClosed, isReleased } = this;
    if (isClosed || isReleased || waiter.parts.length > 0) return false;
    const { rows } = rl.getCursorPos();
    if (rows >= (options.caps?.rows ?? 0) - 1) return false;
    const isResized = header.length !== waiter.header.length;
    waiter.prompt = prompt;
    waiter.header = header;
    if (isResized) {
      this.hideSuggestions();
      this.showPrompt(composePrompt(waiter));
      return true;
    }
    const shown = composePrompt(waiter);
    rl.setPrompt(shown);
    const up = rows > 0 ? `\x1b[${rows}A` : "";
    options.output.write(`\x1b[?2026h\x1b7${up}\r${shown}\x1b8\x1b[?2026l`);
    return true;
  }

  private readLine(prompt: string, options: ReadOptions): Promise<string | undefined> {
    const { signal, continuationPrompt = "... ", keepDraft = false } = options;
    if (!keepDraft || !signal) return this.wait("prompt", prompt, continuationPrompt, signal);
    const pending = this.wait("prompt", prompt, continuationPrompt, undefined);
    const { waiter } = this;
    if (!waiter) return pending;
    const cancel = (): void => {
      waiter.isCancelled = true;
      if (this.waiter === waiter) this.stashDraft(waiter);
      waiter.settle(undefined);
    };
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
    return pending.finally(() => signal.removeEventListener("abort", cancel));
  }

  async interject<T>(run: () => Promise<T>): Promise<T> {
    const { waiter } = this;
    if (waiter?.kind !== "prompt") return run();
    this.stashDraft(waiter);
    this.waiter = undefined;
    this.filter?.setMode("idle");
    try {
      return await run();
    } finally {
      if (this.isClosed || waiter.isCancelled) waiter.settle(undefined);
      else {
        this.waiter = waiter;
        this.start(waiter);
      }
    }
  }

  ask(question: string, signal?: AbortSignal): Promise<string | undefined> {
    return this.wait("answer", question, question, signal);
  }

  readKey(signal?: AbortSignal): Promise<string | undefined> {
    return this.isInteractive ? this.wait("key", "", "", signal) : Promise.resolve(undefined);
  }

  async streamKeys(signal: AbortSignal, accept: (keys: string) => boolean): Promise<void> {
    if (!this.isInteractive) return;
    const finished = this.wait("key", "", "", signal);
    const { waiter } = this;
    if (waiter?.kind === "key") waiter.accept = accept;
    await finished;
  }

  async readKeys(signal?: AbortSignal): Promise<string | undefined> {
    if (!this.isInteractive) return undefined;
    const keys = this.wait("key", "", "", signal);
    if (this.waiter?.kind === "key") this.waiter.acceptsSequences = true;
    return keys;
  }

  async drain(): Promise<void> {
    const { filter, options } = this;
    if (!filter) return;
    const quietMs = options.quietMs ?? QUIET_INPUT_MS;
    const deadline = Date.now() + MAX_DRAIN_MS;
    let quietSince = Date.now();
    while (!this.isClosed && Date.now() < deadline) {
      quietSince = Math.max(quietSince, filter.lastInputAt);
      const remaining = quietSince + quietMs - Date.now();
      if (remaining <= 0) return;
      await new Promise((resolve) => setTimeout(resolve, remaining));
    }
  }

  takeQueuedLines(): string[] {
    return (this.filter?.takeLines() ?? []).map((line) => this.acceptQueued(line));
  }

  takeQueuedCommand(isWanted: (line: string) => boolean): string | undefined {
    const line = this.filter?.takeLine(isWanted);
    return line === undefined ? undefined : this.acceptQueued(line);
  }

  get typedAhead(): TypedAhead {
    const { lines = [], draft = "" } = this.filter?.parse() ?? {};
    return { lines: lines.map(({ text }) => text).filter((text) => text.trim()), draft };
  }

  private acceptQueued(line: string): string {
    const text = this.expandPlaceholders(line);
    this.remember(text, line);
    return text;
  }

  prefill(text: string): void {
    this.filter?.prepend(stripAnsi(text).replace(/\r\n?/g, "\n").replace(UNSAFE_PASTED, ""));
  }

  enqueue(line: string): void {
    this.filter?.enqueue(line);
  }

  get isHandedOver(): boolean {
    return this.isReleased;
  }

  async handOver<T>(run: () => Promise<T>): Promise<T> {
    const { filter } = this;
    const { input, output } = this.options;
    if (!filter || this.isClosed) return run();
    this.isReleased = true;
    input.unpipe(filter);
    this.restore();
    input.pause();
    try {
      return await run();
    } finally {
      this.isReleased = false;
      if (!this.isClosed) {
        output.write(ENABLE_BRACKETED_PASTE);
        input.setRawMode?.(true);
        input.pipe(filter);
      }
    }
  }

  redraw(): void {
    if (this.isClosed || !this.waiter || this.waiter.kind === "key") return;
    this.forgetRows();
    this.rl.prompt(true);
  }

  close(): void {
    this.pending.length = 0;
    this.rl.close();
  }

  private createFilter(): TerminalInputFilter {
    return new TerminalInputFilter({
      onEdit: (text) => this.steerSuggestions(text),
      onKey: (key) => this.acceptKey(key),
      onKeyPaste: (text) => {
        if (this.waiter?.accept) this.acceptKey(text);
      },
      onInterrupt: () => this.interruptKey(),
      onPaste: (text) => this.collapsePaste(text),
      onShortcut: (key) => {
        if (!this.waiter || this.waiter.kind === "prompt") this.options.onShortcut?.(key);
      },
      onQueue: () => this.options.onQueue?.(),
      setRawMode: (enabled) => void this.options.input.setRawMode?.(enabled),
    });
  }

  private wait(
    kind: Waiter["kind"],
    prompt: string,
    continuationPrompt: string,
    signal: AbortSignal | undefined,
  ): Promise<string | undefined> {
    if (this.waiter) return Promise.reject(new Error("Input is already being read"));
    if (signal?.aborted || (this.isClosed && (kind !== "prompt" || this.pending.length === 0))) {
      return Promise.resolve(undefined);
    }
    return new Promise((resolve) => {
      const cancel = (): void => waiter.settle(undefined);
      const waiter: Waiter = {
        kind,
        prompt,
        continuationPrompt,
        parts: [],
        header: [],
        settle: (value) => {
          signal?.removeEventListener("abort", cancel);
          if (this.waiter === waiter) {
            this.waiter = undefined;
            this.filter?.setMode("idle");
          }
          resolve(value);
        },
      };
      this.waiter = waiter;
      signal?.addEventListener("abort", cancel, { once: true });
      this.start(waiter);
    });
  }

  private start(waiter: Waiter): void {
    if (waiter.kind === "key") {
      this.filter?.setMode("key");
      return;
    }
    if (waiter.kind === "prompt") {
      this.takePending();
      if (this.waiter !== waiter) return;
      if (this.isClosed) {
        this.submit(waiter);
        return;
      }
    }
    this.showPrompt(composePrompt(waiter));
    this.filter?.setMode("line", { usesTypeAhead: waiter.kind === "prompt" });
  }

  private showPrompt(prompt: string): void {
    this.rl.setPrompt(prompt);
    this.rl.prompt(true);
  }

  private acceptLine(text: string): void {
    const isContinued = this.filter?.continuations.shift() ?? false;
    this.liveHistory.splice(0, this.liveHistory.length, ...this.recall);
    if (this.waiter?.kind === "answer") {
      this.waiter.settle(text);
      return;
    }
    this.pending.push({ text, isContinued });
    const { waiter } = this;
    if (waiter?.kind === "prompt") this.dropHeader(waiter, text);
    this.takePending();
    if (waiter?.kind === "prompt" && this.waiter === waiter) {
      this.showPrompt(waiter.continuationPrompt);
    }
  }

  private takePending(): void {
    while (this.waiter?.kind === "prompt" && this.pending.length > 0) {
      const { waiter } = this;
      const { text, isContinued } = this.pending.shift()!;
      const hasBackslash = !isContinued && endsWithContinuation(text);
      waiter.parts.push(hasBackslash ? text.slice(0, -1) : text);
      if (!isContinued && !hasBackslash) this.submit(waiter);
    }
  }

  private submit(waiter: Waiter): void {
    const typed = waiter.parts.join("\n");
    const text = this.expandPlaceholders(typed);
    this.remember(text, typed);
    waiter.settle(text);
  }

  private expandPlaceholders(typed: string): string {
    return typed.replace(PLACEHOLDER, (token) => this.placeholders.get(token) ?? token);
  }

  private stashDraft(waiter: Waiter): void {
    const { rl, filter } = this;
    if (!this.isInteractive) return;
    this.hideSuggestions();
    this.canSuggest = false;
    const draft = [...waiter.parts, rl.line].join("\n");
    waiter.parts = [];
    rl.write(null, { ctrl: true, name: "e" });
    rl.write(null, { ctrl: true, name: "u" });
    const rows = waiter.header.length;
    this.options.output.write(`${rows > 0 ? `\x1b[${rows}A` : ""}\r\x1b[J`);
    this.forgetRows();
    if (draft) filter?.prepend(draft);
  }

  private dropHeader(waiter: Waiter, text: string): void {
    const { caps, output } = this.options;
    const { header, prompt, parts } = waiter;
    waiter.header = [];
    if (header.length === 0 || parts.length > 0 || !caps) return;
    const inputRows = Math.floor(displayWidth(`${prompt}${text}`) / caps.columns) + 1;
    const rows = header.length + inputRows;
    if (rows < caps.rows) output.write(`\x1b[?2026h\x1b[${rows}A\r\x1b[J${prompt}${text}\r\n\x1b[?2026l`);
  }

  private forgetRows(): void {
    Object.assign(this.rl, { prevRows: 0 });
  }

  private remember(text: string, typed: string): void {
    if (!this.isInteractive || !this.history.add(text)) return;
    this.recall.unshift(typed.includes("\n") ? this.toRecallLine(text) : typed);
    this.recall.length = Math.min(this.recall.length, MAX_HISTORY_ENTRIES);
    this.liveHistory.splice(0, this.liveHistory.length, ...this.recall);
  }

  private toRecallLine(text: string): string {
    if (!text.includes("\n")) return text;
    this.historyCount += 1;
    return this.registerPlaceholder("history", this.historyCount, text);
  }

  private registerPlaceholder(kind: "paste" | "history", id: number, text: string): string {
    const lines = text.split("\n").length;
    const token = `[${kind} #${id} +${lines} line${lines === 1 ? "" : "s"}]`;
    this.placeholders.set(token, text);
    return token;
  }

  private collapsePaste(raw: string): string {
    const content = cleanPaste(raw);
    if (!/[\n\t]/.test(content)) return content;
    this.pasteCount += 1;
    return this.registerPlaceholder("paste", this.pasteCount, content);
  }

  private acceptKey(key: string): void {
    if (this.waiter?.kind !== "key") return;
    if (this.waiter.accept) {
      if (!this.waiter.accept(key)) this.waiter.settle(undefined);
      return;
    }
    if (this.waiter.acceptsSequences || [...key].length === 1) this.waiter.settle(key);
  }

  private steerSuggestions(text: string): string {
    const { suggestions } = this;
    if (!suggestions) {
      this.canSuggest = EDIT_KEYS.test(text);
      return text;
    }
    const step = SUGGESTION_STEPS[text];
    if (step) {
      suggestions.move(step);
      this.drawSuggestions();
      return "";
    }
    this.hideSuggestions();
    this.canSuggest = EDIT_KEYS.test(text);
    if (text === "\x1b") return "";
    if (text === "\t") {
      this.canSuggest = suggestions.isDirectory;
      return `${suggestions.completion()}${suggestions.kind === "command" ? " " : ""}`;
    }
    if (text !== "\r" || suggestions.isExact) return text;
    if (suggestions.kind === "command") return `${suggestions.completion()}\r`;
    this.canSuggest = suggestions.isDirectory;
    return suggestions.completion();
  }

  private scheduleSuggestions(): void {
    if (this.isSuggestionDue || !this.options.suggest) return;
    this.isSuggestionDue = true;
    setImmediate(() => {
      this.isSuggestionDue = false;
      this.updateSuggestions();
    });
  }

  private updateSuggestions(): void {
    const { waiter, rl } = this;
    const { suggest, caps } = this.options;
    const isReading = !this.isClosed && !this.isReleased && waiter?.kind === "prompt";
    if (!isReading || !this.canSuggest || waiter.parts.length > 0 || rl.cursor !== rl.line.length) {
      return this.hideSuggestions();
    }
    const found = suggest?.(rl.line);
    if (!found || !caps?.cursor) return this.hideSuggestions();
    this.suggestions = new SuggestionList(found, caps);
    this.drawSuggestions();
  }

  private drawSuggestions(): void {
    const { cols } = this.rl.getCursorPos();
    this.options.output.write(this.suggestions!.render(cols));
  }

  private hideSuggestions(): void {
    if (!this.suggestions) return;
    this.suggestions = undefined;
    this.options.output.write("\x1b[J");
  }

  private interruptKey(): void {
    this.options.onInterrupt?.();
    if (this.waiter?.accept) this.acceptKey(INTERRUPT);
    else if (this.waiter?.kind === "key") this.waiter.settle(INTERRUPT);
  }

  private interruptLine(): void {
    const { waiter, rl } = this;
    const hasDraft = rl.line !== "" || (waiter?.parts.length ?? 0) > 0;
    if (waiter?.kind !== "prompt" || !hasDraft) {
      this.options.onInterrupt?.();
      return;
    }
    waiter.parts = [];
    rl.write(null, { ctrl: true, name: "e" });
    rl.write(null, { ctrl: true, name: "u" });
    this.showPrompt(composePrompt(waiter));
  }

  private handleClose(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    process.off("exit", this.restoreTerminal);
    this.restore();
    if (this.filter) {
      this.options.input.unpipe(this.filter);
      this.options.input.pause();
    }
    const { waiter } = this;
    if (waiter?.kind === "prompt" && waiter.parts.length > 0) this.submit(waiter);
    else waiter?.settle(undefined);
  }

  private restore(): void {
    if (!this.isInteractive) return;
    if (this.options.caps?.motion) this.options.output.write(SHOW_CURSOR);
    this.options.output.write(DISABLE_BRACKETED_PASTE);
    this.options.input.setRawMode?.(false);
  }
}

export function createInputController(options: InputControllerOptions): InputController {
  return new ReadlineInputController(options);
}
