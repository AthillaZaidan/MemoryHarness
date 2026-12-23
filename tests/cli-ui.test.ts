import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWiredApiLane } from "../src/api-lane/factory.js";
import { CacheSimAdapter, type ScriptedResponder } from "../src/api-lane/adapters/cache-sim.js";
import { detectTermCaps, style, type TermCaps } from "../src/cli/ui/caps.js";
import {
  formatDuration,
  renderBranchEvent,
  renderToolResult,
  renderToolStart,
} from "../src/cli/ui/cards.js";
import { countDiff, renderDiff } from "../src/cli/ui/diff-view.js";
import { formatCost, renderFooter, type FooterState } from "../src/cli/ui/footer.js";
import { renderMarkdown, StreamingMarkdownRenderer } from "../src/cli/ui/markdown.js";
import { InlineScreen, STATUS_INTERVAL_MS } from "../src/cli/ui/screen.js";
import { buildSessionTree, renderTree, type TreeNode } from "../src/cli/ui/tree.js";
import {
  displayWidth,
  escapeControls,
  sanitizeText,
  StreamSanitizer,
  stripAnsi,
  truncateWidth,
  wrapProse,
} from "../src/cli/ui/width.js";
import { AllowAllPermissionPolicy } from "../src/core/permissions.js";

const UTF8 = { LANG: "en_US.UTF-8", TERM: "xterm-256color" };

function ttyCaps(columns = 80, env: NodeJS.ProcessEnv = UTF8): TermCaps {
  return detectTermCaps({ stream: { isTTY: true, columns, rows: 24 }, env });
}

function plainCaps(columns = 80): TermCaps {
  return detectTermCaps({ stream: { isTTY: true, columns }, env: UTF8, plain: true });
}

const pipeCaps = detectTermCaps({ stream: {}, env: UTF8 });

describe("terminal capabilities", () => {
  test("a capable tty gets color and cursor control", () => {
    expect(ttyCaps()).toMatchObject({ color: true, cursor: true, plain: false, unicode: true });
  });

  test.each([
    ["a pipe", { stream: {}, env: UTF8 }],
    ["--plain", { stream: { isTTY: true }, env: { ...UTF8, FORCE_COLOR: "1" }, plain: true }],
    ["--no-color", { stream: { isTTY: true }, env: { ...UTF8, FORCE_COLOR: "1" }, noColor: true }],
    ["NO_COLOR", { stream: { isTTY: true }, env: { ...UTF8, FORCE_COLOR: "1", NO_COLOR: "1" } }],
    ["a dumb terminal", { stream: { isTTY: true }, env: { TERM: "dumb" } }],
  ])("%s is plain", (_name, options) => {
    expect(detectTermCaps(options)).toMatchObject({ color: false, cursor: false, plain: true });
  });

  test("FORCE_COLOR enables color but never cursor control", () => {
    const env = { ...UTF8, FORCE_COLOR: "1" };
    const caps = detectTermCaps({ stream: {}, env, theme: "none" });
    expect(caps).toMatchObject({ color: true, cursor: false, plain: false });
  });

  test("FORCE_COLOR=0, an empty NO_COLOR, and the none theme follow their conventions", () => {
    const stream = { isTTY: true };
    expect(detectTermCaps({ stream, env: { ...UTF8, FORCE_COLOR: "0" } }).color).toBe(false);
    expect(detectTermCaps({ stream, env: { ...UTF8, NO_COLOR: "" } }).color).toBe(true);
    expect(detectTermCaps({ stream, env: UTF8, theme: "none" })).toMatchObject({
      color: false,
      cursor: true,
    });
  });

  test("columns follow the stream after a resize", () => {
    const stream = { isTTY: true, columns: 100 };
    const caps = detectTermCaps({ stream, env: UTF8 });
    stream.columns = 42;
    expect(caps.columns).toBe(42);
    expect(pipeCaps.columns).toBe(80);
  });

  test("detects ASCII locales", () => {
    expect(detectTermCaps({ stream: {}, env: { LC_ALL: "C" } }).unicode).toBe(false);
  });

  test("style maps roles by theme and closes each line", () => {
    expect(style(ttyCaps(), "accent", "a\nb")).toBe("\x1b[38;5;215ma\x1b[39m\n\x1b[38;5;215mb\x1b[39m");
    expect(style({ color: true, theme: "light" }, "accent", "a")).toBe("\x1b[38;5;94ma\x1b[39m");
    expect(style(plainCaps(), ["bold", "red"], "a")).toBe("a");
  });
});

describe("display width", () => {
  test.each([
    ["abc", 3],
    ["日本語", 6],
    ["한국", 4],
    ["é", 1],
    ["👩‍👩‍👧‍👦", 2],
    ["🇮🇩", 2],
    ["❤️", 2],
    ["1️⃣", 2],
    ["\x1b[1;31mred\x1b[0m", 3],
    ["█░·✓", 4],
    ["", 0],
  ])("%s", (text, width) => {
    expect(displayWidth(text)).toBe(width);
  });

  test("truncation keeps wide characters whole and closes styles", () => {
    expect(truncateWidth("日本語", 4)).toBe("日…");
    expect(truncateWidth("abc", 3)).toBe("abc");
    expect(truncateWidth("abc", 0)).toBe("");
    expect(truncateWidth("\x1b[31mabcdef\x1b[39m", 4)).toBe("\x1b[31mabc\x1b[0m…");
  });

  test("wrapping keeps indentation, words, and ANSI codes within the width", () => {
    const text = "  one \x1b[1mtwo\x1b[22m three 日本語日本語日本語 four";
    const wrapped = wrapProse(text, 12);
    const lines = wrapped.split("\n");
    expect(lines.every((line) => displayWidth(line) <= 12 && line.startsWith("  "))).toBe(true);
    expect(stripAnsi(wrapped).replace(/\s/g, "")).toBe(stripAnsi(text).replace(/\s/g, ""));
    expect(wrapProse("a b\n\nc", 80)).toBe("a b\n\nc");
  });
});

describe("sanitizing", () => {
  const hostile =
    "a\x1b[31mb\x1b]8;;http://x\x07c\x1b]0;title\x1b\\d\u202ee\u0007f\x9b2Jg\u{e0041}h\r\ni";

  test("removes escapes, control characters, and bidi overrides", () => {
    expect(sanitizeText(hostile)).toBe("abcdefgh\ni");
    expect(sanitizeText("10%\r20%\ndone")).toBe("20%\ndone");
  });

  test("streaming removal does not depend on chunk boundaries", () => {
    const document = `${hostile} 👍`;
    const whole = new StreamSanitizer().push(document);
    for (let index = 0; index <= document.length; index += 1) {
      const sanitizer = new StreamSanitizer();
      expect(sanitizer.push(document.slice(0, index)) + sanitizer.push(document.slice(index))).toBe(
        whole,
      );
    }
  });

  test("escapeControls makes hidden characters visible", () => {
    expect(escapeControls("rm\u202e\x1b[2K\tx")).toBe("rm\\u202e\\u001b[2K    x");
  });
});

class FakeTerminal {
  raw = "";
  private lines: string[] = [""];
  private column = 0;

  write(text: string): void {
    this.raw += text;
    for (const [token] of text.matchAll(/\x1b\[[0-?]*[@-~]|[\s\S]/g)) {
      if (token === "\n") {
        this.lines.push("");
        this.column = 0;
      } else if (token === "\r") {
        this.column = 0;
      } else if (token === "\x1b[2K") {
        this.lines[this.lines.length - 1] = "";
      } else if (!token.startsWith("\x1b")) {
        const line = this.lines.at(-1)!;
        this.lines[this.lines.length - 1] = line.slice(0, this.column).padEnd(this.column) + token;
        this.column += 1;
      }
    }
  }

  get text(): string {
    return this.lines.join("\n");
  }
}

function fakeScreen(caps: TermCaps) {
  const terminal = new FakeTerminal();
  let time = 0;
  let tick: (() => void) | undefined;
  const screen = new InlineScreen({
    output: terminal,
    caps,
    now: () => time,
    every: (callback) => {
      tick = callback;
      return () => (tick = undefined);
    },
  });
  const advance = (): void => {
    time += STATUS_INTERVAL_MS;
    tick?.();
  };
  return { screen, terminal, advance, isTicking: () => tick !== undefined };
}

describe("inline screen", () => {
  test("clears the status before permanent output and repaints it below", () => {
    const { screen, terminal } = fakeScreen(ttyCaps());
    screen.setStatus("thinking");
    expect(terminal.text).toBe("⠋ thinking");
    screen.commit("first");
    expect(terminal.text).toBe("first\n⠋ thinking");
    screen.stream("part");
    expect(terminal.text).toBe("first\npart");
    screen.commit("second");
    screen.setStatus(undefined);
    expect(terminal.text).toBe("first\npart\nsecond\n");
  });

  test("never paints the status over a partial line", () => {
    const { screen, terminal, advance } = fakeScreen(ttyCaps());
    screen.stream("partial");
    screen.setStatus("working");
    advance();
    screen.flush();
    expect(terminal.text).toBe("partial");
    screen.stream(" line\n");
    advance();
    expect(terminal.text).toBe("partial line\n⠹ working");
  });

  test("holds output while a prompt is open, then writes it in order", () => {
    const { screen, terminal, advance } = fakeScreen(ttyCaps());
    screen.setStatus("working");
    screen.stream("part");
    const release = screen.hold();
    terminal.write("Allow? y\n");
    screen.stream("ial");
    screen.commit("done");
    screen.setStatus("still working");
    advance();
    expect(terminal.text).toBe("part\nAllow? y\n");
    release();
    release();
    expect(terminal.text).toBe("part\nAllow? y\nial\ndone\n⠙ still working");
  });

  test("throttles status changes and wraps every repaint in synchronized output", () => {
    const { screen, terminal, advance } = fakeScreen(ttyCaps());
    for (let index = 0; index < 50; index += 1) screen.setStatus(`step ${index}`);
    expect(terminal.raw.match(/step/g)).toHaveLength(1);
    advance();
    expect(terminal.text).toBe("⠙ step 49");
    expect(terminal.raw.match(/\x1b\[\?2026h/g)).toHaveLength(2);
    expect(terminal.raw.match(/\x1b\[\?2026l/g)).toHaveLength(2);
  });

  test("keeps a hostile or long status on one line", () => {
    const { screen, terminal } = fakeScreen(ttyCaps(20));
    screen.setStatus(`a\nb\x1b[2J ${"x".repeat(80)}`);
    expect(terminal.text).not.toContain("\n");
    expect(displayWidth(terminal.text)).toBeLessThan(20);
    expect(terminal.raw).not.toContain("\x1b[2J");
  });

  test("close clears the status, ends a partial line, and stops the spinner", () => {
    const { screen, terminal, isTicking } = fakeScreen(ttyCaps());
    screen.setStatus("working");
    screen.stream("tail");
    screen.close();
    screen.close();
    screen.setStatus("late");
    expect(terminal.text).toBe("tail\n");
    expect(isTicking()).toBe(false);
  });

  test.each([["plain", plainCaps()], ["pipe", pipeCaps]])("%s output has no escapes", (_, caps) => {
    const { screen, terminal, isTicking } = fakeScreen(caps);
    screen.setStatus("working");
    screen.stream("a\x1b[1mb");
    screen.commit("c");
    screen.flush();
    screen.close();
    expect(terminal.raw).toBe("ab\nc\n");
    expect(isTicking()).toBe(false);
  });

  test("forced color on a pipe keeps color but never moves the cursor", () => {
    const caps = detectTermCaps({ stream: {}, env: { ...UTF8, FORCE_COLOR: "1" } });
    const { screen, terminal } = fakeScreen(caps);
    screen.setStatus("working");
    screen.commit(style(caps, "red", "x"));
    expect(terminal.raw).toBe("\x1b[31mx\x1b[39m\n");
  });
});

const asciiCaps = detectTermCaps({
  stream: { isTTY: true, columns: 80 },
  env: { LANG: "C", TERM: "xterm" },
  plain: true,
});
const WIDTHS = [40, 80, 120];

const DOCUMENT = [
  "# Title with `code`",
  "",
  "Some **bold text** and `inline code` in a paragraph that is long enough to wrap at every tested width, truly, because it keeps going on.",
  "",
  "- bullet **one** with quite a few words so that the hanging indent becomes visible at forty",
  "  1. nested 日本語のテキストは空白なしで折り返します 👩‍👩‍👧‍👦 done",
  "* star",
  "> quoted *not bold* text, ``a ` b`` and 2 ** 3 ** 4",
  "",
  "```ts",
  "const veryLongLine = `not **styled**`; // this code line is much longer than forty columns wide",
  "    indented",
  "``",
  "````",
  "| a | **b** |",
  "|---|---|",
  "    indented code block line",
  "unclosed **bold and `code`",
  "unclosed ` tick",
  "#hashtag 1.5 -x **",
  "-",
  "```",
  "tail \x1b[31mred\x1b[0m",
].join("\n");

describe("streaming markdown", () => {
  test.each(WIDTHS.flatMap((width) => [ttyCaps(width), plainCaps(width)]))(
    "splitting the document anywhere gives the same output (%#)",
    (caps) => {
      const whole = renderMarkdown(DOCUMENT, { caps });
      const renderer = new StreamingMarkdownRenderer({ caps });
      for (let index = 0; index <= DOCUMENT.length; index += 1) {
        const output = [
          renderer.push(DOCUMENT.slice(0, index)),
          renderer.push(DOCUMENT.slice(index)),
          renderer.end(),
        ];
        expect(output.join("")).toBe(whole);
      }
      const units = DOCUMENT.split("").map((unit) => renderer.push(unit));
      expect(units.join("") + renderer.end()).toBe(whole);
    },
  );

  test.each(WIDTHS)("wraps prose at %d columns but leaves code alone", (width) => {
    const lines = renderMarkdown(DOCUMENT, { caps: ttyCaps(width) }).split("\n").map(stripAnsi);
    const verbatim = /veryLongLine|indented|^\|/;
    const prose = lines.filter((line) => !verbatim.test(line));
    expect(Math.max(...prose.map(displayWidth))).toBeLessThanOrEqual(Math.min(width, 100));
    expect(lines).toContain(DOCUMENT.split("\n")[10]!);
  });

  test("styles headings, bullets, bold, and inline code", () => {
    const caps = ttyCaps();
    expect(renderMarkdown("## Hi", { caps })).toBe(style(caps, ["bold", "accent"], "Hi"));
    expect(renderMarkdown("- **a** `b`", { caps })).toBe(
      `${style(caps, "accent", "•")} ${style(caps, "bold", "a")} ${style(caps, "code", "b")}`,
    );
  });

  test("keeps the source text when color is off, and never wraps piped output", () => {
    const visible = stripAnsi(DOCUMENT);
    const output = renderMarkdown(DOCUMENT, { caps: pipeCaps });
    expect(output).toBe(visible);
    expect(renderMarkdown(DOCUMENT, { caps: plainCaps(40) })).not.toContain("\x1b");
  });

  test("holds an open span, then releases it literally at a newline or 240 characters", () => {
    const renderer = new StreamingMarkdownRenderer({ caps: ttyCaps(100) });
    expect(renderer.push("a **bold start ")).toBe("a");
    expect(renderer.push("\n")).toBe(" **bold start\n");
    expect(renderer.push("`open words ")).toBe("");
    const released = renderer.push("x ".repeat(120));
    expect(released).toStartWith("`open words x");
    expect(renderer.end()).not.toContain("\x1b");
  });

  test("styles italics, strikes, long bold and nested spans, but not globs or identifiers", () => {
    const caps = ttyCaps(100);
    const show = (text: string): string => renderMarkdown(text, { caps });
    expect(show("*a* _b_ ~~c~~")).toBe(["italic", "italic", "strike"].map((look, index) => style(caps, look as "italic", "abc"[index]!)).join(" "));
    expect(show("***a***")).toBe(style(caps, ["bold", "italic"], "a"));
    expect(show("**see `a`**")).toBe(`${style(caps, "bold", "see")} ${style(caps, ["bold", "code"], "a")}`);
    expect(stripAnsi(show(`**${"word ".repeat(30)}end**`))).not.toContain("*");
    for (const text of ["snake_case_name", "2 * 3 * 4", "*.ts and src/*.js", "a*b*c", "~/code and ~5", "**kwargs", "_private"]) {
      expect(show(text)).toBe(text);
    }
    expect(show("\\*a\\*")).toBe("*a*");
  });

  test("draws code blocks without fences and keeps the code at the first column", () => {
    const caps = ttyCaps(60);
    const shown = renderMarkdown("Run:\n```ts\nconst a = 1; // one\n\n\nb();\n```\nDone", { caps });
    expect(stripAnsi(shown)).toBe("Run:\n╭─ ts\nconst a = 1; // one\n\n\nb();\n╰─\n\nDone");
    expect(shown).toContain(style(caps, "bough", "const"));
    expect(shown).toContain(style(caps, "muted", "// one"));
    expect(stripAnsi(renderMarkdown("```\nopen", { caps }))).toBe("╭─\nopen\n╰─");
    expect(renderMarkdown("```diff\n-a\n+b\n```", { caps })).toContain(`${style(caps, "error", "-a")}\n${style(caps, "success", "+b")}`);
  });

  test("lines up tables, wraps their cells, and stacks them when nothing fits", () => {
    const table = "Costs:\n| Name | Cost | Note |\n|:--|--:|---|\n| **S1** | -4% | a \\| `b` |\n| S20 | -92% | one two three four five |\nAfter";
    const show = (columns: number): string[] => stripAnsi(renderMarkdown(table, { caps: ttyCaps(columns) })).split("\n");
    expect(show(60)).toEqual([
      "Costs:",
      "",
      "Name  Cost  Note",
      "────  ────  ───────────────────────",
      "S1     -4%  a | b",
      "S20   -92%  one two three four five",
      "",
      "After",
    ]);
    expect(show(28)).toContain("            four five");
    expect(show(28).every((line) => displayWidth(line) <= 28)).toBe(true);
    expect(show(12)).toContain("Cost  -92%");
    expect(stripAnsi(renderMarkdown("| a | b |\nnot a table", { caps: ttyCaps() }))).toBe("| a | b |\nnot a table");
  });

  test("spaces blocks evenly and draws rules, tasks and nested bullets", () => {
    const shown = stripAnsi(renderMarkdown("\n\nText\n## Next\n\n\n- [x] a\n- [ ] b\n  - c\n\n---\nend", { caps: ttyCaps() }));
    expect(shown).toBe(`Text\n\nNext\n\n✓ a\n☐ b\n  ◦ c\n\n${"─".repeat(24)}\nend`);
  });

  test("end resets the renderer after an open fence", () => {
    const caps = ttyCaps();
    const renderer = new StreamingMarkdownRenderer({ caps });
    renderer.push("```\ncode");
    renderer.end();
    expect(renderer.push("**b**") + renderer.end()).toBe(style(caps, "bold", "b"));
  });
});

const DIFF = [
  "diff --git a/x.sql b/x.sql",
  "--- a/x.sql",
  "+++ b/x.sql",
  "@@ -1,3 +1,3 @@",
  " keep",
  "--- old comment",
  "+++ new comment",
  " end\u202e",
  "\\ No newline at end of file",
  "",
].join("\n");

describe("diff view", () => {
  test("counts changed lines that look like file headers", () => {
    expect(countDiff(DIFF)).toEqual({ added: 1, removed: 1 });
    expect(countDiff("")).toEqual({ added: 0, removed: 0 });
    expect(countDiff("--- a\n+++ b\n-x\n+y\n+z")).toEqual({ added: 2, removed: 1 });
  });

  test("colors changes and shows hidden characters", () => {
    const output = renderDiff(DIFF, { caps: ttyCaps(), title: "x.sql" });
    expect(output).toContain(style(ttyCaps(), "error", "--- old comment"));
    expect(output).toContain("end\\u202e");
    expect(stripAnsi(output)).toBe(renderDiff(DIFF, { caps: plainCaps(), title: "x.sql" }));
  });

  test("caps the preview and says how much is hidden", () => {
    const diff = `@@ -0,0 +1,60 @@\n${"+line\n".repeat(60)}`;
    const lines = renderDiff({ diff, added: 60, removed: 0 }, { caps: plainCaps() }).split("\n");
    expect(lines).toHaveLength(42);
    expect(lines[0]).toBe("+60 -0");
    expect(lines.at(-1)).toBe("… 21 more diff lines not shown");
  });
});

const CALL = { id: "c1", name: "run_shell", args: { command: "bun test\x1b[2J --watch" } };
const numbered = (count: number): string =>
  Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n");

describe("tool cards", () => {
  test("shows the call and a short success preview", () => {
    const caps = plainCaps();
    expect(renderToolStart(CALL, { caps })).toBe("● running run_shell bun test --watch");
    const toolResult = {
      toolUseId: "c1",
      content: numbered(9),
      isError: false,
      artifactRefs: ["out_3"],
      lines: 400,
    };
    const card = { toolCall: CALL, toolResult, durationMs: 1_234, exitCode: 0 };
    expect(renderToolResult(card, { caps }).split("\n")).toEqual([
      "✓ ok run_shell · 1.2s · exit 0 · [out_3]",
      ...[1, 2, 3, 4, 5].map((index) => `  │ line ${index}`),
      "  │ … 395 more lines",
    ]);
  });

  test("shows the tail of a failure", () => {
    const toolResult = { toolUseId: "c1", content: numbered(20), isError: true, exitCode: 2 };
    const lines = renderToolResult({ toolResult }, { caps: asciiCaps }).split("\n");
    expect(lines[0]).toBe("x failed | exit 2");
    expect(lines[1]).toBe("  | ... 8 earlier lines");
    expect(lines.at(-1)).toBe("  | line 20");
    expect(lines).toHaveLength(14);
  });

  test.each(WIDTHS)("stays within %d columns with color on and off", (width) => {
    const toolResult = { toolUseId: "c1", content: "日本".repeat(200), isError: false };
    const long = { ...CALL, args: { command: "x".repeat(300) } };
    for (const caps of [ttyCaps(width), plainCaps(width)]) {
      const output = [
        renderToolStart(long, { caps }),
        renderToolResult({ toolCall: long, toolResult }, { caps }),
      ].join("\n");
      expect(Math.max(...output.split("\n").map(displayWidth))).toBeLessThanOrEqual(width);
      expect(output.includes("\x1b")).toBe(caps.color);
    }
  });

  test("describes branch events", () => {
    const caps = plainCaps();
    const base = { type: "branch_event", branchId: "br_1" } as const;
    expect(renderBranchEvent({ ...base, action: "open" }, { caps, goal: "try\nit" })).toBe(
      "┌ branch br_1 opened · try it",
    );
    expect(
      renderBranchEvent({ ...base, action: "close", exit: "fold", renderedRef: "br_1" }, { caps }),
    ).toBe("└ branch br_1 folded · [br_1]");
    expect(renderBranchEvent({ ...base, action: "pause" }, { caps: asciiCaps })).toBe(
      "= branch br_1 paused",
    );
  });

  test.each([
    [12.4, "12ms"],
    [1_500, "1.5s"],
    [59_960, "1m 00s"],
    [125_000, "2m 05s"],
  ])("formats %d ms", (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });
});

describe("footer", () => {
  const state: FooterState = {
    lane: "anthropic",
    modelId: "sonnet",
    laneKind: "api",
    contextTokens: 42_000,
    contextBudgetTokens: 100_000,
    cacheHitRate: 0.91,
    warmth: "likely_warm",
    warmRemainingMs: 270_000,
    costUsd: 0.04,
    pausedBranchId: "br_01",
  };

  test("drops cache, then warmth, then cost as the terminal narrows", () => {
    const render = (columns: number): string => renderFooter(state, { caps: plainCaps(columns) });
    const head = "anthropic · sonnet · [███░░░░░] 42%";
    expect(render(120)).toBe(`${head} · cache 91% · warm 4m · $0.04 · br_01 paused`);
    expect(render(75)).toBe(`${head} · warm 4m · $0.04 · br_01 paused`);
    expect(render(60)).toBe(`${head} · $0.04 · br_01 paused`);
    expect(render(50)).toBe(`${head} · br_01 paused`);
    expect(displayWidth(render(40))).toBeLessThanOrEqual(40);
    expect(displayWidth(renderFooter(state, { caps: ttyCaps(40) }))).toBeLessThanOrEqual(40);
  });

  test("marks unknown and estimated costs", () => {
    expect(formatCost(undefined)).toBe("$?");
    expect(formatCost(0)).toBe("$0.00");
    expect(formatCost(0.0042)).toBe("$0.0042");
    expect(formatCost(1.5, "cli")).toBe("~$1.50");
  });
});

describe("tree", () => {
  const nodes: TreeNode[] = [
    {
      kind: "lane",
      label: "anthropic",
      isActive: true,
      children: [
        {
          kind: "prompt",
          label: "fix\nthe bug",
          children: [
            { kind: "branch", label: "br_1 try a", tag: "discard", refs: ["br_1", "out_2"] },
            { kind: "artifact", label: "out_1" },
          ],
        },
        { kind: "prompt", label: "next" },
      ],
    },
  ];

  test("draws Unicode and ASCII connectors", () => {
    expect(renderTree(nodes, { caps: plainCaps() }).split("\n")).toEqual([
      "* anthropic",
      "├─ fix the bug",
      "│  ├─ [discard] br_1 try a → br_1, out_2",
      "│  └─ out_1",
      "└─ next",
    ]);
    expect(renderTree(nodes, { caps: asciiCaps }).split("\n")[2]).toBe(
      "|  |- [discard] br_1 try a -> br_1, out_2",
    );
  });

  test("builds lanes, prompts, branches, and epochs from a session", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mh-tree-"));
    const call = (name: string, args: Record<string, unknown>) => {
      const toolCalls = [{ id: `${name}_1`, name, args }];
      return { stopReason: "tool_use" as const, text: "", toolCalls, rawProviderBlocks: toolCalls };
    };
    let step = 0;
    const responder: ScriptedResponder = () => {
      step += 1;
      if (step === 1) return call("branch", { goal: "try sqlite" });
      if (step === 2) return call("discard", { reason: "too slow" });
      return { stopReason: "end_turn", text: "done" };
    };
    const { lane, store } = createWiredApiLane({
      projectRoot: root,
      baseDir: path.join(root, "home"),
      adapter: new CacheSimAdapter({ responder }),
      permissions: new AllowAllPermissionPolicy(),
    });
    try {
      for await (const _ of lane.runTurn({ text: "pick a database" })) void _;
      const lines = renderTree(buildSessionTree(store, lane.id), { caps: plainCaps(120) });
      expect(lines).toContain("* lane_1 (api, ");
      expect(lines).toContain("└─ pick a database");
      expect(lines).toMatch(/└─ \[discard\] br_\w+ try sqlite → br_/);
      expect(lines).toContain("└─ reason: too slow");
    } finally {
      await store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
