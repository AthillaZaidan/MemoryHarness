import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { findGitRoot, listProjectDirectories } from "../customize/sources.js";
import { type CodeMapIndex, resolveCodeMapProjectDir } from "./code-map.js";
import { detectOutlineLanguage } from "./file-outline.js";
import { isPathInside } from "./permissions.js";
import { systemClock, type Clock } from "./types.js";

export const PROJECT_MEMORY_FILENAME = "memories.json";
export const MAX_PROJECT_MEMORY_ENTRIES = 200;
export const DEFAULT_PROJECT_MEMORY_MAX_BYTES = 1_200;

export const PROJECT_MEMORY_KINDS = ["decision", "rule", "fact", "pitfall"] as const;
export type ProjectMemoryKind = (typeof PROJECT_MEMORY_KINDS)[number];

const PROJECT_MEMORY_KIND_SET: ReadonlySet<string> = new Set(PROJECT_MEMORY_KINDS);
const MEMORY_OPEN = "<project_memory>\n";
const MEMORY_CLOSE = "\n</project_memory>";
const DOC_FILENAMES = ["AGENTS.md", "CLAUDE.md", "MEMORY.md"] as const;

const KNOWN_EXT_LIST =
  "ts|tsx|mts|cts|js|jsx|mjs|cjs|json|md|mdx|py|go|rs|java|kt|cs|c|cc|cpp|h|hpp|sh|bash|zsh|yaml|yml|toml|sql|css|html|txt";
const KNOWN_DIR_PREFIX_LIST =
  "src|tests|test|docs|scripts|packages|lib|app|bin|config|eval";

const URL_PATTERN = /\b(?:https?|file|ftp|mailto):\/\/[^\s"'`)<>\]}]+|\bmailto:[^\s"'`)<>\]}]+/gi;
const PATH_REF_PATTERN = new RegExp(
  `(?:^|[\\s"'\\\`(\\[{,;])(\\.\\/[A-Za-z0-9._/@-]+(?:\\.[A-Za-z0-9]{1,8})?(?::(?:\\d+(?:[-:]\\d+)?|[A-Za-z_][A-Za-z0-9_.]*))?|(?:${KNOWN_DIR_PREFIX_LIST})\\/[A-Za-z0-9._/@*?<>{}[\\]$-]+(?::(?:\\d+(?:[-:]\\d+)?|[A-Za-z_][A-Za-z0-9_.]*))?|(?:[A-Za-z0-9._-]+\\/)+[A-Za-z0-9._-]+\\.(?:${KNOWN_EXT_LIST})(?::(?:\\d+(?:[-:]\\d+)?|[A-Za-z_][A-Za-z0-9_.]*))?)`,
  "g",
);
const BACKTICK_SYMBOL_PATTERN = /`([A-Za-z_][A-Za-z0-9_]{2,}(?:\.[A-Za-z_][A-Za-z0-9_]*)?)(\(\))?`/g;

const SKIP_PROSE_SYMBOLS: ReadonlySet<string> = new Set([
  "TypeScript",
  "JavaScript",
  "ECMAScript",
  "GitHub",
  "GitLab",
  "BitBucket",
  "LinkedIn",
  "MacOS",
  "macOS",
  "PostgreSQL",
  "MySQL",
  "GraphQL",
  "OpenAI",
  "DevTools",
  "WebSocket",
  "NextJS",
  "NodeJS",
  "FastAPI",
  "PyTorch",
  "TensorFlow",
  "DuckDB",
  "SQLite",
  "MongoDB",
  "IndexedDB",
  "CodeMode",
  "Markdown",
  "PowerShell",
  "OneDrive",
  "iMessage",
  "YouTube",
  "AppStore",
  "PlayStore",
  "CloudFlare",
  "DigitalOcean",
  "true",
  "false",
  "null",
  "undefined",
  "void",
  "const",
  "return",
  "async",
  "await",
  "import",
  "export",
  "default",
  "function",
  "class",
  "interface",
  "string",
  "number",
  "boolean",
  "object",
  "unknown",
  "never",
  "Promise",
  "Array",
  "Record",
  "Readonly",
  "Partial",
  "Pick",
  "Omit",
  "Buffer",
  "Error",
  "Date",
  "JSON",
  "RegExp",
  "Map",
  "Set",
]);

export interface ProjectMemoryEntry {
  id: string;
  kind: ProjectMemoryKind;
  text: string;
  tags: string[];
  files: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ProjectMemoryStoreOptions {
  projectRoot: string;
  projectDir?: string;
  baseDir?: string;
  clock?: Clock;
}

export interface AddProjectMemoryInput {
  text: string;
  kind?: ProjectMemoryKind;
  tags?: readonly string[];
  files?: readonly string[];
}

export interface ListProjectMemoryFilter {
  query?: string;
  kind?: ProjectMemoryKind;
  tag?: string;
}

export interface RenderProjectMemoryOptions {
  maxBytes?: number;
}

interface PersistedMemoryFile {
  version: 1;
  nextId: number;
  entries: ProjectMemoryEntry[];
}

interface ExtractedRef {
  raw: string;
  path: string;
  symbol?: string;
}

export interface StalePathFinding {
  source: string;
  line: number;
  ref: string;
  path: string;
  reason: string;
}

export interface StaleSymbolFinding {
  source: string;
  line: number;
  path: string;
  symbol: string;
  ref: string;
  reason: string;
}

export interface StaleMemoryFinding {
  id: string;
  kind: ProjectMemoryKind;
  text: string;
  missingFiles: string[];
  missingSymbols: Array<{ path: string; symbol: string }>;
}

export interface StaleAuditReport {
  checkedFiles: string[];
  stalePaths: StalePathFinding[];
  staleSymbols: StaleSymbolFinding[];
  staleMemories: StaleMemoryFinding[];
  totalIssues: number;
}

export interface AuditStaleReferencesOptions {
  projectRoot: string;
  memoryStore?: ProjectMemoryStore;
  codeMap?: CodeMapIndex;
  docFiles?: readonly string[];
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.toString("utf8", 0, end);
}

function safeChmod(targetPath: string, mode: number): void {
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Ignore filesystems that do not support POSIX modes.
  }
}

function writeAtomicPrivate(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  safeChmod(dir, 0o700);
  const tempPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const bytes = Buffer.from(content, "utf8");
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, "wx", 0o600);
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(fd, bytes, offset, bytes.length - offset);
    }
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, filePath);
    safeChmod(filePath, 0o600);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error on rollback.
      }
    }
    try {
      unlinkSync(tempPath);
    } catch {
      // Ignore unlink error on rollback.
    }
    throw error;
  }
}

function sanitizeMemoryText(raw: string): string {
  return raw
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replace(/\r?\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapePromptTags(text: string): string {
  return text.replace(/<(\/?project_memory)/gi, "&lt;$1");
}

function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase().replace(/^#/, "");
}

function normalizeTags(tags?: readonly string[]): string[] {
  if (!tags || tags.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const cleaned = normalizeTag(raw);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function normalizeRelWorkspacePath(projectRoot: string, input: string): string | undefined {
  const trimmed = input.trim().replace(/\\/g, "/");
  if (!trimmed) return undefined;
  if (isIgnoredPathCandidate(trimmed)) return undefined;
  const resolved = path.isAbsolute(trimmed) ? trimmed : path.resolve(projectRoot, trimmed);
  const rel = path.relative(projectRoot, resolved).split(path.sep).join("/");
  if (!rel || rel === "." || rel === ".." || rel.startsWith("../")) return undefined;
  return rel.replace(/^\.\//, "").replace(/\/+$/, "");
}

function isIgnoredPathCandidate(raw: string): boolean {
  if (!raw) return true;
  if (/^(?:https?|file|ftp|mailto):/i.test(raw)) return true;
  if (/[*?<>{}[\]$~]/.test(raw)) return true;
  if (raw.includes("...")) return true;
  if (raw.startsWith("path/to/")) return true;
  if (raw.startsWith("//")) return true;
  return false;
}

function stripTrailingPunctuation(token: string): string {
  return token.replace(/[.,;)\]}"'`:]+$/, "");
}

function splitPathAndSuffix(token: string): { pathPart: string; symbol?: string } {
  const colonIdx = token.indexOf(":");
  if (colonIdx === -1) return { pathPart: token };
  const pathPart = token.slice(0, colonIdx);
  const suffix = token.slice(colonIdx + 1);
  if (!suffix || /^\d+(?:[-:]\d+)?$/.test(suffix)) {
    return { pathPart };
  }
  if (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(suffix)) {
    return { pathPart, symbol: suffix };
  }
  return { pathPart };
}

function extractPathReferences(line: string, projectRoot: string): ExtractedRef[] {
  const scrubbed = line.replace(URL_PATTERN, (match) => " ".repeat(match.length));
  const refs: ExtractedRef[] = [];
  const seen = new Set<string>();
  PATH_REF_PATTERN.lastIndex = 0;

  for (const match of scrubbed.matchAll(PATH_REF_PATTERN)) {
    const rawMatched = match[1];
    if (!rawMatched) continue;
    const raw = stripTrailingPunctuation(rawMatched);
    if (!raw || isIgnoredPathCandidate(raw)) continue;

    const { pathPart, symbol } = splitPathAndSuffix(raw);
    if (!pathPart || isIgnoredPathCandidate(pathPart)) continue;
    if (pathPart.endsWith("/") && !/^(?:src|tests|test|docs|scripts|packages|lib|app|bin|config|eval)\/.+/.test(pathPart)) {
      continue;
    }
    const normalized = normalizeRelWorkspacePath(projectRoot, pathPart);
    if (!normalized) continue;

    const key = `${normalized}\0${symbol ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(symbol ? { raw, path: normalized, symbol } : { raw, path: normalized });
  }

  return refs;
}

export function extractWorkspaceFilePaths(text: string, projectRoot: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    for (const ref of extractPathReferences(line, projectRoot)) {
      if (seen.has(ref.path)) continue;
      seen.add(ref.path);
      out.push(ref.path);
    }
  }
  return out;
}

export function isProjectMemoryKind(value: string): value is ProjectMemoryKind {
  return PROJECT_MEMORY_KIND_SET.has(value);
}

function parseNumericMemId(id: string): number {
  const match = /^mem_(\d+)$/.exec(id);
  return match ? Number.parseInt(match[1]!, 10) : 0;
}

function isValidEntry(value: unknown): value is ProjectMemoryEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate["id"] === "string" &&
    candidate["id"].length > 0 &&
    typeof candidate["kind"] === "string" &&
    PROJECT_MEMORY_KIND_SET.has(candidate["kind"]) &&
    typeof candidate["text"] === "string" &&
    Array.isArray(candidate["tags"]) &&
    candidate["tags"].every((item) => typeof item === "string") &&
    Array.isArray(candidate["files"]) &&
    candidate["files"].every((item) => typeof item === "string") &&
    typeof candidate["createdAt"] === "string" &&
    typeof candidate["updatedAt"] === "string"
  );
}

function entrySortNewestFirst(a: ProjectMemoryEntry, b: ProjectMemoryEntry): number {
  if (b.updatedAt !== a.updatedAt) {
    return b.updatedAt > a.updatedAt ? 1 : -1;
  }
  return parseNumericMemId(b.id) - parseNumericMemId(a.id);
}

/**
 * Structured project memory store persisted outside the repository at
 * `<projectDir>/memories.json` (`0700` dir, `0600` atomic writes, max 200 entries).
 */
export class ProjectMemoryStore {
  readonly projectRoot: string;
  readonly filePath: string;
  private readonly clock: Clock;
  private entries: ProjectMemoryEntry[] = [];
  private nextId = 1;
  private loaded = false;

  constructor(options: ProjectMemoryStoreOptions) {
    this.projectRoot = path.resolve(options.projectRoot);
    this.clock = options.clock ?? systemClock;
    const projectDir =
      options.projectDir ?? resolveCodeMapProjectDir(this.projectRoot, options.baseDir);
    this.filePath = path.join(projectDir, PROJECT_MEMORY_FILENAME);
  }

  load(): readonly ProjectMemoryEntry[] {
    let rawEntries: unknown[] = [];
    let persistedNextId = 1;
    let dirty = false;

    try {
      const raw = readFileSync(this.filePath, "utf8");
      const json = JSON.parse(raw) as unknown;
      if (Array.isArray(json)) {
        rawEntries = json;
      } else if (typeof json === "object" && json !== null) {
        const record = json as Record<string, unknown>;
        if (Array.isArray(record["entries"])) {
          rawEntries = record["entries"];
        } else {
          dirty = true;
        }
        if (typeof record["nextId"] === "number" && Number.isInteger(record["nextId"]) && record["nextId"] >= 1) {
          persistedNextId = record["nextId"];
        }
      } else {
        dirty = true;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        this.entries = [];
        this.nextId = 1;
        this.loaded = true;
        return this.entries;
      }
      rawEntries = [];
      dirty = true;
    }

    const cleaned: ProjectMemoryEntry[] = [];
    let maxSeenId = 0;
    for (const item of rawEntries) {
      if (!isValidEntry(item)) {
        dirty = true;
        continue;
      }
      const text = sanitizeMemoryText(item.text);
      if (!text) {
        dirty = true;
        continue;
      }
      const numericId = parseNumericMemId(item.id);
      if (numericId > maxSeenId) maxSeenId = numericId;
      cleaned.push({
        id: item.id,
        kind: item.kind,
        text,
        tags: normalizeTags(item.tags),
        files: [...new Set(
          item.files
            .map((file) => normalizeRelWorkspacePath(this.projectRoot, file))
            .filter((file): file is string => file !== undefined),
        )],
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      });
    }

    if (cleaned.length > MAX_PROJECT_MEMORY_ENTRIES) {
      cleaned.splice(0, cleaned.length - MAX_PROJECT_MEMORY_ENTRIES);
      dirty = true;
    }

    this.entries = cleaned;
    this.nextId = Math.max(persistedNextId, maxSeenId + 1);
    this.loaded = true;
    if (dirty) {
      this.save();
    }
    return this.entries;
  }

  add(input: AddProjectMemoryInput): ProjectMemoryEntry {
    if (!this.loaded) this.load();
    const text = sanitizeMemoryText(input.text);
    if (!text) {
      throw new Error("Memory text must not be empty.");
    }
    const kind: ProjectMemoryKind = input.kind ?? "fact";
    if (!isProjectMemoryKind(kind)) {
      throw new Error(
        `Invalid memory kind "${String(kind)}". Use one of: ${PROJECT_MEMORY_KINDS.join(", ")}.`,
      );
    }

    const autoFiles = extractWorkspaceFilePaths(text, this.projectRoot);
    const explicitFiles = (input.files ?? [])
      .map((file) => normalizeRelWorkspacePath(this.projectRoot, file))
      .filter((file): file is string => file !== undefined);
    const files = [...new Set([...explicitFiles, ...autoFiles])];

    const nowIso = new Date(this.clock.now()).toISOString();
    const entry: ProjectMemoryEntry = {
      id: `mem_${this.nextId}`,
      kind,
      text,
      tags: normalizeTags(input.tags),
      files,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.nextId += 1;

    this.entries.push(entry);
    if (this.entries.length > MAX_PROJECT_MEMORY_ENTRIES) {
      this.entries = this.entries.slice(this.entries.length - MAX_PROJECT_MEMORY_ENTRIES);
    }
    this.save();
    return entry;
  }

  list(filter: ListProjectMemoryFilter = {}): readonly ProjectMemoryEntry[] {
    if (!this.loaded) this.load();
    const kindFilter = filter.kind;
    const tagFilter = filter.tag ? normalizeTag(filter.tag) : undefined;
    const queryWords = (filter.query ?? "")
      .toLowerCase()
      .split(/\s+/)
      .map((word) => word.trim())
      .filter(Boolean);

    return this.entries.filter((entry) => {
      if (kindFilter && entry.kind !== kindFilter) return false;
      if (tagFilter && !entry.tags.includes(tagFilter)) return false;
      if (queryWords.length > 0) {
        const haystack = [
          entry.id,
          entry.kind,
          entry.text,
          ...entry.tags,
          ...entry.files,
        ]
          .join(" ")
          .toLowerCase();
        if (!queryWords.every((word) => haystack.includes(word))) return false;
      }
      return true;
    });
  }

  remove(id: string): boolean {
    if (!this.loaded) this.load();
    const target = id.trim();
    const before = this.entries.length;
    this.entries = this.entries.filter((entry) => entry.id !== target);
    if (this.entries.length === before) return false;
    this.save();
    return true;
  }

  clear(): number {
    if (!this.loaded) this.load();
    const count = this.entries.length;
    this.entries = [];
    if (count > 0 || existsSync(this.filePath)) {
      this.save();
    }
    return count;
  }

  renderForPrompt(options: RenderProjectMemoryOptions = {}): string {
    const maxBytes = options.maxBytes ?? DEFAULT_PROJECT_MEMORY_MAX_BYTES;
    if (!this.loaded) this.load();
    if (this.entries.length === 0 || maxBytes <= 0) return "";

    const wrapperBytes = utf8Bytes(MEMORY_OPEN) + utf8Bytes(MEMORY_CLOSE);
    const innerBudget = maxBytes - wrapperBytes;
    if (innerBudget <= 0) return "";

    const ordered = this.entries.slice().sort(entrySortNewestFirst);
    const lines: string[] = [];
    let usedBytes = 0;

    for (const entry of ordered) {
      const safeText = escapePromptTags(entry.text);
      const line = `- [${entry.id}|${entry.kind}] ${safeText}`;
      const cost = lines.length === 0 ? utf8Bytes(line) : utf8Bytes(line) + 1;
      if (usedBytes + cost <= innerBudget) {
        lines.push(line);
        usedBytes += cost;
        continue;
      }
      if (lines.length === 0) {
        const prefix = `- [${entry.id}|${entry.kind}] `;
        const ellipsis = "...";
        const available = innerBudget - utf8Bytes(prefix) - utf8Bytes(ellipsis);
        if (available > 0) {
          const clipped = truncateUtf8(safeText, available).trimEnd();
          lines.push(`${prefix}${clipped}${ellipsis}`);
        } else {
          const hard = truncateUtf8(line, innerBudget).trimEnd();
          if (hard) lines.push(hard);
        }
      }
      break;
    }

    if (lines.length === 0) return "";
    return `${MEMORY_OPEN}${lines.join("\n")}${MEMORY_CLOSE}`;
  }

  private save(): void {
    const payload: PersistedMemoryFile = {
      version: 1,
      nextId: this.nextId,
      entries: this.entries,
    };
    writeAtomicPrivate(this.filePath, `${JSON.stringify(payload, null, 2)}\n`);
  }
}

function isLikelyCodeSymbolToken(token: string, hasCallParens: boolean): boolean {
  if (SKIP_PROSE_SYMBOLS.has(token)) return false;
  const leaf = token.includes(".") ? token.split(".").at(-1)! : token;
  if (SKIP_PROSE_SYMBOLS.has(leaf)) return false;
  if (hasCallParens) return /^[A-Za-z_][A-Za-z0-9_]*$/.test(leaf);
  // camelCase or PascalCase with at least one internal transition from lower/digit to Upper
  return /^(?:[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*)$/.test(leaf);
}

function extractBacktickedSymbols(line: string, mentionedFilePaths: ReadonlySet<string>): string[] {
  const scrubbed = line.replace(URL_PATTERN, (match) => " ".repeat(match.length));
  const out: string[] = [];
  const seen = new Set<string>();
  BACKTICK_SYMBOL_PATTERN.lastIndex = 0;

  for (const match of scrubbed.matchAll(BACKTICK_SYMBOL_PATTERN)) {
    const token = match[1]!;
    const hasParens = Boolean(match[2]);
    if (!isLikelyCodeSymbolToken(token, hasParens)) continue;
    if (mentionedFilePaths.has(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

async function isFileIndexedInCodeMap(
  codeMap: CodeMapIndex,
  relPath: string,
  cache: Map<string, boolean>,
): Promise<boolean> {
  const cached = cache.get(relPath);
  if (cached !== undefined) return cached;
  if (!detectOutlineLanguage(relPath)) {
    cache.set(relPath, false);
    return false;
  }
  const res = await codeMap.query({ path: relPath, limit: 5 });
  const indexed = res.matches.some((m) => m.relPath === relPath);
  cache.set(relPath, indexed);
  return indexed;
}

async function doesSymbolExistInFile(
  codeMap: CodeMapIndex,
  relPath: string,
  symbol: string,
  cache: Map<string, boolean>,
): Promise<boolean> {
  const key = `${relPath}\0${symbol}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;

  const dotIdx = symbol.indexOf(".");
  const queryTerm = dotIdx === -1 ? symbol : symbol.slice(dotIdx + 1);
  const res = await codeMap.query({ path: relPath, query: queryTerm, limit: 20 });
  const fileMatch = res.matches.find((m) => m.relPath === relPath);
  const found =
    fileMatch !== undefined &&
    fileMatch.symbols.some((sym) => {
      const fullName = sym.parent ? `${sym.parent}.${sym.name}` : sym.name;
      if (dotIdx !== -1) {
        return fullName === symbol || sym.name === symbol;
      }
      return sym.name === symbol || fullName === symbol;
    });

  cache.set(key, found);
  return found;
}

function discoverDocFiles(projectRoot: string, overrideFiles?: readonly string[]): Array<{ source: string; realPath: string }> {
  const realWorkspace = realpathSync(projectRoot);
  const root = findGitRoot(realWorkspace) ?? realWorkspace;
  const results: Array<{ source: string; realPath: string }> = [];
  const seen = new Set<string>();

  const consider = (filePath: string, source: string): void => {
    try {
      if (!statSync(filePath, { throwIfNoEntry: false })?.isFile()) return;
      const realPath = realpathSync(filePath);
      if (!isPathInside(root, realPath)) return;
      if (seen.has(realPath)) return;
      seen.add(realPath);
      results.push({ source, realPath });
    } catch {
      // Skip unreadable files.
    }
  };

  if (overrideFiles) {
    for (const rel of overrideFiles) {
      const normalized = normalizeRelWorkspacePath(realWorkspace, rel);
      if (!normalized) continue;
      const full = path.join(realWorkspace, normalized);
      const source = path.relative(root, full).split(path.sep).join("/");
      consider(full, source);
    }
    return results;
  }

  for (const directory of listProjectDirectories(realWorkspace)) {
    for (const name of DOC_FILENAMES) {
      const filePath = path.join(directory, name);
      const source = path.relative(root, filePath).split(path.sep).join("/");
      consider(filePath, source);
    }
  }
  return results;
}

/**
 * Audits workspace `AGENTS.md`, `CLAUDE.md`, `MEMORY.md` (walking from git root to `projectRoot`)
 * plus saved `ProjectMemoryStore` entries for missing file paths and (when a synced `CodeMapIndex`
 * is provided) missing symbol references.
 */
export async function auditStaleReferences(
  options: AuditStaleReferencesOptions,
): Promise<StaleAuditReport> {
  const projectRoot = realpathSync(options.projectRoot);
  const docs = discoverDocFiles(projectRoot, options.docFiles);
  const codeMap = options.codeMap;
  if (codeMap) {
    await codeMap.sync();
  }
  const hasCodeMap = codeMap !== undefined && codeMap.getFileCount() > 0;
  const indexedCache = new Map<string, boolean>();
  const symbolCache = new Map<string, boolean>();

  const checkedFiles: string[] = [];
  const stalePaths: StalePathFinding[] = [];
  const staleSymbols: StaleSymbolFinding[] = [];
  const staleMemories: StaleMemoryFinding[] = [];
  const seenPathFindings = new Set<string>();
  const seenSymbolFindings = new Set<string>();

  const pushPathFinding = (finding: StalePathFinding): void => {
    const key = `${finding.source}:${finding.line}:${finding.path}`;
    if (seenPathFindings.has(key)) return;
    seenPathFindings.add(key);
    stalePaths.push(finding);
  };

  const pushSymbolFinding = (finding: StaleSymbolFinding): void => {
    const key = `${finding.source}:${finding.line}:${finding.path}:${finding.symbol}`;
    if (seenSymbolFindings.has(key)) return;
    seenSymbolFindings.add(key);
    staleSymbols.push(finding);
  };

  for (const doc of docs) {
    let content: string;
    try {
      content = readFileSync(doc.realPath, "utf8");
    } catch {
      continue;
    }
    checkedFiles.push(doc.source);
    const lines = content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i += 1) {
      const lineNumber = i + 1;
      const line = lines[i]!;
      const refs = extractPathReferences(line, projectRoot);
      const existingCodeFiles = new Set<string>();
      const mentionedPaths = new Set<string>();
      const explicitSymbolsForLine = new Set<string>();

      for (const ref of refs) {
        mentionedPaths.add(ref.path);
        const fullPath = path.join(projectRoot, ref.path);
        if (!existsSync(fullPath)) {
          pushPathFinding({
            source: doc.source,
            line: lineNumber,
            ref: ref.raw,
            path: ref.path,
            reason: "file does not exist",
          });
          continue;
        }
        if (hasCodeMap && detectOutlineLanguage(ref.path)) {
          existingCodeFiles.add(ref.path);
        }
        if (ref.symbol) {
          explicitSymbolsForLine.add(ref.symbol);
          if (hasCodeMap && (await isFileIndexedInCodeMap(codeMap, ref.path, indexedCache))) {
            const exists = await doesSymbolExistInFile(codeMap, ref.path, ref.symbol, symbolCache);
            if (!exists) {
              pushSymbolFinding({
                source: doc.source,
                line: lineNumber,
                path: ref.path,
                symbol: ref.symbol,
                ref: ref.raw,
                reason: `symbol "${ref.symbol}" not found in ${ref.path}`,
              });
            }
          }
        }
      }

      if (hasCodeMap && existingCodeFiles.size === 1) {
        const [onlyFile] = existingCodeFiles;
        if (onlyFile && (await isFileIndexedInCodeMap(codeMap, onlyFile, indexedCache))) {
          const backticked = extractBacktickedSymbols(line, mentionedPaths);
          for (const sym of backticked) {
            if (explicitSymbolsForLine.has(sym)) continue;
            const exists = await doesSymbolExistInFile(codeMap, onlyFile, sym, symbolCache);
            if (!exists) {
              pushSymbolFinding({
                source: doc.source,
                line: lineNumber,
                path: onlyFile,
                symbol: sym,
                ref: `\`${sym}\``,
                reason: `symbol "${sym}" not found in ${onlyFile}`,
              });
            }
          }
        }
      }
    }
  }

  const memories = options.memoryStore?.list() ?? [];
  for (const memory of memories) {
    const missingFiles: string[] = [];
    const missingSymbols: Array<{ path: string; symbol: string }> = [];
    const seenMissingFiles = new Set<string>();
    const seenMissingSymbols = new Set<string>();

    for (const file of memory.files) {
      const fullPath = path.join(projectRoot, file);
      if (!existsSync(fullPath) && !seenMissingFiles.has(file)) {
        seenMissingFiles.add(file);
        missingFiles.push(file);
      }
    }

    for (const ref of extractPathReferences(memory.text, projectRoot)) {
      const fullPath = path.join(projectRoot, ref.path);
      if (!existsSync(fullPath)) {
        if (!seenMissingFiles.has(ref.path)) {
          seenMissingFiles.add(ref.path);
          missingFiles.push(ref.path);
        }
        continue;
      }
      if (ref.symbol && hasCodeMap && (await isFileIndexedInCodeMap(codeMap, ref.path, indexedCache))) {
        const exists = await doesSymbolExistInFile(codeMap, ref.path, ref.symbol, symbolCache);
        if (!exists) {
          const symKey = `${ref.path}\0${ref.symbol}`;
          if (!seenMissingSymbols.has(symKey)) {
            seenMissingSymbols.add(symKey);
            missingSymbols.push({ path: ref.path, symbol: ref.symbol });
          }
        }
      }
    }

    if (missingFiles.length > 0 || missingSymbols.length > 0) {
      staleMemories.push({
        id: memory.id,
        kind: memory.kind,
        text: memory.text,
        missingFiles,
        missingSymbols,
      });
    }
  }

  return {
    checkedFiles,
    stalePaths,
    staleSymbols,
    staleMemories,
    totalIssues: stalePaths.length + staleSymbols.length + staleMemories.length,
  };
}

export function formatStaleAudit(report: StaleAuditReport): string {
  const checkedSummary =
    report.checkedFiles.length > 0
      ? `Checked ${report.checkedFiles.length} doc file${report.checkedFiles.length === 1 ? "" : "s"}: ${report.checkedFiles.join(", ")}`
      : "No AGENTS.md / CLAUDE.md / MEMORY.md files found.";

  if (report.totalIssues === 0) {
    return `${checkedSummary}\nNo stale references found.`;
  }

  const lines: string[] = [
    checkedSummary,
    `Found ${report.totalIssues} stale reference issue${report.totalIssues === 1 ? "" : "s"}:`,
  ];

  if (report.stalePaths.length > 0) {
    lines.push("", "Stale paths:");
    for (const item of report.stalePaths) {
      lines.push(`- ${item.source}:${item.line} -> ${item.path} (${item.reason})`);
    }
  }

  if (report.staleSymbols.length > 0) {
    lines.push("", "Stale symbols:");
    for (const item of report.staleSymbols) {
      lines.push(`- ${item.source}:${item.line} -> ${item.path}:${item.symbol} (${item.reason})`);
    }
  }

  if (report.staleMemories.length > 0) {
    lines.push("", "Stale memories:");
    for (const mem of report.staleMemories) {
      const parts: string[] = [];
      if (mem.missingFiles.length > 0) {
        parts.push(`missing files: ${mem.missingFiles.join(", ")}`);
      }
      if (mem.missingSymbols.length > 0) {
        parts.push(
          `missing symbols: ${mem.missingSymbols.map((s) => `${s.path}:${s.symbol}`).join(", ")}`,
        );
      }
      lines.push(`- ${mem.id} [${mem.kind}] (${parts.join("; ")}) — ${mem.text}`);
    }
  }

  return lines.join("\n");
}
