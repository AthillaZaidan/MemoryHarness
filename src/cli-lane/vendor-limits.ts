import type { LimitWindow } from "../core/limits.js";
import { isJsonObject, type JsonObject } from "./cli-runner.js";

const CLAUDE_WINDOW = /^(five_hour|seven_day)(?:_(opus|sonnet|haiku|fable))?$/;
const AGY_WINDOWS: readonly [RegExp, string][] = [
  [/five hour/i, "5 hours"],
  [/weekly/i, "week"],
];

function readClaudeWindow(key: string, value: JsonObject): LimitWindow[] {
  const [, length, model] = CLAUDE_WINDOW.exec(key) ?? [];
  const { utilization, resetsAt, status } = value;
  const used = status === "rejected" ? 1 : utilization;
  if (!length || typeof used !== "number") return [];
  return [
    {
      name: `${length === "five_hour" ? "5 hours" : "week"}${model ? ` (${model})` : ""}`,
      used,
      ...(typeof resetsAt === "number" ? { resetsAt: resetsAt * 1_000 } : {}),
      ...(model ? { model } : {}),
    },
  ];
}

export function readClaudeLimits(info: unknown): LimitWindow[] {
  if (!isJsonObject(info)) return [];
  const { unifiedWindows, rateLimitType } = info;
  const windows = isJsonObject(unifiedWindows)
    ? Object.entries(unifiedWindows)
    : [[String(rateLimitType), info] as const];
  return windows.flatMap(([key, value]) => (isJsonObject(value) ? readClaudeWindow(key, value) : []));
}

export function readAgyLimits(stdout: string): LimitWindow[] {
  return stdout.split("\n").flatMap((line) => {
    const [group = "", label = "", left = "", reset = ""] = line.split("\t").map((cell) => cell.trim());
    const name = AGY_WINDOWS.find(([pattern]) => pattern.test(label))?.[1];
    const percent = /^(\d+(?:\.\d+)?)%$/.exec(left)?.[1];
    if (!/^gemini/i.test(group) || !name || percent === undefined) return [];
    const resetsAt = Date.parse(reset);
    return [{ name, used: 1 - Number(percent) / 100, ...(resetsAt > 0 ? { resetsAt } : {}) }];
  });
}
