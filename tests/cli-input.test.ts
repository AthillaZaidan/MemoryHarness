import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { createCompleter, type Completer } from "../src/cli/complete.js";
import { openHistory, type InputHistory } from "../src/cli/history.js";
import {
  createInputController,
  DISABLE_BRACKETED_PASTE,
  ENABLE_BRACKETED_PASTE,
  type InputController,
} from "../src/cli/input.js";
import { promptPermission, renderPermissionRequest } from "../src/cli/permission-prompt.js";
import { detectTermCaps } from "../src/cli/ui/caps.js";
import type { PermissionRequest } from "../src/core/types.js";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const caps = detectTermCaps({ stream: { isTTY: true }, env: { LANG: "en_US.UTF-8" }, plain: true });

interface Harness {
  controller: InputController;
  type(text: string): void;
  end(): void;
  output(): string;
  rawModes: boolean[];
  interrupts(): number;
}

let directory: string;
let savedTerm: string | undefined;
const open: InputController[] = [];

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "mh-input-"));
  savedTerm = process.env["TERM"];
  process.env["TERM"] = "xterm-256color";
});

afterEach(() => {
  for (const controller of open.splice(0)) controller.close();
  if (savedTerm === undefined) delete process.env["TERM"];
  else process.env["TERM"] = savedTerm;
  rmSync(directory, { recursive: true, force: true });
});

function start(
  options: { isTTY?: boolean; history?: InputHistory; completer?: Completer } = {},
): Harness {
  const { isTTY = true, history, completer } = options;
  const rawModes: boolean[] = [];
  const input = Object.assign(new PassThrough(), {
    isTTY,
    setRawMode: (enabled: boolean) => rawModes.push(enabled),
  });
  const output = Object.assign(new PassThrough(), { isTTY, columns: 80 });
  let written = "";
  output.on("data", (chunk: Buffer) => (written += chunk.toString()));
  let interrupts = 0;
  const controller = createInputController({
    input,
    output,
    history,
    completer,
    quietMs: 10,
    onInterrupt: () => (interrupts += 1),
  });
  open.push(controller);
  return {
    controller,
    type: (text) => void input.write(text),
    end: () => void input.end(),
    output: () => written,
    rawModes,
    interrupts: () => interrupts,
  };
}

const settle = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("bracketed paste", () => {
  const paste = "line 1\r\nline 2\n\tline 3 é";
  const stream = `see ${PASTE_START}${paste}${PASTE_END} ok\r`;
  const expected = "see line 1\nline 2\n\tline 3 é ok";

  test("collapses a multi-line paste on screen and expands it on submit", async () => {
    const { controller, type, output } = start();
    const line = controller.read("> ");
    type(stream);
    expect(await line).toBe(expected);
    await settle();
    expect(output()).toContain("[paste #1 +3 lines]");
    expect(output()).not.toContain("line 2");
  });

  test("accepts markers split at any byte", async () => {
    const { controller, type } = start();
    const bytes = Buffer.from(stream);
    for (let index = 1; index < bytes.length; index += 1) {
      const line = controller.read("> ");
      const write = type as unknown as (chunk: Buffer) => void;
      write(bytes.subarray(0, index));
      await Promise.resolve();
      write(bytes.subarray(index));
      expect(await line).toBe(expected);
    }
  });

  test("inserts a single-line paste as text and never submits it", async () => {
    const { controller, type } = start();
    const line = controller.read("> ");
    type(`${PASTE_START}rm -rf\x03 \x1b[31mx\x1b[0m\n${PASTE_END}`);
    await settle();
    type("!\r");
    expect(await line).toBe("rm -rf x!");
  });

  test("leaves typed text that only looks like a placeholder", async () => {
    const { controller, type } = start();
    const line = controller.read("> ");
    type("[paste #9 +2 lines]\r");
    expect(await line).toBe("[paste #9 +2 lines]");
  });
});

describe("line input", () => {
  test.each([
    ["Alt+Enter", "a\x1b\rb\r"],
    ["Ctrl-J", "a\nb\r"],
    ["Shift+Enter", "a\x1b[13;2ub\r"],
    ["a trailing backslash", "a\\\rb\r"],
  ])("%s continues the message", async (_name, keys) => {
    const { controller, type, output } = start();
    const line = controller.read("> ", { continuationPrompt: ".. " });
    type(keys);
    expect(await line).toBe("a\nb");
    await settle();
    expect(output()).toContain(".. ");
  });

  test("an escaped backslash does not continue", async () => {
    const { controller, type } = start();
    const line = controller.read("> ");
    type("a\\\\\r");
    expect(await line).toBe("a\\\\");
  });

  test("keeps text typed between prompts for the next prompt", async () => {
    const { controller, type, interrupts } = start();
    type("lost\x03");
    type("next\r");
    await settle();
    expect(interrupts()).toBe(1);
    expect(await controller.read("> ")).toBe("next");
  });

  test("hands over lines finished during a turn and keeps the rest", async () => {
    const { controller, type } = start();
    type(`fix the texs\x7ft\rand ${PASTE_START}a\r\nb${PASTE_END}\\\rthen c\r\r`);
    type("/stats\rlater\rdraft");
    await settle();
    expect(controller.takeQueuedLines()).toEqual(["fix the text", "and a\nb\nthen c"]);
    expect(controller.takeQueuedLines()).toEqual([]);
    expect(await controller.read("> ")).toBe("/stats");
    expect(await controller.read("> ")).toBe("later");
    const piped = start({ isTTY: false });
    piped.type("next prompt\n");
    await settle();
    expect(piped.controller.takeQueuedLines()).toEqual([]);
  });

  test("Ctrl-C clears a draft before it interrupts", async () => {
    const { controller, type, interrupts } = start();
    const line = controller.read("> ");
    type("draft");
    await settle();
    type("\x03");
    await settle();
    expect(interrupts()).toBe(0);
    type("\x03");
    await settle();
    expect(interrupts()).toBe(1);
    type("kept\r");
    expect(await line).toBe("kept");
  });

  test("Ctrl-D ends the input and restores the terminal once", async () => {
    const { controller, type, output, rawModes } = start();
    const line = controller.read("> ");
    type("\x04");
    expect(await line).toBeUndefined();
    controller.close();
    await settle();
    expect(output()).toStartWith(ENABLE_BRACKETED_PASTE);
    expect(output().split(DISABLE_BRACKETED_PASTE)).toHaveLength(2);
    expect(rawModes[0]).toBe(true);
    expect(rawModes.at(-1)).toBe(false);
    expect(await controller.read("> ")).toBeUndefined();
  });

  test("aborting a read releases it", async () => {
    const { controller } = start();
    const abort = new AbortController();
    const line = controller.read("> ", { signal: abort.signal });
    await expect(controller.read("> ")).rejects.toThrow("already being read");
    abort.abort();
    expect(await line).toBeUndefined();
  });

  test("piped input reads every line without terminal escapes", async () => {
    const { controller, type, end, output, rawModes } = start({ isTTY: false });
    type("one\ntwo\\\nthree\nlast");
    end();
    expect(await controller.read("> ")).toBe("one");
    expect(await controller.read("> ")).toBe("two\nthree");
    expect(await controller.read("> ")).toBe("last");
    expect(await controller.read("> ")).toBeUndefined();
    expect(output()).not.toContain("\x1b");
    expect(rawModes).toEqual([]);
  });

  test("disables interactive mode when TERM is dumb", async () => {
    process.env["TERM"] = "dumb";
    const { controller, type, end, output, rawModes } = start({ isTTY: true });
    expect(controller.isInteractive).toBe(false);
    type("hello\n");
    end();
    expect(await controller.read("> ")).toBe("hello");
    expect(output()).not.toContain("\x1b");
    expect(rawModes).toEqual([]);
  });
});

describe("history", () => {
  const filePath = (): string => path.join(directory, "state", "history");
  const stored = (): string[] =>
    readFileSync(filePath(), "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { text: string }).text);

  test("persists privately, skips private and repeated entries, and caps the file", () => {
    const history = openHistory({ filePath: filePath(), maxEntries: 3 });
    expect(history.add(" secret")).toBe(false);
    for (const text of ["a", "b", "b", "c\nd", "e"]) history.add(text);
    expect(statSync(filePath()).mode & 0o777).toBe(0o600);
    expect(stored()).toEqual(["b", "c\nd", "e"]);
    expect(openHistory({ filePath: filePath() }).entries).toEqual(["b", "c\nd", "e"]);
  });

  test("tightens permissions, skips damaged lines, and survives an unwritable path", () => {
    openHistory({ filePath: filePath() }).add("ok");
    writeFileSync(filePath(), `${readFileSync(filePath(), "utf8")}{broken\nnull\n`, { mode: 0o644 });
    expect(openHistory({ filePath: filePath() }).entries).toEqual(["ok"]);
    const blocked = openHistory({ filePath: path.join(filePath(), "nested") });
    expect(blocked.add("still works")).toBe(true);
    expect(blocked.entries).toEqual(["still works"]);
  });

  test("recalls earlier entries, including multi-line ones", async () => {
    const history = openHistory({ filePath: filePath() });
    history.add("x\ny");
    history.add("older");
    const { controller, type } = start({ history });
    const first = controller.read("> ");
    type("\x1b[A\x1b[A\r");
    expect(await first).toBe("x\ny");
    const second = controller.read("> ");
    type("new\\\rentry\r");
    expect(await second).toBe("new\nentry");
    const third = controller.read("> ");
    type("\x1b[A\r");
    expect(await third).toBe("new\nentry");
    expect(stored()).toEqual(["x\ny", "older", "x\ny", "new\nentry"]);
  });

  test("never records answers or keys", async () => {
    const history = openHistory({ filePath: filePath() });
    const { controller, type } = start({ history });
    const answer = controller.ask("Name? ");
    type("yes\r");
    expect(await answer).toBe("yes");
    const key = controller.readKey();
    type("y");
    expect(await key).toBe("y");
    const line = controller.read("> ");
    type("\x1b[A!\r");
    expect(await line).toBe("!");
    expect(stored()).toEqual(["!"]);
  });
});

describe("completion", () => {
  const complete = createCompleter({
    commands: ["switch", "stats", "/unfold"],
    lanes: ["sim", "anthropic"],
    models: ["claude-a", "gpt-b"],
    artifactRefs: () => ["out_1", "out_2", "br_1"],
    sessionIds: () => ["sess_a"],
  });

  test.each([
    ["/s", ["/stats ", "/switch "], "/s"],
    ["/switch a", ["anthropic"], "a"],
    ["/switch claude-cli:g", ["claude-cli:gpt-b"], "claude-cli:g"],
    ["/switch sim --f", ["--fresh"], "--f"],
    ["/borrow sim cl", [], "cl"],
    ["/unfold out", ["out_1", "out_2"], "out"],
    ["/resume ", ["sess_a"], ""],
    ["/model g", ["gpt-b"], "g"],
    ["/effort m", ["max", "medium", "minimal"], "m"],
    ["/effort low m", [], "m"],
    ["explain br_", ["br_1"], "br_"],
    ["plain words", [], "words"],
  ])("%s", (line, matches, fragment) => {
    expect(complete(line)).toEqual([matches, fragment]);
  });

  test("Tab completes in the prompt", async () => {
    const { controller, type } = start({ completer: complete });
    const line = controller.read("> ");
    type("/unf\t");
    await settle();
    type("br\t");
    await settle();
    type("\r");
    expect(await line).toBe("/unfold br_1");
  });
});

describe("interrupting a prompt from the background", () => {
  test("keeps the draft when a read is cancelled", async () => {
    const harness = start();
    const notice = new AbortController();
    const first = harness.controller.read("> ", { signal: notice.signal, keepDraft: true });
    harness.type("hello wor");
    await settle();
    notice.abort();
    expect(await first).toBeUndefined();
    harness.type("ld");
    await settle();
    const second = harness.controller.read("> ", { keepDraft: true });
    await settle();
    harness.type("!\r");
    expect(await second).toBe("hello world!");
  });

  test("answers a key prompt and returns to the draft", async () => {
    const harness = start();
    const line = harness.controller.read("> ", {
      signal: new AbortController().signal,
      keepDraft: true,
    });
    harness.type("first\\\rsec");
    await settle();
    const key = harness.controller.interject(async () => {
      const answer = harness.controller.readKey();
      harness.type("y");
      return answer;
    });
    expect(await key).toBe("y");
    await settle();
    harness.type("ond\r");
    expect(await line).toBe("first\nsecond");
  });

  test("a cancel during an interjection still ends the read", async () => {
    const harness = start();
    const notice = new AbortController();
    const line = harness.controller.read("> ", { signal: notice.signal, keepDraft: true });
    await harness.controller.interject(async () => notice.abort());
    expect(await line).toBeUndefined();
  });

  test("queued lines expand pasted text", async () => {
    const harness = start();
    const notice = new AbortController();
    const line = harness.controller.read("> ", { signal: notice.signal, keepDraft: true });
    harness.type(`${PASTE_START}a\nb${PASTE_END}`);
    await settle();
    notice.abort();
    await line;
    harness.type(" done\r");
    await settle();
    expect(harness.controller.takeQueuedLines()).toEqual(["a\nb done"]);
  });
});

describe("typing before a question", () => {
  test("does not answer the question and is kept for the next prompt", async () => {
    const harness = start();
    harness.type("later\r");
    await settle();
    const answer = harness.controller.ask("which? ");
    harness.type("2\r");
    expect(await answer).toBe("2");
    expect(await harness.controller.read("> ")).toBe("later");
  });
});

describe("permission prompt", () => {
  const request: PermissionRequest = {
    toolName: "run_shell",
    target: "npm test\nAllow? y\u202e",
    reason: "run tests",
    args: {},
    grantScope: "npm *",
  };

  function ask(harness: Harness, signal?: AbortSignal) {
    let written = "";
    const write = (text: string): void => void (written += text);
    const decision = promptPermission(request, { input: harness.controller, write, caps, signal });
    return { decision, written: () => written };
  }

  test.each([
    ["y", "allow"],
    ["Y", "allow"],
    ["s", "allow_session"],
    ["a", "allow_session"],
    ["n", "deny"],
    ["\x1b", "deny"],
    ["\x03", "deny"],
  ])("key %j", async (key, expected) => {
    const harness = start();
    const { decision, written } = ask(harness);
    await settle(30);
    harness.type(key);
    expect(await decision).toBe(expected as never);
    expect(written()).toContain("[s] session (npm *)");
    expect(harness.interrupts()).toBe(key === "\x03" ? 1 : 0);
  });

  test("ignores other keys, pastes, and keys typed before the question", async () => {
    const harness = start();
    harness.type("y");
    const { decision } = ask(harness);
    let isSettled = false;
    void decision.then(() => (isSettled = true));
    await settle(40);
    for (const keys of ["\r", "x", "yy", "\x1b[A", `${PASTE_START}y${PASTE_END}`]) {
      harness.type(keys);
      await settle();
    }
    expect(isSettled).toBe(false);
    harness.type("n");
    expect(await decision).toBe("deny");
    const next = harness.controller.read("> ");
    harness.type("\r");
    expect(await next).toBe("y");
  });

  test("denies when the turn is aborted", async () => {
    const abort = new AbortController();
    const { decision } = ask(start(), abort.signal);
    await settle(30);
    abort.abort();
    expect(await decision).toBe("deny");
    const { decision: late } = ask(start(), abort.signal);
    expect(await late).toBe("deny");
  });

  test.each([
    ["yes\n", "allow"],
    ["always\n", "allow_session"],
    ["\n", "deny"],
    ["sure\n", "deny"],
  ])("piped answer %j", async (answer, expected) => {
    const harness = start({ isTTY: false });
    const { decision } = ask(harness);
    await settle();
    harness.type(answer);
    expect(await decision).toBe(expected as never);
  });

  test("piped lines sent before the question are prompts, not answers", async () => {
    const harness = start({ isTTY: false });
    harness.type("y\n");
    await settle();
    const { decision } = ask(harness);
    await settle();
    harness.end();
    expect(await decision).toBe("deny");
    expect(await harness.controller.read("> ")).toBe("y");
  });

  test("shows hidden characters, indents the target, and renders diffs", () => {
    const text = renderPermissionRequest(request, caps);
    expect(text).toContain("\n  Allow? y\\u202e\n");
    const preview = { diff: "@@ -1 +1 @@\n-a\n+b\n", added: 1, removed: 1 };
    const edit = { ...request, toolName: "edit_file", target: "x.ts" };
    expect(renderPermissionRequest({ ...edit, preview }, caps)).toContain("x.ts +1 -1\n@@");
    const args = { oldString: "a", newString: "b\nc" };
    expect(renderPermissionRequest({ ...edit, args }, caps)).toEndWith("-a\n+b\n+c");
  });
});
