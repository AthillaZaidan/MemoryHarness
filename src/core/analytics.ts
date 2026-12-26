import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { resolveSessionDir } from "./session-store.js";
import { findPricingEntry, loadPricingTable } from "./telemetry.js";
import {
  SCHEMA_VERSION,
  systemClock,
  totalInputTokens,
  type Clock,
  type PricingTable,
  type SessionRecord,
} from "./types.js";

const DAY_MS = 86_400_000;
const AGENT_SESSION_NAME = /\.ag_\d+$/;
const TOP_TOOLS_LIMIT = 12;
const RECENT_DAYS_LIMIT = 14;
const BYTES_PER_TOKEN_ESTIMATE = 4;

export interface CollectAnalyticsOptions {
  projectRoot: string;
  baseDir?: string;
  allProjects?: boolean;
  days?: number;
  pricingTable?: PricingTable;
  clock?: Clock;
}

export interface AnalyticsTotals {
  projectsCount: number;
  sessionsCount: number;
  turnsCount: number;
  requestsCount: number;
  totalCostUsd: number;
  totalInputTokens: number;
  totalInputUncached: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  totalOutputTokens: number;
  overallCacheHitRate: number;
  totalAvoidableMissTokens: number;
}

export interface OffloadingSavings {
  spilledCount: number;
  rawBytesTotal: number;
  previewBytesTotal: number;
  bytesSaved: number;
  estimatedTokensSaved: number;
}

export interface BranchExitCounts {
  total: number;
  fold: number;
  inline: number;
  discard: number;
  autoFolded: number;
}

export interface AnalyticsSavings {
  estimatedCacheSavingsUsd: number;
  unpricedRequests: number;
  offloading: OffloadingSavings;
  branches: BranchExitCounts;
}

export interface ModelAnalytics {
  provider: string;
  modelId: string;
  requests: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheHitRate: number;
  outputTokens: number;
  costUsd: number;
}

export interface ToolAnalytics {
  name: string;
  calls: number;
  errors: number;
}

export interface DailyAnalytics {
  date: string;
  sessions: number;
  requests: number;
  costUsd: number;
}

export interface AnalyticsReport {
  scope: "project" | "all";
  days?: number;
  totals: AnalyticsTotals;
  savings: AnalyticsSavings;
  byModel: ModelAnalytics[];
  topTools: ToolAnalytics[];
  byDay: DailyAnalytics[];
}

interface ScannedSession {
  projectKey: string;
  sessionKey: string;
  sessionDir: string;
}

function isRecord(value: unknown): value is SessionRecord {
  const record = value as Partial<SessionRecord> | null;
  return record?.schemaVersion === SCHEMA_VERSION && typeof record.kind === "string";
}

function parseSessionLines(source: string): SessionRecord[] {
  const records: SessionRecord[] = [];
  for (const line of source.split("\n")) {
    if (!line.trim()) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (isRecord(value)) records.push(value);
    } catch {
      // Skip malformed lines in session logs.
    }
  }
  return records;
}

function readSessionsInProjectDir(projectKey: string, projectDir: string): ScannedSession[] {
  try {
    return readdirSync(projectDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !AGENT_SESSION_NAME.test(entry.name))
      .map(({ name }) => ({
        projectKey,
        sessionKey: `${projectKey}\0${name}`,
        sessionDir: path.join(projectDir, name),
      }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function listCandidateSessions(
  projectRoot: string,
  baseDir: string,
  allProjects: boolean,
): ScannedSession[] {
  if (!allProjects) {
    const projectDir = path.dirname(resolveSessionDir(projectRoot, "_", baseDir));
    return readSessionsInProjectDir(path.basename(projectDir), projectDir);
  }
  const projectsRoot = path.join(baseDir, "projects");
  try {
    const dirs = readdirSync(projectsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => name)
      .sort();
    return dirs.flatMap((name) => readSessionsInProjectDir(name, path.join(projectsRoot, name)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function parseUtcTimestamp(ts: string | undefined): number {
  if (!ts) return Number.NaN;
  return Date.parse(ts);
}

function utcDateOf(ts: string | undefined): string | undefined {
  const ms = parseUtcTimestamp(ts);
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString().slice(0, 10);
}

interface ModelAccumulator {
  provider: string;
  modelId: string;
  requests: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  costUsd: number;
}

interface ToolAccumulator {
  name: string;
  calls: number;
  errors: number;
}

interface DayAccumulator {
  date: string;
  sessions: Set<string>;
  requests: number;
  costUsd: number;
}

export function collectAnalytics(options: CollectAnalyticsOptions): AnalyticsReport {
  const baseDir = options.baseDir ?? path.join(homedir(), ".memoryharness");
  const allProjects = options.allProjects === true;
  const days = options.days;
  const clock = options.clock ?? systemClock;
  const pricingTable = options.pricingTable ?? loadPricingTable();
  const cutoffMs = days !== undefined ? clock.now() - days * DAY_MS : undefined;

  const sessions = listCandidateSessions(options.projectRoot, baseDir, allProjects);
  const includedProjects = new Set<string>();
  const models = new Map<string, ModelAccumulator>();
  const tools = new Map<string, ToolAccumulator>();
  const byDayMap = new Map<string, DayAccumulator>();

  let sessionsCount = 0;
  let turnsCount = 0;
  let requestsCount = 0;
  let totalCostUsd = 0;
  let totalInput = 0;
  let totalInputUncached = 0;
  let totalCacheReadTokens = 0;
  let totalCacheWriteTokens = 0;
  let totalOutputTokens = 0;
  let totalAvoidableMissTokens = 0;

  let estimatedCacheSavingsUsd = 0;
  let unpricedRequests = 0;

  const offloading: OffloadingSavings = {
    spilledCount: 0,
    rawBytesTotal: 0,
    previewBytesTotal: 0,
    bytesSaved: 0,
    estimatedTokensSaved: 0,
  };

  const branches: BranchExitCounts = {
    total: 0,
    fold: 0,
    inline: 0,
    discard: 0,
    autoFolded: 0,
  };

  const getTool = (name: string): ToolAccumulator => {
    let bucket = tools.get(name);
    if (!bucket) {
      bucket = { name, calls: 0, errors: 0 };
      tools.set(name, bucket);
    }
    return bucket;
  };

  const getDay = (date: string): DayAccumulator => {
    let bucket = byDayMap.get(date);
    if (!bucket) {
      bucket = { date, sessions: new Set<string>(), requests: 0, costUsd: 0 };
      byDayMap.set(date, bucket);
    }
    return bucket;
  };

  for (const session of sessions) {
    let text: string;
    try {
      text = readFileSync(path.join(session.sessionDir, "session.jsonl"), "utf8");
    } catch {
      continue;
    }
    const records = parseSessionLines(text);
    if (records.length === 0) continue;

    let latestMs = Number.NEGATIVE_INFINITY;
    let latestDate: string | undefined;
    for (const record of records) {
      const ms = parseUtcTimestamp(record.ts);
      if (Number.isFinite(ms) && ms > latestMs) {
        latestMs = ms;
        latestDate = new Date(ms).toISOString().slice(0, 10);
      }
    }
    if (cutoffMs !== undefined && (!Number.isFinite(latestMs) || latestMs < cutoffMs)) {
      continue;
    }

    sessionsCount += 1;
    includedProjects.add(session.projectKey);

    const sessionTurns = new Set<string>();
    const laneMeta = new Map<string, { provider: string; modelId: string }>();
    const callIdToTool = new Map<string, string>();
    let sawUsageDate = false;

    for (const record of records) {
      switch (record.kind) {
        case "lane_create": {
          laneMeta.set(record.laneId, {
            provider: record.provider,
            modelId: record.modelId,
          });
          break;
        }
        case "turn_event": {
          if (record.type === "user") {
            sessionTurns.add(`${record.laneId}\0${record.turnId}`);
          } else if (record.type === "tool_call" && record.toolName) {
            const tool = getTool(record.toolName);
            tool.calls += 1;
            if (record.toolCallId) callIdToTool.set(record.toolCallId, record.toolName);
            if (record.isError === true) tool.errors += 1;
          } else if (record.type === "tool_result" && record.isError === true) {
            const name =
              record.toolName ??
              (record.toolCallId ? callIdToTool.get(record.toolCallId) : undefined);
            if (name) getTool(name).errors += 1;
          }
          break;
        }
        case "branch_close": {
          branches.total += 1;
          if (record.exit === "fold") branches.fold += 1;
          else if (record.exit === "inline") branches.inline += 1;
          else if (record.exit === "discard") branches.discard += 1;
          else if (record.exit === "auto_folded") branches.autoFolded += 1;
          break;
        }
        case "artifact_register": {
          if (record.artifactKind !== "output") break;
          const rawBytes = Number.isFinite(record.bytes) ? Math.max(0, record.bytes) : 0;
          const previewBytes = Buffer.byteLength(record.previewSent ?? "", "utf8");
          if (rawBytes > previewBytes) {
            offloading.spilledCount += 1;
            offloading.rawBytesTotal += rawBytes;
            offloading.previewBytesTotal += previewBytes;
            offloading.bytesSaved += rawBytes - previewBytes;
          }
          break;
        }
        case "usage_record": {
          const fallbackLane = laneMeta.get(record.laneId);
          const provider = record.provider || fallbackLane?.provider || "unknown";
          const modelId = record.modelId || fallbackLane?.modelId || "unknown";
          const input = totalInputTokens(record);
          const cost = Number.isFinite(record.costUsd) ? record.costUsd : 0;

          requestsCount += 1;
          totalCostUsd += cost;
          totalInput += input;
          totalInputUncached += record.inputUncached;
          totalCacheReadTokens += record.cacheRead;
          totalCacheWriteTokens += record.cacheWrite;
          totalOutputTokens += record.outputTokens;
          totalAvoidableMissTokens += record.avoidableMissTokens ?? 0;

          const pricing = findPricingEntry(pricingTable, modelId);
          if (pricing) {
            const perMTokDelta = Math.max(0, pricing.inputPerMTok - pricing.cacheReadPerMTok);
            estimatedCacheSavingsUsd += (record.cacheRead / 1_000_000) * perMTokDelta;
          } else {
            unpricedRequests += 1;
          }

          const modelKey = `${provider}\0${modelId}`;
          let modelBucket = models.get(modelKey);
          if (!modelBucket) {
            modelBucket = {
              provider,
              modelId,
              requests: 0,
              inputTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 0,
              costUsd: 0,
            };
            models.set(modelKey, modelBucket);
          }
          modelBucket.requests += 1;
          modelBucket.inputTokens += input;
          modelBucket.cacheReadTokens += record.cacheRead;
          modelBucket.outputTokens += record.outputTokens;
          modelBucket.costUsd += cost;

          const date = utcDateOf(record.ts);
          if (date) {
            const dayBucket = getDay(date);
            dayBucket.sessions.add(session.sessionKey);
            dayBucket.requests += 1;
            dayBucket.costUsd += cost;
            sawUsageDate = true;
          }
          break;
        }
      }
    }

    turnsCount += sessionTurns.size;
    if (!sawUsageDate && latestDate) {
      getDay(latestDate).sessions.add(session.sessionKey);
    }
  }

  offloading.estimatedTokensSaved = Math.ceil(offloading.bytesSaved / BYTES_PER_TOKEN_ESTIMATE);

  const byModel: ModelAnalytics[] = [...models.values()]
    .map((m) => ({
      provider: m.provider,
      modelId: m.modelId,
      requests: m.requests,
      inputTokens: m.inputTokens,
      cacheReadTokens: m.cacheReadTokens,
      cacheHitRate: m.inputTokens === 0 ? 0 : m.cacheReadTokens / m.inputTokens,
      outputTokens: m.outputTokens,
      costUsd: m.costUsd,
    }))
    .sort(
      (a, b) =>
        b.requests - a.requests ||
        b.costUsd - a.costUsd ||
        a.provider.localeCompare(b.provider) ||
        a.modelId.localeCompare(b.modelId),
    );

  const topTools: ToolAnalytics[] = [...tools.values()]
    .sort((a, b) => b.calls - a.calls || b.errors - a.errors || a.name.localeCompare(b.name))
    .slice(0, TOP_TOOLS_LIMIT);

  const byDay: DailyAnalytics[] = [...byDayMap.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-RECENT_DAYS_LIMIT)
    .map((d) => ({
      date: d.date,
      sessions: d.sessions.size,
      requests: d.requests,
      costUsd: d.costUsd,
    }));

  return {
    scope: allProjects ? "all" : "project",
    ...(days !== undefined ? { days } : {}),
    totals: {
      projectsCount: includedProjects.size,
      sessionsCount,
      turnsCount,
      requestsCount,
      totalCostUsd,
      totalInputTokens: totalInput,
      totalInputUncached,
      totalCacheReadTokens,
      totalCacheWriteTokens,
      totalOutputTokens,
      overallCacheHitRate: totalInput === 0 ? 0 : totalCacheReadTokens / totalInput,
      totalAvoidableMissTokens,
    },
    savings: {
      estimatedCacheSavingsUsd,
      unpricedRequests,
      offloading,
      branches,
    },
    byModel,
    topTools,
    byDay,
  };
}
