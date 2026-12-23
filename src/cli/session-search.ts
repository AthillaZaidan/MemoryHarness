import { withoutUndoneTurns } from "../core/session-store.js";
import type { SessionRecord } from "../core/types.js";
import {
  listProjectSessions,
  parseSessionRecords,
  readSessionText,
  summarizeSession,
  type SessionScanOptions,
  type SessionSummary,
} from "./sessions.js";
import { sanitizeLine } from "./ui/width.js";

const SNIPPET_BEFORE = 30;
const SNIPPET_CHARS = 110;
const MAX_FOUND = 20;

export interface FoundSession extends SessionSummary {
  snippet: string;
}

interface Match {
  found: FoundSession;
  hasPhrase: boolean;
}

function listTexts(records: readonly SessionRecord[]): string[] {
  return withoutUndoneTurns(records).flatMap((record) => {
    if (record.kind === "agent_finish") return [record.report];
    if (record.kind !== "turn_event") return [];
    if (record.type === "user" || record.type === "assistant_text") return record.text ? [record.text] : [];
    const { toolName, toolArgs } = record;
    return record.type === "tool_call" && toolName === "edit_file" && toolArgs?.["path"]
      ? [`edited ${String(toolArgs["path"])}`]
      : [];
  });
}

function cutSnippet(text: string, words: readonly string[]): string {
  const line = sanitizeLine(text.replace(/\s+/g, " "));
  const lower = line.toLowerCase();
  const first = Math.min(...words.map((word) => lower.indexOf(word)).filter((index) => index >= 0));
  const start = Number.isFinite(first) ? Math.max(0, first - SNIPPET_BEFORE) : 0;
  const cut = line.slice(start, start + SNIPPET_CHARS).trim();
  return `${start > 0 ? "…" : ""}${cut}${start + SNIPPET_CHARS < line.length ? "…" : ""}`;
}

function matchSession(sessionId: string, source: string, words: readonly string[]): Match | undefined {
  const raw = source.toLowerCase();
  if (!words.every((word) => raw.includes(JSON.stringify(word).slice(1, -1)))) return undefined;
  const records = parseSessionRecords(source);
  const phrase = words.join(" ");
  const texts = listTexts(records).map((text) => ({ text, lower: text.toLowerCase().replace(/\s+/g, " ") }));
  if (!words.every((word) => texts.some(({ lower }) => lower.includes(word)))) return undefined;
  const scored = texts
    .map(({ text, lower }) => ({ text, score: words.filter((word) => lower.includes(word)).length + Number(lower.includes(phrase)) }))
    .filter(({ score }) => score > 0);
  const best = scored.reduce((top, entry) => (entry.score > top.score ? entry : top));
  return {
    found: { ...summarizeSession(sessionId, records), snippet: cutSnippet(best.text, words) },
    hasPhrase: best.score > words.length,
  };
}

export function searchSessions(query: string, options: SessionScanOptions): FoundSession[] {
  const words = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
  if (words.length === 0) return [];
  return listProjectSessions(options)
    .flatMap(({ sessionId, sessionDir }) => {
      try {
        return matchSession(sessionId, readSessionText(sessionDir), words) ?? [];
      } catch {
        return [];
      }
    })
    .filter(({ found }) => found.turns > 0)
    .sort(
      (left, right) =>
        Number(right.hasPhrase) - Number(left.hasPhrase) || right.found.updatedAt.localeCompare(left.found.updatedAt),
    )
    .slice(0, MAX_FOUND)
    .map(({ found }) => found);
}
