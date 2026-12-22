import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCompleter } from "../src/cli/complete.js";
import { createPathLister } from "../src/cli/complete-paths.js";
import { expandMentions, type MentionOptions } from "../src/cli/mentions.js";
import { runUserShell } from "../src/cli/user-shell.js";

const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(40)]);
let root: string;

const put = (name: string, content: string | Buffer): void => {
  mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  writeFileSync(path.join(root, name), content);
};

const expand = (text: string, options: Partial<MentionOptions> = {}) =>
  expandMentions(text, { projectRoot: root, supportsMedia: () => true, ...options });

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "mh-mentions-"));
  put("src/a.ts", "one\ntwo\nthree\nfour\n");
  put("my notes.md", "hello\n");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("expandMentions", () => {
  test("attaches files, line ranges, quoted paths, and directories", async () => {
    const { context, attached } = await expand(
      'Compare @src/a.ts:2-3, @src/a.ts#L4 and (@"my notes.md") with @src.',
    );
    expect(attached).toEqual(["src/a.ts:2-3", "src/a.ts:4", "my notes.md", "src"]);
    expect(context).toContain('<file path="src/a.ts" lines="2-3">\ntwo\nthree\n</file>');
    expect(context).toContain('<file path="src/a.ts" lines="4-4">\nfour\n</file>');
    expect(context).toContain('<file path="my notes.md">\nhello\n\n</file>');
    expect(context).toContain('<directory path="src">\na.ts\n</directory>');
  });

  test("leaves text that names no file alone", async () => {
    const text = "Ask @alice about @types/node and me@src/a.ts";
    expect(await expand(text)).toEqual({ context: "", media: [], attached: [] });
  });

  test("attaches images and refuses them when the model cannot see", async () => {
    put("shot.png", PNG);
    const { media, context } = await expand("see @shot.png!");
    expect(media).toMatchObject([{ mediaType: "image/png", name: "shot.png" }]);
    expect(context).toContain("Image shot.png");
    await expect(expand("see @shot.png", { supportsMedia: () => false })).rejects.toThrow(
      "Cannot attach @shot.png",
    );
  });

  test("cuts large files and says how to read the rest", async () => {
    put("big.txt", "0123456789\n".repeat(20_000));
    const { context } = await expand("@big.txt");
    expect(context.length).toBeLessThan(50_000);
    expect(context).toMatch(/\[cut after \d+ lines; use read_file for the rest\]/);
  });

  test("explains files and ranges that cannot be attached", async () => {
    put("data.bin", Buffer.from([1, 0, 2]));
    await expect(expand("@data.bin")).rejects.toThrow("it is a binary file");
    await expect(expand("@src/a.ts:9")).rejects.toThrow("has only 4 lines");
    await expect(expand("@src/a.ts:3-1")).rejects.toThrow("line range is not valid");
  });

  test("stays in the workspace when confined", async () => {
    const outside = mkdtempSync(path.join(tmpdir(), "mh-outside-"));
    writeFileSync(path.join(outside, "x"), "secret");
    const mention = `@${path.join(outside, "x")}`;
    expect((await expand(mention)).context).toContain("secret");
    await expect(expand(mention, { isConfined: () => true })).rejects.toThrow("outside the workspace");
    rmSync(outside, { recursive: true });
  });
});

describe("path completion", () => {
  test("completes directories first, then file names anywhere in the repository", () => {
    execFileSync("git", ["init", "-q"], { cwd: root });
    put(".env", "");
    const complete = createCompleter({ commands: [], paths: createPathLister(root) });
    expect(complete("look at @s")).toEqual([["@src/"], "@s"]);
    expect(complete("@src/")).toEqual([["@src/a.ts"], "@src/"]);
    expect(complete("@a.t")).toEqual([["@src/a.ts"], "@a.t"]);
    expect(complete("@")[0]).not.toContain("@.env");
    expect(complete("@.e")[0]).toEqual(["@.env"]);
    expect(complete("@nothing")[0]).toEqual([]);
  });
});

describe("runUserShell", () => {
  const run = (command: string, signal = new AbortController().signal) => {
    let streamed = "";
    const onOutput = (text: string): void => void (streamed += text);
    const env = { ...process.env, SHELL: "/bin/sh" };
    return runUserShell(command, { cwd: root, signal, onOutput, env }).then((result) => ({
      ...result,
      streamed,
    }));
  };

  test("streams both outputs and reports the exit code", async () => {
    const result = await run("echo out; echo err >&2; exit 3");
    expect(result.exitCode).toBe(3);
    expect(result.output).toContain("out\n");
    expect(result.output).toContain("err\n");
    expect(result.streamed).toBe(result.output);
  });

  test("stops the whole process group when interrupted", async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    const started = Date.now();
    await run("sleep 20 & sleep 20; wait", stop.signal);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
