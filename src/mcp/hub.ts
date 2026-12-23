import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  objectSchema,
  readOptionalText,
  readTextArgument,
  ToolArgumentError,
  type HarnessTool,
} from "../api-lane/toolset.js";
import type { JsonObject, SpawnImpl } from "../cli-lane/cli-runner.js";
import { sanitizeShellEnv } from "../core/permissions.js";
import type { ProjectTrust } from "../core/project-trust.js";
import type { PermissionPolicy } from "../core/types.js";
import type { FetchImpl } from "../web/fetch-page.js";
import { McpClient, type McpPrompt, type McpResource, type McpTool } from "./client.js";
import {
  describeServer,
  expandVariables,
  type McpHttpServer,
  type McpServerConfig,
} from "./config.js";
import { SseTransport, StreamableHttpTransport } from "./http-transport.js";
import { signInToMcpServer, StoredTokenAuthorizer, type McpCredentialStore } from "./oauth.js";
import { readPromptText, readResourceResult, readToolResult } from "./results.js";
import { StdioTransport } from "./stdio-transport.js";
import {
  McpAuthRequiredError,
  McpConnectionError,
  McpHttpStatusError,
  McpSessionEndedError,
  type McpTransport,
} from "./transport.js";

const CONNECT_TIMEOUT_MS = 30_000;
const MAX_TOOL_NAME = 50;
const MAX_TARGET_CHARS = 400;
const MAX_INSTRUCTIONS_CHARS = 1_500;
const RESOURCE_TOOL_NAME = "mcp_resource";

export type McpServerStatus =
  | "disabled"
  | "untrusted"
  | "connecting"
  | "ready"
  | "needs_sign_in"
  | "failed"
  | "closed";

export interface McpServerView {
  readonly config: McpServerConfig;
  readonly status: McpServerStatus;
  readonly error: string | undefined;
  readonly tools: readonly McpTool[];
  readonly prompts: readonly McpPrompt[];
}

export interface McpPromptCommand {
  name: string;
  server: string;
  prompt: McpPrompt;
}

export const MCP_READY_TIMEOUT_MS = 15_000;

export interface McpHubOptions {
  servers: readonly McpServerConfig[];
  workspace: string;
  trust: ProjectTrust;
  credentials: McpCredentialStore;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchImpl;
  spawnImpl?: SpawnImpl;
  onChange?: (server: McpServerView) => void;
}

interface Connection extends McpServerView {
  status: McpServerStatus;
  error: string | undefined;
  tools: McpTool[];
  prompts: McpPrompt[];
  client: McpClient | undefined;
  authorizer: StoredTokenAuthorizer | undefined;
  challenge: string | undefined;
  opening: Promise<void> | undefined;
}

function toolNameFor(server: string, tool: string, taken: ReadonlySet<string>): string {
  const name = `${server}_${tool}`.replace(/[^A-Za-z0-9_-]/g, "_");
  if (name.length <= MAX_TOOL_NAME && !taken.has(name)) return name;
  const digest = createHash("sha256").update(`${server}\0${tool}`).digest("hex").slice(0, 6);
  return `${name.slice(0, MAX_TOOL_NAME - 7)}_${digest}`;
}

function describeArguments(args: Record<string, unknown>): string {
  const text = JSON.stringify(args);
  return text.length <= MAX_TARGET_CHARS ? text : `${text.slice(0, MAX_TARGET_CHARS)}...`;
}

export class McpHub {
  private readonly options: McpHubOptions;
  private readonly connections = new Map<string, Connection>();
  private isClosed = false;

  constructor(options: McpHubOptions) {
    this.options = options;
    for (const config of options.servers) {
      this.connections.set(config.name, {
        config,
        status: this.initialStatus(config),
        error: undefined,
        tools: [],
        prompts: [],
        client: undefined,
        authorizer: undefined,
        challenge: undefined,
        opening: undefined,
      });
    }
  }

  start(): void {
    for (const connection of this.connections.values()) {
      if (connection.status === "closed") void this.open(connection);
    }
  }

  async ready(timeoutMs: number): Promise<void> {
    const opening = [...this.connections.values()].flatMap((connection) => connection.opening ?? []);
    if (opening.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    await Promise.race([Promise.all(opening), limit]);
    clearTimeout(timer);
  }

  get isConnecting(): boolean {
    return [...this.connections.values()].some(({ opening }) => opening !== undefined);
  }

  list(): readonly McpServerView[] {
    return [...this.connections.values()];
  }

  get prompts(): McpPromptCommand[] {
    return this.list().flatMap(({ config, prompts }) =>
      prompts.map((prompt) => ({
        name: `${config.name}:${prompt.name}`,
        server: config.name,
        prompt,
      })),
    );
  }

  get instructions(): string {
    const ready = [...this.connections.values()].filter(({ status }) => status === "ready");
    if (ready.length === 0) return "";
    const notes = ready.flatMap(({ config, client }) =>
      client?.instructions
        ? [`## ${config.name}\n${client.instructions.slice(0, MAX_INSTRUCTIONS_CHARS)}`]
        : [],
    );
    return [
      "# MCP servers",
      `The user connected these servers: ${ready.map(({ config }) => config.name).join(", ")}. Their tools are named <server>_<tool>. For the service that a server covers, prefer its tools to the web or the shell. They can act outside the workspace, so change something there only when the request needs it.`,
      ...(ready.some(({ client }) => client?.supports("resources"))
        ? [`${RESOURCE_TOOL_NAME} lists and reads the data that the servers offer.`]
        : []),
      ...(notes.length > 0 ? ["Notes from the servers about their tools:", ...notes] : []),
    ].join("\n");
  }

  async trust(name: string): Promise<McpServerView[]> {
    const chosen = [...this.connections.values()].filter(
      ({ config, status }) => status === "untrusted" && (name === "all" || config.name === name),
    );
    this.options.trust.add(chosen.map(({ config }) => config.fingerprint));
    for (const connection of chosen) connection.status = "closed";
    await Promise.all(chosen.map((connection) => this.open(connection)));
    return chosen;
  }

  async restart(name: string): Promise<McpServerView> {
    const connection = this.require(name);
    this.assertAllowed(connection);
    await connection.opening;
    this.drop(connection);
    await this.open(connection);
    return connection;
  }

  async signIn(
    name: string,
    hooks: Pick<Parameters<typeof signInToMcpServer>[0], "onUrl" | "readRedirect" | "signal">,
  ): Promise<McpServerView> {
    const connection = this.require(name);
    const { config, challenge } = connection;
    if (config.type === "stdio") throw new Error(`${name} is a local server; it has no sign-in`);
    if (config.oauth === false) throw new Error(`${name} has oauth turned off`);
    this.assertAllowed(connection);
    const { env, fetchImpl, credentials } = this.options;
    await signInToMcpServer({
      ...hooks,
      serverUrl: this.resolveUrl(config),
      store: credentials,
      settings: config.oauth,
      challenge,
      env,
      fetchImpl,
    });
    return this.restart(name);
  }

  async signOut(name: string): Promise<boolean> {
    const connection = this.require(name);
    if (connection.config.type === "stdio") return false;
    const isRemoved = this.options.credentials.remove(this.resolveUrl(connection.config));
    if (isRemoved && connection.status === "ready") await this.restart(name);
    return isRemoved;
  }

  async getPrompt(
    { server, prompt }: McpPromptCommand,
    values: readonly string[],
    signal?: AbortSignal,
  ): Promise<string> {
    const { arguments: parameters } = prompt;
    const args: Record<string, string> = {};
    parameters.forEach(({ name }, index) => {
      const isLast = index === parameters.length - 1;
      const value = isLast ? values.slice(index).join(" ") : values[index];
      if (value) args[name] = value;
    });
    const missing = parameters.filter(({ name, isRequired }) => isRequired && !args[name]);
    if (missing.length > 0) {
      const usage = parameters.map(({ name }) => `<${name}>`).join(" ");
      throw new Error(`Usage: /${server}:${prompt.name} ${usage}`);
    }
    const connection = this.require(server);
    const result = await this.withClient(connection, (client) =>
      client.getPrompt(prompt.name, args, signal),
    );
    return readPromptText(result);
  }

  tools(permissions: PermissionPolicy, reserved: Iterable<string> = []): HarnessTool[] {
    const used = new Set<string>([...reserved, RESOURCE_TOOL_NAME]);
    const ready = [...this.connections.values()].filter(({ tools }) => tools.length > 0);
    const tools = ready.flatMap((connection) =>
      connection.tools.flatMap((tool) => {
        const name = toolNameFor(connection.config.name, tool.name, used);
        if (used.has(name)) return [];
        used.add(name);
        return [this.createTool(connection, tool, name, permissions)];
      }),
    );
    const hasResources = [...this.connections.values()].some(({ client }) =>
      client?.supports("resources"),
    );
    return hasResources ? [...tools, this.createResourceTool(permissions)] : tools;
  }

  close(): void {
    this.isClosed = true;
    for (const connection of this.connections.values()) this.drop(connection);
  }

  private initialStatus(config: McpServerConfig): McpServerStatus {
    if (!config.isEnabled) return "disabled";
    const isTrusted = config.scope === "user" || this.options.trust.has(config.fingerprint);
    return isTrusted ? "closed" : "untrusted";
  }

  private require(name: string): Connection {
    const connection = this.connections.get(name);
    if (connection) return connection;
    const known = [...this.connections.keys()].join(", ") || "none";
    throw new Error(`There is no MCP server "${name}". Configured: ${known}`);
  }

  private assertAllowed({ config: { name }, status }: Connection): void {
    if (status === "disabled") throw new Error(`MCP server ${name} is disabled in its configuration`);
    if (status === "untrusted") {
      throw new Error(`MCP server ${name} needs the user's approval first: /mcp trust ${name}`);
    }
  }

  private resolveUrl({ url }: McpHttpServer): string {
    return expandVariables(url, this.options.env ?? process.env);
  }

  private open(connection: Connection): Promise<void> {
    connection.opening ??= this.connect(connection).finally(() => {
      connection.opening = undefined;
    });
    return connection.opening;
  }

  private setStatus(connection: Connection, status: McpServerStatus, error?: string): void {
    connection.status = status;
    connection.error = error;
    this.options.onChange?.(connection);
  }

  private async connect(connection: Connection): Promise<void> {
    if (this.isClosed) return;
    this.setStatus(connection, "connecting");
    const deadline = AbortSignal.timeout(CONNECT_TIMEOUT_MS);
    try {
      const client = await this.openClient(connection, deadline);
      connection.client = client;
      const [tools, prompts] = await Promise.all([
        client.listTools(deadline),
        client.listPrompts(deadline).catch(() => []),
      ]);
      connection.tools = tools;
      connection.prompts = prompts;
      if (this.isClosed) return this.drop(connection);
      this.setStatus(connection, "ready");
    } catch (error) {
      connection.client?.close();
      connection.client = undefined;
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof McpAuthRequiredError) {
        connection.tools = [];
        connection.challenge = error.challenge;
        this.setStatus(connection, "needs_sign_in", message);
      } else {
        this.setStatus(connection, "failed", deadline.aborted ? "it did not answer in time" : message);
      }
    }
  }

  private async openClient(connection: Connection, signal: AbortSignal): Promise<McpClient> {
    const { config } = connection;
    const open = async (transport: McpTransport): Promise<McpClient> => {
      const client: McpClient = new McpClient({
        transport,
        workspaceUri:
          config.type === "stdio" ? pathToFileURL(this.options.workspace).href : undefined,
        onListChanged: () => void this.refresh(connection, client),
        onClosed: (error) => {
          if (connection.client !== client) return;
          connection.client = undefined;
          client.close();
          this.setStatus(connection, "closed", error.message);
        },
      });
      try {
        await client.connect(signal);
        return client;
      } catch (error) {
        client.close();
        throw error;
      }
    };
    const { env = process.env, fetchImpl, spawnImpl, workspace, credentials } = this.options;
    if (config.type === "stdio") {
      const expand = (text: string): string => expandVariables(text, env);
      const extra = Object.fromEntries(
        Object.entries(config.env).map(([name, value]) => [name, expand(value)]),
      );
      return open(
        new StdioTransport({
          command: this.resolveCommand(expand(config.command)),
          args: config.args.map(expand),
          cwd: workspace,
          env: { ...sanitizeShellEnv(env), ...extra },
          spawnImpl,
        }),
      );
    }
    const url = this.resolveUrl(config);
    const headers = Object.fromEntries(
      Object.entries(config.headers).map(([name, value]) => [name, expandVariables(value, env)]),
    );
    if (config.oauth !== false) {
      connection.authorizer ??= new StoredTokenAuthorizer({ serverUrl: url, store: credentials, fetchImpl });
    }
    const options = { url, headers, authorizer: connection.authorizer, fetchImpl };
    if (config.type === "sse") return open(new SseTransport(options));
    try {
      return await open(new StreamableHttpTransport(options));
    } catch (error) {
      const isOldServer = error instanceof McpHttpStatusError && [404, 405].includes(error.status);
      if (!isOldServer) throw error;
      return open(new SseTransport(options)).catch(() => {
        throw error;
      });
    }
  }

  private resolveCommand(command: string): string {
    return command.startsWith(".") ? path.resolve(this.options.workspace, command) : command;
  }

  private async refresh(connection: Connection, client: McpClient): Promise<void> {
    if (connection.client !== client) return;
    try {
      const [tools, prompts] = await Promise.all([client.listTools(), client.listPrompts()]);
      connection.tools = tools;
      connection.prompts = prompts;
      this.options.onChange?.(connection);
    } catch {
      return;
    }
  }

  private drop(connection: Connection): void {
    const { client } = connection;
    connection.client = undefined;
    client?.close();
    if (connection.status === "ready" || connection.status === "connecting") {
      connection.status = "closed";
    }
  }

  private async withClient<T>(
    connection: Connection,
    use: (client: McpClient) => Promise<T>,
    canRetry = true,
  ): Promise<T> {
    const { name } = connection.config;
    this.assertAllowed(connection);
    if (!connection.client) await this.open(connection);
    const { client } = connection;
    if (!client) throw new Error(this.describeProblem(connection));
    try {
      return await use(client);
    } catch (error) {
      if (error instanceof McpAuthRequiredError) {
        connection.challenge = error.challenge;
        this.drop(connection);
        this.setStatus(connection, "needs_sign_in", error.message);
        throw new Error(this.describeProblem(connection), { cause: error });
      }
      if (error instanceof McpSessionEndedError && canRetry) {
        return this.withClient(connection, use, false);
      }
      if (error instanceof McpConnectionError) {
        throw new Error(`MCP server ${name}: ${error.message}`, { cause: error });
      }
      throw error;
    }
  }

  private describeProblem({ config: { name }, status, error }: Connection): string {
    if (status === "needs_sign_in") {
      return `MCP server ${name} needs a sign-in. The user can run /mcp login ${name}.`;
    }
    return `MCP server ${name} is not available: ${error ?? status}`;
  }

  private createTool(
    connection: Connection,
    tool: McpTool,
    name: string,
    permissions: PermissionPolicy,
  ): HarnessTool {
    const { config } = connection;
    return {
      isConcurrencySafe: true,
      definition: { name, description: tool.description, inputSchema: tool.inputSchema },
      execute: async (args, { signal, supportsMedia }) => {
        const decision = await permissions.check({
          toolName: name,
          target: `${tool.name} ${describeArguments(args)}`,
          subjects: [tool.name],
          grantScope: name,
          reason: `Call ${tool.name} on the MCP server ${config.name} (${describeServer(config)})`,
          args,
          access: "external",
          signal,
        });
        if (decision === "deny") {
          return { rawText: `Permission denied for ${name}.`, isError: true };
        }
        const result = await this.withClient(connection, (client) =>
          client.callTool(tool.name, args, { signal, timeoutMs: config.timeoutMs }),
        );
        return readToolResult(result, supportsMedia);
      },
    };
  }

  private createResourceTool(permissions: PermissionPolicy): HarnessTool {
    return {
      isConcurrencySafe: true,
      definition: {
        name: RESOURCE_TOOL_NAME,
        description:
          "List the resources of the connected MCP servers, or read one. Without uri, lists them.",
        inputSchema: objectSchema({
          server: { type: "string", description: "MCP server name. Required with uri." },
          uri: { type: "string", description: "URI of the resource to read." },
        }),
      },
      execute: async (args, { signal, supportsMedia }) => {
        const uri = readOptionalText(args, "uri");
        if (uri === undefined) {
          const listing = await this.listResources(readOptionalText(args, "server"), signal);
          return { rawText: listing || "No resources.", isError: false };
        }
        const server = readTextArgument(args, "server");
        const connection = this.connections.get(server);
        if (!connection) throw new ToolArgumentError(`there is no MCP server ${server}`);
        const decision = await permissions.check({
          toolName: RESOURCE_TOOL_NAME,
          target: `${server} ${uri}`,
          subjects: [server],
          grantScope: `${RESOURCE_TOOL_NAME} ${server}`,
          reason: `Read a resource from the MCP server ${server}`,
          args,
          access: "external",
          signal,
        });
        if (decision === "deny") return { rawText: `Permission denied for ${uri}.`, isError: true };
        const result: JsonObject = await this.withClient(connection, (client) =>
          client.readResource(uri, signal),
        );
        return readResourceResult(result, supportsMedia);
      },
    };
  }

  private async listResources(server: string | undefined, signal?: AbortSignal): Promise<string> {
    const wanted = [...this.connections.values()].filter(
      ({ config, client }) =>
        client?.supports("resources") && (server === undefined || config.name === server),
    );
    const lists = await Promise.all(
      wanted.map(async (connection) => {
        const resources: McpResource[] = await this.withClient(connection, (client) =>
          client.listResources(signal),
        );
        return resources.map(
          ({ uri, name, description }) =>
            `${connection.config.name} ${uri} ${name}${description ? `: ${description}` : ""}`,
        );
      }),
    );
    return lists.flat().join("\n");
  }
}
