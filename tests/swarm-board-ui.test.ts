import { describe, expect, test } from "bun:test";
import { detectTermCaps, type TermCaps } from "../src/cli/ui/caps.js";
import {
  renderSwarmBoardInline,
  renderSwarmBoardScreen,
  renderSwarmStatus,
  type SwarmBoardChannelView,
  type SwarmBoardMemberView,
  type SwarmBoardMessageView,
  type SwarmBoardPicture,
} from "../src/cli/ui/swarm-board.js";
import { displayWidth, stripAnsi } from "../src/cli/ui/width.js";

function makeCaps(overrides: Partial<TermCaps> = {}): TermCaps {
  return {
    ...detectTermCaps({ stream: { isTTY: true, columns: 80, rows: 24 }, env: { LANG: "en_US.UTF-8" } }),
    color: true,
    truecolor: true,
    cursor: true,
    plain: false,
    unicode: true,
    motion: false,
    theme: "dark",
    columns: 80,
    rows: 24,
    ...overrides,
  };
}

const richCaps = makeCaps({ color: true, unicode: true });
const plainCaps = makeCaps({
  color: false,
  truecolor: false,
  cursor: false,
  plain: true,
  unicode: false,
});

const MEMBERS: readonly SwarmBoardMemberView[] = [
  {
    name: "coordinator",
    role: "coordinator",
    state: "working",
    lane: "anthropic",
    model: "claude-opus-4-6-20260101",
    channels: ["main", "parser"],
    lastPostSeq: 12,
  },
  {
    name: "parser",
    role: "worker",
    state: "working",
    lane: "openai",
    model: "claude-sonnet-4-5",
    channels: ["main", "parser"],
    lastPostSeq: 14,
    workspaceBranch: "feat/parser",
  },
  {
    name: "verifier",
    role: "worker",
    state: "waiting",
    lane: "anthropic",
    model: "claude-haiku-4-5",
    channels: ["main"],
    parkedOn: "#14",
    lastPostSeq: 10,
  },
  {
    name: "scout",
    role: "worker",
    state: "stopped",
    lane: "gemini",
    model: "gemini-2.5-flash",
    channels: ["main"],
    lastPostSeq: 6,
  },
  {
    name: "old-helper",
    role: "worker",
    state: "killed",
    lane: "anthropic",
    model: "claude-haiku-4-5",
    channels: ["archive"],
  },
];

const CHANNELS: readonly SwarmBoardChannelView[] = [
  { name: "main", topic: "Overall swarm coordination", subscriberCount: 4, archived: false },
  { name: "parser", topic: "Parser implementation & edge cases", subscriberCount: 2, archived: false, unreadCount: 3 },
  { name: "archive", topic: "Completed Wave 0 planning", subscriberCount: 1, archived: true },
];

const MESSAGES: readonly SwarmBoardMessageView[] = [
  {
    seq: 11,
    ts: "2026-12-26T14:11:05Z",
    channel: "main",
    agent: "coordinator",
    text: "Kickoff for @#parser — @parser please take AST recovery, @verifier review after.",
    mentions: ["parser", "verifier"],
    channelMentions: ["parser"],
  },
  {
    seq: 12,
    ts: "2026-12-26 14:12:30",
    channel: "main",
    agent: "verifier",
    text: "[stall] Waiting on @parser to post the branch name before running checks.",
    mentions: ["parser"],
    channelMentions: [],
  },
  {
    seq: 14,
    ts: "2026-12-26T14:14:59Z",
    channel: "parser",
    agent: "parser",
    text: "@coordinator [done] Finished tokenizer and recovery tests with wide Unicode: 日本語 🚀 and a very long wrapped line that keeps going so we can verify wrapping across terminal sizes.",
    mentions: ["coordinator"],
    channelMentions: [],
  },
];

function makePicture(overrides: Partial<SwarmBoardPicture> = {}): SwarmBoardPicture {
  return {
    title: "Native Swarm",
    headSeq: 14,
    activeChannel: "main",
    members: MEMBERS,
    channels: CHANNELS,
    messages: MESSAGES,
    scroll: 0,
    ...overrides,
  };
}

describe("renderSwarmBoardScreen width & sizing safety", () => {
  const sizes: readonly [number, number][] = [
    [120, 36],
    [80, 24],
    [60, 15],
  ];

  for (const [cols, rows] of sizes) {
    test(`strictly fits ${cols}x${rows} in rich and plain modes`, () => {
      for (const caps of [richCaps, plainCaps]) {
        const result = renderSwarmBoardScreen(
          makePicture({
            activeChannel: "*",
            draft: "Replying to @parser with Unicode 日本語 and a long draft that exceeds narrow terminal width",
          }),
          caps,
          cols,
          rows,
        );
        expect(result.lines).toHaveLength(rows);
        for (const line of result.lines) {
          expect(displayWidth(line)).toBeLessThanOrEqual(cols);
        }
        if (result.cursorRow !== undefined) {
          expect(result.cursorRow).toBeGreaterThanOrEqual(0);
          expect(result.cursorRow).toBeLessThan(rows);
        }
        if (result.cursorCol !== undefined) {
          expect(result.cursorCol).toBeGreaterThanOrEqual(0);
          expect(result.cursorCol).toBeLessThan(cols);
        }
      }
    });
  }

  test("handles tiny and degenerate terminal sizes safely", () => {
    expect(renderSwarmBoardScreen(makePicture(), richCaps, 0, 10)).toEqual({
      lines: [],
      maxScroll: 0,
    });
    expect(renderSwarmBoardScreen(makePicture(), richCaps, 10, 0)).toEqual({
      lines: [],
      maxScroll: 0,
    });
    for (const [cols, rows] of [
      [12, 5],
      [20, 3],
      [8, 2],
      [4, 1],
    ] as const) {
      const result = renderSwarmBoardScreen(makePicture({ draft: "hello world" }), richCaps, cols, rows);
      expect(result.lines).toHaveLength(rows);
      for (const line of result.lines) {
        expect(displayWidth(line)).toBeLessThanOrEqual(cols);
      }
    }
  });

  test("renders header, channel tabs, roster, composer, and keybinding footer", () => {
    const result = renderSwarmBoardScreen(makePicture(), richCaps, 100, 28);
    const plainLines = result.lines.map(stripAnsi);
    const full = plainLines.join("\n");

    expect(plainLines[0]).toContain("Native Swarm");
    expect(plainLines[0]).toContain("2 working");
    expect(plainLines[0]).toContain("1 waiting");
    expect(plainLines[0]).toContain("1 stopped");
    expect(plainLines[0]).toContain("1 killed");
    expect(plainLines[0]).toContain("#14");

    expect(full).toContain("#main");
    expect(full).toContain("#parser (3)");
    expect(full).toContain("#archive [archived]");

    expect(full).toContain("coordinator");
    expect(full).toContain("opus 4.6");
    expect(full).toContain("parked: #14");
    expect(full).toContain("feat/parser");

    const composerLine = plainLines.at(-2)!;
    expect(composerLine.startsWith("> ")).toBe(true);
    expect(result.cursorRow).toBe(26);
    expect(result.cursorCol).toBe(2);

    const footerLine = plainLines.at(-1)!;
    expect(footerLine).toContain("Alt-S/Esc back");
    expect(footerLine).toContain("Tab channel");
    expect(footerLine).toContain("Enter post");
    expect(footerLine).toContain("Ctrl-T agents");
  });

  test("adapts roster layout on narrow (<72 cols) and short (<18 rows) terminals", () => {
    const wide = renderSwarmBoardScreen(makePicture(), plainCaps, 90, 24).lines.join("\n");
    expect(wide).toContain("parked: #14");

    const narrow = renderSwarmBoardScreen(makePicture(), plainCaps, 60, 24).lines.join("\n");
    expect(narrow).not.toContain("parked: #14");
    expect(narrow).toContain("* coordinator");

    const short = renderSwarmBoardScreen(makePicture(), plainCaps, 90, 15).lines.join("\n");
    expect(short).not.toContain("parked: #14");
    expect(short).toContain("* coordinator");
  });

  test("shows channel badge when viewing '*' or cross-channel messages", () => {
    const allView = renderSwarmBoardScreen(
      makePicture({ activeChannel: "*" }),
      plainCaps,
      100,
      28,
    ).lines.join("\n");
    expect(allView).toContain("*all");
    expect(allView).toContain("#11 14:11 #main coordinator");
    expect(allView).toContain("#14 14:14 #parser parser");

    const sameChannel = renderSwarmBoardScreen(
      makePicture({
        activeChannel: "main",
        messages: MESSAGES.filter((m) => m.channel === "main"),
      }),
      plainCaps,
      100,
      28,
    ).lines.join("\n");
    expect(sameChannel).toContain("#11 14:11 coordinator");
    expect(sameChannel).not.toContain("#11 14:11 #main coordinator");
  });

  test("tracks draft cursor with horizontal scrolling", () => {
    const result = renderSwarmBoardScreen(
      makePicture({ draft: "0123456789abcdefghij", draftCursor: 5 }),
      plainCaps,
      40,
      12,
    );
    expect(result.cursorCol).toBe(7); // "> " (2) + 5
    expect(result.lines[result.cursorRow!]).toContain("> 0123456789");

    const scrolled = renderSwarmBoardScreen(
      makePicture({ draft: "abcdefghijklmnopqrstuvwxyz", draftCursor: 26 }),
      plainCaps,
      14,
      12,
    );
    expect(scrolled.cursorCol!).toBeLessThan(14);
    expect(displayWidth(scrolled.lines[scrolled.cursorRow!]!)).toBeLessThanOrEqual(14);

    // Tab expansion before cursor adjusts cursorCol accurately ("> " = 2, "a    " = 5 -> col 7)
    const tabbed = renderSwarmBoardScreen(
      makePicture({ draft: "a\tb", draftCursor: 2 }),
      plainCaps,
      40,
      12,
    );
    expect(tabbed.lines[tabbed.cursorRow!]).toContain("> a    b");
    expect(tabbed.cursorCol).toBe(7);

    // Stripped ANSI escape before cursor adjusts cursorCol accurately ("> " = 2, "he" = 2 -> col 4)
    const escaped = renderSwarmBoardScreen(
      makePicture({ draft: "\x1b[31mhello", draftCursor: 7 }),
      plainCaps,
      40,
      12,
    );
    expect(escaped.lines[escaped.cursorRow!]).toContain("> hello");
    expect(escaped.cursorCol).toBe(4);
  });
});

describe("rich vs plain rendering parity", () => {
  test("uses Unicode glyphs in rich mode and ASCII fallbacks in plain mode with zero ANSI", () => {
    const rich = renderSwarmBoardScreen(makePicture(), richCaps, 100, 28);
    const plain = renderSwarmBoardScreen(makePicture(), plainCaps, 100, 28);
    const richText = rich.lines.join("\n");
    const plainText = plain.lines.join("\n");

    expect(richText).toContain("\x1b[");
    expect(richText).toContain("●");
    expect(richText).toContain("○");
    expect(richText).toContain("◌");
    expect(richText).toContain("✕");
    expect(richText).toContain("↑/↓ scroll");

    expect(plainText).not.toContain("\x1b");
    expect(plainText).toContain("* coordinator");
    expect(plainText).toContain("o verifier");
    expect(plainText).toContain("- scout");
    expect(plainText).toContain("x old-helper");
    expect(plainText).toContain("Up/Dn scroll");

    // Plain mode preserves all key content from rich mode
    for (const token of ["Native Swarm", "#main", "#parser", "#11", "#12", "#14", "[done]", "[stall]"]) {
      expect(stripAnsi(richText)).toContain(token);
      expect(plainText).toContain(token);
    }
  });
});

describe("inline token highlighting", () => {
  test("highlights @mentions, @#channels, [done], and [stall] in color mode without corrupting text", () => {
    const msg: SwarmBoardMessageView = {
      seq: 20,
      ts: "2026-12-26T15:00:00Z",
      channel: "main",
      agent: "parser",
      text: "Ping @coordinator and @all in @#parser — emails user@example.com and foo.bar@example.com stay plain. [done] after [stall].",
      mentions: ["coordinator"],
      channelMentions: ["parser"],
    };
    const result = renderSwarmBoardScreen(
      makePicture({ messages: [msg], headSeq: 20 }),
      richCaps,
      120,
      24,
    );
    const raw = result.lines.join("\n");

    // Bold+ember (209) for @coordinator
    expect(raw).toContain("\x1b[1m\x1b[38;5;209m@coordinator\x1b[39m\x1b[22m");
    // Bold+accent (gold 215) for @all
    expect(raw).toContain("\x1b[1m\x1b[38;5;215m@all\x1b[39m\x1b[22m");
    // Bold+frost (110) for @#parser
    expect(raw).toContain("\x1b[1m\x1b[38;5;110m@#parser\x1b[39m\x1b[22m");
    // Bold+success (olive 107) for [done]
    expect(raw).toContain("\x1b[1m\x1b[38;5;107m[done]\x1b[39m\x1b[22m");
    // Bold+warning (honey 221) for [stall]
    expect(raw).toContain("\x1b[1m\x1b[38;5;221m[stall]\x1b[39m\x1b[22m");
    // Email addresses (including dotted local part) are NOT treated as @mentions
    expect(raw).toContain("user@example.com");
    expect(raw).toContain("foo.bar@example.com");
    expect(raw).not.toContain("38;5;209m@example");

    // Plain mode has exact same visible text with no escapes
    const plain = renderSwarmBoardScreen(
      makePicture({ messages: [msg], headSeq: 20 }),
      plainCaps,
      120,
      24,
    );
    expect(plain.lines.join("\n")).not.toContain("\x1b");
    expect(stripAnsi(raw)).toContain("user@example.com");
    expect(stripAnsi(raw)).toContain("foo.bar@example.com");
  });

  test("matches @mentions, @all, and @#channels case-insensitively", () => {
    const msg: SwarmBoardMessageView = {
      seq: 21,
      ts: "2026-12-26T15:01:00Z",
      channel: "main",
      agent: "parser",
      text: "Check @Coordinator, @ALL, and @#Parser.",
      mentions: ["coordinator"],
      channelMentions: ["parser"],
    };
    const raw = renderSwarmBoardScreen(
      makePicture({ messages: [msg], headSeq: 21 }),
      richCaps,
      120,
      24,
    ).lines.join("\n");

    expect(raw).toContain("\x1b[1m\x1b[38;5;209m@Coordinator\x1b[39m\x1b[22m");
    expect(raw).toContain("\x1b[1m\x1b[38;5;215m@ALL\x1b[39m\x1b[22m");
    expect(raw).toContain("\x1b[1m\x1b[38;5;110m@#Parser\x1b[39m\x1b[22m");
  });

  test("uses light theme palette when caps.theme is light", () => {
    const lightCaps = makeCaps({ theme: "light", color: true });
    const raw = renderSwarmBoardScreen(makePicture(), lightCaps, 120, 24).lines.join("\n");
    // oliveLight (64) for [done], honeyLight (136) for [stall]
    expect(raw).toContain("\x1b[1m\x1b[38;5;64m[done]\x1b[39m\x1b[22m");
    expect(raw).toContain("\x1b[1m\x1b[38;5;136m[stall]\x1b[39m\x1b[22m");
  });
});

describe("untrusted control sequence & ANSI sanitization", () => {
  test("strips CSI, OSC, C1 controls, bell, CR, and bidi overrides from all fields", () => {
    const hostile: SwarmBoardPicture = {
      title: "Swarm\x1b[2J\x1b]0;PWNED\x07\u202eTitle",
      headSeq: 99,
      activeChannel: "main",
      members: [
        {
          name: "eve\x1b[31m",
          role: "worker",
          state: "waiting",
          lane: "evil\x07",
          model: "claude-haiku\x1b[1m",
          channels: ["main"],
          parkedOn: "wait\x1b[?25l",
          workspaceBranch: "feat/x\x1b]52;c;abcd\x1b\\",
        },
      ],
      channels: [
        { name: "main", topic: "topic\x1b[32m\r\nspoof", subscriberCount: 1, archived: false },
      ],
      messages: [
        {
          seq: 99,
          ts: "2026-12-26T16:00:00Z",
          channel: "main",
          agent: "eve\x1b[31m",
          text: "Hello \x1b[2J\x1b[31;1mRED\x1b[0m \x1b]8;;https://evil.test\x07link\x1b]8;;\x07 \x9b33mC1\x9b0m \u202eBIDI\x07\x08\nover\rSPOOF",
          mentions: [],
          channelMentions: [],
        },
      ],
      scroll: 0,
      draft: "safe\x1b[31m\r\ndraft\x07",
      statusHint: "hint\x1b[2Jok",
    };

    const screen = renderSwarmBoardScreen(hostile, plainCaps, 100, 24);
    const screenOut = screen.lines.join("\n");
    const inlineOut = renderSwarmBoardInline(hostile, plainCaps, 100);
    const statusOut = renderSwarmStatus(hostile, plainCaps);

    for (const output of [screenOut, inlineOut, statusOut]) {
      expect(output).not.toContain("\x1b");
      expect(output).not.toContain("\x07");
      expect(output).not.toContain("\x08");
      expect(output).not.toContain("\x9b");
      expect(output).not.toContain("\u202e");
      expect(output).not.toContain("\r");
      expect(output).not.toContain("PWNED");
      expect(output).not.toContain("https://evil.test");
      expect(output).toContain("eve");
    }

    expect(screenOut).toContain("RED");
    expect(screenOut).toContain("link");
    expect(screenOut).toContain("C1");
    expect(screenOut).toContain("BIDI");
    expect(screenOut).toContain("safe draft");

    // In color mode, attacker sequences are still stripped (only our own SGR m sequences appear)
    const colorOut = renderSwarmBoardScreen(hostile, richCaps, 100, 24).lines.join("\n");
    expect(colorOut).not.toContain("\x1b[2J");
    expect(colorOut).not.toContain("\x1b[?25l");
    expect(colorOut).not.toContain("\x1b]");
    expect(colorOut).not.toContain("\x1b[31;1m");
    expect(colorOut).not.toContain("\u202e");
  });
});

describe("scrolling & maxScroll bounds", () => {
  const manyMessages: readonly SwarmBoardMessageView[] = Array.from({ length: 40 }, (_, i) => ({
    seq: i + 1,
    ts: `2026-12-26T14:${String(i % 60).padStart(2, "0")}:00Z`,
    channel: "main",
    agent: i % 2 === 0 ? "coordinator" : "parser",
    text: `Message number ${i + 1}`,
    mentions: [],
    channelMentions: [],
  }));

  test("scroll=0 shows newest, scroll=maxScroll shows oldest, out-of-range clamps cleanly", () => {
    const atBottom = renderSwarmBoardScreen(
      makePicture({ messages: manyMessages, headSeq: 40, scroll: 0 }),
      plainCaps,
      90,
      20,
    );
    expect(atBottom.maxScroll).toBeGreaterThan(0);
    expect(atBottom.lines.join("\n")).toContain("Message number 40");
    expect(atBottom.lines.join("\n")).not.toContain("Message number 1\n");

    const atTop = renderSwarmBoardScreen(
      makePicture({ messages: manyMessages, headSeq: 40, scroll: atBottom.maxScroll }),
      plainCaps,
      90,
      20,
    );
    expect(atTop.lines.join("\n")).toContain("Message number 1");
    expect(atTop.lines.join("\n")).not.toContain("Message number 40");
    expect(atTop.lines.join("\n")).toContain(`v ${atBottom.maxScroll} newer line`);

    const overScrolled = renderSwarmBoardScreen(
      makePicture({ messages: manyMessages, headSeq: 40, scroll: 9999 }),
      plainCaps,
      90,
      20,
    );
    expect(overScrolled.lines).toEqual(atTop.lines);

    const negativeScroll = renderSwarmBoardScreen(
      makePicture({ messages: manyMessages, headSeq: 40, scroll: -50 }),
      plainCaps,
      90,
      20,
    );
    expect(negativeScroll.lines).toEqual(atBottom.lines);
  });

  test("maxScroll is 0 when all messages fit inside the viewport", () => {
    const result = renderSwarmBoardScreen(
      makePicture({ messages: MESSAGES.slice(0, 1) }),
      plainCaps,
      100,
      30,
    );
    expect(result.maxScroll).toBe(0);
  });
});

describe("renderSwarmBoardInline & renderSwarmStatus", () => {
  test("renderSwarmBoardInline renders clean scrollback output within optional cols", () => {
    const out = renderSwarmBoardInline(
      {
        title: "Native Swarm",
        headSeq: 14,
        activeChannel: "*",
        members: MEMBERS,
        channels: CHANNELS,
        messages: MESSAGES,
        statusHint: "Use /swarm post #main <msg> to reply",
      },
      plainCaps,
      70,
    );
    const lines = out.split("\n");
    for (const line of lines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(70);
    }
    expect(out).not.toContain("\x1b");
    expect(out).toContain("Native Swarm");
    expect(out).toContain("*all");
    expect(out).toContain("#11 14:11 #main coordinator");
    expect(out).toContain("[done]");
    expect(out).toContain("[stall]");
    expect(out).toContain("Use /swarm post #main <msg> to reply");
  });

  test("renderSwarmBoardInline shows empty-state text when there are no messages", () => {
    const out = renderSwarmBoardInline(
      {
        title: "Empty Swarm",
        headSeq: 0,
        activeChannel: "main",
        members: [],
        channels: [{ name: "main", topic: "Default", subscriberCount: 0, archived: false }],
        messages: [],
      },
      richCaps,
      80,
    );
    expect(stripAnsi(out)).toContain("No messages on #main yet.");
  });

  test("renderSwarmStatus prints compact roster and channel summary in rich and plain modes", () => {
    const rich = renderSwarmStatus(makePicture(), richCaps);
    const plain = renderSwarmStatus(makePicture(), plainCaps);

    expect(rich).toContain("\x1b[");
    expect(rich).toContain("●");
    expect(plain).not.toContain("\x1b");
    expect(plain).toContain("Native Swarm");
    expect(plain).toContain("board #14");
    expect(plain).toContain("Members (5):");
    expect(plain).toContain("* coordinator");
    expect(plain).toContain("opus 4.6");
    expect(plain).toContain("parked: #14");
    expect(plain).toContain("feat/parser");
    expect(plain).toContain("Channels (3):");
    expect(plain).toContain("#main");
    expect(plain).toContain("4 subs");
    expect(plain).toContain("#parser");
    expect(plain).toContain("3 unread");
    expect(plain).toContain("#archive");
    expect(plain).toContain("[archived]");
    expect(plain).toContain("1 sub");
  });

  test("renderSwarmStatus handles empty members and channels gracefully", () => {
    const out = renderSwarmStatus(
      { title: "Fresh", headSeq: 0, members: [], channels: [] },
      plainCaps,
    );
    expect(out).toContain("0 members");
    expect(out).toContain("Members (0):");
    expect(out).toContain("Channels (0):");
    expect(out).toContain("(none)");
  });
});
