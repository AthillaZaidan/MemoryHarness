import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readAgyLimits, readClaudeLimits } from "../src/cli-lane/vendor-limits.js";
import { createClaudeCliAdapter } from "../src/cli-lane/session-lanes.js";
import { createWiredApiLane } from "../src/api-lane/factory.js";
import { AllowAllPermissionPolicy } from "../src/core/permissions.js";
import { describeLimit, LimitBook, type LimitWindow } from "../src/core/limits.js";
import { FakeClaude, installFakeBinary } from "./support/fake-vendors.js";
import { repl, send, shown, start, useScriptedRepl, waitFor } from "./support/scripted-repl.js";

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;
const PROMPT = /yolo ❯ $/;
const RATE_LIMIT = {
  status: "allowed",
  rateLimitType: "five_hour",
  unifiedWindows: {
    five_hour: { utilization: 0.52, resetsAt: NOW / 1_000 + 3_600, status: "allowed" },
    seven_day: { utilization: 0.41, resetsAt: NOW / 1_000 + 7_200, status: "allowed" },
    seven_day_opus: { utilization: 0.97, status: "rejected" },
    overage: { utilization: 0.99 },
  },
};

const fiveHours = (used: number, resetsAt = Date.now() + 2 * HOUR): LimitWindow => ({ name: "5 hours", used, resetsAt });

describe("reading limits", () => {
  test("from Claude", () => {
    expect(readClaudeLimits(RATE_LIMIT)).toEqual([
      { name: "5 hours", used: 0.52, resetsAt: NOW + HOUR },
      { name: "week", used: 0.41, resetsAt: NOW + 2 * HOUR },
      { name: "week (opus)", used: 1, model: "opus" },
    ]);
    expect(readClaudeLimits({ rateLimitType: "five_hour", utilization: 0.9 })).toEqual([{ name: "5 hours", used: 0.9 }]);
    expect(readClaudeLimits({ status: "allowed" })).toEqual([]);
    expect(readClaudeLimits(undefined)).toEqual([]);
  });

  test("from agy, for the Gemini models only", () => {
    const output = [
      "Gemini Models\tWeekly Limit Remaining\t49%\t2026-12-26T18:14:21Z",
      "Gemini Models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
      "Claude and GPT Models\tWeekly Limit Remaining\t3%\t2026-12-26T18:14:21Z",
      "Sign in to see more",
    ].join("\n");
    expect(readAgyLimits(output)).toEqual([
      { name: "week", used: 0.51, resetsAt: Date.parse("2026-12-26T18:14:21Z") },
      { name: "5 hours", used: 0 },
    ]);
  });
});

describe("the limit book", () => {
  let base: string;
  beforeEach(() => void (base = mkdtempSync(path.join(tmpdir(), "mh-limits-"))));
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  test("forgets a window after its reset and ignores the limit of another model", () => {
    let now = NOW;
    const book = new LimitBook({ now: () => now });
    book.record("claude-cli:claude-sonnet-5-6", readClaudeLimits(RATE_LIMIT));
    expect(book.tightest("claude-cli", "claude-sonnet-5-6")?.name).toBe("5 hours");
    expect(book.tightest("claude-cli", "claude-opus-5-6")?.name).toBe("week (opus)");
    expect(describeLimit(book.tightest("claude-cli", "claude-sonnet-5-6")!, now)).toBe(
      "48% of its 5-hour limit left (resets in 1h 00m)",
    );
    now += HOUR;
    expect(book.tightest("claude-cli", "claude-sonnet-5-6")?.name).toBe("week");
  });

  test("warns once at each step", () => {
    const book = new LimitBook();
    const warn = () => book.takeWarning("claude-cli", "claude-sonnet-5-6")?.isLast;
    const resetsAt = Date.now() + HOUR;
    book.record("claude-cli", [fiveHours(0.5, resetsAt)]);
    expect(warn()).toBeUndefined();
    book.record("claude-cli", [fiveHours(0.82, resetsAt)]);
    expect([warn(), warn()]).toEqual([false, undefined]);
    book.record("claude-cli", [fiveHours(0.96, resetsAt)]);
    expect([warn(), warn()]).toEqual([true, undefined]);
  });

  test("names a roomier lane only when the own one is nearly used up", () => {
    const book = new LimitBook();
    const find = () => book.findRoomier("claude-cli", "claude-sonnet-5-6", ["openai", "agy-cli"]);
    book.record("claude-cli", [fiveHours(0.93)]);
    expect(find()).toBeUndefined();
    book.record("agy-cli", [fiveHours(0.8)]);
    expect(find()).toBeUndefined();
    book.record("agy-cli", [fiveHours(0.2)]);
    expect(find()).toBe("agy-cli");
    book.record("claude-cli", [fiveHours(0.6)]);
    expect(find()).toBeUndefined();
  });

  test("keeps the numbers for the next session and asks a source only when they are old", async () => {
    let now = NOW;
    let asked = 0;
    const options = {
      filePath: path.join(base, "state", "limits.json"),
      now: () => now,
      sources: {
        "agy-cli": async () => {
          asked += 1;
          if (asked === 3) throw new Error("offline");
          return [fiveHours(0.1 * asked, NOW + 10 * HOUR)];
        },
      },
    };
    const book = new LimitBook(options);
    await Promise.all([book.refresh(["agy-cli"]), book.refresh(["agy-cli", "claude-cli"])]);
    await book.refresh(["agy-cli"]);
    expect(asked).toBe(1);
    expect(existsSync(options.filePath)).toBe(true);
    const next = new LimitBook(options);
    expect(next.tightest("agy-cli")?.used).toBe(0.1);
    now += HOUR;
    await next.refresh(["agy-cli"]);
    now += HOUR;
    await next.refresh(["agy-cli"]);
    expect(next.tightest("agy-cli")?.used).toBe(0.2);
  });

  test("hears the limits from the claude process", async () => {
    const vendor = new FakeClaude();
    vendor.rateLimit = RATE_LIMIT;
    vendor.play({ text: "Hi." });
    const heard: LimitWindow[] = [];
    const { lane, store } = createWiredApiLane({
      projectRoot: base,
      baseDir: path.join(base, "state"),
      permissions: new AllowAllPermissionPolicy(),
      modelId: "claude-sonnet-5-6",
      adapter: createClaudeCliAdapter({
        cwd: base,
        modelId: "claude-sonnet-5-6",
        binaryPath: installFakeBinary(base, "claude"),
        spawnImpl: vendor.spawnImpl,
        onLimits: (windows) => heard.push(...windows),
      }),
    });
    for await (const event of lane.runTurn({ text: "Hello" })) void event;
    lane.close?.();
    await store.close();
    expect(heard.map(({ name }) => name)).toEqual(["5 hours", "week", "week (opus)"]);
  });
});

describe("in a session", () => {
  useScriptedRepl();
  const lanes = { lane: "claude-cli", agentLanes: ["claude-cli", "agy-cli"] } as const;

  test("shows what is left, warns, and names the other provider", async () => {
    const limits = new LimitBook();
    limits.record("claude-cli", [fiveHours(0.96)]);
    limits.record("agy-cli", [fiveHours(0.2)]);
    await start({ ...lanes, limits });
    const from = repl.written.length;
    send("hello\r");
    await waitFor("Claude has 4% of its 5-hour limit left", from);
    await waitFor("/model gemini continues there, with 80% of its 5-hour limit left", from);
    await waitFor("5 hours: 4% left", from);
    await waitFor(PROMPT, from);
    const next = repl.written.length;
    send("/stats\r");
    await waitFor("left of Gemini's 5 hours", next);
    expect(shown(next)).toContain("left of Claude's 5 hours");
  });

  test("starts an agent where there is room, unless the model names a lane", async () => {
    const limits = new LimitBook();
    limits.record("claude-cli", [fiveHours(0.96)]);
    limits.record("agy-cli", [fiveHours(0.2)]);
    const brief = { description: "look", prompt: "Look.", background: true };
    const calls = [{ ...brief }, { ...brief, lane: "claude-cli" }];
    repl.scripts["main"] = () => {
      const args = calls.shift();
      return args ? { name: "agent", args } : "done";
    };
    await start({ ...lanes, limits });
    const from = repl.written.length;
    send("look\r");
    await waitFor(() => (repl.seen["main"]?.length ?? 0) >= 3);
    await waitFor(PROMPT, from);
    const [, moved, named] = repl.seen["main"]!;
    expect(moved).toMatch(/on agy-cli:\S+\) in the background\. It runs there because Claude has 4% of its 5-hour limit left/);
    expect(named).toMatch(/on claude-cli:\S+\) in the background\. Its report/);
  });
});
