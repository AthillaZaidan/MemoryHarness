#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import nodeModule from "node:module";
import path from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import type { TermStream } from "./ui/caps.js";
import type { EffortLevel } from "./config.js";
import type { McpCommand } from "./mcp-commands.js";
import type { SandboxMode } from "../core/sandbox.js";
import type { PermissionMode } from "../core/types.js";
import type { EvalArm, ScenarioId } from "../eval/harness.js";

const HELP = `mh - MemoryHarness, a local coding agent with branching context

Usage:
  mh [options]                 Start an interactive session
  mh -p <prompt> [options]     Run one prompt and print the answer
  mh sessions [words]          List this project's sessions, or those that mention the words
  mh analytics [--all] [--days <n>] [--json] [--dir <workspace>]
                               Show cross-session cost, cache reuse, and offloading savings
  mh login [account]           Sign in to Claude or Google, or save an API key
  mh logout <account>          Sign out, or remove a saved API key
  mh mcp <action>              List, add, remove, approve, or sign in to MCP servers
  mh plugins [trust]           List plugins, or approve the ones in this repository
  mh doctor                    Check the runtime, configuration, and model access
  mh bench [--scenarios S1,S2] [--arms A,B1,B2,B3] [--no-conformance] [--json]
  mh bench --live --lane <lane> [--model <id>] [--samples <n>]
           [--max-spend-usd <n>] [--scenarios S1,S2] [--arms A,B3] [--json]
  mh behavior --lane <lane> [--model <id>] [--cases undo,cost] [--samples <n>]
              [--max-spend-usd <n>] [--json]
                               Ask a real model and check which tools it picks
  mh --help | --version

Session options:
  --lane <lane>             sim, anthropic, gemini, openai, ollama, claude-cli, agy-cli
                            (default: the first one that is ready)
  --model <id>              Model for the lane; without --lane, the model picks the lane
  --effort <level>          Reasoning effort: none, minimal, low, medium, high, xhigh, max
  --continue                Resume the latest session in this workspace
  --resume <id>             Resume an existing session
  --session <id>            Resume a session, or name a new one
  --dir <workspace>         Workspace directory (default: current directory)
  --permission <mode>       yolo (default), allow-session, ask, auto-read
  --sandbox [mode]          Sandbox run_shell: workspace (default) or strict (no network)
  --no-sandbox              Disable OS sandboxing for run_shell
  --code-map                Enable Turn-1 repo map, code_map tool, and auto-outline (default)
  --no-code-map             Disable Turn-1 repo map, code_map tool, and auto-outline
  --cache-retention <time>  Prompt cache lifetime on Claude lanes: 5m or 1h
  --plain                   No colors, spinner, or cursor movement
  --no-color                No colors
  --no-motion               No animations

Permission modes:
  ask             Ask before each edit and shell command; without a terminal, deny them
  auto-read       Read-only: deny edits and shell commands without asking
  allow-session   Approve file edits; still ask before shell commands
  yolo            Approve everything that a permission rule does not ask about or deny

Headless options:
  -p, --print <prompt>      Print only the final answer; logs go to stderr. Piped input
                            of up to 1 MiB is added to the prompt.
  --json                    With -p, print one JSON object per line: session, events, result

Accounts:
  claude, agy               Sign in through the claude or agy command
  anthropic, gemini, openai API keys for the lanes
  exa, brave, tavily        API keys for web search
  Keys are saved in ~/.memoryharness/auth.json, readable only by you. An environment
  variable is used before a saved key. In a script: mh login openai < key.txt

MCP actions:
  mh mcp list                          Connect to each server and show its status
  mh mcp add <name> <url>              Add a remote server
  mh mcp add <name> -- <command...>    Add a local server
  mh mcp remove | trust | login | logout <name>
  --scope <scope>     With add: user (default) or project, which writes .mcp.json
  --env <NAME=VALUE>  With add: an environment variable for a local server; repeatable
  --header <N: V>     With add: a header for a remote server; repeatable
  --sse               With add: use the older SSE transport

Bench options:
  --scenarios <list>   Scenarios to run, S1 to S6 (default: all)
  --arms <list>        Arms to compare: A, B1, B2, B3 (default: all)
  --no-conformance     Skip the conformance checks (offline only)
  --live               Run live scenarios against a real model and calibrate cache sim
  --lane <lane>        With --live: lane to run against
  --model <id>         With --live: model id for the lane
  --samples <n>        With --live: runs per scenario/arm (default: 1)
  --max-spend-usd <n>  With --live: required on API-key lanes; stop before exceeding cap
  --json               Print the report as JSON instead of Markdown

API lanes read ANTHROPIC_API_KEY, GEMINI_API_KEY or GOOGLE_API_KEY, and
OPENAI_API_KEY, or a key saved with mh login. Set OPENAI_BASE_URL to use another OpenAI-compatible server, and
OLLAMA_HOST to reach Ollama elsewhere. CLI lanes use the installed claude and agy
commands. Defaults come from ~/.memoryharness/config.json and .memoryharness.json.

Exit codes: 0 success, 1 failure or failed bench gate, 2 invalid usage, 130 interrupted.
`;

const MAX_PIPED_BYTES = 1 << 20;
const PIPE_NOTICE_DELAY_MS = 3_000;
const PERMISSION_MODES: readonly PermissionMode[] = ["ask", "auto-read", "allow-session", "yolo"];
const SANDBOX_MODES: readonly SandboxMode[] = ["off", "workspace", "strict"];
const EFFORTS: readonly EffortLevel[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const MCP_ACTIONS = ["list", "add", "remove", "trust", "login", "logout"] as const;
const CACHE_RETENTIONS = ["5m", "1h"] as const;
const SESSION_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-p",
  "--print",
  "--lane",
  "--model",
  "--effort",
  "--session",
  "--resume",
  "--dir",
  "--permission",
  "--cache-retention",
]);
const CLOSED_STREAM_CODES: ReadonlySet<string | undefined> = new Set([
  "EPIPE",
  "EIO",
  "ERR_STREAM_DESTROYED",
]);

const HELP_OPTION = { help: { type: "boolean", short: "h" } } as const;
const DISPLAY_OPTIONS = {
  dir: { type: "string" },
  plain: { type: "boolean" },
  "no-color": { type: "boolean" },
} as const;
const REPORT_OPTIONS = { ...HELP_OPTION, ...DISPLAY_OPTIONS } as const;
const ANALYTICS_OPTIONS = {
  ...REPORT_OPTIONS,
  all: { type: "boolean" },
  days: { type: "string" },
  json: { type: "boolean" },
} as const;
const SESSION_OPTIONS = {
  ...REPORT_OPTIONS,
  version: { type: "boolean", short: "v" },
  lane: { type: "string" },
  model: { type: "string" },
  effort: { type: "string" },
  session: { type: "string" },
  continue: { type: "boolean" },
  resume: { type: "string" },
  permission: { type: "string" },
  "cache-retention": { type: "string" },
  "code-map": { type: "boolean" },
  "no-code-map": { type: "boolean" },
  print: { type: "string", short: "p" },
  json: { type: "boolean" },
  "no-motion": { type: "boolean" },
} as const;
const MCP_OPTIONS = {
  ...REPORT_OPTIONS,
  scope: { type: "string" },
  env: { type: "string", multiple: true },
  header: { type: "string", multiple: true },
  sse: { type: "boolean" },
} as const;
const BENCH_OPTIONS = {
  ...HELP_OPTION,
  scenarios: { type: "string" },
  arms: { type: "string" },
  "no-conformance": { type: "boolean" },
  live: { type: "boolean" },
  lane: { type: "string" },
  model: { type: "string" },
  samples: { type: "string" },
  "max-spend-usd": { type: "string" },
  json: { type: "boolean" },
} as const;

const BEHAVIOR_OPTIONS = {
  ...HELP_OPTION,
  lane: { type: "string" },
  model: { type: "string" },
  cases: { type: "string" },
  samples: { type: "string" },
  "max-spend-usd": { type: "string" },
  json: { type: "boolean" },
} as const;

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

interface DisplayOptions {
  dir: string;
  plain?: boolean;
  noColor?: boolean;
}

export interface SessionCommand extends DisplayOptions {
  command: "repl";
  noMotion?: boolean;
  lane?: string;
  modelId?: string;
  effort?: EffortLevel;
  sessionId?: string;
  resumeId?: string;
  continueLatest?: boolean;
  permissionMode?: PermissionMode;
  sandboxMode?: SandboxMode;
  codeMap?: boolean;
  cacheRetention?: (typeof CACHE_RETENTIONS)[number];
  prompt?: string;
  json?: boolean;
}

export type CliCommand =
  | { command: "help" }
  | { command: "version" }
  | {
      command: "bench";
      scenarios?: string;
      arms?: string;
      includeConformance: boolean;
      json: boolean;
      live?: boolean;
      lane?: string;
      modelId?: string;
      samples?: number;
      maxSpendUsd?: number;
    }
  | {
      command: "behavior";
      lane: string;
      modelId?: string;
      cases?: string;
      samples: number;
      maxSpendUsd?: number;
      json: boolean;
    }
  | ({ command: "doctor" } & DisplayOptions)
  | ({ command: "sessions"; query: string } & DisplayOptions)
  | ({ command: "analytics"; allProjects: boolean; days?: number; json: boolean } & DisplayOptions)
  | ({ command: "plugins"; action: "list" | "trust" } & DisplayOptions)
  | ({ command: "mcp"; request: Omit<McpCommand, "projectRoot"> } & DisplayOptions)
  | ({ command: "login" | "logout"; account?: string } & DisplayOptions)
  | SessionCommand;

export interface CliStreams {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  error: NodeJS.WritableStream;
}

function parseOptions<T extends ParseArgsOptionsConfig>(args: string[], options: T) {
  let values;
  try {
    ({ values } = parseArgs({ args, options, strict: true, allowPositionals: false }));
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : String(error));
  }
  for (const [name, value] of Object.entries(values)) {
    if (typeof value === "string" && !value.trim()) {
      throw new CliUsageError(`--${name} needs a value`);
    }
  }
  return values;
}

function readMcpAction(text: string): McpCommand["action"] {
  const action = MCP_ACTIONS.find((candidate) => candidate === text);
  if (action) return action;
  throw new CliUsageError(`Unknown action "mh mcp ${text}". Use ${MCP_ACTIONS.join(", ")}.`);
}

function parseMcpArgs(args: string[]): CliCommand {
  let parsed;
  try {
    parsed = parseArgs({ args, options: MCP_OPTIONS, strict: true, allowPositionals: true });
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  if (values.help) return { command: "help" };
  const [first = "list", name, ...words] = positionals;
  const action = readMcpAction(first);
  if (action !== "list" && !name) throw new CliUsageError(`mh mcp ${action} needs a server name`);
  if (action === "add" && words.length === 0) {
    throw new CliUsageError("mh mcp add needs a URL, or -- and a command");
  }
  if (words.length > 0 && action !== "add") {
    throw new CliUsageError(`mh mcp ${action} takes one server name`);
  }
  const scope = pickValue("scope", values.scope, ["user", "project"] as const) ?? "user";
  const { env = [], header: headers = [], sse: isSse } = values;
  return {
    command: "mcp",
    request: { action, name, words, scope, env, headers, isSse },
    ...readDisplayOptions(values),
  };
}

function pickValue<T extends string>(
  option: string,
  value: string | undefined,
  known: readonly T[],
): T | undefined {
  return chooseFrom(option, value === undefined ? undefined : [value], known)?.[0];
}

function readPositive(option: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (Number.isFinite(number) && number > 0) return number;
  throw new CliUsageError(`--${option} needs a number above 0`);
}

function parseBehaviorArgs(args: string[]): CliCommand {
  const values = parseOptions(args, BEHAVIOR_OPTIONS);
  if (values.help) return { command: "help" };
  if (!values.lane) throw new CliUsageError("mh behavior needs --lane, because it sends prompts to a real model");
  const maxSpendUsd = readPositive("max-spend-usd", values["max-spend-usd"]);
  if (!values.lane.endsWith("-cli") && maxSpendUsd === undefined) {
    throw new CliUsageError(`mh behavior on ${values.lane} needs --max-spend-usd`);
  }
  return {
    command: "behavior",
    lane: values.lane,
    modelId: values.model,
    cases: values.cases,
    samples: Math.ceil(readPositive("samples", values.samples) ?? 1),
    maxSpendUsd,
    json: values.json ?? false,
  };
}

function readPositiveInteger(option: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (Number.isInteger(number) && number >= 1) return number;
  throw new CliUsageError(`--${option} needs a positive integer`);
}

function readSandboxMode(value: string): SandboxMode | undefined {
  const normalized = value.trim().toLowerCase();
  return (SANDBOX_MODES as readonly string[]).includes(normalized)
    ? (normalized as SandboxMode)
    : undefined;
}

function extractSandboxOption(argv: readonly string[]): {
  args: string[];
  sandboxMode?: SandboxMode;
} {
  const args: string[] = [];
  let sandboxMode: SandboxMode | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      args.push(...argv.slice(i));
      break;
    }
    if (SESSION_VALUE_OPTIONS.has(arg)) {
      args.push(arg);
      if (i + 1 < argv.length) {
        args.push(argv[i + 1]!);
        i += 1;
      }
      continue;
    }
    if (arg === "--no-sandbox") {
      sandboxMode = "off";
      continue;
    }
    if (arg.startsWith("--sandbox=")) {
      const raw = arg.slice("--sandbox=".length);
      if (!raw.trim()) throw new CliUsageError("--sandbox needs a mode (workspace, strict, or off)");
      const parsed = readSandboxMode(raw);
      if (!parsed) {
        throw new CliUsageError(`--sandbox does not accept ${raw}. Use workspace, strict, or off.`);
      }
      sandboxMode = parsed;
      continue;
    }
    if (arg === "--sandbox") {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        const parsed = readSandboxMode(next);
        if (!parsed) {
          throw new CliUsageError(`--sandbox does not accept ${next}. Use workspace, strict, or off.`);
        }
        sandboxMode = parsed;
        i += 1;
      } else {
        sandboxMode = "workspace";
      }
      continue;
    }
    args.push(arg);
  }
  return { args, sandboxMode };
}

function parseBenchArgs(args: string[]): CliCommand {
  const values = parseOptions(args, BENCH_OPTIONS);
  if (values.help) return { command: "help" };
  if (!values.live) {
    for (const flag of ["lane", "model", "samples", "max-spend-usd"] as const) {
      if (values[flag] !== undefined) {
        throw new CliUsageError(`--${flag} requires --live`);
      }
    }
    return {
      command: "bench",
      scenarios: values.scenarios,
      arms: values.arms,
      includeConformance: !values["no-conformance"],
      json: values.json ?? false,
    };
  }
  if (!values.lane) {
    throw new CliUsageError("mh bench --live needs --lane, because it sends prompts to a real model");
  }
  const samples = readPositiveInteger("samples", values.samples) ?? 1;
  const maxSpendUsd = readPositive("max-spend-usd", values["max-spend-usd"]);
  if (!values.lane.endsWith("-cli") && maxSpendUsd === undefined) {
    throw new CliUsageError(`mh bench --live on ${values.lane} needs --max-spend-usd`);
  }
  return {
    command: "bench",
    scenarios: values.scenarios,
    arms: values.arms,
    includeConformance: !values["no-conformance"],
    json: values.json ?? false,
    live: true,
    lane: values.lane,
    ...(values.model !== undefined ? { modelId: values.model } : {}),
    samples,
    ...(maxSpendUsd !== undefined ? { maxSpendUsd } : {}),
  };
}

export function parseCliArgs(argv: readonly string[]): CliCommand {
  if (argv[0] === "bench") return parseBenchArgs(argv.slice(1));
  const first = argv[0];
  if (first === "behavior") return parseBehaviorArgs(argv.slice(1));
  if (first === "mcp") return parseMcpArgs(argv.slice(1));
  if (first === "plugins") {
    const isTrust = argv[1] === "trust";
    const values = parseOptions(argv.slice(isTrust ? 2 : 1), REPORT_OPTIONS);
    if (values.help) return { command: "help" };
    return { command: "plugins", action: isTrust ? "trust" : "list", ...readDisplayOptions(values) };
  }
  if (first === "login" || first === "logout") {
    const account = argv[1]?.startsWith("-") ? undefined : argv[1];
    const values = parseOptions(argv.slice(account === undefined ? 1 : 2), REPORT_OPTIONS);
    if (values.help) return { command: "help" };
    if (first === "logout" && !account) throw new CliUsageError("mh logout needs an account name");
    return { command: first, account, ...readDisplayOptions(values) };
  }
  if (first === "sessions") {
    const count = argv.slice(1).findIndex((part) => part.startsWith("-"));
    const words = argv.slice(1, count === -1 ? undefined : count + 1);
    const values = parseOptions(argv.slice(1 + words.length), REPORT_OPTIONS);
    if (values.help) return { command: "help" };
    return { command: first, query: words.join(" "), ...readDisplayOptions(values) };
  }
  if (first === "analytics") {
    const values = parseOptions(argv.slice(1), ANALYTICS_OPTIONS);
    if (values.help) return { command: "help" };
    const days = readPositiveInteger("days", values.days);
    return {
      command: "analytics",
      allProjects: values.all ?? false,
      ...(days !== undefined ? { days } : {}),
      json: values.json ?? false,
      ...readDisplayOptions(values),
    };
  }
  if (first === "doctor") {
    const values = parseOptions(argv.slice(1), REPORT_OPTIONS);
    if (values.help) return { command: "help" };
    return { command: first, ...readDisplayOptions(values) };
  }
  if (first !== undefined && !first.startsWith("-")) {
    throw new CliUsageError(`Unknown command "${first}"`);
  }
  const { args: sessionArgv, sandboxMode } = extractSandboxOption(argv);
  const values = parseOptions(sessionArgv, SESSION_OPTIONS);
  if (values.help) return { command: "help" };
  if (values.version) return { command: "version" };
  const targets = [values.session, values.resume, values.continue].filter(Boolean);
  if (targets.length > 1) {
    throw new CliUsageError("Use only one of --session, --resume, and --continue");
  }
  if (values.json && values.print === undefined) throw new CliUsageError("--json needs -p");
  if (values["code-map"] && values["no-code-map"]) {
    throw new CliUsageError("Use only one of --code-map and --no-code-map");
  }
  const codeMap = values["no-code-map"] ? false : values["code-map"] ? true : undefined;
  return {
    command: "repl",
    lane: values.lane,
    modelId: values.model,
    effort: pickValue("effort", values.effort, EFFORTS),
    sessionId: values.session,
    resumeId: values.resume,
    continueLatest: values.continue,
    permissionMode: pickValue("permission", values.permission, PERMISSION_MODES),
    ...(sandboxMode !== undefined ? { sandboxMode } : {}),
    ...(codeMap !== undefined ? { codeMap } : {}),
    cacheRetention: pickValue("cache-retention", values["cache-retention"], CACHE_RETENTIONS),
    prompt: values.print,
    json: values.json,
    noMotion: values["no-motion"],
    ...readDisplayOptions(values),
  };
}

function readDisplayOptions(values: {
  dir?: string;
  plain?: boolean;
  "no-color"?: boolean;
}): DisplayOptions {
  const { dir = ".", plain, "no-color": noColor } = values;
  return { dir: path.resolve(dir), plain, noColor };
}

function enableTypeScriptImports(): void {
  if (!import.meta.url.endsWith(".ts")) return;
  const sourceRoot = new URL("../", import.meta.url).href;
  nodeModule.registerHooks?.({
    resolve: (specifier, context, nextResolve) => {
      const isSourceImport =
        /^\.{1,2}\/.*\.js$/.test(specifier) && context.parentURL?.startsWith(sourceRoot);
      return nextResolve(isSourceImport ? specifier.replace(/\.js$/, ".ts") : specifier, context);
    },
  });
}

const FALLBACK_VERSION = "0.1.0";

function readVersion(): string {
  try {
    const manifest = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(manifest) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {
    // Standalone compiled binaries run outside the repository without package.json.
  }
  return FALLBACK_VERSION;
}

function chooseFrom<T extends string>(
  option: string,
  wanted: readonly string[] | undefined,
  known: readonly T[],
): T[] | undefined {
  if (wanted === undefined) return undefined;
  const unknown = wanted.filter((value) => !(known as readonly string[]).includes(value));
  if (unknown.length > 0 || wanted.length === 0) {
    const problem = unknown.length > 0 ? `does not accept ${unknown.join(", ")}` : "needs a value";
    throw new CliUsageError(`--${option} ${problem}. Use ${known.join(", ")}.`);
  }
  return wanted as T[];
}

async function runBench(
  options: Extract<CliCommand, { command: "bench" }>,
  output: NodeJS.WritableStream,
): Promise<number> {
  const { isLaneKind, LANE_KINDS, parseList } = await import("./repl.js");
  const { EVAL_ARMS } = await import("../eval/harness.js");
  const pick = <T extends string>(option: "scenarios" | "arms", known: readonly T[]) =>
    chooseFrom(option, options[option] === undefined ? undefined : parseList(options[option]), known);
  const interrupted = new AbortController();
  const onInterrupt = (): void => interrupted.abort();
  process.once("SIGINT", onInterrupt);
  try {
    if (options.live) {
      const {
        formatLiveEvalReportJson,
        formatLiveEvalReportMarkdown,
        LIVE_SCENARIO_IDS,
        runLiveEvalSuite,
      } = await import("../eval/live-runner.js");
      if (!options.lane || !isLaneKind(options.lane)) {
        throw new CliUsageError(
          `Unknown lane "${options.lane ?? ""}". Use ${LANE_KINDS.join(", ")}.`,
        );
      }
      const report = await runLiveEvalSuite({
        lane: options.lane,
        model: options.modelId,
        scenarios: pick<ScenarioId>("scenarios", LIVE_SCENARIO_IDS),
        arms: pick<EvalArm>("arms", EVAL_ARMS),
        samples: options.samples,
        maxSpendUsd: options.maxSpendUsd,
        signal: interrupted.signal,
      });
      output.write(
        options.json ? formatLiveEvalReportJson(report) : formatLiveEvalReportMarkdown(report),
      );
      if (report.aborted || interrupted.signal.aborted) return 130;
      return report.passed ? 0 : 1;
    }
    const { formatEvalReportMarkdown, runEvalSuite, SCENARIO_IDS } = await import("../eval/runner.js");
    const report = await runEvalSuite({
      scenarios: pick<ScenarioId>("scenarios", SCENARIO_IDS),
      arms: pick<EvalArm>("arms", EVAL_ARMS),
      includeConformance: options.includeConformance,
      signal: interrupted.signal,
    });
    output.write(
      options.json ? `${JSON.stringify(report, null, 2)}\n` : formatEvalReportMarkdown(report),
    );
    return report.passed ? 0 : 1;
  } catch (error) {
    if (interrupted.signal.aborted) return 130;
    throw error;
  } finally {
    process.off("SIGINT", onInterrupt);
  }
}

async function runBehavior(
  { lane, modelId, cases, samples, maxSpendUsd, json }: Extract<CliCommand, { command: "behavior" }>,
  output: NodeJS.WritableStream,
): Promise<number> {
  const { DEFAULT_MODELS, isLaneKind, LANE_KINDS, parseList } = await import("./repl.js");
  const { BEHAVIOR_CASES } = await import("../eval/behavior-cases.js");
  const { renderBehaviorReport, runBehaviorSuite } = await import("../eval/behavior.js");
  if (!isLaneKind(lane)) throw new CliUsageError(`Unknown lane "${lane}". Use ${LANE_KINDS.join(", ")}.`);
  const known = BEHAVIOR_CASES.map(({ id }) => id);
  const wanted = chooseFrom("cases", cases === undefined ? undefined : parseList(cases), known) ?? known;
  const interrupted = new AbortController();
  const onInterrupt = (): void => interrupted.abort();
  process.once("SIGINT", onInterrupt);
  try {
    const report = await runBehaviorSuite({
      cases: BEHAVIOR_CASES.filter(({ id }) => wanted.includes(id)),
      lane,
      modelId: modelId ?? DEFAULT_MODELS[lane],
      samples,
      maxSpendUsd,
      signal: interrupted.signal,
    });
    output.write(json ? `${JSON.stringify(report, null, 2)}\n` : `${renderBehaviorReport(report)}\n`);
    if (interrupted.signal.aborted) return 130;
    return report.passed ? 0 : 1;
  } finally {
    process.off("SIGINT", onInterrupt);
  }
}

function requireDirectory(dir: string): void {
  if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  throw new CliUsageError(`--dir is not a directory: ${dir}`);
}

async function readPipedInput(
  input: NodeJS.ReadableStream & { isTTY?: boolean },
  error: NodeJS.WritableStream,
): Promise<string> {
  if (input.isTTY) return "";
  const chunks: Buffer[] = [];
  let bytes = 0;
  const notice = setTimeout(() => {
    error.write("mh: waiting for piped input to end. Add < /dev/null if there is none.\n");
  }, PIPE_NOTICE_DELAY_MS);
  try {
    for await (const chunk of input) {
      const buffer = Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > MAX_PIPED_BYTES) {
        throw new CliUsageError(
          "Piped input is larger than 1 MiB. Save it to a file and name the file.",
        );
      }
      chunks.push(buffer);
    }
  } finally {
    clearTimeout(notice);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function describePipedInput(piped: string): string {
  if (!piped.trim()) return "";
  const content = piped.replace(/<(\/?stdin>)/gi, "&lt;$1").trimEnd();
  return `\n\n<stdin>\n${content}\n</stdin>`;
}

async function findSessionId(command: SessionCommand): Promise<string | undefined> {
  const { dir, sessionId, resumeId, continueLatest } = command;
  const { hasSession, isSessionId } = await import("./repl.js");
  if (sessionId !== undefined && !isSessionId(sessionId)) {
    throw new CliUsageError(`Invalid session id: ${JSON.stringify(sessionId)}`);
  }
  if (resumeId !== undefined && !hasSession(dir, resumeId)) {
    throw new CliUsageError(`No session ${JSON.stringify(resumeId)} here. Run mh sessions.`);
  }
  if (!continueLatest) return sessionId ?? resumeId;
  const { findLatestSession } = await import("./sessions.js");
  const latest = findLatestSession({ projectRoot: dir });
  if (!latest) throw new CliUsageError("There is no session to continue in this workspace");
  return latest.sessionId;
}

async function readTarget({ lane, modelId }: SessionCommand) {
  const { isLaneKind, LANE_KINDS, resolveLaneTarget } = await import(
    "./repl.js"
  );
  if (lane !== undefined && !isLaneKind(lane)) {
    throw new CliUsageError(`Unknown lane "${lane}". Use ${LANE_KINDS.join(", ")}.`);
  }
  if (lane === undefined && modelId === undefined) return {};
  const text = [lane, modelId].filter((part) => part !== undefined).join(":");
  try {
    const target = resolveLaneTarget(text);
    return { lane: target.kind, modelId };
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : String(error));
  }
}

async function startSession(
  command: SessionCommand,
  { input, output, error }: CliStreams,
  signal: AbortSignal,
): Promise<number> {
  const {
    dir,
    prompt,
    json,
    plain,
    noColor,
    noMotion,
    effort,
    permissionMode,
    sandboxMode,
    codeMap,
    cacheRetention,
  } = command;
  requireDirectory(dir);
  const { chooseLane, hasSession, runHeadless, runRepl } = await import("./repl.js");
  const target = await readTarget(command);
  const sessionId = await findSessionId(command);
  const piped = prompt === undefined ? "" : await readPipedInput(input, error);
  const options = {
    projectRoot: dir,
    sessionId,
    effort,
    permissionMode,
    sandboxMode,
    codeMap,
    cacheRetention,
    plain,
    noColor,
    motion: noMotion ? false : undefined,
    ...target,
  };
  const isResumed = sessionId !== undefined && hasSession(dir, sessionId);
  const isTerminal = [input, output].every((stream) => (stream as { isTTY?: boolean }).isTTY);
  const mode = prompt !== undefined ? "headless" : isTerminal ? "terminal" : "piped";
  const { openAccountLimits } = await import("./account-limits.js");
  const chosen = {
    ...(isResumed ? options : await chooseLane(options, mode)),
    limits: openAccountLimits(),
  };
  return prompt === undefined
    ? runRepl(chosen, { input, output, signal })
    : runHeadless(
        { ...chosen, prompt, promptSuffix: describePipedInput(piped), json },
        { output, error, signal },
      );
}

async function runReport(
  request: Extract<CliCommand, { command: "doctor" | "sessions" }>,
  output: NodeJS.WritableStream,
): Promise<number> {
  const { dir, plain, noColor } = request;
  requireDirectory(dir);
  const { detectTermCaps } = await import("./ui/caps.js");
  const caps = detectTermCaps({ stream: output as TermStream, plain, noColor });
  if (request.command === "sessions") {
    const { listSessions, renderSessionList } = await import("./sessions.js");
    const { searchSessions } = await import("./session-search.js");
    const { query } = request;
    const sessions = query ? searchSessions(query, { projectRoot: dir }) : listSessions({ projectRoot: dir });
    const isMissing = query !== "" && sessions.length === 0;
    output.write(`${isMissing ? `No session here mentions ${query}.` : renderSessionList(sessions, { caps })}\n`);
    return 0;
  }
  const { renderDoctorReport, runDoctor } = await import("./doctor.js");
  const report = await runDoctor({ workspace: dir });
  output.write(`${renderDoctorReport(report, { caps })}\n`);
  return report.ok ? 0 : 1;
}

async function runMcp(
  { request, dir, plain, noColor }: Extract<CliCommand, { command: "mcp" }>,
  { input, output }: CliStreams,
): Promise<number> {
  requireDirectory(dir);
  const { detectTermCaps } = await import("./ui/caps.js");
  const { runMcpCommand } = await import("./mcp-commands.js");
  const caps = detectTermCaps({ stream: output as TermStream, plain, noColor });
  return runMcpCommand({ ...request, projectRoot: dir }, { input, output, caps });
}

async function dispatch(
  command: CliCommand,
  streams: CliStreams,
  signal: AbortSignal,
): Promise<number> {
  switch (command.command) {
    case "help":
      streams.output.write(HELP);
      return 0;
    case "version":
      streams.output.write(`${readVersion()}\n`);
      return 0;
  }
  enableTypeScriptImports();
  if (import.meta.main) {
    const { KeyStore, useSavedKeys } = await import("../core/credentials.js");
    useSavedKeys(new KeyStore());
  }
  switch (command.command) {
    case "bench":
      return runBench(command, streams.output);
    case "behavior":
      return runBehavior(command, streams.output);
    case "mcp":
      return runMcp(command, streams);
    case "plugins": {
      const { action, dir: projectRoot, plain, noColor } = command;
      requireDirectory(projectRoot);
      const { detectTermCaps } = await import("./ui/caps.js");
      const { runPluginCommand } = await import("./plugin-commands.js");
      const { output } = streams;
      const caps = detectTermCaps({ stream: output as TermStream, plain, noColor });
      return runPluginCommand({ action, projectRoot }, { output, caps });
    }
    case "login":
    case "logout": {
      const { command: action, account: name, plain, noColor } = command;
      const { detectTermCaps } = await import("./ui/caps.js");
      const { runLoginCommand } = await import("./login.js");
      const { input, output, error } = streams;
      const caps = detectTermCaps({ stream: output as TermStream, plain, noColor });
      const readPiped = (): Promise<string> => readPipedInput(input, error);
      return runLoginCommand({ action, name }, { input, output, caps, readPiped });
    }
    case "analytics": {
      const { dir, allProjects, days, json, plain, noColor } = command;
      requireDirectory(dir);
      const { collectAnalytics } = await import("../core/analytics.js");
      const report = collectAnalytics({ projectRoot: dir, allProjects, days });
      if (json) {
        streams.output.write(`${JSON.stringify(report, null, 2)}\n`);
        return 0;
      }
      const { detectTermCaps } = await import("./ui/caps.js");
      const { renderAnalytics } = await import("./ui/analytics-view.js");
      const caps = detectTermCaps({ stream: streams.output as TermStream, plain, noColor });
      streams.output.write(`${renderAnalytics(report, caps)}\n`);
      return 0;
    }
    case "repl":
      return startSession(command, streams, signal);
    default:
      return runReport(command, streams.output);
  }
}

export async function runCli(
  argv: readonly string[],
  streams: CliStreams = { input: process.stdin, output: process.stdout, error: process.stderr },
): Promise<number> {
  const closed = new AbortController();
  const onStreamError = (error: NodeJS.ErrnoException): void => {
    if (!CLOSED_STREAM_CODES.has(error.code)) throw error;
    closed.abort();
  };
  streams.output.on("error", onStreamError);
  streams.error.on("error", onStreamError);
  try {
    const exitCode = await dispatch(parseCliArgs(argv), streams, closed.signal);
    return closed.signal.aborted && exitCode === 1 ? 0 : exitCode;
  } catch (error) {
    const isUsageError =
      error instanceof CliUsageError || (error instanceof Error && error.name === "UsageError");
    streams.error.write(`mh: ${error instanceof Error ? error.message : String(error)}\n`);
    if (isUsageError) streams.error.write("Run mh --help for usage.\n");
    return isUsageError ? 2 : 1;
  }
}

if (import.meta.main) process.exitCode = await runCli(process.argv.slice(2));
