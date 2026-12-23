import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveSessionDir, withoutUndoneTurns } from "../core/session-store.js";
import { SCHEMA_VERSION, type SessionRecord, type TurnEventRecord } from "../core/types.js";
import { isLaneKind, type LaneKind } from "./repl.js";
import { layoutWidth, style, type TermCaps } from "./ui/caps.js";
import { ellipsisFor, separatorFor } from "./ui/cards.js";
import { sanitizeLine, truncateWidth } from "./ui/width.js";

const MAX_TITLE_WIDTH = 80;

export interface SessionSummary {
  sessionId: string;
  title: string;
  updatedAt: string;
  lane: LaneKind | undefined;
  modelId: string | undefined;
  turns: number;
}

export interface SessionScanOptions {
  projectRoot: string;
  baseDir?: string;
}

function isRecord(value: unknown): value is SessionRecord {
  const record = value as Partial<SessionRecord> | null;
  return record?.schemaVersion === SCHEMA_VERSION && typeof record.kind === "string";
}

export function readSessionText(sessionDir: string): string {
  return readFileSync(path.join(sessionDir, "session.jsonl"), "utf8");
}

export function parseSessionRecords(source: string): SessionRecord[] {
  return source
    .split("\n")
    .flatMap((line) => {
      try {
        const value: unknown = JSON.parse(line);
        return isRecord(value) ? [value] : [];
      } catch {
        return [];
      }
    });
}

export function readSessionRecords(sessionDir: string): SessionRecord[] {
  return parseSessionRecords(readSessionText(sessionDir));
}

function findActiveLane(records: readonly SessionRecord[]) {
  const created = records.filter((record) => record.kind === "lane_create");
  const switched = records.findLast(
    (record) => record.kind === "lane_switch" && record.mode !== "borrow",
  );
  const activeId = switched?.kind === "lane_switch" ? switched.toLaneId : created[0]?.laneId;
  return created.find(({ laneId }) => laneId === activeId) ?? created[0];
}

function isAgentSession([first]: readonly SessionRecord[]): boolean {
  return first?.kind === "session_init" && first.parentSessionId !== undefined;
}

export function summarizeSession(
  sessionId: string,
  all: readonly SessionRecord[],
): SessionSummary {
  const records = withoutUndoneTurns(all);
  const events = records.filter((record): record is TurnEventRecord => record.kind === "turn_event");
  const prompts = events.filter(({ type }) => type === "user");
  const title = prompts.map(({ text }) => sanitizeLine(text ?? "")).find(Boolean) ?? "(untitled)";
  const activeLane = findActiveLane(records);
  const laneName = activeLane?.laneId.split(/[:_]/, 1)[0] ?? "";
  return {
    sessionId,
    title: truncateWidth(title, MAX_TITLE_WIDTH),
    updatedAt: (events.at(-1) ?? records.at(-1))?.ts ?? "",
    lane: isLaneKind(laneName) ? laneName : undefined,
    modelId: activeLane?.modelId,
    turns: new Set(prompts.map(({ laneId, turnId }) => `${laneId}\0${turnId}`)).size,
  };
}

const AGENT_SESSION_NAME = /\.ag_\d+$/;

export function listProjectSessions({ projectRoot, baseDir }: SessionScanOptions): { sessionId: string; sessionDir: string }[] {
  const projectDir = path.dirname(resolveSessionDir(projectRoot, "_", baseDir));
  try {
    return readdirSync(projectDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !AGENT_SESSION_NAME.test(entry.name))
      .map(({ name }) => ({ sessionId: name, sessionDir: path.join(projectDir, name) }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function listSessions(options: SessionScanOptions): SessionSummary[] {
  return listProjectSessions(options)
    .flatMap(({ sessionId, sessionDir }) => {
      try {
        const records = readSessionRecords(sessionDir);
        return isAgentSession(records) ? [] : [summarizeSession(sessionId, records)];
      } catch {
        return [];
      }
    })
    .filter(({ turns }) => turns > 0)
    .sort(
      (left, right) =>
        right.updatedAt.localeCompare(left.updatedAt) ||
        left.sessionId.localeCompare(right.sessionId),
    );
}

export function findLatestSession(options: SessionScanOptions): SessionSummary | undefined {
  return listSessions(options)[0];
}

export function formatAge(updatedAt: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(updatedAt)) / 60_000);
  if (!Number.isFinite(minutes)) return "unknown";
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

export function renderSessionList(
  sessions: readonly (SessionSummary & { snippet?: string })[],
  { caps, now = Date.now() }: { caps: TermCaps; now?: number },
): string {
  if (sessions.length === 0) return "No sessions for this project yet.";
  const width = layoutWidth(caps);
  return sessions
    .flatMap(({ sessionId, title, updatedAt, lane, modelId, turns, snippet }) => {
      const details = [
        formatAge(updatedAt, now),
        `${turns} turn${turns === 1 ? "" : "s"}`,
        [lane, modelId].filter(Boolean).join("/"),
      ].filter(Boolean);
      const head = `${style(caps, "accent", sessionId)}  ${title}`;
      return [
        head,
        `  ${style(caps, "muted", details.join(separatorFor(caps)))}`,
        ...(snippet && snippet !== title ? [`  ${snippet}`] : []),
      ];
    })
    .map((line) => truncateWidth(line, width, ellipsisFor(caps)))
    .join("\n");
}
