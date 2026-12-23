import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CacheSimAdapter } from "../src/api-lane/adapters/cache-sim.js";
import type { ApiLane } from "../src/api-lane/agent-loop.js";
import { createWiredApiLane, getSessionServices } from "../src/api-lane/factory.js";
import { renderTranscript } from "../src/cli/export.js";
import { CapsuleCompiler } from "../src/core/capsule.js";
import { LaneManager } from "../src/core/lane-manager.js";
import { AllowAllPermissionPolicy } from "../src/core/permissions.js";
import { FileSessionStore } from "../src/core/session-store.js";
import type { ToolCall } from "../src/core/types.js";

type Step = { text?: string; calls?: [string, ToolCall["args"]][] };

let base: string;
let root: string;
let store: FileSessionStore;
let manager: LaneManager;
let steps: Step[];
let prompts: string[][];

const file = (name: string): string => path.join(root, name);
const read = (name: string): string | undefined =>
  existsSync(file(name)) ? readFileSync(file(name), "utf8") : undefined;
const edit = (name: string, oldString: string, newString: string): [string, ToolCall["args"]] => [
  "edit_file",
  { path: name, oldString, newString },
];

function createLane(id: string): ApiLane {
  return createWiredApiLane({
    projectRoot: root,
    store,
    laneId: id,
    permissions: new AllowAllPermissionPolicy(),
    adapter: new CacheSimAdapter({
      responder: ({ nodes, requestId }) => {
        prompts.push(nodes.filter(({ role }) => role === "user").map(({ irView }) => irView.text));
        const { text = "done", calls = [] } = steps.shift() ?? {};
        const toolCalls = calls.map(([name, args], index) => ({
          id: `${requestId}_${index}`,
          name,
          args,
        }));
        return { stopReason: toolCalls.length > 0 ? "tool_use" : "end_turn", text, toolCalls };
      },
    }),
  }).lane;
}

async function open(): Promise<void> {
  store = FileSessionStore.open({ projectRoot: root, sessionId: "s", baseDir: base });
  const { artifacts, snapshots } = getSessionServices(store);
  manager = new LaneManager({ store, artifacts, snapshots });
  manager.register("sim", { lane: createLane("sim_1") });
  manager.register("other", { createLane });
  await manager.activate("sim");
}

async function turn(text: string, ...script: Step[]): Promise<void> {
  steps = script;
  for await (const event of manager.runTurn({ text })) {
    if (event.type === "error") throw new Error(event.message);
  }
}

const visiblePrompts = (): string[] =>
  (manager.activeLane as ApiLane).tree
    .getActivePath()
    .filter(({ role, irView }) => role === "user" && irView.text)
    .map(({ irView }) => irView.text);

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "mh-undo-"));
  root = path.join(base, "work");
  mkdirSync(root);
  steps = [];
  prompts = [];
});

afterEach(async () => {
  await store.close();
  rmSync(base, { recursive: true, force: true });
});

const init = (): void => {
  execFileSync("git", ["init", "-q"], { cwd: root });
};

describe("undo and redo in a git workspace", () => {
  beforeEach(async () => {
    init();
    writeFileSync(file("a.txt"), "one\n");
    await open();
  });

  test("move the conversation and the files together", async () => {
    await turn("first", { calls: [edit("a.txt", "one", "two")] });
    await turn("second", {
      calls: [
        edit("a.txt", "two", "three"),
        ["run_shell", { command: "mkdir -p deep/er && echo new > deep/er/b.txt && rm a.txt" }],
      ],
    });
    expect([read("a.txt"), read("deep/er/b.txt")]).toEqual([undefined, "new\n"]);

    const undone = await manager.undo();
    expect(undone).toMatchObject({ text: "second", skipped: [], hasUnknownChanges: false });
    expect(undone!.restored.sort()).toEqual(["a.txt", "deep/er/b.txt"]);
    expect([read("a.txt"), existsSync(file("deep"))]).toEqual(["two\n", false]);
    expect(visiblePrompts()).toEqual(["first"]);

    expect((await manager.undo())?.text).toBe("first");
    expect(read("a.txt")).toBe("one\n");
    expect(visiblePrompts()).toEqual([]);
    expect(await manager.undo()).toBeUndefined();

    expect((await manager.redo())?.text).toBe("first");
    expect((await manager.redo())?.text).toBe("second");
    expect(await manager.redo()).toBeUndefined();
    expect([read("a.txt"), read("deep/er/b.txt")]).toEqual([undefined, "new\n"]);
    expect(visiblePrompts()).toEqual(["first", "second"]);
  });

  test("leave files that the user edited afterwards alone", async () => {
    writeFileSync(file("b.txt"), "b\n");
    await turn("change both", { calls: [edit("a.txt", "one", "two"), edit("b.txt", "b", "c")] });
    writeFileSync(file("a.txt"), "mine\n");
    const undone = await manager.undo();
    expect(undone!.restored).toEqual(["b.txt"]);
    expect(undone!.skipped).toMatchObject([{ path: "a.txt" }]);
    expect([read("a.txt"), read("b.txt")]).toEqual(["mine\n", "b\n"]);
  });

  test("keep edits that the user made between turns", async () => {
    await turn("first", { calls: [edit("a.txt", "one", "two")] });
    writeFileSync(file("notes.md"), "mine\n");
    await turn("second", { calls: [edit("a.txt", "two", "three")] });
    await manager.undo();
    expect([read("a.txt"), read("notes.md")]).toEqual(["two\n", "mine\n"]);
  });

  test("restore executable bits and symbolic links", async () => {
    writeFileSync(file("run.sh"), "#!/bin/sh\n");
    chmodSync(file("run.sh"), 0o755);
    symlinkSync("a.txt", file("link"));
    await turn("break them", {
      calls: [["run_shell", { command: "chmod 644 run.sh && rm link && ln -s b.txt link" }]],
    });
    expect((await manager.undo())!.restored.sort()).toEqual(["link", "run.sh"]);
    expect(lstatSync(file("run.sh")).mode & 0o111).not.toBe(0);
    expect(readlinkSync(file("link"))).toBe("a.txt");
    unlinkSync(file("link"));
  });

  test("undo and redo asked for in a message leave no trace of that message", async () => {
    await turn("first");
    await turn("second");
    await turn("take that back");
    expect((await manager.undo({ skipsLast: true }))?.text).toBe("second");
    expect(visiblePrompts()).toEqual(["first"]);
    await turn("bring it back");
    expect((await manager.redo({ skipsLast: true }))?.text).toBe("second");
    expect(visiblePrompts()).toEqual(["first", "second"]);
    expect(await manager.redo()).toBeUndefined();
    expect((await manager.undo())?.text).toBe("second");
  });

  test("a request with nothing before it to undo or redo stays", async () => {
    await turn("take that back");
    expect(await manager.undo({ skipsLast: true })).toBeUndefined();
    expect(await manager.redo({ skipsLast: true })).toBeUndefined();
    expect(visiblePrompts()).toEqual(["take that back"]);
  });

  test("a new message clears what could be redone", async () => {
    await turn("first");
    await manager.undo();
    await turn("instead");
    expect(await manager.redo()).toBeUndefined();
    expect(visiblePrompts()).toEqual(["instead"]);
    expect(prompts.at(-1)).toEqual(["instead"]);
  });

  test("a branch that the turn left open is gone, and comes back with redo", async () => {
    await turn("explore", { calls: [["branch", { goal: "look" }]] }, { text: "" }, {});
    const lane = (): ApiLane => manager.activeLane as ApiLane;
    const branches = () => store.getRecords().filter(({ kind }) => kind === "branch_open").length;
    expect(branches()).toBe(1);
    await manager.undo();
    expect(lane().activeBranch).toBeNull();
    await turn("explore again", { calls: [["branch", { goal: "look" }]] }, {}, {});
    expect(branches()).toBe(2);
  });

  test("survives a restart, and hides undone turns from handoffs and transcripts", async () => {
    await turn("keep this", { calls: [edit("a.txt", "one", "two")] });
    await turn("never use tabs", { calls: [edit("a.txt", "two", "three")] });
    await manager.undo();
    await store.close();
    await open();
    expect(visiblePrompts()).toEqual(["keep this"]);
    const { artifacts, snapshots } = getSessionServices(store);
    const capsule = await new CapsuleCompiler().previewCapsuleText({
      store,
      artifacts,
      snapshots,
      targetKind: "api",
    });
    expect(capsule).toContain("keep this");
    expect(capsule).not.toContain("never use tabs");
    expect(renderTranscript("s", store.getRecords())).not.toContain("never use tabs");
    expect((await manager.redo())?.text).toBe("never use tabs");
    expect(read("a.txt")).toBe("three\n");
  });

  test("stop at a lane switch", async () => {
    await turn("on sim");
    steps = [];
    expect((await manager.switchTo("other")).accepted).toBe(true);
    expect(await manager.undo()).toBeUndefined();
    await turn("on other");
    expect((await manager.undo())?.text).toBe("on other");
  });

  test("undo a turn that was interrupted", async () => {
    const stop = new AbortController();
    steps = [{ calls: [edit("a.txt", "one", "half")] }, {}];
    for await (const event of manager.runTurn({ text: "cut short" }, stop.signal)) {
      if (event.type === "tool_result") stop.abort();
    }
    expect(read("a.txt")).toBe("half\n");
    expect((await manager.undo())?.text).toBe("cut short");
    expect(read("a.txt")).toBe("one\n");
  });
});

describe("undo and redo without git", () => {
  beforeEach(async () => {
    writeFileSync(file("a.txt"), "one\n");
    await open();
  });

  test("restore the files that edit_file touched", async () => {
    await turn("first", { calls: [edit("a.txt", "one", "two"), edit("new/b.txt", "", "b\n")] });
    await turn("second", { calls: [edit("a.txt", "two", "three")] });
    expect((await manager.undo())!.restored).toEqual(["a.txt"]);
    expect(read("a.txt")).toBe("two\n");
    await manager.undo();
    expect([read("a.txt"), existsSync(file("new"))]).toEqual(["one\n", false]);
    await manager.redo();
    expect([read("a.txt"), read("new/b.txt")]).toEqual(["two\n", "b\n"]);
    await manager.redo();
    expect(read("a.txt")).toBe("three\n");
  });

  test("warn when a shell command may have changed more", async () => {
    await turn("shell", { calls: [["run_shell", { command: "echo x > c.txt" }]] });
    expect(await manager.undo()).toMatchObject({ restored: [], hasUnknownChanges: true });
    expect(read("c.txt")).toBe("x\n");
  });
});
