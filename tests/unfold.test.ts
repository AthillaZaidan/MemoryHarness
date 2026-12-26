import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARTIFACT_INDEX_FILENAME } from "../src/core/artifact-index.js";
import { FileArtifactStore } from "../src/core/artifact-store.js";
import { executeUnfold, MAX_REGEX_LINE_CHARS, MAX_REGEX_PATTERN_CHARS } from "../src/core/unfold.js";
import {
  SCHEMA_VERSION,
  type ArtifactStore,
  type SessionRecord,
  type SessionRecordInput,
  type SessionStore,
} from "../src/core/types.js";

const tempDirs: string[] = [];

const openStores: FileArtifactStore[] = [];

function setupStore(): { store: FileArtifactStore; sessionDir: string } {
  const sessionDir = mkdtempSync(join(tmpdir(), "mh-unfold-test-"));
  tempDirs.push(sessionDir);
  const records: SessionRecord[] = [];
  const sessionStore: SessionStore = {
    sessionId: "sess_unfold",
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
  const store = new FileArtifactStore(sessionStore);
  openStores.push(store);
  return { store, sessionDir };
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return true;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

afterEach(() => {
  while (openStores.length > 0) {
    openStores.pop()!.closeIndex();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("executeUnfold", () => {
  test("slices line ranges cleanly across out_N, br_N, cap_N, and ep_N", async () => {
    const { store } = setupStore();
    const lines = Array.from({ length: 20 }, (_, i) => `row ${i + 1}`).join("\n");
    const out = await store.writeArtifact({ kind: "output", view: "text", content: lines });
    const br = await store.writeArtifact({ kind: "branch", view: "text", content: "b1\nb2\n" });
    const cap = await store.writeArtifact({ kind: "capsule", view: "text", content: "c1\nc2\n" });
    const ep = await store.writeArtifact({ kind: "epoch", view: "text", content: "e1\ne2\n" });

    const r = await executeUnfold(store, { ref: out.ref, startLine: 5, endLine: 7 });
    expect(r.matched).toBe(true);
    expect(r.totalLines).toBe(20);
    expect(r.content).toBe("L5: row 5\nL6: row 6\nL7: row 7");

    expect((await executeUnfold(store, { ref: br.ref, startLine: 1, endLine: 1 })).content).toBe("L1: b1");
    expect((await executeUnfold(store, { ref: cap.ref, startLine: 2, endLine: 2 })).content).toBe("L2: c2");
    expect((await executeUnfold(store, { ref: ep.ref, startLine: 1, endLine: 1 })).content).toBe("L1: e1");
  });

  test("paginates 200KB single-line minified JSON by UTF-16 charOffset without exceeding cap", async () => {
    const { store } = setupStore();
    const payload = `{"items":[${Array.from({ length: 12_000 }, (_, i) => `"item_${i}"`).join(",")}]}`;
    expect(payload.length).toBeGreaterThan(100_000);
    // Stored as view: "text" to force single-line 200KB-scale UTF-16 pagination
    const entry = await store.writeArtifact({ kind: "output", view: "text", content: payload });

    const page1 = await executeUnfold(store, { ref: entry.ref, startLine: 1, endLine: 1 }, 8192);
    expect(page1.matched).toBe(true);
    expect(page1.content.length).toBeLessThanOrEqual(8192);
    expect(page1.nextStartLine).toBe(1);
    expect(page1.nextCharOffset).toBeGreaterThan(0);

    const page2 = await executeUnfold(
      store,
      { ref: entry.ref, startLine: page1.nextStartLine, endLine: 1, charOffset: page1.nextCharOffset },
      8192,
    );
    expect(page2.matched).toBe(true);
    expect(page2.content.length).toBeLessThanOrEqual(8192);
    expect(page2.content).toContain(`L1@${page1.nextCharOffset}: `);
    expect(page2.nextCharOffset).toBeGreaterThan(page1.nextCharOffset!);
  });

  test("never splits emoji surrogate pairs across charOffset boundaries", async () => {
    const { store } = setupStore();
    const emojis = "🚀".repeat(50); // each emoji is 2 UTF-16 code units
    const entry = await store.writeArtifact({ kind: "output", view: "text", content: emojis });

    // Force an odd offset right in the middle of a surrogate pair
    const mid = await executeUnfold(store, { ref: entry.ref, startLine: 1, charOffset: 3 }, 20);
    expect(hasLoneSurrogate(mid.content)).toBe(false);

    // Paginate cleanly end to end with tiny budget
    let offset = 0;
    let reconstructed = "";
    let safety = 0;
    while (safety < 100) {
      safety += 1;
      const page = await executeUnfold(store, { ref: entry.ref, startLine: 1, charOffset: offset }, 15);
      expect(hasLoneSurrogate(page.content)).toBe(false);
      const colonIdx = page.content.indexOf(": ");
      reconstructed += page.content.slice(colonIdx + 2);
      if (page.nextCharOffset === undefined) {
        break;
      }
      offset = page.nextCharOffset;
    }
    expect(reconstructed).toBe(emojis);
  });

  test("performs literal case-insensitive search with regex metacharacters", async () => {
    const { store } = setupStore();
    const entry = await store.writeArtifact({
      kind: "output",
      view: "text",
      content: "alpha\nbeta [a-z]+(FOO) match\ngamma abcfoo nope\n",
    });

    const result = await executeUnfold(store, { ref: entry.ref, pattern: "[a-z]+(foo)" });
    expect(result.matched).toBe(true);
    expect(result.content).toBe("L2: beta [a-z]+(FOO) match");
  });

  test("returns bounded window with charOffset when pattern matches a long line", async () => {
    const { store } = setupStore();
    const prefix = "x".repeat(3000);
    const suffix = "y".repeat(3000);
    const entry = await store.writeArtifact({
      kind: "output",
      view: "text",
      content: `${prefix}NEEDLE_TOKEN_42${suffix}`,
    });

    const result = await executeUnfold(store, { ref: entry.ref, pattern: "needle_token_42" });
    expect(result.matched).toBe(true);
    expect(result.content.length).toBeLessThan(1000);
    expect(result.content).toMatch(/^L1@\d+: /);
    expect(result.content).toContain("NEEDLE_TOKEN_42");
  });

  test("returns explicit miss message and outline when pattern matches nothing", async () => {
    const { store } = setupStore();
    const entry = await store.writeArtifact({
      kind: "output",
      view: "text",
      content: "HEADER LINE\nmiddle line\nFOOTER LINE",
    });

    const result = await executeUnfold(store, { ref: entry.ref, pattern: "DOES_NOT_EXIST" });
    expect(result.matched).toBe(false);
    expect(result.content).toContain("no match for 'DOES_NOT_EXIST'");
    expect(result.outline).toContain("lines: 3");
    expect(result.outline).toContain("HEADER LINE");
    expect(result.outline).toContain("FOOTER LINE");
    expect(result.outline).toContain("view: text");
  });

  test("reuses one cached view across repeated unfolds of a 5 MB JSON artifact", async () => {
    const { store } = setupStore();
    const content = JSON.stringify(
      Array.from({ length: 50_000 }, (_, id) => ({ id, text: "y".repeat(90) })),
    );
    expect(content.length).toBeGreaterThan(5_000_000);
    const entry = await store.writeArtifact({ kind: "output", view: "json_pretty", content });

    const served: unknown[] = [];
    const readIndexedView = store.readIndexedView.bind(store);
    store.readIndexedView = async (ref) => {
      const view = await readIndexedView(ref);
      served.push(view);
      return view;
    };
    store.readViewText = () => Promise.reject(new Error("unfold bypassed the indexed view"));

    const first = await executeUnfold(store, { ref: entry.ref, startLine: 2, endLine: 3 });
    const second = await executeUnfold(store, { ref: entry.ref, pattern: '"id": 49999' });
    expect(first.content).toBe('L2:   {\nL3:     "id": 0,');
    expect(second.content).toBe('L199999:     "id": 49999,');
    expect(served.length).toBe(2);
    expect(served[1]).toBe(served[0]);
  });

  test("works with stores that only expose readViewText", async () => {
    const { store } = setupStore();
    const entry = await store.writeArtifact({ kind: "output", view: "text", content: "a\nb\n" });
    const plain: ArtifactStore = {
      writeArtifact: (options) => store.writeArtifact(options),
      registerExisting: (options) => store.registerExisting(options),
      get: (ref) => store.get(ref),
      list: (kind) => store.list(kind),
      readViewText: (ref) => store.readViewText(ref),
      resolveSafePath: (ref) => store.resolveSafePath(ref),
    };
    const result = await executeUnfold(plain, { ref: entry.ref });
    expect(result.content).toBe("L1: a\nL2: b\nL3: ");
    expect(result.totalLines).toBe(3);
  });

  test("rejects path traversal and unknown refs", async () => {
    const { store } = setupStore();
    await expect(executeUnfold(store, { ref: "../session.jsonl" })).rejects.toThrow();
    await expect(executeUnfold(store, { ref: "outputs/out_1.txt" })).rejects.toThrow();
    await expect(executeUnfold(store, { ref: "out_42" })).rejects.toThrow();
    await expect(executeUnfold(store, { ref: "*foo" })).rejects.toThrow(/Invalid artifact ref/);
    await expect(executeUnfold(store, { ref: "**" })).rejects.toThrow(/Invalid artifact ref/);
  });

  test("mode fts performs stemmed multi-term search and persists artifacts.sqlite (0600)", async () => {
    const { store, sessionDir } = setupStore();
    const entry = await store.writeArtifact({
      kind: "output",
      view: "text",
      content: [
        "line one is unrelated filler",
        "Failed uploads are retried 6 times before they are dropped.",
        "export worker listens on port 7391",
      ].join("\n"),
    });

    const result = await executeUnfold(store, {
      ref: entry.ref,
      mode: "fts",
      pattern: "retry attempts",
    });
    expect(result.matched).toBe(true);
    expect(result.mode).toBe("fts");
    expect(result.content).toContain("L2: Failed uploads are retried 6 times");

    const dbPath = join(sessionDir, ARTIFACT_INDEX_FILENAME);
    expect(existsSync(dbPath)).toBe(true);
    expect(statSync(dbPath).mode & 0o777).toBe(0o600);

    const miss = await executeUnfold(store, {
      ref: entry.ref,
      mode: "fts",
      pattern: "completely_missing_token",
    });
    expect(miss.matched).toBe(false);
    expect(miss.content).toContain("no match for 'completely_missing_token'");
    expect(miss.outline).toContain("lines: 3");
  });

  test("mode fts works with plain ArtifactStore without getIndex", async () => {
    const { store } = setupStore();
    const entry = await store.writeArtifact({
      kind: "output",
      view: "text",
      content: "alpha\nrequests were retried automatically\ngamma",
    });
    const plain: ArtifactStore = {
      writeArtifact: (options) => store.writeArtifact(options),
      registerExisting: (options) => store.registerExisting(options),
      get: (ref) => store.get(ref),
      list: (kind) => store.list(kind),
      readViewText: (ref) => store.readViewText(ref),
      resolveSafePath: (ref) => store.resolveSafePath(ref),
    };
    const result = await executeUnfold(plain, { ref: entry.ref, mode: "fts", pattern: "retry" });
    expect(result.matched).toBe(true);
    expect(result.content).toContain("L2: requests were retried automatically");
  });

  test("mode regex matches safely and enforces ReDoS and length bounds", async () => {
    const { store } = setupStore();
    const entry = await store.writeArtifact({
      kind: "output",
      view: "text",
      content: [
        "worker listening on port 7391",
        "no numbers here",
        "retry limit=6",
      ].join("\n"),
    });

    const hit = await executeUnfold(store, {
      ref: entry.ref,
      mode: "regex",
      pattern: "port\\s+\\d+",
    });
    expect(hit.matched).toBe(true);
    expect(hit.mode).toBe("regex");
    expect(hit.content).toBe("L1: worker listening on port 7391");

    // ReDoS nested quantifiers must be rejected
    await expect(
      executeUnfold(store, { ref: entry.ref, mode: "regex", pattern: "(a+)+$" }),
    ).rejects.toThrow(/nested quantifiers/i);
    await expect(
      executeUnfold(store, { ref: entry.ref, mode: "regex", pattern: "([a-z]+)*x" }),
    ).rejects.toThrow(/nested quantifiers/i);

    // Excessively long pattern must be rejected
    await expect(
      executeUnfold(store, {
        ref: entry.ref,
        mode: "regex",
        pattern: "a".repeat(MAX_REGEX_PATTERN_CHARS + 1),
      }),
    ).rejects.toThrow(/too long/i);

    // Invalid regex syntax surfaces an error
    await expect(
      executeUnfold(store, { ref: entry.ref, mode: "regex", pattern: "[unclosed" }),
    ).rejects.toThrow(/Invalid regular expression/i);

    // Zero-length regex match must terminate cleanly
    const anchored = await executeUnfold(store, { ref: entry.ref, mode: "regex", pattern: "^" });
    expect(anchored.matched).toBe(true);
    expect(anchored.content.split("\n").length).toBe(3);
  });

  test("mode regex bounds per-line scan length and long-line snippets", async () => {
    const { store } = setupStore();
    const beyondCap = `${"a".repeat(MAX_REGEX_LINE_CHARS + 50)}LATE_SENTINEL`;
    const withinCap = `${"b".repeat(3000)}EARLY_999${"c".repeat(3000)}`;
    const entry = await store.writeArtifact({
      kind: "output",
      view: "text",
      content: `${beyondCap}\n${withinCap}`,
    });

    const late = await executeUnfold(store, {
      ref: entry.ref,
      mode: "regex",
      pattern: "LATE_SENTINEL",
    });
    expect(late.matched).toBe(false);

    const early = await executeUnfold(store, {
      ref: entry.ref,
      mode: "regex",
      pattern: "EARLY_\\d+",
    });
    expect(early.matched).toBe(true);
    expect(early.content).toMatch(/^L2@\d+: /);
    expect(early.content).toContain("EARLY_999");
    expect(early.content.length).toBeLessThan(1000);
  });

  test("ref '*' searches across all artifact kinds with [ref:L<n>] labels within 8 KB cap", async () => {
    const { store } = setupStore();
    const out = await store.writeArtifact({
      kind: "output",
      view: "text",
      content: "Failed uploads are retried 6 times before dropping.",
    });
    const br = await store.writeArtifact({
      kind: "branch",
      view: "text",
      content: "Investigated retry backoff policy on billing worker.",
    });
    const cap = await store.writeArtifact({
      kind: "capsule",
      view: "text",
      content: "Objective: fix slot_cobalt_19 replication lag.",
    });
    const ep = await store.writeArtifact({
      kind: "epoch",
      view: "text",
      content: "Summary: nightly retry job passed after timeout fix.",
    });

    // Default mode for ref "*" is fts.
    const fts = await executeUnfold(store, { ref: "*", pattern: "retry" });
    expect(fts.matched).toBe(true);
    expect(fts.ref).toBe("*");
    expect(fts.view).toBe("multi");
    expect(fts.mode).toBe("fts");
    expect(fts.content).toContain(`[${out.ref}:L1]`);
    expect(fts.content).toContain(`[${br.ref}:L1]`);
    expect(fts.content).toContain(`[${ep.ref}:L1]`);

    // Literal mode across artifacts
    const literal = await executeUnfold(store, {
      ref: "*",
      mode: "literal",
      pattern: "slot_cobalt_19",
    });
    expect(literal.matched).toBe(true);
    expect(literal.content).toBe(`[${cap.ref}:L1] Objective: fix slot_cobalt_19 replication lag.`);

    // Regex mode across artifacts
    const regex = await executeUnfold(store, {
      ref: "*",
      mode: "regex",
      pattern: "retried\\s+\\d+",
    });
    expect(regex.matched).toBe(true);
    expect(regex.content).toContain(`[${out.ref}:L1]`);

    // Empty pattern lists registered artifacts
    const list = await executeUnfold(store, { ref: "*" });
    expect(list.matched).toBe(true);
    expect(list.content).toContain(`[${out.ref}]`);
    expect(list.content).toContain(`[${br.ref}]`);
    expect(list.content).toContain(`[${cap.ref}]`);
    expect(list.content).toContain(`[${ep.ref}]`);

    // Bounded output cap on large cross-artifact matches
    const spam = Array.from({ length: 400 }, (_, i) => `matchline ${i} retry token`).join("\n");
    await store.writeArtifact({ kind: "output", view: "text", content: spam });
    const capped = await executeUnfold(store, { ref: "*", pattern: "matchline" }, 1024);
    expect(capped.matched).toBe(true);
    expect(capped.content.length).toBeLessThanOrEqual(1024);
  });

  test("truncates FTS snippets safely without splitting emoji surrogate pairs", async () => {
    const { store } = setupStore();
    const entry = await store.writeArtifact({
      kind: "output",
      view: "text",
      content: `needle ${"🚀".repeat(50)}`,
    });

    const result = await executeUnfold(store, { ref: entry.ref, mode: "fts", pattern: "needle" }, 25);
    expect(result.matched).toBe(true);
    expect(result.content.length).toBeLessThanOrEqual(25);
    expect(hasLoneSurrogate(result.content)).toBe(false);
  });
});
