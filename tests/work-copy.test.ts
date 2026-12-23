import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CacheSimAdapter, type ScriptedResponderResult } from "../src/api-lane/adapters/cache-sim.js";
import { createWiredApiLane } from "../src/api-lane/factory.js";
import { ReplSession } from "../src/cli/repl.js";
import { WorkCopy } from "../src/runtime/work-copy.js";

let base: string;
let root: string;

const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const read = (name: string, directory = root): string => readFileSync(path.join(directory, name), "utf8");
const write = (name: string, text: string, directory = root): void => {
  mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
  writeFileSync(path.join(directory, name), text);
};
const lines = (...changed: string[]): string =>
  Array.from({ length: 20 }, (_, index) => changed.find((line) => line.startsWith(`${index} `)) ?? `${index}`).join("\n") + "\n";

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "mh-copy-")));
  root = path.join(base, "repo");
  mkdirSync(root);
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("config", "diff.noprefix", "true");
  write(".gitignore", "node_modules/\n.env\n");
  write("a.txt", lines());
  write("app/main.txt", "main\n");
  git("add", "-A");
  git("commit", "-qm", "start");
  write(".env", "KEY=1\n");
  write("node_modules/dep/index.js", "dep\n");
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("a working copy", () => {
  const create = (workspace = root, name = "one"): Promise<WorkCopy> =>
    WorkCopy.create({ workspace }, path.join(base, "copies", name));

  test("starts from the workspace as it is, with the packages shared and secrets left out", async () => {
    write("a.txt", lines("3 mine"));
    write("new.txt", "not committed\n");
    write("big.bin", "x".repeat(6 * 1024 * 1024));
    const copy = await create();
    expect(read("a.txt", copy.top)).toBe(lines("3 mine"));
    expect(read("new.txt", copy.top)).toBe("not committed\n");
    expect(read("node_modules/dep/index.js", copy.top)).toBe("dep\n");
    expect(copy.shared).toEqual(["node_modules"]);
    expect(copy.sharedRoots).toEqual([path.join(root, "node_modules")]);
    for (const name of [".env", "big.bin"]) expect(existsSync(path.join(copy.top, name))).toBe(false);
    expect(await copy.collect()).toBeUndefined();
    await copy.remove();
    expect(existsSync(copy.top)).toBe(false);
    expect(read("node_modules/dep/index.js")).toBe("dep\n");
    expect(git("worktree", "list").trim().split("\n")).toHaveLength(1);
  });

  test("brings changes back beside edits to the same file and leaves the index alone", async () => {
    write("staged.txt", "staged\n");
    git("add", "staged.txt");
    const copy = await create();
    write("a.txt", lines("15 theirs"), copy.top);
    write("made/deep.txt", "made\n", copy.top);
    rmSync(path.join(copy.top, "app/main.txt"));
    write("a.txt", lines("3 mine"));
    const before = git("diff", "--cached", "--name-only");
    const changes = (await copy.collect())!;
    expect(changes.files).toEqual(["a.txt", "app/main.txt", "made/deep.txt"]);
    expect(changes.summary).toContain("3 files changed");
    expect(read("one.patch", path.join(base, "copies"))).toContain("+15 theirs");
    expect(await copy.land()).toEqual({ files: ["a.txt", "app/main.txt", "made/deep.txt"] });
    expect(read("a.txt")).toBe(lines("3 mine", "15 theirs"));
    expect(read("made/deep.txt")).toBe("made\n");
    expect(existsSync(path.join(root, "app/main.txt"))).toBe(false);
    expect(git("diff", "--cached", "--name-only")).toBe(before);
    expect(existsSync(changes.patchPath)).toBe(false);
    write("a.txt", lines("15 theirs", "18 later"), copy.top);
    expect(await copy.land()).toEqual({ files: ["a.txt"] });
    expect(read("a.txt")).toBe(lines("3 mine", "15 theirs", "18 later"));
    await copy.remove();
  });

  test("applies nothing when both sides changed the same lines", async () => {
    const copy = await create();
    write("a.txt", lines("3 theirs"), copy.top);
    write("extra.txt", "extra\n", copy.top);
    write("a.txt", lines("3 mine"));
    await copy.collect();
    expect(await copy.land()).toEqual({ conflicts: ["a.txt"] });
    expect(read("a.txt")).toBe(lines("3 mine"));
    expect(existsSync(path.join(root, "extra.txt"))).toBe(false);
    expect(read("one.patch", path.join(base, "copies"))).toContain("+3 theirs");
    await copy.remove();
  });

  test("works in a subfolder, inside another copy, and before the first commit", async () => {
    const outer = await create(path.join(root, "app"));
    expect(outer.workspace).toBe(path.join(outer.top, "app"));
    const inner = await WorkCopy.create(outer, path.join(base, "copies", "two"));
    expect(lstatSync(path.join(inner.top, "node_modules")).isSymbolicLink()).toBe(true);
    write("main.txt", "changed\n", inner.workspace);
    expect(await inner.land()).toEqual({ files: ["app/main.txt"] });
    expect(read("main.txt", outer.workspace)).toBe("changed\n");
    expect(read("app/main.txt")).toBe("main\n");
    expect(await outer.land()).toEqual({ files: ["app/main.txt"] });
    expect(read("app/main.txt")).toBe("changed\n");
    await inner.remove();
    await outer.remove();
    const fresh = path.join(base, "fresh");
    mkdirSync(fresh);
    execFileSync("git", ["init", "-q"], { cwd: fresh });
    write("b.txt", "b\n", fresh);
    const first = await create(fresh, "three");
    write("b.txt", "b2\n", first.top);
    expect(await first.land()).toEqual({ files: ["b.txt"] });
    expect(read("b.txt", fresh)).toBe("b2\n");
    await first.remove();
  });

  test("needs a git repository", async () => {
    const plain = path.join(base, "plain");
    mkdirSync(plain);
    await expect(create(plain)).rejects.toThrow("not a git repository");
  });
});

describe("agents with their own copy", () => {
  type Reply = string | { name: string; args: Record<string, unknown> }[];
  let session: ReplSession | undefined;
  let scripts: Record<string, () => Reply | Promise<Reply>>;
  let seen: Record<string, string[]>;

  const open = async (): Promise<void> => {
    session = await ReplSession.open({
      projectRoot: root,
      baseDir: path.join(base, "state"),
      sessionId: "s",
      permissionMode: "yolo",
      agentLanes: [],
      io: { write: () => undefined, ask: async () => "y" },
      createLane: (request) => {
        const id = /\.(ag_\d+)$/.exec(request.store.sessionId)?.[1] ?? "main";
        return createWiredApiLane({
          ...request,
          projectRoot: request.store.projectRoot,
          adapter: new CacheSimAdapter({
            responder: async (sent): Promise<ScriptedResponderResult> => {
              const { text, toolResults = [] } = sent.nodes.at(-1)!.irView;
              (seen[id] ??= []).push([text, ...toolResults.map(({ content }) => content)].filter(Boolean).join("\n"));
              const reply = (await scripts[id]?.()) ?? "ok";
              if (typeof reply === "string") return { stopReason: "end_turn", text: reply };
              const toolCalls = reply.map((call, index) => ({ ...call, id: `${sent.requestId}_${index}` }));
              return { stopReason: "tool_use", text: "", toolCalls };
            },
          }),
        }).lane;
      },
    });
  };
  const steps = (...replies: Reply[]) => () => replies.shift() ?? "nothing left to do";
  const agent = (copy: string, extra: Record<string, unknown> = {}) => ({
    name: "agent",
    args: { description: "work", prompt: "Work.", background: false, copy, ...extra },
  });
  const edit = (line: string): Reply => [
    { name: "edit_file", args: { path: "a.txt", oldString: `\n${line.split(" ")[0]}\n`, newString: `\n${line}\n` } },
  ];
  const shell = (command: string): Reply => [{ name: "run_shell", args: { command } }];

  beforeEach(() => {
    scripts = {};
    seen = {};
  });
  afterEach(async () => {
    await session?.close();
    session = undefined;
  });

  test("change the same file at the same time and both changes arrive", async () => {
    scripts = {
      main: steps([agent("merge"), agent("merge")], "Both done."),
      ag_1: steps(shell("echo '3 first' > note1.txt; pwd; cat note2.txt; git status --short"), edit("3 first"), "One."),
      ag_2: steps(shell("echo '15 second' > note2.txt; pwd"), edit("15 second"), "Two."),
    };
    await open();
    await session!.runOnce("Go", () => undefined);
    expect(read("a.txt")).toBe(lines("3 first", "15 second"));
    const result = seen["main"]![1]!;
    expect(result).toMatch(/ag_1 \(general on sim:\S+, own copy\) done after/);
    expect(result.match(/its changes are now in the workspace/g)).toHaveLength(2);
    expect(seen["ag_1"]![0]).toContain("You work in your own copy of the repository");
    expect(seen["ag_1"]![0]).toContain("node_modules: shared with the original");
    expect(seen["ag_1"]![1]).toContain(path.join("s", "worktrees", "ag_1"));
    expect(seen["ag_1"]![1]).not.toContain("15 second");
    await session!.close();
    expect(git("worktree", "list").trim().split("\n")).toHaveLength(1);
    expect(session!.store.getRecords().find(({ kind }) => kind === "agent_start")).toMatchObject({ copy: "merge" });
  });

  test("a queued agent gets a copy that has what the earlier ones changed", async () => {
    const agents = Array.from({ length: 9 }, () => agent("merge"));
    scripts = {
      main: steps(agents, "All done."),
      ag_1: steps(edit("3 first"), "One."),
      ag_9: steps(shell("sed -n 4p a.txt"), edit("15 ninth"), "Nine."),
      ...Object.fromEntries([2, 3, 4, 5, 6, 7, 8].map((n) => [`ag_${n}`, steps(shell("sleep 0.6"), "Idle.")])),
    };
    await open();
    await session!.runOnce("Go", () => undefined);
    expect(seen["ag_9"]![1]).toContain("3 first");
    expect(read("a.txt")).toBe(lines("3 first", "15 ninth"));
    await session!.close();
    expect(git("worktree", "list").trim().split("\n")).toHaveLength(1);
  });

  test("a kept copy stays apart, and its agent goes on in a new copy after a restart", async () => {
    scripts = {
      main: steps([agent("keep")], "Kept.", [{ name: "agent_send", args: { id: "ag_1", message: "Go on.", wait: true } }], "ok"),
      ag_1: steps(edit("3 kept"), "Kept it.", shell("sed -n 4p a.txt"), "Went on."),
    };
    await open();
    await session!.runOnce("Try", () => undefined);
    expect(read("a.txt")).toBe(lines());
    const [, patchPath] = /Patch, for git apply in the workspace: (\S+)/.exec(seen["main"]![1]!)!;
    expect(readFileSync(patchPath!, "utf8")).toContain("+3 kept");
    await session!.close();
    await open();
    await session!.runOnce("Again", () => undefined);
    expect(seen["ag_1"]!.join("\n")).toContain(`What you changed before is only in ${patchPath}`);
    expect(seen["ag_1"]!.at(-1)).toMatch(/^3$/m);
  });

  test("a conflict and a folder without git are reported, and nothing is lost", async () => {
    scripts = {
      main: steps([agent("merge")], "Seen."),
      ag_1: () => {
        if (seen["ag_1"]!.length > 1) return "Done.";
        write("a.txt", lines("3 mine"));
        return shell("sed -i.bak 's/^3$/3 theirs/' a.txt && rm a.txt.bak");
      },
    };
    await open();
    await session!.runOnce("Go", () => undefined);
    expect(read("a.txt")).toBe(lines("3 mine"));
    expect(seen["main"]![1]).toContain("NOT in the workspace, because both sides changed a.txt");
    await session!.close();
    rmSync(path.join(root, ".git"), { recursive: true });
    scripts = { main: steps([agent("merge")], "ok") };
    seen = {};
    await open();
    await session!.runOnce("Go", () => undefined);
    expect(seen["main"]![1]).toContain("not a git repository");
  });
});
