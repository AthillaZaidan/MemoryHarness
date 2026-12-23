import { describe, expect, test } from "bun:test";
import { PermissionDesk, showAgentWindow, type WindowState } from "../src/cli/agent-window.js";
import { AgentFeed } from "../src/cli/ui/agent-feed.js";
import { type AgentWindowView, type Person, renderAgentWindow, toTimeline } from "../src/cli/ui/agent-window.js";
import { detectTermCaps, type TermCaps } from "../src/cli/ui/caps.js";
import { Draft } from "../src/cli/ui/draft.js";
import { fitTimeFrame, frameTime, moveTime, orderPeople, pickShown, renderTimeline, type TimeView } from "../src/cli/ui/timeline.js";
import { displayWidth, stripAnsi } from "../src/cli/ui/width.js";

const caps: TermCaps = {
  ...detectTermCaps({ stream: {}, env: {} }),
  color: false,
  unicode: true,
  motion: false,
  columns: 100,
  rows: 30,
};

const person = (id: string, extra: Partial<Person> = {}): Person => ({
  id,
  modelId: "claude-haiku-4-5",
  status: "running",
  description: `task of ${id}`,
  activity: "",
  startedAt: 10_000,
  requests: 1,
  periods: [{ startedAt: 10_000 }],
  marks: [],
  ...extra,
});

const people = (count: number): Person[] => [
  person("main", { periods: [{ startedAt: 0 }] }),
  ...Array.from({ length: count }, (_, index) => person(`ag_${index + 1}`)),
];

const NOW = 20_000;

function view(extra: Partial<AgentWindowView> = {}): AgentWindowView {
  const everyone = extra.people ?? people(2);
  return {
    people: everyone,
    selected: "main",
    transcript: Array.from({ length: 200 }, (_, index) => `line ${index}`),
    scroll: 0,
    draft: new Draft(),
    suggestions: [],
    queued: [],
    now: NOW,
    frame: 0,
    time: fitTimeFrame(everyone.map((one, index) => toTimeline(one, NOW, index === 0)), NOW),
    ...extra,
  };
}

const typed = (...keys: string[]): Draft => {
  const draft = new Draft();
  for (const key of keys) draft.press(key);
  return draft;
};

describe("a draft", () => {
  const layout = { width: 10, rows: 3, frame: 0 };

  test("edits at the cursor", () => {
    expect(typed(..."hello", "\x1b[D", "\x1b[D", "\x7f", "L").text).toBe("heLlo");
    expect(typed(..."one two", "\x17").text).toBe("one ");
    expect(typed(..."one two", "\x01", "\x0b").isEmpty).toBe(true);
    expect(typed(..."ab", "\x1b\r", ..."cd", "\x15").text).toBe("ab\n");
    expect(typed(..."a👩‍👩‍👧b", "\x7f", "\x7f").text).toBe("a");
  });

  test("never keeps control characters of a paste", () => {
    const draft = new Draft();
    draft.insert("a\x1b[31mb\x07c\r\nd");
    expect(draft.text).toBe("abc\nd");
  });

  test("wraps inside its width and keeps the cursor in sight", () => {
    const draft = typed(..."abcdefghij".repeat(6));
    const atEnd = draft.render(caps, layout);
    expect(atEnd).toHaveLength(3);
    for (const line of atEnd) expect(displayWidth(line)).toBeLessThanOrEqual(10);
    expect(atEnd.join("")).toContain("▏");
    draft.moveTo(0);
    expect(draft.render(caps, layout)[0]).toContain("\x1b[7ma\x1b[27m");
  });
});

describe("the timeline", () => {
  const draw = (all: readonly Person[], selected = "main", size: TermCaps = caps): string[] => {
    const shown = all.map((one, index) => toTimeline(one, NOW, index === 0));
    const time = fitTimeFrame(pickShown(shown, selected, 8), NOW);
    return renderTimeline({ people: shown, selected, now: NOW, frame: 0, time, maxAgents: 8 }, size).map(
      ({ text }) => stripAnsi(text),
    );
  };

  test("hangs an agent under the one that started it", () => {
    const all = [...people(2), person("ag_3", { ownerId: "ag_1", periods: [{ startedAt: 15_000 }] })];
    const rows = draw(all);
    expect(orderPeople(all.map((one, index) => toTimeline(one, NOW, index === 0)))).toEqual([
      "main",
      "ag_1",
      "ag_3",
      "ag_2",
    ]);
    const fork = rows[2]!.indexOf("╰");
    expect(fork).toBeGreaterThan(rows[1]!.indexOf("├"));
    expect(rows[1]![fork]).toBe("┬");
  });

  test("shows the end of each agent and the steps on the way", () => {
    const ended = { periods: [{ startedAt: 10_000, endedAt: 15_000 }], endedAt: 15_000 };
    const step = { kind: "step", at: 12_000, until: 12_500, color: "accent" } as const;
    const rows = draw([
      person("main"),
      person("ag_1", { status: "done", marks: [step], ...ended }),
      person("ag_2", { status: "failed", ...ended }),
      person("ag_3", { isAsking: true }),
    ]);
    expect(rows[1]).toMatch(/●.*✓/);
    expect(rows[2]).toContain("✗");
    expect(rows[3]).toContain("?");
  });

  test("shows who waits in the queue, and when a started agent waited", () => {
    const waiting = { status: "queued", periods: [{ startedAt: 12_000, isQueued: true }] } as const;
    const all = [
      ...people(1),
      person("ag_2", { periods: [{ startedAt: 10_000, endedAt: 15_000, isQueued: true }, { startedAt: 15_000 }] }),
      person("ag_3", waiting),
    ];
    const rows = draw(all);
    expect(rows[2]).toMatch(/╰[╌┼]+─+●/);
    expect(rows[2]).not.toContain("┴");
    expect(rows[3]).toMatch(/╰╌+◌ +queued$/);
    const { lines } = renderAgentWindow(view({ people: all, selected: "ag_3" }), caps);
    const shown = lines.map(stripAnsi);
    expect(shown[0]).toContain("3 agents  2 working  1 queued");
    expect(shown.at(-1)).toContain("ctrl-x stop");
    expect(shown.at(-1)).not.toContain("ctrl-b");
  });

  test("brings the line of a finished agent back to the one that started it", () => {
    const ended = (endedAt: number): Partial<Person> => ({ periods: [{ startedAt: 10_000, endedAt }], endedAt });
    const rows = draw([
      person("main", { periods: [{ startedAt: 0 }] }),
      person("ag_1", { status: "failed", ...ended(18_000) }),
      person("ag_2", { status: "done", ...ended(14_000) }),
      person("ag_3", { periods: [{ startedAt: 10_000, endedAt: 12_000 }, { startedAt: 16_000 }] }),
      person("ag_4", { status: "done", ownerId: "ag_3", periods: [{ startedAt: 16_500, endedAt: 18_000 }] }),
    ]);
    const back = rows[2]!.indexOf("╯");
    expect(rows[2]!.slice(back - 1, back)).toBe("✓");
    expect(rows[1]![back]).toBe("┼");
    expect(rows[0]![back]).toBe("┯");
    expect(rows[1]).not.toContain("╯");
    expect(rows[3]).toContain("┴╌");
    expect(rows[3]![rows[4]!.indexOf("╯")]).toBe("┬");
  });

  test("zooms to the agents in sight when there are many", () => {
    const old = Array.from({ length: 40 }, (_, index) =>
      person(`ag_${index + 1}`, {
        status: "done",
        periods: [{ startedAt: index * 30_000, endedAt: index * 30_000 + 20_000 }],
      }),
    );
    const shown = [person("main"), ...old].map((one, index) => toTimeline(one, 1_200_000, index === 0));
    const near = pickShown(shown, "ag_40", 8);
    expect(near.map(({ id }) => id)).toEqual(["main", ...old.slice(-8).map(({ id }) => id)]);
    expect(fitTimeFrame(near, 1_200_000).span).toBeLessThan(fitTimeFrame(shown, 1_200_000).span / 3);
    expect(pickShown(shown, "ag_3", 8).map(({ id }) => id)).toContain("ag_3");
  });

  test("scrolls through the agents and says how many are out of sight", () => {
    const shown = people(20).map((one, index) => toTimeline(one, NOW, index === 0));
    const time = fitTimeFrame(shown, NOW);
    const at = (top: number): string[] =>
      renderTimeline({ people: shown, selected: "main", now: NOW, frame: 0, time, maxAgents: 8, top }, caps).map(
        ({ text }) => stripAnsi(text),
      );
    expect(at(0)[1]).toContain("ag_1 ");
    expect(at(0).at(-1)).toContain("↓ 12 more");
    expect(at(5)[1]).toContain("ag_6 ");
    expect(at(5).at(-1)).toContain("↑ 5  ↓ 7 more");
    expect(at(99)[8]).toContain("ag_20");
  });

  test("moves through a long time and comes back to now", () => {
    const hour = 3_600_000;
    const all = [
      person("main", { periods: [{ startedAt: 0 }] }),
      person("ag_1", { status: "done", periods: [{ startedAt: 60_000, endedAt: 120_000 }] }),
      person("ag_2", { periods: [{ startedAt: hour - 30_000 }] }),
    ].map((one, index) => toTimeline(one, hour, index === 0));
    const draw = (view?: TimeView): string[] =>
      renderTimeline(
        {
          people: all,
          selected: "main",
          now: hour,
          frame: 0,
          time: frameTime(all, all, view, hour),
          maxAgents: 8,
        },
        caps,
      ).map(({ text }) => stripAnsi(text));
    expect(draw()[1]).toContain("‹");
    let view: TimeView | undefined;
    for (let step = 0; step < 300; step += 1) view = moveTime(all, all, view, hour, "earlier");
    expect(draw(view)[1]).toContain("›");
    for (let step = 0; step < 3; step += 1) view = moveTime(all, all, view, hour, "wider");
    const start = draw(view);
    expect(start[1]).toMatch(/╰.*✓/);
    expect(start[2]).toContain("›");
    expect(start.at(-1)).toContain("0s");
    for (let step = 0; step < 3; step += 1) view = moveTime(all, all, view, hour, "closer");
    for (let step = 0; step < 300; step += 1) view = moveTime(all, all, view, hour, "later");
    expect(view).toBeUndefined();
    const fitted = frameTime(all, all, undefined, hour).span;
    view = moveTime(all, all, view, hour, "closer");
    expect(view!.span).toBeLessThan(fitted);
    expect(moveTime(all, all, view, hour, "wider")).toBeUndefined();
    for (let step = 0; step < 30; step += 1) view = moveTime(all, all, view, hour, "wider");
    expect(draw(view)[1]).toMatch(/╰.*✓/);
  });

  test("names the task on a wide terminal only", () => {
    expect(draw(people(1), "main", { ...caps, columns: 130 })[1]).toContain("haiku 4.5  task of ag_1");
    expect(draw(people(1))[1]).not.toContain("task of");
  });
});

describe("the window", () => {
  const card = { lines: ["one", "two"], question: "May I run this? y / n ❯", isReady: true, waiting: 1 };

  test("fills any screen exactly", () => {
    for (const columns of [20, 44, 72, 100, 220]) {
      for (const rows of [8, 12, 18, 30, 70]) {
        for (const count of [0, 1, 9, 60]) {
          for (const extra of [{}, { card }, { draft: typed(..."日本語 words ".repeat(30)) }]) {
            const picture = renderAgentWindow(view({ people: people(count), ...extra }), { ...caps, columns, rows });
            expect(picture.lines).toHaveLength(rows);
            for (const line of picture.lines) expect(displayWidth(stripAnsi(line))).toBeLessThan(columns);
          }
        }
      }
    }
  });

  test("keeps the scroll inside the transcript and counts the newer lines", () => {
    const top = renderAgentWindow(view({ scroll: 9_999 }), caps);
    expect(top.lines).toContain("line 0");
    expect(top.scroll).toBe(200 - top.page);
    expect(top.lines.join("\n")).toContain(`↓ ${top.scroll} newer lines`);
    expect(renderAgentWindow(view(), caps).lines).toContain("line 199");
  });

  test("puts a permission card in place of the keys and keeps the draft", () => {
    const text = renderAgentWindow(view({ card, draft: typed(..."half") }), caps).lines.map(stripAnsi).join("\n");
    expect(text).toContain("May I run this?");
    expect(text).toContain("1 more waiting");
    expect(text).toContain("❯ half");
  });
});

describe("the feed of an agent", () => {
  test("closes a thought when a message arrives in the middle", () => {
    let now = 0;
    const feed = new AgentFeed(() => now);
    feed.record({ type: "status", phase: "thinking" });
    feed.record({ type: "thinking_delta", messageId: "m1", text: "**Reading the plan**" });
    now = 3_000;
    feed.say("hurry");
    feed.record({ type: "text", text: "done" });
    const text = stripAnsi(feed.render(caps, 0).join("\n"));
    expect(text).toMatch(/think {2}Reading the plan +3\.0s/);
    expect(feed.marks).toContainEqual({ kind: "thought", at: 0, until: 3_000, color: "ember" });
    expect(feed.marks).toContainEqual({ kind: "told", at: 3_000, until: 3_000, color: "ember" });
  });

  test("ends the calls that a stopped turn left open", () => {
    const feed = new AgentFeed(() => 0);
    feed.record({ type: "tool_call", toolCall: { id: "c1", name: "run_shell", args: { command: "sleep 9" } } });
    feed.record({ type: "turn_end", stopReason: "aborted" } as never);
    expect(stripAnsi(feed.render(caps, 0).join("\n"))).toContain("Stopped before it finished.");
  });
});

describe("the permission desk", () => {
  const ask = { lines: [], question: "?", decide: () => undefined };

  test("denies when the asker stops, and gives open cards back when it closes", async () => {
    const desk = new PermissionDesk();
    const stopped = new AbortController();
    const first = desk.ask("ag_1", ask, stopped.signal);
    const second = desk.ask("ag_2", ask);
    expect(desk.waiting).toBe(1);
    stopped.abort();
    expect(await first).toBe("deny");
    expect(desk.isAsking("ag_1")).toBe(false);
    expect(desk.isAsking("ag_2")).toBe(true);
    desk.close();
    expect(await second).toBeUndefined();
    expect(await desk.ask("ag_3", ask)).toBeUndefined();
  });
});

test("the window survives any keys, sizes, and agents that come and go", async () => {
  const size = { ...caps, motion: true };
  const state: WindowState = { selected: "main", scroll: 0, drafts: new Map() };
  const sent: string[] = [];
  let seed = 7;
  const random = (below: number): number => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return Math.floor((seed / 2 ** 31) * below);
  };
  const keys = [
    "a", "/", "@", "é", "日本", "👩‍👩‍👧", "\r", "\t", "\x7f", "\x17", "\x15", "\x1b\r", "\x18", "\x02",
    "\x1b[A", "\x1b[B", "\x1b[C", "\x1b[D", "\x1b[H", "\x1b[F", "\x1b[5~", "\x1b[6~", "\x1b[3~", "\x1b[Z",
    "\x1b[<0;5;4M", "\x1b[<64;5;4M", "\x1b[<65;5;4M", "\x1b[<65;5;5M", "\x1b[1;2A", "\x1b[1;2B", "\x1b[1;2C", "\x1b[1;2D", "\x1b[200~x\r\ny\x1b[201~", "\x1b[99z",
  ];
  let crowd = people(3);
  await showAgentWindow({
    input: {
      streamKeys: async (_signal, accept) => {
        for (let step = 0; step < 3_000; step += 1) {
          if (step % 40 === 0) Object.assign(size, { columns: 12 + random(200), rows: 6 + random(60) });
          if (step % 90 === 0) crowd = people(random(30));
          expect(accept(keys[random(keys.length)]!)).toBe(true);
          if (step % 50 === 0) expect(["\x1b[<0;", "3;", "3M"].map(accept)).toEqual([true, true, true]);
        }
        expect(accept("\x04")).toBe(false);
      },
    },
    write: () => undefined,
    caps: size,
    signal: new AbortController().signal,
    state,
    desk: new PermissionDesk(),
    listPeople: () => crowd,
    transcriptOf: (id) => [id, "text"],
    queued: () => ["waiting"],
    status: () => ({}),
    suggest: (text) =>
      text.startsWith("/")
        ? { kind: "command", fragment: text, items: [{ value: "/stats", detail: "numbers" }] } as never
        : undefined,
    send: (id, text) => void sent.push(`${id} ${text}`),
    stop: () => undefined,
    background: () => undefined,
  });
  expect(sent.length).toBeGreaterThan(20);
});
