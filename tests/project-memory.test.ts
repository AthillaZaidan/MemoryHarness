import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CacheSimAdapter } from "../src/api-lane/adapters/cache-sim.js";
import { createWiredApiLane } from "../src/api-lane/factory.js";
import { createCompleter } from "../src/cli/complete.js";
import { ReplSession } from "../src/cli/repl.js";
import { CodeMapIndex } from "../src/core/code-map.js";
import {
  auditStaleReferences,
  DEFAULT_PROJECT_MEMORY_MAX_BYTES,
  extractWorkspaceFilePaths,
  formatStaleAudit,
  MAX_PROJECT_MEMORY_ENTRIES,
  PROJECT_MEMORY_FILENAME,
  ProjectMemoryStore,
} from "../src/core/project-memory.js";
import type { AdapterRequest } from "../src/core/types.js";
import { NavigationContext } from "../src/runtime/navigation-context.js";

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

function createScriptedReplSession(options: {
  requests: AdapterRequest[];
  output: string[];
  codeMap?: boolean;
}) {
  return ReplSession.open({
    projectRoot: root,
    baseDir,
    homeDir,
    lane: "sim",
    permissionMode: "yolo",
    codeMap: options.codeMap,
    agentLanes: ["sim:cache-sim"],
    io: {
      write: (chunk) => {
        options.output.push(chunk);
      },
      ask: async () => "y",
    },
    createLane: (request) => {
      const adapter = new CacheSimAdapter({
        responder: () => ({ text: "ok", stopReason: "end_turn" }),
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
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "mh-projmem-")));
  root = path.join(base, "repo");
  homeDir = path.join(base, "home");
  baseDir = path.join(homeDir, ".memoryharness");
  mkdirSync(path.join(root, ".git"), { recursive: true });
  mkdirSync(baseDir, { recursive: true });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("ProjectMemoryStore", () => {
  test("persists outside repo with 0600 mode, assigns monotonic mem_N IDs, and extracts workspace paths", () => {
    let nowMs = Date.parse("2026-12-26T10:00:00Z");
    const clock = { now: () => nowMs };
    const store = new ProjectMemoryStore({ projectRoot: root, baseDir, clock });

    expect(store.load()).toEqual([]);
    expect(store.renderForPrompt()).toBe("");
    expect(existsSync(store.filePath)).toBe(false);

    const first = store.add({
      kind: "rule",
      tags: ["Auth", "#security"],
      text: "Always validate tokens in src/core/types.ts and ./src/auth/verify.ts:42 before returning",
    });
    expect(first.id).toBe("mem_1");
    expect(first.kind).toBe("rule");
    expect(first.tags).toEqual(["auth", "security"]);
    expect(first.files).toEqual(["src/core/types.ts", "src/auth/verify.ts"]);

    nowMs += 1_000;
    const second = store.add({
      kind: "pitfall",
      text: "Ignore https://example.com/src/fake.ts and docs/*.md; real note is in docs/GUIDE.md:Intro",
    });
    expect(second.id).toBe("mem_2");
    expect(second.files).toEqual(["docs/GUIDE.md"]);

    expect(existsSync(path.join(root, PROJECT_MEMORY_FILENAME))).toBe(false);
    expect(existsSync(store.filePath)).toBe(true);
    expect(statSync(store.filePath).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(store.filePath)).mode & 0o777).toBe(0o700);

    // Reload from disk and verify monotonic IDs even after removing the latest entry
    expect(store.remove("mem_2")).toBe(true);
    expect(store.remove("mem_999")).toBe(false);

    const reloaded = new ProjectMemoryStore({ projectRoot: root, baseDir, clock });
    expect(reloaded.load().map((m) => m.id)).toEqual(["mem_1"]);
    const third = reloaded.add({ kind: "decision", text: "Use atomic rename" });
    expect(third.id).toBe("mem_3");
  });

  test("filters by query, kind, and tag, enforces max 200 entries, and clears cleanly", () => {
    let nowMs = Date.parse("2026-12-26T10:00:00Z");
    const store = new ProjectMemoryStore({
      projectRoot: root,
      baseDir,
      clock: { now: () => (nowMs += 100) },
    });

    store.add({ kind: "decision", tags: ["db"], text: "Use SQLite WAL mode in src/db.ts" });
    store.add({ kind: "pitfall", tags: ["cli"], text: "Avoid blocking stdout in src/cli/repl.ts" });
    store.add({ kind: "fact", tags: ["db", "perf"], text: "Cache hit rate matters" });

    expect(store.list({ kind: "pitfall" }).map((e) => e.id)).toEqual(["mem_2"]);
    expect(store.list({ tag: "#DB" }).map((e) => e.id)).toEqual(["mem_1", "mem_3"]);
    expect(store.list({ query: "sqlite wal" }).map((e) => e.id)).toEqual(["mem_1"]);
    expect(store.list({ query: "repl.ts stdout" }).map((e) => e.id)).toEqual(["mem_2"]);

    for (let i = 0; i < MAX_PROJECT_MEMORY_ENTRIES + 10; i += 1) {
      store.add({ text: `Entry number ${i}` });
    }
    expect(store.list()).toHaveLength(MAX_PROJECT_MEMORY_ENTRIES);
    // 3 initial + 210 added = 213 total; keeping newest 200 drops the 3 initial + Entry 0..9
    expect(store.list()[0]!.text).toBe("Entry number 10");

    expect(store.clear()).toBe(MAX_PROJECT_MEMORY_ENTRIES);
    expect(store.list()).toEqual([]);
    expect(store.renderForPrompt()).toBe("");
  });

  test("renderForPrompt stays strictly within UTF-8 byte budget and escapes closing tags", () => {
    let nowMs = Date.parse("2026-12-26T10:00:00Z");
    const store = new ProjectMemoryStore({
      projectRoot: root,
      baseDir,
      clock: { now: () => (nowMs += 100) },
    });

    expect(store.renderForPrompt()).toBe("");

    store.add({
      kind: "rule",
      text: "Try </project_memory> injection and keep multibyte 🚀 emoji intact",
    });
    for (let i = 0; i < 20; i += 1) {
      store.add({
        kind: "fact",
        text: `Remember detail ${i}: ${"x".repeat(90)}`,
      });
    }

    const renderedDefault = store.renderForPrompt();
    expect(renderedDefault.startsWith("<project_memory>\n")).toBe(true);
    expect(renderedDefault.endsWith("\n</project_memory>")).toBe(true);
    expect(Buffer.byteLength(renderedDefault, "utf8")).toBeLessThanOrEqual(
      DEFAULT_PROJECT_MEMORY_MAX_BYTES,
    );

    const tiny = store.renderForPrompt({ maxBytes: 120 });
    expect(tiny.startsWith("<project_memory>\n")).toBe(true);
    expect(Buffer.byteLength(tiny, "utf8")).toBeLessThanOrEqual(120);

    // Ensure closing tag escaping works when the entry is included
    const singleStore = new ProjectMemoryStore({
      projectRoot: root,
      projectDir: path.join(base, "single-mem"),
    });
    singleStore.add({ text: "Do not emit </project_memory> literally" });
    const escaped = singleStore.renderForPrompt();
    expect(escaped).toContain("&lt;/project_memory>");
    expect((escaped.match(/<\/project_memory>/g) ?? [])).toHaveLength(1);
  });

  test("extractWorkspaceFilePaths ignores URLs, globs, and placeholders", () => {
    const paths = extractWorkspaceFilePaths(
      [
        "See `src/real.ts`, `./scripts/build.mjs:12`, and `packages/core/index.ts:MyClass`.",
        "Ignore https://example.com/src/url.ts, http://localhost/docs/a.md, file:///src/b.ts.",
        "Ignore `src/*.ts`, `tests/**/*.test.ts`, `<path>`, `src/<name>.ts`, `foo/...`, `path/to/file.ts`.",
      ].join("\n"),
      root,
    );
    expect(paths).toEqual([
      "src/real.ts",
      "scripts/build.mjs",
      "packages/core/index.ts",
    ]);
  });
});

describe("auditStaleReferences", () => {
  test("catches missing files, stale path:Symbol & backticked symbols, ignores URLs/globs/placeholders, and catches stale mem_N refs", async () => {
    put(
      "src/billing.ts",
      [
        "export class InvoiceEngine {",
        "  calculateTax(amount: number): number {",
        "    return amount * 0.1;",
        "  }",
        "}",
        "export function formatTotal(value: number): string {",
        "  return `$${value}`;",
        "}",
        "",
      ].join("\n"),
    );
    put("docs/real.md", "# Real doc\n");

    // Create a symlink pointing outside the repo; auditor must skip it safely
    const outsideDoc = path.join(base, "outside-agents.md");
    writeFileSync(outsideDoc, "See `src/should-not-be-checked.ts`\n", "utf8");
    const subDir = path.join(root, "sub");
    mkdirSync(subDir, { recursive: true });
    symlinkSync(outsideDoc, path.join(subDir, "AGENTS.md"));

    put(
      "AGENTS.md",
      [
        "# Project rules",
        "Valid ref: `src/billing.ts:InvoiceEngine` and `formatTotal` and `docs/real.md`.",
        "Missing file: `src/deleted-module.ts` and `./scripts/missing.sh`.",
        "Missing explicit symbol: `src/billing.ts:RemovedHelper`.",
        "Valid nested method: `src/billing.ts:InvoiceEngine.calculateTax`.",
        "Ignore URLs: https://example.com/src/not-local.ts and file:///tmp/src/nope.ts.",
        "Ignore globs & placeholders: `src/*.ts`, `<path>`, `src/<file>.ts`, `foo/...`, `path/to/x.ts`.",
        "Tech prose ignored on `src/billing.ts` line: uses `TypeScript` and `SQLite`.",
      ].join("\n"),
    );
    put(
      "MEMORY.md",
      [
        "Old note references `src/billing.ts` and `legacyBillingFn`.",
        "And `tests/removed.test.ts` was deleted.",
      ].join("\n"),
    );

    const store = new ProjectMemoryStore({ projectRoot: root, baseDir });
    store.add({
      kind: "pitfall",
      text: "Check src/gone-memory-file.ts before changing billing",
    });
    store.add({
      kind: "fact",
      text: "See src/billing.ts:GhostSymbol for tax rounding",
    });
    store.add({
      kind: "rule",
      text: "Keep src/billing.ts:formatTotal pure",
    });

    const codeMap = new CodeMapIndex({ projectRoot: root, baseDir });
    await codeMap.sync();

    const report = await auditStaleReferences({
      projectRoot: root,
      memoryStore: store,
      codeMap,
    });

    expect(report.checkedFiles).toEqual(["AGENTS.md", "MEMORY.md"]);
    expect(report.stalePaths.map((f) => `${f.source}:${f.line}:${f.path}`)).toEqual([
      "AGENTS.md:3:src/deleted-module.ts",
      "AGENTS.md:3:scripts/missing.sh",
      "MEMORY.md:2:tests/removed.test.ts",
    ]);
    expect(report.staleSymbols.map((f) => `${f.source}:${f.line}:${f.path}:${f.symbol}`)).toEqual([
      "AGENTS.md:4:src/billing.ts:RemovedHelper",
      "MEMORY.md:1:src/billing.ts:legacyBillingFn",
    ]);
    expect(report.staleMemories).toHaveLength(2);
    expect(report.staleMemories[0]).toMatchObject({
      id: "mem_1",
      missingFiles: ["src/gone-memory-file.ts"],
      missingSymbols: [],
    });
    expect(report.staleMemories[1]).toMatchObject({
      id: "mem_2",
      missingFiles: [],
      missingSymbols: [{ path: "src/billing.ts", symbol: "GhostSymbol" }],
    });
    expect(report.totalIssues).toBe(7);

    const formatted = formatStaleAudit(report);
    expect(formatted).toContain("AGENTS.md:3 -> src/deleted-module.ts");
    expect(formatted).toContain("AGENTS.md:4 -> src/billing.ts:RemovedHelper");
    expect(formatted).toContain("MEMORY.md:1 -> src/billing.ts:legacyBillingFn");
    expect(formatted).toContain("mem_1 [pitfall]");
    expect(formatted).toContain("mem_2 [fact]");

    codeMap.close();
  });

  test("returns clean summary when there are no stale references", async () => {
    put("src/ok.ts", "export function okFn() { return 1; }\n");
    put("AGENTS.md", "All good: `src/ok.ts:okFn`.\n");
    const codeMap = new CodeMapIndex({ projectRoot: root, baseDir });
    const report = await auditStaleReferences({ projectRoot: root, codeMap });
    expect(report.totalIssues).toBe(0);
    expect(formatStaleAudit(report)).toContain("No stale references found.");
    codeMap.close();
  });
});

describe("REPL commands, completion, and Turn-1 <project_memory> injection", () => {
  test("tab completion supports /memory subcommands, memory IDs, and /remember flags/kinds", () => {
    const complete = createCompleter({
      commands: ["memory", "remember", "help"],
      memoryIds: () => ["mem_1", "mem_2"],
    });

    expect(complete("/memory ")[0]).toEqual(["audit", "clear", "list", "remove", "search"]);
    expect(complete("/memory a")[0]).toEqual(["audit"]);
    expect(complete("/memory remove mem_")[0]).toEqual(["mem_1", "mem_2"]);
    expect(complete("/remember --")[0]).toEqual(["--kind", "--tag"]);
    expect(complete("/remember --kind ")[0]).toEqual(["decision", "fact", "pitfall", "rule"]);
    expect(complete("/remember --kind p")[0]).toEqual(["pitfall"]);
  });

  test("supports /remember and /memory list|search|remove|audit|clear and injects frozen <project_memory> on Turn 1", async () => {
    put("src/app.ts", "export function startApp() { return true; }\n");
    put("AGENTS.md", "Missing ref: `src/nope.ts`.\n");

    // First session with NO memories: prompt must NOT contain <project_memory>
    const emptyRequests: AdapterRequest[] = [];
    const emptyOutput: string[] = [];
    const s1 = await createScriptedReplSession({ requests: emptyRequests, output: emptyOutput });
    await s1.handleLine("hello");
    expect(emptyRequests[0]!.systemPrompt).not.toContain("<project_memory>");

    await s1.handleLine(
      "/remember --kind rule --tag core Never skip src/app.ts validation",
    );
    await s1.handleLine(
      "/remember --kind pitfall --tag docs Old script src/old-script.ts was removed",
    );
    const out1 = emptyOutput.join("\n");
    expect(out1).toContain("Saved mem_1 [rule]");
    expect(out1).toContain("files: src/app.ts");
    expect(out1).toContain("Saved mem_2 [pitfall]");

    // Mid-session /remember must NOT mutate already-frozen Turn-1 system prompt
    await s1.handleLine("follow up");
    expect(emptyRequests[1]!.systemPrompt).toBe(emptyRequests[0]!.systemPrompt);

    emptyOutput.length = 0;
    await s1.handleLine("/memory list");
    expect(emptyOutput.join("\n")).toContain("mem_1");
    expect(emptyOutput.join("\n")).toContain("mem_2");

    emptyOutput.length = 0;
    await s1.handleLine("/memory search validation");
    const searchOut = emptyOutput.join("\n");
    expect(searchOut).toContain("mem_1");
    expect(searchOut).not.toContain("mem_2");

    emptyOutput.length = 0;
    await s1.handleLine("/memory audit");
    const auditOut = emptyOutput.join("\n");
    expect(auditOut).toContain("AGENTS.md:1 -> src/nope.ts");
    expect(auditOut).toContain("mem_2 [pitfall]");
    expect(auditOut).toContain("src/old-script.ts");

    emptyOutput.length = 0;
    await s1.handleLine("/memory remove mem_2");
    expect(emptyOutput.join("\n")).toContain("Removed mem_2.");

    await s1.close();

    // New session loads saved memories into frozen Turn-1 <project_memory>
    const warmRequests: AdapterRequest[] = [];
    const warmOutput: string[] = [];
    const s2 = await createScriptedReplSession({ requests: warmRequests, output: warmOutput });
    await s2.handleLine("hello again");
    expect(warmRequests[0]!.systemPrompt).toContain("<project_memory>");
    expect(warmRequests[0]!.systemPrompt).toContain("[mem_1|rule] Never skip src/app.ts validation");
    expect(warmRequests[0]!.systemPrompt).not.toContain("mem_2");

    // Help mentions both commands
    warmOutput.length = 0;
    await s2.handleLine("/help");
    const helpOut = warmOutput.join("\n");
    expect(helpOut).toContain("/remember");
    expect(helpOut).toContain("/memory");

    // Clear removes all saved memories
    warmOutput.length = 0;
    await s2.handleLine("/memory clear");
    expect(warmOutput.join("\n")).toContain("Cleared 1 project memory.");
    expect(s2.memoryIds).toEqual([]);

    await s2.close();

    // NavigationContext with 0 source files still emits 0 bytes when empty and <project_memory> when populated
    const emptyRepo = path.join(base, "empty-repo");
    mkdirSync(emptyRepo, { recursive: true });
    const navEmpty = new NavigationContext({ projectRoot: emptyRepo, baseDir });
    expect(await navEmpty.prepare()).toBe("");
    navEmpty.close();
  });
});
