import { describe, expect, test } from "bun:test";
import { gate, repl, send, shown, start, useScriptedRepl, waitFor } from "./support/scripted-repl.js";

const LEAVE_WINDOW = "\x1b[?1049l";
const ENTER_WINDOW = "\x1b[?1049h";

useScriptedRepl();

describe("the agent window", () => {
  test("show an agent live, send it a message, and return to the draft", async () => {
    const first = gate();
    repl.scripts = {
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
    let from = repl.written.length;
    send("\x14");
    await waitFor("esc close", from);
    expect(repl.written.slice(from)).toContain(ENTER_WINDOW);
    first.open();
    await waitFor("found the lamp", from);
    send("hello there\r");
    await waitFor("you said hello there", from);
    from = repl.written.length;
    send("\x1b");
    await waitFor(() => repl.written.slice(from).includes(LEAVE_WINDOW));
    await waitFor("❯ half a thought", from);
    await waitFor(/⇄ gemini 4 answers {2}ag_1 after \d+m?s: hello there/, from);
    send("\x15next\r");
    await waitFor("╰─ ", from);
    expect(repl.seen["main"]![0]).toContain("The user then wrote to it: hello there\nIts answer:\nyou said hello there");
  });

  test("asks for a permission inside, and only after the typing stops", async () => {
    const ready = gate();
    repl.scripts = {
      ag_1: async (heard) => {
        await ready.opened;
        return heard.includes("lamp") ? "done looking" : { name: "run_shell", args: { command: "echo lamp" } };
      },
    };
    await start({ permissionMode: "ask" }, "sonnet 5.6 ❯ ");
    send("/borrow sim:gemini-4 look around\r");
    await waitFor("works on it");
    send("\x14");
    await waitFor("esc close");
    const from = repl.written.length;
    ready.open();
    await waitFor("May I run", from);
    await waitFor("1 needs you", from);
    send("y");
    await waitFor("❯ y", from);
    expect(shown(from)).not.toContain("done looking");
    await Bun.sleep(450);
    send("y");
    await waitFor("done looking", from);
    expect(repl.written.slice(from)).not.toContain(LEAVE_WINDOW);
  });

  test("closes for a permission that is still open, and the prompt asks again", async () => {
    repl.scripts = {
      ag_1: (heard) =>
        heard.includes("lamp") ? "done looking" : { name: "run_shell", args: { command: "echo lamp" } },
    };
    await start({ permissionMode: "ask" }, "sonnet 5.6 ❯ ");
    send("\x14");
    await waitFor("esc close");
    send("/borrow sim:gemini-4 look around\r");
    await waitFor("May I run");
    const from = repl.written.length;
    send("\x14");
    await waitFor(() => repl.written.slice(from).includes(LEAVE_WINDOW));
    await waitFor("May I run", from);
    await Bun.sleep(200);
    send("y");
    await waitFor("⇄ gemini 4 answers", from);
  });

  test("talks to the main model and to an agent without leaving", async () => {
    const reply = gate();
    repl.scripts = {
      ag_1: (heard) => `agent heard ${heard.split("\n")[1] ?? ""}`,
      main: (heard) => (heard.endsWith("slow") ? reply.opened.then(() => "slow is done") : `main heard ${heard}`),
    };
    await start();
    send("\x14");
    await waitFor("Type a message to talk to this model.");
    const opened = repl.written.length;
    send("first\r");
    await waitFor("main heard first");
    send("/borrow sim:gemini-4 look around\r");
    await waitFor("message ag_1");
    let from = repl.written.length;
    send("how are you\r");
    await waitFor("agent heard how are you", from);
    send("kept for the agent");
    send("\x1b[A");
    await waitFor("message sonnet 5.6", from);
    from = repl.written.length;
    send("slow\r");
    await waitFor("add to the running turn", from);
    send("\x1b[200~two\nlines\x1b[201~\r");
    await waitFor("waits for this step", from);
    reply.open();
    await waitFor(() => (repl.seen["main"]?.at(-1) ?? "").includes("two\nlines"));
    send("/stats\r");
    await waitFor("This session", from);
    send("\x1b[B");
    await waitFor("❯ kept for the agent", from);
    expect(repl.written.slice(opened)).not.toContain(LEAVE_WINDOW);
    expect(repl.seen["main"]!.at(-1)).toContain("two\nlines");
    from = repl.written.length;
    send("\x03\x1b");
    await waitFor(() => repl.written.slice(from).includes(LEAVE_WINDOW));
    await waitFor("❯ first", from);
    await waitFor("main heard two", from);
    await waitFor("yolo ❯ ", from);
  });

  test("keep Ctrl-C to themselves and do not stop the turn behind them", async () => {
    const reply = gate();
    repl.scripts = { ag_1: () => "seen", main: () => reply.opened.then(() => "main is done") };
    await start();
    send("/borrow sim:gemini-4 look\r");
    await waitFor("⇄ gemini 4 answers");
    let from = repl.written.length;
    send("go\r");
    await waitFor("waiting", from);
    send("\x14");
    await waitFor("esc close", from);
    from = repl.written.length;
    send("\x03");
    await waitFor(() => repl.written.slice(from).includes(LEAVE_WINDOW));
    reply.open();
    await waitFor("main is done", from);
    expect(shown(from)).not.toContain("Interrupted.");
    expect(shown(from)).not.toContain("Press Ctrl-C again");
  });
});
