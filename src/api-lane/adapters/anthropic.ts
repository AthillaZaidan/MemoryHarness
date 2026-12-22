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
  readEnvKey,
  trimTrailingSlashes,
  type FetchLike,
  type JsonObject,
} from "./shared.js";

const DEFAULT_BASE_URL = "https://api.anthropic.com";
const API_VERSION = "2026-10-21";
const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";
const DEFAULT_MAX_TOKENS = 16_000;
const API_KEY_VARIABLES = ["ANTHROPIC_API_KEY"] as const;
const EMPTY_MESSAGE_TEXT = "(empty message)";
const UNCACHEABLE_BLOCK_TYPES: ReadonlySet<unknown> = new Set(["thinking", "redacted_thinking"]);

const STOP_REASONS: Readonly<Record<string, AdapterResponse["stopReason"]>> = {
  end_turn: "end_turn",
  stop_sequence: "end_turn",
  tool_use: "tool_use",
  max_tokens: "max_tokens",
  model_context_window_exceeded: "max_tokens",
  refusal: "refusal",
};

export interface AnthropicAdapterOptions {
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
  maxTokens?: number;
  prefixMismatchBehavior?: "error" | "ignore";
  profile?: ProviderProfile;
}

interface AnthropicMessage {
  role: "user" | "assistant";
  content: unknown[];
}

function buildContent(node: ContextNode): unknown[] {
  if (node.rawProviderBlocks.length > 0) return [...node.rawProviderBlocks];
  const { text, toolCalls = [], toolResults = [] } = node.irView;
  const content: unknown[] = toolResults.map((result) => ({
    type: "tool_result",
    tool_use_id: result.toolUseId,
    content: result.content,
    ...(result.isError ? { is_error: true } : {}),
  }));
  if (text.trim()) content.push({ type: "text", text });
  for (const call of toolCalls) {
    content.push({ type: "tool_use", id: call.id, name: call.name, input: call.args });
  }
  return content.length > 0 ? content : [{ type: "text", text: EMPTY_MESSAGE_TEXT }];
}

function withCacheControl(block: unknown): JsonObject {
  return { ...asObject(block), cache_control: { type: "ephemeral" } };
}

function isCacheable(block: unknown): boolean {
  const { type, text } = asObject(block);
  return !UNCACHEABLE_BLOCK_TYPES.has(type) && !(type === "text" && !asText(text));
}

function markLastCacheableBlock(message: AnthropicMessage): void {
  const index = message.content.findLastIndex(isCacheable);
  if (index !== -1) message.content[index] = withCacheControl(message.content[index]);
}

export class AnthropicAdapter implements ProviderAdapter {
  readonly provider = "anthropic";
  readonly profile: ProviderProfile;
  private readonly options: AnthropicAdapterOptions;

  constructor(options: AnthropicAdapterOptions = {}) {
    this.options = options;
    this.profile = options.profile ?? { ...PROVIDER_PROFILES["claude-sonnet-5-6"]! };
  }

  estimateTokens(text: string): number {
    return estimateTokensByLength(text);
  }

  formatRequest(params: Parameters<ProviderAdapter["formatRequest"]>[0]): AdapterRequest {
    const { nodes, forkNodeId } = params;
    const { prefixMismatchBehavior } = this.options;
    const tools: JsonObject[] = params.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
    }));
    const system: JsonObject[] = params.systemPrompt
      ? [{ type: "text", text: params.systemPrompt }]
      : [];
    const messages = nodes.map(
      (node): AnthropicMessage => ({
        role: node.role === "assistant" ? "assistant" : "user",
        content: buildContent(node),
      }),
    );

    const staticBlocks = system.length > 0 ? system : tools;
    if (staticBlocks.length > 0) staticBlocks.push(withCacheControl(staticBlocks.pop()));
    const forkIndex = forkNodeId ? nodes.findIndex((node) => node.nodeId === forkNodeId) : -1;
    for (const index of new Set([forkIndex, nodes.length - 2, nodes.length - 1])) {
      if (index >= 0) markLastCacheableBlock(messages[index]!);
    }

    const body = {
      model: params.modelId,
      max_tokens: this.options.maxTokens ?? DEFAULT_MAX_TOKENS,
      thinking: {
        type: "adaptive",
        ...(prefixMismatchBehavior
          ? {
              block_binding: {
                prefix_mismatch_behavior:
                  prefixMismatchBehavior === "error" ? "error" : "drop_block",
              },
            }
          : {}),
      },
      ...(params.effort ? { output_config: { effort: params.effort } } : {}),
      ...(tools.length > 0 ? { tools } : {}),
      ...(system.length > 0 ? { system } : {}),
      messages,
    };
    return {
      ...params,
      serializedPayload: JSON.stringify(body),
      headers: {
        "anthropic-version": API_VERSION,
        ...(prefixMismatchBehavior ? { "anthropic-beta": THINKING_BINDING_BETA } : {}),
      },
    };
  }

  async send(request: AdapterRequest, signal?: AbortSignal): Promise<AdapterResponse> {
    const apiKey = this.options.apiKey ?? readEnvKey(API_KEY_VARIABLES);
    if (!apiKey) throw new MissingApiKeyError(this.provider, API_KEY_VARIABLES);
    const raw = await postJson({
      provider: this.provider,
      url: `${trimTrailingSlashes(this.options.baseUrl ?? DEFAULT_BASE_URL)}/v1/messages`,
      headers: { ...request.headers, "x-api-key": apiKey },
      body: request.serializedPayload,
      fetchImpl: this.options.fetchImpl ?? fetch,
      signal,
    });
    return this.parseResponse(raw, request.requestId, request.modelId);
  }

  parseResponse(raw: unknown, requestId: string, modelId: string): AdapterResponse {
    const failure = describeErrorPayload(raw);
    if (failure !== undefined) {
      return errorResponse(this.provider, modelId, requestId, failure, raw);
    }
    const message = asObject(raw);
    const content = asList(message["content"]);
    const blocks = content.map(asObject);
    const usage = asObject(message["usage"]);
    return {
      requestId,
      provider: this.provider,
      modelId,
      stopReason: STOP_REASONS[asText(message["stop_reason"])] ?? "end_turn",
      text: blocks
        .filter((block) => block["type"] === "text")
        .map((block) => asText(block["text"]))
        .join(""),
      toolCalls: blocks
        .filter((block) => block["type"] === "tool_use")
        .map((block) => ({
          id: asText(block["id"]),
          name: asText(block["name"]),
          args: asObject(block["input"]),
        })),
      rawProviderBlocks: content,
      usage: {
        inputUncached: asCount(usage["input_tokens"]),
        cacheWrite: asCount(usage["cache_creation_input_tokens"]),
        cacheRead: asCount(usage["cache_read_input_tokens"]),
        outputTokens: asCount(usage["output_tokens"]),
        raw: message["usage"],
      },
    };
  }
}
