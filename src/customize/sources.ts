import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isPathInside } from "../core/permissions.js";

export type SourceScope = "project" | "user";

export interface SourceDirectory {
  directory: string;
  label: string;
  scope: SourceScope;
  boundary: string | undefined;
}

export interface SourceFile {
  filePath: string;
  name: string;
  label: string;
  scope: SourceScope;
  content: string;
}

export interface SourceQuery {
  workspace: string;
  homeDir?: string;
}

export interface Loaded<T> {
  items: T[];
  warnings: string[];
}

const MAX_FILE_BYTES = 256 * 1_024;
const MAX_DEPTH = 4;

export function findGitRoot(directory: string): string | undefined {
  let current = path.resolve(directory);
  for (;;) {
    if (existsSync(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export function listProjectDirectories(workspace: string): string[] {
  const root = findGitRoot(workspace) ?? workspace;
  const directories = [root];
  for (const name of path.relative(root, workspace).split(path.sep).filter(Boolean)) {
    directories.push(path.join(directories.at(-1)!, name));
  }
  return directories;
}

export function listSourceDirectories(
  { workspace, homeDir = homedir() }: SourceQuery,
  parents: readonly string[],
  kind: string,
): SourceDirectory[] {
  const realWorkspace = realpathSync(workspace);
  const directories = listProjectDirectories(realWorkspace);
  const root = directories[0]!;
  const found: SourceDirectory[] = [];
  const add = (base: string, scope: SourceScope): void => {
    for (const parent of parents) {
      const directory = path.join(base, parent, kind);
      if (found.some((entry) => entry.directory === directory)) continue;
      if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) continue;
      const label =
        scope === "user"
          ? `~/${path.posix.join(parent, kind)}`
          : path.relative(root, directory).split(path.sep).join("/");
      found.push({ directory, label, scope, boundary: scope === "project" ? root : undefined });
    }
  };
  const user = realpathOf(homeDir);
  for (const directory of directories.toReversed()) if (directory !== user) add(directory, "project");
  add(user, "user");
  return found;
}

function realpathOf(directory: string): string {
  try {
    return realpathSync(directory);
  } catch {
    return directory;
  }
}

function readEntry(
  filePath: string,
  label: string,
  { scope, boundary }: SourceDirectory,
  name: string,
): SourceFile {
  if (boundary !== undefined && !isPathInside(boundary, realpathSync(filePath))) {
    throw new Error("ignored because it links outside the repository");
  }
  if (statSync(filePath).size > MAX_FILE_BYTES) throw new Error("ignored because it is over 256 KB");
  return { filePath, name, label, scope, content: readFileSync(filePath, "utf8") };
}

function describeFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  return code ? `cannot be read (${code})` : (error as Error).message;
}

export function readSourceFiles(
  sources: readonly SourceDirectory[],
  select: (relative: string) => string | undefined,
  { leafMarker }: { leafMarker?: string } = {},
): Loaded<SourceFile> {
  const items: SourceFile[] = [];
  const warnings: string[] = [];
  for (const source of sources) {
    const visit = (relative: string, depth: number): void => {
      const directory = path.join(source.directory, relative);
      const names = readdirSync(directory).sort();
      const isLeaf = leafMarker !== undefined && names.includes(leafMarker);
      for (const name of names) {
        const child = path.posix.join(relative, name);
        const filePath = path.join(source.directory, child);
        const info = statSync(filePath, { throwIfNoEntry: false });
        const isSource = info?.isDirectory() && !isLeaf && depth < MAX_DEPTH && name !== "node_modules";
        if (isSource) visit(child, depth + 1);
        const selected = info?.isFile() ? select(child) : undefined;
        if (selected === undefined) continue;
        const label = `${source.label}/${child}`;
        try {
          items.push(readEntry(filePath, label, source, selected));
        } catch (error) {
          warnings.push(`${label}: ${describeFailure(error)}`);
        }
      }
    };
    try {
      visit("", 0);
    } catch (error) {
      warnings.push(`${source.label}: ${describeFailure(error)}`);
    }
  }
  return { items, warnings };
}
