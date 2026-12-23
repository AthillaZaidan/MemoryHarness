import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CodingTools, type ToolExecution } from "../src/api-lane/tools.js";
import { ToolSet, type HarnessTool } from "../src/api-lane/toolset.js";
import type { PermissionPolicy, PermissionRequest } from "../src/core/types.js";
import { createExecuteTool, findScriptRuntime } from "../src/runtime/code-mode.js";

let root: string;
let toolSet: ToolSet;
let asked: PermissionRequest[];
let denied: Set<string>;
let extra: HarnessTool[];

const permissions: PermissionPolicy = {
  check: async (request) => {
    asked.push(request);
    return denied.has(request.toolName) ? "deny" : "allow";
  },
};

function run(
  code: string,
  { signal, ...args }: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<ToolExecution> {
  return toolSet.execute({ id: "t1", name: "execute", args: { code, ...args } }, signal);
}

function tool(
  name: string,
  execute: HarnessTool["execute"],
  isConcurrencySafe = true,
): HarnessTool {
  return {
    isConcurrencySafe,
    definition: { name, description: name, inputSchema: { type: "object" } },
    execute,
  };
}

const text = (rawText: string): ToolExecution => ({ rawText, isError: false });

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "mh-code-")));
  asked = [];
  denied = new Set();
  extra = [];
  const execute = createExecuteTool({ runtime: findScriptRuntime()!, permissions });
  toolSet = new ToolSet({
    core: new CodingTools({ workspaceRoot: root, permissions }),
    extensions: () => [execute, ...extra],
  });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("execute", () => {
  test("combines many tool calls and returns only the result", async () => {
    for (const name of ["a", "b", "c"]) writeFileSync(path.join(root, `${name}.txt`), name.repeat(3));
    const { rawText, isError } = await run(`
      const names = (await tools.glob({ pattern: "*.txt" })).split("\\n").filter((n) => n.endsWith(".txt"));
      const texts = await Promise.all(names.map((path) => tools.read_file({ path })));
      return { files: names.length, hasB: texts.some((t) => t.includes("bbb")) };
    `);
    expect(isError).toBe(false);
    expect(rawText).toContain('"files": 3');
    expect(rawText).toContain('"hasB": true');
    expect(rawText).not.toContain("ccc");
    expect(rawText).toEndWith("[tool calls: glob, read_file x3]");
  });

  test("prints with the console and serializes values", async () => {
    const { rawText } = await run(`
      console.log("sum %d", 3);
      return { map: new Map([["a", 1n]]), set: new Set([2]) };
    `);
    expect(rawText).toStartWith("sum 3\n");
    expect(JSON.parse(rawText.slice(6))).toEqual({ map: { a: "1" }, set: [2] });
    expect((await run("1 + 1")).rawText).toContain("no output");
  });

  test("accepts TypeScript, a code fence, and prefixed tool names", async () => {
    writeFileSync(path.join(root, "a.txt"), "inside");
    const { rawText } = await run(
      '```ts\nconst name: string = "a.txt";\nreturn await tools.mcp__mh__read_file({ path: name });\n```',
    );
    expect(rawText).toContain("inside");
  });

  test("reports the line of an error", async () => {
    const { rawText, isError } = await run('const a = 1;\nthrow new RangeError("too far");');
    expect(isError).toBe(true);
    expect(rawText).toContain("RangeError: too far");
    expect(rawText).toContain("script.js:2:");
    expect((await run("const = 3;")).rawText).toContain("SyntaxError");
  });

  test("lets a script catch a failed call", async () => {
    const { rawText, isError } = await run(`
      try { await tools.read_file({ path: "missing" }); } catch (error) { return "caught " + error.message; }
    `);
    expect(isError).toBe(false);
    expect(rawText).toStartWith("caught read_file failed");
  });

  test("applies permissions to each call and lists changed files", async () => {
    const edit = 'return await tools.edit_file({ path: "new.txt", oldString: "", newString: "x" });';
    denied.add("edit_file");
    expect(await run(edit)).toMatchObject({ isError: true });
    expect(existsSync(path.join(root, "new.txt"))).toBe(false);
    denied.clear();
    expect((await run(edit)).rawText).toContain("[changed files: new.txt]");
    expect(readFileSync(path.join(root, "new.txt"), "utf8")).toBe("x");
    denied.add("execute");
    expect((await run("return 1")).rawText).toBe("Permission denied for execute.");
  });

  test("runs safe calls together and changing calls alone, in order", async () => {
    let active = 0;
    let highest = 0;
    const log: string[] = [];
    const work = async (args: Record<string, unknown>): Promise<ToolExecution> => {
      active += 1;
      highest = Math.max(highest, active);
      await Bun.sleep(5);
      log.push(`${String(args["n"])}:${active}`);
      active -= 1;
      return text("ok");
    };
    extra = [tool("look", work), tool("change", work, false)];
    await run(`
      await Promise.all(Array.from({ length: 20 }, (_, n) => tools.look({ n })));
    `);
    expect(highest).toBe(8);
    log.length = 0;
    await run(`
      await Promise.all([tools.look({ n: 1 }), tools.look({ n: 2 }), tools.change({ n: 3 }), tools.change({ n: 4 }), tools.look({ n: 5 })]);
    `);
    expect(log.slice(2)).toEqual(["3:1", "4:1", "5:1"]);
  });

  test("waits for calls that the script did not await", async () => {
    let isDone = false;
    extra = [
      tool("look", async () => {
        await Bun.sleep(20);
        isDone = true;
        return text("ok");
      }),
    ];
    await run("tools.look();");
    expect(isDone).toBe(true);
  });

  test("refuses tools that steer the conversation, and names unknown ones", async () => {
    for (const name of ["branch", "question", "execute"]) {
      expect((await run(`return await tools.${name}({})`)).rawText).toContain("call it directly");
    }
    expect((await run("return await tools.nope()")).rawText).toContain("There is no tool nope");
    expect((await run('return await tools.glob("x")')).rawText).toContain("takes one object");
  });

  test("passes images from its calls on", async () => {
    const media = [{ mediaType: "image/png", data: Buffer.from("x") }];
    extra = [tool("shot", async () => ({ ...text("attached"), media }))];
    expect((await run("return await tools.shot()")).media).toEqual(media);
  });

  test("keeps the script away from files, network, processes, and variables", async () => {
    const attempts = {
      read: 'await import("node:fs").then((fs) => fs.readFileSync("/etc/hosts"))',
      write: `await import("node:fs").then((fs) => fs.writeFileSync(${JSON.stringify(path.join(root, "w"))}, "x"))`,
      child: 'await import("node:child_process").then((c) => c.execSync("id"))',
      net: 'await fetch("http://127.0.0.1:1").catch((error) => { throw error.cause; })',
      kill: "process.kill(process.ppid, 0)",
      priority: 'await import("node:os").then((os) => os.setPriority(process.ppid, 0))',
    };
    for (const code of Object.values(attempts)) {
      expect((await run(`${code}; return "escaped"`)).rawText).not.toContain("escaped");
    }
    expect(JSON.parse((await run("return Object.keys(process.env)")).rawText)).not.toContain("HOME");
  });

  test("stops a script that runs too long, but not for slow calls", async () => {
    extra = [tool("slow", async () => (await Bun.sleep(700), text("slow answer")))];
    const slow = await run("return await tools.slow()", { timeoutMs: 600 });
    expect(slow.rawText).toStartWith("slow answer");
    const endless = await run("while (true) {}", { timeoutMs: 300 });
    expect(endless).toMatchObject({ isError: true });
    expect(endless.rawText).toContain("ran for more than 0.3s");
  });

  test("stops with the turn and cancels its calls", async () => {
    const stop = new AbortController();
    let nested: AbortSignal | undefined;
    extra = [
      tool("slow", async (_args, { signal }) => {
        nested = signal;
        stop.abort();
        return new Promise(() => undefined);
      }),
    ];
    const { rawText, isError } = await run("return await tools.slow()", { signal: stop.signal });
    expect(isError).toBe(true);
    expect(rawText).toContain("Interrupted by user.");
    expect(nested!.aborted).toBe(true);
  });

  test("explains a script process that ends early", async () => {
    expect((await run("process.exit(3)")).rawText).toContain("exited with code 3");
  });
});
