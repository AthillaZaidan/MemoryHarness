import { describe, expect, test } from "bun:test";
import { growBonsai, type Leaf } from "../src/cli/ui/bonsai.js";
import { detectTermCaps, type TermCaps } from "../src/cli/ui/caps.js";
import { LiveScreen } from "../src/cli/ui/live-screen.js";
import {
  cascade,
  easeOut,
  glowTail,
  play,
  renderEmber,
  renderSap,
  renderWave,
  shimmer,
  SHOW_CURSOR,
  wipe,
} from "../src/cli/ui/motion.js";
import { renderLivePrompt, renderTrunkPrompt, summarizeThought, Trunk } from "../src/cli/ui/trunk.js";
import { displayWidth, stripAnsi } from "../src/cli/ui/width.js";

const env = { LANG: "en_US.UTF-8", TERM: "xterm-256color" };

function richCaps(columns = 40, rows = 20): TermCaps {
  return detectTermCaps({ stream: { isTTY: true, columns, rows }, env });
}

const caps = richCaps();

class FakeTerminal {
  lines = [""];
  private row = 0;
  private column = 0;
  isCursorShown = true;

  write(text: string): void {
    const tokens = text.matchAll(/\x1b\[(\??[\d;]*)([A-Za-z])|(\r)|(\n)|([^\x1b\r\n]+)/g);
    for (const [, value = "", command, home, feed, plain] of tokens) {
      if (home) this.column = 0;
      else if (feed) {
        this.row += 1;
        this.column = 0;
        this.lines[this.row] ??= "";
      } else if (plain) {
        const line = this.lines[this.row]!.padEnd(this.column);
        this.lines[this.row] = line.slice(0, this.column) + plain + line.slice(this.column + plain.length);
        this.column += plain.length;
      } else if (command === "A") this.row -= Number(value || 1);
      else if (command === "J") {
        this.lines.length = this.row + 1;
        this.lines[this.row] = this.lines[this.row]!.slice(0, this.column);
      } else if (value === "?25") this.isCursorShown = command === "h";
    }
  }

  get text(): string {
    return this.lines.join("\n");
  }
}

function live() {
  const terminal = new FakeTerminal();
  let now = 0;
  let tick: (() => void) | undefined;
  const screen = new LiveScreen({
    output: terminal,
    caps,
    now: () => now,
    every: (callback) => {
      tick = callback;
      return () => (tick = undefined);
    },
  });
  return {
    screen,
    terminal,
    isTicking: () => tick !== undefined,
    advance: (ms: number) => {
      now += ms;
      tick?.();
    },
  };
}

describe("the live screen", () => {
  test("keeps what is finished and removes what only moved", () => {
    const { screen, terminal, advance, isTicking } = live();
    screen.setLive((frame) => [`working ${frame}`, "helper"]);
    expect(terminal.text).toBe("working 0\nhelper");
    expect(terminal.isCursorShown).toBe(false);
    advance(70);
    expect(terminal.text).toBe("working 1\nhelper");
    screen.commit("done one");
    expect(terminal.text).toBe("done one\nworking 1\nhelper");
    screen.setLive(undefined);
    expect(terminal.text).toBe("done one\n");
    expect(terminal.isCursorShown).toBe(true);
    expect(isTicking()).toBe(false);
  });

  test("lets a line grow, and finishes it early for the next one", async () => {
    const { screen, terminal, advance } = live();
    screen.reveal(wipe(caps, "ember", "a finished step"), 200);
    advance(20);
    expect("a finished step").toStartWith(terminal.text.trimEnd());
    expect(terminal.text).not.toContain("step");
    const settled = screen.settled();
    screen.commit("next");
    await settled;
    expect(terminal.text).toBe("a finished step\nnext\n");
    screen.reveal(wipe(caps, "ember", "last"), 200);
    advance(250);
    expect(terminal.text).toBe("a finished step\nnext\nlast\n");
    await screen.settled();
  });

  test("streams text with a glowing tip that is gone at the end", () => {
    const { screen, terminal, advance } = live();
    screen.setLive(() => ["thinking"]);
    screen.stream("Hello wor");
    expect(terminal.text).toBe("Hello wor●");
    screen.stream("ld\nSecond");
    expect(terminal.text).toBe("Hello world\nSecond●");
    screen.stream("\n");
    expect(terminal.text).toBe("Hello world\nSecond\n");
    advance(700);
    expect(terminal.text).toBe("Hello world\nSecond\nthinking");
    screen.close();
    expect(terminal.text).toBe("Hello world\nSecond\n");
    expect(terminal.isCursorShown).toBe(true);
  });

  test("writes a very long line straight through", () => {
    const { screen, terminal } = live();
    const long = "x".repeat(caps.columns * 3);
    screen.stream("ab");
    screen.stream(long);
    screen.stream("yz\nafter\n");
    screen.commit("done");
    expect(terminal.text).toBe(`ab${long}yz\nafter\ndone\n`);
  });

  test("stands still while a prompt has the terminal", () => {
    const { screen, terminal } = live();
    screen.setLive(() => ["working"]);
    screen.stream("half a line");
    const release = screen.hold();
    expect(terminal.text).toBe("half a line\n");
    expect(terminal.isCursorShown).toBe(true);
    screen.commit("later");
    screen.stream("more");
    expect(terminal.text).toBe("half a line\n");
    terminal.write("May I?\n");
    release();
    expect(terminal.text).toBe("half a line\nMay I?\nlater\nmore●");
    screen.close();
    screen.close();
    expect(terminal.text).toBe("half a line\nMay I?\nlater\nmore\n");
  });

  test("shows no animation for text that does not fit", () => {
    const { screen, terminal } = live();
    const tall = Array.from({ length: 30 }, (_, index) => `line ${index}`).join("\n");
    screen.reveal(cascade(caps, "ember", tall), 500);
    expect(terminal.text).toBe(`${tall}\n`);
  });
});

describe("motion", () => {
  test("never changes the text or its width", () => {
    const text = "├─ shell  npm test 日本 ✓";
    for (let frame = 0; frame < 40; frame += 1) {
      expect(stripAnsi(shimmer(caps, "ember", frame, text))).toBe(text);
      expect(displayWidth(renderSap(caps, "frost", frame, 9))).toBe(9);
      expect(stripAnsi(glowTail(caps, "ember", text, frame))).toBe(text);
    }
  });

  test("ends on exactly the text that was given", () => {
    const text = "one\n\x1b[1mtwo and more\x1b[22m\nthree";
    expect(wipe(caps, "ember", text)(1)).toBe(text);
    expect(cascade(caps, "ember", text)(1)).toBe(text);
    expect(stripAnsi(cascade(caps, "ember", text)(0.2))).not.toContain("three");
    expect([easeOut(-1), easeOut(0), easeOut(1), easeOut(2)]).toEqual([0, 0, 1, 1]);
  });

  test("plays once, stops at a key press, and gives the cursor back", async () => {
    const draw = async (isSkipped: () => boolean, options: TermCaps = caps) => {
      const terminal = new FakeTerminal();
      let now = 0;
      let frames = 0;
      let raw = "";
      await play(wipe(options, "ember", "hello there\nfriend"), {
        write: (text) => {
          frames += 1;
          raw += text;
          terminal.write(text);
        },
        caps: options,
        durationMs: 300,
        isSkipped,
        now: () => now,
        sleep: async (ms) => void (now += ms),
      });
      return { text: terminal.text, frames, raw };
    };
    const whole = await draw(() => false);
    expect(whole.text).toBe("hello there\nfriend\n");
    expect(whole.frames).toBeGreaterThan(5);
    expect(whole.raw).toEndWith(SHOW_CURSOR);
    const skipped = await draw(() => true);
    expect(skipped).toMatchObject({ text: "hello there\nfriend\n", frames: 2 });
    const still = detectTermCaps({ stream: { isTTY: true, columns: 40, rows: 20 }, env, motion: false });
    expect(await draw(() => false, still)).toMatchObject({ raw: "hello there\nfriend\n", frames: 1 });
  });

  test("can be switched off", () => {
    const stream = { isTTY: true };
    expect(caps.motion).toBe(true);
    for (const options of [{ motion: false }, { env: { ...env, MH_NO_MOTION: "1" } }, { noColor: true }, { stream: {} }]) {
      expect(detectTermCaps({ stream, env, ...options }).motion).toBe(false);
    }
  });
});

describe("the prompt", () => {
  test("keeps its width while it breathes and cools", () => {
    const state = { modelId: "claude-opus-5-6", warmth: "likely_warm" as const };
    const still = stripAnsi(renderTrunkPrompt(state, caps));
    for (const remaining of [undefined, 1, 0.6, 0.3, 0, -1]) {
      for (const frame of [-1, 0, 9, 20]) {
        expect(stripAnsi(renderLivePrompt({ ...state, remaining }, caps, frame))).toBe(still);
      }
    }
  });

  test("changes colour as the cache runs out", () => {
    const colours = [1, 0.5, 0.2, 0].map((remaining) => renderEmber(caps, remaining, -1, "◉"));
    expect(new Set(colours).size).toBeGreaterThan(2);
    expect(renderEmber(caps, 1, 0, "◉")).not.toBe(renderEmber(caps, 1, 7, "◉"));
    expect(renderEmber(caps, 0.2, 0, "◉")).toBe(renderEmber(caps, 0.2, 7, "◉"));
  });
});

describe("live work", () => {
  const base = { phase: "waiting", since: 0, now: 5_000, tools: [], agents: [] };
  const show = (work: Partial<Parameters<Trunk["live"]>[0]>) =>
    new Trunk({ caps: richCaps(80), heat: "ember" }).live({ ...base, ...work }, 3).map(stripAnsi);

  test("moves in one place only", () => {
    const tools = [
      { name: "run_shell", target: "npm test", startedAt: 1_000 },
      { name: "grep", target: "TODO", startedAt: 3_000 },
    ];
    const [spacer, first, second] = show({ tools });
    expect(spacer).toBe("│");
    expect(first).toMatch(/^├─ shell {2}npm test +4s$/);
    expect(second).toMatch(/^├─ grep {3}TODO +[─━]{8} +2s$/);
  });

  test("names the agent instead of the tool that waits for it", () => {
    const tools = [{ name: "agent_wait", target: "ag_1", startedAt: 0 }];
    const lines = show({ tools, agents: [{ id: "ag_1", activity: "read a.ts", startedAt: 0 }] });
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/^├─ ag_1 {3}read a\.ts/);
  });

  test("grows a shoot once, and then keeps its width", () => {
    const at = (now: number, phase = "waiting"): string => show({ now, phase })[1]!;
    const length = (now: number): number => /[─━]+/.exec(at(now))![0].length;
    expect(length(300)).toBeGreaterThan(length(0));
    expect(length(60_000)).toBe(length(1_000));
    for (const line of [at(0), at(9_000), at(0, "thinking"), at(9_000, "thinking")]) {
      expect(line.search(/waiting|thinking/)).toBe(at(9_000).indexOf("waiting"));
    }
  });

  test("moves the wave evenly while the model thinks", () => {
    const caps = richCaps(80);
    expect(stripAnsi(renderWave(caps, "ember", 5, 14, 0))).toBe("─".repeat(14));
    for (let frame = 0; frame < 60; frame += 1) {
      const wave = stripAnsi(renderWave(caps, "ember", frame, 14, 1));
      expect(displayWidth(wave)).toBe(14);
      expect(wave).toMatch(/[\u2800-\u28ff]{10}/);
    }
  });

  test("shows the latest whole thought", () => {
    expect(summarizeThought("Let me coun")).toBe("");
    expect(summarizeThought("First I count. Then I ch")).toBe("First I count.");
    expect(summarizeThought("**Counting cases**\n\nThere are `9` of them. And")).toBe("Counting cases");
    expect(summarizeThought("One line\nanother one\n")).toBe("another one");
    expect(show({ phase: "thinking", thought: "Counting cases" })[1]).toEndWith("thinking  5s  Counting cases");
    const line = stripAnsi(new Trunk({ caps: richCaps(80), heat: "ember" }).thought(6_400, "Counting cases"));
    expect(line).toMatch(/^│\n├─ think {2}Counting cases +6\.4s$/);
  });
});

describe("the session tree", () => {
  const wide = richCaps(100);
  const grow = (seed: string, leaves: Leaf[], isRooted = true) =>
    growBonsai({ seed, leaves, text: ["title", "detail"], isRooted }, wide);

  test("belongs to the session and shows what happened in it", () => {
    const tree = stripAnsi(grow("a", ["turn", "discard", "fold"])(1));
    expect(tree).toBe(stripAnsi(grow("a", ["turn", "discard", "fold"])(1)));
    const shapes = ["a", "b", "c", "d"].map((seed) => stripAnsi(grow(seed, [])(1)));
    expect(new Set(shapes).size).toBeGreaterThan(1);
    expect(tree.match(/●/g)).toHaveLength(2);
    expect(tree.match(/○/g)).toHaveLength(1);
    expect(tree).toContain("title");
  });

  test("keeps its height while it grows, and stays inside its column", () => {
    for (const seed of ["one", "two", "three", "four", "five"]) {
      const reveal = grow(seed, Array<Leaf>(9).fill("turn"));
      const { length } = reveal(1).split("\n");
      for (const progress of [0, 0.2, 0.5, 0.9]) expect(reveal(progress).split("\n")).toHaveLength(length);
      const lines = stripAnsi(reveal(1)).split("\n");
      expect(lines.find((line) => line.includes("title"))!.indexOf("title")).toBe(20);
      expect(lines.at(-1)).toBe("╭───────╯");
    }
    expect(stripAnsi(grow("one", ["turn"], false)(1)).split("\n").at(-1)).toBe("────────┴────────");
  });
});
