import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { createInputController, type InputController } from "../src/cli/input.js";
import { filterMenu, pickFromMenu, type MenuItem } from "../src/cli/menu.js";
import { listModels, parseAgyModels, parseClaudeModels } from "../src/cli/models.js";
import { promptPermission } from "../src/cli/permission-prompt.js";
import { promptQuestions } from "../src/cli/question-prompt.js";
import { createSuggest } from "../src/cli/suggest.js";
import { detectTermCaps, isRich, type TermCaps } from "../src/cli/ui/caps.js";
import { renderMarkdown } from "../src/cli/ui/markdown.js";
import { renderTrunkStats, shortCount } from "../src/cli/ui/stats.js";
import {
  friendlyModel,
  renderTrunkBanner,
  renderTrunkFooter,
  renderTrunkPrompt,
  Trunk,
} from "../src/cli/ui/trunk.js";
import { displayWidth, stripAnsi } from "../src/cli/ui/width.js";
import type { PermissionRequest, ToolCall, ToolResult } from "../src/core/types.js";

function richCaps(columns = 80, rows = 30): TermCaps {
  const env = { LANG: "en_US.UTF-8", TERM: "xterm-256color" };
  return detectTermCaps({ stream: { isTTY: true, columns, rows }, env });
}

const caps = richCaps();
const FROST = "\x1b[38;5;";

function step(
  trunk: Trunk,
  name: string,
  args: ToolCall["args"],
  result: Partial<ToolResult> = {},
): string {
  return stripAnsi(
    trunk.step({
      toolCall: { id: "c", name, args },
      toolResult: { toolUseId: "c", content: "", isError: false, ...result },
    }),
  );
}

let savedTerm: string | undefined;
let controllers: InputController[];

beforeEach(() => {
  savedTerm = process.env["TERM"];
  process.env["TERM"] = "xterm-256color";
  controllers = [];
});

afterEach(() => {
  for (const controller of controllers) controller.close();
  if (savedTerm === undefined) delete process.env["TERM"];
  else process.env["TERM"] = savedTerm;
});

function terminal(options: { caps?: TermCaps; paths?: readonly string[] } = {}) {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => undefined });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 30 });
  let written = "";
  output.on("data", (chunk: Buffer) => (written += chunk.toString()));
  const controller = createInputController({
    input,
    output,
    quietMs: 5,
    caps: options.caps ?? caps,
    suggest: createSuggest({
      commands: () => [{ name: "model", detail: "Switch" }, { name: "mcp" }, { name: "stats" }],
      paths: (fragment) => (options.paths ?? []).filter((name) => name !== fragment && name.startsWith(fragment)),
    }),
  });
  controllers.push(controller);
  return {
    controller,
    type: async (...keys: string[]) => {
      for (const key of keys) {
        input.write(key);
        await Bun.sleep(25);
      }
    },
    write: (text: string) => void output.write(text),
    text: () => stripAnsi(written),
    raw: () => written,
  };
}

describe("the trunk", () => {
  test("draws one line per tool and keeps answers off the rail", () => {
    const trunk = new Trunk({ caps, heat: "ember" });
    const read = step(trunk, "read_file", { path: "a.ts" }, { content: "one", lines: 2 });
    expect(read).toMatch(/^│\n├─ read {3}a\.ts +1 line$/);
    const failed = step(trunk, "run_shell", { command: "make" }, {
      content: "boom\n[exit code 2]",
      isError: true,
      exitCode: 2,
    });
    expect(failed).toMatch(/^├─ shell {2}make +✗ exit 2\n│ +┆ boom$/);
    expect(stripAnsi(trunk.beginText())).toBe("│");
    expect(step(trunk, "run_shell", { command: "true" })).toStartWith("│\n├─ shell");
  });

  test("shows an edit with its size and only the changed lines", () => {
    const args = { path: "a.ts", oldString: "keep\nold", newString: "keep\nnew\nmore" };
    const edit = step(new Trunk({ caps, heat: "ember" }), "edit_file", args);
    expect(edit).toMatch(/edit {3}a\.ts +\+2 -1\n/);
    expect(edit).toContain("┆ - old\n");
    expect(edit).not.toContain("keep");
  });

  test("forks for a branch and rejoins after it", () => {
    const trunk = new Trunk({ caps, heat: "ember" });
    const event = { type: "branch_event", branchId: "br_1" } as const;
    expect(stripAnsi(trunk.branch({ ...event, action: "open" }, "find it"))).toBe("│\n├─╮ br_1 find it");
    expect(step(trunk, "grep", { pattern: "x" })).toStartWith("│ ├─ grep");
    const folded = trunk.branch({ ...event, action: "close", exit: "fold", renderedRef: "br_1" });
    expect(stripAnsi(folded)).toBe("├─╯ br_1 folded into a summary");
    expect(step(trunk, "grep", { pattern: "x" })).toStartWith("├─ grep");
    trunk.branch({ ...event, action: "open" });
    expect(stripAnsi(trunk.branch({ ...event, action: "close", exit: "discard" }))).toStartWith("├─╳ br_1");
  });

  test("names unreadable arguments instead of printing them", () => {
    const args = { __unparsedToolInput: { raw: "{" } };
    const text = step(new Trunk({ caps, heat: "ember" }), "fold", args, { isError: true, content: "no" });
    expect(text).toContain("unreadable arguments");
    expect(text).not.toContain("raw");
  });

  test("takes its colour from the cache", () => {
    const warm = renderTrunkPrompt({ modelId: "claude-opus-5-6", warmth: "likely_warm" }, caps);
    const cold = renderTrunkPrompt({ modelId: "claude-opus-5-6", warmth: "likely_cold" }, caps);
    expect(stripAnsi(warm)).toBe("◉ opus 5.6 ❯ ");
    expect(stripAnsi(cold)).toBe(stripAnsi(warm));
    expect(cold.split("◉")[0]).not.toBe(warm.split("◉")[0]);
    expect(cold).toStartWith(FROST);
  });

  test.each([
    ["claude-haiku-5-5-20260101", "haiku 5.5"],
    ["gemini-4-neon-low", "gemini 4 neon low"],
    ["gpt-6.1", "gpt 6.1"],
  ])("calls %s %s", (modelId, name) => expect(friendlyModel(modelId)).toBe(name));

  test("fits narrow terminals", () => {
    const narrow = richCaps(40);
    const trunk = new Trunk({ caps: narrow, heat: "ember" });
    const text = [
      step(trunk, "run_shell", { command: "echo ".repeat(40) }, { content: "x".repeat(200) }),
      renderTrunkBanner(
        { modelId: "m", source: "sim", directory: "/a/very/long/path".repeat(6), mode: "ask", notes: ["note ".repeat(30)] },
        narrow,
      ),
      renderTrunkFooter(
        {
          lane: "sim", modelId: "m", laneKind: "api", contextTokens: 10, contextBudgetTokens: 100,
          warmth: "likely_warm", warmRemainingMs: 60_000, cacheHitRate: 0.5, costUsd: 1,
          elapsedMs: 5_000, pausedBranchId: "br_1", runningAgents: 2,
        },
        narrow,
      ),
    ].join("\n");
    for (const line of text.split("\n")) expect(displayWidth(line)).toBeLessThan(40);
  });

  test("is only for terminals that can draw it", () => {
    const stream = { isTTY: true };
    expect(isRich(caps)).toBe(true);
    for (const options of [
      { plain: true },
      { noColor: true },
      { env: { LANG: "C" } },
      { stream: {} },
    ]) {
      expect(isRich(detectTermCaps({ stream, env: { LANG: "en_US.UTF-8" }, ...options }))).toBe(false);
    }
  });
});

describe("the stats", () => {
  const summary = {
    requestCount: 4, totalInputTokens: 0, totalInputUncached: 1_000, totalCacheWrite: 1_000,
    totalCacheRead: 8_000, totalOutputTokens: 1_500, totalCostUsd: 0.5, totalAvoidableMissTokens: 0,
    cacheHitRate: 0.8, peakContext: 2_000_000, peakTrunkContext: 0, peakBranchContext: 0, trunkContextArea: 0,
  };
  const agents = { costUsd: 0, requests: 0 };

  test("say what was reused and never invent a price", () => {
    const known = stripAnsi(renderTrunkStats({ summary, unpricedRequests: 1, agents, lanes: [] }, caps));
    expect(known).toContain("80%  8.0k of 10.0k input tokens");
    expect(known).toContain("$0.5000  3 requests, 1 more without a known price");
    expect(known).toContain("2.0M tokens of context");
    const unknown = stripAnsi(renderTrunkStats({ summary, unpricedRequests: 4, agents, lanes: [] }, caps));
    expect(unknown).toMatch(/cost +unknown/);
    expect(unknown).not.toContain("$");
  });

  test("shorten counts", () => {
    expect([12, 1_234, 999_999].map(shortCount)).toEqual(["12", "1.2k", "1.0M"]);
  });
});

describe("the permission prompt", () => {
  const request: PermissionRequest = {
    toolName: "run_shell",
    target: "npm test",
    reason: "Run a shell command",
    args: {},
  };
  const grants = [{ tool: "run_shell", pattern: "npm test *", action: "allow" as const }];

  async function answer(key: string, options: Partial<Parameters<typeof promptPermission>[1]> = {}, asked = request) {
    const { controller, type, write, text, raw } = terminal();
    const trunk = new Trunk({ caps, heat: "ember" });
    const decision = promptPermission(asked, { input: controller, write, caps, frame: trunk.frame(), ...options });
    await Bun.sleep(30);
    const before = text();
    const styled = raw();
    await type(key);
    return { decision: await decision, before, styled, after: text().slice(before.length) };
  }

  test("hangs from the trunk and folds into one line", async () => {
    const { decision, before, after } = await answer("p", { grants });
    expect(decision).toBe("allow_project");
    expect(before).toContain("├─◆ May I run?\n│  ┃ npm test\n│  ╹ y yes  s this session  p always here npm test *  n no ❯ ");
    expect(after).toContain("├─◆ always allowed in this project  npm test *\n");
  });

  test("offers no project choice without a pattern, and shows other reasons", async () => {
    const { decision, before } = await answer("n", {}, { ...request, toolName: "webfetch", reason: "Fetch a page" });
    expect(decision).toBe("deny");
    expect(before).toContain("May I use webfetch?");
    expect(before).toContain("Fetch a page");
    expect(before).not.toContain("always here");
  });

  test("spells out a pattern that does not fit on the line", async () => {
    const pattern = `npm test ${"long ".repeat(20)}`.trim();
    const { before } = await answer("y", { grants: [{ ...grants[0]!, pattern }] });
    const shown = before.replace(/\n│ {2}┃ /g, " ");
    expect(shown).toContain(`p would always allow here: ${pattern}`);
    for (const line of before.split("\n")) expect(displayWidth(line)).toBeLessThan(80);
  });

  test("keeps the rail plain next to a command that wraps", async () => {
    const { styled } = await answer("y", {}, { ...request, target: `echo ${"word ".repeat(30)}`.trim() });
    const rows = styled.split("\n").filter((line) => line.includes("┃"));
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) expect(row).toMatch(/\x1b\[39m \x1b\[1m[^\x1b]+\x1b\[22m$/);
  });

  test("shows an edit once, with its size", async () => {
    const preview = { diff: "--- a/x.ts\n+++ b/x.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n", added: 1, removed: 1 };
    const edit = { ...request, toolName: "edit_file", target: "x.ts", reason: "Modify a workspace file", preview };
    const { before } = await answer("y", {}, edit);
    expect(before).toContain("├─◆ May I edit x.ts +1 -1?\n│  ┃ -a\n│  ┃ +b\n");
    expect(before).not.toContain("+++");
  });
});

describe("menus", () => {
  const items: MenuItem<number>[] = [
    { value: 1, label: "one", detail: "first" },
    { value: 2, label: "two", detail: "second", isCurrent: true },
    { value: 3, label: "three", detail: "last" },
  ];

  async function pick(keys: string[], options: { caps?: TermCaps; items?: MenuItem<number>[] } = {}) {
    const harness = terminal();
    const picked = pickFromMenu("Which?", options.items ?? items, {
      input: harness.controller,
      write: harness.write,
      caps: options.caps ?? caps,
    });
    await Bun.sleep(20);
    await harness.type(...keys);
    return { value: await picked, text: harness.text() };
  }

  test.each([
    [["\r"], 2],
    [["\x1b[B", "\r"], 3],
    [["\x1b[B\x1b[B", "\r"], 1],
    [["\x1b[A\r"], 1],
    [["la", "\r"], 3],
    [["zzz", "\r", "\x15", "\r"], 1],
    [["onee", "\x7f", "\r"], 1],
    [["\x1b"], undefined],
    [["\x03"], undefined],
  ])("keys %j choose %p", async (keys, expected) => {
    expect((await pick(keys)).value).toBe(expected);
  });

  test("scroll a long list", async () => {
    const many = Array.from({ length: 40 }, (_, index) => ({ value: index, label: `item-${index}` }));
    const { value, text } = await pick(["\x1b[F", "\r"], { items: many });
    expect(value).toBe(39);
    expect(text).toContain("40/40");
  });

  test("ask for a number when the cursor cannot move", async () => {
    const plain = detectTermCaps({ stream: { isTTY: true }, env: {}, plain: true });
    const { value, text } = await pick(["9\r", "3\r"], { caps: plain });
    expect(value).toBe(3);
    expect(text).toContain("2. two  second  (current)");
    expect(text).toContain("Use a number from 1 to 3.");
    expect((await pick(["\r"], { caps: plain })).value).toBeUndefined();
  });

  test("filter by every word, in the label or the detail", () => {
    expect(filterMenu(items, "T sec").map(({ value }) => value)).toEqual([2]);
    expect(filterMenu(items, " ")).toHaveLength(3);
  });

  test("a question takes a choice or a typed answer", async () => {
    const options = [{ label: "Tabs" }, { label: "Spaces" }];
    const question = { question: "Tabs or spaces?", options, allowsMultiple: false };
    const picks = ["Spaces", "Something else", undefined];
    const written: string[] = [];
    const answers = await promptQuestions([question, question, question], {
      ask: async () => " neither ",
      pick: async () => picks.shift(),
      write: (text) => void written.push(text),
      caps,
      frame: () => ({ spacer: "", fork: "├─", rail: "│  " }),
    });
    expect(answers).toEqual([["Spaces"], ["neither"], []]);
    expect(stripAnsi(written.join(""))).toContain("├─◆ Tabs or spaces?  Spaces\n");
  });
});

describe("suggestions while typing", () => {
  test("Enter runs the highlighted command", async () => {
    const { controller, type, text } = terminal();
    const line = controller.read("> ");
    await type("/m");
    expect(text()).toMatch(/❯ +\/model +Switch/);
    await type("\x1b[B", "\r");
    expect(await line).toBe("/mcp");
  });

  test("Tab completes and leaves room for an argument", async () => {
    const { controller, type } = terminal();
    const line = controller.read("> ");
    await type("/st", "\t", "now", "\r");
    expect(await line).toBe("/stats now");
  });

  test("Esc closes the list and Enter sends what was typed", async () => {
    const { controller, type } = terminal();
    const line = controller.read("> ");
    await type("/m", "\x1b");
    await Bun.sleep(600);
    await type("\r");
    expect(await line).toBe("/m");
  });

  test("a chosen directory opens, and a chosen file ends the search", async () => {
    const { controller, type } = terminal({ paths: ["src/", "src/a.ts", "src/b.ts"] });
    const line = controller.read("> ");
    await type("see @sr", "\r", "\x1b[B", "\r", " please", "\r");
    expect(await line).toBe("see @src/b.ts please");
  });

  test("stay away without a movable cursor", async () => {
    const plain = detectTermCaps({ stream: { isTTY: true }, env: {}, plain: true });
    const { controller, type, text } = terminal({ caps: plain });
    const line = controller.read("> ");
    await type("/m", "\r");
    expect(await line).toBe("/m");
    expect(text()).not.toContain("Switch");
  });
});

describe("model lists", () => {
  test("come from the claude control response", () => {
    const models = [
      { value: "default", displayName: "Default" },
      { value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus", description: "Best" },
      { value: "haiku" },
    ];
    const lines = ["not json", JSON.stringify({ type: "control_response", response: { response: { models } } })];
    expect(parseClaudeModels(lines.join("\n"))).toEqual([
      { modelId: "claude-opus-5-6", detail: "Opus - Best" },
      { modelId: "haiku", detail: "" },
    ]);
    expect(parseClaudeModels("")).toEqual([]);
  });

  test("come from agy", () => {
    expect(parseAgyModels("Models:\ngemini-4-neon-low\tGemini Neon (Low)\n")).toEqual([
      { modelId: "gemini-4-neon-low", detail: "Gemini Neon (Low)" },
    ]);
  });

  test("fall back to the default model when a source fails", async () => {
    const found = await listModels(["claude-cli", "anthropic"], {
      env: { ANTHROPIC_API_KEY: "x" },
      askClaude: async () => {
        throw new Error("no binary");
      },
      fetch: async () => new Response("{}", { status: 500 }),
    });
    expect(found.map(({ kind }) => kind)).toEqual(["claude-cli", "anthropic"]);
    expect(found.every(({ detail }) => detail === "default in mh")).toBe(true);
  });

  test("reads context window sizes reported by provider model endpoints", async () => {
    const found = await listModels(["anthropic", "gemini", "openai"], {
      env: { ANTHROPIC_API_KEY: "a", GEMINI_API_KEY: "g", OPENAI_API_KEY: "o" },
      fetch: async (url) => {
        if (url.includes("anthropic")) {
          return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-5-6", max_input_tokens: 1_000_000 }] }));
        }
        if (url.includes("generativelanguage")) {
          return new Response(
            JSON.stringify({
              models: [{ name: "models/gemini-4", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 1_048_576 }],
            }),
          );
        }
        return new Response(JSON.stringify({ data: [{ id: "deepseek/r1", context_length: 163_840 }] }));
      },
    });
    expect(found.find(({ modelId }) => modelId === "claude-sonnet-5-6")?.contextWindowTokens).toBe(1_000_000);
    expect(found.find(({ modelId }) => modelId === "gemini-4")?.contextWindowTokens).toBe(1_048_576);
    expect(found.find(({ modelId }) => modelId === "deepseek/r1")?.contextWindowTokens).toBe(163_840);
  });
});

describe("links", () => {
  test.each([
    ["see [Node](https://nodejs.org).", "see Node (https://nodejs.org)."],
    ["[https://a.dev](https://a.dev)", "https://a.dev"],
    ["[src/a.ts](file:///x/src/a.ts#L12)", "src/a.ts:12"],
    ["[`src/a.ts`](src/a.ts)", "src/a.ts"],
    ["- [ ] todo [x]", "☐ todo [x]"],
    ["arr[0](x) and a[i][j]", "arr[0](x) and a[i][j]"],
    ["an open [bracket", "an open [bracket"],
  ])("%s", (source, expected) => {
    expect(stripAnsi(renderMarkdown(source, { caps })).trim()).toBe(expected);
  });

  test("stay as written without colour", () => {
    const plain = detectTermCaps({ stream: {}, env: {}, plain: true });
    expect(renderMarkdown("[a](https://a.dev)", { caps: plain }).trim()).toBe("[a](https://a.dev)");
  });
});
