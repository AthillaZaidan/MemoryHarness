import type {
  AdapterRequest,
  AdapterResponse,
  Clock,
  ContextNode,
  ProviderAdapter,
  ProviderProfile,
  ToolCall,
  ToolDefinition,
} from "../../core/types.js";
import {
  CacheSimEngine,
  PROVIDER_PROFILES,
  type SimCacheBlock,
  type SimRequestResult,
} from "./cache-sim-engine.js";

export interface ScriptedResponderResult {
  stopReason: AdapterResponse["stopReason"];
  text: string;
  toolCalls?: ToolCall[];
  rawProviderBlocks?: unknown[];
  outputTokens?: number;
}

export type ScriptedResponder = (
  request: AdapterRequest,
  simResult: SimRequestResult,
) => ScriptedResponderResult | Promise<ScriptedResponderResult>;

export interface CacheSimAdapterOptions {
  profile?: ProviderProfile;
  modelId?: string;
  clock?: Clock;
  responder?: ScriptedResponder;
  estimateTokens?: (text: string) => number;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries = keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`);
  return `{${entries.join(",")}}`;
}

function serializeNode(node: ContextNode): string {
  if (node.rawProviderBlocks.length > 0) {
    return JSON.stringify({
      role: node.role,
      blocks: node.rawProviderBlocks,
    });
  }
  return JSON.stringify({
    role: node.role,
    text: node.irView.text,
    ...(node.irView.toolCalls !== undefined ? { toolCalls: node.irView.toolCalls } : {}),
    ...(node.irView.toolResults !== undefined ? { toolResults: node.irView.toolResults } : {}),
  });
}

function defaultEstimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export class CacheSimAdapter implements ProviderAdapter {
  readonly provider: string;
  readonly profile: ProviderProfile;
  readonly engine: CacheSimEngine;
  private readonly responder: ScriptedResponder;
  private readonly estimator: (text: string) => number;
  private readonly blocksByRequest = new WeakMap<AdapterRequest, SimCacheBlock[]>();

  constructor(options: CacheSimAdapterOptions = {}) {
    const profile =
      options.profile ??
      PROVIDER_PROFILES[options.modelId ?? "claude-sonnet-5-6"] ??
      PROVIDER_PROFILES["claude-sonnet-5-6"]!;
    this.profile = profile;
    this.provider = profile.provider;
    this.engine = new CacheSimEngine({ profile, clock: options.clock });
    this.estimator = options.estimateTokens ?? defaultEstimateTokens;
    this.responder =
      options.responder ??
      (() => ({
        stopReason: "end_turn",
        text: "ok",
        toolCalls: [],
        outputTokens: 16,
      }));
  }

  estimateTokens(text: string): number {
    return this.estimator(text);
  }

  formatRequest(params: {
    requestId: string;
    laneId: string;
    modelId: string;
    effort: string;
    systemPrompt: string;
    tools: readonly ToolDefinition[];
    nodes: readonly ContextNode[];
    forkNodeId?: string;
  }): AdapterRequest {
    const toolsJson = stableStringify(params.tools);
    const staticHeader = JSON.stringify({
      modelId: params.modelId,
      effort: params.effort,
      systemPrompt: params.systemPrompt,
      toolsJson,
    });

    // Determine explicit breakpoint positions (max 4 on Anthropic):
    // (1) static system+tools block (index 0)
    // (2) forkNodeId (if provided)
    // (3) previous node (nodes.length - 2)
    // (4) tail node (nodes.length - 1)
    const bpSet = new Set<number>();
    if (this.profile.supportsExplicitBreakpoints) {
      bpSet.add(0);
      if (params.forkNodeId !== undefined) {
        const forkIdx = params.nodes.findIndex((n) => n.nodeId === params.forkNodeId);
        if (forkIdx !== -1) {
          bpSet.add(forkIdx + 1);
        }
      }
      if (params.nodes.length >= 2) {
        bpSet.add(params.nodes.length - 1);
      }
      if (params.nodes.length >= 1) {
        bpSet.add(params.nodes.length);
      }
    }

    const blocks: SimCacheBlock[] = [
      {
        content: staticHeader,
        tokens: this.estimator(staticHeader),
        positionCost: 1,
        cacheBreakpoint: bpSet.has(0),
      },
    ];

    const serializedParts: string[] = [staticHeader];
    for (let i = 0; i < params.nodes.length; i += 1) {
      const node = params.nodes[i]!;
      const serialized = serializeNode(node);
      serializedParts.push(serialized);
      blocks.push({
        content: serialized,
        tokens: this.estimator(serialized),
        positionCost: 1, // Parallel tool calls / results count as 1 lookback position.
        cacheBreakpoint: bpSet.has(i + 1),
      });
    }

    const request: AdapterRequest = {
      requestId: params.requestId,
      laneId: params.laneId,
      modelId: params.modelId,
      effort: params.effort,
      systemPrompt: params.systemPrompt,
      tools: params.tools,
      nodes: params.nodes,
      ...(params.forkNodeId !== undefined ? { forkNodeId: params.forkNodeId } : {}),
      serializedPayload: serializedParts.join("\n"),
    };

    this.blocksByRequest.set(request, blocks);
    return request;
  }

  async send(request: AdapterRequest, signal?: AbortSignal): Promise<AdapterResponse> {
    if (signal?.aborted) {
      throw new Error("CacheSimAdapter request aborted");
    }

    const blocks =
      this.blocksByRequest.get(request) ?? [
        {
          content: request.serializedPayload,
          tokens: this.estimator(request.serializedPayload),
          positionCost: 1,
          cacheBreakpoint: this.profile.supportsExplicitBreakpoints,
        },
      ];

    const simResult = this.engine.simulateRequest(
      request.laneId,
      blocks,
      request.serializedPayload,
    );
    const scripted = await this.responder(request, simResult);
    const toolCalls = scripted.toolCalls ?? [];
    const outputTokens = scripted.outputTokens ?? this.estimator(scripted.text);
    const rawProviderBlocks =
      scripted.rawProviderBlocks ?? [{ type: "text", text: scripted.text }];

    return {
      requestId: request.requestId,
      provider: this.provider,
      modelId: request.modelId,
      stopReason: scripted.stopReason,
      text: scripted.text,
      toolCalls,
      rawProviderBlocks,
      usage: {
        inputUncached: simResult.inputUncached,
        cacheWrite: simResult.cacheWrite,
        cacheRead: simResult.cacheRead,
        outputTokens,
        ttftMs: 1,
        raw: simResult,
      },
    };
  }

  parseResponse(raw: unknown, requestId: string, modelId: string): AdapterResponse {
    const obj = (raw ?? {}) as Partial<AdapterResponse>;
    return {
      requestId,
      provider: this.provider,
      modelId,
      stopReason: obj.stopReason ?? "end_turn",
      text: obj.text ?? "",
      toolCalls: obj.toolCalls ?? [],
      rawProviderBlocks: obj.rawProviderBlocks ?? [],
      usage: obj.usage ?? {
        inputUncached: 0,
        cacheWrite: 0,
        cacheRead: 0,
        outputTokens: 0,
      },
    };
  }
}
