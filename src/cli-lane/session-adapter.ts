import { randomUUID } from "node:crypto";
import { estimateTokensByLength, withTtft } from "../api-lane/adapters/shared.js";
import { isImageType, loadAll, type LoadMedia } from "../core/media-store.js";
import { renderNodesAsBranchText } from "../core/summarizer.js";
import type {
  AdapterDelta,
  AdapterRequest,
  AdapterResponse,
  ContextNode,
  MediaBlock,
  ProviderAdapter,
  ProviderProfile,
  ToolCall,
} from "../core/types.js";
import { isJsonObject, readText } from "./cli-runner.js";
import type { McpCallResult } from "./mcp-tool-server.js";
import {
  VendorCliError,
  type VendorDriver,
  type VendorPart,
  type VendorSession,
  type VendorStep,
} from "./vendor-session.js";

const MARKER_TYPE = "vendor_session";
const DEFAULT_IDLE_CLOSE_MS = 600_000;

interface SessionMarker {
  type: typeof MARKER_TYPE;
  vendor: string;
  sessionId: string;
  stepId: string;
}

interface LiveSession {
  session: VendorSession;
  prefixKey: string;
  stepId: string;
  pendingCallIds: readonly string[];
}

interface Anchor {
  node: ContextNode;
  marker: SessionMarker;
  tail: readonly ContextNode[];
}

export interface VendorSessionAdapterOptions {
  driver: VendorDriver;
  profile: ProviderProfile;
  idleCloseMs?: number;
}

type DeltaListener = (delta: AdapterDelta) => void;

function readMarker(node: ContextNode, vendor: string): SessionMarker | undefined {
  for (const block of node.rawProviderBlocks) {
    if (!isJsonObject(block) || block["type"] !== MARKER_TYPE || block["vendor"] !== vendor) continue;
    const sessionId = readText(block["sessionId"]);
    const stepId = readText(block["stepId"]);
    if (sessionId && stepId) return { type: MARKER_TYPE, vendor, sessionId, stepId };
  }
  return undefined;
}

function findAnchor(nodes: readonly ContextNode[], vendor: string): Anchor | undefined {
  const index = nodes.findLastIndex((node) => node.role === "assistant");
  const node = nodes[index];
  const marker = node && readMarker(node, vendor);
  return marker && { node, marker, tail: nodes.slice(index + 1) };
}

function joinTexts(nodes: readonly ContextNode[]): string {
  return nodes
    .map(({ irView }) => irView.text.trim())
    .filter(Boolean)
    .join("\n\n");
}

function loadImages(media: readonly MediaBlock[] | undefined, load: LoadMedia | undefined) {
  return loadAll(media, load)
    .filter(({ mediaType }) => isImageType(mediaType))
    .map(({ mediaType, data }) => ({ mediaType, data }));
}

function collectResults(
  nodes: readonly ContextNode[],
  load: LoadMedia | undefined,
): Map<string, McpCallResult> {
  return new Map(
    nodes.flatMap(({ irView }) =>
      (irView.toolResults ?? []).map(
        ({ toolUseId, content, isError, media }): [string, McpCallResult] => [
          toolUseId,
          { content, isError, images: loadImages(media, load) },
        ],
      ),
    ),
  );
}

function describeUserParts(
  nodes: readonly ContextNode[],
  load: LoadMedia | undefined,
): VendorPart[] {
  const text = joinTexts(nodes);
  const images = nodes.flatMap(({ irView }) => loadImages(irView.media, load));
  return [...images, ...(text ? [text] : [])];
}

function describeTail(
  calls: readonly ToolCall[],
  tail: readonly ContextNode[],
  load: LoadMedia | undefined,
): VendorPart[] {
  const byId = collectResults(tail, load);
  const answered = calls.flatMap((call) => {
    const result = byId.get(call.id);
    if (!result) return [];
    const status = result.isError ? "error" : "ok";
    return [`${call.name} ${JSON.stringify(call.args)} (${status}):\n${result.content}`];
  });
  const userParts = describeUserParts(tail, load);
  if (answered.length === 0) return userParts;
  const results = [
    "<harness_tool_results>",
    "Your last tool calls finished. These are their results, so do not repeat the calls.",
    ...answered,
    "</harness_tool_results>",
  ].join("\n\n");
  const images = [...byId.values()].flatMap((result) => result.images ?? []);
  return [
    results,
    ...images,
    ...(userParts.length > 0 ? userParts : ["Continue from these results."]),
  ];
}

function describeFreshPrompt({ nodes, loadMedia }: AdapterRequest): VendorPart[] {
  const lastAssistant = nodes.findLastIndex((node) => node.role === "assistant");
  if (lastAssistant === -1) return describeUserParts(nodes, loadMedia);
  const history = nodes.slice(0, lastAssistant + 1);
  const calls = nodes[lastAssistant]!.irView.toolCalls ?? [];
  return [
    `<earlier_conversation>\nThis session continues the conversation below.\n${renderNodesAsBranchText(history)}</earlier_conversation>`,
    ...describeTail(calls, nodes.slice(lastAssistant + 1), loadMedia),
  ];
}

function prefixKeyOf({ systemPrompt, tools }: AdapterRequest): string {
  return JSON.stringify([systemPrompt, tools]);
}

function isResumeTargetMissing(error: unknown): boolean {
  return error instanceof VendorCliError && error.code === "cli_resume_target_missing";
}

export class VendorSessionAdapter implements ProviderAdapter {
  readonly provider: string;
  readonly profile: ProviderProfile;
  private readonly driver: VendorDriver;
  private readonly idleCloseMs: number;
  private live: LiveSession[] = [];
  private idleTimer: NodeJS.Timeout | undefined;

  constructor({ driver, profile, idleCloseMs = DEFAULT_IDLE_CLOSE_MS }: VendorSessionAdapterOptions) {
    this.driver = driver;
    this.profile = profile;
    this.provider = profile.provider;
    this.idleCloseMs = idleCloseMs;
  }

  formatRequest(params: Parameters<ProviderAdapter["formatRequest"]>[0]): AdapterRequest {
    return { ...params, serializedPayload: "" };
  }

  async send(
    request: AdapterRequest,
    signal?: AbortSignal,
    onDelta?: DeltaListener,
  ): Promise<AdapterResponse> {
    signal?.throwIfAborted();
    clearTimeout(this.idleTimer);
    const anchor = findAnchor(request.nodes, this.driver.binaryName);
    if (!anchor) return this.runFresh(request, signal, onDelta);
    try {
      return await this.runAnchored(request, anchor, signal, onDelta);
    } catch (error) {
      if (!isResumeTargetMissing(error)) throw error;
      return this.runFresh(request, signal, onDelta);
    }
  }

  parseResponse(raw: unknown): AdapterResponse {
    return raw as AdapterResponse;
  }

  estimateTokens(text: string): number {
    return estimateTokensByLength(text);
  }

  supportsMedia(mediaType: string): boolean {
    return isImageType(mediaType);
  }

  dispose(): void {
    clearTimeout(this.idleTimer);
    this.retain([]);
    this.driver.close();
  }

  private runFresh(
    request: AdapterRequest,
    signal?: AbortSignal,
    onDelta?: DeltaListener,
  ): Promise<AdapterResponse> {
    this.retain([]);
    return this.runStep(
      request,
      () => this.open(request),
      (session) => session.prompt(describeFreshPrompt(request)),
      signal,
      onDelta,
    );
  }

  private runAnchored(
    request: AdapterRequest,
    { node, marker, tail }: Anchor,
    signal?: AbortSignal,
    onDelta?: DeltaListener,
  ): Promise<AdapterResponse> {
    const calls = node.irView.toolCalls ?? [];
    const prompt = describeTail(calls, tail, request.loadMedia);
    const current = this.live.find(({ stepId }) => stepId === marker.stepId);
    const trunk = this.findTrunk(request);

    if (request.forkNodeId === node.nodeId) {
      this.retain(trunk ? [trunk] : []);
      return this.runStep(
        request,
        () => this.open(request, { sessionId: marker.sessionId, isFork: true }),
        (session) => session.prompt(prompt),
        signal,
        onDelta,
      );
    }

    const results = collectResults(tail, request.loadMedia);
    const isReusable =
      current?.session.isUsable === true &&
      current.prefixKey === prefixKeyOf(request) &&
      current.pendingCallIds.every((id) => results.has(id));
    this.retain([trunk, isReusable ? current : undefined]);
    if (!isReusable) {
      return this.runStep(
        request,
        () => this.open(request, { sessionId: marker.sessionId, isFork: false }),
        (session) => session.prompt(prompt),
        signal,
        onDelta,
      );
    }
    const isBlocked = current.pendingCallIds.length > 0;
    return this.runStep(
      request,
      async () => current.session,
      (session) =>
        isBlocked
          ? session.reply({ results, userParts: describeUserParts(tail, request.loadMedia), prompt })
          : session.prompt(prompt),
      signal,
      onDelta,
    );
  }

  private open(
    { modelId, effort, systemPrompt, tools }: AdapterRequest,
    resume?: { sessionId: string; isFork: boolean },
  ): Promise<VendorSession> {
    return this.driver.open({ modelId, effort, systemPrompt, tools, resume });
  }

  private findTrunk({ forkNodeId, nodes }: AdapterRequest): LiveSession | undefined {
    const forkNode = nodes.find(({ nodeId }) => nodeId === forkNodeId);
    const marker = forkNode && readMarker(forkNode, this.driver.binaryName);
    return marker && this.live.find(({ stepId }) => stepId === marker.stepId);
  }

  private retain(kept: readonly (LiveSession | undefined)[]): void {
    for (const entry of this.live) if (!kept.includes(entry)) entry.session.close();
    this.live = this.live.filter((entry) => kept.includes(entry));
  }

  private async runStep(
    request: AdapterRequest,
    acquire: () => Promise<VendorSession>,
    start: (session: VendorSession) => Promise<void>,
    signal?: AbortSignal,
    onDelta?: DeltaListener,
  ): Promise<AdapterResponse> {
    const startedAt = performance.now();
    let ttftMs: number | undefined;
    const acquired = acquire();
    let interrupt = (): void => {};
    const interrupted = new Promise<never>((_resolve, reject) => {
      interrupt = () => reject(signal?.reason);
    });
    interrupted.catch(() => undefined);
    signal?.addEventListener("abort", interrupt, { once: true });
    const work = (async (): Promise<{ session: VendorSession; step: VendorStep }> => {
      const session = await acquired;
      await start(session);
      const step = await session.readStep((delta) => {
        ttftMs ??= performance.now() - startedAt;
        if (!signal?.aborted) onDelta?.(delta);
      });
      return { session, step };
    })();
    try {
      const { session, step } = await Promise.race([work, interrupted]);
      return withTtft(this.accept(request, session, step), ttftMs);
    } catch (error) {
      work.catch(() => undefined);
      acquired.then((session) => this.drop(session)).catch(() => undefined);
      throw error;
    } finally {
      signal?.removeEventListener("abort", interrupt);
    }
  }

  private accept(
    request: AdapterRequest,
    session: VendorSession,
    { text, toolCalls, stopReason, usage }: VendorStep,
  ): AdapterResponse {
    const { requestId, modelId } = request;
    const { sessionId } = session;
    const marker: SessionMarker = {
      type: MARKER_TYPE,
      vendor: this.driver.binaryName,
      sessionId,
      stepId: randomUUID(),
    };
    this.live = this.live.filter((entry) => entry.session !== session);
    this.live.push({
      session,
      prefixKey: prefixKeyOf(request),
      stepId: marker.stepId,
      pendingCallIds: toolCalls.map(({ id }) => id),
    });
    this.scheduleIdleClose();
    return {
      requestId,
      provider: this.provider,
      modelId,
      stopReason,
      text,
      toolCalls,
      rawProviderBlocks: [marker],
      usage,
    };
  }

  private drop(session: VendorSession): void {
    session.close();
    this.live = this.live.filter((entry) => entry.session !== session);
  }

  private scheduleIdleClose(): void {
    if (this.live.some(({ pendingCallIds }) => pendingCallIds.length > 0)) return;
    this.idleTimer = setTimeout(() => this.retain([]), this.idleCloseMs);
    this.idleTimer.unref();
  }
}
