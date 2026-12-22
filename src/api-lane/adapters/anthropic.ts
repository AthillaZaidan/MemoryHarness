import { isImageType, loadAll, type LoadMedia } from "../../core/media-store.js";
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
  readEnvKey,
  trimTrailingSlashes,
  withTtft,
  type FetchLike,
  type JsonObject,
  type StreamAccumulator,
} from "./shared.js";

const DEFAULT_BASE_URL = "https://api.anthropic.com";
const API_VERSION = "2026-10-21";
const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";
const DEFAULT_MAX_TOKENS = 16_000;
const API_KEY_VARIABLES = ["ANTHROPIC_API_KEY"] as const;
const EMPTY_MESSAGE_TEXT = "(empty message)";
const LONG_TTL_MS = 3_600_000;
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
  cacheRetention?: "5m" | "1h";
  timeoutMs?: number;
}

interface AnthropicMessage {
  role: "user" | "assistant";
  content: unknown[];
}

function buildMedia(media: readonly MediaBlock[] | undefined, load: LoadMedia | undefined) {
  return loadAll(media, load).map(({ mediaType, data }) => ({
    type: isImageType(mediaType) ? "image" : "document",
    source: { type: "base64", media_type: mediaType, data },
  }));
}

function buildContent(node: ContextNode, load: LoadMedia | undefined): unknown[] {
  if (node.rawProviderBlocks.length > 0) return [...node.rawProviderBlocks];
  const { text, toolCalls = [], toolResults = [], media } = node.irView;
  const content: unknown[] = toolResults.map((result) => {
    const attached = buildMedia(result.media, load);
    return {
      type: "tool_result",
      tool_use_id: result.toolUseId,
      content:
        attached.length > 0
          ? [{ type: "text", text: result.content }, ...attached]
          : result.content,
      ...(result.isError ? { is_error: true } : {}),
    };
  });
  content.push(...buildMedia(media, load));
  if (text.trim()) content.push({ type: "text", text });
  for (const call of toolCalls) {
    content.push({ type: "tool_use", id: call.id, name: call.name, input: call.args });
  }
  return content.length > 0 ? content : [{ type: "text", text: EMPTY_MESSAGE_TEXT }];
}

interface CacheControl {
  type: "ephemeral";
  ttl?: "1h";
}

function withCacheControl(block: unknown, cacheControl: CacheControl): JsonObject {
  return { ...asObject(block), cache_control: cacheControl };
}

function isCacheable(block: unknown): boolean {
  const { type, text } = asObject(block);
  return !UNCACHEABLE_BLOCK_TYPES.has(type) && !(type === "text" && !asText(text));
}

function markLastCacheableBlock(message: AnthropicMessage, cacheControl: CacheControl): void {
  const index = message.content.findLastIndex(isCacheable);
  if (index !== -1) {
    message.content[index] = withCacheControl(message.content[index], cacheControl);
  }
}

function parseToolInput(partialJson: string): unknown {
  try {
    return asObject(JSON.parse(partialJson));
  } catch {
    return { invalidArguments: partialJson };
  }
}

function withoutNulls(value: unknown): JsonObject {
  return Object.fromEntries(Object.entries(asObject(value)).filter(([, item]) => item != null));
}

class AnthropicStream implements StreamAccumulator {
  private message: JsonObject = {};
  private readonly content: JsonObject[] = [];
  private readonly partialInputs = new Map<number, string>();
  private stopped = false;

  push(event: JsonObject, emit: (delta: AdapterDelta) => void): boolean {
    const index = Number(event["index"]);
    switch (event["type"]) {
      case "message_start":
        this.message = { ...asObject(event["message"]) };
        return false;
      case "content_block_start":
        this.content[index] = { ...asObject(event["content_block"]) };
        this.emitStart(this.content[index], emit);
        return true;
      case "content_block_delta":
        this.applyDelta(index, asObject(event["delta"]), emit);
        return true;
      case "content_block_stop":
        this.finishInput(index);
        return false;
      case "message_delta":
        Object.assign(this.message, asObject(event["delta"]));
        this.message["usage"] = {
          ...asObject(this.message["usage"]),
          ...withoutNulls(event["usage"]),
        };
        return false;
      case "message_stop":
        this.stopped = true;
        return false;
      default:
        return false;
    }
  }

  isComplete(): boolean {
    return this.stopped;
  }

  finish(): unknown {
    for (const index of this.partialInputs.keys()) this.finishInput(index);
    return { ...this.message, content: this.content.filter(Boolean) };
  }

  private emitStart(block: JsonObject, emit: (delta: AdapterDelta) => void): void {
    const type = block["type"];
    if (type === "text" && block["text"]) emit({ type, text: asText(block["text"]) });
    if (type === "thinking") emit({ type, text: asText(block["thinking"]) });
  }

  private applyDelta(
    index: number,
    delta: JsonObject,
    emit: (delta: AdapterDelta) => void,
  ): void {
    const block = (this.content[index] ??= {});
    const append = (field: string): string => {
      const text = asText(delta[field]);
      block[field] = asText(block[field]) + text;
      return text;
    };
    switch (delta["type"]) {
      case "text_delta":
        emit({ type: "text", text: append("text") });
        break;
      case "thinking_delta":
        emit({ type: "thinking", text: append("thinking") });
        break;
      case "signature_delta":
        append("signature");
        break;
      case "citations_delta":
        block["citations"] = [...asList(block["citations"]), delta["citation"]];
        break;
      case "input_json_delta":
        this.partialInputs.set(
          index,
          (this.partialInputs.get(index) ?? "") + asText(delta["partial_json"]),
        );
        break;
    }
  }

  private finishInput(index: number): void {
    const partial = this.partialInputs.get(index);
    this.partialInputs.delete(index);
    if (partial) this.content[index]!["input"] = parseToolInput(partial);
  }
}

export class AnthropicAdapter implements ProviderAdapter {
  readonly provider = "anthropic";
  readonly profile: ProviderProfile;
  private readonly options: AnthropicAdapterOptions;
  private readonly cacheControl: CacheControl;

  constructor(options: AnthropicAdapterOptions = {}) {
    this.options = options;
    const isLongLived = options.cacheRetention === "1h";
    this.cacheControl = isLongLived ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
    this.profile = options.profile ?? {
      ...PROVIDER_PROFILES["claude-sonnet-5-6"]!,
      ...(isLongLived ? { defaultTtlMs: LONG_TTL_MS } : {}),
    };
  }

  estimateTokens(text: string): number {
    return estimateTokensByLength(text);
  }

  supportsMedia(): boolean {
    return true;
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
        content: buildContent(node, params.loadMedia),
      }),
    );

    const staticBlocks = system.length > 0 ? system : tools;
    if (staticBlocks.length > 0) {
      staticBlocks.push(withCacheControl(staticBlocks.pop(), this.cacheControl));
    }
    const forkIndex = forkNodeId ? nodes.findIndex((node) => node.nodeId === forkNodeId) : -1;
    for (const index of new Set([forkIndex, nodes.length - 2, nodes.length - 1])) {
      if (index >= 0) markLastCacheableBlock(messages[index]!, this.cacheControl);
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

  async send(
    request: AdapterRequest,
    signal?: AbortSignal,
    onDelta?: (delta: AdapterDelta) => void,
  ): Promise<AdapterResponse> {
    const apiKey = this.options.apiKey ?? readEnvKey(API_KEY_VARIABLES);
    if (!apiKey) throw new MissingApiKeyError(this.provider, API_KEY_VARIABLES);
    const { raw, ttftMs } = await postJson({
      provider: this.provider,
      url: `${trimTrailingSlashes(this.options.baseUrl ?? DEFAULT_BASE_URL)}/v1/messages`,
      headers: { ...request.headers, "x-api-key": apiKey },
      body: onDelta
        ? appendJsonFields(request.serializedPayload, { stream: true })
        : request.serializedPayload,
      fetchImpl: this.options.fetchImpl ?? fetch,
      signal,
      timeoutMs: this.options.timeoutMs,
      stream: onDelta && { accumulator: new AnthropicStream(), onDelta },
    });
    return withTtft(this.parseResponse(raw, request.requestId, request.modelId), ttftMs);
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
