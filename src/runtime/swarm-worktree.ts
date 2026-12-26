import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import path from "node:path";

const SHARED_DIRECTORIES: ReadonlySet<string> = new Set(["node_modules", ".venv", "venv"]);
const LOCAL_GIT_VARIABLES = /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|PREFIX|COMMON_DIR)$/;
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];
const SWARM_BRANCH_PATTERN = /^swarm-[a-z0-9][a-z0-9_-]*$/;
const SWARM_BRANCH_CAPTURE = /^swarm-(.+)-[0-9a-f]{8}$/;
const MAX_SAFE_NAME_LENGTH = 48;

export type SwarmWorktreeErrorCode =
  | "NOT_GIT_REPO"
  | "UNBORN_HEAD"
  | "INVALID_BASE_REF"
  | "INVALID_NAME"
  | "UNSAFE_PATH"
  | "UNSAFE_BRANCH"
  | "GIT_FAILED";

export class SwarmWorktreeError extends Error {
  readonly code: SwarmWorktreeErrorCode;

  constructor(code: SwarmWorktreeErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SwarmWorktreeError";
    this.code = code;
  }
}

export interface SwarmWorktreeManagerOptions {
  projectRoot: string;
  sessionDir: string;
}

export interface CreateSwarmWorktreeOptions {
  name: string;
  baseRef?: string;
  linkDependencies?: boolean;
}

export interface SwarmWorktreeRecord {
  name: string;
  branch: string;
  path: string;
  baseSha: string;
  createdAt: string;
}

export interface SwarmWorktreeCommit {
  sha: string;
  subject: string;
}

export interface SwarmWorktreeStatus {
  exists: boolean;
  branch: string | null;
  headSha: string | null;
  baseSha: string | null;
  aheadCount: number;
  dirtyFiles: string[];
  commits: SwarmWorktreeCommit[];
}

export interface RemoveSwarmWorktreeOptions {
  deleteBranch?: boolean;
}

export interface ManagedSwarmWorktree {
  name: string | null;
  branch: string | null;
  path: string;
  headSha: string | null;
  exists: boolean;
  prunable: boolean;
}

interface GitOutcome {
  status: number | null;
  stdout: Buffer;
  stderr: string;
}

function gitEnvironment(): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(([name]) => !LOCAL_GIT_VARIABLES.test(name));
  return {
    ...Object.fromEntries(kept),
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
  };
}

function runGit(cwd: string, args: readonly string[]): Promise<GitOutcome> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, env: gitEnvironment(), stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (status) =>
      resolve({ status, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString("utf8") }),
    );
  });
}

async function readGit(cwd: string, args: readonly string[]): Promise<Buffer> {
  const { status, stdout, stderr } = await runGit(cwd, args);
  if (status !== 0) {
    const verb = args.find((arg) => !arg.startsWith("-")) ?? "command";
    throw new SwarmWorktreeError("GIT_FAILED", `git ${verb} failed: ${stderr.trim() || `exit code ${status}`}`);
  }
  return stdout;
}

async function findRepository(directory: string): Promise<string | undefined> {
  if (!existsSync(directory)) return undefined;
  try {
    const { status, stdout } = await runGit(directory, ["rev-parse", "--show-toplevel"]);
    if (status !== 0) return undefined;
    const top = stdout.toString("utf8").trim();
    return top ? realpathSync(top) : undefined;
  } catch {
    return undefined;
  }
}

function splitNull(output: Buffer): string[] {
  return output.toString("utf8").split("\0").filter(Boolean);
}

function sanitizeWorkerName(rawName: string): string {
  const trimmed = rawName.trim();
  if (trimmed.length === 0) {
    throw new SwarmWorktreeError("INVALID_NAME", "Swarm worker name must not be empty");
  }
  const sanitized = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, MAX_SAFE_NAME_LENGTH)
    .replace(/[-_]+$/g, "");
  return sanitized || "worker";
}

function generateBranchName(safeName: string): string {
  const shortId = randomBytes(4).toString("hex");
  return `swarm-${safeName}-${shortId}`;
}

function assertSafeSwarmBranch(branch: string): void {
  if (!SWARM_BRANCH_PATTERN.test(branch)) {
    throw new SwarmWorktreeError(
      "UNSAFE_BRANCH",
      `Refusing to delete branch "${branch}": managed swarm branches must start with "swarm-" and match ${SWARM_BRANCH_PATTERN}`,
    );
  }
}

/**
 * Resolves symlinks for the deepest existing ancestor of `targetPath` so that
 * containment checks stay accurate on platforms with symlinked temp roots
 * (e.g. macOS `/var` -> `/private/var`) and still catch symlink escapes.
 */
function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const missing: string[] = [];
  let cursor = resolved;
  while (true) {
    try {
      const stat = lstatSync(cursor);
      if (stat.isSymbolicLink()) {
        try {
          return path.join(realpathSync(cursor), ...missing);
        } catch {
          const linkTarget = path.resolve(path.dirname(cursor), readlinkSync(cursor));
          return path.join(linkTarget, ...missing);
        }
      }
      return path.join(realpathSync(cursor), ...missing);
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      missing.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isStrictlyInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

async function listSharedDirectories(repoRoot: string): Promise<string[]> {
  try {
    const ignored = await readGit(repoRoot, [
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
      "-z",
    ]);
    return splitNull(ignored)
      .map((name) => name.replace(/\/$/, ""))
      .filter((name) => SHARED_DIRECTORIES.has(path.basename(name)));
  } catch {
    return [];
  }
}

async function linkSharedDirectories(repoRoot: string, worktreePath: string): Promise<string[]> {
  const linked: string[] = [];
  const realWorktree = canonicalizePath(worktreePath);
  for (const relName of new Set(await listSharedDirectories(repoRoot))) {
    try {
      const sourcePath = path.join(repoRoot, relName);
      const targetPath = path.join(worktreePath, relName);
      const parentDir = path.dirname(targetPath);
      const canonicalParent = canonicalizePath(parentDir);
      if (canonicalParent !== realWorktree && !isStrictlyInside(realWorktree, canonicalParent)) {
        continue;
      }
      if (!statSync(sourcePath, { throwIfNoEntry: false })?.isDirectory()) continue;
      const existing = lstatSync(targetPath, { throwIfNoEntry: false });
      if (existing !== undefined) continue;
      mkdirSync(path.dirname(targetPath), { recursive: true });
      symlinkSync(realpathSync(sourcePath), targetPath);
      linked.push(relName);
    } catch {
      // Never fail worktree creation if a dependency symlink cannot be created.
    }
  }
  return linked;
}

function unlinkTopLevelSharedSymlinks(worktreePath: string): void {
  const stat = lstatSync(worktreePath, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return;
  for (const name of SHARED_DIRECTORIES) {
    const candidate = path.join(worktreePath, name);
    try {
      if (lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink()) {
        unlinkSync(candidate);
      }
    } catch {
      // Best-effort cleanup before worktree removal.
    }
  }
}

function parsePorcelainStatus(output: Buffer, worktreePath: string): string[] {
  const tokens = output.toString("utf8").split("\0");
  const dirtyFiles: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry) continue;
    const statusXY = entry.slice(0, 2);
    const statusX = entry[0];
    const filePath = entry.slice(3);
    if (filePath) {
      // Git ignores `node_modules/` only for real directories, not symlinks.
      // Exclude untracked symlinks created for shared dependency directories.
      const isSharedSymlink =
        statusXY === "??" &&
        SHARED_DIRECTORIES.has(path.basename(filePath)) &&
        lstatSync(path.join(worktreePath, filePath), { throwIfNoEntry: false })?.isSymbolicLink() === true;
      if (!isSharedSymlink) {
        dirtyFiles.push(filePath);
      }
    }
    if (statusX === "R" || statusX === "C") {
      i += 1;
    }
  }
  return dirtyFiles;
}

function parseCommitLog(output: Buffer): SwarmWorktreeCommit[] {
  const raw = output.toString("utf8");
  if (!raw) return [];
  const commits: SwarmWorktreeCommit[] = [];
  for (const record of raw.split("\x1e")) {
    const trimmed = record.replace(/^\n+|\n+$/g, "");
    if (!trimmed) continue;
    const sep = trimmed.indexOf("\0");
    if (sep === -1) continue;
    commits.push({
      sha: trimmed.slice(0, sep),
      subject: trimmed.slice(sep + 1),
    });
  }
  return commits;
}

function parseWorktreeList(output: Buffer): Array<{
  path: string;
  headSha: string | null;
  branch: string | null;
  prunable: boolean;
}> {
  const tokens = output.toString("utf8").split("\0");
  const entries: Array<{ path: string; headSha: string | null; branch: string | null; prunable: boolean }> = [];
  let current: { path: string; headSha: string | null; branch: string | null; prunable: boolean } | null = null;

  for (const token of tokens) {
    if (token.length === 0) {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }
    if (token.startsWith("worktree ")) {
      if (current) entries.push(current);
      current = { path: token.slice("worktree ".length), headSha: null, branch: null, prunable: false };
    } else if (current && token.startsWith("HEAD ")) {
      current.headSha = token.slice("HEAD ".length) || null;
    } else if (current && token.startsWith("branch ")) {
      const ref = token.slice("branch ".length);
      current.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref || null;
    } else if (current && (token === "prunable" || token.startsWith("prunable "))) {
      current.prunable = true;
    }
  }
  if (current) entries.push(current);
  return entries;
}

export class SwarmWorktreeManager {
  readonly projectRoot: string;
  readonly sessionDir: string;
  readonly worktreesDir: string;

  constructor(options: SwarmWorktreeManagerOptions) {
    this.projectRoot = path.resolve(options.projectRoot);
    this.sessionDir = path.resolve(options.sessionDir);
    this.worktreesDir = path.resolve(this.sessionDir, "swarm-worktrees");
  }

  private assertPathInsideWorktreesDir(candidatePath: string): string {
    if (candidatePath.includes("\0")) {
      throw new SwarmWorktreeError("UNSAFE_PATH", `Refusing path containing null byte: "${candidatePath}"`);
    }
    const managedRoot = path.resolve(this.worktreesDir);
    const resolvedCandidate = path.resolve(candidatePath);
    const canonicalRoot = canonicalizePath(managedRoot);
    const parentCanonical = canonicalizePath(path.dirname(resolvedCandidate));
    const leafCandidate = path.join(parentCanonical, path.basename(resolvedCandidate));
    const leafStat = lstatSync(leafCandidate, { throwIfNoEntry: false });
    if (leafStat?.isSymbolicLink()) {
      throw new SwarmWorktreeError(
        "UNSAFE_PATH",
        `Refusing symlink worktree path "${candidatePath}" inside managed worktrees directory "${managedRoot}"`,
      );
    }
    const canonicalCandidate = canonicalizePath(resolvedCandidate);
    if (!isStrictlyInside(canonicalRoot, canonicalCandidate)) {
      throw new SwarmWorktreeError(
        "UNSAFE_PATH",
        `Refusing to access path "${candidatePath}" outside managed worktrees directory "${managedRoot}"`,
      );
    }
    return canonicalCandidate;
  }

  private isInsideWorktreesDir(candidatePath: string): boolean {
    try {
      this.assertPathInsideWorktreesDir(candidatePath);
      return true;
    } catch {
      return false;
    }
  }

  private async requireRepoWithCommit(): Promise<string> {
    const repoRoot = await findRepository(this.projectRoot);
    if (!repoRoot) {
      throw new SwarmWorktreeError(
        "NOT_GIT_REPO",
        `Project root "${this.projectRoot}" is not a git repository`,
      );
    }
    const head = await runGit(repoRoot, ["rev-parse", "--verify", "-q", "HEAD"]);
    if (head.status !== 0 || !head.stdout.toString("utf8").trim()) {
      throw new SwarmWorktreeError(
        "UNBORN_HEAD",
        `Git repository "${repoRoot}" has no commits yet (unborn HEAD); make an initial commit before creating swarm worktrees`,
      );
    }
    return repoRoot;
  }

  async createWorktree(options: CreateSwarmWorktreeOptions): Promise<SwarmWorktreeRecord> {
    const trimmedName = options.name.trim();
    const safeName = sanitizeWorkerName(trimmedName);
    const baseRef = options.baseRef ?? "HEAD";
    const linkDependencies = options.linkDependencies ?? true;

    const repoRoot = await this.requireRepoWithCommit();

    const baseCheck = await runGit(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`]);
    const baseSha = baseCheck.stdout.toString("utf8").trim();
    if (baseCheck.status !== 0 || !baseSha) {
      throw new SwarmWorktreeError(
        "INVALID_BASE_REF",
        `Could not resolve baseRef "${baseRef}" to a commit in "${repoRoot}": ${baseCheck.stderr.trim()}`,
      );
    }

    mkdirSync(this.sessionDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.worktreesDir, { recursive: true, mode: 0o700 });

    const branch = generateBranchName(safeName);
    const rawWorktreePath = path.join(this.worktreesDir, branch);
    this.assertPathInsideWorktreesDir(rawWorktreePath);

    await readGit(repoRoot, [...NO_HOOKS, "worktree", "add", "-b", branch, rawWorktreePath, baseSha]);

    const worktreePath = realpathSync(rawWorktreePath);
    if (linkDependencies) {
      await linkSharedDirectories(repoRoot, worktreePath);
    }

    return {
      name: trimmedName,
      branch,
      path: worktreePath,
      baseSha,
      createdAt: new Date().toISOString(),
    };
  }

  async inspectWorktree(recordOrPath: SwarmWorktreeRecord | string): Promise<SwarmWorktreeStatus> {
    const worktreePath = typeof recordOrPath === "string" ? recordOrPath : recordOrPath.path;
    const knownBranch = typeof recordOrPath === "string" ? null : recordOrPath.branch;
    const knownBaseSha = typeof recordOrPath === "string" ? null : recordOrPath.baseSha;

    if (!existsSync(worktreePath)) {
      return {
        exists: false,
        branch: knownBranch,
        headSha: null,
        baseSha: knownBaseSha,
        aheadCount: 0,
        dirtyFiles: [],
        commits: [],
      };
    }

    const branchRes = await runGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const branch = branchRes.status === 0 ? branchRes.stdout.toString("utf8").trim() || null : null;

    const headRes = await runGit(worktreePath, ["rev-parse", "--verify", "-q", "HEAD"]);
    const headSha = headRes.status === 0 ? headRes.stdout.toString("utf8").trim() || null : null;

    let baseSha = knownBaseSha;
    if (baseSha === null && headSha !== null) {
      const repoRoot = await findRepository(this.projectRoot);
      if (repoRoot) {
        const mainHeadRes = await runGit(repoRoot, ["rev-parse", "--verify", "-q", "HEAD"]);
        const mainHead = mainHeadRes.status === 0 ? mainHeadRes.stdout.toString("utf8").trim() : "";
        if (mainHead) {
          const mergeBaseRes = await runGit(worktreePath, ["merge-base", "HEAD", mainHead]);
          if (mergeBaseRes.status === 0) {
            baseSha = mergeBaseRes.stdout.toString("utf8").trim() || null;
          }
        }
      }
    }

    const statusRes = await runGit(worktreePath, ["status", "--porcelain=v1", "-z", "-uall"]);
    const dirtyFiles = statusRes.status === 0 ? parsePorcelainStatus(statusRes.stdout, worktreePath) : [];

    let aheadCount = 0;
    let commits: SwarmWorktreeCommit[] = [];
    if (baseSha !== null && headSha !== null) {
      const range = `${baseSha}..${headSha}`;
      const countRes = await runGit(worktreePath, ["rev-list", "--count", range]);
      if (countRes.status === 0) {
        const parsed = Number.parseInt(countRes.stdout.toString("utf8").trim(), 10);
        aheadCount = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
      }
      const logRes = await runGit(worktreePath, ["log", "--format=%H%x00%s%x1e", range]);
      if (logRes.status === 0) {
        commits = parseCommitLog(logRes.stdout);
      }
    }

    return {
      exists: true,
      branch,
      headSha,
      baseSha,
      aheadCount,
      dirtyFiles,
      commits,
    };
  }

  async removeWorktree(
    record: Pick<SwarmWorktreeRecord, "path" | "branch">,
    options?: RemoveSwarmWorktreeOptions,
  ): Promise<void> {
    const deleteBranch = options?.deleteBranch ?? false;
    const safePath = this.assertPathInsideWorktreesDir(record.path);
    if (deleteBranch) {
      assertSafeSwarmBranch(record.branch);
    }

    unlinkTopLevelSharedSymlinks(safePath);

    const repoRoot = await findRepository(this.projectRoot);
    const gitCwd = repoRoot ?? (existsSync(safePath) ? safePath : undefined);
    let needsPrune = false;

    if (gitCwd) {
      const removeRes = await runGit(gitCwd, ["worktree", "remove", "--force", safePath]);
      if (removeRes.status !== 0) {
        needsPrune = true;
      }
    }

    if (existsSync(safePath) || lstatSync(safePath, { throwIfNoEntry: false }) !== undefined) {
      rmSync(safePath, { recursive: true, force: true });
      needsPrune = true;
    }

    if (needsPrune && repoRoot) {
      await runGit(repoRoot, ["worktree", "prune"]);
    }

    if (deleteBranch && repoRoot) {
      assertSafeSwarmBranch(record.branch);
      const refCheck = await runGit(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${record.branch}`]);
      if (refCheck.status === 0) {
        await readGit(repoRoot, ["branch", "-D", "--", record.branch]);
      }
    }
  }

  async listManagedWorktrees(): Promise<ManagedSwarmWorktree[]> {
    const repoRoot = await findRepository(this.projectRoot);
    if (!repoRoot) return [];

    const out = await readGit(repoRoot, ["worktree", "list", "--porcelain", "-z"]);
    const entries = parseWorktreeList(out);
    return entries
      .filter((entry) => this.isInsideWorktreesDir(entry.path))
      .map((entry) => {
        const match = entry.branch ? SWARM_BRANCH_CAPTURE.exec(entry.branch) : null;
        return {
          name: match?.[1] ?? null,
          branch: entry.branch,
          path: existsSync(entry.path) ? realpathSync(entry.path) : path.resolve(entry.path),
          headSha: entry.headSha,
          exists: existsSync(entry.path),
          prunable: entry.prunable,
        };
      });
  }

  async pruneStale(): Promise<void> {
    const repoRoot = await findRepository(this.projectRoot);
    if (!repoRoot) return;
    await readGit(repoRoot, ["worktree", "prune"]);
  }
}
