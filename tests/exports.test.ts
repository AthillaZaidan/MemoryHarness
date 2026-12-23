import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as harness from "../src/index.js";
import type { Lane, SessionRecord } from "../src/index.js";

test("exports every public class and function", () => {
  const functions = [
    "AgyCliLane",
    "AllowAllPermissionPolicy",
    "AnthropicAdapter",
    "ApiLane",
    "CacheSimAdapter",
    "CapsuleCompiler",
    "ClaudeCliLane",
    "DenyAllPermissionPolicy",
    "FileArtifactStore",
    "FileSessionStore",
    "GeminiAdapter",
    "InteractivePermissionPolicy",
    "LaneManager",
    "OpenAICompatAdapter",
    "TelemetryTracker",
    "WorkspaceSnapshotService",
    "createHarness",
    "createWiredApiLane",
    "definePlugin",
    "defineTool",
    "executeUnfold",
    "findLatestSession",
    "formatEvalReportMarkdown",
    "getSessionServices",
    "killAllChildProcesses",
    "listSessions",
    "listTrackedPids",
    "loadConfig",
    "loadInstructions",
    "loadPricingTable",
    "registerChildProcess",
    "repairCorruptLog",
    "runDoctor",
    "runEvalSuite",
    "summarizeBranchDeterministic",
    "summarizeEpochDeterministic",
    "terminateAllChildProcesses",
    "totalInputTokens",
    "unregisterChildProcess",
  ] as const;
  for (const name of functions) expect(harness[name]).toBeFunction();
  expect(Object.entries(harness).filter(([, value]) => value === undefined)).toEqual([]);
  expect(harness.SCHEMA_VERSION).toBe(1);
  expect(harness.EVAL_ARMS).toEqual(["A", "B1", "B2", "B3"]);
  expect(harness.DEFAULT_OUTPUT_LIMITS).toBeObject();
  expect(harness.SCENARIO_IDS).toHaveLength(6);
});

test("runs a turn using only the public entrypoint", async () => {
  const baseDir = mkdtempSync(path.join(tmpdir(), "mh-exports-"));
  const { lane, store } = harness.createWiredApiLane({
    projectRoot: baseDir,
    baseDir: path.join(baseDir, "home"),
    adapter: new harness.CacheSimAdapter(),
    permissions: new harness.DenyAllPermissionPolicy(),
  });
  try {
    const asLane: Lane = lane;
    const events: string[] = [];
    for await (const event of asLane.runTurn({ text: "hi" })) events.push(event.type);
    expect(events).toEqual(["usage", "text", "turn_end"]);
    const records: readonly SessionRecord[] = store.getRecords();
    expect(records[0]!.kind).toBe("session_init");
  } finally {
    await store.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});
