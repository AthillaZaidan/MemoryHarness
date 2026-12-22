import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { AgyCliLane } from "../src/cli-lane/agy-cli-lane.js";
import { ClaudeCliLane } from "../src/cli-lane/claude-cli-lane.js";
import {
  resolveBinaryOnPath,
  streamCliProcess,
  verifyArtifactIntegrity,
  type ArtifactHashCache,
  type CliChildProcess,
  type CliLane,
  type CliSpawnOptions,
  type JsonObject,
  type SpawnImpl,
} from "../src/cli-lane/cli-runner.js";
import { FileArtifactStore, sha256Hex } from "../src/core/artifact-store.js";
import { listTrackedPids } from "../src/core/process-registry.js";
import { FileSessionStore } from "../src/core/session-store.js";
import type { LaneEvent, LaneTurnInput, PricingTable, SessionRecord } from "../src/core/types.js";

interface Script {
  messages?: (JsonObject | string)[];
  chunks?: Buffer[];
  exitCode?: number;
  stderr?: string;
  spawnError?: Error;
  hang?: boolean;
  beforeExit?: () => void;
}

interface SpawnCall {
  command: string;
  args: string[];
  options: CliSpawnOptions;
  stdin: string;
  killed: string[];
}

class FakeChild extends EventEmitter implements CliChildProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  private readonly record: SpawnCall;

  constructor(record: SpawnCall) {
    super();
    this.record = record;
    this.stdin.on("data", (chunk) => (record.stdin += String(chunk)));
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.record.killed.push(signal);
    this.exit(null, signal);
    return true;
  }

  exit(code: number | null, signal: NodeJS.Signals | null): void {
    this.stdout.once("end", () => setTimeout(() => this.emit("close", code, signal), 0));
    this.stdout.end();
    this.stderr.end();
  }
}

function scriptSpawn(scripts: Script[]): { spawnImpl: SpawnImpl; calls: SpawnCall[] } {
  const calls: SpawnCall[] = [];
  const spawnImpl: SpawnImpl = (command, args, options) => {
    const script = scripts.shift();
    if (!script) throw new Error("Unexpected spawn");
    const record: SpawnCall = { command, args, options, stdin: "", killed: [] };
    calls.push(record);
    const child = new FakeChild(record);
    setTimeout(() => {
      if (script.spawnError) return child.emit("error", script.spawnError);
      for (const message of script.messages ?? []) {
        child.stdout.write(
          `${typeof message === "string" ? message : JSON.stringify(message)}\n`,
        );
      }
      for (const chunk of script.chunks ?? []) child.stdout.write(chunk);
      if (script.stderr) child.stderr.write(script.stderr);
      if (script.hang) return;
      script.beforeExit?.();
      child.exit(script.exitCode ?? 0, null);
    }, 0);
    return child;
  };
  return { spawnImpl, calls };
}

const claudeTurn = (sessionId = "sess-claude"): JsonObject[] => [
  { type: "system", subtype: "init", session_id: sessionId },
  {
    type: "assistant",
    session_id: sessionId,
    message: {
      id: "msg_1",
      content: [
        { type: "thinking", thinking: "hidden" },
        { type: "text", text: "reading" },
      ],
      usage: { input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 10 },
    },
  },
  {
    type: "assistant",
    session_id: sessionId,
    message: {
      id: "msg_1",
      content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "a.ts" } }],
      usage: { input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 10 },
    },
  },
  {
    type: "user",
    session_id: sessionId,
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_1",
          content: [{ type: "text", text: "file body" }],
        },
      ],
    },
  },
  {
    type: "assistant",
    session_id: sessionId,
    message: {
      id: "msg_2",
      content: [{ type: "text", text: "done" }],
      usage: {
        input_tokens: 7,
        cache_read_input_tokens: 110,
        cache_creation_input_tokens: 20,
        output_tokens: 3,
      },
    },
  },
  {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "done",
    session_id: sessionId,
    total_cost_usd: 0.25,
    usage: {
      input_tokens: 12,
      cache_read_input_tokens: 210,
      cache_creation_input_tokens: 20,
      output_tokens: 13,
    },
  },
];

const agyStep = (step: JsonObject): JsonObject => ({
  event: "step_update",
  step_update: { conversation_id: "conv-1", ...step },
});

const agyTurn = (): JsonObject[] => [
  { event: "init", conversation_id: "conv-1", init: { cwd: "/w" } },
  agyStep({ step_index: 0, state: "DONE", step_type: "user_input" }),
  agyStep({ step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "read" }),
  agyStep({
    step_index: 1,
    state: "DONE",
    step_type: "agent_response",
    text_delta: "ing",
    usage: { input_tokens: 500, output_tokens: 20, cache_read_tokens: 400 },
  }),
  agyStep({ step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "run_command" }),
  agyStep({
    step_index: 2,
    state: "DONE",
    step_type: "tool",
    tool_info: {
      name: "run_command",
      parameters: { CommandLine: "false" },
      output: "partial",
      error: { type: "exit", message: "exit 1" },
    },
  }),
  agyStep({
    step_index: 3,
    state: "DONE",
    step_type: "agent_response",
    text_delta: "done",
    usage: { input_tokens: 600, output_tokens: 5, cache_read_tokens: 500 },
  }),
  {
    event: "result",
    result: {
      conversation_id: "conv-1",
      status: "SUCCESS",
      response: "done",
      usage: { input_tokens: 99_999, output_tokens: 99, cache_read_tokens: 0 },
    },
  },
];

const VENDORS = {
  claude: { create: ClaudeCliLane, turn: claudeTurn, sessionId: "sess-claude" },
  agy: { create: AgyCliLane, turn: agyTurn, sessionId: "conv-1" },
} as const;

const deadResume = (vendor: keyof typeof VENDORS): Script =>
  vendor === "claude"
    ? {
        messages: [
          {
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            session_id: "sess-claude",
            total_cost_usd: 0,
            usage: { input_tokens: 0, output_tokens: 0 },
            errors: ["No conversation found with session ID: sess-claude"],
            startup_failure_reason: "resume_target_not_found",
          },
        ],
        stderr: "No conversation found with session ID: sess-claude",
        exitCode: 1,
      }
    : {
        messages: [
          {
            event: "result",
            result: {
              conversation_id: "conv-1",
              status: "ERROR",
              response: "",
              error: 'conversation "conv-1" not found',
              usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 },
            },
          },
        ],
        stderr: 'error: conversation "conv-1" not found',
        exitCode: 1,
      };

let baseDir: string;
let root: string;
let store: FileSessionStore;
let artifacts: FileArtifactStore;
let binaryPath: string;
let now: number;

const openStore = () =>
  FileSessionStore.open({ projectRoot: root, sessionId: "s", baseDir, isGitRepo: false });

function makeLane(vendor: keyof typeof VENDORS, scripts: Script[], extra: object = {}) {
  const { spawnImpl, calls } = scriptSpawn(scripts);
  const lane = new VENDORS[vendor].create({
    id: `lane_${vendor}`,
    modelId: vendor === "claude" ? "claude-sonnet-5-6" : "gemini-4",
    store,
    artifacts,
    binaryPath,
    clock: { now: () => now },
    spawnImpl,
    ...extra,
  });
  return { lane, calls };
}

async function collect(
  lane: CliLane,
  input: LaneTurnInput = { text: "go" },
  signal?: AbortSignal,
): Promise<LaneEvent[]> {
  const events: LaneEvent[] = [];
  for await (const event of lane.runTurn(input, signal)) events.push(event);
  return events;
}

const records = <K extends SessionRecord["kind"]>(kind: K) =>
  store.getRecords().filter((r): r is Extract<SessionRecord, { kind: K }> => r.kind === kind);
const errorCodes = (events: LaneEvent[]) =>
  events.flatMap((event) => (event.type === "error" ? [event.code] : []));

beforeEach(() => {
  baseDir = mkdtempSync(path.join(tmpdir(), "mh-cli-"));
  root = path.join(baseDir, "work");
  mkdirSync(root);
  binaryPath = path.join(baseDir, "fake-cli");
  writeFileSync(binaryPath, "#!/bin/sh\nexit 99\n", { mode: 0o755 });
  store = openStore();
  artifacts = new FileArtifactStore(store);
  now = 1_000_000;
});

afterEach(async () => {
  await store.close();
  rmSync(baseDir, { recursive: true, force: true });
});

describe("arguments", () => {
  test("claude gets the documented flags and reads its prompt from stdin", async () => {
    const { lane, calls } = makeLane("claude", [{ messages: claudeTurn() }], {
      settings: { hooks: {} },
    });
    await collect(lane, { text: "fix it" });
    expect(calls[0]!.args).toEqual([
      "-p",
      "--verbose",
      "--include-partial-messages",
      "--output-format",
      "stream-json",
      "--model",
      "claude-sonnet-5-6",
      "--permission-mode",
      "manual",
      "--permission-prompts",
      "none",
      "--add-dir",
      path.join(store.sessionDir, "outputs"),
      "--add-dir",
      path.join(store.sessionDir, "branches"),
      "--settings",
      '{"hooks":{}}',
    ]);
    expect(calls[0]!.stdin).toBe("fix it");
    expect(calls[0]!.command).toBe(binaryPath);
    expect(calls[0]!.options.cwd).toBe(root);
  });

  test("agy reads its prompt as a stream-json user message on stdin", async () => {
    const { lane, calls } = makeLane("agy", [{ messages: agyTurn() }], { settings: "s.json" });
    await collect(lane, { text: "fix it" });
    expect(calls[0]!.args).toEqual([
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--model",
      "gemini-4",
      "--mode",
      "plan",
      "--add-dir",
      path.join(store.sessionDir, "outputs"),
      "--add-dir",
      path.join(store.sessionDir, "branches"),
      "--settings",
      "s.json",
    ]);
    expect(calls[0]!.stdin).toBe('{"event":"user","message":{"content":"fix it"}}\n');
  });

  test.each(["claude", "agy"] as const)(
    "%s keeps huge and sensitive prompts out of argv",
    async (vendor) => {
      const { lane, calls } = makeLane(vendor, [{ messages: VENDORS[vendor].turn() }]);
      const text = `token=s3cr3t\n"quoted"\n${"x".repeat(1_200_000)}`;
      await collect(lane, { text });
      const { args, stdin } = calls[0]!;
      expect(args.join(" ")).not.toContain("s3cr3t");
      expect(args.join(" ").length).toBeLessThan(4_000);
      expect(vendor === "claude" ? stdin : JSON.parse(stdin).message.content).toBe(text);
    },
  );

  test.each([
    ["claude", "ask", "--permission-mode manual --permission-prompts none --add-dir"],
    ["claude", "auto-read", "--permission-mode plan --add-dir"],
    ["claude", "allow-session", "--permission-mode acceptEdits --add-dir"],
    ["agy", "ask", "--mode plan --add-dir"],
    ["agy", "auto-read", "--mode plan --add-dir"],
    ["agy", "allow-session", "--mode accept-edits --add-dir"],
  ] as const)("%s maps permission mode %s to vendor flags", async (vendor, permissionMode, flags) => {
    const { lane, calls } = makeLane(vendor, [{ messages: VENDORS[vendor].turn() }], {
      permissionMode,
    });
    await collect(lane);
    const joined = calls[0]!.args.join(" ");
    expect(joined).toContain(flags);
    expect(joined).not.toMatch(/dangerously|bypass/i);
  });

  test.each(["claude", "agy"] as const)("%s rejects permission bypass", (vendor) => {
    expect(() => makeLane(vendor, [], { permissionMode: "yolo" })).toThrow(
      "never pass permission bypass flags",
    );
    expect(() => makeLane(vendor, [], { permissionMode: "bypassPermissions" })).toThrow(
      "Unknown permission mode",
    );
    expect(records("lane_create")).toHaveLength(0);
  });

  test.each(["claude", "agy"] as const)(
    "%s only shares artifact folders and never skips permissions",
    async (vendor) => {
      const { lane, calls } = makeLane(vendor, [{ messages: VENDORS[vendor].turn() }]);
      await collect(lane);
      const { args } = calls[0]!;
      const shared = args.filter((_, index) => args[index - 1] === "--add-dir");
      expect(shared.map((dir) => path.relative(store.sessionDir, dir))).toEqual([
        "outputs",
        "branches",
      ]);
      const joined = args.join(" ");
      expect(joined).not.toContain("dangerously");
      expect(joined).not.toContain("session.jsonl");
      expect(joined).not.toContain("git-objects");
    },
  );

  test("handoff context points at files the CLI can open", async () => {
    await artifacts.writeArtifact({ kind: "capsule", view: "text", content: "CAPSULE BODY" });
    const { lane, calls } = makeLane("claude", [{ messages: claudeTurn() }]);
    await collect(lane, { text: "go", capsuleRef: "cap_1", changedFiles: ["x.ts"] });
    for (const part of ["CAPSULE BODY", "x.ts", path.join(store.sessionDir, "outputs")]) {
      expect(calls[0]!.stdin).toContain(part);
    }
    expect(calls[0]!.stdin.endsWith("go")).toBe(true);
    expect(records("turn_event")[0]!.text).toBe("go");
  });
});

describe("turn records", () => {
  test("claude turns are logged, priced, and accepted after turn_end", async () => {
    const { lane } = makeLane("claude", [{ messages: claudeTurn() }]);
    const events = await collect(lane);
    expect(events.map((event) => event.type)).toEqual([
      "status",
      "text",
      "tool_call",
      "tool_start",
      "tool_end",
      "tool_result",
      "text",
      "usage",
      "turn_end",
    ]);
    expect(records("turn_event").map((r) => r.type)).toEqual([
      "user",
      "assistant_text",
      "tool_call",
      "tool_result",
      "assistant_text",
      "turn_end",
    ]);
    expect(records("turn_event")[2]).toMatchObject({
      toolName: "Read",
      toolCallId: "toolu_1",
      toolArgs: { file_path: "a.ts" },
    });
    expect(records("turn_event")[3]).toMatchObject({ toolResult: "file body", isError: false });
    expect(records("usage_record")).toHaveLength(1);
    expect(records("usage_record")[0]).toMatchObject({
      inputUncached: 12,
      cacheRead: 210,
      cacheWrite: 20,
      outputTokens: 13,
      costUsd: 0.25,
    });
    const turnEnd = records("turn_event").at(-1)!;
    const [update] = records("lane_update");
    expect(update).toMatchObject({
      vendorSessionId: "sess-claude",
      lastSeenSeq: turnEnd.seq,
      estimatedTokens: 140,
    });
    expect(update!.seq).toBeGreaterThan(turnEnd.seq);
  });

  test("agy streams are joined per step and usage is summed from steps", async () => {
    const { lane } = makeLane("agy", [{ messages: agyTurn() }]);
    await collect(lane);
    const log = records("turn_event");
    expect(log.map((r) => r.text ?? r.toolName ?? r.toolResult)).toEqual([
      "go",
      "reading",
      "run_command",
      "partial\nexit 1",
      "done",
      "end_turn",
    ]);
    expect(log[2]!.toolArgs).toEqual({ CommandLine: "false" });
    expect(log[3]).toMatchObject({ isError: true, toolCallId: log[2]!.toolCallId });
    expect(records("usage_record")[0]).toMatchObject({
      inputUncached: 200,
      cacheRead: 900,
      outputTokens: 25,
    });
    expect(records("usage_record")[0]!.costUsd).toBeGreaterThan(0);
    expect(lane.estimatedTokens).toBe(605);
  });

  test("a custom pricing table prices usage the vendor does not price", async () => {
    const pricingTable: PricingTable = {
      updatedAt: "2026-01-01",
      currency: "USD",
      models: {
        "gemini-4": {
          provider: "gemini",
          modelId: "gemini-4",
          inputPerMTok: 1_000,
          outputPerMTok: 10_000,
          cacheWrite5mPerMTok: 0,
          cacheReadPerMTok: 100,
          verifiedAt: "2026-01-01",
        },
      },
    };
    await collect(makeLane("agy", [{ messages: agyTurn() }], { pricingTable }).lane);
    expect(records("usage_record")[0]!.costUsd).toBeCloseTo(0.2 + 0.09 + 0.25, 9);
  });

  test("agy falls back to the terminal response and usage when no steps are reported", async () => {
    const { lane } = makeLane("agy", [{ messages: agyTurn().slice(-1) }]);
    const events = await collect(lane);
    expect(events.find((event) => event.type === "text")).toMatchObject({ text: "done" });
    expect(records("usage_record")[0]!.inputUncached).toBe(99_999);
  });
});

describe.each(["claude", "agy"] as const)("%s lifecycle", (vendor) => {
  const { turn, sessionId } = VENDORS[vendor];

  test("resumes the vendor session on the second turn and after a restart", async () => {
    const { lane, calls } = makeLane(vendor, [{ messages: turn() }, { messages: turn() }]);
    await collect(lane);
    await collect(lane);
    expect(calls[0]!.args).not.toContain("--resume");
    expect(calls[1]!.args[calls[1]!.args.indexOf("--resume") + 1]).toBe(sessionId);

    await store.close();
    store = openStore();
    artifacts = new FileArtifactStore(store);
    const reopened = makeLane(vendor, [{ messages: turn() }]);
    await collect(reopened.lane);
    expect(reopened.calls[0]!.args).toContain(sessionId);
    expect(records("lane_create")).toHaveLength(1);
  });

  test("a crash records the turn but never advances the lane", async () => {
    const { lane } = makeLane(vendor, [
      { messages: turn().slice(0, -1), exitCode: 3, stderr: "boom" },
    ]);
    const events = await collect(lane);
    const error = events.find((event) => event.type === "error");
    expect(error).toMatchObject({ code: "cli_exit", retryable: false });
    expect(error?.type === "error" && error.message).toContain("boom");
    expect(events.at(-1)).toMatchObject({ type: "turn_end", stopReason: "error" });
    expect(records("turn_event").at(-1)).toMatchObject({ type: "turn_end", text: "error" });
    expect(records("usage_record")).toHaveLength(1);
    expect(records("lane_update")).toHaveLength(1);
    expect(records("lane_update")[0]).toMatchObject({
      vendorSessionId: sessionId,
      lastSeenSeq: 0,
      lastActiveAt: 0,
    });
    expect(lane.vendorSessionId).toBe(sessionId);
    expect(lane.lastSeenSeq).toBe(0);
    expect(lane.warmth()).toBe("unknown");
  });

  test("a clean exit without a result message is not accepted", async () => {
    const { lane } = makeLane(vendor, [{ messages: ["not json", ...turn().slice(0, 2)] }]);
    expect(errorCodes(await collect(lane))).toEqual(["cli_incomplete"]);
    expect(lane.lastSeenSeq).toBe(0);
  });

  test("warmth is recomputed against the ttl", async () => {
    const { lane } = makeLane(vendor, [{ messages: turn() }], { ttlMs: 5_000 });
    expect(lane.warmth()).toBe("unknown");
    await collect(lane);
    expect(lane.warmth()).toBe("likely_warm");
    now += 4_999;
    expect(lane.warmth()).toBe("likely_warm");
    now += 1;
    expect(lane.warmth()).toBe("likely_cold");
    expect(lane.warmth(now - 1)).toBe("likely_warm");
    expect(makeLane(vendor, [], { id: "other" }).lane.ttlMs).toBe(3_600_000);
  });

  test("a missing binary is a structured error", async () => {
    const { lane, calls } = makeLane(vendor, [], { binaryPath: path.join(baseDir, "absent") });
    expect(errorCodes(await collect(lane))).toEqual(["cli_not_found"]);
    expect(calls).toHaveLength(0);
    expect(records("lane_update")).toHaveLength(0);
  });

  test("abort and early exit both stop the subprocess", async () => {
    const abort = new AbortController();
    const { lane, calls } = makeLane(vendor, [
      { messages: turn().slice(0, 4), hang: true },
      { messages: turn().slice(0, 4), hang: true },
    ]);
    setTimeout(() => abort.abort(), 20);
    const events = await collect(lane, { text: "go" }, abort.signal);
    expect(events.at(-1)).toMatchObject({ type: "turn_end", stopReason: "aborted" });
    for await (const event of lane.runTurn({ text: "again" })) if (event.type !== "status") break;
    expect(calls.map((call) => call.killed[0])).toEqual(["SIGTERM", "SIGTERM"]);
    expect(records("turn_event").at(-1)).toMatchObject({ type: "turn_end", text: "aborted" });
    expect(calls[1]!.args).toContain(sessionId);
    expect(records("lane_update").map((r) => r.lastSeenSeq)).toEqual([0]);
  });

  test("an abandoned first turn keeps its vendor session", async () => {
    const { lane } = makeLane(vendor, [{ messages: turn().slice(0, 4), hang: true }]);
    for await (const event of lane.runTurn({ text: "go" })) if (event.type !== "status") break;
    expect(records("lane_update")).toHaveLength(1);
    expect(makeLane(vendor, []).lane).toMatchObject({ vendorSessionId: sessionId, lastSeenSeq: 0 });
  });

  test("a dead resume target is cleared and retried once without --resume", async () => {
    const { lane, calls } = makeLane(vendor, [
      { messages: turn() },
      deadResume(vendor),
      { messages: turn() },
    ]);
    await collect(lane, { text: "remember the blue door" });
    const events = await collect(lane, { text: "continue" });
    expect(errorCodes(events)).toEqual([]);
    expect(events).toContainEqual({ type: "status", phase: "retrying" });
    expect(events.at(-1)).toMatchObject({ stopReason: "end_turn" });
    expect(calls[1]!.args).toContain("--resume");
    expect(calls[1]!.stdin).not.toContain("blue door");
    expect(calls[2]!.args).not.toContain("--resume");
    expect(calls[2]!.stdin).toContain("blue door");
    expect(records("usage_record")).toHaveLength(2);
    expect(records("turn_event").filter((r) => r.type === "user")).toHaveLength(2);
    expect(lane.vendorSessionId).toBe(sessionId);
  });

  test("a failed recovery is reported once and stays cleared", async () => {
    const { lane, calls } = makeLane(vendor, [
      { messages: turn() },
      deadResume(vendor),
      { exitCode: 2, stderr: "offline" },
      { messages: turn() },
    ]);
    await collect(lane, { text: "remember the blue door" });
    const accepted = lane.lastSeenSeq;
    expect(errorCodes(await collect(lane))).toEqual(["cli_exit"]);
    expect(makeLane(vendor, []).lane.vendorSessionId).toBeUndefined();
    expect(lane.lastSeenSeq).toBe(accepted);
    await collect(lane);
    expect(calls[3]!.args).not.toContain("--resume");
    expect(calls[3]!.stdin).toContain("blue door");
  });

  test("reports artifacts the CLI changed", async () => {
    const entry = await artifacts.writeArtifact({ kind: "output", view: "text", content: "raw" });
    const { lane } = makeLane(vendor, [
      {
        messages: turn(),
        beforeExit: () => writeFileSync(artifacts.resolveSafePath(entry.ref), "edited"),
      },
    ]);
    const events = await collect(lane);
    expect(errorCodes(events)).toEqual(["artifact_integrity"]);
    expect(events.at(-1)).toMatchObject({ stopReason: "end_turn" });
  });
});

test("vendor-reported failures stay failures even with exit code 0", async () => {
  const claude = makeLane("claude", [
    { messages: [{ type: "result", subtype: "error_max_turns", is_error: true }] },
  ]);
  const agy = makeLane("agy", [
    { messages: [{ event: "result", result: { status: "ERROR", error: "quota exhausted" } }] },
  ]);
  for (const { lane } of [claude, agy]) {
    expect(errorCodes(await collect(lane))).toEqual(["cli_error"]);
  }
  expect(records("lane_update")).toHaveLength(0);
});

test("claude failures report the vendor cause instead of the result subtype", async () => {
  const failed = { type: "result", subtype: "error_during_execution", is_error: true };
  const { lane } = makeLane("claude", [
    {
      messages: [{ ...failed, errors: ["model overloaded"], startup_failure_reason: "no_capacity" }],
      stderr: "trace: upstream 529",
      exitCode: 1,
    },
    { messages: [failed], stderr: "socket hang up", exitCode: 1 },
    {
      messages: [{ ...failed, errors: ["model overloaded"] }],
      stderr: "mcp server linear: Authentication required",
      exitCode: 1,
    },
  ]);
  const failures: LaneEvent[] = [];
  for (let turn = 0; turn < 3; turn += 1) {
    failures.push(...(await collect(lane)).filter((event) => event.type === "error"));
  }
  expect(failures.map((event) => event.type === "error" && event.message)).toEqual([
    "model overloaded; no_capacity: trace: upstream 529",
    "claude reported error_during_execution: socket hang up",
    "model overloaded: mcp server linear: Authentication required",
  ]);
  expect(errorCodes(failures)).toEqual(["cli_error", "cli_error", "cli_error"]);
});

test("resolveBinaryOnPath searches PATH in order and honours overrides", () => {
  const original = process.env["PATH"];
  const first = path.join(baseDir, "first");
  const second = path.join(baseDir, "second");
  mkdirSync(first);
  mkdirSync(second);
  writeFileSync(path.join(first, "tool"), "not executable", { mode: 0o644 });
  writeFileSync(path.join(second, "tool"), "", { mode: 0o755 });
  chmodSync(path.join(second, "tool"), 0o755);
  try {
    process.env["PATH"] = ["", ".", first, second].join(path.delimiter);
    expect(resolveBinaryOnPath("tool")).toBe(path.join(second, "tool"));
    expect(resolveBinaryOnPath("tool", binaryPath)).toBe(binaryPath);
    expect(() => resolveBinaryOnPath("claude")).toThrow('"claude" on PATH');
    expect(() => resolveBinaryOnPath("tool", first)).toThrow("not an executable file");
  } finally {
    process.env["PATH"] = original;
  }
});

test("the stream parser survives split characters, separators, and a missing final newline", async () => {
  const text = "héllo\u2028😀";
  const bytes = Buffer.from(`{"n":1}\r\n\n[1]\n${JSON.stringify({ text })}`);
  const { spawnImpl } = scriptSpawn([{ chunks: [...bytes].map((byte) => Buffer.from([byte])) }]);
  const stream = streamCliProcess({
    binary: "x",
    args: [],
    cwd: root,
    env: {},
    stdinText: "",
    spawnImpl,
  });
  expect((await stream.next()).value).toEqual({ n: 1 });
  expect((await stream.next()).value).toEqual({ text });
  expect(await stream.next()).toEqual({
    done: true,
    value: { exitCode: 0, signal: null, stderrTail: "", ignoredLines: 1 },
  });
});

test("the default runner drives a real local subprocess", async () => {
  const stream = streamCliProcess({
    binary: "/bin/sh",
    args: ["-c", 'read line; printf \'{"echo":"%s"}\\n\' "$line"; exit 4'],
    cwd: root,
    env: { PATH: "/usr/bin:/bin" },
    stdinText: "hi\n",
  });
  expect((await stream.next()).value).toEqual({ echo: "hi" });
  expect((await stream.next()).value).toMatchObject({ exitCode: 4 });

  const missing = streamCliProcess({
    binary: path.join(baseDir, "absent"),
    args: [],
    cwd: root,
    env: {},
    stdinText: "",
  });
  expect((await missing.next()).value).toMatchObject({ exitCode: null });
});

describe("stdout scanning", () => {
  test("a huge line split across many chunks is scanned in linear time", async () => {
    const chunk = Buffer.from("x".repeat(4_096));
    const chunks = [
      Buffer.from('{"text":"'),
      ...Array.from({ length: 5_000 }, () => chunk),
      Buffer.from('"}\n'),
    ];
    const { spawnImpl } = scriptSpawn([{ chunks }]);
    const stream = streamCliProcess({
      binary: "x",
      args: [],
      cwd: root,
      env: {},
      stdinText: "",
      spawnImpl,
    });
    const started = performance.now();
    const first = await stream.next();
    expect((first.value as JsonObject)["text"]).toHaveLength(4_096 * 5_000);
    expect(performance.now() - started).toBeLessThan(3_000);
    expect((await stream.next()).done).toBe(true);
  });

  test("a slow reader pauses stdout and still receives every line in order", async () => {
    const total = 5_000;
    const { spawnImpl } = scriptSpawn([
      {
        chunks: Array.from({ length: total }, (_, n) => Buffer.from(`${JSON.stringify({ n })}\n`)),
      },
    ]);
    let child: FakeChild | undefined;
    const stream = streamCliProcess({
      binary: "x",
      args: [],
      cwd: root,
      env: {},
      stdinText: "",
      spawnImpl: (...spawnArgs) => (child = spawnImpl(...spawnArgs) as FakeChild),
    });
    const seen: unknown[] = [(await stream.next()).value];
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(child!.stdout.isPaused()).toBe(true);
    for await (const message of stream) seen.push(message);
    expect(seen).toEqual(Array.from({ length: total }, (_, n) => ({ n })));
  });

  test("output left in the pipe survives a process that exits while stdout is paused", async () => {
    const stream = streamCliProcess({
      binary: "/bin/sh",
      args: [
        "-c",
        `awk 'BEGIN { for (n = 0; n < 2000; n++) print "{\\"n\\":" n "}" }'; sleep 0.1; echo '{"n":"last"}'`,
      ],
      cwd: root,
      env: { PATH: "/usr/bin:/bin" },
      stdinText: "",
    });
    expect((await stream.next()).value).toEqual({ n: 0 });
    await new Promise((resolve) => setTimeout(resolve, 1_400));
    let last: JsonObject | undefined;
    for await (const message of stream) last = message;
    expect(last).toEqual({ n: "last" });
  });
});

test("spawned processes are tracked until they end, even when the reader leaves early", async () => {
  const run = (script: string) =>
    streamCliProcess({
      binary: "/bin/sh",
      args: ["-c", script],
      cwd: root,
      env: { PATH: "/usr/bin:/bin" },
      stdinText: "",
    });
  const before = listTrackedPids().length;
  const finished = run("echo '{}'");
  await finished.next();
  expect(listTrackedPids()).toHaveLength(before + 1);
  await finished.next();
  expect(listTrackedPids()).toHaveLength(before);

  const abandoned = run("echo '{}'; exec sleep 30");
  await abandoned.next();
  const pid = listTrackedPids().at(-1)!;
  await abandoned.return({ exitCode: null, signal: null, stderrTail: "", ignoredLines: 0 });
  for (let wait = 0; wait < 100 && listTrackedPids().includes(pid); wait += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(listTrackedPids()).not.toContain(pid);
  expect(() => process.kill(pid, 0)).toThrow();
});

test("verifyArtifactIntegrity names each kind of damage", async () => {
  const good = await artifacts.writeArtifact({ kind: "output", view: "text", content: "a" });
  const edited = await artifacts.writeArtifact({ kind: "branch", view: "text", content: "b" });
  const gone = await artifacts.writeArtifact({ kind: "output", view: "text", content: "c" });
  writeFileSync(artifacts.resolveSafePath(edited.ref), "B");
  rmSync(artifacts.resolveSafePath(gone.ref));
  expect(verifyArtifactIntegrity(artifacts)).toEqual([
    { ref: edited.ref, reason: "sha256_mismatch" },
    { ref: gone.ref, reason: "unreadable" },
  ]);
  expect(verifyArtifactIntegrity(artifacts, [good.ref, "out_99"])).toEqual([
    { ref: "out_99", reason: "unknown_ref" },
  ]);
});

test("unchanged artifacts are not hashed again", async () => {
  const { ref } = await artifacts.writeArtifact({ kind: "output", view: "text", content: "a" });
  const file = artifacts.resolveSafePath(ref);
  const cache: ArtifactHashCache = new Map();
  expect(verifyArtifactIntegrity(artifacts, [ref], cache)).toEqual([]);
  cache.get(ref)!.sha256 = "cached";
  expect(verifyArtifactIntegrity(artifacts, [ref], cache)).toEqual([
    { ref, reason: "sha256_mismatch" },
  ]);
  const { atime, mtime } = statSync(file);
  writeFileSync(file, "b");
  utimesSync(file, atime, mtime);
  verifyArtifactIntegrity(artifacts, [ref], cache);
  expect(cache.get(ref)!.sha256).toBe(sha256Hex(Buffer.from("b")));
});

test("each integrity warning is emitted once per unchanged state", async () => {
  const { ref } = await artifacts.writeArtifact({ kind: "output", view: "text", content: "a" });
  const file = artifacts.resolveSafePath(ref);
  const { lane } = makeLane(
    "claude",
    Array.from({ length: 7 }, () => ({ messages: claudeTurn() })),
  );
  const warnings = async () => errorCodes(await collect(lane)).length;
  writeFileSync(file, "tampered");
  expect([await warnings(), await warnings()]).toEqual([1, 0]);
  writeFileSync(file, "tampered again");
  expect([await warnings(), await warnings()]).toEqual([1, 0]);
  rmSync(file);
  expect([await warnings(), await warnings()]).toEqual([1, 0]);
  writeFileSync(file, "a");
  expect(await warnings()).toBe(0);
});

describe("tool result size", () => {
  const claudeResult = (content: unknown): JsonObject[] => {
    const messages = claudeTurn();
    messages[3] = {
      type: "user",
      session_id: "sess-claude",
      message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content }] },
    };
    return messages;
  };
  const loggedResult = () => records("turn_event").find((r) => r.type === "tool_result")!;

  test("base64 blocks become short placeholders", async () => {
    const data = Buffer.alloc(30_000, 7).toString("base64");
    const { lane } = makeLane("claude", [
      {
        messages: claudeResult([
          { type: "text", text: "shot" },
          { type: "image", source: { type: "base64", media_type: "image/png", data } },
          { type: "image", data, mimeType: "image/jpeg" },
        ]),
      },
    ]);
    await collect(lane);
    expect(loggedResult().toolResult).toBe(
      "shot\n[image omitted: image/png 30000 bytes]\n[image omitted: image/jpeg 30000 bytes]",
    );
    expect(artifacts.list()).toHaveLength(0);
  });

  test.each(["claude", "agy"] as const)("%s spills oversized text into an artifact", async (vendor) => {
    const body = "é line\n".repeat(3_000);
    const messages =
      vendor === "claude"
        ? claudeResult(body)
        : agyTurn().map((message, index) =>
            index === 5
              ? agyStep({
                  step_index: 2,
                  state: "DONE",
                  step_type: "tool",
                  tool_info: { name: "run_command", parameters: { CommandLine: "ls" }, output: body },
                })
              : message,
          );
    const { lane } = makeLane(vendor, [{ messages }]);
    const events = await collect(lane);
    const [entry] = artifacts.list("output");
    expect(await artifacts.readViewText(entry!.ref)).toBe(body);
    expect(entry).toMatchObject(
      vendor === "claude" ? { tool: "Read" } : { tool: "run_command", command: "ls" },
    );
    expect(loggedResult().artifactRefs).toEqual([entry!.ref]);
    expect(loggedResult().toolResult!.length).toBeLessThan(2_200);
    expect(loggedResult().toolResult).toContain(entry!.ref);
    expect(events).toContainEqual({
      type: "tool_result",
      toolResult: expect.objectContaining({
        artifactRefs: [entry!.ref],
        bytes: Buffer.byteLength(body),
      }),
    });
  });

  test("a result at the limit stays inline", async () => {
    const { lane } = makeLane("claude", [{ messages: claudeResult("x".repeat(16 * 1024)) }]);
    await collect(lane);
    expect(loggedResult().toolResult).toHaveLength(16 * 1024);
    expect(artifacts.list()).toHaveLength(0);
  });
});

describe("streaming events", () => {
  const streamEvent = (event: JsonObject, extra: JsonObject = {}): JsonObject => ({
    type: "stream_event",
    session_id: "sess-claude",
    event,
    ...extra,
  });
  const messageStart = (id: string) => streamEvent({ type: "message_start", message: { id } });
  const blockStart = (type: string) =>
    streamEvent({ type: "content_block_start", content_block: { type } });
  const textDelta = (text: string, extra: JsonObject = {}) =>
    streamEvent({ type: "content_block_delta", delta: { type: "text_delta", text } }, extra);
  const finalText = (id: string, text: string): JsonObject => ({
    type: "assistant",
    session_id: "sess-claude",
    message: { id, content: [{ type: "text", text }] },
  });
  const success = claudeTurn().at(-1)!;

  test("claude deltas share the message id of their final text", async () => {
    const { lane } = makeLane("claude", [
      {
        messages: [
          claudeTurn()[0]!,
          messageStart("m1"),
          blockStart("thinking"),
          streamEvent({
            type: "content_block_delta",
            delta: { type: "thinking_delta", thinking: "hmm" },
          }),
          blockStart("text"),
          textDelta("he"),
          textDelta("subagent", { parent_tool_use_id: "toolu_9" }),
          textDelta("llo"),
          finalText("m1", "hello"),
          blockStart("text"),
          textDelta("again"),
          finalText("m1", "again"),
          success,
        ],
      },
    ]);
    const events = await collect(lane);
    expect(events.slice(0, -2)).toEqual([
      { type: "status", phase: "waiting" },
      { type: "status", phase: "thinking" },
      { type: "thinking_delta", messageId: "m1", text: "hmm" },
      { type: "status", phase: "responding" },
      { type: "text_delta", messageId: "m1", text: "he" },
      { type: "text_delta", messageId: "m1", text: "llo" },
      { type: "text", messageId: "m1", text: "hello" },
      { type: "text_delta", messageId: "m1#1", text: "again" },
      { type: "text", messageId: "m1#1", text: "again" },
    ]);
    expect(
      records("turn_event").flatMap((r) => (r.type === "assistant_text" ? [r.text] : [])),
    ).toEqual(["hello", "again"]);
  });

  test("claude resets a partial message replaced after an api retry", async () => {
    const { lane } = makeLane("claude", [
      {
        messages: [
          messageStart("m1"),
          blockStart("text"),
          textDelta("lost"),
          { type: "system", subtype: "api_retry", retry_delay_ms: 500 },
          messageStart("m2"),
          { type: "system", subtype: "status", status: "compacting" },
          finalText("m2", "kept"),
          success,
        ],
      },
    ]);
    const events = await collect(lane);
    expect(events).toContainEqual({ type: "status", phase: "retrying", retryInMs: 500 });
    expect(events).toContainEqual({ type: "message_reset", messageId: "m1" });
    expect(events).toContainEqual({ type: "status", phase: "compacting" });
  });

  test("agy steps stream deltas and report tool timing", async () => {
    let tick = 0;
    const { lane } = makeLane("agy", [{ messages: agyTurn() }], {
      clock: { now: () => (tick += 5) },
    });
    const events = await collect(lane);
    const text = events.filter((event) => event.type === "text" || event.type === "text_delta");
    expect(text.map((event) => [event.type, event.text])).toEqual([
      ["text_delta", "read"],
      ["text_delta", "ing"],
      ["text", "reading"],
      ["text_delta", "done"],
      ["text", "done"],
    ]);
    expect(new Set(text.slice(0, 3).map((event) => event.messageId)).size).toBe(1);
    const start = events.find((event) => event.type === "tool_start");
    const end = events.find((event) => event.type === "tool_end");
    expect(start).toMatchObject({ toolName: "run_command" });
    expect(end).toMatchObject({ toolCallId: start!.toolCallId, isError: true });
    expect(end!.durationMs).toBeGreaterThan(0);
  });
});

test("claude captures ttft_ms from result events", async () => {
  const { lane } = makeLane("claude", [
    {
      messages: [
        { type: "system", subtype: "init", session_id: "sess-ttft" },
        {
          type: "result",
          subtype: "success",
          session_id: "sess-ttft",
          ttft_ms: 1162,
          usage: {
            input_tokens: 2,
            cache_creation_input_tokens: 100,
            cache_read_input_tokens: 500,
            output_tokens: 4,
          },
          result: "OK",
        },
      ],
    },
  ]);
  const events = await collect(lane, { text: "ping" });
  const usageEvent = events.find((event) => event.type === "usage");
  expect(usageEvent?.type === "usage" ? usageEvent.usage.ttftMs : undefined).toBe(1162);
});

describe("authentication detection", () => {
  const notice = "Authentication required. Please visit the URL to log in:";

  test.each([
    ["stdout", { messages: [notice] }],
    ["stderr", { stderr: notice }],
  ] as const)("a silent sign-in prompt on %s stops the process", async (_, output) => {
    const { lane, calls } = makeLane("agy", [{ ...output, hang: true } as Script], {
      authSilenceMs: 20,
    });
    const events = await collect(lane, { text: "halo" });
    expect(errorCodes(events)).toEqual(["cli_auth_required"]);
    expect(calls[0]!.killed.length).toBeGreaterThan(0);
    expect(records("lane_update")).toHaveLength(0);
  });

  test("a non-zero exit after a sign-in notice asks for authentication", async () => {
    const { lane } = makeLane("claude", [{ stderr: notice, exitCode: 1 }]);
    expect(errorCodes(await collect(lane))).toEqual(["cli_auth_required"]);
  });

  test("a healthy turn survives the same notice from an mcp server", async () => {
    const { spawnImpl, calls } = scriptSpawn([{ hang: true }]);
    const { lane } = makeLane("claude", [], {
      authSilenceMs: 20,
      spawnImpl: ((command, args, options) => {
        const child = spawnImpl(command, args, options) as FakeChild;
        const [init, ...rest] = claudeTurn();
        child.stderr.write("mcp server linear: Authentication required\n");
        child.stdout.write(`${JSON.stringify(init)}\n`);
        setTimeout(() => {
          for (const message of rest) child.stdout.write(`${JSON.stringify(message)}\n`);
          child.exit(0, null);
        }, 60);
        return child;
      }) satisfies SpawnImpl,
    });
    const events = await collect(lane);
    expect(errorCodes(events)).toEqual([]);
    expect(events.at(-1)).toMatchObject({ stopReason: "end_turn" });
    expect(calls[0]!.killed).toEqual([]);
  });
});

const claudeCostTurn = (totalCostUsd: number, sessionId = "sess-claude"): JsonObject[] => {
  const messages = claudeTurn(sessionId);
  return [...messages.slice(0, -1), { ...messages.at(-1)!, total_cost_usd: totalCostUsd }];
};

describe("claude marginal cost", () => {
  const costs = () => records("usage_record").map((record) => record.costUsd);

  test("records only the delta of the cumulative vendor total", async () => {
    const { lane } = makeLane("claude", [
      { messages: claudeCostTurn(0.1276) },
      { messages: claudeCostTurn(0.1325) },
    ]);
    await collect(lane);
    const events = await collect(lane);
    expect(costs()[0]).toBeCloseTo(0.1276, 9);
    expect(costs()[1]).toBeCloseTo(0.0049, 9);
    const usage = events.find((event) => event.type === "usage");
    expect(usage?.type === "usage" && usage.costUsd).toBeCloseTo(0.0049, 9);
  });

  test("restores the cumulative baseline after a restart", async () => {
    await collect(makeLane("claude", [{ messages: claudeCostTurn(0.1276) }]).lane);
    await store.close();
    store = openStore();
    artifacts = new FileArtifactStore(store);
    await collect(makeLane("claude", [{ messages: claudeCostTurn(0.1325) }]).lane);
    expect(costs()[1]).toBeCloseTo(0.0049, 9);
  });

  test("treats a smaller total or a different session as a new baseline", async () => {
    const { lane } = makeLane("claude", [
      { messages: claudeCostTurn(0.5) },
      { messages: claudeCostTurn(0.2) },
      { messages: claudeCostTurn(0.3) },
      { messages: claudeCostTurn(0.4, "sess-other") },
    ]);
    for (let turn = 0; turn < 4; turn += 1) await collect(lane);
    [0.5, 0.2, 0.1, 0.4].forEach((cost, index) => expect(costs()[index]).toBeCloseTo(cost, 9));
  });

  test("a zero-cost startup failure does not reset the baseline", async () => {
    const { lane } = makeLane("claude", [
      { messages: claudeCostTurn(0.5) },
      { messages: claudeCostTurn(0) },
      { messages: claudeCostTurn(0.6) },
    ]);
    for (let turn = 0; turn < 3; turn += 1) await collect(lane);
    [0.5, 0, 0.1].forEach((cost, index) => expect(costs()[index]).toBeCloseTo(cost, 9));
  });
});
