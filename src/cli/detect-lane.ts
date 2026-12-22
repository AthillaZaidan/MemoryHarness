import { execFile } from "node:child_process";
import type { UserConfig, WorkspaceConfig } from "./config.js";
import { DEFAULT_MODELS, isLaneKind, resolveLaneTarget, type LaneKind } from "./repl.js";

export const CLI_PROBE_TIMEOUT_MS = 3_000;
export const OLLAMA_PROBE_TIMEOUT_MS = 300;
export const OLLAMA_URL = "http://127.0.0.1:11434";

export function ollamaUrl(env: NodeJS.ProcessEnv = process.env): string {
  const host = env["OLLAMA_HOST"]?.trim();
  if (!host) return OLLAMA_URL;
  const hasScheme = /^https?:\/\//i.test(host);
  const address = host.startsWith(":") ? `127.0.0.1${host}` : host;
  try {
    const url = new URL(hasScheme ? address : `http://${address}`);
    if (!hasScheme && !/:\d+\/?$/.test(address)) url.port = "11434";
    if (url.hostname === "0.0.0.0" || url.hostname === "[::]") url.hostname = "127.0.0.1";
    return url.href.replace(/\/+$/, "");
  } catch {
    return OLLAMA_URL;
  }
}

const OLLAMA_SHOW_TIMEOUT_MS = 3_000;

export function ollamaBaseUrl(env?: NodeJS.ProcessEnv): string {
  return `${ollamaUrl(env)}/v1`;
}

export async function ollamaSupportsImages(baseUrl: string, model: string): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl.replace(/\/v1\/?$/, "")}/api/show`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(OLLAMA_SHOW_TIMEOUT_MS),
    });
    const { capabilities } = (await response.json()) as { capabilities?: unknown };
    return Array.isArray(capabilities) && capabilities.includes("vision");
  } catch {
    return false;
  }
}

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export type RunCommand = (
  command: string,
  args: readonly string[],
  options: { timeoutMs: number; env: NodeJS.ProcessEnv },
) => Promise<CommandResult>;

export type FetchLike = (
  url: string,
  init: { signal: AbortSignal },
) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

export interface ProbeDependencies {
  env?: NodeJS.ProcessEnv;
  run?: RunCommand;
  fetch?: FetchLike;
}

export interface DetectLaneOptions extends ProbeDependencies {
  flags?: { lane?: string; model?: string };
  workspaceConfig?: Pick<WorkspaceConfig, "lane" | "model">;
  userConfig?: Pick<UserConfig, "lane" | "model">;
  interactive?: boolean;
}

export interface DetectedLane {
  kind: LaneKind;
  modelId: string;
  reason: string;
  available: boolean;
  baseUrl?: string;
}

export interface OllamaStatus {
  isReachable: boolean;
  models: string[];
}

export class NoLaneAvailableError extends Error {
  constructor() {
    super(
      "No model provider is available. Set ANTHROPIC_API_KEY, GEMINI_API_KEY, or OPENAI_API_KEY, sign in to claude or agy, start Ollama, or pass --lane.",
    );
    this.name = "NoLaneAvailableError";
  }
}

export const runCommand: RunCommand = (command, args, { timeoutMs, env }) =>
  new Promise((resolve) => {
    const child = execFile(
      command,
      [...args],
      { timeout: timeoutMs, killSignal: "SIGKILL", env, windowsHide: true },
      (error, stdout, stderr) => {
        const code = error ? error.code : 0;
        resolve({ exitCode: typeof code === "number" ? code : null, stdout, stderr });
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end();
  });

function firstSet(env: NodeJS.ProcessEnv, names: readonly string[]): string | undefined {
  return names.find((name) => env[name]?.trim());
}

const API_VARIABLES = {
  anthropic: ["ANTHROPIC_API_KEY"],
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  openai: ["OPENAI_API_KEY", "OPENAI_BASE_URL"],
} as const satisfies Partial<Record<LaneKind, readonly string[]>>;

type ApiKind = keyof typeof API_VARIABLES;
const API_KINDS = ["anthropic", "gemini", "openai"] as const satisfies readonly ApiKind[];

export function findApiVariable(kind: ApiKind, env: NodeJS.ProcessEnv): string | undefined {
  return firstSet(env, API_VARIABLES[kind]);
}

export async function probeClaude(dependencies: ProbeDependencies = {}): Promise<boolean> {
  const { env = process.env, run = runCommand } = dependencies;
  const options = { timeoutMs: CLI_PROBE_TIMEOUT_MS, env };
  try {
    const { exitCode, stdout } = await run("claude", ["auth", "status", "--json"], options);
    if (exitCode !== 0) return false;
    return (JSON.parse(stdout) as { loggedIn?: unknown } | null)?.loggedIn === true;
  } catch {
    return false;
  }
}

export async function probeAgy(dependencies: ProbeDependencies = {}): Promise<boolean> {
  const { env = process.env, run = runCommand } = dependencies;
  const options = { timeoutMs: CLI_PROBE_TIMEOUT_MS, env };
  try {
    const { exitCode, stdout, stderr } = await run("agy", ["login", "--status"], options);
    const text = `${stdout}\n${stderr}`;
    const isSignedOut = /\bnot\s+(?:signed|logged)[ -]?in\b|\b(?:signed|logged)[ -]?out\b/i;
    return exitCode === 0 && /\b(?:signed|logged)[ -]?in\b/i.test(text) && !isSignedOut.test(text);
  } catch {
    return false;
  }
}

export async function probeOllama(dependencies: ProbeDependencies = {}): Promise<OllamaStatus> {
  const request = dependencies.fetch ?? fetch;
  try {
    const signal = AbortSignal.timeout(OLLAMA_PROBE_TIMEOUT_MS);
    const response = await request(`${ollamaUrl(dependencies.env)}/api/tags`, { signal });
    if (!response.ok) return { isReachable: false, models: [] };
    const { models } = (await response.json()) as { models?: unknown };
    const names = (Array.isArray(models) ? models : []).flatMap((model: unknown) => {
      const name = (model as { name?: unknown } | null)?.name;
      return typeof name === "string" && name ? [name] : [];
    });
    return { isReachable: true, models: names };
  } catch {
    return { isReachable: false, models: [] };
  }
}

export function pickOllamaModel({ models }: OllamaStatus): string | undefined {
  return models.find((name) => !/embed/i.test(name));
}

async function isAvailable(kind: LaneKind, dependencies: ProbeDependencies): Promise<boolean> {
  switch (kind) {
    case "sim":
      return true;
    case "claude-cli":
      return probeClaude(dependencies);
    case "agy-cli":
      return probeAgy(dependencies);
    case "ollama":
      return pickOllamaModel(await probeOllama(dependencies)) !== undefined;
    default:
      return findApiVariable(kind, dependencies.env ?? process.env) !== undefined;
  }
}

async function detectConfigured(
  choice: { lane?: string; model?: string } | undefined,
  source: string,
  dependencies: ProbeDependencies,
): Promise<DetectedLane | undefined> {
  const { lane, model } = choice ?? {};
  if (lane === undefined && model === undefined) return undefined;
  if (lane !== undefined && !isLaneKind(lane)) throw new Error(`${source}: unknown lane "${lane}"`);
  const text = [lane, model].filter((part) => part !== undefined).join(":");
  let target;
  try {
    target = resolveLaneTarget(text);
  } catch (error) {
    throw new Error(`${source}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { kind, modelId } = target;
  return { kind, modelId, reason: source, available: await isAvailable(kind, dependencies) };
}

export async function detectLane(options: DetectLaneOptions = {}): Promise<DetectedLane> {
  const { flags, workspaceConfig, userConfig, interactive = false } = options;
  const env = options.env ?? process.env;
  const dependencies = { env, run: options.run, fetch: options.fetch };
  const configured =
    (await detectConfigured(flags, "command line", dependencies)) ??
    (await detectConfigured(workspaceConfig, "workspace config", dependencies)) ??
    (await detectConfigured(userConfig, "user config", dependencies));
  if (configured) return configured;

  const detected = (kind: LaneKind, reason: string): DetectedLane => ({
    kind,
    modelId: DEFAULT_MODELS[kind],
    reason,
    available: true,
  });
  for (const kind of API_KINDS) {
    const variable = findApiVariable(kind, env);
    if (variable) return detected(kind, `${variable} is set`);
  }
  const agySignedIn = probeAgy(dependencies);
  if (await probeClaude(dependencies)) return detected("claude-cli", "claude is signed in");
  if (await agySignedIn) return detected("agy-cli", "agy is signed in");
  const ollamaModel = pickOllamaModel(await probeOllama(dependencies));
  if (ollamaModel) {
    return {
      ...detected("openai", "Ollama is running"),
      modelId: ollamaModel,
      baseUrl: ollamaBaseUrl(env),
    };
  }
  if (!interactive) throw new NoLaneAvailableError();
  return detected("sim", "no model provider was found");
}
