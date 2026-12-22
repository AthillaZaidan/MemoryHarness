import { decodeSse } from "../api-lane/adapters/shared.js";
import { parseNdjsonLine, type JsonObject } from "../cli-lane/cli-runner.js";
import type { FetchImpl } from "../web/fetch-page.js";
import {
  isResponse,
  McpAuthRequiredError,
  McpConnectionError,
  McpHttpStatusError,
  McpSessionEndedError,
  requestCancelled,
  type McpTransport,
  type RequestHooks,
} from "./transport.js";

const SESSION_HEADER = "mcp-session-id";
const MAX_ERROR_CHARS = 500;
const LISTEN_RETRY_MS = 5_000;
const MAX_LISTEN_FAILURES = 5;
const ENDPOINT_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;
const METHOD_KEEPING_REDIRECTS: ReadonlySet<number> = new Set([307, 308]);

export interface McpAuthorizer {
  token(): Promise<string | undefined>;
  refresh(rejected: string | undefined): Promise<boolean>;
}

export interface HttpTransportOptions {
  url: string;
  headers: Readonly<Record<string, string>>;
  authorizer?: McpAuthorizer;
  fetchImpl?: FetchImpl;
}

abstract class HttpBase {
  onServerMessage = (_message: JsonObject): void => undefined;
  onClosed = (_error: Error): void => undefined;
  protected readonly options: HttpTransportOptions;
  protected readonly closing = new AbortController();
  protected persistentHeaders: Readonly<Record<string, string>> = {};

  constructor(options: HttpTransportOptions) {
    this.options = options;
  }

  usePersistentHeaders(headers: Readonly<Record<string, string>>): void {
    this.persistentHeaders = headers;
  }

  protected async fetch(
    url: string,
    init: RequestInit & { headers: Record<string, string> },
    signal?: AbortSignal,
  ): Promise<Response> {
    const { headers, authorizer, fetchImpl = fetch } = this.options;
    const signals = [this.closing.signal, ...(signal ? [signal] : [])];
    const send = async (token: string | undefined): Promise<Response> => {
      let target = url;
      for (let hops = 0; ; hops += 1) {
        const response = await fetchImpl(target, {
          ...init,
          headers: {
            ...headers,
            ...this.persistentHeaders,
            ...init.headers,
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          redirect: "manual",
          signal: AbortSignal.any(signals),
        });
        const location = response.headers.get("location");
        if (!METHOD_KEEPING_REDIRECTS.has(response.status) || !location) return response;
        await response.body?.cancel();
        const next = new URL(location, target);
        if (next.origin !== new URL(url).origin || hops >= MAX_REDIRECTS) {
          throw new Error(`it redirects to ${next.origin}; use that URL in the configuration`);
        }
        target = next.href;
      }
    };
    try {
      const token = await authorizer?.token();
      const response = await send(token);
      const challenge = response.headers.get("www-authenticate") ?? undefined;
      if (response.status === 403 && /error="?insufficient_scope/i.test(challenge ?? "")) {
        await response.body?.cancel();
        throw new McpAuthRequiredError(challenge);
      }
      if (response.status !== 401) return response;
      await response.body?.cancel();
      if (!(await authorizer?.refresh(token))) throw new McpAuthRequiredError(challenge);
      const retried = await send(await authorizer!.token());
      if (retried.status !== 401) return retried;
      await retried.body?.cancel();
      throw new McpAuthRequiredError(retried.headers.get("www-authenticate") ?? undefined);
    } catch (error) {
      if (signal?.aborted) throw requestCancelled(signal);
      if (error instanceof McpAuthRequiredError) throw error;
      const { cause } = error as { cause?: { message?: string } };
      const detail = cause?.message ?? (error as Error).message;
      throw new McpConnectionError(`cannot reach ${new URL(url).host}: ${detail}`, { cause: error });
    }
  }

  protected async readFailure(response: Response): Promise<JsonObject> {
    const text = await response.text().catch(() => "");
    const message = parseNdjsonLine(text);
    if (message && "error" in message) return message;
    throw new McpHttpStatusError(response.status, text.trim().slice(0, MAX_ERROR_CHARS));
  }
}

export class StreamableHttpTransport extends HttpBase implements McpTransport {
  private sessionId: string | undefined;

  async start(): Promise<void> {}

  async request(
    message: JsonObject & { id: number },
    { signal, headers = {} }: RequestHooks = {},
  ): Promise<JsonObject> {
    const response = await this.post(message, headers, signal);
    const session = response.headers.get(SESSION_HEADER);
    if (session) this.sessionId = session;
    if (!response.ok) {
      if (response.status === 404 && this.sessionId) {
        await response.body?.cancel();
        const error = new McpSessionEndedError();
        this.sessionId = undefined;
        this.onClosed(error);
        throw error;
      }
      return this.readFailure(response);
    }
    if (!/^text\/event-stream\b/i.test(response.headers.get("content-type") ?? "")) {
      const answer = parseNdjsonLine(await response.text());
      if (answer && isResponse(answer)) return answer;
      throw new McpConnectionError("the server sent an answer that is not JSON-RPC");
    }
    try {
      for await (const data of decodeSse(response.body!)) {
        const received = parseNdjsonLine(data);
        if (!received) continue;
        if (isResponse(received) && received["id"] === message.id) return received;
        if (!isResponse(received)) this.onServerMessage(received);
      }
    } catch (error) {
      if (signal?.aborted) throw requestCancelled(signal);
      throw new McpConnectionError("the response stream broke", { cause: error });
    }
    throw new McpConnectionError("the response stream ended without an answer");
  }

  async notify(message: JsonObject): Promise<void> {
    const response = await this.post(message, {});
    await response.body?.cancel();
  }

  listen(): void {
    void this.listenForMessages();
  }

  close(): void {
    if (this.closing.signal.aborted) return;
    if (this.sessionId) void this.endSession(this.sessionId);
    else this.closing.abort();
  }

  private post(
    message: JsonObject,
    headers: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<Response> {
    return this.fetch(
      this.options.url,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(this.sessionId ? { [SESSION_HEADER]: this.sessionId } : {}),
          ...headers,
        },
        body: JSON.stringify(message),
      },
      signal,
    );
  }

  private async endSession(sessionId: string): Promise<void> {
    this.sessionId = undefined;
    const request = this.fetch(
      this.options.url,
      { method: "DELETE", headers: { [SESSION_HEADER]: sessionId } },
      AbortSignal.timeout(1_000),
    );
    await request.then((response) => response.body?.cancel()).catch(() => undefined);
    this.closing.abort();
  }

  private async listenForMessages(): Promise<void> {
    let failures = 0;
    while (!this.closing.signal.aborted && failures < MAX_LISTEN_FAILURES) {
      try {
        const response = await this.fetch(this.options.url, {
          method: "GET",
          headers: {
            accept: "text/event-stream",
            ...(this.sessionId ? { [SESSION_HEADER]: this.sessionId } : {}),
          },
        });
        const isStream = /^text\/event-stream\b/i.test(response.headers.get("content-type") ?? "");
        if (!response.ok || !isStream) {
          await response.body?.cancel();
          return;
        }
        for await (const data of decodeSse(response.body!)) {
          const received = parseNdjsonLine(data);
          failures = 0;
          if (received && !isResponse(received)) this.onServerMessage(received);
        }
      } catch {
        if (this.closing.signal.aborted) return;
      }
      failures += 1;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, LISTEN_RETRY_MS * failures).unref();
      });
    }
  }
}

export class SseTransport extends HttpBase implements McpTransport {
  private readonly pending = new Map<
    unknown,
    { resolve(message: JsonObject): void; reject(error: Error): void }
  >();
  private endpoint: string | undefined;

  async start(): Promise<void> {
    const { url } = this.options;
    const response = await this.fetch(url, {
      method: "GET",
      headers: { accept: "text/event-stream" },
    });
    if (!response.ok) await this.readFailure(response);
    let settle = (_error?: Error): void => undefined;
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new McpConnectionError("the server did not name an endpoint")),
        ENDPOINT_TIMEOUT_MS,
      );
      settle = (error) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
    });
    void this.read(response, settle);
    await ready;
  }

  async request(
    message: JsonObject & { id: number },
    { signal }: RequestHooks = {},
  ): Promise<JsonObject> {
    const answer = new Promise<JsonObject>((resolve, reject) => {
      this.pending.set(message.id, { resolve, reject });
    });
    answer.catch(() => undefined);
    const onAbort = (): void => {
      this.pending.get(message.id)?.reject(requestCancelled(signal));
      this.pending.delete(message.id);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await this.post(message, signal);
      if (!response.ok) return await this.readFailure(response);
      await response.body?.cancel();
      return await answer;
    } finally {
      this.pending.delete(message.id);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async notify(message: JsonObject): Promise<void> {
    const response = await this.post(message);
    await response.body?.cancel();
  }

  close(): void {
    this.closing.abort();
    this.fail(new McpConnectionError("the connection was closed"));
  }

  private post(message: JsonObject, signal?: AbortSignal): Promise<Response> {
    if (!this.endpoint) throw new McpConnectionError("the server is not connected");
    return this.fetch(
      this.endpoint,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(message),
      },
      signal,
    );
  }

  private async read(response: Response, settle: (error?: Error) => void): Promise<void> {
    let failure = new McpConnectionError("the server closed the event stream");
    try {
      for await (const data of decodeSse(response.body!)) {
        if (!this.endpoint) {
          const endpoint = new URL(data, this.options.url);
          if (endpoint.origin !== new URL(this.options.url).origin) {
            throw new McpConnectionError("the server named an endpoint on another origin");
          }
          this.endpoint = endpoint.href;
          settle();
          continue;
        }
        const message = parseNdjsonLine(data);
        if (!message) continue;
        if (isResponse(message)) this.pending.get(message["id"])?.resolve(message);
        else this.onServerMessage(message);
      }
    } catch (error) {
      if (error instanceof McpConnectionError) failure = error;
    }
    settle(failure);
    this.fail(failure);
    if (!this.closing.signal.aborted) this.onClosed(failure);
  }

  private fail(error: Error): void {
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
  }
}
