import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync, renameSync, writeSync } from "node:fs";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assertWithinWorkspace,
  assertWritableWorkspacePath,
  sanitizeShellEnv,
} from "../core/permissions.js";
import type { PermissionPolicy, ToolCall, ToolDefinition } from "../core/types.js";

export const DEFAULT_SHELL_TIMEOUT_MS = 60_000;
export const MAX_SHELL_TIMEOUT_MS = 600_000;
export const SHELL_CAPTURE_CAP_BYTES = 10 * 1024 * 1024;
const MAX_READ_BYTES = 10 * 1024 * 1024;
const MAX_GREP_MATCHES = 5_000;
const MAX_GLOB_RESULTS = 5_000;
const MAX_GREP_LINE_CHARS = 500;
const PIPE_DRAIN_GRACE_MS = 250;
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
      "Read a UTF-8 text file in the workspace. Use startLine and endLine (1-indexed, inclusive) for part of a large file.",
    inputSchema: schema(
      {
        path: text("File path relative to the workspace root."),
        startLine: count("First line to read."),
        endLine: count("Last line to read."),
      },
      ["path"],
    ),
  },
  {
    name: "edit_file",
    description:
      "Replace exact text in a workspace file. oldString must match exactly once unless replaceAll is true. Use an empty oldString to create a new file.",
    inputSchema: schema(
      {
        path: text("File path relative to the workspace root."),
        oldString: text("Exact text to replace, or empty to create the file."),
        newString: text("Replacement text."),
        replaceAll: { type: "boolean", description: "Replace every occurrence." },
      },
      ["path", "oldString", "newString"],
    ),
  },
  {
    name: "grep",
    description:
      "Search workspace files for a literal substring (not a regular expression). Skips .git, node_modules, binary files, and symlinks.",
    inputSchema: schema(
      {
        pattern: text("Literal text to find."),
        path: text("File or directory to search. Defaults to the workspace root."),
        glob: text("Only search files whose path relative to the searched directory matches."),
        ignoreCase: { type: "boolean", description: "Match case-insensitively." },
      },
      ["pattern"],
    ),
  },
  {
    name: "glob",
    description:
      "List workspace files matching a glob such as **/*.ts. Skips .git, node_modules, and symlinks.",
    inputSchema: schema(
      {
        pattern: text("Glob matched against paths relative to the searched directory."),
        path: text("Directory to search. Defaults to the workspace root."),
      },
      ["pattern"],
    ),
  },
  {
    name: "run_shell",
    description:
      "Run a shell command in the workspace root with stdin closed. Returns combined stdout and stderr.",
    inputSchema: schema(
      {
        command: text("Command passed to /bin/sh -c."),
        timeoutMs: {
          type: "integer",
          minimum: 1,
          maximum: MAX_SHELL_TIMEOUT_MS,
          description: `Timeout in milliseconds. Defaults to ${DEFAULT_SHELL_TIMEOUT_MS}.`,
        },
      },
      ["command"],
    ),
  },
  {
    name: "branch",
    description:
      "Open an exploration branch so its steps can later be folded into a short result. Must be the only tool call in the turn. Branches cannot be nested.",
    inputSchema: schema({ goal: text("What the branch should find out or accomplish.") }, ["goal"]),
  },
  {
    name: "fold",
    description:
      "Finish the open branch and return a structured summary to the main context. Must be the only tool call in the turn.",
    inputSchema: schema(
      {
        findings: list("What was established or accomplished."),
        rejected: list("Approaches ruled out, with reasons."),
        evidence: list("File locations and artifact refs that support the findings."),
        openQuestions: list("What remains unresolved."),
      },
      ["findings"],
    ),
  },
  {
    name: "discard",
    description:
      "Abandon the open branch and keep only the reason. File changes are NOT reverted. Must be the only tool call in the turn.",
    inputSchema: schema({ reason: text("Why this approach failed.") }, ["reason"]),
  },
  {
    name: "unfold",
    description:
      "Read a stored artifact by ref. Search it with a literal pattern or page through it by line.",
    inputSchema: schema(
      {
        ref: text("Artifact id such as out_12, br_1, cap_1, or ep_1."),
        pattern: text("Literal, case-insensitive text to find."),
        startLine: count("First line to return."),
        endLine: count("Last line to return."),
        charOffset: {
          type: "integer",
          minimum: 0,
          description: "Character offset within startLine, for very long lines.",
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
}

export interface CodingToolsOptions {
  workspaceRoot: string;
  permissions: PermissionPolicy;
  env?: NodeJS.ProcessEnv;
  shellTimeoutMs?: number;
  shellCaptureCapBytes?: number;
  beginShellCapture?: (command: string) => Promise<ShellCaptureTarget>;
  beforeEdit?: (relPath: string) => Promise<void> | void;
  afterEdit?: (relPath: string) => Promise<void> | void;
}

class ToolInputError extends Error {}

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

async function* walkFiles(directory: string, signal?: AbortSignal): AsyncGenerator<string> {
  signal?.throwIfAborted();
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "EACCES" || error.code === "ENOENT") return [];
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

function excerptAround(line: string, matchIndex: number): string {
  if (line.length <= MAX_GREP_LINE_CHARS) return line;
  const start = Math.max(0, matchIndex - Math.floor(MAX_GREP_LINE_CHARS / 2));
  const window = line.slice(start, start + MAX_GREP_LINE_CHARS).replace(/^[\uDC00-\uDFFF]/, "");
  return `[chars ${start}+ of ${line.length}] ${window.replace(/[\uD800-\uDBFF]$/, "")}`;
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
          return await this.editFile(call.args);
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
  ): Promise<void> {
    const decision = await this.options.permissions.check({ toolName, target, reason, args });
    if (decision !== "allow" && decision !== "allow_session") {
      throw new ToolInputError(`permission denied for ${target}`);
    }
  }

  private resolvePath(target: string): string {
    return assertWithinWorkspace(this.options.workspaceRoot, target);
  }

  private relativePath(resolved: string): string {
    return path.relative(this.resolvePath("."), resolved);
  }

  private async readRegularFile(resolved: string): Promise<Buffer> {
    const info = await stat(resolved);
    if (!info.isFile()) throw new ToolInputError("not a regular file");
    if (info.size > MAX_READ_BYTES) {
      throw new ToolInputError(
        `file is ${info.size} bytes, above the ${MAX_READ_BYTES} byte limit; use run_shell to read part of it`,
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
    const resolved = this.resolvePath(target);
    await this.authorize("read_file", target, "Read a workspace file", args);
    const bytes = await this.readRegularFile(resolved);
    if (isBinary(bytes)) {
      const digest = createHash("sha256").update(bytes).digest("hex");
      return {
        rawText: `Binary file: ${bytes.length} bytes, sha256=${digest}`,
        isError: false,
        path: target,
      };
    }
    let content = bytes.toString("utf8");
    if (startLine !== undefined || endLine !== undefined) {
      const lines = content.split("\n");
      if (lines.at(-1) === "") lines.pop();
      const first = startLine ?? 1;
      if (first > lines.length) {
        throw new ToolInputError(`startLine ${first} is past the end (${lines.length} lines)`);
      }
      content = lines.slice(first - 1, endLine).join("\n");
    }
    return { rawText: content, isError: false, path: target };
  }

  private async editFile(args: Record<string, unknown>): Promise<ToolExecution> {
    const target = requireText(args, "path");
    const oldString = requireText(args, "oldString", true);
    const newString = requireText(args, "newString", true);
    const replaceAll = optionalFlag(args, "replaceAll");
    assertWritableWorkspacePath(this.options.workspaceRoot, target);
    await this.authorize("edit_file", target, "Modify a workspace file", args);
    const resolved = assertWritableWorkspacePath(this.options.workspaceRoot, target);
    const relative = this.relativePath(resolved);

    if (oldString === "") {
      await this.options.beforeEdit?.(relative);
      await mkdir(path.dirname(resolved), { recursive: true });
      await writeFile(resolved, newString, { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
        throw new ToolInputError("file already exists; provide oldString to edit it");
      });
      await this.options.afterEdit?.(relative);
      return { rawText: `Created ${target}`, isError: false, path: target };
    }

    const bytes = await this.readRegularFile(resolved);
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new ToolInputError("file is not valid UTF-8 text");
    }
    const parts = content.split(oldString);
    const matches = parts.length - 1;
    if (matches === 0) throw new ToolInputError("oldString was not found");
    if (matches > 1 && !replaceAll) {
      throw new ToolInputError(
        `oldString matches ${matches} times; add context to make it unique or set replaceAll`,
      );
    }
    await this.options.beforeEdit?.(relative);
    await writeFile(resolved, parts.join(newString));
    await this.options.afterEdit?.(relative);
    return {
      rawText: `Edited ${target} (${matches} replacement${matches === 1 ? "" : "s"})`,
      isError: false,
      path: target,
    };
  }

  private async grep(args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolExecution> {
    const pattern = requireText(args, "pattern");
    const target = optionalText(args, "path") ?? ".";
    const glob = optionalText(args, "glob");
    const ignoreCase = optionalFlag(args, "ignoreCase");
    const resolved = this.resolvePath(target);
    await this.authorize("grep", target, "Search workspace files", args);
    const needle = ignoreCase ? pattern.toLowerCase() : pattern;
    const isDirectory = (await stat(resolved)).isDirectory();
    const files = isDirectory ? walkFiles(resolved, signal) : [resolved];
    const matches: string[] = [];
    for await (const file of files) {
      signal?.throwIfAborted();
      if (isDirectory && glob && !path.matchesGlob(path.relative(resolved, file), glob)) continue;
      const bytes = await this.readRegularFile(file).catch((error: unknown) => {
        if (isDirectory) return undefined;
        throw error;
      });
      if (!bytes || isBinary(bytes)) continue;
      const lines = bytes.toString("utf8").split("\n");
      for (const [index, line] of lines.entries()) {
        const column = (ignoreCase ? line.toLowerCase() : line).indexOf(needle);
        if (column === -1) continue;
        if (matches.length === MAX_GREP_MATCHES) {
          matches.push(`[stopped after ${MAX_GREP_MATCHES} matches; narrow the search]`);
          return { rawText: matches.join("\n"), isError: false, path: target };
        }
        matches.push(`${this.relativePath(file)}:${index + 1}: ${excerptAround(line, column)}`);
      }
    }
    return { rawText: matches.join("\n") || "No matches found.", isError: false, path: target };
  }

  private async glob(args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolExecution> {
    const pattern = requireText(args, "pattern");
    const target = optionalText(args, "path") ?? ".";
    const resolved = this.resolvePath(target);
    await this.authorize("glob", target, "List workspace files", args);
    if (!(await stat(resolved)).isDirectory()) throw new ToolInputError("path is not a directory");
    const found: string[] = [];
    for await (const file of walkFiles(resolved, signal)) {
      if (!path.matchesGlob(path.relative(resolved, file), pattern)) continue;
      if (found.length === MAX_GLOB_RESULTS) {
        found.push(`[stopped after ${MAX_GLOB_RESULTS} files; narrow the pattern]`);
        break;
      }
      found.push(this.relativePath(file));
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
    await this.authorize("run_shell", command, "Run a shell command", args);
    signal?.throwIfAborted();

    const target = await this.options.beginShellCapture?.(command);
    const captureFd = target ? openSync(target.partialPath, "wx", 0o600) : undefined;
    const chunks: Buffer[] = [];
    let capturedBytes = 0;
    let droppedBytes = 0;
    const cap = this.options.shellCaptureCapBytes ?? SHELL_CAPTURE_CAP_BYTES;
    const capture = (chunk: Buffer): void => {
      const kept = chunk.subarray(0, Math.max(0, cap - capturedBytes));
      droppedBytes += chunk.length - kept.length;
      if (kept.length === 0) return;
      capturedBytes += kept.length;
      chunks.push(kept);
    };
    let writtenChunks = 0;
    const flush = (): void => {
      if (captureFd === undefined) return;
      for (; writtenChunks < chunks.length; writtenChunks += 1) {
        const chunk = chunks[writtenChunks]!;
        let offset = 0;
        while (offset < chunk.length) offset += writeSync(captureFd, chunk, offset);
      }
    };

    try {
      const outcome = await this.spawnShell(command, cwd, timeoutMs, signal, (chunk) => {
        capture(chunk);
        flush();
      });
      const notes = [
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
      ];
      if (chunks.length === 0 && notes.length === 0) notes.push("(no output)");
      if (notes.length > 0) {
        const endsCleanly = chunks.length === 0 || chunks.at(-1)!.at(-1) === 0x0a;
        chunks.push(Buffer.from(`${endsCleanly ? "" : "\n"}${notes.join("\n")}`));
        flush();
      }
      const output = Buffer.concat(chunks);
      if (target) renameSync(target.partialPath, target.finalPath);
      return {
        rawText: output.toString("utf8"),
        isError: outcome.exitCode !== 0,
        exitCode: outcome.exitCode ?? undefined,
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
    }
  }

  private spawnShell(
    command: string,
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
  }> {
    return new Promise((resolve, reject) => {
      const child = spawn("/bin/sh", ["-c", command], {
        cwd,
        env: sanitizeShellEnv(this.options.env ?? process.env),
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      let timedOut = false;
      let aborted = false;
      let settled = false;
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
        child.stdout.destroy();
        child.stderr.destroy();
        action();
      };
      const finish = (
        exitCode: number | null,
        exitSignal: NodeJS.Signals | null,
        detachedOutput: boolean,
      ): void =>
        settle(() => resolve({ exitCode, signal: exitSignal, timedOut, aborted, detachedOutput }));
      const receive = (chunk: Buffer): void => {
        if (settled) return;
        try {
          onData(chunk);
        } catch (error) {
          killGroup();
          settle(() => reject(error));
        }
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      child.stdout.on("data", receive);
      child.stderr.on("data", receive);
      child.on("error", (error) => settle(() => reject(error)));
      child.on("exit", (exitCode, exitSignal) => {
        clearTimeout(timer);
        drainTimer = setTimeout(() => finish(exitCode, exitSignal, true), PIPE_DRAIN_GRACE_MS);
      });
      child.on("close", (exitCode, exitSignal) => finish(exitCode, exitSignal, false));
    });
  }
}
