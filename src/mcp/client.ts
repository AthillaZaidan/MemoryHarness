import { isJsonObject, readText, type JsonObject } from "../cli-lane/cli-runner.js";
import {
  McpConnectionError,
  McpHttpStatusError,
  type McpTransport,
  type RequestHooks,
} from "./transport.js";

const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
const MODERN_VERSION = "2026-07-28";
const CLIENT_INFO = { name: "memoryharness", version: "1" };
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_PAGES = 50;
const HEADER_NAME = /^[!#$%&'*+.^_`|~\w-]{1,64}$/;
const PLAIN_HEADER_VALUE = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;

export interface McpTool {
  name: string;
  description: string;
  inputSchema: JsonObject;
}

export interface McpPrompt {
  name: string;
  description: string;
  arguments: { name: string; description: string; isRequired: boolean }[];
}

export interface McpResource {
  uri: string;
  name: string;
  description: string;
  mimeType?: string;
}

export type McpListKind = "tools" | "prompts" | "resources";

export interface McpClientOptions {
  transport: McpTransport;
  workspaceUri?: string;
  onListChanged?: (kind: McpListKind) => void;
  onClosed?: (error: Error) => void;
}

export class McpProtocolError extends Error {
  readonly code: number | undefined;
  readonly data: unknown;

  constructor(error: unknown) {
    const { code, message, data } = isJsonObject(error) ? error : {};
    super(readText(message) ?? "the server reported an error");
    this.name = "McpProtocolError";
    this.code = typeof code === "number" ? code : undefined;
    this.data = data;
  }
}

function listOf(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(isJsonObject) : [];
}

function encodeHeaderValue(value: string): string {
  const isPlain = PLAIN_HEADER_VALUE.test(value) && !/^=\?base64\?/i.test(value);
  return isPlain ? value : `=?base64?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function readHeaderParameters({ inputSchema }: McpTool): Map<string, string> | undefined {
  const found = new Map<string, string>();
  const names = new Set<string>();
  const { properties } = inputSchema;
  for (const [key, schema] of Object.entries(isJsonObject(properties) ? properties : {})) {
    if (!isJsonObject(schema) || schema["x-mcp-header"] === undefined) continue;
    const header = schema["x-mcp-header"];
    const isValid =
      typeof header === "string" &&
      HEADER_NAME.test(header) &&
      !names.has(header.toLowerCase()) &&
      ["string", "number", "integer", "boolean"].includes(String(schema["type"]));
    if (!isValid) return undefined;
    names.add(header.toLowerCase());
    found.set(key, header);
  }
  return found;
}

export class McpClient {
  serverName: string | undefined;
  instructions: string | undefined;
  private readonly options: McpClientOptions;
  private readonly transport: McpTransport;
  private readonly headerParameters = new Map<string, Map<string, string>>();
  private capabilities: JsonObject = {};
  private modernVersion: string | undefined;
  private nextId = 1;

  constructor(options: McpClientOptions) {
    this.options = options;
    this.transport = options.transport;
    this.transport.onServerMessage = (message) => void this.accept(message);
    this.transport.onClosed = (error) => options.onClosed?.(error);
  }

  supports(kind: McpListKind): boolean {
    return isJsonObject(this.capabilities[kind]);
  }

  async connect(signal?: AbortSignal): Promise<void> {
    await this.transport.start();
    let failure: unknown;
    try {
      await this.initialize(signal);
      return;
    } catch (error) {
      const isRefusal =
        error instanceof McpProtocolError ||
        (error instanceof McpHttpStatusError && [400, 404, 405, 406].includes(error.status));
      if (!isRefusal) throw error;
      failure = error;
    }
    try {
      await this.discover(MODERN_VERSION, signal);
    } catch {
      signal?.throwIfAborted();
      throw failure;
    }
  }

  async listTools(signal?: AbortSignal): Promise<McpTool[]> {
    const items = await this.listAll("tools", signal);
    return items.flatMap((item): McpTool[] => {
      const name = readText(item["name"]);
      const { inputSchema } = item;
      if (!name || !isJsonObject(inputSchema)) return [];
      const annotations = isJsonObject(item["annotations"]) ? item["annotations"] : {};
      const title = readText(item["title"]) ?? readText(annotations["title"]);
      const description = readText(item["description"]) ?? title ?? name;
      const tool = { name, description, inputSchema: { type: "object", ...inputSchema } };
      const headers = readHeaderParameters(tool);
      if (!headers) return this.modernVersion === undefined ? [tool] : [];
      this.headerParameters.set(name, headers);
      return [tool];
    });
  }

  async listPrompts(signal?: AbortSignal): Promise<McpPrompt[]> {
    return (await this.listAll("prompts", signal)).flatMap((item): McpPrompt[] => {
      const name = readText(item["name"]);
      if (!name) return [];
      return [
        {
          name,
          description: readText(item["description"]) ?? readText(item["title"]) ?? "",
          arguments: listOf(item["arguments"]).flatMap((argument) => {
            const argumentName = readText(argument["name"]);
            if (!argumentName) return [];
            const description = readText(argument["description"]) ?? "";
            return [{ name: argumentName, description, isRequired: argument["required"] === true }];
          }),
        },
      ];
    });
  }

  async listResources(signal?: AbortSignal): Promise<McpResource[]> {
    return (await this.listAll("resources", signal)).flatMap((item): McpResource[] => {
      const uri = readText(item["uri"]);
      if (!uri) return [];
      return [
        {
          uri,
          name: readText(item["name"]) ?? uri,
          description: readText(item["description"]) ?? "",
          mimeType: readText(item["mimeType"]),
        },
      ];
    });
  }

  callTool(
    name: string,
    args: Record<string, unknown>,
    { signal, timeoutMs }: { signal?: AbortSignal; timeoutMs: number },
  ): Promise<JsonObject> {
    const headers: Record<string, string> = {};
    for (const [key, header] of this.headerParameters.get(name) ?? []) {
      const value = args[key];
      if (value === undefined || value === null) continue;
      headers[`mcp-param-${header}`] = encodeHeaderValue(String(value));
    }
    return this.request("tools/call", { name, arguments: args }, { signal, timeoutMs, name, headers });
  }

  getPrompt(name: string, args: Record<string, string>, signal?: AbortSignal): Promise<JsonObject> {
    return this.request("prompts/get", { name, arguments: args }, { signal, name });
  }

  readResource(uri: string, signal?: AbortSignal): Promise<JsonObject> {
    return this.request("resources/read", { uri }, { signal, name: uri });
  }

  close(): void {
    this.transport.close();
  }

  private async initialize(signal?: AbortSignal): Promise<void> {
    const result = await this.request(
      "initialize",
      {
        protocolVersion: LEGACY_VERSIONS[0],
        capabilities: { roots: {} },
        clientInfo: CLIENT_INFO,
      },
      { signal },
    );
    const version = readText(result["protocolVersion"]);
    if (!version || !(LEGACY_VERSIONS as readonly string[]).includes(version)) {
      throw new McpProtocolError({ message: `the server speaks the unknown protocol ${version}` });
    }
    this.transport.usePersistentHeaders?.({ "mcp-protocol-version": version });
    this.adopt(result, result["serverInfo"]);
    await this.transport.notify({ jsonrpc: "2.0", method: "notifications/initialized" });
    this.transport.listen?.();
  }

  private async discover(version: string, signal?: AbortSignal, isRetry = false): Promise<void> {
    this.modernVersion = version;
    this.transport.usePersistentHeaders?.({ "mcp-protocol-version": version });
    try {
      const result = await this.request("server/discover", {}, { signal });
      const meta = isJsonObject(result["_meta"]) ? result["_meta"] : {};
      this.adopt(result, result["serverInfo"] ?? meta["io.modelcontextprotocol/serverInfo"]);
    } catch (error) {
      const data = error instanceof McpProtocolError ? error.data : undefined;
      const supported = isJsonObject(data) ? data["supported"] : undefined;
      if (isRetry || !Array.isArray(supported) || !supported.includes(MODERN_VERSION)) throw error;
      await this.discover(MODERN_VERSION, signal, true);
    }
  }

  private adopt(result: JsonObject, serverInfo: unknown): void {
    this.capabilities = isJsonObject(result["capabilities"]) ? result["capabilities"] : {};
    this.instructions = readText(result["instructions"]);
    this.serverName = isJsonObject(serverInfo) ? readText(serverInfo["name"]) : undefined;
  }

  private async listAll(kind: McpListKind, signal?: AbortSignal): Promise<JsonObject[]> {
    if (!this.supports(kind)) return [];
    const items: JsonObject[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = await this.request(`${kind}/list`, cursor ? { cursor } : {}, { signal });
      items.push(...listOf(result[kind]));
      const next = readText(result["nextCursor"]);
      if (!next || next === cursor) break;
      cursor = next;
    }
    return items;
  }

  private async request(
    method: string,
    params: JsonObject,
    options: RequestHooks & { timeoutMs?: number; name?: string } = {},
  ): Promise<JsonObject> {
    const { signal, timeoutMs = REQUEST_TIMEOUT_MS, name, headers = {} } = options;
    const id = this.nextId;
    this.nextId += 1;
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(new McpConnectionError(`no answer to ${method} in ${timeoutMs / 1_000}s`)),
      timeoutMs,
    );
    try {
      const answer = await this.transport.request(
        { jsonrpc: "2.0", id, method, params: this.withMetadata(params) },
        {
          signal: signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal,
          headers: this.modernVersion
            ? {
                "mcp-method": method,
                ...(name === undefined ? {} : { "mcp-name": encodeHeaderValue(name) }),
                ...headers,
              }
            : {},
        },
      );
      if (answer["error"] !== undefined) throw new McpProtocolError(answer["error"]);
      const result = isJsonObject(answer["result"]) ? answer["result"] : {};
      if (result["resultType"] === "input_required") {
        throw new McpProtocolError({ message: "the server asked for input that mh cannot provide" });
      }
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  private withMetadata(params: JsonObject): JsonObject {
    if (!this.modernVersion) return params;
    return {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": this.modernVersion,
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
      },
    };
  }

  private async accept({ id, method }: JsonObject): Promise<void> {
    const changed = /^notifications\/(tools|prompts|resources)\/list_changed$/.exec(String(method));
    if (changed) this.options.onListChanged?.(changed[1] as McpListKind);
    if (id === undefined || id === null) return;
    const { workspaceUri } = this.options;
    const answer =
      method === "ping"
        ? { result: {} }
        : method === "roots/list"
          ? { result: { roots: workspaceUri ? [{ uri: workspaceUri, name: "workspace" }] : [] } }
          : { error: { code: -32_601, message: `mh does not support ${String(method)}` } };
    await this.transport.notify({ jsonrpc: "2.0", id, ...answer }).catch(() => undefined);
  }
}
