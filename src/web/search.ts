import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { isJsonObject, readText, resolveBinaryOnPath } from "../cli-lane/cli-runner.js";
import { readCredential } from "../core/credentials.js";
import { registerChildProcess, unregisterChildProcess } from "../core/process-registry.js";
import type { FetchImpl } from "./fetch-page.js";

export const SEARCH_PROVIDERS = ["exa", "brave", "tavily", "searxng", "claude-cli"] as const;
export type SearchProviderName = (typeof SEARCH_PROVIDERS)[number];

const EXA_MCP_URL = "https://mcp.exa.ai/mcp";
const BRAVE_URL = "https://api.search.brave.com/res/v1/web/search";
const TAVILY_URL = "https://api.tavily.com/search";
const SEARCH_TIMEOUT_MS = 30_000;
const CLAUDE_SEARCH_TIMEOUT_MS = 90_000;
const CLAUDE_SEARCH_MODEL = "claude-haiku-5-5";
const RATE_LIMIT_RETRY_MS = 1_500;
const MAX_SNIPPET_CHARS = 1_200;
const KEY_VARIABLES = {
  exa: "EXA_API_KEY",
  brave: "BRAVE_API_KEY",
  tavily: "TAVILY_API_KEY",
} as const;

export interface SearchSettings {
  provider?: SearchProviderName;
  url?: string;
}

export interface SearchRequest {
  query: string;
  limit: number;
  signal?: AbortSignal;
}

export interface SearchAnswer {
  provider: SearchProviderName;
  text: string;
}

export interface WebSearchOptions {
  settings?: SearchSettings;
  getEnv?: (name: string) => string | undefined;
  fetchImpl?: FetchImpl;
  findClaude?: () => string | undefined;
  retryDelayMs?: number;
}

interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

class RateLimitError extends Error {}

function renderHits(hits: readonly SearchHit[]): string {
  if (hits.length === 0) return "No results.";
  return hits
    .map(({ title, url, snippet }, index) => {
      const summary = snippet.replace(/\s+/g, " ").trim().slice(0, MAX_SNIPPET_CHARS);
      return [`${index + 1}. ${title || url}`, `   ${url}`, ...(summary ? [`   ${summary}`] : [])].join(
        "\n",
      );
    })
    .join("\n\n");
}

function readHits(value: unknown, snippetKeys: readonly string[]): SearchHit[] {
  if (!Array.isArray(value)) throw new Error("the search service sent an unexpected answer");
  return value.filter(isJsonObject).flatMap((item) => {
    const url = readText(item["url"]);
    if (!url) return [];
    const snippets = snippetKeys.flatMap((key) => {
      const field = item[key];
      return Array.isArray(field) ? field : [field];
    });
    return [
      {
        title: stripTags(readText(item["title"]) ?? ""),
        url,
        snippet: stripTags(snippets.filter((text) => typeof text === "string").join(" ")),
      },
    ];
  });
}

const stripTags = (text: string): string => text.replace(/<\/?(?:strong|b|em|mark)>/gi, "");

function readEventStream(body: string): unknown {
  const line = body.split("\n").find((text) => text.startsWith("data:"));
  return JSON.parse(line ? line.slice("data:".length) : body);
}

function findClaudeBinary(): string | undefined {
  try {
    return resolveBinaryOnPath("claude");
  } catch {
    return undefined;
  }
}

export class WebSearch {
  private readonly options: WebSearchOptions;

  constructor(options: WebSearchOptions = {}) {
    this.options = options;
  }

  get provider(): SearchProviderName {
    const { settings = {} } = this.options;
    if (settings.provider) return settings.provider;
    if (settings.url) return "searxng";
    const keyed = (["exa", "brave", "tavily"] as const).find((name) => this.keyFor(name));
    return keyed ?? "exa";
  }

  async search(request: SearchRequest): Promise<SearchAnswer> {
    const { provider } = this;
    const { settings = {}, retryDelayMs = RATE_LIMIT_RETRY_MS } = this.options;
    try {
      return { provider, text: await this.query(provider, request) };
    } catch (error) {
      if (!(error instanceof RateLimitError)) throw error;
    }
    await delay(retryDelayMs, undefined, { signal: request.signal });
    try {
      return { provider, text: await this.query(provider, request) };
    } catch (error) {
      const canFallBack = settings.provider === undefined && this.claudeBinary !== undefined;
      if (!(error instanceof RateLimitError) || !canFallBack) throw error;
      return { provider: "claude-cli", text: await this.query("claude-cli", request) };
    }
  }

  private get claudeBinary(): string | undefined {
    return (this.options.findClaude ?? findClaudeBinary)();
  }

  private env(name: string): string | undefined {
    return (this.options.getEnv ?? readCredential)(name) || undefined;
  }

  private keyFor(provider: keyof typeof KEY_VARIABLES): string | undefined {
    return this.env(KEY_VARIABLES[provider]);
  }

  private requireKey(provider: keyof typeof KEY_VARIABLES): string {
    const key = this.keyFor(provider);
    if (!key) throw new Error(`the ${provider} search provider needs ${KEY_VARIABLES[provider]}`);
    return key;
  }

  private query(provider: SearchProviderName, request: SearchRequest): Promise<string> {
    switch (provider) {
      case "exa":
        return this.queryExa(request);
      case "brave":
        return this.queryBrave(request);
      case "tavily":
        return this.queryTavily(request);
      case "searxng":
        return this.querySearxng(request);
      case "claude-cli":
        return this.queryClaude(request);
    }
  }

  private async queryExa(request: SearchRequest): Promise<string> {
    const { query, limit } = request;
    const key = this.keyFor("exa");
    const body = await this.send(request, EXA_MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(key ? { "x-api-key": key } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "web_search_exa", arguments: { query, objective: query, numResults: limit } },
      }),
    });
    const message = readEventStream(body);
    const { result, error } = (isJsonObject(message) ? message : {}) as {
      result?: { content?: { text?: unknown }[]; isError?: boolean };
      error?: { message?: string };
    };
    if (error) throw new Error(error.message ?? "the search service reported an error");
    const text = (result?.content ?? [])
      .map((part) => readText(part.text))
      .filter(Boolean)
      .join("\n\n");
    if (!result?.isError) return text || "No results.";
    if (/rate limit/i.test(text)) {
      throw new RateLimitError(
        key
          ? "Exa's rate limit was reached; try again later"
          : "Exa's free rate limit was reached. Set EXA_API_KEY, BRAVE_API_KEY or TAVILY_API_KEY, or try again later",
      );
    }
    throw new Error(text || "the search service reported an error");
  }

  private async queryBrave(request: SearchRequest): Promise<string> {
    const parameters = new URLSearchParams({ q: request.query, count: String(request.limit) });
    const body = await this.send(request, `${BRAVE_URL}?${parameters}`, {
      headers: { accept: "application/json", "x-subscription-token": this.requireKey("brave") },
    });
    const { web } = JSON.parse(body) as { web?: { results?: unknown } };
    return renderHits(readHits(web?.results ?? [], ["description", "extra_snippets"]));
  }

  private async queryTavily(request: SearchRequest): Promise<string> {
    const body = await this.send(request, TAVILY_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.requireKey("tavily")}`,
      },
      body: JSON.stringify({ query: request.query, max_results: request.limit }),
    });
    return renderHits(readHits((JSON.parse(body) as { results?: unknown }).results, ["content"]));
  }

  private async querySearxng(request: SearchRequest): Promise<string> {
    const base = this.options.settings?.url ?? this.env("SEARXNG_URL");
    if (!base) throw new Error("the searxng search provider needs search.url in the config");
    const parameters = new URLSearchParams({ q: request.query, format: "json" });
    const url = `${base.replace(/\/+$/, "")}/search?${parameters}`;
    const body = await this.send(request, url, { headers: { accept: "application/json" } });
    const hits = readHits((JSON.parse(body) as { results?: unknown }).results, ["content"]);
    return renderHits(hits.slice(0, request.limit));
  }

  private async send(
    { signal }: SearchRequest,
    url: string,
    init: RequestInit,
  ): Promise<string> {
    const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
    const response = await (this.options.fetchImpl ?? fetch)(url, {
      ...init,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const body = await response.text();
    if (response.status === 429) throw new RateLimitError("the search service is rate limited");
    if (!response.ok) {
      throw new Error(`the search service answered HTTP ${response.status}: ${body.slice(0, 300)}`);
    }
    return body;
  }

  private queryClaude({ query, limit, signal }: SearchRequest): Promise<string> {
    const binary = this.claudeBinary;
    if (!binary) return Promise.reject(new Error("the claude command is not installed"));
    const prompt = `Search the web for the query below. Reply only with the ${limit} most relevant results as a numbered list. Give each one its title, its full URL, and two or three sentences with the specific facts it contains.\n\nQuery: ${query}`;
    const args = [
      "-p",
      "--model",
      CLAUDE_SEARCH_MODEL,
      "--tools",
      "WebSearch",
      "--allowedTools",
      "WebSearch",
      "--setting-sources",
      "",
      "--strict-mcp-config",
      "--no-session-persistence",
    ];
    return new Promise((resolve, reject) => {
      const child = execFile(
        binary,
        args,
        { cwd: tmpdir(), signal, timeout: CLAUDE_SEARCH_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout, stderr) => {
          unregisterChildProcess(child.pid);
          if (!error) return resolve(stdout.trim() || "No results.");
          const detail = (stdout || stderr).trim().slice(0, 300);
          reject(new Error(`claude could not search: ${detail || error.message}`));
        },
      );
      registerChildProcess(child.pid);
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(prompt);
    });
  }
}
