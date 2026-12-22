import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, isAbsolute, relative, resolve } from "node:path";
import type {
  ArtifactStore,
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

interface GitPaths {
  indexPath: string;
  objectsDir: string;
}

export interface WorkspaceSnapshotServiceOptions {
  store: SessionStore;
  artifactStore?: ArtifactStore;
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

export class WorkspaceSnapshotService implements SnapshotService {
  private readonly store: SessionStore;
  private readonly artifactStore?: ArtifactStore;
  private readonly isGitRepo: boolean;
  private readonly gitPaths: GitPaths | null;
  private readonly sideIndexPath: string;
  private readonly sideObjectsDir: string;
  private readonly nonGitRootDir: string;

  private readonly snapshots = new Map<string, SnapshotEntry>();
  private readonly snapshotOrder: string[] = [];
  private readonly nonGitBackupsBySnapshot = new Map<string, Map<string, SnapshotNonGitEntry>>();
  private readonly unknownSnapshots = new Set<string>();
  private counter = 0;

  constructor(options: WorkspaceSnapshotServiceOptions) {
    this.store = options.store;
    this.artifactStore = options.artifactStore;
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
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (inside !== "true") {
        return null;
      }

      const rawIndex = execFileSync("git", ["rev-parse", "--git-path", "index"], {
        cwd: this.store.projectRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();

      const rawObjects = execFileSync("git", ["rev-parse", "--git-path", "objects"], {
        cwd: this.store.projectRoot,
        encoding: "utf8",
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
      };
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
      GIT_INDEX_FILE: this.sideIndexPath,
      GIT_OBJECT_DIRECTORY: this.sideObjectsDir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates.join(delimiter),
    };
  }

  private captureGitTree(): string {
    if (this.gitPaths === null) {
      throw new Error("Not a git repository");
    }
    mkdirSync(this.sideObjectsDir, { recursive: true, mode: 0o700 });

    // Start from user's index copy if it exists; otherwise start from empty temp index.
    if (existsSync(this.gitPaths.indexPath)) {
      copyFileSync(this.gitPaths.indexPath, this.sideIndexPath);
    } else if (existsSync(this.sideIndexPath)) {
      unlinkSync(this.sideIndexPath);
    }

    const env = this.buildGitEnv();
    execFileSync("git", ["add", "-A"], {
      cwd: this.store.projectRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const treeSha = execFileSync("git", ["write-tree"], {
      cwd: this.store.projectRoot,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();

    return treeSha;
  }

  private runGitDiffTree(
    entryTreeSha: string,
    exitTreeSha: string,
  ): { changedFiles: string[]; unifiedDiff: string } {
    if (entryTreeSha === exitTreeSha) {
      return { changedFiles: [], unifiedDiff: "" };
    }
    const env = this.buildGitEnv();
    const rawNames = execFileSync(
      "git",
      ["diff-tree", "-r", "--name-only", "--no-renames", "-z", entryTreeSha, exitTreeSha],
      {
        cwd: this.store.projectRoot,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const changedFiles = rawNames
      .split("\0")
      .filter((name) => name.length > 0);

    const unifiedDiff = execFileSync(
      "git",
      [
        "diff-tree",
        "-r",
        "-p",
        "--no-ext-diff",
        "--no-textconv",
        "--binary",
        entryTreeSha,
        exitTreeSha,
      ],
      {
        cwd: this.store.projectRoot,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 20 * 1024 * 1024,
      },
    );

    return { changedFiles, unifiedDiff };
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

  /**
   * Marks a non-git snapshot window as having unknown changes (e.g. after a CLI turn).
   */
  markUnknownChanges(snapshotId: string): void {
    this.unknownSnapshots.add(snapshotId);
  }

  getNonGitBackups(snapshotId: string): SnapshotNonGitEntry[] {
    const bucket = this.nonGitBackupsBySnapshot.get(snapshotId);
    if (bucket === undefined) {
      return [];
    }
    return Array.from(bucket.values());
  }

  async capture(_label: string): Promise<SnapshotEntry> {
    const snapshotId = this.nextSnapshotId();

    if (this.isGitRepo) {
      const treeSha = this.captureGitTree();
      const rec = this.store.append({
        kind: "snapshot_record",
        snapshotId,
        isGitRepo: true,
        treeSha,
      });
      const entry: SnapshotEntry = {
        snapshotId: rec.snapshotId,
        isGitRepo: true,
        treeSha: rec.treeSha,
      };
      this.snapshots.set(snapshotId, entry);
      this.snapshotOrder.push(snapshotId);
      return entry;
    }

    // Non-git fallback: persist snapshot marker (backups attach to their window snapshotId).
    const backups = this.getNonGitBackups(snapshotId);
    const rec = this.store.append({
      kind: "snapshot_record",
      snapshotId,
      isGitRepo: false,
      ...(backups.length > 0 ? { nonGitBackups: backups } : {}),
    });
    const entry: SnapshotEntry = {
      snapshotId: rec.snapshotId,
      isGitRepo: false,
      ...(rec.nonGitBackups !== undefined ? { nonGitBackups: rec.nonGitBackups } : {}),
    };
    this.snapshots.set(snapshotId, entry);
    this.snapshotOrder.push(snapshotId);
    return entry;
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

  async diff(entrySnapshotId: string, exitSnapshotId: string): Promise<SnapshotDiffResult> {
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
      const { changedFiles, unifiedDiff } = this.runGitDiffTree(entry.treeSha, exit.treeSha);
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
        unknownChanges: false,
        unifiedDiff,
        ...(diffArtifactRef !== undefined ? { diffArtifactRef } : {}),
        caveats: [...GIT_CAVEATS],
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
      unifiedDiff,
      caveats: [
        "Files changed during the branch (NOT reverted).",
        NONGIT_CAVEAT,
      ],
    };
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
      const currentTree = this.captureGitTree();
      return this.runGitDiffTree(entry.treeSha, currentTree).changedFiles;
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
