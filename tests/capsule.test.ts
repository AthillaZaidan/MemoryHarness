import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileArtifactStore } from "../src/core/artifact-store.js";
import {
  CapsuleCompiler,
  HARNESS_TEXT_PREFIX,
  SETTLED_SWITCH_TEXT,
  type CompileCapsuleOptions,
} from "../src/core/capsule.js";
import { FileSessionStore } from "../src/core/session-store.js";
import { executeUnfold } from "../src/core/unfold.js";
import type { BranchExit, SnapshotDiffResult, TurnEventRecord } from "../src/core/types.js";
import { FakeSnapshotService } from "./support/fakes.js";

const compiler = new CapsuleCompiler();
let baseDir: string;
let store: FileSessionStore;
let artifacts: FileArtifactStore;
let snapshots: FakeSnapshotService;

const event = (
  type: TurnEventRecord["type"],
  fields: Partial<TurnEventRecord> = {},
  laneId = "a",
) => store.append({ kind: "turn_event", laneId, turnId: "t", type, ...fields });
const snapshot = (snapshotId: string) =>
  store.append({ kind: "snapshot_record", snapshotId, isGitRepo: true });
const output = (content: string, view: "text" | "json_pretty" = "text", exitCode = 0) =>
  artifacts.writeArtifact({ kind: "output", view, content, tool: "run_shell", command: "gen", exitCode });
const close = (exit: BranchExit, summary: string, extra: { reason?: string; diffArtifactRef?: string } = {}) =>
  store.append({
    kind: "branch_close",
    branchId: "br_1",
    laneId: "a",
    exit,
    exitSnapshotId: "snap_1",
    renderedRef: "br_1",
    rendererVersion: 1,
    summary,
    trunkResultNodeId: "n",
    ...extra,
  });
const compile = (options: Partial<CompileCapsuleOptions> = {}) =>
  compiler.compileCapsule({ store, artifacts, snapshots, targetKind: "api", ...options });

function open(isGitRepo: boolean): void {
  store = FileSessionStore.open({
    projectRoot: path.join(baseDir, "work"),
    baseDir,
    isGitRepo,
    sessionId: isGitRepo ? "git" : "plain",
  });
  artifacts = new FileArtifactStore(store);
}

beforeEach(() => {
  baseDir = mkdtempSync(path.join(tmpdir(), "mh-capsule-"));
  mkdirSync(path.join(baseDir, "work"));
  open(true);
  snapshots = new FakeSnapshotService();
});

afterEach(async () => {
  await store.close();
  rmSync(baseDir, { recursive: true, force: true });
});

async function seedSession(): Promise<void> {
  snapshot("snap_0");
  event("user", { text: "Never touch  legacy/ (see out_1)" });
  event("tool_call", { toolCallId: "c1", toolName: "run_shell", toolArgs: { command: "bun test" } });
  await output("failed\n", "text", 1);
  event("tool_result", { toolCallId: "c1", toolResult: "[out_1]", isError: true, artifactRefs: ["out_1"] });
  event("tool_call", { toolCallId: "c2", toolName: "run_shell", toolArgs: { command: "ls" } });
  event("tool_result", { toolCallId: "c2", toolResult: "a.txt", isError: false });
  await artifacts.writeArtifact({ kind: "branch", view: "text", content: "branch\n" });
  close("fold", "findings: token expiry, evidence out_1:3");
  close("discard", "long text", { reason: "mocking fails", diffArtifactRef: "out_1" });
  event("assistant_text", { text: "Next I will patch auth." });
  event("user", { text: "Fix the login bug" });
  event("user", { text: `${HARNESS_TEXT_PREFIX}Borrowed answer` });
  snapshots.changedFiles = ["src/auth.ts"];
  snapshots.unifiedDiff = "-old\n+new\n";
}

describe("compileCapsule", () => {
  test("compiles every section for an api target and persists it", async () => {
    await seedSession();
    const seq = store.getLastSeq();
    const capsule = await compile();
    expect(capsule).toMatchObject({
      ref: "cap_1",
      compiledAtSeq: seq,
      objective: "Fix the login bug",
      constraints: ["Never touch  legacy/ (see out_1)"],
      foldSummaries: ["br_1 (fold): findings: token expiry, evidence out_1:3"],
      negativeMemory: ["mocking fails (discarded br_1, files NOT reverted, patch out_1)"],
      changedFiles: ["src/auth.ts"],
      diffRef: "out_2",
      recentCommands: ['"bun test" exit=1 -> out_1', '"ls" exit=0'],
      recallRefs: ["out_1", "br_1", "out_2"],
    });
    expect(capsule.modelSection).toBeUndefined();
    expect(capsule.cliRenderedText).toBeUndefined();
    for (const expected of ["Next I will patch auth.", "Diff: out_2", "unfold({ ref })"]) {
      expect(capsule.text).toContain(expected);
    }
    expect(capsule.text).not.toContain(store.sessionDir);
    expect(artifacts.get("cap_1")).toMatchObject({ kind: "capsule", view: "text", relPath: "outputs/cap_1.txt" });
    expect(await artifacts.readViewText("cap_1")).toBe(capsule.text);
  });

  test("carries what earlier turns concluded, and skips the greeting of a handoff", async () => {
    event("user", { text: "Why did the jobs fail?" });
    event("assistant_text", { text: "Let me look." });
    event("assistant_text", { text: "HERON-12 runs 4750 ms ahead." });
    event("user", { text: "Name two designs" });
    event("assistant_text", { text: "Linear is simple, exponential backs off faster." });
    event("user", { text: SETTLED_SWITCH_TEXT }, "b");
    event("assistant_text", { text: "Ready." }, "b");
    const { text, recallRefs } = await compile();
    expect(text).toContain('- "Why did the jobs fail?" (out_1:1-7) -> HERON-12 runs 4750 ms ahead.');
    expect(text).toContain("## Last assistant message\nLinear is simple, exponential backs off faster.\n(turn: out_1:9-13)");
    expect(text).not.toContain("Let me look.");
    expect(text).not.toContain("Ready.");
    expect(recallRefs).toEqual([]);
  });

  test("lists every turn with its lines when the answers do not fit", async () => {
    for (let index = 0; index < 30; index += 1) {
      event("user", { text: `Question ${index}` });
      event("assistant_text", { text: `Answer ${index} ${"x".repeat(1_000)}` });
    }
    const { text, recallRefs } = await compile();
    expect(text).toContain('- "Question 0" (out_1:1-5)\n');
    expect(text).toMatch(/- "Question 28" \(out_1:169-173\) -> Answer 28 /);
    expect(text).not.toContain("Answer 0 ");
    expect(text.length).toBeLessThan(18_000);
    expect(recallRefs).toEqual([]);
    for (let index = 30; index < 600; index += 1) event("user", { text: `Question ${index}` });
    const long = await compile();
    expect(long.text).toMatch(/- \(\d+ earlier turns omitted, see out_2:1-\d+\)/);
    expect(long.text.length).toBeLessThan(35_000);
  });

  test("points at the exact lines of a turn, with its tool calls and results", async () => {
    await output("stored\n");
    event("user", { text: "Read\nthe log" });
    event("tool_call", { toolCallId: "c1", toolName: "read_file", toolArgs: { path: "a.log" } });
    event("tool_result", { toolCallId: "c1", toolResult: "one\r\n\u001b[31mHERON-12\u001b[0m\n", isError: false });
    event("tool_call", { toolCallId: "c2", toolName: "read_file", toolArgs: { path: "b.log" } });
    event("tool_result", { toolCallId: "c2", toolResult: "digest", isError: true, artifactRefs: ["out_1"] });
    event("tool_call", { toolCallId: "c3", toolName: "run_shell", toolArgs: { command: "ls" } });
    event("assistant_text", { text: "Found it." });
    event("user", { text: "Thanks" });
    event("assistant_text", { text: "Sure." });
    const { text } = await compile();
    const [, start, end] = /"Read the log" \(out_2:(\d+)-(\d+); read_file x2, run_shell\)/.exec(text)!;
    const { content } = await executeUnfold(artifacts, {
      ref: "out_2",
      startLine: Number(start),
      endLine: Number(end),
    });
    for (const expected of [
      "=== turn 1 on a ===",
      'tool read_file {"path":"a.log"}: ok',
      "HERON-12",
      'tool read_file {"path":"b.log"}: error, output stored in out_1',
      'tool run_shell {"command":"ls"}: (no recorded result)',
      "assistant: Found it.",
    ]) {
      expect(content).toContain(expected);
    }
    expect(content).not.toContain("digest");
    expect(content).not.toContain("Thanks");
  });

  test("keeps one conversation file until something new is said", async () => {
    event("user", { text: "Hi" });
    event("assistant_text", { text: "Hello." });
    expect((await compile()).text).toContain("(turn: out_1:1-5)");
    expect((await compile()).text).toContain("(turn: out_1:1-5)");
    event("user", { text: "More" });
    event("assistant_text", { text: "Sure." });
    const { text, recallRefs } = await compile();
    expect(text).toContain("(turn: out_2:7-11)");
    expect(text).not.toContain("out_1");
    expect(recallRefs).toEqual([]);
  });

  test("gives cli targets the path and lines of the conversation file", async () => {
    event("user", { text: "Hi" });
    event("assistant_text", { text: "Hello." });
    const { text } = await compile({ targetKind: "cli" });
    expect(text).toContain(`(turn: ${artifacts.resolveSafePath("out_1")}:1-5)`);
    expect(text).toContain("straight from that file");
  });

  test("renders absolute paths for cli targets and leaves user text verbatim", async () => {
    await seedSession();
    const { text, cliRenderedText } = await compile({ targetKind: "cli" });
    const outputPath = artifacts.resolveSafePath("out_1");
    expect(cliRenderedText).toBe(text);
    expect(text).toContain("Never touch  legacy/ (see out_1)");
    expect(text).toContain(`evidence ${outputPath}:3`);
    expect(text).toContain(`"bun test" exit=1 -> ${outputPath}`);
    expect(text).toContain(artifacts.resolveSafePath("br_1"));
    expect(text).not.toContain("unfold(");
    expect(text.replace("(see out_1)", "")).not.toMatch(/(?<![\w/])(?:out|br)_\d/);
    expect(readFileSync(outputPath, "utf8")).toBe("failed\n");
  });

  test("drops json_pretty line citations for cli targets only", async () => {
    await output('{"a":[1,2]}', "json_pretty");
    await output("one\ntwo\n");
    close("fold", "see out_1:4-5, out_1 (L3), out_1 lines 2-3 and out_2:2");
    const json = artifacts.resolveSafePath("out_1");
    const plain = artifacts.resolveSafePath("out_2");
    const cli = await compile({ targetKind: "cli" });
    expect(cli.text).toContain(`see ${json}, ${json}, ${json} and ${plain}:2`);
    expect(cli.text).toContain(`${json} output "gen" exit=0 (raw JSON, 11 bytes)`);
    expect((await compile()).text).toContain("see out_1:4-5");
  });

  test("uses a valid enrichment and falls back on every kind of failure", async () => {
    await seedSession();
    const modelSection = { goal: "g", decisions: ["d"], rejected: ["r"], nextStep: "n" };
    const enriched = await compile({ optionalModelEnrichment: async () => modelSection });
    expect(enriched.modelSection).toEqual(modelSection);
    expect(enriched.text).toContain("Next step: n");
    const failures: NonNullable<CompileCapsuleOptions["optionalModelEnrichment"]>[] = [
      async () => Promise.reject(new Error("rate limited")),
      () => {
        throw new Error("sync");
      },
      () => new Promise(() => {}),
      async () => ({ goal: 1 }) as never,
      async () => undefined,
    ];
    const texts = new Set<string>();
    snapshots.unifiedDiff = "";
    for (const optionalModelEnrichment of [undefined, ...failures]) {
      const capsule = await compile({ optionalModelEnrichment, enrichmentTimeoutMs: 5 });
      expect(capsule.modelSection).toBeUndefined();
      texts.add(capsule.text);
    }
    expect(texts.size).toBe(1);
  });

  test("keeps constraint messages when the history exceeds the budget", async () => {
    event("user", { text: "You must keep the public API stable" });
    for (let index = 0; index < 30; index += 1) event("user", { text: `${index} ${"x".repeat(1_000)}` });
    event("user", { text: "go" });
    const { constraints, objective, text } = await compile();
    expect(objective).toBe("go");
    expect(constraints[0]).toMatch(/^\(\d+ user messages omitted/);
    expect(constraints).toContain("You must keep the public API stable");
    expect(text.length).toBeLessThan(16_000);
  });

  test("unwraps /branch prompts into the goal the user typed", async () => {
    const wrap = (goal: string) =>
      `Explore this in a separate branch, then fold the findings or discard the attempt.\nCall branch({ goal: ${JSON.stringify(goal)} }) as your only tool call.`;
    const goal = 'try "b.txt" }) as\nwell';
    event("user", { text: wrap("first idea") });
    event("user", { text: wrap(goal) });
    const capsule = await compile();
    expect(capsule.objective).toBe(goal);
    expect(capsule.constraints).toEqual(["first idea"]);
    expect(capsule.text).not.toContain("as your only tool call");
    const delta = await compiler.compileDelta({
      store,
      artifacts,
      snapshots,
      targetKind: "api",
      sinceSeq: 0,
    });
    expect(delta.text).toContain("user: first idea");

    const malformed = 'Explore this in a separate branch. Call branch({ goal: "\\x" }) as your only tool call.';
    event("user", { text: malformed });
    expect((await compile()).objective).toBe(malformed);
  });

  test("survives an empty session and a broken snapshot service", async () => {
    expect((await compile()).objective).toBe("");
    snapshot("snap_0");
    snapshots.failNext = true;
    const capsule = await compile();
    expect(capsule.changedFiles).toEqual(["unknown"]);
    expect(capsule.diffRef).toBeUndefined();
  });

  test("reports unknown changes after cli turns in a non-git workspace", async () => {
    await store.close();
    open(false);
    snapshot("snap_0");
    store.append({
      kind: "lane_create",
      laneId: "cli",
      laneKind: "cli",
      provider: "p",
      modelId: "m",
      effort: "",
      systemPrompt: "",
      toolsJson: "[]",
      ttlMs: 1,
      contextBudgetTokens: 1,
    });
    snapshots.changedFiles = ["a.txt"];
    expect((await compile()).changedFiles).toEqual(["a.txt"]);
    event("assistant_text", { text: "edited" }, "cli");
    const capsule = await compile();
    expect(capsule.changedFiles).toEqual(["unknown"]);
    expect(capsule.text).toContain("unknown (tracked edits: a.txt)");
  });
});

describe("compileDelta", () => {
  test("covers only later records and the requested snapshot window", async () => {
    await seedSession();
    const sinceSeq = store.getLastSeq();
    const seen: string[] = [];
    snapshots.diff = async (entry, exit): Promise<SnapshotDiffResult> => {
      seen.push(entry);
      return {
        entrySnapshotId: entry,
        exitSnapshotId: exit,
        isGitRepo: true,
        changedFiles: ["b.ts"],
        unknownChanges: false,
        unifiedDiff: "+b\n",
        caveats: [],
      };
    };
    event("user", { text: "new request" }, "b");
    event("assistant_text", { text: "own words" }, "a");
    await output("later\n");
    close("fold", "newer finding");
    const toSeq = store.getLastSeq();
    const delta = await compiler.compileDelta({
      store,
      artifacts,
      snapshots,
      targetKind: "api",
      sinceSeq,
      sinceSnapshotId: "snap_9",
      excludeLaneIds: ["a"],
    });
    expect(seen).toEqual(["snap_9"]);
    expect(delta).toMatchObject({
      sinceSeq,
      toSeq,
      changedFiles: ["b.ts"],
      diffRef: "out_3",
      turnEventsCount: 1,
      branchCloses: [],
      recallRefs: ["out_2", "out_3"],
    });
    expect(delta.text).toContain("user: new request");
    expect(delta.text).toMatch(/- "new request" \(out_4:\d+-\d+\)/);
    expect(delta.text).not.toContain("own words");
    expect(delta.text).not.toContain("Fix the login bug");
    const full = await compiler.compileDelta({
      store,
      artifacts,
      snapshots,
      targetKind: "cli",
      sinceSeq,
    });
    expect(full.branchCloses).toEqual(["br_1 (fold): newer finding"]);
    expect(full.text).toContain(artifacts.resolveSafePath("out_2"));
  });

  test("previews without writing to the session", async () => {
    await seedSession();
    writeFileSync(path.join(baseDir, "work", "x"), "x");
    const seq = store.getLastSeq();
    const sources = { store, artifacts, snapshots, targetKind: "api" as const };
    snapshots.capture = async () => {
      throw new Error("previews must not capture");
    };
    expect(await compiler.previewCapsuleText(sources)).toContain("src/auth.ts");
    expect(await compiler.previewDeltaText({ ...sources, sinceSeq: 0 })).toContain("Commands");
    expect(store.getLastSeq()).toBe(seq);
  });
});
