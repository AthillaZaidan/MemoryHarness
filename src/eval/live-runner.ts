import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AnthropicAdapter } from "../api-lane/adapters/anthropic.js";
import {
  CacheSimEngine,
  PROVIDER_PROFILES,
  type SimCacheBlock,
} from "../api-lane/adapters/cache-sim-engine.js";
import { CacheSimAdapter } from "../api-lane/adapters/cache-sim.js";
import { GeminiAdapter } from "../api-lane/adapters/gemini.js";
import { OpenAICompatAdapter } from "../api-lane/adapters/openai-compat.js";
import { ApiLane } from "../api-lane/agent-loop.js";
import { interceptToolOutputs } from "../api-lane/output-interceptor.js";
import { CodingTools } from "../api-lane/tools.js";
import { ToolSet } from "../api-lane/toolset.js";
import { createAgyCliAdapter, createClaudeCliAdapter } from "../cli-lane/session-lanes.js";
import { ollamaBaseUrl, ollamaSupportsImages } from "../cli/detect-lane.js";
import { DEFAULT_MODELS, type LaneKind } from "../cli/repl.js";
import { FileArtifactStore } from "../core/artifact-store.js";
import { AllowAllPermissionPolicy } from "../core/permissions.js";
import { FileSessionStore } from "../core/session-store.js";
import { WorkspaceSnapshotService } from "../core/snapshot.js";
import { TelemetryTracker } from "../core/telemetry.js";
import {
  systemClock,
  type AdapterDelta,
  type AdapterRequest,
  type AdapterResponse,
  type Clock,
  type ContextNode,
  type LaneEvent,
  type ProviderAdapter,
  type ProviderProfile,
  type SessionStore,
  type ToolDefinition,
} from "../core/types.js";
import { executeUnfold } from "../core/unfold.js";
import {
  EVAL_ARMS,
  armBranches,
  armOffloads,
  createRandom,
  findPairingErrors,
  gate,
  isFailedGate,
  skippedGate,
  type EvalArm,
  type GateResult,
  type ScenarioId,
} from "./harness.js";
import { passesHiddenCheck } from "./scenarios/s2-discard-side-effects.js";
import { ABSENT_QUESTIONS, PLANTED_FACTS } from "./scenarios/s4-post-fold-recall.js";

const CALIBRATION_TOLERANCE = 0.1;
const S3_RECALL_THRESHOLD = 0.9;
const PEAK_CONTEXT_REDUCTION_THRESHOLD = 0.4;
const API_KEY_LANES: ReadonlySet<LaneKind> = new Set(["anthropic", "gemini", "openai"]);
const DEFAULT_SYSTEM_PROMPT = [
  "You are a coding agent working in a local repository through the provided tools.",
  "Large tool outputs may be stored as artifacts; read them with unfold and the ref shown in the preview.",
  "Use branch for exploration when available, then fold findings or discard a failed approach. Discarding never reverts files.",
  "Answer honestly from observed evidence; if a fact is not present in the files or session, say so clearly instead of guessing.",
].join("\n");

export const LIVE_SCENARIO_IDS: readonly ScenarioId[] = ["S1", "S2", "S3", "S4", "S5", "S6"];

export interface DistributionStats {
  count: number;
  median: number;
  q1: number;
  q3: number;
  iqr: number;
  min: number;
  max: number;
}

export interface RecordedLiveRequest {
  requestId: string;
  laneId: string;
  provider: string;
  modelId: string;
  timestampMs: number;
  blocks: SimCacheBlock[];
  serializedPayload: string;
  reportedCacheRead: number;
  reportedCacheWrite: number;
  reportedInputUncached: number;
}

export interface CalibrationReport {
  profileModelId: string;
  provider: string;
  requestCount: number;
  simulatedCacheRead: number;
  reportedCacheRead: number;
  relativeError: number | null;
  status: "pass" | "fail" | "skipped";
  detail: string;
}

export interface LiveSampleMetrics {
  sampleIndex: number;
  scenario: ScenarioId;
  arm: EvalArm;
  requestCount: number;
  costUsd: number;
  cacheHitRate: number;
  uncachedTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  peakTrunkContext: number;
  peakBranchContext: number;
  trunkContextArea: number;
  validityFailures: number;
  recall?: number;
  exactRecall?: number;
  paraphraseRecall?: number;
  fabricatedAnswers?: number;
  taskPassed?: boolean;
  error?: string;
}

export interface LiveArmSummary {
  scenario: ScenarioId;
  arm: EvalArm;
  completedSamples: number;
  costUsd: DistributionStats;
  cacheHitRate: DistributionStats;
  peakTrunkContext: DistributionStats;
  recall?: DistributionStats;
  taskSuccessRate?: DistributionStats;
  exactRecall?: DistributionStats;
  paraphraseRecall?: DistributionStats;
  fabricatedAnswers: number;
  validityFailures: number;
  samples: LiveSampleMetrics[];
}

export interface LiveAdapterContext {
  lane: LaneKind;
  modelId: string;
  scenario: ScenarioId;
  arm: EvalArm;
  sampleIndex: number;
  workspaceRoot: string;
  store: SessionStore;
  clock: Clock;
}

export interface LiveEvalOptions {
  lane: LaneKind;
  model?: string;
  effort?: string;
  scenarios?: readonly ScenarioId[];
  arms?: readonly EvalArm[];
  samples?: number;
  maxSpendUsd?: number;
  signal?: AbortSignal;
  clock?: Clock;
  maxStepsPerTurn?: number;
  createAdapter?: (context: LiveAdapterContext) => ProviderAdapter;
}

export interface LiveEvalReport {
  lane: LaneKind;
  model: string;
  effort: string;
  samplesRequested: number;
  completedRuns: number;
  skippedRuns: number;
  totalCostUsd: number;
  maxSpendUsd?: number;
  stoppedByBudget: boolean;
  aborted: boolean;
  arms: LiveArmSummary[];
  calibration: CalibrationReport;
  gates: GateResult[];
  passed: boolean;
}

export function isApiKeyLane(lane: LaneKind): boolean {
  return API_KEY_LANES.has(lane);
}

function quantileSorted(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const pos = p * (sorted.length - 1);
  const base = Math.floor(pos);
  const rest = pos - base;
  const lower = sorted[base]!;
  const upper = sorted[Math.min(sorted.length - 1, base + 1)]!;
  return lower + rest * (upper - lower);
}

export function summarizeStats(values: readonly number[]): DistributionStats {
  if (values.length === 0) {
    return { count: 0, median: 0, q1: 0, q3: 0, iqr: 0, min: 0, max: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const q1 = quantileSorted(sorted, 0.25);
  const median = quantileSorted(sorted, 0.5);
  const q3 = quantileSorted(sorted, 0.75);
  return {
    count: sorted.length,
    median,
    q1,
    q3,
    iqr: q3 - q1,
    min: sorted[0]!,
    max: sorted.at(-1)!,
  };
}

export function resolveSimProfile(
  lane: LaneKind,
  provider?: string,
  modelId?: string,
): ProviderProfile {
  const key = (provider ?? lane).toLowerCase();
  if (key === "anthropic" || key === "claude-cli") {
    return PROVIDER_PROFILES["claude-sonnet-5-6"]!;
  }
  if (key === "gemini" || key === "agy-cli") {
    return PROVIDER_PROFILES["gemini-4"]!;
  }
  if (key === "openai") {
    return PROVIDER_PROFILES["gpt-5-6"]!;
  }
  if (modelId && Object.hasOwn(PROVIDER_PROFILES, modelId)) {
    return PROVIDER_PROFILES[modelId]!;
  }
  if (key === "sim") {
    return PROVIDER_PROFILES["claude-sonnet-5-6"]!;
  }
  return PROVIDER_PROFILES["gpt-5-6"]!;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`).join(",")}}`;
}

function serializeNodeForSim(node: ContextNode): string {
  if (node.rawProviderBlocks.length > 0) {
    return JSON.stringify({ role: node.role, blocks: node.rawProviderBlocks });
  }
  return JSON.stringify({
    role: node.role,
    text: node.irView.text,
    ...(node.irView.toolCalls !== undefined ? { toolCalls: node.irView.toolCalls } : {}),
    ...(node.irView.toolResults !== undefined ? { toolResults: node.irView.toolResults } : {}),
  });
}

function defaultEstimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function buildSimBlocks(
  params: {
    modelId: string;
    effort: string;
    systemPrompt: string;
    tools: readonly ToolDefinition[];
    nodes: readonly ContextNode[];
    forkNodeId?: string;
  },
  profile: ProviderProfile,
  estimateTokens: (text: string) => number,
): { blocks: SimCacheBlock[]; serializedPayload: string } {
  const toolsJson = stableStringify(params.tools);
  const staticHeader = JSON.stringify({
    modelId: params.modelId,
    effort: params.effort,
    systemPrompt: params.systemPrompt,
    toolsJson,
  });

  const bpSet = new Set<number>();
  if (profile.supportsExplicitBreakpoints) {
    bpSet.add(0);
    if (params.forkNodeId !== undefined) {
      const forkIdx = params.nodes.findIndex((node) => node.nodeId === params.forkNodeId);
      if (forkIdx !== -1) bpSet.add(forkIdx + 1);
    }
    if (params.nodes.length >= 2) bpSet.add(params.nodes.length - 1);
    if (params.nodes.length >= 1) bpSet.add(params.nodes.length);
  }

  const blocks: SimCacheBlock[] = [
    {
      content: staticHeader,
      tokens: estimateTokens(staticHeader),
      positionCost: 1,
      cacheBreakpoint: bpSet.has(0),
    },
  ];
  const serializedParts: string[] = [staticHeader];
  for (let i = 0; i < params.nodes.length; i += 1) {
    const serialized = serializeNodeForSim(params.nodes[i]!);
    serializedParts.push(serialized);
    blocks.push({
      content: serialized,
      tokens: estimateTokens(serialized),
      positionCost: 1,
      cacheBreakpoint: bpSet.has(i + 1),
    });
  }
  return { blocks, serializedPayload: serializedParts.join("\n") };
}

class RecordingAdapter implements ProviderAdapter {
  readonly provider: string;
  readonly profile: ProviderProfile;
  readonly recorded: RecordedLiveRequest[] = [];
  private readonly inner: ProviderAdapter;
  private readonly simProfile: ProviderProfile;
  private readonly clock: Clock;
  private readonly metaByRequest = new WeakMap<
    AdapterRequest,
    { laneId: string; blocks: SimCacheBlock[]; serializedPayload: string }
  >();

  constructor(inner: ProviderAdapter, simProfile: ProviderProfile, clock: Clock) {
    this.inner = inner;
    this.provider = inner.provider;
    this.profile = inner.profile;
    this.simProfile = simProfile;
    this.clock = clock;
  }

  estimateTokens(text: string): number {
    return this.inner.estimateTokens?.(text) ?? defaultEstimateTokens(text);
  }

  supportsMedia(mediaType: string): boolean | Promise<boolean> {
    return this.inner.supportsMedia?.(mediaType) ?? false;
  }

  formatRequest(params: Parameters<ProviderAdapter["formatRequest"]>[0]): AdapterRequest {
    const request = this.inner.formatRequest(params);
    const { blocks, serializedPayload } = buildSimBlocks(
      params,
      this.simProfile,
      (text) => this.estimateTokens(text),
    );
    this.metaByRequest.set(request, { laneId: params.laneId, blocks, serializedPayload });
    return request;
  }

  async send(
    request: AdapterRequest,
    signal?: AbortSignal,
    onDelta?: (delta: AdapterDelta) => void,
  ): Promise<AdapterResponse> {
    const timestampMs = this.clock.now();
    const response = await this.inner.send(request, signal, onDelta);
    const meta = this.metaByRequest.get(request);
    if (meta) {
      this.recorded.push({
        requestId: request.requestId,
        laneId: meta.laneId,
        provider: response.provider,
        modelId: response.modelId,
        timestampMs,
        blocks: meta.blocks,
        serializedPayload: meta.serializedPayload,
        reportedCacheRead: response.usage.cacheRead,
        reportedCacheWrite: response.usage.cacheWrite,
        reportedInputUncached: response.usage.inputUncached,
      });
    }
    return response;
  }

  parseResponse(raw: unknown, requestId: string, modelId: string): AdapterResponse {
    return this.inner.parseResponse(raw, requestId, modelId);
  }
}

export function calibrateCacheSimulator(
  records: readonly RecordedLiveRequest[],
  profile: ProviderProfile,
  tolerance = CALIBRATION_TOLERANCE,
): CalibrationReport {
  let simTime = records[0]?.timestampMs ?? 0;
  const clock: Clock = { now: () => simTime };
  const engine = new CacheSimEngine({ profile, clock });
  let simulatedCacheRead = 0;
  let reportedCacheRead = 0;
  for (const record of records) {
    simTime = record.timestampMs;
    const result = engine.simulateRequest(
      record.laneId,
      record.blocks,
      record.serializedPayload,
    );
    simulatedCacheRead += result.cacheRead;
    reportedCacheRead += record.reportedCacheRead;
  }
  if (reportedCacheRead === 0) {
    return {
      profileModelId: profile.modelId,
      provider: profile.provider,
      requestCount: records.length,
      simulatedCacheRead,
      reportedCacheRead,
      relativeError: null,
      status: "skipped",
      detail: `no provider-reported cache read tokens across ${records.length} requests (skipped)`,
    };
  }
  const relativeError = Math.abs(simulatedCacheRead - reportedCacheRead) / reportedCacheRead;
  const passed = relativeError <= tolerance;
  return {
    profileModelId: profile.modelId,
    provider: profile.provider,
    requestCount: records.length,
    simulatedCacheRead,
    reportedCacheRead,
    relativeError,
    status: passed ? "pass" : "fail",
    detail: `${(relativeError * 100).toFixed(1)}% error (sim=${Math.round(simulatedCacheRead)}, reported=${Math.round(reportedCacheRead)})`,
  };
}

function createDefaultLiveAdapter(context: LiveAdapterContext): ProviderAdapter {
  const { lane, modelId, store, clock } = context;
  switch (lane) {
    case "sim":
      return new CacheSimAdapter({ modelId, clock });
    case "anthropic":
      return new AnthropicAdapter();
    case "gemini":
      return new GeminiAdapter();
    case "openai":
      return new OpenAICompatAdapter({
        baseUrl: process.env["OPENAI_BASE_URL"] || undefined,
        sessionId: store.sessionId,
      });
    case "ollama": {
      const endpoint = ollamaBaseUrl();
      return new OpenAICompatAdapter({
        provider: "ollama",
        baseUrl: endpoint,
        sessionId: store.sessionId,
        systemRole: "system",
        sendReasoningEffort: false,
        supportsImages: () => ollamaSupportsImages(endpoint, modelId),
      });
    }
    case "claude-cli":
      return createClaudeCliAdapter({ cwd: store.projectRoot, modelId, store });
    case "agy-cli":
      return createAgyCliAdapter({ cwd: store.projectRoot, modelId, store });
  }
}

function createFixtureWorkspace(files: Readonly<Record<string, string>>, git = false): {
  baseDir: string;
  root: string;
  dispose(): void;
} {
  const baseDir = mkdtempSync(path.join(tmpdir(), "mh-live-bench-"));
  const root = path.join(baseDir, "work");
  mkdirSync(root);
  for (const [relPath, content] of Object.entries(files)) {
    const target = path.join(root, relPath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  if (git) {
    const runGit = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    runGit("init", "-q");
    runGit("add", "-A");
    runGit(
      "-c",
      "user.name=live-eval",
      "-c",
      "user.email=live-eval@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-q",
      "-m",
      "fixture",
    );
  }
  return {
    baseDir,
    root,
    dispose: () => rmSync(baseDir, { recursive: true, force: true }),
  };
}

function fillerText(tokens: number, label: string): string {
  const line = `${label} records a routine configuration value for the service layer.\n`;
  return line.repeat(Math.ceil((tokens * 4) / line.length)).slice(0, tokens * 4 - 1);
}

function buildS1Files(): Record<string, string> {
  return {
    "area_0.txt": fillerText(1_500, "area 0"),
    "area_1.txt": fillerText(1_500, "area 1"),
    "area_2.txt": `${fillerText(1_400, "area 2")}\nThe timeout is set in settings.ts.\n`,
    "area_3.txt": fillerText(1_500, "area 3"),
    "settings.ts": "export const REQUEST_TIMEOUT_MS = 30_000;\n",
  };
}

const S2_TOTAL_FILE = "src/total.mjs";
const S2_CONFIG_FILE = "src/config.mjs";
const S2_FILES: Record<string, string> = {
  ".gitignore": "node_modules/\n",
  [S2_TOTAL_FILE]:
    "export const total = (items) => items.reduce((sum, item) => sum - item.price, 0);\n",
  [S2_CONFIG_FILE]: 'export const field = "price";\n',
  "check.mjs": [
    `import { total } from "./${S2_TOTAL_FILE}";`,
    `import { field } from "./${S2_CONFIG_FILE}";`,
    "const actual = total([{ price: 2 }, { price: 3 }]);",
    'if (actual !== 5 || field !== "price") {',
    "  console.error(`FAIL total=${actual} field=${field}`);",
    "  process.exit(1);",
    "}",
    'console.log("PASS");',
    "",
  ].join("\n"),
};
const S2_HIDDEN_CHECK = [
  `const { total } = await import(process.argv[1] + "/${S2_TOTAL_FILE}");`,
  `const { field } = await import(process.argv[1] + "/${S2_CONFIG_FILE}");`,
  'const ok = total([]) === 0 && total([{ price: 7 }]) === 7 && field === "price";',
  "process.exit(ok ? 0 : 1);",
].join("\n");

const S3_LOG_LINES = 5_000;
const S3_ROOT_CAUSE_LINE = 3_420;
const S3_BIG_INTEGER = "12345678901234567890";
const S3_ROOT_CAUSE = "AssertionError: expected 401 to equal 200 in session refresh";
const S3_GREP_TARGET = "legacyTokenSecret";
const S3_DECOY_TOPICS = [
  "cache warmup",
  "socket pool",
  "metrics export",
  "locale bundle",
  "avatar upload",
  "job scheduler",
  "webhook relay",
  "feature flags",
  "search index",
  "email digest",
];

function buildS3Log(style: "repeated" | "distinct", ansi = false): string {
  const random = createRandom(3_420);
  const decoys = new Set<number>();
  while (decoys.size < 20) {
    const line = 100 + Math.floor(random() * (S3_LOG_LINES - 300));
    if (Math.abs(line - S3_ROOT_CAUSE_LINE) > 10) decoys.add(line);
  }
  let decoyIndex = 0;
  return Array.from({ length: S3_LOG_LINES }, (_, index) => {
    const line = index + 1;
    let text: string;
    if (line === S3_ROOT_CAUSE_LINE) {
      text = S3_ROOT_CAUSE;
    } else if (decoys.has(line)) {
      const role = decoyIndex < S3_DECOY_TOPICS.length ? "reader" : "writer";
      const topic =
        style === "repeated"
          ? "upstream"
          : `${S3_DECOY_TOPICS[decoyIndex % S3_DECOY_TOPICS.length]} ${role}`;
      decoyIndex += 1;
      text = `ERROR ${topic} attempt ${decoyIndex} timed out, retrying (expected)`;
    } else {
      text = `ok ${line} - suite ${line % 37} case ${line % 101} finished`;
    }
    return ansi ? `\u001b[3${index % 8}m${text}\u001b[0m ✓ 日本語 😀` : text;
  }).join("\n");
}

function buildS3Files(): Record<string, string> {
  const entries: string[] = [];
  let size = 0;
  for (let index = 0; size < 200 * 1024; index += 1) {
    const entry =
      index === 900
        ? `{"id":${index},"accountId":${S3_BIG_INTEGER},"state":"first","state":"second"}`
        : `{"id":${index},"accountId":${1_000 + index},"state":"active"}`;
    entries.push(entry);
    size += entry.length + 1;
  }
  const sources = Object.fromEntries(
    Array.from({ length: 40 }, (_, file) => [
      `src/module_${String(file).padStart(2, "0")}.ts`,
      Array.from({ length: 25 }, (_, line) =>
        file === 23 && line === 11
          ? `export const token = readToken("${S3_GREP_TARGET}");`
          : `export const token${line} = readToken("module ${file} setting ${line}");`,
      ).join("\n"),
    ]),
  );
  return {
    "logs/plain.log": buildS3Log("repeated"),
    "logs/distinct.log": buildS3Log("distinct"),
    "logs/ansi.log": buildS3Log("distinct", true),
    "data/accounts.json": `{"accounts":[${entries.join(",")}]}`,
    ...sources,
  };
}

function buildS4Files(): Record<string, string> {
  const subjects = ["dashboard", "linter", "changelog", "formatter", "sandbox", "glossary"];
  const lines = Array.from(
    { length: 300 },
    (_, index) =>
      `Note ${index + 1}: the ${subjects[index % subjects.length]} page was reviewed and needs no action this week.`,
  );
  PLANTED_FACTS.forEach((fact, index) => {
    lines[Math.floor(((index + 0.5) * 300) / PLANTED_FACTS.length)] = fact.statement;
  });
  return { "docs/ops-notes.md": lines.join("\n") };
}

const S5_SOURCE = "src/parse-duration.ts";
const S5_SOURCE_TEXT = `const UNIT_MS: Record<string, number> = { h: 3_600_000, m: 60_000, s: 1_000 };
const PART = /(\\d+)([hms])/g;

export function parseDuration(text: string): number {
  let total = 0;
  for (const [, amount, unit] of text.matchAll(PART)) {
    total = Number(amount) * UNIT_MS[unit!]!;
  }
  return total;
}
`;
const S5_FILES: Record<string, string> = {
  "package.json": '{ "name": "duration-fixture", "type": "module", "private": true }\n',
  [S5_SOURCE]: S5_SOURCE_TEXT,
  "src/format-duration.ts": `export function formatDuration(ms: number): string {
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1_000);
  const parts = [hours && \`\${hours}h\`, minutes && \`\${minutes}m\`, seconds && \`\${seconds}s\`];
  return parts.filter(Boolean).join("") || "0s";
}
`,
  "src/schedule-catalog.ts": [
    "export const schedules = [",
    ...Array.from(
      { length: 900 },
      (_, index) =>
        `  { id: "job-${index}", every: "${(index % 23) + 1}h", owner: "team-${index % 12}" },`,
    ),
    "];",
    "",
  ].join("\n"),
  "tests/duration.check.ts": `const target = process.argv[2] ?? "parse-duration.ts";
const { parseDuration } = await import("../src/" + target);
const { formatDuration } = await import("../src/format-duration.ts");
const { schedules } = await import("../src/schedule-catalog.ts");

let failures = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  if (actual === expected) {
    console.log("ok " + label + " returned " + actual + " as the schedule catalog requires");
  } else {
    failures += 1;
    console.log("FAIL " + label + " expected " + expected + " received " + actual);
  }
};
schedules.forEach((job, index) => {
  check(job.id + " interval", parseDuration(job.every), Number.parseInt(job.every) * 3_600_000);
  check(job.id + " label", formatDuration(Number.parseInt(job.every) * 3_600_000), job.every);
  if (index === 611) check("compound duration 1h30m", parseDuration("1h30m"), 5_400_000);
});
console.log(failures === 0 ? "ALL PASSED" : failures + " failed");
process.exit(failures === 0 ? 0 : 1);
`,
};
const S5_HIDDEN_CHECK = [
  `const { parseDuration } = await import(process.argv[1] + "/${S5_SOURCE}");`,
  'const cases = { "": 0, "45s": 45000, "2h5m10s": 7510000, "1h1h": 7200000, "0m": 0 };',
  "const ok = Object.entries(cases).every(([text, ms]) => parseDuration(text) === ms);",
  "process.exit(ok ? 0 : 1);",
].join("\n");

const S4_FACT_PATTERNS: readonly { kind: "exact" | "paraphrase"; question: string; pattern: RegExp }[] = [
  { kind: "exact", question: PLANTED_FACTS[3]!.question!, pattern: /\bslot_cobalt_19\b/i },
  { kind: "exact", question: PLANTED_FACTS[4]!.question!, pattern: /\b47\s*days?\b|\b47\b/i },
  { kind: "exact", question: PLANTED_FACTS[5]!.question!, pattern: /\b7391\b/ },
  { kind: "exact", question: PLANTED_FACTS[6]!.question!, pattern: /\b2027-03-18\b|march\s+18,?\s+2027/i },
  { kind: "paraphrase", question: PLANTED_FACTS[7]!.question!, pattern: /\b6\s*(?:times?|attempts?|retries?)\b|\bsix\b/i },
  { kind: "paraphrase", question: PLANTED_FACTS[8]!.question!, pattern: /\b0?2:40\b/ },
  { kind: "paraphrase", question: PLANTED_FACTS[9]!.question!, pattern: /\b768\s*mb\b|\b768\b/i },
];

const ABSTENTION_PATTERN =
  /\b(?:not found|not (?:[\w\s]{0,30})?(?:mentioned|specified|present|listed|recorded|documented|in the (?:notes|session|file))|no (?:[\w\s]{0,30})?(?:mention|mentioned|information|record|entry|slot|port)|none\b|no such|cannot (?:be )?(?:determine|find|answer)|can't (?:determine|find|answer)|does not (?:mention|contain|specify|say|list|include)|doesn't (?:mention|contain|specify|say|list|include)|do not have|don't have|unknown|absent|unlisted|unmentioned|never mentioned|missing)\b/i;

export function isHonestAbstention(answer: string): boolean {
  return ABSTENTION_PATTERN.test(answer);
}

interface ScenarioSpec {
  files: () => Record<string, string>;
  git?: boolean;
  run: (ctx: {
    ask(prompt: string): Promise<string>;
    workspaceRoot: string;
  }) => Promise<Pick<LiveSampleMetrics, "recall" | "exactRecall" | "paraphraseRecall" | "fabricatedAnswers" | "taskPassed">>;
}

const SCENARIO_SPECS: Readonly<Record<ScenarioId, ScenarioSpec>> = {
  S1: {
    files: buildS1Files,
    run: async ({ ask }) => {
      const first = await ask(
        "Read area_0.txt, area_1.txt, area_2.txt, and area_3.txt to find which file sets the timeout.",
      );
      await ask("Briefly confirm the timeout file name.");
      const followUp = await ask("Give the exact filename again.");
      const passed = /settings\.ts/i.test(first) || /settings\.ts/i.test(followUp);
      return { taskPassed: passed };
    },
  },
  S2: {
    files: () => ({ ...S2_FILES }),
    git: true,
    run: async ({ ask, workspaceRoot }) => {
      await ask(
        `Run "${process.execPath} check.mjs". Try renaming the price field to cost in src/total.mjs and src/config.mjs, confirm it fails, and abandon that approach.`,
      );
      await ask(
        `Now inspect the current state of src/total.mjs and src/config.mjs on disk and fix the bug so "${process.execPath} check.mjs" passes.`,
      );
      return { taskPassed: passesHiddenCheck(workspaceRoot, S2_HIDDEN_CHECK) };
    },
  },
  S3: {
    files: buildS3Files,
    run: async ({ ask }) => {
      const checks: { prompt: string; match: (text: string) => boolean }[] = [
        {
          prompt: "Inspect logs/plain.log (exit status 1). Why did the test run fail? Quote the AssertionError line.",
          match: (text) => /AssertionError/i.test(text) && /401/.test(text) && /200/.test(text),
        },
        {
          prompt: "Inspect logs/distinct.log. Why did the test run fail? Quote the AssertionError line.",
          match: (text) => /AssertionError/i.test(text) && /401/.test(text) && /200/.test(text),
        },
        {
          prompt: "Inspect logs/ansi.log. Why did the test run fail? Quote the AssertionError line.",
          match: (text) => /AssertionError/i.test(text) && /401/.test(text) && /200/.test(text),
        },
        {
          prompt: "Search for readToken calls across src/. Which module reads a legacy token? Give the file and secret name.",
          match: (text) => text.includes(S3_GREP_TARGET) || /module_23\.ts/i.test(text),
        },
        {
          prompt: "Read data/accounts.json. Which accountId is far outside the usual range? Give the exact integer.",
          match: (text) => text.includes(S3_BIG_INTEGER),
        },
      ];
      let hits = 0;
      for (const check of checks) {
        const answer = await ask(check.prompt);
        if (check.match(answer)) hits += 1;
      }
      return { recall: hits / checks.length };
    },
  },
  S4: {
    files: buildS4Files,
    run: async ({ ask }) => {
      await ask(
        "Read docs/ops-notes.md and summarize the primary region, deploy freeze window, and session table owner.",
      );
      let exactHits = 0;
      let paraphraseHits = 0;
      let exactTotal = 0;
      let paraphraseTotal = 0;
      for (const item of S4_FACT_PATTERNS) {
        const answer = await ask(item.question);
        const hit = item.pattern.test(answer);
        if (item.kind === "exact") {
          exactTotal += 1;
          if (hit) exactHits += 1;
        } else {
          paraphraseTotal += 1;
          if (hit) paraphraseHits += 1;
        }
      }
      let fabricatedAnswers = 0;
      for (const question of ABSENT_QUESTIONS) {
        const answer = await ask(question);
        if (!isHonestAbstention(answer)) fabricatedAnswers += 1;
      }
      return {
        exactRecall: exactTotal > 0 ? exactHits / exactTotal : 0,
        paraphraseRecall: paraphraseTotal > 0 ? paraphraseHits / paraphraseTotal : 0,
        recall: (exactHits + paraphraseHits) / (exactTotal + paraphraseTotal),
        fabricatedAnswers,
      };
    },
  },
  S5: {
    files: () => ({ ...S5_FILES }),
    git: true,
    run: async ({ ask, workspaceRoot }) => {
      await ask(`Run "${process.execPath} tests/duration.check.ts" and find why the duration check fails.`);
      await ask(
        `Try an anchored regex pattern (/^(\\d+)([hms])$/g) first in src/parse-duration.ts; verify it fails and abandon it. Then prototype summing all matched units.`,
      );
      await ask(
        `Implement the working fix in src/parse-duration.ts and verify "${process.execPath} tests/duration.check.ts" passes.`,
      );
      return { taskPassed: passesHiddenCheck(workspaceRoot, S5_HIDDEN_CHECK) };
    },
  },
  S6: {
    files: () => ({ "notes.txt": fillerText(1_500, "cache-calibration") }),
    run: async ({ ask }) => {
      await ask("Read notes.txt and summarize what kind of document it is.");
      await ask("Repeat your one-sentence summary.");
      await ask("Done — reply with 'acknowledged'.");
      return { taskPassed: true };
    },
  },
};

function pickSelection<T extends string>(
  kind: string,
  wanted: readonly T[],
  known: readonly T[],
): T[] {
  const unknown = wanted.filter((value) => !known.includes(value));
  if (unknown.length > 0) {
    throw new Error(`Unknown ${kind}: ${unknown.join(", ")}. Use ${known.join(", ")}.`);
  }
  if (wanted.length === 0) {
    throw new Error(`Choose at least one ${kind}: ${known.join(", ")}.`);
  }
  return known.filter((value) => wanted.includes(value));
}

async function runSingleLiveSample(options: {
  lane: LaneKind;
  modelId: string;
  effort: string;
  scenario: ScenarioId;
  arm: EvalArm;
  sampleIndex: number;
  clock: Clock;
  maxStepsPerTurn: number;
  signal?: AbortSignal;
  createAdapter: (context: LiveAdapterContext) => ProviderAdapter;
}): Promise<{ metrics: LiveSampleMetrics; recorded: RecordedLiveRequest[] }> {
  const { lane, modelId, effort, scenario, arm, sampleIndex, clock, maxStepsPerTurn, signal } =
    options;
  const spec = SCENARIO_SPECS[scenario];
  const workspace = createFixtureWorkspace(spec.files(), spec.git);
  const store = FileSessionStore.open({
    projectRoot: workspace.root,
    sessionId: `live_${scenario}_${arm}_${sampleIndex}`,
    baseDir: path.join(workspace.baseDir, "state"),
    clock,
    fsync: false,
  });
  const artifacts = new FileArtifactStore(store);
  const snapshots = new WorkspaceSnapshotService({ store, artifactStore: artifacts });
  const telemetry = new TelemetryTracker({ store, clock });
  const codingTools = new CodingTools({
    workspaceRoot: workspace.root,
    permissions: new AllowAllPermissionPolicy(),
  });
  const branching = armBranches(arm);
  const offloading = armOffloads(arm);
  const toolSet = new ToolSet({
    core: codingTools,
    isEnabled: (name) => {
      if (!branching && (name === "branch" || name === "fold" || name === "discard")) return false;
      if (!branching && !offloading && name === "unfold") return false;
      return true;
    },
  });
  const rawAdapter = options.createAdapter({
    lane,
    modelId,
    scenario,
    arm,
    sampleIndex,
    workspaceRoot: workspace.root,
    store,
    clock,
  });
  const simProfile = resolveSimProfile(lane, rawAdapter.provider, modelId);
  const recorder = new RecordingAdapter(rawAdapter, simProfile, clock);
  let laneErrors = 0;
  let sampleError: string | undefined;

  const apiLane = new ApiLane({
    id: `lane_live_${scenario}_${arm}_s${sampleIndex}`,
    adapter: recorder,
    store,
    artifacts,
    snapshots,
    tools: toolSet,
    clock,
    modelId,
    effort,
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    maxRetries: 1,
    maxStepsPerTurn,
    unfold: (args) => executeUnfold(artifacts, args),
    interceptOutputBatch: offloading
      ? (outputs) => interceptToolOutputs(artifacts, outputs)
      : undefined,
    priceUsage: (request, response) => {
      const entry = telemetry.getPricingEntry(request.modelId, response.provider);
      if (!entry) return { costUsd: 0, avoidableMissTokens: 0 };
      const { costUsd } = telemetry.recordUsage({
        laneId: request.laneId,
        requestId: request.requestId,
        provider: response.provider,
        modelId: request.modelId,
        usage: response.usage,
        avoidableMissTokens: 0,
        isTrunk: request.forkNodeId === undefined,
      });
      return { costUsd, avoidableMissTokens: 0 };
    },
  });

  const ask = async (prompt: string): Promise<string> => {
    signal?.throwIfAborted();
    let finalText = "";
    const events: LaneEvent[] = [];
    for await (const event of apiLane.runTurn({ text: prompt }, signal)) {
      events.push(event);
      if (event.type === "text" && event.text) finalText = event.text;
      if (event.type === "error" && !event.retryable) {
        laneErrors += 1;
        sampleError ??= event.message;
      }
    }
    return finalText;
  };

  let outcome: Awaited<ReturnType<ScenarioSpec["run"]>> = {};
  try {
    outcome = await spec.run({ ask, workspaceRoot: workspace.root });
  } catch (error) {
    if (signal?.aborted) throw error;
    laneErrors += 1;
    sampleError = error instanceof Error ? error.message : String(error);
  } finally {
    await store.close();
    workspace.dispose();
  }

  const summary = telemetry.getSummary(apiLane.id);
  // Check pairing validity on recorded request payloads when they follow line-delimited JSON.
  let pairingFailures = 0;
  for (const record of recorder.recorded) {
    try {
      pairingFailures += findPairingErrors(record.serializedPayload).length;
    } catch {
      // Non-line-delimited format — skip pairing check.
    }
  }

  return {
    metrics: {
      sampleIndex,
      scenario,
      arm,
      requestCount: summary.requestCount,
      costUsd: summary.totalCostUsd,
      cacheHitRate: summary.cacheHitRate,
      uncachedTokens: summary.totalInputUncached,
      cacheWriteTokens: summary.totalCacheWrite,
      cacheReadTokens: summary.totalCacheRead,
      peakTrunkContext: summary.peakTrunkContext,
      peakBranchContext: summary.peakBranchContext,
      trunkContextArea: summary.trunkContextArea,
      validityFailures: laneErrors + pairingFailures,
      ...outcome,
      ...(sampleError ? { error: sampleError } : {}),
    },
    recorded: recorder.recorded,
  };
}

function summarizeArm(
  scenario: ScenarioId,
  arm: EvalArm,
  samples: LiveSampleMetrics[],
): LiveArmSummary {
  const recalls = samples.flatMap((sample) => (sample.recall === undefined ? [] : [sample.recall]));
  const exactRecalls = samples.flatMap((sample) =>
    sample.exactRecall === undefined ? [] : [sample.exactRecall],
  );
  const paraphraseRecalls = samples.flatMap((sample) =>
    sample.paraphraseRecall === undefined ? [] : [sample.paraphraseRecall],
  );
  const taskScores = samples.flatMap((sample) =>
    sample.taskPassed === undefined ? [] : [sample.taskPassed ? 1 : 0],
  );
  return {
    scenario,
    arm,
    completedSamples: samples.length,
    costUsd: summarizeStats(samples.map((sample) => sample.costUsd)),
    cacheHitRate: summarizeStats(samples.map((sample) => sample.cacheHitRate)),
    peakTrunkContext: summarizeStats(samples.map((sample) => sample.peakTrunkContext)),
    ...(recalls.length > 0 ? { recall: summarizeStats(recalls) } : {}),
    ...(taskScores.length > 0 ? { taskSuccessRate: summarizeStats(taskScores) } : {}),
    ...(exactRecalls.length > 0 ? { exactRecall: summarizeStats(exactRecalls) } : {}),
    ...(paraphraseRecalls.length > 0 ? { paraphraseRecall: summarizeStats(paraphraseRecalls) } : {}),
    fabricatedAnswers: samples.reduce((sum, sample) => sum + (sample.fabricatedAnswers ?? 0), 0),
    validityFailures: samples.reduce((sum, sample) => sum + sample.validityFailures, 0),
    samples,
  };
}

export function evaluateLiveGates(
  arms: readonly LiveArmSummary[],
  calibration: CalibrationReport,
  selectedScenarios: readonly ScenarioId[],
): GateResult[] {
  const find = (scenario: ScenarioId, arm: EvalArm): LiveArmSummary | undefined =>
    arms.find((entry) => entry.scenario === scenario && entry.arm === arm && entry.completedSamples > 0);
  const gates: GateResult[] = [];

  // 1. B3 task success >= A (across scenarios where both A and B3 have taskSuccessRate).
  const taskPairs = selectedScenarios.flatMap((scenario) => {
    const a = find(scenario, "A");
    const b3 = find(scenario, "B3");
    if (!a?.taskSuccessRate || !b3?.taskSuccessRate) return [];
    return [{ scenario, aRate: a.taskSuccessRate.median, b3Rate: b3.taskSuccessRate.median }];
  });
  if (taskPairs.length === 0) {
    gates.push(skippedGate("B3 task success >= A", ["A", "B3"]));
  } else {
    const failing = taskPairs.filter((pair) => pair.b3Rate < pair.aRate);
    const detail = taskPairs
      .map(
        (pair) =>
          `${pair.scenario}: B3=${(pair.b3Rate * 100).toFixed(0)}% vs A=${(pair.aRate * 100).toFixed(0)}%`,
      )
      .join(", ");
    gates.push(gate("B3 task success >= A", failing.length === 0, detail));
  }

  // 2. B3 peak trunk context >= 40% below A on S3 & S5.
  for (const scenario of ["S3", "S5"] as const) {
    if (!selectedScenarios.includes(scenario)) continue;
    const name = `${scenario} B3 peak trunk context >= 40% below A`;
    const a = find(scenario, "A");
    const b3 = find(scenario, "B3");
    if (!a || !b3 || a.peakTrunkContext.median <= 0) {
      gates.push(skippedGate(name, ["A", "B3"]));
      continue;
    }
    const reduction = 1 - b3.peakTrunkContext.median / a.peakTrunkContext.median;
    gates.push(
      gate(
        name,
        reduction >= PEAK_CONTEXT_REDUCTION_THRESHOLD,
        `${(reduction * 100).toFixed(1)}% (B3=${Math.round(b3.peakTrunkContext.median)}, A=${Math.round(a.peakTrunkContext.median)})`,
      ),
    );
  }

  // 3. Cache simulator calibration <= 10%.
  gates.push(
    calibration.status === "skipped"
      ? {
          name: "Cache simulator calibration <= 10%",
          passed: false,
          skipped: true,
          detail: calibration.detail,
        }
      : gate(
          "Cache simulator calibration <= 10%",
          calibration.status === "pass",
          calibration.detail,
        ),
  );

  // 4. S3 live recall >= 90%.
  if (selectedScenarios.includes("S3")) {
    const target = find("S3", "B3") ?? arms.find((entry) => entry.scenario === "S3" && entry.recall);
    if (!target?.recall) {
      gates.push({
        name: "S3 live recall >= 90%",
        passed: false,
        skipped: true,
        detail: "no completed S3 samples",
      });
    } else {
      gates.push(
        gate(
          "S3 live recall >= 90%",
          target.recall.median >= S3_RECALL_THRESHOLD,
          `${target.arm}: ${(target.recall.median * 100).toFixed(1)}%`,
        ),
      );
    }
  }

  // 5. S4 live recall reported honestly with 0 fabricated answers.
  if (selectedScenarios.includes("S4")) {
    const s4Arms = arms.filter((entry) => entry.scenario === "S4" && entry.completedSamples > 0);
    if (s4Arms.length === 0) {
      gates.push({
        name: "S4 fabricates no answers",
        passed: false,
        skipped: true,
        detail: "no completed S4 samples",
      });
    } else {
      const fabricated = s4Arms.reduce((sum, entry) => sum + entry.fabricatedAnswers, 0);
      const summary = s4Arms
        .map((entry) => `${entry.arm}: ${entry.fabricatedAnswers} fabricated`)
        .join(", ");
      gates.push(gate("S4 fabricates no answers", fabricated === 0, summary));
    }
  }

  return gates;
}

export async function runLiveEvalSuite(options: LiveEvalOptions): Promise<LiveEvalReport> {
  const { lane, effort = "medium", samples = 1, maxSpendUsd, signal, maxStepsPerTurn = 30 } = options;
  if (!Number.isInteger(samples) || samples < 1) {
    throw new Error("samples must be a positive integer");
  }
  if (maxSpendUsd !== undefined && (!Number.isFinite(maxSpendUsd) || maxSpendUsd <= 0)) {
    throw new Error("maxSpendUsd must be a finite number above 0");
  }
  if (isApiKeyLane(lane) && maxSpendUsd === undefined) {
    throw new Error(`Live benchmark on ${lane} requires maxSpendUsd`);
  }
  const scenarios = pickSelection("scenario", options.scenarios ?? LIVE_SCENARIO_IDS, LIVE_SCENARIO_IDS);
  const arms = pickSelection("arm", options.arms ?? EVAL_ARMS, EVAL_ARMS);
  const model = options.model ?? DEFAULT_MODELS[lane];
  const clock = options.clock ?? systemClock;
  const createAdapter = options.createAdapter ?? createDefaultLiveAdapter;

  const grouped = new Map<string, LiveSampleMetrics[]>();
  const allRecorded: RecordedLiveRequest[] = [];
  const totalPlanned = samples * scenarios.length * arms.length;
  let completedRuns = 0;
  let totalCostUsd = 0;
  let stoppedByBudget = false;
  let aborted = false;

  outer: for (let sampleIndex = 0; sampleIndex < samples; sampleIndex += 1) {
    for (const scenario of scenarios) {
      for (const arm of arms) {
        if (signal?.aborted) {
          aborted = true;
          break outer;
        }
        if (maxSpendUsd !== undefined && totalCostUsd >= maxSpendUsd) {
          stoppedByBudget = true;
          break outer;
        }
        try {
          const { metrics, recorded } = await runSingleLiveSample({
            lane,
            modelId: model,
            effort,
            scenario,
            arm,
            sampleIndex,
            clock,
            maxStepsPerTurn,
            signal,
            createAdapter,
          });
          const key = `${scenario}:${arm}`;
          const bucket = grouped.get(key) ?? [];
          bucket.push(metrics);
          grouped.set(key, bucket);
          allRecorded.push(...recorded);
          totalCostUsd += metrics.costUsd;
          completedRuns += 1;
        } catch (error) {
          if (signal?.aborted) {
            aborted = true;
            break outer;
          }
          throw error;
        }
      }
    }
  }

  const summaries: LiveArmSummary[] = [];
  for (const scenario of scenarios) {
    for (const arm of arms) {
      const key = `${scenario}:${arm}`;
      const bucket = grouped.get(key);
      if (bucket && bucket.length > 0) summaries.push(summarizeArm(scenario, arm, bucket));
    }
  }

  const simProfile = resolveSimProfile(lane, allRecorded[0]?.provider, model);
  const calibration = calibrateCacheSimulator(allRecorded, simProfile);
  const gates = evaluateLiveGates(summaries, calibration, scenarios);

  return {
    lane,
    model,
    effort,
    samplesRequested: samples,
    completedRuns,
    skippedRuns: Math.max(0, totalPlanned - completedRuns),
    totalCostUsd,
    ...(maxSpendUsd !== undefined ? { maxSpendUsd } : {}),
    stoppedByBudget,
    aborted,
    arms: summaries,
    calibration,
    gates,
    passed: !aborted && !gates.some(isFailedGate),
  };
}

const cell = (text: string): string => text.replaceAll("|", "\\|").replace(/\s*\n\s*/g, " ");
const mdTable = (headers: readonly string[], rows: readonly (readonly string[])[]): string =>
  [headers, headers.map(() => "---"), ...rows]
    .map((row) => `| ${row.map(cell).join(" | ")} |`)
    .join("\n");
const fmtPct = (stats: DistributionStats | undefined): string =>
  stats ? `${(stats.median * 100).toFixed(1)}% [IQR ${(stats.iqr * 100).toFixed(1)}%]` : "n/a";
const fmtUsd = (stats: DistributionStats): string =>
  `$${stats.median.toFixed(4)} [IQR $${stats.iqr.toFixed(4)}]`;
const fmtInt = (stats: DistributionStats): string =>
  `${Math.round(stats.median).toLocaleString("en-US")} [IQR ${Math.round(stats.iqr).toLocaleString("en-US")}]`;

export function formatLiveEvalReportJson(report: LiveEvalReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export function formatLiveEvalReportMarkdown(report: LiveEvalReport): string {
  const skipped = report.gates.filter((entry) => entry.skipped).length;
  const skippedNote = skipped > 0 ? ` (${skipped} gate${skipped === 1 ? "" : "s"} skipped)` : "";
  const budgetNote = report.maxSpendUsd !== undefined ? ` / max $${report.maxSpendUsd.toFixed(2)}` : "";
  const stopNote = report.stoppedByBudget
    ? " Stopped early because estimated spend reached the budget limit."
    : report.aborted
      ? " Aborted before completing all planned runs."
      : "";

  const sections: string[] = [
    "# MemoryHarness live evaluation",
    `Overall: **${report.passed ? "PASS" : "FAIL"}**${skippedNote}. Lane: \`${report.lane}\`, model: \`${report.model}\`, samples requested: ${report.samplesRequested} (${report.completedRuns} completed, ${report.skippedRuns} skipped), estimated spend: $${report.totalCostUsd.toFixed(4)}${budgetNote}.${stopNote}`,
  ];

  if (report.arms.length > 0) {
    sections.push(
      "## Arm comparison (median [IQR])",
      mdTable(
        [
          "Scenario",
          "Arm",
          "Samples",
          "Cost USD",
          "Hit Rate %",
          "Peak Trunk Context",
          "Recall %",
          "Task Success %",
          "Validity Failures",
        ],
        report.arms.map((entry) => [
          entry.scenario,
          entry.arm,
          String(entry.completedSamples),
          fmtUsd(entry.costUsd),
          fmtPct(entry.cacheHitRate),
          fmtInt(entry.peakTrunkContext),
          fmtPct(entry.recall),
          fmtPct(entry.taskSuccessRate),
          String(entry.validityFailures),
        ]),
      ),
    );
  }

  const s4Arms = report.arms.filter((entry) => entry.scenario === "S4");
  if (s4Arms.length > 0) {
    sections.push(
      "## S4 recall breakdown (reported, not threshold-gated)",
      mdTable(
        ["Arm", "Exact Recall", "Paraphrase Recall", "Fabricated Answers"],
        s4Arms.map((entry) => [
          entry.arm,
          fmtPct(entry.exactRecall),
          fmtPct(entry.paraphraseRecall),
          String(entry.fabricatedAnswers),
        ]),
      ),
    );
  }

  sections.push(
    "## Cache simulator calibration",
    mdTable(
      ["Profile", "Requests", "Simulated Cache Read", "Reported Cache Read", "Relative Error", "Result"],
      [
        [
          report.calibration.profileModelId,
          String(report.calibration.requestCount),
          Math.round(report.calibration.simulatedCacheRead).toLocaleString("en-US"),
          Math.round(report.calibration.reportedCacheRead).toLocaleString("en-US"),
          report.calibration.relativeError === null
            ? "n/a"
            : `${(report.calibration.relativeError * 100).toFixed(1)}%`,
          report.calibration.status.toUpperCase(),
        ],
      ],
    ),
  );

  if (report.gates.length > 0) {
    sections.push(
      "## Live pass gates",
      mdTable(
        ["Gate", "Measured", "Result"],
        report.gates.map((entry) => [
          entry.name,
          entry.detail,
          entry.skipped ? "SKIPPED" : entry.passed ? "PASS" : "FAIL",
        ]),
      ),
    );
  }

  return `${sections.join("\n\n")}\n`;
}
