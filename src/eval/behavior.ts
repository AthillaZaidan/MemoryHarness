import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CacheSimAdapter } from "../api-lane/adapters/cache-sim.js";
import { createWiredApiLane } from "../api-lane/factory.js";
import { createDefaultLane, ReplSession, type CreateLane, type LaneKind } from "../cli/repl.js";
import type { LaneEvent, ToolCall } from "../core/types.js";
import type { BehaviorCase, CallPattern } from "./behavior-cases.js";

const DEFAULT_PARALLEL = 4;
const CASE_TIMEOUT_MS = 120_000;
const AGENT_LANES = ["claude-cli", "agy-cli"];
const AGENT_SESSION = /\.ag_\d+$/;
const AGENT_REPLY = "I looked at it. Everything in the brief is fine, and nothing had to change.";

export interface BehaviorOptions {
  cases: readonly BehaviorCase[];
  lane: LaneKind;
  modelId?: string;
  samples?: number;
  parallel?: number;
  maxSpendUsd?: number;
  createLane?: CreateLane;
  signal?: AbortSignal;
}

export interface BehaviorSample {
  isPassed: boolean;
  isSkipped: boolean;
  problem?: string;
  calls: readonly string[];
  costUsd: number;
}

export interface BehaviorResult {
  id: string;
  about: string;
  samples: readonly BehaviorSample[];
}

export interface BehaviorReport {
  modelId: string;
  results: readonly BehaviorResult[];
  costUsd: number;
  passed: boolean;
}

const describePattern = ({ tool, args = {} }: CallPattern): string => {
  const wanted = Object.entries(args).map(([name, pattern]) => `${name} ${pattern.source}`);
  return wanted.length > 0 ? `${tool}(${wanted.join(", ")})` : tool;
};

const describeCall = ({ name, args }: ToolCall): string => {
  const text = JSON.stringify(args);
  return `${name} ${text.length > 160 ? `${text.slice(0, 160)}…` : text}`;
};

const matches = ({ name, args }: ToolCall, pattern: CallPattern): boolean =>
  name === pattern.tool &&
  Object.entries(pattern.args ?? {}).every(([key, expected]) => args[key] !== undefined && expected.test(String(args[key])));

export class CallJudge {
  private readonly missing: CallPattern[];
  private readonly forbidden: readonly CallPattern[];
  private readonly calls: string[] = [];
  private broken: string | undefined;

  constructor({ expects = [], forbids = [] }: Pick<BehaviorCase, "expects" | "forbids">) {
    this.missing = [...expects];
    this.forbidden = forbids;
  }

  hear(call: ToolCall): void {
    if (this.isDecided) return;
    this.calls.push(describeCall(call));
    const unwanted = this.forbidden.find((pattern) => matches(call, pattern));
    if (unwanted) this.broken = `called ${describePattern(unwanted)}`;
    const index = this.missing.findIndex((pattern) => matches(call, pattern));
    if (index >= 0) this.missing.splice(index, 1);
  }

  get isDecided(): boolean {
    return this.broken !== undefined || this.missing.length === 0;
  }

  verdict(failure?: string): Pick<BehaviorSample, "isPassed" | "problem" | "calls"> {
    const [missing] = this.missing;
    const problem = this.broken ?? (missing && (failure ?? `never called ${describePattern(missing)}`));
    return { isPassed: problem === undefined, problem, calls: this.calls };
  }
}

function withStandIns(createLane: CreateLane): CreateLane {
  return (request) => {
    if (!AGENT_SESSION.test(request.store.sessionId)) return createLane(request);
    return createWiredApiLane({
      ...request,
      projectRoot: request.store.projectRoot,
      adapter: new CacheSimAdapter({ responder: () => ({ stopReason: "end_turn", text: AGENT_REPLY }) }),
    }).lane;
  };
}

function prepareWorkspace(base: string, files: Readonly<Record<string, string>>): string {
  const root = path.join(base, "project");
  mkdirSync(root);
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(root, name), content);
  const git = (...args: string[]): void => void execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=mh", "-c", "user.email=mh@localhost", "commit", "-qm", "start", "--allow-empty", "--no-gpg-sign");
  return root;
}

async function runSample(
  { files = {}, before = [], prompt, expects, forbids }: BehaviorCase,
  { lane, modelId, createLane = createDefaultLane, signal }: BehaviorOptions,
): Promise<BehaviorSample> {
  const base = mkdtempSync(path.join(tmpdir(), "mh-behavior-"));
  const timeout = AbortSignal.timeout(CASE_TIMEOUT_MS);
  const stopAll = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const judge = new CallJudge({ expects, forbids });
  const decided = new AbortController();
  let costUsd = 0;
  let failure: string | undefined;
  let session: ReplSession | undefined;
  const watch = (event: LaneEvent): void => {
    if (event.type === "usage") costUsd += event.costUsd;
    if (event.type === "error" && !event.retryable) failure = event.message;
  };
  try {
    session = await ReplSession.open({
      projectRoot: prepareWorkspace(base, files),
      baseDir: path.join(base, "state"),
      homeDir: base,
      lane,
      modelId,
      permissionMode: "yolo",
      agentLanes: AGENT_LANES,
      createLane: withStandIns(createLane),
      io: { write: () => undefined, ask: async () => undefined },
    });
    for (const earlier of before) await session.runOnce(earlier, watch, { signal: stopAll });
    await session.runOnce(
      prompt,
      (event) => {
        watch(event);
        if (event.type === "tool_call") judge.hear(event.toolCall);
        if (judge.isDecided) decided.abort();
      },
      { signal: AbortSignal.any([stopAll, decided.signal]) },
    );
    if (timeout.aborted) failure = "ran out of time";
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    await session?.close();
    rmSync(base, { recursive: true, force: true });
  }
  return { ...judge.verdict(failure), isSkipped: false, costUsd };
}

const SKIPPED: BehaviorSample = { isPassed: false, isSkipped: true, problem: "not run", calls: [], costUsd: 0 };

export const isCasePassed = ({ samples }: BehaviorResult): boolean =>
  samples.filter(({ isPassed }) => isPassed).length * 2 > samples.length;

export async function runBehaviorSuite(options: BehaviorOptions): Promise<BehaviorReport> {
  const { cases, lane, modelId, samples = 1, parallel = DEFAULT_PARALLEL, maxSpendUsd = Infinity, signal } = options;
  const collected = cases.map((): BehaviorSample[] => []);
  const jobs = Array.from({ length: samples }, () => cases.map((entry, index) => ({ entry, index }))).flat();
  let costUsd = 0;
  const work = async (): Promise<void> => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const isStopped = signal?.aborted || costUsd >= maxSpendUsd;
      const sample = isStopped ? SKIPPED : await runSample(job.entry, options);
      costUsd += sample.costUsd;
      collected[job.index]!.push(sample);
    }
  };
  await Promise.all(Array.from({ length: parallel }, work));
  const results = cases.map(({ id, about }, index) => ({ id, about, samples: collected[index]! }));
  return { modelId: modelId ?? lane, results, costUsd, passed: results.every(isCasePassed) };
}

export function renderBehaviorReport({ modelId, results, costUsd }: BehaviorReport): string {
  const passed = results.filter(isCasePassed).length;
  const width = Math.max(...results.map(({ id }) => id.length));
  return [
    `Behavior of ${modelId}: ${passed} of ${results.length} cases pass, about $${costUsd.toFixed(2)}`,
    "",
    ...results.flatMap((result) => {
      const { id, about, samples } = result;
      const good = samples.filter(({ isPassed }) => isPassed).length;
      const failed = samples.filter(({ isPassed }) => !isPassed);
      return [
        `${isCasePassed(result) ? "PASS" : "FAIL"}  ${id.padEnd(width)}  ${good}/${samples.length}  ${about}`,
        ...failed.map(({ problem, calls }) => `        ${problem}; calls: ${calls.join(" | ") || "none"}`),
      ];
    }),
  ].join("\n");
}
