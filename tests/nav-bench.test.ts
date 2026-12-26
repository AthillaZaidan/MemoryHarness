import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { applyReferenceSolution, type NavBenchTaskId } from "../src/eval/nav-bench-fixture.js";
import {
  DEFAULT_NAV_BENCH_ARMS,
  NAV_BENCH_ARMS,
  NAV_BENCH_TASK_IDS,
  buildArmInvocation,
  formatNavBenchJson,
  formatNavBenchLiveMarkdown,
  formatNavBenchOfflineMarkdown,
  parseNavBenchCliArgs,
  parseNavBenchEventStream,
  runNavBenchCli,
  runNavBenchLive,
  runNavBenchOffline,
  type NavBenchCommandRequest,
  type NavBenchCommandResult,
} from "../src/eval/nav-bench.js";

function ndjson(events: readonly object[]): string {
  return `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
}

describe("nav-bench offline benchmark", () => {
  test("passes all offline gates on fresh sandbox repo (sqlite-fts5)", async () => {
    const report = await runNavBenchOffline();

    expect(report.kind).toBe("offline");
    expect(report.passed).toBe(true);
    expect(report.repo.sourceFileCount).toBeGreaterThanOrEqual(30);
    expect(report.repo.largeFiles.length).toBe(3);

    // Sync speed
    expect(report.coldSyncMs).toBeGreaterThanOrEqual(0);
    expect(report.warmSyncMs).toBeLessThan(150);

    // Outline accuracy: 100% of indexed targets have exact startLine & endLine
    expect(report.outlineAccuracy.indexedTargets).toBeGreaterThanOrEqual(9);
    expect(report.outlineAccuracy.exactTargets).toBe(report.outlineAccuracy.indexedTargets);
    expect(report.outlineAccuracy.exactPct).toBe(100);
    for (const target of report.outlineAccuracy.targets) {
      if (target.indexed) {
        expect(target.exact).toBe(true);
        expect(target.actualLine).toBe(target.expectedLine);
        expect(target.actualEndLine).toBe(target.expectedEndLine);
      }
    }

    // Starting Map file recall: 100% across all 4 tasks
    expect(report.scopedMapFileRecall.recallPct).toBe(100);
    expect(report.scopedMapFileRecall.recalledTargetFiles).toBe(
      report.scopedMapFileRecall.totalTargetFiles,
    );
    for (const task of report.scopedMapFileRecall.tasks) {
      expect(task.missingFiles).toEqual([]);
      expect(task.recall).toBe(100);
    }

    // Auto-outline byte savings: >= 50% reduction on large files even with target slices
    expect(report.autoOutlineByteSavings.rawBytes).toBeGreaterThan(50_000);
    expect(report.autoOutlineByteSavings.savingsPct).toBeGreaterThanOrEqual(50);
    for (const f of report.autoOutlineByteSavings.files) {
      expect(f.shouldAutoOutline).toBe(true);
      expect(f.outlineBytes).toBeLessThan(f.rawBytes);
    }

    // Gates all passed
    expect(report.gates.length).toBe(4);
    for (const gate of report.gates) {
      expect(gate.passed).toBe(true);
    }

    // Formatters emit valid Markdown & JSON
    const md = formatNavBenchOfflineMarkdown(report);
    expect(md).toContain("# Navigation Benchmark (Offline)");
    expect(md).toContain("PASS");
    expect(md).toContain("warm_sync_ms");
    expect(md).toContain("outline_exact_accuracy");
    expect(md).toContain("scoped_map_file_recall");
    expect(md).toContain("auto_outline_byte_savings");

    const parsedJson = JSON.parse(formatNavBenchJson(report));
    expect(parsedJson.passed).toBe(true);
    expect(parsedJson.scopedMapFileRecall.recallPct).toBe(100);
  });

  test("has zero non-node runtime dependencies", () => {
    const src = readFileSync(path.join(import.meta.dir, "..", "src/eval/nav-bench.ts"), "utf8");
    const imports = [...src.matchAll(/^import\s+[\s\S]*?\s+from\s+["']([^"']+)["'];/gm)].map(
      (m) => m[1]!,
    );
    expect(imports.length).toBeGreaterThan(0);
    for (const spec of imports) {
      expect(spec.startsWith("node:") || spec.startsWith(".")).toBe(true);
    }
  });
});

describe("nav-bench invocations and event parsing", () => {
  test("buildArmInvocation produces accurate CLI flags for each arm", () => {
    const agy = buildArmInvocation("agy-raw", {
      prompt: "fix bug",
      repoDir: "/tmp/repo",
      model: "gemini-4-neon-high",
      timeoutMs: 90_000,
    });
    expect(agy.binary).toBe("agy");
    expect(agy.args).toContain("-p");
    expect(agy.args).toContain("stream-json");
    expect(agy.args).toContain("--dangerously-skip-permissions");
    expect(agy.args).not.toContain("--yolo");
    expect(agy.args).toContain("--model");
    expect(agy.args).toContain("gemini-4-neon-high");
    expect(agy.args).toContain("--print-timeout");
    expect(agy.args).toContain("90s");

    const baseline = buildArmInvocation("mh-baseline", {
      prompt: "fix bug",
      repoDir: "/tmp/repo",
      lane: "agy-cli",
      mhBin: ["bun", "/repo/src/cli/index.ts"],
    });
    expect(baseline.binary).toBe("bun");
    expect(baseline.args).toContain("--no-code-map");
    expect(baseline.args).toContain("--json");
    expect(baseline.args).toContain("--permission");
    expect(baseline.args).toContain("yolo");
    expect(baseline.args).toContain("agy-cli");

    const fastNav = buildArmInvocation("mh-fast-nav", {
      prompt: "fix bug",
      repoDir: "/tmp/repo",
      lane: "agy-cli",
      model: "gemini-4-neon-high",
      mhBin: ["bun", "/repo/src/cli/index.ts"],
    });
    expect(fastNav.args).not.toContain("--no-code-map");
    expect(fastNav.args).toContain("--json");
    expect(fastNav.args).toContain("--model");
    expect(fastNav.args).toContain("gemini-4-neon-high");

    const claudeRaw = buildArmInvocation("claude-raw", {
      prompt: "fix bug",
      repoDir: "/tmp/repo",
    });
    expect(claudeRaw.binary).toBe("claude");
    expect(claudeRaw.args).toContain("--dangerously-skip-permissions");
    expect(claudeRaw.args).toContain("--verbose");
  });

  test("parseNavBenchEventStream parses agy-raw stream-json and deduplicates ACTIVE/DONE steps", () => {
    const rawReadOutput = "x".repeat(4000);
    const events = [
      {
        event: "step_update",
        step_update: {
          step_index: 1,
          step_type: "tool",
          state: "ACTIVE",
          tool_info: { name: "grep_search", parameters: { query: "applyCreditNote" } },
        },
      },
      {
        event: "step_update",
        step_update: {
          step_index: 1,
          step_type: "tool",
          state: "DONE",
          tool_info: { name: "grep_search", parameters: { query: "applyCreditNote" }, output: "hit" },
          usage: { input_tokens: 1000, cache_read_tokens: 200, output_tokens: 50 },
        },
      },
      {
        event: "step_update",
        step_update: {
          step_index: 2,
          step_type: "tool",
          state: "ACTIVE",
          tool_info: { name: "view_file", parameters: { path: "src/billing/invoice-engine.ts" } },
        },
      },
      {
        event: "step_update",
        step_update: {
          step_index: 2,
          step_type: "tool",
          state: "DONE",
          tool_info: {
            name: "view_file",
            parameters: { path: "src/billing/invoice-engine.ts" },
            output: rawReadOutput,
          },
          usage: { input_tokens: 2500, cache_read_tokens: 1000, output_tokens: 80 },
        },
      },
      {
        event: "step_update",
        step_update: {
          step_index: 3,
          step_type: "tool",
          state: "ERROR",
          tool_info: {
            name: "replace_file_content",
            parameters: { path: "src/billing/invoice-engine.ts" },
            error: { message: "target not found" },
          },
        },
      },
      {
        event: "step_update",
        step_update: {
          step_index: 4,
          step_type: "tool",
          state: "DONE",
          tool_info: {
            name: "replace_file_content",
            parameters: { path: "src/billing/invoice-engine.ts" },
            output: "ok",
          },
        },
      },
      {
        event: "step_update",
        step_update: {
          step_index: 5,
          step_type: "tool",
          state: "DONE",
          tool_info: { name: "view_file", parameters: { path: "other.ts" }, output: "abc" },
        },
      },
      {
        event: "result",
        result: { status: "SUCCESS", response: "done" },
      },
    ];

    const parsed = parseNavBenchEventStream("agy-raw", ndjson(events), {
      durationMs: 1200,
      eventTimestampsMs: [100, 200, 300, 450, 700, 900, 1050, 1200],
    });

    expect(parsed.error).toBeUndefined();
    expect(parsed.metrics.searchCalls).toBe(1);
    expect(parsed.metrics.readCalls).toBe(2);
    expect(parsed.metrics.readsBeforeFirstEdit).toBe(1);
    expect(parsed.metrics.editCalls).toBe(2);
    expect(parsed.metrics.failedEdits).toBe(1);
    expect(parsed.metrics.readBytes).toBe(4003);
    expect(parsed.metrics.timeToFirstEditMs).toBe(700);
    expect(parsed.metrics.inputTokens).toBe(3500);
    expect(parsed.metrics.cacheReadTokens).toBe(1200);
    expect(parsed.metrics.outputTokens).toBe(130);
    expect(parsed.metrics.totalDurationMs).toBe(1200);
  });

  test("parseNavBenchEventStream handles MCP-wrapped tools and auto-outline hits in mh NDJSON", () => {
    const events = [
      { v: 1, type: "session", sessionId: "s1", projectRoot: "/tmp/r", laneId: "l1", modelId: "m1" },
      {
        v: 1,
        type: "tool_call",
        toolCall: { id: "t1", name: "mcp_memoryharness_code_map", args: { query: "applyCreditNote" } },
      },
      {
        v: 1,
        type: "tool_result",
        toolResult: { toolUseId: "t1", content: "invoice-engine.ts L495-L546", isError: false },
      },
      {
        v: 1,
        type: "tool_call",
        toolCall: {
          id: "t2",
          name: "call_mcp_tool",
          args: { ServerName: "memoryharness", ToolName: "read_file", Arguments: { path: "a.ts" } },
        },
      },
      {
        v: 1,
        type: "tool_result",
        toolResult: {
          toolUseId: "t2",
          content: "[OUTLINE ONLY — implementation bodies omitted | a.ts (600 lines)]\n...",
          isError: false,
        },
      },
      {
        v: 1,
        type: "tool_call",
        toolCall: { id: "t3", name: "edit_file", args: { path: "a.ts" } },
      },
      {
        v: 1,
        type: "tool_result",
        toolResult: { toolUseId: "t3", content: "updated", isError: false },
      },
      {
        v: 1,
        type: "usage",
        usage: { inputUncached: 300, cacheWrite: 100, cacheRead: 600, outputTokens: 90 },
        costUsd: 0.012,
      },
      {
        v: 1,
        type: "result",
        ok: true,
        exitCode: 0,
        stopReason: "end_turn",
        usage: { requests: 1, inputTokens: 1000, cacheReadTokens: 600, outputTokens: 90, costUsd: 0.012 },
      },
    ];

    const parsed = parseNavBenchEventStream("mh-fast-nav", ndjson(events), {
      durationMs: 500,
      eventTimestampsMs: [0, 50, 80, 120, 150, 260, 300, 420, 500],
    });

    expect(parsed.metrics.codeMapCalls).toBe(1);
    expect(parsed.metrics.readCalls).toBe(1);
    expect(parsed.metrics.autoOutlineHits).toBe(1);
    expect(parsed.metrics.editCalls).toBe(1);
    expect(parsed.metrics.failedEdits).toBe(0);
    expect(parsed.metrics.readsBeforeFirstEdit).toBe(1);
    expect(parsed.metrics.timeToFirstEditMs).toBe(260);
    expect(parsed.metrics.inputTokens).toBe(1000);
    expect(parsed.metrics.cacheWriteTokens).toBe(100);
    expect(parsed.metrics.cacheReadTokens).toBe(600);
    expect(parsed.metrics.outputTokens).toBe(90);
    expect(parsed.metrics.costUsd).toBe(0.012);
  });

  test("parseNavBenchEventStream parses claude-raw stream-json and avoids double-counting message usage", () => {
    const events = [
      {
        type: "assistant",
        message: {
          id: "msg_1",
          usage: { input_tokens: 100, cache_creation_input_tokens: 400, cache_read_input_tokens: 500, output_tokens: 20 },
          content: [{ type: "tool_use", id: "tu_1", name: "Read", input: { file_path: "a.ts" } }],
        },
      },
      {
        type: "assistant",
        message: {
          id: "msg_1",
          usage: { input_tokens: 100, cache_creation_input_tokens: 400, cache_read_input_tokens: 500, output_tokens: 45 },
          content: [{ type: "tool_use", id: "tu_1", name: "Read", input: { file_path: "a.ts" } }],
        },
      },
      {
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "tu_1", content: "hello world", is_error: false }],
        },
      },
      {
        type: "assistant",
        message: {
          id: "msg_2",
          usage: { input_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 900, output_tokens: 30 },
          content: [{ type: "tool_use", id: "tu_2", name: "Edit", input: { file_path: "a.ts" } }],
        },
      },
      {
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "tu_2", content: "ok", is_error: false }],
        },
      },
      {
        type: "result",
        total_cost_usd: 0.025,
        is_error: false,
      },
    ];

    const parsed = parseNavBenchEventStream("claude-raw", ndjson(events), {
      durationMs: 800,
      eventTimestampsMs: [100, 110, 200, 400, 500, 800],
    });

    expect(parsed.metrics.readCalls).toBe(1);
    expect(parsed.metrics.readBytes).toBe(11);
    expect(parsed.metrics.editCalls).toBe(1);
    expect(parsed.metrics.readsBeforeFirstEdit).toBe(1);
    expect(parsed.metrics.timeToFirstEditMs).toBe(400);
    expect(parsed.metrics.inputTokens).toBe(1950);
    expect(parsed.metrics.cacheWriteTokens).toBe(400);
    expect(parsed.metrics.cacheReadTokens).toBe(1400);
    expect(parsed.metrics.outputTokens).toBe(75);
    expect(parsed.metrics.costUsd).toBe(0.025);
  });
});

describe("nav-bench mock-live runner", () => {
  test("executes all 3 arms with ground-truth verifyTask, computes deltas, and handles errors/timeouts", async () => {
    const seenInvocations: NavBenchCommandRequest[] = [];
    const mockRunner = async (req: NavBenchCommandRequest): Promise<NavBenchCommandResult> => {
      seenInvocations.push(req);

      if (req.taskId === "T1-deep-bug") {
        // All 3 arms solve T1 with reference patch, with different nav efficiency
        applyReferenceSolution(req.cwd, req.taskId);
        if (req.arm === "agy-raw") {
          return {
            exitCode: 0,
            signal: null,
            stderr: "",
            timedOut: false,
            durationMs: 4_000,
            eventTimestampsMs: [200, 400, 600, 800, 2_500, 3_500],
            stdout: ndjson([
              { event: "step_update", step_update: { step_index: 1, step_type: "tool", state: "DONE", tool_info: { name: "view_file", output: "a".repeat(20_000) } } },
              { event: "step_update", step_update: { step_index: 2, step_type: "tool", state: "DONE", tool_info: { name: "view_file", output: "b".repeat(15_000) } } },
              { event: "step_update", step_update: { step_index: 3, step_type: "tool", state: "DONE", tool_info: { name: "view_file", output: "c".repeat(10_000) } } },
              { event: "step_update", step_update: { step_index: 4, step_type: "tool", state: "DONE", tool_info: { name: "grep_search", output: "hit" } } },
              { event: "step_update", step_update: { step_index: 5, step_type: "tool", state: "ERROR", tool_info: { name: "replace_file_content", error: { message: "mismatch" } } } },
              { event: "step_update", step_update: { step_index: 6, step_type: "tool", state: "DONE", tool_info: { name: "replace_file_content", output: "ok" } } },
            ]),
          };
        }
        if (req.arm === "mh-baseline") {
          return {
            exitCode: 0,
            signal: null,
            stderr: "",
            timedOut: false,
            durationMs: 3_000,
            eventTimestampsMs: [200, 300, 500, 600, 1_800, 1_900, 3_000],
            stdout: ndjson([
              { v: 1, type: "tool_call", toolCall: { id: "b1", name: "read_file", args: {} } },
              { v: 1, type: "tool_result", toolResult: { toolUseId: "b1", content: "x".repeat(22_000), isError: false } },
              { v: 1, type: "tool_call", toolCall: { id: "b2", name: "read_file", args: {} } },
              { v: 1, type: "tool_result", toolResult: { toolUseId: "b2", content: "y".repeat(8_000), isError: false } },
              { v: 1, type: "tool_call", toolCall: { id: "b3", name: "edit_file", args: {} } },
              { v: 1, type: "tool_result", toolResult: { toolUseId: "b3", content: "ok", isError: false } },
              { v: 1, type: "result", ok: true, exitCode: 0, usage: { inputTokens: 12000, cacheReadTokens: 4000, outputTokens: 300, costUsd: 0.05 } },
            ]),
          };
        }
        // mh-fast-nav
        return {
          exitCode: 0,
          signal: null,
          stderr: "",
          timedOut: false,
          durationMs: 1_500,
          eventTimestampsMs: [100, 150, 250, 300, 700, 750, 1_500],
          stdout: ndjson([
            { v: 1, type: "tool_call", toolCall: { id: "f1", name: "code_map", args: { query: "applyCreditNote" } } },
            { v: 1, type: "tool_result", toolResult: { toolUseId: "f1", content: "L495-L546", isError: false } },
            { v: 1, type: "tool_call", toolCall: { id: "f2", name: "read_file", args: { startLine: 495, endLine: 546 } } },
            { v: 1, type: "tool_result", toolResult: { toolUseId: "f2", content: "[OUTLINE ONLY — implementation bodies omitted | f.ts]\n" + "z".repeat(2_000), isError: false } },
            { v: 1, type: "tool_call", toolCall: { id: "f3", name: "edit_file", args: {} } },
            { v: 1, type: "tool_result", toolResult: { toolUseId: "f3", content: "ok", isError: false } },
            { v: 1, type: "result", ok: true, exitCode: 0, usage: { inputTokens: 4000, cacheReadTokens: 2000, outputTokens: 200, costUsd: 0.02 } },
          ]),
        };
      }

      // T3-cross-module: simulate agy-raw timing out without modifying files, mh arms passing
      if (req.arm === "agy-raw") {
        return {
          exitCode: null,
          signal: "SIGTERM",
          stderr: "timeout",
          timedOut: true,
          durationMs: 5_000,
          stdout: ndjson([
            { event: "step_update", step_update: { step_index: 1, step_type: "tool", state: "DONE", tool_info: { name: "view_file", output: "w".repeat(15_000) } } },
          ]),
        };
      }
      applyReferenceSolution(req.cwd, req.taskId);
      return {
        exitCode: 0,
        signal: null,
        stderr: "",
        timedOut: false,
        durationMs: req.arm === "mh-fast-nav" ? 1_000 : 2_000,
        eventTimestampsMs: req.arm === "mh-fast-nav" ? [100, 150, 400, 450] : [150, 250, 900, 950],
        stdout: ndjson([
          { v: 1, type: "tool_call", toolCall: { id: "r1", name: "read_file", args: {} } },
          { v: 1, type: "tool_result", toolResult: { toolUseId: "r1", content: "k".repeat(req.arm === "mh-fast-nav" ? 2_000 : 10_000), isError: false } },
          { v: 1, type: "tool_call", toolCall: { id: "e1", name: "edit_file", args: {} } },
          { v: 1, type: "tool_result", toolResult: { toolUseId: "e1", content: "ok", isError: false } },
        ]),
      };
    };

    const tasks: NavBenchTaskId[] = ["T1-deep-bug", "T3-cross-module"];
    const report = await runNavBenchLive({
      arms: DEFAULT_NAV_BENCH_ARMS,
      tasks,
      runCommand: mockRunner,
      timeoutMs: 5_000,
    });

    expect(seenInvocations.length).toBe(6);
    expect(report.aborted).toBe(false);
    expect(report.runs.length).toBe(6);

    // Every isolated run used a distinct temp repo dir
    expect(new Set(seenInvocations.map((i) => i.cwd)).size).toBe(6);

    // Summaries
    const byArm = new Map(report.summaries.map((s) => [s.arm, s]));
    const agy = byArm.get("agy-raw")!;
    const base = byArm.get("mh-baseline")!;
    const fast = byArm.get("mh-fast-nav")!;

    expect(agy.passedTasks).toBe(1);
    expect(agy.accuracyRate).toBe(50);
    expect(agy.totalFailedEdits).toBe(1);
    expect(agy.avgReadCalls).toBe(2);
    expect(agy.avgReadsBeforeFirstEdit).toBe(2);
    expect(agy.avgSearchCalls).toBe(0.5);
    expect(agy.avgReadBytes).toBe(30_000);
    expect(agy.totalCostUsd).toBe(0);

    expect(base.passedTasks).toBe(2);
    expect(base.accuracyRate).toBe(100);
    expect(base.avgReadCalls).toBe(1.5);
    expect(base.avgCodeMapCalls).toBe(0);
    expect(base.totalFailedEdits).toBe(0);
    expect(base.avgReadBytes).toBe(20_000);

    expect(fast.passedTasks).toBe(2);
    expect(fast.accuracyRate).toBe(100);
    expect(fast.avgReadCalls).toBe(1);
    expect(fast.avgReadsBeforeFirstEdit).toBe(1);
    expect(fast.avgCodeMapCalls).toBe(0.5);
    expect(fast.avgAutoOutlineHits).toBe(0.5);
    expect(fast.avgDurationMs).toBe(1_250);
    expect(fast.avgTimeToFirstEditMs).toBe(550);
    expect(fast.totalCostUsd).toBe(0.02);

    // Modified file tracking verified against real git status
    const t1Fast = report.runs.find((r) => r.taskId === "T1-deep-bug" && r.arm === "mh-fast-nav")!;
    expect(t1Fast.passed).toBe(true);
    expect(t1Fast.modifiedFiles).toEqual(["src/billing/invoice-engine.ts"]);
    expect(t1Fast.missingTargetFiles).toEqual([]);
    expect(t1Fast.extraModifiedFiles).toEqual([]);

    const t3Agy = report.runs.find((r) => r.taskId === "T3-cross-module" && r.arm === "agy-raw")!;
    expect(t3Agy.passed).toBe(false);
    expect(t3Agy.timedOut).toBe(true);
    expect(t3Agy.error).toContain("Timed out");

    // Deltas
    const vsAgy = report.deltas.find((d) => d.baseline === "agy-raw")!;
    const vsBase = report.deltas.find((d) => d.baseline === "mh-baseline")!;
    expect(vsAgy.accuracyDiff).toBe(50);
    expect(vsAgy.readCallReductionPct).toBe(50);
    expect(vsAgy.latencySpeedupPct).toBe(72.2);
    expect(vsBase.accuracyDiff).toBe(0);
    expect(vsBase.readCallReductionPct).toBe(33.3);
    expect(vsBase.latencySpeedupPct).toBe(50);

    // Markdown & JSON output
    const md = formatNavBenchLiveMarkdown(report);
    expect(md).toContain("# Navigation Benchmark (Live Head-to-Head)");
    expect(md).toContain("mh-fast-nav vs agy-raw");
    expect(md).toContain("mh-fast-nav vs mh-baseline");
    expect(md).toContain("## Errors");
    expect(JSON.parse(formatNavBenchJson(report)).deltas.length).toBe(2);
  }, 30_000);
});

describe("nav-bench CLI parsing", () => {
  test("parses flags accurately and rejects invalid values", () => {
    expect(parseNavBenchCliArgs([])).toEqual({ live: false, json: false, help: false });
    expect(
      parseNavBenchCliArgs([
        "--live",
        "--arms",
        "agy-raw,mh-fast-nav",
        "--tasks=T1-deep-bug,T4-scoped-subagent",
        "--lane",
        "agy-cli",
        "--model",
        "gemini-4-neon-high",
        "--timeout-ms",
        "120000",
        "--json",
      ]),
    ).toEqual({
      live: true,
      json: true,
      help: false,
      arms: ["agy-raw", "mh-fast-nav"],
      tasks: ["T1-deep-bug", "T4-scoped-subagent"],
      lane: "agy-cli",
      model: "gemini-4-neon-high",
      timeoutMs: 120_000,
    });

    expect(() => parseNavBenchCliArgs(["--arms", "bogus"])).toThrow();
    expect(() => parseNavBenchCliArgs(["--tasks", "T9"])).toThrow();
    expect(() => parseNavBenchCliArgs(["--timeout-ms", "0"])).toThrow();
    expect(() => parseNavBenchCliArgs(["--unknown"])).toThrow();
    expect(NAV_BENCH_ARMS.length).toBe(6);
    expect(NAV_BENCH_TASK_IDS.length).toBe(4);
  });

  test("runNavBenchCli supports --help, offline --json, and invalid exit code 2", async () => {
    let out = "";
    let err = "";
    const helpCode = await runNavBenchCli(["--help"], {
      stdout: (t) => (out += t),
      stderr: (t) => (err += t),
    });
    expect(helpCode).toBe(0);
    expect(out).toContain("Usage:");
    expect(err).toBe("");

    out = "";
    const badCode = await runNavBenchCli(["--arms", "nope"], {
      stdout: (t) => (out += t),
      stderr: (t) => (err += t),
    });
    expect(badCode).toBe(2);
    expect(err).toContain("nope");

    out = "";
    err = "";
    const offlineCode = await runNavBenchCli(["--json"], {
      stdout: (t) => (out += t),
      stderr: (t) => (err += t),
    });
    expect(offlineCode).toBe(0);
    const report = JSON.parse(out);
    expect(report.kind).toBe("offline");
    expect(report.passed).toBe(true);
  });
});
