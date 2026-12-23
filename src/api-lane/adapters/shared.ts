import { findCredential, readCredential } from "../../core/credentials.js";
import { truncateText } from "../../core/summarizer.js";
import type { AdapterDelta, AdapterResponse, ContextNode } from "../../core/types.js";

const MAX_ERROR_CHARS = 2_000;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
export type JsonObject = Record<string, unknown>;

const BILLING_CODES: ReadonlySet<string> = new Set([
  "billing_error",
  "billing_hard_limit_reached",
  "billing_not_active",
  "enforced_spend_limit_reached",
  "insufficient_credits",
  "insufficient_quota",
]);
export const BILLING_MESSAGE =
  /credit balance|insufficient (?:credits|balance|funds|quota)|(?:credits|balance) (?:is|are|has been) (?:depleted|exhausted)|spend(?:ing)? (?:cap|limit)|exceeded your current quota/i;
const ERROR_STATUS_BY_TYPE: Readonly<Record<string, number>> = {
  invalid_request_error: 400,
  authentication_error: 401,
  billing_error: 402,
  permission_error: 403,
  not_found_error: 404,
  request_too_large: 413,
  rate_limit_error: 429,
  api_error: 500,
  timeout_error: 504,
  overloaded_error: 529,
};
const DEFAULT_STREAM_ERROR_STATUS = 500;

export interface ProviderHttpErrorDetails {
  headers?: Headers;
  payload?: unknown;
}

export class ProviderHttpError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | undefined;
  readonly billing: boolean;
  readonly retryable: false | undefined;

  constructor(
    provider: string,
    status: number,
    detail: string,
    { headers, payload }: ProviderHttpErrorDetails = {},
  ) {
    super(`${provider} API error ${status}: ${detail}`);
    this.name = "ProviderHttpError";
    this.status = status;
    this.retryAfterMs = parseRetryAfter(headers) ?? parseRetryInfo(payload);
    this.billing = isBillingError(status, detail, payload, this.retryAfterMs);
    this.retryable = this.billing ? false : undefined;
  }
}

export class ProviderTimeoutError extends Error {
  readonly retryable = true;
  readonly code = "ETIMEDOUT";

  constructor(provider: string, timeoutMs: number) {
    super(`${provider} sent no data for ${timeoutMs} ms`);
    this.name = "ProviderTimeoutError";
  }
}

export class IncompleteStreamError extends Error {
  readonly retryable = true;
  readonly code = "stream_incomplete";

  constructor(provider: string) {
    super(`${provider} closed the stream before the response was complete`);
    this.name = "IncompleteStreamError";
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
  const variable = findCredential(variables);
  return variable && readCredential(variable);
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

function readErrorDetails(payload: unknown): JsonObject[] {
  return asList(asObject(asObject(payload)["error"])["details"]).map(asObject);
}

export function parseRetryAfter(
  headers: Headers | undefined,
  now: number = Date.now(),
): number | undefined {
  const milliseconds = headers?.get("retry-after-ms")?.trim();
  if (milliseconds && Number(milliseconds) >= 0) return Number(milliseconds);
  const value = headers?.get("retry-after")?.trim();
  if (!value) return undefined;
  if (Number(value) >= 0) return Number(value) * 1_000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

function parseRetryInfo(payload: unknown): number | undefined {
  for (const { retryDelay } of readErrorDetails(payload)) {
    const seconds = /^(\d+(?:\.\d+)?)s$/.exec(asText(retryDelay))?.[1];
    if (seconds) return Number(seconds) * 1_000;
  }
  return undefined;
}

function isBillingError(
  status: number,
  detail: string,
  payload: unknown,
  retryAfterMs: number | undefined,
): boolean {
  if (status === 402) return true;
  const error = asObject(asObject(payload)["error"]);
  const codes = [error["type"], error["code"], asObject(error["details"])["error_code"]];
  if (codes.some((code) => BILLING_CODES.has(asText(code)))) return true;
  if (status !== 429) return false;
  const hasDailyQuota = readErrorDetails(payload)
    .flatMap(({ violations }) => asList(violations))
    .some((violation) => asText(asObject(violation)["quotaId"]).includes("PerDay"));
  return hasDailyQuota || (retryAfterMs === undefined && BILLING_MESSAGE.test(detail));
}

export function streamErrorToHttpError(provider: string, payload: JsonObject): ProviderHttpError {
  const error = asObject(payload["error"]);
  const code = error["code"];
  const status =
    typeof code === "number"
      ? code
      : (ERROR_STATUS_BY_TYPE[asText(error["type"])] ?? DEFAULT_STREAM_ERROR_STATUS);
  const detail = truncateText(describeErrorPayload(payload) ?? "stream error", MAX_ERROR_CHARS);
  return new ProviderHttpError(provider, status, detail, { payload });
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

export interface StreamAccumulator {
  push(payload: JsonObject, emit: (delta: AdapterDelta) => void): boolean;
  isComplete(): boolean;
  finish(): unknown;
}

export async function* decodeSse(
  body: AsyncIterable<Uint8Array>,
  onChunk?: () => void,
): AsyncGenerator<string, void, undefined> {
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];

  function* takeEvents(final: boolean): Generator<string, void, undefined> {
    for (;;) {
      const end = buffer.search(/[\r\n]/);
      if (end === -1 || (!final && buffer[end] === "\r" && end === buffer.length - 1)) return;
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + (buffer.startsWith("\r\n", end) ? 2 : 1));
      if (line.startsWith("data:")) data.push(line.slice(line[5] === " " ? 6 : 5));
      else if (line === "" && data.length > 0) {
        yield data.join("\n");
        data = [];
      }
    }
  }

  for await (const chunk of body) {
    onChunk?.();
    buffer += decoder.decode(chunk, { stream: true });
    yield* takeEvents(false);
  }
  buffer += `${decoder.decode()}\n\n`;
  yield* takeEvents(true);
}

class IdleTimeout {
  readonly signal: AbortSignal | undefined;
  expired = false;
  private readonly controller = new AbortController();
  private timer: NodeJS.Timeout | undefined;
  private readonly timeoutMs: number | undefined;

  constructor(timeoutMs: number | undefined, signal: AbortSignal | undefined) {
    this.timeoutMs = timeoutMs;
    if (timeoutMs === undefined) this.signal = signal;
    else {
      this.signal = signal
        ? AbortSignal.any([signal, this.controller.signal])
        : this.controller.signal;
    }
    this.restart();
  }

  restart(): void {
    this.stop();
    if (this.timeoutMs === undefined) return;
    this.timer = setTimeout(() => {
      this.expired = true;
      this.controller.abort();
    }, this.timeoutMs);
  }

  stop(): void {
    clearTimeout(this.timer);
  }
}

export interface ProviderPayload {
  raw: unknown;
  ttftMs?: number;
}

export interface PostParams {
  provider: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  fetchImpl: FetchLike;
  signal?: AbortSignal;
  timeoutMs?: number;
  stream?: { accumulator: StreamAccumulator; onDelta: (delta: AdapterDelta) => void };
}

export function withTtft(response: AdapterResponse, ttftMs: number | undefined): AdapterResponse {
  return ttftMs === undefined ? response : { ...response, usage: { ...response.usage, ttftMs } };
}

export function appendJsonFields(serialized: string, fields: JsonObject): string {
  return `${serialized.slice(0, -1)},${JSON.stringify(fields).slice(1)}`;
}

export async function postJson(params: PostParams): Promise<ProviderPayload> {
  const idle = new IdleTimeout(params.timeoutMs, params.signal);
  try {
    return await exchange(params, idle);
  } catch (error) {
    if (idle.expired && !params.signal?.aborted) {
      throw new ProviderTimeoutError(params.provider, params.timeoutMs!);
    }
    throw error;
  } finally {
    idle.stop();
  }
}

async function exchange(params: PostParams, idle: IdleTimeout): Promise<ProviderPayload> {
  const { provider, stream } = params;
  const startedAt = performance.now();
  const response = await params.fetchImpl(params.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...params.headers },
    body: params.body,
    signal: idle.signal,
  });
  idle.restart();
  const isEventStream = response.headers.get("content-type")?.includes("text/event-stream");
  if (stream && response.ok && response.body && isEventStream) {
    return readStream(provider, response.body, stream, startedAt, idle);
  }

  const text = await response.text();
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = undefined;
  }
  if (!response.ok) {
    if (Array.isArray(payload)) payload = payload[0];
    const detail = describeErrorPayload(payload) ?? (text || response.statusText);
    throw new ProviderHttpError(
      provider,
      response.status,
      truncateText(detail, MAX_ERROR_CHARS),
      { headers: response.headers, payload },
    );
  }
  if (payload === undefined) throw new Error(`${provider} returned invalid JSON`);
  return { raw: payload };
}

async function readStream(
  provider: string,
  body: ReadableStream<Uint8Array>,
  { accumulator, onDelta }: NonNullable<PostParams["stream"]>,
  startedAt: number,
  idle: IdleTimeout,
): Promise<ProviderPayload> {
  let ttftMs: number | undefined;
  for await (const data of decodeSse(body, () => idle.restart())) {
    if (data === "[DONE]") break;
    let payload: JsonObject;
    try {
      payload = asObject(JSON.parse(data));
    } catch {
      throw new IncompleteStreamError(provider);
    }
    if (describeErrorPayload(payload) !== undefined) throw streamErrorToHttpError(provider, payload);
    const hasOutput = accumulator.push(payload, onDelta);
    if (hasOutput) ttftMs ??= Math.max(1, Math.round(performance.now() - startedAt));
  }
  if (!accumulator.isComplete()) throw new IncompleteStreamError(provider);
  return { raw: accumulator.finish(), ttftMs };
}
