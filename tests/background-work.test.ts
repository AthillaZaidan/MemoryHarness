import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { CacheSimAdapter, type ScriptedResponderResult } from "../src/api-lane/adapters/cache-sim.js";
import { createWiredApiLane } from "../src/api-lane/factory.js";
import { runRepl, type CreateLaneRequest, type RunReplOptions } from "../src/cli/repl.js";
import { AgentFeed } from "../src/cli/ui/agent-feed.js";
import { renderAgentStrip, renderAgentTabs, type HelperView } from "../src/cli/ui/agent-tabs.js";
import { detectTermCaps } from "../src/cli/ui/caps.js";
import { displayWidth, stripAnsi } from "../src/cli/ui/width.js";
import type { AdapterRequest, ProviderAdapter } from "../src/core/types.js";
import { NoticeBoard } from "../src/runtime/notices.js";

type Reply = string | { name: string; args: Record<string, unknown> };
type Script = (input: string) => Reply | Promise<Reply>;

const LEAVE_TABS = "\x1b[?1049l";
const ENTER_TABS = "\x1b[?1049h";

let base: string;
let root: string;
let scripts: Record<string, Script>;
let seen: Record<string, string[]>;
let written: string;
let input: PassThrough;
let done: Promise<number>;
let thoughts: { text: string; ms: number } | undefined;
let savedTerm: string | undefined;

function gate(): { opened: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => void (open = resolve));
  return { opened, open };
}

class ThinkingAdapter extends CacheSimAdapter {
  override async send(...[request, signal, onDelta]: Parameters<ProviderAdapter["send"]>) {
    if (thoughts) {
      onDelta?.({ type: "thinking", text: thoughts.text });
      await Bun.sleep(thoughts.ms);
    }
    return super.send(request, signal);
  }
}

function createLane(request: CreateLaneRequest) {
  const id = /\.(ag_\d+)$/.exec(request.store.sessionId)?.[1] ?? "main";
  let calls = 0;
  return createWiredApiLane({
    ...request,
    projectRoot: root,
    adapter: new ThinkingAdapter({
      responder: async ({ nodes }: AdapterRequest): Promise<ScriptedResponderResult> => {
        const { text, toolResults = [] } = nodes.at(-1)!.irView;
        const heard = [text, ...toolResults.map(({ content }) => content)].filter(Boolean).join("\n");
        (seen[id] ??= []).push(heard);
        const reply = (await scripts[id]?.(heard)) ?? "ok";
        if (typeof reply === "string") return { stopReason: "end_turn", text: reply };
        calls += 1;
        return { stopReason: "tool_use", text: "", toolCalls: [{ id: `${id}_${calls}`, ...reply }] };
      },
    }),
  }).lane;
}

const shown = (from = 0): string => stripAnsi(written.slice(from));

async function waitFor(needle: string | RegExp | (() => boolean), from = 0): Promise<void> {
  const isMet =
    typeof needle === "function"
      ? needle
      : () => (typeof needle === "string" ? shown(from).includes(needle) : needle.test(shown(from)));
  while (!isMet()) await Bun.sleep(5);
}

async function start(options: Partial<RunReplOptions> = {}, prompt = "sonnet 5.6 yolo ❯ "): Promise<void> {
  input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => undefined });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 30 });
  output.on("data", (chunk) => (written += String(chunk)));
  done = runRepl(
    { projectRoot: root, homeDir: base, permissionMode: "yolo", createLane, ...options },
    { input, output } as never,
  );
  await waitFor(prompt);
}

const send = (keys: string): void => void input.write(keys);

beforeEach(() => {
  savedTerm = process.env["TERM"];
  process.env["TERM"] = "xterm-256color";
  base = mkdtempSync(path.join(tmpdir(), "mh-background-"));
  root = path.join(base, "repo");
  mkdirSync(root);
  scripts = {};
  thoughts = undefined;
  seen = {};
  written = "";
});

afterEach(async () => {
  if (done) {
    process.emit("SIGTERM", "SIGTERM");
    await done;
  }
  if (savedTerm === undefined) delete process.env["TERM"];
  else process.env["TERM"] = savedTerm;
  rmSync(base, { recursive: true, force: true });
});

describe("a borrowed model", () => {
  test("works in the background while the session goes on, and answers without a request", async () => {
    const answer = gate();
    scripts = { ag_1: () => answer.opened.then(() => "It is **blue**.") };
    await start();
    send("the sky matters\r");
    await waitFor("╰─ ");
    let from = written.length;
    send("/borrow sim:gemini-4 which colour?\r");
    await waitFor("⇄ gemini 4 works on it in the background", from);
    await waitFor("ctrl-t to watch", from);
    from = written.length;
    send("meanwhile\r");
    await waitFor("╰─ ", from);
    expect(seen["main"]).toHaveLength(2);
    expect(seen["ag_1"]![0]).toContain("started by the user");
    expect(seen["ag_1"]![0]).toContain("the sky matters");
    expect(seen["ag_1"]![0]).toEndWith("which colour?");
    from = written.length;
    answer.open();
    await waitFor("⇄ gemini 4 answers  ag_1", from);
    await waitFor("It is blue.", from);
    await waitFor("❯ ", from);
    await Bun.sleep(50);
    expect(seen["main"]).toHaveLength(2);
    from = written.length;
    send("and now\r");
    await waitFor("╰─ ", from);
    expect(seen["main"]![2]).toContain("It is **blue**.");
    expect(seen["main"]![2]).toContain("already seen the answer");
    expect(seen["main"]![2]).toEndWith("and now");
  });

  test("can read the full conversation, but nothing else of the session", async () => {
    let conversation = "";
    scripts = {
      ag_1: (heard) => {
        conversation ||= /\/\S+\/outputs\/out_\d+\.txt/.exec(heard)?.[0] ?? "";
        const read = (file: string): Reply => ({ name: "read_file", args: { path: file } });
        if (heard.startsWith("You are agent")) return read(conversation);
        if (heard.includes("the retry limit is 7")) {
          return read(path.join(path.dirname(conversation), "..", "session.jsonl"));
        }
        return heard.includes("outside the workspace") ? "read only that" : "read too much";
      },
    };
    await start();
    send("the retry limit is 7\r");
    await waitFor("╰─ ");
    send("/borrow sim:gemini-4 quote the limit\r");
    await waitFor("read only that");
    expect(seen["ag_1"]).toHaveLength(3);
  });

  test("does not wake or delay the model that waits for its own agents", async () => {
    const answer = gate();
    scripts = {
      ag_1: () => answer.opened.then(() => "late"),
      main: (heard) => (heard === "wait" ? { name: "agent_wait", args: {} } : "went on"),
    };
    await start();
    send("/borrow sim:gemini-4 take long\r");
    await waitFor("works on it");
    send("wait\r");
    await waitFor("went on");
    expect(seen["main"]![1]).toContain("No agents are running.");
    answer.open();
  });
});

describe("the tabs", () => {
  test("show an agent live, send it a message, and return to the draft", async () => {
    const first = gate();
    scripts = {
      ag_1: async (heard) => {
        if (heard.startsWith("Message from the user")) return `you said ${heard.split("\n")[1]}`;
        if (heard.includes("lamp")) return "found the lamp";
        await first.opened;
        return { name: "run_shell", args: { command: "echo lamp" } };
      },
    };
    await start();
    send("/borrow sim:gemini-4 look around\r");
    await waitFor("works on it");
    send("half a thought");
    await waitFor("half a thought");
    let from = written.length;
    send("\x14");
    await waitFor("esc back to main", from);
    expect(written.slice(from)).toContain(ENTER_TABS);
    first.open();
    await waitFor("found the lamp", from);
    send("hello there\r");
    await waitFor("you said hello there", from);
    from = written.length;
    send("\x1b");
    await waitFor(() => written.slice(from).includes(LEAVE_TABS));
    await waitFor("❯ half a thought", from);
    await waitFor("⇄ gemini 4 answers  ag_1", from);
  });

  test("step aside for a permission prompt and come back", async () => {
    const ready = gate();
    scripts = {
      ag_1: async (heard) => {
        await ready.opened;
        return heard.includes("lamp") ? "done looking" : { name: "run_shell", args: { command: "echo lamp" } };
      },
    };
    await start({ permissionMode: "ask" }, "sonnet 5.6 ❯ ");
    send("/borrow sim:gemini-4 look around\r");
    await waitFor("works on it");
    send("\x14");
    await waitFor("esc back to main");
    let from = written.length;
    ready.open();
    await waitFor("May I run", from);
    expect(written.slice(from)).toContain(LEAVE_TABS);
    from = written.length;
    await Bun.sleep(200);
    send("y");
    await waitFor(() => written.slice(from).includes(ENTER_TABS));
    await waitFor("done looking", from);
  });

  test("keep Ctrl-C to themselves and do not stop the turn behind them", async () => {
    const reply = gate();
    scripts = { ag_1: () => "seen", main: () => reply.opened.then(() => "main is done") };
    await start();
    send("/borrow sim:gemini-4 look\r");
    await waitFor("⇄ gemini 4 answers");
    let from = written.length;
    send("go\r");
    await waitFor("waiting", from);
    send("\x14");
    await waitFor("esc back to main", from);
    from = written.length;
    send("\x03");
    await waitFor(() => written.slice(from).includes(LEAVE_TABS));
    reply.open();
    await waitFor("main is done", from);
    expect(shown(from)).not.toContain("Interrupted.");
    expect(shown(from)).not.toContain("Press Ctrl-C again");
  });
});

describe("a running turn", () => {
  test("shows what the user types and runs read-only commands at once", async () => {
    const reply = gate();
    scripts = { main: () => reply.opened.then(() => "finished") };
    await start();
    send("go\r");
    await waitFor("❯ go");
    await Bun.sleep(30);
    const from = written.length;
    send("/stats\r");
    await waitFor("◉ This session", from);
    send("next idea");
    await waitFor("❯ next idea▏", from);
    expect(shown(from)).not.toContain("finished");
    reply.open();
    await waitFor("finished", from);
    await waitFor("yolo ❯ next idea", from);
  });

  test("moves a shell command to the background with Ctrl-B", async () => {
    scripts = {
      main: (heard) =>
        heard === "go" ? { name: "run_shell", args: { command: "echo first; sleep 20" } } : "went on",
    };
    await start();
    send("go\r");
    await waitFor("sleep 20");
    await Bun.sleep(150);
    send("\x02");
    await waitFor("went on");
    expect(seen["main"]![1]).toContain("moved this command to the background as bg_1");
    expect(seen["main"]![1]).toContain("first");
    const from = written.length;
    send("/tasks stop all\r");
    await waitFor("bg_1 stopped after", from);
  });

  test("stops waiting for agents when the user types a message", async () => {
    const answer = gate();
    scripts = {
      ag_1: () => answer.opened.then(() => "late report"),
      main: (heard) => {
        if (heard === "go") {
          return { name: "agent", args: { description: "look", prompt: "Look.", background: false } };
        }
        return heard.includes("late report") ? "got the report" : "listening";
      },
    };
    await start();
    send("go\r");
    await waitFor("ctrl-t to watch");
    send("never mind\r");
    await waitFor("listening");
    expect(seen["main"]![1]).toContain("never mind");
    expect(seen["main"]![1]).toContain("ag_1 continues in the background");
    answer.open();
    await waitFor("got the report");
  });
});

describe("a command that the user types", () => {
  test("keeps running in the background after Ctrl-B or with a trailing &", async () => {
    await start();
    send("!echo one; sleep 20\r");
    await waitFor(() => /\none/.test(shown()));
    send("\x02");
    await waitFor("bg_1 keeps running in the background");
    let from = written.length;
    send("!sleep 20 &\r");
    await waitFor("bg_2 keeps running in the background: sleep 20", from);
    from = written.length;
    send("hello\r");
    await waitFor("╰─ ", from);
    expect(seen["main"]![0]).toContain("keeps running in the background as bg_1");
    from = written.length;
    send("/tasks stop all\r");
    await waitFor("bg_2 stopped after", from);
  });

  test("/bench leaves the prompt free and shows its report later", async () => {
    const report = gate();
    await start({
      runEval: async () => {
        await report.opened;
        throw new Error("no report today");
      },
    });
    send("/bench\r");
    await waitFor("Running the offline suite in the background");
    const from = written.length;
    send("hello\r");
    await waitFor("╰─ ", from);
    report.open();
    await waitFor("no report today", from);
  });
});

describe("drawing the helpers", () => {
  const caps = { ...detectTermCaps({ stream: {}, env: {} }), color: false, unicode: true, columns: 60, rows: 20 };
  const helper = (id: string, extra: Partial<HelperView> = {}): HelperView => ({
    id,
    modelId: "claude-haiku-4-5",
    status: "running",
    description: "look around the whole house and report every lamp",
    activity: "",
    startedAt: 0,
    requests: 1,
    ...extra,
  });

  test("the strip takes at most three rows and fits the terminal", () => {
    const agents = ["ag_1", "ag_2", "ag_3", "ag_4"].map((id) => helper(id));
    const rows = renderAgentStrip(agents, caps, { now: 9_000, frame: 0, hint: "ctrl-t to watch" });
    expect(rows).toHaveLength(3);
    expect(stripAnsi(rows[2]!)).toContain("and 2 more");
    for (const row of rows) expect(displayWidth(stripAnsi(row))).toBeLessThan(60);
    expect(renderAgentStrip([], caps, { now: 0, frame: 0, hint: "" })).toEqual([]);
  });

  test("the tabs fill the screen exactly and keep the selected tab visible", () => {
    const agents = Array.from({ length: 9 }, (_, index) => helper(`ag_${index + 1}`));
    const transcript = Array.from({ length: 50 }, (_, index) => `line ${index}`);
    const view = { agents, selected: "ag_9", transcript, scroll: 5, draft: "", now: 1_000, frame: 0 };
    const lines = renderAgentTabs(view, caps);
    expect(lines).toHaveLength(20);
    expect(lines[0]).toContain("ag_9");
    expect(lines.join("\n")).toContain("line 44");
    expect(lines.join("\n")).not.toContain("line 45");
    expect(lines.join("\n")).toContain("5 newer lines");
    for (const line of lines) expect(displayWidth(stripAnsi(line))).toBeLessThan(60);
  });

  test("a feed keeps the order of calls and joins streamed text", () => {
    const feed = new AgentFeed(() => 0);
    const toolCall = { id: "c1", name: "run_shell", args: { command: "ls" } };
    feed.record({ type: "text_delta", messageId: "m1", text: "I will " });
    feed.record({ type: "text_delta", messageId: "m1", text: "look." });
    feed.record({ type: "text", messageId: "m1", text: "I will look." });
    feed.record({ type: "tool_call", toolCall });
    const during = stripAnsi(feed.render(caps, 0).join("\n"));
    expect(during.match(/I will look\./g)).toHaveLength(1);
    expect(during).toContain("shell");
    feed.record({ type: "tool_result", toolResult: { toolUseId: "c1", content: "lamp", isError: false } });
    feed.say("thanks");
    const after = stripAnsi(feed.render(caps, 0).join("\n"));
    expect(after.indexOf("lamp")).toBeGreaterThan(after.indexOf("I will look."));
    expect(after.indexOf("❯ thanks")).toBeGreaterThan(after.indexOf("lamp"));
  });

  test("a hurry reaches only the listeners that are still there", () => {
    const board = new NoticeBoard();
    const reasons: string[] = [];
    const stop = board.onHurry((reason) => reasons.push(reason));
    board.hurry("message");
    stop();
    board.hurry("background");
    expect(reasons).toEqual(["message"]);
    expect(board.isEmpty).toBe(true);
  });
});

test("/model changes the model at once, and the next message brings the conversation", async () => {
  let isDown = false;
  scripts["main"] = () => {
    if (isDown) throw new Error("no credit left");
    return "ok";
  };
  await start();
  send("the code word is heron\r");
  await waitFor("╰─ ");
  let from = written.length;
  isDown = true;
  send("/model sim:gpt-5-6\r");
  await waitFor("gets a summary with your next message", from);
  await waitFor("gpt 5.6 yolo ❯", from);
  expect(seen["main"]).toHaveLength(1);
  from = written.length;
  send("are you there?\r");
  await waitFor("gpt-5-6 has not answered yet. /model sim goes back.", from);
  expect(seen["main"]!.at(-1)).toContain("the code word is heron");
  await waitFor("gpt 5.6 yolo ❯", from);
  from = written.length;
  isDown = false;
  send("/model sim\r");
  await waitFor("⇄ now on sonnet 5.6", from);
  expect(seen["main"]).toHaveLength(3);
  expect(seen["main"]!.at(-1)).toContain("are you there?");
});

test("a long thought is shown while it runs and leaves one line behind", async () => {
  thoughts = { text: "**Counting the cases**\n\nThere are nine.", ms: 2_100 };
  await start();
  send("count\r");
  await waitFor(/thinking +1s {2}Counting the cases/);
  await waitFor(/├─ think {2}Counting the cases +2\.\ds/);
  await waitFor("╰─ ");
  thoughts.ms = 50;
  const from = written.length;
  send("again\r");
  await waitFor("╰─ ", from);
  expect(shown(from)).not.toContain("├─ think ");
}, 10_000);

test("/model says nothing about a hand-over before the first message", async () => {
  await start();
  send("/model sim:gpt-5-6\r");
  await waitFor("ready for your first message");
  expect(shown()).not.toContain("hands over");
});
