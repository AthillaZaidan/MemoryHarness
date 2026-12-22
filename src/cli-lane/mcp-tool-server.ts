import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ToolDefinition } from "../core/types.js";
import { isJsonObject, parseNdjsonLine, readText, type JsonObject } from "./cli-runner.js";

const HOST = "127.0.0.1";
const DEFAULT_KEEPALIVE_MS = 5_000;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const METHOD_NOT_FOUND = -32_601;

export const MCP_SERVER_NAME = "mh";

export interface McpCallResult {
  content: string;
  isError: boolean;
  images?: readonly { mediaType: string; data: string }[];
}

export interface McpToolCall {
  name: string;
  args: Record<string, unknown>;
  meta: JsonObject;
  readonly isOpen: boolean;
  respond(result: McpCallResult): void;
  onClosed(listener: () => void): void;
}

export interface McpEndpoint {
  url: string;
  token: string;
}

export interface McpToolServerOptions {
  tools: readonly ToolDefinition[];
  onCall: (call: McpToolCall) => void;
  keepaliveMs?: number;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    request.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) reject(new Error("MCP request body is too large"));
      else chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function asRecord(value: unknown): JsonObject {
  return isJsonObject(value) ? value : {};
}

export class McpToolServer {
  private readonly options: McpToolServerOptions;
  private readonly token = randomBytes(32).toString("hex");
  private readonly server: Server;
  private tools: readonly ToolDefinition[];
  private listening: Promise<McpEndpoint> | undefined;

  constructor(options: McpToolServerOptions) {
    this.options = options;
    this.tools = options.tools;
    this.server = createServer((request, response) => {
      this.handle(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(400);
        response.end();
      });
    });
    this.server.requestTimeout = 0;
    this.server.timeout = 0;
  }

  listen(): Promise<McpEndpoint> {
    this.listening ??= new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, HOST, () => {
        const { port } = this.server.address() as AddressInfo;
        this.server.unref();
        resolve({ url: `http://${HOST}:${port}/mcp`, token: this.token });
      });
    });
    return this.listening;
  }

  setTools(tools: readonly ToolDefinition[]): void {
    this.tools = tools;
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
  }

  private isAuthorized(request: IncomingMessage): boolean {
    const given = Buffer.from(request.headers.authorization ?? "");
    const expected = Buffer.from(`Bearer ${this.token}`);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.isAuthorized(request)) {
      response.writeHead(401).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { allow: "POST" }).end();
      return;
    }
    const message = parseNdjsonLine(await readBody(request));
    if (!message) {
      response.writeHead(400).end();
      return;
    }
    const { id, method } = message;
    if (id === undefined || id === null) {
      response.writeHead(202).end();
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    const reply = (body: JsonObject): void => {
      if (response.destroyed || response.writableEnded) return;
      response.end(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, ...body })}\n\n`,
      );
    };
    const params = asRecord(message["params"]);
    switch (method) {
      case "initialize":
        reply({
          result: {
            protocolVersion: readText(params["protocolVersion"]) ?? DEFAULT_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: MCP_SERVER_NAME, version: "1" },
          },
        });
        return;
      case "ping":
        reply({ result: {} });
        return;
      case "tools/list":
        reply({ result: { tools: this.tools } });
        return;
      case "tools/call":
        this.openCall(params, response, reply);
        return;
      default:
        reply({ error: { code: METHOD_NOT_FOUND, message: `Unknown method ${String(method)}` } });
    }
  }

  private openCall(
    params: JsonObject,
    response: ServerResponse,
    reply: (body: JsonObject) => void,
  ): void {
    const meta = asRecord(params["_meta"]);
    const { progressToken } = meta;
    let beats = 0;
    const beat = (): void => {
      beats += 1;
      if (progressToken === undefined) {
        response.write(": waiting\n\n");
        return;
      }
      const progress = { progressToken, progress: beats };
      response.write(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: progress })}\n\n`,
      );
    };
    const keepalive = setInterval(beat, this.options.keepaliveMs ?? DEFAULT_KEEPALIVE_MS);
    keepalive.unref();
    let isOpen = true;
    const listeners: (() => void)[] = [];
    response.on("close", () => {
      clearInterval(keepalive);
      if (!isOpen) return;
      isOpen = false;
      for (const listener of listeners) listener();
    });
    this.options.onCall({
      name: String(params["name"]),
      args: asRecord(params["arguments"]),
      meta,
      get isOpen() {
        return isOpen;
      },
      respond: ({ content, isError, images = [] }) => {
        if (!isOpen) return;
        isOpen = false;
        clearInterval(keepalive);
        const blocks = [
          { type: "text", text: content },
          ...images.map(({ mediaType, data }) => ({ type: "image", data, mimeType: mediaType })),
        ];
        reply({ result: { content: blocks, isError } });
      },
      onClosed: (listener) => void listeners.push(listener),
    });
  }
}
