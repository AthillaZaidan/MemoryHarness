import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FileArtifactStore } from "../src/core/artifact-store.js";
import {
  WorkspaceSnapshotService,
  type WorkspaceSnapshotServiceOptions,
} from "../src/core/snapshot.js";
import {
  SCHEMA_VERSION,
  type SessionRecord,
  type SessionRecordInput,
  type SessionStore,
} from "../src/core/types.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMockStore(sessionDir: string, projectRoot: string): SessionStore {
  const records: SessionRecord[] = [];
  return {
    sessionId: "sess_snap",
    sessionDir,
    projectRoot,
    append<T extends SessionRecordInput>(
      record: T,
    ): Extract<SessionRecord, { kind: T["kind"] }> {
      const full = {
        ...record,
        schemaVersion: SCHEMA_VERSION,
        seq: records.length + 1,
        ts: "2026-12-22T00:00:00.000Z",
      } as unknown as Extract<SessionRecord, { kind: T["kind"] }>;
      records.push(full);
      return full;
    },
    getRecords: () => records,
    getLastSeq: () => records.length,
    getRecordsSince: (seq: number) => records.filter((r) => r.seq > seq),
    close: async () => {},
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initGitRepo(dir: string): void {
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test User"]);
  git(dir, ["config", "maintenance.auto", "false"]);
}

function listFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...listFilesRecursive(full));
    } else {
      out.push(full);
    }
  }
  return out.sort();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("WorkspaceSnapshotService (git)", () => {
  test("detects double-modified already-dirty file, add, delete, and leaves user .git untouched", async () => {
    const repoDir = createTempDir("mh-git-repo-");
    const sessionDir = createTempDir("mh-git-sess-");
    initGitRepo(repoDir);

    writeFileSync(join(repoDir, "tracked.txt"), "v0\n", "utf8");
    writeFileSync(join(repoDir, "remove-me.txt"), "bye\n", "utf8");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "initial"]);

    // Make tracked.txt already dirty BEFORE branch opens.
    writeFileSync(join(repoDir, "tracked.txt"), "dirty-v1\n", "utf8");

    const indexPath = join(repoDir, ".git", "index");
    const objectsDir = join(repoDir, ".git", "objects");
    const indexBytesBefore = readFileSync(indexPath);
    const objectsBefore = listFilesRecursive(objectsDir);

    const store = createMockStore(sessionDir, repoDir);
    const artifacts = new FileArtifactStore(store);
    const snapshots = new WorkspaceSnapshotService({ store, artifactStore: artifacts });

    const entry = await snapshots.capture("branch-entry");
    expect(entry.isGitRepo).toBe(true);
    expect(entry.treeSha).toMatch(/^[0-9a-f]{40}$/);

    // Double-modify already-dirty file, add new file, delete tracked file.
    writeFileSync(join(repoDir, "tracked.txt"), "dirty-v2\n", "utf8");
    writeFileSync(join(repoDir, "added.txt"), "new file\n", "utf8");
    unlinkSync(join(repoDir, "remove-me.txt"));

    expect(await snapshots.listChangedFiles(entry.snapshotId)).toEqual([
      "added.txt",
      "remove-me.txt",
      "tracked.txt",
    ]);

    const exit = await snapshots.capture("branch-exit");
    const diff = await snapshots.diff(entry.snapshotId, exit.snapshotId);
    expect(diff.isGitRepo).toBe(true);
    expect(diff.unknownChanges).toBe(false);
    expect(diff.changedFiles).toEqual(["added.txt", "remove-me.txt", "tracked.txt"]);
    expect(diff.unifiedDiff).toContain("dirty-v1");
    expect(diff.unifiedDiff).toContain("dirty-v2");
    expect(diff.unifiedDiff).toContain("new file");
    expect(diff.diffArtifactRef).toBe("out_1");
    expect(diff.caveats.some((c) => c.includes("NOT reverted"))).toBe(true);

    // Verify user's .git/index and .git/objects are completely untouched.
    expect(readFileSync(indexPath).equals(indexBytesBefore)).toBe(true);
    expect(listFilesRecursive(objectsDir)).toEqual(objectsBefore);
    expect(store.getRecords().filter((r) => r.kind === "snapshot_record").length).toBe(2);
  });

  test("works inside linked git worktrees where .git is a file", async () => {
    const mainRepo = createTempDir("mh-wt-main-");
    const wtDir = join(createTempDir("mh-wt-parent-"), "linked");
    const sessionDir = createTempDir("mh-wt-sess-");

    initGitRepo(mainRepo);
    writeFileSync(join(mainRepo, "a.txt"), "base\n", "utf8");
    git(mainRepo, ["add", "."]);
    git(mainRepo, ["commit", "-m", "base"]);
    git(mainRepo, ["worktree", "add", "-b", "wt-branch", wtDir]);

    expect(statSync(join(wtDir, ".git")).isFile()).toBe(true);

    const store = createMockStore(sessionDir, wtDir);
    const snapshots = new WorkspaceSnapshotService({ store });
    const s1 = await snapshots.capture("wt-entry");
    writeFileSync(join(wtDir, "a.txt"), "modified-in-wt\n", "utf8");
    const s2 = await snapshots.capture("wt-exit");

    const diff = await snapshots.diff(s1.snapshotId, s2.snapshotId);
    expect(diff.changedFiles).toEqual(["a.txt"]);
    expect(diff.unifiedDiff).toContain("modified-in-wt");
  });

  test("handles brand-new empty git repo with no index yet", async () => {
    const repoDir = createTempDir("mh-empty-git-");
    const sessionDir = createTempDir("mh-empty-sess-");
    initGitRepo(repoDir);
    expect(existsSync(join(repoDir, ".git", "index"))).toBe(false);

    const store = createMockStore(sessionDir, repoDir);
    const snapshots = new WorkspaceSnapshotService({ store });

    const s1 = await snapshots.capture("empty-entry");
    writeFileSync(join(repoDir, "first.txt"), "hello\n", "utf8");
    const s2 = await snapshots.capture("after-first");

    const diff = await snapshots.diff(s1.snapshotId, s2.snapshotId);
    expect(diff.changedFiles).toEqual(["first.txt"]);
    expect(diff.unifiedDiff).toContain("hello");
    expect(existsSync(join(repoDir, ".git", "index"))).toBe(false);
  });
});

describe("WorkspaceSnapshotService (git robustness)", () => {
  function setup(subdir = ".", options: Partial<WorkspaceSnapshotServiceOptions> = {}) {
    const repoDir = createTempDir("mh-robust-repo-");
    const sessionDir = createTempDir("mh-robust-sess-");
    initGitRepo(repoDir);
    writeFileSync(join(repoDir, "base.txt"), "base\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "base"]);
    const root = join(repoDir, subdir);
    mkdirSync(root, { recursive: true });
    const store = createMockStore(sessionDir, root);
    const snapshots = new WorkspaceSnapshotService({ store, ...options });
    return { repoDir, root, sessionDir, store, snapshots };
  }

  test("scopes a workspace subdirectory and hides sibling changes", async () => {
    const { repoDir, root, snapshots } = setup("packages/app");
    const entry = await snapshots.capture("entry");
    writeFileSync(join(root, "mine.txt"), "mine\n");
    writeFileSync(join(repoDir, "base.txt"), "sibling edit\n");
    writeFileSync(join(repoDir, "packages", "other.txt"), "sibling\n");
    expect(await snapshots.listChangedFiles(entry.snapshotId)).toEqual(["mine.txt"]);
    const exit = await snapshots.capture("exit");
    const diff = await snapshots.diff(entry.snapshotId, exit.snapshotId);
    expect(diff.changedFiles).toEqual(["mine.txt"]);
    expect(diff.unifiedDiff).toContain("+++ b/mine.txt");
    expect(diff.unifiedDiff).not.toContain("sibling");
  });

  test("records caveats for unborn nested repos and unreadable files", async () => {
    const { root, snapshots } = setup();
    const entry = await snapshots.capture("entry");
    mkdirSync(join(root, "nested"));
    git(join(root, "nested"), ["init"]);
    writeFileSync(join(root, "nested", "inner.txt"), "x\n");
    writeFileSync(join(root, "secret.txt"), "x\n");
    chmodSync(join(root, "secret.txt"), 0o000);
    writeFileSync(join(root, "visible.txt"), "x\n");
    const exit = await snapshots.capture("exit");
    const { changedFiles, caveats } = await snapshots.diff(entry.snapshotId, exit.snapshotId);
    expect(changedFiles).toEqual(["visible.txt"]);
    const caveat = caveats.find((item) => item.startsWith("Some paths could not be captured"))!;
    expect(caveat).toContain("nested/");
    expect(caveat).toContain("secret.txt");
  });

  test("reuses the side index and skips git add while nothing changed", async () => {
    const { repoDir, root, sessionDir, snapshots } = setup();
    writeFileSync(join(root, "untracked.txt"), "one\n");
    const first = await snapshots.capture("first");
    const sideIndex = join(sessionDir, "side-index");
    const inode = statSync(sideIndex).ino;
    const written = readFileSync(sideIndex);
    const mainIndex = join(repoDir, ".git", "index");
    const hiddenIndex = `${mainIndex}.hidden`;
    renameSync(mainIndex, hiddenIndex);
    try {
      expect((await snapshots.capture("same")).treeSha).toBe(first.treeSha!);
      expect(statSync(sideIndex).ino).toBe(inode);
      expect(readFileSync(sideIndex).equals(written)).toBe(true);
      writeFileSync(join(root, "untracked.txt"), "two\n");
      expect(await snapshots.listChangedFiles(first.snapshotId)).toEqual(["untracked.txt"]);
      unlinkSync(join(root, "untracked.txt"));
      expect(await snapshots.listChangedFiles(first.snapshotId)).toEqual(["untracked.txt"]);
    } finally {
      renameSync(hiddenIndex, mainIndex);
    }
  });

  test("rebuilds a corrupt side index and clears a stale lock", async () => {
    const { root, sessionDir, snapshots } = setup();
    const entry = await snapshots.capture("entry");
    writeFileSync(join(sessionDir, "side-index"), "garbage");
    writeFileSync(join(sessionDir, "side-index.lock"), "");
    writeFileSync(join(root, "new.txt"), "x\n");
    expect(await snapshots.listChangedFiles(entry.snapshotId)).toEqual(["new.txt"]);
  });

  test("skips oversized untracked files but keeps files the user tracks", async () => {
    const { repoDir, root, sessionDir, snapshots } = setup(".", { maxUntrackedBytes: 100 });
    writeFileSync(join(root, "tracked.txt"), "small\n");
    git(repoDir, ["add", "tracked.txt"]);
    writeFileSync(join(root, "growing.log"), "small\n");
    const entry = await snapshots.capture("entry");
    const big = "x".repeat(200);
    for (const name of ["tracked.txt", "growing.log", "bi[g] file.bin"]) {
      writeFileSync(join(root, name), big);
    }
    writeFileSync(join(root, "small.txt"), "x\n");
    const exit = await snapshots.capture("exit");
    const { changedFiles, caveats } = await snapshots.diff(entry.snapshotId, exit.snapshotId);
    expect(changedFiles).toEqual(["small.txt", "tracked.txt"]);
    expect(caveats.find((item) => item.startsWith("Untracked files over 100 bytes"))).toContain(
      "bi[g] file.bin; growing.log",
    );
    const { mtimeMs } = statSync(join(sessionDir, "side-index"));
    expect((await snapshots.capture("again")).treeSha).toBe(exit.treeSha!);
    expect(statSync(join(sessionDir, "side-index")).mtimeMs).toBe(mtimeMs);
  });

  test("does not copy a sparse 300 MB untracked file into the session", async () => {
    const { root, sessionDir, snapshots } = setup();
    writeFileSync(join(root, "dump.bin"), "");
    truncateSync(join(root, "dump.bin"), 300 * 1024 * 1024);
    const entry = await snapshots.capture("entry");
    expect(await snapshots.listChangedFiles(entry.snapshotId)).toEqual([]);
    const stored = listFilesRecursive(sessionDir).reduce(
      (total, file) => total + statSync(file).size,
      0,
    );
    expect(stored).toBeLessThan(1024 * 1024);
  });

  test("namesOnly lists changed files without a patch or artifact", async () => {
    const { root, store } = setup();
    const artifactStore = new FileArtifactStore(store);
    const service = new WorkspaceSnapshotService({ store, artifactStore });
    const entry = await service.capture("entry");
    writeFileSync(join(root, "new.txt"), "x\n");
    const exit = await service.capture("exit");
    const ids = [entry.snapshotId, exit.snapshotId] as const;
    const names = await service.diff(...ids, { namesOnly: true });
    expect(names).toMatchObject({ changedFiles: ["new.txt"], unifiedDiff: "" });
    expect(names.diffArtifactRef).toBeUndefined();
    expect(artifactStore.list()).toEqual([]);
    expect((await service.diff(...ids)).diffArtifactRef).toBe("out_1");
  });

  test("reports unknown changes when the parent repo ignores the workspace", async () => {
    const { repoDir, root, store, snapshots } = setup("ignored");
    writeFileSync(join(repoDir, ".gitignore"), "ignored/\n");
    const entry = await snapshots.capture("entry");
    writeFileSync(join(root, "a.txt"), "x\n");
    expect(await snapshots.listChangedFiles(entry.snapshotId)).toBe("unknown");
    const exit = await snapshots.capture("exit");
    const ids = [entry.snapshotId, exit.snapshotId] as const;
    expect((await snapshots.diff(...ids)).unknownChanges).toBe(true);
    const restarted = new WorkspaceSnapshotService({ store });
    expect((await restarted.diff(...ids)).unknownChanges).toBe(true);
  });

  test("lists 12k new files with long names", async () => {
    const { root, snapshots } = setup();
    const entry = await snapshots.capture("entry");
    const dir = join(root, "d".repeat(100));
    mkdirSync(dir);
    for (let index = 0; index < 12_000; index += 1) {
      writeFileSync(join(dir, `${index}-${"n".repeat(40)}`), "");
    }
    const exit = await snapshots.capture("exit");
    const { changedFiles } = await snapshots.diff(entry.snapshotId, exit.snapshotId);
    expect(changedFiles).toHaveLength(12_000);
  }, 60_000);

  test("caps a 30 MB patch at a line boundary and discloses it", async () => {
    const { root, snapshots } = setup();
    const entry = await snapshots.capture("entry");
    writeFileSync(join(root, "huge.txt"), `${"é".repeat(49)}\n`.repeat(310_000));
    const exit = await snapshots.capture("exit");
    const { changedFiles, unifiedDiff, caveats } = await snapshots.diff(
      entry.snapshotId,
      exit.snapshotId,
    );
    expect(changedFiles).toEqual(["huge.txt"]);
    expect(Buffer.byteLength(unifiedDiff)).toBeLessThanOrEqual(5 * 1024 * 1024 + 100);
    expect(unifiedDiff).toMatch(/é\n\[patch truncated after \d+ bytes\]\n$/);
    expect(caveats.some((item) => item.includes("truncated"))).toBe(true);
  }, 60_000);

  test("summarizes binary changes instead of embedding them", async () => {
    const { root, snapshots } = setup();
    const entry = await snapshots.capture("entry");
    writeFileSync(join(root, "blob.bin"), Buffer.alloc(100_000, "a\0b"));
    const exit = await snapshots.capture("exit");
    const { unifiedDiff } = await snapshots.diff(entry.snapshotId, exit.snapshotId);
    expect(unifiedDiff).toContain("Binary files /dev/null and b/blob.bin differ");
    expect(unifiedDiff.length).toBeLessThan(500);
  });
});

describe("WorkspaceSnapshotService (non-git)", () => {
  test("tracks multi-branch baselines, absent new files, and discloses non-git caveat", async () => {
    const workDir = createTempDir("mh-nongit-work-");
    const sessionDir = createTempDir("mh-nongit-sess-");
    writeFileSync(join(workDir, "existing.txt"), "original\n", "utf8");

    const store = createMockStore(sessionDir, workDir);
    const snapshots = new WorkspaceSnapshotService({ store });
    expect(snapshots.getIsGitRepo()).toBe(false);

    // Branch 1 edits existing file and creates a brand-new file.
    const s1 = await snapshots.capture("b1-entry");
    const bExisting = snapshots.recordNonGitBeforeEdit(s1.snapshotId, "existing.txt");
    expect(bExisting.status).toBe("present");
    expect(bExisting.backupRelPath).toBeDefined();
    writeFileSync(join(workDir, "existing.txt"), "edited-1\n", "utf8");
    // Second edit in same window must preserve original baseline backup.
    snapshots.recordNonGitBeforeEdit(s1.snapshotId, "existing.txt");
    writeFileSync(join(workDir, "existing.txt"), "edited-2\n", "utf8");
    snapshots.recordNonGitAfterEdit(s1.snapshotId, "existing.txt");

    const bNew = snapshots.recordNonGitBeforeEdit(s1.snapshotId, "created.txt");
    expect(bNew.status).toBe("absent");
    writeFileSync(join(workDir, "created.txt"), "brand new\n", "utf8");
    const bNewAfter = snapshots.recordNonGitAfterEdit(s1.snapshotId, "created.txt");
    expect(bNewAfter?.postSha256).toMatch(/^[0-9a-f]{64}$/);

    // Original backup still holds "original\n".
    expect(readFileSync(resolve(sessionDir, bExisting.backupRelPath!), "utf8")).toBe("original\n");

    const s2 = await snapshots.capture("b1-exit");
    const diff1 = await snapshots.diff(s1.snapshotId, s2.snapshotId);
    expect(diff1.isGitRepo).toBe(false);
    expect(diff1.changedFiles).toEqual(["existing.txt", "created.txt"]);
    expect(diff1.caveats.some((c) => c.includes("non-git workspace: shell side effects not snapshotted"))).toBe(true);

    // Branch 2 gets its own isolated baseline where existing.txt starts as "edited-2\n".
    const s3 = await snapshots.capture("b2-entry");
    const b2Existing = snapshots.recordNonGitBeforeEdit(s3.snapshotId, "existing.txt");
    expect(b2Existing.backupRelPath).not.toBe(bExisting.backupRelPath);
    expect(readFileSync(resolve(sessionDir, b2Existing.backupRelPath!), "utf8")).toBe("edited-2\n");

    // Marking CLI turn unknown changes causes listChangedFiles to return "unknown".
    snapshots.markUnknownChanges(s3.snapshotId);
    expect(await snapshots.listChangedFiles(s3.snapshotId)).toBe("unknown");
  });

  test("persists the unknown changes flag across restarts", async () => {
    const workDir = createTempDir("mh-unknown-work-");
    const store = createMockStore(createTempDir("mh-unknown-sess-"), workDir);
    const service = new WorkspaceSnapshotService({ store });
    const entry = await service.capture("entry");
    service.recordNonGitBeforeEdit(entry.snapshotId, "a.txt");
    service.markUnknownChanges();
    service.markUnknownChanges();
    expect(store.getRecords()).toHaveLength(2);
    expect(store.getRecords().at(-1)).toMatchObject({
      kind: "snapshot_record",
      snapshotId: entry.snapshotId,
      unknownChanges: true,
      nonGitBackups: [{ relPath: "a.txt", status: "absent" }],
    });
    store.append({ kind: "snapshot_record", snapshotId: entry.snapshotId, isGitRepo: false });

    const restarted = new WorkspaceSnapshotService({ store });
    expect(await restarted.listChangedFiles(entry.snapshotId)).toBe("unknown");
    const exit = await restarted.capture("exit");
    const ids = [entry.snapshotId, exit.snapshotId] as const;
    expect((await restarted.diff(...ids)).unknownChanges).toBe(true);
    expect((await restarted.diff(...ids, { namesOnly: true })).unknownChanges).toBe(true);
    expect(await restarted.listChangedFiles(exit.snapshotId)).toEqual([]);

    restarted.markUnknownChanges(exit.snapshotId);
    const last = await restarted.capture("last");
    expect(await restarted.listChangedFiles(last.snapshotId)).toEqual([]);
  });

  test("marks without a prior capture and keeps the latest window last", async () => {
    const store = createMockStore(createTempDir("mh-mark-sess-"), createTempDir("mh-mark-work-"));
    const service = new WorkspaceSnapshotService({ store });
    service.markUnknownChanges();
    expect(store.getRecords().at(-1)).toMatchObject({ snapshotId: "snap_1", unknownChanges: true });
    await service.capture("second");
    const third = await service.capture("third");
    service.markUnknownChanges("snap_2");
    expect(store.getRecords().at(-1)).toMatchObject({ snapshotId: third.snapshotId });
    expect(await service.listChangedFiles("snap_2")).toBe("unknown");
    expect(await service.listChangedFiles(third.snapshotId)).toEqual([]);
    expect(() => service.markUnknownChanges("snap_99")).toThrow("Unknown snapshotId");
  });
});
