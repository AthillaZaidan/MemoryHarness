import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileArtifactStore } from "../src/core/artifact-store.js";
import { executeUnfold } from "../src/core/unfold.js";
import { interceptToolOutputs } from "../src/api-lane/output-interceptor.js";
import {
  SCHEMA_VERSION,
  type SessionRecord,
  type SessionRecordInput,
  type SessionStore,
  type WriteArtifactOptions,
} from "../src/core/types.js";

const tempDirs: string[] = [];

function createHarness(): { store: FileArtifactStore; records: SessionRecord[] } {
  const sessionDir = mkdtempSync(join(tmpdir(), "mh-intercept-test-"));
  tempDirs.push(sessionDir);
  const records: SessionRecord[] = [];
  const sessionStore: SessionStore = {
    sessionId: "sess_int",
    sessionDir,
    projectRoot: sessionDir,
    append<T extends SessionRecordInput>(
      record: T,
    ): Extract<SessionRecord, { kind: T["kind"] }> {
      const full = {
        ...record,
        schemaVersion: SCHEMA_VERSION,
        seq: records.length + 1,
        ts: "2026-12-22T00:00:00.000Z",
      } as unknown as Extract<SessionRecord, { kind: T["kind"] }>;
      records.push(full);
      return full;
    },
    getRecords: () => records,
    getLastSeq: () => records.length,
    getRecordsSince: (seq: number) => records.filter((r) => r.seq > seq),
    close: async () => {},
  };
  return { store: new FileArtifactStore(sessionStore), records };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function parsePreview(content: string): {
  shown: number[];
  omitted: number[];
  labels: Record<"head" | "tail", number[]>;
} {
  const expand = (start: string, end = start): number[] =>
    Array.from({ length: Number(end) - Number(start) + 1 }, (_, i) => Number(start) + i);
  const label = (name: string): number[] => {
    const match = new RegExp(`^--- ${name} \\(L(\\d+)-(\\d+)\\)`, "m").exec(content);
    return match === null ? [] : expand(match[1]!, match[2]);
  };
  const omittedText = /^omitted: ([^;\n]*)/m.exec(content)?.[1] ?? "";
  return {
    shown: Array.from(content.matchAll(/^L(\d+)(?:@\d+)?: /gm), (m) => Number(m[1])),
    omitted: Array.from(omittedText.matchAll(/L(\d+)(?:-(\d+))?/g)).flatMap((m) =>
      expand(m[1]!, m[2]),
    ),
    labels: { head: label("head"), tail: label("tail") },
  };
}

function expectHonestCoverage(content: string, totalLines: number): void {
  const { shown, omitted, labels } = parsePreview(content);
  const all = [...shown, ...omitted].sort((a, b) => a - b);
  expect(all).toEqual(Array.from({ length: totalLines }, (_, i) => i + 1));
  for (const claimed of [...labels.head, ...labels.tail]) {
    expect(shown).toContain(claimed);
  }
}

describe("preview line accounting", () => {
  const base = { toolUseId: "call", isError: false, exitCode: 0 };

  test("labels and omitted ranges partition the artifact at every budget", async () => {
    const lines = Array.from({ length: 900 }, (_, i) =>
      i % 97 === 50
        ? `fatal ${String.fromCharCode(97 + (i % 13))}: ${"é".repeat(300)}`
        : `row ${i + 1} ${"z".repeat((i * 37) % 500)}`,
    );
    for (const previewMaxBytes of [400, 700, 1_500, 3_000, 8_192]) {
      const { store } = createHarness();
      const [res] = await interceptToolOutputs(
        store,
        [{ ...base, toolName: "run_shell", command: "make", content: lines.join("\n") }],
        { previewMaxBytes },
      );
      expect(Buffer.byteLength(res!.content, "utf8")).toBeLessThanOrEqual(previewMaxBytes);
      expectHonestCoverage(res!.content, 900);
      expect(parsePreview(res!.content).shown).toContain(900);
      expect(res!.content).toContain('unfold({ ref: "out_1"');
    }
  });

  test("read_file continues from the first line that was actually dropped", async () => {
    const { store } = createHarness();
    const lines = Array.from({ length: 500 }, (_, i) => `src ${i + 1} ${"q".repeat(300)}`);
    const [res] = await interceptToolOutputs(store, [
      { ...base, toolName: "read_file", content: `${lines.join("\n")}\n` },
    ]);
    const { shown } = parsePreview(res!.content);
    expect(shown.length).toBeGreaterThan(10);
    expect(shown.length).toBeLessThan(80);
    expectHonestCoverage(res!.content, 500);
    expect(res!.content).toContain(`Next unread line: startLine=${shown.length + 1} (of 500)`);
  });

  test("ranged read_file reports the continuation in file coordinates", async () => {
    for (const [startLine, next] of [
      [1000, 1080],
      [1001, 1081],
    ] as const) {
      const { store } = createHarness();
      const lines = Array.from({ length: 2_000 }, (_, i) => `file line ${startLine + i}`);
      const [res] = await interceptToolOutputs(store, [
        { ...base, toolName: "read_file", content: lines.join("\n"), startLine },
      ]);
      expect(res!.content).toContain(`L80: file line ${next - 1}\n`);
      expect(res!.content).not.toContain(`file line ${next}\n`);
      expect(res!.content).toContain(`Next unread line: startLine=${next} `);
      expect(res!.content).toContain(`file lines ${startLine}-${next - 1}`);
    }
  });

  test("caps echoed commands at 200 characters", async () => {
    const { store, records } = createHarness();
    const command = `node -e "${"c".repeat(7_900)}"`;
    const [res] = await interceptToolOutputs(store, [
      { ...base, toolName: "run_shell", command, content: "output row\n".repeat(3_000) },
    ]);
    const echoed = /`([^`]*)`/.exec(res!.content)?.[1] ?? "";
    expect(echoed.length).toBe(200);
    expect(echoed.endsWith("...")).toBe(true);
    expect(parsePreview(res!.content).shown.length).toBeGreaterThan(80);
    const registered = records.find((r) => r.kind === "artifact_register");
    expect(registered?.kind === "artifact_register" && registered.command).toBe(command);
  });

  test("marks clipped lines and centers long signal lines on the match", async () => {
    const { store } = createHarness();
    const lines = Array.from({ length: 300 }, (_, i) => `ok ${i + 1}`);
    lines[149] = `${"a".repeat(20_000)} TypeError: buried deep ${"b".repeat(5_000)}`;
    const [res] = await interceptToolOutputs(store, [
      { ...base, toolName: "run_shell", content: lines.join("\n") },
    ]);
    expect(res!.content).toContain("TypeError: buried deep");
    expect(res!.content).toMatch(/^omitted: .*; clipped: L150$/m);
  });

  test("surfaces signals from head lines that the budget dropped", async () => {
    const { store } = createHarness();
    const lines = Array.from({ length: 200 }, (_, i) =>
      i === 24 ? "Exception: early failure" : `step ${i + 1} ${"w".repeat(700)}`,
    );
    const [res] = await interceptToolOutputs(store, [
      { ...base, toolName: "run_shell", content: lines.join("\n") },
    ]);
    expect(res!.content).toContain("L25: Exception: early failure");
    expectHonestCoverage(res!.content, 200);
  });

  test("surfaces an error buried in a 2,000-item JSON array in the first preview", async () => {
    const { store } = createHarness();
    const items = Array.from({ length: 2_000 }, (_, id) => ({
      id,
      status: id === 1_234 ? "crashed" : "ok",
      error: id === 1_234 ? "ECONNREFUSED: database unreachable" : null,
      failed: id === 1_234,
    }));
    const [res] = await interceptToolOutputs(store, [
      { ...base, toolName: "run_shell", command: "curl api", content: JSON.stringify(items) },
    ]);
    const content = res!.content;
    const totalLines = store.get("out_1")!.lines;

    expect(content).toContain("view=json_pretty");
    expect(content).toContain("JSON array (2000 items");
    expect(content).toContain("--- signals: 2 matches");
    expect(content).toContain('"error": "ECONNREFUSED: database unreachable"');
    expect(content).toContain('"id": 1234,');
    expect(content).toContain(`--- tail (L${totalLines - 11}-${totalLines}) ---`);
    expect(content).toContain('"id": 1999,');
    expect(Buffer.byteLength(content, "utf8")).toBeLessThanOrEqual(8 * 1024);
    expectHonestCoverage(content, totalLines);

    const errorLine = Number(/^L(\d+): .*ECONNREFUSED/m.exec(content)![1]);
    const unfolded = await executeUnfold(store, {
      ref: "out_1",
      startLine: errorLine,
      endLine: errorLine,
    });
    expect(unfolded.content).toContain("ECONNREFUSED");
  });

  test("grep previews count only the matches they show", async () => {
    const { store } = createHarness();
    const lines = Array.from(
      { length: 400 },
      (_, i) => `src/file_${i % 5}.ts:${i + 1}:${"m".repeat(400)}`,
    );
    const [res] = await interceptToolOutputs(store, [
      { ...base, toolName: "grep", content: lines.join("\n") },
    ]);
    const { shown } = parsePreview(res!.content);
    expect(res!.content).toContain(`--- first matches (L1-${shown.length}) ---`);
    expect(res!.content).toContain("src/file_0.ts: 80");
    expectHonestCoverage(res!.content, 400);
  });
});

describe("interceptToolOutputs", () => {
  test("hands rendered view text and line counts to the artifact store", async () => {
    const { store } = createHarness();
    const captured: WriteArtifactOptions[] = [];
    const write = store.writeArtifact.bind(store);
    store.writeArtifact = (options) => {
      captured.push(options);
      return write(options);
    };
    const json = JSON.stringify(Array.from({ length: 5_000 }, (_, i) => `item_${i}`));
    const base = { toolName: "run_shell", isError: false, exitCode: 0 };
    const results = await interceptToolOutputs(store, [
      { ...base, toolUseId: "json", content: json },
      { ...base, toolUseId: "text", content: "\x1b[31mred\x1b[0m\n".repeat(5_000) },
    ]);

    expect(captured.map((options) => options.view)).toEqual(["json_pretty", "text"]);
    for (const [index, options] of captured.entries()) {
      const viewText = await store.readViewText(results[index]!.artifactRefs![0]!);
      expect(options.viewText).toBe(viewText);
      expect(options.lines).toBe(viewText.split("\n").length);
      expect(results[index]?.lines).toBe(options.lines);
    }
  });

  test("passes small outputs inline verbatim", async () => {
    const { store } = createHarness();
    const [res] = await interceptToolOutputs(store, [
      {
        toolUseId: "call_1",
        toolName: "run_shell",
        command: "echo hi",
        content: "hi\n",
        isError: false,
        exitCode: 0,
      },
    ]);
    expect(res?.content).toBe("hi\n");
    expect(res?.artifactRefs).toBeUndefined();
    expect(store.list().length).toBe(0);
  });

  test("spills 5,000-line log and surfaces real root cause at line 3,420 amid 20 decoy ERROR lines", async () => {
    const { store, records } = createHarness();
    const lines: string[] = [];
    for (let i = 1; i <= 5000; i += 1) {
      if (i % 200 === 0 && i !== 3400 && i <= 4000) {
        lines.push(`ERROR: transient retry attempt ${i / 200} connecting to mock cache`);
      } else if (i === 3420) {
        lines.push("AssertionError: expected auth status 401 to equal 200 in refreshToken()");
      } else {
        lines.push(`info line ${i}: processing record ok`);
      }
    }
    const content = lines.join("\n");

    const [res] = await interceptToolOutputs(store, [
      {
        toolUseId: "call_log",
        toolName: "run_shell",
        command: "bun test",
        content,
        isError: true,
        exitCode: 1,
      },
    ]);

    expect(res?.artifactRefs).toEqual(["out_1"]);
    expect(res?.content).toContain("[out_1] run_shell `bun test` exit=1");
    expect(res?.content).toContain("view=text");
    expect(res?.content).toContain("partial view (heuristic)");
    expect(res?.content).toContain("L3420: AssertionError: expected auth status 401 to equal 200");
    expect(res?.content).toContain("omitted:");
    expect(res?.content).toContain('unfold({ ref: "out_1"');
    expect(Buffer.byteLength(res!.content, "utf8")).toBeLessThanOrEqual(8 * 1024);

    // Exact previewSent persisted in artifact_register.
    const reg = records.find((r) => r.kind === "artifact_register");
    expect(reg?.kind === "artifact_register" && reg.previewSent).toBe(res?.content);
  });

  test("strips ANSI inside AssertionError in preview and matches unfold coordinates", async () => {
    const { store } = createHarness();
    const lines = Array.from({ length: 1200 }, (_, i) =>
      i + 1 === 600
        ? "\x1b[31mAssertionError\x1b[0m: expected \x1b[32mtrue\x1b[0m to be \x1b[33mfalse\x1b[0m"
        : `log line ${i + 1} padding payload to exceed sixteen kilobytes`,
    );
    const [res] = await interceptToolOutputs(store, [
      {
        toolUseId: "call_ansi",
        toolName: "run_shell",
        command: "bun test",
        content: lines.join("\n"),
        isError: true,
        exitCode: 1,
      },
    ]);
    expect(res?.content).not.toContain("\x1b[");
    expect(res?.content).toContain("L600: AssertionError: expected true to be false");

    const unfolded = await executeUnfold(store, { ref: "out_1", startLine: 600, endLine: 600 });
    expect(unfolded.content).toBe("L600: AssertionError: expected true to be false");
  });

  test("uses json_pretty view for 200KB single-line JSON preserving big ints and duplicate keys", async () => {
    const { store } = createHarness();
    const items = Array.from({ length: 12_000 }, (_, i) => `"item_${i}"`).join(",");
    const rawJson = `{"accountId":12345678901234567890,"dup":"first","dup":"second","items":[${items}]}`;
    expect(rawJson.length).toBeGreaterThan(100_000);

    const [res] = await interceptToolOutputs(store, [
      {
        toolUseId: "call_json",
        toolName: "run_shell",
        command: "curl api",
        content: rawJson,
        isError: false,
        exitCode: 0,
      },
    ]);
    expect(res?.artifactRefs).toEqual(["out_1"]);
    expect(res?.content).toContain("view=json_pretty");
    expect(res?.content).toContain("12345678901234567890");
    expect(res?.content).toContain("array(12000 items)");

    // Raw bytes preserved verbatim on disk.
    const rawOnDisk = readFileSync(store.resolveSafePath("out_1"), "utf8");
    expect(rawOnDisk).toBe(rawJson);

    // Unified unfold sees pretty-printed lines with big int and duplicate keys preserved.
    const unfolded = await executeUnfold(store, { ref: "out_1", startLine: 1, endLine: 6 });
    expect(unfolded.view).toBe("json_pretty");
    expect(unfolded.content).toContain("12345678901234567890");
    expect(unfolded.content.match(/"dup":/g)?.length).toBe(2);
  });

  test("summarizes binary output containing NUL bytes in first 8 KB", async () => {
    const { store } = createHarness();
    const bin = "PNG\x00\x01\x02\x03binary-data";
    const [res] = await interceptToolOutputs(store, [
      {
        toolUseId: "call_bin",
        toolName: "run_shell",
        command: "cat image.png",
        content: bin,
        isError: false,
        exitCode: 0,
      },
    ]);
    expect(res?.artifactRefs).toEqual(["out_1"]);
    expect(res?.content).toContain("binary output");
    expect(res?.content).toContain("sha256=");
  });

  test("enforces 32KB turn cap across 10 parallel large calls with valid out_N pointers on every call", async () => {
    const { store } = createHarness();
    const calls = Array.from({ length: 10 }, (_, i) => ({
      toolUseId: `call_${i + 1}`,
      toolName: "run_shell",
      command: `cmd_${i + 1}`,
      content: `chunk ${i + 1}\n`.repeat(3000),
      isError: false,
      exitCode: 0,
    }));

    const results = await interceptToolOutputs(store, calls);
    expect(results.length).toBe(10);

    let totalBytes = 0;
    for (let i = 0; i < results.length; i += 1) {
      const r = results[i]!;
      const expectedRef = `out_${i + 1}`;
      totalBytes += Buffer.byteLength(r.content, "utf8");
      expect(r.artifactRefs).toEqual([expectedRef]);
      expect(r.content).toContain(`unfold({ ref: "${expectedRef}"`);
    }
    expect(totalBytes).toBeLessThanOrEqual(32 * 1024);
  });

  test("trims preview tail from start so final summary lines stay visible", async () => {
    const { store } = createHarness();
    const lines = Array.from({ length: 400 }, (_, i) =>
      i === 399
        ? "FINAL_SUMMARY_SENTINEL: ALL 400 CHECKS PASSED"
        : `verbose step ${i + 1}: ${"x".repeat(120)}`,
    );
    const [res] = await interceptToolOutputs(store, [
      {
        toolUseId: "call_tail",
        toolName: "run_shell",
        command: "bun test",
        content: lines.join("\n"),
        isError: false,
        exitCode: 0,
      },
    ]);
    expect(res?.artifactRefs).toEqual(["out_1"]);
    expect(res?.content).toContain("L400: FINAL_SUMMARY_SENTINEL: ALL 400 CHECKS PASSED");
    expect(res?.content).toContain("omitted:");
  });
});
