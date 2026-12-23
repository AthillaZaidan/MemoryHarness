import { isUnreadableCall } from "../../core/tool-arguments.js";
import type { LaneEvent, ToolCall, ToolResult } from "../../core/types.js";
import type { StyleName, TermCaps } from "./caps.js";
import { describeToolCall } from "./cards.js";
import { renderMarkdown } from "./markdown.js";
import { MAX_THOUGHT_CHARS, SHOWN_THOUGHT_MS, stepColor, summarizeThought, Trunk } from "./trunk.js";
import { truncateWidth } from "./width.js";

const MAX_ENTRIES = 400;
const BRANCH_TOOLS: ReadonlySet<string> = new Set(["branch", "fold", "discard"]);

type EventOf<T extends LaneEvent["type"]> = Extract<LaneEvent, { type: T }>;

interface CallEntry {
  kind: "call";
  toolCall: ToolCall;
  startedAt: number;
  endedAt?: number;
  toolResult?: ToolResult;
  durationMs?: number;
  exitCode?: number;
}

interface ThoughtEntry {
  kind: "thought";
  text: string;
  startedAt: number;
  endedAt?: number;
}

type FeedEntry =
  | CallEntry
  | ThoughtEntry
  | { kind: "text"; text: string; messageId?: string; isOpen: boolean }
  | { kind: "user"; text: string; at: number }
  | { kind: "output"; text: string }
  | { kind: "branch"; event: EventOf<"branch_event">; goal?: string; at: number }
  | { kind: "problem"; event: EventOf<"error"> };

interface Settled {
  columns: number;
  count: number;
  trunk: Trunk;
  lines: string[];
}

export interface FeedMark {
  kind: "step" | "thought" | "told";
  at: number;
  until?: number;
  color: StyleName;
}

function isOpen(entry: FeedEntry): boolean {
  if (entry.kind === "call") return !entry.toolResult;
  if (entry.kind === "thought") return entry.endedAt === undefined;
  return entry.kind === "text" && entry.isOpen;
}

export class AgentFeed {
  answers = 0;

  private entries: FeedEntry[] = [];
  private settled: Settled | undefined;
  private phase = "waiting";
  private since: number;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
    this.since = now();
  }

  get isEmpty(): boolean {
    return this.entries.length === 0;
  }

  get marks(): FeedMark[] {
    return this.entries.flatMap((entry): FeedMark[] => {
      switch (entry.kind) {
        case "call":
          return [
            { kind: "step", at: entry.startedAt, until: entry.endedAt, color: stepColor(entry.toolCall.name) },
          ];
        case "thought":
          return [{ kind: "thought", at: entry.startedAt, until: entry.endedAt, color: "ember" }];
        case "user":
          return [{ kind: "told", at: entry.at, until: entry.at, color: "ember" }];
        default:
          return [];
      }
    });
  }

  say(text: string, at = this.now()): void {
    this.closeText();
    this.add({ kind: "user", text, at });
    this.enter("waiting", at);
  }

  output(text: string): void {
    this.closeText();
    const last = this.entries.at(-1);
    if (last?.kind !== "output" || this.settled?.count === this.entries.length) {
      return this.add({ kind: "output", text });
    }
    last.text += last.text.endsWith("\n") ? text : `\n${text}`;
  }

  append(text: string): void {
    const last = this.entries.at(-1);
    if (last?.kind === "output" && this.settled?.count !== this.entries.length) last.text += text;
    else this.output(text);
  }

  record(event: LaneEvent, at = this.now()): void {
    if (event.type !== "status" && event.type !== "thinking_delta" && event.type !== "usage") {
      this.closeThought(at);
    }
    switch (event.type) {
      case "status":
        this.enter(event.phase, at);
        if (event.phase !== "thinking") return this.closeThought(at);
        this.closeText();
        if (!this.openThought) this.add({ kind: "thought", text: "", startedAt: at });
        return;
      case "thinking_delta": {
        const { openThought } = this;
        if (openThought) openThought.text = (openThought.text + event.text).slice(-MAX_THOUGHT_CHARS);
        return;
      }
      case "text_delta":
        return this.stream(event);
      case "text":
        return this.finishText(event);
      case "message_reset":
        this.entries = this.entries.filter(
          (entry) => entry.kind !== "text" || entry.messageId !== event.messageId,
        );
        this.settled = undefined;
        return;
      case "tool_call":
        this.closeText();
        return this.add({ kind: "call", toolCall: event.toolCall, startedAt: at });
      case "tool_end":
        return this.amend(event.toolCallId, { durationMs: event.durationMs, exitCode: event.exitCode });
      case "tool_result":
        this.enter("waiting", at);
        return this.amend(event.toolResult.toolUseId, { toolResult: event.toolResult, endedAt: at });
      case "branch_event":
        this.closeText();
        return this.add({ kind: "branch", event, goal: this.findGoal(event), at });
      case "error":
        this.closeText();
        return this.add({ kind: "problem", event });
      case "turn_end":
        this.closeCalls(at);
        this.enter("waiting", at);
        return this.closeText();
    }
  }

  render(caps: TermCaps, frame: number, { isActive = false } = {}): string[] {
    const settled = this.settle(caps);
    const rest = this.entries.slice(settled.count);
    if (rest.length === 0 && !isActive) return settled.lines;
    const trunk = settled.trunk.copy();
    const lines = [
      ...settled.lines,
      ...rest.flatMap((entry) => this.renderEntry(entry, trunk, caps, frame)),
    ];
    if (!isActive || rest.some(isOpen)) return lines;
    const { phase, since } = this;
    return [...lines, ...trunk.live({ phase, since, now: this.now(), tools: [], agents: [] }, frame)];
  }

  private enter(phase: string, at: number): void {
    if (phase === this.phase && phase !== "waiting") return;
    this.phase = phase;
    this.since = at;
  }

  private findGoal({ action }: EventOf<"branch_event">): string | undefined {
    if (action !== "open") return undefined;
    const call = this.entries.findLast((entry) => entry.kind === "call" && entry.toolCall.name === "branch");
    return call?.kind === "call" ? String(call.toolCall.args["goal"] ?? "") : undefined;
  }

  private settle(caps: TermCaps): Settled {
    if (this.settled?.columns !== caps.columns) this.settled = undefined;
    this.settled ??= {
      columns: caps.columns,
      count: 0,
      trunk: new Trunk({ caps, heat: "ember" }),
      lines: [],
    };
    const { settled } = this;
    for (const entry of this.entries.slice(settled.count)) {
      if (isOpen(entry)) break;
      settled.lines.push(...this.renderEntry(entry, settled.trunk, caps, 0));
      settled.count += 1;
    }
    return settled;
  }

  private renderEntry(entry: FeedEntry, trunk: Trunk, caps: TermCaps, frame: number): string[] {
    const fit = (text: string): string[] =>
      text.split("\n").map((line) => truncateWidth(line, caps.columns - 1, "…"));
    switch (entry.kind) {
      case "user":
        return fit(trunk.steer(entry.text));
      case "output":
        return fit(`${trunk.beginText()}\n${entry.text.replace(/\n+$/, "")}`);
      case "branch":
        return fit(trunk.branch(entry.event, entry.goal));
      case "problem":
        return fit(trunk.problem(entry.event));
      case "text":
        return fit(`${trunk.beginText()}\n${renderMarkdown(entry.text, { caps }).trimEnd()}`);
      case "thought": {
        const { startedAt, endedAt, text } = entry;
        const thought = summarizeThought(text);
        if (endedAt === undefined) {
          const work = { phase: "thinking", since: startedAt, now: this.now(), thought, tools: [], agents: [] };
          return trunk.live(work, frame);
        }
        return endedAt - startedAt < SHOWN_THOUGHT_MS ? [] : fit(trunk.thought(endedAt - startedAt, thought));
      }
      case "call": {
        const { toolCall, toolResult, startedAt, durationMs, exitCode } = entry;
        if (toolResult) {
          const isHidden = BRANCH_TOOLS.has(toolCall.name) && !toolResult.isError;
          if (isHidden || isUnreadableCall(toolCall.args)) return [];
          return fit(trunk.step({ toolCall, toolResult, durationMs, exitCode }));
        }
        const tools = [{ name: toolCall.name, target: describeToolCall(toolCall), startedAt }];
        return trunk.live({ phase: "", since: startedAt, now: this.now(), tools, agents: [] }, frame);
      }
    }
  }

  private stream({ messageId, text }: EventOf<"text_delta">): void {
    const last = this.entries.at(-1);
    if (last?.kind === "text" && last.isOpen && last.messageId === messageId) last.text += text;
    else {
      this.closeText();
      this.add({ kind: "text", text, messageId, isOpen: true });
    }
  }

  private finishText({ messageId, text }: EventOf<"text">): void {
    const streamed = this.entries.findLast(
      (entry) => entry.kind === "text" && messageId !== undefined && entry.messageId === messageId,
    );
    this.answers += 1;
    this.closeText();
    if (!streamed) this.add({ kind: "text", text, messageId, isOpen: false });
  }

  private closeText(): void {
    for (const entry of this.entries.slice(this.settled?.count ?? 0)) {
      if (entry.kind === "text") entry.isOpen = false;
    }
  }

  private closeThought(at: number): void {
    const { openThought } = this;
    if (openThought) openThought.endedAt = at;
  }

  private get openThought(): ThoughtEntry | undefined {
    return this.entries
      .slice(this.settled?.count ?? 0)
      .find((entry): entry is ThoughtEntry => entry.kind === "thought" && isOpen(entry));
  }

  private closeCalls(at: number): void {
    for (const entry of this.entries.slice(this.settled?.count ?? 0)) {
      if (entry.kind !== "call" || entry.toolResult) continue;
      const { id } = entry.toolCall;
      Object.assign(entry, {
        endedAt: at,
        toolResult: { toolUseId: id, content: "Stopped before it finished.", isError: true },
      });
    }
  }

  private amend(toolCallId: string, details: Partial<Omit<CallEntry, "kind" | "toolCall">>): void {
    const entry = this.entries.findLast(
      (candidate): candidate is CallEntry =>
        candidate.kind === "call" && candidate.toolCall.id === toolCallId,
    );
    if (entry) Object.assign(entry, details);
  }

  private add(entry: FeedEntry): void {
    this.entries.push(entry);
    if (this.entries.length <= MAX_ENTRIES) return;
    this.entries = this.entries.slice(-Math.floor(MAX_ENTRIES / 2));
    this.settled = undefined;
  }
}
