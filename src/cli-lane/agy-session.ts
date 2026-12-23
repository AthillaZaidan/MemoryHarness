import { randomUUID } from "node:crypto";
import type { AdapterDelta, NormalizedUsage, ToolDefinition } from "../core/types.js";
import { AcpClient } from "./acp-client.js";
import {
  isJsonObject,
  readCount,
  readText,
  resolveBinaryOnPath,
  type JsonObject,
  type SpawnImpl,
} from "./cli-runner.js";
import { MCP_SERVER_NAME, McpToolServer, type McpToolCall } from "./mcp-tool-server.js";
import {
  StepQueue,
  VendorCliError,
  type VendorDriver,
  type VendorPart,
  type VendorReply,
  type VendorSession,
  type VendorSessionParams,
  type VendorStep,
} from "./vendor-session.js";

const BINARY_NAME = "agy";
const CONVERSATION_KEY = "antigravity.google/conversation_id";
const DEFAULT_CALL_SETTLE_MS = 150;
const DEFAULT_CALL_HOLD_MS = 150_000;
const DIRECT_TOOL_PREFIX = `mcp_${MCP_SERVER_NAME}_`;
const DIRECT_TOOLS_VERSION = "1.5.26";
const BUILT_IN_TOOLS_NOTE =
  "The built-in file, search, edit, and command tools are not part of this session, and calls to them are denied.";

export interface AgySessionDriverOptions {
  cwd: string;
  binaryPath?: string;
  env?: NodeJS.ProcessEnv;
  spawnImpl?: SpawnImpl;
  callSettleMs?: number;
  callHoldMs?: number;
}

interface AgySessionOptions {
  sessionId: string;
  client: AcpClient;
  callSettleMs: number;
  callHoldMs: number;
  onClose: () => void;
}

interface UsageTotals {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

const NO_USAGE: UsageTotals = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

function asRecord(value: unknown): JsonObject {
  return isJsonObject(value) ? value : {};
}

function describeTools(tools: readonly ToolDefinition[]): string {
  return [
    `Your tools come from the MCP server "${MCP_SERVER_NAME}". Call each one with call_mcp_tool, ServerName "${MCP_SERVER_NAME}", and the ToolName and Arguments listed below.`,
    "The full schemas are listed here, so never read the schema files.",
    `Use only the ${MCP_SERVER_NAME} tools. ${BUILT_IN_TOOLS_NOTE}`,
    ...tools.map(
      ({ name, description, inputSchema }) =>
        `- ${name}: ${description} Arguments schema: ${JSON.stringify(inputSchema)}`,
    ),
  ].join("\n");
}

function isAtLeast(version: string, minimum: string): boolean {
  return version.localeCompare(minimum, "en", { numeric: true }) >= 0;
}

function promptBlock(part: VendorPart): JsonObject {
  return typeof part === "string"
    ? { type: "text", text: part }
    : { type: "image", mimeType: part.mediaType, data: part.data };
}

class AgySession implements VendorSession {
  readonly sessionId: string;
  private readonly client: AcpClient;
  private readonly options: AgySessionOptions;
  private readonly queue = new StepQueue();
  private readonly held = new Map<string, McpToolCall>();
  private incoming: { id: string; call: McpToolCall }[] = [];
  private settleTimer: NodeJS.Timeout | undefined;
  private holdTimer: NodeJS.Timeout | undefined;
  private activePrompt: Promise<void> | undefined;
  private promptNumber = 0;
  private text = "";
  private totals = NO_USAGE;
  private reported = NO_USAGE;
  private contextTokens = 0;
  private isDetached = false;
  private isClosed = false;

  constructor(options: AgySessionOptions) {
    this.options = options;
    this.sessionId = options.sessionId;
    this.client = options.client;
  }

  get isUsable(): boolean {
    return this.client.isRunning && !this.isClosed && this.queue.isEmpty;
  }

  async prompt(parts: readonly VendorPart[]): Promise<void> {
    await this.activePrompt;
    if (this.isClosed) throw new VendorCliError("cli_error", "The agy session is closed");
    this.isDetached = false;
    this.text = "";
    this.totals = NO_USAGE;
    this.reported = NO_USAGE;
    this.promptNumber += 1;
    const number = this.promptNumber;
    this.activePrompt = this.client
      .request("session/prompt", { sessionId: this.sessionId, prompt: parts.map(promptBlock) })
      .then(
        (result) => this.finishPrompt(number, result),
        (error: Error) => {
          if (!this.isDetached) this.queue.fail(error);
        },
      );
  }

  async reply({ results, userParts, prompt }: VendorReply): Promise<void> {
    clearTimeout(this.holdTimer);
    const isAnswerable =
      !this.isDetached &&
      userParts.length === 0 &&
      [...this.held.values()].every((call) => call.isOpen);
    if (!isAnswerable) {
      this.detach();
      await this.prompt(prompt);
      return;
    }
    for (const [id, call] of this.held) {
      call.respond(results.get(id) ?? { content: "No result was recorded.", isError: true });
    }
    this.held.clear();
  }

  readStep(onDelta?: (delta: AdapterDelta) => void): Promise<VendorStep> {
    return this.queue.next(onDelta);
  }

  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.detach();
    this.options.onClose();
    if (this.client.isRunning) {
      this.client.request("session/close", { sessionId: this.sessionId }).catch(() => undefined);
    }
  }

  fail(error: Error): void {
    clearTimeout(this.settleTimer);
    clearTimeout(this.holdTimer);
    this.queue.fail(error);
  }

  acceptCall(call: McpToolCall): void {
    if (this.isDetached || this.isClosed) {
      call.respond({ content: "This turn was interrupted.", isError: true });
      return;
    }
    this.incoming.push({ id: `agy_${randomUUID()}`, call });
    clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => this.deliverCalls(), this.options.callSettleMs);
  }

  acceptUpdate(update: JsonObject): void {
    if (this.isDetached || this.isClosed) return;
    const text = readText(asRecord(update["content"])["text"]);
    switch (update["sessionUpdate"]) {
      case "agent_message_chunk": {
        const added = this.text ? text : text?.trimStart();
        if (!added) return;
        this.text += added;
        this.queue.emit({ type: "text", text: added });
        return;
      }
      case "agent_thought_chunk":
        if (text) this.queue.emit({ type: "thinking", text });
        return;
      case "usage_update":
        this.contextTokens = readCount(update["used"]) || this.contextTokens;
        this.acceptTotals(asRecord(asRecord(update["_meta"])["antigravity"])["turnUsage"]);
    }
  }

  private acceptTotals(value: unknown): void {
    if (!isJsonObject(value)) return;
    this.totals = {
      input: readCount(value["inputTokens"]),
      cacheRead: readCount(value["cachedReadTokens"]),
      cacheWrite: readCount(value["cachedWriteTokens"]),
      output: readCount(value["outputTokens"]),
    };
  }

  private takeUsage(): NormalizedUsage {
    const { totals, reported } = this;
    this.reported = totals;
    return {
      inputUncached: Math.max(0, totals.input - reported.input),
      cacheWrite: Math.max(0, totals.cacheWrite - reported.cacheWrite),
      cacheRead: Math.max(0, totals.cacheRead - reported.cacheRead),
      outputTokens: Math.max(0, totals.output - reported.output),
      ...(this.contextTokens > 0 ? { contextTokens: this.contextTokens } : {}),
    };
  }

  private takeText(): string {
    const text = this.text.trimEnd();
    this.text = "";
    return text;
  }

  private deliverCalls(): void {
    const { incoming } = this;
    this.incoming = [];
    for (const { id, call } of incoming) this.held.set(id, call);
    this.holdTimer = setTimeout(() => this.detach(), this.options.callHoldMs);
    this.holdTimer.unref();
    this.queue.push({
      text: this.takeText(),
      toolCalls: incoming.map(({ id, call: { name, args } }) => ({ id, name, args })),
      stopReason: "tool_use",
      usage: this.takeUsage(),
    });
  }

  private finishPrompt(number: number, result: JsonObject): void {
    if (this.isDetached || this.isClosed || number !== this.promptNumber) return;
    this.acceptTotals(result["usage"]);
    const reason = result["stopReason"];
    if (reason === "cancelled") {
      this.queue.fail(new VendorCliError("cli_error", "agy cancelled the turn"));
      return;
    }
    this.queue.push({
      text: this.takeText(),
      toolCalls: [],
      stopReason: reason === "max_tokens" || reason === "refusal" ? reason : "end_turn",
      usage: this.takeUsage(),
    });
  }

  private detach(): void {
    clearTimeout(this.settleTimer);
    clearTimeout(this.holdTimer);
    if (this.isDetached) return;
    this.isDetached = true;
    this.incoming = [];
    this.held.clear();
    if (this.activePrompt && this.client.isRunning) {
      this.client.notify("session/cancel", { sessionId: this.sessionId });
    }
  }
}

interface AgyConnection {
  client: AcpClient;
  loaded: Set<string>;
  hasDirectTools: boolean;
}

export class AgySessionDriver implements VendorDriver {
  readonly binaryName = BINARY_NAME;
  private readonly options: AgySessionDriverOptions;
  private readonly sessions = new Map<string, AgySession>();
  private directToolNames: ReadonlySet<string> = new Set();
  private server: McpToolServer | undefined;
  private client: AcpClient | undefined;
  private connection: Promise<AgyConnection> | undefined;

  constructor(options: AgySessionDriverOptions) {
    this.options = options;
  }

  async open(params: VendorSessionParams): Promise<VendorSession> {
    const { client, loaded, hasDirectTools } = await this.connect();
    const setup = await this.describeSetup(params, hasDirectTools);
    const sessionId = await this.openSession(client, loaded, params, setup);
    loaded.add(sessionId);
    const { callSettleMs = DEFAULT_CALL_SETTLE_MS, callHoldMs = DEFAULT_CALL_HOLD_MS } = this.options;
    const session = new AgySession({
      sessionId,
      client,
      callSettleMs,
      callHoldMs,
      onClose: () => {
        if (this.sessions.get(sessionId) !== session) return;
        this.sessions.delete(sessionId);
        loaded.delete(sessionId);
      },
    });
    this.sessions.set(sessionId, session);
    for (const [configId, value] of [
      ["mode", "default"],
      ["model", params.modelId],
    ]) {
      await client.request("session/set_config_option", { sessionId, configId, value });
    }
    return session;
  }

  close(): void {
    this.client?.stop();
    this.client = undefined;
    this.connection = undefined;
    this.sessions.clear();
    this.server?.close();
    this.server = undefined;
  }

  private async openSession(
    client: AcpClient,
    loaded: ReadonlySet<string>,
    { resume }: VendorSessionParams,
    setup: JsonObject,
  ): Promise<string> {
    if (!resume) return this.readSessionId(await client.request("session/new", setup));
    const { sessionId, isFork } = resume;
    const existing = { ...setup, sessionId };
    const isHeld = isFork && loaded.has(sessionId);
    if (!isHeld) await client.request("session/resume", existing);
    return isFork ? this.readSessionId(await client.request("session/fork", existing)) : sessionId;
  }

  private readSessionId(result: JsonObject): string {
    const sessionId = readText(result["sessionId"]);
    if (!sessionId) throw new VendorCliError("cli_error", "agy returned no session id");
    return sessionId;
  }

  private async describeSetup(
    { tools, systemPrompt }: VendorSessionParams,
    hasDirectTools: boolean,
  ): Promise<JsonObject> {
    this.server ??= new McpToolServer({
      tools,
      onCall: (call) => {
        const session = this.sessions.get(String(call.meta[CONVERSATION_KEY]));
        if (session) session.acceptCall(call);
        else call.respond({ content: "This session is closed.", isError: true });
      },
    });
    this.server.setTools(tools);
    const { url, token } = await this.server.listen();
    const headers = [{ name: "Authorization", value: `Bearer ${token}` }];
    this.directToolNames = new Set(tools.map(({ name }) => `${DIRECT_TOOL_PREFIX}${name}`));
    const guide = hasDirectTools
      ? `Your tools are the ones named ${DIRECT_TOOL_PREFIX}*. ${BUILT_IN_TOOLS_NOTE}`
      : describeTools(tools);
    const append = `${systemPrompt}\n\n${guide}`;
    return {
      cwd: this.options.cwd,
      mcpServers: [{ type: "http", name: MCP_SERVER_NAME, url, headers }],
      _meta: {
        antigravity: {
          systemPrompt: { append },
          ...(hasDirectTools ? { eagerMcpServers: [MCP_SERVER_NAME] } : {}),
        },
      },
    };
  }

  private connect(): Promise<AgyConnection> {
    this.connection ??= this.startClient().catch((error: unknown) => {
      this.connection = undefined;
      throw error;
    });
    return this.connection;
  }

  private async startClient(): Promise<AgyConnection> {
    const { cwd, binaryPath, env = process.env, spawnImpl } = this.options;
    const client = new AcpClient({
      binary: resolveBinaryOnPath(BINARY_NAME, binaryPath),
      binaryName: BINARY_NAME,
      args: ["acp"],
      cwd,
      env,
      spawnImpl,
      onUpdate: (sessionId, update) => this.sessions.get(sessionId)?.acceptUpdate(update),
      onRequest: (method, params) => this.decidePermission(method, params),
      onExit: (error) => {
        if (this.client !== client) return;
        this.client = undefined;
        this.connection = undefined;
        for (const session of this.sessions.values()) session.fail(error);
        this.sessions.clear();
      },
    });
    this.client = client;
    const { agentInfo } = await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "memory-harness", version: "1" },
    });
    const version = readText(asRecord(agentInfo)["version"]) ?? "0";
    return { client, loaded: new Set(), hasDirectTools: isAtLeast(version, DIRECT_TOOLS_VERSION) };
  }

  private decidePermission(method: string, params: JsonObject): JsonObject | undefined {
    if (method !== "session/request_permission") return undefined;
    const { name, args, rawInput } = asRecord(params["toolCall"]);
    const input = asRecord(args ?? rawInput);
    const isOwnTool =
      this.directToolNames.has(String(name)) ||
      (name === "call_mcp_tool" && input["ServerName"] === MCP_SERVER_NAME);
    const kind = isOwnTool ? "allow_once" : "reject_once";
    const options: unknown[] = Array.isArray(params["options"]) ? params["options"] : [];
    const option = options.find((item) => isJsonObject(item) && item["kind"] === kind);
    return {
      outcome: isJsonObject(option)
        ? { outcome: "selected", optionId: option["optionId"] }
        : { outcome: "cancelled" },
    };
  }
}
