import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { isJsonObject, readText, type JsonObject } from "../cli-lane/cli-runner.js";

export const SHARED_MCP_FILE = ".mcp.json";

const SERVER_NAME = /^[A-Za-z0-9][\w.-]{0,39}$/;
const VARIABLE = /\$\{([A-Za-z_]\w*)(?::-([^}]*))?\}/g;
const DEFAULT_CALL_TIMEOUT_MS = 600_000;
const MAX_CALL_TIMEOUT_MS = 86_400_000;

export type McpScope = "user" | "workspace";

interface McpServerBase {
  name: string;
  scope: McpScope;
  source: string;
  isEnabled: boolean;
  timeoutMs: number;
  fingerprint: string;
}

export interface McpStdioServer extends McpServerBase {
  type: "stdio";
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}

export interface McpOAuthSettings {
  clientId?: string;
  clientSecretEnv?: string;
  scopes?: readonly string[];
  redirectPort?: number;
}

export interface McpHttpServer extends McpServerBase {
  type: "http" | "sse";
  url: string;
  headers: Readonly<Record<string, string>>;
  oauth: McpOAuthSettings | false;
}

export type McpServerConfig = McpStdioServer | McpHttpServer;

export interface ParsedMcpServers {
  servers: McpServerConfig[];
  warnings: string[];
}

function isTextRecord(value: unknown): value is Record<string, string> {
  return isJsonObject(value) && Object.values(value).every((item) => typeof item === "string");
}

function isTextList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function readOAuth(value: unknown): McpOAuthSettings | false {
  if (value === undefined) return {};
  if (value === false) return false;
  if (!isJsonObject(value)) throw new Error("oauth must be false or an object");
  const { clientId, clientSecretEnv, scopes, redirectPort, ...rest } = value;
  const isValid =
    Object.keys(rest).length === 0 &&
    [clientId, clientSecretEnv].every((item) => item === undefined || typeof item === "string") &&
    (scopes === undefined || isTextList(scopes)) &&
    (redirectPort === undefined ||
      (Number.isInteger(redirectPort) && Number(redirectPort) > 0 && Number(redirectPort) < 65_536));
  if (!isValid) {
    throw new Error("oauth accepts clientId, clientSecretEnv, scopes, and redirectPort");
  }
  return value as McpOAuthSettings;
}

function readHttp(entry: JsonObject): Omit<McpHttpServer, keyof McpServerBase> {
  const { url, headers = {} } = entry;
  const type = entry["type"] === "sse" ? "sse" : "http";
  if (typeof url !== "string" || !/^(?:https?:\/\/|\$\{)/.test(url)) {
    throw new Error("url must be an http or https URL");
  }
  if (!isTextRecord(headers)) throw new Error("headers must map names to text");
  return { type, url, headers, oauth: readOAuth(entry["oauth"]) };
}

function readStdio(entry: JsonObject): Omit<McpStdioServer, keyof McpServerBase> {
  const { command, args = [], env = entry["environment"] ?? {} } = entry;
  const words = isTextList(command) ? command : typeof command === "string" ? [command] : [];
  const [name, ...first] = words;
  if (!name) throw new Error("it needs a command or a url");
  if (!isTextList(args)) throw new Error("args must be a list of text");
  if (!isTextRecord(env)) throw new Error("env must map names to text");
  return { type: "stdio", command: name, args: [...first, ...args], env };
}

export function parseMcpServers(
  value: unknown,
  { scope, source }: { scope: McpScope; source: string },
): ParsedMcpServers {
  const servers: McpServerConfig[] = [];
  const warnings: string[] = [];
  if (value === undefined) return { servers, warnings };
  if (!isJsonObject(value)) {
    return { servers, warnings: [`${source}: mcpServers must be an object`] };
  }
  for (const [name, entry] of Object.entries(value)) {
    try {
      if (!SERVER_NAME.test(name)) throw new Error("the name is not valid");
      if (!isJsonObject(entry)) throw new Error("it is not an object");
      const timeoutMs = entry["timeoutMs"] ?? DEFAULT_CALL_TIMEOUT_MS;
      if (!Number.isInteger(timeoutMs) || Number(timeoutMs) < 1 || Number(timeoutMs) > MAX_CALL_TIMEOUT_MS) {
        throw new Error("timeoutMs must be a whole number of milliseconds");
      }
      const details = entry["url"] === undefined ? readStdio(entry) : readHttp(entry);
      servers.push({
        ...details,
        name,
        scope,
        source,
        isEnabled: entry["disabled"] !== true && entry["enabled"] !== false,
        timeoutMs: Number(timeoutMs),
        fingerprint: createHash("sha256").update(JSON.stringify([name, details])).digest("hex"),
      });
    } catch (error) {
      const shown = name.slice(0, 40).replace(/[^\x20-\x7e]/g, "?");
      warnings.push(`${source}: ignored MCP server "${shown}" because ${(error as Error).message}`);
    }
  }
  return { servers, warnings };
}

export function readSharedMcpFile(workspace: string): ParsedMcpServers {
  let content: string;
  try {
    content = readFileSync(path.join(workspace, SHARED_MCP_FILE), "utf8");
  } catch {
    return { servers: [], warnings: [] };
  }
  try {
    const parsed: unknown = JSON.parse(content.replace(/^\ufeff/, ""));
    const servers = isJsonObject(parsed) ? parsed["mcpServers"] : undefined;
    return parseMcpServers(servers, { scope: "workspace", source: SHARED_MCP_FILE });
  } catch {
    return { servers: [], warnings: [`${SHARED_MCP_FILE}: ignored because it is not valid JSON`] };
  }
}

export function mergeMcpServers(groups: readonly ParsedMcpServers[]): ParsedMcpServers {
  const servers = new Map<string, McpServerConfig>();
  const warnings = groups.flatMap((group) => group.warnings);
  for (const server of groups.flatMap((group) => group.servers)) {
    const existing = servers.get(server.name);
    if (!existing) servers.set(server.name, server);
    else if (existing.fingerprint !== server.fingerprint) {
      warnings.push(
        `${server.source}: ignored MCP server "${server.name}" because ${existing.source} defines it too`,
      );
    }
  }
  return { servers: [...servers.values()], warnings };
}

export function expandVariables(text: string, env: NodeJS.ProcessEnv): string {
  return text.replace(VARIABLE, (_match, name: string, fallback?: string) => {
    const value = readText(env[name]) ?? fallback;
    if (value === undefined) throw new Error(`the environment variable ${name} is not set`);
    return value;
  });
}

export function listVariables(server: McpServerConfig): string[] {
  const texts =
    server.type === "stdio"
      ? [server.command, ...server.args, ...Object.values(server.env)]
      : [server.url, ...Object.values(server.headers)];
  const names = texts.flatMap((text) => [...text.matchAll(VARIABLE)].map(([, name]) => name!));
  return [...new Set(names)];
}

export function describeServer(server: McpServerConfig): string {
  return server.type === "stdio" ? [server.command, ...server.args].join(" ") : server.url;
}
