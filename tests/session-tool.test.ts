import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { PermissionRequest } from "../src/core/types.js";
import { createSessionTool, type PlannedChange } from "../src/runtime/session-tool.js";
import { repl, type Reply, scriptedRoot, send, shown, start, useScriptedRepl, waitFor } from "./support/scripted-repl.js";

const call = (action: string, more: Record<string, unknown> = {}): Reply => ({
  name: "session",
  args: { action, ...more },
});

const PROMPT = /yolo ❯ $/;

async function say(text: string): Promise<string> {
  const from = repl.written.length;
  const heard = repl.seen["main"]?.length ?? 0;
  send(`${text}\r`);
  await waitFor(() => (repl.seen["main"]?.length ?? 0) > heard);
  await waitFor(PROMPT, from);
  await Bun.sleep(60);
  return shown(from);
}

describe("session tool", () => {
  const setup = (decision: "allow" | "deny" = "allow") => {
    const planned: PlannedChange[] = [];
    const asked: PermissionRequest[] = [];
    const tool = createSessionTool({
      control: { report: (name) => `report of ${name}`, check: () => undefined, plan: (change) => void planned.push(change) },
      permissions: { check: async (request) => (asked.push(request), decision) },
    });
    return { planned, asked, run: (args: Record<string, unknown>) => tool.execute(args, { toolCallId: "1" }) };
  };

  test("answers a report at once and plans a change for the end of the turn", async () => {
    const { planned, asked, run } = setup();
    expect(await run({ action: "stats" })).toEqual({ rawText: "report of stats", isError: false });
    expect(planned).toEqual([]);
    const { rawText } = await run({ action: "model", argument: " opus ", continue: true });
    expect(rawText).toContain("as soon as your turn ends");
    expect(planned).toEqual([{ name: "model", argument: "opus", continues: true }]);
    expect(await run({ action: "effort", argument: " low " })).toMatchObject({ isError: false });
    expect(planned[1]).toEqual({ name: "effort", argument: "low", continues: false });
    expect(asked.map(({ access }) => access)).toEqual(["read", "read", "read"]);
  });

  test("asks for permission before a change to files, and respects a refusal", async () => {
    const { planned, asked, run } = setup("deny");
    expect(await run({ action: "undo" })).toMatchObject({ isError: true });
    expect(asked[0]).toMatchObject({ access: "write", target: "undo", subjects: ["undo"] });
    expect(planned).toEqual([]);
  });

  test("offers nothing that would widen access", async () => {
    const { planned, run } = setup();
    for (const action of ["login", "yolo", "trust", "exit"]) {
      await expect(run({ action })).rejects.toThrow("action must be one of");
    }
    await expect(run({ action: "model", argument: "opus\n/permissions mode yolo" })).rejects.toThrow("one line");
    expect(planned).toEqual([]);
  });
});

describe("features by plain words", () => {
  useScriptedRepl();

  test("finds an earlier session by its words and opens it", async () => {
    repl.scripts["main"] = (heard) => {
      if (heard.startsWith("find")) return { name: "session", args: { action: "sessions", argument: "parser bug" } };
      return heard.includes("No earlier session") ? "none yet" : "fixed the parser bug";
    };
    await start();
    let from = repl.written.length;
    send("find it\r");
    await waitFor("none yet", from);
    expect(repl.seen["main"]!.at(-1)).toContain("No earlier session mentions parser bug");
    send("fix the parser\r");
    await waitFor("fixed the parser bug", from);
    await waitFor(PROMPT, from);
    from = repl.written.length;
    send("/clear\r");
    await waitFor(PROMPT, from);
    from = repl.written.length;
    send("/sessions parser bug\r");
    await waitFor("Sessions that mention parser bug", from);
    await Bun.sleep(50);
    send("\r");
    await waitFor("fixed the parser bug", from);
  });

  test("a report reaches the model and not the screen", async () => {
    repl.scripts["main"] = (heard) => (heard.startsWith("how much") ? call("stats") : "Almost nothing so far.");
    await start();
    const screen = await say("how much was it");
    expect(repl.seen["main"]![1]).toContain("KV-cache hit rate");
    expect(screen).toContain("Almost nothing so far.");
    expect(screen).not.toContain("KV-cache hit rate");
  });

  test("undo takes back the earlier turn and the request itself, and redo by words brings it back", async () => {
    const file = path.join(scriptedRoot(), "a.txt");
    repl.scripts["main"] = (heard) => {
      if (heard === "write it") return { name: "edit_file", args: { path: "a.txt", oldString: "", newString: "one" } };
      if (heard === "take that back") return call("undo");
      if (heard.endsWith("no, keep it")) return call("redo");
      return "done";
    };
    await start();
    await say("write it");
    expect(existsSync(file)).toBe(true);
    let from = repl.written.length;
    await say("take that back");
    await waitFor("Undid: write it", from);
    expect(shown(from)).toContain("❯ /undo");
    expect(existsSync(file)).toBe(false);
    from = repl.written.length;
    await say("no, keep it");
    await waitFor("Redid: write it", from);
    expect(repl.seen["main"]!.at(-2)).toContain("earlier request undone, with its files. The session tool can redo it.\nwrite it");
    expect(readFileSync(file, "utf8")).toContain("one");
    await waitFor(PROMPT);
  });

  test("the rest of the message runs after the change, in the user's own words", async () => {
    repl.scripts["main"] = (heard) =>
      heard === "undo that and use tabs" ? call("undo", { continue: true }) : "done";
    await start();
    await say("format it");
    const from = repl.written.length;
    send("undo that and use tabs\r");
    await waitFor("Continuing with the rest of your message.", from);
    await waitFor(() => repl.seen["main"]!.length === 4);
    expect(repl.seen["main"]![3]).toContain("/undo already ran");
    expect(repl.seen["main"]![3]).toContain("undone, with their files:\nformat it\n");
    expect(repl.seen["main"]![3]).toEndWith("undo that and use tabs");
  });

  test("undoes several turns, and an interrupted turn plans nothing", async () => {
    repl.scripts["main"] = async (heard) => {
      if (heard === "drop the last two") return call("undo", { argument: "2" });
      if (heard.endsWith("drop one more")) return call("undo");
      if (heard.startsWith("Planned") && repl.seen["main"]!.at(-2)!.endsWith("drop one more")) {
        await Bun.sleep(300);
      }
      return "done";
    };
    await start();
    for (const text of ["one", "two", "three"]) await say(text);
    let from = repl.written.length;
    await say("drop the last two");
    await waitFor("Undid: three", from);
    await waitFor("Undid: two", from);
    expect(shown(from)).not.toContain("Undid: one");
    from = repl.written.length;
    send("drop one more\r");
    await waitFor(() => repl.seen["main"]!.at(-1)!.startsWith("Planned") && repl.seen["main"]!.at(-2)!.endsWith("drop one more"));
    send("\x03");
    await waitFor("Interrupted.", from);
    await waitFor(PROMPT, from);
    await Bun.sleep(100);
    expect(shown(from)).not.toContain("Undid");
  });

  test("an impossible change is told to the model and does not run", async () => {
    repl.scripts["main"] = (heard) => {
      if (heard === "go to gpt") return call("model", { argument: "gpt" });
      if (heard === "save it") return call("export", { argument: "../outside.md" });
      if (heard === "open the old one") return call("resume", { argument: "s_nope" });
      return "cannot";
    };
    await start({ agentLanes: ["claude-cli"] });
    for (const [text, reason] of [
      ["go to gpt", "not set up"],
      ["save it", "outside the workspace"],
      ["open the old one", "No session s_nope"],
    ] as const) {
      const screen = await say(text);
      expect(repl.seen["main"]!.at(-1)).toContain(reason);
      expect(screen).not.toMatch(/❯ \/(?:model|export|resume)/);
    }
  });

  test("switches the model, and a new session starts with the rest of the message", async () => {
    repl.scripts["main"] = (heard) => {
      if (heard === "use gemini") return call("model", { argument: "gemini" });
      if (/finished\. The user.*start fresh and look at auth$/s.test(heard)) return call("clear", { continue: true });
      return "ok";
    };
    await start({ agentLanes: ["claude-cli", "agy-cli"] });
    let from = repl.written.length;
    await say("use gemini");
    await waitFor(/now on gemini/, from);
    from = repl.written.length;
    send("start fresh and look at auth\r");
    await waitFor("Continuing with the rest of your message.", from);
    await waitFor(() => repl.seen["main"]?.at(-1)?.includes("/clear already ran") ?? false);
    expect(repl.seen["main"]!.at(-1)).toEndWith("start fresh and look at auth");
  });
});
