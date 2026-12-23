import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CacheSimAdapter } from "../src/api-lane/adapters/cache-sim.js";
import type { ApiLane } from "../src/api-lane/agent-loop.js";
import { createWiredApiLane, getSessionServices } from "../src/api-lane/factory.js";
import { TAKE_OVER_NOTE } from "../src/core/conversation.js";
import { LaneManager } from "../src/core/lane-manager.js";
import { AllowAllPermissionPolicy } from "../src/core/permissions.js";
import { FileSessionStore, visibleRecords } from "../src/core/session-store.js";

let base: string;
let root: string;
let store: FileSessionStore;
let manager: LaneManager;
let requests: { laneId: string; prompts: string[] }[];
let failing: Set<string>;

function createLane(laneId: string): ApiLane {
  return createWiredApiLane({
    projectRoot: root,
    store,
    laneId,
    permissions: new AllowAllPermissionPolicy(),
    adapter: new CacheSimAdapter({
      responder: ({ nodes }) => {
        const prompts = nodes.filter(({ role }) => role === "user").map(({ irView }) => irView.text ?? "");
        requests.push({ laneId, prompts });
        if (failing.has(laneId)) throw new Error("no credit left");
        return { stopReason: "end_turn", text: `${laneId} heard you` };
      },
    }),
  }).lane;
}

async function open(active: string, known: Record<string, string> = {}): Promise<void> {
  store = FileSessionStore.open({ projectRoot: root, sessionId: "s", baseDir: base });
  const { artifacts, snapshots } = getSessionServices(store);
  manager = new LaneManager({ store, artifacts, snapshots });
  for (const key of ["first", "second"]) {
    manager.register(key, { lane: known[key] ? createLane(known[key]) : undefined, createLane });
  }
  await manager.activate(active);
}

async function turn(text: string): Promise<string> {
  let error = "";
  for await (const event of manager.runTurn({ text })) if (event.type === "error") error = event.message;
  return error;
}

const latest = (): string => requests.at(-1)!.prompts.at(-1)!;
const activeId = (): string => manager.activeLane!.id;

beforeEach(async () => {
  base = mkdtempSync(path.join(tmpdir(), "mh-model-switch-"));
  root = path.join(base, "work");
  mkdirSync(root);
  requests = [];
  failing = new Set();
  await open("first");
});

afterEach(async () => {
  await store.close();
  rmSync(base, { recursive: true, force: true });
});

describe("a switch that waits for the next message", () => {
  test("sends nothing, then hands the conversation over with the message", async () => {
    await turn("the code word is heron");
    const switched = await manager.switchBeforeNextTurn("second");
    expect(switched).toMatchObject({ returnStrategy: "fresh_capsule" });
    expect([requests.length, manager.activeKey]).toEqual([1, "second"]);

    await turn("what is the code word?");
    expect(requests).toHaveLength(2);
    expect(latest()).toContain("[Handoff capsule cap_1]");
    expect(latest()).toContain("the code word is heron");
    expect(latest()).toContain(TAKE_OVER_NOTE);
    expect(latest()).toEndWith("what is the code word?");

    await turn("thanks");
    expect(latest()).toBe("thanks");
  });

  test("tells a model that returns only what it missed", async () => {
    await turn("plan the heron");
    await manager.switchBeforeNextTurn("second");
    await turn("paint the otter");
    const back = await manager.switchBeforeNextTurn("first", { forceStrategy: "resume_delta" });
    expect(back?.returnStrategy).toBe("resume_delta");
    await turn("go on");
    expect(latest()).toContain("[Changes since this lane was last active]");
    expect(latest()).toContain("paint the otter");
    expect(latest()).not.toContain("[Handoff capsule");
  });

  test("still tells it when the context is compacted before the message", async () => {
    await turn("plan the heron");
    await turn("and its nest");
    await manager.switchBeforeNextTurn("second");
    await turn("paint the otter");
    await manager.switchBeforeNextTurn("first", { forceStrategy: "resume_delta" });
    expect(await (manager.activeLane as ApiLane).compactNow()).not.toBeNull();
    await turn("go on");
    expect(latest()).toContain("paint the otter");
  });

  test("adds nothing when the session goes straight back, or has no messages", async () => {
    await manager.switchBeforeNextTurn("second");
    await turn("hello");
    expect(latest()).toBe("hello");
    await manager.switchBeforeNextTurn("first");
    await manager.switchBeforeNextTurn("second", { forceStrategy: "resume_delta" });
    await turn("hello again");
    expect(latest()).toBe("hello again");
  });

  test("hands over again after the first message is undone", async () => {
    await turn("the code word is heron");
    await manager.switchBeforeNextTurn("second");
    await turn("wrong question");
    expect((await manager.undo())?.text).toBe("wrong question");
    await turn("right question");
    expect(requests.at(-1)!.prompts).toHaveLength(1);
    expect(latest()).toContain("the code word is heron");
    expect(latest()).not.toContain("wrong question");
  });

  test("survives a restart before the first message", async () => {
    await turn("the code word is heron");
    const from = activeId();
    await manager.switchBeforeNextTurn("second");
    const to = activeId();
    await store.close();
    await open("second", { first: from, second: to });
    await turn("what is the code word?");
    expect(requests.at(-1)!.laneId).toBe(to);
    expect(latest()).toContain("the code word is heron");
  });

  test("names the way back until the new model has answered", async () => {
    await turn("the code word is heron");
    expect(manager.unprovenSwitchFrom).toBeUndefined();
    await manager.switchBeforeNextTurn("second");
    failing.add(activeId());
    expect(await turn("hello?")).toContain("no credit left");
    expect(manager.unprovenSwitchFrom).toBe("first");
    failing.clear();
    await turn("hello again?");
    expect(manager.unprovenSwitchFrom).toBeUndefined();
    expect(requests.at(-1)!.prompts[0]).toContain("the code word is heron");
  });

  test("is recorded as deferred", async () => {
    await turn("start");
    await manager.switchBeforeNextTurn("second");
    expect(visibleRecords(store).findLast(({ kind }) => kind === "lane_switch")).toMatchObject({
      isDeferred: true,
      toLaneId: activeId(),
    });
  });
});
