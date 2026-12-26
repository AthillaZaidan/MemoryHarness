import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  detectOutlineLanguage,
  extractFileOutline,
  type FileOutline,
  type FileSymbol,
  type OutlineLanguage,
  type SymbolKind,
} from "./file-outline.js";
import { resolveSessionDir } from "./session-store.js";

const execFileAsync = promisify(execFile);

export const CODE_MAP_FILENAME = "code-map.sqlite";
export const CODE_MAP_SCHEMA_VERSION = 1;
const MAX_INDEXABLE_BYTES = 1_048_576; // 1 MiB
const STAT_BATCH_SIZE = 32;
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const GIT_CO_CHANGE_COMMIT_LIMIT = 100;
const CO_CHANGE_MIN_FILES = 2;
const CO_CHANGE_MAX_FILES = 20;
const DEFAULT_QUERY_LIMIT = 10;
const DEFAULT_FORMAT_MAX_CHARS = 8_192;
const DEFAULT_REPO_MAP_MAX_BYTES = 2_600;
const DEFAULT_SCOPED_MAP_MAX_BYTES = 2_000;
const MAX_FTS_TERMS = 24;
const MAX_SYMBOLS_PER_QUERY_FILE = 12;
const MAX_CO_CHANGES_PER_FILE = 6;
const MAX_BRIEF_TERMS = 64;
const MAX_INDEXED_FILES = 3_000;
const MAX_WALK_DEPTH = 10;
const MAX_WALK_DIRS = 500;

const WALK_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  "target",
  ".venv",
  "venv",
  ".memoryharness",
  ".vibe-wise",
  "vendor",
  "__pycache__",
  "Pods",
  "DerivedData",
  "Library",
  "Applications",
  "Downloads",
  "Movies",
  "Music",
  "Pictures",
  "Desktop",
  "Volumes",
  "System",
]);

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function findNearestGitRoot(startDir: string): string | undefined {
  let current = path.resolve(startDir);
  for (;;) {
    if (existsSync(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export function isBroadNonProjectRoot(projectRoot: string): boolean {
  const canonical = safeRealpath(projectRoot);
  if (canonical === path.parse(canonical).root) return true;
  const blocked = new Set<string>([
    safeRealpath(homedir()),
    safeRealpath(tmpdir()),
    "/tmp",
    "/private/tmp",
    "/Users",
    "/home",
    "/var",
    "/private/var",
    "/etc",
    "/usr",
    "/opt",
  ]);
  return blocked.has(canonical);
}

const TS_JS_EXT_CANDIDATES = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
] as const;

const JS_TO_TS_EXT_MAP: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
  ".jsx": [".tsx", ".jsx", ".ts", ".js"],
  ".mjs": [".mts", ".mjs", ".ts", ".js"],
  ".cjs": [".cts", ".cjs", ".ts", ".js"],
};

const STOPWORDS = new Set(
  (
    "a about above across add added adding after again against all also always an and any are as at " +
    "be because been before being below between both but by can cannot could did do does doing done " +
    "down during each either else ensure existing file files find fix fixed fixing for from get give " +
    "given had has have having here how if in into is it its just keep keeping keeps like make making " +
    "many may might module modules more most must need needs never new next no not now of off on once " +
    "only onto or other our out over passing please return returned returns returning same should so " +
    "some still such support supported supporting task than that the their them then there these they " +
    "this those through to too under until up update updated updates upon us use used uses using very " +
    "via want was we were what when where which while who why will with without work works working " +
    "would yes yet you your"
  ).split(" "),
);

export type CodeMapBackend = "sqlite-fts5" | "memory";

export interface CodeMapIndexOptions {
  projectRoot: string;
  dbPath?: string;
  projectDir?: string;
  baseDir?: string;
  forceFallback?: boolean;
}

export interface CodeMapSyncResult {
  totalFiles: number;
  indexedFiles: number;
  updatedFiles: number;
  removedFiles: number;
  elapsedMs: number;
  backend: CodeMapBackend;
}

export interface CodeMapCoChange {
  path: string;
  count: number;
}

export interface CodeMapFileMatch {
  relPath: string;
  lang: OutlineLanguage;
  lines: number;
  score: number;
  matchScore: number;
  symbols: FileSymbol[];
  imports: string[];
  importers: string[];
  coChanges: CodeMapCoChange[];
}

export interface CodeMapQueryOptions {
  query?: string;
  path?: string;
  kind?: SymbolKind | string;
  limit?: number;
}

export interface CodeMapQueryResult {
  query?: string;
  path?: string;
  kind?: string;
  totalMatches: number;
  matches: CodeMapFileMatch[];
  backend: CodeMapBackend;
  matchMode: "and" | "or" | "filter" | "none";
}

export interface RenderRepoMapOptions {
  maxBytes?: number;
}

export interface RenderScopedMapOptions {
  brief: string;
  paths?: readonly string[];
  maxBytes?: number;
  fallbackToRepoMap?: boolean;
}

interface SqliteRunResult {
  lastInsertRowid?: number | bigint;
  changes?: number | bigint;
}

interface SqliteStatement {
  run(...params: Array<string | number | null>): SqliteRunResult | unknown;
  get(...params: Array<string | number | null>): Record<string, unknown> | undefined;
  all(...params: Array<string | number | null>): Array<Record<string, unknown>>;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

type DatabaseSyncCtor = new (path: string) => SqliteDatabase;

interface CachedFileEntry {
  relPath: string;
  mtimeMs: number;
  size: number;
  lines: number;
  lang: OutlineLanguage;
  imports: string[];
  reExports: string[];
  exportsCount: number;
  score: number;
}

interface IndexedSymbolRecord {
  id: number;
  relPath: string;
  symbol: FileSymbol;
  searchStems: Map<string, number>;
  searchTokenCount: number;
  lowerName: string;
  splitNameTokens: Set<string>;
}

interface FtsRowHit {
  symbolId: number;
  relPath: string;
  rank: number;
}

interface RankedFileCandidate {
  entry: CachedFileEntry;
  matchScore: number;
  matchedSymbols: Array<{ sym: FileSymbol; score: number }>;
  isDirect: boolean;
}

let cachedDatabaseSync: Promise<DatabaseSyncCtor | null> | undefined;

function loadDatabaseSync(): Promise<DatabaseSyncCtor | null> {
  if (cachedDatabaseSync === undefined) {
    cachedDatabaseSync = import("node:sqlite")
      .then((mod) => {
        const ctor = (mod as { DatabaseSync?: DatabaseSyncCtor }).DatabaseSync;
        return typeof ctor === "function" ? ctor : null;
      })
      .catch(() => null);
  }
  return cachedDatabaseSync;
}

export function resolveCodeMapProjectDir(
  projectRoot: string,
  baseDir: string = path.join(homedir(), ".memoryharness"),
): string {
  return path.dirname(resolveSessionDir(projectRoot, "_", baseDir));
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join("/").replace(/\\/g, "/");
}

function normalizeRelPath(input: string, projectRoot: string): string {
  const resolved = path.isAbsolute(input) ? input : path.resolve(projectRoot, input);
  const rel = path.relative(projectRoot, resolved);
  return toPosixPath(rel).replace(/^\.\//, "");
}

function shouldSkipRelPath(relPath: string): boolean {
  const parts = relPath.split("/");
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (WALK_SKIP_DIRS.has(parts[i]!)) {
      return true;
    }
  }
  return false;
}

function isTestFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return (
    lower.startsWith("tests/") ||
    lower.startsWith("test/") ||
    lower.includes("/tests/") ||
    lower.includes("/test/") ||
    lower.includes("/__tests__/") ||
    lower.endsWith(".test.ts") ||
    lower.endsWith(".test.tsx") ||
    lower.endsWith(".test.js") ||
    lower.endsWith(".test.jsx") ||
    lower.endsWith(".test.mjs") ||
    lower.endsWith(".spec.ts") ||
    lower.endsWith(".spec.tsx") ||
    lower.endsWith(".spec.js") ||
    lower.endsWith(".spec.jsx") ||
    lower.endsWith("_test.go") ||
    lower.endsWith("_test.py") ||
    /\/test_[^/]+\.py$/.test(lower) ||
    /^test_[^/]+\.py$/.test(lower)
  );
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function splitIdentifierWords(text: string): string[] {
  if (!text) return [];
  const expanded = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_\-./\\:@#]+/g, " ");
  const parts = expanded.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return parts;
}

function fallbackStem(word: string): string {
  if (word.length <= 3) return word;
  if (word.endsWith("ying") && word.length > 5) return `${word.slice(0, -4)}y`;
  if ((word.endsWith("ies") || word.endsWith("ied")) && word.length > 4) {
    return `${word.slice(0, -3)}y`;
  }
  if (word.endsWith("ing") && word.length > 5) return word.slice(0, -3);
  if (word.endsWith("ed") && word.length > 4) return word.slice(0, -2);
  if (word.endsWith("es") && word.length > 4) {
    return word.slice(0, -2);
  }
  if (word.endsWith("s") && !word.endsWith("ss") && word.length > 3) return word.slice(0, -1);
  if (word.endsWith("e") && word.length > 4) return word.slice(0, -1);
  return word;
}

function buildAugmentedFtsText(original: string): string {
  const split = splitIdentifierWords(original);
  if (split.length === 0) return original;
  const origLower = original.toLowerCase();
  const extras: string[] = [];
  const seen = new Set<string>();
  for (const w of split) {
    if (w.length < 2 || seen.has(w)) continue;
    seen.add(w);
    if (!origLower.includes(w) || origLower !== w) {
      extras.push(w);
    }
  }
  return extras.length > 0 ? `${original} ${extras.join(" ")}` : original;
}

function buildStemCounts(text: string): { counts: Map<string, number>; total: number } {
  const tokens = splitIdentifierWords(text);
  const counts = new Map<string, number>();
  for (const token of tokens) {
    const stem = fallbackStem(token);
    counts.set(stem, (counts.get(stem) ?? 0) + 1);
  }
  return { counts, total: tokens.length };
}

function tokenizeSearchQuery(
  query: string,
  filterStopwords = true,
  maxTerms = MAX_FTS_TERMS,
): string[] {
  const split = splitIdentifierWords(query);
  if (split.length === 0) return [];
  const filtered = filterStopwords
    ? split.filter((tok) => tok.length >= 2 && !STOPWORDS.has(tok))
    : split.filter((tok) => tok.length >= 1);
  const chosen = filtered.length > 0 ? filtered : split.filter((tok) => tok.length >= 1);
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const tok of chosen) {
    if (!seen.has(tok)) {
      seen.add(tok);
      unique.push(tok);
      if (unique.length >= maxTerms) break;
    }
  }
  return unique;
}

function extractRawIdentifiers(text: string): string[] {
  const matches = text.match(/\b[A-Za-z_][A-Za-z0-9_]{2,}(?:\.[A-Za-z_][A-Za-z0-9_]*)*/g) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of matches) {
    for (const part of m.split(".")) {
      if (part.length < 3) continue;
      // Treat as code identifier if it has mixedCase, underscore, or ALL_CAPS
      const isCodeIdent =
        /[a-z][A-Z]/.test(part) ||
        part.includes("_") ||
        (part.length >= 4 && /^[A-Z0-9_]+$/.test(part));
      if (!isCodeIdent) continue;
      const lower = part.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      out.push(part);
    }
  }
  return out;
}

function extractExplicitPaths(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const pathPattern =
    /(?:^|[\s"'`(\[{,;])((?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,6}|[A-Za-z0-9._-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|kt|cs|c|cc|cpp|h|hpp|md))\b/g;
  for (const m of text.matchAll(pathPattern)) {
    const raw = m[1]!.replace(/^\.\//, "");
    if (!seen.has(raw)) {
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}

function escapeFtsToken(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

function splitPairKey(key: string): [string, string] {
  const idx = key.indexOf("\0");
  return [key.slice(0, idx), key.slice(idx + 1)];
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function clipCharsSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  let end = maxChars;
  if (
    end > 0 &&
    end < text.length &&
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
    end -= 1;
  }
  return text.slice(0, end);
}

function formatSymbolLabel(sym: FileSymbol): string {
  return sym.parent ? `${sym.parent}.${sym.name}` : sym.name;
}

function isAbortError(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === "object" &&
    "name" in err &&
    (err as { name?: unknown }).name === "AbortError"
  );
}

function isNodeErrno(err: unknown, code: string): boolean {
  return (
    err !== null &&
    typeof err === "object" &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

function resolveRelativeImport(
  fromRelPath: string,
  specifier: string,
  lang: OutlineLanguage,
  knownFiles: ReadonlySet<string>,
): string | undefined {
  if (!specifier) return undefined;

  if (lang === "ts" || lang === "js") {
    if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
      return undefined;
    }
    const baseDir = path.posix.dirname(fromRelPath);
    const joined = path.posix.normalize(path.posix.join(baseDir, specifier));
    if (joined.startsWith("../") || joined === "..") return undefined;

    if (knownFiles.has(joined)) return joined;

    const ext = path.posix.extname(joined).toLowerCase();
    const mappedExts = JS_TO_TS_EXT_MAP[ext];
    if (mappedExts) {
      const stem = joined.slice(0, -ext.length);
      for (const candidateExt of mappedExts) {
        const candidate = `${stem}${candidateExt}`;
        if (knownFiles.has(candidate)) return candidate;
      }
      return undefined;
    }

    for (const candidateExt of TS_JS_EXT_CANDIDATES) {
      const candidate = `${joined}${candidateExt}`;
      if (knownFiles.has(candidate)) return candidate;
    }
    for (const indexExt of [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"]) {
      const candidate = `${joined}/index${indexExt}`;
      if (knownFiles.has(candidate)) return candidate;
    }
    return undefined;
  }

  if (lang === "python") {
    if (specifier.startsWith(".")) {
      let dots = 0;
      while (dots < specifier.length && specifier[dots] === ".") dots += 1;
      const rest = specifier.slice(dots);
      let dir = path.posix.dirname(fromRelPath);
      for (let i = 1; i < dots; i += 1) {
        const parent = path.posix.dirname(dir);
        if (parent === dir) return undefined;
        dir = parent;
      }
      const modPath = rest ? rest.split(".").join("/") : "";
      const base = modPath
        ? path.posix.normalize(path.posix.join(dir, modPath))
        : dir;
      if (base.startsWith("../") || base === "..") return undefined;
      for (const candidate of [`${base}.py`, `${base}/__init__.py`]) {
        if (knownFiles.has(candidate)) return candidate;
      }
      return undefined;
    }
    const modPath = specifier.split(".").join("/");
    for (const candidate of [
      `${modPath}.py`,
      `${modPath}/__init__.py`,
      `src/${modPath}.py`,
      `src/${modPath}/__init__.py`,
    ]) {
      if (knownFiles.has(candidate)) return candidate;
    }
  }

  return undefined;
}

function parseGitLogCoChanges(
  output: string,
): { coChanges: Map<string, number>; recency: Map<string, number> } {
  const coChanges = new Map<string, number>();
  const recency = new Map<string, number>();
  const blocks = output.split(/^---$/m);
  let commitIdx = 0;

  for (const rawBlock of blocks) {
    const files = Array.from(
      new Set(
        rawBlock
          .split(/\r?\n/)
          .map((line) => line.trim().replace(/\\/g, "/"))
          .filter((line) => line.length > 0 && !shouldSkipRelPath(line)),
      ),
    );
    if (files.length === 0) continue;

    const weight = 1 / (1 + commitIdx * 0.25);
    for (const f of files) {
      recency.set(f, Math.min(4, (recency.get(f) ?? 0) + weight));
    }

    if (files.length >= CO_CHANGE_MIN_FILES && files.length <= CO_CHANGE_MAX_FILES) {
      const sorted = files.slice().sort();
      for (let i = 0; i < sorted.length; i += 1) {
        const a = sorted[i]!;
        if (!detectOutlineLanguage(a)) continue;
        for (let j = i + 1; j < sorted.length; j += 1) {
          const b = sorted[j]!;
          if (!detectOutlineLanguage(b)) continue;
          const key = pairKey(a, b);
          coChanges.set(key, (coChanges.get(key) ?? 0) + 1);
        }
      }
    }

    commitIdx += 1;
  }

  return { coChanges, recency };
}

function fitLinesWithinBytes(lines: readonly string[], maxBytes: number): string {
  if (maxBytes <= 0 || lines.length === 0) return "";
  const kept: string[] = [];
  let usedBytes = 0;
  for (const line of lines) {
    const cost = kept.length === 0 ? utf8Bytes(line) : utf8Bytes(line) + 1;
    if (usedBytes + cost > maxBytes) {
      break;
    }
    kept.push(line);
    usedBytes += cost;
  }
  return kept.join("\n");
}

function safeChmod(targetPath: string, mode: number): void {
  try {
    chmodSync(targetPath, mode);
  } catch {
    // ignore filesystems that do not support chmod
  }
}

function removeDbFiles(dbPath: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try {
      rmSync(`${dbPath}${suffix}`, { force: true });
    } catch {
      // ignore cleanup failures
    }
  }
}

/**
 * Incremental polyglot CodeMapIndex backed by SQLite FTS5 (`node:sqlite` via dynamic import)
 * with import-graph centrality, git co-change mining, and a full-parity in-memory fallback.
 *
 * Always stores its database outside `projectRoot` (under `~/.memoryharness/projects/<hash>/`
 * unless explicitly overridden via `dbPath` / `projectDir`).
 */
export class CodeMapIndex {
  readonly projectRoot: string;
  readonly dbPath: string;
  private readonly forceFallback: boolean;

  private db: SqliteDatabase | null = null;
  private backend: CodeMapBackend = "memory";
  private initialized = false;
  private initPromise: Promise<CodeMapBackend> | undefined;
  private hasSynced = false;
  private nextMemorySymbolId = 1;

  private readonly files = new Map<string, CachedFileEntry>();
  private readonly symbolsByFile = new Map<string, IndexedSymbolRecord[]>();
  private readonly symbolsById = new Map<number, IndexedSymbolRecord>();
  private readonly importsByFile = new Map<string, string[]>();
  private readonly importersByFile = new Map<string, string[]>();
  private readonly coChanges = new Map<string, number>();
  private readonly recencyByFile = new Map<string, number>();
  private gitHead: string | undefined;

  constructor(options: CodeMapIndexOptions) {
    this.projectRoot = path.resolve(options.projectRoot);
    this.forceFallback = options.forceFallback === true;
    if (options.dbPath !== undefined) {
      this.dbPath = options.dbPath;
    } else if (options.projectDir !== undefined) {
      this.dbPath = path.join(options.projectDir, CODE_MAP_FILENAME);
    } else {
      const dir = resolveCodeMapProjectDir(this.projectRoot, options.baseDir);
      this.dbPath = path.join(dir, CODE_MAP_FILENAME);
    }
  }

  getBackend(): CodeMapBackend | "uninitialized" {
    return this.initialized ? this.backend : "uninitialized";
  }

  getFileCount(): number {
    return this.files.size;
  }

  private ensureInit(): Promise<CodeMapBackend> {
    if (this.initialized) {
      return Promise.resolve(this.backend);
    }
    if (this.initPromise !== undefined) {
      return this.initPromise;
    }
    this.initPromise = this.initialize().then((backend) => {
      this.backend = backend;
      this.initialized = true;
      return backend;
    });
    return this.initPromise;
  }

  private openAndEnsureSchema(DatabaseSync: DatabaseSyncCtor): SqliteDatabase {
    if (this.dbPath !== ":memory:") {
      const dir = path.dirname(this.dbPath);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      safeChmod(dir, 0o700);
    }

    const db = new DatabaseSync(this.dbPath);
    if (this.dbPath !== ":memory:") {
      safeChmod(this.dbPath, 0o600);
    }

    db.exec("PRAGMA busy_timeout = 5000;");

    // Probe existing schema version / integrity if tables already exist
    const existingTables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'virtual')")
        .all()
        .map((row) => String(row.name)),
    );

    const requiredTables = ["meta", "files", "symbols", "co_changes", "symbols_fts"];
    const hasAny = requiredTables.some((t) => existingTables.has(t));
    if (hasAny) {
      const hasAll = requiredTables.every((t) => existingTables.has(t));
      let schemaValid = false;
      if (hasAll) {
        try {
          const row = db
            .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
            .get();
          if (row && String(row.value) === String(CODE_MAP_SCHEMA_VERSION)) {
            // Quick probe of FTS5 & core tables to catch corruption early
            db.prepare("SELECT rel_path FROM files LIMIT 1").all();
            db.prepare("SELECT id FROM symbols LIMIT 1").all();
            db.prepare("SELECT file_a FROM co_changes LIMIT 1").all();
            db.prepare("SELECT rowid FROM symbols_fts LIMIT 1").all();
            schemaValid = true;
          }
        } catch {
          schemaValid = false;
        }
      }
      if (!schemaValid) {
        db.close();
        throw new Error("SCHEMA_MISMATCH");
      }
      return db;
    }

    db.exec(`
      CREATE TABLE meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE files (
        rel_path TEXT PRIMARY KEY,
        mtime_ms REAL NOT NULL,
        size INTEGER NOT NULL,
        lines INTEGER NOT NULL,
        lang TEXT NOT NULL,
        imports_json TEXT NOT NULL,
        reexports_json TEXT NOT NULL,
        exports_count INTEGER NOT NULL,
        score REAL NOT NULL
      );
      CREATE TABLE symbols (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rel_path TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        exported INTEGER NOT NULL,
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        signature TEXT NOT NULL,
        parent TEXT
      );
      CREATE INDEX idx_symbols_rel_path ON symbols(rel_path);
      CREATE TABLE co_changes (
        file_a TEXT NOT NULL,
        file_b TEXT NOT NULL,
        count INTEGER NOT NULL,
        PRIMARY KEY (file_a, file_b)
      );
      CREATE VIRTUAL TABLE symbols_fts USING fts5(
        rel_path,
        name,
        signature,
        kind,
        tokenize='porter unicode61'
      );
    `);

    const upsertMeta = db.prepare(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    upsertMeta.run("schema_version", String(CODE_MAP_SCHEMA_VERSION));
    upsertMeta.run("git_head", "");
    upsertMeta.run("updated_at", String(Date.now()));

    return db;
  }

  private async initialize(): Promise<CodeMapBackend> {
    if (this.forceFallback) {
      return "memory";
    }
    const DatabaseSync = await loadDatabaseSync();
    if (DatabaseSync === null) {
      return "memory";
    }

    let db: SqliteDatabase | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        db = this.openAndEnsureSchema(DatabaseSync);
        this.db = db;
        this.loadFromSqlite(db);
        return "sqlite-fts5";
      } catch {
        if (db !== null) {
          try {
            db.close();
          } catch {
            // ignore
          }
          db = null;
        }
        this.db = null;
        this.clearMemoryState();
        if (attempt === 0 && this.dbPath !== ":memory:") {
          removeDbFiles(this.dbPath);
          continue;
        }
        break;
      }
    }

    return "memory";
  }

  private clearMemoryState(): void {
    this.files.clear();
    this.symbolsByFile.clear();
    this.symbolsById.clear();
    this.importsByFile.clear();
    this.importersByFile.clear();
    this.coChanges.clear();
    this.recencyByFile.clear();
    this.gitHead = undefined;
    this.nextMemorySymbolId = 1;
  }

  private loadFromSqlite(db: SqliteDatabase): void {
    this.clearMemoryState();

    const metaRows = db.prepare("SELECT key, value FROM meta").all();
    for (const row of metaRows) {
      const key = String(row.key);
      const val = String(row.value);
      if (key === "git_head") {
        this.gitHead = val || undefined;
      } else if (key === "git_recency_json") {
        try {
          const parsed = JSON.parse(val) as Record<string, unknown>;
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === "number" && Number.isFinite(v)) {
              this.recencyByFile.set(k, v);
            }
          }
        } catch {
          // ignore malformed cached recency
        }
      }
    }

    const fileRows = db
      .prepare(
        "SELECT rel_path, mtime_ms, size, lines, lang, imports_json, reexports_json, exports_count, score FROM files",
      )
      .all();
    for (const row of fileRows) {
      const relPath = String(row.rel_path);
      const lang = String(row.lang) as OutlineLanguage;
      let imports: string[] = [];
      let reExports: string[] = [];
      try {
        imports = JSON.parse(String(row.imports_json)) as string[];
      } catch {
        imports = [];
      }
      try {
        reExports = JSON.parse(String(row.reexports_json)) as string[];
      } catch {
        reExports = [];
      }
      this.files.set(relPath, {
        relPath,
        mtimeMs: Number(row.mtime_ms),
        size: Number(row.size),
        lines: Number(row.lines),
        lang,
        imports: Array.isArray(imports) ? imports : [],
        reExports: Array.isArray(reExports) ? reExports : [],
        exportsCount: Number(row.exports_count),
        score: Number(row.score),
      });
    }

    const symRows = db
      .prepare(
        "SELECT id, rel_path, kind, name, exported, start_line, end_line, signature, parent FROM symbols ORDER BY id ASC",
      )
      .all();
    for (const row of symRows) {
      const id = Number(row.id);
      const relPath = String(row.rel_path);
      const sym: FileSymbol = {
        kind: String(row.kind) as SymbolKind,
        name: String(row.name),
        exported: Number(row.exported) !== 0,
        startLine: Number(row.start_line),
        endLine: Number(row.end_line),
        signature: String(row.signature),
        ...(row.parent !== null && row.parent !== undefined ? { parent: String(row.parent) } : {}),
      };
      const record = this.makeIndexedSymbol(id, relPath, sym);
      this.symbolsById.set(id, record);
      let list = this.symbolsByFile.get(relPath);
      if (!list) {
        list = [];
        this.symbolsByFile.set(relPath, list);
      }
      list.push(record);
    }

    const coRows = db.prepare("SELECT file_a, file_b, count FROM co_changes").all();
    for (const row of coRows) {
      const a = String(row.file_a);
      const b = String(row.file_b);
      const count = Number(row.count);
      if (count > 0) {
        this.coChanges.set(pairKey(a, b), count);
      }
    }

    this.rebuildGraphAndScores(false);
  }

  private makeIndexedSymbol(
    id: number,
    relPath: string,
    symbol: FileSymbol,
  ): IndexedSymbolRecord {
    const searchText = `${relPath} ${symbol.name} ${symbol.signature} ${symbol.kind}`;
    const { counts, total } = buildStemCounts(searchText);
    const splitNameTokens = new Set(splitIdentifierWords(symbol.name).map(fallbackStem));
    return {
      id,
      relPath,
      symbol,
      searchStems: counts,
      searchTokenCount: total,
      lowerName: symbol.name.toLowerCase(),
      splitNameTokens,
    };
  }

  private async listWorkspaceFiles(signal?: AbortSignal): Promise<string[]> {
    if (signal?.aborted) {
      throw Object.assign(new Error("Aborted"), { name: "AbortError" });
    }
    const hasOwnGit = existsSync(path.join(this.projectRoot, ".git"));
    if (!hasOwnGit && isBroadNonProjectRoot(this.projectRoot)) {
      return [];
    }
    if (hasOwnGit || findNearestGitRoot(this.projectRoot) !== undefined) {
      try {
        const { stdout } = await execFileAsync(
          "git",
          ["-c", "core.fsmonitor=false", "ls-files", "-coz", "--exclude-standard"],
          {
            cwd: this.projectRoot,
            timeout: GIT_TIMEOUT_MS,
            maxBuffer: GIT_MAX_BUFFER,
            signal,
          },
        );
        const candidates = stdout
          .split("\0")
          .map((p) => p.replace(/\\/g, "/").replace(/^\.\//, ""))
          .filter(
            (p) =>
              p.length > 0 &&
              !shouldSkipRelPath(p) &&
              detectOutlineLanguage(p) !== undefined,
          );
        const unique = Array.from(new Set(candidates)).sort();
        return unique.length > MAX_INDEXED_FILES ? unique.slice(0, MAX_INDEXED_FILES) : unique;
      } catch (err) {
        if (isAbortError(err)) throw err;
        // Fall through to bounded async directory walk
      }
    }

    const found: string[] = [];
    const queue: Array<{ dir: string; depth: number }> = [{ dir: this.projectRoot, depth: 0 }];
    let visitedDirs = 0;
    while (queue.length > 0 && visitedDirs < MAX_WALK_DIRS && found.length < MAX_INDEXED_FILES) {
      if (signal?.aborted) {
        throw Object.assign(new Error("Aborted"), { name: "AbortError" });
      }
      const { dir, depth } = queue.shift()!;
      visitedDirs += 1;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (depth >= MAX_WALK_DEPTH) continue;
          if (entry.name.startsWith(".") || WALK_SKIP_DIRS.has(entry.name)) continue;
          queue.push({ dir: fullPath, depth: depth + 1 });
        } else if (entry.isFile()) {
          const relPath = toPosixPath(path.relative(this.projectRoot, fullPath));
          if (!shouldSkipRelPath(relPath) && detectOutlineLanguage(relPath) !== undefined) {
            found.push(relPath);
            if (found.length >= MAX_INDEXED_FILES) break;
          }
        }
      }
    }
    return found.sort();
  }

  private async readGitHead(signal?: AbortSignal): Promise<string | undefined> {
    if (findNearestGitRoot(this.projectRoot) === undefined) {
      return undefined;
    }
    try {
      const { stdout } = await execFileAsync(
        "git",
        ["-c", "core.fsmonitor=false", "rev-parse", "--verify", "HEAD"],
        {
          cwd: this.projectRoot,
          timeout: GIT_TIMEOUT_MS,
          signal,
        },
      );
      const sha = stdout.trim();
      return sha.length > 0 ? sha : undefined;
    } catch (err) {
      if (isAbortError(err)) throw err;
      return undefined;
    }
  }

  private async syncGitCoChanges(signal?: AbortSignal): Promise<boolean> {
    const head = await this.readGitHead(signal);
    if (head === undefined) {
      return false;
    }
    if (head === this.gitHead) {
      return false;
    }

    let stdout = "";
    try {
      const res = await execFileAsync(
        "git",
        [
          "-c",
          "core.fsmonitor=false",
          "log",
          "-n",
          String(GIT_CO_CHANGE_COMMIT_LIMIT),
          "--name-only",
          "--pretty=format:---",
        ],
        {
          cwd: this.projectRoot,
          timeout: GIT_TIMEOUT_MS,
          maxBuffer: GIT_MAX_BUFFER,
          signal,
        },
      );
      stdout = res.stdout;
    } catch (err) {
      if (isAbortError(err)) throw err;
      return false;
    }

    const { coChanges, recency } = parseGitLogCoChanges(stdout);
    this.coChanges.clear();
    for (const [k, v] of coChanges) this.coChanges.set(k, v);
    this.recencyByFile.clear();
    for (const [k, v] of recency) this.recencyByFile.set(k, v);
    this.gitHead = head;

    if (this.db !== null) {
      const db = this.db;
      const insertCo = db.prepare(
        "INSERT INTO co_changes (file_a, file_b, count) VALUES (?, ?, ?)",
      );
      const upsertMeta = db.prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      );
      db.exec("BEGIN");
      try {
        db.exec("DELETE FROM co_changes");
        for (const [key, count] of coChanges) {
          const [a, b] = splitPairKey(key);
          insertCo.run(a, b, count);
        }
        upsertMeta.run("git_head", head);
        upsertMeta.run("git_recency_json", JSON.stringify(Object.fromEntries(recency)));
        upsertMeta.run("updated_at", String(Date.now()));
        db.exec("COMMIT");
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore
        }
        throw err;
      }
    }

    return true;
  }

  private removeFileRecords(relPath: string, db: SqliteDatabase | null): void {
    const existingSyms = this.symbolsByFile.get(relPath);
    if (existingSyms) {
      for (const s of existingSyms) {
        this.symbolsById.delete(s.id);
      }
      this.symbolsByFile.delete(relPath);
    }
    this.files.delete(relPath);

    if (db !== null) {
      db.prepare("DELETE FROM symbols_fts WHERE rowid IN (SELECT id FROM symbols WHERE rel_path = ?)").run(relPath);
      db.prepare("DELETE FROM symbols WHERE rel_path = ?").run(relPath);
      db.prepare("DELETE FROM files WHERE rel_path = ?").run(relPath);
    }
  }

  private upsertFileRecords(
    relPath: string,
    mtimeMs: number,
    size: number,
    outline: FileOutline,
    db: SqliteDatabase | null,
  ): void {
    // Remove previous symbols for this file first
    const oldSyms = this.symbolsByFile.get(relPath);
    if (oldSyms) {
      for (const s of oldSyms) {
        this.symbolsById.delete(s.id);
      }
    }

    const exportsCount = outline.symbols.filter((s) => s.exported).length;
    const entry: CachedFileEntry = {
      relPath,
      mtimeMs,
      size,
      lines: outline.totalLines,
      lang: outline.lang,
      imports: outline.imports,
      reExports: outline.reExports,
      exportsCount,
      score: 0,
    };

    const indexedSyms: IndexedSymbolRecord[] = [];
    if (db !== null) {
      db.prepare(
        "DELETE FROM symbols_fts WHERE rowid IN (SELECT id FROM symbols WHERE rel_path = ?)",
      ).run(relPath);
      db.prepare("DELETE FROM symbols WHERE rel_path = ?").run(relPath);
      db.prepare(
        `INSERT INTO files (rel_path, mtime_ms, size, lines, lang, imports_json, reexports_json, exports_count, score)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(rel_path) DO UPDATE SET
           mtime_ms = excluded.mtime_ms,
           size = excluded.size,
           lines = excluded.lines,
           lang = excluded.lang,
           imports_json = excluded.imports_json,
           reexports_json = excluded.reexports_json,
           exports_count = excluded.exports_count`,
      ).run(
        relPath,
        mtimeMs,
        size,
        outline.totalLines,
        outline.lang,
        JSON.stringify(outline.imports),
        JSON.stringify(outline.reExports),
        exportsCount,
        0,
      );

      const insertSym = db.prepare(
        "INSERT INTO symbols (rel_path, kind, name, exported, start_line, end_line, signature, parent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      );
      const insertFts = db.prepare(
        "INSERT INTO symbols_fts (rowid, rel_path, name, signature, kind) VALUES (?, ?, ?, ?, ?)",
      );

      const ftsRelPath = buildAugmentedFtsText(relPath);
      for (const sym of outline.symbols) {
        const res = insertSym.run(
          relPath,
          sym.kind,
          sym.name,
          sym.exported ? 1 : 0,
          sym.startLine,
          sym.endLine,
          sym.signature,
          sym.parent ?? null,
        ) as SqliteRunResult;
        const id = Number(res.lastInsertRowid);
        insertFts.run(
          id,
          ftsRelPath,
          buildAugmentedFtsText(sym.name),
          buildAugmentedFtsText(sym.signature),
          sym.kind,
        );
        const rec = this.makeIndexedSymbol(id, relPath, sym);
        indexedSyms.push(rec);
        this.symbolsById.set(id, rec);
      }
    } else {
      for (const sym of outline.symbols) {
        const id = this.nextMemorySymbolId++;
        const rec = this.makeIndexedSymbol(id, relPath, sym);
        indexedSyms.push(rec);
        this.symbolsById.set(id, rec);
      }
    }

    this.files.set(relPath, entry);
    this.symbolsByFile.set(relPath, indexedSyms);
  }

  private rebuildGraphAndScores(persistChangedScores: boolean): void {
    this.importsByFile.clear();
    this.importersByFile.clear();

    const knownFiles = new Set(this.files.keys());
    const importerSets = new Map<string, Set<string>>();

    for (const [relPath, entry] of this.files) {
      const targets = new Set<string>();
      for (const spec of [...entry.imports, ...entry.reExports]) {
        const resolved = resolveRelativeImport(relPath, spec, entry.lang, knownFiles);
        if (resolved && resolved !== relPath) {
          targets.add(resolved);
        }
      }
      const sortedTargets = Array.from(targets).sort();
      this.importsByFile.set(relPath, sortedTargets);
      for (const target of sortedTargets) {
        let rev = importerSets.get(target);
        if (!rev) {
          rev = new Set();
          importerSets.set(target, rev);
        }
        rev.add(relPath);
      }
    }

    for (const [target, rev] of importerSets) {
      this.importersByFile.set(target, Array.from(rev).sort());
    }

    // Compute co-change degree only over live indexed files
    const coChangeWeight = new Map<string, number>();
    for (const [key, count] of this.coChanges) {
      const [a, b] = splitPairKey(key);
      if (!knownFiles.has(a) || !knownFiles.has(b)) continue;
      coChangeWeight.set(a, (coChangeWeight.get(a) ?? 0) + count);
      coChangeWeight.set(b, (coChangeWeight.get(b) ?? 0) + count);
    }

    const scoreUpdates: Array<[string, number]> = [];
    for (const [relPath, entry] of this.files) {
      const inDegree = this.importersByFile.get(relPath)?.length ?? 0;
      const recency = this.recencyByFile.get(relPath) ?? 0;
      const coDeg = coChangeWeight.get(relPath) ?? 0;

      let rawScore =
        Math.log1p(inDegree) * 3.0 +
        inDegree * 0.5 +
        Math.log1p(entry.exportsCount) * 1.2 +
        recency * 1.5 +
        Math.log1p(coDeg) * 1.0;

      if (isTestFile(relPath)) {
        rawScore *= 0.35;
      } else if (entry.lang === "markdown") {
        rawScore *= 0.4;
      }

      const rounded = Math.round(rawScore * 1000) / 1000;
      if (Math.abs(entry.score - rounded) > 1e-6) {
        entry.score = rounded;
        scoreUpdates.push([relPath, rounded]);
      }
    }

    if (persistChangedScores && this.db !== null && scoreUpdates.length > 0) {
      const db = this.db;
      const stmt = db.prepare("UPDATE files SET score = ? WHERE rel_path = ?");
      db.exec("BEGIN");
      try {
        for (const [relPath, score] of scoreUpdates) {
          stmt.run(score, relPath);
        }
        db.exec("COMMIT");
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore
        }
        throw err;
      }
    }
  }

  private getCoChangesForFile(relPath: string, limit = MAX_CO_CHANGES_PER_FILE): CodeMapCoChange[] {
    const results: CodeMapCoChange[] = [];
    for (const [key, count] of this.coChanges) {
      const [a, b] = splitPairKey(key);
      if (a === relPath && this.files.has(b)) {
        results.push({ path: b, count });
      } else if (b === relPath && this.files.has(a)) {
        results.push({ path: a, count });
      }
    }
    results.sort((x, y) => {
      if (y.count !== x.count) return y.count - x.count;
      return x.path < y.path ? -1 : 1;
    });
    return results.slice(0, limit);
  }

  private buildFileMatch(
    entry: CachedFileEntry,
    matchScore: number,
    symbols: FileSymbol[],
  ): CodeMapFileMatch {
    return {
      relPath: entry.relPath,
      lang: entry.lang,
      lines: entry.lines,
      score: entry.score,
      matchScore: Math.round(matchScore * 1000) / 1000,
      symbols,
      imports: (this.importsByFile.get(entry.relPath) ?? []).slice(),
      importers: (this.importersByFile.get(entry.relPath) ?? []).slice(),
      coChanges: this.getCoChangesForFile(entry.relPath),
    };
  }

  async sync(signal?: AbortSignal): Promise<CodeMapSyncResult> {
    const startMs = performance.now();
    const backend = await this.ensureInit();
    const workspaceFiles = await this.listWorkspaceFiles(signal);
    const livePaths = new Set<string>();
    const toParse: Array<{ relPath: string; mtimeMs: number; size: number }> = [];

    for (let i = 0; i < workspaceFiles.length; i += STAT_BATCH_SIZE) {
      if (signal?.aborted) {
        throw Object.assign(new Error("Aborted"), { name: "AbortError" });
      }
      const batch = workspaceFiles.slice(i, i + STAT_BATCH_SIZE);
      const results = await Promise.all(
        batch.map(async (relPath) => {
          const absPath = path.join(this.projectRoot, relPath);
          try {
            const st = await lstat(absPath);
            if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_INDEXABLE_BYTES) {
              return null;
            }
            return { relPath, mtimeMs: st.mtimeMs, size: st.size };
          } catch {
            return null;
          }
        }),
      );
      for (const item of results) {
        if (!item) continue;
        livePaths.add(item.relPath);
        const existing = this.files.get(item.relPath);
        if (
          existing === undefined ||
          existing.mtimeMs !== item.mtimeMs ||
          existing.size !== item.size
        ) {
          toParse.push(item);
        }
      }
    }

    const removedPaths: string[] = [];
    for (const existingPath of this.files.keys()) {
      if (!livePaths.has(existingPath)) {
        removedPaths.push(existingPath);
      }
    }

    // Parse modified/added files in parallel
    const parsed: Array<{
      relPath: string;
      mtimeMs: number;
      size: number;
      outline: FileOutline;
    }> = [];
    for (let i = 0; i < toParse.length; i += STAT_BATCH_SIZE) {
      if (signal?.aborted) {
        throw Object.assign(new Error("Aborted"), { name: "AbortError" });
      }
      const batch = toParse.slice(i, i + STAT_BATCH_SIZE);
      const batchParsed = await Promise.all(
        batch.map(async (item) => {
          try {
            const content = await readFile(path.join(this.projectRoot, item.relPath), "utf8");
            const outline = extractFileOutline(item.relPath, content);
            if (!outline) return null;
            return { ...item, outline };
          } catch {
            return null;
          }
        }),
      );
      for (const entry of batchParsed) {
        if (entry) parsed.push(entry);
      }
    }

    let updatedFiles = 0;
    let removedFiles = 0;

    if (removedPaths.length > 0 || parsed.length > 0) {
      const db = this.db;
      if (db !== null) db.exec("BEGIN");
      try {
        for (const relPath of removedPaths) {
          this.removeFileRecords(relPath, db);
          removedFiles += 1;
        }
        for (const item of parsed) {
          this.upsertFileRecords(item.relPath, item.mtimeMs, item.size, item.outline, db);
          updatedFiles += 1;
        }
        if (db !== null) {
          db.prepare(
            "INSERT INTO meta (key, value) VALUES ('updated_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
          ).run(String(Date.now()));
          db.exec("COMMIT");
        }
      } catch (err) {
        if (db !== null) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // ignore
          }
        }
        throw err;
      }
    }

    const gitChanged = await this.syncGitCoChanges(signal);
    if (updatedFiles > 0 || removedFiles > 0 || gitChanged || !this.hasSynced) {
      this.rebuildGraphAndScores(updatedFiles > 0 || removedFiles > 0 || gitChanged);
    }

    this.hasSynced = true;
    return {
      totalFiles: workspaceFiles.length,
      indexedFiles: this.files.size,
      updatedFiles,
      removedFiles,
      elapsedMs: Math.round((performance.now() - startMs) * 100) / 100,
      backend,
    };
  }

  async invalidateFile(relOrAbsPath: string): Promise<void> {
    await this.ensureInit();
    const relPath = normalizeRelPath(relOrAbsPath, this.projectRoot);
    if (!relPath || relPath.startsWith("../") || shouldSkipRelPath(relPath)) {
      return;
    }

    const absPath = path.join(this.projectRoot, relPath);
    const db = this.db;

    let st;
    try {
      st = await lstat(absPath);
    } catch (err) {
      if (isNodeErrno(err, "ENOENT") || isNodeErrno(err, "ENOTDIR")) {
        if (this.files.has(relPath)) {
          if (db !== null) db.exec("BEGIN");
          try {
            this.removeFileRecords(relPath, db);
            if (db !== null) db.exec("COMMIT");
          } catch (e) {
            if (db !== null) {
              try {
                db.exec("ROLLBACK");
              } catch {
                // ignore
              }
            }
            throw e;
          }
          this.rebuildGraphAndScores(true);
        }
        return;
      }
      throw err;
    }

    const lang = detectOutlineLanguage(relPath);
    if (!lang || !st.isFile() || st.isSymbolicLink() || st.size > MAX_INDEXABLE_BYTES) {
      if (this.files.has(relPath)) {
        if (db !== null) db.exec("BEGIN");
        try {
          this.removeFileRecords(relPath, db);
          if (db !== null) db.exec("COMMIT");
        } catch (e) {
          if (db !== null) {
            try {
              db.exec("ROLLBACK");
            } catch {
              // ignore
            }
          }
          throw e;
        }
        this.rebuildGraphAndScores(true);
      }
      return;
    }

    const content = await readFile(absPath, "utf8");
    const outline = extractFileOutline(relPath, content);
    if (!outline) return;

    if (db !== null) db.exec("BEGIN");
    try {
      this.upsertFileRecords(relPath, st.mtimeMs, st.size, outline, db);
      if (db !== null) {
        db.prepare(
          "INSERT INTO meta (key, value) VALUES ('updated_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        ).run(String(Date.now()));
        db.exec("COMMIT");
      }
    } catch (err) {
      if (db !== null) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore
        }
      }
      throw err;
    }

    this.rebuildGraphAndScores(true);
  }

  private runFtsSearch(
    terms: readonly string[],
    matchMode: "and" | "or",
    kindFilter?: string,
    limit = 200,
  ): FtsRowHit[] {
    if (this.db === null || terms.length === 0) return [];
    const op = matchMode === "and" ? " AND " : " OR ";
    const expr = terms.map(escapeFtsToken).join(op);
    const conditions = ["symbols_fts MATCH ?"];
    const params: Array<string | number> = [expr];
    if (kindFilter) {
      conditions.push("symbols_fts.kind = ?");
      params.push(kindFilter);
    }
    params.push(limit);

    try {
      const rows = this.db
        .prepare(
          `SELECT rowid AS symbol_id, rel_path, bm25(symbols_fts) AS rank
           FROM symbols_fts
           WHERE ${conditions.join(" AND ")}
           ORDER BY rank ASC
           LIMIT ?`,
        )
        .all(...params);
      return rows.map((row) => ({
        symbolId: Number(row.symbol_id),
        relPath: String(row.rel_path),
        rank: typeof row.rank === "number" && Number.isFinite(row.rank) ? row.rank : 0,
      }));
    } catch {
      return [];
    }
  }

  private runMemorySearch(
    terms: readonly string[],
    matchMode: "and" | "or",
    kindFilter?: string,
    limit = 200,
  ): FtsRowHit[] {
    if (terms.length === 0) return [];
    const queryStems = Array.from(new Set(terms.map(fallbackStem)));
    const hits: FtsRowHit[] = [];

    for (const rec of this.symbolsById.values()) {
      if (kindFilter && rec.symbol.kind !== kindFilter) continue;
      let matched = 0;
      let tfSum = 0;
      for (const stem of queryStems) {
        const freq = rec.searchStems.get(stem) ?? 0;
        if (freq > 0) {
          matched += 1;
          tfSum += freq;
        }
      }
      if (matchMode === "and" ? matched < queryStems.length : matched === 0) {
        continue;
      }
      const coverage = matched / queryStems.length;
      const density = tfSum / Math.max(1, Math.sqrt(rec.searchTokenCount));
      // Negative rank mirrors SQLite bm25() convention (more negative = better)
      hits.push({
        symbolId: rec.id,
        relPath: rec.relPath,
        rank: -(coverage * 10 + density),
      });
    }

    hits.sort((a, b) => a.rank - b.rank);
    return hits.slice(0, limit);
  }

  private searchSymbols(
    terms: readonly string[],
    kindFilter?: string,
    limit = 200,
  ): { hits: FtsRowHit[]; matchMode: "and" | "or" | "none" } {
    if (terms.length === 0) {
      return { hits: [], matchMode: "none" };
    }
    const runner = (mode: "and" | "or") =>
      this.backend === "sqlite-fts5" && this.db !== null
        ? this.runFtsSearch(terms, mode, kindFilter, limit)
        : this.runMemorySearch(terms, mode, kindFilter, limit);

    const andHits = runner("and");
    if (andHits.length > 0) {
      return { hits: andHits, matchMode: "and" };
    }
    if (terms.length > 1) {
      const orHits = runner("or");
      return { hits: orHits, matchMode: orHits.length > 0 ? "or" : "none" };
    }
    return { hits: [], matchMode: "none" };
  }

  private matchesPathFilter(relPath: string, pathFilter: string): boolean {
    const normalizedFilter = toPosixPath(pathFilter).replace(/^\.\//, "").toLowerCase();
    const lowerPath = relPath.toLowerCase();
    return lowerPath.startsWith(normalizedFilter) || lowerPath.includes(normalizedFilter);
  }

  async query(options: CodeMapQueryOptions = {}): Promise<CodeMapQueryResult> {
    await this.sync();
    const limit = Math.max(1, Math.floor(options.limit ?? DEFAULT_QUERY_LIMIT));
    const queryStr = options.query?.trim();
    const pathFilter = options.path?.trim();
    const kindFilter = options.kind?.trim().toLowerCase() || undefined;

    if (this.files.size === 0) {
      return {
        query: queryStr,
        path: pathFilter,
        kind: kindFilter,
        totalMatches: 0,
        matches: [],
        backend: this.backend,
        matchMode: "none",
      };
    }

    if (!queryStr) {
      const filtered: CodeMapFileMatch[] = [];
      for (const entry of this.files.values()) {
        if (pathFilter && !this.matchesPathFilter(entry.relPath, pathFilter)) {
          continue;
        }
        const recs = this.symbolsByFile.get(entry.relPath) ?? [];
        const syms = recs
          .map((r) => r.symbol)
          .filter((s) => !kindFilter || s.kind === kindFilter);
        if (kindFilter && syms.length === 0) {
          continue;
        }
        const ordered = syms
          .slice()
          .sort((a, b) => {
            if (a.exported !== b.exported) return a.exported ? -1 : 1;
            return a.startLine - b.startLine;
          })
          .slice(0, MAX_SYMBOLS_PER_QUERY_FILE);
        filtered.push(this.buildFileMatch(entry, entry.score, ordered));
      }
      filtered.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.relPath < b.relPath ? -1 : 1;
      });
      return {
        query: queryStr,
        path: pathFilter,
        kind: kindFilter,
        totalMatches: filtered.length,
        matches: filtered.slice(0, limit),
        backend: this.backend,
        matchMode: filtered.length > 0 ? "filter" : "none",
      };
    }

    const terms = tokenizeSearchQuery(queryStr, true);
    const { hits, matchMode } = this.searchSymbols(terms, kindFilter, 250);
    const queryLower = queryStr.toLowerCase();
    const rawIdents = new Set(
      (queryStr.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []).map((s) => s.toLowerCase()),
    );
    const termStems = new Set(terms.map(fallbackStem));

    const byFile = new Map<
      string,
      { entry: CachedFileEntry; score: number; symScores: Map<number, { sym: FileSymbol; score: number }> }
    >();

    const ensureBucket = (entry: CachedFileEntry) => {
      let bucket = byFile.get(entry.relPath);
      if (!bucket) {
        bucket = { entry, score: 0, symScores: new Map() };
        byFile.set(entry.relPath, bucket);
      }
      return bucket;
    };

    for (const hit of hits) {
      const rec = this.symbolsById.get(hit.symbolId);
      if (!rec) continue;
      if (pathFilter && !this.matchesPathFilter(rec.relPath, pathFilter)) continue;
      const entry = this.files.get(rec.relPath);
      if (!entry) continue;

      const bm25Score = hit.rank < 0 ? -hit.rank : 1 / (1 + hit.rank);
      let symBoost = 0;
      if (rec.lowerName === queryLower || rawIdents.has(rec.lowerName)) {
        symBoost += 20;
      } else if (rec.lowerName.includes(queryLower.replace(/\s+/g, ""))) {
        symBoost += 10;
      }
      let nameStemHits = 0;
      for (const st of termStems) {
        if (rec.splitNameTokens.has(st)) nameStemHits += 1;
      }
      if (termStems.size > 0 && nameStemHits > 0) {
        symBoost += (nameStemHits / termStems.size) * 6;
      }
      if (rec.symbol.exported) symBoost += 0.5;

      const totalSymScore = bm25Score + symBoost;
      const bucket = ensureBucket(entry);
      const prev = bucket.symScores.get(rec.id);
      if (!prev || totalSymScore > prev.score) {
        bucket.symScores.set(rec.id, { sym: rec.symbol, score: totalSymScore });
      }
    }

    // Also include direct path-token matches even if a file's symbol text missed
    if (terms.length > 0) {
      for (const entry of this.files.values()) {
        if (pathFilter && !this.matchesPathFilter(entry.relPath, pathFilter)) continue;
        const pathStems = new Set(splitIdentifierWords(entry.relPath).map(fallbackStem));
        let pathHits = 0;
        for (const st of termStems) {
          if (pathStems.has(st)) pathHits += 1;
        }
        if (pathHits === 0) continue;
        const bucket = byFile.get(entry.relPath);
        if (bucket) {
          bucket.score += (pathHits / termStems.size) * 4;
        } else if (matchMode !== "and" || pathHits === termStems.size) {
          const recs = this.symbolsByFile.get(entry.relPath) ?? [];
          const matched = recs.filter((r) => !kindFilter || r.symbol.kind === kindFilter);
          if (kindFilter && matched.length === 0) continue;
          const created = ensureBucket(entry);
          created.score += (pathHits / termStems.size) * 4;
          for (const rec of matched.slice(0, MAX_SYMBOLS_PER_QUERY_FILE)) {
            created.symScores.set(rec.id, { sym: rec.symbol, score: rec.symbol.exported ? 1 : 0.5 });
          }
        }
      }
    }

    const ranked: CodeMapFileMatch[] = [];
    for (const bucket of byFile.values()) {
      const symEntries = Array.from(bucket.symScores.values()).sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.sym.startLine - b.sym.startLine;
      });
      const topSymScore = symEntries[0]?.score ?? 0;
      const secondarySum = symEntries.slice(1, 4).reduce((acc, s) => acc + s.score * 0.15, 0);
      const testPenalty = isTestFile(bucket.entry.relPath) ? 0.65 : 1;
      const matchScore = (topSymScore + secondarySum + bucket.score + Math.log1p(bucket.entry.score) * 0.4) * testPenalty;
      const symbols = symEntries.slice(0, MAX_SYMBOLS_PER_QUERY_FILE).map((s) => s.sym);
      ranked.push(this.buildFileMatch(bucket.entry, matchScore, symbols));
    }

    ranked.sort((a, b) => {
      if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
      if (b.score !== a.score) return b.score - a.score;
      return a.relPath < b.relPath ? -1 : 1;
    });

    const resolvedMode =
      ranked.length === 0 ? "none" : matchMode === "none" ? "or" : matchMode;

    return {
      query: queryStr,
      path: pathFilter,
      kind: kindFilter,
      totalMatches: ranked.length,
      matches: ranked.slice(0, limit),
      backend: this.backend,
      matchMode: resolvedMode,
    };
  }

  async renderRepoMap(options: RenderRepoMapOptions = {}): Promise<string> {
    await this.sync();
    if (this.files.size === 0) {
      return "";
    }
    const maxBytes = Math.max(0, Math.floor(options.maxBytes ?? DEFAULT_REPO_MAP_MAX_BYTES));
    if (maxBytes === 0) {
      return "";
    }

    const entries = Array.from(this.files.values()).sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.relPath < b.relPath ? -1 : 1;
    });

    // Compute top co-change clusters up front so we can reserve budget for them
    const clusterPairs = Array.from(this.coChanges.entries())
      .map(([key, count]) => {
        const [a, b] = splitPairKey(key);
        return { a, b, count };
      })
      .filter((p) => this.files.has(p.a) && this.files.has(p.b))
      .sort((x, y) => {
        if (y.count !== x.count) return y.count - x.count;
        if (x.a !== y.a) return x.a < y.a ? -1 : 1;
        return x.b < y.b ? -1 : 1;
      })
      .slice(0, 4);

    const clusterLines: string[] =
      clusterPairs.length > 0
        ? [
            "Co-changes:",
            ...clusterPairs.map((p) => `  ${p.a} <-> ${p.b} (${p.count})`),
          ]
        : [];
    const reservedForClusters =
      clusterLines.length > 0 && maxBytes >= 700
        ? Math.min(Math.floor(maxBytes * 0.2), utf8Bytes(clusterLines.join("\n")) + 1)
        : 0;
    const filesBudget = maxBytes - reservedForClusters;

    const lines: string[] = [
      `Repository map (${this.files.size} indexed source files):`,
    ];

    const repoSymbolPriority = (kind: SymbolKind): number => {
      switch (kind) {
        case "class":
        case "struct":
        case "trait":
        case "function":
        case "method":
          return 0;
        case "const":
        case "enum":
          return 1;
        default:
          return 2;
      }
    };

    for (const entry of entries) {
      const allSyms = (this.symbolsByFile.get(entry.relPath) ?? [])
        .map((r) => r.symbol)
        .filter((s) => s.name !== "constructor");
      const exported = allSyms.filter((s) => s.exported || entry.lang === "markdown");
      const pool = exported.length > 0 ? exported : allSyms;
      const maxSyms = entry.lines > 300 ? 6 : 5;
      const chosen = [...pool]
        .sort((a, b) => {
          const pa = repoSymbolPriority(a.kind);
          const pb = repoSymbolPriority(b.kind);
          if (pa !== pb) return pa - pb;
          return a.startLine - b.startLine;
        })
        .slice(0, maxSyms)
        .sort((a, b) => a.startLine - b.startLine)
        .map((s) => `${formatSymbolLabel(s)}@L${s.startLine}-${s.endLine}`);
      const symText = chosen.length > 0 ? ` — ${chosen.join(", ")}` : "";
      const candidate = `- ${entry.relPath} (${entry.lines}L)${symText}`;
      const testOutput = fitLinesWithinBytes([...lines, candidate], filesBudget);
      if (testOutput.split("\n").length > lines.length) {
        lines.push(candidate);
      } else {
        // Try compact form without symbols
        const compact = `- ${entry.relPath} (${entry.lines}L)`;
        const compactOutput = fitLinesWithinBytes([...lines, compact], filesBudget);
        if (compactOutput.split("\n").length > lines.length) {
          lines.push(compact);
        } else {
          break;
        }
      }
    }

    if (clusterLines.length > 0) {
      const header = clusterLines[0]!;
      const firstPair = clusterLines[1]!;
      if (utf8Bytes([...lines, header, firstPair].join("\n")) <= maxBytes) {
        lines.push(header);
        for (const pairLine of clusterLines.slice(1)) {
          if (utf8Bytes([...lines, pairLine].join("\n")) <= maxBytes) {
            lines.push(pairLine);
          } else {
            break;
          }
        }
      }
    }

    return fitLinesWithinBytes(lines, maxBytes);
  }

  async renderScopedMap(options: RenderScopedMapOptions): Promise<string> {
    await this.sync();
    if (this.files.size === 0) {
      return "";
    }
    const maxBytes = Math.max(0, Math.floor(options.maxBytes ?? DEFAULT_SCOPED_MAP_MAX_BYTES));
    if (maxBytes === 0) {
      return "";
    }

    const brief = options.brief ?? "";
    const explicitPaths = new Set<string>();
    const rawPaths = [...(options.paths ?? []), ...extractExplicitPaths(brief)];

    for (const raw of rawPaths) {
      const normalized = toPosixPath(raw).replace(/^\.\//, "");
      if (this.files.has(normalized)) {
        explicitPaths.add(normalized);
        continue;
      }
      const lower = normalized.toLowerCase();
      for (const relPath of this.files.keys()) {
        const lowerRel = relPath.toLowerCase();
        if (lowerRel === lower || lowerRel.endsWith(`/${lower}`)) {
          explicitPaths.add(relPath);
        }
      }
    }

    const explicitIdents = extractRawIdentifiers(brief);
    const briefTerms = tokenizeSearchQuery(brief, true, MAX_BRIEF_TERMS);
    const briefStemList = Array.from(new Set(briefTerms.map(fallbackStem)));
    const briefStemSet = new Set(briefStemList);
    const explicitIdentLower = new Set(explicitIdents.map((id) => id.toLowerCase()));

    // Compute document frequency (across files) per stem so rare domain terms dominate
    const fileDf = new Map<string, number>();
    const fileStems = new Map<string, Map<string, number>>();
    const fileNameStems = new Map<string, Set<string>>();

    for (const [relPath, recs] of this.symbolsByFile) {
      const counts = new Map<string, number>();
      const pathTokenSet = new Set(splitIdentifierWords(relPath).map(fallbackStem));
      fileNameStems.set(relPath, pathTokenSet);
      for (const st of pathTokenSet) {
        counts.set(st, (counts.get(st) ?? 0) + 3);
      }
      for (const rec of recs) {
        for (const [st, c] of rec.searchStems) {
          counts.set(st, (counts.get(st) ?? 0) + c);
        }
      }
      fileStems.set(relPath, counts);
      for (const st of briefStemSet) {
        if (counts.has(st)) {
          fileDf.set(st, (fileDf.get(st) ?? 0) + 1);
        }
      }
    }

    const totalFiles = Math.max(1, this.files.size);
    const stemIdf = (stem: string): number => {
      const df = fileDf.get(stem) ?? 0;
      if (df === 0) return 0;
      return Math.log((totalFiles + 1) / (df + 0.5)) + 0.5;
    };

    // Compute symbol-name DF so rare symbol tokens (e.g. `dispatch`, `CADENCE_RULES`)
    // outrank frequent boilerplate words (`format`, `build`, `header`, `response`).
    const symNameDf = new Map<string, number>();
    const totalSymbols = Math.max(1, this.symbolsById.size);
    for (const rec of this.symbolsById.values()) {
      for (const st of briefStemSet) {
        if (rec.splitNameTokens.has(st)) {
          symNameDf.set(st, (symNameDf.get(st) ?? 0) + 1);
        }
      }
    }
    const symStemIdf = (stem: string): number => {
      const df = symNameDf.get(stem) ?? 0;
      if (df === 0) return 0;
      return Math.log((totalSymbols + 1) / (df + 0.5));
    };

    // Run FTS5 / memory search for explicit code identifiers to ensure direct recall
    const identBoostByFile = new Map<string, number>();
    const identSymBoost = new Map<number, number>();
    for (const ident of explicitIdents) {
      const identLower = ident.toLowerCase();
      for (const rec of this.symbolsById.values()) {
        if (rec.lowerName === identLower) {
          identSymBoost.set(rec.id, (identSymBoost.get(rec.id) ?? 0) + 40);
          identBoostByFile.set(rec.relPath, (identBoostByFile.get(rec.relPath) ?? 0) + 40);
        } else if (rec.lowerName.includes(identLower) && identLower.length >= 5) {
          identSymBoost.set(rec.id, (identSymBoost.get(rec.id) ?? 0) + 12);
          identBoostByFile.set(rec.relPath, (identBoostByFile.get(rec.relPath) ?? 0) + 12);
        }
      }
      const ftsTerms = tokenizeSearchQuery(ident, false);
      if (ftsTerms.length > 0) {
        const { hits } = this.searchSymbols(ftsTerms, undefined, 20);
        for (const hit of hits) {
          identSymBoost.set(hit.symbolId, (identSymBoost.get(hit.symbolId) ?? 0) + 4);
          identBoostByFile.set(hit.relPath, (identBoostByFile.get(hit.relPath) ?? 0) + 3);
        }
      }
    }

    // Score every file
    const candidates = new Map<string, RankedFileCandidate>();
    for (const entry of this.files.values()) {
      const isExplicit = explicitPaths.has(entry.relPath);
      const counts = fileStems.get(entry.relPath) ?? new Map<string, number>();
      const pathTokenSet = fileNameStems.get(entry.relPath) ?? new Set<string>();

      let fileScore = isExplicit ? 100 : 0;
      fileScore += identBoostByFile.get(entry.relPath) ?? 0;

      let termIdfSum = 0;
      let matchedTermCount = 0;
      for (const st of briefStemSet) {
        const tf = counts.get(st) ?? 0;
        if (tf === 0) continue;
        const idf = stemIdf(st);
        matchedTermCount += 1;
        termIdfSum += idf * (1 + Math.log1p(Math.min(tf, 8)) * 0.4);
        if (pathTokenSet.has(st)) {
          termIdfSum += idf * 1.4;
        }
      }
      fileScore += termIdfSum;

      const recs = this.symbolsByFile.get(entry.relPath) ?? [];
      const scoredSyms: Array<{ sym: FileSymbol; score: number }> = [];
      for (const rec of recs) {
        let sScore = identSymBoost.get(rec.id) ?? 0;
        if (explicitIdentLower.has(rec.lowerName)) {
          sScore += 45;
        }
        let nameHits = 0;
        let nameIdf = 0;
        const sigStems = new Set(splitIdentifierWords(rec.symbol.signature).map(fallbackStem));
        for (const st of briefStemSet) {
          if (rec.splitNameTokens.has(st)) {
            nameHits += 1;
            const df = symNameDf.get(st) ?? 0;
            nameIdf += Math.max(stemIdf(st), symStemIdf(st)) * 2.2 + (df === 1 ? 4.0 : 0);
          } else if (sigStems.has(st)) {
            nameIdf += stemIdf(st) * 0.5;
          }
        }
        sScore += nameIdf;
        if (nameHits > 0 && rec.splitNameTokens.size > 0) {
          sScore += (nameHits / rec.splitNameTokens.size) * 6.0;
        }
        if (rec.symbol.exported) sScore += 0.3;
        if (rec.symbol.kind === "type" || rec.symbol.kind === "interface") {
          sScore *= 0.65;
        }
        if (nameHits > 0 || (identSymBoost.get(rec.id) ?? 0) > 0 || isExplicit) {
          scoredSyms.push({ sym: rec.symbol, score: sScore });
        }
      }

      scoredSyms.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (a.sym.exported !== b.sym.exported) return a.sym.exported ? -1 : 1;
        return a.sym.startLine - b.sym.startLine;
      });

      if (scoredSyms.length > 0 && !isExplicit) {
        fileScore += Math.min(20, scoredSyms[0]!.score * 0.35);
      }

      if (isTestFile(entry.relPath) && !isExplicit) {
        fileScore *= 0.25;
      } else if (entry.lang === "markdown" && !isExplicit) {
        fileScore *= 0.25;
      }

      const isDirect = isExplicit || (identBoostByFile.get(entry.relPath) ?? 0) > 0 || matchedTermCount >= 2 || termIdfSum >= 3.0;
      if (isDirect && fileScore > 0) {
        candidates.set(entry.relPath, {
          entry,
          matchScore: fileScore,
          matchedSymbols: scoredSyms,
          isDirect: true,
        });
      }
    }

    // Fallback to top ranked files if brief yielded zero matches (unless disabled)
    if (candidates.size === 0) {
      return options.fallbackToRepoMap === false ? "" : this.renderRepoMap({ maxBytes });
    }

    // Expand 1-hop import/importer/co-change neighbors from top seed files
    const seeds = Array.from(candidates.values())
      .sort((a, b) => b.matchScore - a.matchScore)
      .slice(0, 4);

    for (const seed of seeds) {
      const neighborBoost = (neighborPath: string, factor: number) => {
        if (neighborPath === seed.entry.relPath) return;
        const nEntry = this.files.get(neighborPath);
        if (!nEntry) return;
        if (isTestFile(neighborPath) && !explicitPaths.has(neighborPath)) return;
        if (nEntry.lang === "markdown" && !explicitPaths.has(neighborPath)) return;

        const addScore = Math.max(1.0, seed.matchScore * factor);
        const existing = candidates.get(neighborPath);
        if (existing) {
          existing.matchScore += addScore * 0.35;
        } else {
          const recs = this.symbolsByFile.get(neighborPath) ?? [];
          const topSyms = recs
            .filter((r) => r.symbol.exported)
            .slice(0, 3)
            .map((r) => ({ sym: r.symbol, score: 1 }));
          candidates.set(neighborPath, {
            entry: nEntry,
            matchScore: addScore,
            matchedSymbols: topSyms,
            isDirect: false,
          });
        }
      };

      for (const imp of this.importsByFile.get(seed.entry.relPath) ?? []) {
        neighborBoost(imp, 0.2);
      }
      for (const imp of this.importersByFile.get(seed.entry.relPath) ?? []) {
        neighborBoost(imp, 0.22);
      }
      for (const co of this.getCoChangesForFile(seed.entry.relPath, 4)) {
        neighborBoost(co.path, Math.min(0.45, 0.18 + co.count * 0.06));
      }
    }

    const ordered = Array.from(candidates.values()).sort((a, b) => {
      if (a.isDirect !== b.isDirect) return a.isDirect ? -1 : 1;
      if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
      if (b.entry.score !== a.entry.score) return b.entry.score - a.entry.score;
      return a.entry.relPath < b.entry.relPath ? -1 : 1;
    });

    const lines: string[] = ["Relevant files and symbols:"];
    const topScore = ordered[0]?.matchScore ?? 0;
    const filtered: RankedFileCandidate[] = [];
    for (let i = 0; i < ordered.length && filtered.length < 5; i += 1) {
      const cand = ordered[i]!;
      const keep =
        explicitPaths.has(cand.entry.relPath) ||
        i < 2 ||
        (cand.isDirect && cand.matchScore >= topScore * 0.25) ||
        (!cand.isDirect && cand.matchScore >= topScore * 0.22);
      if (keep) filtered.push(cand);
    }

    for (let i = 0; i < filtered.length; i += 1) {
      const cand = filtered[i]!;
      const symLimit = cand.isDirect ? (i < 3 ? 8 : 4) : 2;
      const symList = (
        cand.matchedSymbols.length > 0
          ? cand.matchedSymbols
          : (this.symbolsByFile.get(cand.entry.relPath) ?? [])
              .filter((r) => r.symbol.exported)
              .map((r) => ({ sym: r.symbol, score: 0 }))
      )
        .slice(0, symLimit)
        .map((s) => `${formatSymbolLabel(s.sym)}@L${s.sym.startLine}-${s.sym.endLine}`);

      const relNeighbors = new Set<string>();
      for (const co of this.getCoChangesForFile(cand.entry.relPath, 3)) {
        if (!isTestFile(co.path)) relNeighbors.add(co.path);
      }
      relNeighbors.delete(cand.entry.relPath);

      const tag = cand.isDirect ? "" : " [related]";
      const headerLine = `- ${cand.entry.relPath} (${cand.entry.lines}L)${tag}${
        symList.length > 0 ? `: ${symList.join(", ")}` : ""
      }`;

      const nextLines = [...lines, headerLine];
      if (utf8Bytes(nextLines.join("\n")) > maxBytes) {
        // Try trimmed symbol list
        const shorter = `- ${cand.entry.relPath} (${cand.entry.lines}L)${tag}${
          symList.length > 0 ? `: ${symList.slice(0, 2).join(", ")}` : ""
        }`;
        if (utf8Bytes([...lines, shorter].join("\n")) <= maxBytes) {
          lines.push(shorter);
        } else {
          break;
        }
      } else {
        lines.push(headerLine);
        if (cand.isDirect && i < 2 && relNeighbors.size > 0) {
          const neighborLine = `  co-changes: ${Array.from(relNeighbors).slice(0, 3).join(", ")}`;
          if (utf8Bytes([...lines, neighborLine].join("\n")) <= maxBytes) {
            lines.push(neighborLine);
          }
        }
      }
    }

    return fitLinesWithinBytes(lines, maxBytes);
  }

  close(): void {
    if (this.db !== null) {
      try {
        this.db.close();
      } catch {
        // ignore close errors
      }
      this.db = null;
    }
    this.initialized = false;
    this.initPromise = undefined;
    this.hasSynced = false;
  }
}

export function formatQueryResult(
  result: CodeMapQueryResult,
  maxChars = DEFAULT_FORMAT_MAX_CHARS,
): string {
  if (maxChars <= 0) return "";

  const metaParts: string[] = [`${result.totalMatches} match(es)`];
  if (result.query) metaParts.push(`query=${JSON.stringify(result.query)}`);
  if (result.path) metaParts.push(`path=${JSON.stringify(result.path)}`);
  if (result.kind) metaParts.push(`kind=${JSON.stringify(result.kind)}`);
  if (result.matchMode === "or") metaParts.push("mode=or");

  const header = `[code_map | ${metaParts.join(" | ")}]`;
  if (result.matches.length === 0) {
    return clipCharsSafe(`${header}\nNo matching files or symbols found.`, maxChars);
  }

  const lines: string[] = [header];
  for (const match of result.matches) {
    lines.push(`${match.relPath} (${match.lines}L, score=${match.matchScore.toFixed(1)})`);
    if (match.symbols.length > 0) {
      for (const sym of match.symbols) {
        const expTag = sym.exported && sym.kind !== "heading" ? " [export]" : "";
        const label = sym.parent ? `${sym.parent}.${sym.name}` : sym.signature;
        lines.push(`  L${sym.startLine}-L${sym.endLine}  ${sym.kind} ${label}${expTag}`);
      }
    }
    if (match.imports.length > 0) {
      lines.push(`  imports: ${match.imports.slice(0, 8).join(", ")}`);
    }
    if (match.importers.length > 0) {
      lines.push(`  importers: ${match.importers.slice(0, 8).join(", ")}`);
    }
    if (match.coChanges.length > 0) {
      const coText = match.coChanges
        .slice(0, 6)
        .map((c) => `${c.path}(${c.count})`)
        .join(", ");
      lines.push(`  co-changes: ${coText}`);
    }
  }

  const full = lines.join("\n");
  if (full.length <= maxChars) return full;

  const suffix = "\n... (truncated)";
  const budget = Math.max(0, maxChars - suffix.length);
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const cost = kept.length === 0 ? line.length : line.length + 1;
    if (used + cost > budget) break;
    kept.push(line);
    used += cost;
  }
  if (kept.length === 0) {
    return clipCharsSafe(full, maxChars);
  }
  return `${kept.join("\n")}${suffix}`;
}
