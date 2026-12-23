import { Console } from "node:console";
import { stripTypeScriptTypes, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { inspect } from "node:util";
import vm from "node:vm";

const SCRIPT_NAME = "script.js";
const MAX_OUTPUT_CHARS = 2_000_000;

interface HostMessage {
  code?: string;
  id?: number;
  text?: string;
  isError?: boolean;
}

interface PendingCall {
  resolve(text: string): void;
  reject(error: Error): void;
}

const writeToHost = process.stdout.write.bind(process.stdout);
const pending = new Map<number, PendingCall>();
const running = new Set<Promise<unknown>>();
let output = "";
let nextId = 1;

function send(message: Record<string, unknown>): void {
  writeToHost(`${JSON.stringify(message)}\n`);
}

function print(text: string): void {
  if (output.length < MAX_OUTPUT_CHARS) output += text;
}

function callTool(name: string, args: unknown = {}): Promise<string> {
  const id = nextId;
  nextId += 1;
  const call = new Promise<string>((resolve, reject) => {
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      throw new TypeError(`tools.${name} takes one object with the tool's arguments`);
    }
    pending.set(id, { resolve, reject });
    send({ id, name, args });
  });
  const settled = call.catch(() => undefined).finally(() => running.delete(settled));
  running.add(settled);
  return call;
}

function describe(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    const text = JSON.stringify(
      value,
      (_key, item: unknown) => {
        if (typeof item === "bigint") return String(item);
        if (item instanceof Map) return Object.fromEntries(item);
        return item instanceof Set ? [...item] : item;
      },
      2,
    );
    return text ?? inspect(value);
  } catch {
    return inspect(value, { depth: 6 });
  }
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return `threw ${describe(error)}`;
  const lines = (error.stack ?? "").split("\n");
  const places = lines.filter((line) => line.includes(SCRIPT_NAME)).map((line) => line.trim());
  const message = `${error.name}: ${error.message}`;
  return [message, ...places.slice(0, 5)].join("\n");
}

function compile(code: string): (...globals: unknown[]) => Promise<unknown> {
  const wrapped = `(async (tools, console) => {\n${code}\n})`;
  const build = (source: string) =>
    vm.runInThisContext(source, {
      filename: SCRIPT_NAME,
      lineOffset: -1,
      importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    }) as (...globals: unknown[]) => Promise<unknown>;
  try {
    return build(wrapped);
  } catch (error) {
    let plain: string;
    try {
      plain = stripTypeScriptTypes(wrapped);
    } catch {
      throw error;
    }
    return build(plain);
  }
}

async function run(code: string): Promise<void> {
  const tools = new Proxy(Object.create(null) as Record<string, unknown>, {
    get: (_target, name) =>
      typeof name === "string" && name !== "then"
        ? (args?: unknown) => callTool(name.replace(/^mcp__mh__/, ""), args)
        : undefined,
  });
  const sink = new Writable({
    decodeStrings: false,
    write: (chunk: string, _encoding, done) => {
      print(chunk);
      done();
    },
  });
  const console = new Console({ stdout: sink, stderr: sink, colorMode: false });
  let failure: string | undefined;
  try {
    const value = await compile(code)(tools, console);
    while (running.size > 0) await Promise.all(running);
    if (value !== undefined) print(describe(value));
  } catch (error) {
    failure = describeError(error);
  }
  send({ done: true, output, isCut: output.length >= MAX_OUTPUT_CHARS, failure });
}

process.stdout.write = (chunk: string | Uint8Array): boolean => {
  print(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
  return true;
};
for (const name of ["kill", "_kill", "_debugProcess"]) {
  Object.defineProperty(process, name, { value: undefined });
}
os.setPriority = () => {
  throw new Error("not available in a script");
};
syncBuiltinESMExports();
process.on("unhandledRejection", (error) => {
  print(`A promise was rejected and nothing handled it: ${describeError(error)}\n`);
});
createInterface({ input: process.stdin }).on("line", (line) => {
  const { code, id = 0, text = "", isError } = JSON.parse(line) as HostMessage;
  if (code !== undefined) {
    void run(code);
    return;
  }
  const call = pending.get(id);
  pending.delete(id);
  if (isError) call?.reject(new Error(text));
  else call?.resolve(text);
});
