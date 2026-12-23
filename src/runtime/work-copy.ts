import { spawn } from "node:child_process";
import { existsSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const MAX_NEW_FILE_BYTES = 5 * 1024 * 1024;
const LAND_ATTEMPTS = 3;
const SHARED_DIRECTORIES: ReadonlySet<string> = new Set(["node_modules", ".venv", "venv"]);
const LOCAL_GIT_VARIABLES = /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|PREFIX|COMMON_DIR)$/;
const PATCH_FLAGS = [
  "--binary",
  "--full-index",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--no-renames",
  "--no-relative",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

interface GitOutcome {
  status: number | null;
  stdout: Buffer;
  stderr: string;
}

export interface CopySource {
  workspace: string;
  shared?: readonly string[];
}

export interface CopyChanges {
  files: readonly string[];
  summary: string;
  patchPath: string;
}

export type Landing = { conflicts: readonly string[] } | { files: readonly string[] };

function gitEnvironment(indexPath?: string): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(([name]) => !LOCAL_GIT_VARIABLES.test(name));
  const identity = { NAME: "mh", EMAIL: "mh@localhost" };
  return {
    ...Object.fromEntries(kept),
    ...Object.fromEntries(
      Object.entries(identity).flatMap(([name, value]) => [
        [`GIT_AUTHOR_${name}`, value],
        [`GIT_COMMITTER_${name}`, value],
      ]),
    ),
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    ...(indexPath ? { GIT_INDEX_FILE: indexPath } : {}),
  };
}

function runGit(
  cwd: string,
  args: readonly string[],
  { input, indexPath }: { input?: Buffer | string; indexPath?: string } = {},
): Promise<GitOutcome> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, env: gitEnvironment(indexPath), stdio: ["pipe", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.stdin.on("error", () => undefined);
    child.on("error", reject);
    child.on("close", (status) =>
      resolve({ status, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString("utf8") }),
    );
    child.stdin.end(input);
  });
}

async function readGit(...[cwd, args, options]: Parameters<typeof runGit>): Promise<Buffer> {
  const { status, stdout, stderr } = await runGit(cwd, args, options);
  if (status !== 0) throw new Error(`git ${args.find((arg) => !arg.startsWith("-"))} failed: ${stderr.trim()}`);
  return stdout;
}

const readLine = async (...args: Parameters<typeof runGit>): Promise<string> =>
  (await readGit(...args)).toString("utf8").trim();

const splitNames = (output: Buffer): string[] => output.toString("utf8").split("\0").filter(Boolean);

export async function findRepository(directory: string): Promise<string | undefined> {
  const { status, stdout } = await runGit(directory, ["rev-parse", "--show-toplevel"]);
  return status === 0 ? stdout.toString("utf8").trim() || undefined : undefined;
}

async function listLargeNewFiles(top: string): Promise<string[]> {
  const names = splitNames(await readGit(top, ["ls-files", "--others", "--exclude-standard", "-z"]));
  return names.filter((name) => (statSync(path.join(top, name), { throwIfNoEntry: false })?.size ?? 0) > MAX_NEW_FILE_BYTES);
}

async function captureTree(top: string, shared: readonly string[] = []): Promise<string> {
  const scratch = await mkdtemp(path.join(tmpdir(), "mh-index-"));
  try {
    const indexPath = path.join(scratch, "index");
    const ownIndex = path.resolve(top, await readLine(top, ["rev-parse", "--git-path", "index"]));
    if (existsSync(ownIndex)) await copyFile(ownIndex, indexPath);
    const excluded = [...shared, ...(await listLargeNewFiles(top))].map((name) => `:(exclude,top,literal)${name}`);
    const added = await runGit(
      top,
      ["-c", "core.splitIndex=false", "add", "-A", "--ignore-errors", "--pathspec-from-file=-", "--pathspec-file-nul"],
      { indexPath, input: [".", ...excluded].join("\0") },
    );
    if (added.status !== 0 && !/^error: /m.test(added.stderr)) throw new Error(`git add failed: ${added.stderr.trim()}`);
    return await readLine(top, ["write-tree"], { indexPath });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

const commitTree = (top: string, tree: string, parent: string | undefined): Promise<string> =>
  readLine(top, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", "mh: state of the workspace"]);

async function listSharedDirectories(top: string): Promise<string[]> {
  const ignored = await readGit(top, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
  return splitNames(ignored)
    .map((name) => name.replace(/\/$/, ""))
    .filter((name) => SHARED_DIRECTORIES.has(path.basename(name)));
}

async function linkShared(top: string, names: readonly string[], copy: string): Promise<string[]> {
  const linked: string[] = [];
  for (const name of new Set([...names, ...(await listSharedDirectories(top))])) {
    const target = path.join(copy, name);
    if (existsSync(target) || !statSync(path.join(top, name), { throwIfNoEntry: false })?.isDirectory()) continue;
    await mkdir(path.dirname(target), { recursive: true });
    symlinkSync(realpathSync(path.join(top, name)), target);
    linked.push(name);
  }
  return linked;
}

export class WorkCopy implements CopySource {
  readonly top: string;
  readonly workspace: string;
  readonly shared: readonly string[];
  private readonly source: CopySource;
  private base: string;

  private constructor(fields: { top: string; workspace: string; shared: readonly string[]; source: CopySource; base: string }) {
    this.top = fields.top;
    this.workspace = fields.workspace;
    this.shared = fields.shared;
    this.source = fields.source;
    this.base = fields.base;
  }

  static async create(source: CopySource, directory: string): Promise<WorkCopy> {
    const sourceTop = await findRepository(source.workspace);
    if (!sourceTop) {
      throw new Error("this workspace is not a git repository, so an agent cannot get its own copy; start it without copy");
    }
    const head = await runGit(sourceTop, ["rev-parse", "-q", "--verify", "HEAD"]);
    const parent = head.status === 0 ? head.stdout.toString("utf8").trim() : undefined;
    const base = await commitTree(sourceTop, await captureTree(sourceTop, source.shared), parent);
    await mkdir(path.dirname(directory), { recursive: true, mode: 0o700 });
    await rm(directory, { recursive: true, force: true });
    await readGit(sourceTop, [...NO_HOOKS, "worktree", "add", "--force", "--detach", directory, base]);
    const top = realpathSync(directory);
    const inside = path.relative(sourceTop, realpathSync(source.workspace));
    const workspace = path.join(top, inside);
    await mkdir(workspace, { recursive: true });
    return new WorkCopy({ top, workspace, base, source, shared: await linkShared(sourceTop, source.shared ?? [], top) });
  }

  get sharedRoots(): string[] {
    return this.shared.map((name) => realpathSync(path.join(this.top, name)));
  }

  async collect(): Promise<CopyChanges | undefined> {
    const final = await captureTree(this.top, this.shared);
    const files = splitNames(await readGit(this.top, ["diff", "--name-only", "--no-relative", "--no-renames", "-z", this.base, final]));
    if (files.length === 0) return undefined;
    const patchPath = `${this.top}.patch`;
    await writeFile(patchPath, await readGit(this.top, ["diff", ...PATCH_FLAGS, this.base, final]), { mode: 0o600 });
    const summary = await readLine(this.top, ["diff", "--shortstat", this.base, final]);
    return { files, summary, patchPath };
  }

  async land(): Promise<Landing> {
    const targetTop = (await findRepository(this.source.workspace))!;
    const finalTree = await captureTree(this.top, this.shared);
    const final = await commitTree(this.top, finalTree, this.base);
    let files: string[] = [];
    for (let attempt = 0; attempt < LAND_ATTEMPTS; attempt += 1) {
      const currentTree = await captureTree(targetTop, this.source.shared);
      const current = await commitTree(targetTop, currentTree, this.base);
      const merge = await runGit(targetTop, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", current, final]);
      const [merged = "", ...conflicts] = splitNames(merge.stdout);
      if (merge.status === 1) return { conflicts: [...new Set(conflicts)] };
      if (merge.status !== 0) throw new Error(`git merge-tree failed: ${merge.stderr.trim()}`);
      const patch = await readGit(targetTop, ["diff", ...PATCH_FLAGS, currentTree, merged]);
      files = splitNames(await readGit(targetTop, ["diff", "--name-only", "--no-relative", "--no-renames", "-z", currentTree, merged]));
      const applied =
        patch.length === 0 ? undefined : await runGit(targetTop, ["apply", "--whitespace=nowarn", "-"], { input: patch });
      if (!applied || applied.status === 0) {
        this.base = final;
        await rm(`${this.top}.patch`, { force: true });
        return { files };
      }
    }
    return { conflicts: files };
  }

  async remove(): Promise<void> {
    for (const name of this.shared) await rm(path.join(this.top, name), { force: true });
    const from = existsSync(this.source.workspace) ? this.source.workspace : this.top;
    await runGit(from, ["worktree", "remove", "--force", this.top]).catch(() => undefined);
    await rm(this.top, { recursive: true, force: true });
    await runGit(from, ["worktree", "prune"]).catch(() => undefined);
  }
}
