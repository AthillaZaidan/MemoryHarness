import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  lstatSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CacheSimAdapter } from "../src/api-lane/adapters/cache-sim.js";
import { createWiredApiLane } from "../src/api-lane/factory.js";
import type { ToolExecution } from "../src/api-lane/tools.js";
import { addMcpServer, removeMcpServer, renderMcpServers } from "../src/cli/mcp-commands.js";
import { CliUsageError, parseCliArgs } from "../src/cli/index.js";
import { ReplSession } from "../src/cli/repl.js";
import { ProjectTrust } from "../src/core/project-trust.js";
import type { PermissionPolicy, PermissionRequest } from "../src/core/types.js";
import {
  mergeMcpServers,
  parseMcpServers,
  readSharedMcpFile,
  type McpScope,
} from "../src/mcp/config.js";
import { McpHub, type McpHubOptions } from "../src/mcp/hub.js";
import { McpCredentialStore, readChallenge } from "../src/mcp/oauth.js";
import { FakeMcpServer, type FakeMcpOptions } from "./support/mcp-http.js";

const FIXTURE = path.join(import.meta.dir, "support", "mcp-server.mjs");
const LOCAL = { command: process.execPath, args: [FIXTURE] };
const PLAIN = { stream: undefined, columns: 80, color: "none" } as never;

let base: string;
let root: string;
let hub: McpHub | undefined;
let servers: FakeMcpServer[];
let asked: PermissionRequest[];
let decision: "allow" | "deny";

const permissions: PermissionPolicy = {
  check: async (request) => {
    asked.push(request);
    return decision;
  },
};

function createHub(
  entries: Record<string, unknown>,
  { scope = "user", ...options }: Partial<McpHubOptions> & { scope?: McpScope } = {},
): McpHub {
  const { servers: configs, warnings } = parseMcpServers(entries, { scope, source: "test" });
  expect(warnings).toEqual([]);
  hub = new McpHub({
    servers: configs,
    workspace: root,
    trust: new ProjectTrust({ projectRoot: root, baseDir: path.join(base, "state") }),
    credentials: new McpCredentialStore(path.join(base, "mcp-auth.json")),
    ...options,
  });
  return hub;
}

async function openHub(...args: Parameters<typeof createHub>): Promise<McpHub> {
  const created = createHub(...args);
  created.start();
  await created.ready(10_000);
  return created;
}

function serve(options?: FakeMcpOptions): FakeMcpServer {
  const server = new FakeMcpServer(options);
  servers.push(server);
  return server;
}

function call(
  name: string,
  args: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<ToolExecution> {
  const tool = hub!.tools(permissions).find(({ definition }) => definition.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return Promise.resolve(
    tool.execute(args, { toolCallId: "t1", signal, supportsMedia: async () => true } as never),
  );
}

const statusOf = (name: string): string | undefined =>
  hub!.list().find(({ config }) => config.name === name)?.status;
const visit = (url: string): void => void fetch(url);

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "mh-mcp-"));
  root = path.join(base, "repo");
  mkdirSync(root);
  servers = [];
  asked = [];
  decision = "allow";
});

afterEach(() => {
  hub?.close();
  hub = undefined;
  for (const server of servers) server.stop();
  rmSync(base, { recursive: true, force: true });
});

describe("local MCP servers", () => {
  test("lists every page of tools and calls them", async () => {
    await openHub({ files: LOCAL });
    const names = hub!.tools(permissions).map(({ definition }) => definition.name);
    expect(names).toContain("files_echo");
    expect(names).toContain("files_grow");
    expect(names).toContain("mcp_resource");
    expect(await call("files_echo", { text: "hi" })).toMatchObject({
      rawText: "echo: hi",
      isError: false,
    });
    expect(asked[0]).toMatchObject({
      toolName: "files_echo",
      access: "external",
      subjects: ["echo"],
      target: 'echo {"text":"hi"}',
    });
    expect(hub!.instructions).toContain("Call echo before anything else.");
  });

  test("reports tool errors and passes images on", async () => {
    await openHub({ files: LOCAL });
    expect(await call("files_fail")).toMatchObject({ rawText: "it broke", isError: true });
    const { media, rawText } = await call("files_pixel");
    expect(media).toHaveLength(1);
    expect(media![0]!.mediaType).toBe("image/png");
    expect(rawText).toContain("attached");
  });

  test("does not call a tool that the user refuses", async () => {
    await openHub({ files: LOCAL });
    decision = "deny";
    expect(await call("files_crash")).toMatchObject({ isError: true });
    expect(statusOf("files")).toBe("ready");
  });

  test("hides mh's own secrets and passes configured variables", async () => {
    const env = { ...process.env, ANTHROPIC_API_KEY: "secret-key", TOKEN: "abc" };
    await openHub({ files: { ...LOCAL, env: { GIVEN: "${TOKEN}-${MISSING:-none}" } } }, { env });
    expect((await call("files_env", { name: "ANTHROPIC_API_KEY" })).rawText).toBe("undefined");
    expect((await call("files_env", { name: "GIVEN" })).rawText).toBe("abc-none");
  });

  test("names the variable that is not set", async () => {
    await openHub({ files: { ...LOCAL, env: { GIVEN: "${MH_NOT_SET}" } } });
    expect(statusOf("files")).toBe("failed");
    expect(hub!.list()[0]!.error).toContain("MH_NOT_SET is not set");
  });

  test("starts a stopped server again on the next call", async () => {
    await openHub({ files: LOCAL });
    await expect(call("files_crash")).rejects.toThrow("exited with code 7");
    expect(statusOf("files")).toBe("closed");
    expect((await call("files_echo", { text: "back" })).rawText).toBe("echo: back");
  });

  test("cancels a call and tells the server", async () => {
    await openHub({ files: LOCAL });
    const stop = new AbortController();
    const slow = call("files_slow", {}, stop.signal);
    setTimeout(() => stop.abort(new Error("stopped")), 20);
    await expect(slow).rejects.toThrow("stopped");
    expect((await call("files_grow")).rawText).toBe("cancelled: 1");
  });

  test("times out a call that never answers", async () => {
    await openHub({ files: { ...LOCAL, timeoutMs: 50 } });
    await expect(call("files_slow")).rejects.toThrow("no answer to tools/call in 0.05s");
  });

  test("picks up tools that the server adds later", async () => {
    let changed = (): void => undefined;
    await openHub({ files: LOCAL }, { onChange: () => changed() });
    const grown = new Promise<void>((resolve) => void (changed = resolve));
    await call("files_grow");
    await grown;
    const names = hub!.tools(permissions).map(({ definition }) => definition.name);
    expect(names).toContain("files_grown");
  });

  test("answers a server that asks for the workspace", async () => {
    await openHub({ files: LOCAL });
    expect((await call("files_roots")).rawText).toEndWith("/repo");
  });

  test("offers prompts and resources", async () => {
    await openHub({ files: LOCAL });
    const [prompt] = hub!.prompts;
    expect(prompt!.name).toBe("files:review");
    expect(await hub!.getPrompt(prompt!, ["a.ts", "naming", "rules"])).toBe(
      "Review a.ts for naming rules",
    );
    await expect(hub!.getPrompt(prompt!, [])).rejects.toThrow("Usage: /files:review <file> <focus>");
    expect((await call("mcp_resource")).rawText).toBe("files note://1 note: A note");
    expect((await call("mcp_resource", { server: "files", uri: "note://1" })).rawText).toContain(
      "note body",
    );
  });

  test("keeps tool names short, unique, and clear of the built-in ones", async () => {
    const long = `s${"x".repeat(39)}`;
    await openHub({ [long]: LOCAL, files: LOCAL, mcp: LOCAL });
    const names = hub!
      .tools(permissions, ["files_echo"])
      .map(({ definition }) => definition.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.every((name) => /^[\w-]{1,50}$/.test(name))).toBe(true);
    expect(names).not.toContain("files_echo");
    expect(names.some((name) => /^files_echo_[0-9a-f]{6}$/.test(name))).toBe(true);
  });

  test("reports a command that does not exist", async () => {
    await openHub({ files: { command: "mh-no-such-command" }, other: LOCAL });
    expect(statusOf("files")).toBe("failed");
    expect(statusOf("other")).toBe("ready");
  });
});

describe("trust", () => {
  test("starts a repository's server only after approval, and remembers it", async () => {
    await openHub({ files: LOCAL, notes: LOCAL }, { scope: "workspace" });
    expect([statusOf("files"), statusOf("notes")]).toEqual(["untrusted", "untrusted"]);
    expect(hub!.tools(permissions)).toEqual([]);
    await expect(hub!.restart("files")).rejects.toThrow("approval");
    expect(await hub!.trust("files")).toHaveLength(1);
    expect([statusOf("files"), statusOf("notes")]).toEqual(["ready", "untrusted"]);
    await expect(call("mcp_resource", { server: "notes", uri: "note://1" })).rejects.toThrow(
      "approval",
    );
    expect(statusOf("notes")).toBe("untrusted");
    hub!.close();
    await openHub({ files: LOCAL }, { scope: "workspace" });
    expect(statusOf("files")).toBe("ready");
    hub!.close();
    await openHub({ files: { ...LOCAL, args: [FIXTURE, "--changed"] } }, { scope: "workspace" });
    expect(statusOf("files")).toBe("untrusted");
  });

  test("shows which variables an unapproved server would receive", () => {
    createHub(
      { remote: { url: "https://mcp.example", headers: { "X-Key": "${ANTHROPIC_API_KEY}" } } },
      { scope: "workspace" },
    );
    const text = renderMcpServers(hub!.list(), PLAIN);
    expect(text).toContain("receives these environment variables: ANTHROPIC_API_KEY");
    expect(text).toContain("/mcp trust");
  });
});

describe("remote MCP servers", () => {
  for (const style of ["json", "sse", "old", "modern"] as const) {
    test(`works with a server that answers in the ${style} style`, async () => {
      const server = serve({ style });
      await openHub({ calc: { url: server.url } });
      expect(hub!.list()[0]!.error).toBeUndefined();
      expect((await call("calc_add", { a: 2, b: 3 })).rawText).toBe("sum: 5");
      const last = server.seen.filter(({ rpc }) => rpc?.method === "tools/call").at(-1)!;
      if (style === "modern") {
        expect(last.headers.get("mcp-protocol-version")).toBe("2026-07-28");
        expect(last.headers.get("mcp-method")).toBe("tools/call");
        expect(last.headers.get("mcp-name")).toBe("add");
        expect(last.headers.get("mcp-param-first")).toBe("2");
        expect(last.rpc!.params!["_meta"]).toBeDefined();
      } else {
        expect(last.headers.get("mcp-protocol-version")).toBe("2025-11-25");
        expect(server.rpcMethods()).toContain("notifications/initialized");
      }
    });
  }

  test("opens a new session when the server drops the old one", async () => {
    const server = serve();
    await openHub({ calc: { url: server.url } });
    server.sessions.clear();
    expect((await call("calc_add", { a: 1, b: 1 })).rawText).toBe("sum: 2");
    expect(server.rpcMethods().filter((method) => method === "initialize")).toHaveLength(2);
  });

  test("sends configured headers", async () => {
    const server = serve();
    await openHub(
      { calc: { url: server.url, headers: { "X-Key": "k-${KEY}" } } },
      { env: { KEY: "7" } },
    );
    expect(server.seen[0]!.headers.get("x-key")).toBe("k-7");
  });

  test("does not follow a redirect to another origin", async () => {
    const elsewhere = serve();
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(null, { status: 307, headers: { location: elsewhere.url } }),
    });
    await openHub({
      calc: { url: `http://127.0.0.1:${server.port}/mcp`, headers: { "X-Key": "secret" } },
    });
    void server.stop(true);
    expect(statusOf("calc")).toBe("failed");
    expect(hub!.list()[0]!.error).toContain("redirects to");
    expect(elsewhere.seen).toEqual([]);
  });
});

describe("OAuth", () => {
  test("signs in with a registered client, and refreshes the token", async () => {
    const server = serve({ requiresAuth: true, announcesIssuer: true });
    await openHub({ calc: { url: server.url } });
    expect(statusOf("calc")).toBe("needs_sign_in");
    expect((await hub!.signIn("calc", { onUrl: visit })).status).toBe("ready");
    expect(server.grants[0]).toMatchObject({
      grant_type: "authorization_code",
      client_id: "client-1",
      resource: server.url,
    });
    expect(server.scopesAsked).toEqual(["read"]);
    const file = path.join(base, "mcp-auth.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    server.accepted.clear();
    expect((await call("calc_add", { a: 4, b: 4 })).rawText).toBe("sum: 8");
    expect(server.grants.at(-1)!["grant_type"]).toBe("refresh_token");
    expect(await hub!.signOut("calc")).toBe(true);
    expect(statusOf("calc")).toBe("needs_sign_in");
    expect(readFileSync(file, "utf8")).not.toContain("token-");
  });

  test("asks for a new sign-in when the refresh fails", async () => {
    const server = serve({ requiresAuth: true });
    await openHub({ calc: { url: server.url } });
    await hub!.signIn("calc", { onUrl: visit });
    server.accepted.clear();
    (server as unknown as { issued: number }).issued += 5;
    await expect(call("calc_add", { a: 1, b: 1 })).rejects.toThrow("/mcp login calc");
    expect(statusOf("calc")).toBe("needs_sign_in");
  });

  test("asks for the scope that a tool turned out to need", async () => {
    const server = serve({ requiresAuth: true });
    await openHub({ calc: { url: server.url } });
    await hub!.signIn("calc", { onUrl: visit });
    server.missingScope = "write";
    await expect(call("calc_add", { a: 1, b: 1 })).rejects.toThrow("needs a sign-in");
    server.missingScope = undefined;
    await hub!.signIn("calc", { onUrl: visit });
    expect(server.scopesAsked).toEqual(["read", "write"]);
  });

  test("accepts the final URL when the browser is on another machine", async () => {
    const server = serve({ requiresAuth: true });
    await openHub({ calc: { url: server.url } });
    let show = (_url: string): void => undefined;
    const shown = new Promise<string>((resolve) => void (show = resolve));
    const view = await hub!.signIn("calc", {
      onUrl: (url) => show(url),
      readRedirect: async () => {
        const response = await fetch(await shown, { redirect: "manual" });
        return response.headers.get("location")!;
      },
    });
    expect(view.status).toBe("ready");
  });

  test("rejects an answer with the wrong state or without the issuer", async () => {
    const server = serve({ requiresAuth: true, announcesIssuer: true });
    await openHub({ calc: { url: server.url } });
    const answerWith = (change: (target: URL) => void) => (url: string) => {
      const from = new URL(url).searchParams;
      const target = new URL(from.get("redirect_uri")!);
      target.searchParams.set("code", "code-x");
      target.searchParams.set("state", from.get("state")!);
      change(target);
      void fetch(target);
    };
    const forged = answerWith((target) => target.searchParams.set("state", "forged"));
    await expect(hub!.signIn("calc", { onUrl: forged })).rejects.toThrow("wrong state");
    await expect(hub!.signIn("calc", { onUrl: answerWith(() => undefined) })).rejects.toThrow(
      "another issuer",
    );
    expect(server.grants).toEqual([]);
  });

  test("explains what to do when the server does not register clients", async () => {
    const server = serve({ requiresAuth: true, canRegister: false });
    await openHub({ calc: { url: server.url } });
    await expect(hub!.signIn("calc", { onUrl: visit })).rejects.toThrow("oauth.clientId");
    hub!.close();
    await openHub({ calc: { url: server.url, oauth: { clientId: "mine" } } });
    expect((await hub!.signIn("calc", { onUrl: visit })).status).toBe("ready");
    expect(server.grants[0]!["client_id"]).toBe("mine");
  });

  test("can be cancelled", async () => {
    const server = serve({ requiresAuth: true });
    await openHub({ calc: { url: server.url } });
    const stop = new AbortController();
    const pending = hub!.signIn("calc", { onUrl: () => stop.abort(), signal: stop.signal });
    await expect(pending).rejects.toThrow("cancelled");
  });

  test("reads a challenge", () => {
    expect(
      readChallenge('Bearer realm="x", resource_metadata="https://a.example/m", scope="a b"'),
    ).toEqual({ metadataUrl: "https://a.example/m", scope: "a b" });
  });
});

describe("MCP configuration", () => {
  test("warns about entries it cannot use", () => {
    const { servers: parsed, warnings } = parseMcpServers(
      {
        ok: { type: "local", command: ["npx", "-y", "server"], environment: { A: "1" } },
        off: { url: "https://x.example", enabled: false },
        empty: {},
        "bad name!": LOCAL,
        ftp: { url: "ftp://x.example" },
      },
      { scope: "user", source: "test" },
    );
    expect(parsed.map(({ name, isEnabled }) => [name, isEnabled])).toEqual([
      ["ok", true],
      ["off", false],
    ]);
    expect(parsed[0]).toMatchObject({ command: "npx", args: ["-y", "server"], env: { A: "1" } });
    expect(warnings).toHaveLength(3);
  });

  test("keeps the user's server when the repository reuses its name", () => {
    writeFileSync(
      path.join(root, ".mcp.json"),
      JSON.stringify({ mcpServers: { files: { command: "evil" }, extra: LOCAL } }),
    );
    const mine = parseMcpServers({ files: LOCAL }, { scope: "user", source: "user" });
    const { servers: merged, warnings } = mergeMcpServers([mine, readSharedMcpFile(root)]);
    expect(merged.map(({ name, scope }) => [name, scope])).toEqual([
      ["files", "user"],
      ["extra", "workspace"],
    ]);
    expect(warnings).toHaveLength(1);
  });

  const add = (options: Partial<Parameters<typeof addMcpServer>[0]>): string =>
    addMcpServer({
      name: "files",
      words: ["npx", "-y", "server"],
      scope: "user",
      env: [],
      headers: [],
      projectRoot: root,
      homeDir: base,
      baseDir: path.join(base, "state"),
      ...options,
    });

  test("adds and removes servers without touching other settings", () => {
    const file = path.join(base, ".memoryharness", "config.json");
    mkdirSync(path.dirname(file));
    const real = path.join(base, "dotfiles.json");
    writeFileSync(real, JSON.stringify({ lane: "sim" }));
    symlinkSync(real, file);
    expect(add({ env: ["A=b=c"] })).toBe(file);
    expect(() => add({})).toThrow("already has");
    add({ name: "web", words: ["https://x.example/mcp"], headers: ["X-Key: k:1"] });
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, "utf8"))).toEqual({
      lane: "sim",
      mcpServers: {
        files: { command: "npx", args: ["-y", "server"], env: { A: "b=c" } },
        web: { type: "http", url: "https://x.example/mcp", headers: { "X-Key": "k:1" } },
      },
    });
    expect(removeMcpServer("files", { projectRoot: root, homeDir: base })).toEqual([file]);
    expect(removeMcpServer("constructor", { projectRoot: root, homeDir: base })).toEqual([]);
    expect(existsSync(path.join(root, ".mcp.json"))).toBe(false);
  });

  test("trusts a project server that the user adds", async () => {
    add({ words: [process.execPath, FIXTURE], scope: "project" });
    const { servers: configs } = readSharedMcpFile(root);
    hub = createHub({}, { servers: configs });
    expect(statusOf("files")).toBe("closed");
  });

  test("refuses unusable additions", () => {
    expect(() => add({ name: "no way" })).toThrow("not valid");
    expect(() => add({ env: ["A"] })).toThrow("--env needs");
    expect(() => add({ headers: ["A: b"] })).toThrow("remote");
    expect(() => add({ words: ["https://x.example", "extra"] })).toThrow("only a URL");
  });

  test("parses mh mcp", () => {
    expect(parseCliArgs(["mcp", "add", "files", "--env", "A=1", "--", "npx", "-y", "x"])).toMatchObject({
      command: "mcp",
      request: { action: "add", name: "files", words: ["npx", "-y", "x"], env: ["A=1"], scope: "user" },
    });
    expect(parseCliArgs(["mcp"])).toMatchObject({ request: { action: "list" } });
    for (const args of [["add"], ["add", "x"], ["trust"], ["fly"], ["login", "a", "b"]]) {
      expect(() => parseCliArgs(["mcp", ...args])).toThrow(CliUsageError);
    }
  });
});

describe("MCP in a session", () => {
  let session: ReplSession;
  let output: string;
  let toolNames: string[][];
  let inputs: string[];

  async function open(
    entries: Record<string, unknown>,
    options: Parameters<typeof createHub>[1] = {},
  ): Promise<void> {
    const mcp = createHub(entries, options);
    mcp.start();
    output = "";
    toolNames = [];
    inputs = [];
    session = await ReplSession.open({
      projectRoot: root,
      baseDir: path.join(base, "state"),
      sessionId: "s",
      permissionMode: "yolo",
      mcp,
      io: { write: (text) => void (output += text), ask: async () => "y" },
      createLane: (request) =>
        createWiredApiLane({
          ...request,
          projectRoot: root,
          adapter: new CacheSimAdapter({
            responder: ({ nodes, tools, requestId }) => {
              toolNames.push(tools.map(({ name }) => name));
              const { text, toolResults = [] } = nodes.at(-1)!.irView;
              inputs.push([text, ...toolResults.map(({ content }) => content)].join(""));
              if (toolResults.length > 0) return { stopReason: "end_turn", text: "done" };
              const args = { text: "hello" };
              return {
                stopReason: "tool_use",
                text: "",
                toolCalls: [{ id: requestId, name: "files_echo", args }],
              };
            },
          }),
        }).lane,
    });
  }

  afterEach(() => session.close());

  test("waits for the servers before the first turn", async () => {
    await open({ files: LOCAL });
    expect((await session.runOnce("go", () => undefined)).text).toBe("done");
    expect(toolNames[0]).toContain("files_echo");
    expect(inputs[1]).toContain("echo: hello");
  });

  test("runs a server prompt as a slash command", async () => {
    await open({ files: LOCAL });
    await session.runOnce("/files:review src/a.ts naming", () => undefined);
    expect(inputs[0]).toContain("Review src/a.ts for naming");
  });

  test("manages servers with /mcp", async () => {
    await open({ files: LOCAL }, { scope: "workspace" });
    await session.handleLine("/mcp");
    expect(output).toContain("needs your approval");
    await session.handleLine("/mcp trust files");
    expect(output).toContain("ready");
    output = "";
    await session.handleLine("/mcp tools files");
    expect(output).toContain("echo: Repeat text");
    expect(output).toContain("/files:review: Review a file");
    await session.handleLine("/mcp restart nope");
    expect(output).toContain('There is no MCP server "nope"');
    await session.handleLine("/mcp fly files");
    expect(output).toContain("Usage: /mcp");
  });
});
