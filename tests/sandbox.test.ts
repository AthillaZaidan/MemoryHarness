import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { CodingTools } from "../src/api-lane/tools.js";
import { loadConfig } from "../src/cli/config.js";
import { runDoctor } from "../src/cli/doctor.js";
import { CliUsageError, parseCliArgs } from "../src/cli/index.js";
import { applyConfig } from "../src/cli/repl.js";
import { AllowAllPermissionPolicy } from "../src/core/permissions.js";
import {
  buildBwrapArgs,
  buildSeatbeltProfile,
  detectSandboxSupport,
  escapeSbplString,
  normalizeSandboxConfig,
  parseSandboxMode,
  SandboxUnavailableError,
  wrapSandboxedCommand,
  type SandboxSupport,
} from "../src/core/sandbox.js";
import { BackgroundShells } from "../src/runtime/background-shells.js";
import { NoticeBoard } from "../src/runtime/notices.js";

const HAS_SEATBELT =
  process.platform === "darwin" && detectSandboxSupport("darwin").supported;

let base: string;
let workspace: string;
let homeDir: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "mh-sandbox-")));
  workspace = path.join(base, "work");
  homeDir = path.join(base, "home");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("sandbox mode parsing and config", () => {
  test("parses modes and normalizes user config values", () => {
    expect(parseSandboxMode("off")).toBe("off");
    expect(parseSandboxMode("workspace")).toBe("workspace");
    expect(parseSandboxMode("STRICT")).toBe("strict");
    expect(parseSandboxMode("nope")).toBeUndefined();

    expect(normalizeSandboxConfig(false)).toBe("off");
    expect(normalizeSandboxConfig(true)).toBe("workspace");
    expect(normalizeSandboxConfig("off")).toBe("off");
    expect(normalizeSandboxConfig("workspace")).toBe("workspace");
    expect(normalizeSandboxConfig("strict")).toBe("strict");
    expect(normalizeSandboxConfig("full")).toBeUndefined();
    expect(normalizeSandboxConfig(1)).toBeUndefined();
  });

  test("allows sandbox in user config and rejects it in workspace .memoryharness.json", () => {
    const userConfigPath = path.join(homeDir, ".memoryharness", "config.json");
    const wsConfigPath = path.join(workspace, ".memoryharness.json");
    mkdirSync(path.dirname(userConfigPath), { recursive: true });

    writeFileSync(userConfigPath, JSON.stringify({ sandbox: "strict" }));
    writeFileSync(wsConfigPath, JSON.stringify({ sandbox: false }));

    const loaded = loadConfig({ workspace, homeDir });
    expect(loaded.user.sandbox).toBe("strict");
    expect(loaded.config.sandbox).toBe("strict");
    expect((loaded.workspace as Record<string, unknown>)["sandbox"]).toBeUndefined();
    expect(loaded.warnings).toEqual([
      '.memoryharness.json: ignored "sandbox"; only the user config may set it',
    ]);
    expect(loaded.hasErrors).toBe(false);

    const applied = applyConfig({ projectRoot: workspace, homeDir });
    expect(applied.sandboxMode).toBe("strict");

    writeFileSync(userConfigPath, JSON.stringify({ sandbox: true }));
    expect(applyConfig({ projectRoot: workspace, homeDir }).sandboxMode).toBe("workspace");

    writeFileSync(userConfigPath, JSON.stringify({ sandbox: false }));
    expect(applyConfig({ projectRoot: workspace, homeDir }).sandboxMode).toBe("off");
  });

  test("parses --sandbox and --no-sandbox CLI flags", () => {
    expect(parseCliArgs(["--sandbox"])).toMatchObject({ command: "repl", sandboxMode: "workspace" });
    expect(parseCliArgs(["--sandbox", "workspace"])).toMatchObject({ sandboxMode: "workspace" });
    expect(parseCliArgs(["--sandbox", "strict"])).toMatchObject({ sandboxMode: "strict" });
    expect(parseCliArgs(["--sandbox=strict"])).toMatchObject({ sandboxMode: "strict" });
    expect(parseCliArgs(["--sandbox=off"])).toMatchObject({ sandboxMode: "off" });
    expect(parseCliArgs(["--no-sandbox"])).toMatchObject({ sandboxMode: "off" });
    expect(parseCliArgs(["--sandbox", "--lane", "sim"])).toMatchObject({
      sandboxMode: "workspace",
      lane: "sim",
    });
    expect(parseCliArgs(["--sandbox", "--print=--no-sandbox"])).toMatchObject({
      sandboxMode: "workspace",
      prompt: "--no-sandbox",
    });
    expect(parseCliArgs(["--sandbox", "strict", "--no-sandbox"])).toMatchObject({
      sandboxMode: "off",
    });
    expect(() => parseCliArgs(["--sandbox", "bogus"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["--sandbox="])).toThrow(CliUsageError);
  });
});

describe("SBPL profile generation and escaping", () => {
  test("escapes quotes, backslashes, tabs, and newlines, and rejects NUL", () => {
    expect(escapeSbplString('/tmp/a"b\\c\nd\te\rf')).toBe('/tmp/a\\"b\\\\c\\nd\\te\\rf');
    expect(() => escapeSbplString("/tmp/bad\0path")).toThrow("NUL");
  });

  test("generates workspace and strict Seatbelt profiles with escaped paths", () => {
    const tricky = path.join(workspace, 'dir with "quotes" \\ (parens)');
    const extra = path.join(base, "extra-write");
    mkdirSync(extra, { recursive: true });

    const wsProfile = buildSeatbeltProfile({
      mode: "workspace",
      workspaceRoot: tricky,
      extraWritePaths: [extra],
      env: { TMPDIR: path.join(base, "custom-tmp") },
      tempDir: path.join(base, "os-tmp"),
    });

    expect(wsProfile).toContain("(version 1)");
    expect(wsProfile).toContain("(allow default)");
    expect(wsProfile).toContain("(deny file-write*)");
    expect(wsProfile).toContain('(literal "/dev/null")');
    expect(wsProfile).toContain('(literal "/dev/tty")');
    expect(wsProfile).toContain('(subpath "/dev/fd")');
    expect(wsProfile).toContain('(subpath "/tmp")');
    expect(wsProfile).toContain('(subpath "/private/tmp")');
    expect(wsProfile).toContain(`(subpath "${escapeSbplString(tricky)}")`);
    expect(wsProfile).toContain(`(subpath "${escapeSbplString(extra)}")`);
    expect(wsProfile).toContain(`(subpath "${escapeSbplString(path.join(base, "custom-tmp"))}")`);
    expect(wsProfile).toContain(`(subpath "${escapeSbplString(path.join(base, "os-tmp"))}")`);
    expect(wsProfile).not.toContain("(deny network-outbound)");

    const strictProfile = buildSeatbeltProfile({
      mode: "strict",
      workspaceRoot: tricky,
      env: {},
    });
    expect(strictProfile).toContain("(deny network-outbound)");
  });
});

describe("bwrap argument generation", () => {
  test("builds workspace and strict bwrap args", () => {
    const extra = path.join(base, "extra");
    mkdirSync(extra, { recursive: true });

    const wsArgs = buildBwrapArgs("echo hi", {
      mode: "workspace",
      workspaceRoot: workspace,
      cwd: workspace,
      extraWritePaths: [extra, path.join(workspace, "sub")],
    });
    expect(wsArgs).toEqual([
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--tmpfs",
      "/tmp",
      "--bind",
      workspace,
      workspace,
      "--bind",
      extra,
      extra,
      "--chdir",
      workspace,
      "--die-with-parent",
      "--",
      "sh",
      "-c",
      "echo hi",
    ]);

    const strictArgs = buildBwrapArgs("echo hi", {
      mode: "strict",
      workspaceRoot: workspace,
      cwd: workspace,
      extraWritePaths: ["/tmp", "/tmp/mh-session-extra"],
    });
    expect(strictArgs).toContain("--unshare-net");
    expect(strictArgs).not.toContain("/tmp\0");
    // Host /tmp itself stays isolated by --tmpfs /tmp, while a specific subdir under /tmp is bound.
    const bindPairs: Array<[string, string]> = [];
    for (let i = 0; i < strictArgs.length; i += 1) {
      if (strictArgs[i] === "--bind") bindPairs.push([strictArgs[i + 1]!, strictArgs[i + 2]!]);
    }
    expect(bindPairs.some(([src]) => src === "/tmp" || src === "/private/tmp")).toBe(false);
    expect(bindPairs.some(([src]) => src.endsWith("/tmp/mh-session-extra"))).toBe(true);
    expect(strictArgs.slice(-4)).toEqual(["--", "sh", "-c", "echo hi"]);
  });

  test("wraps command via injected bwrap support", () => {
    const support: SandboxSupport = { supported: true, backend: "bwrap", path: "/usr/bin/bwrap" };
    const wrapped = wrapSandboxedCommand("ls -la", {
      mode: "strict",
      workspaceRoot: workspace,
      support,
    });
    expect(wrapped.file).toBe("/usr/bin/bwrap");
    expect(wrapped.backend).toBe("bwrap");
    expect(wrapped.sandboxed).toBe(true);
    expect(wrapped.args).toContain("--unshare-net");
    expect(wrapped.args.slice(-3)).toEqual(["sh", "-c", "ls -la"]);
  });
});

describe("backend detection and fail-closed invariant", () => {
  test("detects darwin, linux, and unsupported platforms", () => {
    expect(
      detectSandboxSupport("darwin", { isExecutable: (p) => p === "/usr/bin/sandbox-exec" }),
    ).toEqual({ supported: true, backend: "seatbelt", path: "/usr/bin/sandbox-exec" });
    expect(detectSandboxSupport("darwin", { isExecutable: () => false })).toMatchObject({
      supported: false,
      backend: "none",
    });

    expect(
      detectSandboxSupport("linux", {
        env: { PATH: "/nope:/custom/bin" },
        isExecutable: (p) => p === "/custom/bin/bwrap",
      }),
    ).toEqual({ supported: true, backend: "bwrap", path: "/custom/bin/bwrap" });
    expect(
      detectSandboxSupport("linux", { env: { PATH: "/bin" }, isExecutable: () => false }),
    ).toMatchObject({ supported: false, backend: "none" });

    expect(detectSandboxSupport("win32")).toMatchObject({
      supported: false,
      backend: "none",
    });
  });

  test("fails closed when sandbox is enabled and backend is unavailable", () => {
    const unsupported: SandboxSupport = {
      supported: false,
      backend: "none",
      reason: "no backend here",
    };
    expect(() =>
      wrapSandboxedCommand("echo should-not-run", {
        mode: "workspace",
        workspaceRoot: workspace,
        support: unsupported,
      }),
    ).toThrow(SandboxUnavailableError);

    expect(
      wrapSandboxedCommand("echo ok", {
        mode: "off",
        workspaceRoot: workspace,
        support: unsupported,
      }),
    ).toEqual({
      file: "/bin/sh",
      args: ["-c", "echo ok"],
      sandboxed: false,
      backend: "none",
      mode: "off",
    });
  });

  test("doctor reports sandbox backend availability and active mode", async () => {
    const okReport = await runDoctor({
      workspace,
      homeDir,
      env: { ANTHROPIC_API_KEY: "x" },
      versions: { node: "26.13.1" },
      sandboxMode: "strict",
      sandboxSupport: { supported: true, backend: "bwrap", path: "/usr/bin/bwrap" },
      run: async () => ({ exitCode: 0, stdout: "git version 2.50.0\n", stderr: "" }),
      fetch: async () => {
        throw new Error("no ollama");
      },
    });
    expect(okReport.checks.find((c) => c.id === "sandbox")).toEqual({
      id: "sandbox",
      label: "Sandbox",
      status: "ok",
      detail: "bwrap (/usr/bin/bwrap); mode: strict",
    });

    const failReport = await runDoctor({
      workspace,
      homeDir,
      env: { ANTHROPIC_API_KEY: "x" },
      versions: { node: "26.13.1" },
      sandboxMode: "workspace",
      sandboxSupport: { supported: false, backend: "none", reason: "missing bwrap" },
      run: async () => ({ exitCode: 0, stdout: "git version 2.50.0\n", stderr: "" }),
      fetch: async () => {
        throw new Error("no ollama");
      },
    });
    expect(failReport.ok).toBe(false);
    expect(failReport.checks.find((c) => c.id === "sandbox")).toEqual({
      id: "sandbox",
      label: "Sandbox",
      status: "fail",
      detail: "missing bwrap; mode: workspace",
    });
  });
});

describe("real macOS sandbox-exec integration", () => {
  const testDarwin = HAS_SEATBELT ? test : test.skip;

  testDarwin("allows writes inside workspace and blocks writes outside workspace", async () => {
    // Create an outside probe directory outside /tmp, /private/tmp, and os.tmpdir().
    let outsideDir: string | undefined;
    try {
      outsideDir = mkdtempSync(path.join(homedir(), ".mh-sandbox-probe-"));
    } catch {
      return;
    }
    try {
      const insideFile = path.join(workspace, "allowed.txt");
      const outsideFile = path.join(outsideDir, "blocked.txt");

      const tools = new CodingTools({
        workspaceRoot: workspace,
        permissions: new AllowAllPermissionPolicy(),
        sandboxMode: "workspace",
      });

      const ok = await tools.execute({
        id: "1",
        name: "run_shell",
        args: { command: `printf ok > "${insideFile}"` },
      });
      expect(ok.isError).toBe(false);
      expect(readFileSync(insideFile, "utf8")).toBe("ok");

      const blocked = await tools.execute({
        id: "2",
        name: "run_shell",
        args: { command: `printf nope > "${outsideFile}"` },
      });
      expect(blocked.isError).toBe(true);
      expect(blocked.exitCode).not.toBe(0);
      expect(existsSync(outsideFile)).toBe(false);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  testDarwin("strict mode blocks outbound network connections", async () => {
    const tools = new CodingTools({
      workspaceRoot: workspace,
      permissions: new AllowAllPermissionPolicy(),
      sandboxMode: "strict",
    });
    const result = await tools.execute({
      id: "3",
      name: "run_shell",
      args: {
        command: `node -e 'const net = require("node:net"); const s = net.connect({ host: "127.0.0.1", port: 80 }); s.on("error", (e) => { console.log(e.code); process.exit(42); }); s.on("connect", () => { s.destroy(); process.exit(0); });'`,
      },
    });
    expect(result.isError).toBe(true);
    expect(result.exitCode).toBe(42);
    expect(result.rawText).toContain("EPERM");
  });

  testDarwin("handles workspace paths with quotes and spaces in real Seatbelt", async () => {
    const quotedWs = path.join(workspace, 'space "quote" (dir)');
    mkdirSync(quotedWs, { recursive: true });
    const wrapped = wrapSandboxedCommand('printf works > "file.txt"', {
      mode: "workspace",
      workspaceRoot: quotedWs,
    });
    const res = spawnSync(wrapped.file, wrapped.args, { cwd: quotedWs, encoding: "utf8" });
    expect(res.status).toBe(0);
    expect(readFileSync(path.join(quotedWs, "file.txt"), "utf8")).toBe("works");
  });

  testDarwin("enforces sandbox inside BackgroundShells", async () => {
    let outsideDir: string | undefined;
    try {
      outsideDir = mkdtempSync(path.join(homedir(), ".mh-sandbox-bg-"));
    } catch {
      return;
    }
    const notices = new NoticeBoard();
    const shells = new BackgroundShells({
      cwd: workspace,
      logDir: path.join(base, "logs"),
      notices,
      sandboxMode: "workspace",
      earlyExitMs: 5_000,
    });
    try {
      const outsideFile = path.join(outsideDir, "bg-blocked.txt");
      const failed = await shells.start(`printf nope > "${outsideFile}"`);
      expect(failed.isError).toBe(true);
      expect(existsSync(outsideFile)).toBe(false);

      const insideFile = path.join(workspace, "bg-ok.txt");
      const ok = await shells.start(`printf yes > "${insideFile}"`);
      expect(ok.isError).toBe(false);
      expect(readFileSync(insideFile, "utf8")).toBe("yes");
    } finally {
      shells.close();
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
