import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARTIFACT_INDEX_FILENAME, ArtifactIndex } from "../src/core/artifact-index.js";
import { FileArtifactStore } from "../src/core/artifact-store.js";
import {
  SCHEMA_VERSION,
  type SessionRecord,
  type SessionRecordInput,
  type SessionStore,
} from "../src/core/types.js";

const tempDirs: string[] = [];
const openIndexes: ArtifactIndex[] = [];

function setupSession(): { sessionDir: string; store: FileArtifactStore } {
  const sessionDir = mkdtempSync(join(tmpdir(), "mh-artifact-index-"));
  tempDirs.push(sessionDir);
  const records: SessionRecord[] = [];
  const sessionStore: SessionStore = {
    sessionId: "sess_idx",
    sessionDir,
    projectRoot: sessionDir,
    append<T extends SessionRecordInput>(
      record: T,
    ): Extract<SessionRecord, { kind: T["kind"] }> {
      const full = {
        ...record,
        schemaVersion: SCHEMA_VERSION,
        seq: records.length + 1,
        ts: "2026-12-26T00:00:00.000Z",
      } as unknown as Extract<SessionRecord, { kind: T["kind"] }>;
      records.push(full);
      return full;
    },
    getRecords: () => records,
    getLastSeq: () => records.length,
    getRecordsSince: (seq: number) => records.filter((r) => r.seq > seq),
    close: async () => {},
  };
  return { sessionDir, store: new FileArtifactStore(sessionStore) };
}

function track(index: ArtifactIndex): ArtifactIndex {
  openIndexes.push(index);
  return index;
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
  while (openIndexes.length > 0) {
    openIndexes.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ArtifactIndex", () => {
  test("creates session-scoped SQLite FTS5 index with mode 0600", async () => {
    const { sessionDir, store } = setupSession();
    await store.writeArtifact({ kind: "output", view: "text", content: "hello world" });

    const dbPath = join(sessionDir, ARTIFACT_INDEX_FILENAME);
    const index = track(new ArtifactIndex({ dbPath }));
    const outcome = await index.search(store, "hello");

    expect(outcome.engine).toBe("fts5");
    expect(outcome.hits.length).toBe(1);
    expect(existsSync(dbPath)).toBe(true);
    expect(statSync(dbPath).mode & 0o777).toBe(0o600);
  });

  test("supports porter stemming, strict AND matching, and OR fallback", async () => {
    const { store } = setupSession();
    await store.writeArtifact({
      kind: "output",
      view: "text",
      content: [
        "All dashboard widgets are healthy.",
        "Failed uploads are retried 6 times before they are dropped.",
        "The staging certificate expires on 2027-03-18.",
        "The export worker listens on port 7391.",
      ].join("\n"),
    });

    const index = track(new ArtifactIndex({ dbPath: ":memory:" }));

    // Porter stemming + strict AND: "retrying" -> "retri", "upload" -> "upload".
    const andOutcome = await index.search(store, "retrying failed upload");
    expect(andOutcome.engine).toBe("fts5");
    expect(andOutcome.matchMode).toBe("and");
    expect(andOutcome.hits.map((h) => h.startLine)).toEqual([2]);

    // Multi-word OR fallback when strict AND returns 0: "retry" matches "retried".
    const orOutcome = await index.search(store, "retry attempts");
    expect(orOutcome.matchMode).toBe("or");
    expect(orOutcome.hits.map((h) => h.startLine)).toContain(2);
    expect(orOutcome.hits[0]!.text).toContain("retried 6 times");

    // Stemming on verb tense: "expire" matches "expires".
    const expireOutcome = await index.search(store, "staging certificate expire");
    expect(expireOutcome.matchMode).toBe("and");
    expect(expireOutcome.hits.map((h) => h.startLine)).toEqual([3]);
  });

  test("ranks BM25 matches across multiple artifacts", async () => {
    const { store } = setupSession();
    const out1 = await store.writeArtifact({
      kind: "output",
      view: "text",
      content: [
        "General startup completed without warnings.",
        "Timeout occurred once during sync.",
      ].join("\n"),
    });
    const out2 = await store.writeArtifact({
      kind: "branch",
      view: "text",
      content: [
        "Database pool timeout timeout timeout on billing replica.",
        "Unrelated note about formatting.",
      ].join("\n"),
    });

    const index = track(new ArtifactIndex({ dbPath: ":memory:" }));
    const outcome = await index.search(store, "billing timeout");
    expect(outcome.matchMode).toBe("and");
    expect(outcome.hits.length).toBe(1);
    expect(outcome.hits[0]!.ref).toBe(out2.ref);
    expect(outcome.hits[0]!.startLine).toBe(1);

    const broad = await index.search(store, "timeout");
    expect(broad.hits.length).toBe(2);
    expect(broad.hits[0]!.ref).toBe(out2.ref);
    expect(broad.hits[1]!.ref).toBe(out1.ref);
  });

  test("indexes json_pretty unified view with matching line numbers", async () => {
    const { store } = setupSession();
    const payload = JSON.stringify({
      service: "billing",
      config: { replicationSlot: "slot_cobalt_19", retries: 6 },
    });
    const entry = await store.writeArtifact({ kind: "output", view: "json_pretty", content: payload });

    const index = track(new ArtifactIndex({ dbPath: ":memory:" }));
    const outcome = await index.search(store, "slot_cobalt_19");
    expect(outcome.hits.length).toBe(1);
    expect(outcome.hits[0]!.ref).toBe(entry.ref);
    expect(outcome.hits[0]!.startLine).toBe(4);
    expect(outcome.hits[0]!.text).toContain("slot_cobalt_19");
  });

  test("safely escapes FTS5 syntax operators and punctuation", async () => {
    const { store } = setupSession();
    await store.writeArtifact({
      kind: "output",
      view: "text",
      content: "alpha error NOT found in module:auth (beta)*",
    });

    const index = track(new ArtifactIndex({ dbPath: ":memory:" }));
    const outcome = await index.search(store, 'OR NOT "auth": (error)* -beta');
    expect(outcome.hits.length).toBe(1);
    expect(outcome.hits[0]!.startLine).toBe(1);
  });

  test("chunks long lines without splitting UTF-16 surrogate pairs", async () => {
    const { store } = setupSession();
    const line = `${"🚀".repeat(1200)}NEEDLE_ROCKET_TOKEN${"🔥".repeat(1200)}`;
    await store.writeArtifact({ kind: "output", view: "text", content: line });

    const index = track(new ArtifactIndex({ dbPath: ":memory:", chunkChars: 500, chunkOverlap: 80 }));
    const outcome = await index.search(store, "NEEDLE_ROCKET_TOKEN");
    expect(outcome.hits.length).toBe(1);
    expect(outcome.hits[0]!.charOffset).toBeGreaterThan(0);
    expect(outcome.hits[0]!.text).toContain("NEEDLE_ROCKET_TOKEN");
    expect(hasLoneSurrogate(outcome.hits[0]!.text)).toBe(false);
  });

  test("skips missing artifact files during cross-artifact sync", async () => {
    const { store } = setupSession();
    const gone = await store.writeArtifact({ kind: "output", view: "text", content: "ephemeral secret" });
    const kept = await store.writeArtifact({ kind: "output", view: "text", content: "persistent signal" });
    unlinkSync(store.resolveSafePath(gone.ref));

    const index = track(new ArtifactIndex({ dbPath: ":memory:" }));
    const outcome = await index.search(store, "signal");
    expect(outcome.hits.length).toBe(1);
    expect(outcome.hits[0]!.ref).toBe(kept.ref);
  });

  test("falls back cleanly to stemmed token-overlap engine when forceFallback is enabled", async () => {
    const { store } = setupSession();
    await store.writeArtifact({
      kind: "output",
      view: "text",
      content: [
        "All systems nominal.",
        "Failed uploads are retried 6 times before they are dropped.",
        "Staging certificate expires tomorrow.",
      ].join("\n"),
    });

    const index = track(new ArtifactIndex({ forceFallback: true }));
    const andOutcome = await index.search(store, "retrying upload");
    expect(andOutcome.engine).toBe("fallback");
    expect(andOutcome.matchMode).toBe("and");
    expect(andOutcome.hits.map((h) => h.startLine)).toEqual([2]);

    const orOutcome = await index.search(store, "retry attempts");
    expect(orOutcome.engine).toBe("fallback");
    expect(orOutcome.matchMode).toBe("or");
    expect(orOutcome.hits.map((h) => h.startLine)).toContain(2);

    const miss = await index.search(store, "nonexistent_symbol");
    expect(miss.hits).toEqual([]);
    expect(miss.matchMode).toBe("none");
  });
});
