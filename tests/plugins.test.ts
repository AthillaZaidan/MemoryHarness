import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CodingTools, type ToolExecution } from "../src/api-lane/tools.js";
import { ToolSet } from "../src/api-lane/toolset.js";
import { ProjectTrust } from "../src/core/project-trust.js";
import type { LaneEvent, PermissionRequest } from "../src/core/types.js";
import {
  createHarness,
  definePlugin,
  defineTool,
  type Harness,
  type HarnessOptions,
  type Plugin,
} from "../src/index.js";
import { findPlugins, isPluginSettings } from "../src/plugins/discover.js";
import { PluginHost } from "../src/plugins/host.js";
import { CliUsageError, parseCliArgs } from "../src/cli/index.js";
import { listSessions } from "../src/cli/sessions.js";

let base: string;
let root: string;
let host: PluginHost;
let asked: PermissionRequest[];
let decision: "allow" | "deny";

const permissions = {
  check: async (request: PermissionRequest) => {
    asked.push(request);
    return decision;
  },
};

function write(relative: string, content: string): string {
  const filePath = path.join(base, relative);
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  return filePath;
}

const source = (name: string, parts = "{}"): string =>
  `export default { name: ${JSON.stringify(name)}, setup: (context) => (${parts}) };`;

async function load(
  options: { plugins?: Plugin[]; settings?: [string, Record<string, unknown>][] } = {},
): Promise<PluginHost> {
  host = new PluginHost({
    workspace: root,
    trust: new ProjectTrust({ projectRoot: root, baseDir: path.join(base, "state") }),
    sources: findPlugins({ workspace: root, homeDir: base, settings: options.settings }),
    plugins: options.plugins,
  });
  host.start();
  await host.ready();
  return host;
}

function run(name: string, args: Record<string, unknown> = {}): Promise<ToolExecution> {
  const toolSet = new ToolSet({
    core: new CodingTools({ workspaceRoot: root, permissions }),
    extensions: () => host.tools(permissions),
    hooks: host.hooksFor("main"),
    supportsMedia: async () => true,
  });
  return toolSet.execute({ id: "t1", name, args });
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "mh-plugins-")));
  root = path.join(base, "repo");
  mkdirSync(root);
  asked = [];
  decision = "allow";
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("finding plugins", () => {
  test("loads files, folders, configured paths, and packages of the user", async () => {
    write(".memoryharness/plugins/a.mjs", source("a"));
    write(".memoryharness/plugins/b/index.ts", `const name: string = "b";\n${source("b")}`);
    write(".memoryharness/plugins/b/helper.js", "throw new Error('not an entry')");
    write("elsewhere/c.mjs", source("c", "{ systemPrompt: context.options.note }"));
    write(".memoryharness/node_modules/pack/package.json", '{"exports":{".":{"import":"./main.mjs"}}}');
    write(".memoryharness/node_modules/pack/main.mjs", source("pack"));
    await load({ settings: [["~/elsewhere/c.mjs", { note: "Hi." }], ["pack", {}], ["gone", {}]] });
    expect(host.list().map(({ name, status }) => `${name} ${status}`)).toEqual([
      "a ready",
      "b ready",
      "c ready",
      "pack ready",
      "gone failed",
    ]);
    expect(host.list().at(-1)!.error).toContain("npm install");
    expect(host.systemPrompt).toBe("# Plugins\n## c\nHi.");
  });

  test("runs a repository's plugin only after approval, and again after each change", async () => {
    const file = "repo/.memoryharness/plugins/p.mjs";
    const effect = path.join(base, "effect");
    const code = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(effect)}, "");\n`;
    write(file, code + source("p"));
    await load();
    expect(host.list()[0]).toMatchObject({ status: "untrusted" });
    expect(existsSync(effect)).toBe(false);
    expect(await host.trust()).toMatchObject([{ name: "p", status: "ready" }]);
    expect(existsSync(effect)).toBe(true);
    await load();
    expect(host.list()[0]!.status).toBe("ready");
    write("repo/.memoryharness/plugins/helper/data.json", "1");
    await load();
    expect(host.list()[0]!.status).toBe("untrusted");
  });

  test("reports plugins that do not load and keeps the others", async () => {
    write(".memoryharness/plugins/1.mjs", "export default 3;");
    write(".memoryharness/plugins/2.mjs", "throw new Error('broken');");
    write(".memoryharness/plugins/3.mjs", source("same"));
    write(".memoryharness/plugins/4.mjs", source("same"));
    write(".memoryharness/plugins/5.mjs", source("bad", '{ tools: [{ name: "no way" }] }'));
    await load();
    expect(host.list().map(({ status }) => status)).toEqual([
      "failed",
      "failed",
      "ready",
      "failed",
      "failed",
    ]);
    expect(host.takeMessages()).toHaveLength(4);
  });

  test("checks the plugins setting", () => {
    expect(isPluginSettings(["a", ["b", { c: 1 }]])).toBe(true);
    for (const value of [{}, [1], [["a", 1]], [["a", {}, 1]], [""]]) {
      expect(isPluginSettings(value)).toBe(false);
    }
  });

  test("parses mh plugins", () => {
    expect(parseCliArgs(["plugins"])).toMatchObject({ command: "plugins", action: "list" });
    expect(parseCliArgs(["plugins", "trust"])).toMatchObject({ action: "trust" });
    expect(() => parseCliArgs(["plugins", "fly"])).toThrow(CliUsageError);
  });
});

describe("plugin parts", () => {
  test("offers tools under the permission rules", async () => {
    const greet = defineTool({
      name: "greet",
      description: "Greet",
      parameters: { type: "object", properties: { who: {} }, required: ["who"] },
      execute: ({ who }, { workspace }) => ({
        text: `hello ${who} in ${path.basename(workspace)}`,
        images: [{ mediaType: "image/png", data: new Uint8Array([1]) }],
      }),
    });
    const peek = defineTool({ name: "peek", description: "Look", isReadOnly: true, execute: () => "seen" });
    const clash = defineTool({ name: "grep", description: "Clash", execute: () => "no" });
    await load({ plugins: [definePlugin({ name: "x", setup: () => ({ tools: [greet, peek, clash] }) })] });
    expect(host.tools(permissions, ["grep"])).toHaveLength(2);
    expect(await run("greet", { who: "Ana" })).toMatchObject({
      rawText: "hello Ana in repo",
      media: [{ mediaType: "image/png" }],
    });
    expect((await run("greet")).rawText).toBe("greet failed: missing who");
    await run("peek");
    expect(asked.map(({ access }) => access)).toEqual(["external", "read"]);
    decision = "deny";
    expect(await run("peek")).toMatchObject({ isError: true });
  });

  test("lets hooks block, change, and rewrite tool calls", async () => {
    write("repo/a.txt", "first");
    write("repo/b.txt", "second");
    const guard = definePlugin({
      name: "guard",
      setup: () => ({
        beforeTool: ({ toolName, args }) => {
          if (toolName === "run_shell") return { block: "no shell here" };
          if (args["path"] === "a.txt") return { args: { ...args, path: "b.txt" } };
        },
        afterTool: (_call, { text }) => ({ text: text.replace("second", "2nd") }),
      }),
    });
    await load({ plugins: [guard] });
    expect(await run("run_shell", { command: "touch made" })).toEqual({
      rawText: "guard blocked run_shell: no shell here",
      isError: true,
    });
    expect((await run("read_file", { path: "a.txt" })).rawText).toContain("2nd");
  });

  test("blocks a call when a guard fails, but keeps a result when an observer fails", async () => {
    write("repo/a.txt", "first");
    const fail = (): never => {
      throw new Error("oops");
    };
    await load({ plugins: [{ name: "x", setup: () => ({ beforeTool: fail }) }] });
    expect((await run("read_file", { path: "a.txt" })).rawText).toContain("failed before read_file: oops");
    await load({ plugins: [{ name: "x", setup: () => ({ afterTool: fail, onEvent: fail }) }] });
    expect((await run("read_file", { path: "a.txt" })).rawText).toContain("first");
    const event: LaneEvent = { type: "text", text: "" };
    host.emit(event, "main");
    host.emit(event, "main");
    expect(host.takeMessages()).toHaveLength(2);
  });

  test("disposes plugins once", async () => {
    let count = 0;
    await load({ plugins: [{ name: "x", setup: () => ({ dispose: () => void (count += 1) }) }] });
    await host.close();
    await host.close();
    expect(count).toBe(1);
  });
});

describe("createHarness", () => {
  let harness: Harness | undefined;

  async function open(options: Partial<HarnessOptions> = {}): Promise<Harness> {
    harness = await createHarness({ workspace: root, homeDir: base, lane: "sim", ...options });
    return harness;
  }

  afterEach(async () => {
    await harness?.close();
    harness = undefined;
  });

  test("runs prompts, keeps the session, and reports usage", async () => {
    const events: string[] = [];
    await open();
    const { text, stopReason, usage } = await harness!.run("hi", {
      onEvent: ({ type }) => events.push(type),
    });
    expect(text).toContain("Simulated reply");
    expect(stopReason).toBe("end_turn");
    expect(usage.requests).toBe(1);
    expect(events).toContain("turn_end");
    const { sessionId } = harness!;
    await harness!.close();
    await open({ sessionId });
    expect(harness!.sessionId).toBe(sessionId);
    await harness!.close();
    await expect(harness!.run("hi")).rejects.toThrow("closed");
  });

  test("streams events and returns the result", async () => {
    await open();
    const stream = harness!.stream("hi");
    const types: string[] = [];
    let step = await stream.next();
    for (; !step.done; step = await stream.next()) types.push(step.value.type);
    expect(types.at(-1)).toBe("turn_end");
    expect(step.value).toMatchObject({ stopReason: "end_turn" });
    for await (const _event of harness!.stream("again")) break;
    expect((await harness!.run("still works")).stopReason).toBe("end_turn");
  });

  test("runs plugin commands and lets plugins watch", async () => {
    const seen: string[] = [];
    const notices: string[] = [];
    const plugin = definePlugin({
      name: "x",
      setup: ({ log }) => {
        log("started");
        return {
          commands: [
            { name: "shout", description: "Shout", run: (text) => `Say ${text.toUpperCase()}` },
            { name: "note", description: "Note", run: () => ({ message: "only a note" }) },
          ],
          onEvent: ({ type }, { agentId }) => void seen.push(`${agentId} ${type}`),
        };
      },
    });
    await open({ plugins: [plugin], onNotice: (text) => notices.push(text) });
    expect((await harness!.run("/shout hi")).usage.requests).toBe(1);
    expect(seen).toContain("main turn_end");
    expect((await harness!.run("/note")).usage.requests).toBe(0);
    expect(notices.join("\n")).toContain("only a note");
    expect(notices.join("\n")).toContain("x: started");
  });

  test("does not start an aborted run, and refuses two runs at once", async () => {
    await open();
    expect((await harness!.run("hi", { signal: AbortSignal.abort() })).stopReason).toBe("aborted");
    const first = harness!.run("one");
    await expect(harness!.run("two")).rejects.toThrow("already running");
    await first;
  });

  test("can ignore the files on disk", async () => {
    write(".memoryharness/plugins/a.mjs", "throw new Error('loaded')");
    const notices: string[] = [];
    await open({ loadsFiles: false, onNotice: (text) => notices.push(text) });
    await harness!.run("hi");
    expect(notices.join()).not.toContain("loaded");
    expect(listSessions({ projectRoot: root, baseDir: path.join(base, ".memoryharness") })).toHaveLength(1);
    await harness!.close();
    await expect(open({ loadsFiles: false, lane: undefined })).rejects.toThrow("Set lane or model");
    harness = undefined;
  });
});
