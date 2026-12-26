import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ArtifactEntry, ArtifactStore } from "./types.js";

export const ARTIFACT_INDEX_FILENAME = "artifacts.sqlite";
export const DEFAULT_FTS_CHUNK_CHARS = 1000;
export const DEFAULT_FTS_CHUNK_OVERLAP = 100;
const DEFAULT_LONG_LINE_CHARS = 2000;
const DEFAULT_SEARCH_LIMIT = 50;
const MAX_QUERY_TERMS = 32;

const STOPWORDS = new Set(
  (
    "a an and are as at be by can did do does each for from get give had has have how in into " +
    "is it its many may must not of on or our should so that the their them then there these " +
    "they this to until up us use was we were what when where which while who why will with"
  ).split(" "),
);

export type ArtifactIndexEngine = "fts5" | "fallback";

export interface ArtifactIndexHit {
  ref: string;
  startLine: number;
  endLine: number;
  charOffset: number;
  text: string;
  score: number;
  matchMode: "and" | "or";
}

export interface ArtifactIndexOptions {
  dbPath?: string;
  chunkChars?: number;
  chunkOverlap?: number;
  longLineChars?: number;
  forceFallback?: boolean;
}

export interface ArtifactSearchOptions {
  refs?: readonly string[];
  startLine?: number;
  endLine?: number;
  limit?: number;
}

export interface ArtifactSearchOutcome {
  hits: ArtifactIndexHit[];
  engine: ArtifactIndexEngine;
  matchMode: "and" | "or" | "none";
}

interface SqliteStatement {
  run(...params: Array<string | number | null>): unknown;
  get(...params: Array<string | number | null>): Record<string, unknown> | undefined;
  all(...params: Array<string | number | null>): Array<Record<string, unknown>>;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

type DatabaseSyncCtor = new (path: string) => SqliteDatabase;

interface IndexedMeta {
  sha256: string;
  view: string;
}

interface ChunkRecord {
  startLine: number;
  endLine: number;
  charOffset: number;
  text: string;
}

interface FallbackChunk extends ChunkRecord {
  ref: string;
  stemCounts: Map<string, number>;
  tokenCount: number;
}

interface FallbackArtifact {
  meta: IndexedMeta;
  chunks: FallbackChunk[];
}

interface IndexedViewLike {
  readonly text: string;
  readonly lineStarts: Uint32Array;
}

interface IndexedStoreLike extends ArtifactStore {
  readIndexedView(ref: string): Promise<IndexedViewLike>;
}

function hasIndexedView(store: ArtifactStore): store is IndexedStoreLike {
  return typeof (store as Partial<IndexedStoreLike>).readIndexedView === "function";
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

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function sliceUtf16Chunk(
  text: string,
  startOffset: number,
  maxChars: number,
): { slice: string; start: number; end: number } {
  let start = Math.max(0, Math.min(text.length, Math.floor(startOffset)));
  if (start > 0 && start < text.length) {
    if (isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) {
      start += 1;
    }
  }
  if (start >= text.length || maxChars <= 0) {
    return { slice: "", start, end: start };
  }
  let end = Math.min(text.length, start + maxChars);
  if (end > start && end < text.length) {
    if (isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
      end -= 1;
    }
  }
  if (end === start && start < text.length) {
    end =
      start + 1 < text.length &&
      isHighSurrogate(text.charCodeAt(start)) &&
      isLowSurrogate(text.charCodeAt(start + 1))
        ? start + 2
        : start + 1;
  }
  return { slice: text.slice(start, end), start, end };
}

function tokenizeQuery(query: string): string[] {
  const raw = query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  if (raw.length === 0) {
    return [];
  }
  const filtered = raw.filter((token) => !STOPWORDS.has(token));
  const chosen = filtered.length > 0 ? filtered : raw;
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const token of chosen) {
    if (!seen.has(token)) {
      seen.add(token);
      unique.push(token);
      if (unique.length >= MAX_QUERY_TERMS) {
        break;
      }
    }
  }
  return unique;
}

function fallbackStem(word: string): string {
  if (word.length <= 3) {
    return word;
  }
  if (word.endsWith("ying") && word.length > 5) {
    return `${word.slice(0, -4)}y`;
  }
  if ((word.endsWith("ies") || word.endsWith("ied")) && word.length > 4) {
    return `${word.slice(0, -3)}y`;
  }
  if (word.endsWith("ing") && word.length > 5) {
    return word.slice(0, -3);
  }
  if (word.endsWith("ed") && word.length > 4) {
    return word.slice(0, -2);
  }
  if (word.endsWith("es") && word.length > 4) {
    const base = word.slice(0, -2);
    return base.endsWith("r") || base.endsWith("z") || base.endsWith("s") || base.endsWith("x")
      ? word.slice(0, -1).endsWith("s") && base.length > 3
        ? base
        : word.slice(0, -2)
      : base;
  }
  if (word.endsWith("s") && !word.endsWith("ss") && word.length > 3) {
    return word.slice(0, -1);
  }
  if (word.endsWith("e") && word.length > 4) {
    return word.slice(0, -1);
  }
  return word;
}

function buildStemCounts(text: string): { counts: Map<string, number>; total: number } {
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  const counts = new Map<string, number>();
  for (const token of tokens) {
    const stem = fallbackStem(token);
    counts.set(stem, (counts.get(stem) ?? 0) + 1);
  }
  return { counts, total: tokens.length };
}

function buildChunks(
  text: string,
  lineStarts: Uint32Array | undefined,
  chunkChars: number,
  chunkOverlap: number,
  longLineChars: number,
): ChunkRecord[] {
  const chunks: ChunkRecord[] = [];
  const step = Math.max(1, chunkChars - chunkOverlap);

  const pushLine = (lineNum: number, lineText: string): void => {
    if (lineText.trim().length === 0) {
      return;
    }
    if (lineText.length <= longLineChars) {
      chunks.push({
        startLine: lineNum,
        endLine: lineNum,
        charOffset: 0,
        text: lineText,
      });
      return;
    }
    let offset = 0;
    while (offset < lineText.length) {
      const sliced = sliceUtf16Chunk(lineText, offset, chunkChars);
      if (sliced.slice.length === 0) {
        break;
      }
      if (sliced.slice.trim().length > 0) {
        chunks.push({
          startLine: lineNum,
          endLine: lineNum,
          charOffset: sliced.start,
          text: sliced.slice,
        });
      }
      if (sliced.end >= lineText.length) {
        break;
      }
      const next = sliced.start + step;
      offset = next > sliced.start ? next : sliced.end;
    }
  };

  if (lineStarts !== undefined) {
    for (let i = 0; i < lineStarts.length; i += 1) {
      const start = lineStarts[i]!;
      const end = i + 1 < lineStarts.length ? lineStarts[i + 1]! - 1 : text.length;
      pushLine(i + 1, text.slice(start, end));
    }
    return chunks;
  }

  let lineNum = 1;
  let pos = 0;
  while (pos <= text.length) {
    const nl = text.indexOf("\n", pos);
    const end = nl === -1 ? text.length : nl;
    pushLine(lineNum, text.slice(pos, end));
    if (nl === -1) {
      break;
    }
    lineNum += 1;
    pos = nl + 1;
  }
  return chunks;
}

function escapeFtsToken(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

function isMissingFileError(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === "object" &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * Session-scoped SQLite FTS5 index over registered artifact views (`text` / `json_pretty`).
 * Falls back cleanly to in-memory stemmed token-overlap search when `node:sqlite` or FTS5
 * is unavailable.
 */
export class ArtifactIndex {
  private readonly dbPath: string;
  private readonly chunkChars: number;
  private readonly chunkOverlap: number;
  private readonly longLineChars: number;
  private readonly forceFallback: boolean;

  private db: SqliteDatabase | null = null;
  private engine: ArtifactIndexEngine | null = null;
  private initPromise: Promise<ArtifactIndexEngine> | undefined;
  private readonly fallbackEntries = new Map<string, FallbackArtifact>();

  constructor(options: ArtifactIndexOptions = {}) {
    this.dbPath = options.dbPath ?? ":memory:";
    this.chunkChars = Math.max(64, Math.floor(options.chunkChars ?? DEFAULT_FTS_CHUNK_CHARS));
    this.chunkOverlap = Math.max(
      0,
      Math.min(this.chunkChars - 1, Math.floor(options.chunkOverlap ?? DEFAULT_FTS_CHUNK_OVERLAP)),
    );
    this.longLineChars = Math.max(
      this.chunkChars,
      Math.floor(options.longLineChars ?? DEFAULT_LONG_LINE_CHARS),
    );
    this.forceFallback = options.forceFallback === true;
  }

  getEngine(): ArtifactIndexEngine | "uninitialized" {
    return this.engine ?? "uninitialized";
  }

  private ensureInit(): Promise<ArtifactIndexEngine> {
    if (this.engine !== null) {
      return Promise.resolve(this.engine);
    }
    if (this.initPromise !== undefined) {
      return this.initPromise;
    }
    this.initPromise = this.initialize().then((engine) => {
      this.engine = engine;
      return engine;
    });
    return this.initPromise;
  }

  private async initialize(): Promise<ArtifactIndexEngine> {
    if (this.forceFallback) {
      return "fallback";
    }
    const DatabaseSync = await loadDatabaseSync();
    if (DatabaseSync === null) {
      return "fallback";
    }
    let db: SqliteDatabase | null = null;
    try {
      if (this.dbPath !== ":memory:") {
        mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 });
      }
      db = new DatabaseSync(this.dbPath);
      if (this.dbPath !== ":memory:") {
        try {
          chmodSync(this.dbPath, 0o600);
        } catch {
          // ignore if filesystem does not support chmod
        }
      }
      db.exec(`
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS indexed_artifacts (
          ref TEXT PRIMARY KEY,
          sha256 TEXT NOT NULL,
          view TEXT NOT NULL,
          line_count INTEGER NOT NULL,
          chunk_count INTEGER NOT NULL,
          indexed_at INTEGER NOT NULL
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS artifact_chunks USING fts5(
          ref UNINDEXED,
          start_line UNINDEXED,
          end_line UNINDEXED,
          char_offset UNINDEXED,
          content,
          tokenize='porter unicode61'
        );
      `);
      this.db = db;
      return "fts5";
    } catch {
      if (db !== null) {
        try {
          db.close();
        } catch {
          // ignore close errors during fallback
        }
      }
      this.db = null;
      return "fallback";
    }
  }

  private readMetaMap(): Map<string, IndexedMeta> {
    const map = new Map<string, IndexedMeta>();
    if (this.db === null) {
      for (const [ref, entry] of this.fallbackEntries) {
        map.set(ref, entry.meta);
      }
      return map;
    }
    const rows = this.db
      .prepare("SELECT ref, sha256, view FROM indexed_artifacts")
      .all();
    for (const row of rows) {
      if (
        typeof row.ref === "string" &&
        typeof row.sha256 === "string" &&
        typeof row.view === "string"
      ) {
        map.set(row.ref, { sha256: row.sha256, view: row.view });
      }
    }
    return map;
  }

  private storeArtifactFts(entry: ArtifactEntry, chunks: readonly ChunkRecord[]): void {
    const db = this.db;
    if (db === null) {
      return;
    }
    const deleteChunks = db.prepare("DELETE FROM artifact_chunks WHERE ref = ?");
    const insertChunk = db.prepare(
      "INSERT INTO artifact_chunks (ref, start_line, end_line, char_offset, content) VALUES (?, ?, ?, ?, ?)",
    );
    const upsertMeta = db.prepare(
      `INSERT INTO indexed_artifacts (ref, sha256, view, line_count, chunk_count, indexed_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(ref) DO UPDATE SET
         sha256 = excluded.sha256,
         view = excluded.view,
         line_count = excluded.line_count,
         chunk_count = excluded.chunk_count,
         indexed_at = excluded.indexed_at`,
    );

    db.exec("BEGIN");
    try {
      deleteChunks.run(entry.ref);
      for (const chunk of chunks) {
        insertChunk.run(
          entry.ref,
          chunk.startLine,
          chunk.endLine,
          chunk.charOffset,
          chunk.text,
        );
      }
      upsertMeta.run(entry.ref, entry.sha256, entry.view, entry.lines, chunks.length, Date.now());
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  private storeArtifactFallback(entry: ArtifactEntry, chunks: readonly ChunkRecord[]): void {
    const indexedChunks: FallbackChunk[] = chunks.map((chunk) => {
      const { counts, total } = buildStemCounts(chunk.text);
      return {
        ...chunk,
        ref: entry.ref,
        stemCounts: counts,
        tokenCount: total,
      };
    });
    this.fallbackEntries.set(entry.ref, {
      meta: { sha256: entry.sha256, view: entry.view },
      chunks: indexedChunks,
    });
  }

  remove(ref: string): void {
    this.fallbackEntries.delete(ref);
    if (this.db === null) {
      return;
    }
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM artifact_chunks WHERE ref = ?").run(ref);
      this.db.prepare("DELETE FROM indexed_artifacts WHERE ref = ?").run(ref);
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  async sync(store: ArtifactStore, targetRefs?: readonly string[]): Promise<void> {
    const engine = await this.ensureInit();
    const metaMap = this.readMetaMap();

    let entries: ArtifactEntry[];
    if (targetRefs !== undefined) {
      entries = [];
      for (const ref of targetRefs) {
        const entry = store.get(ref);
        if (entry !== undefined) {
          entries.push(entry);
        } else {
          this.remove(ref);
        }
      }
    } else {
      entries = store.list();
      const liveRefs = new Set(entries.map((entry) => entry.ref));
      for (const existingRef of metaMap.keys()) {
        if (!liveRefs.has(existingRef)) {
          this.remove(existingRef);
        }
      }
    }

    const skipMissing = targetRefs === undefined;
    for (const entry of entries) {
      const existing = metaMap.get(entry.ref);
      if (existing !== undefined && existing.sha256 === entry.sha256 && existing.view === entry.view) {
        continue;
      }

      let viewText: string;
      let lineStarts: Uint32Array | undefined;
      try {
        if (hasIndexedView(store)) {
          const indexed = await store.readIndexedView(entry.ref);
          viewText = indexed.text;
          lineStarts = indexed.lineStarts;
        } else {
          viewText = await store.readViewText(entry.ref);
        }
      } catch (err) {
        if (skipMissing && isMissingFileError(err)) {
          this.remove(entry.ref);
          continue;
        }
        throw err;
      }

      const chunks = buildChunks(
        viewText,
        lineStarts,
        this.chunkChars,
        this.chunkOverlap,
        this.longLineChars,
      );
      if (engine === "fts5") {
        this.storeArtifactFts(entry, chunks);
      } else {
        this.storeArtifactFallback(entry, chunks);
      }
    }
  }

  private queryFts(
    matchExpr: string,
    matchMode: "and" | "or",
    options: ArtifactSearchOptions,
    limit: number,
  ): ArtifactIndexHit[] {
    const db = this.db;
    if (db === null) {
      return [];
    }
    const conditions: string[] = ["artifact_chunks MATCH ?"];
    const params: Array<string | number> = [matchExpr];

    if (options.refs !== undefined) {
      if (options.refs.length === 0) {
        return [];
      }
      conditions.push(`ref IN (${options.refs.map(() => "?").join(", ")})`);
      params.push(...options.refs);
    }
    if (options.startLine !== undefined) {
      conditions.push("end_line >= ?");
      params.push(Math.max(1, Math.floor(options.startLine)));
    }
    if (options.endLine !== undefined) {
      conditions.push("start_line <= ?");
      params.push(Math.max(1, Math.floor(options.endLine)));
    }

    // Fetch slightly more rows so deduplicating overlapping chunks on the same line still fills `limit`.
    const fetchLimit = Math.max(limit * 2, limit);
    params.push(fetchLimit);

    const sql = `
      SELECT ref, start_line, end_line, char_offset, content, bm25(artifact_chunks) AS rank
      FROM artifact_chunks
      WHERE ${conditions.join(" AND ")}
      ORDER BY rank ASC, ref ASC, start_line ASC, char_offset ASC
      LIMIT ?
    `;

    const rows = db.prepare(sql).all(...params);
    const bestPerLine = new Map<string, ArtifactIndexHit>();
    for (const row of rows) {
      const ref = String(row.ref);
      const startLine = Number(row.start_line);
      const endLine = Number(row.end_line);
      const charOffset = Number(row.char_offset);
      const text = String(row.content);
      // SQLite bm25() returns negative numbers where more negative = better match.
      const rawRank = typeof row.rank === "number" && Number.isFinite(row.rank) ? row.rank : 0;
      const score = rawRank < 0 ? -rawRank : 1 / (1 + rawRank);

      const lineKey = `${ref}:${startLine}`;
      const existing = bestPerLine.get(lineKey);
      if (existing === undefined || score > existing.score) {
        bestPerLine.set(lineKey, {
          ref,
          startLine,
          endLine,
          charOffset,
          text,
          score,
          matchMode,
        });
      }
    }

    const hits = Array.from(bestPerLine.values());
    hits.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.ref !== b.ref) return a.ref < b.ref ? -1 : 1;
      if (a.startLine !== b.startLine) return a.startLine - b.startLine;
      return a.charOffset - b.charOffset;
    });
    return hits.slice(0, limit);
  }

  private queryFallback(
    terms: readonly string[],
    matchMode: "and" | "or",
    options: ArtifactSearchOptions,
    limit: number,
  ): ArtifactIndexHit[] {
    const queryStems = Array.from(new Set(terms.map(fallbackStem)));
    const allowedRefs = options.refs !== undefined ? new Set(options.refs) : undefined;
    const minLine = options.startLine !== undefined ? Math.max(1, Math.floor(options.startLine)) : undefined;
    const maxLine = options.endLine !== undefined ? Math.max(1, Math.floor(options.endLine)) : undefined;

    const bestPerLine = new Map<string, ArtifactIndexHit>();
    for (const [ref, artifact] of this.fallbackEntries) {
      if (allowedRefs !== undefined && !allowedRefs.has(ref)) {
        continue;
      }
      for (const chunk of artifact.chunks) {
        if (minLine !== undefined && chunk.endLine < minLine) {
          continue;
        }
        if (maxLine !== undefined && chunk.startLine > maxLine) {
          continue;
        }
        let matchedTerms = 0;
        let tfSum = 0;
        for (const stem of queryStems) {
          const freq = chunk.stemCounts.get(stem) ?? 0;
          if (freq > 0) {
            matchedTerms += 1;
            tfSum += freq;
          }
        }
        if (matchMode === "and" ? matchedTerms < queryStems.length : matchedTerms === 0) {
          continue;
        }
        const coverage = matchedTerms / queryStems.length;
        const density = tfSum / Math.max(1, Math.sqrt(chunk.tokenCount));
        const score = coverage * 10 + density;

        const lineKey = `${ref}:${chunk.startLine}`;
        const existing = bestPerLine.get(lineKey);
        if (existing === undefined || score > existing.score) {
          bestPerLine.set(lineKey, {
            ref,
            startLine: chunk.startLine,
            endLine: chunk.endLine,
            charOffset: chunk.charOffset,
            text: chunk.text,
            score,
            matchMode,
          });
        }
      }
    }

    const hits = Array.from(bestPerLine.values());
    hits.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.ref !== b.ref) return a.ref < b.ref ? -1 : 1;
      if (a.startLine !== b.startLine) return a.startLine - b.startLine;
      return a.charOffset - b.charOffset;
    });
    return hits.slice(0, limit);
  }

  async search(
    store: ArtifactStore,
    query: string,
    options: ArtifactSearchOptions = {},
  ): Promise<ArtifactSearchOutcome> {
    const engine = await this.ensureInit();
    await this.sync(store, options.refs);

    const terms = tokenizeQuery(query);
    if (terms.length === 0) {
      return { hits: [], engine, matchMode: "none" };
    }

    const limit = Math.max(1, Math.floor(options.limit ?? DEFAULT_SEARCH_LIMIT));
    if (engine === "fts5") {
      const andExpr = terms.map(escapeFtsToken).join(" AND ");
      const andHits = this.queryFts(andExpr, "and", options, limit);
      if (andHits.length > 0) {
        return { hits: andHits, engine, matchMode: "and" };
      }
      if (terms.length > 1) {
        const orExpr = terms.map(escapeFtsToken).join(" OR ");
        const orHits = this.queryFts(orExpr, "or", options, limit);
        return { hits: orHits, engine, matchMode: orHits.length > 0 ? "or" : "none" };
      }
      return { hits: [], engine, matchMode: "none" };
    }

    const andHits = this.queryFallback(terms, "and", options, limit);
    if (andHits.length > 0) {
      return { hits: andHits, engine, matchMode: "and" };
    }
    if (terms.length > 1) {
      const orHits = this.queryFallback(terms, "or", options, limit);
      return { hits: orHits, engine, matchMode: orHits.length > 0 ? "or" : "none" };
    }
    return { hits: [], engine, matchMode: "none" };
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
    this.fallbackEntries.clear();
    this.engine = null;
    this.initPromise = undefined;
  }
}
