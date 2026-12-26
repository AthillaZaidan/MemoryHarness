import { renameSync, rmSync } from "node:fs";
import path from "node:path";
import {
  countLines,
  FileArtifactStore,
  renderArtifactView,
  sha256Hex,
} from "../core/artifact-store.js";
import { MediaStore } from "../core/media-store.js";
import { FileSessionStore } from "../core/session-store.js";
import { WorkspaceSnapshotService } from "../core/snapshot.js";
import { loadPricingTable, TelemetryTracker } from "../core/telemetry.js";
import {
  systemClock,
  type AdapterRequest,
  type AdapterResponse,
  type ArtifactStore,
  type Clock,
  type PermissionPolicy,
  type PricingTable,
  type ProviderAdapter,
  type SessionStore,
  type ToolResult,
} from "../core/types.js";
import { executeUnfold } from "../core/unfold.js";
import {
  ApiLane,
  type ApiLaneOptions,
  type RawToolOutput,
  type UsagePrice,
} from "./agent-loop.js";
import {
  DEFAULT_INTERCEPTOR_CONFIG,
  interceptToolOutputs,
  type InterceptorConfig,
} from "./output-interceptor.js";
import {
  CodingTools,
  DEFAULT_OUTPUT_LIMITS,
  type CodingToolsOptions,
  type ShellCapture,
  type ShellCaptureTarget,
} from "./tools.js";
import { ToolSet, type HarnessTool, type ToolHooks } from "./toolset.js";

const DEFAULT_LANE_ID = "lane_1";
const DEFAULT_EFFORT = "high";
const DEFAULT_SYSTEM_PROMPT = [
  "You are a coding agent working in the user's workspace through the provided tools.",
  "Large tool outputs are stored as artifacts; read them with unfold and the ref shown in the preview.",
  "Use branch for exploration, then fold the findings or discard a failed approach. Discarding never reverts files.",
].join("\n");

type LaneTuning = Pick<
  ApiLaneOptions,
  | "ttlMs"
  | "contextBudgetTokens"
  | "foldThresholdTokens"
  | "branchBudget"
  | "sleep"
  | "maxRetries"
  | "retryBaseMs"
  | "maxStepsPerTurn"
  | "endpoint"
  | "getSteering"
>;

type ToolTuning = Pick<
  CodingToolsOptions,
  | "env"
  | "shellTimeoutMs"
  | "shellCaptureCapBytes"
  | "outputLimits"
  | "sandboxMode"
  | "sandboxExtraWritePaths"
>;

export type WorkspaceHooks = Pick<CodingToolsOptions, "beforeEdit" | "afterEdit" | "afterShell">;

export interface LaneExtensions
  extends Pick<
    CodingToolsOptions,
    "startBackground" | "shellHandOff" | "readableRoots" | "autoOutline" | "onFileModified"
  > {
  systemPrompt?: string | (() => string);
  extensions?: () => readonly HarnessTool[];
  isToolEnabled?: (name: string) => boolean;
  toolHooks?: ToolHooks;
  workspaceHooks?: readonly WorkspaceHooks[];
}

export interface WiredApiLaneOptions extends LaneTuning, ToolTuning, LaneExtensions {
  projectRoot: string;
  adapter: ProviderAdapter;
  permissions: PermissionPolicy;
  laneId?: string;
  modelId?: string;
  effort?: string;
  instructions?: string;
  store?: SessionStore;
  sessionId?: string;
  baseDir?: string;
  clock?: Clock;
  pricingTable?: PricingTable;
  interceptor?: Partial<InterceptorConfig>;
}

export interface SessionServices {
  store: SessionStore;
  artifacts: FileArtifactStore;
  snapshots: WorkspaceSnapshotService;
  telemetry: TelemetryTracker;
  media: MediaStore;
}

export interface WiredApiLane extends SessionServices {
  lane: ApiLane;
  tools: CodingTools;
}

const servicesByStore = new WeakMap<
  SessionStore,
  { services: SessionServices; pricing: PricingTable }
>();

export function getSessionServices(
  store: SessionStore,
  options: { clock?: Clock; pricingTable?: PricingTable } = {},
): SessionServices {
  const existing = servicesByStore.get(store);
  if (existing) {
    const { pricingTable } = options;
    if (pricingTable) {
      Object.assign(existing.pricing.models, pricingTable.models);
      existing.pricing.updatedAt = pricingTable.updatedAt;
    }
    return existing.services;
  }
  const source = options.pricingTable ?? loadPricingTable();
  const pricing: PricingTable = { ...source, models: { ...source.models } };
  const services: SessionServices = {
    store,
    artifacts: new FileArtifactStore(store),
    snapshots: new WorkspaceSnapshotService({ store }),
    telemetry: new TelemetryTracker({
      store,
      clock: options.clock ?? systemClock,
      pricingTable: pricing,
    }),
    media: new MediaStore(store.sessionDir),
  };
  servicesByStore.set(store, { services, pricing });
  return services;
}

function nextOutputNumber(artifacts: ArtifactStore): number {
  const used = artifacts.list().map(({ ref }) => Number(/^out_(\d+)$/.exec(ref)?.[1] ?? 0));
  return used.reduce((highest, current) => Math.max(highest, current), 0) + 1;
}

class ShellCaptureSpool {
  private readonly artifacts: FileArtifactStore;
  private readonly outputsDir: string;
  private readonly config: InterceptorConfig;
  private readonly pending = new Set<string>();

  constructor(
    artifacts: FileArtifactStore,
    sessionDir: string,
    config: Partial<InterceptorConfig> = {},
  ) {
    this.artifacts = artifacts;
    this.outputsDir = path.join(sessionDir, "outputs");
    this.config = { ...DEFAULT_INTERCEPTOR_CONFIG, ...config };
  }

  begin(): ShellCaptureTarget {
    let number = nextOutputNumber(this.artifacts);
    while (this.pending.has(this.partialPath(number))) number += 1;
    const partialPath = this.partialPath(number);
    rmSync(partialPath, { force: true });
    this.pending.add(partialPath);
    return { ref: `out_${number}`, partialPath, finalPath: partialPath };
  }

  async intercept(all: readonly RawToolOutput[]): Promise<ToolResult[]> {
    const outputs = all.filter(({ keepInline }) => !keepInline);
    const intercepted = await this.interceptLarge(outputs);
    return all.map((output) => {
      if (!output.keepInline) return intercepted[outputs.indexOf(output)]!;
      const { toolUseId, content, isError, exitCode } = output;
      return { toolUseId, content, isError, exitCode };
    });
  }

  private async interceptLarge(outputs: readonly RawToolOutput[]): Promise<ToolResult[]> {
    const captured = outputs.flatMap(({ capture, content }) =>
      capture ? [{ capture, content, digest: this.digest(Buffer.from(content, "utf8")) }] : [],
    );
    const { artifacts } = this;
    const publishing: ArtifactStore = {
      registerExisting: (options) => artifacts.registerExisting(options),
      get: (ref) => artifacts.get(ref),
      list: (kind) => artifacts.list(kind),
      readViewText: (ref) => artifacts.readViewText(ref),
      resolveSafePath: (ref) => artifacts.resolveSafePath(ref),
      writeArtifact: async (options) => {
        const digest = this.digest(Buffer.from(options.content));
        const index = captured.findIndex((item) => item.digest === digest);
        if (options.tool !== "run_shell" || index === -1) return artifacts.writeArtifact(options);
        const [{ capture, content }] = captured.splice(index, 1) as [(typeof captured)[number]];
        const { kind, view, tool, command, exitCode, previewSent } = options;
        return artifacts.registerExisting({
          ...this.publish(capture),
          kind,
          view,
          lines:
            options.lines ?? countLines(options.viewText ?? renderArtifactView(content, view)),
          tool,
          command,
          exitCode,
          previewSent,
        });
      },
    };
    try {
      const results = await interceptToolOutputs(publishing, outputs, this.config);
      return results.map((result, index) => {
        const { startLine } = outputs[index]!;
        return startLine === undefined ? result : { ...result, startLine };
      });
    } finally {
      for (const leftover of this.pending) rmSync(leftover, { force: true });
      this.pending.clear();
    }
  }

  private partialPath(number: number): string {
    return path.join(this.outputsDir, `out_${number}.partial`);
  }

  private digest(content: Buffer): string {
    return sha256Hex(content.subarray(0, this.config.streamHardCapBytes));
  }

  private publish(capture: ShellCapture) {
    const ref = `out_${nextOutputNumber(this.artifacts)}`;
    renameSync(capture.path, path.join(this.outputsDir, `${ref}.txt`));
    this.pending.delete(capture.path);
    return {
      ref,
      relPath: `outputs/${ref}.txt`,
      sha256: capture.sha256,
      bytes: capture.bytes,
    };
  }
}

export function trackNonGitChanges({ store, snapshots }: SessionServices): WorkspaceHooks {
  if (snapshots.getIsGitRepo()) return {};
  const currentWindow = (): string | undefined =>
    store.getRecords().findLast((record) => record.kind === "snapshot_record")?.snapshotId;
  return {
    beforeEdit: async (relPath) => {
      const window = currentWindow() ?? (await snapshots.capture("edit_window")).snapshotId;
      snapshots.recordNonGitBeforeEdit(window, relPath);
    },
    afterEdit: (relPath) => {
      const snapshotId = currentWindow();
      if (!snapshotId || !snapshots.recordNonGitAfterEdit(snapshotId, relPath)) return;
      store.append({
        kind: "snapshot_record",
        snapshotId,
        isGitRepo: false,
        nonGitBackups: snapshots.getNonGitBackups(snapshotId),
      });
    },
    afterShell: () => {
      const tracker = snapshots as { markUnknownChanges?(snapshotId?: string): void };
      tracker.markUnknownChanges?.(currentWindow());
    },
  };
}

function readAvoidableMissTokens(raw: unknown): number {
  const value = (raw as { avoidableMissTokens?: unknown } | undefined)?.avoidableMissTokens;
  return typeof value === "number" ? value : 0;
}

function priceWith(telemetry: TelemetryTracker) {
  return (request: AdapterRequest, response: AdapterResponse): UsagePrice => {
    const { provider, usage } = response;
    const { laneId, requestId, modelId } = request;
    const avoidableMissTokens = readAvoidableMissTokens(usage.raw);
    if (!telemetry.getPricingEntry(modelId, provider)) return { costUsd: 0, avoidableMissTokens };
    const { costUsd } = telemetry.recordUsage({
      laneId,
      requestId,
      provider,
      modelId,
      usage,
      avoidableMissTokens,
      isTrunk: request.forkNodeId === undefined,
    });
    return { costUsd, avoidableMissTokens };
  };
}

function buildSystemPrompt({ systemPrompt, instructions }: WiredApiLaneOptions): string {
  const base =
    typeof systemPrompt === "function" ? systemPrompt() : (systemPrompt ?? DEFAULT_SYSTEM_PROMPT);
  const extra = instructions?.trim();
  return extra ? `${base}\n\n${extra}` : base;
}

function wireLane(store: SessionStore, options: WiredApiLaneOptions): WiredApiLane {
  const { adapter, clock, permissions, projectRoot } = options;
  const services = getSessionServices(store, options);
  const { artifacts, snapshots, telemetry, media } = services;
  const spool = new ShellCaptureSpool(artifacts, store.sessionDir, options.interceptor);
  const hooks = [trackNonGitChanges(services), ...(options.workspaceHooks ?? [])];
  const supportsMedia = (mediaType: string) => adapter.supportsMedia?.(mediaType) ?? false;
  const tools = new CodingTools({
    workspaceRoot: projectRoot,
    permissions,
    env: options.env,
    shellTimeoutMs: options.shellTimeoutMs,
    shellCaptureCapBytes: options.shellCaptureCapBytes,
    sandboxMode: options.sandboxMode,
    sandboxExtraWritePaths: options.sandboxExtraWritePaths,
    outputLimits: { ...DEFAULT_OUTPUT_LIMITS, ...options.outputLimits },
    supportsMedia,
    startBackground: options.startBackground,
    shellHandOff: options.shellHandOff,
    readableRoots: options.readableRoots,
    beginShellCapture: async () => spool.begin(),
    beforeEdit: async (relPath) => {
      for (const { beforeEdit } of hooks) await beforeEdit?.(relPath);
    },
    afterEdit: async (relPath) => {
      for (const { afterEdit } of hooks) await afterEdit?.(relPath);
    },
    afterShell: (command, exitCode) => {
      for (const { afterShell } of hooks) afterShell?.(command, exitCode);
    },
    autoOutline: options.autoOutline,
    onFileModified: options.onFileModified,
  });
  const toolSet = new ToolSet({
    core: tools,
    extensions: options.extensions,
    isEnabled: options.isToolEnabled,
    supportsMedia,
    hooks: options.toolHooks,
  });
  const lane = new ApiLane({
    id: options.laneId ?? DEFAULT_LANE_ID,
    adapter,
    store,
    artifacts,
    snapshots,
    tools: toolSet,
    modelId: options.modelId ?? adapter.profile.modelId,
    effort: options.effort ?? DEFAULT_EFFORT,
    get systemPrompt() {
      return buildSystemPrompt(options);
    },
    ttlMs: options.ttlMs,
    contextBudgetTokens: options.contextBudgetTokens,
    foldThresholdTokens: options.foldThresholdTokens,
    branchBudget: options.branchBudget,
    sleep: options.sleep,
    maxRetries: options.maxRetries,
    retryBaseMs: options.retryBaseMs,
    maxStepsPerTurn: options.maxStepsPerTurn,
    endpoint: options.endpoint,
    getSteering: options.getSteering,
    loadMedia: media.load,
    saveMedia: (raw) => media.save(raw),
    clock,
    interceptOutputBatch: (outputs) => spool.intercept(outputs),
    unfold: (args) => executeUnfold(artifacts, args),
    priceUsage: priceWith(telemetry),
  });
  return { ...services, lane, tools };
}

export function createWiredApiLane(options: WiredApiLaneOptions): WiredApiLane {
  const { clock, projectRoot } = options;
  if (options.store && path.resolve(options.store.projectRoot) !== path.resolve(projectRoot)) {
    throw new Error("The session store belongs to a different project root");
  }
  const store =
    options.store ??
    FileSessionStore.open({
      projectRoot,
      sessionId: options.sessionId,
      baseDir: options.baseDir,
      clock,
    });
  try {
    return wireLane(store, options);
  } catch (error) {
    if (!options.store) void store.close();
    throw error;
  }
}
