import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import type { PermissionDecision, PermissionPolicy, PermissionRequest } from "./types.js";

const AUTO_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "read_file",
  "grep",
  "glob",
  "unfold",
  "branch",
  "fold",
  "discard",
]);

const PROVIDER_KEY_NAMES: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
]);

export type PermissionPrompt = (req: PermissionRequest) => Promise<PermissionDecision>;

export class InteractivePermissionPolicy implements PermissionPolicy {
  private readonly prompt: PermissionPrompt;
  private readonly sessionAllowed = new Set<string>();

  constructor(prompt: PermissionPrompt) {
    this.prompt = prompt;
  }

  async check(req: PermissionRequest): Promise<PermissionDecision> {
    if (AUTO_ALLOWED_TOOLS.has(req.toolName)) return "allow";
    if (this.sessionAllowed.has(req.toolName)) return "allow_session";
    const decision = await this.prompt(req);
    if (decision === "allow_session") {
      this.sessionAllowed.add(req.toolName);
      return decision;
    }
    return decision === "allow" ? "allow" : "deny";
  }
}

export class AllowAllPermissionPolicy implements PermissionPolicy {
  async check(): Promise<PermissionDecision> {
    return "allow";
  }
}

export class DenyAllPermissionPolicy implements PermissionPolicy {
  async check(): Promise<PermissionDecision> {
    return "deny";
  }
}

export class WorkspaceEscapeError extends Error {
  constructor(targetPath: string, detail: string) {
    super(`Path ${JSON.stringify(targetPath)} ${detail}`);
    this.name = "WorkspaceEscapeError";
  }
}

function pathEntryExists(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

export function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function assertWithinWorkspace(workspaceRoot: string, targetPath: string): string {
  const realRoot = realpathSync(workspaceRoot);
  const requested = path.resolve(realRoot, targetPath);
  let existing = requested;
  const missing: string[] = [];
  while (!pathEntryExists(existing)) {
    missing.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  let realExisting: string;
  try {
    realExisting = realpathSync(existing);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new WorkspaceEscapeError(targetPath, "goes through a dangling symlink");
  }
  const resolved = path.join(realExisting, ...missing);
  if (!isPathInside(realRoot, resolved)) {
    throw new WorkspaceEscapeError(targetPath, "is outside the workspace");
  }
  return resolved;
}

export function sanitizeShellEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !PROVIDER_KEY_NAMES.has(key)));
}
