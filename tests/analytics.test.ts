import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { collectAnalytics } from "../src/core/analytics.js";
import { FileSessionStore, resolveSessionDir } from "../src/core/session-store.js";
import { SCHEMA_VERSION, type PricingTable, type SessionRecordInput } from "../src/core/types.js";
import { createCompleter } from "../src/cli/complete.js";
import { CliUsageError, parseCliArgs, runCli } from "../src/cli/index.js";
import { ReplSession } from "../src/cli/repl.js";
import { renderAnalytics } from "../src/cli/ui/analytics-view.js";
import { detectTermCaps } from "../src/cli/ui/caps.js";
import { stripAnsi } from "../src/cli/ui/width.js";
import { CacheSimAdapter } from "../src/api-lane/adapters/cache-sim.js";
import { createWiredApiLane } from "../src/api-lane/factory.js";

const TEST_PRICING: PricingTable = {
  updatedAt: "2026-12-26",
  currency: "USD",
  models: {
    "claude-sonnet-5-6": {
      provider: "anthropic",
      modelId: "claude-sonnet-5-6",
      inputPerMTok: 2.0,
      outputPerMTok: 10.0,
      cacheWrite5mPerMTok: 2.5,
      cacheReadPerMTok: 0.1,
      verifiedAt: "2026-12-26",
    },
    "gpt-5-6": {
      provider: "openai",
      modelId: "gpt-5-6",
      inputPerMTok: 4.0,
      outputPerMTok: 12.0,
      cacheWrite5mPerMTok: 4.0,
      cacheReadPerMTok: 1.0,
      verifiedAt: "2026-12-26",
    },
    "inverted-model": {
      provider: "custom",
      modelId: "inverted-model",
      inputPerMTok: 1.0,
      outputPerMTok: 2.0,
      cacheWrite5mPerMTok: 1.0,
      cacheReadPerMTok: 1.5,
      verifiedAt: "2026-12-26",
    },
  },
};

const NOW_ISO = "2026-12-26T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const fixedClock = (iso: string) => ({ now: () => Date.parse(iso) });

function writeSession(
  projectRoot: string,
  baseDir: string,
  sessionId: string,
  entries: readonly { ts: string; record: SessionRecordInput }[],
): string {
  const store = FileSessionStore.open({
    projectRoot,
    baseDir,
    sessionId,
    isGitRepo: false,
    fsync: false,
    clock: fixedClock(entries[0]?.ts ?? NOW_ISO),
  });
  let currentTs = entries[0]?.ts ?? NOW_ISO;
  const origClock = (store as unknown as { clock: { now: () => number } }).clock;
  origClock.now = () => Date.parse(currentTs);
  for (const entry of entries) {
    currentTs = entry.ts;
    store.append(entry.record);
  }
  const dir = store.sessionDir;
  void store.close();
  return dir;
}

function captureStreams() {
  const out = { output: "", error: "" };
  const make = (key: "output" | "error") => {
    const stream = new PassThrough();
    stream.on("data", (chunk) => {
      out[key] += String(chunk);
    });
    return stream;
  };
  return {
    text: out,
    streams: { input: new PassThrough(), output: make("output"), error: make("error") },
  };
}

let tempDir: string;
let baseDir: string;
let projA: string;
let projB: string;

beforeEach(() => {
  tempDir = mkdtempSync(path.join(tmpdir(), "mh-analytics-"));
  baseDir = path.join(tempDir, "state");
  projA = path.join(tempDir, "proj-a");
  projB = path.join(tempDir, "proj-b");
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("collectAnalytics", () => {
  test("returns empty report cleanly when project directory does not exist", () => {
    const report = collectAnalytics({
      projectRoot: projA,
      baseDir,
      pricingTable: TEST_PRICING,
      clock: fixedClock(NOW_ISO),
    });
    expect(report.scope).toBe("project");
    expect(report.totals).toEqual({
      projectsCount: 0,
      sessionsCount: 0,
      turnsCount: 0,
      requestsCount: 0,
      totalCostUsd: 0,
      totalInputTokens: 0,
      totalInputUncached: 0,
      totalCacheReadTokens: 0,
      totalCacheWriteTokens: 0,
      totalOutputTokens: 0,
      overallCacheHitRate: 0,
      totalAvoidableMissTokens: 0,
    });
    expect(report.savings.estimatedCacheSavingsUsd).toBe(0);
    expect(report.savings.offloading.spilledCount).toBe(0);
    expect(report.savings.branches.total).toBe(0);
    expect(report.byModel).toEqual([]);
    expect(report.topTools).toEqual([]);
    expect(report.byDay).toEqual([]);
  });

  test("aggregates sessions, exact cache savings, offloading savings, branch exits, models, and tools", () => {
    writeSession(projA, baseDir, "s1", [
      {
        ts: "2026-12-25T10:00:00.000Z",
        record: {
          kind: "lane_create",
          laneId: "api:sonnet",
          laneKind: "api",
          provider: "anthropic",
          modelId: "claude-sonnet-5-6",
          effort: "high",
          systemPrompt: "sys",
          toolsJson: "[]",
          ttlMs: 300_000,
          contextBudgetTokens: 100_000,
        },
      },
      {
        ts: "2026-12-25T10:00:01.000Z",
        record: { kind: "turn_event", laneId: "api:sonnet", turnId: "t1", type: "user", text: "hi" },
      },
      {
        ts: "2026-12-25T10:00:02.000Z",
        record: {
          kind: "turn_event",
          laneId: "api:sonnet",
          turnId: "t1",
          type: "tool_call",
          toolName: "read_file",
          toolCallId: "tc1",
        },
      },
      {
        ts: "2026-12-25T10:00:03.000Z",
        record: {
          kind: "turn_event",
          laneId: "api:sonnet",
          turnId: "t1",
          type: "tool_result",
          toolCallId: "tc1",
          isError: false,
        },
      },
      {
        ts: "2026-12-25T10:00:04.000Z",
        record: {
          kind: "turn_event",
          laneId: "api:sonnet",
          turnId: "t1",
          type: "tool_call",
          toolName: "run_shell",
          toolCallId: "tc2",
        },
      },
      {
        ts: "2026-12-25T10:00:05.000Z",
        record: {
          kind: "turn_event",
          laneId: "api:sonnet",
          turnId: "t1",
          type: "tool_result",
          toolCallId: "tc2",
          isError: true,
        },
      },
      {
        ts: "2026-12-25T10:00:06.000Z",
        record: {
          kind: "artifact_register",
          ref: "out_1",
          artifactKind: "output",
          view: "text",
          relPath: "artifacts/out_1.txt",
          sha256: "abc",
          bytes: 1000,
          lines: 50,
          previewSent: "hello", // 5 bytes -> 995 saved
        },
      },
      {
        ts: "2026-12-25T10:00:07.000Z",
        record: {
          kind: "artifact_register",
          ref: "br_1",
          artifactKind: "branch",
          view: "text",
          relPath: "artifacts/br_1.txt",
          sha256: "def",
          bytes: 5000,
          lines: 100,
        },
      },
      {
        ts: "2026-12-25T10:00:08.000Z",
        record: {
          kind: "artifact_register",
          ref: "out_small",
          artifactKind: "output",
          view: "text",
          relPath: "artifacts/out_small.txt",
          sha256: "ghi",
          bytes: 4,
          lines: 1,
          previewSent: "hello", // preview >= bytes -> ignored
        },
      },
      {
        ts: "2026-12-25T10:00:09.000Z",
        record: {
          kind: "usage_record",
          laneId: "api:sonnet",
          requestId: "r1",
          provider: "anthropic",
          modelId: "claude-sonnet-5-6",
          inputUncached: 100_000,
          cacheWrite: 50_000,
          cacheRead: 500_000,
          outputTokens: 10_000,
          ttftMs: 100,
          costUsd: 0.475,
          avoidableMissTokens: 12_000,
        },
      },
      {
        ts: "2026-12-25T10:00:10.000Z",
        record: {
          kind: "branch_close",
          branchId: "b1",
          laneId: "api:sonnet",
          exit: "fold",
          exitSnapshotId: "snap_1",
          renderedRef: "br_1",
          rendererVersion: 1,
          summary: "done",
          trunkResultNodeId: "n_1",
        },
      },
    ]);

    writeSession(projA, baseDir, "s2", [
      {
        ts: "2026-12-26T09:00:00.000Z",
        record: { kind: "turn_event", laneId: "api:oai", turnId: "t1", type: "user", text: "second" },
      },
      {
        ts: "2026-12-26T09:00:01.000Z",
        record: {
          kind: "usage_record",
          laneId: "api:oai",
          requestId: "r2",
          provider: "openai",
          modelId: "gpt-5-6",
          inputUncached: 20_000,
          cacheWrite: 0,
          cacheRead: 200_000,
          outputTokens: 5_000,
          ttftMs: 50,
          costUsd: 0.34,
          avoidableMissTokens: 0,
        },
      },
      {
        ts: "2026-12-26T09:00:02.000Z",
        record: {
          kind: "usage_record",
          laneId: "api:oai",
          requestId: "r3",
          provider: "openai",
          modelId: "gpt-5-6",
          inputUncached: 10_000,
          cacheWrite: 0,
          cacheRead: 100_000,
          outputTokens: 2_000,
          ttftMs: 50,
          costUsd: 0.164,
          avoidableMissTokens: 0,
        },
      },
      {
        ts: "2026-12-26T09:00:03.000Z",
        record: {
          kind: "usage_record",
          laneId: "api:x",
          requestId: "r4",
          provider: "custom",
          modelId: "unknown-model",
          inputUncached: 10_000,
          cacheWrite: 0,
          cacheRead: 10_000,
          outputTokens: 1_000,
          ttftMs: 10,
          costUsd: 0.05,
          avoidableMissTokens: 0,
        },
      },
      {
        ts: "2026-12-26T09:00:04.000Z",
        record: {
          kind: "usage_record",
          laneId: "api:inv",
          requestId: "r5",
          provider: "custom",
          modelId: "inverted-model",
          inputUncached: 0,
          cacheWrite: 0,
          cacheRead: 100_000,
          outputTokens: 0,
          ttftMs: 10,
          costUsd: 0.15,
          avoidableMissTokens: 0,
        },
      },
      {
        ts: "2026-12-26T09:00:05.000Z",
        record: {
          kind: "branch_close",
          branchId: "b2",
          laneId: "api:oai",
          exit: "inline",
          exitSnapshotId: "snap_2",
          renderedRef: "br_2",
          rendererVersion: 1,
          summary: "inlined",
          trunkResultNodeId: "n_2",
        },
      },
      {
        ts: "2026-12-26T09:00:06.000Z",
        record: {
          kind: "branch_close",
          branchId: "b3",
          laneId: "api:oai",
          exit: "discard",
          exitSnapshotId: "snap_3",
          renderedRef: "br_3",
          rendererVersion: 1,
          summary: "dropped",
          trunkResultNodeId: "n_3",
        },
      },
      {
        ts: "2026-12-26T09:00:07.000Z",
        record: {
          kind: "branch_close",
          branchId: "b4",
          laneId: "api:oai",
          exit: "auto_folded",
          exitSnapshotId: "snap_4",
          renderedRef: "br_4",
          rendererVersion: 1,
          summary: "auto",
          trunkResultNodeId: "n_4",
        },
      },
      {
        ts: "2026-12-26T09:00:08.000Z",
        record: {
          kind: "turn_event",
          laneId: "api:oai",
          turnId: "t1",
          type: "tool_call",
          toolName: "read_file",
          toolCallId: "tc3",
        },
      },
    ]);

    // Subagent session (.ag_1) must be excluded.
    writeSession(projA, baseDir, "s1.ag_1", [
      {
        ts: "2026-12-26T10:00:00.000Z",
        record: {
          kind: "usage_record",
          laneId: "sub",
          requestId: "r_sub",
          provider: "anthropic",
          modelId: "claude-sonnet-5-6",
          inputUncached: 999_999,
          cacheWrite: 0,
          cacheRead: 0,
          outputTokens: 999,
          ttftMs: 1,
          costUsd: 99,
          avoidableMissTokens: 0,
        },
      },
    ]);

    const report = collectAnalytics({
      projectRoot: projA,
      baseDir,
      pricingTable: TEST_PRICING,
      clock: fixedClock(NOW_ISO),
    });

    expect(report.totals.projectsCount).toBe(1);
    expect(report.totals.sessionsCount).toBe(2);
    expect(report.totals.turnsCount).toBe(2);
    expect(report.totals.requestsCount).toBe(5);
    expect(report.totals.totalCostUsd).toBeCloseTo(0.475 + 0.34 + 0.164 + 0.05 + 0.15, 6);
    expect(report.totals.totalInputUncached).toBe(140_000);
    expect(report.totals.totalCacheWriteTokens).toBe(50_000);
    expect(report.totals.totalCacheReadTokens).toBe(910_000);
    expect(report.totals.totalInputTokens).toBe(1_100_000);
    expect(report.totals.totalOutputTokens).toBe(18_000);
    expect(report.totals.overallCacheHitRate).toBeCloseTo(910_000 / 1_100_000, 6);
    expect(report.totals.totalAvoidableMissTokens).toBe(12_000);

    // Cache savings: sonnet = 0.5 * (2.0 - 0.1) = 0.95; gpt = 0.3 * (4.0 - 1.0) = 0.90; inverted = 0; unknown = skipped
    expect(report.savings.estimatedCacheSavingsUsd).toBeCloseTo(1.85, 6);
    expect(report.savings.unpricedRequests).toBe(1);

    expect(report.savings.offloading).toEqual({
      spilledCount: 1,
      rawBytesTotal: 1000,
      previewBytesTotal: 5,
      bytesSaved: 995,
      estimatedTokensSaved: 249,
    });

    expect(report.savings.branches).toEqual({
      total: 4,
      fold: 1,
      inline: 1,
      discard: 1,
      autoFolded: 1,
    });

    // Sorted by requests desc
    expect(report.byModel.map((m) => [m.provider, m.modelId, m.requests])).toEqual([
      ["openai", "gpt-5-6", 2],
      ["anthropic", "claude-sonnet-5-6", 1],
      ["custom", "inverted-model", 1],
      ["custom", "unknown-model", 1],
    ]);

    expect(report.topTools).toEqual([
      { name: "read_file", calls: 2, errors: 0 },
      { name: "run_shell", calls: 1, errors: 1 },
    ]);

    expect(report.byDay).toHaveLength(2);
    expect(report.byDay[0]).toEqual({ date: "2026-12-25", sessions: 1, requests: 1, costUsd: 0.475 });
    expect(report.byDay[1]?.date).toBe("2026-12-26");
    expect(report.byDay[1]?.sessions).toBe(1);
    expect(report.byDay[1]?.requests).toBe(4);
    expect(report.byDay[1]?.costUsd).toBeCloseTo(0.704, 6);
  });

  test("aggregates across all projects when allProjects is true and applies --days filter", () => {
    writeSession(projA, baseDir, "recent-a", [
      {
        ts: "2026-12-25T12:00:00.000Z",
        record: {
          kind: "usage_record",
          laneId: "l",
          requestId: "r1",
          provider: "anthropic",
          modelId: "claude-sonnet-5-6",
          inputUncached: 1_000,
          cacheWrite: 0,
          cacheRead: 0,
          outputTokens: 100,
          ttftMs: 1,
          costUsd: 0.1,
          avoidableMissTokens: 0,
        },
      },
    ]);
    writeSession(projB, baseDir, "recent-b", [
      {
        ts: "2026-12-24T12:00:00.000Z",
        record: {
          kind: "usage_record",
          laneId: "l",
          requestId: "r2",
          provider: "openai",
          modelId: "gpt-5-6",
          inputUncached: 2_000,
          cacheWrite: 0,
          cacheRead: 0,
          outputTokens: 200,
          ttftMs: 1,
          costUsd: 0.2,
          avoidableMissTokens: 0,
        },
      },
    ]);
    writeSession(projB, baseDir, "old-b", [
      {
        ts: "2026-11-01T12:00:00.000Z",
        record: {
          kind: "usage_record",
          laneId: "l",
          requestId: "r3",
          provider: "openai",
          modelId: "gpt-5-6",
          inputUncached: 9_000,
          cacheWrite: 0,
          cacheRead: 0,
          outputTokens: 900,
          ttftMs: 1,
          costUsd: 9.0,
          avoidableMissTokens: 0,
        },
      },
    ]);

    const all = collectAnalytics({
      projectRoot: projA,
      baseDir,
      allProjects: true,
      pricingTable: TEST_PRICING,
      clock: fixedClock(NOW_ISO),
    });
    expect(all.scope).toBe("all");
    expect(all.totals.projectsCount).toBe(2);
    expect(all.totals.sessionsCount).toBe(3);
    expect(all.totals.totalCostUsd).toBeCloseTo(9.3, 6);

    const last7 = collectAnalytics({
      projectRoot: projA,
      baseDir,
      allProjects: true,
      days: 7,
      pricingTable: TEST_PRICING,
      clock: fixedClock(NOW_ISO),
    });
    expect(last7.days).toBe(7);
    expect(last7.totals.projectsCount).toBe(2);
    expect(last7.totals.sessionsCount).toBe(2);
    expect(last7.totals.totalCostUsd).toBeCloseTo(0.3, 6);
  });

  test("caps topTools at 12 and byDay at last 14 active UTC dates", () => {
    const entries: { ts: string; record: SessionRecordInput }[] = [];
    for (let i = 0; i < 15; i += 1) {
      const toolName = `tool_${String(i).padStart(2, "0")}`;
      const calls = 15 - i;
      for (let c = 0; c < calls; c += 1) {
        entries.push({
          ts: NOW_ISO,
          record: {
            kind: "turn_event",
            laneId: "l",
            turnId: "t1",
            type: "tool_call",
            toolName,
            toolCallId: `${toolName}_${c}`,
          },
        });
      }
    }
    for (let d = 1; d <= 18; d += 1) {
      const date = `2026-12-${String(d).padStart(2, "0")}T12:00:00.000Z`;
      entries.push({
        ts: date,
        record: {
          kind: "usage_record",
          laneId: "l",
          requestId: `rd_${d}`,
          provider: "anthropic",
          modelId: "claude-sonnet-5-6",
          inputUncached: 100,
          cacheWrite: 0,
          cacheRead: 0,
          outputTokens: 10,
          ttftMs: 1,
          costUsd: d * 0.01,
          avoidableMissTokens: 0,
        },
      });
    }
    writeSession(projA, baseDir, "big", entries);

    const report = collectAnalytics({
      projectRoot: projA,
      baseDir,
      pricingTable: TEST_PRICING,
      clock: fixedClock(NOW_ISO),
    });

    expect(report.topTools).toHaveLength(12);
    expect(report.topTools[0]).toEqual({ name: "tool_00", calls: 15, errors: 0 });
    expect(report.topTools[11]).toEqual({ name: "tool_11", calls: 4, errors: 0 });

    expect(report.byDay).toHaveLength(14);
    expect(report.byDay[0]?.date).toBe("2026-12-05");
    expect(report.byDay[13]?.date).toBe("2026-12-18");
  });

  test("gracefully skips corrupt, empty, and unreadable sessions and bad lines", () => {
    const badDir = resolveSessionDir(projA, "corrupt", baseDir);
    mkdirSync(badDir, { recursive: true });
    writeFileSync(path.join(badDir, "session.jsonl"), "{not valid json\n");

    const emptyDir = resolveSessionDir(projA, "empty", baseDir);
    mkdirSync(emptyDir, { recursive: true });
    writeFileSync(path.join(emptyDir, "session.jsonl"), "");

    const missingDir = resolveSessionDir(projA, "missing-log", baseDir);
    mkdirSync(missingDir, { recursive: true });

    const mixedDir = resolveSessionDir(projA, "mixed", baseDir);
    mkdirSync(mixedDir, { recursive: true });
    const goodLine = JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      seq: 1,
      ts: NOW_ISO,
      kind: "usage_record",
      laneId: "l",
      requestId: "r1",
      provider: "anthropic",
      modelId: "claude-sonnet-5-6",
      inputUncached: 1_000,
      cacheWrite: 0,
      cacheRead: 2_000,
      outputTokens: 100,
      ttftMs: 1,
      costUsd: 0.02,
      avoidableMissTokens: 0,
    });
    writeFileSync(path.join(mixedDir, "session.jsonl"), `bad line\n${goodLine}\n{"schemaVersion":999}\n`);

    const report = collectAnalytics({
      projectRoot: projA,
      baseDir,
      pricingTable: TEST_PRICING,
      clock: fixedClock(NOW_ISO),
    });
    expect(report.totals.sessionsCount).toBe(1);
    expect(report.totals.requestsCount).toBe(1);
    expect(report.totals.totalCacheReadTokens).toBe(2_000);
  });
});

describe("renderAnalytics", () => {
  test("renders rich Unicode/ANSI view and plain ASCII fallback without ANSI", () => {
    writeSession(projA, baseDir, "s1", [
      {
        ts: NOW_ISO,
        record: { kind: "turn_event", laneId: "l", turnId: "t1", type: "user", text: "go" },
      },
      {
        ts: NOW_ISO,
        record: {
          kind: "turn_event",
          laneId: "l",
          turnId: "t1",
          type: "tool_call",
          toolName: "read_file",
          toolCallId: "tc1",
        },
      },
      {
        ts: NOW_ISO,
        record: {
          kind: "artifact_register",
          ref: "out_1",
          artifactKind: "output",
          view: "text",
          relPath: "artifacts/out_1.txt",
          sha256: "a",
          bytes: 4096,
          lines: 100,
          previewSent: "preview",
        },
      },
      {
        ts: NOW_ISO,
        record: {
          kind: "usage_record",
          laneId: "l",
          requestId: "r1",
          provider: "anthropic",
          modelId: "claude-sonnet-5-6",
          inputUncached: 1_000,
          cacheWrite: 0,
          cacheRead: 9_000,
          outputTokens: 500,
          ttftMs: 10,
          costUsd: 0.008,
          avoidableMissTokens: 100,
        },
      },
      {
        ts: NOW_ISO,
        record: {
          kind: "branch_close",
          branchId: "b1",
          laneId: "l",
          exit: "fold",
          exitSnapshotId: "s",
          renderedRef: "br_1",
          rendererVersion: 1,
          summary: "done",
          trunkResultNodeId: "n_1",
        },
      },
    ]);

    const report = collectAnalytics({
      projectRoot: projA,
      baseDir,
      pricingTable: TEST_PRICING,
      clock: fixedClock(NOW_ISO),
    });

    const richCaps = detectTermCaps({
      stream: { isTTY: true, columns: 100, rows: 40 },
      env: { LANG: "en_US.UTF-8", TERM: "xterm-256color" },
    });
    const richText = renderAnalytics(report, richCaps);
    expect(richText).toContain("\x1b[");
    expect(richText).toContain("━");
    expect(stripAnsi(richText)).toContain("Overview");
    expect(stripAnsi(richText)).toContain("Savings (estimated)");
    expect(stripAnsi(richText)).toContain("By Model");
    expect(stripAnsi(richText)).toContain("Top Tools");
    expect(stripAnsi(richText)).toContain("Recent Days (UTC)");
    expect(stripAnsi(richText)).toContain("claude-sonnet-5-6");

    const plainCaps = detectTermCaps({
      stream: { isTTY: false, columns: 100 },
      plain: true,
    });
    const plainText = renderAnalytics(report, plainCaps);
    expect(plainText).not.toContain("\x1b[");
    expect(plainText).toContain("[#");
    expect(plainText).not.toContain("━");
    expect(plainText).toContain("->");
    expect(plainText).toContain("Savings (estimated)");
    expect(plainText).toContain("read_file");
  });

  test("renders helpful empty state", () => {
    const report = collectAnalytics({
      projectRoot: projA,
      baseDir,
      pricingTable: TEST_PRICING,
      clock: fixedClock(NOW_ISO),
    });
    const plainCaps = detectTermCaps({ stream: {}, plain: true });
    const text = renderAnalytics(report, plainCaps);
    expect(text).toContain("No sessions found for this project");
    expect(text).toContain("--all");
  });
});

describe("CLI, REPL, and completion wiring", () => {
  test("parses mh analytics flags and rejects invalid --days", () => {
    expect(parseCliArgs(["analytics", "--dir", projA])).toEqual({
      command: "analytics",
      allProjects: false,
      json: false,
      dir: path.resolve(projA),
    });
    expect(parseCliArgs(["analytics", "--all", "--days", "7", "--json", "--dir", projA])).toEqual({
      command: "analytics",
      allProjects: true,
      days: 7,
      json: true,
      dir: path.resolve(projA),
    });
    for (const bad of ["0", "-3", "1.5", "abc"]) {
      expect(() => parseCliArgs(["analytics", "--days", bad])).toThrow(CliUsageError);
    }
  });

  test("runCli mh analytics exits 2 on invalid --days and outputs JSON on valid call", async () => {
    const invalid = captureStreams();
    const badCode = await runCli(["analytics", "--days", "0", "--dir", projA], invalid.streams);
    expect(badCode).toBe(2);
    expect(invalid.text.error).toContain("--days");

    const valid = captureStreams();
    const okCode = await runCli(["analytics", "--json", "--dir", projA], valid.streams);
    expect(okCode).toBe(0);
    const parsed = JSON.parse(valid.text.output) as { scope: string; totals: { sessionsCount: number } };
    expect(parsed.scope).toBe("project");
    expect(typeof parsed.totals.sessionsCount).toBe("number");
  });

  test("REPL /analytics is instant, handles flags, and rejects invalid arguments", async () => {
    let output = "";
    const session = await ReplSession.open({
      projectRoot: projA,
      baseDir,
      sessionId: "repl-s1",
      clock: fixedClock(NOW_ISO),
      pricingTable: TEST_PRICING,
      io: {
        write: (text) => {
          output += text;
        },
        ask: async () => undefined,
      },
      createLane: (request) =>
        createWiredApiLane({
          ...request,
          projectRoot: projA,
          adapter: new CacheSimAdapter({
            responder: () => ({ stopReason: "end_turn", text: "ok" }),
          }),
        }).lane,
    });

    try {
      await session.handleLine("hello");
      output = "";
      await session.handleLine("/analytics");
      expect(output).toContain("Overview");
      expect(output).toContain("Savings (estimated)");

      output = "";
      await session.handleLine("/analytics --all --days 7");
      expect(output).toContain("all projects");
      expect(output).toContain("last 7 days");

      output = "";
      await session.handleLine("/analytics --days 0");
      expect(output).toContain("--days");

      // Check command exists in commandNames and completes flags
      expect(session.commandNames).toContain("analytics");
      const completer = createCompleter({ commands: session.commandNames });
      expect(completer("/analytics ")[0]).toEqual(["--all", "--days"]);
      expect(completer("/analytics --d")[0]).toEqual(["--days"]);
      expect(completer("/analytics --all ")[0]).toEqual(["--days"]);
      expect(completer("/analytics --days ")[0]).toEqual([]);
    } finally {
      await session.close();
    }
  });
});

// Keep NOW_MS referenced to verify clock constant sanity
expect(NOW_MS).toBeGreaterThan(0);
