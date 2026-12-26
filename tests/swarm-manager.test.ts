import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ToolArgumentError, ToolSet } from "../src/api-lane/toolset.js";
import { type TermCaps } from "../src/cli/ui/caps.js";
import { renderSwarmBoardScreen, renderSwarmStatus } from "../src/cli/ui/swarm-board.js";
import { FileSessionStore } from "../src/core/session-store.js";
import type { Clock, Lane, LaneEvent, PermissionDecision, PermissionPolicy, SessionRecord, SessionStore } from "../src/core/types.js";
import { loadAgentDefinitions } from "../src/customize/agents.js";
import { AgentManager, type AgentHost, type AgentRuntime } from "../src/runtime/agents.js";
import { NoticeBoard } from "../src/runtime/notices.js";
import {
  COORDINATOR_NAME,
  SWARM_STATE_FILENAME,
  SwarmManager,
  buildCoordinatorGuidance,
  buildWorkerGuidance,
  validateSwarmMemberName,
  type SwarmTarget,
  type SwarmWorkerHandle,
  type SwarmWorkerLaunch,
} from "../src/runtime/swarm.js";
import { createSwarmTools } from "../src/runtime/swarm-tools.js";

function makePlainCaps(columns: number, rows: number): TermCaps {
  return {
    isTTY: false,
    color: false,
    truecolor: false,
    cursor: false,
    plain: true,
    unicode: false,
    motion: false,
    pixels: false,
    theme: "none",
    columns,
    rows,
  };
}

function makeFakeClock(initialMs = Date.parse("2026-12-26T12:00:00.000Z")): Clock & { advance(ms: number): void } {
  let now = initialMs;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function initGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, stdio: "ignore" });
  writeFileSync(path.join(repoDir, "README.md"), "# test\n");
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir, stdio: "ignore" });
}

function branchExists(repoDir: string, branch: string): boolean {
  try {
    execFileSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
      cwd: repoDir,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function makeAllowPolicy(): PermissionPolicy {
  return { check: async () => "allow" };
}

function makeDenyPolicy(): PermissionPolicy {
  return { check: async () => "deny" };
}

interface FakeWorker {
  launch: SwarmWorkerLaunch;
  wakes: Array<{ message: string; target?: SwarmTarget }>;
  switches: SwarmTarget[];
  aborted: boolean;
  parked: boolean;
  finish: () => void;
  handle: SwarmWorkerHandle;
}

function createFakeSpawner() {
  const workers = new Map<string, FakeWorker>();
  const launches: SwarmWorkerLaunch[] = [];

  const spawnWorker = async (launch: SwarmWorkerLaunch): Promise<SwarmWorkerHandle> => {
    launches.push(launch);
    let resolveFinish = (): void => undefined;
    const finished = new Promise<void>((resolve) => {
      resolveFinish = resolve;
    });
    const worker: FakeWorker = {
      launch,
      wakes: [],
      switches: [],
      aborted: false,
      parked: false,
      finish: () => resolveFinish(),
      handle: {
        agentId: `fake_${launch.member.name}`,
        sessionId: launch.sessionId ?? `sess_${launch.member.name}`,
        finished,
        abort: () => {
          worker.aborted = true;
          resolveFinish();
        },
        wake: async (message, target) => {
          worker.wakes.push({ message, target });
          let nextResolve = (): void => undefined;
          worker.handle.finished = new Promise<void>((resolve) => {
            nextResolve = resolve;
          });
          worker.finish = () => nextResolve();
        },
        switchTarget: async (target) => {
          worker.switches.push(target);
        },
        park: () => {
          worker.parked = true;
        },
        unpark: () => {
          worker.parked = false;
        },
      },
    };
    workers.set(launch.member.name, worker);
    return worker.handle;
  };

  return { workers, launches, spawnWorker };
}

async function flushMicrotasks(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe("SwarmManager", () => {
  let tmpRoot: string;
  let repoRoot: string;
  let baseDir: string;
  let store: FileSessionStore;
  let clock: ReturnType<typeof makeFakeClock>;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(tmpdir(), "mh-swarm-"));
    repoRoot = path.join(tmpRoot, "repo");
    baseDir = path.join(tmpRoot, "state");
    initGitRepo(repoRoot);
    clock = makeFakeClock();
    store = FileSessionStore.open({
      projectRoot: repoRoot,
      baseDir,
      sessionId: "coord_sess",
      clock,
      fsync: false,
    });
  });

  afterEach(async () => {
    await store.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("validates member names and rejects reserved, uppercase, overlong, and colliding names", async () => {
    expect(validateSwarmMemberName("worker-1")).toBe("worker-1");
    expect(validateSwarmMemberName("a")).toBe("a");
    expect(() => validateSwarmMemberName("all")).toThrow(/reserved/);
    expect(() => validateSwarmMemberName("coordinator")).toThrow(/reserved/);
    expect(() => validateSwarmMemberName("coordinator-2")).toThrow(/reserved/);
    expect(() => validateSwarmMemberName("Upper")).toThrow(/Invalid/);
    expect(() => validateSwarmMemberName("-bad")).toThrow(/Invalid/);
    expect(() => validateSwarmMemberName("a".repeat(25))).toThrow(/Invalid/);

    const spawner = createFakeSpawner();
    const mgr = new SwarmManager({
      store,
      clock,
      fsync: false,
      spawnWorker: spawner.spawnWorker,
    });
    mgr.activate({ title: "Validation", coordinatorTarget: { lane: "sim", modelId: "m1" } });

    await expect(
      mgr.addWorker({
        actor: COORDINATOR_NAME,
        name: "dup",
        brief: "conflict",
        n: 2,
        tasks: ["a", "b"],
      }),
    ).rejects.toThrow(/both n > 1 and tasks/);

    await expect(
      mgr.addWorker({
        actor: COORDINATOR_NAME,
        name: "a".repeat(23),
        brief: "suffix overflows 24",
        n: 2,
      }),
    ).rejects.toThrow(/Invalid swarm member name/);

    await mgr.addWorker({ actor: COORDINATOR_NAME, name: "alpha", brief: "first" });
    await mgr.killWorker({ actor: COORDINATOR_NAME, name: "alpha" });
    await expect(
      mgr.addWorker({ actor: COORDINATOR_NAME, name: "alpha", brief: "reuse killed" }),
    ).rejects.toThrow(/already exists/);

    await mgr.close();
  });

  test("full end-to-end lifecycle: channels, add (n/tasks/share), wait, switch model, kill, and UI picture", async () => {
    const spawner = createFakeSpawner();
    const coordWakes: number[] = [];
    const coordSwitches: SwarmTarget[] = [];

    const mgr = new SwarmManager({
      store,
      clock,
      fsync: false,
      spawnWorker: spawner.spawnWorker,
      listModels: () => [
        { lane: "anthropic", modelId: "claude-sonnet-5-6", label: "Sonnet" },
        { lane: "gemini", modelId: "gemini-4-neon", label: "Gemini" },
      ],
      resolveTarget: ({ lane, model, current }) => ({
        lane: lane ?? current?.lane ?? "anthropic",
        modelId: model ?? current?.modelId ?? "claude-sonnet-5-6",
      }),
      onWakeCoordinator: (msgs) => {
        for (const m of msgs) coordWakes.push(m.seq);
      },
      onSwitchCoordinator: (target) => {
        coordSwitches.push(target);
      },
    });

    const activated = mgr.activate({
      title: "Build Feature X",
      coordinatorTarget: { lane: "anthropic", modelId: "claude-sonnet-5-6" },
    });
    expect(activated.active).toBe(true);
    expect(mgr.isActive()).toBe(true);
    expect(mgr.setTitle({ actor: COORDINATOR_NAME, title: "Feature X v2" }).title).toBe("Feature X v2");

    // Create channel #api
    const createdCh = mgr.channelOp({
      actor: COORDINATOR_NAME,
      op: "create",
      channel: "api",
      topic: "API contract",
    });
    expect(createdCh.channel?.name).toBe("api");

    // Spawn single worker with persistent git worktree on #api
    const [wtWorker] = await mgr.addWorker({
      actor: COORDINATOR_NAME,
      name: "backend",
      brief: "Implement /api endpoint",
      workspace: "share",
      channels: ["api"],
    });
    expect(wtWorker!.workspaceMode).toBe("share");
    expect(wtWorker!.worktree?.branch).toMatch(/^swarm-backend-[0-9a-f]{8}$/);
    expect(existsSync(wtWorker!.worktree!.path)).toBe(true);
    expect(wtWorker!.channels).toEqual(["api"]);
    expect(spawner.workers.get("backend")!.launch.projectRoot).toBe(wtWorker!.worktree!.path);
    expect(spawner.workers.get("backend")!.launch.prompt).toContain(buildWorkerGuidance(wtWorker!));
    expect(buildCoordinatorGuidance("Feature X v2")).toContain("swarm_wait");

    // Spawn sharded tasks worker group
    const shards = await mgr.addWorker({
      actor: COORDINATOR_NAME,
      name: "shard",
      brief: "Audit files",
      tasks: ["auth/", "billing/"],
      channels: ["api"],
    });
    expect(shards.map((m) => m.name)).toEqual(["shard-1", "shard-2"]);
    expect(shards.every((m) => m.groupPrefix === "shard")).toBe(true);
    expect(spawner.workers.get("shard-1")!.launch.brief).toContain("Your slice: auth/");
    expect(spawner.workers.get("shard-2")!.launch.brief).toContain("Your slice: billing/");

    // Spawn homogeneous n=2 worker group
    const clones = await mgr.addWorker({
      actor: COORDINATOR_NAME,
      name: "chk",
      brief: "Double-check edge cases",
      n: 2,
    });
    expect(clones.map((m) => m.name)).toEqual(["chk-1", "chk-2"]);

    // Verify cannot switch model while worker is actively working
    await expect(
      mgr.switchModel({ actor: COORDINATOR_NAME, name: "backend", model: "gemini-4-neon" }),
    ).rejects.toThrow(/while working/);

    // Worker backend finishes turn -> transitions to waiting
    spawner.workers.get("backend")!.finish();
    await flushMicrotasks();
    expect(mgr.status().members.find((m) => m.name === "backend")!.state).toBe("waiting");

    // Switch model while waiting preserves sessionId and posts switch notice
    const [switched] = await mgr.switchModel({
      actor: COORDINATOR_NAME,
      name: "backend",
      lane: "gemini",
      model: "gemini-4-neon",
    });
    expect(switched!.lane).toBe("gemini");
    expect(switched!.model).toBe("gemini-4-neon");
    expect(spawner.workers.get("backend")!.switches).toEqual([{ lane: "gemini", modelId: "gemini-4-neon" }]);
    expect(spawner.workers.get("backend")!.wakes.length).toBe(1);

    // Coordinator switches self
    await mgr.switchModel({ actor: COORDINATOR_NAME, lane: "gemini", model: "gemini-4-neon" });
    expect(coordSwitches).toEqual([{ lane: "gemini", modelId: "gemini-4-neon" }]);

    // Reactive swarm_wait on shard-1: should ignore unrelated #main post and wake on @#api
    const headBeforeWait = mgr.status().headSeq;
    const waitPromise = mgr.waitBoard({
      actor: "shard-1",
      since: headBeforeWait,
      mentionsOnly: true,
    });
    await flushMicrotasks();
    expect(mgr.status().members.find((m) => m.name === "shard-1")!.state).toBe("waiting");
    expect(spawner.workers.get("shard-1")!.parked).toBe(true);

    // Unrelated post does NOT wake shard-1
    mgr.postMessage({ actor: "backend", text: "just chatter on main", channel: "main" });
    await flushMicrotasks();
    expect(mgr.status().members.find((m) => m.name === "shard-1")!.state).toBe("waiting");

    // Channel mention @#api wakes shard-1 reactively (and does NOT double-wake via handle.wake!)
    const wakeMsg = mgr.postMessage({
      actor: "backend",
      text: "@#api contract updated v2",
      channel: "api",
    });
    const received = await waitPromise;
    expect(received.some((m) => m.seq === wakeMsg.seq)).toBe(true);
    expect(spawner.workers.get("shard-1")!.wakes.length).toBe(0);
    expect(spawner.workers.get("shard-1")!.parked).toBe(false);
    expect(mgr.status().members.find((m) => m.name === "shard-1")!.state).toBe("working");

    // Mentioning @coordinator while coordinator is waiting triggers onWakeCoordinator
    mgr.setCoordinatorState("waiting");
    const userMsg = mgr.postMessage({ actor: "user", text: "@coordinator user check-in" });
    expect(userMsg.agent).toBe("user");
    expect(coordWakes).toContain(userMsg.seq);
    const doneMsg = mgr.postMessage({ actor: "backend", text: "@coordinator [done] ready" });
    expect(coordWakes).toContain(doneMsg.seq);
    mgr.setCoordinatorState("working");

    // Verify getBoardPicture matches UI renderer cleanly
    const picture = mgr.getBoardPicture("api", 0, "draft");
    expect(picture.title).toBe("Feature X v2");
    expect(picture.activeChannel).toBe("api");
    expect(picture.members.some((m) => m.workspaceBranch === wtWorker!.worktree!.branch)).toBe(true);
    const screen = renderSwarmBoardScreen(picture, makePlainCaps(100, 30), 100, 30);
    expect(screen.lines.length).toBe(30);
    const statusText = renderSwarmStatus(picture, makePlainCaps(100, 30));
    expect(statusText).toContain("Feature X v2");
    expect(statusText).toContain("backend");

    // Kill backend preserving branch by default
    const wtBranch = wtWorker!.worktree!.branch;
    const wtPath = wtWorker!.worktree!.path;
    await mgr.killWorker({ actor: COORDINATOR_NAME, name: "backend" });
    expect(existsSync(wtPath)).toBe(false);
    expect(branchExists(repoRoot, wtBranch)).toBe(true);

    // Kill group by base name
    const killedGroup = await mgr.killWorker({ actor: COORDINATOR_NAME, name: "chk" });
    expect(killedGroup.map((m) => m.name)).toEqual(["chk-1", "chk-2"]);

    // Verify deleteBranch: true removes the swarm-* branch too
    const [tempWt] = await mgr.addWorker({
      actor: COORDINATOR_NAME,
      name: "temp",
      brief: "ephemeral branch",
      workspace: "share",
    });
    expect(branchExists(repoRoot, tempWt!.worktree!.branch)).toBe(true);
    await mgr.killWorker({ actor: COORDINATOR_NAME, name: "temp", deleteBranch: true });
    expect(branchExists(repoRoot, tempWt!.worktree!.branch)).toBe(false);

    // File permissions check
    const mode = statSync(mgr.statePath).mode & 0o777;
    expect(mode).toBe(0o600);

    await mgr.close();
  });

  test("fork worker inherits source member session records via forkSession", async () => {
    // Seed coordinator session with a distinctive record
    store.append({
      kind: "turn_start",
      laneId: "sim_1",
      turn: "t1",
      text: "REMEMBER_SECRET_42",
    });

    const spawner = createFakeSpawner();
    const mgr = new SwarmManager({
      store,
      clock,
      fsync: false,
      spawnWorker: spawner.spawnWorker,
    });
    mgr.activate({ coordinatorTarget: { lane: "sim", modelId: "m1" } });

    const [forked] = await mgr.addWorker({
      actor: COORDINATOR_NAME,
      name: "clone",
      brief: "Continue with full history",
      fork: COORDINATOR_NAME,
    });

    expect(forked!.sessionId).toBeDefined();
    expect(spawner.workers.get("clone")!.launch.sessionId).toBe(forked!.sessionId);

    // Open forked session store and confirm inherited records + forkedFrom metadata
    const forkedStore = FileSessionStore.open({
      projectRoot: repoRoot,
      baseDir,
      sessionId: forked!.sessionId!,
      clock,
      fsync: false,
    });
    const records: readonly SessionRecord[] = forkedStore.getRecords();
    const init = records[0]!;
    expect(init.kind).toBe("session_init");
    if (init.kind === "session_init") {
      expect(init.forkedFrom?.sessionId).toBe(store.sessionId);
    }
    expect(records.some((r) => r.kind === "turn_start" && r.text === "REMEMBER_SECRET_42")).toBe(true);

    // Fork from the worker itself (worker -> worker fork)
    const [grandchild] = await mgr.addWorker({
      actor: COORDINATOR_NAME,
      name: "clone2",
      brief: "Branch from clone",
      fork: "clone",
    });
    const gcStore = FileSessionStore.open({
      projectRoot: repoRoot,
      baseDir,
      sessionId: grandchild!.sessionId!,
      clock,
      fsync: false,
    });
    const gcInit = gcStore.getRecords()[0]!;
    expect(gcInit.kind === "session_init" && gcInit.forkedFrom?.sessionId).toBe(forked!.sessionId);

    await gcStore.close();
    await forkedStore.close();
    await mgr.close();
  });

  test("enforces role permissions for title, kill, model switch, channels, and helper inheritance", async () => {
    const spawner = createFakeSpawner();
    const mgr = new SwarmManager({
      store,
      clock,
      fsync: false,
      spawnWorker: spawner.spawnWorker,
    });
    mgr.activate({ title: "RBAC", coordinatorTarget: { lane: "sim", modelId: "m1" } });
    mgr.channelOp({ actor: COORDINATOR_NAME, op: "create", channel: "design" });

    await mgr.addWorker({ actor: COORDINATOR_NAME, name: "alice", brief: "A", channels: ["design"] });
    await mgr.addWorker({ actor: COORDINATOR_NAME, name: "bob", brief: "B" });
    spawner.workers.get("alice")!.finish();
    spawner.workers.get("bob")!.finish();
    await flushMicrotasks();

    // Worker cannot set title
    expect(() => mgr.setTitle({ actor: "alice", title: "Hijack" })).toThrow(/Only coordinator/);
    // Worker cannot kill coordinator or sibling
    await expect(mgr.killWorker({ actor: "alice", name: COORDINATOR_NAME })).rejects.toThrow(/Cannot kill coordinator/);
    await expect(mgr.killWorker({ actor: "alice", name: "bob" })).rejects.toThrow(/only kill helpers it added/);
    // Worker cannot switch coordinator or sibling
    await expect(mgr.switchModel({ actor: "alice", name: COORDINATOR_NAME, model: "m2" })).rejects.toThrow(/Only coordinator/);
    await expect(mgr.switchModel({ actor: "alice", name: "bob", model: "m2" })).rejects.toThrow(/only switch itself or helpers/);
    // Worker cannot subscribe sibling or archive coordinator's channel
    expect(() =>
      mgr.channelOp({ actor: "alice", op: "subscribe", channel: "design", name: "bob" }),
    ).toThrow(/cannot subscribe/);
    expect(() =>
      mgr.channelOp({ actor: "alice", op: "archive", channel: "design" }),
    ).toThrow(/Only coordinator/);

    // Worker CAN add helper (inherits alice's channels), manage it, switch its model, and kill it
    const [helper] = await mgr.addWorker({ actor: "alice", name: "alice-sub", brief: "Subtask" });
    expect(helper!.addedBy).toBe("alice");
    expect(helper!.channels).toEqual(["design"]);
    spawner.workers.get("alice-sub")!.finish();
    await flushMicrotasks();

    await mgr.switchModel({ actor: "alice", name: "alice-sub", model: "m2" });
    expect(mgr.status().members.find((m) => m.name === "alice-sub")!.model).toBe("m2");
    await mgr.killWorker({ actor: "alice", name: "alice-sub" });
    expect(mgr.status().members.find((m) => m.name === "alice-sub")!.state).toBe("killed");

    // Coordinator can unsubscribe worker and archive channel
    const unsub = mgr.channelOp({ actor: COORDINATOR_NAME, op: "unsubscribe", channel: "design", name: "alice" });
    expect(unsub.member!.channels).toEqual([]);
    const arch = mgr.channelOp({ actor: COORDINATOR_NAME, op: "archive", channel: "design" });
    expect(arch.channel!.archived).toBe(true);

    await mgr.close();
  });

  test("persists state and revives stopped worker when mentioned after reload", async () => {
    const spawner1 = createFakeSpawner();
    const mgr1 = new SwarmManager({
      store,
      clock,
      fsync: false,
      spawnWorker: spawner1.spawnWorker,
    });
    mgr1.activate({ title: "Reload Test", coordinatorTarget: { lane: "sim", modelId: "m1" } });
    await mgr1.addWorker({ actor: COORDINATOR_NAME, name: "worker-a", brief: "Initial task" });
    await mgr1.close();

    // Simulate reload with raw "working" state persisted on disk
    const raw = JSON.parse(readFileSync(mgr1.statePath, "utf8"));
    raw.members.find((m: { name: string }) => m.name === "worker-a").state = "working";
    writeFileSync(mgr1.statePath, JSON.stringify(raw, null, 2));

    const spawner2 = createFakeSpawner();
    const mgr2 = new SwarmManager({
      store,
      clock,
      fsync: false,
      spawnWorker: spawner2.spawnWorker,
    });
    expect(mgr2.isActive()).toBe(true);
    expect(mgr2.status().title).toBe("Reload Test");
    expect(mgr2.status().members.find((m) => m.name === "worker-a")!.state).toBe("stopped");
    expect(mgr2.status().members.find((m) => m.name === "coordinator")!.state).toBe("stopped");

    // Mentioning the stopped worker revives it automatically
    mgr2.postMessage({ actor: COORDINATOR_NAME, text: "@worker-a please resume phase 2" });
    await flushMicrotasks(10);

    expect(spawner2.launches.length).toBe(1);
    expect(spawner2.launches[0]!.isRevival).toBe(true);
    expect(spawner2.launches[0]!.brief).toContain("please resume phase 2");
    expect(mgr2.status().members.find((m) => m.name === "worker-a")!.state).toBe("working");

    // State file exists and has 0600 permissions
    expect(existsSync(path.join(store.sessionDir, SWARM_STATE_FILENAME))).toBe(true);
    expect(statSync(mgr2.statePath).mode & 0o777).toBe(0o600);

    await mgr2.close();
  });

  test("stall monitor fires once on quiet stall, rate-limits, and stays silent after [done]", async () => {
    const spawner = createFakeSpawner();
    const mgr = new SwarmManager({
      store,
      clock,
      fsync: false,
      stallTimeoutMs: 60_000,
      enableStallTimer: false,
      spawnWorker: spawner.spawnWorker,
    });
    mgr.activate({ title: "Stall Test", coordinatorTarget: { lane: "sim", modelId: "m1" } });
    await mgr.addWorker({ actor: COORDINATOR_NAME, name: "idle-w", brief: "work" });

    // While worker is actively working, never stalls
    clock.advance(120_000);
    expect(mgr.checkStall()).toBeUndefined();

    // Finish turn -> waiting, while coordinator is still working -> no false stall alert
    spawner.workers.get("idle-w")!.finish();
    await flushMicrotasks();
    clock.advance(120_000);
    expect(mgr.checkStall()).toBeUndefined();

    // Coordinator transitions to waiting -> now quiet period starts
    mgr.setCoordinatorState("waiting");
    clock.advance(59_000);
    expect(mgr.checkStall()).toBeUndefined();

    // Past timeout -> posts ONE stall alert
    clock.advance(2_000);
    const alert = mgr.checkStall();
    expect(alert).toBeDefined();
    expect(alert!.text).toContain("@coordinator [stall]");
    expect(alert!.text).toContain("idle-w(waiting)");

    // Repeated checks during same quiet period -> rate-limited
    clock.advance(120_000);
    expect(mgr.checkStall()).toBeUndefined();

    // Toggle monitor off -> stays silent even after new message and timeout
    mgr.setMonitorEnabled(false);
    mgr.postMessage({ actor: COORDINATOR_NAME, text: "anyone there?" });
    clock.advance(120_000);
    expect(mgr.checkStall()).toBeUndefined();

    // Re-enable and post [done] -> stays silent
    mgr.setMonitorEnabled(true);
    mgr.postMessage({ actor: COORDINATOR_NAME, text: "@coordinator [done] all finished" });
    clock.advance(120_000);
    expect(mgr.checkStall()).toBeUndefined();

    await mgr.close();
  });

  test("all 4 swarm tools validate arguments, check permissions, and work end-to-end", async () => {
    const spawner = createFakeSpawner();
    const mgr = new SwarmManager({
      store,
      clock,
      fsync: false,
      spawnWorker: spawner.spawnWorker,
      listModels: () => [{ lane: "sim", modelId: "m1", label: "Sim" }],
    });
    mgr.activate({ title: "Tool Test", coordinatorTarget: { lane: "sim", modelId: "m1" } });

    const coordTools = createSwarmTools({
      manager: mgr,
      memberName: COORDINATOR_NAME,
      permissions: makeAllowPolicy(),
    });
    expect(coordTools.map((t) => t.definition.name)).toEqual([
      "swarm",
      "post_message",
      "read_board",
      "swarm_wait",
    ]);

    const byName = new Map(coordTools.map((t) => [t.definition.name, t]));
    const ctx = { toolCallId: "tc_1" };

    // title, models, status, channel create/list
    expect((await byName.get("swarm")!.execute({ action: "title", title: "Tools v2" }, ctx)).rawText).toContain("Tools v2");
    expect((await byName.get("swarm")!.execute({ action: "models" }, ctx)).rawText).toContain("sim:m1");
    expect((await byName.get("swarm")!.execute({ action: "channel", op: "create", channel: "qa", topic: "QA" }, ctx)).rawText).toContain("#qa");
    expect((await byName.get("swarm")!.execute({ action: "channel", op: "list" }, ctx)).rawText).toContain("#qa");

    // add + subscribe + post_message + read_board
    const addRes = await byName.get("swarm")!.execute(
      { action: "add", name: "tester", brief: "Run checks", channels: ["qa"] },
      ctx,
    );
    expect(addRes.isError).toBe(false);
    expect(addRes.rawText).toContain("tester");

    const postRes = await byName.get("post_message")!.execute({ text: "hello @tester", channel: "qa" }, ctx);
    expect(postRes.rawText).toContain("to #qa");

    const readRes = await byName.get("read_board")!.execute({ since: 0, limit: 10 }, ctx);
    expect(readRes.rawText).toContain("hello @tester");

    const statusRes = await byName.get("read_board")!.execute({ status: true }, ctx);
    expect(statusRes.rawText).toContain("Tools v2");

    // swarm_wait returns immediately when matching message already exists after since
    const testerTools = createSwarmTools({
      manager: mgr,
      memberName: "tester",
      permissions: makeAllowPolicy(),
    });
    const testerWait = testerTools.find((t) => t.definition.name === "swarm_wait")!;
    const waited = await testerWait.execute({ since: 0, mentions_only: true }, ctx);
    expect(waited.isError).toBe(false);
    expect(waited.rawText).toContain("hello @tester");

    // Permission deny blocks swarm add
    const deniedTools = createSwarmTools({
      manager: mgr,
      memberName: COORDINATOR_NAME,
      permissions: makeDenyPolicy(),
    });
    const deniedAdd = await deniedTools[0]!.execute(
      { action: "add", name: "blocked", brief: "nope" },
      ctx,
    );
    expect(deniedAdd.isError).toBe(true);
    expect(deniedAdd.rawText).toContain("Permission denied");

    // Argument validation rejects invalid action, since, tasks, workspace
    await expect(byName.get("swarm")!.execute({ action: "bogus" }, ctx)).rejects.toThrow(ToolArgumentError);
    await expect(byName.get("swarm")!.execute({ action: "add", name: "x", brief: "y", workspace: "nope" }, ctx)).rejects.toThrow(ToolArgumentError);
    await expect(byName.get("swarm_wait")!.execute({ since: -1 }, ctx)).rejects.toThrow(ToolArgumentError);
    await expect(byName.get("read_board")!.execute({ seqs: ["bad"] }, ctx)).rejects.toThrow(ToolArgumentError);

    // Works through ToolSet error wrapper
    const toolSet = new ToolSet({
      core: { execute: async () => ({ rawText: "", isError: false }) },
      coreDefinitions: [],
      extensions: () => coordTools,
    });
    const badResult = await toolSet.execute({ id: "c1", name: "swarm", args: { action: "invalid" } });
    expect(badResult.isError).toBe(true);
    expect(badResult.rawText).toContain("action must be one of");

    // Kill via tool
    const killRes = await byName.get("swarm")!.execute({ action: "kill", name: "tester" }, ctx);
    expect(killRes.rawText).toContain("Killed 1 worker: tester");

    await mgr.close();
  });

  test("AgentManager hooks: park frees concurrency slot and switchTarget preserves session history", async () => {
    const notices = new NoticeBoard();
    const openedTargets: Array<{ sessionId: string; lane: string; modelId: string }> = [];
    const releases = new Map<string, () => void>();

    const host: AgentHost<AgentRuntime> = {
      lanes: ["sim"],
      resolveTarget: (lane) => {
        const [provider = "sim", modelId = "m1"] = (lane ?? "sim:m1").split(":", 2);
        return { lane: provider, modelId };
      },
      mainTarget: () => ({ lane: "sim", modelId: "m1" }),
      createLane: ({ target, store: agentStore }): Lane => {
        openedTargets.push({ sessionId: agentStore.sessionId, lane: target.lane, modelId: target.modelId });
        return {
          id: `${target.lane}_1`,
          kind: "api",
          provider: target.lane,
          modelId: target.modelId,
          ttlMs: 60_000,
          contextBudgetTokens: 100_000,
          lastSeenSeq: 0,
          lastActiveAt: clock.now(),
          estimatedTokens: 0,
          warmth: () => "likely_warm",
          async *runTurn(_input, signal): AsyncIterable<LaneEvent> {
            await new Promise<void>((resolve) => {
              releases.set(agentStore.sessionId, resolve);
              signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            if (!signal?.aborted) {
              yield { type: "text", text: `ran on ${target.lane}:${target.modelId}` };
              yield { type: "turn_end", stopReason: "end_turn", lastSeq: agentStore.getLastSeq() };
            }
          },
        };
      },
      createPolicy: () => ({ check: async (): Promise<PermissionDecision> => "allow" }),
    };

    const { items: definitions } = loadAgentDefinitions({ workspace: repoRoot, homeDir: tmpRoot });
    const agentManager = new AgentManager({
      store,
      host,
      definitions,
      notices,
      baseDir,
      clock,
      createRuntime: () => ({
        notices: new NoticeBoard(),
        settle: async () => undefined,
        close: () => undefined,
      }),
    });

    // Start 8 agents (fills MAX_RUNNING_AGENTS)
    const ids: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      const view = await agentManager.start(
        { id: "main", depth: 0 },
        { description: `w${i}`, prompt: `p${i}`, sessionId: `sw_test_${i}`, projectRoot: repoRoot },
      );
      ids.push(view.id);
    }

    // 9th queues until one parks
    const ninth = await agentManager.start(
      { id: "main", depth: 0 },
      { description: "w8", prompt: "p8", sessionId: "sw_test_8", projectRoot: repoRoot },
    );
    expect(agentManager.find(ninth.id)!.status).toBe("queued");

    // Parking agent 0 immediately frees a concurrency slot -> 9th starts!
    agentManager.park(ids[0]!);
    await flushMicrotasks(10);
    expect(agentManager.find(ninth.id)!.status).toBe("running");

    // Finish agent 0 and agent 1, then switch agent 0's target while idle -> preserves sessionId on wake!
    releases.get("sw_test_0")?.();
    releases.get("sw_test_1")?.();
    await agentManager.wait({ id: "__w__", depth: 0 }, [ids[0]!, ids[1]!]);
    const opensBeforeWake = openedTargets.length;
    releases.delete("sw_test_0");
    await agentManager.switchTarget(ids[0]!, { lane: "gemini", modelId: "gemini-4-neon" });
    await agentManager.wake(ids[0]!, "resume after switch");
    for (let i = 0; i < 100 && !releases.has("sw_test_0"); i += 1) {
      await Bun.sleep(2);
    }
    expect(openedTargets.length).toBeGreaterThan(opensBeforeWake);
    releases.get("sw_test_0")?.();
    await agentManager.wait({ id: "__w__", depth: 0 }, [ids[0]!]);

    expect(
      openedTargets.some(
        (t) => t.sessionId === "sw_test_0" && t.lane === "gemini" && t.modelId === "gemini-4-neon",
      ),
    ).toBe(true);

    // Finish remaining
    for (const release of releases.values()) release();
    await agentManager.close();
  });
});
