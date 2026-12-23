import { describe, expect, test } from "bun:test";
import { inflateSync } from "node:zlib";
import { detectTermCaps, type TermCaps } from "../src/cli/ui/caps.js";
import { growLogo } from "../src/cli/ui/logo.js";
import { encodeCells } from "../src/cli/ui/cells.js";
import { Scene } from "../src/cli/ui/scene.js";
import { CLOSING, drawSplash, OPENING, playSplash } from "../src/cli/ui/splash.js";
import { stripAnsi } from "../src/cli/ui/width.js";

const env = { LANG: "en_US.UTF-8", TERM: "xterm-256color", COLORTERM: "truecolor" };
const ENTER = "\x1b[?1049h";
const LEAVE = "\x1b[?1049l\x1b[?25h";

const ghostty = { ...env, TERM: "xterm-ghostty" };

function capsOf(columns = 80, rows = 24, options: { motion?: boolean; env?: NodeJS.ProcessEnv } = {}): TermCaps {
  return detectTermCaps({ stream: { isTTY: true, columns, rows }, env, ...options });
}

function read(cells: ReturnType<typeof drawSplash>): string {
  return cells.map((row) => row.map(({ glyph }) => glyph).join("")).join("\n");
}

async function show(caps: TermCaps, isSkipped: (now: number) => boolean = () => false, film = OPENING) {
  let now = 0;
  let raw = "";
  const isShown = await playSplash(film, {
    write: (text) => void (raw += text),
    caps,
    isSkipped: () => isSkipped(now),
    now: () => now,
    sleep: async (ms) => void (now += ms),
  });
  return { isShown, raw, now };
}

describe("the opening and closing animations", () => {
  test("fills the screen at every size and moment", () => {
    for (const [columns, rows] of [[44, 16], [80, 24], [231, 61], [60, 90]] as const) {
      for (const progress of [0, 0.1, 0.35, 0.6, 0.8, 0.95, 1]) {
        for (const film of [OPENING, CLOSING]) {
          const cells = drawSplash(capsOf(columns, rows), progress, film);
          expect(cells).toHaveLength(rows);
          expect(cells.every((row) => row.length === columns)).toBe(true);
        }
      }
    }
  });

  test("writes the name once the sun is up, and ends on an empty screen", () => {
    const name = [..."memoryharness"].join(" ");
    expect(read(drawSplash(capsOf(), 0.4))).not.toContain("m e");
    expect(read(drawSplash(capsOf(), 0.8))).toContain(name);
    const last = drawSplash(capsOf(), 1).flat();
    expect(last.every(({ glyph, back }) => glyph === " " && back === undefined)).toBe(true);
  });

  test("stays bright enough for terminal shaders that replace dark pixels", () => {
    const steps = [0, 95, 135, 175, 215, 255];
    const sumOf = (index: number): number =>
      index >= 232
        ? (8 + (index - 232) * 10) * 3
        : steps[Math.floor((index - 16) / 36)]! + steps[Math.floor((index - 16) / 6) % 6]! + steps[(index - 16) % 6]!;
    for (const progress of [0, 0.3, 0.5, 0.65, 0.8]) {
      const cells = drawSplash(capsOf(), progress);
      const exact = cells.flat().flatMap(({ front, back }) => [front, back].filter((paint) => paint !== undefined));
      expect(Math.min(...exact.map(([red, green, blue]) => red + green + blue))).toBeGreaterThanOrEqual(136);
      const indexed = [...encodeCells(cells, undefined, false).text.matchAll(/[34]8;5;(\d+)/g)].map((found) => Number(found[1]));
      expect(Math.min(...indexed.map(sumOf))).toBeGreaterThanOrEqual(136);
    }
  });

  test("sets the sun, says goodbye, and closes to an empty screen", () => {
    const farewell = "s e e   y o u   s o o n";
    expect(read(drawSplash(capsOf(), 0.1, CLOSING))).not.toContain("s e e");
    expect(read(drawSplash(capsOf(), 0.6, CLOSING))).toContain(farewell);
    expect(read(drawSplash(capsOf(), 0.9, CLOSING))).not.toContain("s e e");
    const last = drawSplash(capsOf(), 1, CLOSING).flat();
    expect(last.every(({ glyph, back }) => glyph === " " && back === undefined)).toBe(true);
  });

  test("draws the same scene in real pixels, with nothing half transparent", () => {
    const scene = new Scene({ columns: 80, rows: 24, width: 640, height: 384 }, "dark");
    for (const film of [OPENING, CLOSING]) {
      for (const progress of [0.02, 0.1, 0.4, 0.6, 0.9, 0.95]) {
        for (const pixel of scene.render(film.momentAt(progress))) {
          const alpha = pixel >>> 24;
          if (alpha !== 0 && alpha !== 255) throw new Error(`alpha ${alpha}`);
          const sum = (pixel & 255) + ((pixel >>> 8) & 255) + ((pixel >>> 16) & 255);
          if (sum < 136) throw new Error(`${sum} is too dark at ${progress}`);
        }
      }
    }
  });

  test("sends images only to terminals that show them, and removes them", async () => {
    const images = await show(capsOf(80, 24, { env: ghostty }), (now) => now > 100);
    const [, control, first] = /\x1b_G([^;]*);([^\x1b]*)\x1b\\/.exec(images.raw)!;
    expect(control).toMatch(/^a=T,f=32,o=z,s=1280,v=768,c=80,r=24,i=\d+,p=1,z=-1,C=1,q=2,m=[01]$/);
    expect(first!.length).toBeLessThanOrEqual(4_096);
    const frame = images.raw.slice(0, images.raw.indexOf("\x1b[?2026l"));
    const payload = [...frame.matchAll(/\x1b_G[^;]*;([^\x1b]*)\x1b\\/g)].map((found) => found[1]).join("");
    expect(inflateSync(Buffer.from(payload, "base64"))).toHaveLength(1280 * 768 * 4);
    const shown = new Set([...images.raw.matchAll(/a=T[^;]*,i=(\d+)/g)].map((found) => found[1]));
    const ending = images.raw.slice(images.raw.lastIndexOf("\x1b[?2026l"));
    expect(shown.size).toBe(2);
    for (const id of shown) expect(ending).toContain(`a=d,d=I,i=${id}`);
    expect(images.raw).toEndWith(LEAVE);
    for (const extra of [{ TMUX: "1" }, { SSH_TTY: "/dev/ttys1" }, { ZELLIJ: "0" }, { COLORTERM: "" }]) {
      expect(capsOf(80, 24, { env: { ...ghostty, ...extra } }).pixels).toBe(false);
    }
    expect((await show(capsOf(), (now) => now > 100)).raw).not.toContain("\x1b_G");
  });

  test("sends only the cells that changed", () => {
    const cells = drawSplash(capsOf(), 0.8);
    const first = encodeCells(cells, undefined, true);
    expect(first.text).toContain("48;2;");
    expect(encodeCells(cells, first.painted, true).text).toBe("");
    expect(encodeCells(cells, undefined, false).text).toMatch(/48;5;\d+m/);
    expect(encodeCells(cells, undefined, false).text).not.toContain("48;2;");
  });

  test("gives the terminal back at the end, after a key, a resize or an error", async () => {
    const whole = await show(capsOf());
    expect(whole.isShown).toBe(true);
    expect(whole.now).toBeGreaterThanOrEqual(OPENING.durationMs);
    expect(whole.raw).toStartWith(ENTER);
    expect(whole.raw).toEndWith(LEAVE);

    const skipped = await show(capsOf(), (now) => now > 300);
    expect(skipped.now).toBeLessThan(400);
    expect(skipped.raw).toEndWith(LEAVE);

    const stream = { isTTY: true, columns: 80, rows: 24 };
    const resized = await show(detectTermCaps({ stream, env }), (now) => {
      if (now > 300) stream.columns = 100;
      return false;
    });
    expect(resized.now).toBeLessThan(400);
    expect(resized.raw).toEndWith(LEAVE);

    let raw = "";
    const failing = playSplash(OPENING, {
      write: (text) => void (raw += text),
      caps: capsOf(),
      isSkipped: () => false,
      sleep: () => Promise.reject(new Error("stopped")),
    });
    await expect(failing).rejects.toThrow("stopped");
    expect(raw).toEndWith(LEAVE);
  });

  test("stays away without motion, on a small screen, or after a key", async () => {
    const nothing = { isShown: false, raw: "" };
    expect(await show(capsOf(80, 24, { motion: false }))).toMatchObject(nothing);
    expect(await show(capsOf(40, 24))).toMatchObject(nothing);
    expect(await show(capsOf(80, 12))).toMatchObject(nothing);
    expect(await show(capsOf(), () => true)).toMatchObject(nothing);
  });
});

test("the logo keeps its height while it grows, and its stem starts the trunk", () => {
  const reveal = growLogo(["MemoryHarness", "detail"], capsOf());
  const lines = stripAnsi(reveal(1)).split("\n");
  expect(lines).toHaveLength(5);
  expect(lines.every((line) => line.startsWith("██"))).toBe(true);
  expect(lines[1]!.indexOf("MemoryHarness")).toBe(14);
  for (const progress of [0, 0.3, 0.7]) expect(reveal(progress).split("\n")).toHaveLength(5);
});
