import { describe, expect, test } from "bun:test";
import {
  RENDERER_VERSION,
  SCHEMA_VERSION,
  systemClock,
  totalInputTokens,
  type SessionRecord,
  type SessionRecordInput,
} from "../src/core/types.js";

describe("core types", () => {
  test("constants match v1 schema and renderer versions", () => {
    expect(SCHEMA_VERSION).toBe(1);
    expect(RENDERER_VERSION).toBe(1);
  });

  test("totalInputTokens sums uncached, write, and read tokens", () => {
    expect(
      totalInputTokens({
        inputUncached: 1200,
        cacheWrite: 3800,
        cacheRead: 45000,
        outputTokens: 600,
      }),
    ).toBe(50000);
  });

  test("systemClock.now returns a finite positive timestamp", () => {
    const now = systemClock.now();
    expect(Number.isFinite(now)).toBe(true);
    expect(now).toBeGreaterThan(0);
  });

  test("SessionRecord discriminated union covers all 13 record kinds", () => {
    const inputs: SessionRecordInput[] = [
      {
        kind: "session_init",
        sessionId: "sess_1",
        projectRoot: "/repo",
        isGitRepo: true,
        rendererVersion: RENDERER_VERSION,
      },
      {
        kind: "lane_create",
        laneId: "lane_1",
        laneKind: "api",
        provider: "anthropic",
        modelId: "claude-sonnet-5-6",
        effort: "medium",
        systemPrompt: "sys",
        toolsJson: "[]",
        ttlMs: 300_000,
        contextBudgetTokens: 120_000,
      },
      {
        kind: "lane_update",
        laneId: "lane_1",
        lastSeenSeq: 2,
        lastActiveAt: 1000,
        estimatedTokens: 500,
      },
      {
        kind: "turn_event",
        laneId: "lane_1",
        turnId: "t_1",
        type: "user",
        text: "hello",
      },
      {
        kind: "node_append",
        nodeId: "n_1",
        parentId: null,
        laneId: "lane_1",
        epoch: 1,
        role: "user",
        irView: { role: "user", text: "hello" },
        rawProviderBlocks: [{ type: "text", text: "hello" }],
        provider: "anthropic",
        modelId: "claude-sonnet-5-6",
        toolCallIds: [],
      },
      {
        kind: "head_move",
        laneId: "lane_1",
        target: "trunk",
        nodeId: "n_1",
        reason: "init",
      },
      {
        kind: "branch_open",
        branchId: "br_1",
        laneId: "lane_1",
        forkNodeId: "n_1",
        forkToolUseId: "call_1",
        goal: "debug",
        entrySnapshotId: "snap_1",
        inputTokensAtFork: 1000,
        budget: { maxSteps: 15, maxTokens: 40_000 },
      },
      {
        kind: "branch_close",
        branchId: "br_1",
        laneId: "lane_1",
        exit: "inline",
        exitSnapshotId: "snap_2",
        renderedRef: "br_1",
        rendererVersion: RENDERER_VERSION,
        summary: "kept inline",
        trunkResultNodeId: "n_fold_res",
      },
      {
        kind: "lane_switch",
        toLaneId: "lane_2",
        mode: "switch",
        lastSeenSeq: 8,
        snapshotId: "snap_2",
      },
      {
        kind: "snapshot_record",
        snapshotId: "snap_1",
        isGitRepo: true,
        treeSha: "abc123",
      },
      {
        kind: "artifact_register",
        ref: "ep_1",
        artifactKind: "epoch",
        view: "text",
        relPath: "branches/ep_1.txt",
        sha256: "deadbeef",
        bytes: 10,
        lines: 1,
      },
      {
        kind: "usage_record",
        laneId: "lane_1",
        requestId: "req_1",
        provider: "anthropic",
        modelId: "claude-sonnet-5-6",
        inputUncached: 10,
        cacheWrite: 0,
        cacheRead: 100,
        outputTokens: 20,
        ttftMs: 50,
        costUsd: 0.001,
        avoidableMissTokens: 0,
      },
      {
        kind: "epoch_compact",
        laneId: "lane_1",
        newEpoch: 2,
        previousHeadNodeId: "n_1",
        newRootNodeId: "n_2",
        epochArtifactRef: "ep_1",
        summary: "epoch summary",
      },
    ];

    const records: SessionRecord[] = inputs.map((item, idx) => ({
      ...item,
      schemaVersion: SCHEMA_VERSION,
      seq: idx + 1,
      ts: new Date(idx * 1000).toISOString(),
    }));

    expect(new Set(records.map((r) => r.kind)).size).toBe(13);
  });
});
