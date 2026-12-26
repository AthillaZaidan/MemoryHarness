import { ProjectTrust } from "../core/project-trust.js";
import { HookRunner, type HookStatus, type HookView } from "../runtime/hooks.js";
import { loadConfig, readHooksConfig } from "./config.js";
import { style, type StyleName, type TermCaps } from "./ui/caps.js";
import { sanitizeLine } from "./ui/width.js";

const STATUS_TEXT: Readonly<Record<HookStatus, readonly [string, StyleName]>> = {
  ready: ["ready", "success"],
  untrusted: ["needs your approval", "warning"],
};

export interface HookRunnerSetup {
  projectRoot: string;
  homeDir?: string;
  baseDir?: string;
  env?: NodeJS.ProcessEnv;
}

export function createHookRunner(setup: HookRunnerSetup): HookRunner {
  const { projectRoot, homeDir, baseDir, env } = setup;
  const { user, workspace } = loadConfig({ workspace: projectRoot, homeDir });
  const parsed = readHooksConfig({ user, workspace });
  return new HookRunner({
    workspace: projectRoot,
    trust: new ProjectTrust({ projectRoot, baseDir }),
    userHooks: parsed.user.hooks,
    workspaceHooks: parsed.workspace.hooks,
    workspaceFingerprint: parsed.workspace.fingerprint,
    env,
  });
}

export function describeHookProblems(hooks: readonly HookView[]): string[] {
  const waiting = hooks.filter(({ status }) => status === "untrusted");
  if (waiting.length === 0) return [];
  const count = waiting.length;
  const label = count === 1 ? "1 shell hook" : `${count} shell hooks`;
  return [
    `This repository defines ${label} in .memoryharness.json. Inspect them, then approve with /hooks trust.`,
  ];
}

export function renderHooks(hooks: readonly HookView[], caps: TermCaps): string {
  if (hooks.length === 0) {
    return "No hooks configured. Add a \"hooks\" object in ~/.memoryharness/config.json or .memoryharness.json.";
  }
  const lines = hooks.map(({ event, command, match, tool, timeoutMs, scope, status }) => {
    const [text, color] = STATUS_TEXT[status];
    const filters = [
      ...(tool ? [`tool=${sanitizeLine(tool)}`] : []),
      ...(match ? [`match=${sanitizeLine(match)}`] : []),
      `timeout=${Math.round(timeoutMs / 1_000 * 10) / 10}s`,
      scope,
    ].join(", ");
    const head = [style(caps, "bold", event), style(caps, color, text), style(caps, "muted", `(${filters})`)].join("  ");
    return `${head}\n  ${sanitizeLine(command)}`;
  });
  const isWaiting = hooks.some(({ status }) => status === "untrusted");
  return [
    ...lines,
    ...(isWaiting
      ? ["", "Workspace hooks run shell commands on your machine. Read .memoryharness.json, then approve them with /hooks trust."]
      : []),
  ].join("\n");
}
