#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import nodeModule from "node:module";
import path from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import type { EvalArm, ScenarioId } from "../eval/harness.js";

const HELP = `mh - MemoryHarness, a local coding agent with branching context

Usage:
  mh [--lane <lane>] [--model <id>] [--session <id>] [--dir <workspace>]
  mh bench [--scenarios S1,S2] [--arms A,B1,B2,B3] [--no-conformance] [--json]
  mh --help | --version

Session options:
  --lane <lane>       sim (default), anthropic, gemini, openai, claude-cli, agy-cli
  --model <id>        Model for the lane; without --lane, the model picks the lane
  --session <id>      Resume a session, or name a new one
  --dir <workspace>   Workspace directory (default: current directory)

Bench options:
  --scenarios <list>  Scenarios to run, S1 to S6 (default: all)
  --arms <list>       Arms to compare: A, B1, B2, B3 (default: all)
  --no-conformance    Skip the conformance checks
  --json              Print the report as JSON instead of Markdown

API lanes read ANTHROPIC_API_KEY, GEMINI_API_KEY or GOOGLE_API_KEY, and
OPENAI_API_KEY. Set OPENAI_BASE_URL to use another OpenAI-compatible server.
CLI lanes use the installed claude and agy commands.

Exit codes: 0 success, 1 failure or failed bench gate, 2 invalid usage.
`;

const HELP_OPTION = { help: { type: "boolean", short: "h" } } as const;
const SESSION_OPTIONS = {
  ...HELP_OPTION,
  version: { type: "boolean", short: "v" },
  lane: { type: "string" },
  model: { type: "string" },
  session: { type: "string" },
  dir: { type: "string" },
} as const;
const BENCH_OPTIONS = {
  ...HELP_OPTION,
  scenarios: { type: "string" },
  arms: { type: "string" },
  "no-conformance": { type: "boolean" },
  json: { type: "boolean" },
} as const;

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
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
    }
  | { command: "repl"; lane?: string; modelId?: string; sessionId?: string; dir: string };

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

export function parseCliArgs(argv: readonly string[]): CliCommand {
  if (argv[0] === "bench") {
    const values = parseOptions(argv.slice(1), BENCH_OPTIONS);
    if (values.help) return { command: "help" };
    return {
      command: "bench",
      scenarios: values.scenarios,
      arms: values.arms,
      includeConformance: !values["no-conformance"],
      json: values.json ?? false,
    };
  }
  const first = argv[0];
  if (first !== undefined && !first.startsWith("-")) {
    throw new CliUsageError(`Unknown command "${first}"`);
  }
  const values = parseOptions([...argv], SESSION_OPTIONS);
  if (values.help) return { command: "help" };
  if (values.version) return { command: "version" };
  return {
    command: "repl",
    lane: values.lane,
    modelId: values.model,
    sessionId: values.session,
    dir: path.resolve(values.dir ?? "."),
  };
}

function enableTypeScriptImports(): void {
  const sourceRoot = new URL("../", import.meta.url).href;
  nodeModule.registerHooks?.({
    resolve: (specifier, context, nextResolve) => {
      const isSourceImport =
        /^\.{1,2}\/.*\.js$/.test(specifier) && context.parentURL?.startsWith(sourceRoot);
      return nextResolve(isSourceImport ? specifier.replace(/\.js$/, ".ts") : specifier, context);
    },
  });
}

function readVersion(): string {
  const manifest = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
  return (JSON.parse(manifest) as { version: string }).version;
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
  const { parseList } = await import("./repl.js");
  const { formatEvalReportMarkdown, runEvalSuite, SCENARIO_IDS } = await import("../eval/runner.js");
  const { EVAL_ARMS } = await import("../eval/harness.js");
  const pick = <T extends string>(option: "scenarios" | "arms", known: readonly T[]) =>
    chooseFrom(option, options[option] === undefined ? undefined : parseList(options[option]), known);
  const report = await runEvalSuite({
    scenarios: pick<ScenarioId>("scenarios", SCENARIO_IDS),
    arms: pick<EvalArm>("arms", EVAL_ARMS),
    includeConformance: options.includeConformance,
  });
  output.write(
    options.json ? `${JSON.stringify(report, null, 2)}\n` : formatEvalReportMarkdown(report),
  );
  return report.passed ? 0 : 1;
}

async function startRepl(
  { lane, modelId, sessionId, dir }: Extract<CliCommand, { command: "repl" }>,
  { input, output }: CliStreams,
): Promise<number> {
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new CliUsageError(`--dir is not a directory: ${dir}`);
  }
  const { isLaneKind, LANE_KINDS, runRepl } = await import("./repl.js");
  if (lane !== undefined && !isLaneKind(lane)) {
    throw new CliUsageError(`Unknown lane "${lane}". Use ${LANE_KINDS.join(", ")}.`);
  }
  await runRepl({ projectRoot: dir, lane, modelId, sessionId }, { input, output });
  return 0;
}

export async function runCli(
  argv: readonly string[],
  streams: CliStreams = { input: process.stdin, output: process.stdout, error: process.stderr },
): Promise<number> {
  try {
    const command = parseCliArgs(argv);
    if (command.command === "help") {
      streams.output.write(HELP);
      return 0;
    }
    if (command.command === "version") {
      streams.output.write(`${readVersion()}\n`);
      return 0;
    }
    enableTypeScriptImports();
    return command.command === "bench"
      ? await runBench(command, streams.output)
      : await startRepl(command, streams);
  } catch (error) {
    const isUsageError = error instanceof CliUsageError;
    streams.error.write(`mh: ${error instanceof Error ? error.message : String(error)}\n`);
    if (isUsageError) streams.error.write("Run mh --help for usage.\n");
    return isUsageError ? 2 : 1;
  }
}

if (import.meta.main) process.exitCode = await runCli(process.argv.slice(2));
