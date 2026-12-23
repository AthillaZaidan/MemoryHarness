import { describe, expect, test } from "bun:test";
import path from "node:path";
import { AgentFeed } from "../src/cli/ui/agent-feed.js";
import { renderAgentStrip, type HelperView } from "../src/cli/ui/agent-tabs.js";
import { detectTermCaps } from "../src/cli/ui/caps.js";
import { displayWidth, stripAnsi } from "../src/cli/ui/width.js";
import { NoticeBoard } from "../src/runtime/notices.js";
import { gate, repl, type Reply, send, shown, start, useScriptedRepl, waitFor } from "./support/scripted-repl.js";

useScriptedRepl();

describe("a borrowed model", () => {
  test("works in the background while the session goes on, and answers without a request", async () => {
    const answer = gate();
    repl.scripts = { ag_1: () => answer.opened.then(() => "It is **blue**.") };
    await start();
    send("the sky matters\r");
    await waitFor("╰─ ");
    let from = repl.written.length;
    send("/borrow sim:gemini-4 which colour?\r");
    await waitFor("⇄ gemini 4 works on it in the background", from);
    await waitFor("ctrl-t to open", from);
    from = repl.written.length;
    send("meanwhile\r");
    await waitFor("╰─ ", from);
    expect(repl.seen["main"]).toHaveLength(2);
    expect(repl.seen["ag_1"]![0]).toContain("started by the user");
    expect(repl.seen["ag_1"]![0]).toContain("the sky matters");
    expect(repl.seen["ag_1"]![0]).toEndWith("which colour?");
    from = repl.written.length;
    answer.open();
    await waitFor("⇄ gemini 4 answers  ag_1", from);
    await waitFor("It is blue.", from);
    await waitFor("❯ ", from);
    await Bun.sleep(50);
    expect(repl.seen["main"]).toHaveLength(2);
    from = repl.written.length;
    send("and now\r");
    await waitFor("╰─ ", from);
    expect(repl.seen["main"]![2]).toContain("It is **blue**.");
    expect(repl.seen["main"]![2]).toContain("already seen the answer");
    expect(repl.seen["main"]![2]).toEndWith("and now");
  });

  test("can read the full conversation, but nothing else of the session", async () => {
    let conversation = "";
    repl.scripts = {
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
    expect(repl.seen["ag_1"]).toHaveLength(3);
  });

  test("does not wake or delay the model that waits for its own agents", async () => {
    const answer = gate();
    repl.scripts = {
      ag_1: () => answer.opened.then(() => "late"),
      main: (heard) => (heard === "wait" ? { name: "agent_wait", args: {} } : "went on"),
    };
    await start();
    send("/borrow sim:gemini-4 take long\r");
    await waitFor("works on it");
    send("wait\r");
    await waitFor("went on");
    expect(repl.seen["main"]![1]).toContain("No agents are running.");
    answer.open();
  });
});

describe("a running turn", () => {
  test("shows what the user types and runs read-only commands at once", async () => {
    const reply = gate();
    repl.scripts = { main: () => reply.opened.then(() => "finished") };
    await start();
    send("go\r");
    await waitFor("❯ go");
    await Bun.sleep(30);
    const from = repl.written.length;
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
    repl.scripts = {
      main: (heard) =>
        heard === "go" ? { name: "run_shell", args: { command: "echo first; sleep 20" } } : "went on",
    };
    await start();
    send("go\r");
    await waitFor("sleep 20");
    await Bun.sleep(150);
    send("\x02");
    await waitFor("went on");
    expect(repl.seen["main"]![1]).toContain("moved this command to the background as bg_1");
    expect(repl.seen["main"]![1]).toContain("first");
    const from = repl.written.length;
    send("/tasks stop all\r");
    await waitFor("bg_1 stopped after", from);
  });

  test("stops waiting for agents when the user types a message", async () => {
    const answer = gate();
    repl.scripts = {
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
    await waitFor("ctrl-t to open");
    send("never mind\r");
    await waitFor("listening");
    expect(repl.seen["main"]![1]).toContain("never mind");
    expect(repl.seen["main"]![1]).toContain("ag_1 continues in the background");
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
    let from = repl.written.length;
    send("!sleep 20 &\r");
    await waitFor("bg_2 keeps running in the background: sleep 20", from);
    from = repl.written.length;
    send("hello\r");
    await waitFor("╰─ ", from);
    expect(repl.seen["main"]![0]).toContain("keeps running in the background as bg_1");
    from = repl.written.length;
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
    const from = repl.written.length;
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
    const rows = renderAgentStrip(agents, caps, { now: 9_000, frame: 0, hint: "ctrl-t to open" });
    expect(rows).toHaveLength(3);
    expect(stripAnsi(rows[2]!)).toContain("and 2 more");
    for (const row of rows) expect(displayWidth(stripAnsi(row))).toBeLessThan(60);
    expect(renderAgentStrip([], caps, { now: 0, frame: 0, hint: "" })).toEqual([]);
    const crowded = renderAgentStrip(agents, caps, { now: 9_000, frame: 0, hint: "", queued: 5 });
    expect(crowded).toHaveLength(3);
    expect(stripAnsi(crowded[2]!)).toContain("and 2 more, 5 queued");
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
  repl.scripts["main"] = () => {
    if (isDown) throw new Error("no credit left");
    return "ok";
  };
  await start();
  send("the code word is heron\r");
  await waitFor("╰─ ");
  let from = repl.written.length;
  isDown = true;
  send("/model sim:gpt-5-6\r");
  await waitFor("gets a summary with your next message", from);
  await waitFor("gpt 5.6 yolo ❯", from);
  expect(repl.seen["main"]).toHaveLength(1);
  from = repl.written.length;
  send("are you there?\r");
  await waitFor("gpt-5-6 has not answered yet. /model sim goes back.", from);
  expect(repl.seen["main"]!.at(-1)).toContain("the code word is heron");
  await waitFor("gpt 5.6 yolo ❯", from);
  from = repl.written.length;
  isDown = false;
  send("/model sim\r");
  await waitFor("⇄ now on sonnet 5.6", from);
  expect(repl.seen["main"]).toHaveLength(3);
  expect(repl.seen["main"]!.at(-1)).toContain("are you there?");
});

test("a long thought is shown while it runs and leaves one line behind", async () => {
  repl.thoughts = { text: "**Counting the cases**\n\nThere are nine.", ms: 2_100 };
  await start();
  send("count\r");
  await waitFor(/thinking +1s {2}Counting the cases/);
  await waitFor(/├─ think {2}Counting the cases +2\.\ds/);
  await waitFor("╰─ ");
  repl.thoughts.ms = 50;
  const from = repl.written.length;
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
