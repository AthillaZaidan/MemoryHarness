import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { CodeMapIndex, resolveCodeMapProjectDir } from "../core/code-map.js";
import {
  DEFAULT_PROJECT_MEMORY_MAX_BYTES,
  ProjectMemoryStore,
} from "../core/project-memory.js";
import { systemClock, type Clock } from "../core/types.js";

export const NAV_MEMORY_FILENAME = "nav-memory.json";
export const MAX_NAV_MEMORY_ENTRIES = 30;
export const DEFAULT_REPO_MAP_MAX_BYTES = 2_800;
export const DEFAULT_STARTING_MAP_MAX_BYTES = 1_600;
export const DEFAULT_TURN1_STARTING_MAP_MAX_BYTES = 1_400;
export const DEFAULT_PREPARE_TIMEOUT_MS = 1_500;

const MAX_SUMMARY_CHARS = 120;
const MAX_RECENT_MEMORY_ENTRIES = 4;
const MAX_RECENT_MEMORY_BYTES = 420;
const REPO_MAP_OPEN = '<repo_map captured="session_start">\n';
const REPO_MAP_CLOSE = "\n</repo_map>";
const STARTING_MAP_OPEN = "<starting_map>\n";
const STARTING_MAP_CLOSE = "\n</starting_map>";

export interface NavMemoryEntry {
  ts: string;
  summary: string;
  files: string[];
}

export interface NavMemoryStoreOptions {
  projectRoot: string;
  projectDir?: string;
  baseDir?: string;
  clock?: Clock;
}

export interface NavigationContextOptions {
  projectRoot: string;
  projectDir?: string;
  baseDir?: string;
  clock?: Clock;
  codeMap?: CodeMapIndex;
  enabled?: boolean;
  repoMapMaxBytes?: number;
  startingMapMaxBytes?: number;
  prepareTimeoutMs?: number;
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function safeChmod(targetPath: string, mode: number): void {
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Ignore filesystems that do not support POSIX modes.
  }
}

function toPosixRelPath(projectRoot: string, input: string): string | undefined {
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  const resolved = path.isAbsolute(trimmed) ? trimmed : path.resolve(projectRoot, trimmed);
  const rel = path.relative(projectRoot, resolved).split(path.sep).join("/");
  if (!rel || rel === "." || rel === ".." || rel.startsWith("../")) return undefined;
  return rel.replace(/^\.\//, "");
}

function sanitizeSummary(raw: string): string {
  const singleLine = raw
    .replace(/\s+/g, " ")
    .replace(/[<>]/g, "")
    .trim();
  if (singleLine.length <= MAX_SUMMARY_CHARS) return singleLine;
  return `${singleLine.slice(0, MAX_SUMMARY_CHARS - 3).trimEnd()}...`;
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

function isValidEntry(value: unknown): value is NavMemoryEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate["ts"] === "string" &&
    typeof candidate["summary"] === "string" &&
    Array.isArray(candidate["files"]) &&
    candidate["files"].every((item) => typeof item === "string")
  );
}

/**
 * Deterministic cross-session navigation memory stored outside the repository at
 * `<projectDir>/nav-memory.json` (mode `0600`). Auto-prunes deleted files on load
 * so memory never drifts stale.
 */
export class NavMemoryStore {
  readonly projectRoot: string;
  readonly filePath: string;
  private readonly clock: Clock;
  private entries: NavMemoryEntry[] = [];
  private loaded = false;

  constructor(options: NavMemoryStoreOptions) {
    this.projectRoot = path.resolve(options.projectRoot);
    this.clock = options.clock ?? systemClock;
    const projectDir =
      options.projectDir ?? resolveCodeMapProjectDir(this.projectRoot, options.baseDir);
    this.filePath = path.join(projectDir, NAV_MEMORY_FILENAME);
  }

  load(): readonly NavMemoryEntry[] {
    let parsed: unknown = [];
    let dirty = false;
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const json = JSON.parse(raw) as unknown;
      if (Array.isArray(json)) {
        parsed = json;
      } else {
        dirty = true;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        this.entries = [];
        this.loaded = true;
        return this.entries;
      }
      parsed = [];
      dirty = true;
    }

    const cleaned: NavMemoryEntry[] = [];
    for (const item of parsed as unknown[]) {
      if (!isValidEntry(item)) {
        dirty = true;
        continue;
      }
      const existingFiles = [...new Set(
        item.files
          .map((file) => toPosixRelPath(this.projectRoot, file))
          .filter((file): file is string => file !== undefined && existsSync(path.join(this.projectRoot, file))),
      )];
      if (existingFiles.length !== item.files.length) dirty = true;
      if (existingFiles.length === 0) {
        dirty = true;
        continue;
      }
      cleaned.push({
        ts: item.ts,
        summary: sanitizeSummary(item.summary),
        files: existingFiles,
      });
    }

    if (cleaned.length > MAX_NAV_MEMORY_ENTRIES) {
      cleaned.splice(0, cleaned.length - MAX_NAV_MEMORY_ENTRIES);
      dirty = true;
    }

    this.entries = cleaned;
    this.loaded = true;
    if (dirty) {
      this.saveSafe();
    }
    return this.entries;
  }

  list(): readonly NavMemoryEntry[] {
    if (!this.loaded) this.load();
    return this.entries;
  }

  record(summary: string, files: readonly string[]): NavMemoryEntry | undefined {
    if (!this.loaded) this.load();
    const existingFiles = [...new Set(
      files
        .map((file) => toPosixRelPath(this.projectRoot, file))
        .filter((file): file is string => file !== undefined && existsSync(path.join(this.projectRoot, file))),
    )];
    if (existingFiles.length === 0) return undefined;

    const cleanSummary = sanitizeSummary(summary) || `Edited ${existingFiles.slice(0, 3).join(", ")}`;
    const entry: NavMemoryEntry = {
      ts: new Date(this.clock.now()).toISOString(),
      summary: cleanSummary,
      files: existingFiles.slice(0, 12),
    };

    const fileKey = [...entry.files].sort().join("\0");
    this.entries = this.entries.filter((existing) => {
      const existingKey = [...existing.files].sort().join("\0");
      return existingKey !== fileKey;
    });
    this.entries.push(entry);
    if (this.entries.length > MAX_NAV_MEMORY_ENTRIES) {
      this.entries = this.entries.slice(this.entries.length - MAX_NAV_MEMORY_ENTRIES);
    }
    this.saveSafe();
    return entry;
  }

  renderRecentLines(
    maxEntries = MAX_RECENT_MEMORY_ENTRIES,
    maxBytes = MAX_RECENT_MEMORY_BYTES,
  ): string[] {
    const recent = this.list().slice(-Math.max(0, maxEntries)).reverse();
    if (recent.length === 0 || maxBytes <= 0) return [];
    const header = "Recent sessions:";
    const lines = [header];
    let used = utf8Bytes(header);
    for (const entry of recent) {
      const fileList = entry.files.slice(0, 4).join(", ");
      const line = `- ${entry.summary} -> ${fileList}`;
      const cost = utf8Bytes(line) + 1;
      if (used + cost > maxBytes) {
        if (lines.length === 1) {
          const compact = `- ${fileList}`;
          if (used + utf8Bytes(compact) + 1 <= maxBytes) {
            lines.push(compact);
          }
        }
        break;
      }
      lines.push(line);
      used += cost;
    }
    return lines.length > 1 ? lines : [];
  }

  private saveSafe(): void {
    try {
      writeAtomicPrivate(this.filePath, `${JSON.stringify(this.entries, null, 2)}\n`);
    } catch {
      // Navigation memory is best-effort and must never break a session.
    }
  }
}

/**
 * Coordinates the incremental `CodeMapIndex`, deterministic cross-session `NavMemoryStore`,
 * frozen Turn-1 `<repo_map>` (for KV-cache prefix invariance), and pre-scoped worker
 * `<starting_map>` generation.
 */
export class NavigationContext {
  readonly projectRoot: string;
  readonly codeMap: CodeMapIndex;
  readonly memory: NavMemoryStore;
  readonly projectMemory: ProjectMemoryStore;
  readonly enabled: boolean;

  private readonly repoMapMaxBytes: number;
  private readonly startingMapMaxBytes: number;
  private readonly prepareTimeoutMs: number;
  private readonly modifiedFiles = new Set<string>();
  private frozenMap: string | undefined;
  private frozenHasFiles: boolean | undefined;
  private turn1MapInjected = false;
  private preparePromise: Promise<string> | undefined;
  private firstPromptSummary: string | undefined;

  constructor(options: NavigationContextOptions) {
    this.projectRoot = path.resolve(options.projectRoot);
    this.enabled = options.enabled !== false;
    this.repoMapMaxBytes = options.repoMapMaxBytes ?? DEFAULT_REPO_MAP_MAX_BYTES;
    this.startingMapMaxBytes = options.startingMapMaxBytes ?? DEFAULT_STARTING_MAP_MAX_BYTES;
    this.prepareTimeoutMs = options.prepareTimeoutMs ?? DEFAULT_PREPARE_TIMEOUT_MS;
    this.codeMap =
      options.codeMap ??
      new CodeMapIndex({
        projectRoot: this.projectRoot,
        projectDir: options.projectDir,
        baseDir: options.baseDir,
      });
    this.memory = new NavMemoryStore({
      projectRoot: this.projectRoot,
      projectDir: options.projectDir,
      baseDir: options.baseDir,
      clock: options.clock,
    });
    this.projectMemory = new ProjectMemoryStore({
      projectRoot: this.projectRoot,
      projectDir: options.projectDir,
      baseDir: options.baseDir,
      clock: options.clock,
    });
  }

  get hasFiles(): boolean {
    if (!this.enabled) return false;
    return this.frozenHasFiles ?? this.codeMap.getFileCount() > 0;
  }

  /**
   * Cached Turn-1 Repo Map string. Always empty before `prepare()`, when disabled,
   * or on workspaces with 0 indexed source files. Never mutated after `prepare()`.
   */
  get frozenRepoMap(): string {
    return this.enabled ? (this.frozenMap ?? "") : "";
  }

  get editedFiles(): readonly string[] {
    return [...this.modifiedFiles];
  }

  async prepare(signal?: AbortSignal): Promise<string> {
    if (!this.enabled) {
      this.frozenHasFiles = false;
      this.frozenMap = "";
      return "";
    }
    if (this.frozenMap !== undefined) {
      return this.frozenMap;
    }
    if (this.preparePromise !== undefined) {
      return this.preparePromise;
    }
    const timeoutSignal =
      this.prepareTimeoutMs > 0 ? AbortSignal.timeout(this.prepareTimeoutMs) : undefined;
    const effectiveSignal =
      signal && timeoutSignal
        ? AbortSignal.any([signal, timeoutSignal])
        : (signal ?? timeoutSignal);
    this.preparePromise = this.buildFrozenRepoMap(effectiveSignal)
      .then((rendered) => {
        this.frozenHasFiles = this.codeMap.getFileCount() > 0;
        this.frozenMap = rendered;
        return rendered;
      })
      .catch(() => {
        this.frozenHasFiles = false;
        this.frozenMap = "";
        return "";
      })
      .finally(() => {
        this.preparePromise = undefined;
      });
    return this.preparePromise;
  }

  private async buildFrozenRepoMap(signal?: AbortSignal): Promise<string> {
    await this.codeMap.sync(signal);
    const projectMemoryBlock = this.projectMemory.renderForPrompt({
      maxBytes: DEFAULT_PROJECT_MEMORY_MAX_BYTES,
    });
    if (this.codeMap.getFileCount() === 0) {
      return projectMemoryBlock;
    }
    this.memory.load();
    const wrapperBytes = utf8Bytes(REPO_MAP_OPEN) + utf8Bytes(REPO_MAP_CLOSE);
    const totalInnerBudget = Math.max(0, this.repoMapMaxBytes - wrapperBytes);
    if (totalInnerBudget === 0) return projectMemoryBlock;

    const recentLines = this.memory.renderRecentLines(
      MAX_RECENT_MEMORY_ENTRIES,
      Math.min(MAX_RECENT_MEMORY_BYTES, Math.floor(totalInnerBudget * 0.25)),
    );
    const recentBlock = recentLines.join("\n");
    const recentCost = recentBlock ? utf8Bytes(recentBlock) + 1 : 0;
    const mapBudget = Math.max(0, Math.min(2_600, totalInnerBudget - recentCost));
    const mapBody = await this.codeMap.renderRepoMap({ maxBytes: mapBudget });
    if (!mapBody) return projectMemoryBlock;

    const inner = recentBlock ? `${mapBody}\n${recentBlock}` : mapBody;
    const repoMapBlock = `${REPO_MAP_OPEN}${inner}${REPO_MAP_CLOSE}`;
    return projectMemoryBlock ? `${repoMapBlock}\n\n${projectMemoryBlock}` : repoMapBlock;
  }

  async renderTurn1StartingMap(
    prompt: string,
    paths?: readonly string[],
  ): Promise<string> {
    if (!this.enabled || this.turn1MapInjected || !this.hasFiles) return "";
    const trimmed = prompt.trim();
    if (!trimmed) return "";
    this.turn1MapInjected = true;
    const wrapperBytes = utf8Bytes(STARTING_MAP_OPEN) + utf8Bytes(STARTING_MAP_CLOSE);
    const innerBudget = Math.max(0, DEFAULT_TURN1_STARTING_MAP_MAX_BYTES - wrapperBytes);
    if (innerBudget === 0) return "";
    const scoped = await this.codeMap.renderScopedMap({
      brief: trimmed,
      paths,
      maxBytes: innerBudget,
      fallbackToRepoMap: false,
    });
    if (!scoped.trim()) return "";
    return `${STARTING_MAP_OPEN}${scoped}${STARTING_MAP_CLOSE}`;
  }

  async renderWorkerStartingMap(
    brief: string,
    paths?: readonly string[],
  ): Promise<string> {
    if (!this.enabled || !brief.trim()) return "";
    if (this.codeMap.getFileCount() === 0) {
      try {
        await this.codeMap.sync();
      } catch {
        return "";
      }
      if (this.codeMap.getFileCount() === 0) return "";
    }
    const wrapperBytes = utf8Bytes(STARTING_MAP_OPEN) + utf8Bytes(STARTING_MAP_CLOSE);
    const innerBudget = Math.max(0, Math.min(2_000, this.startingMapMaxBytes - wrapperBytes));
    if (innerBudget === 0) return "";

    const scoped = await this.codeMap.renderScopedMap({
      brief,
      paths,
      maxBytes: innerBudget,
    });
    if (!scoped.trim()) return "";
    return `${STARTING_MAP_OPEN}${scoped}${STARTING_MAP_CLOSE}`;
  }

  notePrompt(prompt: string): void {
    if (!this.enabled || this.firstPromptSummary !== undefined) return;
    const cleaned = sanitizeSummary(prompt);
    if (cleaned) this.firstPromptSummary = cleaned;
  }

  async onFileModified(relPath: string): Promise<void> {
    const normalized = toPosixRelPath(this.projectRoot, relPath);
    if (normalized) this.modifiedFiles.add(normalized);
    if (!this.enabled) return;
    try {
      await this.codeMap.invalidateFile(relPath);
    } catch {
      // Live invalidation is best-effort and must never fail an edit.
    }
  }

  recordSessionClose(summary?: string): void {
    if (!this.enabled || this.modifiedFiles.size === 0) return;
    const files = [...this.modifiedFiles];
    const finalSummary =
      summary?.trim() ||
      this.firstPromptSummary ||
      `Edited ${files.length} file${files.length === 1 ? "" : "s"}`;
    this.memory.record(finalSummary, files);
    this.modifiedFiles.clear();
  }

  close(): void {
    this.codeMap.close();
  }
}
