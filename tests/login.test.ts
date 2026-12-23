import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { CliBinaryNotFoundError } from "../src/cli-lane/cli-runner.js";
import { findApiVariable } from "../src/cli/detect-lane.js";
import { parseCliArgs } from "../src/cli/index.js";
import { createInputController } from "../src/cli/input.js";
import { findAccount, login, logout, runLoginCommand, type LoginTools } from "../src/cli/login.js";
import { readSecret } from "../src/cli/secret-input.js";
import { detectTermCaps } from "../src/cli/ui/caps.js";
import {
  describeCredential,
  findCredential,
  KeyStore,
  readCredential,
  useSavedKeys,
} from "../src/core/credentials.js";

const KEY = "sk-test-0123456789";
const caps = detectTermCaps({ stream: {}, env: {}, plain: true });

let home: string;
let keys: KeyStore;
let printed: string[];

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "mh-login-"));
  keys = new KeyStore(home);
  printed = [];
});

afterEach(() => {
  useSavedKeys(undefined);
  rmSync(home, { recursive: true, force: true });
});

function signedIn(isSignedIn: () => boolean): LoginTools["probes"] {
  return {
    env: {},
    run: async (command) => ({
      exitCode: 0,
      stdout: command === "claude" ? JSON.stringify({ loggedIn: isSignedIn() }) : "",
      stderr: "",
    }),
  };
}

function tools(options: Partial<LoginTools> = {}): LoginTools {
  return {
    keys,
    caps,
    print: (text) => printed.push(text),
    askSecret: async () => ` ${KEY}\n`,
    fetchImpl: async () => new Response("{}"),
    probes: signedIn(() => false),
    env: {},
    ...options,
  };
}

function terminal() {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    rawModes: [] as boolean[],
    setRawMode(enabled: boolean) {
      this.rawModes.push(enabled);
    },
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
  let written = "";
  output.on("data", (chunk: Buffer) => (written += chunk.toString()));
  return { input, output, written: () => written };
}

describe("saved keys", () => {
  test("are private, and lose to the environment", () => {
    keys.set("GEMINI_API_KEY", KEY);
    expect(statSync(path.join(home, ".memoryharness", "auth.json")).mode & 0o777).toBe(0o600);
    expect(readCredential("GEMINI_API_KEY", {})).toBeUndefined();

    useSavedKeys(keys);
    expect(readCredential("GEMINI_API_KEY", {})).toBe(KEY);
    expect(readCredential("GEMINI_API_KEY", { GEMINI_API_KEY: "from-env" })).toBe("from-env");
    expect(describeCredential("GEMINI_API_KEY", {})).toBe("GEMINI_API_KEY is saved");
    expect(findApiVariable("gemini", {})).toBe("GEMINI_API_KEY");
    const variables = ["GEMINI_API_KEY", "GOOGLE_API_KEY"];
    expect(findCredential(variables, { GOOGLE_API_KEY: "from-env" })).toBe("GOOGLE_API_KEY");
    expect(process.env["GEMINI_API_KEY"]).not.toBe(KEY);
  });

  test("survive a damaged file", () => {
    keys.set("OPENAI_API_KEY", KEY);
    writeFileSync(path.join(home, ".memoryharness", "auth.json"), "{");
    expect(keys.get("OPENAI_API_KEY")).toBeUndefined();
    keys.set("EXA_API_KEY", KEY);
    expect(keys.get("EXA_API_KEY")).toBe(KEY);
  });
});

describe("login with a key", () => {
  test("checks the key and saves it without printing it", async () => {
    const requests: [string, RequestInit | undefined][] = [];
    const account = await login(
      "anthropic",
      tools({
        fetchImpl: async (url, init) => {
          requests.push([String(url), init]);
          return new Response("{}");
        },
      }),
    );
    expect(account?.lane).toBe("anthropic");
    expect(requests[0]![0]).toStartWith("https://api.anthropic.com/v1/models");
    expect(new Headers(requests[0]![1]?.headers).get("x-api-key")).toBe(KEY);
    expect(keys.get("ANTHROPIC_API_KEY")).toBe(KEY);
    expect(printed.join("\n")).not.toContain(KEY);
  });

  test("refuses a key the provider rejects", async () => {
    for (const response of [
      new Response("", { status: 401 }),
      new Response('{"reason":"API_KEY_INVALID"}', { status: 400 }),
    ]) {
      await expect(login("gemini", tools({ fetchImpl: async () => response }))).rejects.toThrow(
        "refused this key",
      );
    }
    await expect(login("openai", tools({ askSecret: async () => "two words" }))).rejects.toThrow(
      "does not look like a key",
    );
    expect(keys.get("GEMINI_API_KEY")).toBeUndefined();
    expect(keys.get("OPENAI_API_KEY")).toBeUndefined();
  });

  test("saves with a warning while offline, and names a winning variable", async () => {
    const fetchImpl = async () => {
      throw new Error("offline");
    };
    await login("openai", tools({ fetchImpl, env: { OPENAI_API_KEY: "other" } }));
    expect(keys.get("OPENAI_API_KEY")).toBe(KEY);
    expect(printed.join("\n")).toContain("could not be checked");
    expect(printed.join("\n")).toContain("that one is used first");
  });

  test("does nothing when the entry is empty", async () => {
    expect(await login("exa", tools({ askSecret: async () => undefined }))).toBeUndefined();
    expect(keys.get("EXA_API_KEY")).toBeUndefined();
  });

  test("logout removes only that key", async () => {
    keys.set("EXA_API_KEY", KEY);
    keys.set("BRAVE_API_KEY", KEY);
    await logout("exa", tools());
    expect(keys.get("EXA_API_KEY")).toBeUndefined();
    expect(keys.get("BRAVE_API_KEY")).toBe(KEY);
    await logout("exa", tools());
    expect(printed.at(-1)).toContain("no saved");
  });
});

describe("login through a vendor command", () => {
  test("hands over the terminal and checks the result", async () => {
    let isSignedIn = false;
    const calls: string[] = [];
    const options = tools({
      probes: signedIn(() => isSignedIn),
      handOver: async (run) => {
        calls.push("hand over");
        return run();
      },
      runVendor: async (binary, args) => {
        calls.push([binary, ...args].join(" "));
        isSignedIn = args.includes("login");
        return 0;
      },
    });
    expect((await login("claude-cli", options))?.lane).toBe("claude-cli");
    await logout("claude", { ...options, ask: async () => "n" });
    expect(isSignedIn).toBe(true);
    await logout("claude", { ...options, ask: async () => "y" });
    expect(calls).toEqual([
      "hand over",
      "claude auth login",
      "hand over",
      "claude auth logout",
    ]);
  });

  test("reports a missing command, a failure, and an unfinished sign-in", async () => {
    const attempt = (runVendor: LoginTools["runVendor"]) => login("claude", tools({ runVendor }));
    await expect(
      attempt(async () => {
        throw new CliBinaryNotFoundError("claude");
      }),
    ).rejects.toThrow("not installed");
    await expect(attempt(async () => 1)).rejects.toThrow("exit code 1");
    await expect(attempt(async () => 0)).rejects.toThrow("still not signed in");
  });

  test("asks agy for a link instead of a browser over SSH", async () => {
    let used: readonly string[] = [];
    const runVendor = async (_binary: string, args: readonly string[]): Promise<number> => {
      used = args;
      return 1;
    };
    const options = tools({ runVendor, env: { SSH_CONNECTION: "1" } });
    await expect(login("agy", options)).rejects.toThrow();
    expect(used).toEqual(["login", "--no-browser"]);
  });
});

describe("the account menu", () => {
  test("offers each account with its status, and only the ones in use to sign out", async () => {
    keys.set("BRAVE_API_KEY", KEY);
    const options = tools({ probes: signedIn(() => true), env: { OPENAI_API_KEY: "x" } });
    const menus: { title: string; labels: string[]; details: string }[] = [];
    const choose = (name: string): LoginTools["pick"] => async (title, items) => {
      menus.push({
        title,
        labels: items.map(({ label }) => label),
        details: items.map(({ label, detail }) => `${label}: ${detail}`).join("\n"),
      });
      return items.find(({ label }) => label === name)?.value;
    };
    expect(await login(undefined, { ...options, pick: choose("exa") })).toBe(findAccount("exa"));
    expect(menus[0]!.details).toMatch(/claude: .*signed in/);
    expect(menus[0]!.details).toContain("OPENAI_API_KEY is set");
    expect(menus[0]!.details).toMatch(/brave: .*saved/);
    expect(await login(undefined, { ...options, pick: choose("nothing") })).toBeUndefined();
    await expect(login("99", options)).rejects.toThrow("Unknown account");

    await login(undefined, options).catch(() => undefined);
    expect(printed.join("\n")).toMatch(/1\. claude .*signed in/);

    await logout(undefined, { ...options, pick: choose("brave") });
    expect(menus.at(-1)).toMatchObject({ title: "Sign out of" });
    expect(menus.at(-1)!.labels).toContain("brave");
    expect(menus.at(-1)!.labels).not.toContain("tavily");
    expect(keys.get("BRAVE_API_KEY")).toBeUndefined();
  });
});

describe("terminal input", () => {
  test("reads a secret without showing it", async () => {
    const { input, output, written } = terminal();
    const secret = readSecret("Key: ", { input, output });
    input.write("wrong\x15ab");
    input.write("\x1b[200~cde\x1b[201~\x7f\x1b[Af\r");
    expect(await secret).toBe("abcdf");
    expect(written()).not.toContain("c");
    expect(input.rawModes).toEqual([true, false]);

    const cancelled = readSecret("Key: ", { input, output });
    input.write("abc\x03");
    expect(await cancelled).toBeUndefined();
  });

  test("gives the terminal away and takes it back", async () => {
    const savedTerm = process.env["TERM"];
    process.env["TERM"] = "xterm-256color";
    const { input, output } = terminal();
    const controller = createInputController({ input, output });
    try {
      const secret = controller.handOver(() => {
        expect(controller.isHandedOver).toBe(true);
        return readSecret("Key: ", { input, output });
      });
      input.write("hidden\r");
      expect(await secret).toBe("hidden");
      expect(controller.isHandedOver).toBe(false);
      expect(input.rawModes.at(-1)).toBe(true);
      const line = controller.read("> ");
      input.write("hello\r");
      expect(await line).toBe("hello");
    } finally {
      controller.close();
      if (savedTerm === undefined) delete process.env["TERM"];
      else process.env["TERM"] = savedTerm;
    }
  });
});

describe("mh login", () => {
  test("parses its arguments", () => {
    expect(parseCliArgs(["login"])).toMatchObject({ command: "login", account: undefined });
    expect(parseCliArgs(["login", "openai", "--plain"])).toMatchObject({
      command: "login",
      account: "openai",
      plain: true,
    });
    expect(parseCliArgs(["logout", "exa"])).toMatchObject({ command: "logout", account: "exa" });
    expect(() => parseCliArgs(["logout"])).toThrow("needs an account name");
    expect(() => parseCliArgs(["login", "openai", "extra"])).toThrow();
  });

  test("takes a key from piped input", async () => {
    const { output } = terminal();
    const streams = { input: new PassThrough(), output, caps, readPiped: async () => `${KEY}\n` };
    expect(await runLoginCommand({ action: "login", name: "tavily", homeDir: home }, streams)).toBe(0);
    expect(keys.get("TAVILY_API_KEY")).toBe(KEY);
    const saved = readFileSync(path.join(home, ".memoryharness", "auth.json"), "utf8");
    expect(JSON.parse(saved)).toEqual({ version: 1, keys: { TAVILY_API_KEY: KEY } });
  });
});
