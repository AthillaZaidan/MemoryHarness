import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { listSourceDirectories, type SourceScope } from "../customize/sources.js";

const ENTRY_FILE = /\.(?:mjs|js|ts|mts)$/;
const DECLARATION_FILE = /\.d\.m?ts$/;
const INDEX_FILES = ["index.ts", "index.mts", "index.js", "index.mjs"];
const MAX_TREE_FILES = 5_000;
const MAX_TREE_BYTES = 50 * 1_024 * 1_024;

export type PluginSetting = string | readonly [string, Record<string, unknown>];

export interface PluginSource {
  label: string;
  scope: SourceScope;
  options: Record<string, unknown>;
  filePath?: string;
  fingerprint?: string;
  problem?: string;
}

export interface PluginQuery {
  workspace: string;
  homeDir?: string;
  settings?: readonly PluginSetting[];
}

export function isPluginSettings(value: unknown): value is PluginSetting[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => {
      const [name, options, ...rest] = Array.isArray(entry) ? (entry as unknown[]) : [entry, {}];
      const hasOptions = typeof options === "object" && options !== null && !Array.isArray(options);
      return typeof name === "string" && name.trim() !== "" && hasOptions && rest.length === 0;
    })
  );
}

function hashTree(directory: string): string {
  const hash = createHash("sha256");
  let files = 0;
  let bytes = 0;
  const visit = (relative: string): void => {
    for (const name of readdirSync(path.join(directory, relative)).sort()) {
      const child = path.posix.join(relative, name);
      const filePath = path.join(directory, child);
      const info = statSync(filePath, { throwIfNoEntry: false });
      if (info?.isDirectory()) visit(child);
      if (!info?.isFile()) continue;
      files += 1;
      bytes += info.size;
      if (files > MAX_TREE_FILES || bytes > MAX_TREE_BYTES) {
        throw new Error("the plugin folder is too large to approve");
      }
      hash.update(`${child}\0${info.size}\0`).update(readFileSync(filePath));
    }
  };
  visit("");
  return hash.digest("hex");
}

function findIndex(directory: string): string | undefined {
  return INDEX_FILES.map((name) => path.join(directory, name)).find((file) => existsSync(file));
}

function listEntries(directory: string): string[] {
  return readdirSync(directory)
    .sort()
    .flatMap((name) => {
      const filePath = path.join(directory, name);
      const info = statSync(filePath, { throwIfNoEntry: false });
      if (info?.isDirectory()) return name === "node_modules" ? [] : (findIndex(filePath) ?? []);
      const isEntry = ENTRY_FILE.test(name) && !DECLARATION_FILE.test(name);
      return info?.isFile() && isEntry ? [filePath] : [];
    });
}

function findImportEntry(exports: unknown): string | undefined {
  if (typeof exports === "string") return exports;
  if (typeof exports !== "object" || exports === null) return undefined;
  const conditions = exports as Record<string, unknown>;
  for (const key of [".", "import", "node", "default"]) {
    const entry = findImportEntry(conditions[key]);
    if (entry) return entry;
  }
  return undefined;
}

function resolvePackage(name: string, base: string): string {
  const manifest = path.join(base, "node_modules", name, "package.json");
  if (!existsSync(manifest)) {
    throw new Error(`it is not installed; run npm install --prefix ${base} ${name}`);
  }
  const { exports } = JSON.parse(readFileSync(manifest, "utf8")) as { exports?: unknown };
  const entry = findImportEntry(exports);
  if (entry) return path.join(path.dirname(manifest), entry);
  return createRequire(path.join(base, "package.json")).resolve(name);
}

function resolveSetting(name: string, base: string): string {
  const expanded = name.startsWith("~/") ? path.join(path.dirname(base), name.slice(2)) : name;
  if (!expanded.startsWith(".") && !path.isAbsolute(expanded)) return resolvePackage(name, base);
  const target = path.resolve(base, expanded);
  const info = statSync(target, { throwIfNoEntry: false });
  const filePath = info?.isDirectory() ? findIndex(target) : info && target;
  if (!filePath) throw new Error("there is no plugin at this path");
  return filePath;
}

export function findPlugins({ workspace, homeDir = homedir(), settings = [] }: PluginQuery): PluginSource[] {
  const found: PluginSource[] = [];
  const directories = listSourceDirectories({ workspace, homeDir }, [".memoryharness"], "plugins");
  for (const { directory, label, scope } of directories.toReversed()) {
    try {
      const entries = listEntries(directory);
      const fingerprint = scope === "project" && entries.length > 0 ? hashTree(directory) : undefined;
      for (const filePath of entries) {
        const relative = path.relative(directory, filePath).split(path.sep).join("/");
        found.push({ label: `${label}/${relative}`, scope, options: {}, filePath, fingerprint });
      }
    } catch (error) {
      found.push({ label, scope, options: {}, problem: (error as Error).message });
    }
  }
  const base = path.join(homeDir, ".memoryharness");
  for (const setting of settings) {
    const [name, options] = typeof setting === "string" ? [setting, {}] : setting;
    const source: PluginSource = { label: name, scope: "user", options };
    try {
      found.push({ ...source, filePath: resolveSetting(name, base) });
    } catch (error) {
      found.push({ ...source, problem: (error as Error).message });
    }
  }
  return found;
}
