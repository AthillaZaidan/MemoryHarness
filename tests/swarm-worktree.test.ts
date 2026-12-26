import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  SwarmWorktreeError,
  SwarmWorktreeManager,
  type SwarmWorktreeRecord,
} from "../src/runtime/swarm-worktree.js";

let base: string;
let repo: string;
let sessionDir: string;
let manager: SwarmWorktreeManager;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const write = (root: string, relPath: string, content: string): void => {
  const full = path.join(root, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
};

const read = (root: string, relPath: string): string => readFileSync(path.join(root, relPath), "utf8");

function branchExists(branch: string): boolean {
  try {
    execFileSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo });
    return true;
  } catch {
    return false;
  }
}

function initRepo(dir: string, { commit = true }: { commit?: boolean } = {}): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test User");
  if (commit) {
    write(dir, ".gitignore", "node_modules/\n.venv/\n");
    write(dir, "README.md", "# test repo\n");
    write(dir, "src/index.ts", "export const value = 1;\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "initial commit");
  }
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "mh-swarm-wt-")));
  repo = path.join(base, "repo");
  sessionDir = path.join(base, "session");
  initRepo(repo);
  manager = new SwarmWorktreeManager({ projectRoot: repo, sessionDir });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("SwarmWorktreeManager", () => {
  test("creates a persistent worktree branch without modifying main repo HEAD, branch, or working tree", async () => {
    const mainHeadBefore = git(repo, "rev-parse", "HEAD");
    const mainBranchBefore = git(repo, "symbolic-ref", "--short", "HEAD");
    const mainStatusBefore = git(repo, "status", "--porcelain");

    write(repo, "staged.txt", "keep staged\n");
    git(repo, "add", "staged.txt");
    const mainStagedBefore = git(repo, "diff", "--cached", "--name-only");

    const record = await manager.createWorktree({ name: "Worker Alpha / #1" });

    expect(record.name).toBe("Worker Alpha / #1");
    expect(record.branch).toMatch(/^swarm-worker-alpha-1-[0-9a-f]{8}$/);
    expect(record.baseSha).toBe(mainHeadBefore);
    expect(record.path).toBe(path.join(sessionDir, "swarm-worktrees", record.branch));
    expect(existsSync(record.path)).toBe(true);
    expect(Number.isNaN(Date.parse(record.createdAt))).toBe(false);
    expect(statSync(manager.worktreesDir).mode & 0o777).toBe(0o700);
    expect(statSync(sessionDir).mode & 0o777).toBe(0o700);

    // Worker commits inside its persistent worktree.
    write(record.path, "src/worker.ts", "export const worker = true;\n");
    git(record.path, "config", "user.email", "worker@example.com");
    git(record.path, "config", "user.name", "Worker");
    git(record.path, "add", "src/worker.ts");
    git(record.path, "commit", "-qm", "feat: add worker module");

    // Main repository stays untouched.
    expect(git(repo, "rev-parse", "HEAD")).toBe(mainHeadBefore);
    expect(git(repo, "symbolic-ref", "--short", "HEAD")).toBe(mainBranchBefore);
    expect(git(repo, "diff", "--cached", "--name-only")).toBe(mainStagedBefore);
    expect(existsSync(path.join(repo, "src/worker.ts"))).toBe(false);
    expect(mainStatusBefore).toBe("");
    expect(branchExists(record.branch)).toBe(true);
  });

  test("creates worktree from an explicit baseRef and sanitizes empty-punctuation names", async () => {
    const firstSha = git(repo, "rev-parse", "HEAD");
    write(repo, "second.txt", "second\n");
    git(repo, "add", "second.txt");
    git(repo, "commit", "-qm", "second commit");

    const record = await manager.createWorktree({ name: "///", baseRef: firstSha });
    expect(record.branch).toMatch(/^swarm-worker-[0-9a-f]{8}$/);
    expect(record.baseSha).toBe(firstSha);
    expect(existsSync(path.join(record.path, "second.txt"))).toBe(false);
  });

  test("inspectWorktree reports aheadCount, commits, and dirty files accurately", async () => {
    const record = await manager.createWorktree({ name: "parser" });

    const clean = await manager.inspectWorktree(record);
    expect(clean.exists).toBe(true);
    expect(clean.branch).toBe(record.branch);
    expect(clean.headSha).toBe(record.baseSha);
    expect(clean.baseSha).toBe(record.baseSha);
    expect(clean.aheadCount).toBe(0);
    expect(clean.dirtyFiles).toEqual([]);
    expect(clean.commits).toEqual([]);

    write(record.path, "a.txt", "one\n");
    git(record.path, "add", "a.txt");
    git(record.path, "commit", "-qm", "feat: first worker commit");
    const firstCommitSha = git(record.path, "rev-parse", "HEAD");

    write(record.path, "b.txt", "two\n");
    git(record.path, "add", "b.txt");
    git(record.path, "commit", "-qm", "feat: second worker commit");
    const secondCommitSha = git(record.path, "rev-parse", "HEAD");

    // Leave both a modified tracked file, an untracked file, and a rename.
    write(record.path, "README.md", "# modified\n");
    write(record.path, "notes/todo.txt", "untracked\n");
    git(record.path, "mv", "a.txt", "a-renamed.txt");

    const status = await manager.inspectWorktree(record);
    expect(status.exists).toBe(true);
    expect(status.branch).toBe(record.branch);
    expect(status.headSha).toBe(secondCommitSha);
    expect(status.baseSha).toBe(record.baseSha);
    expect(status.aheadCount).toBe(2);
    expect(status.commits).toEqual([
      { sha: secondCommitSha, subject: "feat: second worker commit" },
      { sha: firstCommitSha, subject: "feat: first worker commit" },
    ]);
    expect(status.dirtyFiles.sort()).toEqual(["README.md", "a-renamed.txt", "notes/todo.txt"]);

    // Also works when inspected by path alone.
    const byPath = await manager.inspectWorktree(record.path);
    expect(byPath.exists).toBe(true);
    expect(byPath.branch).toBe(record.branch);
    expect(byPath.baseSha).toBe(record.baseSha);
    expect(byPath.aheadCount).toBe(2);
    expect(byPath.commits).toHaveLength(2);
  });

  test("symlinks ignored dependency directories when present and respects linkDependencies: false", async () => {
    write(repo, "node_modules/pkg/index.js", "module.exports = 42;\n");
    write(repo, ".venv/bin/python", "#!/bin/sh\n");
    write(repo, "packages/app/node_modules/sub/index.js", "export const ok = true;\n");

    const linked = await manager.createWorktree({ name: "builder" });
    expect(lstatSync(path.join(linked.path, "node_modules")).isSymbolicLink()).toBe(true);
    expect(lstatSync(path.join(linked.path, ".venv")).isSymbolicLink()).toBe(true);
    expect(lstatSync(path.join(linked.path, "packages/app/node_modules")).isSymbolicLink()).toBe(true);
    expect(read(linked.path, "node_modules/pkg/index.js")).toBe("module.exports = 42;\n");

    // Ignored symlinks do not pollute dirtyFiles.
    const status = await manager.inspectWorktree(linked);
    expect(status.dirtyFiles).toEqual([]);

    const unlinked = await manager.createWorktree({ name: "bare", linkDependencies: false });
    expect(existsSync(path.join(unlinked.path, "node_modules"))).toBe(false);
    expect(existsSync(path.join(unlinked.path, ".venv"))).toBe(false);

    // Removing the worktree preserves the main repository's node_modules.
    await manager.removeWorktree(linked, { deleteBranch: true });
    expect(read(repo, "node_modules/pkg/index.js")).toBe("module.exports = 42;\n");
    expect(existsSync(path.join(repo, ".venv/bin/python"))).toBe(true);
  });

  test("removeWorktree keeps branch by default and deletes swarm-* branch when deleteBranch is true", async () => {
    const kept = await manager.createWorktree({ name: "keep-branch" });
    write(kept.path, "keep.txt", "keep\n");
    git(kept.path, "add", "keep.txt");
    git(kept.path, "commit", "-qm", "keep me");
    const keptCommit = git(kept.path, "rev-parse", "HEAD");

    await manager.removeWorktree(kept);
    expect(existsSync(kept.path)).toBe(false);
    expect(branchExists(kept.branch)).toBe(true);
    expect(git(repo, "rev-parse", kept.branch)).toBe(keptCommit);

    const missingStatus = await manager.inspectWorktree(kept);
    expect(missingStatus.exists).toBe(false);
    expect(missingStatus.headSha).toBeNull();
    expect(missingStatus.aheadCount).toBe(0);
    expect(missingStatus.dirtyFiles).toEqual([]);
    expect(missingStatus.commits).toEqual([]);

    const deleted = await manager.createWorktree({ name: "drop-branch" });
    await manager.removeWorktree(deleted, { deleteBranch: true });
    expect(existsSync(deleted.path)).toBe(false);
    expect(branchExists(deleted.branch)).toBe(false);

    // Removing an already-removed worktree is idempotent.
    await expect(manager.removeWorktree(deleted, { deleteBranch: true })).resolves.toBeUndefined();
  });

  test("safety guards refuse paths outside swarm-worktrees, symlinks, and non-swarm branches", async () => {
    const outsideDir = path.join(base, "outside");
    mkdirSync(outsideDir, { recursive: true });
    write(outsideDir, "precious.txt", "do not delete\n");

    const record = await manager.createWorktree({ name: "guarded" });

    // Path outside swarm-worktrees/
    const outsideRecord: SwarmWorktreeRecord = {
      ...record,
      path: outsideDir,
    };
    await expect(manager.removeWorktree(outsideRecord, { deleteBranch: true })).rejects.toMatchObject({
      name: "SwarmWorktreeError",
      code: "UNSAFE_PATH",
    });
    expect(existsSync(path.join(outsideDir, "precious.txt"))).toBe(true);

    // Path traversal escaping swarm-worktrees/
    await expect(
      manager.removeWorktree({ path: path.join(manager.worktreesDir, "..", "outside"), branch: record.branch }),
    ).rejects.toMatchObject({
      name: "SwarmWorktreeError",
      code: "UNSAFE_PATH",
    });

    // The swarm-worktrees directory itself must not be removed.
    await expect(
      manager.removeWorktree({ path: manager.worktreesDir, branch: record.branch }),
    ).rejects.toMatchObject({
      name: "SwarmWorktreeError",
      code: "UNSAFE_PATH",
    });

    // Symlink placed inside swarm-worktrees/ pointing outside must be rejected.
    const evilLink = path.join(manager.worktreesDir, "swarm-evil-deadbeef");
    symlinkSync(outsideDir, evilLink);
    await expect(
      manager.removeWorktree({ path: evilLink, branch: "swarm-evil-deadbeef" }),
    ).rejects.toMatchObject({
      name: "SwarmWorktreeError",
      code: "UNSAFE_PATH",
    });
    expect(existsSync(path.join(outsideDir, "precious.txt"))).toBe(true);
    rmSync(evilLink, { force: true });

    // Non-swarm branch (e.g. main) must NEVER be deleted, and worktree stays intact on refusal.
    for (const unsafeBranch of ["main", "master", "feature/foo", "swarm", "swarm-", "-D", "swarm-a b"]) {
      await expect(
        manager.removeWorktree({ path: record.path, branch: unsafeBranch }, { deleteBranch: true }),
      ).rejects.toMatchObject({
        name: "SwarmWorktreeError",
        code: "UNSAFE_BRANCH",
      });
    }
    expect(branchExists("main")).toBe(true);
    expect(existsSync(record.path)).toBe(true);
  });

  test("listManagedWorktrees only returns entries inside sessionDir/swarm-worktrees and pruneStale clears deleted ones", async () => {
    // Unrelated worktree outside sessionDir.
    const otherWt = path.join(base, "external-wt");
    git(repo, "worktree", "add", "-b", "external-branch", otherWt, "HEAD");

    const w1 = await manager.createWorktree({ name: "one" });
    const w2 = await manager.createWorktree({ name: "two" });

    const listed = await manager.listManagedWorktrees();
    expect(listed.map((w) => w.branch).sort()).toEqual([w1.branch, w2.branch].sort());
    expect(listed.map((w) => w.name).sort()).toEqual(["one", "two"]);
    expect(listed.every((w) => w.exists && !w.prunable)).toBe(true);

    // Manually delete w2 directory to simulate a stale worktree, then prune.
    rmSync(w2.path, { recursive: true, force: true });
    const beforePrune = await manager.listManagedWorktrees();
    expect(beforePrune.find((w) => w.branch === w2.branch)?.exists).toBe(false);

    await manager.pruneStale();
    const afterPrune = await manager.listManagedWorktrees();
    expect(afterPrune.map((w) => w.branch)).toEqual([w1.branch]);
    expect(existsSync(otherWt)).toBe(true);
  });

  test("throws structured errors for non-git directory, unborn repo, invalid baseRef, and empty name", async () => {
    const plainDir = path.join(base, "plain");
    mkdirSync(plainDir, { recursive: true });
    const plainMgr = new SwarmWorktreeManager({ projectRoot: plainDir, sessionDir });

    await expect(plainMgr.createWorktree({ name: "alpha" })).rejects.toMatchObject({
      name: "SwarmWorktreeError",
      code: "NOT_GIT_REPO",
    });
    expect(await plainMgr.listManagedWorktrees()).toEqual([]);
    await expect(plainMgr.pruneStale()).resolves.toBeUndefined();

    const unbornDir = path.join(base, "unborn");
    initRepo(unbornDir, { commit: false });
    const unbornMgr = new SwarmWorktreeManager({ projectRoot: unbornDir, sessionDir });
    await expect(unbornMgr.createWorktree({ name: "alpha" })).rejects.toMatchObject({
      name: "SwarmWorktreeError",
      code: "UNBORN_HEAD",
    });

    await expect(manager.createWorktree({ name: "alpha", baseRef: "refs/heads/does-not-exist" })).rejects.toMatchObject({
      name: "SwarmWorktreeError",
      code: "INVALID_BASE_REF",
    });

    await expect(manager.createWorktree({ name: "   " })).rejects.toBeInstanceOf(SwarmWorktreeError);
    await expect(manager.createWorktree({ name: "   " })).rejects.toMatchObject({
      code: "INVALID_NAME",
    });
  });
});
