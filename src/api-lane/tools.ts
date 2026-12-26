import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  createReadStream,
  existsSync,
  ftruncateSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import {
  access,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  AUTO_OUTLINE_MIN_LINES,
  detectOutlineLanguage,
  extractFileOutline,
  formatFileOutline,
  shouldAutoOutline,
} from "../core/file-outline.js";
import { sniffMediaType, type RawMedia } from "../core/media-store.js";
import {
  assertWithinWorkspace,
  assertWritableWorkspacePath,
  WorkspaceEscapeError,
} from "../core/permissions.js";
import { registerChildProcess, unregisterChildProcess } from "../core/process-registry.js";
import { readMedia, type SupportsMedia } from "../core/read-media.js";
import {
  wrapSandboxedCommand,
  type SandboxMode,
  type WrappedCommand,
} from "../core/sandbox.js";
import { createUnattendedShellEnv } from "../core/shell-env.js";
import { MAX_REGEX_LINE_CHARS, NESTED_QUANTIFIER } from "../core/unfold.js";
import type {
  PermissionPolicy,
  PermissionRequest,
  ToolCall,
  ToolDefinition,
} from "../core/types.js";

export const DEFAULT_SHELL_TIMEOUT_MS = 60_000;
export const MAX_SHELL_TIMEOUT_MS = 600_000;
export const SHELL_CAPTURE_CAP_BYTES = 10 * 1024 * 1024;
const CAPTURE_HEAD_FRACTION = 0.2;
const CAPTURE_NOTE_RESERVE_BYTES = 1024;
const MAX_READ_BYTES = 10 * 1024 * 1024;
const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
const MAX_GREP_MATCHES = 5_000;
const MAX_GLOB_RESULTS = 5_000;
const MAX_GREP_LINE_CHARS = 500;
const PIPE_DRAIN_GRACE_MS = 250;
const READ_CONCURRENCY = 12;
const STAT_CONCURRENCY = 64;
const STREAM_CHUNK_BYTES = 1024 * 1024;
const MAX_STREAM_LINE_CHARS = 4 * 1024 * 1024;
const STREAM_LINE_OVERLAP_CHARS = 64 * 1024;
const MAX_FILE_LIST_BYTES = 256 * 1024 * 1024;
const MEDIA_PATH = /\.(?:png|jpe?g|gif|webp|pdf)$/i;
const DIFF_CONTEXT_LINES = 3;
const MAX_DIFF_LCS_CELLS = 1_000_000;
const MAX_DIFF_LINE_CHARS = 500;
const MAX_PREVIEW_DIFF_LINES = 400;
const MAX_RESULT_DIFF_LINES = 40;
const MAX_REPORTED_MATCH_LINES = 10;
const MAX_CLOSEST_SCAN_LINES = 50_000;
const MAX_CLOSEST_REGION_LINES = 10;
const MIN_CLOSEST_SIMILARITY = 0.3;
const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set([".git", "node_modules"]);

const text = (description: string) => ({ type: "string", description });
const count = (description: string) => ({ type: "integer", minimum: 1, description });
const list = (description: string) => ({
  type: "array",
  items: { type: "string" },
  description,
});
const schema = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

function freezeDeep<T extends object>(value: T): T {
  for (const child of Object.values(value)) {
    if (child !== null && typeof child === "object") freezeDeep(child);
  }
  return Object.freeze(value);
}

export const CORE_TOOL_DEFINITIONS: readonly ToolDefinition[] = freezeDeep([
  {
    name: "read_file",
    description:
      "Read a workspace file: text, an image, or a PDF. Long results end with the next startLine to request.",
    inputSchema: schema(
      {
        path: text("Relative to the workspace root."),
        startLine: count("First line, from 1."),
        endLine: count("Last line, inclusive."),
        pages: text('PDF pages, such as "3" or "1-5".'),
        outline: { type: "boolean" },
        full: { type: "boolean" },
      },
      ["path"],
    ),
  },
  {
    name: "edit_file",
    description:
      "Replace exact text in a workspace file, or create a file.",
    inputSchema: schema(
      {
        path: text("Relative to the workspace root."),
        oldString: text("Text to replace. Must match exactly once unless replaceAll is true. Empty creates a new file."),
        newString: text("Replacement text, or the content of the new file."),
        replaceAll: { type: "boolean" },
      },
      ["path", "oldString", "newString"],
    ),
  },
  {
    name: "grep",
    description:
      "Search the text of workspace files. Skips .git, node_modules, files ignored by git, binary files, and symlinks.",
    inputSchema: schema(
      {
        pattern: text("Literal text, or a JavaScript regular expression when regex is true."),
        path: text("File or directory. Defaults to the workspace root."),
        glob: text("Only search files that match, with the same rules as the glob tool."),
        ignoreCase: { type: "boolean" },
        regex: { type: "boolean" },
      },
      ["pattern"],
    ),
  },
  {
    name: "glob",
    description:
      "List workspace files matching a glob such as **/*.ts. Skips .git, node_modules, files ignored by git, and symlinks.",
    inputSchema: schema(
      {
        pattern: text("Matched against paths relative to the searched directory. Without /, it matches file names."),
        path: text("Directory. Defaults to the workspace root."),
      },
      ["pattern"],
    ),
  },
  {
    name: "run_shell",
    description:
      "Run a command with /bin/sh in the workspace root and return its stdout and stderr. It has no terminal and no stdin, so pass flags that avoid prompts.",
    inputSchema: schema(
      {
        command: { type: "string" },
        timeoutMs: {
          type: "integer",
          minimum: 1,
          maximum: MAX_SHELL_TIMEOUT_MS,
          description: `Defaults to ${DEFAULT_SHELL_TIMEOUT_MS}. Ignored with background.`,
        },
        background: {
          type: "boolean",
          description: "Return at once and keep the command running. You are told when it ends, so do not poll.",
        },
      },
      ["command"],
    ),
  },
  {
    name: "branch",
    description:
      "Open a branch whose steps are later folded into a short result. Must be the only tool call in the turn. Branches cannot be nested.",
    inputSchema: schema({ goal: text("What the branch should find out or accomplish.") }, ["goal"]),
  },
  {
    name: "fold",
    description:
      "Finish the open branch and keep only this summary. Must be the only tool call in the turn.",
    inputSchema: schema(
      {
        findings: list("What was established or accomplished."),
        rejected: list("What was ruled out, and why."),
        evidence: list("File locations and artifact refs."),
        openQuestions: { type: "array", items: { type: "string" } },
      },
      ["findings"],
    ),
  },
  {
    name: "discard",
    description:
      "Abandon the open branch and keep only the reason. Files are NOT reverted. Must be the only tool call in the turn.",
    inputSchema: schema({ reason: text("Why this approach failed.") }, ["reason"]),
  },
  {
    name: "unfold",
    description:
      "Read or search stored artifacts by line, literal, FTS, or regex.",
    inputSchema: schema(
      {
        ref: text('Artifact ref (out_N, br_N, cap_N, ep_N) or "*" for all.'),
        pattern: text('Search query (default mode: literal for ref, fts for "*").'),
        mode: { type: "string", enum: ["literal", "fts", "regex"] },
        startLine: { type: "integer", minimum: 1 },
        endLine: { type: "integer", minimum: 1 },
        charOffset: {
          type: "integer",
          minimum: 0,
          description: "Offset within startLine, for very long lines.",
        },
      },
      ["ref"],
    ),
  },
]);

export interface ShellCaptureTarget {
  ref: string;
  partialPath: string;
  finalPath: string;
}

export interface ShellCapture {
  ref: string;
  path: string;
  sha256: string;
  bytes: number;
  lines: number;
}

export interface ToolExecution {
  rawText: string;
  isError: boolean;
  exitCode?: number;
  command?: string;
  path?: string;
  capture?: ShellCapture;
  startLine?: number;
  media?: RawMedia[];
  keepInline?: boolean;
}

export interface ToolOutputLimits {
  readLines: number;
  readBytes: number;
  grepMatches: number;
}

export const DEFAULT_OUTPUT_LIMITS: Readonly<ToolOutputLimits> = Object.freeze({
  readLines: 2_000,
  readBytes: 15 * 1024 - 1,
  grepMatches: 100,
});

export interface ShellHandOff {
  readonly hasRoom: boolean;
  onRequest(listener: () => void): () => void;
  adopt(command: string, shell: { child: ChildProcess; output: Buffer; startedAt: number }): { id: string };
}

export interface CodingToolsOptions {
  workspaceRoot: string;
  permissions: PermissionPolicy;
  env?: NodeJS.ProcessEnv;
  shellTimeoutMs?: number;
  shellCaptureCapBytes?: number;
  sandboxMode?: SandboxMode;
  sandboxExtraWritePaths?: readonly string[];
  outputLimits?: Partial<ToolOutputLimits>;
  supportsMedia?: SupportsMedia;
  startBackground?: (command: string) => Promise<ToolExecution>;
  shellHandOff?: ShellHandOff;
  readableRoots?: readonly string[];
  beginShellCapture?: (command: string) => Promise<ShellCaptureTarget>;
  beforeEdit?: (relPath: string) => Promise<void> | void;
  afterEdit?: (relPath: string) => Promise<void> | void;
  afterShell?: (command: string, exitCode: number | undefined) => void;
  autoOutline?: boolean;
  onFileModified?: (relPath: string) => Promise<void> | void;
}

class ToolInputError extends Error {}

class BinaryFileError extends Error {}

function requireText(args: Record<string, unknown>, key: string, allowEmpty = false): string {
  const value = args[key];
  if (typeof value !== "string" || (!allowEmpty && value === "")) {
    throw new ToolInputError(
      `${key} must be a ${allowEmpty ? "" : "non-empty "}string`,
    );
  }
  return value;
}

function optionalText(args: Record<string, unknown>, key: string): string | undefined {
  return args[key] === undefined ? undefined : requireText(args, key);
}

function optionalCount(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new ToolInputError(`${key} must be a positive integer`);
  }
  return value;
}

function optionalFlag(args: Record<string, unknown>, key: string): boolean {
  const value = args[key];
  if (value !== undefined && typeof value !== "boolean") {
    throw new ToolInputError(`${key} must be a boolean`);
  }
  return value === true;
}

function isBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, 8 * 1024).includes(0);
}

function countLines(content: Uint8Array): number {
  if (content.length === 0) return 0;
  let lines = content[content.length - 1] === 0x0a ? 0 : 1;
  for (const byte of content) if (byte === 0x0a) lines += 1;
  return lines;
}

interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

interface TextRange {
  start: number;
  end: number;
}

interface DiffLine {
  kind: " " | "+" | "-";
  text: string;
}

interface EditPlan {
  exists: boolean;
  before: Buffer;
  after: string;
  edits: TextEdit[];
  normalized: boolean;
  preview: NonNullable<PermissionRequest["preview"]>;
  shortDiff: string;
}

const splitLines = (value: string): string[] => value.match(/[^\n]*\n|[^\n]+$/g) ?? [];

const plural = (amount: number, noun: string): string =>
  `${amount} ${noun}${amount === 1 ? "" : "s"}`;

function clip(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const kept = value.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, "");
  return `${kept}... [+${value.length - kept.length} chars]`;
}

function findOverlapping(content: string, needle: string): number[] {
  const found: number[] = [];
  for (let at = content.indexOf(needle); at !== -1; at = content.indexOf(needle, at + 1)) {
    found.push(at);
  }
  return found;
}

function normalizeCharacter(character: string): string {
  if (/[\u2018\u2019\u201A\u201B]/.test(character)) return "'";
  if (/[\u201C\u201D\u201E\u201F]/.test(character)) return '"';
  if (/[\u2010-\u2015\u2212]/.test(character)) return "-";
  return character;
}

function normalizeText(content: string): { text: string; offsets: Uint32Array } {
  const offsets = new Uint32Array(content.length + 1);
  const pieces: string[] = [];
  let length = 0;
  let lineStart = 0;
  while (lineStart < content.length) {
    const newline = content.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? content.length : newline;
    let textEnd = lineEnd;
    const hasCarriageReturn = newline !== -1 && content[lineEnd - 1] === "\r" && lineEnd > lineStart;
    if (hasCarriageReturn) textEnd -= 1;
    const breakOffset = textEnd;
    while (textEnd > lineStart && /[ \t]/.test(content[textEnd - 1]!)) textEnd -= 1;
    for (let at = lineStart; at < textEnd; at += 1) offsets[length++] = at;
    pieces.push(
      content
        .slice(lineStart, textEnd)
        .replace(/[\u2010-\u2015\u2018-\u201F\u2212]/g, normalizeCharacter),
    );
    if (newline === -1) break;
    offsets[length++] = breakOffset;
    pieces.push("\n");
    lineStart = newline + 1;
  }
  offsets[length] = content.length;
  return { text: pieces.join(""), offsets: offsets.subarray(0, length + 1) };
}

function findNormalized(content: string, oldString: string): TextRange[] {
  const needle = normalizeText(oldString).text;
  if (needle.trim() === "") return [];
  const { text: haystack, offsets } = normalizeText(content);
  const mustEndLine = /[ \t]$/.test(oldString);
  return findOverlapping(haystack, needle)
    .filter((start) => {
      const next = haystack[start + needle.length];
      return !mustEndLine || next === undefined || next === "\n";
    })
    .map((start) => ({ start: offsets[start]!, end: offsets[start + needle.length]! }));
}

function dropOverlapping(ranges: readonly TextRange[]): TextRange[] {
  const kept: TextRange[] = [];
  for (const range of ranges) {
    if (range.start >= (kept.at(-1)?.end ?? 0)) kept.push(range);
  }
  return kept;
}

function lineEndingOf(content: string): "\r\n" | "\n" {
  const newlines = content.split("\n").length - 1;
  const carriageReturns = content.split("\r\n").length - 1;
  return carriageReturns * 2 > newlines ? "\r\n" : "\n";
}

function locateEdits(
  content: string,
  requestedOld: string,
  requestedNew: string,
): { ranges: TextRange[]; replacement: (range: TextRange) => string; normalized: boolean } {
  const oldString = requestedOld.replace(/^\uFEFF(?=[^])/, "");
  const newString = oldString === requestedOld ? requestedNew : requestedNew.replace(/^\uFEFF/, "");
  const fileEnding = lineEndingOf(content);
  const endingFor = ({ start, end }: TextRange): string =>
    /\r?\n/.exec(content.slice(start, end))?.[0] ?? fileEnding;
  const exact = findOverlapping(content, oldString).map((start) => ({
    start,
    end: start + oldString.length,
  }));
  if (exact.length > 0) {
    return {
      ranges: exact,
      normalized: false,
      replacement: (range) =>
        endingFor(range) === "\r\n" && !oldString.includes("\r")
          ? newString.replace(/\r?\n/g, "\r\n")
          : newString,
    };
  }
  return {
    ranges: findNormalized(content, oldString),
    normalized: true,
    replacement: (range) => newString.replace(/\r?\n/g, endingFor(range)),
  };
}

function applyEdits(content: string, edits: readonly TextEdit[], from = 0, to = content.length): string {
  const pieces: string[] = [];
  let cursor = from;
  for (const { start, end, replacement } of edits) {
    pieces.push(content.slice(cursor, start), replacement);
    cursor = end;
  }
  pieces.push(content.slice(cursor, to));
  return pieces.join("");
}

function describeMatchLines(content: string, ranges: readonly TextRange[]): string {
  const lines: number[] = [];
  let line = 1;
  let newline = content.indexOf("\n");
  for (const { start } of ranges) {
    while (newline !== -1 && newline < start) {
      line += 1;
      newline = content.indexOf("\n", newline + 1);
    }
    if (lines.at(-1) === line) continue;
    if (lines.length === MAX_REPORTED_MATCH_LINES) return `lines ${lines.join(", ")}, ...`;
    lines.push(line);
  }
  return `${lines.length === 1 ? "line" : "lines"} ${lines.join(", ")}`;
}

function lineSimilarity(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return (2 * shared) / (left.size + right.size);
}

function describeClosestRegion(content: string, oldString: string): string {
  const wordsOf = (line: string): Set<string> =>
    new Set(line.slice(0, MAX_DIFF_LINE_CHARS).match(/\w+|[^\s\w]/g) ?? []);
  const wanted = oldString.trim().split("\n").slice(0, MAX_CLOSEST_REGION_LINES).map(wordsOf);
  const lines = content.split("\n", MAX_CLOSEST_SCAN_LINES);
  const candidates = lines.map(wordsOf);
  let best = { score: 0, index: -1 };
  for (let index = 0; index < candidates.length; index += 1) {
    let score = 0;
    for (let offset = 0; offset < wanted.length && index + offset < candidates.length; offset += 1) {
      score += lineSimilarity(wanted[offset]!, candidates[index + offset]!);
    }
    if (score > best.score) best = { score, index };
  }
  if (best.score / wanted.length < MIN_CLOSEST_SIMILARITY) return "";
  const region = lines.slice(best.index, best.index + wanted.length);
  const excerpt = region.map((line) => clip(line.replace(/\r$/, ""), 200)).join("\n");
  return `; closest region is lines ${best.index + 1}-${best.index + region.length}:\n${excerpt}`;
}

function diffLines(before: readonly string[], after: readonly string[]): DiffLine[] {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head += 1;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail += 1;
  }
  const removed = before.slice(head, before.length - tail);
  const added = after.slice(head, after.length - tail);
  const as = (kind: DiffLine["kind"], lines: readonly string[]): DiffLine[] =>
    lines.map((line) => ({ kind, text: line }));
  const middle: DiffLine[] = [];
  let left = 0;
  let right = 0;
  if (removed.length > 0 && added.length > 0 && removed.length * added.length <= MAX_DIFF_LCS_CELLS) {
    const width = added.length + 1;
    const common = new Uint32Array((removed.length + 1) * width);
    for (let i = removed.length - 1; i >= 0; i -= 1) {
      for (let j = added.length - 1; j >= 0; j -= 1) {
        common[i * width + j] =
          removed[i] === added[j]
            ? common[(i + 1) * width + j + 1]! + 1
            : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
      }
    }
    while (left < removed.length && right < added.length) {
      if (removed[left] === added[right]) {
        middle.push({ kind: " ", text: removed[left]! });
        left += 1;
        right += 1;
      } else if (common[(left + 1) * width + right]! >= common[left * width + right + 1]!) {
        middle.push({ kind: "-", text: removed[left]! });
        left += 1;
      } else {
        middle.push({ kind: "+", text: added[right]! });
        right += 1;
      }
    }
  }
  return [
    ...as(" ", before.slice(0, head)),
    ...middle,
    ...as("-", removed.slice(left)),
    ...as("+", added.slice(right)),
    ...as(" ", before.slice(before.length - tail)),
  ];
}

function diffEdits(content: string, edits: readonly TextEdit[]): DiffLine[] {
  const groups: { from: number; to: number; edits: TextEdit[] }[] = [];
  for (const edit of edits) {
    const from = edit.start === 0 ? 0 : content.lastIndexOf("\n", edit.start - 1) + 1;
    const newline = content.indexOf("\n", edit.end);
    const to = newline === -1 ? content.length : newline + 1;
    const open = groups.at(-1);
    if (open && from < open.to) {
      open.to = Math.max(open.to, to);
      open.edits.push(edit);
    } else {
      groups.push({ from, to, edits: [edit] });
    }
  }
  const lines: DiffLine[] = [];
  const keep = (from: number, to: number): void => {
    for (const line of splitLines(content.slice(from, to))) lines.push({ kind: " ", text: line });
  };
  let cursor = 0;
  for (const group of groups) {
    keep(cursor, group.from);
    const changed = applyEdits(content, group.edits, group.from, group.to);
    const compared = diffLines(splitLines(content.slice(group.from, group.to)), splitLines(changed));
    for (const line of compared) lines.push(line);
    cursor = group.to;
  }
  keep(cursor, content.length);
  return lines;
}

function renderUnifiedDiff(target: string, created: boolean, lines: readonly DiffLine[]): string[] {
  const rendered = [created ? "--- /dev/null" : `--- a/${target}`, `+++ b/${target}`];
  const changes = lines.flatMap(({ kind }, index) => (kind === " " ? [] : [index]));
  let oldLine = 1;
  let newLine = 1;
  let position = 0;
  const advance = (until: number): void => {
    for (; position < until; position += 1) {
      if (lines[position]!.kind !== "+") oldLine += 1;
      if (lines[position]!.kind !== "-") newLine += 1;
    }
  };
  for (let index = 0; index < changes.length; ) {
    const from = Math.max(0, changes[index]! - DIFF_CONTEXT_LINES);
    let last = changes[index]!;
    while (index < changes.length && changes[index]! - last <= DIFF_CONTEXT_LINES * 2 + 1) {
      last = changes[index]!;
      index += 1;
    }
    const hunk = lines.slice(from, last + DIFF_CONTEXT_LINES + 1);
    advance(from);
    const oldCount = hunk.filter(({ kind }) => kind !== "+").length;
    const newCount = hunk.filter(({ kind }) => kind !== "-").length;
    const oldStart = oldCount === 0 ? oldLine - 1 : oldLine;
    const newStart = newCount === 0 ? newLine - 1 : newLine;
    rendered.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const { kind, text: line } of hunk) {
      rendered.push(`${kind}${clip(line.replace(/\r?\n$/, ""), MAX_DIFF_LINE_CHARS)}`);
      if (!line.endsWith("\n")) rendered.push("\\ No newline at end of file");
    }
  }
  return rendered;
}

function limitDiff(lines: readonly string[], maxLines: number): string {
  if (lines.length <= maxLines) return lines.join("\n");
  return [
    ...lines.slice(0, maxLines),
    `[diff truncated: ${plural(lines.length - maxLines, "more line")}]`,
  ].join("\n");
}

function planEdit(
  target: string,
  existing: Buffer | undefined,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): EditPlan {
  const before = existing ?? Buffer.alloc(0);
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(before);
  } catch {
    throw new ToolInputError("file is not valid UTF-8 text");
  }
  let edits: TextEdit[];
  let normalized = false;
  if (oldString === "") {
    if (before.length > 0) {
      throw new ToolInputError("file already exists; provide oldString to edit it");
    }
    edits = [{ start: 0, end: 0, replacement: newString }];
  } else {
    const located = locateEdits(content, oldString, newString);
    const { ranges, replacement } = located;
    if (ranges.length === 0) {
      throw new ToolInputError(
        `oldString was not found${describeClosestRegion(content, oldString)}`,
      );
    }
    if (ranges.length > 1 && !replaceAll) {
      throw new ToolInputError(
        `oldString matches ${ranges.length} times (${describeMatchLines(content, ranges)}); add context to make it unique or set replaceAll`,
      );
    }
    normalized = located.normalized;
    edits = dropOverlapping(ranges).map((range) => ({ ...range, replacement: replacement(range) }));
  }
  const after = applyEdits(content, edits);
  if (existing && after === content) throw new ToolInputError("the edit does not change the file");
  const lines = diffEdits(content, edits);
  const diff = renderUnifiedDiff(target, existing === undefined, lines);
  return {
    exists: existing !== undefined,
    before,
    after,
    edits,
    normalized,
    preview: {
      diff: limitDiff(diff, MAX_PREVIEW_DIFF_LINES),
      added: lines.filter(({ kind }) => kind === "+").length,
      removed: lines.filter(({ kind }) => kind === "-").length,
    },
    shortDiff: limitDiff(diff, MAX_RESULT_DIFF_LINES),
  };
}

async function writeSynced(file: string, content: string, mode?: number): Promise<void> {
  const handle = await open(file, "wx", mode);
  try {
    await handle.writeFile(content);
    if (mode !== undefined) await handle.chmod(mode);
    await handle.sync();
  } catch (error) {
    await rm(file, { force: true });
    throw error;
  } finally {
    await handle.close();
  }
}

async function replaceFile(file: string, content: string): Promise<void> {
  await access(file, constants.W_OK);
  const { mode } = await stat(file);
  const temporary = path.join(path.dirname(file), `.mh-${randomUUID()}.tmp`);
  await writeSynced(temporary, content, mode & 0o7777);
  try {
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function* walkFiles(directory: string, signal?: AbortSignal): AsyncGenerator<string> {
  signal?.throwIfAborted();
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (["EACCES", "EPERM", "ENOENT"].includes(error.code ?? "")) return [];
      throw error;
    },
  );
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) yield* walkFiles(full, signal);
    } else if (entry.isFile()) {
      yield full;
    }
  }
}

async function* mapInBatches<T, R>(
  items: Iterable<T> | AsyncIterable<T>,
  size: number,
  run: (item: T) => Promise<R>,
): AsyncGenerator<R> {
  let batch: Promise<R>[] = [];
  try {
    for await (const item of items) {
      batch.push(run(item));
      if (batch.length < size) continue;
      yield* await Promise.all(batch);
      batch = [];
    }
    yield* await Promise.all(batch);
  } finally {
    await Promise.allSettled(batch);
  }
}

function runGit(
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<string | undefined> {
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"));
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "core.fsmonitor=false", ...args],
      {
        cwd,
        signal,
        env: { ...Object.fromEntries(inherited), GIT_OPTIONAL_LOCKS: "0" },
        maxBuffer: MAX_FILE_LIST_BYTES,
      },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
  });
}

async function listGitPaths(
  directory: string,
  signal?: AbortSignal,
): Promise<string[] | undefined> {
  const listing = await runGit(directory, ["ls-files", "-coz", "--exclude-standard"], signal);
  signal?.throwIfAborted();
  if (listing === undefined) return undefined;
  if (listing === "") {
    const ignored = await runGit(directory, ["check-ignore", "-q", "--", directory], signal);
    signal?.throwIfAborted();
    return ignored === undefined ? [] : undefined;
  }
  return [...new Set(listing.split("\0"))]
    .filter((entry) => entry && !entry.split("/").some((part) => SKIPPED_DIRECTORIES.has(part)))
    .sort();
}

async function* listFiles(directory: string, signal?: AbortSignal): AsyncGenerator<string> {
  const listed = await listGitPaths(directory, signal);
  if (!listed) {
    yield* walkFiles(directory, signal);
    return;
  }
  const parents = new Map<string, Promise<boolean>>();
  const hasPlainParent = (file: string): Promise<boolean> => {
    const parent = path.dirname(file);
    const known =
      parents.get(parent) ??
      realpath(parent).then(
        (real) => real === parent,
        () => false,
      );
    parents.set(parent, known);
    return known;
  };
  const inspect = async (entry: string) => {
    const full = path.join(directory, entry).replace(/\/$/, "");
    const info = (await hasPlainParent(full)) ? await lstat(full).catch(() => undefined) : undefined;
    return { full, info };
  };
  for await (const { full, info } of mapInBatches(listed, STAT_CONCURRENCY, inspect)) {
    signal?.throwIfAborted();
    if (info?.isFile()) {
      yield full;
    } else if (info?.isDirectory() && full !== directory) {
      const isRepository = await lstat(path.join(full, ".git")).then(
        () => true,
        () => false,
      );
      yield* isRepository ? listFiles(full, signal) : walkFiles(full, signal);
    }
  }
}

function createPathMatcher(directory: string, pattern: string): (file: string) => boolean {
  const normalized = pattern.replace(/^(?:\.\/+)+/, "");
  return normalized.includes("/")
    ? (file) => path.matchesGlob(path.relative(directory, file), normalized)
    : (file) => path.matchesGlob(path.basename(file), normalized);
}

async function* filterFiles(
  files: AsyncIterable<string>,
  accept: (file: string) => boolean,
): AsyncGenerator<string> {
  for await (const file of files) if (accept(file)) yield file;
}

type LineMatcher = (line: string) => number;

function createLineMatcher(pattern: string, ignoreCase: boolean, regex: boolean): LineMatcher {
  if (!regex) {
    const needle = ignoreCase ? pattern.toLowerCase() : pattern;
    return (line) => (ignoreCase ? line.toLowerCase() : line).indexOf(needle);
  }
  if (NESTED_QUANTIFIER.test(pattern)) {
    throw new ToolInputError("pattern nests quantifiers such as (a+)+; simplify it");
  }
  let expression: RegExp;
  try {
    expression = new RegExp(pattern, ignoreCase ? "i" : "");
  } catch (error) {
    throw new ToolInputError(`pattern is not a valid regular expression: ${String(error)}`);
  }
  return (line) => line.slice(0, MAX_REGEX_LINE_CHARS).replace(/\r$/, "").search(expression);
}

async function* streamLines(
  file: string,
  signal?: AbortSignal,
): AsyncGenerator<{ number: number; line: string }> {
  const decoder = new StringDecoder("utf8");
  let carry = "";
  let number = 1;
  let isFirstChunk = true;
  for await (const chunk of createReadStream(file, { highWaterMark: STREAM_CHUNK_BYTES, signal })) {
    if (isFirstChunk && isBinary(chunk as Buffer)) throw new BinaryFileError();
    isFirstChunk = false;
    const lines = (carry + decoder.write(chunk as Buffer)).split("\n");
    carry = lines.pop()!;
    for (const line of lines) {
      yield { number, line };
      number += 1;
    }
    if (carry.length > MAX_STREAM_LINE_CHARS) {
      yield { number, line: carry };
      carry = carry.slice(-STREAM_LINE_OVERLAP_CHARS);
    }
  }
  carry += decoder.end();
  if (carry) yield { number, line: carry };
}

async function* readLines(
  file: string,
  signal?: AbortSignal,
): AsyncGenerator<{ number: number; line: string }> {
  const info = await stat(file);
  if (!info.isFile()) throw new ToolInputError("not a regular file");
  if (info.size > MAX_READ_BYTES) {
    yield* streamLines(file, signal);
    return;
  }
  const bytes = await readFile(file, { signal });
  if (isBinary(bytes)) throw new BinaryFileError();
  for (const [index, line] of bytes.toString("utf8").split("\n").entries()) {
    yield { number: index + 1, line };
  }
}

function excerptAround(line: string, matchIndex: number): string {
  if (line.length <= MAX_GREP_LINE_CHARS) return line;
  const start = Math.max(0, matchIndex - Math.floor(MAX_GREP_LINE_CHARS / 2));
  const window = line.slice(start, start + MAX_GREP_LINE_CHARS).replace(/^[\uDC00-\uDFFF]/, "");
  return `[chars ${start}+ of ${line.length}] ${window.replace(/[\uD800-\uDBFF]$/, "")}`;
}

function writeFully(fd: number, content: Uint8Array, position: number): void {
  let offset = 0;
  while (offset < content.length) {
    offset += writeSync(fd, content, offset, content.length - offset, position + offset);
  }
}

const isContinuationByte = (byte: number | undefined): boolean =>
  byte !== undefined && (byte & 0xc0) === 0x80;

function dropPartialFirstCharacter(content: Buffer): Buffer {
  let start = 0;
  while (start < 3 && isContinuationByte(content[start])) start += 1;
  return content.subarray(start);
}

function dropPartialLastCharacter(content: Buffer): Buffer {
  let lead = content.length - 1;
  while (lead >= 0 && content.length - lead < 4 && isContinuationByte(content[lead])) lead -= 1;
  const byte = content[lead];
  if (byte === undefined || byte < 0xc0) return content;
  const expected = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2;
  return content.length - lead < expected ? content.subarray(0, lead) : content;
}

class HeadTailCapture {
  private readonly fd: number | undefined;
  private readonly headCapacity: number;
  private readonly tailCapacity: number;
  private readonly head: Buffer[] = [];
  private headBytes = 0;
  private ring: Buffer | undefined;
  private tailBytes = 0;

  constructor(capBytes: number, fd: number | undefined) {
    const usable = Math.max(0, capBytes - Math.min(CAPTURE_NOTE_RESERVE_BYTES, capBytes >> 1));
    this.fd = fd;
    this.headCapacity = Math.floor(capBytes * CAPTURE_HEAD_FRACTION);
    this.tailCapacity = Math.max(1, usable - this.headCapacity);
  }

  append(chunk: Buffer): void {
    const written = this.headBytes + this.tailBytes;
    const room = this.headCapacity + this.tailCapacity - written;
    if (this.fd !== undefined && room > 0) writeFully(this.fd, chunk.subarray(0, room), written);
    const forHead = chunk.subarray(0, this.headCapacity - this.headBytes);
    if (forHead.length > 0) {
      this.head.push(forHead);
      this.headBytes += forHead.length;
    }
    this.appendToRing(chunk.subarray(forHead.length));
  }

  finish(describe: (droppedBytes: number) => string[]): Buffer {
    const tail = this.readRing();
    const droppedBytes = this.tailBytes - tail.length;
    const kept =
      droppedBytes > 0
        ? this.joinAroundGap(dropPartialLastCharacter(Buffer.concat(this.head)), tail)
        : Buffer.concat([...this.head, tail]);
    const notes = describe(droppedBytes);
    if (kept.length === 0 && notes.length === 0) notes.push("(no output)");
    const separator = kept.length === 0 || kept.at(-1) === 0x0a || notes.length === 0 ? "" : "\n";
    const output = Buffer.concat([kept, Buffer.from(`${separator}${notes.join("\n")}`)]);
    if (this.fd !== undefined) {
      const unchanged = droppedBytes > 0 ? 0 : kept.length;
      ftruncateSync(this.fd, unchanged);
      writeFully(this.fd, output.subarray(unchanged), unchanged);
    }
    return output;
  }

  private appendToRing(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.ring ??= Buffer.allocUnsafe(this.tailCapacity);
    const kept = chunk.subarray(Math.max(0, chunk.length - this.tailCapacity));
    const position = (this.tailBytes + chunk.length - kept.length) % this.tailCapacity;
    const copied = kept.copy(this.ring, position);
    kept.copy(this.ring, 0, copied);
    this.tailBytes += chunk.length;
  }

  private readRing(): Buffer {
    if (!this.ring) return Buffer.alloc(0);
    if (this.tailBytes <= this.tailCapacity) return this.ring.subarray(0, this.tailBytes);
    const start = this.tailBytes % this.tailCapacity;
    return Buffer.concat([this.ring.subarray(start), this.ring.subarray(0, start)]);
  }

  private joinAroundGap(head: Buffer, rawTail: Buffer): Buffer {
    const tail = dropPartialFirstCharacter(rawTail);
    const omitted = this.headBytes + this.tailBytes - head.length - tail.length;
    const lead = head.length === 0 || head.at(-1) === 0x0a ? "" : "\n";
    const marker = `${lead}[... ${omitted} bytes of output omitted ...]\n`;
    return Buffer.concat([head, Buffer.from(marker), tail]);
  }
}

export class CodingTools {
  private readonly options: CodingToolsOptions;

  constructor(options: CodingToolsOptions) {
    this.options = options;
  }

  async execute(call: ToolCall, signal?: AbortSignal): Promise<ToolExecution> {
    try {
      signal?.throwIfAborted();
      switch (call.name) {
        case "read_file":
          return await this.readFile(call.args);
        case "edit_file":
          return await this.editFile(call.args, signal);
        case "grep":
          return await this.grep(call.args, signal);
        case "glob":
          return await this.glob(call.args, signal);
        case "run_shell":
          return await this.runShell(call.args, signal);
        default:
          throw new ToolInputError(`Unknown tool: ${call.name}`);
      }
    } catch (error) {
      if (signal?.aborted) return { rawText: `${call.name} interrupted by user.`, isError: true };
      const message = error instanceof Error ? error.message : String(error);
      return { rawText: `${call.name} failed: ${message}`, isError: true };
    }
  }

  private async authorize(
    toolName: string,
    target: string,
    reason: string,
    args: Record<string, unknown>,
    details: Pick<PermissionRequest, "grantScope" | "preview"> = {},
  ): Promise<void> {
    const decision = await this.options.permissions.check({
      toolName,
      target,
      reason,
      args,
      ...details,
    });
    if (decision !== "allow" && decision !== "allow_session") {
      throw new ToolInputError(`permission denied for ${target}`);
    }
  }

  private resolvePath(target: string): string {
    return assertWithinWorkspace(this.options.workspaceRoot, target);
  }

  private resolveReadable(target: string): string {
    try {
      return this.resolvePath(target);
    } catch (error) {
      if (!(error instanceof WorkspaceEscapeError)) throw error;
      for (const root of this.options.readableRoots ?? []) {
        if (!existsSync(root)) continue;
        try {
          return assertWithinWorkspace(root, target);
        } catch {
          continue;
        }
      }
      throw error;
    }
  }

  private relativePath(resolved: string): string {
    return path.relative(this.resolvePath("."), resolved);
  }

  private async readRegularFile(
    resolved: string,
    maxBytes = MAX_READ_BYTES,
  ): Promise<Buffer> {
    const info = await stat(resolved);
    if (!info.isFile()) throw new ToolInputError("not a regular file");
    if (info.size > maxBytes) {
      throw new ToolInputError(
        `file is ${info.size} bytes, above the ${maxBytes} byte limit; use run_shell to read part of it`,
      );
    }
    return readFile(resolved);
  }

  private async readFile(args: Record<string, unknown>): Promise<ToolExecution> {
    const target = requireText(args, "path");
    const startLine = optionalCount(args, "startLine");
    const endLine = optionalCount(args, "endLine");
    if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
      throw new ToolInputError("endLine must not be before startLine");
    }
    const resolved = this.resolveReadable(target);
    await this.authorize("read_file", target, "Read a workspace file", args);
    const isMediaPath = MEDIA_PATH.test(target);
    const bytes = await this.readRegularFile(resolved, isMediaPath ? MAX_MEDIA_BYTES : undefined);
    const mediaType = sniffMediaType(bytes);
    if (mediaType) {
      const { supportsMedia = () => false } = this.options;
      const pages = optionalText(args, "pages");
      const reading = await readMedia({
        bytes,
        name: target,
        mediaType,
        pages,
        supports: supportsMedia,
      });
      return { rawText: reading.text, media: reading.media, isError: false, path: target };
    }
    if (isBinary(bytes)) {
      const digest = createHash("sha256").update(bytes).digest("hex");
      return {
        rawText: `Binary file: ${bytes.length} bytes, sha256=${digest}`,
        isError: false,
        path: target,
      };
    }
    const content = bytes.toString("utf8");
    const outline = optionalFlag(args, "outline");
    const full = optionalFlag(args, "full");
    if (outline) {
      const extracted = extractFileOutline(target, content);
      const rawText = extracted
        ? formatFileOutline({ relPath: target, content, outline: extracted, mode: "explicit" })
        : `[outline | ${target}] Outline is not supported for this file type. Use read_file with startLine and endLine (or full: true).`;
      return { rawText, isError: false, path: target, startLine: 1 };
    }
    const lines = content.split("\n");
    if (lines.at(-1) === "") lines.pop();
    if (
      this.options.autoOutline &&
      startLine === undefined &&
      endLine === undefined &&
      !full &&
      lines.length > AUTO_OUTLINE_MIN_LINES &&
      detectOutlineLanguage(target) !== undefined
    ) {
      const extracted = extractFileOutline(target, content);
      if (extracted && shouldAutoOutline(target, content, extracted)) {
        return {
          rawText: formatFileOutline({
            relPath: target,
            content,
            outline: extracted,
            mode: "auto",
            headLines: 30,
          }),
          isError: false,
          path: target,
          startLine: 1,
        };
      }
    }
    const first = startLine ?? 1;
    if (startLine !== undefined && first > lines.length) {
      throw new ToolInputError(`startLine ${first} is past the end (${lines.length} lines)`);
    }
    const requested = lines.slice(first - 1, endLine);
    const kept = this.countLinesWithinLimits(requested);
    const isWhole = startLine === undefined && endLine === undefined;
    const last = first + kept - 1;
    const rawText =
      kept < requested.length
        ? `${requested.slice(0, kept).join("\n")}\n[lines ${first}-${last} of ${lines.length}; continue with startLine=${last + 1}]`
        : isWhole
          ? content
          : requested.join("\n");
    return { rawText, isError: false, path: target, startLine: first };
  }

  private countLinesWithinLimits(lines: readonly string[]): number {
    const { readLines: maxLines = Infinity, readBytes = Infinity } =
      this.options.outputLimits ?? {};
    let bytes = 0;
    let kept = 0;
    while (kept < lines.length && kept < maxLines) {
      bytes += Buffer.byteLength(lines[kept]!, "utf8") + 1;
      if (kept > 0 && bytes > readBytes) break;
      kept += 1;
    }
    return kept;
  }

  private resolveWritablePath(target: string): string {
    return assertWritableWorkspacePath(this.options.workspaceRoot, target);
  }

  private async readIfPresent(resolved: string): Promise<Buffer | undefined> {
    try {
      return await this.readRegularFile(resolved);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  private async editFile(
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolExecution> {
    const target = requireText(args, "path");
    const oldString = requireText(args, "oldString", true);
    const newString = requireText(args, "newString", true);
    const replaceAll = optionalFlag(args, "replaceAll");
    const resolved = this.resolveWritablePath(target);
    const existing =
      oldString === "" ? await this.readIfPresent(resolved) : await this.readRegularFile(resolved);
    const plan = planEdit(target, existing, oldString, newString, replaceAll);
    await this.authorize("edit_file", target, "Modify a workspace file", args, {
      grantScope: `edit_file:${this.resolvePath(".")}`,
      preview: plan.preview,
    });
    signal?.throwIfAborted();

    const current =
      this.resolveWritablePath(target) === resolved ? await this.readIfPresent(resolved) : undefined;
    if (plan.exists !== (current !== undefined) || (current && !current.equals(plan.before))) {
      throw new ToolInputError("file changed since the edit was prepared; read it again and retry");
    }
    const relative = this.relativePath(resolved);
    await this.options.beforeEdit?.(relative);
    if (plan.exists) {
      await replaceFile(resolved, plan.after);
    } else {
      await mkdir(path.dirname(resolved), { recursive: true });
      await writeSynced(resolved, plan.after);
    }
    await this.options.afterEdit?.(relative);
    if (this.options.onFileModified) {
      try {
        await this.options.onFileModified(relative);
      } catch {
        // Live code-map invalidation is best-effort and must never fail an edit.
      }
    }
    const summary = plan.exists
      ? `Edited ${target} (${plural(plan.edits.length, "replacement")})`
      : `Created ${target}`;
    const note = plan.normalized
      ? "\n[matched after normalizing whitespace, line endings, quotes, or dashes]"
      : "";
    return { rawText: `${summary}${note}\n${plan.shortDiff}`, isError: false, path: target };
  }

  private async grep(args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolExecution> {
    const pattern = requireText(args, "pattern");
    const target = optionalText(args, "path") ?? ".";
    const glob = optionalText(args, "glob");
    const match = createLineMatcher(
      pattern,
      optionalFlag(args, "ignoreCase"),
      optionalFlag(args, "regex"),
    );
    const resolved = this.resolveReadable(target);
    await this.authorize("grep", target, "Search workspace files", args);
    const root = this.resolvePath(".");
    const isDirectory = (await stat(resolved)).isDirectory();
    const accept = isDirectory && glob ? createPathMatcher(resolved, glob) : () => true;
    const files = isDirectory ? filterFiles(listFiles(resolved, signal), accept) : [resolved];
    const maxMatches = this.options.outputLimits?.grepMatches ?? MAX_GREP_MATCHES;
    let binaryFiles = 0;
    let unreadableFiles = 0;
    const search = async (file: string): Promise<string[]> => {
      const relative = path.relative(root, file);
      const label = relative.startsWith("..") ? file : relative;
      const found: string[] = [];
      let lastMatch = 0;
      try {
        for await (const { number, line } of readLines(file, signal)) {
          const column = number === lastMatch ? -1 : match(line);
          if (column === -1) continue;
          lastMatch = number;
          found.push(`${label}:${number}: ${excerptAround(line, column)}`);
          if (found.length > maxMatches) break;
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof BinaryFileError) binaryFiles += 1;
        else if (isDirectory) unreadableFiles += 1;
        else throw error;
      }
      return found;
    };
    const matches: string[] = [];
    for await (const found of mapInBatches(files, READ_CONCURRENCY, search)) {
      matches.push(...found);
      if (matches.length <= maxMatches) continue;
      matches.length = maxMatches;
      matches.push(`[stopped after ${maxMatches} matches; narrow the search]`);
      break;
    }
    if (matches.length === 0) matches.push("No matches found.");
    const skipped = [
      ...(binaryFiles > 0 ? [plural(binaryFiles, "binary file")] : []),
      ...(unreadableFiles > 0 ? [plural(unreadableFiles, "unreadable file")] : []),
    ];
    if (skipped.length > 0) matches.push(`[skipped ${skipped.join(" and ")}]`);
    return { rawText: matches.join("\n"), isError: false, path: target };
  }

  private async glob(args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolExecution> {
    const pattern = requireText(args, "pattern");
    const target = optionalText(args, "path") ?? ".";
    const resolved = this.resolvePath(target);
    await this.authorize("glob", target, "List workspace files", args);
    if (!(await stat(resolved)).isDirectory()) throw new ToolInputError("path is not a directory");
    const root = this.resolvePath(".");
    const accept = createPathMatcher(resolved, pattern);
    const found: string[] = [];
    for await (const file of filterFiles(listFiles(resolved, signal), accept)) {
      if (found.length === MAX_GLOB_RESULTS) {
        found.push(`[stopped after ${MAX_GLOB_RESULTS} files; narrow the pattern]`);
        break;
      }
      found.push(path.relative(root, file));
    }
    return { rawText: found.join("\n") || "No files matched.", isError: false, path: target };
  }

  private async runShell(
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolExecution> {
    const command = requireText(args, "command");
    const timeoutMs = Math.min(
      optionalCount(args, "timeoutMs") ?? this.options.shellTimeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS,
      MAX_SHELL_TIMEOUT_MS,
    );
    const cwd = this.resolvePath(".");
    await this.authorize("run_shell", command, "Run a shell command", args, {
      grantScope: `run_shell:${command}`,
    });
    signal?.throwIfAborted();
    if (optionalFlag(args, "background")) {
      const { startBackground, afterShell } = this.options;
      if (!startBackground) throw new ToolInputError("background is not available in this session");
      const started = await startBackground(command);
      afterShell?.(command, started.exitCode);
      return started;
    }

    const shellEnv = createUnattendedShellEnv(this.options.env ?? process.env);
    const wrapped = wrapSandboxedCommand(command, {
      mode: this.options.sandboxMode ?? "off",
      workspaceRoot: cwd,
      cwd,
      env: shellEnv,
      extraWritePaths: this.options.sandboxExtraWritePaths,
    });

    const target = await this.options.beginShellCapture?.(command);
    const captureFd = target ? openSync(target.partialPath, "wx", 0o600) : undefined;
    const cap = this.options.shellCaptureCapBytes ?? SHELL_CAPTURE_CAP_BYTES;
    const capture = new HeadTailCapture(cap, captureFd);
    let exitCode: number | undefined;
    const startedAt = Date.now();

    try {
      const outcome = await this.spawnShell(wrapped, shellEnv, cwd, timeoutMs, signal, (chunk) =>
        capture.append(chunk),
      );
      if (outcome.handedOff) {
        const output = capture.finish(() => []);
        if (target) rmSync(target.partialPath, { force: true });
        const { id } = this.options.shellHandOff!.adopt(command, { child: outcome.handedOff, output, startedAt });
        return {
          rawText: `The user moved this command to the background as ${id}. It is still running. Read it with shell_output, end it with shell_stop. You are told when it exits.\n${output.toString("utf8")}`,
          isError: false,
          command,
        };
      }
      exitCode = outcome.exitCode ?? undefined;
      const output = capture.finish((droppedBytes) => [
        ...(droppedBytes > 0
          ? [`[capture capped at ${cap / (1024 * 1024)} MB; ${droppedBytes} bytes dropped]`]
          : []),
        ...(outcome.timedOut ? [`[timed out after ${timeoutMs} ms; process group killed]`] : []),
        ...(outcome.aborted ? ["[interrupted by user; process group killed]"] : []),
        ...(outcome.detachedOutput ? ["[background processes still hold the output pipes]"] : []),
        ...(outcome.signal && !outcome.timedOut && !outcome.aborted
          ? [`[terminated by ${outcome.signal}]`]
          : []),
        ...(outcome.exitCode ? [`[exit code ${outcome.exitCode}]`] : []),
      ]);
      if (target) renameSync(target.partialPath, target.finalPath);
      return {
        rawText: output.toString("utf8"),
        isError: outcome.exitCode !== 0,
        exitCode,
        command,
        capture: target && {
          ref: target.ref,
          path: target.finalPath,
          sha256: createHash("sha256").update(output).digest("hex"),
          bytes: output.length,
          lines: countLines(output),
        },
      };
    } finally {
      if (captureFd !== undefined) closeSync(captureFd);
      this.options.afterShell?.(command, exitCode);
    }
  }

  private spawnShell(
    wrapped: WrappedCommand,
    env: NodeJS.ProcessEnv,
    cwd: string,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    onData: (chunk: Buffer) => void,
  ): Promise<{
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    timedOut: boolean;
    aborted: boolean;
    detachedOutput: boolean;
    handedOff?: ChildProcess;
  }> {
    return new Promise((resolve, reject) => {
      const child = spawn(wrapped.file, wrapped.args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      registerChildProcess(child.pid);
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let hasExited = false;
      const { shellHandOff } = this.options;
      let drainTimer: NodeJS.Timeout | undefined;

      const killGroup = (): void => {
        if (child.pid === undefined) return;
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL");
        }
      };
      const onAbort = (): void => {
        aborted = true;
        killGroup();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup();
      }, timeoutMs);
      const settle = (action: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(drainTimer);
        signal?.removeEventListener("abort", onAbort);
        stopListening?.();
        action();
      };
      const discard = (): void => {
        child.stdout.destroy();
        child.stderr.destroy();
      };
      const handOff = (): void => {
        if (aborted || timedOut || hasExited || child.pid === undefined || !shellHandOff?.hasRoom) return;
        settle(() => {
          for (const stream of [child.stdout, child.stderr]) stream.pause().off("data", receive);
          unregisterChildProcess(child.pid);
          resolve({ exitCode: null, signal: null, timedOut, aborted, detachedOutput: false, handedOff: child });
        });
      };
      const finish = (
        exitCode: number | null,
        exitSignal: NodeJS.Signals | null,
        detachedOutput: boolean,
      ): void =>
        settle(() => {
          discard();
          resolve({ exitCode, signal: exitSignal, timedOut, aborted, detachedOutput });
        });
      const receive = (chunk: Buffer): void => {
        if (settled) return;
        try {
          onData(chunk);
        } catch (error) {
          killGroup();
          settle(() => {
            discard();
            reject(error);
          });
        }
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      child.stdout.on("data", receive);
      child.stderr.on("data", receive);
      const stopListening = shellHandOff?.onRequest(handOff);
      child.on("error", (error) => {
        if (!settled) unregisterChildProcess(child.pid);
        settle(() => {
          discard();
          reject(error);
        });
      });
      child.on("exit", (exitCode, exitSignal) => {
        if (settled) return;
        hasExited = true;
        clearTimeout(timer);
        drainTimer = setTimeout(() => finish(exitCode, exitSignal, true), PIPE_DRAIN_GRACE_MS);
      });
      child.on("close", (exitCode, exitSignal) => {
        if (settled) return;
        unregisterChildProcess(child.pid);
        finish(exitCode, exitSignal, false);
      });
    });
  }
}
