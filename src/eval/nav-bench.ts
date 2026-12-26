import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CodeMapIndex,
  resolveCodeMapProjectDir,
  type CodeMapBackend,
} from "../core/code-map.js";
import {
  extractFileOutline,
  formatFileOutline,
  shouldAutoOutline,
} from "../core/file-outline.js";
import {
  NAV_BENCH_TASKS,
  createNavBenchRepo,
  getNavBenchTask,
  verifyTask,
  type NavBenchLargeFileInfo,
  type NavBenchTask,
  type NavBenchTaskId,
} from "./nav-bench-fixture.js";

export const NAV_BENCH_ARMS = [
  "agy-raw",
  "mh-baseline",
  "mh-fast-nav",
  "claude-raw",
  "mh-claude-baseline",
  "mh-claude-fast-nav",
] as const;

export type NavBenchArm = (typeof NAV_BENCH_ARMS)[number];

export const DEFAULT_NAV_BENCH_ARMS: readonly NavBenchArm[] = [
  "agy-raw",
  "mh-baseline",
  "mh-fast-nav",
];

export const NAV_BENCH_TASK_IDS: readonly NavBenchTaskId[] = NAV_BENCH_TASKS.map((t) => t.id);

const DEFAULT_OFFLINE_WARM_SYNC_MAX_MS = 150;
const DEFAULT_OFFLINE_MIN_SAVINGS_PCT = 50;
const DEFAULT_LIVE_LANE = "agy-cli";
const DEFAULT_LIVE_TIMEOUT_MS = 180_000;
const DEFAULT_SCOPED_MAP_MAX_BYTES = 2_000;
const DEFAULT_HEAD_LINES = 30;
const KILL_GRACE_MS = 2_000;

const AUTO_OUTLINE_BANNER = "[OUTLINE ONLY — implementation bodies omitted";

const READ_TOOL_RE = /^(read_file|view_file|view_file_outline|view_code_item|read)$/i;
const SEARCH_TOOL_RE =
  /^(grep|glob|search_text|find_files|grep_search|find_by_name|list_dir|ls|ripgrep|search_files)$/i;
const CODE_MAP_TOOL_RE = /^code_map$/i;
const EDIT_TOOL_RE =
  /^(edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|edit|multiedit|write|str_replace_editor|apply_patch)$/i;
const KNOWN_MCP_TOOL_SUFFIXES: readonly string[] = [
  "replace_file_content",
  "multi_replace_file_content",
  "str_replace_editor",
  "view_file_outline",
  "view_code_item",
  "write_to_file",
  "search_files",
  "find_by_name",
  "search_text",
  "apply_patch",
  "grep_search",
  "find_files",
  "read_file",
  "edit_file",
  "write_file",
  "view_file",
  "multiedit",
  "code_map",
  "list_dir",
  "ripgrep",
  "grep",
  "glob",
  "read",
  "edit",
  "write",
  "ls",
];

type JsonObject = Record<string, unknown>;
type ToolCategory = "read" | "search" | "code_map" | "edit" | "other";

export interface NavBenchGate {
  name: string;
  passed: boolean;
  actual: string;
  threshold: string;
}

export interface NavBenchOfflineOutlineTarget {
  taskId: NavBenchTaskId;
  file: string;
  symbol: string;
  expectedLine: number;
  expectedEndLine: number;
  actualLine: number | null;
  actualEndLine: number | null;
  indexed: boolean;
  exact: boolean;
  exported: boolean;
}

export interface NavBenchOfflineTaskRecall {
  taskId: NavBenchTaskId;
  targetFiles: readonly string[];
  recalledFiles: string[];
  missingFiles: string[];
  recall: number;
}

export interface NavBenchOfflineFileSavings {
  path: string;
  lines: number;
  shouldAutoOutline: boolean;
  rawBytes: number;
  outlineBytes: number;
  targetSliceBytes: number;
  combinedBytes: number;
  savedBytes: number;
  savingsPct: number;
}

export interface NavBenchOfflineReport {
  kind: "offline";
  backend: CodeMapBackend;
  repo: {
    fileCount: number;
    sourceFileCount: number;
    largeFiles: NavBenchLargeFileInfo[];
    commits: number;
  };
  coldSyncMs: number;
  warmSyncMs: number;
  outlineAccuracy: {
    totalTargets: number;
    indexedTargets: number;
    exactTargets: number;
    exactPct: number;
    unindexedTargets: string[];
    targets: NavBenchOfflineOutlineTarget[];
  };
  scopedMapFileRecall: {
    totalTargetFiles: number;
    recalledTargetFiles: number;
    recallPct: number;
    tasks: NavBenchOfflineTaskRecall[];
  };
  autoOutlineByteSavings: {
    rawBytes: number;
    outlineBytes: number;
    targetSliceBytes: number;
    combinedBytes: number;
    savedBytes: number;
    savingsPct: number;
    files: NavBenchOfflineFileSavings[];
  };
  gates: NavBenchGate[];
  passed: boolean;
}

export interface NavBenchOfflineOptions {
  warmSyncMaxMs?: number;
  minSavingsPct?: number;
  forceFallback?: boolean;
}

export interface NavBenchCommandRequest {
  arm: NavBenchArm;
  taskId: NavBenchTaskId;
  binary: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface NavBenchCommandResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  /** Optional arrival timestamps (ms since start) aligned with `stdout.split("\n")`. */
  eventTimestampsMs?: readonly number[];
  spawnError?: string;
}

export type NavBenchCommandRunner = (
  request: NavBenchCommandRequest,
) => Promise<NavBenchCommandResult>;

export interface NavBenchRunMetrics {
  readCalls: number;
  searchCalls: number;
  codeMapCalls: number;
  editCalls: number;
  failedEdits: number;
  readsBeforeFirstEdit: number;
  autoOutlineHits: number;
  readBytes: number;
  timeToFirstEditMs: number | null;
  totalDurationMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

export interface NavBenchTaskRun {
  taskId: NavBenchTaskId;
  arm: NavBenchArm;
  passed: boolean;
  verifyDetails: string;
  modifiedFiles: string[];
  targetFiles: readonly string[];
  extraModifiedFiles: string[];
  missingTargetFiles: string[];
  exitCode: number | null;
  timedOut: boolean;
  error?: string;
  metrics: NavBenchRunMetrics;
}

export interface NavBenchArmSummary {
  arm: NavBenchArm;
  totalTasks: number;
  passedTasks: number;
  accuracyRate: number;
  avgReadCalls: number;
  avgReadsBeforeFirstEdit: number;
  avgSearchCalls: number;
  avgCodeMapCalls: number;
  avgEditCalls: number;
  avgAutoOutlineHits: number;
  avgReadBytes: number;
  avgTimeToFirstEditMs: number | null;
  avgDurationMs: number;
  totalFailedEdits: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  totalCostUsd: number;
}

export interface NavBenchDelta {
  candidate: NavBenchArm;
  baseline: NavBenchArm;
  accuracyDiff: number;
  readCallReductionPct: number | null;
  readsBeforeFirstEditReductionPct: number | null;
  readByteReductionPct: number | null;
  timeToFirstEditSpeedupPct: number | null;
  latencySpeedupPct: number | null;
}

export interface NavBenchLiveReport {
  kind: "live";
  arms: NavBenchArm[];
  tasks: NavBenchTaskId[];
  lane: string;
  model?: string;
  timeoutMs: number;
  runs: NavBenchTaskRun[];
  summaries: NavBenchArmSummary[];
  deltas: NavBenchDelta[];
  aborted: boolean;
}

export interface NavBenchLiveOptions {
  arms?: readonly NavBenchArm[];
  tasks?: readonly NavBenchTaskId[];
  model?: string;
  lane?: string;
  timeoutMs?: number;
  mhBin?: readonly string[];
  agyBin?: string;
  claudeBin?: string;
  runCommand?: NavBenchCommandRunner;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export interface NavBenchArmInvocation {
  binary: string;
  args: string[];
}

export interface BuildArmInvocationOptions {
  prompt: string;
  repoDir: string;
  lane?: string;
  model?: string;
  timeoutMs?: number;
  mhBin?: readonly string[];
  agyBin?: string;
  claudeBin?: string;
}

export interface ParseEventStreamOptions {
  durationMs: number;
  eventTimestampsMs?: readonly number[];
}

export interface ParsedEventStream {
  metrics: NavBenchRunMetrics;
  error?: string;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readNonNegativeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function splitLinesPreserveCount(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function pctReduction(baseline: number, candidate: number): number | null {
  if (!Number.isFinite(baseline) || baseline <= 0) return null;
  return round(((baseline - candidate) / baseline) * 100, 1);
}

function avg(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((acc, v) => acc + v, 0) / values.length;
}

function normalizeToolName(rawName: string, args?: unknown): string {
  let name = rawName.trim();
  if (name === "call_mcp_tool" && isJsonObject(args)) {
    const wrapped = readString(args["ToolName"]) ?? readString(args["tool_name"]);
    if (wrapped) name = wrapped;
  }
  const lower = name.toLowerCase();
  if (lower.startsWith("mcp_")) {
    for (const suffix of KNOWN_MCP_TOOL_SUFFIXES) {
      if (lower.endsWith(`_${suffix}`)) {
        return suffix;
      }
    }
  }
  return name;
}

function classifyTool(rawName: string, args?: unknown): ToolCategory {
  const name = normalizeToolName(rawName, args);
  if (CODE_MAP_TOOL_RE.test(name)) return "code_map";
  if (EDIT_TOOL_RE.test(name)) return "edit";
  if (READ_TOOL_RE.test(name)) return "read";
  if (SEARCH_TOOL_RE.test(name)) return "search";
  return "other";
}

function flattenContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content === undefined || content === null ? "" : JSON.stringify(content);
  return content
    .map((block) => {
      if (typeof block === "string") return block;
      if (isJsonObject(block) && typeof block["text"] === "string") return block["text"];
      return JSON.stringify(block);
    })
    .join("\n");
}

function readEventTimestamp(msg: JsonObject): number | undefined {
  for (const key of ["timestampMs", "timestamp_ms", "ts_ms"]) {
    const value = msg[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return value;
    }
  }
  return undefined;
}

function safeRmDir(target: string): void {
  try {
    rmSync(target, { recursive: true, force: true });
  } catch {
    // ignore cleanup failures
  }
}

function isInsideTempDir(dirPath: string): boolean {
  const resolved = path.resolve(dirPath);
  const resolvedTmp = path.resolve(tmpdir());
  return resolved.startsWith(`${resolvedTmp}${path.sep}`);
}

function listModifiedFiles(repoDir: string): string[] {
  try {
    const out = execFileSync("git", ["status", "--porcelain", "-uall"], {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const files: string[] = [];
    for (const rawLine of out.split(/\r?\n/)) {
      if (rawLine.length < 4) continue;
      let entry = rawLine.slice(3).trim();
      const renameIdx = entry.indexOf(" -> ");
      if (renameIdx !== -1) entry = entry.slice(renameIdx + 4).trim();
      if (entry.startsWith('"') && entry.endsWith('"')) {
        entry = entry.slice(1, -1);
      }
      const posix = entry.replace(/\\/g, "/");
      if (!posix || posix.startsWith(".git/") || posix.startsWith("node_modules/")) continue;
      files.push(posix);
    }
    return Array.from(new Set(files)).sort();
  } catch {
    return [];
  }
}

function defaultMhBin(): readonly string[] {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  return [process.execPath, path.resolve(moduleDir, "../cli/index.ts")];
}

// ---------------------------------------------------------------------------
// Offline Deterministic Benchmark
// ---------------------------------------------------------------------------

function computeDeduplicatedSliceBytes(
  fileContent: string,
  tasks: readonly NavBenchTask[],
  relPath: string,
): number {
  const lines = splitLinesPreserveCount(fileContent);
  const lineNums = new Set<number>();
  for (const task of tasks) {
    for (const loc of task.targetLocations) {
      if (loc.file !== relPath) continue;
      const start = Math.max(1, loc.line);
      const end = Math.min(lines.length, loc.endLine);
      for (let ln = start; ln <= end; ln += 1) {
        lineNums.add(ln);
      }
    }
  }
  if (lineNums.size === 0) return 0;
  const sorted = Array.from(lineNums).sort((a, b) => a - b);
  return utf8Bytes(sorted.map((ln) => lines[ln - 1] ?? "").join("\n"));
}

/**
 * Runs the deterministic, zero-cost offline navigation benchmark against a
 * fresh temporary sandbox repository created via `createNavBenchRepo`.
 */
export async function runNavBenchOffline(
  options: NavBenchOfflineOptions = {},
): Promise<NavBenchOfflineReport> {
  const warmSyncMaxMs = options.warmSyncMaxMs ?? DEFAULT_OFFLINE_WARM_SYNC_MAX_MS;
  const minSavingsPct = options.minSavingsPct ?? DEFAULT_OFFLINE_MIN_SAVINGS_PCT;

  const repoDir = mkdtempSync(path.join(tmpdir(), "nav-bench-offline-"));
  const baseDir = mkdtempSync(path.join(tmpdir(), "nav-bench-offline-store-"));
  let index: CodeMapIndex | undefined;

  try {
    const repoInfo = createNavBenchRepo(repoDir);
    index = new CodeMapIndex({
      projectRoot: repoDir,
      baseDir,
      ...(options.forceFallback ? { forceFallback: true } : {}),
    });

    const cold = await index.sync();
    const warm = await index.sync();

    const fileTextCache = new Map<string, string>();
    const outlineCache = new Map<string, ReturnType<typeof extractFileOutline>>();

    const getFileText = (relPath: string): string => {
      let cached = fileTextCache.get(relPath);
      if (cached === undefined) {
        cached = readFileSync(path.join(repoDir, relPath), "utf8");
        fileTextCache.set(relPath, cached);
      }
      return cached;
    };

    const getOutline = (relPath: string) => {
      if (!outlineCache.has(relPath)) {
        outlineCache.set(relPath, extractFileOutline(relPath, getFileText(relPath)));
      }
      return outlineCache.get(relPath);
    };

    // 1. Exact outline symbol line accuracy across T1–T4 targetLocations
    const outlineTargets: NavBenchOfflineOutlineTarget[] = [];
    const unindexedTargets: string[] = [];

    for (const task of NAV_BENCH_TASKS) {
      for (const loc of task.targetLocations) {
        const outline = getOutline(loc.file);
        const dotIdx = loc.symbol.indexOf(".");
        const parent = dotIdx === -1 ? undefined : loc.symbol.slice(0, dotIdx);
        const shortName = dotIdx === -1 ? loc.symbol : loc.symbol.slice(dotIdx + 1);
        const matched = outline?.symbols.find(
          (sym) => sym.name === shortName && (parent === undefined || sym.parent === parent),
        );
        const indexed = matched !== undefined;
        const exact =
          matched !== undefined &&
          matched.startLine === loc.line &&
          matched.endLine === loc.endLine;
        if (!indexed) {
          unindexedTargets.push(`${loc.file}:${loc.symbol}`);
        }
        outlineTargets.push({
          taskId: task.id,
          file: loc.file,
          symbol: loc.symbol,
          expectedLine: loc.line,
          expectedEndLine: loc.endLine,
          actualLine: matched ? matched.startLine : null,
          actualEndLine: matched ? matched.endLine : null,
          indexed,
          exact,
          exported: matched ? matched.exported : false,
        });
      }
    }

    const indexedTargets = outlineTargets.filter((t) => t.indexed).length;
    const exactTargets = outlineTargets.filter((t) => t.exact).length;
    const exactPct = indexedTargets > 0 ? round((exactTargets / indexedTargets) * 100, 1) : 0;

    // 2. Starting Map (`renderScopedMap`) target-file recall across T1–T4
    const recallTasks: NavBenchOfflineTaskRecall[] = [];
    let totalTargetFiles = 0;
    let recalledTargetFiles = 0;

    for (const task of NAV_BENCH_TASKS) {
      const scopedMap = await index.renderScopedMap({
        brief: task.prompt,
        maxBytes: DEFAULT_SCOPED_MAP_MAX_BYTES,
      });
      const recalledFiles = task.targetFiles.filter((file) => scopedMap.includes(file));
      const missingFiles = task.targetFiles.filter((file) => !scopedMap.includes(file));
      totalTargetFiles += task.targetFiles.length;
      recalledTargetFiles += recalledFiles.length;
      recallTasks.push({
        taskId: task.id,
        targetFiles: task.targetFiles,
        recalledFiles,
        missingFiles,
        recall:
          task.targetFiles.length > 0
            ? round((recalledFiles.length / task.targetFiles.length) * 100, 1)
            : 100,
      });
    }

    const recallPct =
      totalTargetFiles > 0 ? round((recalledTargetFiles / totalTargetFiles) * 100, 1) : 100;

    // 3. Auto-outline byte savings on large files (outline + exact target slices vs raw full reads)
    const fileSavings: NavBenchOfflineFileSavings[] = [];
    let totalRawBytes = 0;
    let totalOutlineBytes = 0;
    let totalSliceBytes = 0;

    for (const lf of repoInfo.largeFiles) {
      const content = getFileText(lf.path);
      const outline = getOutline(lf.path);
      const triggersAuto = outline !== undefined && shouldAutoOutline(lf.path, content, outline);
      const rawBytes = utf8Bytes(content);
      const outlineText =
        triggersAuto && outline
          ? formatFileOutline({
              relPath: lf.path,
              content,
              outline,
              mode: "auto",
              headLines: DEFAULT_HEAD_LINES,
            })
          : content;
      const outlineBytes = utf8Bytes(outlineText);
      const targetSliceBytes = triggersAuto
        ? computeDeduplicatedSliceBytes(content, NAV_BENCH_TASKS, lf.path)
        : 0;
      const combinedBytes = outlineBytes + targetSliceBytes;
      const savedBytes = rawBytes - combinedBytes;
      const savingsPct = rawBytes > 0 ? round((savedBytes / rawBytes) * 100, 1) : 0;

      totalRawBytes += rawBytes;
      totalOutlineBytes += outlineBytes;
      totalSliceBytes += targetSliceBytes;

      fileSavings.push({
        path: lf.path,
        lines: lf.lines,
        shouldAutoOutline: triggersAuto,
        rawBytes,
        outlineBytes,
        targetSliceBytes,
        combinedBytes,
        savedBytes,
        savingsPct,
      });
    }

    const combinedBytes = totalOutlineBytes + totalSliceBytes;
    const savedBytes = totalRawBytes - combinedBytes;
    const savingsPct = totalRawBytes > 0 ? round((savedBytes / totalRawBytes) * 100, 1) : 0;

    const gates: NavBenchGate[] = [
      {
        name: "warm_sync_ms",
        passed: warm.elapsedMs < warmSyncMaxMs,
        actual: `${round(warm.elapsedMs, 2)}ms`,
        threshold: `< ${warmSyncMaxMs}ms`,
      },
      {
        name: "outline_exact_accuracy",
        passed: indexedTargets > 0 && exactTargets === indexedTargets,
        actual: `${exactTargets}/${indexedTargets} (${exactPct}%)`,
        threshold: "100% of indexed targets",
      },
      {
        name: "scoped_map_file_recall",
        passed: totalTargetFiles > 0 && recalledTargetFiles === totalTargetFiles,
        actual: `${recalledTargetFiles}/${totalTargetFiles} (${recallPct}%)`,
        threshold: "100%",
      },
      {
        name: "auto_outline_byte_savings",
        passed: savingsPct >= minSavingsPct,
        actual: `${savingsPct}% (${savedBytes} bytes saved)`,
        threshold: `>= ${minSavingsPct}%`,
      },
    ];

    return {
      kind: "offline",
      backend: cold.backend,
      repo: {
        fileCount: repoInfo.fileCount,
        sourceFileCount: repoInfo.sourceFileCount,
        largeFiles: repoInfo.largeFiles,
        commits: repoInfo.commits,
      },
      coldSyncMs: round(cold.elapsedMs, 2),
      warmSyncMs: round(warm.elapsedMs, 2),
      outlineAccuracy: {
        totalTargets: outlineTargets.length,
        indexedTargets,
        exactTargets,
        exactPct,
        unindexedTargets,
        targets: outlineTargets,
      },
      scopedMapFileRecall: {
        totalTargetFiles,
        recalledTargetFiles,
        recallPct,
        tasks: recallTasks,
      },
      autoOutlineByteSavings: {
        rawBytes: totalRawBytes,
        outlineBytes: totalOutlineBytes,
        targetSliceBytes: totalSliceBytes,
        combinedBytes,
        savedBytes,
        savingsPct,
        files: fileSavings,
      },
      gates,
      passed: gates.every((g) => g.passed),
    };
  } finally {
    index?.close();
    safeRmDir(repoDir);
    safeRmDir(baseDir);
  }
}

// ---------------------------------------------------------------------------
// Live Head-to-Head Sandbox Benchmark
// ---------------------------------------------------------------------------

/**
 * Builds the exact CLI binary and arguments for a benchmark arm.
 * Note: `agy` 1.6.x uses `--dangerously-skip-permissions` (not `--yolo`).
 */
export function buildArmInvocation(
  arm: NavBenchArm,
  options: BuildArmInvocationOptions,
): NavBenchArmInvocation {
  const {
    prompt,
    repoDir,
    lane = DEFAULT_LIVE_LANE,
    model,
    timeoutMs = DEFAULT_LIVE_TIMEOUT_MS,
    mhBin = defaultMhBin(),
    agyBin = "agy",
    claudeBin = "claude",
  } = options;

  if (arm === "agy-raw") {
    const args = [
      "-p",
      prompt,
      "--output-format",
      "stream-json",
      "--dangerously-skip-permissions",
    ];
    if (model) args.push("--model", model);
    if (timeoutMs > 0) {
      const secs = Math.max(1, Math.ceil(timeoutMs / 1_000));
      args.push("--print-timeout", `${secs}s`);
    }
    return { binary: agyBin, args };
  }

  if (arm === "claude-raw") {
    const args = [
      "-p",
      prompt,
      "--output-format",
      "stream-json",
      "--verbose",
      "--dangerously-skip-permissions",
    ];
    if (model) args.push("--model", model);
    return { binary: claudeBin, args };
  }

  const effectiveLane = arm.startsWith("mh-claude-") ? "claude-cli" : lane;
  const disableCodeMap = arm === "mh-baseline" || arm === "mh-claude-baseline";
  const [binary, ...prefixArgs] = mhBin;
  if (!binary) {
    throw new Error("mhBin must contain at least the executable path");
  }
  const args = [
    ...prefixArgs,
    "-p",
    prompt,
    "--lane",
    effectiveLane,
    "--dir",
    repoDir,
    "--permission",
    "yolo",
    ...(disableCodeMap ? ["--no-code-map"] : []),
    "--json",
  ];
  if (model) args.push("--model", model);
  return { binary, args };
}

/**
 * Default subprocess runner that records per-line stdout arrival timestamps for
 * accurate `timeToFirstEditMs` tracking and enforces timeouts/cancellation cleanly.
 */
export const defaultNavBenchCommandRunner: NavBenchCommandRunner = (request) => {
  return new Promise<NavBenchCommandResult>((resolve) => {
    const startMs = performance.now();
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const eventTimestampsMs: number[] = [];
    let partial = "";
    let timedOut = false;
    let settled = false;

    const child = spawn(request.binary, request.args, {
      cwd: request.cwd,
      env: request.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });

    const killGroup = (sig: NodeJS.Signals): void => {
      try {
        if (child.pid !== undefined) {
          process.kill(-child.pid, sig);
        } else {
          child.kill(sig);
        }
      } catch {
        try {
          child.kill(sig);
        } catch {
          // already exited
        }
      }
    };

    let graceTimer: NodeJS.Timeout | undefined;
    const stopChild = (): void => {
      killGroup("SIGTERM");
      graceTimer = setTimeout(() => {
        if (!settled) killGroup("SIGKILL");
      }, KILL_GRACE_MS);
      graceTimer.unref?.();
    };

    const timer =
      request.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            stopChild();
          }, request.timeoutMs)
        : undefined;
    timer?.unref?.();

    const onAbort = (): void => {
      stopChild();
    };
    request.signal?.addEventListener("abort", onAbort, { once: true });
    if (request.signal?.aborted) stopChild();

    const finish = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      spawnError?: string,
    ): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      request.signal?.removeEventListener("abort", onAbort);
      if (partial.length > 0) {
        eventTimestampsMs.push(round(performance.now() - startMs, 1));
      }
      resolve({
        exitCode,
        signal,
        stdout: stdoutChunks.join(""),
        stderr: stderrChunks.join(""),
        durationMs: round(performance.now() - startMs, 1),
        timedOut,
        eventTimestampsMs,
        ...(spawnError ? { spawnError } : {}),
      });
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutChunks.push(chunk);
      const now = round(performance.now() - startMs, 1);
      partial += chunk;
      let nl = partial.indexOf("\n");
      while (nl !== -1) {
        eventTimestampsMs.push(now);
        partial = partial.slice(nl + 1);
        nl = partial.indexOf("\n");
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrChunks.push(chunk);
    });

    child.on("error", (err) => finish(null, null, err.message));
    child.on("close", (code, sig) => finish(code, sig));
  });
};

/**
 * Parses NDJSON / stream-json output from `agy-raw`, `claude-raw`, or `mh-*` arms
 * into normalized navigation and accuracy metrics.
 */
export function parseNavBenchEventStream(
  arm: NavBenchArm,
  stdout: string,
  options: ParseEventStreamOptions,
): ParsedEventStream {
  const lines = stdout.split(/\r?\n/);
  const timestamps = options.eventTimestampsMs ?? [];

  let readCalls = 0;
  let searchCalls = 0;
  let codeMapCalls = 0;
  let editCalls = 0;
  let failedEdits = 0;
  let readsBeforeFirstEdit = 0;
  let autoOutlineHits = 0;
  let readBytes = 0;
  let seenEdit = false;
  let firstEditMs: number | null = null;
  let firstEventTs: number | undefined;
  let parsedError: string | undefined;

  const toolCategoryById = new Map<string, ToolCategory>();
  const countedToolCalls = new Set<string>();
  const countedToolResults = new Set<string>();
  const countedAgyUsageSteps = new Set<string>();

  // Usage accumulators (per-event preferred; result event used as fallback)
  let hasIncrementalUsage = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let costUsd = 0;

  let fallbackInput = 0;
  let fallbackOutput = 0;
  let fallbackCacheRead = 0;
  let fallbackCacheWrite = 0;
  let fallbackCostUsd = 0;

  const claudeUsageByMsg = new Map<
    string,
    { input: number; output: number; cacheRead: number; cacheWrite: number }
  >();

  const resolveTs = (msg: JsonObject, lineIndex: number): number | null => {
    const explicit = readEventTimestamp(msg);
    if (explicit !== undefined) {
      if (firstEventTs === undefined) firstEventTs = explicit;
      // Treat large values (> 1e11) as epoch ms and rebase against first event
      return explicit > 1e11 ? Math.max(0, explicit - firstEventTs) : explicit;
    }
    const arrival = timestamps[lineIndex];
    if (typeof arrival === "number" && Number.isFinite(arrival) && arrival >= 0) {
      return arrival;
    }
    return null;
  };

  const recordToolCall = (
    id: string,
    rawName: string,
    args: unknown,
    ts: number | null,
  ): ToolCategory => {
    const category = classifyTool(rawName, args);
    toolCategoryById.set(id, category);
    if (countedToolCalls.has(id)) return category;
    countedToolCalls.add(id);
    if (category === "read") {
      readCalls += 1;
      if (!seenEdit) readsBeforeFirstEdit += 1;
    } else if (category === "search") {
      searchCalls += 1;
    } else if (category === "code_map") {
      codeMapCalls += 1;
    } else if (category === "edit") {
      editCalls += 1;
      if (!seenEdit) {
        seenEdit = true;
        firstEditMs = ts;
      }
    }
    return category;
  };

  const recordToolResult = (
    id: string,
    content: string,
    isError: boolean,
    explicitBytes?: number,
  ): void => {
    if (countedToolResults.has(id)) return;
    countedToolResults.add(id);
    const category = toolCategoryById.get(id) ?? "other";
    if (category === "edit" && isError) {
      failedEdits += 1;
    }
    if (category === "read") {
      readBytes +=
        explicitBytes !== undefined && explicitBytes > 0 ? explicitBytes : utf8Bytes(content);
    }
    if (content.includes(AUTO_OUTLINE_BANNER)) {
      autoOutlineHits += 1;
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isJsonObject(parsed)) continue;
    const ts = resolveTs(parsed, i);

    if (arm === "agy-raw") {
      const event = readString(parsed["event"]);
      if (event === "step_update" && isJsonObject(parsed["step_update"])) {
        const step = parsed["step_update"];
        const stepId = `agy_step_${String(step["step_index"] ?? i)}`;
        const stepTs = readEventTimestamp(step) ?? ts;
        const settled = step["state"] !== "ACTIVE";
        if (settled && !countedAgyUsageSteps.has(stepId) && isJsonObject(step["usage"])) {
          countedAgyUsageSteps.add(stepId);
          const u = step["usage"];
          hasIncrementalUsage = true;
          inputTokens += readNonNegativeNumber(u["input_tokens"]);
          cacheReadTokens += readNonNegativeNumber(u["cache_read_tokens"]);
          cacheWriteTokens += readNonNegativeNumber(u["cache_write_tokens"]);
          outputTokens += readNonNegativeNumber(u["output_tokens"]);
        }
        if (step["step_type"] === "tool") {
          const info = isJsonObject(step["tool_info"]) ? step["tool_info"] : {};
          const toolName =
            readString(info["name"]) ?? readString(step["tool_name"]) ?? "unknown_tool";
          const params = info["parameters"];
          if (settled || isJsonObject(params)) {
            recordToolCall(stepId, toolName, params, stepTs);
          }
          if (settled) {
            const output = typeof info["output"] === "string" ? info["output"] : "";
            const isError = isJsonObject(info["error"]) || step["state"] === "ERROR";
            const explicitBytes =
              typeof info["bytes"] === "number" ? info["bytes"] : undefined;
            recordToolResult(stepId, output, isError, explicitBytes);
          }
        }
        continue;
      }
      if (event === "result" && isJsonObject(parsed["result"])) {
        const res = parsed["result"];
        if (isJsonObject(res["usage"])) {
          fallbackInput = readNonNegativeNumber(res["usage"]["input_tokens"]);
          fallbackCacheRead = readNonNegativeNumber(res["usage"]["cache_read_tokens"]);
          fallbackCacheWrite = readNonNegativeNumber(res["usage"]["cache_write_tokens"]);
          fallbackOutput = readNonNegativeNumber(res["usage"]["output_tokens"]);
        }
        const status = readString(res["status"]);
        if (status && status !== "SUCCESS") {
          parsedError = readString(res["error"]) ?? `agy reported status ${status}`;
        }
        continue;
      }
      // Also accept direct tool_call / tool_result shapes if emitted
      if (parsed["type"] === "tool_call" && isJsonObject(parsed["toolCall"])) {
        const tc = parsed["toolCall"];
        recordToolCall(
          readString(tc["id"]) ?? `tc_${i}`,
          readString(tc["name"]) ?? "unknown_tool",
          tc["args"],
          ts,
        );
      } else if (parsed["type"] === "tool_result" && isJsonObject(parsed["toolResult"])) {
        const tr = parsed["toolResult"];
        recordToolResult(
          readString(tr["toolUseId"]) ?? `tc_${i}`,
          flattenContentText(tr["content"]),
          tr["isError"] === true,
        );
      }
      continue;
    }

    if (arm === "claude-raw") {
      const type = readString(parsed["type"]);
      if (type === "assistant" && isJsonObject(parsed["message"])) {
        const msg = parsed["message"];
        const msgId = readString(msg["id"]);
        if (msgId && isJsonObject(msg["usage"])) {
          const u = msg["usage"];
          const uncached = readNonNegativeNumber(u["input_tokens"]);
          const cw = readNonNegativeNumber(u["cache_creation_input_tokens"]);
          const cr = readNonNegativeNumber(u["cache_read_input_tokens"]);
          claudeUsageByMsg.set(msgId, {
            input: uncached + cw + cr,
            cacheWrite: cw,
            cacheRead: cr,
            output: readNonNegativeNumber(u["output_tokens"]),
          });
        }
        const content = Array.isArray(msg["content"]) ? msg["content"] : [];
        for (const block of content) {
          if (isJsonObject(block) && block["type"] === "tool_use") {
            recordToolCall(
              readString(block["id"]) ?? `cu_${i}`,
              readString(block["name"]) ?? "unknown_tool",
              block["input"],
              ts,
            );
          }
        }
        continue;
      }
      if (type === "user" && isJsonObject(parsed["message"])) {
        const content = Array.isArray(parsed["message"]["content"])
          ? parsed["message"]["content"]
          : [];
        for (const block of content) {
          if (isJsonObject(block) && block["type"] === "tool_result") {
            recordToolResult(
              readString(block["tool_use_id"]) ?? `cu_${i}`,
              flattenContentText(block["content"]),
              block["is_error"] === true,
            );
          }
        }
        continue;
      }
      if (type === "result") {
        if (isJsonObject(parsed["usage"])) {
          const u = parsed["usage"];
          const uncached = readNonNegativeNumber(u["input_tokens"]);
          const cw = readNonNegativeNumber(u["cache_creation_input_tokens"]);
          const cr = readNonNegativeNumber(u["cache_read_input_tokens"]);
          fallbackInput = uncached + cw + cr;
          fallbackCacheWrite = cw;
          fallbackCacheRead = cr;
          fallbackOutput = readNonNegativeNumber(u["output_tokens"]);
        }
        fallbackCostUsd = readNonNegativeNumber(parsed["total_cost_usd"]);
        if (parsed["is_error"] === true) {
          parsedError = readString(parsed["result"]) ?? "claude reported error";
        }
      }
      continue;
    }

    // MemoryHarness NDJSON (`mh-baseline`, `mh-fast-nav`, `mh-claude-*`)
    const type = readString(parsed["type"]);
    if (type === "tool_call" && isJsonObject(parsed["toolCall"])) {
      const tc = parsed["toolCall"];
      recordToolCall(
        readString(tc["id"]) ?? `mh_${i}`,
        readString(tc["name"]) ?? "unknown_tool",
        tc["args"],
        ts,
      );
      continue;
    }
    if (type === "tool_result" && isJsonObject(parsed["toolResult"])) {
      const tr = parsed["toolResult"];
      const content = flattenContentText(tr["content"]);
      const explicitBytes = typeof tr["bytes"] === "number" ? tr["bytes"] : undefined;
      recordToolResult(
        readString(tr["toolUseId"]) ?? `mh_${i}`,
        content,
        tr["isError"] === true,
        explicitBytes,
      );
      continue;
    }
    if (type === "usage" && isJsonObject(parsed["usage"])) {
      const u = parsed["usage"];
      hasIncrementalUsage = true;
      const uncached = readNonNegativeNumber(u["inputUncached"]);
      const cw = readNonNegativeNumber(u["cacheWrite"]);
      const cr = readNonNegativeNumber(u["cacheRead"]);
      inputTokens += uncached + cw + cr;
      cacheWriteTokens += cw;
      cacheReadTokens += cr;
      outputTokens += readNonNegativeNumber(u["outputTokens"]);
      costUsd += readNonNegativeNumber(parsed["costUsd"]);
      continue;
    }
    if (type === "result") {
      if (isJsonObject(parsed["usage"])) {
        const u = parsed["usage"];
        fallbackInput = readNonNegativeNumber(u["inputTokens"]);
        fallbackCacheRead = readNonNegativeNumber(u["cacheReadTokens"]);
        fallbackOutput = readNonNegativeNumber(u["outputTokens"]);
        fallbackCostUsd = readNonNegativeNumber(u["costUsd"]);
      }
      if (parsed["ok"] === false) {
        parsedError =
          readString(parsed["error"]) ??
          `mh exited with status ${String(parsed["stopReason"] ?? "error")}`;
      }
    }
  }

  if (arm === "claude-raw" && claudeUsageByMsg.size > 0) {
    hasIncrementalUsage = true;
    for (const part of claudeUsageByMsg.values()) {
      inputTokens += part.input;
      outputTokens += part.output;
      cacheReadTokens += part.cacheRead;
      cacheWriteTokens += part.cacheWrite;
    }
    costUsd = fallbackCostUsd;
  }

  if (!hasIncrementalUsage) {
    inputTokens = fallbackInput;
    outputTokens = fallbackOutput;
    cacheReadTokens = fallbackCacheRead;
    cacheWriteTokens = fallbackCacheWrite;
    costUsd = fallbackCostUsd;
  }

  return {
    metrics: {
      readCalls,
      searchCalls,
      codeMapCalls,
      editCalls,
      failedEdits,
      readsBeforeFirstEdit,
      autoOutlineHits,
      readBytes,
      timeToFirstEditMs: firstEditMs !== null ? round(firstEditMs, 1) : null,
      totalDurationMs: round(options.durationMs, 1),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      costUsd: round(costUsd, 6),
    },
    ...(parsedError ? { error: parsedError } : {}),
  };
}

function summarizeArm(arm: NavBenchArm, runs: readonly NavBenchTaskRun[]): NavBenchArmSummary {
  const armRuns = runs.filter((r) => r.arm === arm);
  const totalTasks = armRuns.length;
  const passedTasks = armRuns.filter((r) => r.passed).length;
  const ttfeValues = armRuns
    .map((r) => r.metrics.timeToFirstEditMs)
    .filter((v): v is number => v !== null);

  return {
    arm,
    totalTasks,
    passedTasks,
    accuracyRate: totalTasks > 0 ? round((passedTasks / totalTasks) * 100, 1) : 0,
    avgReadCalls: round(avg(armRuns.map((r) => r.metrics.readCalls)), 2),
    avgReadsBeforeFirstEdit: round(avg(armRuns.map((r) => r.metrics.readsBeforeFirstEdit)), 2),
    avgSearchCalls: round(avg(armRuns.map((r) => r.metrics.searchCalls)), 2),
    avgCodeMapCalls: round(avg(armRuns.map((r) => r.metrics.codeMapCalls)), 2),
    avgEditCalls: round(avg(armRuns.map((r) => r.metrics.editCalls)), 2),
    avgAutoOutlineHits: round(avg(armRuns.map((r) => r.metrics.autoOutlineHits)), 2),
    avgReadBytes: round(avg(armRuns.map((r) => r.metrics.readBytes)), 1),
    avgTimeToFirstEditMs: ttfeValues.length > 0 ? round(avg(ttfeValues), 1) : null,
    avgDurationMs: round(avg(armRuns.map((r) => r.metrics.totalDurationMs)), 1),
    totalFailedEdits: armRuns.reduce((acc, r) => acc + r.metrics.failedEdits, 0),
    totalInputTokens: armRuns.reduce((acc, r) => acc + r.metrics.inputTokens, 0),
    totalOutputTokens: armRuns.reduce((acc, r) => acc + r.metrics.outputTokens, 0),
    totalCacheReadTokens: armRuns.reduce((acc, r) => acc + r.metrics.cacheReadTokens, 0),
    totalCacheWriteTokens: armRuns.reduce((acc, r) => acc + r.metrics.cacheWriteTokens, 0),
    totalCostUsd: round(armRuns.reduce((acc, r) => acc + r.metrics.costUsd, 0), 6),
  };
}

function buildDelta(candidate: NavBenchArmSummary, baseline: NavBenchArmSummary): NavBenchDelta {
  return {
    candidate: candidate.arm,
    baseline: baseline.arm,
    accuracyDiff: round(candidate.accuracyRate - baseline.accuracyRate, 1),
    readCallReductionPct: pctReduction(baseline.avgReadCalls, candidate.avgReadCalls),
    readsBeforeFirstEditReductionPct: pctReduction(
      baseline.avgReadsBeforeFirstEdit,
      candidate.avgReadsBeforeFirstEdit,
    ),
    readByteReductionPct: pctReduction(baseline.avgReadBytes, candidate.avgReadBytes),
    timeToFirstEditSpeedupPct:
      baseline.avgTimeToFirstEditMs !== null && candidate.avgTimeToFirstEditMs !== null
        ? pctReduction(baseline.avgTimeToFirstEditMs, candidate.avgTimeToFirstEditMs)
        : null,
    latencySpeedupPct: pctReduction(baseline.avgDurationMs, candidate.avgDurationMs),
  };
}

/**
 * Runs the live head-to-head sandbox benchmark comparing arms (`agy-raw`,
 * `mh-baseline`, `mh-fast-nav`, etc.) in freshly isolated temp repos.
 */
export async function runNavBenchLive(
  options: NavBenchLiveOptions = {},
): Promise<NavBenchLiveReport> {
  const arms: NavBenchArm[] = [...(options.arms ?? DEFAULT_NAV_BENCH_ARMS)];
  const tasks: NavBenchTaskId[] = [...(options.tasks ?? NAV_BENCH_TASK_IDS)];
  const lane = options.lane ?? DEFAULT_LIVE_LANE;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LIVE_TIMEOUT_MS;
  const runner = options.runCommand ?? defaultNavBenchCommandRunner;
  const env = options.env ?? process.env;

  const runs: NavBenchTaskRun[] = [];
  let aborted = false;

  for (const taskId of tasks) {
    const task = getNavBenchTask(taskId);
    for (const arm of arms) {
      if (options.signal?.aborted) {
        aborted = true;
        break;
      }

      const repoDir = mkdtempSync(path.join(tmpdir(), `nav-bench-${taskId}-${arm}-`));
      const externalProjectDir = resolveCodeMapProjectDir(repoDir);

      try {
        createNavBenchRepo(repoDir);
        const invocation = buildArmInvocation(arm, {
          prompt: task.prompt,
          repoDir,
          lane,
          model: options.model,
          timeoutMs,
          mhBin: options.mhBin,
          agyBin: options.agyBin,
          claudeBin: options.claudeBin,
        });

        const cmdResult = await runner({
          arm,
          taskId,
          binary: invocation.binary,
          args: invocation.args,
          cwd: repoDir,
          env,
          timeoutMs,
          ...(options.signal ? { signal: options.signal } : {}),
        });

        const parsed = parseNavBenchEventStream(arm, cmdResult.stdout, {
          durationMs: cmdResult.durationMs,
          eventTimestampsMs: cmdResult.eventTimestampsMs,
        });

        const modifiedFiles = listModifiedFiles(repoDir);
        const modifiedSet = new Set(modifiedFiles);
        const targetSet = new Set(task.targetFiles);
        const extraModifiedFiles = modifiedFiles.filter((f) => !targetSet.has(f));
        const missingTargetFiles = task.targetFiles.filter((f) => !modifiedSet.has(f));

        let passed = false;
        let verifyDetails = "";
        try {
          const verifyResult = await verifyTask(repoDir, taskId);
          passed = verifyResult.passed;
          verifyDetails = verifyResult.details;
        } catch (err) {
          passed = false;
          verifyDetails = err instanceof Error ? err.message : String(err);
        }

        const error =
          cmdResult.spawnError ??
          (cmdResult.timedOut ? `Timed out after ${timeoutMs}ms` : undefined) ??
          parsed.error ??
          (cmdResult.exitCode !== 0 && cmdResult.stderr.trim()
            ? cmdResult.stderr.trim().slice(-400)
            : undefined);

        runs.push({
          taskId,
          arm,
          passed,
          verifyDetails,
          modifiedFiles,
          targetFiles: task.targetFiles,
          extraModifiedFiles,
          missingTargetFiles,
          exitCode: cmdResult.exitCode,
          timedOut: cmdResult.timedOut,
          ...(error ? { error } : {}),
          metrics: parsed.metrics,
        });
      } finally {
        safeRmDir(repoDir);
        if (isInsideTempDir(repoDir)) {
          safeRmDir(externalProjectDir);
        }
      }
    }
    if (aborted) break;
  }

  const summaries = arms.map((arm) => summarizeArm(arm, runs));
  const summaryByArm = new Map(summaries.map((s) => [s.arm, s]));
  const deltas: NavBenchDelta[] = [];

  const deltaPairs: ReadonlyArray<[NavBenchArm, NavBenchArm]> = [
    ["mh-fast-nav", "agy-raw"],
    ["mh-fast-nav", "mh-baseline"],
    ["mh-claude-fast-nav", "claude-raw"],
    ["mh-claude-fast-nav", "mh-claude-baseline"],
  ];
  for (const [candidateArm, baselineArm] of deltaPairs) {
    const candidate = summaryByArm.get(candidateArm);
    const baseline = summaryByArm.get(baselineArm);
    if (candidate && baseline && candidate.totalTasks > 0 && baseline.totalTasks > 0) {
      deltas.push(buildDelta(candidate, baseline));
    }
  }

  return {
    kind: "live",
    arms,
    tasks,
    lane,
    ...(options.model !== undefined ? { model: options.model } : {}),
    timeoutMs,
    runs,
    summaries,
    deltas,
    aborted,
  };
}

// ---------------------------------------------------------------------------
// Formatters
// ---------------------------------------------------------------------------

function fmtMs(value: number | null): string {
  return value === null ? "n/a" : `${round(value, 1)}ms`;
}

function fmtSignedPct(value: number | null): string {
  if (value === null) return "n/a";
  const sign = value > 0 ? "+" : "";
  return `${sign}${round(value, 1)}%`;
}

export function formatNavBenchOfflineMarkdown(report: NavBenchOfflineReport): string {
  const lines: string[] = [
    "# Navigation Benchmark (Offline)",
    "",
    `- Status: **${report.passed ? "PASS" : "FAIL"}**`,
    `- Backend: \`${report.backend}\``,
    `- Sandbox Repo: ${report.repo.sourceFileCount} source files (${report.repo.fileCount} total, ${report.repo.largeFiles.length} large files, ${report.repo.commits} commits)`,
    `- Sync Latency: cold \`${report.coldSyncMs}ms\`, warm \`${report.warmSyncMs}ms\``,
    "",
    "## Gates",
    "",
    "| Gate | Status | Actual | Threshold |",
    "| --- | --- | --- | --- |",
    ...report.gates.map(
      (g) => `| ${g.name} | ${g.passed ? "PASS" : "FAIL"} | ${g.actual} | ${g.threshold} |`,
    ),
    "",
    "## Starting Map Recall",
    "",
    "| Task | Recall | Recalled Files | Missing |",
    "| --- | --- | --- | --- |",
    ...report.scopedMapFileRecall.tasks.map(
      (t) =>
        `| ${t.taskId} | ${t.recalledFiles.length}/${t.targetFiles.length} (${t.recall}%) | ${t.recalledFiles.join(", ") || "-"} | ${t.missingFiles.join(", ") || "-"} |`,
    ),
    "",
    "## Auto-Outline Byte Savings (Large Files)",
    "",
    "| File | Lines | Raw Bytes | Auto-Outline | Target Slices | Combined | Saved |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...report.autoOutlineByteSavings.files.map(
      (f) =>
        `| ${f.path} | ${f.lines} | ${f.rawBytes} | ${f.outlineBytes} | ${f.targetSliceBytes} | ${f.combinedBytes} | ${f.savingsPct}% |`,
    ),
    `| **TOTAL** | - | **${report.autoOutlineByteSavings.rawBytes}** | **${report.autoOutlineByteSavings.outlineBytes}** | **${report.autoOutlineByteSavings.targetSliceBytes}** | **${report.autoOutlineByteSavings.combinedBytes}** | **${report.autoOutlineByteSavings.savingsPct}%** |`,
  ];

  if (report.outlineAccuracy.unindexedTargets.length > 0) {
    lines.push(
      "",
      `> Note: ${report.outlineAccuracy.unindexedTargets.length} non-exported target symbol(s) were not emitted by \`extractFileOutline\`: ${report.outlineAccuracy.unindexedTargets.join(", ")}.`,
    );
  }

  return `${lines.join("\n")}\n`;
}

export function formatNavBenchLiveMarkdown(report: NavBenchLiveReport): string {
  const lines: string[] = [
    "# Navigation Benchmark (Live Head-to-Head)",
    "",
    `- Lane: \`${report.lane}\``,
    ...(report.model ? [`- Model: \`${report.model}\``] : []),
    `- Tasks: ${report.tasks.join(", ")}`,
    `- Arms: ${report.arms.join(", ")}`,
    ...(report.aborted ? ["- Status: **ABORTED**"] : []),
    "",
    "## Arm Summary",
    "",
    "| Arm | Accuracy | Avg Reads | Reads<1st Edit | Avg Searches | code_map | Auto-Outline | Avg Read Bytes | Failed Edits | Avg TTFE | Avg Latency |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...report.summaries.map(
      (s) =>
        `| ${s.arm} | ${s.passedTasks}/${s.totalTasks} (${s.accuracyRate}%) | ${s.avgReadCalls} | ${s.avgReadsBeforeFirstEdit} | ${s.avgSearchCalls} | ${s.avgCodeMapCalls} | ${s.avgAutoOutlineHits} | ${s.avgReadBytes} | ${s.totalFailedEdits} | ${fmtMs(s.avgTimeToFirstEditMs)} | ${fmtMs(s.avgDurationMs)} |`,
    ),
  ];

  if (report.deltas.length > 0) {
    lines.push(
      "",
      "## Head-to-Head Deltas",
      "",
      "| Comparison | Accuracy Diff | Read Reduction | Reads<1st Edit | Byte Reduction | TTFE Speedup | Latency Speedup |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      ...report.deltas.map(
        (d) =>
          `| ${d.candidate} vs ${d.baseline} | ${fmtSignedPct(d.accuracyDiff)} | ${fmtSignedPct(d.readCallReductionPct)} | ${fmtSignedPct(d.readsBeforeFirstEditReductionPct)} | ${fmtSignedPct(d.readByteReductionPct)} | ${fmtSignedPct(d.timeToFirstEditSpeedupPct)} | ${fmtSignedPct(d.latencySpeedupPct)} |`,
      ),
    );
  }

  lines.push(
    "",
    "## Per-Task Runs",
    "",
    "| Task | Arm | Pass | Reads | Reads<1st Edit | code_map | Read Bytes | Failed Edits | TTFE | Duration | Modified Files |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...report.runs.map(
      (r) =>
        `| ${r.taskId} | ${r.arm} | ${r.passed ? "PASS" : "FAIL"} | ${r.metrics.readCalls} | ${r.metrics.readsBeforeFirstEdit} | ${r.metrics.codeMapCalls} | ${r.metrics.readBytes} | ${r.metrics.failedEdits} | ${fmtMs(r.metrics.timeToFirstEditMs)} | ${fmtMs(r.metrics.totalDurationMs)} | ${r.modifiedFiles.join(", ") || "-"} |`,
    ),
  );

  const errored = report.runs.filter((r) => r.error);
  if (errored.length > 0) {
    lines.push(
      "",
      "## Errors",
      "",
      ...errored.map((r) => `- \`${r.taskId}\` / \`${r.arm}\`: ${r.error}`),
    );
  }

  return `${lines.join("\n")}\n`;
}

export function formatNavBenchJson(
  report: NavBenchOfflineReport | NavBenchLiveReport,
): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

// ---------------------------------------------------------------------------
// Direct CLI Entrypoint
// ---------------------------------------------------------------------------

export interface NavBenchCliArgs {
  live: boolean;
  json: boolean;
  arms?: NavBenchArm[];
  tasks?: NavBenchTaskId[];
  lane?: string;
  model?: string;
  timeoutMs?: number;
  help: boolean;
}

const NAV_BENCH_HELP = `Usage: bun run src/eval/nav-bench.ts [options]

Options:
  --live                 Run live head-to-head benchmark against real CLIs
  --arms <list>          Comma-separated arms (${NAV_BENCH_ARMS.join(", ")})
  --tasks <list>         Comma-separated tasks (${NAV_BENCH_TASK_IDS.join(", ")})
  --lane <lane>          Lane for mh-* arms (default: ${DEFAULT_LIVE_LANE})
  --model <id>           Model override passed to agy/claude/mh
  --timeout-ms <n>       Per-task timeout in milliseconds (default: ${DEFAULT_LIVE_TIMEOUT_MS})
  --json                 Emit JSON report instead of Markdown
  -h, --help             Show this help
`;

function parseListOption<T extends string>(
  flag: string,
  raw: string,
  allowed: readonly T[],
): T[] {
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) {
    throw new Error(`${flag} requires at least one value (${allowed.join(", ")})`);
  }
  const invalid = items.filter((item) => !(allowed as readonly string[]).includes(item));
  if (invalid.length > 0) {
    throw new Error(`${flag} does not accept ${invalid.join(", ")}. Allowed: ${allowed.join(", ")}`);
  }
  return items as T[];
}

export function parseNavBenchCliArgs(argv: readonly string[]): NavBenchCliArgs {
  const parsed: NavBenchCliArgs = {
    live: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const readValue = (flag: string): string => {
      const eq = arg.indexOf("=");
      if (eq !== -1) return arg.slice(eq + 1);
      const next = argv[i + 1];
      if (next === undefined) throw new Error(`${flag} requires a value`);
      i += 1;
      return next;
    };

    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
    } else if (arg === "--live") {
      parsed.live = true;
    } else if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--arms" || arg.startsWith("--arms=")) {
      parsed.arms = parseListOption("--arms", readValue("--arms"), NAV_BENCH_ARMS);
    } else if (arg === "--tasks" || arg.startsWith("--tasks=")) {
      parsed.tasks = parseListOption("--tasks", readValue("--tasks"), NAV_BENCH_TASK_IDS);
    } else if (arg === "--lane" || arg.startsWith("--lane=")) {
      const lane = readValue("--lane").trim();
      if (!lane) throw new Error("--lane requires a non-empty value");
      parsed.lane = lane;
    } else if (arg === "--model" || arg.startsWith("--model=")) {
      const model = readValue("--model").trim();
      if (!model) throw new Error("--model requires a non-empty value");
      parsed.model = model;
    } else if (arg === "--timeout-ms" || arg.startsWith("--timeout-ms=")) {
      const num = Number(readValue("--timeout-ms"));
      if (!Number.isInteger(num) || num <= 0) {
        throw new Error("--timeout-ms requires a positive integer");
      }
      parsed.timeoutMs = num;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return parsed;
}

export async function runNavBenchCli(
  argv: readonly string[],
  io: {
    stdout?: (text: string) => void;
    stderr?: (text: string) => void;
    runCommand?: NavBenchCommandRunner;
    signal?: AbortSignal;
  } = {},
): Promise<number> {
  const writeOut = io.stdout ?? ((text) => process.stdout.write(text));
  const writeErr = io.stderr ?? ((text) => process.stderr.write(text));

  let args: NavBenchCliArgs;
  try {
    args = parseNavBenchCliArgs(argv);
  } catch (err) {
    writeErr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  if (args.help) {
    writeOut(NAV_BENCH_HELP);
    return 0;
  }

  if (args.live) {
    const report = await runNavBenchLive({
      ...(args.arms ? { arms: args.arms } : {}),
      ...(args.tasks ? { tasks: args.tasks } : {}),
      ...(args.lane ? { lane: args.lane } : {}),
      ...(args.model ? { model: args.model } : {}),
      ...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}),
      ...(io.runCommand ? { runCommand: io.runCommand } : {}),
      ...(io.signal ? { signal: io.signal } : {}),
    });
    writeOut(args.json ? formatNavBenchJson(report) : formatNavBenchLiveMarkdown(report));
    if (report.aborted) return 130;
    return report.runs.some((r) => !r.passed) ? 1 : 0;
  }

  const report = await runNavBenchOffline();
  writeOut(args.json ? formatNavBenchJson(report) : formatNavBenchOfflineMarkdown(report));
  return report.passed ? 0 : 1;
}

const isMainModule =
  (import.meta as { main?: boolean }).main === true ||
  (typeof process.argv[1] === "string" &&
    pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url);

if (isMainModule) {
  runNavBenchCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
