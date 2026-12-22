import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileArtifactStore } from "../src/core/artifact-store.js";
import { executeUnfold } from "../src/core/unfold.js";
import {
  SCHEMA_VERSION,
  type ArtifactStore,
  type SessionRecord,
  type SessionRecordInput,
  type SessionStore,
} from "../src/core/types.js";

const tempDirs: string[] = [];

function setupStore(): { store: FileArtifactStore } {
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
  return { store: new FileArtifactStore(sessionStore) };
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
  });
});
