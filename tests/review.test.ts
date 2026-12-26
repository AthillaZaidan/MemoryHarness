import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CacheSimAdapter } from "../src/api-lane/adapters/cache-sim.js";
import { createWiredApiLane } from "../src/api-lane/factory.js";
import { createCompleter } from "../src/cli/complete.js";
import { ReplSession, type ReplSessionOptions } from "../src/cli/repl.js";
import { parseReviewArgs } from "../src/cli/review-commands.js";
import { detectTermCaps } from "../src/cli/ui/caps.js";
import type { AdapterRequest } from "../src/core/types.js";
import {
  buildReviewerPrompt,
  collectReviewDiff,
  formatReviewReport,
  parseReviewFindings,
  pickReviewers,
  synthesizeReview,
} from "../src/runtime/review.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test User");
}

function writeAndCommit(dir: string, relPath: string, content: string, message: string): void {
  const full = path.join(dir, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
  git(dir, "add", relPath);
  git(dir, "commit", "-m", message);
}

let tempDir: string;
let repoDir: string;

beforeEach(() => {
  tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), "mh-review-")));
  repoDir = path.join(tempDir, "repo");
  initGitRepo(repoDir);
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("collectReviewDiff", () => {
  test("throws clean error outside a git repository", () => {
    const nonGit = path.join(tempDir, "plain");
    mkdirSync(nonGit, { recursive: true });
    expect(() => collectReviewDiff({ projectRoot: nonGit })).toThrow("Not a git repository");
  });

  test("rejects combining --staged with base", () => {
    writeAndCommit(repoDir, "a.ts", "export const a = 1;\n", "init");
    expect(() => collectReviewDiff({ projectRoot: repoDir, base: "HEAD", staged: true })).toThrow(
      "Cannot combine --staged",
    );
  });

  test("rejects invalid or option-like base refs", () => {
    writeAndCommit(repoDir, "a.ts", "export const a = 1;\n", "init");
    expect(() => collectReviewDiff({ projectRoot: repoDir, base: "--stat" })).toThrow(
      "Invalid git base ref",
    );
    expect(() => collectReviewDiff({ projectRoot: repoDir, base: "nonexistent-branch" })).toThrow(
      "Git ref not found",
    );
  });

  test("collects working tree + staged changes when dirty", () => {
    writeAndCommit(repoDir, "app.ts", "export const x = 1;\n", "init");
    writeFileSync(path.join(repoDir, "app.ts"), "export const x = 2;\n");
    writeFileSync(path.join(repoDir, "staged.ts"), "export const s = true;\n");
    git(repoDir, "add", "staged.ts");

    const diff = collectReviewDiff({ projectRoot: repoDir });
    expect(diff.isEmpty).toBe(false);
    expect(diff.label).toBe("working tree + staged changes");
    expect(diff.files.sort()).toEqual(["app.ts", "staged.ts"]);
    expect(diff.diffText).toContain("export const x = 2;");
    expect(diff.diffText).toContain("export const s = true;");
    expect(diff.truncated).toBe(false);
  });

  test("collects only staged changes with staged: true", () => {
    writeAndCommit(repoDir, "app.ts", "export const x = 1;\n", "init");
    writeFileSync(path.join(repoDir, "app.ts"), "export const x = 999;\n");
    writeFileSync(path.join(repoDir, "staged.ts"), "export const staged = 1;\n");
    git(repoDir, "add", "staged.ts");

    const diff = collectReviewDiff({ projectRoot: repoDir, staged: true });
    expect(diff.label).toBe("staged changes");
    expect(diff.files).toEqual(["staged.ts"]);
    expect(diff.diffText).toContain("export const staged = 1;");
    expect(diff.diffText).not.toContain("export const x = 999;");
  });

  test("falls back to HEAD~1..HEAD when working tree is clean", () => {
    writeAndCommit(repoDir, "app.ts", "export const v = 1;\n", "first");
    writeAndCommit(repoDir, "app.ts", "export const v = 2;\n", "second");

    const diff = collectReviewDiff({ projectRoot: repoDir });
    expect(diff.isEmpty).toBe(false);
    expect(diff.label).toBe("last commit (HEAD~1..HEAD)");
    expect(diff.files).toEqual(["app.ts"]);
    expect(diff.diffText).toContain("-export const v = 1;");
    expect(diff.diffText).toContain("+export const v = 2;");
  });

  test("returns isEmpty true for clean single-commit repo", () => {
    writeAndCommit(repoDir, "app.ts", "export const v = 1;\n", "only commit");
    const diff = collectReviewDiff({ projectRoot: repoDir });
    expect(diff.isEmpty).toBe(true);
    expect(diff.files).toEqual([]);
  });

  test("diffs explicit base...HEAD", () => {
    writeAndCommit(repoDir, "app.ts", "export const v = 1;\n", "base commit");
    git(repoDir, "checkout", "-b", "feature");
    writeAndCommit(repoDir, "feature.ts", "export const f = 'hi';\n", "feature commit");

    const diff = collectReviewDiff({ projectRoot: repoDir, base: "main" });
    expect(diff.isEmpty).toBe(false);
    expect(diff.label).toBe("main...HEAD");
    expect(diff.files).toEqual(["feature.ts"]);
    expect(diff.diffText).toContain("export const f = 'hi';");
  });

  test("truncates oversized diffs cleanly on UTF-8 boundaries", () => {
    const bigContent = `${"export const line = '🚀 unicode data padding';\n".repeat(40)}`;
    writeAndCommit(repoDir, "big.ts", "export const line = 'start';\n", "init");
    writeFileSync(path.join(repoDir, "big.ts"), bigContent);

    const diff = collectReviewDiff({ projectRoot: repoDir, maxBytes: 300 });
    expect(diff.truncated).toBe(true);
    expect(Buffer.byteLength(diff.diffText, "utf8")).toBeLessThanOrEqual(300);
    expect(diff.diffText).not.toContain("\uFFFD");
  });
});

describe("pickReviewers", () => {
  test("picks two distinct providers with complementary lenses when available", () => {
    const reviewers = pickReviewers({
      activeLane: "claude-cli",
      availableLanes: ["claude-cli", "agy-cli", "openai"],
    });
    expect(reviewers).toHaveLength(2);
    expect(reviewers[0]!.lane).toBe("claude-cli");
    expect(reviewers[0]!.lens).toBe("correctness");
    expect(reviewers[1]!.lane).toBe("agy-cli");
    expect(reviewers[1]!.lens).toBe("security");
  });

  test("picks two independent reviewers on active lane when only one provider is ready", () => {
    const reviewers = pickReviewers({
      activeLane: "claude-cli",
      availableLanes: ["claude-cli"],
    });
    expect(reviewers).toHaveLength(2);
    expect(reviewers[0]!.lane).toBe("claude-cli");
    expect(reviewers[0]!.lens).toBe("correctness");
    expect(reviewers[1]!.lane).toBe("claude-cli");
    expect(reviewers[1]!.lens).toBe("security");
  });

  test("uses explicit requested lanes", () => {
    const reviewers = pickReviewers({
      activeLane: "sim",
      availableLanes: ["claude-cli", "agy-cli"],
      requestedLanes: ["openai", "agy-cli"],
    });
    expect(reviewers.map((r) => [r.lane, r.lens])).toEqual([
      ["openai", "correctness"],
      ["agy-cli", "security"],
    ]);
  });

  test("runs both lenses when a single explicit lane is requested", () => {
    const reviewers = pickReviewers({
      activeLane: "claude-cli",
      availableLanes: ["claude-cli", "agy-cli"],
      requestedLanes: ["agy-cli"],
    });
    expect(reviewers.map((r) => [r.lane, r.lens])).toEqual([
      ["agy-cli", "correctness"],
      ["agy-cli", "security"],
    ]);
  });
});

describe("parseReviewFindings & synthesizeReview", () => {
  test("parses structured format and NO_ISSUES cleanly", () => {
    expect(parseReviewFindings("NO_ISSUES", "r1")).toEqual([]);
    expect(parseReviewFindings("```\nNO_ISSUES\n```", "r1")).toEqual([]);

    const parsed = parseReviewFindings(
      [
        "HIGH | src/auth.ts:42 | Missing token expiry check — expired JWTs are accepted",
        "LOW | ./b/src/util.ts:10 | Unnecessary fallback — branch is unreachable",
      ].join("\n"),
      "Claude",
    );
    expect(parsed).toEqual([
      {
        severity: "HIGH",
        file: "src/auth.ts",
        line: 42,
        title: "Missing token expiry check",
        explanation: "expired JWTs are accepted",
        reviewer: "Claude",
      },
      {
        severity: "LOW",
        file: "src/util.ts",
        line: 10,
        title: "Unnecessary fallback",
        explanation: "branch is unreachable",
        reviewer: "Claude",
      },
    ]);
  });

  test("falls back to markdown bullet parsing when models deviate from pipe format", () => {
    const parsed = parseReviewFindings(
      [
        "- [CRITICAL] `src/db.ts:88` — SQL injection via string concatenation",
        "* **MEDIUM** src/cache.ts:19 - Race condition on concurrent eviction",
      ].join("\n"),
      "Gemini",
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      severity: "CRITICAL",
      file: "src/db.ts",
      line: 88,
      reviewer: "Gemini",
    });
    expect(parsed[1]).toMatchObject({
      severity: "MEDIUM",
      file: "src/cache.ts",
      line: 19,
      reviewer: "Gemini",
    });
  });

  test("deduplicates overlapping findings across reviewers within ±8 lines and promotes consensus", () => {
    const [r1, r2] = pickReviewers({
      activeLane: "claude-cli",
      availableLanes: ["claude-cli", "agy-cli"],
    });
    const synthesized = synthesizeReview(
      [
        {
          reviewer: r1!,
          status: "done",
          rawReport: [
            "HIGH | src/auth.ts:40 | Auth bypass — missing role guard",
            "HIGH | src/auth.ts:44 | Separate guard bug — wrong error code",
            "LOW | src/log.ts:5 | Silent drop — swallows write error",
          ].join("\n"),
        },
        {
          reviewer: r2!,
          status: "done",
          rawReport: [
            "CRITICAL | src/auth.ts:46 | Unauthenticated access — role check bypassed",
            "HIGH | src/api.ts:12 | SSRF risk — unchecked URL host",
            "MEDIUM | src/cache.ts:90 | Unbounded map — missing size cap",
          ].join("\n"),
        },
      ],
      { diffLabel: "main...HEAD", diffFiles: ["src/auth.ts", "src/api.ts"] },
    );

    // Same-reviewer findings at lines 40 and 44 stay distinct; r2 line 46 merges with r1 line 40 (distance 6 <= 8).
    expect(synthesized.consensusFindings).toHaveLength(1);
    const consensus = synthesized.consensusFindings[0]!;
    expect(consensus.severity).toBe("CRITICAL");
    expect(consensus.votes).toBe(2);
    expect(consensus.consensus).toBe(true);
    expect(consensus.file).toBe("src/auth.ts");
    expect(consensus.reviewers).toEqual([r1!.label, r2!.label]);

    // Strict severity order: CRITICAL > HIGH > MEDIUM > LOW
    expect(synthesized.findings.map((f) => f.severity)).toEqual([
      "CRITICAL",
      "HIGH",
      "HIGH",
      "MEDIUM",
      "LOW",
    ]);
    expect(synthesized.counts).toEqual({
      critical: 1,
      high: 2,
      medium: 1,
      low: 1,
      total: 5,
      consensus: 1,
    });

    const plain = formatReviewReport(synthesized, detectTermCaps({ stream: {}, plain: true }));
    expect(plain).toContain("Consensus (1)");
    expect(plain).toContain("[CRITICAL] [2/2]");
    expect(plain).toContain("Single-Reviewer Findings (4)");
    expect(plain).toContain("Summary: 5 total (1 consensus)");
    expect(plain).not.toContain("\x1b[");
  });

  test("handles all NO_ISSUES gracefully", () => {
    const reviewers = pickReviewers({ activeLane: "sim", availableLanes: [] });
    const synthesized = synthesizeReview(
      reviewers.map((reviewer) => ({ reviewer, status: "done" as const, rawReport: "NO_ISSUES" })),
      { diffLabel: "staged changes", diffFiles: ["a.ts"] },
    );
    expect(synthesized.findings).toEqual([]);
    const rendered = formatReviewReport(synthesized, detectTermCaps({ stream: {}, plain: true }));
    expect(rendered).toContain("No concrete issues found (NO_ISSUES).");
  });

  test("buildReviewerPrompt embeds lens focus, format rules, and diff", () => {
    const prompt = buildReviewerPrompt({
      diff: {
        label: "staged changes",
        files: ["a.ts"],
        stats: "a.ts | 1 +",
        diffText: "+const x = 1;\n",
        truncated: true,
        isEmpty: false,
      },
      lens: "security",
      reviewerLabel: "agy-cli (Gemini) · security",
    });
    expect(prompt).toContain("Security & Robustness");
    expect(prompt).toContain("SEVERITY | path:line | title — explanation");
    expect(prompt).toContain("NO_ISSUES");
    expect(prompt).toContain("truncated");
    expect(prompt).toContain("+const x = 1;");
  });
});

describe("parseReviewArgs & completion", () => {
  test("parses base, --staged, and --lanes variants", () => {
    expect(parseReviewArgs("")).toEqual({
      base: undefined,
      staged: false,
      requestedLanes: undefined,
    });
    expect(parseReviewArgs("main")).toEqual({
      base: "main",
      staged: false,
      requestedLanes: undefined,
    });
    expect(parseReviewArgs("--staged --lanes claude-cli,agy-cli")).toEqual({
      base: undefined,
      staged: true,
      requestedLanes: ["claude-cli", "agy-cli"],
    });
    expect(parseReviewArgs("origin/main --lanes=openai,agy-cli")).toEqual({
      base: "origin/main",
      staged: false,
      requestedLanes: ["openai", "agy-cli"],
    });
    expect(() => parseReviewArgs("--staged main")).toThrow("Cannot combine");
    expect(() => parseReviewArgs("--lanes")).toThrow("Missing value");
    expect(() => parseReviewArgs("--bogus")).toThrow("Unknown option");
  });

  test("completes /review flags and lanes", () => {
    const complete = createCompleter({
      commands: ["/review", "/help"],
      lanes: ["claude-cli", "agy-cli", "openai"],
    });
    expect(complete("/review --")[0]).toEqual(["--lanes", "--staged"]);
    expect(complete("/review --lanes ag")[0]).toEqual(["agy-cli"]);
    expect(complete("/review --lanes claude-cli,op")[0]).toEqual(["claude-cli,openai"]);
  });
});

describe("/review REPL integration", () => {
  let session: ReplSession;
  let requests: AdapterRequest[];
  let output: string;

  async function open(options: Partial<ReplSessionOptions> = {}): Promise<void> {
    requests = [];
    output = "";
    session = await ReplSession.open({
      projectRoot: repoDir,
      baseDir: path.join(tempDir, "state"),
      homeDir: path.join(tempDir, "home"),
      permissionMode: "yolo",
      io: { write: (text) => void (output += text), ask: async () => undefined },
      createLane: (request) =>
        createWiredApiLane({
          ...request,
          projectRoot: repoDir,
          adapter: new CacheSimAdapter({
            modelId: request.modelId,
            responder: (sent) => {
              requests.push(sent);
              const prompt = sent.nodes.at(-1)?.irView.text ?? "";
              if (prompt.includes("Correctness & Edge Cases")) {
                return {
                  stopReason: "end_turn",
                  text: [
                    "HIGH | src/calc.ts:2 | Off-by-one — adds 1 instead of subtracting",
                    "LOW | src/calc.ts:20 | Dead branch — unreachable condition",
                  ].join("\n"),
                };
              }
              return {
                stopReason: "end_turn",
                text: "CRITICAL | src/calc.ts:4 | Integer overflow — unchecked arithmetic input",
              };
            },
          }),
        }).lane,
      ...options,
    });
  }

  afterEach(async () => {
    await session.close();
  });

  test("reports empty diff clearly without starting agents", async () => {
    writeAndCommit(repoDir, "src/calc.ts", "export const add = (a: number, b: number) => a + b;\n", "init");
    await open();
    await session.handleLine("/review");
    expect(output).toContain("Nothing to review");
    expect(requests).toHaveLength(0);
  });

  test("runs parallel read-only explore reviewers and synthesizes consensus report", async () => {
    writeAndCommit(repoDir, "src/calc.ts", "export const sub = (a: number, b: number) => a - b;\n", "init");
    writeFileSync(path.join(repoDir, "src/calc.ts"), "export const sub = (a: number, b: number) => a + b;\n");
    await open({ agentLanes: ["sim:claude-sonnet-5-6", "sim:gemini-4"] });

    await session.handleLine("/review --lanes sim:claude-sonnet-5-6,sim:gemini-4");

    expect(requests).toHaveLength(2);
    expect(requests.map((r) => r.modelId).sort()).toEqual(["claude-sonnet-5-6", "gemini-4"]);
    for (const req of requests) {
      const toolNames = req.tools.map((t) => t.name);
      expect(toolNames).not.toContain("edit_file");
      expect(toolNames).not.toContain("run_shell");
      expect(toolNames).toContain("read_file");
    }
    expect(output).toContain("Adversarial Review — working tree + staged changes");
    expect(output).toContain("Consensus (1)");
    expect(output).toContain("[CRITICAL] [2/2]");
    expect(output).toContain("src/calc.ts:4");
    expect(output).toContain("Single-Reviewer Findings (1)");
    expect(output).toContain("src/calc.ts:20");
    expect(output).toContain("Summary: 2 total (1 consensus)");

    await session.handleLine("/help");
    expect(output).toContain("/review [base] [--staged] [--lanes <a,b>]");
  });
});
