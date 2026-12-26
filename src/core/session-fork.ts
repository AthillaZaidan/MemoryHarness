import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { SESSION_ID_PATTERN, SessionCorruptError } from "./session-store.js";
import {
  SCHEMA_VERSION,
  type SessionInitRecord,
  type SessionRecord,
  type SessionStore,
} from "./types.js";

const COPIED_SUBDIRS = [
  "outputs",
  "branches",
  "media",
  "git-objects",
  "nongit-originals",
] as const;

const TEMP_SUFFIX_RE = /\.(?:partial|tmp)$/;

export interface ForkSessionOptions {
  sourceStore: Pick<SessionStore, "sessionId" | "sessionDir" | "projectRoot">;
  newSessionId?: string;
  upToSeq?: number;
  sessionsRoot?: string;
}

export interface ForkSessionResult {
  sessionId: string;
  sessionDir: string;
  sourceSessionId: string;
  forkedAtSeq: number;
  recordCount: number;
  copiedDirs: string[];
}

export function validateForkSessionId(sessionId: string): string {
  if (!SESSION_ID_PATTERN.test(sessionId) || sessionId.includes("..")) {
    throw new Error(`Invalid session id: ${JSON.stringify(sessionId)}`);
  }
  return sessionId;
}

function generateSessionId(targetRoot: string): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = `fork_${randomBytes(8).toString("hex")}`;
    if (!existsSync(path.join(targetRoot, candidate))) return candidate;
  }
  throw new Error("Could not generate a unique forked session id");
}

function writeFully(fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) {
    offset += writeSync(fd, bytes, offset, bytes.length - offset);
  }
}

function writeFileDurably(filePath: string, bytes: Uint8Array): void {
  const fd = openSync(filePath, "wx", 0o600);
  try {
    writeFully(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readSourceRecords(sourceLogPath: string): SessionRecord[] {
  let raw = readFileSync(sourceLogPath);
  if (raw.length > 0 && raw[raw.length - 1] !== 0x0a) {
    const lastNewline = raw.lastIndexOf(0x0a);
    raw = raw.subarray(0, lastNewline + 1);
  }
  if (raw.length === 0) {
    throw new SessionCorruptError(`Source session log is empty: ${sourceLogPath}`);
  }
  const lines = raw.toString("utf8").split("\n");
  lines.pop();
  const records: SessionRecord[] = [];
  let lastSeq = 0;
  lines.forEach((line, index) => {
    let record: SessionRecord;
    try {
      record = JSON.parse(line) as SessionRecord;
    } catch {
      throw new SessionCorruptError(`session.jsonl line ${index + 1} is not valid JSON`);
    }
    if (record?.schemaVersion !== SCHEMA_VERSION) {
      throw new SessionCorruptError(
        `session.jsonl line ${index + 1} has unsupported schemaVersion`,
      );
    }
    if (!Number.isInteger(record.seq) || record.seq <= lastSeq) {
      throw new SessionCorruptError(`session.jsonl line ${index + 1} has non-monotonic seq`);
    }
    lastSeq = record.seq;
    records.push(record);
  });
  return records;
}

function copyDirRecursive(srcDir: string, dstDir: string): void {
  mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  chmodSync(dstDir, 0o700);
  for (const entry of readdirSync(srcDir)) {
    const srcPath = path.join(srcDir, entry);
    const dstPath = path.join(dstDir, entry);
    const stat = lstatSync(srcPath);
    if (stat.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else if (stat.isFile()) {
      if (TEMP_SUFFIX_RE.test(entry)) continue;
      copyFileSync(srcPath, dstPath);
      chmodSync(dstPath, 0o600);
    }
  }
}

export function forkSession(options: ForkSessionOptions): ForkSessionResult {
  const { sourceStore, upToSeq, sessionsRoot } = options;
  const sourceLogPath = path.join(sourceStore.sessionDir, "session.jsonl");
  if (!existsSync(sourceLogPath)) {
    throw new Error(`Source session log not found: ${sourceLogPath}`);
  }

  if (upToSeq !== undefined && (!Number.isInteger(upToSeq) || upToSeq < 1)) {
    throw new Error(`Invalid upToSeq: ${String(upToSeq)} (must be a positive integer)`);
  }

  const targetRoot = path.resolve(sessionsRoot ?? path.dirname(sourceStore.sessionDir));
  mkdirSync(targetRoot, { recursive: true, mode: 0o700 });

  const sessionId =
    options.newSessionId !== undefined
      ? validateForkSessionId(options.newSessionId)
      : generateSessionId(targetRoot);

  const newSessionDir = path.join(targetRoot, sessionId);
  if (existsSync(newSessionDir)) {
    throw new Error(`Session ${sessionId} already exists`);
  }

  const allRecords = readSourceRecords(sourceLogPath);
  const kept = upToSeq !== undefined ? allRecords.filter((r) => r.seq <= upToSeq) : allRecords;
  if (kept.length === 0) {
    throw new Error(`No records found at or before seq ${upToSeq}`);
  }

  const first = kept[0]!;
  if (first.kind !== "session_init") {
    throw new SessionCorruptError("Source session log does not start with session_init");
  }

  const forkedAtSeq = kept.at(-1)!.seq;
  const rewrittenInit: SessionInitRecord = {
    ...first,
    sessionId,
    forkedFrom: {
      sessionId: sourceStore.sessionId,
      seq: forkedAtSeq,
    },
  };
  delete rewrittenInit.parentSessionId;

  const forkedRecords: SessionRecord[] = [rewrittenInit, ...kept.slice(1)];
  const serialized = `${forkedRecords.map((record) => JSON.stringify(record)).join("\n")}\n`;

  const stagingDir = path.join(
    targetRoot,
    `.fork-tmp-${process.pid}-${randomBytes(4).toString("hex")}`,
  );
  mkdirSync(stagingDir, { mode: 0o700 });
  chmodSync(stagingDir, 0o700);

  const copiedDirs: string[] = [];
  try {
    writeFileDurably(path.join(stagingDir, "session.jsonl"), Buffer.from(serialized, "utf8"));

    for (const dirName of COPIED_SUBDIRS) {
      const srcSubdir = path.join(sourceStore.sessionDir, dirName);
      if (!existsSync(srcSubdir)) continue;
      const stat = lstatSync(srcSubdir);
      if (!stat.isDirectory()) continue;
      copyDirRecursive(srcSubdir, path.join(stagingDir, dirName));
      copiedDirs.push(dirName);
    }

    if (existsSync(newSessionDir)) {
      throw new Error(`Session ${sessionId} already exists`);
    }
    renameSync(stagingDir, newSessionDir);
    chmodSync(newSessionDir, 0o700);
  } catch (error) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }

  return {
    sessionId,
    sessionDir: newSessionDir,
    sourceSessionId: sourceStore.sessionId,
    forkedAtSeq,
    recordCount: forkedRecords.length,
    copiedDirs,
  };
}
