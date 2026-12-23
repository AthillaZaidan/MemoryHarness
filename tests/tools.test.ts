import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CORE_TOOL_DEFINITIONS,
  CodingTools,
  DEFAULT_OUTPUT_LIMITS,
  type CodingToolsOptions,
} from "../src/api-lane/tools.js";
import {
  AllowAllPermissionPolicy,
  DenyAllPermissionPolicy,
  InteractivePermissionPolicy,
} from "../src/core/permissions.js";
import { listTrackedPids } from "../src/core/process-registry.js";
import type { PermissionPolicy, PermissionRequest } from "../src/core/types.js";

let base: string;
let root: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "mh-tools-")));
  root = path.join(base, "work");
  mkdirSync(path.join(root, "src"), { recursive: true });
  mkdirSync(path.join(root, "node_modules"));
  writeFileSync(path.join(root, "src/a.ts"), "one\ntwo\nthree\n");
  writeFileSync(path.join(root, "node_modules/dep.ts"), "two\n");
  writeFileSync(path.join(base, "secret.ts"), "two secret\n");
  symlinkSync(base, path.join(root, "escape"));
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

const run = (
  name: string,
  args: Record<string, unknown>,
  options: Partial<CodingToolsOptions> = {},
  signal?: AbortSignal,
) =>
  new CodingTools({
    workspaceRoot: root,
    permissions: new AllowAllPermissionPolicy(),
    ...options,
  }).execute({ id: "c", name, args }, signal);

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("declares nine immutable tools in a fixed order", () => {
  expect(CORE_TOOL_DEFINITIONS.map((tool) => tool.name)).toEqual([
    "read_file",
    "edit_file",
    "grep",
    "glob",
    "run_shell",
    "branch",
    "fold",
    "discard",
    "unfold",
  ]);
  expect(Object.isFrozen(CORE_TOOL_DEFINITIONS)).toBe(true);
  expect(Object.isFrozen(CORE_TOOL_DEFINITIONS[0]!.inputSchema["properties"])).toBe(true);
});

describe("read_file", () => {
  test("returns content verbatim or an inclusive line range", async () => {
    expect((await run("read_file", { path: "src/a.ts" })).rawText).toBe("one\ntwo\nthree\n");
    expect((await run("read_file", { path: "src/a.ts", startLine: 2, endLine: 3 })).rawText).toBe(
      "two\nthree",
    );
    expect((await run("read_file", { path: "src/a.ts", startLine: 9 })).isError).toBe(true);
  });

  test("rejects escapes, directories, and invalid arguments", async () => {
    for (const args of [
      { path: "../secret.ts" },
      { path: "escape/secret.ts" },
      { path: "src" },
      { path: "missing" },
      {},
      { path: "src/a.ts", startLine: 0 },
    ]) {
      const result = await run("read_file", args);
      expect(result.isError).toBe(true);
      expect(result.rawText).not.toContain("two secret");
    }
  });

  test("bounds output to whole lines and says where to continue", async () => {
    const limits = { outputLimits: DEFAULT_OUTPUT_LIMITS };
    const read = (args: Record<string, unknown>) =>
      run("read_file", { path: "big.txt", ...args }, limits);
    writeFileSync(path.join(root, "big.txt"), "x\n".repeat(5_000));
    const first = await read({});
    expect(first.startLine).toBe(1);
    expect(first.rawText).toEndWith("x\n[lines 1-2000 of 5000; continue with startLine=2001]");
    const second = await read({ startLine: 2_001 });
    expect(second.startLine).toBe(2_001);
    expect(second.rawText).toEndWith("[lines 2001-4000 of 5000; continue with startLine=4001]");
    expect((await read({ startLine: 4_001 })).rawText).toBe(Array(1_000).fill("x").join("\n"));
    expect((await read({ startLine: 10, endLine: 11 })).rawText).toBe("x\nx");

    writeFileSync(path.join(root, "big.txt"), `${"\u00e9".repeat(49)}\n`.repeat(1_000));
    const wide = (await read({})).rawText;
    const [body, note] = wide.split("\n[");
    expect(Buffer.byteLength(body!)).toBeLessThan(15 * 1024);
    expect(note).toBe("lines 1-155 of 1000; continue with startLine=156]");

    writeFileSync(path.join(root, "big.txt"), "y".repeat(20_000));
    expect((await read({})).rawText).toHaveLength(20_000);
    expect((await run("read_file", { path: "src/a.ts" }, limits)).rawText).toBe("one\ntwo\nthree\n");
  });

  test("summarizes binary files", async () => {
    writeFileSync(path.join(root, "b.bin"), Buffer.from([1, 0, 2]));
    expect((await run("read_file", { path: "b.bin" })).rawText).toMatch(
      /^Binary file: 3 bytes, sha256=[0-9a-f]{64}$/,
    );
  });
});

describe("edit_file", () => {
  const edit = (args: Record<string, unknown>, options?: Partial<CodingToolsOptions>) =>
    run("edit_file", { path: "src/a.ts", ...args }, options);
  const content = (file = "src/a.ts") => readFileSync(path.join(root, file), "utf8");

  test("replaces literal text without interpreting replacement patterns", async () => {
    const result = await edit({ oldString: "two", newString: "$& $1" });
    expect(result.isError).toBe(false);
    expect(content()).toBe("one\n$& $1\nthree\n");
  });

  test("requires a unique match unless replaceAll is set", async () => {
    expect((await edit({ oldString: "e", newString: "E" })).rawText).toContain("3 times");
    expect(content()).toBe("one\ntwo\nthree\n");
    await edit({ oldString: "e", newString: "E", replaceAll: true });
    expect(content()).toBe("onE\ntwo\nthrEE\n");
    expect((await edit({ oldString: "absent", newString: "" })).isError).toBe(true);
  });

  test("creates new files but never overwrites with an empty oldString", async () => {
    await run("edit_file", { path: "new/dir/b.ts", oldString: "", newString: "hi" });
    expect(content("new/dir/b.ts")).toBe("hi");
    expect((await edit({ oldString: "", newString: "gone" })).rawText).toContain("already exists");
    expect(content()).toBe("one\ntwo\nthree\n");
  });

  test("denied or escaping edits touch nothing", async () => {
    const denied = await edit(
      { oldString: "one", newString: "x" },
      { permissions: new DenyAllPermissionPolicy() },
    );
    expect(denied.rawText).toContain("permission denied");
    expect(content()).toBe("one\ntwo\nthree\n");
    await run("edit_file", { path: "escape/evil.ts", oldString: "", newString: "x" });
    expect(existsSync(path.join(base, "evil.ts"))).toBe(false);
  });

  test("never writes inside .git, even through a symlink", async () => {
    mkdirSync(path.join(root, ".git/hooks"), { recursive: true });
    writeFileSync(path.join(root, ".git/config"), "original");
    symlinkSync(path.join(root, ".git"), path.join(root, "alias"));
    for (const target of [".git/config", "alias/config"]) {
      const result = await run("edit_file", { path: target, oldString: "original", newString: "x" });
      expect(result.rawText).toContain(".git directory");
    }
    await run("edit_file", { path: "alias/hooks/pre-commit", oldString: "", newString: "x" });
    expect(content(".git/config")).toBe("original");
    expect(existsSync(path.join(root, ".git/hooks/pre-commit"))).toBe(false);
    expect((await run("read_file", { path: ".git/config" })).rawText).toBe("original");
  });

  const recording = (onCheck?: () => void) => {
    const requests: PermissionRequest[] = [];
    const permissions: PermissionPolicy = {
      check: async (request) => {
        requests.push(request);
        onCheck?.();
        return "allow";
      },
    };
    return { requests, permissions };
  };

  test("fills an existing empty file", async () => {
    writeFileSync(path.join(root, "empty.txt"), "");
    const result = await run("edit_file", { path: "empty.txt", oldString: "", newString: "hi\n" });
    expect(result.isError).toBe(false);
    expect(content("empty.txt")).toBe("hi\n");
  });

  test("counts overlapping matches and reports their lines", async () => {
    writeFileSync(path.join(root, "o.txt"), "x\naaa\ny\naa\n");
    const args = { path: "o.txt", oldString: "aa", newString: "b" };
    const ambiguous = await run("edit_file", args);
    expect(ambiguous.rawText).toContain("matches 3 times (lines 2, 4)");
    expect(content("o.txt")).toBe("x\naaa\ny\naa\n");
    const all = await run("edit_file", { ...args, replaceAll: true });
    expect(all.rawText).toContain("2 replacements");
    expect(content("o.txt")).toBe("x\nba\ny\nb\n");
  });

  test("falls back to normalized matching and keeps the BOM and CRLF endings", async () => {
    writeFileSync(
      path.join(root, "w.txt"),
      "\uFEFFfirst\r\nsay \u201Chi\u201D \u2014 it\u2019s  \r\nnext\r\nlast\r\n",
    );
    const result = await run("edit_file", {
      path: "w.txt",
      oldString: "first\nsay \"hi\" - it's\nnext",
      newString: "one\ntwo",
    });
    expect(result.rawText).toContain("matched after normalizing");
    expect(content("w.txt")).toBe("\uFEFFone\r\ntwo\r\nlast\r\n");
    await run("edit_file", { path: "w.txt", oldString: "last", newString: "a\nb" });
    expect(content("w.txt")).toBe("\uFEFFone\r\ntwo\r\na\r\nb\r\n");
    await run("edit_file", { path: "w.txt", oldString: "\uFEFFone", newString: "1" });
    expect(content("w.txt")).toBe("\uFEFF1\r\ntwo\r\na\r\nb\r\n");
  });

  test("normalized matching replaces trailing whitespace but keeps the line break", async () => {
    writeFileSync(path.join(root, "t.txt"), "foo bar\nfoo  \t\nend\n");
    const spaced = { path: "t.txt", oldString: "foo   ", newString: "x" };
    expect((await run("edit_file", spaced)).isError).toBe(false);
    expect(content("t.txt")).toBe("foo bar\nx\nend\n");
    const blank = await run("edit_file", { path: "t.txt", oldString: "    ", newString: "x" });
    expect(blank.rawText).toContain("was not found");
  });

  test("points at the closest region when nothing matches", async () => {
    const result = await edit({ oldString: "one\ntwo\nfour", newString: "x" });
    expect(result.rawText).toContain("was not found; closest region is lines 1-3:\none\ntwo\nthree");
    expect((await edit({ oldString: "zebra", newString: "x" })).rawText).toEndWith("was not found");
  });

  test("asks with a workspace scope and a diff preview", async () => {
    const { requests, permissions } = recording();
    const result = await edit({ oldString: "two", newString: "2\n2.5" }, { permissions });
    const diff = "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,4 @@\n one\n-two\n+2\n+2.5\n three";
    expect(requests).toMatchObject([
      { grantScope: `edit_file:${root}`, preview: { diff, added: 2, removed: 1 } },
    ]);
    expect(result.rawText).toBe(`Edited src/a.ts (1 replacement)\n${diff}`);
    await run("edit_file", { path: "n.txt", oldString: "", newString: "hi" }, { permissions });
    expect(requests[1]!.preview).toEqual({
      diff: "--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1,1 @@\n+hi\n\\ No newline at end of file",
      added: 1,
      removed: 0,
    });
  });

  test("splits distant replacements into hunks with correct line numbers", async () => {
    const lines = Array.from({ length: 30 }, (_, index) => `l${index + 1}`);
    lines[1] = lines[27] = "same";
    writeFileSync(path.join(root, "h.txt"), `${lines.join("\n")}\n`);
    const { rawText } = await run("edit_file", {
      path: "h.txt",
      oldString: "same",
      newString: "a\nb",
      replaceAll: true,
    });
    expect(rawText.match(/@@.*@@/g)).toEqual(["@@ -1,5 +1,6 @@", "@@ -25,6 +26,7 @@"]);
  });

  test("rejects invalid edits before asking", async () => {
    const { requests, permissions } = recording();
    await edit({ oldString: "absent", newString: "x" }, { permissions });
    expect((await edit({ oldString: "one", newString: "one" }, { permissions })).isError).toBe(true);
    expect(requests).toEqual([]);
  });

  test("does not overwrite a file that changed while permission was pending", async () => {
    const { permissions } = recording(() => writeFileSync(path.join(root, "src/a.ts"), "one new\n"));
    const changed = await edit({ oldString: "one", newString: "1" }, { permissions });
    expect(changed.rawText).toContain("file changed since");
    expect(content()).toBe("one new\n");
    const created = recording(() => writeFileSync(path.join(root, "n.txt"), "theirs"));
    await run("edit_file", { path: "n.txt", oldString: "", newString: "ours" }, created);
    expect(content("n.txt")).toBe("theirs");
  });

  test("writes atomically through symlinks, keeping the mode and leaving no temp file", async () => {
    const file = path.join(root, "src/a.ts");
    chmodSync(file, 0o755);
    symlinkSync(file, path.join(root, "link.ts"));
    const inode = statSync(file).ino;
    await run("edit_file", { path: "link.ts", oldString: "one", newString: "1" });
    expect(lstatSync(path.join(root, "link.ts")).isSymbolicLink()).toBe(true);
    expect(content()).toStartWith("1\n");
    expect(statSync(file).mode & 0o777).toBe(0o755);
    expect(statSync(file).ino).not.toBe(inode);
    expect(readdirSync(path.join(root, "src"))).toEqual(["a.ts"]);
    chmodSync(file, 0o444);
    expect((await edit({ oldString: "two", newString: "2" })).isError).toBe(true);
    expect(content()).toContain("two");
  });

  test("refuses to corrupt files that are not valid UTF-8", async () => {
    writeFileSync(path.join(root, "latin.txt"), Buffer.from([0x61, 0xe9, 0x62]));
    const result = await run("edit_file", { path: "latin.txt", oldString: "a", newString: "b" });
    expect(result.rawText).toContain("not valid UTF-8");
  });

  test("notifies baseline hooks around the write", async () => {
    const seen: string[] = [];
    await edit(
      { oldString: "one", newString: "1" },
      {
        beforeEdit: (rel) => void seen.push(`before ${rel} ${content().slice(0, 3)}`),
        afterEdit: (rel) => void seen.push(`after ${rel} ${content().slice(0, 1)}`),
      },
    );
    expect(seen).toEqual(["before src/a.ts one", "after src/a.ts 1"]);
  });
});

describe("grep and glob", () => {
  test("search literally, skipping ignored directories and symlinks", async () => {
    writeFileSync(path.join(root, "src/b.ts"), "a.*b TWO\n");
    expect((await run("grep", { pattern: "two" })).rawText).toBe("src/a.ts:2: two");
    expect((await run("grep", { pattern: "two", ignoreCase: true })).rawText).toBe(
      "src/a.ts:2: two\nsrc/b.ts:1: a.*b TWO",
    );
    expect((await run("grep", { pattern: ".*", path: "src", glob: "b.*" })).rawText).toStartWith(
      "src/b.ts:1:",
    );
    expect((await run("grep", { pattern: "zzz" })).rawText).toBe("No matches found.");
    expect((await run("grep", { pattern: "two", path: "escape" })).isError).toBe(true);
  });

  test("windows very long matching lines", async () => {
    writeFileSync(path.join(root, "long.txt"), `${"x".repeat(9_000)}NEEDLE${"y".repeat(9_000)}`);
    const { rawText } = await run("grep", { pattern: "NEEDLE" });
    expect(rawText).toContain("NEEDLE");
    expect(rawText.length).toBeLessThan(700);
  });

  test("normalizes glob patterns", async () => {
    for (const pattern of ["./src/*.ts", "*.ts", "a.ts"]) {
      expect((await run("glob", { pattern })).rawText).toBe("src/a.ts");
    }
    expect((await run("grep", { pattern: "two", glob: "*.ts" })).rawText).toBe("src/a.ts:2: two");
  });

  test("keeps results ordered across concurrent reads and skips unreadable directories", async () => {
    mkdirSync(path.join(root, "many"));
    mkdirSync(path.join(root, "locked"), { mode: 0o000 });
    const names = Array.from({ length: 40 }, (_, index) => `f${String(index).padStart(2, "0")}`);
    for (const name of names) writeFileSync(path.join(root, "many", name), "hit\n");
    const { rawText } = await run("grep", { pattern: "hit" });
    expect(rawText).toBe(names.map((name) => `many/${name}:1: hit`).join("\n"));
    chmodSync(path.join(root, "locked"), 0o700);
  });

  test("matches a regular expression only when asked", async () => {
    writeFileSync(path.join(root, "src/c.ts"), "t.o\r\nTomato\r\n");
    const grep = async (args: Record<string, unknown>) => (await run("grep", args)).rawText;
    expect(await grep({ pattern: "t.o" })).toBe("src/c.ts:1: t.o\r");
    expect(await grep({ pattern: "^t.o$", regex: true })).toBe("src/a.ts:2: two\nsrc/c.ts:1: t.o\r");
    expect(await grep({ pattern: "^TOM", regex: true, ignoreCase: true })).toContain("src/c.ts:2:");
    expect(await grep({ pattern: "(", regex: true })).toContain("not a valid regular expression");
    expect(await grep({ pattern: "(a+)+$", regex: true })).toContain("nests quantifiers");
    expect(await grep({ pattern: "(two|one)+", regex: true })).toContain("src/a.ts:1: one");
  });

  test("streams files above the read limit", async () => {
    const line = `${"x".repeat(99)}\n`;
    const filler = line.repeat(110_000);
    writeFileSync(path.join(root, "huge.log"), `${filler}NEEDLE \u00e9\n${line}NEEDLE end`);
    expect((await run("grep", { pattern: "NEEDLE" })).rawText).toBe(
      "huge.log:110001: NEEDLE \u00e9\nhuge.log:110003: NEEDLE end",
    );
    writeFileSync(path.join(root, "huge.log"), `${"y".repeat(9_000_000)}NEEDLE${"y".repeat(4_000_000)}`);
    const { rawText } = await run("grep", { pattern: "NEEDLE" });
    expect(rawText).toStartWith("huge.log:1: ");
    expect(rawText.split("\n")).toHaveLength(1);
    expect(rawText).toContain("NEEDLE");
  });

  test("stops at the configured match limit", async () => {
    writeFileSync(path.join(root, "src/many.ts"), "hit\n".repeat(150));
    const search = async (options: Partial<CodingToolsOptions>) =>
      (await run("grep", { pattern: "hit" }, options)).rawText.split("\n");
    expect(await search({})).toHaveLength(150);
    const limited = await search({ outputLimits: DEFAULT_OUTPUT_LIMITS });
    expect(limited).toHaveLength(101);
    expect(limited.at(-1)).toBe("[stopped after 100 matches; narrow the search]");
  });

  test("reports skipped binary and unreadable files", async () => {
    writeFileSync(path.join(root, "b.bin"), Buffer.from([0, 1]));
    writeFileSync(path.join(root, "c.bin"), Buffer.from([0, 1]));
    writeFileSync(path.join(root, "locked.txt"), "two", { mode: 0o000 });
    expect((await run("grep", { pattern: "two" })).rawText).toBe(
      "src/a.ts:2: two\n[skipped 2 binary files and 1 unreadable file]",
    );
  });

  test("lists matching files in sorted order", async () => {
    writeFileSync(path.join(root, "z.ts"), "");
    expect((await run("glob", { pattern: "**/*.ts" })).rawText).toBe("src/a.ts\nz.ts");
    expect((await run("glob", { pattern: "../**" })).rawText).toBe("No files matched.");
  });
});

describe("file discovery in a git workspace", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd,
      stdio: "ignore",
    });

  beforeEach(() => {
    git(root, "init", "-q");
    mkdirSync(path.join(root, "build"));
    writeFileSync(path.join(root, ".gitignore"), "build/\n*.log\n");
    writeFileSync(path.join(root, "build/out.ts"), "two\n");
    writeFileSync(path.join(root, "debug.log"), "two\n");
    git(root, "add", "src", ".gitignore");
  });

  test("skips ignored files but finds untracked ones", async () => {
    writeFileSync(path.join(root, "new \u00e9.ts"), "two\n");
    expect((await run("grep", { pattern: "two" })).rawText).toBe(
      "new \u00e9.ts:1: two\nsrc/a.ts:2: two",
    );
    expect((await run("glob", { pattern: "**/*.ts" })).rawText).toBe("new \u00e9.ts\nsrc/a.ts");
  });

  test("searches an ignored directory when it is named explicitly", async () => {
    expect((await run("grep", { pattern: "two", path: "build" })).rawText).toBe(
      "build/out.ts:1: two",
    );
    expect((await run("glob", { pattern: "*", path: "node_modules" })).rawText).toBe(
      "node_modules/dep.ts",
    );
  });

  test("ignores deleted files and tracked paths that now cross a symlink", async () => {
    mkdirSync(path.join(root, "moved"));
    writeFileSync(path.join(root, "moved/secret.ts"), "");
    writeFileSync(path.join(root, "gone.ts"), "");
    git(root, "add", "moved", "gone.ts");
    rmSync(path.join(root, "moved"), { recursive: true });
    rmSync(path.join(root, "gone.ts"));
    symlinkSync(base, path.join(root, "moved"));
    expect((await run("glob", { pattern: "*.ts" })).rawText).toBe("src/a.ts");
    expect((await run("grep", { pattern: "secret" })).rawText).toBe("No matches found.");
  });

  test("descends into nested repositories with their own ignore rules", async () => {
    const nested = path.join(root, "nested");
    mkdirSync(nested);
    git(nested, "init", "-q");
    writeFileSync(path.join(nested, ".gitignore"), "skip.ts\n");
    writeFileSync(path.join(nested, "skip.ts"), "");
    writeFileSync(path.join(nested, "keep.ts"), "");
    expect((await run("glob", { pattern: "nested/*.ts" })).rawText).toBe("nested/keep.ts");
  });
});

describe("run_shell", () => {
  test("reports output and exit codes from the workspace root", async () => {
    const ok = await run("run_shell", { command: "pwd; echo err >&2" });
    expect(ok).toMatchObject({ isError: false, exitCode: 0 });
    expect(ok.rawText).toContain(root);
    expect(ok.rawText).toContain("err");
    const failed = await run("run_shell", { command: "printf bad; exit 3" });
    expect(failed).toMatchObject({ isError: true, exitCode: 3, rawText: "bad\n[exit code 3]" });
    expect((await run("run_shell", { command: "true" })).rawText).toBe("(no output)");
  });

  test("strips provider keys and closes stdin", async () => {
    const env = { PATH: process.env["PATH"], ANTHROPIC_API_KEY: "sk-secret", KEEP: "kept" };
    const result = await run("run_shell", { command: "cat; env" }, { env });
    expect(result.rawText).toContain("KEEP=kept");
    expect(result.rawText).not.toContain("sk-secret");
  });

  test("fails instead of opening an editor or asking for a password", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    const env = { PATH: process.env["PATH"], EDITOR: "vim", FORCE_COLOR: "1" };
    const commit = await run("run_shell", { command: "git commit --allow-empty" }, { env });
    expect(commit.isError).toBe(true);
    const settings = await run("run_shell", { command: "env" }, { env });
    for (const setting of ["EDITOR=false", "GIT_TERMINAL_PROMPT=0", "PAGER=cat", "NO_COLOR=1"]) {
      expect(settings.rawText).toContain(setting);
    }
    expect(settings.rawText).not.toContain("FORCE_COLOR");
  });

  test("does not run denied commands", async () => {
    await run(
      "run_shell",
      { command: "touch ran" },
      { permissions: new DenyAllPermissionPolicy() },
    );
    expect(existsSync(path.join(root, "ran"))).toBe(false);
  });

  test("a session grant covers only the exact command", async () => {
    const asked: string[] = [];
    const permissions = new InteractivePermissionPolicy(async ({ target }) => {
      asked.push(target);
      return "allow_session";
    });
    for (const command of ["echo a", "echo a", "echo a; echo b"]) {
      expect((await run("run_shell", { command }, { permissions })).isError).toBe(false);
    }
    expect(asked).toEqual(["echo a", "echo a; echo b"]);
  });

  test("kills the whole process group on timeout", async () => {
    const result = await run("run_shell", {
      command: "sleep 30 & echo $!; wait",
      timeoutMs: 300,
    });
    expect(result.isError).toBe(true);
    expect(result.rawText).toContain("timed out after 300 ms");
    await Bun.sleep(50);
    expect(isAlive(Number.parseInt(result.rawText, 10))).toBe(false);
  });

  test("kills the process group on abort", async () => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 200);
    const started = Date.now();
    const result = await run("run_shell", { command: "sleep 30" }, {}, abort.signal);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.isError).toBe(true);
    expect(result.rawText).toContain("interrupted by user");
  });

  test("returns when the shell exits even if a background child holds the pipes", async () => {
    const result = await run("run_shell", { command: "sleep 5 & echo $!" });
    expect(result.exitCode).toBe(0);
    expect(result.rawText).toContain("background processes");
    process.kill(Number.parseInt(result.rawText, 10), "SIGKILL");
  });

  test("streams to a partial file, then renames it into place", async () => {
    const partialPath = path.join(base, "out_1.partial");
    const finalPath = path.join(base, "out_1.txt");
    const result = await run(
      "run_shell",
      { command: `echo first; test -s ${partialPath} || sleep 0.2; test -s ${partialPath}` },
      { beginShellCapture: async () => ({ ref: "out_1", partialPath, finalPath }) },
    );
    expect(result.exitCode).toBe(0);
    expect(existsSync(partialPath)).toBe(false);
    expect(readFileSync(finalPath, "utf8")).toBe(result.rawText);
    expect(statSync(finalPath).mode & 0o777).toBe(0o600);
    expect(result.capture).toMatchObject({ ref: "out_1", path: finalPath, bytes: 6, lines: 1 });
  });

  test("keeps the head and tail of capped output, on disk as well", async () => {
    const partialPath = path.join(base, "out_2.partial");
    const finalPath = path.join(base, "out_2.txt");
    const result = await run(
      "run_shell",
      { command: "echo START; head -c 3000000 /dev/zero | tr '\\0' x; echo; echo FINAL ERROR; exit 2" },
      {
        shellCaptureCapBytes: 1024 * 1024,
        beginShellCapture: async () => ({ ref: "out_2", partialPath, finalPath }),
      },
    );
    const { rawText } = result;
    const marker = /x\n\[\.\.\. (\d+) bytes of output omitted \.\.\.\]\nx/.exec(rawText)!;
    expect(rawText).toStartWith("START\nxxx");
    expect(marker.index).toBe(Math.floor(1024 * 1024 * 0.2) - 1);
    expect(Number(marker[1])).toBe(3_000_019 - (1024 * 1024 - 1024));
    expect(rawText).toMatch(
      /x\nFINAL ERROR\n\[capture capped at 1 MB; \d+ bytes dropped\]\n\[exit code 2\]$/,
    );
    expect(Buffer.byteLength(rawText)).toBeLessThanOrEqual(1024 * 1024);
    expect(readFileSync(finalPath, "utf8")).toBe(rawText);
    expect(result.capture!.bytes).toBe(Buffer.byteLength(rawText));
  });

  test("never splits a character at the cut", async () => {
    for (const pad of ["", "a", "ab"]) {
      const { rawText } = await run(
        "run_shell",
        { command: `printf '${pad}'; yes \u20ac | head -n 5000 | tr -d '\\n'` },
        { shellCaptureCapBytes: 4_096 },
      );
      expect(rawText).toContain("bytes of output omitted");
      expect(rawText).not.toContain("\uFFFD");
    }
  });

  test("keeps ring order when output arrives in many chunks", async () => {
    const { rawText } = await run(
      "run_shell",
      { command: "i=0; while [ $i -lt 3000 ]; do echo $i; i=$((i+1)); done" },
      { shellCaptureCapBytes: 8_192 },
    );
    const tail = rawText.split("omitted ...]\n")[1]!.split("\n").slice(1, -1).map(Number);
    expect(tail.at(-1)).toBe(2_999);
    tail.forEach((value, index) => expect(value).toBe(tail[0]! + index));
  });

  test("reports every executed command to afterShell", async () => {
    const seen: [string, number | undefined][] = [];
    const afterShell = (command: string, exitCode: number | undefined) =>
      void seen.push([command, exitCode]);
    await run("run_shell", { command: "exit 4" }, { afterShell });
    await run("run_shell", { command: "sleep 9", timeoutMs: 50 }, { afterShell });
    const permissions = new DenyAllPermissionPolicy();
    await run("run_shell", { command: "true" }, { afterShell, permissions });
    expect(seen).toEqual([
      ["exit 4", 4],
      ["sleep 9", undefined],
    ]);
  });

  test("tracks the child pid only while it runs", async () => {
    const before = listTrackedPids();
    const pending = run("run_shell", { command: "echo $$; sleep 0.3" });
    await Bun.sleep(150);
    const during = listTrackedPids().filter((pid) => !before.includes(pid));
    const pid = Number.parseInt((await pending).rawText, 10);
    expect(during).toContain(pid);
    await Bun.sleep(20);
    expect(listTrackedPids()).not.toContain(pid);
  });
});

test("unknown tools and pre-aborted calls return errors", async () => {
  expect((await run("nope", {})).isError).toBe(true);
  expect((await run("glob", { pattern: "*" }, {}, AbortSignal.abort())).rawText).toContain(
    "interrupted",
  );
});
