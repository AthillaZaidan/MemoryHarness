import { spawn } from "node:child_process";
import { CliBinaryNotFoundError, resolveBinaryOnPath } from "../cli-lane/cli-runner.js";
import { KeyStore } from "../core/credentials.js";
import type { FetchImpl } from "../web/fetch-page.js";
import { probeAgy, probeClaude, type ProbeDependencies } from "./detect-lane.js";
import { createInputController, type InputSource } from "./input.js";
import { pickFromMenu, type MenuItem } from "./menu.js";
import { modelListRequest } from "./models.js";
import type { LaneKind } from "./repl.js";
import { readSecret } from "./secret-input.js";
import { style, type TermCaps } from "./ui/caps.js";

const CHECK_TIMEOUT_MS = 15_000;
const MIN_KEY_CHARS = 8;
const CANCELLED = 130;

interface AccountBase {
  name: string;
  label: string;
  aliases: readonly string[];
  lane?: LaneKind;
}

interface CliAccount extends AccountBase {
  type: "cli";
  binary: "claude" | "agy";
  lane: LaneKind;
  login: readonly string[];
  logout: readonly string[];
  probe: (dependencies?: ProbeDependencies) => Promise<boolean>;
}

interface KeyAccount extends AccountBase {
  type: "key";
  variable: string;
  page: string;
  check?: (key: string) => { url: string; headers: Record<string, string> };
}

export type Account = CliAccount | KeyAccount;

export const ACCOUNTS: readonly Account[] = [
  {
    type: "cli",
    name: "claude",
    label: "Claude account, through the claude command",
    aliases: ["claude-cli"],
    lane: "claude-cli",
    binary: "claude",
    login: ["auth", "login"],
    logout: ["auth", "logout"],
    probe: probeClaude,
  },
  {
    type: "cli",
    name: "agy",
    label: "Google account, through the agy command",
    aliases: ["agy-cli", "antigravity", "google"],
    lane: "agy-cli",
    binary: "agy",
    login: ["login"],
    logout: ["logout"],
    probe: probeAgy,
  },
  {
    type: "key",
    name: "anthropic",
    label: "Anthropic API key",
    aliases: [],
    lane: "anthropic",
    variable: "ANTHROPIC_API_KEY",
    page: "https://platform.claude.com/settings/keys",
    check: (key) => modelListRequest("anthropic", key, 1),
  },
  {
    type: "key",
    name: "gemini",
    label: "Gemini API key",
    aliases: [],
    lane: "gemini",
    variable: "GEMINI_API_KEY",
    page: "https://aistudio.google.com/apikey",
    check: (key) => modelListRequest("gemini", key, 1),
  },
  {
    type: "key",
    name: "openai",
    label: "OpenAI API key",
    aliases: [],
    lane: "openai",
    variable: "OPENAI_API_KEY",
    page: "https://platform.openai.com/api-keys",
    check: (key) => modelListRequest("openai", key),
  },
  {
    type: "key",
    name: "exa",
    label: "Exa key for web search",
    aliases: [],
    variable: "EXA_API_KEY",
    page: "https://dashboard.exa.ai/api-keys",
  },
  {
    type: "key",
    name: "brave",
    label: "Brave Search key for web search",
    aliases: [],
    variable: "BRAVE_API_KEY",
    page: "https://api-dashboard.search.brave.com/app/keys",
  },
  {
    type: "key",
    name: "tavily",
    label: "Tavily key for web search",
    aliases: [],
    variable: "TAVILY_API_KEY",
    page: "https://app.tavily.com/home",
  },
];

export interface LoginTools {
  keys: KeyStore;
  caps: TermCaps;
  print: (text: string) => void;
  ask?: (question: string) => Promise<string | undefined>;
  pick?: (title: string, items: readonly MenuItem<Account>[]) => Promise<Account | undefined>;
  askSecret?: (question: string) => Promise<string | undefined>;
  handOver?: (run: () => Promise<number>) => Promise<number>;
  runVendor?: (binary: string, args: readonly string[]) => Promise<number>;
  probes?: ProbeDependencies;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchImpl;
}

export interface LoginStreams {
  input: InputSource;
  output: NodeJS.WritableStream;
  caps: TermCaps;
  readPiped: () => Promise<string>;
}

export function findAccount(name: string): Account {
  const wanted = name.trim().toLowerCase();
  const account = ACCOUNTS.find(
    (candidate) => candidate.name === wanted || candidate.aliases.includes(wanted),
  );
  if (account) return account;
  throw new Error(`Unknown account ${JSON.stringify(name)}. Use ${ACCOUNTS.map((item) => item.name).join(", ")}.`);
}

export function runVendorCommand(binary: string, args: readonly string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(resolveBinaryOnPath(binary), [...args], { stdio: "inherit" });
    child.on("error", reject);
    child.on("close", (exitCode) => resolve(exitCode ?? CANCELLED));
  });
}

async function describeStatus(account: Account, { keys, env = process.env, probes }: LoginTools) {
  if (account.type === "cli") return (await account.probe(probes)) ? "signed in" : "";
  if (env[account.variable]?.trim()) return `${account.variable} is set`;
  return keys.get(account.variable) ? "saved" : "";
}

export async function renderAccounts(tools: LoginTools): Promise<string> {
  const { caps } = tools;
  const statuses = await Promise.all(ACCOUNTS.map((account) => describeStatus(account, tools)));
  const nameWidth = Math.max(...ACCOUNTS.map(({ name }) => name.length));
  const labelWidth = Math.max(...ACCOUNTS.map(({ label }) => label.length));
  return ACCOUNTS.map(({ name, label }, index) => {
    const status = statuses[index]!;
    const head = `  ${style(caps, "accent", String(index + 1))}. ${name.padEnd(nameWidth)}  `;
    return `${head}${status ? `${label.padEnd(labelWidth)}  ${style(caps, "success", status)}` : label}`;
  }).join("\n");
}

async function chooseAccount(
  title: string,
  tools: LoginTools,
  isOffered: (status: string) => boolean = () => true,
): Promise<Account | undefined> {
  const statuses = await Promise.all(ACCOUNTS.map((account) => describeStatus(account, tools)));
  const items = ACCOUNTS.map((account, index) => ({
    value: account,
    label: account.name,
    detail: [account.label, statuses[index]].filter(Boolean).join("  -  "),
    isCurrent: Boolean(statuses[index]),
  })).filter((_item, index) => isOffered(statuses[index]!));
  return tools.pick!(title, items);
}

async function runVendor(
  { binary }: CliAccount,
  args: readonly string[],
  { runVendor: run = runVendorCommand, handOver = (work) => work() }: LoginTools,
): Promise<void> {
  let exitCode: number;
  try {
    exitCode = await handOver(() => run(binary, args));
  } catch (error) {
    if (!(error instanceof CliBinaryNotFoundError)) throw error;
    throw new Error(`The ${binary} command is not installed. Install it, then try again.`);
  }
  if (exitCode === CANCELLED) throw new Error(`${binary} ${args.join(" ")} was cancelled`);
  if (exitCode !== 0) throw new Error(`${binary} ${args.join(" ")} ended with exit code ${exitCode}`);
}

async function signInWithCli(account: CliAccount, tools: LoginTools): Promise<void> {
  const { env = process.env, probes, print } = tools;
  const isRemote = Boolean(env["SSH_CONNECTION"] ?? env["SSH_TTY"]);
  const args = [...account.login, ...(account.binary === "agy" && isRemote ? ["--no-browser"] : [])];
  await runVendor(account, args, tools);
  if (!(await account.probe(probes))) throw new Error(`${account.binary} is still not signed in`);
  print(`Signed in to ${account.binary}.`);
}

async function checkKey(
  { check }: KeyAccount,
  key: string,
  fetchImpl: FetchImpl,
): Promise<"accepted" | "refused" | "unknown"> {
  if (!check) return "unknown";
  try {
    const { url, headers } = check(key);
    const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    const body = await response.text();
    if (response.ok) return "accepted";
    const isRefused = [401, 403].includes(response.status) || /API_KEY_INVALID/.test(body);
    return isRefused ? "refused" : "unknown";
  } catch {
    return "unknown";
  }
}

async function saveKey(account: KeyAccount, tools: LoginTools): Promise<boolean> {
  const { keys, print, askSecret, env = process.env, fetchImpl = fetch } = tools;
  if (!askSecret) throw new Error(`Pipe the key in: mh login ${account.name} < key.txt`);
  print(`Create a key at ${account.page}`);
  const key = (await askSecret(`Paste the ${account.label} (hidden): `))?.trim();
  if (!key) return false;
  if (key.length < MIN_KEY_CHARS || !/^[\x21-\x7e]+$/.test(key)) {
    throw new Error("That does not look like a key. Nothing was saved.");
  }
  const verdict = await checkKey(account, key, fetchImpl);
  if (verdict === "refused") throw new Error("The provider refused this key. Nothing was saved.");
  keys.set(account.variable, key);
  print(`Saved the ${account.label} in ~/.memoryharness/auth.json.`);
  if (verdict === "unknown" && account.check) print("The key could not be checked right now.");
  if (env[account.variable]?.trim()) {
    print(`${account.variable} is also set in your environment, and that one is used first.`);
  }
  return true;
}

export async function login(name: string | undefined, tools: LoginTools): Promise<Account | undefined> {
  if (!name && !tools.pick) {
    tools.print(await renderAccounts(tools));
    return undefined;
  }
  const account = name ? findAccount(name) : await chooseAccount("Sign in, or save a key", tools);
  if (!account) return undefined;
  if (account.type === "cli") {
    await signInWithCli(account, tools);
    return account;
  }
  return (await saveKey(account, tools)) ? account : undefined;
}

export async function logout(name: string | undefined, tools: LoginTools): Promise<void> {
  const { keys, print, ask, env = process.env } = tools;
  if (!name && !tools.pick) throw new Error("Name the account to sign out of");
  const account = name
    ? findAccount(name)
    : await chooseAccount("Sign out of", tools, (status) => status === "signed in" || status === "saved");
  if (!account) return;
  if (account.type === "cli") {
    const question = `This signs ${account.binary} out everywhere on this computer, not only in mh. Continue? (y/N): `;
    if (ask && !/^y(?:es)?$/i.test((await ask(question))?.trim() ?? "")) return print("Kept the sign-in.");
    await runVendor(account, account.logout, tools);
    return print(`Signed out of ${account.binary}.`);
  }
  const isRemoved = keys.remove(account.variable);
  print(isRemoved ? `Removed the ${account.label}.` : `There is no saved ${account.label}.`);
  if (env[account.variable]?.trim()) print(`${account.variable} is still set in your environment.`);
}

export async function runLoginCommand(
  { action, name, homeDir }: { action: "login" | "logout"; name?: string; homeDir?: string },
  { input, output, caps, readPiped }: LoginStreams,
): Promise<number> {
  const print = (text: string): void => void output.write(`${text}\n`);
  const isTerminal = input.isTTY === true && (output as { isTTY?: boolean }).isTTY === true;
  const reader = isTerminal
    ? createInputController({ input, output, onInterrupt: () => reader?.close() })
    : undefined;
  const tools: LoginTools = {
    keys: new KeyStore(homeDir),
    caps,
    print,
    ask: reader && ((question) => reader.ask(question)),
    pick:
      reader &&
      ((title, items) =>
        pickFromMenu(title, items, { input: reader, write: (text) => void output.write(text), caps })),
    askSecret: reader
      ? (question) => reader.handOver(() => readSecret(question, { input, output }))
      : input.isTTY
        ? undefined
        : () => readPiped(),
    handOver: reader && ((run) => reader.handOver(run)),
  };
  try {
    if (action === "logout") {
      await logout(name, tools);
      return 0;
    }
    const account = await login(name, tools);
    if (account) return 0;
    if (name || reader) print("Nothing changed.");
    else print("Run mh login <name> to sign in to one of these.");
    return name || reader ? 1 : 0;
  } finally {
    reader?.close();
  }
}
