import type {
  AdapterRequest,
  AdapterResponse,
  ContextNode,
  ProviderAdapter,
  ProviderProfile,
} from "../../core/types.js";
import { PROVIDER_PROFILES } from "./cache-sim-engine.js";
import {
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
  type FetchLike,
  type JsonObject,
} from "./shared.js";

const DEFAULT_BASE_URL = "https://api.openai.com/v1";

const KEY_VARIABLES_BY_HOST: Readonly<Record<string, string>> = {
  "api.openai.com": "OPENAI_API_KEY",
  "openrouter.ai": "OPENROUTER_API_KEY",
};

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
    this.systemRole = options.systemRole ?? "developer";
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

  formatRequest(params: Parameters<ProviderAdapter["formatRequest"]>[0]): AdapterRequest {
    const sendsEffort = params.effort !== "" && this.options.sendReasoningEffort !== false;
    const body = {
      model: params.modelId,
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
        ...params.nodes.flatMap((node) => this.buildMessages(node)),
      ],
    };
    return { ...params, serializedPayload: JSON.stringify(body) };
  }

  async send(request: AdapterRequest, signal?: AbortSignal): Promise<AdapterResponse> {
    const apiKey =
      this.options.apiKey ?? (this.keyVariable ? readEnvKey([this.keyVariable]) : undefined);
    if (!apiKey && this.keyVariable) {
      throw new MissingApiKeyError(this.provider, [this.keyVariable]);
    }
    const raw = await postJson({
      provider: this.provider,
      url: `${this.baseUrl}/chat/completions`,
      headers: {
        ...request.headers,
        ...this.options.headers,
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: request.serializedPayload,
      fetchImpl: this.options.fetchImpl ?? fetch,
      signal,
    });
    const embeddedStatus = asObject(asObject(raw)["error"])["code"];
    if (typeof embeddedStatus === "number") {
      const detail = describeErrorPayload(raw) ?? "unknown error";
      throw new ProviderHttpError(this.provider, embeddedStatus, detail);
    }
    return this.parseResponse(raw, request.requestId, request.modelId);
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

  private buildMessages(node: ContextNode): unknown[] {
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
    if (text || toolResults.length === 0) {
      const isSystem = node.role === "system" || node.role === "developer";
      messages.push({ role: isSystem ? this.systemRole : "user", content: text });
    }
    return messages;
  }
}
