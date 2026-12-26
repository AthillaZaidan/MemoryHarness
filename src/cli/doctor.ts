import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { describeCredential } from "../core/credentials.js";
import {
  detectSandboxSupport,
  normalizeSandboxConfig,
  type SandboxMode,
  type SandboxSupport,
} from "../core/sandbox.js";
import { loadConfig, type LoadedConfig } from "./config.js";
import {
  CLI_PROBE_TIMEOUT_MS,
  findApiVariable,
  pickOllamaModel,
  probeAgy,
  probeClaude,
  probeOllama,
  runCommand,
  type ProbeDependencies,
} from "./detect-lane.js";
import { style, type StyleName, type TermCaps } from "./ui/caps.js";
import { sanitizeLine } from "./ui/width.js";

export const MINIMUM_NODE_MAJOR = 26;

export type CheckStatus = "ok" | "warn" | "fail" | "off";

export interface DoctorCheck {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
}

export interface DoctorOptions extends ProbeDependencies {
  workspace: string;
  homeDir?: string;
  versions?: { node?: string; bun?: string };
  isWritable?: (directory: string) => boolean;
  loadConfig?: () => LoadedConfig;
  sandboxMode?: SandboxMode;
  sandboxSupport?: SandboxSupport;
}

const API_LANES = [
  { kind: "anthropic", label: "Anthropic API", variables: "ANTHROPIC_API_KEY" },
  { kind: "gemini", label: "Gemini API", variables: "GEMINI_API_KEY or GOOGLE_API_KEY" },
  { kind: "openai", label: "OpenAI API", variables: "OPENAI_API_KEY or OPENAI_BASE_URL" },
] as const;

export function canWriteDirectory(directory: string): boolean {
  let current = directory;
  for (;;) {
    const stats = statSync(current, { throwIfNoEntry: false });
    if (stats) {
      try {
        accessSync(current, constants.W_OK | constants.X_OK);
        return stats.isDirectory();
      } catch {
        return false;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function safely<T>(run: () => T, fallback: T): T {
  try {
    return run();
  } catch {
    return fallback;
  }
}

function checkRuntime(versions: { node?: string; bun?: string }): DoctorCheck {
  const base = { id: "runtime", label: "Runtime" };
  if (versions.bun) return { ...base, status: "ok", detail: `Bun ${versions.bun}` };
  const major = Number.parseInt(versions.node ?? "", 10);
  const isSupported = major >= MINIMUM_NODE_MAJOR;
  return {
    ...base,
    status: isSupported ? "ok" : "fail",
    detail: `Node ${versions.node ?? "unknown"}${isSupported ? "" : `; version ${MINIMUM_NODE_MAJOR} or later is required`}`,
  };
}

async function checkGit(dependencies: ProbeDependencies): Promise<DoctorCheck> {
  const { env = process.env, run = runCommand } = dependencies;
  const base = { id: "git", label: "Git" };
  const missing: DoctorCheck = {
    ...base,
    status: "warn",
    detail: "not found; file snapshots will be limited",
  };
  try {
    const result = await run("git", ["--version"], { timeoutMs: CLI_PROBE_TIMEOUT_MS, env });
    if (result.exitCode !== 0) return missing;
    return { ...base, status: "ok", detail: sanitizeLine(result.stdout) };
  } catch {
    return missing;
  }
}

function checkConfig(load: () => LoadedConfig): DoctorCheck {
  const base = { id: "config", label: "Config" };
  try {
    const { warnings, hasErrors } = load();
    if (warnings.length === 0) return { ...base, status: "ok", detail: "valid" };
    return { ...base, status: hasErrors ? "fail" : "warn", detail: warnings.join("; ") };
  } catch (error) {
    const detail = error instanceof Error ? sanitizeLine(error.message) : "cannot be loaded";
    return { ...base, status: "fail", detail };
  }
}

function checkSandbox(
  mode: SandboxMode,
  support: SandboxSupport,
): DoctorCheck {
  const base = { id: "sandbox", label: "Sandbox" };
  if (support.supported) {
    const location = support.path ? ` (${support.path})` : "";
    return {
      ...base,
      status: "ok",
      detail: `${support.backend}${location}; mode: ${mode}`,
    };
  }
  const reason = support.reason ?? "no OS sandbox backend available";
  return {
    ...base,
    status: mode === "off" ? "warn" : "fail",
    detail: `${reason}; mode: ${mode}`,
  };
}

function readConfiguredSandbox(load: () => LoadedConfig): SandboxMode {
  try {
    return normalizeSandboxConfig(load().user.sandbox) ?? "off";
  } catch {
    return "off";
  }
}

export async function runDoctor(options: DoctorOptions): Promise<DoctorReport> {
  const { workspace, homeDir = homedir(), isWritable = canWriteDirectory } = options;
  const { env = process.env, run, fetch, versions = process.versions } = options;
  const dependencies: ProbeDependencies = { env, run, fetch };
  const load = options.loadConfig ?? (() => loadConfig({ workspace, homeDir }));
  const activeSandbox = options.sandboxMode ?? readConfiguredSandbox(load);
  const sandboxSupport = options.sandboxSupport ?? detectSandboxSupport(process.platform, { env });
  const [git, isClaudeReady, isAgyReady, ollama] = await Promise.all([
    checkGit(dependencies),
    probeClaude(dependencies),
    probeAgy(dependencies),
    probeOllama(dependencies),
  ]);
  const isStateWritable = safely(() => isWritable(path.join(homeDir, ".memoryharness")), false);
  const ollamaModel = pickOllamaModel(ollama);
  const ollamaDetail = ollama.isReachable ? "running, but it has no chat model" : "not reachable";
  const lanes: DoctorCheck[] = [
    ...API_LANES.map(({ kind, label, variables }): DoctorCheck => {
      const variable = findApiVariable(kind, env);
      return {
        id: kind,
        label,
        status: variable ? "ok" : "off",
        detail: variable ? describeCredential(variable, env) : `run mh login ${kind}, or set ${variables}`,
      };
    }),
    {
      id: "claude-cli",
      label: "Claude CLI",
      status: isClaudeReady ? "ok" : "off",
      detail: isClaudeReady ? "signed in" : "not installed or not signed in; run mh login claude",
    },
    {
      id: "agy-cli",
      label: "Antigravity CLI",
      status: isAgyReady ? "ok" : "off",
      detail: isAgyReady ? "signed in" : "not installed or not signed in; run mh login agy",
    },
    {
      id: "ollama",
      label: "Ollama",
      status: ollamaModel ? "ok" : "off",
      detail: ollamaModel ? `running with ${sanitizeLine(ollamaModel)}` : ollamaDetail,
    },
  ];
  const hasRealLane = lanes.some(({ status }) => status === "ok");
  const checks: DoctorCheck[] = [
    checkRuntime(versions),
    git,
    checkSandbox(activeSandbox, sandboxSupport),
    {
      id: "state",
      label: "State directory",
      status: isStateWritable ? "ok" : "fail",
      detail: `~/.memoryharness is ${isStateWritable ? "" : "not "}writable`,
    },
    checkConfig(load),
    ...lanes,
    {
      id: "lanes",
      label: "Model access",
      status: hasRealLane ? "ok" : "fail",
      detail: hasRealLane
        ? "at least one real lane is ready"
        : "no real lane is ready; only the offline sim lane works",
    },
  ];
  return { ok: checks.every(({ status }) => status !== "fail"), checks };
}

const STATUS_VIEW: Readonly<
  Record<CheckStatus, { unicode: string; ascii: string; color: StyleName }>
> = {
  ok: { unicode: "✓", ascii: "+", color: "success" },
  warn: { unicode: "!", ascii: "!", color: "warning" },
  fail: { unicode: "✗", ascii: "x", color: "error" },
  off: { unicode: "–", ascii: "-", color: "muted" },
};

export function renderDoctorReport(
  { ok, checks }: DoctorReport,
  { caps }: { caps: TermCaps },
): string {
  const width = Math.max(...checks.map(({ label }) => label.length));
  const lines = checks.map(({ label, status, detail }) => {
    const { unicode, ascii, color } = STATUS_VIEW[status];
    const badge = style(caps, color, `${caps.unicode ? unicode : ascii} ${status.padEnd(4)}`);
    return `${badge}  ${label.padEnd(width)}  ${detail}`;
  });
  const verdict = ok
    ? style(caps, "success", "Ready to use.")
    : style(caps, "error", "Fix the failed checks above.");
  return [...lines, "", verdict].join("\n");
}
