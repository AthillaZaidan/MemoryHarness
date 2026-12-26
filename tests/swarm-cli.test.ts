import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CacheSimAdapter, type ScriptedResponderResult } from "../src/api-lane/adapters/cache-sim.js";
import { createWiredApiLane } from "../src/api-lane/factory.js";
import { PermissionDesk, showAgentWindow, type WindowState } from "../src/cli/agent-window.js";
import { createCompleter } from "../src/cli/complete.js";
import type { InputController } from "../src/cli/input.js";
import { ReplSession, type CreateLaneRequest, type ReplSessionOptions } from "../src/cli/repl.js";
import { isSwarmInstantSubcommand } from "../src/cli/swarm-commands.js";
import { createSwarmWindowState, showSwarmBoardWindow } from "../src/cli/swarm-window.js";
import { detectTermCaps } from "../src/cli/ui/caps.js";
import { stripAnsi } from "../src/cli/ui/width.js";
import { FileSessionStore } from "../src/core/session-store.js";
import type { AdapterRequest } from "../src/core/types.js";
import { COORDINATOR_NAME, SWARM_STATE_FILENAME, SwarmManager } from "../src/runtime/swarm.js";

const ENTER_SCREEN = "\x1b[?1049h";
const LEAVE_SCREEN = "\x1b[?1049l";
const SWARM_TOOL_NAMES = ["swarm", "post_message", "read_board", "swarm_wait"] as const;

let baseDir: string;
let root: string;
let output: string;
let session: ReplSession | undefined;
let seenRequests: Array<{ id: string; request: AdapterRequest }>;

function fakeInput(chunks: readonly string[]): Pick<InputController, "streamKeys"> {
  return {
    streamKeys: async (_signal, accept) => {
      for (const chunk of chunks) {
        if (!accept(chunk)) break;
      }
    },
  };
}

function makeRichCaps(columns = 100, rows = 30) {
  return {
    ...detectTermCaps({ stream: { isTTY: true, columns, rows }, plain: false, motion: false }),
    color: true,
    cursor: true,
    unicode: true,
    isTTY: true,
    plain: false,
    columns,
    rows,
  };
}

function createScriptedLane(
  handler: (id: string, request: AdapterRequest, callIndex: number) => ScriptedResponderResult | Promise<ScriptedResponderResult>,
): ReplSessionOptions["createLane"] {
  const counts = new Map<string, number>();
  return (request: CreateLaneRequest) => {
    const id = /\.(ag_\d+)$/.exec(request.store.sessionId)?.[1] ?? "main";
    return createWiredApiLane({
      ...request,
      projectRoot: request.store.projectRoot,
      adapter: new CacheSimAdapter({
        responder: async (adapterRequest) => {
          seenRequests.push({ id, request: adapterRequest });
          const next = (counts.get(id) ?? 0) + 1;
          counts.set(id, next);
          return handler(id, adapterRequest, next);
        },
      }),
    }).lane;
  };
}

async function openSession(options: Partial<ReplSessionOptions> = {}): Promise<ReplSession> {
  session = await ReplSession.open({
    projectRoot: root,
    homeDir: baseDir,
    baseDir: path.join(baseDir, "sessions"),
    permissionMode: "yolo",
    agentLanes: ["sim"],
    io: {
      write: (text) => (output += stripAnsi(text)),
      ask: async () => undefined,
      isHeadless: true,
    },
    ...options,
  });
  return session;
}

beforeEach(() => {
  baseDir = mkdtempSync(path.join(tmpdir(), "mh-swarm-cli-"));
  root = path.join(baseDir, "repo");
  mkdirSync(root, { recursive: true });
  output = "";
  seenRequests = [];
  session = undefined;
});

afterEach(async () => {
  if (session) {
    await session.close();
    session = undefined;
  }
  rmSync(baseDir, { recursive: true, force: true });
});

describe("/swarm CLI and lifecycle", () => {
  test("normal non-swarm session keeps built-in prompt and tools small without swarm tools", async () => {
    const s = await openSession({
      createLane: createScriptedLane(() => ({ stopReason: "end_turn", text: "hello" })),
    });
    await s.handleLine("hi");

    expect(seenRequests.length).toBeGreaterThan(0);
    const req = seenRequests[0]!.request;
    const names = req.tools.map((t) => t.name);
    for (const toolName of SWARM_TOOL_NAMES) {
      expect(names).not.toContain(toolName);
    }
    expect(req.systemPrompt.length).toBeLessThan(4_500);
    expect(JSON.stringify(req.tools).length).toBeLessThan(11_300);
    expect(s.swarm).toBeUndefined();
    expect(existsSync(path.join(s.store.sessionDir, SWARM_STATE_FILENAME))).toBe(false);
  });

  test("isSwarmInstantSubcommand flags only board and status", () => {
    expect(isSwarmInstantSubcommand("board")).toBe(true);
    expect(isSwarmInstantSubcommand("board #backend 10")).toBe(true);
    expect(isSwarmInstantSubcommand("status")).toBe(true);
    expect(isSwarmInstantSubcommand("STATUS")).toBe(true);
    expect(isSwarmInstantSubcommand("")).toBe(false);
    expect(isSwarmInstantSubcommand("build the parser")).toBe(false);
    expect(isSwarmInstantSubcommand("post hi")).toBe(false);
    expect(isSwarmInstantSubcommand("channel list")).toBe(false);
    expect(isSwarmInstantSubcommand("kill worker")).toBe(false);
    expect(isSwarmInstantSubcommand("monitor off")).toBe(false);
  });

  test("/swarm <goal> activates swarm, exposes all 4 tools, and runs coordinator + worker end-to-end", async () => {
    const s = await openSession({
      createLane: createScriptedLane((id, req, callIndex) => {
        if (id === "main" && callIndex === 1) {
          return {
            stopReason: "tool_use",
            text: "",
            toolCalls: [
              {
                id: "c_add",
                name: "swarm",
                args: {
                  action: "add",
                  name: "worker",
                  brief: "implement the widget and report back",
                },
              },
            ],
          };
        }
        if (id === "ag_1" && callIndex === 1) {
          return {
            stopReason: "tool_use",
            text: "",
            toolCalls: [
              {
                id: "w_post",
                name: "post_message",
                args: {
                  text: "@coordinator [done] widget implemented",
                },
              },
            ],
          };
        }
        if (id === "ag_1") {
          return { stopReason: "end_turn", text: "done" };
        }
        return { stopReason: "end_turn", text: `coordinator finished (${req.tools.length} tools)` };
      }),
    });

    await s.handleLine("/swarm Build the widget");
    expect(s.swarm?.isActive()).toBe(true);

    const mainFirst = seenRequests.find((r) => r.id === "main")!;
    const mainTools = mainFirst.request.tools.map((t) => t.name);
    for (const toolName of SWARM_TOOL_NAMES) {
      expect(mainTools).toContain(toolName);
    }
    const lastMainNode = mainFirst.request.nodes.at(-1)!.irView.text ?? "";
    expect(lastMainNode).toContain("Coordinator instructions:");
    expect(lastMainNode).toContain("Build the widget");

    // Wait for worker ag_1 to finish posting to board.
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const msgs = s.swarm!.board.read({ isPrivileged: true, limit: 20 });
      if (msgs.some((m) => m.agent === "worker" && m.text.includes("[done]"))) break;
      await Bun.sleep(15);
    }

    const workerFirst = seenRequests.find((r) => r.id === "ag_1");
    expect(workerFirst).toBeDefined();
    const workerTools = workerFirst!.request.tools.map((t) => t.name);
    for (const toolName of SWARM_TOOL_NAMES) {
      expect(workerTools).toContain(toolName);
    }

    const boardMsgs = s.swarm!.board.read({ isPrivileged: true, limit: 20 });
    expect(boardMsgs.some((m) => m.agent === "coordinator" && m.text.includes("@worker"))).toBe(true);
    expect(boardMsgs.some((m) => m.agent === "worker" && m.text.includes("[done] widget implemented"))).toBe(true);

    // Check /swarm status and /swarm board (inline plain mode).
    output = "";
    await s.handleLine("/swarm status");
    expect(output).toContain("Build the widget");
    expect(output).toContain("coordinator");
    expect(output).toContain("worker");
    expect(output).toContain("Monitor: on");

    output = "";
    await s.handleLine("/swarm board");
    expect(output).toContain("widget implemented");

    output = "";
    await s.handleLine("/swarm");
    expect(output).toContain("widget implemented");

    // Check channel management.
    output = "";
    await s.handleLine("/swarm channel create backend API work");
    expect(output).toContain("Created channel #backend.");

    output = "";
    await s.handleLine("/swarm channel list");
    expect(output).toContain("#backend");
    expect(output).toContain("API work");

    output = "";
    await s.handleLine("/swarm channel subscribe backend worker");
    expect(output).toContain("Subscribed worker to #backend.");

    output = "";
    await s.handleLine("/swarm channel unsubscribe backend worker");
    expect(output).toContain("Unsubscribed worker from #backend.");

    output = "";
    await s.handleLine("/swarm channel archive backend");
    expect(output).toContain("Archived channel #backend.");

    // Check /swarm post (posts as "user").
    output = "";
    await s.handleLine("/swarm post #main hello team");
    expect(output).toContain("Posted #");
    expect(output).toContain("to #main");
    const userPost = s.swarm!.board.read({ isPrivileged: true, limit: 20 }).find((m) => m.text === "hello team");
    expect(userPost?.agent).toBe("user");

    // Check /swarm monitor.
    output = "";
    await s.handleLine("/swarm monitor off");
    expect(output).toContain("disabled");
    expect(s.swarm!.isMonitorEnabled()).toBe(false);

    output = "";
    await s.handleLine("/swarm monitor status");
    expect(output).toContain("off");

    output = "";
    await s.handleLine("/swarm monitor on");
    expect(output).toContain("enabled");
    expect(s.swarm!.isMonitorEnabled()).toBe(true);

    // Check /swarm kill.
    output = "";
    await s.handleLine("/swarm kill worker");
    expect(output).toContain("Killed 1 worker: worker");
    expect(s.swarm!.status().members.find((m) => m.name === "worker")?.state).toBe("killed");

    output = "";
    await s.handleLine("/swarm kill all");
    expect(output).toContain("No live swarm workers to kill.");
  });

  test("session resume restores active swarm state, board, channels, and tools", async () => {
    const createLane = createScriptedLane(() => ({ stopReason: "end_turn", text: "ok" }));
    const s1 = await openSession({ createLane });
    const sessionId = s1.store.sessionId;
    const sessionDir = s1.store.sessionDir;

    await s1.handleLine("/swarm Ship release");
    await s1.handleLine("/swarm channel create ops Deployments");
    await s1.handleLine("/swarm post #ops checklist started");
    await s1.close();
    session = undefined;

    const statePath = path.join(sessionDir, SWARM_STATE_FILENAME);
    expect(existsSync(statePath)).toBe(true);
    const savedState = JSON.parse(readFileSync(statePath, "utf8")) as { active: boolean; title: string };
    expect(savedState.active).toBe(true);
    expect(savedState.title).toBe("Ship release");

    seenRequests = [];
    const s2 = await openSession({ sessionId, createLane });
    expect(s2.swarm?.isActive()).toBe(true);
    expect(s2.notices.some((n) => n.includes("Ship release") && n.includes("restored"))).toBe(true);
    expect(s2.swarm!.status().channels.some((c) => c.name === "ops")).toBe(true);
    const opsMsgs = s2.swarm!.board.read({ isPrivileged: true, channel: "ops", limit: 10 });
    expect(opsMsgs.some((m) => m.agent === "user" && m.text === "checklist started")).toBe(true);

    await s2.handleLine("continue");
    const tools = seenRequests[0]!.request.tools.map((t) => t.name);
    for (const toolName of SWARM_TOOL_NAMES) {
      expect(tools).toContain(toolName);
    }
  });
});

describe("Swarm Board window and Agent Window Alt-S toggle", () => {
  function createTestManager() {
    const store = FileSessionStore.open({
      projectRoot: root,
      baseDir: path.join(baseDir, "sessions"),
      sessionId: "board-win-test",
    });
    const manager = new SwarmManager({
      store,
      enableStallTimer: false,
      fsync: false,
    });
    manager.activate({
      title: "Test Swarm",
      coordinatorTarget: { lane: "sim", modelId: "claude-sonnet-5-6" },
    });
    manager.channelOp({ actor: COORDINATOR_NAME, op: "create", channel: "backend", topic: "API" });
    for (let i = 1; i <= 30; i += 1) {
      manager.postMessage({ actor: COORDINATOR_NAME, text: `msg line ${i}`, channel: "main" });
    }
    manager.postMessage({ actor: COORDINATOR_NAME, text: "backend update", channel: "backend" });
    return { store, manager };
  }

  test("handles Tab channel cycle, scroll clamping, composer Enter post, and Ctrl-T / Alt-S / Esc exits", async () => {
    const { store, manager } = createTestManager();
    try {
      const state = createSwarmWindowState("main");
      let written = "";
      const caps = makeRichCaps(100, 20);
      const ac = new AbortController();

      // Scroll up, clamp at max, scroll down, clamp at 0, cycle channels (main -> backend -> *), post, exit with Ctrl-T.
      const resAgents = await showSwarmBoardWindow({
        input: fakeInput([
          "\x1b[5~", // PageUp
          "\x1b[5~",
          "\x1b[5~",
          "\x1b[5~",
          "\x1b[A", // Up (should stay clamped)
          "\x1b[B", // Down
          "\x1b[6~", // PageDown
          "\x1b[6~",
          "\t", // main -> backend
          "hi backend\r",
          "\t", // backend -> *
          "hi from all\r",
          "\x14", // Ctrl-T -> agents
        ]),
        write: (t) => (written += t),
        caps,
        signal: ac.signal,
        state,
        manager,
      });

      expect(resAgents).toEqual({ switchTo: "agents" });
      expect(written).toContain(ENTER_SCREEN);
      expect(written).toContain(LEAVE_SCREEN);
      expect(state.scroll).toBe(0);
      expect(state.activeChannel).toBe("*");

      const backendMsgs = manager.board.read({ isPrivileged: true, channel: "backend", limit: 10 });
      expect(backendMsgs.some((m) => m.agent === "user" && m.text === "hi backend")).toBe(true);

      const mainMsgs = manager.board.read({ isPrivileged: true, channel: "main", limit: 50 });
      expect(mainMsgs.some((m) => m.agent === "user" && m.text === "hi from all")).toBe(true);

      // Alt-S exits cleanly back to REPL.
      let writtenAltS = "";
      const resAltS = await showSwarmBoardWindow({
        input: fakeInput(["\x1bs"]),
        write: (t) => (writtenAltS += t),
        caps,
        signal: ac.signal,
        state,
        manager,
      });
      expect(resAltS).toEqual({ switchTo: "repl" });
      expect(writtenAltS).toContain(LEAVE_SCREEN);

      // Esc exits cleanly back to REPL.
      const resEsc = await showSwarmBoardWindow({
        input: fakeInput(["\x1b"]),
        write: () => undefined,
        caps,
        signal: ac.signal,
        state,
        manager,
      });
      expect(resEsc).toEqual({ switchTo: "repl" });
    } finally {
      await manager.close();
      await store.close();
    }
  });

  test("yields cleanly to REPL when a permission card is waiting on PermissionDesk", async () => {
    const { store, manager } = createTestManager();
    const desk = new PermissionDesk();
    try {
      const pending = desk.ask("main", {
        lines: ["Allow edit?"],
        question: "Allow edit?",
        decide: () => "allow",
      });
      const res = await showSwarmBoardWindow({
        input: fakeInput(["x"]),
        write: () => undefined,
        caps: makeRichCaps(100, 20),
        signal: new AbortController().signal,
        state: createSwarmWindowState("main"),
        manager,
        desk,
      });
      expect(res).toEqual({ switchTo: "repl" });
      desk.close();
      await pending;
    } finally {
      desk.close();
      await manager.close();
      await store.close();
    }
  });

  test("AgentWindow Alt-S returns 'board' when swarm is active and ignores it otherwise", async () => {
    const windowState: WindowState = { selected: "main", scroll: 0, drafts: new Map() };
    const desk = new PermissionDesk();
    let written = "";
    const baseOptions = {
      write: (t: string) => (written += t),
      caps: makeRichCaps(100, 30),
      signal: new AbortController().signal,
      state: windowState,
      desk,
      listPeople: () => [
        {
          id: "main",
          modelId: "claude-sonnet-5-6",
          status: "done" as const,
          description: "",
          activity: "",
          startedAt: Date.now(),
          periods: [],
          requests: 0,
          marks: [],
          laneKind: "api" as const,
        },
      ],
      transcriptOf: () => ["hello"],
      queued: () => [],
      status: () => ({}),
      send: () => undefined,
      stop: () => undefined,
      background: () => undefined,
    };

    const switched = await showAgentWindow({
      ...baseOptions,
      input: fakeInput(["\x1bs"]),
      canOpenBoard: () => true,
    });
    expect(switched).toBe("board");
    expect(written).toContain(LEAVE_SCREEN);

    const ignored = await showAgentWindow({
      ...baseOptions,
      input: fakeInput(["\x1bs", "\x1b"]),
      canOpenBoard: () => false,
    });
    expect(ignored).toBeUndefined();
    desk.close();
  });
});

describe("/swarm tab completion", () => {
  const complete = createCompleter({
    commands: ["help", "swarm"],
    swarmWorkers: () => ["parser", "reviewer"],
    swarmChannels: () => ["backend", "main"],
  });

  test("completes subcommands, channels, workers, and flags", () => {
    expect(complete("/swarm ")[0]).toEqual([
      "board",
      "channel",
      "kill",
      "monitor",
      "post",
      "status",
    ]);
    expect(complete("/swarm b")[0]).toEqual(["board"]);
    expect(complete("/swarm board ")[0]).toEqual(["*", "backend", "main"]);
    expect(complete("/swarm monitor ")[0]).toEqual(["off", "on", "status"]);
    expect(complete("/swarm kill ")[0]).toEqual(["all", "parser", "reviewer"]);
    expect(complete("/swarm kill p")[0]).toEqual(["parser"]);
    expect(complete("/swarm kill --")[0]).toEqual(["--delete-branch"]);
    expect(complete("/swarm post #")[0]).toEqual(["#backend", "#main"]);
    expect(complete("/swarm channel ")[0]).toEqual([
      "archive",
      "create",
      "list",
      "subscribe",
      "unsubscribe",
    ]);
    expect(complete("/swarm channel subscribe ")[0]).toEqual(["backend", "main"]);
    expect(complete("/swarm channel subscribe backend ")[0]).toEqual([
      "coordinator",
      "parser",
      "reviewer",
    ]);
  });
});
