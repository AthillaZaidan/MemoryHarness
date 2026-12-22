import { describe, expect, test } from "bun:test";
import { detectTermCaps, style, type TermCaps } from "../src/cli/ui/caps.js";
import { InlineScreen, STATUS_INTERVAL_MS } from "../src/cli/ui/screen.js";
import {
  displayWidth,
  escapeControls,
  sanitizeText,
  StreamSanitizer,
  stripAnsi,
  truncateWidth,
  wrapProse,
} from "../src/cli/ui/width.js";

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
    expect(style(ttyCaps(), "accent", "a\nb")).toBe("\x1b[36ma\x1b[39m\n\x1b[36mb\x1b[39m");
    expect(style({ color: true, theme: "light" }, "accent", "a")).toBe("\x1b[34ma\x1b[39m");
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
