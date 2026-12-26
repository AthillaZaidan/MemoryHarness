import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_SWARM_CHANNEL,
  SWARM_BOARD_FILENAME,
  SWARM_CHANNELS_FILENAME,
  SwarmBoard,
  SwarmBoardCorruptError,
  matchesMemberMention,
  parseBoardMentions,
  type SwarmBoardMessage,
} from "../src/runtime/swarm-board.js";

const tempDirs: string[] = [];

function makeSessionDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "mh-swarm-board-"));
  tempDirs.push(dir);
  return dir;
}

function makeClock(startMs = Date.parse("2026-12-26T10:00:00.000Z")) {
  let now = startMs;
  return {
    now: () => {
      const value = now;
      now += 1_000;
      return value;
    },
  };
}

function fileMode(filePath: string): number {
  return statSync(filePath).mode & 0o777;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("parseBoardMentions", () => {
  test("extracts normalized member, group, @all, and @#channel mentions", () => {
    const parsed = parseBoardMentions(
      "Hey @Worker-1, @worker_2, @ALL, please sync with @#Parser-UI and @#backend.",
    );
    expect(parsed.mentions).toEqual(["worker-1", "worker_2", "all"]);
    expect(parsed.channelMentions).toEqual(["parser-ui", "backend"]);
  });

  test("ignores emails and word-prefixed @ symbols", () => {
    const parsed = parseBoardMentions(
      "Contact user@example.com or first.last@sub.domain.org or 1@2 or foo@#bar, not (@alice)!",
    );
    expect(parsed.mentions).toEqual(["alice"]);
    expect(parsed.channelMentions).toEqual([]);
  });

  test("handles punctuation boundaries, start of string, newlines, and deduplication", () => {
    const parsed = parseBoardMentions("@Alice\n@alice; \"@Bob\", [@bob]: (@#ops) @#OPS");
    expect(parsed.mentions).toEqual(["alice", "bob"]);
    expect(parsed.channelMentions).toEqual(["ops"]);
  });

  test("does not truncate overlong names into bogus mentions", () => {
    const overlong = "a".repeat(25);
    const exactMax = "b".repeat(24);
    const parsed = parseBoardMentions(`@${overlong} @${exactMax} @#${overlong} @#${exactMax}`);
    expect(parsed.mentions).toEqual([exactMax]);
    expect(parsed.channelMentions).toEqual([exactMax]);
  });

  test("matches @#main so post() can reject it clearly", () => {
    const parsed = parseBoardMentions("Ping @#main please");
    expect(parsed.mentions).toEqual([]);
    expect(parsed.channelMentions).toEqual(["main"]);
  });
});

describe("matchesMemberMention", () => {
  test("matches exact member, @all, and groupPrefix case-insensitively", () => {
    expect(matchesMemberMention(["worker-1"], "Worker-1")).toBe(true);
    expect(matchesMemberMention(["all"], "parser")).toBe(true);
    expect(matchesMemberMention(["worker"], "worker-2", "worker")).toBe(true);
    expect(matchesMemberMention(["WORKER"], "worker-3", "Worker")).toBe(true);
    expect(matchesMemberMention(["parser"], "worker-1", "worker")).toBe(false);
    expect(matchesMemberMention([], "worker-1", "worker")).toBe(false);
  });
});

describe("SwarmBoard persistence and permissions", () => {
  test("creates board and channels files with 0600 permissions and persists across reload", () => {
    const sessionDir = makeSessionDir();
    const clock = makeClock();
    const board = new SwarmBoard({ sessionDir, clock });

    expect(fileMode(board.boardPath)).toBe(0o600);
    expect(fileMode(board.channelsPath)).toBe(0o600);
    expect(board.headSeq()).toBe(0);

    board.createChannel({ name: "parser", topic: "AST parsing", createdBy: "coordinator" });
    board.subscribe("parser", "worker-1");
    const m1 = board.post({ agent: "coordinator", text: "Kickoff @worker-1" });
    const m2 = board.post({ agent: "worker-1", channel: "parser", text: "Starting @#parser" });

    expect(m1.seq).toBe(1);
    expect(m2.seq).toBe(2);
    expect(fileMode(board.boardPath)).toBe(0o600);
    expect(fileMode(board.channelsPath)).toBe(0o600);

    // Reload from disk and verify channels + messages survived.
    const reloaded = new SwarmBoard({ sessionDir, clock });
    expect(reloaded.headSeq()).toBe(2);
    expect(reloaded.getChannel("parser")?.subscribers).toEqual(["worker-1"]);
    expect(reloaded.read({ isPrivileged: true })).toEqual([m1, m2]);

    const m3 = reloaded.post({ agent: "worker-1", text: "Continuing" });
    expect(m3.seq).toBe(3);
  });

  test("tightens overly permissive existing file modes back to 0600 on reload", () => {
    const sessionDir = makeSessionDir();
    const board = new SwarmBoard({ sessionDir });
    board.post({ agent: "coordinator", text: "hello" });
    chmodSync(board.boardPath, 0o644);
    chmodSync(board.channelsPath, 0o644);

    new SwarmBoard({ sessionDir });
    expect(fileMode(path.join(sessionDir, SWARM_BOARD_FILENAME))).toBe(0o600);
    expect(fileMode(path.join(sessionDir, SWARM_CHANNELS_FILENAME))).toBe(0o600);
  });

  test("recovers from torn final line without trailing newline on reload", () => {
    const sessionDir = makeSessionDir();
    const board = new SwarmBoard({ sessionDir, clock: makeClock() });
    const m1 = board.post({ agent: "coordinator", text: "first" });
    const m2 = board.post({ agent: "worker-1", text: "second" });

    // Simulate a crash mid-write on line 3.
    const partial = '{"seq":3,"ts":"2026-12-26T10:00:05.000Z","agent":"worker-2","text":"cut';
    writeFileSync(board.boardPath, readFileSync(board.boardPath, "utf8") + partial, "utf8");

    const notices: string[] = [];
    const reloaded = new SwarmBoard({ sessionDir, clock: makeClock(), onNotice: (n) => notices.push(n) });
    expect(reloaded.headSeq()).toBe(2);
    expect(reloaded.read()).toEqual([m1, m2]);
    expect(notices.length).toBe(1);
    expect(reloaded.recoveryNotices).toHaveLength(1);
    expect(readFileSync(board.boardPath, "utf8").endsWith("\n")).toBe(true);

    // Subsequent post reuses seq 3 cleanly.
    const m3 = reloaded.post({ agent: "worker-2", text: "recovered" });
    expect(m3.seq).toBe(3);
  });

  test("recovers when the only line in the board file is torn", () => {
    const sessionDir = makeSessionDir();
    writeFileSync(path.join(sessionDir, SWARM_BOARD_FILENAME), '{"seq":1,"partial', "utf8");

    const reloaded = new SwarmBoard({ sessionDir });
    expect(reloaded.headSeq()).toBe(0);
    expect(reloaded.recoveryNotices).toHaveLength(1);
    expect(reloaded.post({ agent: "coordinator", text: "fresh start" }).seq).toBe(1);
  });

  test("throws SwarmBoardCorruptError for terminated invalid JSON or non-monotonic seq", () => {
    const sessionDir1 = makeSessionDir();
    writeFileSync(path.join(sessionDir1, SWARM_BOARD_FILENAME), "{bad json}\n", "utf8");
    expect(() => new SwarmBoard({ sessionDir: sessionDir1 })).toThrow(SwarmBoardCorruptError);

    const sessionDir2 = makeSessionDir();
    const lines = [
      JSON.stringify({ seq: 2, ts: "t", channel: "main", agent: "a", text: "x", mentions: [], channelMentions: [] }),
      JSON.stringify({ seq: 2, ts: "t", channel: "main", agent: "a", text: "y", mentions: [], channelMentions: [] }),
    ].join("\n") + "\n";
    writeFileSync(path.join(sessionDir2, SWARM_BOARD_FILENAME), lines, "utf8");
    expect(() => new SwarmBoard({ sessionDir: sessionDir2 })).toThrow(SwarmBoardCorruptError);
  });
});

describe("SwarmBoard channels", () => {
  test("main channel exists by default and cannot be archived or unsubscribed", () => {
    const board = new SwarmBoard({ sessionDir: makeSessionDir() });
    const main = board.getChannel(DEFAULT_SWARM_CHANNEL);
    expect(main).toBeDefined();
    expect(main?.archived).toBe(false);

    expect(() => board.archiveChannel("main")).toThrow();
    expect(() => board.unsubscribe("main", "worker-1")).toThrow();
  });

  test("validates channel names and rejects reserved names and duplicates", () => {
    const board = new SwarmBoard({ sessionDir: makeSessionDir() });
    expect(() => board.createChannel({ name: "*", topic: "", createdBy: "coord" })).toThrow();
    expect(() => board.createChannel({ name: "all", topic: "", createdBy: "coord" })).toThrow();
    expect(() => board.createChannel({ name: "Upper", topic: "", createdBy: "coord" })).toThrow();
    expect(() => board.createChannel({ name: "-bad", topic: "", createdBy: "coord" })).toThrow();
    expect(() => board.createChannel({ name: "a".repeat(25), topic: "", createdBy: "coord" })).toThrow();
    expect(() => board.createChannel({ name: "main", topic: "", createdBy: "coord" })).toThrow();

    const ch = board.createChannel({ name: "build_1-ops", topic: "CI", createdBy: "coordinator" });
    expect(ch.name).toBe("build_1-ops");
    expect(ch.subscribers).toEqual([]);
    expect(ch.archived).toBe(false);
    expect(() => board.createChannel({ name: "build_1-ops", topic: "", createdBy: "coord" })).toThrow();
  });

  test("supports subscribe, unsubscribe, archive, and rejects posts to archived or unknown channels", () => {
    const board = new SwarmBoard({ sessionDir: makeSessionDir() });
    board.createChannel({ name: "ui", topic: "Terminal UI", createdBy: "coordinator" });
    board.subscribe("ui", "Board-UI");
    board.subscribe("ui", "board-ui"); // idempotent
    expect(board.getChannel("ui")?.subscribers).toEqual(["board-ui"]);

    board.post({ agent: "board-ui", channel: "ui", text: "frame ready" });
    board.unsubscribe("ui", "board-ui");
    expect(board.getChannel("ui")?.subscribers).toEqual([]);

    const archived = board.archiveChannel("ui");
    expect(archived.archived).toBe(true);
    expect(() => board.post({ agent: "board-ui", channel: "ui", text: "late post" })).toThrow(/archived/i);
    expect(() => board.post({ agent: "board-ui", channel: "missing", text: "nope" })).toThrow(/unknown/i);

    // Archived channels remain readable.
    expect(board.read({ channel: "ui" })).toHaveLength(1);
    expect(board.listChannels().map((c) => c.name)).toEqual(["main", "ui"]);
  });

  test("rejects @#main mention when posting", () => {
    const board = new SwarmBoard({ sessionDir: makeSessionDir() });
    expect(() => board.post({ agent: "coordinator", text: "Attention @#main" })).toThrow(/@all/);
    expect(board.headSeq()).toBe(0);
  });

  test("returns defensive copies from channel and message APIs", () => {
    const board = new SwarmBoard({ sessionDir: makeSessionDir() });
    board.createChannel({ name: "ops", topic: "Ops", createdBy: "coord" });
    const ch = board.subscribe("ops", "alice");
    ch.subscribers.push("mallory");
    expect(board.getChannel("ops")?.subscribers).toEqual(["alice"]);

    const msg = board.post({ agent: "coord", text: "hi @alice" });
    msg.mentions.push("mallory");
    expect(board.read()[0]?.mentions).toEqual(["alice"]);
  });
});

describe("SwarmBoard reading and visibility", () => {
  test("reads with since, limit, seqs, wildcard, and privileged modes", () => {
    const board = new SwarmBoard({ sessionDir: makeSessionDir(), clock: makeClock() });
    board.createChannel({ name: "ch1", topic: "", createdBy: "coord" });
    board.createChannel({ name: "ch2", topic: "", createdBy: "coord" });

    const m1 = board.post({ agent: "coord", text: "m1" });
    const m2 = board.post({ agent: "coord", channel: "ch1", text: "m2" });
    const m3 = board.post({ agent: "coord", channel: "ch2", text: "m3 @alice" });
    const m4 = board.post({ agent: "coord", text: "m4" });
    const m5 = board.post({ agent: "coord", channel: "ch1", text: "m5 @#ch2" });
    const m6 = board.post({ agent: "coord", text: "m6" });

    // Default read without member shows only main, most recent oldest-first.
    expect(board.read({ limit: 2 })).toEqual([m4, m6]);
    expect(board.read({ since: 1, limit: 1 })).toEqual([m4]);

    // Wildcard and privileged read across all channels.
    expect(board.read({ channel: "*" })).toEqual([m1, m2, m3, m4, m5, m6]);
    expect(board.read({ isPrivileged: true, since: 2, limit: 2 })).toEqual([m3, m4]);
    expect(board.read({ isPrivileged: true, channel: "ch1" })).toEqual([m2, m5]);

    // seqs returns exact matching messages in ascending seq order, ignoring since/limit.
    expect(board.read({ isPrivileged: true, seqs: [6, 2, 99], since: 5, limit: 1 })).toEqual([m2, m6]);

    // Visibility respected for seqs when unprivileged.
    expect(board.read({ member: "bob", seqs: [1, 2, 3] })).toEqual([m1]);

    // Cross-channel @member mention is visible to alice even without ch2 subscription.
    expect(board.read({ member: "alice", subscribedChannels: [] })).toEqual([m1, m3, m4, m6]);

    // Cross-channel @#channel mention is visible when subscribed to that channel.
    expect(board.read({ member: "carol", subscribedChannels: ["ch2"] })).toEqual([m1, m3, m4, m5, m6]);

    // Derives subscriptions from SwarmBoard metadata when subscribedChannels is omitted.
    board.subscribe("ch1", "dave");
    expect(board.read({ member: "dave" })).toEqual([m1, m2, m4, m5, m6]);
  });

  test("default read limit is 20", () => {
    const board = new SwarmBoard({ sessionDir: makeSessionDir() });
    for (let i = 1; i <= 25; i += 1) {
      board.post({ agent: "coord", text: `msg ${i}` });
    }
    const recent = board.read();
    expect(recent).toHaveLength(20);
    expect(recent[0]?.seq).toBe(6);
    expect(recent.at(-1)?.seq).toBe(25);
  });
});

describe("SwarmBoard onPost and waitForMessage", () => {
  test("notifies onPost listeners immediately and supports unsubscribe", () => {
    const board = new SwarmBoard({ sessionDir: makeSessionDir() });
    const received: SwarmBoardMessage[] = [];
    const unsubscribe = board.onPost((msg) => received.push(msg));

    const m1 = board.post({ agent: "coord", text: "one" });
    unsubscribe();
    board.post({ agent: "coord", text: "two" });

    expect(received).toEqual([m1]);
  });

  test("resolves immediately when a matching message already exists after since", async () => {
    const board = new SwarmBoard({ sessionDir: makeSessionDir() });
    board.createChannel({ name: "secret", topic: "", createdBy: "coord" });
    board.post({ agent: "coord", text: "old @alice" });
    const m2 = board.post({ agent: "coord", text: "general chat" });
    const m3 = board.post({ agent: "coord", channel: "secret", text: "ping @alice" });

    const msgs = await board.waitForMessage({ member: "alice", since: 1 });
    expect(msgs).toEqual([m2, m3]);
  });

  test("ignores self-posts when deciding wakeup", async () => {
    const board = new SwarmBoard({ sessionDir: makeSessionDir() });
    let resolved = false;
    const wait = board
      .waitForMessage({ member: "alice", since: 0, mentionsOnly: false })
      .then((msgs) => {
        resolved = true;
        return msgs;
      });

    board.post({ agent: "alice", text: "@alice @all hello self" });
    await Promise.resolve();
    expect(resolved).toBe(false);

    const peerMsg = board.post({ agent: "bob", text: "hello alice" });
    const msgs = await wait;
    expect(msgs.at(-1)).toEqual(peerMsg);
  });

  test("wakes asynchronously on direct mention, group prefix, @all, and @#subscribed channel across channels", async () => {
    const board = new SwarmBoard({ sessionDir: makeSessionDir() });
    board.createChannel({ name: "alpha", topic: "", createdBy: "coord" });
    board.createChannel({ name: "beta", topic: "", createdBy: "coord" });
    board.subscribe("beta", "worker-1");

    const wGroup = board.waitForMessage({
      member: "worker-1",
      groupPrefix: "worker",
      since: 0,
    });

    // Unmentioned post in unrelated channel must not wake.
    board.post({ agent: "coord", channel: "alpha", text: "background noise" });
    // Group mention in unrelated channel wakes worker-1.
    const mGroup = board.post({ agent: "coord", channel: "alpha", text: "status @worker" });
    expect(await wGroup).toEqual([mGroup]);

    const wChan = board.waitForMessage({
      member: "worker-1",
      since: board.headSeq(),
      subscribedChannels: ["beta"],
    });
    const mChan = board.post({ agent: "coord", channel: "alpha", text: "check @#beta" });
    expect(await wChan).toEqual([mChan]);

    const wAll = board.waitForMessage({ member: "worker-2", since: board.headSeq() });
    const mAll = board.post({ agent: "coord", channel: "alpha", text: "heads up @all" });
    expect(await wAll).toEqual([mAll]);
  });

  test("mentionsOnly: false wakes on main/subscribed/privileged posts only", async () => {
    const board = new SwarmBoard({ sessionDir: makeSessionDir() });
    board.createChannel({ name: "private", topic: "", createdBy: "coord" });
    board.createChannel({ name: "team", topic: "", createdBy: "coord" });
    board.subscribe("team", "alice");

    let aliceWoke = false;
    const wAlice = board
      .waitForMessage({ member: "alice", since: 0, mentionsOnly: false })
      .then((msgs) => {
        aliceWoke = true;
        return msgs;
      });
    const wMonitor = board.waitForMessage({
      member: "monitor",
      since: 0,
      mentionsOnly: false,
      isPrivileged: true,
    });

    const mPrivate = board.post({ agent: "coord", channel: "private", text: "quiet" });
    expect(await wMonitor).toEqual([mPrivate]);
    await Promise.resolve();
    expect(aliceWoke).toBe(false);

    const mTeam = board.post({ agent: "coord", channel: "team", text: "team update" });
    expect(await wAlice).toEqual([mTeam]);
  });

  test("cleans up waiter and AbortSignal listener on abort", async () => {
    const board = new SwarmBoard({ sessionDir: makeSessionDir() });
    const controller = new AbortController();
    let removeCalls = 0;
    const origRemove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => {
      removeCalls += 1;
      return origRemove(...args);
    }) as typeof controller.signal.removeEventListener;

    const abortedWait = board.waitForMessage({
      member: "alice",
      since: 0,
      signal: controller.signal,
    });
    const activeWait = board.waitForMessage({ member: "bob", since: 0 });

    controller.abort();
    expect(await abortedWait).toEqual([]);
    expect(removeCalls).toBe(1);

    // Pre-aborted signal resolves immediately without throwing.
    expect(await board.waitForMessage({ member: "carol", since: 0, signal: controller.signal })).toEqual([]);

    // Active waiter still wakes normally.
    const msg = board.post({ agent: "coord", text: "ping @bob" });
    expect(await activeWait).toEqual([msg]);
  });
});
