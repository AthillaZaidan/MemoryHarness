import { setTimeout as delay } from "node:timers/promises";
import type { LimitWindow } from "../core/limits.js";
import type { NormalizedUsage, ToolCall } from "../core/types.js";
import { totalInputTokens } from "../core/types.js";
import {
  isJsonObject,
  readCount,
  readText,
  resolveBinaryOnPath,
  type JsonObject,
  type SpawnImpl,
} from "./cli-runner.js";
import { LineProcess, type LineProcessExit } from "./line-process.js";
import {
  MCP_SERVER_NAME,
  McpToolServer,
  type McpCallResult,
  type McpEndpoint,
  type McpToolCall,
} from "./mcp-tool-server.js";
import {
  classifyVendorFailure,
  emptyUsage,
  StepQueue,
  VendorCliError,
  type VendorDriver,
  type VendorPart,
  type VendorReply,
  type VendorSession,
  type VendorSessionParams,
  type VendorStep,
} from "./vendor-session.js";
import { readClaudeLimits } from "./vendor-limits.js";

const BINARY_NAME = "claude";
const TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`;
const TOKEN_VARIABLE = "MH_MCP_TOKEN";
const TOOL_USE_ID_KEY = "claudecode/toolUseId";
const TOOL_TIMEOUT_MS = 86_400_000;
const STEERING_LEAD_MS = 150;

export interface ClaudeSessionDriverOptions {
  cwd: string;
  binaryPath?: string;
  env?: NodeJS.ProcessEnv;
  spawnImpl?: SpawnImpl;
  cacheRetention?: "5m" | "1h";
  onLimits?: (windows: readonly LimitWindow[]) => void;
}

function buildArgs(params: VendorSessionParams, { url }: McpEndpoint): string[] {
  const { modelId, effort, systemPrompt, resume } = params;
  const server = {
    type: "http",
    url,
    headers: { Authorization: `Bearer \${${TOKEN_VARIABLE}}` },
  };
  return [
    "-p",
    "--verbose",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--model",
    modelId,
    ...(effort && effort !== "default" ? ["--effort", effort] : []),
    "--tools",
    "",
    "--strict-mcp-config",
    "--mcp-config",
    JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: server } }),
    "--allowedTools",
    `${TOOL_PREFIX}*`,
    "--setting-sources",
    "",
    "--system-prompt",
    systemPrompt,
    ...(resume ? ["--resume", resume.sessionId] : []),
    ...(resume?.isFork ? ["--fork-session"] : []),
    ...(resume?.atMessageId ? ["--resume-session-at", resume.atMessageId] : []),
  ];
}

function readUsage(value: unknown): NormalizedUsage {
  const usage = isJsonObject(value) ? value : {};
  return {
    inputUncached: readCount(usage["input_tokens"]),
    cacheWrite: readCount(usage["cache_creation_input_tokens"]),
    cacheRead: readCount(usage["cache_read_input_tokens"]),
    outputTokens: readCount(usage["output_tokens"]),
  };
}

function describeResult(message: JsonObject): string {
  const errors: unknown[] = Array.isArray(message["errors"]) ? message["errors"] : [];
  const causes = [
    readText(message["result"]),
    ...errors.map((error) => (typeof error === "string" ? error : JSON.stringify(error))),
  ].filter(Boolean);
  const subtype = readText(message["subtype"]) ?? "an error";
  return [...new Set(causes)].join("; ") || `claude reported ${subtype}`;
}

class ClaudeSession implements VendorSession {
  sessionId = "";
  private readonly queue = new StepQueue();
  private readonly server: McpToolServer;
  private readonly answers = new Map<string, McpCallResult>();
  private readonly waiting = new Map<string, McpToolCall>();
  private readonly onLimits: ClaudeSessionDriverOptions["onLimits"];
  private process: LineProcess | undefined;
  private texts: string[] = [];
  private calls: ToolCall[] = [];
  private usage = emptyUsage();
  private messageUsage = emptyUsage();
  private cacheCreation: unknown;
  private stopReason: string | undefined;
  private messageId: string | undefined;
  private hasLostCall = false;
  private isTurnActive = false;
  private expectsReply = false;

  constructor(tools: VendorSessionParams["tools"], onLimits: ClaudeSessionDriverOptions["onLimits"]) {
    this.onLimits = onLimits;
    this.server = new McpToolServer({ tools, onCall: (call) => this.acceptCall(call) });
  }

  get isUsable(): boolean {
    return (
      this.process?.isRunning === true &&
      !this.hasLostCall &&
      this.queue.isEmpty &&
      this.isTurnActive === this.expectsReply
    );
  }

  async start(params: VendorSessionParams, options: ClaudeSessionDriverOptions): Promise<void> {
    const binary = resolveBinaryOnPath(BINARY_NAME, options.binaryPath);
    const endpoint = await this.server.listen();
    this.process = new LineProcess({
      binary,
      args: buildArgs(params, endpoint),
      cwd: options.cwd,
      env: {
        ...(options.cacheRetention ? { CLAUDE_CODE_PROMPT_CACHE_TTL: options.cacheRetention } : {}),
        ...(options.env ?? process.env),
        [TOKEN_VARIABLE]: endpoint.token,
        MCP_TOOL_TIMEOUT: String(TOOL_TIMEOUT_MS),
        ENABLE_TOOL_SEARCH: "false",
        DISABLE_AUTO_COMPACT: "1",
      },
      spawnImpl: options.spawnImpl,
      onMessage: (message) => this.accept(message),
      onExit: (exit) => this.fail(exit),
    });
  }

  async prompt(parts: readonly VendorPart[]): Promise<void> {
    this.say(parts);
  }

  async reply({ results, userParts }: VendorReply): Promise<void> {
    if (userParts.length > 0) {
      this.say(userParts);
      await delay(STEERING_LEAD_MS);
    }
    this.expectsReply = false;
    for (const [id, result] of results) {
      const call = this.waiting.get(id);
      if (call) call.respond(result);
      else this.answers.set(id, result);
      this.waiting.delete(id);
    }
  }

  readStep(onDelta?: Parameters<VendorSession["readStep"]>[0]): Promise<VendorStep> {
    return this.queue.next(onDelta);
  }

  close(): void {
    this.process?.stop();
    this.server.close();
  }

  private say(parts: readonly VendorPart[]): void {
    const content = parts.map((part) =>
      typeof part === "string"
        ? { type: "text", text: part }
        : { type: "image", source: { type: "base64", media_type: part.mediaType, data: part.data } },
    );
    this.process?.write({ type: "user", message: { role: "user", content } });
  }

  private acceptCall(call: McpToolCall): void {
    const id = readText(call.meta[TOOL_USE_ID_KEY]);
    if (!id) {
      call.respond({ content: "The tool call carried no id.", isError: true });
      return;
    }
    const answer = this.answers.get(id);
    if (answer) {
      this.answers.delete(id);
      call.respond(answer);
      return;
    }
    this.waiting.set(id, call);
    call.onClosed(() => {
      if (this.waiting.delete(id)) this.hasLostCall = true;
    });
  }

  private accept(message: JsonObject): void {
    this.sessionId = readText(message["session_id"]) ?? this.sessionId;
    if (readText(message["parent_tool_use_id"])) return;
    switch (message["type"]) {
      case "system":
        this.acceptSystem(message);
        return;
      case "stream_event":
        if (isJsonObject(message["event"])) this.acceptEvent(message["event"]);
        return;
      case "assistant":
        this.messageId = readText(message["uuid"]) ?? this.messageId;
        this.acceptBlocks(message["message"]);
        return;
      case "rate_limit_event":
        this.onLimits?.(readClaudeLimits(message["rate_limit_info"]));
        return;
      case "result":
        this.acceptResult(message);
    }
  }

  private acceptSystem(message: JsonObject): void {
    if (message["subtype"] === "api_retry") {
      const retryInMs = readCount(message["retry_delay_ms"]);
      this.queue.emit({ type: "retrying", text: "", retryInMs });
    }
    if (message["subtype"] !== "init") return;
    const servers: unknown[] = Array.isArray(message["mcp_servers"]) ? message["mcp_servers"] : [];
    const own = servers.find((server) => isJsonObject(server) && server["name"] === MCP_SERVER_NAME);
    if (isJsonObject(own) && own["status"] === "failed") {
      this.queue.fail(new VendorCliError("cli_error", "claude could not reach the mh tool server"));
    }
  }

  private acceptEvent(event: JsonObject): void {
    const delta = isJsonObject(event["delta"]) ? event["delta"] : {};
    switch (event["type"]) {
      case "message_start": {
        const body = isJsonObject(event["message"]) ? event["message"] : {};
        const usage = isJsonObject(body["usage"]) ? body["usage"] : {};
        this.messageUsage = readUsage(usage);
        this.cacheCreation = usage["cache_creation"] ?? this.cacheCreation;
        this.stopReason = undefined;
        this.isTurnActive = true;
        return;
      }
      case "content_block_start": {
        const block = isJsonObject(event["content_block"]) ? event["content_block"] : {};
        if (block["type"] === "thinking") this.queue.emit({ type: "thinking", text: "" });
        return;
      }
      case "content_block_delta": {
        const text = readText(delta["text"]);
        const thinking = readText(delta["thinking"]);
        if (delta["type"] === "text_delta" && text) this.queue.emit({ type: "text", text });
        if (delta["type"] === "thinking_delta" && thinking) {
          this.queue.emit({ type: "thinking", text: thinking });
        }
        return;
      }
      case "message_delta":
        this.stopReason = readText(delta["stop_reason"]) ?? this.stopReason;
        if (isJsonObject(event["usage"])) {
          this.messageUsage.outputTokens = readCount(event["usage"]["output_tokens"]);
        }
        return;
      case "message_stop":
        this.finishMessage();
    }
  }

  private acceptBlocks(body: unknown): void {
    const content = isJsonObject(body) ? body["content"] : undefined;
    for (const block of Array.isArray(content) ? (content as unknown[]) : []) {
      if (!isJsonObject(block)) continue;
      const text = block["type"] === "text" ? readText(block["text"]) : undefined;
      if (text) this.texts.push(text);
      const name = block["type"] === "tool_use" ? readText(block["name"]) : undefined;
      if (!name?.startsWith(TOOL_PREFIX)) continue;
      this.calls.push({
        id: String(block["id"]),
        name: name.slice(TOOL_PREFIX.length),
        args: isJsonObject(block["input"]) ? block["input"] : {},
      });
    }
  }

  private finishMessage(): void {
    const { usage, messageUsage } = this;
    usage.inputUncached += messageUsage.inputUncached;
    usage.cacheWrite += messageUsage.cacheWrite;
    usage.cacheRead += messageUsage.cacheRead;
    usage.outputTokens += messageUsage.outputTokens;
    usage.contextTokens = totalInputTokens(messageUsage) + messageUsage.outputTokens;
    this.messageUsage = emptyUsage();
    if (this.calls.length > 0) this.finishStep("tool_use");
  }

  private finishStep(stopReason: VendorStep["stopReason"]): void {
    const step: VendorStep = {
      text: this.texts.join("\n\n"),
      toolCalls: this.calls,
      stopReason,
      usage: { ...this.usage, raw: { cache_creation: this.cacheCreation } },
      messageId: this.messageId,
    };
    this.expectsReply = this.calls.length > 0;
    this.messageId = undefined;
    this.texts = [];
    this.calls = [];
    this.usage = emptyUsage();
    this.cacheCreation = undefined;
    this.queue.push(step);
  }

  private acceptResult(message: JsonObject): void {
    this.isTurnActive = false;
    if (message["is_error"] === true || (readText(message["subtype"]) ?? "success") !== "success") {
      this.queue.fail(classifyVendorFailure(BINARY_NAME, describeResult(message)));
      return;
    }
    const { stopReason } = this;
    this.finishStep(
      stopReason === "max_tokens" || stopReason === "refusal" ? stopReason : "end_turn",
    );
  }

  private fail({ exitCode, signal, spawnError, diagnostics }: LineProcessExit): void {
    this.server.close();
    if (spawnError) {
      const detail = `Could not start ${BINARY_NAME}: ${spawnError.message}`;
      this.queue.fail(new VendorCliError("cli_spawn_failed", detail));
      return;
    }
    const status = `${BINARY_NAME} exited with ${signal ?? `code ${exitCode}`}`;
    const detail = diagnostics ? `${status}: ${diagnostics}` : status;
    this.queue.fail(classifyVendorFailure(BINARY_NAME, detail, "cli_exit"));
  }
}

export class ClaudeSessionDriver implements VendorDriver {
  readonly binaryName = BINARY_NAME;
  private readonly options: ClaudeSessionDriverOptions;

  constructor(options: ClaudeSessionDriverOptions) {
    this.options = options;
  }

  async open(params: VendorSessionParams): Promise<VendorSession> {
    const session = new ClaudeSession(params.tools, this.options.onLimits);
    try {
      await session.start(params, this.options);
      return session;
    } catch (error) {
      session.close();
      throw error;
    }
  }

  close(): void {}
}
