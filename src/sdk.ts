import path from "node:path";
import {
  applyConfig,
  chooseLane,
  ReplSession,
  startMcp,
  type LaneKind,
  type RunReplOptions,
} from "./cli/repl.js";
import { listReadyLanes } from "./cli/agent-host.js";
import { loadInstructions } from "./cli/instructions.js";
import { startPluginHost } from "./cli/plugin-commands.js";
import { KeyStore, useSavedKeys } from "./core/credentials.js";
import type { LaneEvent, PermissionDecision, PermissionMode, PermissionRequest } from "./core/types.js";
import { loadCustomizations } from "./customize/index.js";
import { parseMcpServers } from "./mcp/config.js";
import type { McpHub } from "./mcp/hub.js";
import type { PluginHost } from "./plugins/host.js";
import type { Plugin, PluginTool } from "./plugins/types.js";
import type { UserQuestion } from "./runtime/question.js";

export interface HarnessOptions {
  workspace: string;
  lane?: LaneKind;
  model?: string;
  effort?: string;
  sessionId?: string;
  permission?: PermissionMode;
  onPermission?: (request: PermissionRequest) => Promise<PermissionDecision> | PermissionDecision;
  onQuestion?: (
    questions: readonly UserQuestion[],
  ) => Promise<readonly (readonly string[])[]> | readonly (readonly string[])[];
  onNotice?: (notice: string) => void;
  instructions?: string;
  tools?: readonly PluginTool[];
  plugins?: readonly Plugin[];
  mcpServers?: Record<string, unknown>;
  loadsFiles?: boolean;
  homeDir?: string;
}

export interface HarnessUsage {
  requests: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface HarnessResult {
  text: string;
  stopReason: string;
  error?: string;
  usage: HarnessUsage;
}

export interface RunOptions {
  signal?: AbortSignal;
  onEvent?: (event: LaneEvent) => void;
}

export class Harness {
  private readonly session: ReplSession;
  private readonly mcp: McpHub | undefined;
  private readonly plugins: PluginHost;
  private isRunning = false;
  private isClosed = false;

  constructor(session: ReplSession, plugins: PluginHost, mcp: McpHub | undefined) {
    this.session = session;
    this.plugins = plugins;
    this.mcp = mcp;
  }

  get sessionId(): string {
    return this.session.store.sessionId;
  }

  get modelId(): string {
    return this.session.activeLane.modelId;
  }

  async run(prompt: string, { signal, onEvent }: RunOptions = {}): Promise<HarnessResult> {
    if (this.isClosed) throw new Error("The harness is closed");
    if (this.isRunning) throw new Error("A prompt is already running");
    const usage: HarnessUsage = {
      requests: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    };
    this.isRunning = true;
    const agentsBefore = { ...this.session.agents.usage };
    try {
      const watch = (event: LaneEvent): void => {
        if (event.type === "usage") {
          const { inputUncached, cacheWrite, cacheRead, outputTokens } = event.usage;
          usage.requests += 1;
          usage.inputTokens += inputUncached + cacheWrite + cacheRead;
          usage.cacheReadTokens += cacheRead;
          usage.outputTokens += outputTokens;
          usage.costUsd += event.costUsd;
        }
        onEvent?.(event);
      };
      const result = await this.session.runOnce(prompt, watch, { signal });
      const agents = this.session.agents.usage;
      usage.requests += agents.requests - agentsBefore.requests;
      usage.costUsd += agents.costUsd - agentsBefore.costUsd;
      return { ...result, usage };
    } finally {
      this.isRunning = false;
    }
  }

  async *stream(
    prompt: string,
    { signal }: Pick<RunOptions, "signal"> = {},
  ): AsyncGenerator<LaneEvent, HarnessResult> {
    const stop = new AbortController();
    const waiting: LaneEvent[] = [];
    let wake = (): void => undefined;
    let isDone = false;
    const work = this.run(prompt, {
      signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
      onEvent: (event) => {
        waiting.push(event);
        wake();
      },
    }).finally(() => {
      isDone = true;
      wake();
    });
    work.catch(() => undefined);
    try {
      for (;;) {
        yield* waiting.splice(0);
        if (waiting.length > 0) continue;
        if (isDone) return await work;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      stop.abort();
      await work.catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    if (this.isClosed) return;
    this.isClosed = true;
    this.session.interrupt();
    this.mcp?.close();
    await this.session.close();
    await this.plugins.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

export async function createHarness(options: HarnessOptions): Promise<Harness> {
  const { workspace, homeDir, tools = [], plugins: inline = [], loadsFiles = true } = options;
  const { onPermission, onQuestion, onNotice } = options;
  const requested: RunReplOptions = {
    projectRoot: workspace,
    homeDir,
    baseDir: homeDir && path.join(homeDir, ".memoryharness"),
    lane: options.lane,
    modelId: options.model,
    effort: options.effort,
    sessionId: options.sessionId,
    permissionMode: options.permission,
  };
  if (!loadsFiles && options.lane === undefined && options.model === undefined) {
    throw new Error("Set lane or model when loadsFiles is false");
  }
  if (loadsFiles) useSavedKeys(new KeyStore(homeDir));
  const chosen = await chooseLane(requested, "headless");
  const configured = loadsFiles ? applyConfig(chosen) : chosen;
  const added = parseMcpServers(options.mcpServers, { scope: "user", source: "createHarness" });
  if (added.warnings.length > 0) throw new Error(added.warnings.join("\n"));
  const names = new Set(added.servers.map(({ name }) => name));
  const configuredServers = (configured.mcpServers ?? []).filter(({ name }) => !names.has(name));
  const mcp = startMcp({ ...configured, mcpServers: [...added.servers, ...configuredServers] });
  const own: Plugin[] = tools.length > 0 ? [{ name: "tools", setup: () => ({ tools }) }] : [];
  const plugins = startPluginHost({
    projectRoot: workspace,
    homeDir,
    baseDir: configured.baseDir,
    inline: [...own, ...inline],
    loadsFiles,
  });
  try {
    const found = loadsFiles ? loadInstructions({ workspace, homeDir }) : undefined;
    const text = [found?.text, options.instructions].filter(Boolean).join("\n\n");
    const session = await ReplSession.open({
      ...configured,
      mcp,
      plugins,
      instructions: { sources: [], warnings: [], isTruncated: false, ...found, text },
      customizations: loadsFiles ? loadCustomizations({ workspace, homeDir }) : undefined,
      agentLanes: listReadyLanes(configured.lane),
      onPermission: async (request) => (await onPermission?.(request)) ?? "deny",
      onQuestion: onQuestion && (async (questions) => onQuestion(questions)),
      io: {
        isHeadless: true,
        write: (chunk) => {
          if (chunk.trim()) onNotice?.(chunk.trim());
        },
        ask: async () => undefined,
      },
    });
    for (const note of session.startupNotes) onNotice?.(note);
    if (session.declinedLane) {
      await session.close();
      throw new Error(`Session ${session.store.sessionId} already runs on another lane`);
    }
    return new Harness(session, plugins, mcp);
  } catch (error) {
    mcp?.close();
    await plugins.close();
    throw error;
  }
}
