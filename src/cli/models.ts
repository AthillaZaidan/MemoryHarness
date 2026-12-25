import { spawn } from "node:child_process";
import { isJsonObject, parseNdjsonLine, readText, resolveBinaryOnPath } from "../cli-lane/cli-runner.js";
import { PROVIDER_PROFILES } from "../api-lane/adapters/cache-sim-engine.js";
import { readCredential } from "../core/credentials.js";
import {
  findApiVariable,
  probeOllama,
  runCommand,
  type ProbeDependencies,
} from "./detect-lane.js";
import { DEFAULT_MODELS, type LaneKind } from "./repl.js";

const LIST_TIMEOUT_MS = 10_000;
const OTHER_OPENAI_MODELS =
  /embed|whisper|tts|dall-e|moderation|image|audio|realtime|transcribe|sora|davinci|babbage|instruct/i;

export interface ModelChoice {
  kind: LaneKind;
  modelId: string;
  detail?: string;
  contextWindowTokens?: number;
}

type KeyedLane = "anthropic" | "gemini" | "openai";
type FoundModel = Omit<ModelChoice, "kind">;

export function modelListRequest(
  kind: KeyedLane,
  key: string | undefined,
  limit = 200,
): { url: string; headers: Record<string, string> } {
  switch (kind) {
    case "anthropic":
      return {
        url: `https://api.anthropic.com/v1/models?limit=${limit}`,
        headers: { "x-api-key": key ?? "", "anthropic-version": "2023-06-01" },
      };
    case "gemini":
      return {
        url: `https://generativelanguage.googleapis.com/v1beta/models?pageSize=${limit}`,
        headers: { "x-goog-api-key": key ?? "" },
      };
    case "openai": {
      const base = process.env["OPENAI_BASE_URL"] || "https://api.openai.com/v1";
      return {
        url: `${base.replace(/\/+$/, "")}/models`,
        headers: key ? { authorization: `Bearer ${key}` } : {},
      };
    }
  }
}

function listOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isJsonObject) : [];
}

function readContextWindow(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1_000 ? value : undefined;
}

function parseApiModels(kind: KeyedLane, body: unknown): FoundModel[] {
  const { data, models } = (isJsonObject(body) ? body : {}) as { data?: unknown; models?: unknown };
  if (kind === "gemini") {
    return listOf(models).flatMap((model) => {
      const methods = model["supportedGenerationMethods"];
      const modelId = readText(model["name"])?.replace(/^models\//, "");
      if (!modelId || !Array.isArray(methods) || !methods.includes("generateContent")) return [];
      const contextWindowTokens = readContextWindow(model["inputTokenLimit"]);
      return [
        {
          modelId,
          detail: readText(model["displayName"]),
          ...(contextWindowTokens ? { contextWindowTokens } : {}),
        },
      ];
    });
  }
  return listOf(data).flatMap((model) => {
    const modelId = readText(model["id"]);
    if (!modelId || (kind === "openai" && OTHER_OPENAI_MODELS.test(modelId))) return [];
    const contextWindowTokens = readContextWindow(
      model["max_input_tokens"] ??
        model["context_length"] ??
        model["max_model_len"] ??
        model["context_window"],
    );
    return [
      {
        modelId,
        detail: readText(model["display_name"]),
        ...(contextWindowTokens ? { contextWindowTokens } : {}),
      },
    ];
  });
}

async function listApiModels(kind: KeyedLane, { env = process.env, fetch: request = fetch }: ProbeDependencies) {
  const variable = findApiVariable(kind, env);
  const key = variable?.endsWith("_KEY") ? readCredential(variable, env) : undefined;
  const { url, headers } = modelListRequest(kind, key);
  const response = await request(url, { headers, signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
  return response.ok ? parseApiModels(kind, await response.json()) : [];
}

export function parseClaudeModels(stdout: string): FoundModel[] {
  for (const line of stdout.split("\n")) {
    const message = parseNdjsonLine(line);
    if (message?.["type"] !== "control_response") continue;
    const outer = isJsonObject(message["response"]) ? message["response"] : {};
    const inner = isJsonObject(outer["response"]) ? outer["response"] : {};
    return listOf(inner["models"]).flatMap((model) => {
      const modelId = readText(model["resolvedModel"]) || readText(model["value"]);
      if (!modelId || model["value"] === "default") return [];
      const detail = [readText(model["displayName"]), readText(model["description"])];
      return [{ modelId, detail: detail.filter(Boolean).join(" - ") }];
    });
  }
  return [];
}

function askClaudeForModels(env: NodeJS.ProcessEnv | undefined): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = ["-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json"];
    const isolation = ["--no-session-persistence", "--tools", "", "--setting-sources", "", "--strict-mcp-config"];
    const child = spawn(resolveBinaryOnPath("claude"), [...args, ...isolation], {
      env,
      stdio: ["pipe", "pipe", "ignore"],
      timeout: LIST_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stdin.on("error", () => undefined);
    child.on("error", reject);
    child.on("close", () => resolve(stdout));
    const request = { type: "control_request", request_id: "models", request: { subtype: "initialize" } };
    child.stdin.end(`${JSON.stringify(request)}\n`);
  });
}

export function parseAgyModels(stdout: string): FoundModel[] {
  return stdout.split("\n").flatMap((line) => {
    const [, modelId, detail] = /^([a-z0-9][\w.-]*)\t(.+)$/i.exec(line.trim()) ?? [];
    return modelId ? [{ modelId, detail: detail!.trim() }] : [];
  });
}

export interface ModelListDependencies extends ProbeDependencies {
  askClaude?: () => Promise<string>;
}

async function findModels(kind: LaneKind, dependencies: ModelListDependencies): Promise<FoundModel[]> {
  const { env = process.env, run = runCommand } = dependencies;
  switch (kind) {
    case "sim":
      return Object.keys(PROVIDER_PROFILES).map((modelId) => ({ modelId, detail: "offline, canned replies" }));
    case "ollama":
      return (await probeOllama(dependencies)).models
        .filter((modelId) => !/embed/i.test(modelId))
        .map((modelId) => ({ modelId }));
    case "claude-cli":
      return parseClaudeModels(await (dependencies.askClaude ?? (() => askClaudeForModels(env)))());
    case "agy-cli":
      return parseAgyModels((await run("agy", ["models"], { timeoutMs: LIST_TIMEOUT_MS, env })).stdout);
    default:
      return listApiModels(kind, dependencies);
  }
}

export async function listModels(
  kinds: readonly LaneKind[],
  dependencies: ModelListDependencies = {},
): Promise<ModelChoice[]> {
  const lists = await Promise.all(
    kinds.map(async (kind) => {
      const found = await findModels(kind, dependencies).catch(() => []);
      const hasDefault = found.some(({ modelId }) => modelId === DEFAULT_MODELS[kind]);
      const fallback = hasDefault || kind === "ollama" ? [] : [{ modelId: DEFAULT_MODELS[kind], detail: "default in mh" }];
      const unique = new Map([...fallback, ...found].toReversed().map((model) => [model.modelId, model]));
      return [...unique.values()].toReversed().map((model) => ({ kind, ...model }));
    }),
  );
  return lists.flat();
}
