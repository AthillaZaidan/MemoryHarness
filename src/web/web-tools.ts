import {
  objectSchema,
  readOptionalInteger,
  readOptionalText,
  readTextArgument,
  ToolArgumentError,
  type HarnessTool,
} from "../api-lane/toolset.js";
import type { PermissionPolicy, PermissionRequest } from "../core/types.js";
import {
  FETCH_FORMATS,
  fetchPage,
  siteOf,
  type FetchFormat,
  type FetchImpl,
} from "./fetch-page.js";
import type { WebSearch } from "./search.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_RESULTS = 8;
const MAX_RESULTS = 20;

export interface WebToolsOptions {
  permissions: PermissionPolicy;
  search: WebSearch;
  fetchImpl?: FetchImpl;
}

async function requirePermission(
  permissions: PermissionPolicy,
  request: PermissionRequest,
): Promise<void> {
  if ((await permissions.check(request)) === "deny") {
    throw new Error(`permission denied for ${request.target}`);
  }
}

function readFormat(args: Record<string, unknown>): FetchFormat {
  const format = readOptionalText(args, "format") ?? "markdown";
  if ((FETCH_FORMATS as readonly string[]).includes(format)) return format as FetchFormat;
  throw new ToolArgumentError(`format must be one of ${FETCH_FORMATS.join(", ")}`);
}

export function createWebTools({
  permissions,
  search,
  fetchImpl,
}: WebToolsOptions): HarnessTool[] {
  const webfetch: HarnessTool = {
    isConcurrencySafe: true,
    definition: {
      name: "webfetch",
      description:
        "Fetch a web page or file over HTTP and return it as markdown. Also reads images, PDFs, JSON, and plain text. Use it for a URL that you already know; use websearch to find one. Never put secrets or private data in the URL.",
      inputSchema: objectSchema(
        {
          url: { type: "string", description: "The http or https URL." },
          format: {
            type: "string",
            enum: [...FETCH_FORMATS],
            description: "How to return HTML pages. Defaults to markdown.",
          },
          timeoutMs: {
            type: "integer",
            minimum: 1,
            maximum: MAX_TIMEOUT_MS,
            description: `Defaults to ${DEFAULT_TIMEOUT_MS}.`,
          },
        },
        ["url"],
      ),
    },
    execute: async (args, { signal, supportsMedia = () => false }) => {
      const page = await fetchPage({
        url: readTextArgument(args, "url"),
        format: readFormat(args),
        timeoutMs:
          readOptionalInteger(args, "timeoutMs", { max: MAX_TIMEOUT_MS }) ?? DEFAULT_TIMEOUT_MS,
        signal,
        supportsMedia,
        fetchImpl,
        authorize: (url) =>
          requirePermission(permissions, {
            toolName: "webfetch",
            target: url.href,
            reason: "Fetch a web page",
            args,
            access: "network",
            subjects: [siteOf(url)],
            grantScope: `webfetch:${siteOf(url)}`,
            signal,
          }),
      });
      const head = [page.url, page.contentType.split(";", 1)[0], page.title].filter(Boolean);
      return {
        rawText: `[${head.join(" | ")}]\n${page.text || "(empty response)"}`,
        media: page.media,
        isError: false,
      };
    },
  };
  const websearch: HarnessTool = {
    isConcurrencySafe: true,
    definition: {
      name: "websearch",
      description:
        "Search the web for current information, such as library documentation, error messages, or recent releases. Returns titles, URLs, and excerpts; read a page in full with webfetch. Never put secrets or private code in the query.",
      inputSchema: objectSchema(
        {
          query: { type: "string", description: "What to search for, in natural language." },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: MAX_RESULTS,
            description: `How many results to return. Defaults to ${DEFAULT_RESULTS}.`,
          },
        },
        ["query"],
      ),
    },
    execute: async (args, { signal }) => {
      const query = readTextArgument(args, "query").trim();
      const limit = readOptionalInteger(args, "limit", { max: MAX_RESULTS }) ?? DEFAULT_RESULTS;
      await requirePermission(permissions, {
        toolName: "websearch",
        target: query,
        reason: `Search the web with ${search.provider}`,
        args,
        access: "network",
        grantScope: "websearch",
        signal,
      });
      const { provider, text } = await search.search({ query, limit, signal });
      return { rawText: `[Results from ${provider}]\n${text}`, isError: false };
    },
  };
  return [webfetch, websearch];
}
