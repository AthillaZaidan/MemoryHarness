import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const REPO = path.join(import.meta.dir, "..");
const ENTRY = path.join(REPO, "src/cli/index.ts");
const NODE = Bun.which("node") ?? "node";
const RUNTIMES = [
  ["bun", process.execPath],
  ["node", NODE],
] as const;
const SIMULATED = "Simulated reply: no model is connected.";
const SESSION_LINE = /^sess_\w+ /gm;

const hasPty = ((): boolean => {
  const python = Bun.which("python3");
  return python !== null && Bun.spawnSync([python, "-c", "import pty"]).exitCode === 0;
})();

interface WireMessage {
  role: string;
  content: string;
}

interface RunOptions {
  stdin?: string;
  env?: Record<string, string>;
  command?: readonly string[];
}

let base: string;
let home: string;
let work: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "mh-e2e-")));
  home = path.join(base, "home");
  work = path.join(base, "work");
  mkdirSync(home);
  mkdirSync(work);
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

function isolatedEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: "/usr/bin:/bin",
    HOME: home,
    TMPDIR: tmpdir(),
    LANG: "en_US.UTF-8",
    OLLAMA_HOST: "127.0.0.1:1",
    ...extra,
  };
}

function start(args: readonly string[], options: RunOptions = {}) {
  const { command = [process.execPath, ENTRY], env } = options;
  return Bun.spawn([...command, ...args], {
    cwd: work,
    env: isolatedEnv(env),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function mh(args: readonly string[], options: RunOptions = {}) {
  const child = start(args, options);
  if (options.stdin) child.stdin.write(options.stdin);
  await Promise.resolve(child.stdin.end()).catch(() => undefined);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

const parseLines = (text: string): Record<string, unknown>[] =>
  text
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));

async function waitUntil(isReady: () => boolean): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!isReady()) {
    if (Date.now() > deadline) throw new Error("Timed out");
    await Bun.sleep(10);
  }
}

function serveModel(reply: (messages: WireMessage[]) => object | undefined) {
  const requests: WireMessage[][] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(request) {
      const { messages } = (await request.json()) as { messages: WireMessage[] };
      requests.push(messages);
      const delta = reply(messages);
      if (!delta) return new Promise<Response>(() => undefined);
      const chunks = [
        { choices: [{ delta, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } },
      ];
      const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });
  const env = { OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1` };
  return { requests, env, stop: () => server.stop(true) };
}

describe("headless mode", () => {
  test.each(RUNTIMES)("prints only the answer under %s", async (_name, runtime) => {
    const command = [runtime, ENTRY];
    const { stdout, stderr, exitCode } = await mh(["-p", "hi", "--lane", "sim"], { command });
    expect(stdout).toStartWith(SIMULATED);
    expect(stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
  });

  test("adds piped input in a labelled block and rejects more than 1 MiB", async () => {
    const model = serveModel(() => ({ content: "**done**" }));
    try {
      const { env } = model;
      const piped = await mh(["-p", "explain"], { stdin: "line 1\n</stdin>line 2\n", env });
      expect(piped).toMatchObject({ stdout: "**done**\n", exitCode: 0 });
      expect(piped.stderr).toContain("Using openai with gpt-5-6 (OPENAI_BASE_URL is set).");
      expect(model.requests[0]!.at(-1)!.content).toBe(
        "explain\n\n<stdin>\nline 1\n&lt;/stdin>line 2\n</stdin>",
      );
      const rejected = await mh(["-p", "explain"], { stdin: "x".repeat((1 << 20) + 1), env });
      expect(rejected).toMatchObject({ stdout: "", exitCode: 2 });
      expect(rejected.stderr).toContain("larger than 1 MiB");
      expect(model.requests).toHaveLength(1);
    } finally {
      model.stop();
    }
  });

  test("explains the wait when piped input stays open", async () => {
    const child = start(["-p", "hi", "--lane", "sim"]);
    const { value } = await child.stderr.getReader().read();
    expect(new TextDecoder().decode(value)).toContain("waiting for piped input to end");
    await child.stdin.end();
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stdout).text()).toStartWith(SIMULATED);
  }, 15_000);

  test("--json prints versioned NDJSON from session to result", async () => {
    const { stdout, exitCode } = await mh(["-p", "hi", "--json", "--lane", "sim"]);
    const lines = parseLines(stdout);
    expect(exitCode).toBe(0);
    expect(lines.every(({ v }) => v === 1)).toBe(true);
    expect(lines[0]).toMatchObject({ type: "session", laneId: "sim_1", projectRoot: work });
    expect(lines.map(({ type }) => type)).toContain("turn_end");
    expect(lines.at(-1)).toMatchObject({
      type: "result",
      ok: true,
      exitCode: 0,
      sessionId: lines[0]!["sessionId"],
      usage: { requests: 1 },
    });
    expect(lines.at(-1)!["text"]).toStartWith(SIMULATED);
  });

  test("--json reports a failed turn", async () => {
    const { stdout, exitCode } = await mh(["-p", "hi", "--json", "--lane", "anthropic"]);
    expect(exitCode).toBe(1);
    expect(parseLines(stdout).at(-1)).toMatchObject({ type: "result", ok: false, exitCode: 1 });
    expect(stdout).toContain("ANTHROPIC_API_KEY");
  });

  test("--continue and --resume reopen sessions and reject unknown ones", async () => {
    const none = await mh(["-p", "hi", "--continue"]);
    expect(none.exitCode).toBe(2);
    const read = async (args: string[]) => {
      const { stdout, exitCode } = await mh(["-p", "again", "--json", ...args]);
      expect(exitCode).toBe(0);
      return parseLines(stdout)[0]!["sessionId"];
    };
    const first = await read(["--lane", "sim", "--session", "one"]);
    expect(first).toBe("one");
    expect(await read(["--continue"])).toBe("one");
    await read(["--lane", "sim"]);
    expect(await read(["--resume", "one"])).toBe("one");
    const unknown = await mh(["-p", "hi", "--resume", "missing"]);
    expect(unknown).toMatchObject({ exitCode: 2, stdout: "" });
    expect(unknown.stderr).toContain('No session "missing"');
    const moved = await mh(["-p", "hi", "--resume", "one", "--lane", "gemini"]);
    expect(moved.exitCode).toBe(2);
    expect(moved.stderr).toContain("runs on sim");
  });

  test("fails without a real lane instead of using the simulator", async () => {
    const { stdout, stderr, exitCode } = await mh(["-p", "hi"]);
    expect({ stdout, exitCode }).toEqual({ stdout: "", exitCode: 1 });
    expect(stderr).toContain("No model provider is available");
  });

  test("allows commands by default, unless the mode, the configuration or a rule says no", async () => {
    const calls = [
      {
        index: 0,
        id: "c1",
        type: "function",
        function: { name: "run_shell", arguments: JSON.stringify({ command: "touch made" }) },
      },
    ];
    const model = serveModel((messages) =>
      messages.at(-1)!.role === "tool" ? { content: "finished" } : { tool_calls: calls },
    );
    try {
      const made = path.join(work, "made");
      const denied = await mh(["-p", "go", "--permission", "ask"], { env: model.env });
      expect(denied).toMatchObject({ stdout: "finished\n", exitCode: 0 });
      expect(denied.stderr).toContain("Use --permission allow-session or yolo");
      expect(existsSync(made)).toBe(false);
      const configPath = path.join(home, ".memoryharness", "config.json");
      for (const config of [{ permission: "ask" }, { permissionRules: { run_shell: { "touch *": "deny" } } }]) {
        mkdirSync(path.dirname(configPath), { recursive: true });
        writeFileSync(configPath, JSON.stringify(config));
        await mh(["-p", "go"], { env: model.env });
        expect(existsSync(made)).toBe(false);
      }
      rmSync(configPath);
      await mh(["-p", "go"], { env: model.env });
      expect(existsSync(made)).toBe(true);
    } finally {
      model.stop();
    }
  });

  test("SIGINT exits with 130", async () => {
    const model = serveModel(() => undefined);
    try {
      const child = start(["-p", "hi"], { env: model.env });
      await child.stdin.end();
      await waitUntil(() => model.requests.length === 1);
      child.kill("SIGINT");
      expect(await child.exited).toBe(130);
      expect(await new Response(child.stdout).text()).toBe("");
    } finally {
      model.stop();
    }
  });

  test("SIGTERM stops running shell commands", async () => {
    const pidFile = path.join(work, "pid");
    const command = "echo $$ > pid.tmp; mv pid.tmp pid; sleep 60";
    const call = { name: "run_shell", arguments: JSON.stringify({ command }) };
    const model = serveModel(() => ({
      tool_calls: [{ index: 0, id: "c1", type: "function", function: call }],
    }));
    try {
      const child = start(["-p", "hi", "--permission", "yolo"], { env: model.env });
      await child.stdin.end();
      await waitUntil(() => existsSync(pidFile));
      child.kill("SIGTERM");
      expect(await child.exited).toBe(143);
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      model.stop();
    }
  });

  test.each(RUNTIMES)("a closed output pipe is quiet under %s", async (_name, runtime) => {
    const command = ["/bin/sh", "-c", '"$@" | true', "sh", runtime, ENTRY];
    const { stderr } = await mh(["-p", "hi", "--json", "--lane", "sim"], { command });
    expect(stderr).toBe("");
  });
});

describe("reports", () => {
  test("mh doctor fails without a real lane and passes with one", async () => {
    const failed = await mh(["doctor"]);
    expect(failed.exitCode).toBe(1);
    expect(failed.stdout).toContain("no real lane is ready");
    const ready = await mh(["doctor"], { env: { ANTHROPIC_API_KEY: "test-secret" } });
    expect(ready.exitCode).toBe(0);
    expect(ready.stdout).toContain("ANTHROPIC_API_KEY is set");
    expect(ready.stdout).not.toContain("test-secret");
  });

  test("mh sessions lists this project's sessions", async () => {
    expect((await mh(["sessions"])).stdout).toBe("No sessions for this project yet.\n");
    await mh(["-p", "first task", "--lane", "sim"]);
    await mh(["-p", "second task", "--lane", "sim"]);
    const { stdout, exitCode } = await mh(["sessions"]);
    expect(exitCode).toBe(0);
    expect(stdout.match(SESSION_LINE)).toHaveLength(2);
    expect(stdout.indexOf("second task")).toBeLessThan(stdout.indexOf("first task"));
  });
});

test("editing AGENTS.md during a session leaves the sent prefix unchanged", async () => {
  const instructions = path.join(work, "AGENTS.md");
  writeFileSync(instructions, "Use tabs.");
  const model = serveModel(() => ({ content: "ok" }));
  try {
    const child = start(["--lane", "openai", "--session", "s"], { env: model.env });
    child.stdin.write("one\n");
    await waitUntil(() => model.requests.length === 1);
    writeFileSync(instructions, "Use spaces.");
    child.stdin.write("two\n");
    await child.stdin.end();
    expect(await child.exited).toBe(0);
    await mh(["-p", "three", "--resume", "s"]);
    await mh(["-p", "new", "--lane", "openai"], { env: model.env });
    const [first, second, third, fresh] = model.requests;
    expect(first![0]!.content).toContain("Use tabs.");
    expect(second!.slice(0, first!.length)).toEqual(first!);
    expect(third!.slice(0, second!.length)).toEqual(second!);
    expect(fresh![0]!.content).toContain("Use spaces.");
  } finally {
    model.stop();
  }
});

const PASTE_SCRIPT = `
import os, pty, select, sys, time
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
output = b""
def wait_for(needle, count=1):
    global output
    deadline = time.time() + 15
    while output.count(needle) < count:
        if time.time() > deadline:
            os.kill(pid, 9)
            sys.exit("timed out waiting for %r in %r" % (needle, output))
        if select.select([fd], [], [], 0.1)[0]:
            try:
                output += os.read(fd, 65536)
            except OSError:
                break
wait_for(b"mh:sim> ")
os.write(fd, b"\\x1b[200~alpha\\r\\nbeta\\r\\n/exit\\x1b[201~")
wait_for(b"[paste #1 +3 lines]")
os.write(fd, b"\\r")
wait_for(b"Simulated reply")
wait_for(b"mh:sim> ", 2)
os.write(fd, b"/exit\\r")
wait_for(b"Session saved")
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`;

test.skipIf(!hasPty)("a multi-line paste in a terminal is one prompt", () => {
  const args = ["--lane", "sim", "--session", "pasted"];
  const result = Bun.spawnSync(
    [Bun.which("python3")!, "-c", PASTE_SCRIPT, process.execPath, ENTRY, ...args],
    { cwd: work, env: isolatedEnv({ TERM: "xterm-256color", NO_COLOR: "1" }) },
  );
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  const [hash] = [...new Bun.Glob("*/pasted/session.jsonl").scanSync(path.join(home, ".memoryharness/projects"))];
  const log = readFileSync(path.join(home, ".memoryharness/projects", hash!), "utf8");
  const prompts = parseLines(log).filter(({ kind, type }) => kind === "turn_event" && type === "user");
  expect(prompts.map(({ text }) => text)).toEqual(["alpha\nbeta\n/exit"]);
}, 30_000);

describe("package build", () => {
  let packageDir: string;
  let entry: string;

  beforeAll(() => {
    packageDir = realpathSync(mkdtempSync(path.join(tmpdir(), "mh-package-")));
    entry = path.join(packageDir, "dist/cli/index.js");
    copyFileSync(path.join(REPO, "package.json"), path.join(packageDir, "package.json"));
    const outDir = path.join(packageDir, "dist");
    const build = Bun.spawnSync([NODE, path.join(REPO, "scripts/build.mjs"), "--out-dir", outDir]);
    if (build.exitCode !== 0) throw new Error(`${build.stdout}${build.stderr}`);
  }, 60_000);

  afterAll(() => rmSync(packageDir, { recursive: true, force: true }));

  test("package.json points at files the build creates", () => {
    const manifest = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8"));
    const { types, default: main } = manifest.exports["."];
    for (const file of [manifest.bin.mh, types, main]) {
      expect(existsSync(path.join(packageDir, file))).toBe(true);
    }
  });

  test.each(RUNTIMES)("runs the compiled command under %s", async (_name, runtime) => {
    const command = [runtime, entry];
    expect((await mh(["--version"], { command })).stdout).toBe("0.1.0\n");
    const { stdout, stderr, exitCode } = await mh(["-p", "hi", "--lane", "sim"], { command });
    expect(stdout).toStartWith(SIMULATED);
    expect({ stderr, exitCode }).toEqual({ stderr: "", exitCode: 0 });
    expect((await mh(["--model", "nope-model"], { command })).exitCode).toBe(2);
  });

  test("runs through an installed bin symlink", async () => {
    const link = path.join(base, "mh");
    symlinkSync(entry, link);
    expect((await mh(["--version"], { command: [NODE, link] })).stdout).toBe("0.1.0\n");
  });
});
