import readline from "node:readline";
import { Transform, type TransformCallback } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { Completer } from "./complete.js";
import { createMemoryHistory, MAX_HISTORY_ENTRIES, type InputHistory } from "./history.js";
import { SuggestionList, type Suggest } from "./suggest.js";
import type { TermCaps } from "./ui/caps.js";
import { FRAME_MS, SHOW_CURSOR } from "./ui/motion.js";
import { stripAnsi } from "./ui/width.js";

export const ENABLE_BRACKETED_PASTE = "\x1b[?2004h";
export const DISABLE_BRACKETED_PASTE = "\x1b[?2004l";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const PARTIAL_ESCAPE_MS = 50;
const QUIET_INPUT_MS = 150;
const MAX_DRAIN_MS = 1_500;
const MAX_TYPE_AHEAD = 1 << 20;
const INTERRUPT = "\x03";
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
}

export interface ReadOptions {
  signal?: AbortSignal;
  continuationPrompt?: string;
  keepDraft?: boolean;
  animate?: (frame: number) => string;
}

export interface InputController {
  readonly isInteractive: boolean;
  readonly lastInputAt: number;
  read(prompt: string, options?: ReadOptions): Promise<string | undefined>;
  ask(question: string, signal?: AbortSignal): Promise<string | undefined>;
  readKey(signal?: AbortSignal): Promise<string | undefined>;
  readKeys(signal?: AbortSignal): Promise<string | undefined>;
  drain(): Promise<void>;
  takeQueuedLines(): string[];
  prefill(text: string): void;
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
  onInterrupt(): void;
  onPaste(text: string): string;
  setRawMode(enabled: boolean): void;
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

  prepend(draft: string): void {
    this.typeAhead = `${draft}${this.typeAhead}`;
  }

  takeLines(cleanPaste: (text: string) => string): string[] {
    const lines: string[] = [];
    let draft = "";
    let consumed = 0;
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
        const line = stripAnsi(draft).replace(UNSAFE_PASTED, "");
        if (/^\s*[/!]/.test(line)) break;
        if (line.trim()) lines.push(line);
        draft = "";
        consumed = match.index + token.length;
      }
    }
    this.typeAhead = this.typeAhead.slice(consumed);
    return lines;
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
  }

  private route(text: string): void {
    if (!text) return;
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
    else this.keepForLater(text.replaceAll("\x04", ""));
  }

  private keepForLater(text: string): void {
    if (this.typeAhead.length + text.length <= MAX_TYPE_AHEAD) this.typeAhead += text;
  }
}

interface Waiter {
  kind: "prompt" | "answer" | "key";
  acceptsSequences?: boolean;
  prompt: string;
  continuationPrompt: string;
  parts: string[];
  isCancelled?: boolean;
  settle(value: string | undefined): void;
}

interface PendingLine {
  text: string;
  isContinued: boolean;
}

function endsWithContinuation(text: string): boolean {
  return /\\*$/.exec(text)![0].length % 2 === 1;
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
    const { animate } = options;
    if (!animate || !waiter || !this.options.caps?.motion) return reading;
    const startedAt = Date.now();
    let frame = 0;
    let last = "";
    const timer = setInterval(() => {
      const isResting = Date.now() - Math.max(startedAt, this.lastInputAt) > RESTING_AFTER_MS;
      frame += 1;
      const next = animate(isResting ? -1 : frame);
      if (next === last || this.waiter !== waiter) return;
      if (this.repaintPrompt(waiter, next)) last = next;
    }, FRAME_MS);
    try {
      return await reading;
    } finally {
      clearInterval(timer);
    }
  }

  private repaintPrompt(waiter: Waiter, prompt: string): boolean {
    const { rl, options, isClosed, isReleased } = this;
    if (isClosed || isReleased || waiter.parts.length > 0) return false;
    const { rows } = rl.getCursorPos();
    if (rows >= (options.caps?.rows ?? 0) - 1) return false;
    waiter.prompt = prompt;
    rl.setPrompt(prompt);
    const up = rows > 0 ? `\x1b[${rows}A` : "";
    options.output.write(`\x1b[?2026h\x1b7${up}\r${prompt}\x1b8\x1b[?2026l`);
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
      if (this.waiter !== waiter) return;
      this.stashDraft(waiter);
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
    const lines = this.filter?.takeLines(cleanPaste) ?? [];
    return lines.map((line) => {
      const text = this.expandPlaceholders(line);
      this.remember(text, line);
      return text;
    });
  }

  prefill(text: string): void {
    this.filter?.prepend(stripAnsi(text).replace(/\r\n?/g, "\n").replace(UNSAFE_PASTED, ""));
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
    if (!this.isClosed && this.waiter && this.waiter.kind !== "key") this.rl.prompt(true);
  }

  close(): void {
    this.pending.length = 0;
    this.rl.close();
  }

  private createFilter(): TerminalInputFilter {
    return new TerminalInputFilter({
      onEdit: (text) => this.steerSuggestions(text),
      onKey: (key) => this.acceptKey(key),
      onInterrupt: () => this.interruptKey(),
      onPaste: (text) => this.collapsePaste(text),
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
      const cancel = (): void => this.waiter?.settle(undefined);
      this.waiter = {
        kind,
        prompt,
        continuationPrompt,
        parts: [],
        settle: (value) => {
          signal?.removeEventListener("abort", cancel);
          this.waiter = undefined;
          this.filter?.setMode("idle");
          resolve(value);
        },
      };
      signal?.addEventListener("abort", cancel, { once: true });
      this.start(this.waiter);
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
    this.showPrompt(waiter.parts.length > 0 ? waiter.continuationPrompt : waiter.prompt);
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
    this.options.output.write("\r\x1b[J");
    if (draft) filter?.prepend(draft);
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
    if (this.waiter?.kind === "key") this.waiter.settle(INTERRUPT);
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
    this.showPrompt(waiter.prompt);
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
