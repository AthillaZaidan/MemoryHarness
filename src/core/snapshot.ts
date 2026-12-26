import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, relative, resolve } from "node:path";
import type {
  ArtifactStore,
  RestoreOptions,
  RestoreResult,
  SessionStore,
  SnapshotDiffResult,
  SnapshotEntry,
  SnapshotNonGitEntry,
  SnapshotService,
} from "./types.js";

const GIT_CAVEATS: readonly string[] = [
  "Files changed during the branch (NOT reverted).",
  "Ignored files (e.g. node_modules), databases, package installs, background processes, and network side effects are not captured.",
  "git add invokes repository clean filters (Git LFS may write to .git/lfs); submodules record commit pointers only.",
];

const NONGIT_CAVEAT = "non-git workspace: shell side effects not snapshotted";

const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_DIFF_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_UNTRACKED_BYTES = 50 * 1024 * 1024;
const NEWLINE_BYTE = 0x0a;
const ABSENT_MODE = "000000";
const SYMLINK_MODE = "120000";
const SUBMODULE_MODE = "160000";
const EDITED_SINCE = "it changed after that turn";
const MAX_CACHED_TREE_CHANGES = 8;
const MAX_LISTED_PROBLEMS = 5;
const MAX_PROBLEM_CHARS = 300;

interface GitPaths {
  indexPath: string;
  objectsDir: string;
}

interface GitChange {
  path: string;
  from: GitFile;
  to: GitFile;
}

interface GitFile {
  mode: string;
  sha: string;
}

interface GitResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface GitPatch {
  text: string;
  truncated: boolean;
}

interface DirtyPaths {
  included: string[];
  oversized: string[];
}

interface GitCapture {
  treeSha: string;
  isIncomplete: boolean;
  caveats: string[];
}

export interface WorkspaceSnapshotServiceOptions {
  store: SessionStore;
  artifactStore?: ArtifactStore;
  maxDiffBytes?: number;
  maxUntrackedBytes?: number;
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function isSnapshotIdSafe(snapshotId: string): boolean {
  return (
    snapshotId.length > 0 &&
    !snapshotId.includes("..") &&
    !snapshotId.includes("/") &&
    !snapshotId.includes("\\") &&
    !snapshotId.includes("\0")
  );
}

function listWithOverflow(items: readonly string[]): string {
  const shown = items
    .slice(0, MAX_LISTED_PROBLEMS)
    .map((item) => item.slice(0, MAX_PROBLEM_CHARS))
    .join("; ");
  const hidden = items.length - MAX_LISTED_PROBLEMS;
  return hidden > 0 ? `${shown} (+${hidden} more)` : shown;
}

function regularFileSize(path: string): number {
  try {
    const stat = lstatSync(path);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

function describeAddFailure(stderr: string): string {
  const lines = stderr.split("\n").filter((line) => line && !/^(?:hint|warning): /.test(line));
  const reasons = lines
    .filter((line) => /^(?:error|fatal): (?!unable to index file )/.test(line))
    .map((line) => line.replace(/^\w+: /, ""));
  return `Some paths could not be captured: ${listWithOverflow(reasons.length > 0 ? reasons : lines)}`;
}

export class WorkspaceSnapshotService implements SnapshotService {
  private readonly store: SessionStore;
  private readonly artifactStore?: ArtifactStore;
  private readonly maxDiffBytes: number;
  private readonly maxUntrackedBytes: number;
  private readonly isGitRepo: boolean;
  private readonly gitPaths: GitPaths | null;
  private readonly sideIndexPath: string;
  private readonly sideObjectsDir: string;
  private readonly nonGitRootDir: string;

  private readonly snapshots = new Map<string, SnapshotEntry>();
  private readonly snapshotOrder: string[] = [];
  private readonly nonGitBackupsBySnapshot = new Map<string, Map<string, SnapshotNonGitEntry>>();
  private readonly caveatsBySnapshot = new Map<string, string[]>();
  private readonly unknownSnapshots = new Set<string>();
  private lastCapture: GitCapture | undefined;
  private readonly treeChanges = new Map<string, readonly string[]>();
  private counter = 0;

  constructor(options: WorkspaceSnapshotServiceOptions) {
    this.store = options.store;
    this.artifactStore = options.artifactStore;
    this.maxDiffBytes = options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
    this.maxUntrackedBytes = options.maxUntrackedBytes ?? DEFAULT_MAX_UNTRACKED_BYTES;
    this.sideIndexPath = resolve(this.store.sessionDir, "side-index");
    this.sideObjectsDir = resolve(this.store.sessionDir, "git-objects");
    this.nonGitRootDir = resolve(this.store.sessionDir, "nongit-originals");

    mkdirSync(this.store.sessionDir, { recursive: true, mode: 0o700 });

    this.gitPaths = this.detectGitPaths();
    this.isGitRepo = this.gitPaths !== null;

    if (this.isGitRepo) {
      mkdirSync(this.sideObjectsDir, { recursive: true, mode: 0o700 });
    } else {
      mkdirSync(this.nonGitRootDir, { recursive: true, mode: 0o700 });
    }

    this.loadFromLedger();
  }

  getIsGitRepo(): boolean {
    return this.isGitRepo;
  }

  private detectGitPaths(): GitPaths | null {
    try {
      const inside = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
        cwd: this.store.projectRoot,
        encoding: "utf8",
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (inside !== "true") {
        return null;
      }

      const rawIndex = execFileSync("git", ["rev-parse", "--git-path", "index"], {
        cwd: this.store.projectRoot,
        encoding: "utf8",
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();

      const rawObjects = execFileSync("git", ["rev-parse", "--git-path", "objects"], {
        cwd: this.store.projectRoot,
        encoding: "utf8",
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();

      return {
        indexPath: resolve(this.store.projectRoot, rawIndex),
        objectsDir: resolve(this.store.projectRoot, rawObjects),
      };
    } catch {
      return null;
    }
  }

  private loadFromLedger(): void {
    for (const rec of this.store.getRecords()) {
      if (rec.kind !== "snapshot_record") {
        continue;
      }
      const entry: SnapshotEntry = {
        snapshotId: rec.snapshotId,
        isGitRepo: rec.isGitRepo,
        treeSha: rec.treeSha,
        changedFiles: rec.changedFiles,
        nonGitBackups: rec.nonGitBackups,
        unknownChanges: rec.unknownChanges,
      };
      if (rec.unknownChanges) this.unknownSnapshots.add(rec.snapshotId);
      if (!this.snapshots.has(entry.snapshotId)) {
        this.snapshotOrder.push(entry.snapshotId);
      }
      this.snapshots.set(entry.snapshotId, entry);
      if (rec.nonGitBackups !== undefined) {
        const map = new Map<string, SnapshotNonGitEntry>();
        for (const b of rec.nonGitBackups) {
          map.set(b.relPath, b);
        }
        this.nonGitBackupsBySnapshot.set(entry.snapshotId, map);
      }
      const match = /^snap_([0-9]+)$/.exec(entry.snapshotId);
      if (match !== null) {
        const num = Number.parseInt(match[1]!, 10);
        if (num > this.counter) {
          this.counter = num;
        }
      }
    }
  }

  private nextSnapshotId(): string {
    this.counter += 1;
    return `snap_${this.counter}`;
  }

  private buildGitEnv(): NodeJS.ProcessEnv {
    if (this.gitPaths === null) {
      throw new Error("Not a git repository");
    }
    const alternates: string[] = [this.gitPaths.objectsDir];
    const existingAlt = process.env["GIT_ALTERNATE_OBJECT_DIRECTORIES"];
    if (existingAlt !== undefined && existingAlt.length > 0) {
      alternates.push(existingAlt);
    }
    return {
      ...process.env,
      LC_ALL: "C",
      GIT_INDEX_FILE: this.sideIndexPath,
      GIT_OBJECT_DIRECTORY: this.sideObjectsDir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates.join(delimiter),
    };
  }

  private runGit(
    args: readonly string[],
    { input, env = this.buildGitEnv() }: { input?: string; env?: NodeJS.ProcessEnv } = {},
  ): GitResult {
    const { status, stdout, stderr, error } = spawnSync("git", args, {
      cwd: this.store.projectRoot,
      env,
      input,
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER_BYTES,
    });
    if (error) throw error;
    return { status, stdout, stderr };
  }

  private requireGit(args: readonly string[]): string {
    const { status, stdout, stderr } = this.runGit(args);
    if (status !== 0) throw new Error(`git ${args[0]} exited with ${status}: ${stderr.trim()}`);
    return stdout;
  }

  private captureGitTree(): GitCapture {
    mkdirSync(this.sideObjectsDir, { recursive: true, mode: 0o700 });
    rmSync(`${this.sideIndexPath}.lock`, { force: true });
    if (existsSync(this.sideIndexPath)) {
      try {
        return this.indexWorkspace();
      } catch {
        this.lastCapture = undefined;
      }
    }
    this.initializeSideIndex();
    return this.indexWorkspace();
  }

  private initializeSideIndex(): void {
    rmSync(this.sideIndexPath, { force: true });
    const indexPath = this.gitPaths?.indexPath;
    if (indexPath === undefined || !existsSync(indexPath)) return;
    copyFileSync(indexPath, this.sideIndexPath);
    const { atime, mtimeMs } = statSync(indexPath);
    utimesSync(this.sideIndexPath, atime, Math.floor(mtimeMs / 1000));
  }

  private listDirtyPaths(): DirtyPaths {
    const entries = this.requireGit([
      "ls-files",
      "-t",
      "-z",
      "--others",
      "--modified",
      "--exclude-standard",
    ])
      .split("\0")
      .filter(Boolean)
      .map((line) => ({ isUntracked: line.startsWith("? "), path: line.slice(2) }));
    const large = entries.filter(
      ({ path }) =>
        regularFileSize(resolve(this.store.projectRoot, path)) > this.maxUntrackedBytes,
    );
    const userTracked = this.listUserTracked(
      large.filter(({ isUntracked }) => !isUntracked).map(({ path }) => path),
    );
    const oversized = new Set(
      large.map(({ path }) => path).filter((path) => !userTracked.has(path)),
    );
    return {
      included: entries.map(({ path }) => path).filter((path) => !oversized.has(path)),
      oversized: [...oversized],
    };
  }

  private listUserTracked(paths: readonly string[]): Set<string> {
    if (paths.length === 0) return new Set();
    const { stdout } = this.runGit(["--literal-pathspecs", "ls-files", "-z", "--", ...paths], {
      env: process.env,
    });
    return new Set(stdout.split("\0"));
  }

  private indexWorkspace(): GitCapture {
    const { included, oversized } = this.listDirtyPaths();
    const skipped =
      oversized.length > 0
        ? [
            `Untracked files over ${this.maxUntrackedBytes} bytes were not captured: ${listWithOverflow(oversized)}`,
          ]
        : [];
    const base =
      this.lastCapture && included.length === 0
        ? this.lastCapture
        : this.stageWorkspace(included, oversized);
    return { ...base, caveats: [...base.caveats, ...skipped] };
  }

  private stageWorkspace(included: readonly string[], excluded: readonly string[]): GitCapture {
    const pathspecs = [".", ...excluded.map((path) => `:(exclude,literal)${path}`)];
    const added = this.runGit(
      [
        "-c",
        "core.splitIndex=false",
        "add",
        "-A",
        "--ignore-errors",
        "--pathspec-from-file=-",
        "--pathspec-file-nul",
      ],
      { input: pathspecs.join("\0") },
    );
    const skippedOnlySomePaths = added.status === 1 && /^error: /m.test(added.stderr);
    const capture: GitCapture = {
      isIncomplete: added.status !== 0 && !skippedOnlySomePaths,
      treeSha: this.requireGit(["write-tree"]).trim(),
      caveats: added.status === 0 ? [] : [describeAddFailure(added.stderr)],
    };
    const isSettled = added.status === 0 || included.length === 0;
    this.lastCapture = isSettled ? capture : undefined;
    return capture;
  }

  private listTreeChanges(entryTreeSha: string, exitTreeSha: string): string[] {
    if (entryTreeSha === exitTreeSha) return [];
    const key = `${entryTreeSha}:${exitTreeSha}`;
    let changes = this.treeChanges.get(key);
    if (changes === undefined) {
      changes = this.requireGit([
        "diff-tree",
        "-r",
        "--relative",
        "--name-only",
        "--no-renames",
        "-z",
        entryTreeSha,
        exitTreeSha,
      ])
        .split("\0")
        .filter(Boolean);
      if (this.treeChanges.size >= MAX_CACHED_TREE_CHANGES) this.treeChanges.clear();
      this.treeChanges.set(key, changes);
    }
    return [...changes];
  }

  private async streamPatch(entryTreeSha: string, exitTreeSha: string): Promise<GitPatch> {
    if (entryTreeSha === exitTreeSha) return { text: "", truncated: false };
    const child = spawn(
      "git",
      [
        "diff-tree",
        "-r",
        "-p",
        "--relative",
        "--no-ext-diff",
        "--no-textconv",
        entryTreeSha,
        exitTreeSha,
      ],
      {
        cwd: this.store.projectRoot,
        env: this.buildGitEnv(),
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const closed = new Promise<number | null>((resolveClose, rejectClose) => {
      child.once("error", rejectClose);
      child.once("close", resolveClose);
    });
    closed.catch(() => undefined);

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > this.maxDiffBytes) break;
    }
    const output = Buffer.concat(chunks);
    if (size > this.maxDiffBytes) {
      child.kill();
      await closed;
      const lineEnd = output.lastIndexOf(NEWLINE_BYTE, this.maxDiffBytes - 1);
      const kept = output.subarray(0, lineEnd === -1 ? this.maxDiffBytes : lineEnd + 1);
      return {
        text: `${kept.toString("utf8")}[patch truncated after ${kept.length} bytes]\n`,
        truncated: true,
      };
    }
    const status = await closed;
    if (status !== 0) throw new Error(`git diff-tree exited with ${status}`);
    return { text: output.toString("utf8"), truncated: false };
  }

  private normalizeProjectRelPath(relPath: string): string {
    const abs = isAbsolute(relPath)
      ? resolve(relPath)
      : resolve(this.store.projectRoot, relPath);
    const rel = relative(resolve(this.store.projectRoot), abs);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`Path escapes projectRoot: "${relPath}"`);
    }
    return rel;
  }

  /**
   * Non-git fallback: records the original content (or absence) before the first
   * edit_file mutates `relPath` within the given `snapshotId` window.
   */
  recordNonGitBeforeEdit(snapshotId: string, relPath: string): SnapshotNonGitEntry {
    if (!isSnapshotIdSafe(snapshotId)) {
      throw new Error(`Invalid snapshotId: "${snapshotId}"`);
    }
    const normalized = this.normalizeProjectRelPath(relPath);
    let bucket = this.nonGitBackupsBySnapshot.get(snapshotId);
    if (bucket === undefined) {
      bucket = new Map<string, SnapshotNonGitEntry>();
      this.nonGitBackupsBySnapshot.set(snapshotId, bucket);
    }

    const existing = bucket.get(normalized);
    if (existing !== undefined) {
      // Preserve the first baseline recorded in this snapshot window.
      return existing;
    }

    const absPath = resolve(this.store.projectRoot, normalized);
    let entry: SnapshotNonGitEntry;
    if (existsSync(absPath)) {
      const content = readFileSync(absPath);
      const hashedName = `${sha256Hex(normalized)}.orig`;
      const backupRelPath = `nongit-originals/${snapshotId}/${hashedName}`;
      const backupDir = resolve(this.nonGitRootDir, snapshotId);
      mkdirSync(backupDir, { recursive: true, mode: 0o700 });
      const backupAbsPath = resolve(backupDir, hashedName);
      writeFileSync(backupAbsPath, content, { mode: 0o600 });
      entry = {
        relPath: normalized,
        status: "present",
        backupRelPath,
      };
    } else {
      entry = {
        relPath: normalized,
        status: "absent",
      };
    }

    bucket.set(normalized, entry);
    return entry;
  }

  /**
   * Non-git fallback: records the post-edit sha256 for a file tracked in `snapshotId`.
   */
  recordNonGitAfterEdit(snapshotId: string, relPath: string): SnapshotNonGitEntry | undefined {
    const normalized = this.normalizeProjectRelPath(relPath);
    const bucket = this.nonGitBackupsBySnapshot.get(snapshotId);
    const entry = bucket?.get(normalized);
    if (entry === undefined) {
      return undefined;
    }
    const absPath = resolve(this.store.projectRoot, normalized);
    if (existsSync(absPath)) {
      const content = readFileSync(absPath);
      entry.postSha256 = sha256Hex(content);
    } else {
      entry.postSha256 = undefined;
    }
    return entry;
  }

  markUnknownChanges(snapshotId?: string): void {
    if (this.isGitRepo) return;
    const latestId = this.snapshotOrder.at(-1);
    const markedId = snapshotId ?? latestId ?? this.appendNonGitSnapshot().snapshotId;
    if (!this.snapshots.has(markedId)) throw new Error(`Unknown snapshotId: "${markedId}"`);
    if (this.unknownSnapshots.has(markedId)) return;
    this.unknownSnapshots.add(markedId);
    this.persistNonGitSnapshot(markedId);
    if (latestId !== undefined && latestId !== markedId) this.persistNonGitSnapshot(latestId);
  }

  private appendNonGitSnapshot(): SnapshotEntry {
    const snapshotId = this.nextSnapshotId();
    this.snapshotOrder.push(snapshotId);
    return this.persistNonGitSnapshot(snapshotId);
  }

  private persistNonGitSnapshot(snapshotId: string): SnapshotEntry {
    const backups = this.getNonGitBackups(snapshotId);
    const entry: SnapshotEntry = {
      snapshotId,
      isGitRepo: false,
      ...(backups.length > 0 ? { nonGitBackups: backups } : {}),
      ...(this.unknownSnapshots.has(snapshotId) ? { unknownChanges: true } : {}),
    };
    this.store.append({ kind: "snapshot_record", ...entry });
    this.snapshots.set(snapshotId, entry);
    return entry;
  }

  getNonGitBackups(snapshotId: string): SnapshotNonGitEntry[] {
    const bucket = this.nonGitBackupsBySnapshot.get(snapshotId);
    if (bucket === undefined) {
      return [];
    }
    return Array.from(bucket.values());
  }

  async capture(_label: string): Promise<SnapshotEntry> {
    if (this.isGitRepo) {
      const snapshotId = this.nextSnapshotId();
      const { treeSha, caveats, isIncomplete } = this.captureGitTree();
      const rec = this.store.append({
        kind: "snapshot_record",
        snapshotId,
        isGitRepo: true,
        treeSha,
        ...(isIncomplete ? { unknownChanges: true } : {}),
      });
      const entry: SnapshotEntry = {
        snapshotId: rec.snapshotId,
        isGitRepo: true,
        treeSha: rec.treeSha,
        unknownChanges: rec.unknownChanges,
      };
      this.snapshots.set(snapshotId, entry);
      this.snapshotOrder.push(snapshotId);
      this.caveatsBySnapshot.set(snapshotId, caveats);
      return entry;
    }

    return this.appendNonGitSnapshot();
  }

  private collectNonGitChanges(entrySnapshotId: string, exitSnapshotId: string): {
    changedFiles: string[];
    unknownChanges: boolean;
    unifiedDiff: string;
  } {
    const startIdx = this.snapshotOrder.indexOf(entrySnapshotId);
    const endIdx = this.snapshotOrder.indexOf(exitSnapshotId);
    const ids =
      startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx
        ? this.snapshotOrder.slice(startIdx, endIdx + 1)
        : [entrySnapshotId];

    let unknownChanges = false;
    const seen = new Set<string>();
    const changedFiles: string[] = [];
    const diffLines: string[] = [];

    for (const id of ids) {
      if (this.unknownSnapshots.has(id)) {
        unknownChanges = true;
      }
      const backups = this.getNonGitBackups(id);
      for (const b of backups) {
        if (seen.has(b.relPath)) {
          continue;
        }
        seen.add(b.relPath);
        changedFiles.push(b.relPath);
        if (b.status === "absent") {
          diffLines.push(
            `--- /dev/null\n+++ b/${b.relPath}\n(new file in non-git workspace; postSha256=${b.postSha256 ?? "unknown"})`,
          );
        } else {
          diffLines.push(
            `--- a/${b.relPath}\n+++ b/${b.relPath}\n(backup=${b.backupRelPath ?? "none"}; postSha256=${b.postSha256 ?? "deleted"})`,
          );
        }
      }
    }

    return {
      changedFiles,
      unknownChanges,
      unifiedDiff: diffLines.join("\n"),
    };
  }

  private captureCaveats(...snapshotIds: readonly string[]): Set<string> {
    return new Set(snapshotIds.flatMap((id) => this.caveatsBySnapshot.get(id) ?? []));
  }

  async diff(
    entrySnapshotId: string,
    exitSnapshotId: string,
    { namesOnly = false }: { namesOnly?: boolean } = {},
  ): Promise<SnapshotDiffResult> {
    const entry = this.snapshots.get(entrySnapshotId);
    const exit = this.snapshots.get(exitSnapshotId);
    if (entry === undefined) {
      throw new Error(`Unknown entry snapshotId: "${entrySnapshotId}"`);
    }
    if (exit === undefined) {
      throw new Error(`Unknown exit snapshotId: "${exitSnapshotId}"`);
    }

    if (this.isGitRepo) {
      if (entry.treeSha === undefined || exit.treeSha === undefined) {
        throw new Error("Git snapshot missing treeSha");
      }
      const changedFiles = this.listTreeChanges(entry.treeSha, exit.treeSha);
      const { text: unifiedDiff, truncated } = namesOnly
        ? { text: "", truncated: false }
        : await this.streamPatch(entry.treeSha, exit.treeSha);
      let diffArtifactRef: string | undefined;
      if (this.artifactStore !== undefined && unifiedDiff.length > 0) {
        const artifact = await this.artifactStore.writeArtifact({
          kind: "patch",
          view: "text",
          content: unifiedDiff,
          refPrefix: "out",
        });
        diffArtifactRef = artifact.ref;
      }

      return {
        entrySnapshotId,
        exitSnapshotId,
        isGitRepo: true,
        changedFiles,
        unknownChanges: Boolean(entry.unknownChanges || exit.unknownChanges),
        unifiedDiff,
        ...(diffArtifactRef !== undefined ? { diffArtifactRef } : {}),
        caveats: [
          ...GIT_CAVEATS,
          ...this.captureCaveats(entrySnapshotId, exitSnapshotId),
          ...(truncated
            ? [`The patch was truncated at ${this.maxDiffBytes} bytes; the changed file list is complete.`]
            : []),
        ],
      };
    }

    const { changedFiles, unknownChanges, unifiedDiff } = this.collectNonGitChanges(
      entrySnapshotId,
      exitSnapshotId,
    );
    return {
      entrySnapshotId,
      exitSnapshotId,
      isGitRepo: false,
      changedFiles,
      unknownChanges,
      unifiedDiff: namesOnly ? "" : unifiedDiff,
      caveats: [
        "Files changed during the branch (NOT reverted).",
        NONGIT_CAVEAT,
      ],
    };
  }

  verifySnapshotObjects(snapshotId: string): { ok: true } | { ok: false; missing: string[] } {
    const entry = this.snapshots.get(snapshotId);
    if (entry === undefined) {
      return { ok: false, missing: [snapshotId] };
    }
    if (this.isGitRepo) {
      if (entry.treeSha === undefined) {
        return { ok: false, missing: [snapshotId] };
      }
      const missing = this.findMissingGitObjects([entry.treeSha]);
      return missing.length === 0 ? { ok: true } : { ok: false, missing };
    }
    const missing: string[] = [];
    for (const backup of this.getNonGitBackups(snapshotId)) {
      if (backup.status === "present" && backup.backupRelPath !== undefined) {
        const abs = resolve(this.store.sessionDir, backup.backupRelPath);
        if (!existsSync(abs)) missing.push(backup.backupRelPath);
      }
    }
    return missing.length === 0 ? { ok: true } : { ok: false, missing };
  }

  private findMissingGitObjects(shas: readonly string[]): string[] {
    const unique = [...new Set(shas.filter((sha) => sha.length > 0 && !/^0+$/.test(sha)))];
    if (unique.length === 0) return [];
    const { status, stdout, stderr } = this.runGit(["cat-file", "--batch-check"], {
      input: `${unique.join("\n")}\n`,
    });
    if (status !== 0) {
      throw new Error(`git cat-file failed: ${stderr.trim()}`);
    }
    const missing: string[] = [];
    for (const line of stdout.split("\n")) {
      const match = /^(\S+)\s+missing$/.exec(line.trim());
      if (match) missing.push(match[1]!);
    }
    return missing;
  }

  async restore(
    fromSnapshotId: string,
    toSnapshotId: string,
    options?: RestoreOptions,
  ): Promise<RestoreResult> {
    const from = this.snapshots.get(fromSnapshotId);
    const to = this.snapshots.get(toSnapshotId);
    if (!from || !to) throw new Error("The snapshots for this turn are missing");
    return this.isGitRepo
      ? this.restoreGit(from, to, options)
      : this.restoreTracked(from, to, options);
  }

  private restoreGit(
    from: SnapshotEntry,
    to: SnapshotEntry,
    options: RestoreOptions = {},
  ): RestoreResult {
    if (from.treeSha === undefined || to.treeSha === undefined) {
      throw new Error("Git snapshot missing treeSha");
    }
    const missingTrees = this.findMissingGitObjects([from.treeSha, to.treeSha]);
    if (missingTrees.length > 0) {
      throw new Error(
        `Cannot restore because git snapshot object(s) are missing (${missingTrees.join(", ")}). They may have been pruned by git gc.`,
      );
    }
    const skipped: RestoreResult["skipped"] = [];
    let rawChanges: GitChange[];
    try {
      rawChanges = this.listTreeEdits(from.treeSha, to.treeSha);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Cannot restore because git snapshot objects could not be read (${detail}). They may have been pruned by git gc.`,
      );
    }
    const changes = rawChanges.filter(({ path, from, to }) => {
      if (from.mode === SUBMODULE_MODE || to.mode === SUBMODULE_MODE) {
        skipped.push({ path, reason: "it is a submodule" });
        return false;
      }
      return true;
    });
    const requiredBlobs = changes
      .filter(({ to }) => to.mode !== ABSENT_MODE)
      .map(({ to }) => to.sha);
    const missingBlobs = this.findMissingGitObjects(requiredBlobs);
    if (missingBlobs.length > 0) {
      throw new Error(
        `Cannot restore because git object(s) required for target snapshot are missing (${listWithOverflow(missingBlobs)}). They may have been pruned by git gc.`,
      );
    }
    const conflictReason = options.conflictReason ?? EDITED_SINCE;
    const ready = options.force
      ? changes
      : (() => {
          const current = this.readCurrentFiles(changes.map(({ path }) => path));
          return changes.filter(({ path, from }) => {
            const { mode, sha } = current.get(path)!;
            if (mode === from.mode && (mode === ABSENT_MODE || sha === from.sha)) return true;
            skipped.push({ path, reason: conflictReason });
            return false;
          });
        })();
    const written = ready.filter(({ to }) => to.mode !== ABSENT_MODE).map(({ path }) => path);
    for (const { path, to } of ready) if (to.mode === ABSENT_MODE) this.removeFile(path);
    if (written.length > 0) this.checkOut(to.treeSha, written);
    return {
      restored: ready.map(({ path }) => path),
      skipped,
      hasUnknownChanges: Boolean(from.unknownChanges || to.unknownChanges),
    };
  }

  private listTreeEdits(fromTreeSha: string, toTreeSha: string): GitChange[] {
    if (fromTreeSha === toTreeSha) return [];
    const fields = this.requireGit([
      "diff-tree",
      "-r",
      "--raw",
      "--relative",
      "--no-renames",
      "--no-abbrev",
      "-z",
      fromTreeSha,
      toTreeSha,
    ]).split("\0");
    const changes: GitChange[] = [];
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const [fromMode, toMode, fromSha, toSha] = fields[index]!.slice(1).split(" ");
      changes.push({
        path: fields[index + 1]!,
        from: { mode: fromMode!, sha: fromSha! },
        to: { mode: toMode!, sha: toSha! },
      });
    }
    return changes;
  }

  private readCurrentFiles(paths: readonly string[]): Map<string, GitFile> {
    const files = new Map<string, GitFile>();
    const regular: string[] = [];
    for (const path of paths) {
      const absolute = resolve(this.store.projectRoot, path);
      const stat = lstatSync(absolute, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) {
        const hashed = this.runGit(["hash-object", "--stdin"], { input: readlinkSync(absolute) });
        files.set(path, { mode: SYMLINK_MODE, sha: hashed.stdout.trim() });
      } else if (stat?.isFile() && !path.includes("\n")) {
        files.set(path, { mode: stat.mode & 0o100 ? "100755" : "100644", sha: "" });
        regular.push(path);
      } else {
        files.set(path, { mode: stat ? "unsupported" : ABSENT_MODE, sha: "" });
      }
    }
    if (regular.length === 0) return files;
    const { status, stdout, stderr } = this.runGit(["hash-object", "--stdin-paths"], {
      input: `${regular.join("\n")}\n`,
    });
    if (status !== 0) throw new Error(`git hash-object failed: ${stderr.trim()}`);
    const hashes = stdout.trim().split("\n");
    for (const [index, path] of regular.entries()) files.get(path)!.sha = hashes[index]!;
    return files;
  }

  private checkOut(treeSha: string, paths: readonly string[]): void {
    const indexPath = resolve(this.store.sessionDir, "restore-index");
    const env = { ...this.buildGitEnv(), GIT_INDEX_FILE: indexPath };
    const run = (args: readonly string[], input?: string): void => {
      const { status, stderr } = this.runGit(args, { env, input });
      if (status !== 0) throw new Error(`git ${args[0]} failed: ${stderr.trim()}`);
    };
    rmSync(indexPath, { force: true });
    try {
      run(["read-tree", treeSha]);
      run(["checkout-index", "--force", "-z", "--stdin"], paths.join("\0"));
    } finally {
      rmSync(indexPath, { force: true });
    }
  }

  private removeFile(path: string): void {
    const root = resolve(this.store.projectRoot);
    const absolute = resolve(root, path);
    rmSync(absolute, { force: true });
    for (let parent = dirname(absolute); parent !== root; parent = dirname(parent)) {
      try {
        rmdirSync(parent);
      } catch {
        return;
      }
    }
  }

  private restoreTracked(
    from: SnapshotEntry,
    to: SnapshotEntry,
    options: RestoreOptions = {},
  ): RestoreResult {
    const fromIndex = this.snapshotOrder.indexOf(from.snapshotId);
    const toIndex = this.snapshotOrder.indexOf(to.snapshotId);
    const isUndo = fromIndex > toIndex;
    const windows = this.snapshotOrder.slice(
      Math.min(fromIndex, toIndex),
      Math.max(fromIndex, toIndex),
    );
    const edits = new Map<string, { before: SnapshotNonGitEntry; after: SnapshotNonGitEntry }>();
    for (const entry of windows.flatMap((id) => this.getNonGitBackups(id))) {
      edits.set(entry.relPath, { before: edits.get(entry.relPath)?.before ?? entry, after: entry });
    }
    const conflictReason = options.conflictReason ?? EDITED_SINCE;
    const result: RestoreResult = {
      restored: [],
      skipped: [],
      hasUnknownChanges: windows.some((id) => this.unknownSnapshots.has(id)),
    };
    const ready: {
      path: string;
      before: SnapshotNonGitEntry;
      after: SnapshotNonGitEntry;
      current: Buffer | undefined;
      currentSha: string | undefined;
      target: Buffer | undefined;
    }[] = [];
    for (const [path, { before, after }] of edits) {
      const absolute = resolve(this.store.projectRoot, path);
      const current = existsSync(absolute) ? readFileSync(absolute) : undefined;
      const currentSha = current && sha256Hex(current);
      if (isUndo) {
        if (before.status === "present" && before.backupRelPath !== undefined) {
          const backupAbs = resolve(this.store.sessionDir, before.backupRelPath);
          if (!existsSync(backupAbs)) {
            throw new Error(
              `Cannot restore "${path}": backup file is missing (${before.backupRelPath}).`,
            );
          }
        }
        const expected = after.postSha256;
        if (!options.force && currentSha !== expected) {
          result.skipped.push({ path, reason: conflictReason });
          continue;
        }
        ready.push({
          path,
          before,
          after,
          current,
          currentSha,
          target: this.readOriginal(before),
        });
      } else {
        const original = this.readOriginal(before);
        const expected = original && sha256Hex(original);
        if (!options.force && currentSha !== expected) {
          result.skipped.push({ path, reason: conflictReason });
          continue;
        }
        ready.push({
          path,
          before,
          after,
          current,
          currentSha,
          target: this.readBlob(after.postSha256),
        });
      }
    }
    for (const { path, current, currentSha, target } of ready) {
      const absolute = resolve(this.store.projectRoot, path);
      if (isUndo && current) this.saveBlob(currentSha!, current);
      if (target === undefined) this.removeFile(path);
      else {
        mkdirSync(dirname(absolute), { recursive: true });
        writeFileSync(absolute, target);
      }
      result.restored.push(path);
    }
    return result;
  }

  private readOriginal({ status, backupRelPath }: SnapshotNonGitEntry): Buffer | undefined {
    if (status === "absent" || backupRelPath === undefined) return undefined;
    return readFileSync(resolve(this.store.sessionDir, backupRelPath));
  }

  private blobPath(sha256: string): string {
    return resolve(this.nonGitRootDir, "blobs", sha256);
  }

  private saveBlob(sha256: string, content: Buffer): void {
    const target = this.blobPath(sha256);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    if (!existsSync(target)) writeFileSync(target, content, { mode: 0o600 });
  }

  private readBlob(sha256: string | undefined): Buffer | undefined {
    return sha256 === undefined ? undefined : readFileSync(this.blobPath(sha256));
  }

  async listChangedFiles(sinceSnapshotId: string): Promise<string[] | "unknown"> {
    const entry = this.snapshots.get(sinceSnapshotId);
    if (entry === undefined) {
      throw new Error(`Unknown snapshotId: "${sinceSnapshotId}"`);
    }

    if (this.isGitRepo) {
      if (entry.treeSha === undefined) {
        throw new Error("Git snapshot missing treeSha");
      }
      const { treeSha, isIncomplete } = this.captureGitTree();
      if (entry.unknownChanges || isIncomplete) return "unknown";
      return this.listTreeChanges(entry.treeSha, treeSha);
    }

    const startIdx = this.snapshotOrder.indexOf(sinceSnapshotId);
    const ids = startIdx !== -1 ? this.snapshotOrder.slice(startIdx) : [sinceSnapshotId];
    for (const id of ids) {
      if (this.unknownSnapshots.has(id)) {
        return "unknown";
      }
    }
    const seen = new Set<string>();
    for (const id of ids) {
      for (const b of this.getNonGitBackups(id)) {
        seen.add(b.relPath);
      }
    }
    return Array.from(seen);
  }
}
