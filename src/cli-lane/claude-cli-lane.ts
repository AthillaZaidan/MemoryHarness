import type { NormalizedUsage } from "../core/types.js";
import { totalInputTokens } from "../core/types.js";
import {
  CliLane,
  isJsonObject,
  readCount,
  readText,
  type CliInvocation,
  type CliLaneOptions,
  type CliPermissionMode,
  type CliStreamItem,
  type CliStreamParser,
  type CliTurnSummary,
  type JsonObject,
} from "./cli-runner.js";

export type ClaudeCliLaneOptions = CliLaneOptions;

const PERMISSION_ARGS: Readonly<Record<CliPermissionMode, readonly string[]>> = {
  ask: ["--permission-mode", "manual", "--permission-prompts", "none"],
  "auto-read": ["--permission-mode", "plan"],
  "allow-session": ["--permission-mode", "acceptEdits"],
};

function readUsage(value: unknown): NormalizedUsage | undefined {
  if (!isJsonObject(value)) return undefined;
  return {
    inputUncached: readCount(value["input_tokens"]),
    cacheWrite: readCount(value["cache_creation_input_tokens"]),
    cacheRead: readCount(value["cache_read_input_tokens"]),
    outputTokens: readCount(value["output_tokens"]),
    raw: value,
  };
}

function describeFailure(message: JsonObject): string {
  const errors: unknown[] = Array.isArray(message["errors"]) ? message["errors"] : [];
  const causes = [
    readText(message["result"]),
    ...errors.map((error) => (typeof error === "string" ? error : JSON.stringify(error))),
    readText(message["startup_failure_reason"]),
  ];
  return [...new Set(causes.filter(Boolean))].join("; ");
}

function describeBinaryBlock(block: unknown): string | undefined {
  if (!isJsonObject(block)) return undefined;
  const source = isJsonObject(block["source"]) ? block["source"] : block;
  if (typeof source["data"] !== "string") return undefined;
  const kind = readText(block["type"]) ?? "binary";
  const mediaType = readText(source["media_type"]) ?? readText(source["mimeType"]) ?? "unknown";
  return `[${kind} omitted: ${mediaType} ${Buffer.byteLength(source["data"], "base64")} bytes]`;
}

function flattenContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content === undefined ? "" : JSON.stringify(content);
  return content
    .map((block: unknown) =>
      isJsonObject(block) && typeof block["text"] === "string"
        ? block["text"]
        : (describeBinaryBlock(block) ?? JSON.stringify(block)),
    )
    .join("\n");
}

export class ClaudeStreamParser implements CliStreamParser {
  private readonly usageByMessage = new Map<string, NormalizedUsage>();
  private readonly summary: CliTurnSummary = {};

  accept(message: JsonObject): CliStreamItem[] {
    this.summary.sessionId = readText(message["session_id"]) ?? this.summary.sessionId;
    if (message["type"] === "result") {
      this.acceptResult(message);
      return [];
    }
    const body = message["message"];
    if (!isJsonObject(body) || readText(message["parent_tool_use_id"])) return [];
    const blocks: unknown[] = Array.isArray(body["content"]) ? body["content"] : [];
    if (message["type"] === "assistant") {
      this.acceptUsage(body);
      return blocks.flatMap((block) => this.readAssistantBlock(block));
    }
    return message["type"] === "user" ? blocks.flatMap((block) => this.readUserBlock(block)) : [];
  }

  finish(): CliTurnSummary {
    if (this.summary.usage || this.usageByMessage.size === 0) return this.summary;
    const usage: NormalizedUsage = {
      inputUncached: 0,
      cacheWrite: 0,
      cacheRead: 0,
      outputTokens: 0,
    };
    for (const part of this.usageByMessage.values()) {
      usage.inputUncached += part.inputUncached;
      usage.cacheWrite += part.cacheWrite;
      usage.cacheRead += part.cacheRead;
      usage.outputTokens += part.outputTokens;
    }
    return { ...this.summary, usage };
  }

  private acceptUsage(body: JsonObject): void {
    const usage = readUsage(body["usage"]);
    if (!usage) return;
    const messageId = readText(body["id"]) ?? `message_${this.usageByMessage.size}`;
    this.usageByMessage.set(messageId, usage);
    this.summary.contextTokens = totalInputTokens(usage) + usage.outputTokens;
  }

  private acceptResult(message: JsonObject): void {
    const usage = readUsage(message["usage"]);
    if (usage && typeof message["ttft_ms"] === "number") {
      usage.ttftMs = message["ttft_ms"];
    }
    this.summary.usage = usage;
    if (typeof message["total_cost_usd"] === "number") {
      this.summary.cumulativeCostUsd = message["total_cost_usd"];
    }
    const subtype = readText(message["subtype"]) ?? "success";
    const ok = message["is_error"] !== true && subtype === "success";
    this.summary.result = ok
      ? { ok }
      : { ok, message: describeFailure(message) || `claude reported ${subtype}` };
  }

  private readAssistantBlock(block: unknown): CliStreamItem[] {
    if (!isJsonObject(block)) return [];
    if (block["type"] === "text") {
      const text = readText(block["text"]);
      return text ? [{ type: "text", text }] : [];
    }
    if (block["type"] !== "tool_use") return [];
    return [
      {
        type: "tool_call",
        toolCall: {
          id: String(block["id"]),
          name: String(block["name"]),
          args: isJsonObject(block["input"]) ? block["input"] : {},
        },
      },
    ];
  }

  private readUserBlock(block: unknown): CliStreamItem[] {
    if (!isJsonObject(block) || block["type"] !== "tool_result") return [];
    return [
      {
        type: "tool_result",
        toolResult: {
          toolUseId: String(block["tool_use_id"]),
          content: flattenContent(block["content"]),
          isError: block["is_error"] === true,
        },
      },
    ];
  }
}

export class ClaudeCliLane extends CliLane {
  constructor(options: ClaudeCliLaneOptions) {
    super(options, "claude", "anthropic");
  }

  protected buildInvocation(prompt: string): CliInvocation {
    return {
      args: [
        "-p",
        "--verbose",
        ...this.commonArgs(this.modelId, PERMISSION_ARGS[this.permissionMode]),
      ],
      stdinText: prompt,
    };
  }

  protected createParser(): CliStreamParser {
    return new ClaudeStreamParser();
  }
}
