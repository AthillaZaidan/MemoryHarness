import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  NAV_BENCH_TASKS,
  applyReferenceSolution,
  createNavBenchRepo,
  getNavBenchTask,
  verifyTask,
} from "../src/eval/nav-bench-fixture.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "nav-bench-fixture-test-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("nav-bench-fixture", () => {
  test("creates deterministic 30+ source file repo with 3 large files in < 1.5s", () => {
    const dir = makeTempDir();
    const startMs = performance.now();
    const info = createNavBenchRepo(dir);
    const elapsedMs = performance.now() - startMs;

    expect(elapsedMs).toBeLessThan(1_500);
    expect(info.sourceFileCount).toBeGreaterThanOrEqual(30);
    expect(info.fileCount).toBeGreaterThanOrEqual(33);
    expect(info.commits).toBeGreaterThanOrEqual(8);
    expect(info.commits).toBeLessThanOrEqual(12);

    // Check expected module directories exist
    for (const sub of ["src/auth", "src/billing", "src/scheduler", "src/storage", "src/api", "src/utils", "tests"]) {
      expect(existsSync(path.join(dir, sub))).toBe(true);
    }

    // Check 3 genuinely large files (500–750 lines) with 15+ exports each
    expect(info.largeFiles.length).toBe(3);
    for (const lf of info.largeFiles) {
      expect(lf.lines).toBeGreaterThanOrEqual(500);
      expect(lf.lines).toBeLessThanOrEqual(750);
      const content = readFileSync(path.join(dir, lf.path), "utf8");
      const exportCount = (content.match(/^export\s+/gm) ?? []).length;
      expect(exportCount).toBeGreaterThanOrEqual(15);
    }

    // Check multi-hop imports exist
    const router = readFileSync(path.join(dir, "src/api/router.ts"), "utf8");
    const engine = readFileSync(path.join(dir, "src/billing/invoice-engine.ts"), "utf8");
    const taxRules = readFileSync(path.join(dir, "src/billing/tax-rules.ts"), "utf8");
    const planner = readFileSync(path.join(dir, "src/scheduler/cron-planner.ts"), "utf8");
    expect(router).toContain("../billing/invoice-engine.ts");
    expect(router).toContain("../scheduler/cron-planner.ts");
    expect(router).toContain("./rate-limiter.ts");
    expect(engine).toContain("./tax-rules.ts");
    expect(taxRules).toContain("../utils/currency.ts");
    expect(planner).toContain("./backoff.ts");
  });

  test("initializes real git history with genuine co-change pairs and no hooks", () => {
    const dir = makeTempDir();
    createNavBenchRepo(dir);

    const hooksPath = execFileSync("git", ["config", "--local", "core.hooksPath"], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
    expect(hooksPath).toBe("/dev/null");

    const logOutput = execFileSync("git", ["log", "-n", "20", "--name-only", "--pretty=format:---"], {
      cwd: dir,
      encoding: "utf8",
    });
    const commits = logOutput
      .split("---")
      .map((chunk) =>
        chunk
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean),
      )
      .filter((files) => files.length > 0);

    expect(commits.length).toBeGreaterThanOrEqual(8);
    expect(commits.length).toBeLessThanOrEqual(12);

    const countCoChange = (a: string, b: string) =>
      commits.filter((files) => files.includes(a) && files.includes(b)).length;

    expect(
      countCoChange("src/billing/tax-rules.ts", "src/billing/invoice-engine.ts"),
    ).toBeGreaterThanOrEqual(3);
    expect(
      countCoChange("src/billing/tax-rules.ts", "src/billing/summary-format.ts"),
    ).toBeGreaterThanOrEqual(3);
    expect(
      countCoChange("src/scheduler/backoff.ts", "src/scheduler/cron-planner.ts"),
    ).toBeGreaterThanOrEqual(3);
    expect(
      countCoChange("src/api/rate-limiter.ts", "src/api/router.ts"),
    ).toBeGreaterThanOrEqual(2);
  });

  test("ground-truth targetLocations match exact symbol lines and prompts avoid line leaks", () => {
    const dir = makeTempDir();
    createNavBenchRepo(dir);

    expect(NAV_BENCH_TASKS.map((t) => t.id)).toEqual([
      "T1-deep-bug",
      "T2-cochange-feature",
      "T3-cross-module",
      "T4-scoped-subagent",
    ]);

    for (const task of NAV_BENCH_TASKS) {
      // Prompt should never hand-feed exact line numbers
      expect(task.prompt).not.toMatch(/\bline\s+\d+\b/i);
      expect(task.prompt).not.toMatch(/\bL\d+-L\d+\b/);
      expect(task.targetFiles.length).toBeGreaterThanOrEqual(1);
      expect(task.targetSymbols.length).toBeGreaterThanOrEqual(1);
      expect(task.targetLocations.length).toBeGreaterThanOrEqual(1);

      for (const loc of task.targetLocations) {
        const lines = readFileSync(path.join(dir, loc.file), "utf8").split("\n");
        const startText = lines[loc.line - 1] ?? "";
        const endText = lines[loc.endLine - 1] ?? "";
        const shortName = loc.symbol.includes(".")
          ? loc.symbol.split(".").pop()!
          : loc.symbol;
        expect(startText).toContain(shortName);
        expect(loc.endLine).toBeGreaterThan(loc.line);
        expect(endText.trim().endsWith("}") || endText.trim().endsWith("};")).toBe(true);
      }
    }

    // Verify large-file buried symbol positions
    const t1 = getNavBenchTask("T1-deep-bug").targetLocations[0]!;
    expect(t1.line).toBeGreaterThanOrEqual(480);
    expect(t1.line).toBeLessThanOrEqual(540);
    expect(t1.endLine).toBeGreaterThan(t1.line + 30);

    const t3Planner = getNavBenchTask("T3-cross-module").targetLocations.find(
      (loc) => loc.file === "src/scheduler/cron-planner.ts",
    )!;
    expect(t3Planner.line).toBeGreaterThanOrEqual(400);
    expect(t3Planner.line).toBeLessThanOrEqual(460);

    const t4Dispatch = getNavBenchTask("T4-scoped-subagent").targetLocations.find(
      (loc) => loc.file === "src/api/router.ts",
    )!;
    expect(t4Dispatch.line).toBeGreaterThanOrEqual(380);
    expect(t4Dispatch.line).toBeLessThanOrEqual(480);
    expect(t4Dispatch.endLine - t4Dispatch.line).toBeGreaterThanOrEqual(20);
  });

  test("fixture has zero non-node runtime dependencies", () => {
    const source = readFileSync(
      path.join(import.meta.dir, "..", "src/eval/nav-bench-fixture.ts"),
      "utf8",
    );
    const header = source.split("\n\n")[0] ?? "";
    const imports = [...header.matchAll(/^import\s+.*?\s+from\s+["']([^"']+)["']/gm)].map(
      (m) => m[1]!,
    );
    expect(imports.length).toBeGreaterThan(0);
    for (const spec of imports) {
      expect(spec.startsWith("node:")).toBe(true);
    }
  });

  test("baseline tests pass while all 4 tasks fail untouched and pass with reference solution", async () => {
    // Confirm baseline unit tests pass on untouched fixture (bun test writes summary to stderr)
    const baselineDir = makeTempDir("nav-bench-baseline-");
    createNavBenchRepo(baselineDir);
    const baselineRun = spawnSync(process.execPath, ["test"], {
      cwd: baselineDir,
      encoding: "utf8",
    });
    expect(baselineRun.status).toBe(0);
    expect(`${baselineRun.stdout}\n${baselineRun.stderr}`).toContain("0 fail");

    // Check every task independently: untouched fails, reference passes
    for (const task of NAV_BENCH_TASKS) {
      const taskDir = makeTempDir(`nav-bench-${task.id}-`);
      createNavBenchRepo(taskDir);

      const before = await verifyTask(taskDir, task.id);
      expect(before.passed).toBe(false);

      applyReferenceSolution(taskDir, task.id);

      const after = await verifyTask(taskDir, task.id);
      expect(after.passed).toBe(true);
    }
  }, 30_000);
});
