import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CacheSimAdapter, type ScriptedResponderResult } from "../src/api-lane/adapters/cache-sim.js";
import { createWiredApiLane } from "../src/api-lane/factory.js";
import { listReadyLanes } from "../src/cli/agent-host.js";
import { describeToolCall } from "../src/cli/ui/cards.js";
import { ReplSession, type CreateLaneRequest, type ReplSessionOptions } from "../src/cli/repl.js";
import { listSessions } from "../src/cli/sessions.js";
import type { AdapterRequest, LaneEvent } from "../src/core/types.js";
import { LimitBook } from "../src/core/limits.js";
import { loadAgentDefinitions } from "../src/customize/agents.js";
import { loadCustomizations } from "../src/customize/index.js";

type Reply = string | { name: string; args: Record<string, unknown> }[];
type Script = (input: string, request: AdapterRequest) => Reply | Promise<Reply>;

let base: string;
let root: string;
let session: ReplSession;
let output: string;
let scripts: Record<string, Script>;
let lanes: CreateLaneRequest[];
let seen: Record<string, string[]>;
let asked: string[];

function agentOf({ store }: CreateLaneRequest): string {
  return /\.(ag_\d+)$/.exec(store.sessionId)?.[1] ?? "main";
}

function lastInput({ nodes }: AdapterRequest): string {
  const { text, toolResults = [] } = nodes.at(-1)!.irView;
  return [text, ...toolResults.map(({ content }) => content)].filter(Boolean).join("\n");
}

async function open(options: Partial<ReplSessionOptions> = {}): Promise<void> {
  output = "";
  session = await ReplSession.open({
    projectRoot: root,
    baseDir: path.join(base, "state"),
    sessionId: "s",
    permissionMode: "yolo",
    agentLanes: ["claude-cli", "agy-cli"],
    customizations: loadCustomizations({ workspace: root, homeDir: base }),
    io: {
      write: (text) => void (output += text),
      ask: async (question) => {
        asked.push(question);
        return "y";
      },
    },
    createLane: (request) => {
      lanes.push(request);
      const id = agentOf(request);
      return createWiredApiLane({
        ...request,
        projectRoot: root,
        adapter: new CacheSimAdapter({
          responder: async (sent): Promise<ScriptedResponderResult> => {
            const input = lastInput(sent);
            (seen[id] ??= []).push(input);
            const reply = (await scripts[id]?.(input, sent)) ?? "ok";
            if (typeof reply === "string") return { stopReason: "end_turn", text: reply };
            const toolCalls = reply.map((call, index) => ({
              ...call,
              id: `${sent.requestId}_${index}`,
            }));
            return { stopReason: "tool_use", text: "", toolCalls };
          },
        }),
      }).lane;
    },
    ...options,
  });
}

const call = (name: string, args: Record<string, unknown>): Reply => [{ name, args }];
const agentCall = (args: Record<string, unknown> = {}): Reply =>
  call("agent", { description: "look around", prompt: "Look around.", ...args });

function steps(...replies: Reply[]): Script {
  return () => replies.shift() ?? "nothing left to do";
}

async function run(prompt: string): Promise<{ text: string; events: LaneEvent[] }> {
  const events: LaneEvent[] = [];
  const { text } = await session.runOnce(prompt, (event) => events.push(event));
  return { text, events };
}

function gate(): { opened: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => void (open = resolve));
  return { opened, open };
}

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "mh-agents-"));
  root = path.join(base, "repo");
  mkdirSync(root);
  scripts = {};
  lanes = [];
  seen = {};
  asked = [];
});

afterEach(async () => {
  await session.close();
  rmSync(base, { recursive: true, force: true });
});

describe("agents", () => {
  test("runs in the background with its own context and reports back", async () => {
    scripts = {
      main: steps(agentCall(), "Waiting.", "It found a door."),
      ag_1: async () => {
        await Bun.sleep(30);
        return "There is a door.";
      },
    };
    await open();
    expect((await run("Explore the house")).text).toBe("It found a door.");
    expect(seen["ag_1"]![0]).toContain("You are agent ag_1, started by the main agent");
    expect(seen["ag_1"]![0]).toEndWith("Look around.");
    expect(seen["ag_1"]!.join()).not.toContain("Explore the house");
    expect(seen["main"]![1]).toContain("Started ag_1");
    expect(seen["main"]![2]).toContain("the user did not type this");
    expect(seen["main"]![2]).toContain("There is a door.");
    expect(session.store.getRecords().filter(({ kind }) => kind.startsWith("agent_"))).toMatchObject([
      { kind: "agent_start", agentId: "ag_1", ownerId: "main", sessionId: "s.ag_1" },
      { kind: "agent_finish", agentId: "ag_1", status: "done", report: "There is a door." },
    ]);
  });

  test("a report that is about to arrive is waited for", async () => {
    scripts = { ag_1: () => "There is a door." };
    await open();
    const { store, agents } = session;
    const append = store.append.bind(store);
    let hasReport: Promise<boolean> | undefined;
    store.append = ((record: Parameters<typeof append>[0]) => {
      const appended = append(record);
      if (record.kind === "agent_finish") {
        hasReport = Promise.resolve()
          .then(() => agents.waitForUpdate())
          .then(() => !session["runtime"].notices.isEmpty);
      }
      return appended;
    }) as typeof store.append;
    await agents.start({ id: "main", depth: 0 }, { description: "look", prompt: "Look." });
    while (!hasReport) await Bun.sleep(1);
    expect(await hasReport).toBe(true);
  });

  test("returns the report as the tool result in the foreground", async () => {
    scripts = {
      main: steps(agentCall({ background: false }), "Done."),
      ag_1: steps(call("glob", { pattern: "**/*" }), "Nothing here."),
    };
    await open();
    await run("Go");
    expect(seen["main"]![1]).toContain("ag_1 (general on sim:claude-sonnet-5-6) done after");
    expect(seen["main"]![1]).toContain("Nothing here.");
    expect(seen["main"]).toHaveLength(2);
  });

  test("runs several agents at the same time", async () => {
    const first = gate();
    const second = gate();
    scripts = {
      main: steps(
        [
          { name: "agent", args: { description: "a", prompt: "a", background: false } },
          { name: "agent", args: { description: "b", prompt: "b", background: false } },
        ],
        "Both done.",
      ),
      ag_1: async () => {
        first.open();
        await second.opened;
        return "A";
      },
      ag_2: async () => {
        second.open();
        await first.opened;
        return "B";
      },
    };
    await open();
    expect((await run("Go")).text).toBe("Both done.");
  });

  test("runs on another provider and model", async () => {
    scripts = {
      main: steps(
        agentCall({ lane: "agy-cli:gemini-4-neon-low", background: false }),
        agentCall({ lane: "nonsense", background: false }),
        "ok",
      ),
    };
    await open();
    await run("Go");
    expect(lanes.at(-1)).toMatchObject({ kind: "agy-cli", modelId: "gemini-4-neon-low" });
    expect(seen["main"]![2]).toContain('Unknown lane or model "nonsense"');
  });

  test("a finished agent answers a follow-up with its context", async () => {
    scripts = {
      main: steps(
        agentCall({ background: false }),
        call("agent_send", { id: "ag_1", message: "Which color?", wait: true }),
        "Red.",
      ),
      ag_1: (input, { nodes }) =>
        input.includes("Which color?") ? `Red, after ${nodes.length} nodes` : "A door.",
    };
    await open();
    await run("Go");
    expect(seen["ag_1"]![1]).toContain("Message from the main agent:\nWhich color?");
    expect(seen["main"]![2]).toMatch(/Red, after [3-9] nodes/);
  });

  test("agents exchange messages while they run", async () => {
    const ready = gate();
    scripts = {
      main: steps(
        [
          { name: "agent", args: { description: "ask", prompt: "ask" } },
          { name: "agent", args: { description: "answer", prompt: "answer" } },
        ],
        "Waiting.",
        "Finished.",
        "Finished.",
      ),
      ag_1: async (input) => {
        if (input.includes("PORT=1")) return "The port is 1.";
        ready.open();
        await Bun.sleep(5);
        return call("glob", { pattern: "*" });
      },
      ag_2: async (input) => {
        if (input.includes("Sent to ag_1")) return "Told ag_1.";
        await ready.opened;
        return call("agent_send", { id: "ag_1", message: "PORT=1" });
      },
    };
    await open();
    await run("Go");
    const reports = session.agents.list().map(({ report }) => report);
    expect(reports).toEqual(["The port is 1.", "Told ag_1."]);
  });

  test("a message to main reaches it before the agent finishes", async () => {
    const heard = gate();
    scripts = {
      main: async (input) => {
        if (input === "Go") return agentCall();
        if (input.includes("found a trap")) {
          heard.open();
          return "Noted.";
        }
        return "Waiting.";
      },
      ag_1: async (input) => {
        if (!input.includes("Sent to main")) {
          return call("agent_send", { id: "main", message: "found a trap" });
        }
        await heard.opened;
        return "Done.";
      },
    };
    await open();
    await run("Go");
    expect(seen["main"]!.some((input) => input.includes("Message from ag_1 (look around)"))).toBe(true);
  });

  test("refuses a wait that could never end", async () => {
    scripts = {
      main: steps(agentCall({ background: false }), "ok"),
      ag_1: (input) => {
        if (input.includes("is already waiting for you")) return "Refused.";
        return input.startsWith("You are")
          ? agentCall({ description: "nested", background: false })
          : "Nested said it.";
      },
      ag_2: (input) =>
        input.includes("already waiting")
          ? "Could not wait."
          : call("agent_send", { id: "ag_1", message: "hi", wait: true }),
    };
    await open();
    await run("Go");
    expect(session.agents.find("ag_2")!.report).toBe("Could not wait.");
  });

  test("limits the depth and gives leaves no agent tool", async () => {
    let leafTools: string[] = [];
    scripts = {
      main: steps(agentCall({ background: false }), "ok"),
      ag_1: steps(agentCall({ background: false }), "ok"),
      ag_2: (_input, { tools }) => {
        leafTools = tools.map(({ name }) => name);
        return "leaf";
      },
    };
    await open();
    await run("Go");
    expect(leafTools).toContain("agent_send");
    expect(leafTools).not.toContain("agent");
    expect(leafTools).not.toContain("question");
  });

  test("an explore agent cannot change anything", async () => {
    let tools: string[] = [];
    scripts = {
      main: steps(agentCall({ agent: "explore", background: false }), "ok"),
      ag_1: (input, request) => {
        tools = request.tools.map(({ name }) => name);
        return input.startsWith("You are")
          ? call("edit_file", { path: "x.txt", oldString: "", newString: "x" })
          : "Read only.";
      },
    };
    await open();
    await run("Go");
    expect(tools).toContain("grep");
    expect(tools).not.toContain("edit_file");
    expect(tools).not.toContain("run_shell");
    expect(seen["ag_1"]![1]).toContain("not available to this agent");
    expect(existsSync(path.join(root, "x.txt"))).toBe(false);
  });

  test("reads definitions from the project", async () => {
    const directory = path.join(root, ".claude/agents");
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      path.join(directory, "critic.md"),
      "---\nname: critic\ndescription: Finds faults\ntools: Read, Bash(git log:*)\nmodel: sonnet\n---\nBe harsh.\n",
    );
    const { items } = loadAgentDefinitions({ workspace: root, homeDir: base });
    expect(items.at(-1)).toMatchObject({
      tools: ["read_file", "run_shell"],
      limits: [
        { tool: "run_shell", pattern: "*", action: "deny" },
        { tool: "run_shell", pattern: "git log *", action: "allow" },
      ],
    });
    expect(items.at(-1)!.lane).toBeUndefined();
    let request: AdapterRequest | undefined;
    scripts = {
      main: steps(agentCall({ agent: "critic", background: false }), "ok"),
      ag_1: (input, sent) => {
        request = sent;
        return input.startsWith("You are")
          ? [
              { name: "run_shell", args: { command: "git log --version && touch made" } },
              { name: "run_shell", args: { command: "git log --help | true" } },
            ]
          : "Bad.";
      },
    };
    await open();
    await run("Go");
    expect(existsSync(path.join(root, "made"))).toBe(false);
    expect(request!.systemPrompt).toContain("Be harsh.");
    expect(request!.tools.map(({ name }) => name)).toEqual([
      "read_file",
      "run_shell",
      "branch",
      "fold",
      "discard",
      "unfold",
      "shell_output",
      "shell_stop",
      "execute",
      "agent_send",
    ]);
  });

  test("names the agent when it asks for permission", async () => {
    scripts = {
      main: steps(agentCall({ background: false }), "ok"),
      ag_1: steps(call("run_shell", { command: "touch made" }), "Made it."),
    };
    await open({ permissionMode: "ask" });
    await run("Go");
    expect(output).toContain("agent: ag_1 (look around)");
    expect(asked).toHaveLength(1);
    expect(existsSync(path.join(root, "made"))).toBe(true);
  });

  test("an interrupt stops a foreground agent", async () => {
    const started = gate();
    scripts = {
      main: steps(agentCall({ background: false }), "ok"),
      ag_1: async () => {
        started.open();
        return call("run_shell", { command: "sleep 30" });
      },
    };
    await open();
    const turn = run("Go");
    await started.opened;
    await Bun.sleep(50);
    session.interrupt();
    await turn;
    expect(session.agents.find("ag_1")).toMatchObject({ status: "stopped" });
  });

  test("undo waits for agents and covers their edits without git", async () => {
    const release = gate();
    const file = path.join(root, "a.txt");
    writeFileSync(file, "red\n");
    scripts = {
      main: steps(agentCall({ background: false }), "ok", agentCall(), "Waiting."),
      ag_1: steps(
        call("read_file", { path: "a.txt" }),
        call("edit_file", { path: "a.txt", oldString: "red", newString: "blue" }),
        "Edited.",
      ),
      ag_2: async () => {
        await release.opened;
        return "ok";
      },
    };
    await open();
    await session.handleLine("Change it");
    expect(readFileSync(file, "utf8")).toBe("blue\n");
    await session.handleLine("/undo");
    expect(readFileSync(file, "utf8")).toBe("red\n");
    await session.handleLine("Again");
    output = "";
    await session.handleLine("/undo");
    expect(output).toContain("Agents are still changing the workspace");
    await session.handleLine("/tasks");
    expect(output).toContain("ag_2 (general on sim:claude-sonnet-5-6) running for");
    release.open();
    await session.handleLine("/tasks stop all");
    expect(session.agents.hasUnfinished).toBe(false);
  });

  describe("queue", () => {
    const many = (count: number, args: Record<string, unknown> = {}): Reply =>
      Array.from({ length: count }, (_, index) => ({
        name: "agent",
        args: { description: `task ${index + 1}`, prompt: `Do task ${index + 1}.`, ...args },
      }));
    const statuses = (): string[] => session.agents.list().map(({ status }) => status);
    const until = async (isTrue: () => boolean): Promise<void> => {
      for (let tries = 0; tries < 400 && !isTrue(); tries += 1) await Bun.sleep(5);
      expect(isTrue()).toBe(true);
    };
    const everyAgent = (script: (id: string) => Script): Record<string, Script> =>
      Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`ag_${index + 1}`, script(`ag_${index + 1}`)]));

    test("starts the ninth agent when one of eight finishes", async () => {
      let working = 0;
      let most = 0;
      scripts = {
        main: steps(many(20), "Waiting."),
        ...everyAgent((id) => async () => {
          working += 1;
          most = Math.max(most, working);
          await Bun.sleep(10);
          working -= 1;
          return `report of ${id}`;
        }),
      };
      await open();
      await run("Go");
      expect(statuses()).toEqual(Array.from({ length: 20 }, () => "done"));
      expect(most).toBe(8);
      const started = seen["main"]![1]!;
      expect(started).toContain("Started ag_8 (general on sim:claude-sonnet-5-6) in the background.");
      expect(started).toContain("Queued ag_9 (general on sim:claude-sonnet-5-6), 0 ahead of it: 8 agents work at a time.");
      expect(started).toContain("Queued ag_12 (general on sim:claude-sonnet-5-6), 3 ahead of it");
      expect(seen["ag_20"]![0]).toEndWith("Do task 20.");
      expect(seen["main"]!.join("\n")).toContain("report of ag_20");
    });

    test("agents that wait for their own agents do not block the queue", async () => {
      scripts = {
        main: steps(many(12, { background: false }), "Done."),
        ...everyAgent(() => (input) => {
          if (input.includes("started by the main agent")) return agentCall({ background: false });
          return input.startsWith("You are") ? "leaf" : "parent";
        }),
      };
      await open();
      expect((await run("Go")).text).toBe("Done.");
      expect(session.agents.list()).toHaveLength(24);
      expect(new Set(statuses())).toEqual(new Set(["done"]));
    });

    test("an agent that ended its turn lets the agents it started run", async () => {
      scripts = {
        main: steps(many(8, { background: false }), "Done."),
        ...everyAgent(() => (input) => {
          if (input.includes("started by the main agent")) return agentCall();
          return input.startsWith("You are") ? "leaf" : "parent";
        }),
      };
      await open();
      expect((await run("Go")).text).toBe("Done.");
      expect(session.agents.list()).toHaveLength(16);
      expect(new Set(statuses())).toEqual(new Set(["done"]));
    });

    test("starts what the user asked for first, and tells a queued agent what was said to it", async () => {
      const release = gate();
      scripts = {
        main: steps(many(10), "Waiting."),
        ...everyAgent(() => async () => {
          await release.opened;
          return "ok";
        }),
      };
      await open();
      const turn = run("Go");
      await until(() => session.agents.list().length === 10);
      const seat = { id: "main", depth: 0 };
      await session.agents.start(seat, { description: "mine", prompt: "Mine.", isUserLed: true });
      expect(["ag_11", "ag_9", "ag_10"].map((id) => session.agents.countAhead(id))).toEqual([0, 1, 2]);
      expect(session.agents.describe(session.agents.find("ag_10")!)).toContain("in the queue, 2 ahead of it");
      await session.agents.tell("ag_10", "Use tabs.");
      expect(session.agents.find("ag_10")!.status).toBe("queued");
      expect(seen["ag_10"]).toBeUndefined();
      release.open();
      await turn;
      await until(() => !session.agents.hasUnfinished);
      expect(seen["ag_10"]).toHaveLength(1);
      expect(seen["ag_10"]![0]).toMatch(/Do task 10\.\n\nMessage from the user:\nUse tabs\.$/);
    });

    test("a queued agent can be stopped, and keeps its task over a restart", async () => {
      const release = gate();
      scripts = {
        main: steps(many(10), "Waiting."),
        ...everyAgent(() => async () => {
          await release.opened;
          return "ok";
        }),
      };
      await open();
      const turn = run("Go");
      await until(() => session.agents.list().length === 10);
      await session.agents.stop("ag_9");
      expect(session.agents.find("ag_9")).toMatchObject({
        status: "stopped",
        report: "Stopped in the queue, before it started.",
      });
      expect(session.agents.countAhead("ag_10")).toBe(0);
      release.open();
      await turn;
      expect(seen["ag_9"]).toBeUndefined();
      expect(seen["ag_10"]).toHaveLength(1);
      await session.close();
      scripts = { main: steps(call("agent_send", { id: "ag_9", message: "Go on.", wait: true }), "ok") };
      await open();
      await run("Start it after all");
      expect(seen["ag_9"]![0]).toContain("Do task 9.\n\n[Harness update about main; the user did not type this]");
      expect(session.agents.find("ag_9")!.status).toBe("done");
    });

    test("closing the session empties the queue", async () => {
      scripts = {
        main: steps(many(12), "Waiting."),
        ...everyAgent(() => () => call("run_shell", { command: "sleep 30" })),
      };
      await open();
      const turn = run("Go").catch(() => undefined);
      await until(() => session.agents.list().length === 12);
      await session.agents.close();
      expect(new Set(statuses())).toEqual(new Set(["stopped"]));
      expect(seen["ag_9"]).toBeUndefined();
      session.interrupt();
      await turn;
    });
  });

  test("agents survive a restart and stay out of the session list", async () => {
    scripts = { main: steps(agentCall({ background: false }), "ok"), ag_1: steps("The word is KIWI.") };
    await open();
    await run("Go");
    await session.close();
    scripts = {
      main: steps(call("agent_send", { id: "ag_1", message: "Which word?", wait: true }), "ok"),
      ag_1: (_input, { nodes }) =>
        nodes.some(({ irView }) => irView.text.includes("KIWI")) ? "KIWI" : "forgot",
    };
    await open();
    await session.handleLine("/tasks ag_1");
    expect(output).toContain("The word is KIWI.");
    await run("Ask again");
    expect(seen["main"]!.at(-1)).toContain("KIWI");
    const sessions = listSessions({ projectRoot: root, baseDir: path.join(base, "state") });
    expect(sessions.map(({ sessionId }) => sessionId)).toEqual(["s"]);
  });

  test("a failed agent reports its error", async () => {
    scripts = {
      main: steps(agentCall({ background: false }), "ok"),
      ag_1: () => {
        throw new Error("no quota");
      },
    };
    await open();
    await run("Go");
    expect(seen["main"]![1]).toContain("failed after");
    expect(seen["main"]![1]).toContain("no quota");
  });

  test("a rule can forbid an agent or a lane", async () => {
    scripts = { main: steps(agentCall({ lane: "agy-cli" }), "ok") };
    await open({
      permissionRules: {
        user: [{ tool: "agent", pattern: "agy-cli*", action: "deny" }],
        workspace: [],
      },
    });
    await run("Go");
    expect(seen["main"]![1]).toContain("Permission denied to start the agent general");
    expect(session.agents.list()).toEqual([]);
  });

  test("shows which provider an agent runs on", () => {
    const args = { description: "review the plan", prompt: "Review it.", lane: "agy-cli" };
    expect(describeToolCall({ id: "c1", name: "agent", args })).toBe("review the plan (agy-cli)");
  });

  test("understands the plain name of a provider or model", async () => {
    const runOn = async (lane: string): Promise<string> => {
      scripts = { main: steps(agentCall({ lane, background: false }), "ok") };
      await open({ sessionId: lane.replace(":", "-") });
      await run("Go");
      const [agent] = session.agents.list();
      await session.close();
      return agent!.target.lane;
    };
    expect(await runOn("gemini")).toBe("agy-cli:gemini-4-neon-high");
    expect(await runOn("Opus")).toBe("claude-cli:claude-opus-5-6");
    expect(await runOn("claude-haiku-5-5")).toBe("claude-cli:claude-haiku-5-5");
    expect(await runOn("gemini:gemini-4")).toBe("gemini:gemini-4");
  });

  test("suggests another provider when fixes keep failing", async () => {
    writeFileSync(path.join(root, "a.txt"), "0");
    const check = call("run_shell", { command: "cd . && grep -q 9 a.txt" });
    const fix = (from: number): Reply =>
      call("edit_file", { path: "a.txt", oldString: String(from), newString: String(from + 1) });
    const read = call("read_file", { path: "a.txt" });
    scripts = { main: steps(read, check, check, fix(0), check, fix(1), check, fix(2), check, "stuck") };
    await open({ sessionId: "stuck" });
    await run("Go");
    const hints = seen["main"]!.filter((text) => text.includes("this command failed 3 times"));
    expect(hints).toHaveLength(1);
    expect(hints[0]).toMatch(/lane (claude|agy)-cli \((Claude|Gemini)\)/);
    expect(seen["main"]!.findIndex((text) => text.includes("[Harness: this command"))).toBe(7);
  });

  test("tells the model about other providers only when there is one", async () => {
    const promptWith = async (agentLanes: string[]): Promise<string> => {
      await open({ sessionId: agentLanes.join("-"), agentLanes });
      const { systemPrompt } = lanes.at(-1)!;
      const prompt = typeof systemPrompt === "function" ? systemPrompt() : "";
      await session.close();
      return prompt;
    };
    expect(await promptWith(["claude-cli", "agy-cli"])).toContain("costly to reverse");
    expect(await promptWith(["claude-cli", "anthropic"])).not.toContain("costly to reverse");
  });

  test("lists lanes that have a key or a binary", async () => {
    await open();
    const ready = listReadyLanes("sim", { ANTHROPIC_API_KEY: "k" });
    expect(ready.slice(0, 2)).toEqual(["sim", "anthropic"]);
    expect(ready).not.toContain("gemini");
  });

  describe("chooses a model for each type", () => {
    const sonnet = { lane: "claude-cli", modelId: "claude-sonnet-5-6" } as const;

    async function start(args: Record<string, unknown>, options: Partial<ReplSessionOptions>) {
      lanes = [];
      scripts = { main: steps(agentCall({ background: false, ...args }), "ok") };
      await open(options);
      await run("Go");
      const request = lanes.find((lane) => agentOf(lane) === "ag_1")!;
      await session.close();
      return request;
    }

    function writeAgent(name: string, attributes: string): void {
      const directory = path.join(root, ".claude/agents");
      mkdirSync(directory, { recursive: true });
      writeFileSync(path.join(directory, `${name}.md`), `---\ndescription: x\n${attributes}\n---\nWork.\n`);
    }

    test("explores on Haiku with low effort and a short cache", async () => {
      expect(await start({ agent: "explore" }, { ...sonnet, effort: "high" })).toMatchObject({
        kind: "claude-cli",
        modelId: "claude-haiku-5-5",
        effort: "low",
        cacheRetention: "5m",
      });
      expect(await start({}, { ...sonnet, effort: "high", sessionId: "general" })).toMatchObject({
        modelId: "claude-sonnet-5-6",
        effort: "high",
        cacheRetention: "5m",
      });
      expect(lanes.find((lane) => agentOf(lane) === "main")!.cacheRetention).toBeUndefined();
    });

    test("follows a named lane, and leaves other providers alone", async () => {
      const named = { agent: "explore", lane: "claude-cli:claude-sonnet-5-6" };
      expect((await start(named, sonnet)).modelId).toBe("claude-sonnet-5-6");
      const other = { lane: "openai", modelId: "gpt-5-6", sessionId: "other" } as const;
      expect(await start({ agent: "explore" }, other)).toMatchObject({ modelId: "gpt-5-6", effort: undefined });
    });

    test.each([
      ["readonly: true", "claude-sonnet-5-6"],
      ["readonly: true\nlane: claude-cli:claude-opus-5-6", "claude-opus-5-6"],
      ["model: opus", "claude-opus-5-6"],
      ["model: haiku", "claude-haiku-5-5"],
      ["model: inherit", "claude-sonnet-5-6"],
    ])("an agent file with %p runs on %s", async (attributes, modelId) => {
      writeAgent("helper", attributes);
      const customizations = loadCustomizations({ workspace: root, homeDir: base });
      expect((await start({ agent: "helper" }, { ...sonnet, customizations })).modelId).toBe(modelId);
    });

    test("explores on Haiku too when it moves to Claude for room", async () => {
      const limits = new LimitBook();
      const window = (used: number) => [{ name: "5 hours", used, resetsAt: Date.now() + 3_600_000 }];
      limits.record("agy-cli", window(0.96));
      limits.record("claude-cli", window(0.2));
      const agy = { lane: "agy-cli", modelId: "gemini-4-neon-high", limits } as const;
      expect(await start({ agent: "explore" }, agy)).toMatchObject({
        kind: "claude-cli",
        modelId: "claude-haiku-5-5",
      });
    });
  });
});
