import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CacheSimAdapter } from "../src/api-lane/adapters/cache-sim.js";
import { createWiredApiLane, getSessionServices } from "../src/api-lane/factory.js";
import { createCompleter } from "../src/cli/complete.js";
import { PLAN_MODE_PROMPT_PREFIX, PlanModeController } from "../src/cli/plan-mode.js";
import { ReplSession } from "../src/cli/repl.js";
import { detectTermCaps } from "../src/cli/ui/caps.js";
import { renderFooter, type FooterState } from "../src/cli/ui/footer.js";
import { renderTrunkFooter } from "../src/cli/ui/trunk.js";
import { buildSessionTree, renderTree } from "../src/cli/ui/tree.js";
import { RulePermissionPolicy } from "../src/core/permission-policy.js";
import { AllowAllPermissionPolicy } from "../src/core/permissions.js";
import { forkSession } from "../src/core/session-fork.js";
import { FileSessionStore } from "../src/core/session-store.js";
import type {
  AdapterRequest,
  PermissionRequest,
  SessionInitRecord,
} from "../src/core/types.js";
import { executeUnfold } from "../src/core/unfold.js";
import { createSessionTool, type PlannedChange } from "../src/runtime/session-tool.js";

const UTF8 = { LANG: "en_US.UTF-8", TERM: "xterm-256color" };
const plainCaps = (columns = 100) =>
  detectTermCaps({ stream: { isTTY: true, columns }, env: UTF8, plain: true });
const ttyCaps = (columns = 100) =>
  detectTermCaps({ stream: { isTTY: true, columns, rows: 24 }, env: UTF8 });

function listModes(dir: string): { path: string; mode: number; isDir: boolean }[] {
  const results: { path: string; mode: number; isDir: boolean }[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = statSync(full);
    const mode = stat.mode & 0o777;
    results.push({ path: full, mode, isDir: stat.isDirectory() });
    if (stat.isDirectory()) results.push(...listModes(full));
  }
  return results;
}

describe("forkSession", () => {
  let baseDir: string;
  let projectRoot: string;

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(tmpdir(), "mh-fork-"));
    projectRoot = path.join(baseDir, "repo");
    mkdirSync(projectRoot, { recursive: true });
  });

  afterEach(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  async function seedRichSession(sessionId = "orig_1") {
    const store = FileSessionStore.open({
      projectRoot,
      sessionId,
      baseDir,
      isGitRepo: false,
    });
    const services = getSessionServices(store);
    const outEntry = await services.artifacts.writeArtifact({
      kind: "output",
      view: "text",
      content: "alpha\nbeta\ngamma\ndelta\n",
      tool: "run_shell",
    });
    const brEntry = await services.artifacts.writeArtifact({
      kind: "branch",
      view: "text",
      content: "branch findings summary\n",
      refPrefix: "br",
    });

    // Save media + mock git-objects + nongit-originals + temp file that should be skipped
    const mediaBlock = services.media.save({
      mediaType: "image/png",
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]),
      name: "shot.png",
    });
    mkdirSync(path.join(store.sessionDir, "git-objects", "ab"), { recursive: true });
    writeFileSync(path.join(store.sessionDir, "git-objects", "ab", "cdef"), "objdata");
    mkdirSync(path.join(store.sessionDir, "nongit-originals", "snap_1"), { recursive: true });
    writeFileSync(path.join(store.sessionDir, "nongit-originals", "snap_1", "file.bak"), "orig");
    writeFileSync(path.join(store.sessionDir, "outputs", "out_99.partial"), "skipme");
    writeFileSync(path.join(store.sessionDir, "outputs", "scratch.tmp"), "skipme");

    store.append({
      kind: "lane_create",
      laneId: "sim_1",
      laneKind: "api",
      provider: "sim",
      modelId: "claude-sonnet-5-6",
      effort: "high",
      systemPrompt: "sys",
      toolsJson: "[]",
      ttlMs: 300_000,
      contextBudgetTokens: 100_000,
    });
    store.append({
      kind: "node_append",
      nodeId: "n_u1",
      parentId: null,
      laneId: "sim_1",
      epoch: 1,
      role: "user",
      irView: { role: "user", text: "first question" },
      rawProviderBlocks: [],
      provider: "sim",
      modelId: "claude-sonnet-5-6",
      toolCallIds: [],
    });
    store.append({ kind: "head_move", laneId: "sim_1", target: "trunk", nodeId: "n_u1", reason: "init" });
    store.append({ kind: "head_move", laneId: "sim_1", target: "active", nodeId: "n_u1", reason: "init" });
    store.append({
      kind: "turn_event",
      laneId: "sim_1",
      turnId: "t1",
      type: "user",
      text: "first question",
    });
    store.append({
      kind: "node_append",
      nodeId: "n_a1",
      parentId: "n_u1",
      laneId: "sim_1",
      epoch: 1,
      role: "assistant",
      irView: { role: "assistant", text: "first answer" },
      rawProviderBlocks: [],
      provider: "sim",
      modelId: "claude-sonnet-5-6",
      toolCallIds: [],
      artifactRefs: [outEntry.ref, brEntry.ref],
    });
    store.append({ kind: "head_move", laneId: "sim_1", target: "trunk", nodeId: "n_a1", reason: "reply" });
    store.append({ kind: "head_move", laneId: "sim_1", target: "active", nodeId: "n_a1", reason: "reply" });
    store.append({
      kind: "turn_event",
      laneId: "sim_1",
      turnId: "t1",
      type: "turn_end",
      text: "end_turn",
    });

    return { store, outEntry, brEntry, mediaBlock };
  }

  test("forks an active session with private permissions, copied subdirs, unfoldable artifacts, and intact tree", async () => {
    const { store, outEntry, brEntry, mediaBlock } = await seedRichSession();
    const origLogBefore = readFileSync(path.join(store.sessionDir, "session.jsonl"), "utf8");

    const forked = forkSession({ sourceStore: store, newSessionId: "exp-branch" });
    expect(forked.sessionId).toBe("exp-branch");
    expect(forked.sourceSessionId).toBe("orig_1");
    expect(forked.forkedAtSeq).toBe(store.getLastSeq());
    expect(forked.copiedDirs.sort()).toEqual([
      "branches",
      "git-objects",
      "media",
      "nongit-originals",
      "outputs",
    ]);

    // Source session must remain untouched
    expect(readFileSync(path.join(store.sessionDir, "session.jsonl"), "utf8")).toBe(origLogBefore);

    // Permissions: 0700 dirs, 0600 files
    expect(statSync(forked.sessionDir).mode & 0o777).toBe(0o700);
    for (const item of listModes(forked.sessionDir)) {
      expect(item.mode).toBe(item.isDir ? 0o700 : 0o600);
    }

    // Temp files skipped
    expect(existsSync(path.join(forked.sessionDir, "outputs", "out_99.partial"))).toBe(false);
    expect(existsSync(path.join(forked.sessionDir, "outputs", "scratch.tmp"))).toBe(false);

    // Copied media / git-objects / nongit-originals present
    expect(existsSync(path.join(forked.sessionDir, mediaBlock.ref))).toBe(true);
    expect(readFileSync(path.join(forked.sessionDir, "git-objects", "ab", "cdef"), "utf8")).toBe("objdata");
    expect(
      readFileSync(path.join(forked.sessionDir, "nongit-originals", "snap_1", "file.bak"), "utf8"),
    ).toBe("orig");

    // Reopen forked store independently
    const forkedStore = FileSessionStore.open({
      projectRoot,
      sessionId: forked.sessionId,
      baseDir,
      isGitRepo: false,
    });
    const init = forkedStore.getRecords()[0] as SessionInitRecord;
    expect(init.sessionId).toBe("exp-branch");
    expect(init.forkedFrom).toEqual({ sessionId: "orig_1", seq: store.getLastSeq() });
    expect(init.parentSessionId).toBeUndefined();

    // All seq numbers remain contiguous 1..N
    expect(forkedStore.getRecords().map((r) => r.seq)).toEqual(
      Array.from({ length: forkedStore.getRecords().length }, (_, i) => i + 1),
    );

    // Unfold works immediately on copied artifacts
    const forkedServices = getSessionServices(forkedStore);
    const outView = await executeUnfold(forkedServices.artifacts, { ref: outEntry.ref });
    expect(outView.content).toContain("beta");
    const brView = await executeUnfold(forkedServices.artifacts, { ref: brEntry.ref });
    expect(brView.content).toContain("branch findings summary");

    // Tree intact
    const treeText = renderTree(buildSessionTree(forkedStore, "sim_1"), { caps: plainCaps() });
    expect(treeText).toContain("sim_1");
    expect(treeText).toContain("first question");

    // Diverging writes in fork do not affect source, and vice versa
    const forkedExtra = await forkedServices.artifacts.writeArtifact({
      kind: "output",
      view: "text",
      content: "only in fork\n",
    });
    forkedStore.append({
      kind: "node_append",
      nodeId: "n_fork_only",
      parentId: "n_a1",
      laneId: "sim_1",
      epoch: 1,
      role: "user",
      irView: { role: "user", text: "fork divergence" },
      rawProviderBlocks: [],
      provider: "sim",
      modelId: "claude-sonnet-5-6",
      toolCallIds: [],
    });
    store.append({
      kind: "node_append",
      nodeId: "n_orig_only",
      parentId: "n_a1",
      laneId: "sim_1",
      epoch: 1,
      role: "user",
      irView: { role: "user", text: "orig divergence" },
      rawProviderBlocks: [],
      provider: "sim",
      modelId: "claude-sonnet-5-6",
      toolCallIds: [],
    });

    expect(store.getRecords().some((r) => r.kind === "node_append" && r.nodeId === "n_fork_only")).toBe(false);
    expect(forkedStore.getRecords().some((r) => r.kind === "node_append" && r.nodeId === "n_orig_only")).toBe(false);
    expect(existsSync(path.join(store.sessionDir, forkedExtra.relPath))).toBe(false);
    expect(existsSync(path.join(forkedStore.sessionDir, forkedExtra.relPath))).toBe(true);

    // Forking a fork updates forkedFrom to the immediate parent
    const nested = forkSession({ sourceStore: forkedStore, newSessionId: "exp-nested" });
    const nestedStore = FileSessionStore.open({ projectRoot, sessionId: nested.sessionId, baseDir });
    const nestedInit = nestedStore.getRecords()[0] as SessionInitRecord;
    expect(nestedInit.forkedFrom?.sessionId).toBe("exp-branch");

    await nestedStore.close();
    await forkedStore.close();
    await store.close();
  });

  test("works on a closed session and supports auto-generated IDs and custom sessionsRoot", async () => {
    const { store } = await seedRichSession("closed_src");
    await store.close();

    const customRoot = path.join(baseDir, "custom-forks");
    const forked = forkSession({ sourceStore: store, sessionsRoot: customRoot });
    expect(forked.sessionId).toMatch(/^fork_[0-9a-f]{16}$/);
    expect(path.dirname(forked.sessionDir)).toBe(customRoot);
    expect(existsSync(path.join(forked.sessionDir, "session.jsonl"))).toBe(true);
  });

  test("supports upToSeq truncation cleanly", async () => {
    const { store } = await seedRichSession("trunc_src");
    const firstHeadSeq = store
      .getRecords()
      .find((r) => r.kind === "head_move" && r.nodeId === "n_u1" && r.target === "active")!.seq;
    const totalBefore = store.getRecords().length;
    expect(firstHeadSeq).toBeLessThan(totalBefore);

    const forked = forkSession({
      sourceStore: store,
      newSessionId: "trunc_fork",
      upToSeq: firstHeadSeq,
    });
    expect(forked.forkedAtSeq).toBe(firstHeadSeq);
    expect(forked.recordCount).toBe(firstHeadSeq);

    const forkedStore = FileSessionStore.open({ projectRoot, sessionId: "trunc_fork", baseDir });
    const records = forkedStore.getRecords();
    expect(records.length).toBe(firstHeadSeq);
    expect((records[0] as SessionInitRecord).forkedFrom).toEqual({
      sessionId: "trunc_src",
      seq: firstHeadSeq,
    });
    expect(records.some((r) => r.kind === "node_append" && r.nodeId === "n_a1")).toBe(false);
    expect(store.getRecords().length).toBe(totalBefore);

    await forkedStore.close();
    await store.close();
  });

  test("rejects unsafe session IDs, collisions, and invalid upToSeq", async () => {
    const { store } = await seedRichSession("guard_src");
    for (const badId of ["", "..", "../evil", "a/b", "bad..id"]) {
      expect(() => forkSession({ sourceStore: store, newSessionId: badId })).toThrow(
        "Invalid session id",
      );
    }
    expect(() => forkSession({ sourceStore: store, newSessionId: "guard_src" })).toThrow(
      "already exists",
    );
    expect(() => forkSession({ sourceStore: store, upToSeq: 0 })).toThrow("Invalid upToSeq");
    expect(() => forkSession({ sourceStore: store, upToSeq: -3 })).toThrow("Invalid upToSeq");
    expect(() => forkSession({ sourceStore: store, upToSeq: 1.5 })).toThrow("Invalid upToSeq");
    await store.close();
  });
});

describe("PlanModeController", () => {
  const makePolicy = (mode: "ask" | "allow-session" | "yolo" | "auto-read") =>
    new RulePermissionPolicy({
      mode,
      prompt: async () => "allow",
    });

  test("saves prior mode, switches to auto-read (denying writes/shell), and restores on exit", async () => {
    const policy = makePolicy("yolo");
    const plan = new PlanModeController(policy);

    expect(plan.active).toBe(false);
    expect(plan.previousMode).toBeNull();

    // Before plan mode, write/execute allowed under yolo
    expect(await policy.check({ toolName: "edit_file", target: "a.ts", reason: "edit", args: {} })).toBe("allow");

    const entered = plan.enter("design cache");
    expect(entered).toEqual({ active: true, previousMode: "yolo", goal: "design cache" });
    expect(policy.mode).toBe("auto-read");

    // During plan mode: reads allowed, writes & shell denied
    expect(await policy.check({ toolName: "read_file", target: "a.ts", reason: "read", args: {} })).toBe("allow");
    expect(await policy.check({ toolName: "edit_file", target: "a.ts", reason: "edit", args: {} })).toBe("deny");
    expect(await policy.check({ toolName: "run_shell", target: "ls", reason: "run", args: {} })).toBe("deny");

    const exited = plan.exit();
    expect(exited).toEqual({ active: false, previousMode: null });
    expect(policy.mode).toBe("yolo");
    expect(await policy.check({ toolName: "edit_file", target: "a.ts", reason: "edit", args: {} })).toBe("allow");
  });

  test("double-enter preserves original permission mode and toggle works", () => {
    const policy = makePolicy("allow-session");
    const plan = new PlanModeController(policy);

    plan.enter("goal 1");
    expect(plan.previousMode).toBe("allow-session");
    expect(policy.mode).toBe("auto-read");

    plan.enter("goal 2");
    expect(plan.previousMode).toBe("allow-session");
    expect(plan.goal).toBe("goal 2");
    expect(policy.mode).toBe("auto-read");

    plan.exit();
    expect(policy.mode).toBe("allow-session");

    expect(plan.toggle().active).toBe(true);
    expect(policy.mode).toBe("auto-read");
    expect(plan.toggle().active).toBe(false);
    expect(policy.mode).toBe("allow-session");
  });

  test("formatPlanTurnPrompt wraps turn text only when active without double-wrapping", () => {
    const policy = makePolicy("ask");
    const plan = new PlanModeController(policy);

    expect(plan.formatPlanTurnPrompt("refactor parser")).toBe("refactor parser");
    plan.enter();
    const wrapped = plan.formatPlanTurnPrompt("refactor parser");
    expect(wrapped.startsWith(PLAN_MODE_PROMPT_PREFIX)).toBe(true);
    expect(wrapped.endsWith("refactor parser")).toBe(true);
    expect(plan.formatPlanTurnPrompt(wrapped)).toBe(wrapped);
    expect(plan.formatPlanTurnPrompt("")).toBe(PLAN_MODE_PROMPT_PREFIX);

    plan.exit();
    expect(plan.formatPlanTurnPrompt("refactor parser")).toBe("refactor parser");
  });
});

describe("footer badge & tab completion", () => {
  const baseFooter: FooterState = {
    lane: "anthropic",
    modelId: "sonnet",
    laneKind: "api",
    contextTokens: 20_000,
    contextBudgetTokens: 100_000,
    cacheHitRate: 0.9,
    warmth: "likely_warm",
    costUsd: 0.02,
  };

  test("renderFooter shows [PLAN] only when planMode is active, including narrow terminals", () => {
    expect(renderFooter(baseFooter, { caps: plainCaps(120) })).not.toContain("[PLAN]");
    expect(renderFooter({ ...baseFooter, planMode: true }, { caps: plainCaps(120) })).toContain("[PLAN]");
    expect(renderFooter({ ...baseFooter, planMode: true }, { caps: plainCaps(50) })).toContain("[PLAN]");
  });

  test("renderTrunkFooter shows [PLAN] only when planMode is active", () => {
    expect(renderTrunkFooter({ ...baseFooter, elapsedMs: 1_000 }, ttyCaps())).not.toContain("[PLAN]");
    expect(renderTrunkFooter({ ...baseFooter, elapsedMs: 1_000, planMode: true }, ttyCaps())).toContain("[PLAN]");
  });

  test("createCompleter completes /fork, /plan, and /plan subcommands", () => {
    const complete = createCompleter({ commands: ["fork", "plan", "help"] });
    expect(complete("/fo")[0]).toEqual(["/fork "]);
    expect(complete("/pl")[0]).toEqual(["/plan "]);
    expect(complete("/plan ")[0]).toEqual(["off", "on", "status"]);
    expect(complete("/plan s")[0]).toEqual(["status"]);
  });
});

describe("session tool fork & plan guardrails", () => {
  test("allows fork and entering plan mode, never exiting plan mode", async () => {
    const planned: PlannedChange[] = [];
    const asked: PermissionRequest[] = [];
    const tool = createSessionTool({
      control: {
        report: () => "ok",
        check: () => undefined,
        plan: (change) => void planned.push(change),
      },
      permissions: { check: async (req) => (asked.push(req), "allow") },
    });
    const run = (args: Record<string, unknown>) => tool.execute(args, { toolCallId: "t1" });

    expect(await run({ action: "fork", argument: "experiment" })).toMatchObject({ isError: false });
    expect(await run({ action: "plan", argument: "on" })).toMatchObject({ isError: false });
    expect(await run({ action: "plan", argument: "design auth" })).toMatchObject({ isError: false });
    expect(await run({ action: "plan", argument: "status" })).toMatchObject({ isError: false });
    expect(planned.map((c) => [c.name, c.argument])).toEqual([
      ["fork", "experiment"],
      ["plan", "on"],
      ["plan", "design auth"],
      ["plan", "status"],
    ]);

    await expect(run({ action: "plan", argument: "off" })).rejects.toThrow("cannot exit plan mode");
    await expect(run({ action: "plan", argument: "OFF" })).rejects.toThrow("cannot exit plan mode");
  });
});

describe("REPL /fork and /plan integration", () => {
  let baseDir: string;
  let projectRoot: string;

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(tmpdir(), "mh-repl-fp-"));
    projectRoot = path.join(baseDir, "repo");
    mkdirSync(projectRoot, { recursive: true });
  });

  afterEach(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  test("handles /plan without mutating cached systemPrompt and handles /fork switching", async () => {
    const written: string[] = [];
    const seenRequests: { systemPrompt: string; userText: string }[] = [];

    const session = await ReplSession.open({
      projectRoot,
      baseDir,
      homeDir: baseDir,
      sessionId: "main_sess",
      permissionMode: "yolo",
      lane: "sim",
      io: {
        write: (text) => void written.push(text),
        ask: async () => undefined,
        caps: plainCaps(100),
      },
      createLane: (req) =>
        createWiredApiLane({
          ...req,
          projectRoot,
          adapter: new CacheSimAdapter({
            responder: (adapterReq: AdapterRequest) => {
              const lastUser = adapterReq.nodes.findLast((n) => n.role === "user");
              seenRequests.push({
                systemPrompt: adapterReq.systemPrompt,
                userText: lastUser?.irView.text ?? "",
              });
              return { stopReason: "end_turn", text: "planned reply" };
            },
          }),
        }).lane,
    });

    try {
      // /help includes /fork and /plan
      written.length = 0;
      await session.handleLine("/help");
      const helpOutput = written.join("");
      expect(helpOutput).toContain("/fork");
      expect(helpOutput).toContain("/plan");

      // Normal turn captures baseline systemPrompt
      await session.handleLine("hello normal");
      expect(seenRequests).toHaveLength(1);
      expect(seenRequests[0]!.userText).toBe("hello normal");
      const baseSystemPrompt = seenRequests[0]!.systemPrompt;

      // /plan status while off
      written.length = 0;
      await session.handleLine("/plan status");
      expect(written.join("")).toContain("Plan mode is OFF");

      // /plan <goal> enters plan mode, wraps prompt, preserves systemPrompt identically
      written.length = 0;
      await session.handleLine("/plan refactor the login flow");
      expect(seenRequests).toHaveLength(2);
      expect(seenRequests[1]!.systemPrompt).toBe(baseSystemPrompt);
      expect(seenRequests[1]!.userText.startsWith(PLAN_MODE_PROMPT_PREFIX)).toBe(true);
      expect(seenRequests[1]!.userText).toContain("refactor the login flow");
      expect(written.join("")).toContain("Plan mode ON");

      // /plan status shows ON + goal
      written.length = 0;
      await session.handleLine("/plan status");
      expect(written.join("")).toContain("Plan mode is ON");
      expect(written.join("")).toContain("refactor the login flow");

      // /plan off restores yolo mode
      written.length = 0;
      await session.handleLine("/plan off");
      expect(written.join("")).toContain("Plan mode OFF (permission mode: yolo)");

      // /plan with no args toggles on then off
      written.length = 0;
      await session.handleLine("/plan");
      expect(written.join("")).toContain("Plan mode ON");
      written.length = 0;
      await session.handleLine("/plan");
      expect(written.join("")).toContain("Plan mode OFF (permission mode: yolo)");

      // /fork creates independent copy and returns SessionChange to switch
      written.length = 0;
      const outcome = await session.handleLine("/fork my-alt");
      expect(outcome).toEqual({
        sessionId: "my-alt",
        lane: undefined,
        modelId: undefined,
        endpoint: undefined,
      });
      const forkMsg = written.join("");
      expect(forkMsg).toContain("main_sess");
      expect(forkMsg).toContain("my-alt");
      expect(forkMsg).toContain("/sessions main_sess");
      expect(forkMsg).toContain("mh --resume main_sess");

      // Open the forked session and confirm it's valid and has history
      const reopened = await ReplSession.open({
        projectRoot,
        baseDir,
        homeDir: baseDir,
        sessionId: "my-alt",
        permissionMode: "yolo",
        io: { write: () => undefined, ask: async () => undefined, caps: plainCaps(100) },
      });
      const init = reopened.store.getRecords()[0] as SessionInitRecord;
      expect(init.sessionId).toBe("my-alt");
      expect(init.forkedFrom?.sessionId).toBe("main_sess");
      await reopened.close();
    } finally {
      await session.close();
    }
  });
});
