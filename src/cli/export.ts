import { writeFileSync } from "node:fs";
import path from "node:path";
import { withoutUndoneTurns } from "../core/session-store.js";
import type { SessionRecord, TurnEventRecord } from "../core/types.js";
import { summarizeSession } from "./sessions.js";
import { sanitizeLine, sanitizeText } from "./ui/width.js";

export const SECRET_WARNING =
  "This transcript includes prompts, commands, and tool output. Check it for secrets before you share it.";

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bAIza[A-Za-z0-9_-]{30,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[A-Z0-9]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

export class ExportExistsError extends Error {
  constructor(filePath: string) {
    super(`${filePath} already exists. Choose another name or overwrite it explicitly.`);
    this.name = "ExportExistsError";
  }
}

export interface ExportOptions {
  sessionId: string;
  records: readonly SessionRecord[];
  filePath: string;
  overwrite?: boolean;
}

export interface ExportResult {
  filePath: string;
  bytes: number;
  warning: string;
  hasLikelySecrets: boolean;
}

function fenced(text: string, language = ""): string {
  const longest = Math.max(0, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${text.replace(/\n$/, "")}\n${fence}`;
}

function inlineCode(text: string): string {
  return `\`${sanitizeLine(text).replaceAll("`", "'")}\``;
}

function renderEvent(event: TurnEventRecord, toolNames: ReadonlyMap<string, string>): string[] {
  const text = sanitizeText(event.text ?? "").trim();
  switch (event.type) {
    case "user":
      return ["## User", ...(text ? [text] : [])];
    case "assistant_text":
      return text ? ["## Assistant", text] : [];
    case "tool_call":
      return [
        `### Tool call: ${inlineCode(event.toolName ?? "unknown")}`,
        fenced(JSON.stringify(event.toolArgs ?? {}, null, 2), "json"),
      ];
    case "tool_result": {
      const name = event.toolName ?? toolNames.get(event.toolCallId ?? "");
      const refs = event.artifactRefs ?? [];
      const outcome = event.isError ? "Tool error" : "Tool result";
      const output = sanitizeText(event.toolResult ?? "");
      return [
        `### ${outcome}${name ? `: ${inlineCode(name)}` : ""}`,
        ...(refs.length > 0 ? [`Artifacts: ${refs.map(inlineCode).join(", ")}`] : []),
        output.trim() ? fenced(output) : "_No output._",
      ];
    }
    case "turn_end":
      return text && text !== "end_turn" ? [`_Turn ended: ${sanitizeLine(text)}_`] : [];
  }
}

export function renderTranscript(sessionId: string, all: readonly SessionRecord[]): string {
  const records = withoutUndoneTurns(all);
  const { title, lane, modelId, turns, updatedAt } = summarizeSession(sessionId, records);
  const events = records.filter((record): record is TurnEventRecord => record.kind === "turn_event");
  const toolNames = new Map(
    events.flatMap(({ toolCallId, toolName }): [string, string][] =>
      toolCallId && toolName ? [[toolCallId, toolName]] : [],
    ),
  );
  const target = [lane, modelId].filter(Boolean).join("/");
  const facts = [
    `- Session: ${inlineCode(sessionId)}`,
    ...(target ? [`- Lane: ${inlineCode(target)}`] : []),
    `- Turns: ${turns}`,
    ...(updatedAt ? [`- Updated: ${updatedAt}`] : []),
  ].join("\n");
  const blocks = events.flatMap((event) => renderEvent(event, toolNames));
  return `${[`# ${title}`, facts, ...blocks].join("\n\n")}\n`;
}

export function exportSession(options: ExportOptions): ExportResult {
  const { sessionId, records, overwrite = false } = options;
  const filePath = path.resolve(options.filePath);
  const content = renderTranscript(sessionId, records);
  try {
    writeFileSync(filePath, content, { flag: overwrite ? "w" : "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ExportExistsError(filePath);
    throw error;
  }
  const hasLikelySecrets = SECRET_PATTERNS.some((pattern) => pattern.test(content));
  return {
    filePath,
    bytes: Buffer.byteLength(content),
    warning: hasLikelySecrets ? `It looks like it contains a secret. ${SECRET_WARNING}` : SECRET_WARNING,
    hasLikelySecrets,
  };
}
