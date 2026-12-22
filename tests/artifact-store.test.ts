import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ArtifactViewCache,
  FileArtifactStore,
  formatJsonTokenPretty,
  indexView,
  renderArtifactView,
  stripAnsiAndCr,
} from "../src/core/artifact-store.js";
import {
  SCHEMA_VERSION,
  type SessionRecord,
  type SessionRecordInput,
  type SessionStore,
} from "../src/core/types.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mh-artifact-test-"));
  tempDirs.push(dir);
  return dir;
}

function createMockStore(sessionDir: string): SessionStore {
  const records: SessionRecord[] = [];
  return {
    sessionId: "sess_art",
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
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("stripAnsiAndCr", () => {
  test("strips ANSI colors inside AssertionError and normalizes CR progress overwrites", () => {
    const raw =
      "running 10%\rrunning 50%\rrunning 100%\n\x1b[31mAssertionError\x1b[0m: expected \x1b[32m401\x1b[0m to equal \x1b[33m200\x1b[0m\r\n\x1b]0;window title\x07done\n";
    const cleaned = stripAnsiAndCr(raw);
    expect(cleaned).toBe(
      "running 100%\nAssertionError: expected 401 to equal 200\ndone\n",
    );
  });
});

describe("formatJsonTokenPretty", () => {
  test("preserves arbitrary-precision integers and duplicate object keys verbatim", () => {
    const raw =
      '{"id":12345678901234567890,"dup":"first","dup":"second","nested":{"arr":[1,2,3],"empty":{},"emptyArr":[]}}';
    const pretty = formatJsonTokenPretty(raw);
    expect(pretty).not.toBeNull();
    expect(pretty).toContain('"id": 12345678901234567890');
    expect(pretty?.match(/"dup":/g)?.length).toBe(2);
    expect(pretty).toContain('"dup": "first"');
    expect(pretty).toContain('"dup": "second"');
    expect(pretty).toContain('"empty": {}');
    expect(pretty).toContain('"emptyArr": []');
  });

  test("preserves raw string escapes and returns null for invalid JSON", () => {
    expect(formatJsonTokenPretty('{"a":"line\\nbreak","u":"\\u0041"}')).toBe(
      '{\n  "a": "line\\nbreak",\n  "u": "\\u0041"\n}',
    );
    expect(formatJsonTokenPretty("not json")).toBeNull();
    expect(formatJsonTokenPretty('{"a": 1,}')).toBeNull();
    expect(formatJsonTokenPretty('{"a": 01}')).toBeNull();
    expect(formatJsonTokenPretty('{"a": 1} trailing')).toBeNull();
    expect(formatJsonTokenPretty("")).toBeNull();
    expect(formatJsonTokenPretty('{"a": "unterminated')).toBeNull();
  });

  test("falls back instantly on 60 KB of depth-30,000 JSON", () => {
    const raw = "[".repeat(30_000) + "]".repeat(30_000);
    const startedAt = performance.now();
    expect(formatJsonTokenPretty(raw)).toBeNull();
    expect(renderArtifactView(raw, "json_pretty")).toBe(raw);
    expect(performance.now() - startedAt).toBeLessThan(500);
  });

  test("accepts nesting depth 200 and rejects depth 201", () => {
    const nested = (depth: number): string =>
      `["${"x".repeat(50_000)}",${"[".repeat(depth - 1)}${"]".repeat(depth)}`;
    expect(formatJsonTokenPretty(nested(200))).not.toBeNull();
    expect(formatJsonTokenPretty(nested(201))).toBeNull();
  });

  test("rejects output larger than four times the input", () => {
    const depth = 50;
    const numbers = Array.from({ length: 5_000 }, () => "1").join(",");
    const raw = `${"[".repeat(depth)}${numbers}${"]".repeat(depth)}`;
    expect(formatJsonTokenPretty(raw)).toBeNull();
    expect(formatJsonTokenPretty(`[${numbers}]`)?.split("\n").length).toBe(5_002);
  });
});

describe("indexView", () => {
  test("records line starts matching a newline split", () => {
    for (const text of ["", "a", "a\n", "\n\n", "one\ntwo\n\nfour"]) {
      const expected = text === "" ? [] : text.split("\n");
      const { lineStarts } = indexView(text);
      expect(lineStarts.length).toBe(expected.length);
      expected.forEach((line, i) => {
        expect(text.startsWith(line, lineStarts[i])).toBe(true);
        expect(i === 0 || text[lineStarts[i]! - 1] === "\n").toBe(true);
      });
    }
  });
});

describe("ArtifactViewCache", () => {
  const fingerprint = { size: 1, mtimeMs: 1, sha256: "a" };

  test("evicts least recently used views once the byte limit is exceeded", () => {
    const view = indexView("x".repeat(100));
    const cost = 204;
    const cache = new ArtifactViewCache(cost * 2);
    cache.set("out_1", fingerprint, view);
    cache.set("out_2", fingerprint, view);
    expect(cache.get("out_1", fingerprint)).toBe(view);
    cache.set("out_3", fingerprint, view);
    expect(cache.get("out_2", fingerprint)).toBeUndefined();
    expect(cache.get("out_1", fingerprint)).toBe(view);
    expect(cache.get("out_3", fingerprint)).toBe(view);
    expect(cache.bytes).toBe(cost * 2);

    cache.set("out_4", fingerprint, indexView("x".repeat(1_000)));
    expect(cache.get("out_4", fingerprint)).toBeUndefined();
    expect(cache.bytes).toBe(cost * 2);
  });

  test("drops a view when any fingerprint field differs", () => {
    for (const change of [{ size: 2 }, { mtimeMs: 2 }, { sha256: "b" }]) {
      const cache = new ArtifactViewCache();
      cache.set("out_1", fingerprint, indexView("text"));
      expect(cache.get("out_1", { ...fingerprint, ...change })).toBeUndefined();
      expect(cache.bytes).toBe(0);
    }
  });
});

describe("FileArtifactStore", () => {
  test("writes outputs and branches atomically with private permissions before ledger append", async () => {
    const sessionDir = createTempDir();
    const store = createMockStore(sessionDir);
    const artifacts = new FileArtifactStore(store);

    const out = await artifacts.writeArtifact({
      kind: "output",
      view: "text",
      content: "hello\n\x1b[31mAssertionError\x1b[0m: boom\n",
      tool: "run_shell",
      command: "bun test",
      exitCode: 1,
    });
    expect(out.ref).toBe("out_1");
    expect(out.relPath).toBe("outputs/out_1.txt");
    const outPath = resolve(sessionDir, out.relPath);
    expect(existsSync(outPath)).toBe(true);
    expect(existsSync(`${outPath}.partial`)).toBe(false);
    expect(statSync(outPath).mode & 0o777).toBe(0o600);
    expect(statSync(resolve(sessionDir, "outputs")).mode & 0o777).toBe(0o700);
    expect(statSync(resolve(sessionDir, "branches")).mode & 0o777).toBe(0o700);

    // Raw file keeps ANSI untouched; readViewText returns stripped view.
    expect(readFileSync(outPath, "utf8")).toContain("\x1b[31m");
    const viewText = await artifacts.readViewText("out_1");
    expect(viewText).toBe("hello\nAssertionError: boom\n");

    const br = await artifacts.writeArtifact({
      kind: "branch",
      view: "text",
      content: "branch summary\n",
    });
    expect(br.ref).toBe("br_1");
    expect(br.relPath).toBe("branches/br_1.txt");

    const cap = await artifacts.writeArtifact({
      kind: "capsule",
      view: "text",
      content: "capsule\n",
    });
    expect(cap.ref).toBe("cap_1");
    expect(cap.relPath).toBe("outputs/cap_1.txt");

    const ep = await artifacts.writeArtifact({
      kind: "epoch",
      view: "text",
      content: "epoch\n",
    });
    expect(ep.ref).toBe("ep_1");
    expect(ep.relPath).toBe("branches/ep_1.txt");

    expect(store.getRecords().filter((r) => r.kind === "artifact_register").length).toBe(4);
  });

  test("serves json_pretty view while preserving big ints and duplicate keys on disk and in view", async () => {
    const sessionDir = createTempDir();
    const store = createMockStore(sessionDir);
    const artifacts = new FileArtifactStore(store);
    const raw = '{"id":12345678901234567890,"k":1,"k":2}';

    const entry = await artifacts.writeArtifact({
      kind: "output",
      view: "json_pretty",
      content: raw,
    });
    expect(readFileSync(artifacts.resolveSafePath(entry.ref), "utf8")).toBe(raw);
    const view = await artifacts.readViewText(entry.ref);
    expect(view).toContain('"id": 12345678901234567890');
    expect(view.match(/"k":/g)?.length).toBe(2);
    expect(entry.lines).toBe(5);
  });

  test("honors caller-supplied view text and line counts without altering stored bytes", async () => {
    const sessionDir = createTempDir();
    const artifacts = new FileArtifactStore(createMockStore(sessionDir));
    const content = '{"a":1}';

    const fromText = await artifacts.writeArtifact({
      kind: "output",
      view: "json_pretty",
      content,
      viewText: "one\ntwo\nthree\nfour",
    });
    const fromLines = await artifacts.writeArtifact({
      kind: "output",
      view: "json_pretty",
      content,
      viewText: "ignored",
      lines: 9,
    });

    expect(fromText.lines).toBe(4);
    expect(fromLines.lines).toBe(9);
    expect(fromText.sha256).toBe(fromLines.sha256);
    expect(await artifacts.readViewText(fromText.ref)).toBe('{\n  "a": 1\n}');
  });

  test("rejects unknown refs and path traversal attempts", async () => {
    const sessionDir = createTempDir();
    const store = createMockStore(sessionDir);
    const artifacts = new FileArtifactStore(store);

    expect(() => artifacts.resolveSafePath("../session.jsonl")).toThrow();
    expect(() => artifacts.resolveSafePath("outputs/out_1.txt")).toThrow();
    expect(() => artifacts.resolveSafePath("/etc/passwd")).toThrow();
    expect(() => artifacts.resolveSafePath("out_999")).toThrow();
    await expect(artifacts.readViewText("../secret")).rejects.toThrow();
  });

  test("detects on-disk sha256 tampering in readViewText", async () => {
    const sessionDir = createTempDir();
    const store = createMockStore(sessionDir);
    const artifacts = new FileArtifactStore(store);

    const entry = await artifacts.writeArtifact({
      kind: "output",
      view: "text",
      content: "original content\n",
    });
    writeFileSync(artifacts.resolveSafePath(entry.ref), "tampered content\n", "utf8");
    await expect(artifacts.readViewText(entry.ref)).rejects.toThrow(/tampering|mismatch/i);
  });

  test("detects tampering behind a warm cache even when size and mtime are restored", async () => {
    const artifacts = new FileArtifactStore(createMockStore(createTempDir()));
    const entry = await artifacts.writeArtifact({
      kind: "output",
      view: "text",
      content: "original\n",
    });
    const path = artifacts.resolveSafePath(entry.ref);
    const fixedTime = new Date("2026-01-01T00:00:00.000Z");
    utimesSync(path, fixedTime, fixedTime);
    expect(await artifacts.readViewText(entry.ref)).toBe("original\n");

    writeFileSync(path, "tampered\n", "utf8");
    utimesSync(path, fixedTime, fixedTime);
    await expect(artifacts.readViewText(entry.ref)).rejects.toThrow(/tampering/i);
  });

  test("restores ledger entries and counters when reopened from SessionStore", async () => {
    const sessionDir = createTempDir();
    const store = createMockStore(sessionDir);
    const first = new FileArtifactStore(store);
    await first.writeArtifact({ kind: "output", view: "text", content: "one\n" });

    const second = new FileArtifactStore(store);
    expect(second.get("out_1")?.ref).toBe("out_1");
    const next = await second.writeArtifact({ kind: "output", view: "text", content: "two\n" });
    expect(next.ref).toBe("out_2");
  });
});
