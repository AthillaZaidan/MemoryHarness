import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig, readHooksConfig } from "../src/cli/config.js";
import { createHookRunner, describeHookProblems, renderHooks } from "../src/cli/hook-commands.js";
import {
  detectNotificationMethod,
  formatNotification,
  isNotificationsConfig,
  Notifier,
  sanitizeNotificationText,
  sendOsNotification,
  type NotificationEvent,
} from "../src/cli/notify.js";
import { ReplSession } from "../src/cli/repl.js";
import { detectTermCaps } from "../src/cli/ui/caps.js";
import { ProjectTrust } from "../src/core/project-trust.js";
import {
  buildHookEnv,
  capUtf8Bytes,
  composeToolHooks,
  computeHooksFingerprint,
  HookRunner,
  isHooksConfig,
  matchesPathGlob,
  MAX_HOOK_OUTPUT_BYTES,
  parseHooksConfig,
} from "../src/runtime/hooks.js";

let base: string;
let homeDir: string;
let repo: string;
let baseDir: string;

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(value, null, 2));
}

const richCaps = detectTermCaps({
  stream: { isTTY: true, columns: 100, rows: 30 },
  env: { TERM: "xterm-256color", LANG: "en_US.UTF-8" },
});
const plainCaps = detectTermCaps({
  stream: { isTTY: true, columns: 100, rows: 30 },
  plain: true,
  env: { TERM: "xterm-256color", LANG: "en_US.UTF-8" },
});
const pipeCaps = detectTermCaps({
  stream: { isTTY: false },
  env: { TERM: "xterm-256color", LANG: "en_US.UTF-8" },
});

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "mh-hooks-notify-")));
  homeDir = path.join(base, "home");
  repo = path.join(base, "repo");
  baseDir = path.join(base, "state");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(baseDir, { recursive: true });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("hooks config parsing", () => {
  test("accepts shorthand strings, string arrays, and object arrays", () => {
    const config = {
      afterEdit: [{ command: 'npx prettier --write "$MH_PATH"', match: "*.ts", timeoutMs: 15_000 }],
      beforeTool: [{ command: "echo ok", tool: "run_shell", timeoutMs: 5_000 }],
      afterTool: ["echo a", { command: "echo b", tool: "edit_file" }],
      onTurnEnd: "echo done",
      onPermissionNeeded: [{ command: "echo perm" }],
      onAgentDone: ["echo agent"],
    };
    expect(isHooksConfig(config)).toBe(true);
    writeJson(path.join(repo, ".memoryharness.json"), { hooks: config });
    const loaded = loadConfig({ workspace: repo, homeDir });
    expect(loaded.hasErrors).toBe(false);
    expect(loaded.warnings).toEqual([]);
    const parsed = readHooksConfig(loaded);
    expect(parsed.workspace.hooks).toHaveLength(7);
    expect(parsed.workspace.fingerprint).toBeDefined();
    expect(parsed.workspace.hooks[0]).toMatchObject({
      event: "afterEdit",
      match: "*.ts",
      timeoutMs: 15_000,
      scope: "workspace",
    });
    expect(parsed.workspace.hooks[4]).toMatchObject({
      event: "onTurnEnd",
      command: "echo done",
      timeoutMs: 10_000,
    });
  });

  test("rejects invalid hook entries in config", () => {
    const cases: unknown[] = [
      "not-an-object",
      [],
      { unknownEvent: "echo hi" },
      { afterEdit: "" },
      { afterEdit: 42 },
      { afterEdit: [{ command: "" }] },
      { afterEdit: [{ command: "echo hi", timeoutMs: 0 }] },
      { afterEdit: [{ command: "echo hi", timeoutMs: 60_001 }] },
      { afterEdit: [{ command: "echo hi", timeoutMs: 10.5 }] },
      { afterEdit: [{ command: "echo hi", extra: true }] },
      { beforeTool: [{ command: "echo hi", tool: "   " }] },
      { afterEdit: [{ command: "echo hi", match: "" }] },
    ];
    for (const invalid of cases) {
      expect(isHooksConfig(invalid)).toBe(false);
    }

    writeJson(path.join(repo, ".memoryharness.json"), { hooks: { badEvent: "echo x" } });
    const loaded = loadConfig({ workspace: repo, homeDir });
    expect(loaded.hasErrors).toBe(true);
    expect(loaded.workspace.hooks).toBeUndefined();
    expect(loaded.warnings[0]).toContain('ignored "hooks"');
  });

  test("parseHooksConfig skips invalid items with warnings and computes fingerprint", () => {
    const parsed = parseHooksConfig(
      {
        afterEdit: ["echo good", { command: "" }, { command: "echo bad", timeoutMs: 99_999 }],
        bogus: "echo nope",
      },
      { scope: "workspace", source: ".memoryharness.json" },
    );
    expect(parsed.hooks).toHaveLength(1);
    expect(parsed.hasErrors).toBe(true);
    expect(parsed.warnings.length).toBe(3);
    expect(parsed.fingerprint).toBe(computeHooksFingerprint(parsed.hooks));
  });

  test("validates notifications only in user config", () => {
    expect(isNotificationsConfig(true)).toBe(true);
    expect(isNotificationsConfig(false)).toBe(true);
    expect(
      isNotificationsConfig({
        enabled: true,
        minTurnSeconds: 0,
        onPermission: false,
        onAgentDone: true,
        method: "osc777",
      }),
    ).toBe(true);
    expect(isNotificationsConfig({ method: "carrier-pigeon" })).toBe(false);
    expect(isNotificationsConfig({ minTurnSeconds: -1 })).toBe(false);
    expect(isNotificationsConfig({ unknown: true })).toBe(false);

    writeJson(path.join(homeDir, ".memoryharness/config.json"), {
      notifications: { minTurnSeconds: 30, method: "osc9" },
    });
    writeJson(path.join(repo, ".memoryharness.json"), {
      notifications: false,
    });
    const loaded = loadConfig({ workspace: repo, homeDir });
    expect(loaded.user.notifications).toEqual({ minTurnSeconds: 30, method: "osc9" });
    expect((loaded.workspace as Record<string, unknown>)["notifications"]).toBeUndefined();
    expect(loaded.warnings).toEqual([
      '.memoryharness.json: ignored "notifications"; only the user config may set it',
    ]);
  });
});

describe("workspace hook trust gating", () => {
  test("blocks untrusted workspace hooks, allows after trust, re-blocks on change", async () => {
    const trust = new ProjectTrust({ projectRoot: repo, baseDir });
    const parsedUser = parseHooksConfig(
      { onTurnEnd: "echo user-ran" },
      { scope: "user", source: "~/.memoryharness/config.json" },
    );
    const parsedWs1 = parseHooksConfig(
      { onTurnEnd: "echo ws-v1" },
      { scope: "workspace", source: ".memoryharness.json" },
    );

    const runner1 = new HookRunner({
      workspace: repo,
      trust,
      userHooks: parsedUser.hooks,
      workspaceHooks: parsedWs1.hooks,
      workspaceFingerprint: parsedWs1.fingerprint,
    });
    expect(runner1.hasUntrusted).toBe(true);
    expect(describeHookProblems(runner1.list())[0]).toContain("/hooks trust");

    const beforeTrust = await runner1.runEvent("onTurnEnd", { agentId: "main", status: "end_turn" });
    expect(beforeTrust.map((r) => r.stdout.trim())).toEqual(["user-ran"]);

    const approved = runner1.trust();
    expect(approved).toHaveLength(1);
    expect(runner1.hasUntrusted).toBe(false);

    const afterTrust = await runner1.runEvent("onTurnEnd", { agentId: "main", status: "end_turn" });
    expect(afterTrust.map((r) => r.stdout.trim())).toEqual(["user-ran", "ws-v1"]);

    // New runner instance still trusts unchanged workspace hooks.
    const runner2 = new HookRunner({
      workspace: repo,
      trust: new ProjectTrust({ projectRoot: repo, baseDir }),
      workspaceHooks: parsedWs1.hooks,
      workspaceFingerprint: parsedWs1.fingerprint,
    });
    expect(runner2.hasUntrusted).toBe(false);

    // Changing workspace hooks invalidates trust and blocks execution again.
    const parsedWs2 = parseHooksConfig(
      { onTurnEnd: "echo ws-v2" },
      { scope: "workspace", source: ".memoryharness.json" },
    );
    const runner3 = new HookRunner({
      workspace: repo,
      trust: new ProjectTrust({ projectRoot: repo, baseDir }),
      workspaceHooks: parsedWs2.hooks,
      workspaceFingerprint: parsedWs2.fingerprint,
    });
    expect(runner3.hasUntrusted).toBe(true);
    const modifiedRun = await runner3.runEvent("onTurnEnd");
    expect(modifiedRun).toEqual([]);
  });
});

describe("hook execution and isolation", () => {
  test("matchesPathGlob supports basename and nested globs", () => {
    expect(matchesPathGlob("*.ts", "hooks.ts")).toBe(true);
    expect(matchesPathGlob("*.ts", "src/runtime/hooks.ts")).toBe(true);
    expect(matchesPathGlob("*.ts", "src/runtime/hooks.js")).toBe(false);
    expect(matchesPathGlob("src/*.ts", "src/index.ts")).toBe(true);
    expect(matchesPathGlob("src/*.ts", "src/runtime/hooks.ts")).toBe(false);
    expect(matchesPathGlob("src/**/*.ts", "src/index.ts")).toBe(true);
    expect(matchesPathGlob("src/**/*.ts", "src/runtime/hooks.ts")).toBe(true);
    expect(matchesPathGlob("src/a?.ts", "src/a1.ts")).toBe(true);
    expect(matchesPathGlob("src/a?.ts", "src/a12.ts")).toBe(false);
  });

  test("strips API keys and sets clean MH_* env vars", () => {
    const env = buildHookEnv(
      {
        PATH: process.env["PATH"],
        ANTHROPIC_API_KEY: "sk-secret",
        OPENAI_API_KEY: "sk-openai",
        GEMINI_API_KEY: "g-secret",
        MH_PATH: "stale/path.ts",
        MH_STATUS: "stale",
        CUSTOM_VAR: "kept",
      },
      { event: "afterEdit", workspace: repo, tool: "edit_file", path: "src/app.ts", agentId: "main" },
    );
    expect(env["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(env["OPENAI_API_KEY"]).toBeUndefined();
    expect(env["GEMINI_API_KEY"]).toBeUndefined();
    expect(env["MH_EVENT"]).toBe("afterEdit");
    expect(env["MH_WORKSPACE"]).toBe(repo);
    expect(env["MH_TOOL"]).toBe("edit_file");
    expect(env["MH_PATH"]).toBe("src/app.ts");
    expect(env["MH_AGENT_ID"]).toBe("main");
    expect(env["MH_STATUS"]).toBeUndefined();
    expect(env["CUSTOM_VAR"]).toBe("kept");
  });

  test("beforeTool blocks on exit code 2 and on JSON block stdout", async () => {
    const trust = new ProjectTrust({ projectRoot: repo, baseDir });
    const parsed = parseHooksConfig(
      {
        beforeTool: [
          { command: 'echo "forbidden by exit 2" >&2; exit 2', tool: "run_shell" },
          {
            command: 'printf \'{"block":"forbidden by json"}\'',
            tool: "edit_file",
          },
        ],
      },
      { scope: "user", source: "user" },
    );
    const runner = new HookRunner({ workspace: repo, trust, userHooks: parsed.hooks });
    const hooks = runner.hooksFor("main");

    const shellDecision = await hooks.before({ id: "1", name: "run_shell", args: { command: "rm -rf /" } });
    expect(shellDecision).toEqual({ block: "Blocked run_shell: forbidden by exit 2" });

    const editDecision = await hooks.before({ id: "2", name: "edit_file", args: { path: "a.ts" } });
    expect(editDecision).toEqual({ block: "Blocked edit_file: forbidden by json" });

    const readDecision = await hooks.before({ id: "3", name: "read_file", args: { path: "a.ts" } });
    expect(readDecision).toEqual({ args: { path: "a.ts" } });
  });

  test("afterEdit matches glob, passes MH_PATH, skips on error, and caps output at 2 KB", async () => {
    const trust = new ProjectTrust({ projectRoot: repo, baseDir });
    const parsed = parseHooksConfig(
      {
        afterEdit: [
          { command: 'printf "edited:%s:%s:%s" "$MH_EVENT" "$MH_PATH" "$MH_AGENT_ID"', match: "*.ts" },
          { command: "node -e \"process.stdout.write('x'.repeat(5000))\"", match: "*.log" },
        ],
      },
      { scope: "user", source: "user" },
    );
    const runner = new HookRunner({ workspace: repo, trust, userHooks: parsed.hooks });
    const hooks = runner.hooksFor("ag_1");

    const tsResult = await hooks.after(
      { id: "1", name: "edit_file", args: { path: "src/foo.ts" } },
      { rawText: "Updated src/foo.ts", isError: false },
    );
    expect(tsResult.rawText).toContain("edited:afterEdit:src/foo.ts:ag_1");

    const jsResult = await hooks.after(
      { id: "2", name: "edit_file", args: { path: "src/foo.js" } },
      { rawText: "Updated src/foo.js", isError: false },
    );
    expect(jsResult.rawText).toBe("Updated src/foo.js");

    const errResult = await hooks.after(
      { id: "3", name: "edit_file", args: { path: "src/foo.ts" } },
      { rawText: "Edit failed", isError: true },
    );
    expect(errResult.rawText).toBe("Edit failed");

    const bigResult = await hooks.after(
      { id: "4", name: "edit_file", args: { path: "app.log" } },
      { rawText: "ok", isError: false },
    );
    const added = bigResult.rawText.slice("ok\n\n".length);
    expect(Buffer.byteLength(added, "utf8")).toBeLessThanOrEqual(MAX_HOOK_OUTPUT_BYTES);
    expect(added).toContain("truncated");
  });

  test("capUtf8Bytes does not split multi-byte characters", () => {
    const capped = capUtf8Bytes("é".repeat(50), 30);
    expect(Buffer.byteLength(capped, "utf8")).toBeLessThanOrEqual(30);
    expect(capped).not.toContain("\ufffd");
    expect(capped).toContain("truncated");
  });

  test("isolates failing and timed-out hooks without crashing or blocking beforeTool", async () => {
    const logs: string[] = [];
    const trust = new ProjectTrust({ projectRoot: repo, baseDir });
    const parsed = parseHooksConfig(
      {
        beforeTool: [
          { command: "echo boom >&2; exit 1", tool: "read_file" },
          { command: "sleep 5", tool: "read_file", timeoutMs: 80 },
        ],
      },
      { scope: "user", source: "user" },
    );
    const runner = new HookRunner({
      workspace: repo,
      trust,
      userHooks: parsed.hooks,
      onLog: (msg) => logs.push(msg),
    });
    const decision = await runner.hooksFor("main").before({
      id: "1",
      name: "read_file",
      args: { path: "README.md" },
    });
    expect(decision).toEqual({ args: { path: "README.md" } });
    expect(logs).toHaveLength(2);
    expect(logs[0]).toContain("exit 1");
    expect(logs[1]).toContain("timed out");
  });

  test("composeToolHooks chains args and short-circuits on block", async () => {
    const calls: string[] = [];
    const composed = composeToolHooks(
      {
        before: async ({ args }) => {
          calls.push("before1");
          return { args: { ...args, a: 1 } };
        },
        after: async (_call, execution) => {
          calls.push("after1");
          return { ...execution, rawText: `${execution.rawText}|1` };
        },
      },
      {
        before: async ({ args }) => {
          calls.push(`before2:${String(args["a"])}`);
          return args["stop"] ? { block: "nope" } : { args: { ...args, b: 2 } };
        },
        after: async (_call, execution) => {
          calls.push("after2");
          return { ...execution, rawText: `${execution.rawText}|2` };
        },
      },
    )!;
    expect(await composed.before({ id: "1", name: "t", args: {} })).toEqual({ args: { a: 1, b: 2 } });
    expect(await composed.before({ id: "2", name: "t", args: { stop: true } })).toEqual({ block: "nope" });
    const after = await composed.after({ id: "1", name: "t", args: {} }, { rawText: "x", isError: false });
    expect(after.rawText).toBe("x|1|2");
    expect(calls).toEqual(["before1", "before2:1", "before1", "before2:1", "after1", "after2"]);
  });
});

describe("notifications", () => {
  test("sanitizes ANSI, control chars, BEL, and OSC terminators", () => {
    const dirty = "hello\x1b]9;injected\x07\x1b[31m world\x1b\\\nnext\x00\u202e!";
    const clean = sanitizeNotificationText(dirty);
    expect(clean).not.toContain("\x1b");
    expect(clean).not.toContain("\x07");
    expect(clean).not.toContain("\n");
    expect(clean).not.toContain("\x00");
    expect(clean).not.toContain("\u202e");
    expect(clean).toContain("hello");
    expect(clean).toContain("world");
  });

  test("formats OSC 9, OSC 777, and BEL cleanly", () => {
    expect(formatNotification("osc9", "MH", "Done\x07\x1b[1m!")).toBe("\x1b]9;MH: Done !\x07");
    expect(formatNotification("osc777", "Title;1", "Body;2\x07")).toBe(
      "\x1b]777;notify;Title,1;Body,2\x07",
    );
    expect(formatNotification("bell", "MH", "Done")).toBe("\x07");
  });

  test("detects terminal notification method", () => {
    expect(detectNotificationMethod({ TERM_PROGRAM: "ghostty" })).toBe("osc777");
    expect(detectNotificationMethod({ TERM_PROGRAM: "WezTerm" })).toBe("osc777");
    expect(detectNotificationMethod({ KITTY_WINDOW_ID: "1" })).toBe("osc777");
    expect(detectNotificationMethod({ TERM_PROGRAM: "iTerm.app" })).toBe("osc9");
    expect(detectNotificationMethod({ WT_SESSION: "abc" })).toBe("osc9");
    expect(detectNotificationMethod({ TERM: "xterm" })).toBe("bell");
  });

  test("gates on rich TTY, plain mode, disabled, and minTurnSeconds", () => {
    const sent: string[] = [];
    const write = (text: string) => sent.push(text);
    const turnShort: NotificationEvent = { kind: "turn_end", elapsedMs: 14_999, status: "end_turn" };
    const turnLong: NotificationEvent = { kind: "turn_end", elapsedMs: 15_000, status: "end_turn" };

    const active = new Notifier({ caps: richCaps, write, env: { TERM_PROGRAM: "ghostty" } });
    expect(active.notify(turnShort)).toBe(false);
    expect(active.notify(turnLong)).toBe(true);
    expect(sent).toEqual(["\x1b]777;notify;MemoryHarness;Turn finished in 15s\x07"]);

    expect(new Notifier({ caps: plainCaps, write }).notify(turnLong)).toBe(false);
    expect(new Notifier({ caps: pipeCaps, write }).notify(turnLong)).toBe(false);
    expect(new Notifier({ config: false, caps: richCaps, write }).notify(turnLong)).toBe(false);
    expect(
      new Notifier({ config: { onPermission: false, onAgentDone: false }, caps: richCaps, write }).permissionNeeded("run_shell"),
    ).toBe(false);
    expect(
      new Notifier({ config: { onPermission: false, onAgentDone: false }, caps: richCaps, write }).agentDone("ag_1", "done"),
    ).toBe(false);
    expect(sent).toHaveLength(1);
  });

  test("uses argv-safe osascript on darwin and notify-send on linux", () => {
    const calls: { command: string; args: readonly string[] }[] = [];
    const runOs = (command: string, args: readonly string[]) => calls.push({ command, args });

    expect(sendOsNotification("MH", 'quote " test', { platform: "darwin", runOs })).toBe(true);
    expect(calls[0]!.command).toBe("osascript");
    expect(calls[0]!.args[0]).toBe("-e");
    expect(calls[0]!.args[1]).toContain("on run argv");
    expect(calls[0]!.args.slice(2)).toEqual(["MH", 'quote " test']);

    expect(sendOsNotification("MH", "linux msg", { platform: "linux", runOs })).toBe(true);
    expect(calls[1]).toEqual({ command: "notify-send", args: ["MH", "linux msg"] });
  });
});

describe("REPL /hooks command integration", () => {
  test("lists and trusts workspace hooks via /hooks [trust]", async () => {
    writeJson(path.join(repo, ".memoryharness.json"), {
      hooks: { onTurnEnd: "echo trusted-turn-end" },
    });
    const hooks = createHookRunner({ projectRoot: repo, homeDir, baseDir });
    const output: string[] = [];
    const session = await ReplSession.open({
      projectRoot: repo,
      homeDir,
      baseDir,
      lane: "sim",
      hooks,
      io: {
        write: (text) => output.push(text),
        ask: async () => undefined,
        caps: plainCaps,
      },
    });
    try {
      expect(session.startupNotes.some((n) => n.includes("/hooks trust"))).toBe(true);
      await session.handleLine("/hooks");
      expect(output.join("")).toContain("needs your approval");
      expect(hooks.hasUntrusted).toBe(true);

      await session.handleLine("/hooks trust");
      expect(hooks.hasUntrusted).toBe(false);
      expect(renderHooks(hooks.list(), plainCaps)).toContain("ready");

      output.length = 0;
      await session.handleLine("/hooks trust");
      expect(output.join("")).toContain("No workspace hooks are waiting for approval.");
    } finally {
      await session.close();
    }
  });

  test("runs onTurnEnd lifecycle hook with MH_EVENT, MH_AGENT_ID, and MH_STATUS", async () => {
    const parsed = parseHooksConfig(
      {
        onTurnEnd: 'printf "%s:%s:%s" "$MH_EVENT" "$MH_AGENT_ID" "$MH_STATUS"',
        onPermissionNeeded: 'printf "%s:%s" "$MH_EVENT" "$MH_TOOL"',
        onAgentDone: 'printf "%s:%s:%s" "$MH_EVENT" "$MH_AGENT_ID" "$MH_STATUS"',
      },
      { scope: "user", source: "user" },
    );
    const runner = new HookRunner({
      workspace: repo,
      trust: new ProjectTrust({ projectRoot: repo, baseDir }),
      userHooks: parsed.hooks,
    });

    const turnRes = await runner.runEvent("onTurnEnd", { agentId: "main", status: "end_turn" });
    expect(turnRes[0]?.stdout).toBe("onTurnEnd:main:end_turn");

    const permRes = await runner.runEvent("onPermissionNeeded", { tool: "run_shell", agentId: "main" });
    expect(permRes[0]?.stdout).toBe("onPermissionNeeded:run_shell");

    const agentRes = await runner.runEvent("onAgentDone", { agentId: "ag_2", status: "done" });
    expect(agentRes[0]?.stdout).toBe("onAgentDone:ag_2:done");
  });
});
