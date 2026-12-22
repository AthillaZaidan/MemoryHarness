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

export type AgyCliLaneOptions = CliLaneOptions;

const PERMISSION_ARGS: Readonly<Record<CliPermissionMode, readonly string[]>> = {
  ask: ["--mode", "plan"],
  "auto-read": ["--mode", "plan"],
  "allow-session": ["--mode", "accept-edits"],
};

function readUsage(value: unknown): NormalizedUsage | undefined {
  if (!isJsonObject(value)) return undefined;
  const input = readCount(value["input_tokens"]);
  const cacheRead = readCount(value["cache_read_tokens"]);
  return {
    inputUncached: input >= cacheRead ? input - cacheRead : input,
    cacheWrite: 0,
    cacheRead,
    outputTokens: readCount(value["output_tokens"]),
    raw: value,
  };
}

function addUsage(total: NormalizedUsage | undefined, part: NormalizedUsage): NormalizedUsage {
  return {
    inputUncached: (total?.inputUncached ?? 0) + part.inputUncached,
    cacheWrite: 0,
    cacheRead: (total?.cacheRead ?? 0) + part.cacheRead,
    outputTokens: (total?.outputTokens ?? 0) + part.outputTokens,
  };
}

export class AgyStreamParser implements CliStreamParser {
  private readonly turnId: string;
  private readonly textByStep = new Map<string, string>();
  private readonly openTools = new Set<string>();
  private readonly summary: CliTurnSummary = {};
  private emittedText = false;

  constructor(turnId: string) {
    this.turnId = turnId;
  }

  accept(message: JsonObject): CliStreamItem[] {
    const event = readText(message["event"]);
    const payload = event ? message[event] : undefined;
    const body = isJsonObject(payload) ? payload : {};
    this.summary.sessionId =
      readText(body["conversation_id"]) ??
      readText(message["conversation_id"]) ??
      this.summary.sessionId;
    if (event === "step_update") return this.acceptStep(body);
    return event === "result" ? this.acceptResult(body) : [];
  }

  finish(): CliTurnSummary {
    return this.summary;
  }

  private acceptStep(step: JsonObject): CliStreamItem[] {
    const stepKey = String(step["step_index"]);
    const settled = step["state"] !== "ACTIVE";
    if (settled) this.acceptUsage(step);
    if (step["step_type"] === "tool") return this.acceptTool(step, stepKey, settled);
    if (step["step_type"] !== "agent_response") return [];
    const messageId = `${this.turnId}_step_${stepKey}`;
    const delta = readText(step["text_delta"]);
    const text = (this.textByStep.get(messageId) ?? "") + (delta ?? "");
    const deltas: CliStreamItem[] = delta ? [{ type: "text_delta", messageId, text: delta }] : [];
    if (!settled) {
      this.textByStep.set(messageId, text);
      return deltas;
    }
    this.textByStep.delete(messageId);
    return [...deltas, ...this.finishText(messageId, text)];
  }

  private acceptUsage(step: JsonObject): void {
    const usage = readUsage(step["usage"]);
    if (!usage) return;
    this.summary.usage = addUsage(this.summary.usage, usage);
    if (step["step_type"] === "agent_response") {
      this.summary.contextTokens = totalInputTokens(usage) + usage.outputTokens;
    }
  }

  private acceptTool(step: JsonObject, stepKey: string, settled: boolean): CliStreamItem[] {
    const info = isJsonObject(step["tool_info"]) ? step["tool_info"] : {};
    const id = `${this.turnId}_step_${stepKey}`;
    const items: CliStreamItem[] = [];
    if (!this.openTools.has(id) && (settled || isJsonObject(info["parameters"]))) {
      this.openTools.add(id);
      items.push({
        type: "tool_call",
        toolCall: {
          id,
          name: readText(info["name"]) ?? readText(step["tool_name"]) ?? "unknown_tool",
          args: isJsonObject(info["parameters"]) ? info["parameters"] : {},
        },
      });
    }
    if (settled) {
      const error = info["error"];
      const isError = isJsonObject(error) || step["state"] === "ERROR";
      const output = typeof info["output"] === "string" ? info["output"] : "";
      const message = isJsonObject(error) ? (readText(error["message"]) ?? "") : "";
      items.push({
        type: "tool_result",
        toolResult: {
          toolUseId: id,
          content: [output, message].filter(Boolean).join("\n"),
          isError,
        },
      });
    }
    return items;
  }

  private acceptResult(result: JsonObject): CliStreamItem[] {
    const unfinished = [...this.textByStep].flatMap(([messageId, text]) =>
      this.finishText(messageId, text),
    );
    this.textByStep.clear();
    this.summary.usage ??= readUsage(result["usage"]);
    const status = readText(result["status"]) ?? "UNKNOWN";
    const ok = status === "SUCCESS";
    this.summary.result = ok
      ? { ok }
      : { ok, message: readText(result["error"]) ?? `agy reported status ${status}` };
    return this.emittedText
      ? unfinished
      : [
          ...unfinished,
          ...this.finishText(`${this.turnId}_response`, readText(result["response"]) ?? ""),
        ];
  }

  private finishText(messageId: string, text: string): CliStreamItem[] {
    if (!text) return [];
    if (!text.trim()) return [{ type: "message_reset", messageId }];
    this.emittedText = true;
    return [{ type: "text", text, messageId }];
  }
}

export class AgyCliLane extends CliLane {
  constructor(options: AgyCliLaneOptions) {
    super(options, "agy", "gemini");
  }

  protected buildInvocation(prompt: string): CliInvocation {
    return {
      args: [
        "--input-format",
        "stream-json",
        ...this.commonArgs(this.modelId, PERMISSION_ARGS[this.permissionMode]),
      ],
      stdinText: `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`,
    };
  }

  protected createParser(turnId: string): CliStreamParser {
    return new AgyStreamParser(turnId);
  }
}
