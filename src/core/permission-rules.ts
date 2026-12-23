import { analyzeShell, normalizeShellSegment, splitWords } from "./shell-syntax.js";
import type { PermissionRequest } from "./types.js";

export type RuleAction = "allow" | "ask" | "deny";

export interface PermissionRule {
  tool: string;
  pattern: string;
  action: RuleAction;
}

export interface RuleLayers {
  user: readonly PermissionRule[];
  workspace: readonly PermissionRule[];
  grants: readonly PermissionRule[];
}

const ACTIONS: ReadonlySet<unknown> = new Set(["allow", "ask", "deny"]);

const COMMAND_ARITY: Readonly<Record<string, number>> = {
  brew: 2,
  bun: 2,
  "bun run": 3,
  cargo: 2,
  composer: 2,
  docker: 2,
  "docker compose": 3,
  dotnet: 2,
  gh: 3,
  git: 2,
  go: 2,
  gradle: 2,
  kubectl: 2,
  make: 2,
  mvn: 2,
  npm: 2,
  "npm run": 3,
  pip: 2,
  pnpm: 2,
  "pnpm run": 3,
  poetry: 2,
  terraform: 2,
  uv: 2,
  "uv run": 3,
  yarn: 2,
  "yarn run": 3,
};

const EXACT_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  "bash",
  "bunx",
  "chmod",
  "chown",
  "curl",
  "dd",
  "deno",
  "eval",
  "find",
  "kill",
  "killall",
  "launchctl",
  "mkfs",
  "node",
  "npx",
  "osascript",
  "perl",
  "php",
  "pkill",
  "python",
  "python3",
  "rm",
  "ruby",
  "sh",
  "source",
  "ssh",
  "systemctl",
  "wget",
  "zsh",
]);

const wildcardCache = new Map<string, RegExp>();

function toWildcard(pattern: string): RegExp {
  const cached = wildcardCache.get(pattern);
  if (cached) return cached;
  const hasOptionalTail = pattern.endsWith(" *");
  const body = hasOptionalTail ? pattern.slice(0, -2) : pattern;
  const source = [...body]
    .map((char) => {
      if (char === "*") return ".*";
      if (char === "?") return ".";
      return char.replace(/[.+^${}()|[\]\\]/, "\\$&");
    })
    .join("");
  const compiled = new RegExp(`^${source}${hasOptionalTail ? "(?: .*)?" : ""}$`, "s");
  wildcardCache.set(pattern, compiled);
  return compiled;
}

export function matchesWildcard(pattern: string, value: string): boolean {
  return pattern === "*" || pattern === value || toWildcard(pattern).test(value);
}

export function parsePermissionRules(value: unknown): PermissionRule[] | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const rules: PermissionRule[] = [];
  for (const [tool, setting] of Object.entries(value)) {
    if (!tool.trim()) return undefined;
    if (ACTIONS.has(setting)) {
      rules.push({ tool, pattern: "*", action: setting as RuleAction });
      continue;
    }
    if (typeof setting !== "object" || setting === null || Array.isArray(setting)) return undefined;
    for (const [pattern, action] of Object.entries(setting)) {
      if (!pattern.trim() || !ACTIONS.has(action)) return undefined;
      rules.push({ tool, pattern, action: action as RuleAction });
    }
  }
  return rules;
}

function findAction(
  rules: readonly PermissionRule[],
  toolName: string,
  subjects: readonly string[],
): RuleAction | undefined {
  return rules.findLast(
    ({ tool, pattern }) =>
      matchesWildcard(tool, toolName) &&
      subjects.some((subject) => matchesWildcard(pattern, subject)),
  )?.action;
}

function isCommandPrefix(pattern: string): boolean {
  return pattern.endsWith(" *") && suggestCommandPattern(pattern.slice(0, -2)) === pattern;
}

function isGranted(grants: readonly PermissionRule[], toolName: string, subjects: readonly string[]): boolean {
  return grants.some(({ tool, pattern }) => {
    if (tool !== toolName) return false;
    if (toolName === "run_shell" ? isCommandPrefix(pattern) : pattern === "*") {
      return subjects.some((subject) => matchesWildcard(pattern, subject));
    }
    return subjects.includes(pattern);
  });
}

function decide(layers: RuleLayers, tool: string, subjects: readonly string[]): RuleAction | undefined {
  const user = findAction(layers.user, tool, subjects);
  const workspace = findAction(layers.workspace, tool, subjects);
  if (user === "deny" || workspace === "deny") return "deny";
  if (isGranted(layers.grants, tool, subjects)) return "allow";
  if (user === "ask" || workspace === "ask") return "ask";
  return user;
}

export function evaluateRules(
  layers: RuleLayers,
  { toolName, target, subjects = [target] }: PermissionRequest,
): RuleAction | undefined {
  if (toolName !== "run_shell") return decide(layers, toolName, subjects);
  const { segments, isOpaque, writesFiles } = analyzeShell(target);
  const actions = segments.map((segment) => {
    const action = decide(layers, toolName, [segment]);
    const normalized = decide(layers, toolName, [normalizeShellSegment(segment)]);
    if (action === "deny" || normalized === "deny") return "deny";
    if (action === "ask" || normalized === "ask") return "ask";
    return action;
  });
  if (actions.includes("deny")) return "deny";
  if (layers.grants.some(({ tool, pattern }) => tool === toolName && pattern === target)) {
    return "allow";
  }
  if (actions.includes("ask")) return "ask";
  const isAllowed = actions.length > 0 && actions.every((action) => action === "allow");
  return isAllowed && !isOpaque && !writesFiles ? "allow" : undefined;
}

function suggestCommandPattern(segment: string): string {
  const words = splitWords(segment);
  const [name = ""] = words;
  if (EXACT_ONLY_COMMANDS.has(name) || /[=/~$*?[\]]/.test(name)) return segment;
  const arity = COMMAND_ARITY[words.slice(0, 2).join(" ")] ?? COMMAND_ARITY[name] ?? 1;
  const prefix = words.slice(0, arity);
  if (prefix.slice(1).some((word) => word.startsWith("-") || /[\s*?]/.test(word))) return segment;
  return `${prefix.join(" ")} *`;
}

export function suggestGrants({
  toolName,
  target,
  subjects,
}: PermissionRequest): readonly PermissionRule[] {
  const grant = (pattern: string): PermissionRule => ({ tool: toolName, pattern, action: "allow" });
  if (toolName === "edit_file") return [grant("*")];
  if (toolName !== "run_shell") return (subjects ?? ["*"]).map(grant);
  const { segments, isOpaque, writesFiles } = analyzeShell(target);
  if (isOpaque || writesFiles || segments.length === 0) return [grant(target)];
  return [...new Set(segments.map(suggestCommandPattern))].map(grant);
}
