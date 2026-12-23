import type { LaneEvent, ToolCall, ToolResult } from "../../core/types.js";
import type { TermCaps } from "./caps.js";
import { describeToolCall } from "./cards.js";
import { renderMarkdown } from "./markdown.js";
import { Trunk } from "./trunk.js";
import { truncateWidth } from "./width.js";

const MAX_ENTRIES = 400;

type EventOf<T extends LaneEvent["type"]> = Extract<LaneEvent, { type: T }>;

interface CallEntry {
  kind: "call";
  toolCall: ToolCall;
  startedAt: number;
  toolResult?: ToolResult;
  durationMs?: number;
  exitCode?: number;
}

type FeedEntry =
  | CallEntry
  | { kind: "text"; text: string; messageId?: string; isOpen: boolean }
  | { kind: "user"; text: string }
  | { kind: "problem"; event: EventOf<"error"> };

interface Settled {
  columns: number;
  count: number;
  trunk: Trunk;
  lines: string[];
}

export class AgentFeed {
  private entries: FeedEntry[] = [];
  private settled: Settled | undefined;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  get isEmpty(): boolean {
    return this.entries.length === 0;
  }

  say(text: string): void {
    this.closeText();
    this.add({ kind: "user", text });
  }

  record(event: LaneEvent): void {
    switch (event.type) {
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
        return this.add({ kind: "call", toolCall: event.toolCall, startedAt: this.now() });
      case "tool_end":
        return this.amend(event.toolCallId, { durationMs: event.durationMs, exitCode: event.exitCode });
      case "tool_result":
        return this.amend(event.toolResult.toolUseId, { toolResult: event.toolResult });
      case "error":
        this.closeText();
        return this.add({ kind: "problem", event });
      case "turn_end":
        return this.closeText();
    }
  }

  render(caps: TermCaps, frame: number): string[] {
    const settled = this.settle(caps);
    const rest = this.entries.slice(settled.count);
    if (rest.length === 0) return settled.lines;
    const trunk = settled.trunk.copy();
    return [
      ...settled.lines,
      ...rest.flatMap((entry) => this.renderEntry(entry, trunk, caps, frame)),
    ];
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
      const isOpen = entry.kind === "call" ? !entry.toolResult : entry.kind === "text" && entry.isOpen;
      if (isOpen) break;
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
      case "problem":
        return fit(trunk.problem(entry.event));
      case "text":
        return fit(`${trunk.beginText()}\n${renderMarkdown(entry.text, { caps }).trimEnd()}`);
      case "call": {
        const { toolCall, toolResult, startedAt, durationMs, exitCode } = entry;
        if (toolResult) return fit(trunk.step({ toolCall, toolResult, durationMs, exitCode }));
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
    if (streamed) return this.closeText();
    this.closeText();
    this.add({ kind: "text", text, messageId, isOpen: false });
  }

  private closeText(): void {
    for (const entry of this.entries.slice(this.settled?.count ?? 0)) {
      if (entry.kind === "text") entry.isOpen = false;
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
