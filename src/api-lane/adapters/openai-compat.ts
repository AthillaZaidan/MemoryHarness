import { createHash } from "node:crypto";
import {
  isImageType,
  loadAll,
  PDF_MEDIA_TYPE,
  type LoadMedia,
} from "../../core/media-store.js";
import type {
  AdapterDelta,
  AdapterRequest,
  AdapterResponse,
  ContextNode,
  MediaBlock,
  ProviderAdapter,
  ProviderProfile,
} from "../../core/types.js";
import { PROVIDER_PROFILES } from "./cache-sim-engine.js";
import {
  appendJsonFields,
  asCount,
  asList,
  asObject,
  asText,
  describeErrorPayload,
  errorResponse,
  estimateTokensByLength,
  MissingApiKeyError,
  postJson,
  ProviderHttpError,
  readEnvKey,
  trimTrailingSlashes,
  withTtft,
  type FetchLike,
  type JsonObject,
  type StreamAccumulator,
} from "./shared.js";

const DEFAULT_BASE_URL = "https://api.openai.com/v1";

const KEY_VARIABLES_BY_HOST: Readonly<Record<string, string>> = {
  "api.openai.com": "OPENAI_API_KEY",
  "openrouter.ai": "OPENROUTER_API_KEY",
};

const COMPAT_KEY_VARIABLE = "MH_OPENAI_COMPAT_API_KEY";

const FINISH_REASONS: Readonly<Record<string, AdapterResponse["stopReason"]>> = {
  stop: "end_turn",
  tool_calls: "tool_use",
  function_call: "tool_use",
  length: "max_tokens",
  content_filter: "refusal",
  error: "error",
};

export interface OpenAICompatAdapterOptions {
  provider?: string;
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
  systemRole?: "developer" | "system";
  sendReasoningEffort?: boolean;
  headers?: Record<string, string>;
  profile?: ProviderProfile;
  sessionId?: string;
  sendPromptCacheKey?: boolean;
  timeoutMs?: number;
  supportsImages?: () => Promise<boolean>;
}

function buildMedia(media: readonly MediaBlock[] | undefined, load: LoadMedia | undefined) {
  return loadAll(media, load).map(({ mediaType, data, name = "document.pdf" }) => {
    const url = `data:${mediaType};base64,${data}`;
    return isImageType(mediaType)
      ? { type: "image_url", image_url: { url } }
      : { type: "file", file: { filename: name, file_data: url } };
  });
}

function parseToolArguments(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return asObject(value);
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return { invalidArguments: value };
  }
  return value ? { invalidArguments: value } : {};
}

function readContentText(content: unknown): string {
  if (typeof content === "string") return content;
  return asList(content)
    .map((part) => asText(asObject(part)["text"]))
    .join("");
}

const REPLACED_DELTA_FIELDS: ReadonlySet<string> = new Set([
  "role",
  "id",
  "type",
  "name",
  "format",
  "index",
]);

function mergeListDelta(target: unknown[], items: readonly unknown[]): void {
  for (const item of items) {
    const { index, id, type } = asObject(item);
    const existing = target.map(asObject).findLast((candidate) => {
      if (candidate["type"] !== type && type !== undefined) return false;
      if (id && candidate["id"] && candidate["id"] !== id) return false;
      return index !== undefined ? candidate["index"] === index : Boolean(id);
    });
    if (existing) mergeDelta(existing, asObject(item));
    else target.push(structuredClone(item));
  }
}

function mergeDelta(target: JsonObject, delta: JsonObject): void {
  for (const [key, value] of Object.entries(delta)) {
    const current = target[key];
    if (value === null || value === undefined) target[key] ??= value;
    else if (Array.isArray(value)) {
      if (!Array.isArray(current)) target[key] = [];
      mergeListDelta(target[key] as unknown[], value);
    } else if (typeof value === "object") {
      const merged = { ...asObject(current) };
      mergeDelta(merged, asObject(value));
      target[key] = merged;
    } else if (typeof value === "string" && !REPLACED_DELTA_FIELDS.has(key)) {
      target[key] = asText(current) + value;
    } else if (value !== "" || current === undefined) target[key] = value;
  }
}

class ChatCompletionStream implements StreamAccumulator {
  private readonly message: JsonObject = { role: "assistant", content: null };
  private finishReason: unknown;
  private usage: unknown;

  push(chunk: JsonObject, emit: (delta: AdapterDelta) => void): boolean {
    this.usage = chunk["usage"] ?? this.usage;
    const choice = asObject(asList(chunk["choices"])[0]);
    this.finishReason = choice["finish_reason"] ?? this.finishReason;
    const delta = asObject(choice["delta"]);
    mergeDelta(this.message, delta);
    const thinking = asText(delta["reasoning_content"]) || asText(delta["reasoning"]);
    if (thinking) emit({ type: "thinking", text: thinking });
    const text = readContentText(delta["content"]) || asText(delta["refusal"]);
    if (text) emit({ type: "text", text });
    return Boolean(thinking || text || asList(delta["tool_calls"]).length > 0);
  }

  isComplete(): boolean {
    return Boolean(this.finishReason);
  }

  finish(): unknown {
    const { tool_calls: toolCalls, ...message } = this.message;
    const calls = asList(toolCalls).map((call) => {
      const { index: _index, ...details } = asObject(call);
      return details;
    });
    return {
      choices: [
        {
          finish_reason: this.finishReason,
          message: calls.length > 0 ? { ...message, tool_calls: calls } : message,
        },
      ],
      usage: this.usage,
    };
  }
}

export class OpenAICompatAdapter implements ProviderAdapter {
  readonly provider: string;
  readonly profile: ProviderProfile;
  private readonly options: OpenAICompatAdapterOptions;
  private readonly baseUrl: string;
  private readonly keyVariable: string | undefined;
  private readonly systemRole: "developer" | "system";

  constructor(options: OpenAICompatAdapterOptions = {}) {
    this.options = options;
    this.baseUrl = trimTrailingSlashes(options.baseUrl ?? DEFAULT_BASE_URL);
    this.keyVariable = KEY_VARIABLES_BY_HOST[new URL(this.baseUrl).hostname];
    this.systemRole = options.systemRole ?? (this.keyVariable ? "developer" : "system");
    this.provider =
      options.provider ?? (this.keyVariable === "OPENROUTER_API_KEY" ? "openrouter" : "openai");
    this.profile = options.profile ?? {
      ...PROVIDER_PROFILES["gpt-5-6"]!,
      provider: this.provider,
    };
  }

  estimateTokens(text: string): number {
    return estimateTokensByLength(text);
  }

  supportsMedia(mediaType: string): boolean | Promise<boolean> {
    if (mediaType === PDF_MEDIA_TYPE) return this.keyVariable !== undefined;
    return this.options.supportsImages?.() ?? true;
  }

  formatRequest(params: Parameters<ProviderAdapter["formatRequest"]>[0]): AdapterRequest {
    const sendsEffort = params.effort !== "" && this.options.sendReasoningEffort !== false;
    const body = {
      model: params.modelId,
      ...(this.options.sendPromptCacheKey === false
        ? {}
        : { prompt_cache_key: this.promptCacheKey(params) }),
      ...(sendsEffort
        ? { reasoning_effort: params.effort === "max" ? "xhigh" : params.effort }
        : {}),
      ...(params.tools.length > 0
        ? {
            tools: params.tools.map((tool) => ({
              type: "function",
              function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.inputSchema,
              },
            })),
          }
        : {}),
      messages: [
        ...(params.systemPrompt ? [{ role: this.systemRole, content: params.systemPrompt }] : []),
        ...params.nodes.flatMap((node) => this.buildMessages(node, params.loadMedia)),
      ],
    };
    return { ...params, serializedPayload: JSON.stringify(body) };
  }

  async send(
    request: AdapterRequest,
    signal?: AbortSignal,
    onDelta?: (delta: AdapterDelta) => void,
  ): Promise<AdapterResponse> {
    const apiKey =
      this.options.apiKey ?? readEnvKey([this.keyVariable ?? COMPAT_KEY_VARIABLE]);
    if (!apiKey && this.keyVariable) {
      throw new MissingApiKeyError(this.provider, [this.keyVariable]);
    }
    const { raw, ttftMs } = await postJson({
      provider: this.provider,
      url: `${this.baseUrl}/chat/completions`,
      headers: {
        ...request.headers,
        ...this.options.headers,
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: onDelta
        ? appendJsonFields(request.serializedPayload, {
            stream: true,
            stream_options: { include_usage: true },
          })
        : request.serializedPayload,
      fetchImpl: this.options.fetchImpl ?? fetch,
      signal,
      timeoutMs: this.options.timeoutMs,
      stream: onDelta && { accumulator: new ChatCompletionStream(), onDelta },
    });
    const embeddedStatus = asObject(asObject(raw)["error"])["code"];
    if (typeof embeddedStatus === "number") {
      const detail = describeErrorPayload(raw) ?? "unknown error";
      throw new ProviderHttpError(this.provider, embeddedStatus, detail, { payload: raw });
    }
    return withTtft(this.parseResponse(raw, request.requestId, request.modelId), ttftMs);
  }

  parseResponse(raw: unknown, requestId: string, modelId: string): AdapterResponse {
    const payload = asObject(raw);
    const choice = asObject(asList(payload["choices"])[0]);
    const failure = describeErrorPayload(raw) ?? describeErrorPayload(choice);
    if (failure !== undefined || choice["message"] === undefined) {
      const message = failure ?? `${this.provider} returned no choices`;
      return errorResponse(this.provider, modelId, requestId, message, raw);
    }

    const message = asObject(choice["message"]);
    const refusal = asText(message["refusal"]);
    const toolCalls = asList(message["tool_calls"]).map((item, index) => {
      const call = asObject(item);
      const details = asObject(call["function"]);
      return {
        id: asText(call["id"]) || `${requestId}_call_${index + 1}`,
        name: asText(details["name"]),
        args: parseToolArguments(details["arguments"]),
      };
    });
    const finished = refusal
      ? "refusal"
      : (FINISH_REASONS[asText(choice["finish_reason"])] ?? "end_turn");
    const usage = asObject(payload["usage"]);
    const cacheRead = asCount(asObject(usage["prompt_tokens_details"])["cached_tokens"]);
    return {
      requestId,
      provider: this.provider,
      modelId,
      stopReason: finished === "end_turn" && toolCalls.length > 0 ? "tool_use" : finished,
      text: readContentText(message["content"]) || refusal,
      toolCalls,
      rawProviderBlocks: [message],
      usage: {
        inputUncached: Math.max(0, asCount(usage["prompt_tokens"]) - cacheRead),
        cacheWrite: 0,
        cacheRead,
        outputTokens: asCount(usage["completion_tokens"]),
        raw: payload["usage"],
      },
    };
  }

  private promptCacheKey({
    laneId,
    nodes,
  }: Parameters<ProviderAdapter["formatRequest"]>[0]): string {
    const { sessionId } = this.options;
    const conversation = sessionId ? ["session", sessionId] : ["root", nodes[0]?.irView.text ?? ""];
    const digest = createHash("sha256").update(JSON.stringify([laneId, ...conversation]));
    return `mh_${digest.digest("hex").slice(0, 32)}`;
  }

  private buildMessages(node: ContextNode, load: LoadMedia | undefined): unknown[] {
    if (node.rawProviderBlocks.length > 0) return node.rawProviderBlocks;
    const { text, toolCalls = [], toolResults = [] } = node.irView;
    if (node.role === "assistant") {
      const message: JsonObject = { role: "assistant", content: text || null };
      if (toolCalls.length > 0) {
        message["tool_calls"] = toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        }));
      }
      return [message];
    }
    const messages: unknown[] = toolResults.map((result) => ({
      role: "tool",
      tool_call_id: result.toolUseId,
      content: result.content,
    }));
    const attached = [...toolResults, node.irView].flatMap(({ media }) => buildMedia(media, load));
    if (attached.length > 0) {
      const caption = text || "These are the files from the tool results above.";
      messages.push({ role: "user", content: [...attached, { type: "text", text: caption }] });
    } else if (text || toolResults.length === 0) {
      const isSystem = node.role === "system" || node.role === "developer";
      messages.push({ role: isSystem ? this.systemRole : "user", content: text });
    }
    return messages;
  }
}
