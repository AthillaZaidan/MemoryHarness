import { loadAll, type LoadMedia } from "../../core/media-store.js";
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
  asCount,
  asList,
  asObject,
  asText,
  describeErrorPayload,
  errorResponse,
  estimateTokensByLength,
  mapToolNames,
  MissingApiKeyError,
  postJson,
  readEnvKey,
  trimTrailingSlashes,
  withTtft,
  type FetchLike,
  type JsonObject,
  type StreamAccumulator,
} from "./shared.js";

const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com";
const API_KEY_VARIABLES = ["GEMINI_API_KEY", "GOOGLE_API_KEY"] as const;

const THINKING_LEVELS: Readonly<Record<string, string>> = {
  minimal: "MINIMAL",
  low: "LOW",
  medium: "MEDIUM",
  high: "HIGH",
  xhigh: "XHIGH",
  max: "XHIGH",
};

const FINISH_REASONS: Readonly<Record<string, AdapterResponse["stopReason"]>> = {
  STOP: "end_turn",
  MAX_TOKENS: "max_tokens",
  CONTINUATION: "max_tokens",
  SAFETY: "refusal",
  RECITATION: "refusal",
  LANGUAGE: "refusal",
  BLOCKLIST: "refusal",
  PROHIBITED_CONTENT: "refusal",
  SPII: "refusal",
  ESCALATION: "refusal",
};

export interface GeminiAdapterOptions {
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
  maxOutputTokens?: number;
  profile?: ProviderProfile;
  timeoutMs?: number;
}

interface ToolContext {
  load: LoadMedia | undefined;
  names: ReadonlyMap<string, string>;
  wireIds: ReadonlySet<string>;
}

function collectToolContext(
  nodes: readonly ContextNode[],
  load: LoadMedia | undefined,
): ToolContext {
  const wireIds = nodes.flatMap((node) =>
    node.rawProviderBlocks.length > 0
      ? node.rawProviderBlocks.map((part) => asText(asObject(asObject(part)["functionCall"])["id"]))
      : (node.irView.toolCalls ?? []).map((call) => call.id),
  );
  return { load, names: mapToolNames(nodes), wireIds: new Set(wireIds.filter(Boolean)) };
}

function buildMedia(media: readonly MediaBlock[] | undefined, load: LoadMedia | undefined) {
  return loadAll(media, load).map(({ mediaType, data }) => ({
    inlineData: { mimeType: mediaType, data },
  }));
}

function buildParts(node: ContextNode, { names, wireIds, load }: ToolContext): unknown[] {
  if (node.rawProviderBlocks.length > 0) return node.rawProviderBlocks;
  const { text, toolCalls = [], toolResults = [], media } = node.irView;
  const parts: unknown[] = toolResults.map((result) => {
    const attached = buildMedia(result.media, load);
    return {
      functionResponse: {
        ...(wireIds.has(result.toolUseId) ? { id: result.toolUseId } : {}),
        name: names.get(result.toolUseId) ?? "unknown_tool",
        response: result.isError ? { error: result.content } : { output: result.content },
        ...(attached.length > 0 ? { parts: attached } : {}),
      },
    };
  });
  parts.push(...buildMedia(media, load));
  if (text || (toolCalls.length === 0 && toolResults.length === 0)) parts.push({ text });
  for (const call of toolCalls) {
    parts.push({ functionCall: { id: call.id, name: call.name, args: call.args } });
  }
  return parts;
}

const MERGEABLE_PART_KEYS: ReadonlySet<string> = new Set(["text", "thought"]);

function isPlainText(part: JsonObject | undefined): part is JsonObject {
  return (
    part !== undefined &&
    typeof part["text"] === "string" &&
    Object.keys(part).every((key) => MERGEABLE_PART_KEYS.has(key))
  );
}

class GeminiStream implements StreamAccumulator {
  private response: JsonObject = {};
  private candidate: JsonObject = {};
  private readonly parts: JsonObject[] = [];

  push(chunk: JsonObject, emit: (delta: AdapterDelta) => void): boolean {
    Object.assign(this.response, chunk);
    const candidate = asObject(asList(chunk["candidates"])[0]);
    Object.assign(this.candidate, candidate);
    const parts = asList(asObject(candidate["content"])["parts"]).map(asObject);
    for (const part of parts) {
      this.append(part);
      const text = asText(part["text"]);
      if (text) emit({ type: part["thought"] === true ? "thinking" : "text", text });
    }
    return parts.length > 0;
  }

  isComplete(): boolean {
    const { blockReason } = asObject(this.response["promptFeedback"]);
    return Boolean(this.candidate["finishReason"] || blockReason);
  }

  finish(): unknown {
    const content = { role: "model", parts: this.parts };
    return { ...this.response, candidates: [{ ...this.candidate, content }] };
  }

  private append(part: JsonObject): void {
    const last = this.parts.at(-1);
    if (isPlainText(last) && isPlainText(part) && last["thought"] === part["thought"]) {
      last["text"] = asText(last["text"]) + asText(part["text"]);
    } else {
      this.parts.push({ ...part });
    }
  }
}

export class GeminiAdapter implements ProviderAdapter {
  readonly provider = "gemini";
  readonly profile: ProviderProfile;
  private readonly options: GeminiAdapterOptions;

  constructor(options: GeminiAdapterOptions = {}) {
    this.options = options;
    this.profile = options.profile ?? { ...PROVIDER_PROFILES["gemini-4"]! };
  }

  estimateTokens(text: string): number {
    return estimateTokensByLength(text);
  }

  supportsMedia(): boolean {
    return true;
  }

  formatRequest(params: Parameters<ProviderAdapter["formatRequest"]>[0]): AdapterRequest {
    const { maxOutputTokens } = this.options;
    const thinkingLevel = THINKING_LEVELS[params.effort];
    const toolContext = collectToolContext(params.nodes, params.loadMedia);
    const body = {
      ...(params.systemPrompt
        ? { systemInstruction: { parts: [{ text: params.systemPrompt }] } }
        : {}),
      ...(params.tools.length > 0
        ? {
            tools: [
              {
                functionDeclarations: params.tools.map((tool) => ({
                  name: tool.name,
                  description: tool.description,
                  parametersJsonSchema: tool.inputSchema,
                })),
              },
            ],
          }
        : {}),
      generationConfig: {
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        ...(thinkingLevel ? { thinkingConfig: { thinkingLevel } } : {}),
      },
      contents: params.nodes.map((node) => ({
        role: node.role === "assistant" ? "model" : "user",
        parts: buildParts(node, toolContext),
      })),
    };
    return { ...params, serializedPayload: JSON.stringify(body) };
  }

  async send(
    request: AdapterRequest,
    signal?: AbortSignal,
    onDelta?: (delta: AdapterDelta) => void,
  ): Promise<AdapterResponse> {
    const apiKey = this.options.apiKey ?? readEnvKey(API_KEY_VARIABLES);
    if (!apiKey) throw new MissingApiKeyError(this.provider, API_KEY_VARIABLES);
    const baseUrl = trimTrailingSlashes(this.options.baseUrl ?? DEFAULT_BASE_URL);
    const model = encodeURIComponent(request.modelId.replace(/^models\//, ""));
    const method = onDelta ? "streamGenerateContent?alt=sse" : "generateContent";
    const { raw, ttftMs } = await postJson({
      provider: this.provider,
      url: `${baseUrl}/v1beta/models/${model}:${method}`,
      headers: { ...request.headers, "x-goog-api-key": apiKey },
      body: request.serializedPayload,
      fetchImpl: this.options.fetchImpl ?? fetch,
      signal,
      timeoutMs: this.options.timeoutMs,
      stream: onDelta && { accumulator: new GeminiStream(), onDelta },
    });
    return withTtft(this.parseResponse(raw, request.requestId, request.modelId), ttftMs);
  }

  parseResponse(raw: unknown, requestId: string, modelId: string): AdapterResponse {
    const payload = asObject(raw);
    const candidate = asObject(asList(payload["candidates"])[0]);
    const blockReason = asText(asObject(payload["promptFeedback"])["blockReason"]);
    const finishReason = asText(candidate["finishReason"]);
    const nativeParts = asList(asObject(candidate["content"])["parts"]);
    const failure = describeErrorPayload(raw);
    if (failure !== undefined || (!blockReason && !finishReason && nativeParts.length === 0)) {
      const message = failure ?? "Gemini returned no candidates";
      return errorResponse(this.provider, modelId, requestId, message, raw);
    }

    const parts = nativeParts.map(asObject);
    const toolCalls = parts
      .filter((part) => part["functionCall"] !== undefined)
      .map((part, index) => {
        const call = asObject(part["functionCall"]);
        return {
          id: asText(call["id"]) || `${requestId}_call_${index + 1}`,
          name: asText(call["name"]),
          args: asObject(call["args"]),
        };
      });
    const finished = blockReason ? "refusal" : (FINISH_REASONS[finishReason || "STOP"] ?? "error");
    const text = parts
      .filter((part) => part["thought"] !== true)
      .map((part) => asText(part["text"]))
      .join("");
    const usage = asObject(payload["usageMetadata"]);
    const cacheRead = asCount(usage["cachedContentTokenCount"]);
    return {
      requestId,
      provider: this.provider,
      modelId,
      stopReason: finished === "end_turn" && toolCalls.length > 0 ? "tool_use" : finished,
      text:
        finished === "error"
          ? asText(candidate["finishMessage"]) || `Gemini stopped with ${finishReason}`
          : text,
      toolCalls,
      rawProviderBlocks: nativeParts,
      usage: {
        inputUncached: Math.max(0, asCount(usage["promptTokenCount"]) - cacheRead),
        cacheWrite: 0,
        cacheRead,
        outputTokens: asCount(usage["candidatesTokenCount"]) + asCount(usage["thoughtsTokenCount"]),
        raw: payload["usageMetadata"],
      },
    };
  }
}
