import type { JsonObject } from "../cli-lane/cli-runner.js";

export type ServerMessageListener = (message: JsonObject) => void;

export interface RequestHooks {
  signal?: AbortSignal;
  headers?: Readonly<Record<string, string>>;
}

export interface McpTransport {
  onServerMessage: ServerMessageListener;
  onClosed: (error: Error) => void;
  start(): Promise<void>;
  request(message: JsonObject & { id: number }, hooks?: RequestHooks): Promise<JsonObject>;
  notify(message: JsonObject): Promise<void>;
  usePersistentHeaders?(headers: Readonly<Record<string, string>>): void;
  listen?(): void;
  close(): void;
}

export class McpConnectionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "McpConnectionError";
  }
}

export class McpSessionEndedError extends McpConnectionError {
  constructor() {
    super("the server ended the session");
    this.name = "McpSessionEndedError";
  }
}

export class McpAuthRequiredError extends Error {
  readonly challenge: string | undefined;

  constructor(challenge?: string) {
    super("the server needs a sign-in");
    this.name = "McpAuthRequiredError";
    this.challenge = challenge;
  }
}

export class McpHttpStatusError extends McpConnectionError {
  readonly status: number;

  constructor(status: number, detail: string) {
    super(`the server answered HTTP ${status}${detail ? `: ${detail}` : ""}`);
    this.name = "McpHttpStatusError";
    this.status = status;
  }
}

export function isResponse(message: JsonObject): boolean {
  return message["method"] === undefined && ("result" in message || "error" in message);
}

export function requestCancelled(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason;
  return reason instanceof Error ? reason : new Error("the request was cancelled");
}
