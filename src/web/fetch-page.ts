import { sniffMediaType, type RawMedia } from "../core/media-store.js";
import { readMedia, type SupportsMedia } from "../core/read-media.js";
import { htmlToMarkdown } from "./html-to-markdown.js";

export const FETCH_FORMATS = ["markdown", "text", "html"] as const;
export type FetchFormat = (typeof FETCH_FORMATS)[number];

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 10;
const MAX_ERROR_CHARS = 2_000;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const USER_AGENT = "Mozilla/5.0 (compatible; MemoryHarness)";
const ACCEPT: Readonly<Record<FetchFormat, string>> = {
  markdown: "text/markdown, text/x-markdown;q=0.9, text/html;q=0.8, text/plain;q=0.7, */*;q=0.1",
  text: "text/plain, text/markdown;q=0.9, text/html;q=0.8, */*;q=0.1",
  html: "text/html, application/xhtml+xml;q=0.9, */*;q=0.1",
};
const TEXT_TYPE = /^text\/|[/+](?:json|xml|yaml|javascript|ecmascript|x-ndjson|toml|graphql|sql)\b/;

export type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;

export interface FetchPageOptions {
  url: string;
  format: FetchFormat;
  timeoutMs: number;
  signal?: AbortSignal;
  authorize: (url: URL) => Promise<void>;
  supportsMedia: SupportsMedia;
  fetchImpl?: FetchImpl;
}

export interface FetchedPage {
  url: string;
  status: number;
  contentType: string;
  title?: string;
  text: string;
  media: RawMedia[];
}

function addScheme(text: string): string {
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(text)) return text;
  const isLocal = /^(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i.test(text);
  return `${isLocal ? "http" : "https"}://${text}`;
}

export function parseWebUrl(text: string): URL {
  const candidate = addScheme(text.trim());
  if (!URL.canParse(candidate)) throw new Error(`"${text}" is not a valid URL`);
  const url = new URL(candidate);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`only http and https URLs can be fetched, not ${url.protocol}`);
  }
  if (url.username || url.password) throw new Error("the URL must not contain credentials");
  url.hash = "";
  return url;
}

export function siteOf({ host }: URL): string {
  return host.replace(/^www\./, "");
}

async function readBody(response: Response): Promise<Buffer> {
  const tooLarge = new Error(`the response is larger than ${MAX_RESPONSE_BYTES / 1024 / 1024} MB`);
  if (Number(response.headers.get("content-length") ?? 0) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw tooLarge;
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.length;
    if (bytes > MAX_RESPONSE_BYTES) throw tooLarge;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function decodeText(bytes: Buffer, contentType: string): string {
  const declared =
    /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1] ??
    /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(bytes.toString("latin1", 0, 2_048))?.[1];
  try {
    return new TextDecoder(declared ?? "utf-8").decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
}

async function follow(
  start: URL,
  options: FetchPageOptions,
  signal: AbortSignal,
): Promise<{ url: URL; response: Response }> {
  const { authorize, format, fetchImpl = fetch } = options;
  let url = start;
  let approvedSite: string | undefined;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (siteOf(url) !== approvedSite) {
      await authorize(url);
      approvedSite = siteOf(url);
    }
    const response = await fetchImpl(url.href, {
      redirect: "manual",
      signal,
      headers: { accept: ACCEPT[format], "user-agent": USER_AGENT, "accept-language": "en,*;q=0.5" },
    });
    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || !location) return { url, response };
    await response.body?.cancel();
    url = parseWebUrl(new URL(location, url).href);
  }
  throw new Error(`the page redirected more than ${MAX_REDIRECTS} times`);
}

function looksLikeHtml(contentType: string, text: string): boolean {
  if (/html/i.test(contentType)) return true;
  return contentType === "" && /^\s*(?:<!doctype html|<html)/i.test(text);
}

function describeFailure(error: unknown, timeoutMs: number, signal?: AbortSignal): Error {
  if (signal?.aborted) return new Error("interrupted");
  if (error instanceof Error && error.name === "TimeoutError") {
    return new Error(`no complete response within ${timeoutMs / 1_000} seconds`);
  }
  const cause = error instanceof Error ? error.cause : undefined;
  if (cause instanceof Error && cause.message) return new Error(cause.message);
  return error instanceof Error ? error : new Error(String(error));
}

async function read(
  { url, response }: { url: URL; response: Response },
  { format, supportsMedia }: FetchPageOptions,
): Promise<FetchedPage> {
  const contentType = response.headers.get("content-type") ?? "";
  const bytes = await readBody(response);
  const page = { url: url.href, status: response.status, contentType, media: [] };
  const mediaType = response.ok ? sniffMediaType(bytes) : undefined;
  if (mediaType) {
    const name = decodeURIComponent(url.pathname.split("/").at(-1) || url.host);
    const reading = await readMedia({ bytes, name, mediaType, supports: supportsMedia });
    return { ...page, contentType: mediaType, ...reading };
  }
  if (contentType && !TEXT_TYPE.test(contentType) && bytes.subarray(0, 8_192).includes(0)) {
    throw new Error(`the response is binary (${contentType}, ${bytes.length} bytes)`);
  }
  const body = decodeText(bytes, contentType);
  if (format === "html" || !looksLikeHtml(contentType, body)) return { ...page, text: body };
  const { title, markdown } = htmlToMarkdown(body, { baseUrl: url.href });
  const text = format === "text" ? markdown.replace(/!?\[([^\]]*)\]\([^()\s]*\)/g, "$1") : markdown;
  return { ...page, title, text };
}

export async function fetchPage(options: FetchPageOptions): Promise<FetchedPage> {
  const { timeoutMs, signal } = options;
  const start = parseWebUrl(options.url);
  const authorize = async (url: URL): Promise<void> => {
    clock.pause();
    try {
      await options.authorize(url);
    } finally {
      clock.resume();
    }
  };
  const clock = new PausableTimeout(timeoutMs);
  const limits = signal ? AbortSignal.any([signal, clock.signal]) : clock.signal;
  try {
    const page = await read(await follow(start, { ...options, authorize }, limits), options);
    if (page.status >= 400) {
      const detail = page.text.trim().slice(0, MAX_ERROR_CHARS);
      throw new Error(`HTTP ${page.status} from ${page.url}${detail ? `\n${detail}` : ""}`);
    }
    return page;
  } catch (error) {
    throw describeFailure(clock.signal.aborted ? clock.signal.reason : error, timeoutMs, signal);
  } finally {
    clock.pause();
  }
}

class PausableTimeout {
  private readonly controller = new AbortController();
  private remainingMs: number;
  private startedAt = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(timeoutMs: number) {
    this.remainingMs = timeoutMs;
    this.resume();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  pause(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.remainingMs -= Date.now() - this.startedAt;
  }

  resume(): void {
    this.pause();
    this.startedAt = Date.now();
    this.timer = setTimeout(
      () => this.controller.abort(new DOMException("Timed out", "TimeoutError")),
      Math.max(0, this.remainingMs),
    );
  }
}
