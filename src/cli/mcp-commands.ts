import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { isJsonObject, type JsonObject } from "../cli-lane/cli-runner.js";
import { openUrl } from "../core/open-url.js";
import { ProjectTrust } from "../core/project-trust.js";
import {
  describeServer,
  listVariables,
  parseMcpServers,
  SHARED_MCP_FILE,
  type McpServerConfig,
} from "../mcp/config.js";
import { McpHub, type McpServerStatus, type McpServerView } from "../mcp/hub.js";
import { McpCredentialStore } from "../mcp/oauth.js";
import {
  loadConfig,
  readMcpServers,
  userConfigPath,
  WORKSPACE_CONFIG_NAME,
} from "./config.js";
import { style, type StyleName, type TermCaps } from "./ui/caps.js";
import { sanitizeLine, sanitizeText, truncateWidth } from "./ui/width.js";

const STATUS_TEXT: Readonly<Record<McpServerStatus, readonly [string, StyleName]>> = {
  disabled: ["disabled", "muted"],
  untrusted: ["needs your approval", "warning"],
  connecting: ["connecting", "muted"],
  ready: ["ready", "success"],
  needs_sign_in: ["needs a sign-in", "warning"],
  failed: ["failed", "error"],
  closed: ["not connected", "muted"],
};

export const MCP_USAGE =
  "Usage: /mcp [tools <name> | trust <name|all> | login <name> | logout <name> | restart <name>]";

export interface McpHubSetup {
  servers: readonly McpServerConfig[];
  projectRoot: string;
  homeDir?: string;
  baseDir?: string;
}

export function mcpCredentialPath(homeDir: string = homedir()): string {
  return path.join(homeDir, ".memoryharness", "mcp-auth.json");
}

export function createMcpHub({ servers, projectRoot, homeDir, baseDir }: McpHubSetup): McpHub {
  return new McpHub({
    servers,
    workspace: projectRoot,
    trust: new ProjectTrust({ projectRoot, baseDir }),
    credentials: new McpCredentialStore(mcpCredentialPath(homeDir)),
  });
}

export function describeMcpProblems(servers: readonly McpServerView[]): string[] {
  const names = (status: McpServerStatus): string =>
    servers
      .filter((server) => server.status === status)
      .map(({ config }) => config.name)
      .join(", ");
  const untrusted = names("untrusted");
  return untrusted
    ? [`This repository configures MCP servers that need your approval: ${untrusted}. See /mcp.`]
    : [];
}

function countOf(count: number, noun: string): string[] {
  return count > 0 ? [`${count} ${noun}${count === 1 ? "" : "s"}`] : [];
}

export function renderMcpServers(servers: readonly McpServerView[], caps: TermCaps): string {
  if (servers.length === 0) {
    return "No MCP servers. Add one with mh mcp add <name> <url>, or mh mcp add <name> -- <command>.";
  }
  const lines = servers.map(({ config, status, error, tools, prompts }) => {
    const [label, color] = STATUS_TEXT[status];
    const counts = [
      ...countOf(tools.length, "tool"),
      ...countOf(prompts.length, "prompt"),
    ];
    const head = [
      style(caps, "bold", config.name),
      style(caps, color, label),
      ...counts,
    ].join("  ");
    const detail = sanitizeLine(`${describeServer(config)} (${config.source})`);
    const reason = error && status !== "ready" ? sanitizeText(error).split("\n").slice(-4) : [];
    const variables = status === "untrusted" ? listVariables(config) : [];
    return [
      head,
      `  ${style(caps, "muted", detail)}`,
      ...(variables.length > 0
        ? [`  It receives these environment variables: ${variables.join(", ")}`]
        : []),
      ...reason.map((line) => `  ${line}`),
    ].join("\n");
  });
  const wants = (status: McpServerStatus): boolean =>
    servers.some((server) => server.status === status);
  return [
    ...lines,
    ...(wants("untrusted")
      ? ["", "Approve a server only if you trust this repository: /mcp trust <name|all>"]
      : []),
    ...(wants("needs_sign_in") ? ["", "Sign in with /mcp login <name>."] : []),
  ].join("\n");
}

export function renderMcpTools({ config, tools, prompts }: McpServerView, caps: TermCaps): string {
  const width = Math.max(20, caps.columns - 2);
  const lines = [
    ...tools.map(({ name, description }) => `${name}: ${description}`),
    ...prompts.map(({ name, description }) => `/${config.name}:${name}: ${description}`),
  ];
  return (
    lines.map((line) => truncateWidth(sanitizeLine(line), width, "...")).join("\n") ||
    `${config.name} offers no tools.`
  );
}

export async function signInFromTerminal(
  hub: McpHub,
  name: string,
  { print, ask, signal }: {
    print: (text: string) => void;
    ask?: (question: string, signal: AbortSignal) => Promise<string | undefined>;
    signal?: AbortSignal;
  },
): Promise<McpServerView> {
  return hub.signIn(name, {
    signal,
    onUrl: (url) => {
      print(`Opening your browser to sign in to ${name}. If it does not open, visit:\n${url}`);
      openUrl(url);
    },
    readRedirect:
      ask && ((stop) => ask("If the browser cannot reach mh, paste the final URL here: ", stop)),
  });
}

function readConfigFile(filePath: string): JsonObject {
  if (!existsSync(filePath)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8").replace(/^\ufeff/, ""));
  } catch {
    parsed = undefined;
  }
  if (!isJsonObject(parsed)) throw new Error(`${filePath} is not a JSON object; fix it first`);
  return parsed;
}

function writeConfigFile(filePath: string, value: JsonObject, newFileMode: number): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const target = existsSync(filePath) ? realpathSync(filePath) : filePath;
  const mode = existsSync(target) ? statSync(target).mode & 0o777 : newFileMode;
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function serversIn(config: JsonObject): JsonObject {
  return isJsonObject(config["mcpServers"]) ? config["mcpServers"] : {};
}

const PRIVATE_FILE = 0o600;
const SHARED_FILE = 0o644;

function splitPairs(items: readonly string[], separator: string, option: string): JsonObject {
  return Object.fromEntries(
    items.map((item) => {
      const index = item.indexOf(separator);
      if (index < 1) throw new Error(`--${option} needs NAME${separator}VALUE`);
      return [item.slice(0, index).trim(), item.slice(index + 1).trim()];
    }),
  );
}

export interface AddMcpServerOptions {
  name: string;
  words: readonly string[];
  scope: "user" | "project";
  env: readonly string[];
  headers: readonly string[];
  isSse?: boolean;
  projectRoot: string;
  homeDir?: string;
  baseDir?: string;
}

export function addMcpServer(options: AddMcpServerOptions): string {
  const { name, words, scope, projectRoot, homeDir, baseDir } = options;
  const [first = "", ...args] = words;
  const isUrl = /^https?:\/\//i.test(first);
  const env = splitPairs(options.env, "=", "env");
  const headers = splitPairs(options.headers, ":", "header");
  if (isUrl && (args.length > 0 || options.env.length > 0)) {
    throw new Error("a remote server takes only a URL and --header");
  }
  if (!isUrl && options.headers.length > 0) throw new Error("--header is for remote servers");
  const entry = isUrl
    ? {
        type: options.isSse ? "sse" : "http",
        url: first,
        ...(options.headers.length > 0 ? { headers } : {}),
      }
    : { command: first, args, ...(options.env.length > 0 ? { env } : {}) };
  const { servers: parsed, warnings } = parseMcpServers(
    { [name]: entry },
    { scope: "user", source: "mh mcp add" },
  );
  if (warnings.length > 0) throw new Error(warnings[0]!);
  const isUserScope = scope === "user";
  const filePath = isUserScope ? userConfigPath(homeDir) : path.join(projectRoot, SHARED_MCP_FILE);
  const config = readConfigFile(filePath);
  const servers = serversIn(config);
  if (Object.hasOwn(servers, name)) {
    throw new Error(`${filePath} already has an MCP server "${name}". Remove it first.`);
  }
  writeConfigFile(
    filePath,
    { ...config, mcpServers: { ...servers, [name]: entry } },
    isUserScope ? PRIVATE_FILE : SHARED_FILE,
  );
  if (!isUserScope) {
    new ProjectTrust({ projectRoot, baseDir }).add(parsed.map(({ fingerprint }) => fingerprint));
  }
  return filePath;
}

export function removeMcpServer(
  name: string,
  { projectRoot, homeDir }: { projectRoot: string; homeDir?: string },
): string[] {
  const files = [
    userConfigPath(homeDir),
    path.join(projectRoot, WORKSPACE_CONFIG_NAME),
    path.join(projectRoot, SHARED_MCP_FILE),
  ];
  return files.filter((filePath) => {
    const config = readConfigFile(filePath);
    const servers = serversIn(config);
    if (!Object.hasOwn(servers, name)) return false;
    const rest = Object.fromEntries(Object.entries(servers).filter(([key]) => key !== name));
    writeConfigFile(filePath, { ...config, mcpServers: rest }, PRIVATE_FILE);
    return true;
  });
}

export interface McpCommand {
  action: "list" | "add" | "remove" | "trust" | "login" | "logout";
  name?: string;
  words: readonly string[];
  scope: "user" | "project";
  env: readonly string[];
  headers: readonly string[];
  isSse?: boolean;
  projectRoot: string;
  homeDir?: string;
  baseDir?: string;
}

export interface McpCommandStreams {
  input: NodeJS.ReadableStream & { isTTY?: boolean };
  output: NodeJS.WritableStream;
  caps: TermCaps;
}

const LIST_TIMEOUT_MS = 30_000;

export async function runMcpCommand(
  command: McpCommand,
  { input, output, caps }: McpCommandStreams,
): Promise<number> {
  const { action, name = "", projectRoot, homeDir, baseDir } = command;
  const print = (text: string): void => void output.write(`${text}\n`);
  if (action === "add") {
    print(`Added ${name} to ${addMcpServer({ ...command, name })}.`);
    return 0;
  }
  if (action === "remove") {
    const files = removeMcpServer(name, { projectRoot, homeDir });
    if (files.length === 0) throw new Error(`There is no MCP server "${name}" here.`);
    print(`Removed ${name} from ${files.join(" and ")}.`);
    return 0;
  }
  const { user, workspace } = loadConfig({ workspace: projectRoot, homeDir });
  const { servers, warnings } = readMcpServers({ user, workspace, projectRoot });
  const hub = createMcpHub({ servers, projectRoot, homeDir, baseDir });
  const report = (views: readonly McpServerView[]): number => {
    print(renderMcpServers(views, caps));
    return views.every(({ status }) => status !== "failed") ? 0 : 1;
  };
  try {
    switch (action) {
      case "trust": {
        const trusted = await hub.trust(name);
        if (trusted.length === 0) throw new Error(`No MCP server "${name}" is waiting for approval.`);
        return report(trusted);
      }
      case "logout":
        print((await hub.signOut(name)) ? `Signed out of ${name}.` : `${name} has no saved sign-in.`);
        return 0;
      case "login":
        return report([await signInWithReadline(hub, name, input, output, print)]);
      default: {
        for (const warning of warnings) print(`Config: ${warning}`);
        hub.start();
        await hub.ready(LIST_TIMEOUT_MS);
        return report(hub.list());
      }
    }
  } finally {
    hub.close();
  }
}

async function signInWithReadline(
  hub: McpHub,
  name: string,
  input: McpCommandStreams["input"],
  output: NodeJS.WritableStream,
  print: (text: string) => void,
): Promise<McpServerView> {
  if (!input.isTTY) return signInFromTerminal(hub, name, { print });
  const reader = createInterface({ input, output });
  const interrupted = new AbortController();
  reader.once("SIGINT", () => interrupted.abort(new Error("Sign-in cancelled")));
  try {
    return await signInFromTerminal(hub, name, {
      print,
      ask: (question, signal) => reader.question(question, { signal }),
      signal: interrupted.signal,
    });
  } finally {
    reader.close();
  }
}
