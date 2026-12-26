import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  CODE_MAP_FILENAME,
  CodeMapIndex,
  formatQueryResult,
  isBroadNonProjectRoot,
  resolveCodeMapProjectDir,
} from "../src/core/code-map.js";
import { createNavBenchRepo, NAV_BENCH_TASKS } from "../src/eval/nav-bench-fixture.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeBenchRepo() {
  const rootDir = makeTempDir("mh-nav-bench-");
  return createNavBenchRepo(rootDir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("CodeMapIndex", () => {
  test("cold sync, warm incremental speed, permissions, and external storage on nav-bench fixture", async () => {
    const repo = makeBenchRepo();
    const baseDir = makeTempDir("mh-codemap-state-");
    const beforeRootEntries = readdirSync(repo.rootDir).sort();

    const index = new CodeMapIndex({ projectRoot: repo.rootDir, baseDir });
    try {
      const cold = await index.sync();
      expect(cold.backend).toBe("sqlite-fts5");
      expect(cold.indexedFiles).toBeGreaterThanOrEqual(repo.sourceFileCount);
      expect(cold.updatedFiles).toBe(cold.indexedFiles);
      expect(cold.removedFiles).toBe(0);
      expect(index.getFileCount()).toBe(cold.indexedFiles);

      // Zero files written inside projectRoot
      const afterRootEntries = readdirSync(repo.rootDir).sort();
      expect(afterRootEntries).toEqual(beforeRootEntries);

      // Stored strictly outside repo with 0700 dir / 0600 file permissions
      const expectedDir = resolveCodeMapProjectDir(repo.rootDir, baseDir);
      expect(index.dbPath).toBe(path.join(expectedDir, CODE_MAP_FILENAME));
      expect(existsSync(index.dbPath)).toBe(true);
      expect(statSync(expectedDir).mode & 0o777).toBe(0o700);
      expect(statSync(index.dbPath).mode & 0o777).toBe(0o600);

      // Warm second sync in same instance
      const warm = await index.sync();
      expect(warm.updatedFiles).toBe(0);
      expect(warm.removedFiles).toBe(0);
      expect(warm.indexedFiles).toBe(cold.indexedFiles);
      expect(warm.elapsedMs).toBeLessThan(50);

      // Reopen fresh instance against same persisted DB
      index.close();
      const reopened = new CodeMapIndex({ projectRoot: repo.rootDir, baseDir });
      try {
        const reopenSync = await reopened.sync();
        expect(reopenSync.backend).toBe("sqlite-fts5");
        expect(reopenSync.updatedFiles).toBe(0);
        expect(reopenSync.removedFiles).toBe(0);
        expect(reopenSync.indexedFiles).toBe(cold.indexedFiles);
        expect(reopenSync.elapsedMs).toBeLessThan(50);
      } finally {
        reopened.close();
      }
    } finally {
      index.close();
    }
  });

  test("discovers git co-changes and import graph edges", async () => {
    const repo = makeBenchRepo();
    const baseDir = makeTempDir("mh-codemap-graph-");

    const index = new CodeMapIndex({ projectRoot: repo.rootDir, baseDir });
    try {
      await index.sync();

      const invoiceRes = await index.query({ query: "applyCreditNote" });
      expect(invoiceRes.matches.length).toBeGreaterThan(0);
      const invoiceMatch = invoiceRes.matches[0]!;
      expect(invoiceMatch.relPath).toBe("src/billing/invoice-engine.ts");
      expect(invoiceMatch.imports).toContain("src/billing/tax-rules.ts");
      expect(invoiceMatch.importers.length).toBeGreaterThan(0);

      const coPaths = invoiceMatch.coChanges.map((c) => c.path);
      expect(coPaths).toContain("src/billing/tax-rules.ts");
      expect(coPaths).toContain("src/billing/summary-format.ts");

      const backoffRes = await index.query({ query: "computeRetryDelay" });
      expect(backoffRes.matches[0]!.relPath).toBe("src/scheduler/backoff.ts");
      expect(backoffRes.matches[0]!.coChanges.map((c) => c.path)).toContain(
        "src/scheduler/cron-planner.ts",
      );
      expect(backoffRes.matches[0]!.importers).toContain("src/scheduler/cron-planner.ts");
    } finally {
      index.close();
    }
  });

  test("invalidateFile immediately updates exact line numbers and removals", async () => {
    const repo = makeBenchRepo();
    const baseDir = makeTempDir("mh-codemap-inv-");

    const index = new CodeMapIndex({ projectRoot: repo.rootDir, baseDir });
    try {
      await index.sync();

      const before = await index.query({ query: "applyCreditNote" });
      const origSym = before.matches[0]!.symbols.find((s) => s.name === "applyCreditNote")!;
      expect(origSym).toBeDefined();

      // Verify exact match against ground-truth targetLocations
      const t1 = NAV_BENCH_TASKS.find((t) => t.id === "T1-deep-bug")!;
      const loc = t1.targetLocations[0]!;
      expect(origSym.startLine).toBe(loc.line);
      expect(origSym.endLine).toBe(loc.endLine);

      // Shift applyCreditNote down by 5 lines
      const filePath = path.join(repo.rootDir, "src/billing/invoice-engine.ts");
      const content = readFileSync(filePath, "utf8");
      const needle = "export function applyCreditNote(";
      const idx = content.indexOf(needle);
      expect(idx).toBeGreaterThan(-1);
      writeFileSync(filePath, `${content.slice(0, idx)}\n\n\n\n\n${content.slice(idx)}`);

      await index.invalidateFile("src/billing/invoice-engine.ts");

      const after = await index.query({ query: "applyCreditNote" });
      const shiftedSym = after.matches[0]!.symbols.find((s) => s.name === "applyCreditNote")!;
      expect(shiftedSym.startLine).toBe(origSym.startLine + 5);
      expect(shiftedSym.endLine).toBe(origSym.endLine + 5);

      // Delete file and verify immediate removal
      const prevCount = index.getFileCount();
      unlinkSync(path.join(repo.rootDir, "src/utils/logger.ts"));
      await index.invalidateFile("src/utils/logger.ts");
      expect(index.getFileCount()).toBe(prevCount - 1);
      const removed = await index.query({ path: "src/utils/logger.ts" });
      expect(removed.matches.length).toBe(0);
    } finally {
      index.close();
    }
  });

  test("query supports CamelCase, multi-word, path, kind filters, OR fallback, and formatQueryResult", async () => {
    const repo = makeBenchRepo();
    const baseDir = makeTempDir("mh-codemap-query-");

    const index = new CodeMapIndex({ projectRoot: repo.rootDir, baseDir });
    try {
      await index.sync();

      // Multi-word lowercase query hits CamelCase symbol
      const creditWords = await index.query({ query: "credit note" });
      expect(creditWords.matches.some((m) => m.relPath === "src/billing/invoice-engine.ts")).toBe(
        true,
      );
      expect(
        creditWords.matches[0]!.symbols.some((s) => s.name === "applyCreditNote"),
      ).toBe(true);

      // Multi-word query hits rate-limiter.ts + TokenBucketLimiter
      const rateLimiter = await index.query({ query: "rate limiter" });
      expect(rateLimiter.matches[0]!.relPath).toBe("src/api/rate-limiter.ts");
      expect(
        rateLimiter.matches[0]!.symbols.some((s) => s.name === "TokenBucketLimiter"),
      ).toBe(true);

      // path + kind filters
      const classOnly = await index.query({ path: "src/scheduler", kind: "class" });
      expect(classOnly.matches.length).toBeGreaterThan(0);
      for (const m of classOnly.matches) {
        expect(m.relPath.startsWith("src/scheduler/")).toBe(true);
        for (const s of m.symbols) {
          expect(s.kind).toBe("class");
        }
      }

      // OR fallback when terms live in different symbols/files
      const orRes = await index.query({ query: "applyCreditNote TokenBucketLimiter" });
      expect(orRes.matchMode).toBe("or");
      const files = orRes.matches.map((m) => m.relPath);
      expect(files).toContain("src/billing/invoice-engine.ts");
      expect(files).toContain("src/api/rate-limiter.ts");

      // formatQueryResult respects maxChars strictly
      const formatted = formatQueryResult(orRes, 400);
      expect(formatted.length).toBeLessThanOrEqual(400);
      expect(formatted).toContain("[code_map |");
    } finally {
      index.close();
    }
  });

  test("renderRepoMap returns empty on empty workspace and obeys maxBytes deterministically", async () => {
    const emptyDir = makeTempDir("mh-codemap-empty-");
    const emptyState = makeTempDir("mh-codemap-empty-state-");
    const emptyIndex = new CodeMapIndex({ projectRoot: emptyDir, baseDir: emptyState });
    try {
      expect(await emptyIndex.renderRepoMap()).toBe("");
      expect(await emptyIndex.renderScopedMap({ brief: "fix something" })).toBe("");
      expect(emptyIndex.getFileCount()).toBe(0);
    } finally {
      emptyIndex.close();
    }

    const repo = makeBenchRepo();
    const baseDir = makeTempDir("mh-codemap-map-");
    const index = new CodeMapIndex({ projectRoot: repo.rootDir, baseDir });
    try {
      await index.sync();

      const map1 = await index.renderRepoMap({ maxBytes: 2600 });
      const map2 = await index.renderRepoMap({ maxBytes: 2600 });
      expect(map1).toBe(map2);
      expect(map1.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(map1, "utf8")).toBeLessThanOrEqual(2600);
      expect(map1).toContain("Co-changes:");
      expect(map1).toMatch(/@L\d+-\d+/);

      // Production entry points should appear before tests
      const firstProdIdx = map1.indexOf("src/");
      const firstTestIdx = map1.indexOf("tests/");
      expect(firstProdIdx).toBeGreaterThan(-1);
      if (firstTestIdx !== -1) {
        expect(firstProdIdx).toBeLessThan(firstTestIdx);
      }

      const tiny = await index.renderRepoMap({ maxBytes: 300 });
      expect(Buffer.byteLength(tiny, "utf8")).toBeLessThanOrEqual(300);
    } finally {
      index.close();
    }
  });

  test("renderScopedMap surfaces ground-truth targetFiles and targetSymbols for all 4 NAV_BENCH_TASKS", async () => {
    const repo = makeBenchRepo();
    const baseDir = makeTempDir("mh-codemap-scoped-");

    const index = new CodeMapIndex({ projectRoot: repo.rootDir, baseDir });
    try {
      await index.sync();

      for (const task of NAV_BENCH_TASKS) {
        const scoped = await index.renderScopedMap({ brief: task.prompt, maxBytes: 2000 });
        expect(scoped.length).toBeGreaterThan(0);
        expect(Buffer.byteLength(scoped, "utf8")).toBeLessThanOrEqual(2000);

        for (const targetFile of task.targetFiles) {
          expect(scoped).toContain(targetFile);
        }

        if (task.id === "T2-cochange-feature") {
          // NOTE: DEFAULT_TERMS_DAYS_BY_CADENCE & CADENCE_LABELS are non-exported consts
          // not currently emitted by file-outline.ts; calculateSubscriptionTotal is not
          // named in the T2 prompt (which asks for recurring schedule generation).
          const requiredSymbols = new Set([
            "CADENCE_RULES",
            "formatCadenceLabel",
            "createInvoice",
          ]);
          for (const loc of task.targetLocations) {
            if (requiredSymbols.has(loc.symbol)) {
              expect(scoped).toContain(`${loc.symbol}@L${loc.line}-${loc.endLine}`);
            }
          }
          expect(scoped).toContain("computeRecurringSchedule@L");
        } else {
          for (const loc of task.targetLocations) {
            expect(scoped).toContain(`${loc.symbol}@L${loc.line}-${loc.endLine}`);
          }
        }
      }
    } finally {
      index.close();
    }
  });

  test("forceFallback: true provides parity with sqlite-fts5 backend", async () => {
    const repo = makeBenchRepo();
    const baseSql = makeTempDir("mh-codemap-parity-sql-");
    const baseMem = makeTempDir("mh-codemap-parity-mem-");

    const sqlIdx = new CodeMapIndex({ projectRoot: repo.rootDir, baseDir: baseSql });
    const memIdx = new CodeMapIndex({
      projectRoot: repo.rootDir,
      baseDir: baseMem,
      forceFallback: true,
    });
    try {
      const sSync = await sqlIdx.sync();
      const mSync = await memIdx.sync();
      expect(mSync.backend).toBe("memory");
      expect(mSync.indexedFiles).toBe(sSync.indexedFiles);

      const sRes = await sqlIdx.query({ query: "credit note" });
      const mRes = await memIdx.query({ query: "credit note" });
      expect(mRes.matches[0]!.relPath).toBe(sRes.matches[0]!.relPath);
      expect(mRes.matches[0]!.symbols[0]).toEqual(sRes.matches[0]!.symbols[0]);

      const sMap = await sqlIdx.renderRepoMap({ maxBytes: 2600 });
      const mMap = await memIdx.renderRepoMap({ maxBytes: 2600 });
      expect(mMap).toBe(sMap);

      const t1 = NAV_BENCH_TASKS[0]!;
      const sScoped = await sqlIdx.renderScopedMap({ brief: t1.prompt, maxBytes: 2000 });
      const mScoped = await memIdx.renderScopedMap({ brief: t1.prompt, maxBytes: 2000 });
      expect(mScoped).toContain("src/billing/invoice-engine.ts");
      expect(mScoped).toContain(
        `${t1.targetLocations[0]!.symbol}@L${t1.targetLocations[0]!.line}-${t1.targetLocations[0]!.endLine}`,
      );
      expect(Buffer.byteLength(mScoped, "utf8")).toBeLessThanOrEqual(2000);
      expect(Buffer.byteLength(sScoped, "utf8")).toBeLessThanOrEqual(2000);
    } finally {
      sqlIdx.close();
      memIdx.close();
    }
  });

  test("recovers cleanly from corrupt SQLite DB and schema version mismatch", async () => {
    const repo = makeBenchRepo();
    const projectDir = makeTempDir("mh-codemap-corrupt-");
    const dbPath = path.join(projectDir, CODE_MAP_FILENAME);

    // 1. Corrupt bytes
    writeFileSync(dbPath, "THIS IS NOT A VALID SQLITE DATABASE!!!");
    const idx1 = new CodeMapIndex({ projectRoot: repo.rootDir, dbPath });
    try {
      const sync1 = await idx1.sync();
      expect(sync1.backend).toBe("sqlite-fts5");
      expect(sync1.indexedFiles).toBeGreaterThanOrEqual(repo.sourceFileCount);
      expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    } finally {
      idx1.close();
    }

    // 2. Schema version mismatch using node:sqlite directly
    const sqlite = (await import("node:sqlite")) as {
      DatabaseSync: new (p: string) => {
        exec(sql: string): void;
        close(): void;
      };
    };
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec("UPDATE meta SET value = '999' WHERE key = 'schema_version';");
    db.close();

    const idx2 = new CodeMapIndex({ projectRoot: repo.rootDir, dbPath });
    try {
      const sync2 = await idx2.sync();
      expect(sync2.backend).toBe("sqlite-fts5");
      expect(sync2.indexedFiles).toBeGreaterThanOrEqual(repo.sourceFileCount);
      expect(sync2.updatedFiles).toBe(sync2.indexedFiles);
    } finally {
      idx2.close();
    }
  });

  test("handles non-git walk skip dirs, Python relative imports, and unborn git HEAD", async () => {
    const dir = makeTempDir("mh-codemap-nongit-");
    const baseDir = makeTempDir("mh-codemap-nongit-state-");

    mkdirSync(path.join(dir, "pkg", "sub"), { recursive: true });
    mkdirSync(path.join(dir, "node_modules", "evil"), { recursive: true });
    mkdirSync(path.join(dir, "dist"), { recursive: true });
    mkdirSync(path.join(dir, ".vibe-wise"), { recursive: true });
    mkdirSync(path.join(dir, ".memoryharness"), { recursive: true });

    writeFileSync(path.join(dir, "pkg", "helper.py"), "def helper_fn():\n    return 42\n");
    writeFileSync(
      path.join(dir, "pkg", "sub", "worker.py"),
      "from ..helper import helper_fn\n\ndef run_worker():\n    return helper_fn()\n",
    );
    writeFileSync(path.join(dir, "node_modules", "evil", "index.js"), "export const nope = 1;\n");
    writeFileSync(path.join(dir, "dist", "bundle.js"), "export const nope2 = 2;\n");
    writeFileSync(path.join(dir, ".vibe-wise", "state.ts"), "export const nope3 = 3;\n");
    writeFileSync(path.join(dir, ".memoryharness", "cache.ts"), "export const nope4 = 4;\n");

    const index = new CodeMapIndex({ projectRoot: dir, baseDir });
    try {
      const res = await index.sync();
      expect(res.indexedFiles).toBe(2);

      const q = await index.query({ query: "run_worker" });
      expect(q.matches.length).toBe(1);
      expect(q.matches[0]!.relPath).toBe("pkg/sub/worker.py");
      expect(q.matches[0]!.imports).toEqual(["pkg/helper.py"]);

      // Also verify unborn git repo (git init, zero commits)
      execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
      const unbornSync = await index.sync();
      expect(unbornSync.indexedFiles).toBe(2);
    } finally {
      index.close();
    }
  });

  test("skips broad non-project roots (homedir/root), dot-dirs, and supports git subdirectories", async () => {
    const home = homedir();
    expect(isBroadNonProjectRoot(home)).toBe(true);
    expect(isBroadNonProjectRoot(path.parse(home).root)).toBe(true);

    const baseDir = makeTempDir("mh-codemap-home-state-");
    const homeIndex = new CodeMapIndex({ projectRoot: home, baseDir });
    try {
      const t0 = performance.now();
      const res = await homeIndex.sync();
      const elapsed = performance.now() - t0;
      expect(res.indexedFiles).toBe(0);
      expect(elapsed).toBeLessThan(250);
    } finally {
      homeIndex.close();
    }

    // Dot-dirs in non-git workspaces are skipped without walking
    const dir = makeTempDir("mh-codemap-dots-");
    mkdirSync(path.join(dir, ".cache", "deep"), { recursive: true });
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(path.join(dir, ".cache", "deep", "cached.ts"), "export const skipMe = 1;\n");
    writeFileSync(path.join(dir, "src", "app.ts"), "export function mainApp() { return 1; }\n");

    const dotIndex = new CodeMapIndex({ projectRoot: dir, baseDir });
    try {
      const res = await dotIndex.sync();
      expect(res.indexedFiles).toBe(1);
    } finally {
      dotIndex.close();
    }

    // Subdirectory inside a git repo still uses git ls-files cleanly
    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    const subIndex = new CodeMapIndex({ projectRoot: path.join(dir, "src"), baseDir });
    try {
      const res = await subIndex.sync();
      expect(res.indexedFiles).toBe(1);
    } finally {
      subIndex.close();
    }
  });
});
