import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CacheSimAdapter } from "../src/api-lane/adapters/cache-sim.js";
import { createWiredApiLane } from "../src/api-lane/factory.js";
import { AllowAllPermissionPolicy } from "../src/core/permissions.js";
import { BackgroundShells, describeElapsed } from "../src/runtime/background-shells.js";
import { NoticeBoard } from "../src/runtime/notices.js";

let root: string;
let notices: NoticeBoard;
let shells: BackgroundShells;

const run = (name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) =>
  shells
    .tools()
    .find(({ definition }) => definition.name === name)!
    .execute(args, { toolCallId: "c", signal });

const nextNotice = () =>
  new Promise<string>((resolve) => {
    const stop = notices.onPost(({ text }) => {
      stop();
      resolve(text);
    });
  });

function create(earlyExitMs = 30): BackgroundShells {
  return new BackgroundShells({
    cwd: root,
    logDir: path.join(root, "background"),
    notices,
    earlyExitMs,
  });
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "mh-bg-"));
  notices = new NoticeBoard();
  shells = create();
});

afterEach(() => {
  shells.close();
  rmSync(root, { recursive: true, force: true });
});

describe("BackgroundShells", () => {
  test("waits for text, then returns only new output", async () => {
    const started = await shells.start("echo booting; sleep 0.1; echo ready on 3000; sleep 30");
    expect(started.rawText).toContain("Started bg_1");
    const ready = await run("shell_output", { id: "bg_1", waitFor: "ready on" });
    expect(ready.rawText).toContain("running for");
    expect(ready.rawText).toContain("ready on 3000");
    expect((await run("shell_output", { id: "bg_1" })).rawText).toContain("(no new output)");
    expect((await run("shell_output")).rawText).toMatch(/^bg_1 running for \d+s: echo booting/);
  });

  test("reports a failed start at once and posts no notice", async () => {
    shells = create(5_000);
    const failed = await shells.start("echo nope >&2; exit 3");
    expect(failed).toMatchObject({ isError: true, exitCode: 3 });
    expect(failed.rawText).toContain("nope");
    await Bun.sleep(20);
    expect(notices.isEmpty).toBe(true);
  });

  test("posts one notice with the last output when a command ends", async () => {
    await shells.start("sleep 0.1; echo done; exit 2");
    const text = await nextNotice();
    expect(text).toContain("bg_1 (sleep 0.1; echo done; exit 2) exited with code 2");
    expect(text).toContain("Last output:\ndone");
    expect(notices.take()).toHaveLength(1);
  });

  test("stopping kills the process group without a notice", async () => {
    const marker = path.join(root, "alive");
    await shells.start(`(sleep 0.4; touch ${marker}) & wait`);
    expect((await run("shell_stop", { id: "bg_1" })).rawText).toContain("stopped after");
    await Bun.sleep(500);
    expect(existsSync(marker)).toBe(false);
    expect(notices.isEmpty).toBe(true);
  });

  test("waitFor gives up on timeout, exit, and interruption", async () => {
    await shells.start("sleep 30");
    const late = await run("shell_output", { id: "bg_1", waitFor: "never", timeoutMs: 20 });
    expect(late.rawText).toContain('"never" did not appear in time');
    const stop = new AbortController();
    const waiting = run("shell_output", { id: "bg_1", waitFor: "never" }, stop.signal);
    stop.abort();
    expect((await waiting).rawText).toContain("bg_1 running");
    await shells.start("sleep 0.1; echo bye");
    const ended = await run("shell_output", { id: "bg_2", waitFor: "never" });
    expect(ended.rawText).toContain("exited with code 0");
    await Bun.sleep(10);
    expect(notices.isEmpty).toBe(true);
  });

  test("does not reuse ids from an earlier process", async () => {
    await shells.start("sleep 30");
    shells.close();
    shells = create();
    expect((await shells.start("sleep 30")).rawText).toContain("Started bg_2");
    await expect(run("shell_output", { id: "bg_1" })).rejects.toThrow("No background command bg_1");
  });

  test("run_shell starts a background command through a lane", async () => {
    let step = 0;
    const adapter = new CacheSimAdapter({
      modelId: "claude-sonnet-5-6",
      responder: () => {
        step += 1;
        const args = { command: "sleep 30", background: true };
        const toolCalls = [{ id: "c1", name: "run_shell", args }];
        return step === 1
          ? { stopReason: "tool_use", text: "", toolCalls, rawProviderBlocks: toolCalls }
          : { stopReason: "end_turn", text: "ok" };
      },
    });
    const { lane, store } = createWiredApiLane({
      projectRoot: root,
      baseDir: path.join(root, ".home"),
      adapter,
      permissions: new AllowAllPermissionPolicy(),
      extensions: () => shells.tools(),
      startBackground: shells.start,
    });
    const results: string[] = [];
    for await (const event of lane.runTurn({ text: "go" })) {
      if (event.type === "tool_result") results.push(event.toolResult.content);
    }
    expect(results[0]).toContain("Started bg_1");
    await store.close();
  });

  test("formats elapsed time", () => {
    expect([900, 61_000, 3_720_000].map(describeElapsed)).toEqual(["1s", "1m 1s", "1h 2m"]);
  });
});
