import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isPathInside } from "../core/permissions.js";
import { sanitizeText } from "./ui/width.js";

export const MAX_INSTRUCTION_BYTES = 32 * 1_024;

const TRUNCATION_NOTICE = "\n[truncated]";
const USER_SOURCE = "~/.memoryharness/AGENTS.md";

export interface LoadInstructionsOptions {
  workspace: string;
  homeDir?: string;
  maxBytes?: number;
}

export interface WorkspaceInstructions {
  text: string;
  sources: string[];
  warnings: string[];
  isTruncated: boolean;
}

interface Candidate {
  source: string;
  filePath: string;
  boundary: string | undefined;
}

interface Section {
  source: string;
  content: string;
}

export function findGitRoot(directory: string): string | undefined {
  let current = path.resolve(directory);
  for (;;) {
    if (existsSync(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function listDirectories(root: string, workspace: string): string[] {
  const directories = [root];
  for (const name of path.relative(root, workspace).split(path.sep).filter(Boolean)) {
    directories.push(path.join(directories.at(-1)!, name));
  }
  return directories;
}

function readFileHead(filePath: string, maxBytes: number): Buffer {
  const fd = openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    let length = 0;
    while (length < maxBytes) {
      const count = readSync(fd, buffer, length, maxBytes - length, null);
      if (count === 0) break;
      length += count;
    }
    return buffer.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.toString("utf8", 0, end);
}

function readCandidate(candidate: Candidate, maxBytes: number, warnings: string[]) {
  const { source, filePath, boundary } = candidate;
  try {
    if (!statSync(filePath, { throwIfNoEntry: false })?.isFile()) return undefined;
    const realPath = realpathSync(filePath);
    if (boundary !== undefined && !isPathInside(boundary, realPath)) {
      warnings.push(`${source}: ignored because it links outside the project`);
      return undefined;
    }
    const head = readFileHead(realPath, maxBytes + 4).toString("utf8");
    const content = sanitizeText(head.replace(/^\ufeff/, "").replace(/\r\n/g, "\n"))
      .replace(/<(\/?instructions)/gi, "&lt;$1")
      .trim();
    return content ? { source, content } : undefined;
  } catch (error) {
    warnings.push(`${source}: cannot be read (${(error as NodeJS.ErrnoException).code})`);
    return undefined;
  }
}

function renderSection({ source, content }: Section): string {
  return `<instructions source=${JSON.stringify(source)}>\n${content}\n</instructions>`;
}

function fitSections(
  sections: readonly Section[],
  maxBytes: number,
): { fitted: Section[]; isTruncated: boolean } {
  const fitted: Section[] = [];
  let remaining = maxBytes;
  let isTruncated = false;
  for (const section of sections.toReversed()) {
    const separatorBytes = fitted.length > 0 ? 2 : 0;
    const wrapperBytes = Buffer.byteLength(renderSection({ ...section, content: "" }));
    const available = remaining - separatorBytes - wrapperBytes;
    const contentBytes = Buffer.byteLength(section.content);
    if (contentBytes <= available) {
      fitted.unshift(section);
      remaining -= separatorBytes + wrapperBytes + contentBytes;
      continue;
    }
    isTruncated = true;
    const content = truncateUtf8(section.content, available - TRUNCATION_NOTICE.length).trimEnd();
    if (content) fitted.unshift({ ...section, content: `${content}${TRUNCATION_NOTICE}` });
    break;
  }
  return { fitted, isTruncated };
}

export function loadInstructions(options: LoadInstructionsOptions): WorkspaceInstructions {
  const { homeDir = homedir(), maxBytes = MAX_INSTRUCTION_BYTES } = options;
  const workspace = realpathSync(options.workspace);
  const root = findGitRoot(workspace) ?? workspace;
  const warnings: string[] = [];
  const read = (candidate: Candidate): Section | undefined =>
    readCandidate(candidate, maxBytes, warnings);
  const userPath = path.join(homeDir, ".memoryharness", "AGENTS.md");
  const sections = [read({ source: USER_SOURCE, filePath: userPath, boundary: undefined })];
  for (const directory of listDirectories(root, workspace)) {
    const readLocal = (name: string): Section | undefined => {
      const filePath = path.join(directory, name);
      const source = path.relative(root, filePath).split(path.sep).join("/");
      return read({ source, filePath, boundary: root });
    };
    sections.push(readLocal("AGENTS.md") ?? readLocal("CLAUDE.md"), readLocal("MEMORY.md"));
  }
  const found = sections.filter((section): section is Section => section !== undefined);
  const { fitted, isTruncated } = fitSections(found, maxBytes);
  if (isTruncated) {
    warnings.push(`Instruction files exceed ${maxBytes} bytes; the most general ones were cut`);
  }
  return {
    text: fitted.map(renderSection).join("\n\n"),
    sources: fitted.map(({ source }) => source),
    warnings,
    isTruncated,
  };
}
