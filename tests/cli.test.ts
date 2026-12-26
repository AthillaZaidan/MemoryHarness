import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { CacheSimAdapter, type ScriptedResponder } from "../src/api-lane/adapters/cache-sim.js";
import type { ApiLane } from "../src/api-lane/agent-loop.js";
import { createWiredApiLane } from "../src/api-lane/factory.js";
import { ollamaBaseUrl } from "../src/cli/detect-lane.js";
import { CliUsageError, parseCliArgs, runCli } from "../src/cli/index.js";
import {
  createDefaultLane,
  laneKey,
  ReplSession,
  resolveLaneTarget,
  runRepl,
  type CreateLaneRequest,
  type ReplSessionOptions,
} from "../src/cli/repl.js";
import type { Lane, LaneEvent, LaneTurnInput, ToolCall, Warmth } from "../src/core/types.js";
import { stripAnsi } from "../src/cli/ui/width.js";
import type { EvalSuiteOptions } from "../src/eval/runner.js";

const ENTRY = path.join(import.meta.dir, "../src/cli/index.ts");
let baseDir: string;
let root: string;
let output: string;
let answers: (string | undefined)[];
let questions: string[];
let session: ReplSession;
let mocks: MockCliLane[];

class MockCliLane implements Lane {
  readonly kind = "cli" as const;
  readonly provider = "mock";
  readonly ttlMs = 3_600_000;
  readonly contextBudgetTokens = 120_000;
  readonly inputs: LaneTurnInput[] = [];
  readonly id: string;
  readonly modelId: string;
  lastSeenSeq = 0;
  lastActiveAt = 0;
  estimatedTokens = 0;
  private readonly request: CreateLaneRequest;

  constructor(request: CreateLaneRequest) {
    this.request = request;
    this.id = request.laneId;
    this.modelId = request.modelId;
  }

  warmth(): Warmth {
    return this.lastActiveAt === 0 ? "unknown" : "likely_warm";
  }

  async *runTurn(input: LaneTurnInput): AsyncGenerator<LaneEvent> {
    this.inputs.push(input);
    const { store } = this.request;
    const base = { kind: "turn_event", laneId: this.id, turnId: `m${this.inputs.length}` } as const;
    store.append({ ...base, type: "user", text: input.text });
    if (this.modelId === "broken") {
      yield { type: "error", message: "not signed in", retryable: false };
      yield { type: "turn_end", stopReason: "error", lastSeq: store.getLastSeq() };
      return;
    }
    store.append({ ...base, type: "assistant_text", text: "mock answer" });
    yield { type: "text", text: "mock answer" };
    const { seq } = store.append({ ...base, type: "turn_end", text: "end_turn" });
    this.estimatedTokens = 40;
    yield { type: "turn_end", stopReason: "end_turn", lastSeq: seq };
  }
}

function mockLane(request: CreateLaneRequest): Lane {
  if (request.kind !== "claude-cli") return createDefaultLane(request);
  const lane = new MockCliLane(request);
  mocks.push(lane);
  return lane;
}

function scripted(responder: ScriptedResponder): ReplSessionOptions["createLane"] {
  return (request) =>
    request.kind === "sim"
      ? createWiredApiLane({
          ...request,
          projectRoot: root,
          adapter: new CacheSimAdapter({ responder }),
        }).lane
      : mockLane(request);
}

const calls = (id: string, name: string, args: ToolCall["args"]) => ({
  stopReason: "tool_use" as const,
  text: "",
  toolCalls: [{ id, name, args }],
});

async function open(options: Partial<ReplSessionOptions> = {}): Promise<ReplSession> {
  session = await ReplSession.open({
    projectRoot: root,
    baseDir: path.join(baseDir, "home"),
    sessionId: "s",
    createLane: mockLane,
    io: {
      write: (text) => void (output += text),
      ask: async (question) => {
        questions.push(question);
        return answers.shift();
      },
    },
    ...options,
  });
  return session;
}

async function type(line: string): Promise<string> {
  output = "";
  await session.handleLine(line);
  return output;
}

async function openPausedBranch(): Promise<void> {
  let step = 0;
  await open({
    createLane: scripted(() => {
      step += 1;
      if (step === 1) return calls("c1", "branch", { goal: "try it" });
      if (step === 2) {
        expect(session.interrupt()).toBe("aborted");
        throw new Error("cancelled");
      }
      return { stopReason: "end_turn", text: `step ${step}` };
    }),
  });
  await type("/branch try it");
}

const kinds = () => session.store.getRecords().map((record) => record.kind);

function capture() {
  const text = { output: "", error: "" };
  const sink = (name: keyof typeof text) => {
    const stream = new PassThrough();
    stream.on("data", (chunk) => (text[name] += String(chunk)));
    return stream;
  };
  return { text, streams: { input: new PassThrough(), output: sink("output"), error: sink("error") } };
}

beforeEach(() => {
  baseDir = mkdtempSync(path.join(tmpdir(), "mh-cli-"));
  root = path.join(baseDir, "work");
  mkdirSync(root);
  writeFileSync(path.join(root, "a.txt"), "alpha\n");
  output = "";
  answers = [];
  questions = [];
  mocks = [];
});

afterEach(async () => {
  await session?.close();
  rmSync(baseDir, { recursive: true, force: true });
});

describe("arguments", () => {
  test("parses behavior runs, and wants a lane and a spending limit where money is spent", () => {
    expect(parseCliArgs(["behavior", "--lane", "claude-cli", "--cases", "undo", "--samples", "3"])).toMatchObject({
      command: "behavior",
      lane: "claude-cli",
      cases: "undo",
      samples: 3,
      json: false,
    });
    expect(parseCliArgs(["behavior", "--lane", "openai", "--max-spend-usd", "0.5"])).toMatchObject({ maxSpendUsd: 0.5 });
    for (const invalid of [[], ["--lane", "openai"], ["--lane", "claude-cli", "--samples", "0"]]) {
      expect(() => parseCliArgs(["behavior", ...invalid])).toThrow(CliUsageError);
    }
  });

  test("parses sessions and bench runs", () => {
    expect(parseCliArgs([])).toEqual({ command: "repl", dir: process.cwd() });
    expect(
      parseCliArgs(["--lane", "gemini", "--model=m", "--session", "x", "--dir", "/tmp"]),
    ).toEqual({ command: "repl", lane: "gemini", modelId: "m", sessionId: "x", dir: "/tmp" });
    expect(parseCliArgs(["bench"])).toEqual({
      command: "bench",
      includeConformance: true,
      json: false,
    });
    expect(
      parseCliArgs(["bench", "--scenarios", "S1,S2", "--arms", "A", "--no-conformance", "--json"]),
    ).toEqual({
      command: "bench",
      scenarios: "S1,S2",
      arms: "A",
      includeConformance: false,
      json: true,
    });
    expect(parseCliArgs(["bench", "-h"])).toEqual({ command: "help" });
    expect(parseCliArgs(["--version"])).toEqual({ command: "version" });
  });

  test("parses headless, resume, and report options", () => {
    const argv = ["-p", "hi", "--json", "--continue", "--permission", "yolo", "--cache-retention=1h"];
    expect(parseCliArgs([...argv, "--plain", "--no-color", "--dir", "/tmp"])).toEqual({
      command: "repl",
      prompt: "hi",
      json: true,
      continueLatest: true,
      permissionMode: "yolo",
      cacheRetention: "1h",
      plain: true,
      noColor: true,
      dir: "/tmp",
    });
    expect(parseCliArgs(["--resume", "a"])).toMatchObject({ resumeId: "a" });
    expect(parseCliArgs(["doctor", "--dir", "/tmp"])).toEqual({ command: "doctor", dir: "/tmp" });
    expect(parseCliArgs(["sessions", "-h"])).toEqual({ command: "help" });
    expect(parseCliArgs(["sessions", "token", "refresh", "--dir", "/tmp"])).toEqual({
      command: "sessions",
      query: "token refresh",
      dir: "/tmp",
    });
    for (const invalid of [
      ["--permission", "never"],
      ["--cache-retention", "2h"],
      ["--json"],
      ["--continue", "--resume", "a"],
      ["doctor", "--json"],
    ]) {
      expect(() => parseCliArgs(invalid)).toThrow(CliUsageError);
    }
  });

  test("rejects unknown commands, unknown flags, and empty values", () => {
    for (const argv of [["serve"], ["--nope"], ["bench", "extra"], ["--lane"], ["--session="]]) {
      expect(() => parseCliArgs(argv)).toThrow(CliUsageError);
    }
  });

  test("resolves lanes, models, and pinned lanes", () => {
    const resolve = (text: string, ...rest: [Parameters<typeof resolveLaneTarget>[1]?, Parameters<typeof resolveLaneTarget>[2]?]) =>
      laneKey(resolveLaneTarget(text, ...rest));
    expect(resolve("gemini")).toBe("gemini");
    expect(resolve("claude-opus-5-6")).toBe("anthropic:claude-opus-5-6");
    expect(resolve("openai:org/model:free")).toBe("openai:org/model:free");
    const cli = { kind: "claude-cli", modelId: "claude-sonnet-5-6" } as const;
    expect(resolve("claude-opus-5-6", [cli], cli)).toBe("claude-cli:claude-opus-5-6");
    const pinned = { kind: "anthropic", modelId: "claude-opus-5-6" } as const;
    expect(resolve("anthropic", [pinned])).toBe("anthropic:claude-opus-5-6");
    expect(() => resolve("mystery")).toThrow("Unknown lane or model");
    expect(() => resolve("sim:mystery")).toThrow("cannot simulate");
    expect(() => resolve("gemini:")).toThrow("Add a model");
  });
});

describe("runCli", () => {
  test("prints help and version", async () => {
    const { text, streams } = capture();
    expect(await runCli(["--help"], streams)).toBe(0);
    expect(text.output).toContain("mh bench [--scenarios S1,S2]");
    expect(await runCli(["--version"], streams)).toBe(0);
    expect(text.output).toEndWith("0.1.0\n");
  });

  test("runs one scenario as JSON", async () => {
    const { text, streams } = capture();
    const argv = ["bench", "--scenarios", "S6", "--no-conformance", "--json"];
    expect(await runCli(argv, streams)).toBe(0);
    const report = JSON.parse(text.output);
    expect(report.passed).toBe(true);
    expect(Object.keys(report.scenarios)).toEqual(["S6"]);
    expect(report.conformance).toBeUndefined();
  });

  test("reports usage errors with exit code 2", async () => {
    const { text, streams } = capture();
    expect(await runCli(["bench", "--scenarios", "S9"], streams)).toBe(2);
    expect(await runCli(["bench", "--arms", ","], streams)).toBe(2);
    expect(await runCli(["--lane", "nope"], streams)).toBe(2);
    expect(await runCli(["--dir", path.join(baseDir, "missing")], streams)).toBe(2);
    for (const argv of [
      ["--model", "nope-model"],
      ["--lane", "sim", "--model", "foo"],
      ["--session", "../x"],
      ["--resume", "missing"],
      ["--continue"],
    ]) {
      expect(await runCli([...argv, "--dir", root], streams)).toBe(2);
    }
    expect(text.error).toContain("--scenarios does not accept S9");
    expect(text.error).toContain('Unknown lane "nope"');
    expect(text.output).toBe("");
  });

  for (const runtime of ["bun", "node"]) {
    test(`starts a piped session under ${runtime}`, () => {
      const result = Bun.spawnSync(
        [runtime, ENTRY, "--dir", root, "--session", "piped"],
        {
          stdin: Buffer.from("hello\n/stats\n/exit\n/help\n"),
          env: { ...process.env, HOME: path.join(baseDir, "home") },
        },
      );
      const text = result.stdout.toString();
      expect(result.stderr.toString()).toBe("");
      expect(result.exitCode).toBe(0);
      expect(text).toContain("Simulated reply");
      expect(text).toContain("KV-cache hit rate:");
      expect(text).toContain("--session piped");
      expect(text).not.toContain("/borrow");
    });
  }
});

describe("ReplSession", () => {
  test("/help lists every command and /exit ends the session", async () => {
    await open();
    const help = await type("/help");
    for (const name of ["branch", "fold", "discard", "tree", "unfold", "switch", "borrow", "compact", "clear", "sessions", "export", "doctor", "stats", "bench", "help", "exit"]) {
      expect(help).toContain(`/${name}`);
    }
    expect(await session.handleLine("/exit")).toBe("exit");
    expect(await session.handleLine("  ")).toBe("continue");
    expect(await type("/wat")).toContain("Unknown command /wat");
  });

  test("/branch, /tree, /unfold, and /stats show a completed branch", async () => {
    await open();
    expect(await type("/stats")).toContain("hit rate:  n/a");
    const branch = await type('/branch look at "a.txt"');
    expect(branch).toContain('branch br_1 opened');
    expect(branch).toContain("branch br_1 inlined");
    const tree = await type("/tree");
    expect(tree).toContain("* sim_1 (api, claude-sonnet-5-6)");
    expect(tree).toMatch(/\[inline\] br_1 look at "a\.txt" \S+ br_1/);
    expect(await type("/unfold br_1 entered BRANCH")).toContain("Entered branch br_1");
    expect(await type("/unfold br_1 --from 4")).not.toContain("L3:");
    expect(await type("/unfold br_1 zebra")).toContain("no match for 'zebra'");
    expect(await type("/unfold ../session.jsonl")).toContain("Invalid artifact ref");
    expect(await type("/unfold")).toContain("Usage: /unfold");
    const stats = await type("/stats");
    expect(stats).toMatch(/hit rate: +\d+\.\d%/);
    expect(stats).toMatch(/Effective cost: +\$0\.0\d+ over 3 requests/);
    expect(stats).toMatch(/\* sim_1 .*likely_warm, ~[1-9]/);
    expect(await type("/branch")).toContain("Usage: /branch");
  });

  test("/unfold prints a working command for the next page", async () => {
    await open();
    const content = Array.from({ length: 2_000 }, (_, index) => `row ${index + 1}`).join("\n");
    const { artifacts } = (await import("../src/api-lane/factory.js")).getSessionServices(session.store);
    await artifacts.writeArtifact({ kind: "output", view: "text", content });
    await artifacts.writeArtifact({ kind: "output", view: "text", content: "x".repeat(20_000) });
    for (const ref of ["out_1", "out_2"]) {
      const seen = new Set<string>();
      let page = await type(`/unfold ${ref}`);
      for (;;) {
        const next = /More: (.*)/.exec(page)?.[1];
        if (!next) break;
        expect(seen.has(next)).toBe(false);
        seen.add(next);
        page = await type(next);
      }
      expect(seen.size).toBeGreaterThan(1);
      if (ref === "out_1") expect(page).toContain("row 2000");
    }
  });

  test("/unfold supports cross-artifact '*' and --fts / --regex flags", async () => {
    await open();
    const { artifacts } = (await import("../src/api-lane/factory.js")).getSessionServices(session.store);
    await artifacts.writeArtifact({
      kind: "output",
      view: "text",
      content: "Failed uploads are retried 6 times before drop.",
    });
    await artifacts.writeArtifact({
      kind: "branch",
      view: "text",
      content: "Export worker listens on port 7391.",
    });

    const cross = await type("/unfold * retry attempts");
    expect(cross).toContain("mode=fts");
    expect(cross).toContain("[out_1:L1]");

    const fts = await type("/unfold out_1 --fts retrying upload");
    expect(fts).toContain("mode=fts");
    expect(fts).toContain("retried 6 times");

    const regex = await type("/unfold br_1 --regex port\\s+\\d+");
    expect(regex).toContain("mode=regex");
    expect(regex).toContain("port 7391");
  });

  test("Ctrl-C pauses a branch and /fold closes it as auto_folded", async () => {
    await openPausedBranch();
    expect(output).toContain("Branch br_1 is paused");
    expect(session.prompt).toBe("mh:sim[br_1 paused]> ");
    expect(await type("/tree")).toContain("[open] br_1 try it");
    expect(await type("/switch claude-cli")).toContain("Branch br_1 is still open");
    expect(await type("/branch again")).toContain("already open");
    expect(await type("/discard  ")).toContain("Usage: /discard <reason>");
    expect(await type("/fold")).toContain("Branch br_1 closed: auto_folded");
    expect(session.prompt).toBe("mh:sim> ");
    expect(await type("/fold")).toContain("No branch is paused");
    expect(await type("continue")).toContain("step 3");
  });

  test("/discard records the reason", async () => {
    await openPausedBranch();
    expect(await type("/discard wrong path")).toContain("reason: wrong path");
    const tree = await type("/tree");
    expect(tree).toMatch(/\[discard\] br_1 try it \S+ br_1/);
    expect(tree).toContain("reason: wrong path");
  });

  test("a paused branch survives a restart", async () => {
    await openPausedBranch();
    await session.close();
    const lines = readFileSync(path.join(session.store.sessionDir, "session.jsonl"), "utf8");
    expect(lines.trimEnd().split("\n").map((line) => JSON.parse(line).seq)).toEqual(
      session.store.getRecords().map((_, index) => index + 1),
    );
    await open();
    expect(session.prompt).toBe("mh:sim[br_1 paused]> ");
    expect(await type("/discard stale")).toContain("closed: discard");
  });

  test("/switch hands over, honours overrides, and returns", async () => {
    await open();
    await type("remember the plan");
    const first = await type("/switch claude-cli");
    expect(first).toContain("Switch Cost Guard: switch sim -> claude-cli: fresh lane + capsule");
    expect(first).toContain("Now on claude-cli_1 (fresh_capsule, cap_1)");
    expect(mocks[0]!.inputs[0]!.capsuleRef).toBe("cap_1");
    expect(await type("/branch goal")).toContain("cannot run on claude-cli_1");
    expect(await type("/tree")).toContain("the vendor CLI holds the transcript");
    expect(await type("/switch claude-cli")).toContain("already active");
    expect(await type("/switch sim --resume")).toContain("Now on sim_1 (resume_delta)");
    const fresh = await type("/switch claude-cli --fresh");
    expect(fresh).toContain("Override: --fresh");
    expect(fresh).toContain("Now on claude-cli_2 (fresh_capsule");
    for (const line of ["/switch", "/switch sim --fresh --resume", "/switch sim --what"]) {
      expect(await type(line)).toContain("Usage: /model");
    }
    expect(await type("/switch mystery")).toContain("Unknown lane or model");
    expect(kinds().filter((kind) => kind === "lane_switch")).toHaveLength(3);
  });

  test("a failed switch or borrow keeps the active lane", async () => {
    await open();
    const failed = await type("/switch claude-cli:broken");
    expect(failed).toContain("error: not signed in");
    expect(failed).toContain("Switch failed; still on sim_1");
    expect(await type("/borrow claude-cli:broken help")).toContain("Borrow failed; still on sim_1");
    expect(session.manager.activeKey).toBe("sim");
    expect(kinds()).not.toContain("lane_switch");
  });

  test("/borrow prints the answer once and returns", async () => {
    await open();
    await type("start");
    const borrowed = await type("/borrow claude-cli review the plan");
    expect(borrowed.split("mock answer")).toHaveLength(2);
    expect(borrowed).toContain("Borrowed answer from claude-cli_1 (cap_1)");
    expect(borrowed).toContain("Returned to sim_1 (resume_delta)");
    expect(mocks[0]!.inputs[0]!.text).toContain("review the plan");
    expect(session.manager.activeKey).toBe("sim");
    expect(await type("/borrow claude-cli")).toContain("Usage: /borrow");
  });

  test("resumes on the lane that was active", async () => {
    await open({ lane: "claude-cli" });
    await type("one");
    await type("/switch sim");
    await session.close();
    await open({ lane: "claude-cli" });
    expect(session.manager.activeKey).toBe("sim");
    expect(session.banner).toContain("use /model claude-cli");
    expect(await type("/switch claude-cli")).toContain("Now on claude-cli_1 (resume_delta)");
  });

  test("a failed fresh lane does not replace the accepted one on resume", async () => {
    await open({ lane: "claude-cli" });
    await type("one");
    await type("/switch sim");
    const failed = { laneId: "claude-cli_2", estimatedTokens: 0, lastActiveAt: 0, lastSeenSeq: 0 };
    session.store.append({
      kind: "lane_create",
      laneId: failed.laneId,
      laneKind: "cli",
      provider: "mock",
      modelId: "claude-sonnet-5-6",
      effort: "",
      systemPrompt: "",
      toolsJson: "[]",
      ttlMs: 1,
      contextBudgetTokens: 1,
    });
    session.store.append({ kind: "lane_update", vendorSessionId: "v", ...failed });
    const tree = await type("/tree");
    expect(tree).toContain("claude-cli_1");
    expect(tree).not.toContain("claude-cli_2");
    await session.close();
    await open();
    expect(await type("/switch claude-cli")).toContain("Now on claude-cli_1 (resume_delta)");
  });

  test("explains the limits of vendor-managed lanes and accepts yolo", async () => {
    await open({ lane: "claude-cli" });
    expect(session.banner).toContain("--permission allow-session");
    await session.close();
    await open({ sessionId: "t", permissionMode: "allow-session" });
    expect(await type("/switch claude-cli")).not.toContain("--permission");
    await session.close();
    await open({ sessionId: "u", permissionMode: "yolo", lane: "claude-cli" });
    expect(session.activeLane.id).toBe("claude-cli_1");
  });

  test.each([
    ["ask", [false, false], 2],
    ["auto-read", [false, false], 0],
    ["allow-session", [true, false], 1],
    ["yolo", [true, true], 0],
  ] as const)("permission mode %s on an API lane", async (permissionMode, applied, asked) => {
    const steps = [
      calls("c1", "edit_file", { path: "edited", oldString: "", newString: "x" }),
      calls("c2", "run_shell", { command: "touch ran" }),
    ];
    const createLane = scripted(() => steps.shift() ?? { stopReason: "end_turn", text: "done" });
    await open({ permissionMode, createLane });
    await type("go");
    expect(["edited", "ran"].map((name) => existsSync(path.join(root, name)))).toEqual([...applied]);
    expect(questions).toHaveLength(asked);
  });

  test("keeps the endpoint of an ollama lane across restarts", async () => {
    const endpoint = "http://127.0.0.1:9/v1";
    await open({ lane: "ollama", modelId: "tiny:1b", endpoint });
    const lane = session.activeLane as ApiLane;
    expect(lane.id).toBe("ollama:tiny:1b_1");
    expect(lane).toMatchObject({ endpoint, contextBudgetTokens: 32_768, provider: "ollama" });
    await session.close();
    await open();
    expect(session.manager.activeKey).toBe("ollama:tiny:1b");
    expect((session.activeLane as ApiLane).endpoint).toBe(endpoint);
  });

  test("OLLAMA_HOST accepts hosts, ports, and URLs", () => {
    const urls = ["", "0.0.0.0", ":9000", "box:80", "https://box/", "::bad::"].map((host) =>
      ollamaBaseUrl({ OLLAMA_HOST: host }),
    );
    expect(urls).toEqual([
      "http://127.0.0.1:11434/v1",
      "http://127.0.0.1:11434/v1",
      "http://127.0.0.1:9000/v1",
      "http://box/v1",
      "https://box/v1",
      "http://127.0.0.1:11434/v1",
    ]);
  });

  test("asks before edits, denies by default, and shows hidden characters", async () => {
    const edit = (id: string, name: string) =>
      calls(id, "edit_file", { path: name, oldString: "", newString: "x\u001b[2Ky" });
    const steps = [edit("c1", "no.txt"), edit("c2", "yes.txt"), edit("c3", "also.txt")];
    await open({
      createLane: scripted(() => steps.shift() ?? { stopReason: "end_turn", text: "done" }),
    });
    answers = [undefined, "a"];
    const text = await type("edit");
    expect(questions).toHaveLength(2);
    expect(questions[0]).toStartWith("Allow? [y] once  [s] session (edit_file:");
    expect(text).toContain("Permission needed edit_file\n  no.txt");
    expect(text).toContain("no.txt +1 -0");
    expect(text).toContain("x\\u001b[2Ky");
    expect(["no.txt", "yes.txt", "also.txt"].map((name) => existsSync(path.join(root, name)))).toEqual([
      false,
      true,
      true,
    ]);
  });

  test("shell permission names the exact command", async () => {
    const steps = [calls("c1", "run_shell", { command: "echo hi" })];
    await open({
      createLane: scripted(() => steps.shift() ?? { stopReason: "end_turn", text: "done" }),
    });
    answers = ["y"];
    const text = await type("go");
    expect(questions).toEqual([
      "Allow? [y] once  [s] session (run_shell:echo hi)  [p] always in this project (echo *)  [n] deny: ",
    ]);
    expect(text).toMatch(/running run_shell echo hi\n/);
    expect(text).toMatch(/ok run_shell .* exit 0/);
  });

  test("keeps project approvals across sessions and lists them", async () => {
    const steps = [
      calls("c1", "run_shell", { command: "echo hi" }),
      calls("c2", "run_shell", { command: "echo again" }),
    ];
    const createLane = scripted(() => steps.shift() ?? { stopReason: "end_turn", text: "done" });
    await open({ createLane });
    answers = ["p"];
    expect(await type("go")).toContain("ok run_shell");
    expect(questions).toHaveLength(1);
    await session.close();
    await open({ sessionId: "second" });
    expect(await type("/permissions")).toContain("1. allow run_shell echo *");
    expect(await type("/permissions remove 1")).toContain("Removed: run_shell echo *");
    expect(await type("/permissions")).not.toContain("echo *");
    expect(await type("/permissions mode yolo")).toContain("Permission mode: yolo");
    expect(await type("/permissions mode nope")).toContain("Usage: /permissions mode");
  });

  test("continues on its own when a background command ends", async () => {
    const seen: string[] = [];
    const steps = [calls("c1", "run_shell", { command: "sleep 1.2; echo built", background: true })];
    await open({
      permissionMode: "yolo",
      createLane: scripted((request) => {
        seen.push(request.nodes.at(-1)!.irView.text);
        return steps.shift() ?? { stopReason: "end_turn", text: "done" };
      }),
    });
    await type("build it");
    expect(await type("/tasks")).toContain("bg_1 running for");
    await new Promise<void>((resolve) => void session.onNotice(resolve));
    output = "";
    await session.runNotices();
    expect(stripAnsi(output)).toContain("bg_1 exited with code 0");
    expect(seen.at(-1)).toContain("the user did not type this");
    expect(seen.at(-1)).toContain("built");
    expect(session.hasNotices).toBe(false);
  });

  test("/compact, /export, /cost, and /sessions work on the current session", async () => {
    await open();
    expect(await type("/compact")).toContain("Nothing to compact yet");
    await type("remember the plan");
    expect(await type("/compact the plan")).toContain("The full history is in ep_1");
    expect(await type("/cost")).toContain("Effective cost:");
    expect(await type("/sessions")).toContain("s  remember the plan");
    expect(await type("/export notes.md")).toContain("Check it for secrets");
    expect(readFileSync(path.join(root, "notes.md"), "utf8")).toContain("## User\n\nremember the plan");
    expect(await type("/export notes.md")).toContain("already exists");
    await type("/model claude-cli");
    expect(session.manager.activeKey).toBe("claude-cli");
    expect(await type("/compact")).toContain("cannot run on claude-cli_1");
  });

  test("/clear and /resume ask for another session", async () => {
    await open({ modelId: "gpt-5-6", lane: "sim" });
    expect(await session.handleLine("/clear")).toMatchObject({ lane: "sim", modelId: "gpt-5-6" });
    expect(await type("/resume s")).toContain("already open");
    expect(await type("/resume ../s")).toContain("No earlier session mentions ../s");
    expect(await type("/resume missing")).toContain("No earlier session mentions missing");
    await session.close();
    await open({ sessionId: "other" });
    expect(await session.handleLine("/resume s")).toMatchObject({ sessionId: "s" });
  });

  test("gives instructions to every lane", async () => {
    const instructions = {
      text: "Use tabs.",
      sources: ["AGENTS.md"],
      warnings: ["MEMORY.md: odd"],
      isTruncated: false,
    };
    const seen: (string | undefined)[] = [];
    const createLane = (request: CreateLaneRequest): Lane => {
      seen.push(request.instructions);
      return mockLane(request);
    };
    await open({ instructions, createLane });
    expect(session.banner).toContain("Instructions from AGENTS.md.");
    expect(session.banner).toContain("Instructions: MEMORY.md: odd");
    await type("/switch claude-cli");
    expect(seen).toEqual(["Use tabs.", "Use tabs."]);
  });

  test("/bench passes the chosen scenarios to the runner", async () => {
    const seen: (EvalSuiteOptions | undefined)[] = [];
    await open({
      runEval: async (options) => {
        seen.push(options);
        return { scenarios: {}, passed: true };
      },
    });
    expect(await type("/bench s1, S6")).toContain("Overall: **PASS**");
    await type("/bench");
    expect(seen.map((options) => options?.scenarios)).toEqual([["S1", "S6"], undefined]);
    expect(seen[0]!.signal!.aborted).toBe(false);
  });

  test("Ctrl-C cancels a running benchmark", async () => {
    await open({
      runEval: async (options) => {
        expect(session.interrupt()).toBe("aborted");
        options!.signal!.throwIfAborted();
        return { scenarios: {}, passed: true };
      },
    });
    const text = await type("/bench");
    expect(text).toContain("Benchmark cancelled.");
    expect(text).not.toContain("Overall");
  });

  test("releases the session lock when opening fails", async () => {
    await expect(open({ modelId: "mystery" })).rejects.toThrow("Unknown lane or model");
    await open();
    expect(session.manager.activeKey).toBe("sim");
  });
});

function terminal() {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => undefined });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 30 });
  let written = "";
  output.on("data", (chunk) => (written += String(chunk)));
  const waitFor = async (needle: string, from = 0) => {
    while (!stripAnsi(written).slice(from).includes(needle)) await Bun.sleep(5);
  };
  return { streams: { input, output }, waitFor, text: () => stripAnsi(written) };
}

describe("terminal session", () => {
  let savedTerm: string | undefined;
  beforeEach(() => {
    savedTerm = process.env["TERM"];
    process.env["TERM"] = "xterm-256color";
  });
  afterEach(() => {
    if (savedTerm === undefined) delete process.env["TERM"];
    else process.env["TERM"] = savedTerm;
  });

  test("steers a running turn, shows the footer, and starts over", async () => {
    const { streams, waitFor, text } = terminal();
    const prompts: string[] = [];
    let step = 0;
    const createLane = scripted((request) => {
      step += 1;
      prompts.push(request.nodes.at(-1)!.irView.text);
      if (step > 1) return { stopReason: "end_turn", text: `reply **${step}**` };
      streams.input.write("use tabs\r/stats\r");
      return calls("c1", "run_shell", { command: "sleep 0.1" });
    });
    const done = runRepl({ projectRoot: root, homeDir: baseDir, permissionMode: "ask", createLane }, streams);
    await waitFor("sonnet 5.6 ❯ ");
    streams.input.write("go\r");
    await waitFor("May I run?");
    await Bun.sleep(200);
    streams.input.write("y");
    await waitFor("◉ This session");
    await waitFor("reply 2");
    expect(prompts).toEqual(["go", "use tabs"]);
    expect(text()).toContain("├─❯ use tabs");
    expect(text()).toContain("reply 2");
    expect(text()).toMatch(/╰─ ━*╌* \d+% +warm/);
    const before = text().length;
    streams.input.write("/clear\r");
    await waitFor("MemoryHarness", before);
    streams.input.write("\x03");
    await waitFor("Press Ctrl-C again", before);
    streams.input.write("\x03");
    expect(await done).toBe(130);
    expect(readFileSync(path.join(baseDir, ".memoryharness", "history"), "utf8")).toContain("use tabs");
  });

  test("asks before an expensive switch unless a strategy is given", async () => {
    const { streams, waitFor, text } = terminal();
    const done = runRepl(
      { projectRoot: root, homeDir: baseDir, permissionMode: "ask", createLane: mockLane, switchConfirmTokens: 0 },
      streams,
    );
    await waitFor("sonnet 5.6 ❯ ");
    streams.input.write("/switch claude-cli\r");
    await waitFor("uncached tokens? [y/N]");
    streams.input.write("n\r");
    await waitFor("Cancelled; still on sim_1");
    streams.input.write("/switch claude-cli --fresh\r");
    await waitFor("⇄ now on ");
    expect(text().split("[y/N]")).toHaveLength(2);
    process.emit("SIGTERM", "SIGTERM");
    expect(await done).toBe(143);
  });
});

test("commands without an argument open a menu", async () => {
  const savedTerm = process.env["TERM"];
  process.env["TERM"] = "xterm-256color";
  try {
    const { streams, waitFor, text } = terminal();
    const done = runRepl(
      {
        projectRoot: root,
        homeDir: baseDir,
        permissionMode: "ask",
        createLane: mockLane,
        findModels: async () => [
          { kind: "sim", modelId: "claude-sonnet-5-6" },
          { kind: "claude-cli", modelId: "claude-opus-5-6", detail: "the big one" },
        ],
      },
      streams,
    );
    await waitFor("sonnet 5.6 ❯ ");
    streams.input.write("hello\r");
    await waitFor("╰─ ");
    let from = text().length;
    streams.input.write("/model\r");
    await waitFor("Switch to which model?", from);
    await waitFor("● sim:claude-sonnet-5-6", from);
    streams.input.write("big");
    await Bun.sleep(30);
    streams.input.write("\r");
    await waitFor("now on opus 5.6", from);
    expect(mocks[0]!.inputs[0]!.text).toContain("wait for the user's next message");
    from = text().length;
    streams.input.write("/borrow\r");
    await waitFor("Borrow which model for one task?", from);
    await waitFor("sim:claude-sonnet-5-6", from);
    expect(text().slice(from)).not.toContain("claude-cli:claude-opus-5-6");
    streams.input.write("\r");
    await waitFor("What should sim:claude-sonnet-5-6 do?", from);
    streams.input.write("name a colour\r");
    await waitFor("⇄ sonnet 5.6 works on it in the background", from);
    await waitFor("opus 5.6 ❯", from);
    await waitFor("⇄ sonnet 5.6 answers  ag_1", from);
    from = text().length;
    streams.input.write("/permissions\r");
    await waitFor("What may the model do?", from);
    streams.input.write("\x1b[B\r");
    await waitFor("opus 5.6 auto-read ❯", from);
    from = text().length;
    streams.input.write("/permissions\r");
    await waitFor("What may the model do?", from);
    await Bun.sleep(30);
    streams.input.write("\x1b");
    await Bun.sleep(100);
    streams.input.write("/help\r");
    await waitFor("◉ Conversation", from);
    process.emit("SIGTERM", "SIGTERM");
    expect(await done).toBe(143);
  } finally {
    if (savedTerm === undefined) delete process.env["TERM"];
    else process.env["TERM"] = savedTerm;
  }
});

test("a switch in the middle of a task tells the new model to continue it", async () => {
  await open({ createLane: (request) => (request.kind === "sim" ? scripted(() => {
    throw new Error("the model went away");
  })!(request) : mockLane!(request)) });
  await type("build it");
  await type("/model claude-cli");
  expect(mocks[0]!.inputs[0]!.text).toContain("Continue the task");
});

test("Ctrl-C aborts a waiting permission prompt without applying the edit", async () => {
  const { text, streams } = capture();
  const waitFor = async (needle: string) => {
    while (!text.output.includes(needle)) await Bun.sleep(5);
  };
  const steps = [calls("c1", "edit_file", { path: "new.txt", oldString: "", newString: "x" })];
  const done = runRepl(
    {
      projectRoot: root,
      baseDir: path.join(baseDir, "home"),
      permissionMode: "ask",
      createLane: scripted(() => steps.shift() ?? { stopReason: "end_turn", text: "resumed" }),
    },
    streams,
  );
  await waitFor("mh:sim> ");
  streams.input.write("edit\n");
  await waitFor("Allow?");
  process.emit("SIGINT");
  await waitFor("Interrupted.");
  expect(existsSync(path.join(root, "new.txt"))).toBe(false);
  streams.input.write("go on\n");
  await waitFor("resumed");
  streams.input.end("/exit\n");
  await done;
  expect(text.output).toContain("Session saved.");
});

test("the model's question reaches the user and the answer reaches the model", async () => {
  const replies: string[] = [];
  answers = ["2"];
  await open({
    createLane: scripted(({ nodes }) => {
      const result = nodes.at(-1)?.irView.toolResults?.[0];
      if (result) {
        replies.push(result.content);
        return { stopReason: "end_turn", text: "ok" };
      }
      const options = [{ label: "Postgres" }, { label: "SQLite" }];
      return calls("q1", "question", { questions: [{ question: "Which database?", options }] });
    }),
  });
  const shown = await type("set up storage");
  expect(shown).toContain("Which database?");
  expect(shown).toContain("2. SQLite");
  expect(replies).toEqual(["The user answered:\n\nWhich database?\n- SQLite"]);
});

test("@file and !command reach the model with the next prompt only", async () => {
  const prompts: string[] = [];
  await open({
    createLane: scripted(({ nodes }) => {
      prompts.push(nodes.at(-1)!.irView.text);
      return { stopReason: "end_turn", text: "ok" };
    }),
  });
  writeFileSync(path.join(root, "a.txt"), "alpha\nbeta\n");
  expect(await type("!cat a.txt; exit 4")).toBe("alpha\nbeta\n[exit code 4]\n");
  expect(await type("explain @a.txt:2")).toContain("Attached @a.txt:2");
  await type("thanks");
  expect(prompts[0]).toContain("$ cat a.txt; exit 4\nalpha\nbeta");
  expect(prompts[0]).toContain('<file path="a.txt" lines="2-2">\nbeta\n</file>');
  expect(prompts[0]).toEndWith("\n\nexplain @a.txt:2");
  expect(prompts[1]).toBe("thanks");
  const users = session.store
    .getRecords()
    .flatMap((record) => (record.kind === "turn_event" && record.type === "user" ? [record.text] : []));
  expect(users).toEqual(["explain @a.txt:2", "thanks"]);
});

test("/effort shows, switches, validates, and persists reasoning effort", async () => {
  const seenEfforts: string[] = [];
  const createLane = scripted(({ effort }) => {
    seenEfforts.push(effort);
    return { stopReason: "end_turn", text: `ok (${effort})` };
  });
  await open({ createLane });
  expect(await type("/effort")).toContain("Effort: high");
  await type("first");
  expect((await type("/effort low")).trim()).toBe("Effort: low");
  await type("second");
  expect((await type("/effort xhigh")).trim()).toBe("Effort: xhigh");
  expect(await type("/effort bogus")).toContain("Usage: /effort");
  expect(seenEfforts).toEqual(["high", "low"]);
  await session.close();
  await open({ createLane });
  expect(await type("/effort")).toContain("Effort: xhigh");
  await type("third");
  expect(seenEfforts).toEqual(["high", "low", "xhigh"]);
});

test("--effort parses valid effort levels and rejects invalid ones", () => {
  expect(parseCliArgs(["--effort", "low"])).toMatchObject({ command: "repl", effort: "low" });
  expect(() => parseCliArgs(["--effort", "turbo"])).toThrow(CliUsageError);
});
