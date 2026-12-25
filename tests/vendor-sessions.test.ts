import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ApiLane } from "../src/api-lane/agent-loop.js";
import {
  createWiredApiLane,
  getSessionServices,
  type WiredApiLane,
} from "../src/api-lane/factory.js";
import { AgySessionDriver } from "../src/cli-lane/agy-session.js";
import { createClaudeCliAdapter } from "../src/cli-lane/session-lanes.js";
import { createLatestStepCheck, VendorSessionAdapter } from "../src/cli-lane/session-adapter.js";
import { LaneManager } from "../src/core/lane-manager.js";
import { AllowAllPermissionPolicy } from "../src/core/permissions.js";
import { FileSessionStore } from "../src/core/session-store.js";
import type { LaneEvent, PermissionPolicy, ProviderAdapter } from "../src/core/types.js";
import { FakeAgy, FakeClaude, installFakeBinary, type FakeVendor } from "./support/fake-vendors.js";

const VENDORS = ["claude", "agy"] as const;
type Vendor = (typeof VENDORS)[number];

let root: string;
let vendor: FakeVendor;
let wired: WiredApiLane;
let steering: string[];

const call = (name: string, args: Record<string, unknown>) => ({ calls: [{ name, args }] });
const lane = (): ApiLane => wired.lane;
const lastInput = (): string => vendor.seen.at(-1)!.input;
const sessionsSeen = (): string[] => vendor.seen.map(({ sessionId }) => sessionId);

function createAdapter(
  name: Vendor,
  store: FileSessionStore,
  callHoldMs?: number,
): ProviderAdapter {
  const binaryPath = installFakeBinary(root, `${name}-bin`);
  const options = { cwd: root, binaryPath, spawnImpl: vendor.spawnImpl };
  if (name === "claude") return createClaudeCliAdapter({ ...options, store, modelId: "claude-sonnet-5-6" });
  return new VendorSessionAdapter({
    driver: new AgySessionDriver({ ...options, callSettleMs: 5, callHoldMs }),
    isLatestStep: createLatestStepCheck(store),
    profile: { ...createClaudeCliAdapter({ ...options, modelId: "m" }).profile, provider: "gemini" },
  });
}

function openLane(
  name: Vendor,
  { permissions = new AllowAllPermissionPolicy() as PermissionPolicy, callHoldMs = 60_000 } = {},
): void {
  const baseDir = path.join(root, ".home");
  const store = FileSessionStore.open({ projectRoot: root, sessionId: "s", baseDir });
  wired = createWiredApiLane({
    projectRoot: root,
    store,
    adapter: createAdapter(name, store, callHoldMs),
    permissions,
    foldThresholdTokens: 1,
    systemPrompt: "SYSTEM RULES",
    getSteering: () => steering.splice(0),
    sleep: async () => undefined,
  });
}

function start(name: Vendor, options?: Parameters<typeof openLane>[1]): void {
  vendor = name === "claude" ? new FakeClaude() : new FakeAgy();
  openLane(name, options);
}

async function reopen(name: Vendor): Promise<void> {
  lane().close();
  await wired.store.close();
  openLane(name);
}

async function turn(
  text: string,
  { signal, onEvent }: { signal?: AbortSignal; onEvent?: (event: LaneEvent) => void } = {},
): Promise<LaneEvent[]> {
  const events: LaneEvent[] = [];
  for await (const event of lane().runTurn({ text }, signal)) {
    events.push(event);
    onEvent?.(event);
  }
  return events;
}

async function openManager(): Promise<LaneManager> {
  const { store } = wired;
  const { artifacts, snapshots } = getSessionServices(store);
  const manager = new LaneManager({ store, artifacts, snapshots });
  manager.register("vendor", { lane: lane() });
  await manager.activate("vendor");
  return manager;
}

async function managedTurn(manager: LaneManager, text: string): Promise<LaneEvent[]> {
  const events: LaneEvent[] = [];
  for await (const event of manager.runTurn({ text })) events.push(event);
  return events;
}

const answers = (events: readonly LaneEvent[]): string[] =>
  events.flatMap((event) => (event.type === "text" ? [event.text] : []));
const errors = (events: readonly LaneEvent[]) =>
  events.flatMap((event) => (event.type === "error" ? [event] : []));

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "mh-vendor-"));
  writeFileSync(path.join(root, "config.txt"), "port=4711\n");
  steering = [];
});

afterEach(async () => {
  lane().close();
  await wired.store.close();
  rmSync(root, { recursive: true, force: true });
});

describe.each([...VENDORS])("%s session lane", (name) => {
  test("runs mh tools and keeps one vendor session across turns", async () => {
    start(name);
    vendor.play(
      { text: "Looking.", ...call("read_file", { path: "config.txt" }) },
      { text: "The port is 4711." },
      { text: "Yes." },
    );
    const events = await turn("Which port?");
    expect(answers(events)).toEqual(["Looking.", "The port is 4711."]);
    expect(vendor.seen[1]!.input).toContain("port=4711");
    await turn("Sure?");
    expect(lastInput()).toBe("Sure?");
    expect(new Set(sessionsSeen()).size).toBe(1);
    expect(vendor.spawns).toHaveLength(1);
  });

  test("answers several calls from one step", async () => {
    start(name);
    writeFileSync(path.join(root, "b.txt"), "second\n");
    const paths = ["config.txt", "b.txt"];
    vendor.play(
      { calls: paths.map((file) => ({ name: "read_file", args: { path: file } })) },
      { text: "Both read." },
    );
    expect(answers(await turn("Read both"))).toEqual(["Both read."]);
    expect(lastInput()).toContain("port=4711");
    expect(lastInput()).toContain("second");
  });

  test("explores a branch in a fork and returns only the summary to the trunk", async () => {
    start(name);
    vendor.play(
      call("branch", { goal: "find the port" }),
      call("read_file", { path: "config.txt" }),
      call("fold", { findings: ["it is 4711"] }),
      { text: "Done." },
    );
    const events = await turn("Explore");
    const [trunk, branch, stillBranch, back] = sessionsSeen();
    expect(branch).not.toBe(trunk);
    expect(stillBranch).toBe(branch);
    expect(back).toBe(trunk);
    expect(vendor.seen[1]!.input).toContain("Entered branch br_1: find the port");
    expect(lastInput()).toContain("it is 4711");
    expect(lastInput()).not.toContain("port=4711");
    expect(events).toContainEqual(expect.objectContaining({ type: "branch_event", exit: "fold" }));
  });

  test("a paused branch survives an interrupt and a restart", async () => {
    start(name);
    const abort = new AbortController();
    vendor.play(call("branch", { goal: "try it" }), { hang: true });
    const interrupted = await turn("Explore", {
      signal: abort.signal,
      onEvent: (event) => {
        if (event.type === "branch_event") setTimeout(() => abort.abort(), 40);
      },
    });
    expect(interrupted.at(-1)).toMatchObject({ stopReason: "aborted" });
    expect(lane().activeBranch?.paused).toBe(true);
    await reopen(name);
    vendor.play(call("discard", { reason: "dead end" }), { text: "Dropped." });
    expect(answers(await turn("Drop it, then say so"))).toEqual(["Dropped."]);
    expect(vendor.seen.at(-2)!.input).toEndWith("Drop it, then say so");
    expect(lastInput()).toContain("reason: dead end");
    expect(lastInput()).toEndWith("I sent this while br_1 was open:\n\nDrop it, then say so");
  });

  test("/fold on a paused branch continues the trunk", async () => {
    start(name);
    const abort = new AbortController();
    vendor.play(call("branch", { goal: "try it" }));
    await turn("Explore", {
      signal: abort.signal,
      onEvent: (event) => {
        if (event.type === "branch_event") abort.abort();
      },
    });
    await lane().closePausedBranch("fold");
    vendor.play({ text: "Moving on." });
    expect(answers(await turn("Next task"))).toEqual(["Moving on."]);
    expect(lastInput()).toContain("Branch auto-folded (user_fold): try it");
    expect(lastInput()).toContain("Next task");
  });

  test("resumes the vendor session after a restart", async () => {
    start(name);
    vendor.play({ text: "Hi." }, { text: "Still here." });
    await turn("Hello");
    await reopen(name);
    await turn("There?");
    const [first, second] = sessionsSeen();
    expect(second).toBe(first!);
    expect(lastInput()).toBe("There?");
    expect(vendor.spawns).toHaveLength(2);
  });

  test("replays the transcript when the vendor lost the session", async () => {
    start(name);
    vendor.play({ text: "The word is PAPAYA." }, { text: "PAPAYA." });
    await turn("Pick a word");
    vendor.sessions.clear();
    await reopen(name);
    expect(answers(await turn("Which word?"))).toEqual(["PAPAYA."]);
    expect(lastInput()).toContain("The word is PAPAYA.");
    expect(lastInput()).toEndWith("Which word?");
  });

  test("drops an undone turn from the vendor session", async () => {
    start(name);
    vendor.play({ text: "Otter." }, { text: "Zebra." }, { text: "Otter, still." }, { text: "Yes." });
    const manager = await openManager();
    await managedTurn(manager, "Remember otter");
    await managedTurn(manager, "Remember zebra");
    await manager.undo();
    expect(answers(await managedTurn(manager, "Which animal?"))).toEqual(["Otter, still."]);
    await managedTurn(manager, "Sure?");
    const [first, second, third, fourth] = sessionsSeen();
    expect(second).toBe(first!);
    expect(third).not.toBe(first!);
    expect(fourth).toBe(third!);
    expect(vendor.seen[2]!.input).toEndWith("Which animal?");
    expect(vendor.seen[2]!.input).not.toContain("zebra");
  });

  test("continues the same vendor session after undo and redo", async () => {
    start(name);
    vendor.play({ text: "One." }, { text: "Two." }, { text: "Three." });
    const manager = await openManager();
    await managedTurn(manager, "First");
    await managedTurn(manager, "Second");
    await manager.undo();
    await manager.redo();
    await managedTurn(manager, "Third");
    expect(new Set(sessionsSeen()).size).toBe(1);
    expect(lastInput()).toBe("Third");
  });

  test("starts a fresh vendor session from the summary after compaction", async () => {
    start(name);
    vendor.play({ text: "Noted." }, { text: "OK." });
    await turn("Remember the port");
    const compacted = await lane().compactNow();
    await turn("Go on");
    const [before, after] = sessionsSeen();
    expect(after).not.toBe(before);
    expect(lastInput()).toContain(compacted!.epochArtifactRef);
    expect(lastInput()).toContain("Go on");
  });

  test("delivers steering with the next tool result", async () => {
    start(name);
    steering.push("Use KIWI");
    vendor.play(call("read_file", { path: "config.txt" }), { text: "KIWI" });
    await turn("Read it");
    expect(lastInput()).toContain("port=4711");
    expect(lastInput()).toEndWith("Use KIWI");
    expect(new Set(sessionsSeen()).size).toBe(1);
  });

  test("offloads large output and serves it back through unfold", async () => {
    start(name);
    vendor.play(
      call("run_shell", { command: "seq 1 9000" }),
      call("unfold", { ref: "out_1", startLine: 8000, endLine: 8000 }),
      { text: "8000" },
    );
    await turn("Count");
    expect(vendor.seen[1]!.input).toContain("[out_1]");
    expect(vendor.seen[1]!.input.length).toBeLessThan(9_000);
    expect(lastInput()).toContain("L8000: 8000");
  });

  test("asks the mh permission policy before it edits", async () => {
    const asked: string[] = [];
    start(name, {
      permissions: {
        check: async ({ toolName }) => {
          asked.push(toolName);
          return "deny";
        },
      },
    });
    vendor.play(call("edit_file", { path: "new.txt", oldString: "", newString: "x" }), {
      text: "Denied.",
    });
    await turn("Write it");
    expect(asked).toEqual(["edit_file"]);
    expect(await Bun.file(path.join(root, "new.txt")).exists()).toBe(false);
  });

  test("a crash ends the turn and the next message recovers", async () => {
    start(name);
    vendor.play({ text: "Hi." }, { exit: "boom" }, { text: "Back." });
    await turn("Hello");
    const failed = await turn("Crash");
    expect(errors(failed)).toMatchObject([{ code: "cli_exit" }]);
    expect(answers(await turn("Again"))).toEqual(["Back."]);
    expect(new Set(sessionsSeen()).size).toBe(1);
  });

  test("a usage limit pauses an open branch instead of closing it", async () => {
    start(name);
    vendor.play(call("branch", { goal: "x" }), { fail: "You've hit your limit" });
    expect(errors(await turn("Explore"))).toMatchObject([{ code: "cli_usage_limit" }]);
    expect(lane().activeBranch?.paused).toBe(true);
  });

  test("compacts and continues when the prompt is too long", async () => {
    start(name);
    vendor.play({ text: "Hi." }, { fail: "Prompt is too long" }, { text: "Fits now." });
    await turn("Hello");
    expect(answers(await turn("More"))).toEqual(["Fits now."]);
    expect(lastInput()).toEndWith("More");
  });
});

describe("claude session lane", () => {
  test("disables vendor tools and never passes a bypass flag or the token", async () => {
    start("claude");
    vendor.play({ text: "Hi." });
    await turn("Hello");
    const [args] = vendor.spawns;
    const token = vendor.environments[0]!["MH_MCP_TOKEN"]!;
    expect(args![args!.indexOf("--tools") + 1]).toBe("");
    expect(args![args!.indexOf("--system-prompt") + 1]).toBe("SYSTEM RULES");
    expect(args!.join(" ")).not.toMatch(/dangerously|bypass/i);
    expect(args!.join(" ")).not.toContain(token);
  });

  test("rewinds to the last kept message without resending the transcript", async () => {
    start("claude");
    vendor.play({ text: "One." }, { text: "Two." }, { text: "Three." });
    const manager = await openManager();
    await managedTurn(manager, "First");
    await managedTurn(manager, "Second");
    await manager.undo();
    await managedTurn(manager, "Third");
    const args = vendor.spawns.at(-1)!;
    const [firstReply] = vendor.messageIds;
    expect(args[args.indexOf("--resume-session-at") + 1]).toBe(firstReply!);
    expect(args).toContain("--fork-session");
    expect(lastInput()).toBe("Third");
  });

  test("replays the kept transcript when the rewind point is gone", async () => {
    start("claude");
    vendor.play({ text: "One." }, { text: "Two." }, { text: "Three." });
    const manager = await openManager();
    await managedTurn(manager, "First");
    await managedTurn(manager, "Second");
    await manager.undo();
    vendor.messageIds.clear();
    expect(answers(await managedTurn(manager, "Third"))).toEqual(["Three."]);
    expect(lastInput()).toContain("One.");
    expect(lastInput()).not.toContain("Two.");
  });

  test("reports the context size and cache use of each request", async () => {
    start("claude");
    vendor.play({ text: "Hi." });
    await turn("Hello");
    expect(lane().estimatedTokens).toBe(132);
    expect(wired.telemetry.getSummary()).toMatchObject({ totalCacheRead: 100, requestCount: 1 });
  });
});

describe("agy session lane", () => {
  const readSetup = () => {
    const { params } = (vendor as FakeAgy).requests.find(({ method }) => method === "session/new")!;
    const { antigravity } = params["_meta"] as {
      antigravity: { systemPrompt: { append: string }; eagerMcpServers?: string[] };
    };
    return antigravity;
  };

  test("offers the tools directly, without their schemas in the prompt", async () => {
    start("agy");
    vendor.play(call("read_file", { path: "config.txt" }), { text: "Done." });
    expect(answers(await turn("Read"))).toEqual(["Done."]);
    const { systemPrompt, eagerMcpServers } = readSetup();
    expect(eagerMcpServers).toEqual(["mh"]);
    expect(systemPrompt.append).toStartWith("SYSTEM RULES");
    expect(systemPrompt.append).toContain("mcp_mh_*");
    expect(systemPrompt.append).not.toContain("- unfold:");
    expect(vendor.spawns).toEqual([["acp"]]);
  });

  test.each(["1.5.9", "1.4.30"])("sends the tool schemas to agy %s", async (version) => {
    vendor = new FakeAgy();
    (vendor as FakeAgy).version = version;
    openLane("agy");
    vendor.play(call("read_file", { path: "config.txt" }), { text: "Done." });
    expect(answers(await turn("Read"))).toEqual(["Done."]);
    const { systemPrompt, eagerMcpServers } = readSetup();
    expect(eagerMcpServers).toBeUndefined();
    expect(systemPrompt.append).toContain("- unfold:");
  });

  test("delivers a result as a prompt once agy would have timed the call out", async () => {
    start("agy", { callHoldMs: 20 });
    vendor.play(call("run_shell", { command: "sleep 0.2; echo finished" }), { text: "Done." });
    expect(answers(await turn("Slow job"))).toEqual(["Done."]);
    expect(lastInput()).toContain("<harness_tool_results>");
    expect(lastInput()).toContain("finished");
    expect(new Set(sessionsSeen()).size).toBe(1);
  });

  test("counts usage per request, not per prompt", async () => {
    start("agy");
    vendor.play(call("read_file", { path: "config.txt" }), { text: "Done." });
    await turn("Read");
    expect(wired.telemetry.getSummary()).toMatchObject({
      requestCount: 2,
      totalInputUncached: 2_000,
      totalCacheRead: 10_000,
      totalOutputTokens: 20,
    });
    expect(lane().estimatedTokens).toBe(6_002);
  });

  test("explains a missing sign-in", async () => {
    start("agy");
    (vendor as FakeAgy).isSignedOut = true;
    const [error] = errors(await turn("Hello"));
    expect(error).toMatchObject({ code: "cli_auth_required", retryable: false });
    expect(error!.message).toContain('Run "agy" once interactively');
  });
});

test("asks claude for the cache lifetime of the lane", async () => {
  vendor = new FakeClaude();
  const binaryPath = installFakeBinary(root, "claude-bin");
  const lifetimeWith = async (cacheRetention?: "5m" | "1h") => {
    const adapter = createClaudeCliAdapter({
      cwd: root,
      binaryPath,
      spawnImpl: vendor.spawnImpl,
      modelId: "claude-haiku-5-5",
      cacheRetention,
      env: {},
    });
    vendor.play({ text: "Hi." });
    wired = createWiredApiLane({
      projectRoot: root,
      baseDir: path.join(root, ".home"),
      sessionId: `cache-${cacheRetention}`,
      adapter,
      permissions: new AllowAllPermissionPolicy(),
    });
    await turn("Hello");
    lane().close();
    await wired.store.close();
    return [vendor.environments.at(-1)!["CLAUDE_CODE_PROMPT_CACHE_TTL"], adapter.profile.defaultTtlMs];
  };
  expect(await lifetimeWith()).toEqual([undefined, 3_600_000]);
  expect(await lifetimeWith("5m")).toEqual(["5m", 300_000]);
});

test("restarts claude with the new --effort flag when effort changes mid-session", async () => {
  start("claude");
  vendor.play({ text: "First." }, { text: "Second." });
  await turn("One");
  lane().setEffort("low");
  await turn("Two");
  expect(vendor.spawns).toHaveLength(2);
  expect(vendor.spawns[0]).toContain("--effort");
  expect(vendor.spawns[0]![vendor.spawns[0]!.indexOf("--effort") + 1]).toBe("high");
  expect(vendor.spawns[1]![vendor.spawns[1]!.indexOf("--effort") + 1]).toBe("low");
  expect(sessionsSeen()[1]).toBe(sessionsSeen()[0]!);
});
