import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { PermissionGrantStore } from "./permission-policy.js";
import type { PermissionRule } from "./permission-rules.js";
import { resolveSessionDir } from "./session-store.js";

const FILE_VERSION = 1;

export function writePrivateJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, filePath);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function readJson(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

export function projectStatePath(projectRoot: string, name: string, baseDir?: string): string {
  return path.join(path.dirname(resolveSessionDir(projectRoot, "state", baseDir)), name);
}

function isGrant(value: unknown): value is PermissionRule {
  const { tool, pattern } = (value ?? {}) as Partial<Record<keyof PermissionRule, unknown>>;
  return typeof tool === "string" && typeof pattern === "string";
}

export class ProjectGrants implements PermissionGrantStore {
  private readonly filePath: string;
  private readonly projectRoot: string;

  constructor({ projectRoot, baseDir }: { projectRoot: string; baseDir?: string }) {
    this.projectRoot = projectRoot;
    this.filePath = projectStatePath(projectRoot, "permissions.json", baseDir);
  }

  list(): readonly PermissionRule[] {
    const { rules } = (readJson(this.filePath) ?? {}) as { rules?: unknown };
    if (!Array.isArray(rules)) return [];
    return rules
      .filter(isGrant)
      .map(({ tool, pattern }) => ({ tool, pattern, action: "allow" as const }));
  }

  add(rules: readonly PermissionRule[]): void {
    const kept = this.list();
    const isKnown = (rule: PermissionRule): boolean =>
      kept.some(({ tool, pattern }) => tool === rule.tool && pattern === rule.pattern);
    this.save([...kept, ...rules.filter((rule) => !isKnown(rule))]);
  }

  remove(index: number): PermissionRule | undefined {
    const rules = [...this.list()];
    const [removed] = rules.splice(index, 1);
    if (removed) this.save(rules);
    return removed;
  }

  private save(rules: readonly PermissionRule[]): void {
    writePrivateJson(this.filePath, {
      version: FILE_VERSION,
      projectRoot: this.projectRoot,
      rules: rules.map(({ tool, pattern }) => ({ tool, pattern })),
    });
  }
}
