import { stripAnsiAndCr } from "./artifact-store.js";
import type { SessionRecord, TurnEventRecord } from "./types.js";

export const HARNESS_TEXT_PREFIX = "[Harness] ";
export const TAKE_OVER_NOTE = `${HARNESS_TEXT_PREFIX}You take over this session from another model. The handoff above is background, and every request in it is finished. The user's new message follows.`;
export const SETTLED_SWITCH_TEXT = `${HARNESS_TEXT_PREFIX}You take over this session from another model. Every request in the handoff above is finished, so do not repeat or continue that work and do not call tools. Reply with one short sentence that you are ready, then wait for the user's next message.`;
export const CONVERSATION_TOOL = "conversation";

const BRANCH_PROMPT_RE =
  /^Explore this in a separate branch\b[\s\S]*\bCall branch\(\{ goal: (".*") \}\) as your only tool call\.$/;

export interface Exchange {
  seq: number;
  laneId: string;
  request: string;
  answer: string;
  events: TurnEventRecord[];
}

export interface LineRange {
  start: number;
  end: number;
}

export interface RenderedConversation {
  text: string;
  ranges: ReadonlyMap<number, LineRange>;
}

export function extractRequest(text: string): string {
  const quotedGoal = BRANCH_PROMPT_RE.exec(text)?.[1];
  if (quotedGoal === undefined) return text;
  try {
    return String(JSON.parse(quotedGoal)).trim() || text;
  } catch {
    return text;
  }
}

export function listExchanges(records: readonly SessionRecord[]): Exchange[] {
  const exchanges: Exchange[] = [];
  let isGreeting = false;
  for (const event of records) {
    if (event.kind !== "turn_event") continue;
    const text = event.text?.trim() ?? "";
    if (event.type === "user") isGreeting = text === SETTLED_SWITCH_TEXT;
    if (isGreeting) continue;
    if (event.type === "user" || exchanges.length === 0) {
      const request = event.type === "user" ? extractRequest(text) : "";
      exchanges.push({ seq: event.seq, laneId: event.laneId, request, answer: "", events: [] });
    }
    const exchange = exchanges.at(-1)!;
    exchange.events.push(event);
    if (event.type === "assistant_text" && text) exchange.answer = text;
  }
  return exchanges;
}

export function countTools({ events }: Exchange): string {
  const counts = new Map<string, number>();
  for (const { type, toolName } of events) {
    if (type === "tool_call" && toolName) counts.set(toolName, (counts.get(toolName) ?? 0) + 1);
  }
  return [...counts].map(([name, count]) => (count > 1 ? `${name} x${count}` : name)).join(", ");
}

function renderResult(result: TurnEventRecord | undefined): string {
  if (!result) return "(no recorded result)";
  const refs = result.artifactRefs ?? [];
  const isStored = refs.length > 0 && refs.every((ref) => ref.startsWith("out_"));
  const status = result.isError ? "error" : "ok";
  return isStored
    ? `${status}, output stored in ${refs.join(", ")}`
    : `${status}\n${result.toolResult ?? ""}`;
}

function renderExchange({ laneId, request, events }: Exchange, number: number): string {
  const results = new Map(
    events
      .filter(({ type }) => type === "tool_result")
      .map((event) => [`${event.laneId}\0${event.toolCallId}`, event]),
  );
  const steps = events.flatMap((event) => {
    if (event.type === "assistant_text" && event.text?.trim()) return [`assistant: ${event.text.trim()}`];
    if (event.type !== "tool_call") return [];
    const result = results.get(`${event.laneId}\0${event.toolCallId}`);
    return [`tool ${event.toolName} ${JSON.stringify(event.toolArgs ?? {})}: ${renderResult(result)}`];
  });
  return [`=== turn ${number} on ${laneId} ===`, `user: ${request}`, ...steps].join("\n\n");
}

export function renderConversation(exchanges: readonly Exchange[]): RenderedConversation {
  const ranges = new Map<number, LineRange>();
  const parts: string[] = [];
  let start = 1;
  exchanges.forEach((exchange, index) => {
    const part = stripAnsiAndCr(renderExchange(exchange, index + 1)).trimEnd();
    const lines = part.split("\n").length;
    ranges.set(exchange.seq, { start, end: start + lines - 1 });
    start += lines + 1;
    parts.push(part);
  });
  return { text: `${parts.join("\n\n")}\n`, ranges };
}
