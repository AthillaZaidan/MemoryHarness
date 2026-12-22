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

function textBlockId(messageId: string, index: number): string {
  return index === 0 ? messageId : `${messageId}#${index}`;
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
  private readonly finalTextBlocks = new Map<string, number>();
  private readonly summary: CliTurnSummary = {};
  private streamedMessageId: string | undefined;
  private streamedTextBlocks = 0;
  private streamedTextId = "";
  private unfinishedTextId: string | undefined;

  accept(message: JsonObject): CliStreamItem[] {
    this.summary.sessionId = readText(message["session_id"]) ?? this.summary.sessionId;
    if (message["type"] === "result") {
      this.acceptResult(message);
      return [];
    }
    if (readText(message["parent_tool_use_id"])) return [];
    if (message["type"] === "system") return this.readSystemStatus(message);
    if (message["type"] === "stream_event") return this.acceptStreamEvent(message["event"]);
    const body = message["message"];
    if (!isJsonObject(body)) return [];
    const blocks: unknown[] = Array.isArray(body["content"]) ? body["content"] : [];
    if (message["type"] === "assistant") {
      this.acceptUsage(body);
      return blocks.flatMap((block) => this.readAssistantBlock(block, readText(body["id"])));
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

  private readSystemStatus(message: JsonObject): CliStreamItem[] {
    if (message["subtype"] === "api_retry") {
      const retryInMs = readCount(message["retry_delay_ms"]);
      return [{ type: "status", phase: "retrying", retryInMs }];
    }
    if (message["subtype"] !== "status") return [];
    const phase = message["status"] === "compacting" ? "compacting" : "waiting";
    return [{ type: "status", phase }];
  }

  private acceptStreamEvent(event: unknown): CliStreamItem[] {
    if (!isJsonObject(event)) return [];
    if (event["type"] === "message_start") {
      const unfinished = this.unfinishedTextId;
      this.unfinishedTextId = undefined;
      this.streamedMessageId = isJsonObject(event["message"])
        ? readText(event["message"]["id"])
        : undefined;
      this.streamedTextBlocks = 0;
      return unfinished ? [{ type: "message_reset", messageId: unfinished }] : [];
    }
    const messageId = this.streamedMessageId;
    if (!messageId) return [];
    const block = event["content_block"];
    if (event["type"] === "content_block_start" && isJsonObject(block)) {
      if (block["type"] === "thinking") return [{ type: "status", phase: "thinking" }];
      if (block["type"] === "text") {
        this.streamedTextId = textBlockId(messageId, this.streamedTextBlocks);
        this.streamedTextBlocks += 1;
      }
      return [];
    }
    const delta = event["delta"];
    if (event["type"] !== "content_block_delta" || !isJsonObject(delta)) return [];
    if (delta["type"] === "thinking_delta") {
      const text = readText(delta["thinking"]);
      return text ? [{ type: "thinking_delta", messageId, text }] : [];
    }
    const text = delta["type"] === "text_delta" ? readText(delta["text"]) : undefined;
    if (!text) return [];
    this.unfinishedTextId = this.streamedTextId;
    return [{ type: "text_delta", messageId: this.streamedTextId, text }];
  }

  private finishTextBlock(messageId: string): string {
    const index = this.finalTextBlocks.get(messageId) ?? 0;
    this.finalTextBlocks.set(messageId, index + 1);
    const id = textBlockId(messageId, index);
    if (this.unfinishedTextId === id) this.unfinishedTextId = undefined;
    return id;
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

  private readAssistantBlock(block: unknown, bodyId: string | undefined): CliStreamItem[] {
    if (!isJsonObject(block)) return [];
    if (block["type"] === "text") {
      const text = readText(block["text"]);
      const messageId = bodyId === undefined ? undefined : this.finishTextBlock(bodyId);
      return text ? [{ type: "text", text, ...(messageId ? { messageId } : {}) }] : [];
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
        "--include-partial-messages",
        ...this.commonArgs(this.modelId, PERMISSION_ARGS[this.permissionMode]),
      ],
      stdinText: prompt,
    };
  }

  protected createParser(): CliStreamParser {
    return new ClaudeStreamParser();
  }
}
