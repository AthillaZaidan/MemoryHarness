import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CacheSimAdapter } from "../src/api-lane/adapters/cache-sim.js";
import { createWiredApiLane } from "../src/api-lane/factory.js";
import { CodingTools } from "../src/api-lane/tools.js";
import { loadConfig, WORKSPACE_CONFIG_NAME } from "../src/cli/config.js";
import { CliUsageError, parseCliArgs } from "../src/cli/index.js";
import { ReplSession } from "../src/cli/repl.js";
import { AllowAllPermissionPolicy, DenyAllPermissionPolicy } from "../src/core/permissions.js";
import { FileSessionStore } from "../src/core/session-store.js";
import type { AdapterRequest } from "../src/core/types.js";
import { AgentManager, type AgentHost, type AgentRuntime } from "../src/runtime/agents.js";
import { CODE_MAP_TOOL_NAME, createCodeMapTool } from "../src/runtime/code-map-tool.js";
import { HarnessRuntime } from "../src/runtime/harness-runtime.js";
import {
  DEFAULT_REPO_MAP_MAX_BYTES,
  DEFAULT_STARTING_MAP_MAX_BYTES,
  NAV_MEMORY_FILENAME,
  NavigationContext,
  NavMemoryStore,
} from "../src/runtime/navigation-context.js";
import { NoticeBoard } from "../src/runtime/notices.js";
import { SwarmManager } from "../src/runtime/swarm.js";

let base: string;
let root: string;
let homeDir: string;
let baseDir: string;

function put(relPath: string, content: string): string {
  const full = path.join(root, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
  return full;
}

function makeLargeTsFile(extraLines = 360): { content: string; lastFnLine: number } {
  const lines: string[] = [
    'import { something } from "./helper.js";',
    "",
    "export function alphaEntry(input: string): string {",
    "  return input.trim();",
    "}",
    "",
    "export class OrderService {",
    "  process(id: string): boolean {",
    "    return Boolean(id);",
    "  }",
    "}",
    "",
  ];
  for (let i = 0; i < extraLines; i += 1) {
    lines.push(`const filler_${i} = ${i};`);
  }
  const lastFnLine = lines.length + 1;
  lines.push("export function calculateDiscount(amount: number, pct: number): number {");
  lines.push("  return amount * (1 - pct);");
  lines.push("}");
  lines.push("");
  return { content: lines.join("\n"), lastFnLine };
}

function makeSmallTsFile(): string {
  return [
    "export function greet(name: string): string {",
    "  return `hello ${name}`;",
    "}",
    "",
    "export function farewell(name: string): string {",
    "  return `bye ${name}`;",
    "}",
    "",
    "export const VERSION = 1;",
    "",
  ].join("\n");
}

function createScriptedReplSession(options: {
  codeMap?: boolean;
  requests: AdapterRequest[];
  toolCallOnFirstTurn?: { id: string; name: string; args: Record<string, unknown> };
}) {
  return ReplSession.open({
    projectRoot: root,
    baseDir,
    homeDir,
    lane: "sim",
    permissionMode: "yolo",
    codeMap: options.codeMap,
    agentLanes: ["sim:cache-sim"],
    io: { write: () => undefined, ask: async () => "y" },
    createLane: (request) => {
      let step = 0;
      const adapter = new CacheSimAdapter({
        responder: () => {
          const current = step;
          step += 1;
          if (current === 0 && options.toolCallOnFirstTurn) {
            return {
              text: "",
              toolCalls: [options.toolCallOnFirstTurn],
              stopReason: "tool_use",
            };
          }
          return { text: "ok", stopReason: "end_turn" };
        },
      });
      const origSend = adapter.send.bind(adapter);
      adapter.send = async (req, signal) => {
        options.requests.push(req);
        return origSend(req, signal);
      };
      return createWiredApiLane({
        projectRoot: request.store.projectRoot,
        store: request.store,
        permissions: request.permissions,
        adapter,
        laneId: request.laneId,
        modelId: request.modelId,
        systemPrompt: request.systemPrompt,
        extensions: request.extensions,
        isToolEnabled: request.isToolEnabled,
        workspaceHooks: request.workspaceHooks,
        autoOutline: request.autoOutline,
        onFileModified: request.onFileModified,
        startBackground: request.startBackground,
        shellHandOff: request.shellHandOff,
        toolHooks: request.toolHooks,
        readableRoots: request.readableRoots,
      }).lane;
    },
  });
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "mh-fastnav-")));
  root = path.join(base, "repo");
  homeDir = path.join(base, "home");
  baseDir = path.join(homeDir, ".memoryharness");
  mkdirSync(root, { recursive: true });
  mkdirSync(baseDir, { recursive: true });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("Smart read_file auto-outline guard", () => {
  test("auto-outlines recognized source files over 350 lines with >= 3 symbols", async () => {
    const { content, lastFnLine } = makeLargeTsFile(360);
    put("src/orders.ts", content);
    const tools = new CodingTools({
      workspaceRoot: root,
      permissions: new AllowAllPermissionPolicy(),
      autoOutline: true,
    });

    const auto = await tools.execute({ id: "c1", name: "read_file", args: { path: "src/orders.ts" } });
    expect(auto.isError).toBe(false);
    expect(auto.rawText).toContain("[OUTLINE ONLY — implementation bodies omitted | src/orders.ts");
    expect(auto.rawText).toContain("L3-L5  function export function alphaEntry");
    expect(auto.rawText).toContain(`L${lastFnLine}-L${lastFnLine + 2}  function export function calculateDiscount`);
    expect(auto.rawText).toContain("Head (lines 1-30):");
    expect(auto.rawText).toContain("1: import { something }");
    expect(auto.rawText.length).toBeLessThan(content.length);
  });

  test("returns verbatim text for <= 350 line files, non-code files, line ranges, full:true, and autoOutline:false", async () => {
    const small = makeSmallTsFile();
    put("src/small.ts", small);

    const { content: large } = makeLargeTsFile(360);
    put("src/large.ts", large);

    const bigLog = Array.from({ length: 400 }, (_, i) => `INFO line ${i + 1}`).join("\n") + "\n";
    put("logs/app.log", bigLog);

    const bigJson = JSON.stringify(
      Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`key_${i}`, i])),
      null,
      2,
    );
    put("data/items.json", bigJson);

    const tools = new CodingTools({
      workspaceRoot: root,
      permissions: new AllowAllPermissionPolicy(),
      autoOutline: true,
    });

    const smallRead = await tools.execute({ id: "r1", name: "read_file", args: { path: "src/small.ts" } });
    expect(smallRead.rawText).toBe(small);

    const logRead = await tools.execute({ id: "r2", name: "read_file", args: { path: "logs/app.log" } });
    expect(logRead.rawText).toBe(bigLog);

    const jsonRead = await tools.execute({ id: "r3", name: "read_file", args: { path: "data/items.json" } });
    expect(jsonRead.rawText).toBe(bigJson);

    const rangeRead = await tools.execute({
      id: "r4",
      name: "read_file",
      args: { path: "src/large.ts", startLine: 3, endLine: 5 },
    });
    expect(rangeRead.rawText).toBe(
      "export function alphaEntry(input: string): string {\n  return input.trim();\n}",
    );

    const fullRead = await tools.execute({
      id: "r5",
      name: "read_file",
      args: { path: "src/large.ts", full: true },
    });
    expect(fullRead.rawText).toBe(large);

    const disabledTools = new CodingTools({
      workspaceRoot: root,
      permissions: new AllowAllPermissionPolicy(),
      autoOutline: false,
    });
    const disabledRead = await disabledTools.execute({
      id: "r6",
      name: "read_file",
      args: { path: "src/large.ts" },
    });
    expect(disabledRead.rawText).toBe(large);
  });

  test("supports explicit outline: true on small files and handles unsupported files clearly", async () => {
    put("src/small.ts", makeSmallTsFile());
    put("logs/raw.log", "line1\nline2\n");
    const tools = new CodingTools({
      workspaceRoot: root,
      permissions: new AllowAllPermissionPolicy(),
      autoOutline: false,
    });

    const outlined = await tools.execute({
      id: "o1",
      name: "read_file",
      args: { path: "src/small.ts", outline: true },
    });
    expect(outlined.isError).toBe(false);
    expect(outlined.rawText).toContain("[outline | src/small.ts");
    expect(outlined.rawText).toContain("L1-L3  function export function greet");
    expect(outlined.rawText).toContain("L5-L7  function export function farewell");

    const unsupported = await tools.execute({
      id: "o2",
      name: "read_file",
      args: { path: "logs/raw.log", outline: true },
    });
    expect(unsupported.isError).toBe(false);
    expect(unsupported.rawText).toContain("not supported");
    expect(unsupported.rawText).toContain("startLine");
  });
});

describe("Live edit invalidation and code_map tool", () => {
  test("edit_file triggers onFileModified so code_map immediately reflects shifted line numbers", async () => {
    put("src/math.ts", [
      "export function targetCalc(x: number): number {",
      "  return x + 1;",
      "}",
      "",
    ].join("\n"));

    const nav = new NavigationContext({ projectRoot: root, baseDir });
    await nav.prepare();

    const codeMapTool = createCodeMapTool({
      codeMap: nav.codeMap,
      permissions: new AllowAllPermissionPolicy(),
    });
    const before = await codeMapTool.execute(
      { query: "targetCalc" },
      { toolCallId: "q1" },
    );
    expect(before.rawText).toContain("L1-L3");

    const tools = new CodingTools({
      workspaceRoot: root,
      permissions: new AllowAllPermissionPolicy(),
      autoOutline: true,
      onFileModified: (relPath) => nav.onFileModified(relPath),
    });

    const editRes = await tools.execute({
      id: "e1",
      name: "edit_file",
      args: {
        path: "src/math.ts",
        oldString: "export function targetCalc",
        newString: "// line 1\n// line 2\n// line 3\n// line 4\nexport function targetCalc",
      },
    });
    expect(editRes.isError).toBe(false);
    expect(nav.editedFiles).toEqual(["src/math.ts"]);

    const after = await codeMapTool.execute(
      { query: "targetCalc" },
      { toolCallId: "q2" },
    );
    expect(after.rawText).toContain("L5-L7");
    nav.close();
  });

  test("code_map tool honors denied permissions", async () => {
    put("src/math.ts", "export function add(a: number, b: number) { return a + b; }\n");
    const nav = new NavigationContext({ projectRoot: root, baseDir });
    await nav.prepare();
    const tool = createCodeMapTool({
      codeMap: nav.codeMap,
      permissions: new DenyAllPermissionPolicy(),
    });
    const res = await tool.execute({ query: "add" }, { toolCallId: "q1" });
    expect(res.isError).toBe(true);
    expect(res.rawText).toContain("denied");
    nav.close();
  });
});

describe("NavigationContext, NavMemoryStore, and worker Starting Map", () => {
  test("freezes Turn-1 repo map across edits and stays within 2,800 bytes", async () => {
    put("src/billing.ts", "export function computeInvoice(total: number) { return total; }\n");
    const nav = new NavigationContext({ projectRoot: root, baseDir });
    const first = await nav.prepare();
    expect(first).toContain('<repo_map captured="session_start">');
    expect(first).toContain("src/billing.ts");
    expect(first).toContain("computeInvoice@L1-1");
    expect(Buffer.byteLength(first, "utf8")).toBeLessThanOrEqual(DEFAULT_REPO_MAP_MAX_BYTES);

    put("src/newly-added.ts", "export function brandNewSymbol() { return 42; }\n");
    await nav.onFileModified("src/newly-added.ts");

    const second = await nav.prepare();
    expect(second).toBe(first);
    expect(nav.frozenRepoMap).toBe(first);
    expect(nav.frozenRepoMap).not.toContain("newly-added.ts");
    nav.close();
  });

  test("empty workspace produces empty repo map and omits code_map tool", async () => {
    const nav = new NavigationContext({ projectRoot: root, baseDir });
    const map = await nav.prepare();
    expect(map).toBe("");
    expect(nav.hasFiles).toBe(false);

    const store = FileSessionStore.open({ projectRoot: root, baseDir, sessionId: "empty-test" });
    const runtime = new HarnessRuntime({
      store,
      permissions: new AllowAllPermissionPolicy(),
      navigation: nav,
    });
    await runtime.prepare();
    expect(runtime.tools.map((t) => t.definition.name)).not.toContain(CODE_MAP_TOOL_NAME);

    // Adding a source file mid-session must not flip frozen hasFiles or mutate the tool list
    put("src/created-later.ts", "export function addedAfterStart() { return 1; }\n");
    await nav.onFileModified("src/created-later.ts");
    expect(nav.hasFiles).toBe(false);
    expect(nav.frozenRepoMap).toBe("");
    expect(runtime.tools.map((t) => t.definition.name)).not.toContain(CODE_MAP_TOOL_NAME);

    runtime.close();
    await store.close();
    nav.close();
  });

  test("nav-memory.json persists with 0600 mode outside repo and auto-prunes deleted files", async () => {
    put("src/keep.ts", "export const KEEP = true;\n");
    put("src/gone.ts", "export const GONE = true;\n");

    let nowMs = Date.parse("2026-12-26T08:00:00Z");
    const clock = { now: () => nowMs };
    const nav = new NavigationContext({ projectRoot: root, baseDir, clock });
    await nav.prepare();
    nav.notePrompt("Update invoice rounding logic");
    await nav.onFileModified("src/keep.ts");
    await nav.onFileModified("src/gone.ts");
    nav.recordSessionClose();

    expect(existsSync(path.join(root, NAV_MEMORY_FILENAME))).toBe(false);
    expect(existsSync(nav.memory.filePath)).toBe(true);
    const mode = statSync(nav.memory.filePath).mode & 0o777;
    expect(mode).toBe(0o600);

    rmSync(path.join(root, "src/gone.ts"));
    const reloaded = new NavMemoryStore({ projectRoot: root, baseDir, clock });
    const entries = reloaded.load();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.summary).toBe("Update invoice rounding logic");
    expect(entries[0]!.files).toEqual(["src/keep.ts"]);

    rmSync(path.join(root, "src/keep.ts"));
    expect(reloaded.load()).toHaveLength(0);
    nav.close();
  });

  test("injects <starting_map> into fresh subagents and non-forked swarm workers without duplicating", async () => {
    put(
      "src/scheduler.ts",
      [
        "export function dispatchJobQueue(jobId: string): boolean {",
        "  return jobId.length > 0;",
        "}",
        "",
      ].join("\n"),
    );
    const nav = new NavigationContext({ projectRoot: root, baseDir });
    await nav.prepare();

    const starting = await nav.renderWorkerStartingMap("Fix dispatchJobQueue retry handling");
    expect(starting).toContain("<starting_map>");
    expect(starting).toContain("src/scheduler.ts");
    expect(starting).toContain("dispatchJobQueue@L1-3");
    expect(Buffer.byteLength(starting, "utf8")).toBeLessThanOrEqual(DEFAULT_STARTING_MAP_MAX_BYTES);

    const store = FileSessionStore.open({ projectRoot: root, baseDir, sessionId: "worker-map" });
    const seenAgentPrompts: string[] = [];
    const host: AgentHost<AgentRuntime> = {
      lanes: ["sim:cache-sim"],
      mainTarget: () => ({ lane: "sim:cache-sim", modelId: "cache-sim" }),
      resolveTarget: () => ({ lane: "sim:cache-sim", modelId: "cache-sim" }),
      createPolicy: () => new AllowAllPermissionPolicy(),
      createLane: () => ({
        id: "ag_lane",
        kind: "api",
        provider: "sim",
        modelId: "cache-sim",
        ttlMs: 300_000,
        contextBudgetTokens: 100_000,
        lastSeenSeq: 0,
        lastActiveAt: Date.now(),
        estimatedTokens: 0,
        warmth: () => "likely_warm",
        async *runTurn(input) {
          seenAgentPrompts.push(input.text);
          yield { type: "text", text: "done" };
          yield { type: "turn_end", stopReason: "end_turn", lastSeq: 0 };
        },
      }),
    };
    const agents = new AgentManager({
      store,
      host,
      baseDir,
      notices: new NoticeBoard(),
      definitions: [
        { name: "general", description: "General", isReadOnly: false, prompt: "", label: "general" },
      ],
      enrichWorkerPrompt: (prompt, description) =>
        nav.renderWorkerStartingMap([description, prompt].filter(Boolean).join("\n")),
      createRuntime: () => ({
        notices: new NoticeBoard(),
        settle: async () => undefined,
        close: () => undefined,
      }),
    });

    const view = await agents.start(
      { id: "main", depth: 0 },
      {
        description: "Fix job scheduler",
        prompt: "Inspect dispatchJobQueue and fix retries.",
      },
    );
    await agents.wait({ id: "main", depth: 0 }, [view.id]);
    expect(seenAgentPrompts[0]).toContain("<starting_map>");
    expect(seenAgentPrompts[0]).toContain("src/scheduler.ts");
    expect((seenAgentPrompts[0]!.match(/<starting_map>/g) ?? []).length).toBe(1);

    const swarmPrompts: string[] = [];
    const swarm = new SwarmManager({
      store,
      enrichWorkerPrompt: (brief, name) =>
        nav.renderWorkerStartingMap([name, brief].filter(Boolean).join("\n")),
      spawnWorker: async (launch) => {
        swarmPrompts.push(launch.prompt);
        return { finished: Promise.resolve(), abort: async () => undefined };
      },
    });
    swarm.activate({ title: "Nav Test" });
    await swarm.addWorker({
      actor: "coordinator",
      name: "sched-fix",
      brief: "Update dispatchJobQueue retry backoff.",
    });
    expect(swarmPrompts[0]).toContain("<starting_map>");
    expect(swarmPrompts[0]).toContain("src/scheduler.ts");

    await swarm.close();
    await agents.close();
    await store.close();
    nav.close();
  });
});

describe("CLI flags, config, and ReplSession integration", () => {
  test("parses --no-code-map, --code-map, rejects conflicts, and loads codeMap from config", () => {
    const off = parseCliArgs(["--no-code-map"]);
    expect(off.command === "repl" && off.codeMap).toBe(false);

    const on = parseCliArgs(["--code-map"]);
    expect(on.command === "repl" && on.codeMap).toBe(true);

    expect(() => parseCliArgs(["--code-map", "--no-code-map"])).toThrow(CliUsageError);

    put(WORKSPACE_CONFIG_NAME, JSON.stringify({ codeMap: false }));
    const loaded = loadConfig({ workspace: root, homeDir });
    expect(loaded.warnings).toEqual([]);
    expect(loaded.config.codeMap).toBe(false);
  });

  test("ReplSession injects frozen repo_map and code_map tool by default and disables all with codeMap: false", async () => {
    const { content } = makeLargeTsFile(360);
    put("src/orders.ts", content);

    const enabledRequests: AdapterRequest[] = [];
    const enabledSession = await createScriptedReplSession({
      requests: enabledRequests,
      toolCallOnFirstTurn: {
        id: "read_1",
        name: "read_file",
        args: { path: "src/orders.ts" },
      },
    });
    await enabledSession.handleLine("Inspect orders.ts");
    expect(enabledRequests.length).toBeGreaterThanOrEqual(2);
    const turn1Prompt = enabledRequests[0]!.systemPrompt;
    expect(turn1Prompt).toContain('<repo_map captured="session_start">');
    expect(turn1Prompt).toContain("src/orders.ts");
    expect(turn1Prompt).toContain("code_map");
    expect(enabledRequests[0]!.tools.map((t) => t.name)).toContain(CODE_MAP_TOOL_NAME);

    // Mutate workspace mid-session; Turn-1 system prompt prefix must stay byte-identical
    put("src/added-mid-session.ts", "export function addedLater() { return 1; }\n");
    await enabledSession.handleLine("Continue");
    expect(enabledRequests.at(-1)!.systemPrompt).toBe(turn1Prompt);
    expect(enabledRequests.at(-1)!.systemPrompt).not.toContain("added-mid-session.ts");

    // Verify auto-outline actually ran on the >350L .ts file inside ReplSession
    const toolResultMsg = JSON.stringify(enabledRequests[1]!.nodes);
    expect(toolResultMsg).toContain("OUTLINE ONLY");
    await enabledSession.close();

    const disabledRequests: AdapterRequest[] = [];
    const disabledSession = await createScriptedReplSession({
      codeMap: false,
      requests: disabledRequests,
      toolCallOnFirstTurn: {
        id: "read_2",
        name: "read_file",
        args: { path: "src/orders.ts" },
      },
    });
    await disabledSession.handleLine("Inspect orders.ts");
    expect(disabledRequests[0]!.systemPrompt).not.toContain("<repo_map");
    expect(disabledRequests[0]!.tools.map((t) => t.name)).not.toContain(CODE_MAP_TOOL_NAME);
    const rawToolResultMsg = JSON.stringify(disabledRequests[1]!.nodes);
    expect(rawToolResultMsg).not.toContain("OUTLINE ONLY");
    expect(rawToolResultMsg).toContain("filler_359");
    await disabledSession.close();
  });
});
