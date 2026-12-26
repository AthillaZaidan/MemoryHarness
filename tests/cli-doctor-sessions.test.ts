import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RunCommand } from "../src/cli/detect-lane.js";
import {
  canWriteDirectory,
  renderDoctorReport,
  runDoctor,
  type DoctorOptions,
} from "../src/cli/doctor.js";
import { ExportExistsError, exportSession, renderTranscript } from "../src/cli/export.js";
import {
  findLatestSession,
  formatAge,
  listSessions,
  readSessionRecords,
  renderSessionList,
} from "../src/cli/sessions.js";
import { searchSessions } from "../src/cli/session-search.js";
import { detectTermCaps } from "../src/cli/ui/caps.js";
import { FileSessionStore, resolveSessionDir } from "../src/core/session-store.js";
import type { SessionRecordInput } from "../src/core/types.js";

const REPOSITORY = path.join(import.meta.dir, "..");
const caps = detectTermCaps({ stream: {}, env: { LANG: "en_US.UTF-8" } });
let base: string;
let baseDir: string;
let projectRoot: string;

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "mh-doctor-"));
  baseDir = path.join(base, "state");
  projectRoot = path.join(base, "project");
  mkdirSync(projectRoot);
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

const lane = (laneId: string, modelId: string): SessionRecordInput => ({
  kind: "lane_create",
  laneId,
  laneKind: "api",
  provider: "test",
  modelId,
  effort: "high",
  systemPrompt: "",
  toolsJson: "[]",
  ttlMs: 1,
  contextBudgetTokens: 1,
});

const turn = (
  laneId: string,
  turnId: string,
  event: Partial<Extract<SessionRecordInput, { kind: "turn_event" }>>,
): SessionRecordInput => ({ kind: "turn_event", laneId, turnId, type: "user", ...event });

function openStore(sessionId: string, time: number, records: SessionRecordInput[]) {
  const clock = { now: () => time };
  const store = FileSessionStore.open({ projectRoot, baseDir, sessionId, clock });
  for (const record of records) store.append(record);
  return store;
}

describe("sessions", () => {
  test("lists used sessions, newest first, without taking the lock", async () => {
    const active = openStore("newest", 3_000, [
      lane("anthropic_1", "claude-a"),
      lane("gemini_2", "gemini-b"),
      turn("anthropic_1", "t1", { text: "Fix\n the \x1b[31mbug" }),
      turn("anthropic_1", "t1", { type: "assistant_text", text: "ok" }),
      {
        kind: "lane_switch",
        fromLaneId: "anthropic_1",
        toLaneId: "gemini_2",
        mode: "switch",
        lastSeenSeq: 1,
        snapshotId: "s",
      },
      turn("gemini_2", "t2", { text: "again" }),
    ]);
    await openStore("older", 2_000, [turn("sim", "t1", { text: "hello" })]).close();
    await openStore("empty", 9_000, [lane("sim", "m")]).close();
    const logPath = path.join(resolveSessionDir(projectRoot, "newest", baseDir), "session.jsonl");
    appendFileSync(logPath, '{"schemaVersion":1,"kind":"turn_ev');
    mkdirSync(resolveSessionDir(projectRoot, "no-log", baseDir));
    const before = readFileSync(logPath, "utf8");

    const sessions = listSessions({ projectRoot, baseDir });
    expect(sessions).toEqual([
      {
        sessionId: "newest",
        title: "Fix the bug",
        updatedAt: new Date(3_000).toISOString(),
        lane: "gemini",
        modelId: "gemini-b",
        turns: 2,
      },
      expect.objectContaining({ sessionId: "older", lane: undefined, turns: 1 }),
    ]);
    expect(findLatestSession({ projectRoot, baseDir })?.sessionId).toBe("newest");
    expect(readFileSync(logPath, "utf8")).toBe(before);
    expect(renderSessionList(sessions, { caps, now: 3_000 + 7_200_000 }).split("\n")).toEqual([
      "newest  Fix the bug",
      "  2h ago · 2 turns · gemini/gemini-b",
      "older  hello",
      "  2h ago · 1 turn",
    ]);
    await active.close();
  });

  test("finds a session by words in its messages, answers, agent reports and edited files", async () => {
    await openStore("phrase", 1_000, [
      turn("sim", "t1", { text: "clean up" }),
      turn("sim", "t1", { type: "assistant_text", text: `${"intro ".repeat(20)}The refresh token expired too early.` }),
    ]).close();
    await openStore("spread", 2_000, [
      turn("sim", "t1", { text: "the token is wrong" }),
      turn("sim", "t1", { type: "tool_call", toolName: "edit_file", toolCallId: "c", toolArgs: { path: "src/refresh.ts" } }),
    ]).close();
    await openStore("noise", 3_000, [
      turn("sim", "t1", { text: "refresh" }),
      turn("sim", "t1", { type: "tool_result", toolCallId: "c", toolResult: "token" }),
    ]).close();
    const find = (words: string) => searchSessions(words, { projectRoot, baseDir });
    const found = find("Refresh  TOKEN");
    expect(found.map(({ sessionId }) => sessionId)).toEqual(["phrase", "spread"]);
    expect(found[0]!.snippet).toMatch(/^….*The refresh token expired too early\.$/);
    expect(renderSessionList(found, { caps, now: 1_000 })).toContain("refresh token expired");
    expect(find("nowhere")).toEqual([]);
    expect(find("  ")).toEqual([]);
  });

  test("handles a project with no sessions", () => {
    expect(listSessions({ projectRoot, baseDir })).toEqual([]);
    expect(findLatestSession({ projectRoot, baseDir })).toBeUndefined();
    expect(renderSessionList([], { caps })).toBe("No sessions for this project yet.");
    expect(existsSync(baseDir)).toBe(false);
  });

  test("formats ages", () => {
    const now = Date.parse("2026-12-22T00:00:00Z");
    expect(formatAge("2026-12-21T23:59:30Z", now)).toBe("just now");
    expect(formatAge("2026-12-21T23:15:00Z", now)).toBe("45m ago");
    expect(formatAge("2026-12-19T00:00:00Z", now)).toBe("3d ago");
    expect(formatAge("", now)).toBe("unknown");
  });
});

describe("export", () => {
  async function records(result = "a ``` fence\x1b[2J") {
    const store = openStore("s1", 1_000, [
      lane("anthropic_1", "claude-a"),
      turn("anthropic_1", "t1", { text: "Run it" }),
      turn("anthropic_1", "t1", {
        type: "tool_call",
        toolName: "run_shell",
        toolCallId: "c1",
        toolArgs: { command: "ls" },
      }),
      turn("anthropic_1", "t1", {
        type: "tool_result",
        toolCallId: "c1",
        toolResult: result,
        isError: true,
        artifactRefs: ["out_1"],
      }),
      turn("anthropic_1", "t1", { type: "assistant_text", text: "Done." }),
      turn("anthropic_1", "t1", { type: "turn_end", text: "max_tokens" }),
    ]);
    await store.close();
    return readSessionRecords(store.sessionDir);
  }

  test("renders the transcript as Markdown", async () => {
    expect(renderTranscript("s1", await records())).toBe(
      [
        "# Run it",
        "- Session: `s1`\n- Lane: `anthropic/claude-a`\n- Turns: 1\n- Updated: 1970-01-01T00:00:01.000Z",
        "## User",
        "Run it",
        "### Tool call: `run_shell`",
        '```json\n{\n  "command": "ls"\n}\n```',
        "### Tool error: `run_shell`",
        "Artifacts: `out_1`",
        "````\na ``` fence\n````",
        "## Assistant",
        "Done.",
        "_Turn ended: max_tokens_\n",
      ].join("\n\n"),
    );
  });

  test("protects existing files and warns about secrets", async () => {
    const filePath = path.join(base, "out.md");
    const options = { sessionId: "s1", records: await records(), filePath };
    const first = exportSession(options);
    expect(first.hasLikelySecrets).toBe(false);
    expect(first.warning).toContain("Check it for secrets");
    expect(first.bytes).toBe(statSync(filePath).size);
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
    writeFileSync(filePath, "mine");
    expect(() => exportSession(options)).toThrow(ExportExistsError);
    expect(readFileSync(filePath, "utf8")).toBe("mine");
    exportSession({ ...options, overwrite: true });
    expect(readFileSync(filePath, "utf8")).toStartWith("# Run it");
  });

  test("flags text that looks like a key", async () => {
    const leaked = await records("ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnop");
    const filePath = path.join(base, "leak.md");
    const result = exportSession({ sessionId: "s1", records: leaked, filePath });
    expect(result.hasLikelySecrets).toBe(true);
    expect(result.warning).toStartWith("It looks like it contains a secret.");
  });
});

describe("doctor", () => {
  const answers: Record<string, string | undefined> = {};
  const run: RunCommand = async (command) => {
    const stdout = answers[command];
    return { exitCode: stdout === undefined ? null : 0, stdout: stdout ?? "", stderr: "" };
  };

  function diagnose(options: Partial<DoctorOptions> = {}) {
    return runDoctor({
      workspace: projectRoot,
      homeDir: base,
      env: {},
      versions: { node: "26.13.1" },
      run,
      fetch: async () => {
        throw new Error("refused");
      },
      ...options,
    });
  }

  beforeEach(() => {
    answers["git"] = "git version 2.50.0\n";
    answers["claude"] = undefined;
    answers["agy"] = undefined;
  });

  const statuses = async (
    options: Partial<DoctorOptions> = {},
  ): Promise<Record<string, unknown>> => {
    const { ok, checks } = await diagnose(options);
    return { ok, ...Object.fromEntries(checks.map(({ id, status }) => [id, status])) };
  };

  test("fails when only the sim lane works", async () => {
    expect(await statuses()).toEqual({
      ok: false,
      runtime: "ok",
      git: "ok",
      sandbox: expect.stringMatching(/^(ok|warn)$/),
      state: "ok",
      config: "ok",
      anthropic: "off",
      gemini: "off",
      openai: "off",
      "claude-cli": "off",
      "agy-cli": "off",
      ollama: "off",
      lanes: "fail",
    });
    expect(existsSync(path.join(base, ".memoryharness"))).toBe(false);
  });

  test("any real lane is enough", async () => {
    expect(await statuses({ env: { GOOGLE_API_KEY: "x" } })).toMatchObject({ ok: true, gemini: "ok" });
    answers["agy"] = "Signed in as someone";
    expect(await statuses()).toMatchObject({ ok: true, "agy-cli": "ok", lanes: "ok" });
    answers["agy"] = undefined;
    const fetch = async () => ({ ok: true, json: async () => ({ models: [{ name: "qwen" }] }) });
    expect(await statuses({ fetch })).toMatchObject({ ok: true, ollama: "ok" });
  });

  test("reports broken surroundings", async () => {
    answers["git"] = undefined;
    writeFileSync(path.join(projectRoot, ".memoryharness.json"), "nope");
    const env = { ANTHROPIC_API_KEY: "x" };
    const isWritable = (): boolean => false;
    expect(await statuses({ env, isWritable, versions: { node: "22.1.0" } })).toMatchObject({
      ok: false,
      runtime: "fail",
      git: "warn",
      state: "fail",
      config: "fail",
      lanes: "ok",
    });
  });

  test("never prints key values or escapes in plain output", async () => {
    const report = await diagnose({ env: { ANTHROPIC_API_KEY: "sk-private-value" } });
    const text = renderDoctorReport(report, { caps });
    expect(text).toContain("ANTHROPIC_API_KEY is set");
    expect(text).toContain("Ready to use.");
    expect(JSON.stringify(report) + text).not.toContain("private");
    expect(text).not.toContain("\x1b");
  });

  test("checks writability without creating the directory", () => {
    expect(canWriteDirectory(path.join(base, "a/b"))).toBe(true);
    expect(existsSync(path.join(base, "a"))).toBe(false);
    writeFileSync(path.join(base, "file"), "");
    expect(canWriteDirectory(path.join(base, "file"))).toBe(false);
    if (process.getuid?.() !== 0) {
      chmodSync(projectRoot, 0o500);
      expect(canWriteDirectory(path.join(projectRoot, "x"))).toBe(false);
      chmodSync(projectRoot, 0o700);
    }
  });
});

describe("build script", () => {
  const script = path.join(REPOSITORY, "scripts/build.mjs");
  const build = (outDir: string) =>
    spawnSync(process.execPath, [script, "--out-dir", outDir], { encoding: "utf8" });

  test(
    "emits an executable entry and the pricing table",
    () => {
      const outDir = path.join(base, "dist");
      const configBefore = readFileSync(path.join(REPOSITORY, "tsconfig.json"), "utf8");
      const { status, stderr } = build(outDir);
      expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
      const entry = path.join(outDir, "cli/index.js");
      expect(statSync(entry).mode & 0o777).toBe(0o755);
      expect(readFileSync(entry, "utf8")).toStartWith("#!/usr/bin/env node\n");
      expect(readFileSync(path.join(outDir, "core/pricing.json"), "utf8")).toBe(
        readFileSync(path.join(REPOSITORY, "src/core/pricing.json"), "utf8"),
      );
      expect(existsSync(path.join(outDir, "index.d.ts"))).toBe(true);
      expect(readFileSync(path.join(REPOSITORY, "tsconfig.json"), "utf8")).toBe(configBefore);
    },
    60_000,
  );

  test("refuses to write into a directory that has files", () => {
    const { status, stderr } = build(base);
    expect(status).toBe(1);
    expect(stderr).toContain("is not empty");
    expect(readdirSync(base)).toEqual(["project"]);
  });
});
