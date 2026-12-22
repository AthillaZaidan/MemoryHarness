import { truncateText } from "../../core/summarizer.js";
import type { AdapterResponse, ContextNode } from "../../core/types.js";

const MAX_ERROR_CHARS = 2_000;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
export type JsonObject = Record<string, unknown>;

export class ProviderHttpError extends Error {
  readonly status: number;

  constructor(provider: string, status: number, detail: string) {
    super(`${provider} API error ${status}: ${detail}`);
    this.name = "ProviderHttpError";
    this.status = status;
  }
}

export class MissingApiKeyError extends Error {
  readonly retryable = false;
  readonly code = "missing_api_key";

  constructor(provider: string, variables: readonly string[]) {
    super(`No API key for ${provider}: set ${variables.join(" or ")} or pass apiKey`);
    this.name = "MissingApiKeyError";
  }
}

export function asObject(value: unknown): JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}

export function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function asCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function readEnvKey(variables: readonly string[]): string | undefined {
  return variables.map((name) => process.env[name]).find((value) => value);
}

export function trimTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

export function estimateTokensByLength(text: string): number {
  return Math.ceil(text.length / 4);
}

export function describeErrorPayload(raw: unknown): string | undefined {
  const { error } = asObject(raw);
  if (error === undefined || error === null) return undefined;
  return typeof error === "string" ? error : asText(asObject(error)["message"]) || JSON.stringify(error);
}

export function errorResponse(
  provider: string,
  modelId: string,
  requestId: string,
  text: string,
  raw: unknown,
): AdapterResponse {
  return {
    requestId,
    provider,
    modelId,
    stopReason: "error",
    text,
    toolCalls: [],
    rawProviderBlocks: [],
    usage: { inputUncached: 0, cacheWrite: 0, cacheRead: 0, outputTokens: 0, raw },
  };
}

export function mapToolNames(nodes: readonly ContextNode[]): Map<string, string> {
  return new Map(
    nodes.flatMap((node) =>
      (node.irView.toolCalls ?? []).map((call): [string, string] => [call.id, call.name]),
    ),
  );
}

export async function postJson(params: {
  provider: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  fetchImpl: FetchLike;
  signal?: AbortSignal;
}): Promise<unknown> {
  const response = await params.fetchImpl(params.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...params.headers },
    body: params.body,
    signal: params.signal,
  });
  const text = await response.text();
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = undefined;
  }
  if (!response.ok) {
    const detail = describeErrorPayload(payload) ?? (text || response.statusText);
    throw new ProviderHttpError(
      params.provider,
      response.status,
      truncateText(detail, MAX_ERROR_CHARS),
    );
  }
  if (payload === undefined) throw new Error(`${params.provider} returned invalid JSON`);
  return payload;
}
