import type {
  AdapterDelta,
  AdapterResponse,
  NormalizedUsage,
  ToolCall,
  ToolDefinition,
} from "../core/types.js";
import type { McpCallResult } from "./mcp-tool-server.js";

const RESUME_TARGET_MISSING =
  /resume_target_not_found|no conversation found with session id|no message found with message\.uuid|(?:conversation|session) \S+ not found|session not found/i;
const AUTH_REQUIRED =
  /authentication required|not logged in|please run \/login|invalid api key|oauth token (?:has )?expired|failed to authenticate/i;
const UNAVAILABLE =
  /API Error: (?:429|5\d\d)|overloaded|connection error|unable to connect|no such host|network error/i;
const USAGE_LIMIT = /(?:hit|reached) your .{0,40}limit|usage limit|quota (?:exceeded|exhausted)|resource_exhausted/i;

export type VendorErrorCode =
  | "cli_auth_required"
  | "cli_usage_limit"
  | "cli_unavailable"
  | "cli_resume_target_missing"
  | "cli_spawn_failed"
  | "cli_exit"
  | "cli_error";

export class VendorCliError extends Error {
  readonly code: VendorErrorCode;
  readonly retryable = false;

  constructor(code: VendorErrorCode, message: string) {
    super(message);
    this.name = "VendorCliError";
    this.code = code;
  }
}

export function classifyVendorFailure(
  binaryName: string,
  detail: string,
  fallback: VendorErrorCode = "cli_error",
): VendorCliError {
  if (RESUME_TARGET_MISSING.test(detail)) {
    return new VendorCliError("cli_resume_target_missing", detail);
  }
  if (AUTH_REQUIRED.test(detail)) {
    return new VendorCliError(
      "cli_auth_required",
      `${binaryName} is not signed in. Run "${binaryName}" once interactively to sign in (${detail})`,
    );
  }
  if (USAGE_LIMIT.test(detail)) return new VendorCliError("cli_usage_limit", detail);
  return new VendorCliError(UNAVAILABLE.test(detail) ? "cli_unavailable" : fallback, detail);
}

export interface VendorStep {
  text: string;
  toolCalls: ToolCall[];
  stopReason: Exclude<AdapterResponse["stopReason"], "error">;
  usage: NormalizedUsage;
  messageId?: string;
}

export interface VendorImage {
  mediaType: string;
  data: string;
}

export type VendorPart = string | VendorImage;

export interface VendorReply {
  results: ReadonlyMap<string, McpCallResult>;
  userParts: readonly VendorPart[];
  prompt: readonly VendorPart[];
}

export interface VendorSession {
  readonly sessionId: string;
  readonly isUsable: boolean;
  prompt(parts: readonly VendorPart[]): Promise<void>;
  reply(reply: VendorReply): Promise<void>;
  readStep(onDelta?: (delta: AdapterDelta) => void): Promise<VendorStep>;
  close(): void;
}

export interface VendorResume {
  sessionId: string;
  isFork: boolean;
  atMessageId?: string;
}

export interface VendorSessionParams {
  modelId: string;
  effort: string;
  systemPrompt: string;
  tools: readonly ToolDefinition[];
  resume?: VendorResume;
}

export interface VendorDriver {
  readonly binaryName: string;
  open(params: VendorSessionParams): Promise<VendorSession>;
  close(): void;
}

export class StepQueue {
  private readonly steps: VendorStep[] = [];
  private failure: Error | undefined;
  private waiter: { resolve(step: VendorStep): void; reject(error: Error): void } | undefined;
  private listener: ((delta: AdapterDelta) => void) | undefined;

  get isEmpty(): boolean {
    return this.steps.length === 0 && this.failure === undefined;
  }

  push(step: VendorStep): void {
    if (this.waiter) this.settle((waiter) => waiter.resolve(step));
    else this.steps.push(step);
  }

  fail(error: Error): void {
    this.failure ??= error;
    this.settle((waiter) => waiter.reject(error));
  }

  emit(delta: AdapterDelta): void {
    this.listener?.(delta);
  }

  next(onDelta?: (delta: AdapterDelta) => void): Promise<VendorStep> {
    const ready = this.steps.shift();
    if (ready) return Promise.resolve(ready);
    if (this.failure) return Promise.reject(this.failure);
    this.listener = onDelta;
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }

  private settle(act: (waiter: NonNullable<StepQueue["waiter"]>) => void): void {
    const { waiter } = this;
    this.waiter = undefined;
    this.listener = undefined;
    if (waiter) act(waiter);
  }
}

export function emptyUsage(): NormalizedUsage {
  return { inputUncached: 0, cacheWrite: 0, cacheRead: 0, outputTokens: 0 };
}
