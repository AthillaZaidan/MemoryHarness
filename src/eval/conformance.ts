import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { INTERRUPTED_TOOL_MESSAGE, resolveSessionDir } from "../core/session-store.js";
import type { AdapterRequest, SessionRecord } from "../core/types.js";
import {
  createRandom,
  createWorkspace,
  findPairingErrors,
  openEvalSession,
  payloadLines,
  stateDir,
  toolCall,
  withEvalSession,
  type EvalSession,
  type EvalWorkspace,
  type ScriptStep,
} from "./harness.js";

export interface ConformanceCheck {
  id: string;
  name: string;
  passed: boolean;
  casesChecked: number;
  failures: string[];
}

export interface ConformanceReport {
  passed: boolean;
  checks: ConformanceCheck[];
}

const FILES = {
  "a.txt": "alpha\n",
  "b.txt": "beta\n",
  "large.txt": "line of filler text\n".repeat(2_000),
};
const COMPACTING_LANE = { contextBudgetTokens: 9_000 };
const FUZZ_SEEDS = 60;
const FUZZ_TURNS = 3;

const readA = toolCall("read_file", { path: "a.txt" });
const readB = toolCall("read_file", { path: "b.txt" });
const openBranch = toolCall("branch", { goal: "look around" });
const fold = toolCall("fold", { findings: ["found it"], rejected: ["dead end"] });
const discard = toolCall("discard", { reason: "wrong approach" });

export async function runConformanceScript(session: EvalSession): Promise<void> {
  await session.runTurn("inspect", [{ text: "reading", calls: [readA, readB] }, { text: "read" }]);
  await session.runTurn("explore", [
    { calls: [openBranch] },
    { calls: [readA] },
    { calls: [toolCall("edit_file", { path: "c.txt", oldString: "", newString: "new" })] },
    { calls: [fold] },
    { text: "folded" },
  ]);
  await session.runTurn("try something", [
    { calls: [openBranch] },
    { calls: [readB] },
    { calls: [discard] },
    { calls: [openBranch] },
    { calls: [readA] },
    { text: "forgot to close" },
    { text: "continuing" },
  ]);
  await session.runTurn("read a lot", [
    { calls: [toolCall("read_file", { path: "large.txt" })] },
    { text: "compacted" },
  ]);
  await session.runTurn("wrap up", [{ calls: [readA] }, { text: "done" }]);
}

export async function runInlineScript(session: EvalSession): Promise<void> {
  await session.runTurn("small look", [
    { calls: [openBranch] },
    { calls: [readA] },
    { calls: [fold] },
    { text: "kept inline" },
  ]);
}

export function stripCacheMarkers(payload: string): string {
  return payload.replace(/,"cache_control":\{[^{}]*\}/g, "");
}

export type RequestTransition = "append" | "branch_to_trunk" | "epoch";

export function classifyTransition(
  previous: AdapterRequest,
  next: AdapterRequest,
): RequestTransition | undefined {
  if (previous.nodes.every((node, index) => next.nodes[index]?.nodeId === node.nodeId)) {
    return "append";
  }
  const [previousRoot, nextRoot] = [previous.nodes[0]!, next.nodes[0]!];
  if (nextRoot.epoch === previousRoot.epoch + 1) return "epoch";
  const forkIndex = previous.nodes.findIndex((node) => node.nodeId === previous.forkNodeId);
  const sharesFork = previous.nodes
    .slice(0, forkIndex + 1)
    .every((node, index) => next.nodes[index]?.nodeId === node.nodeId);
  return forkIndex >= 0 && sharesFork && next.forkNodeId !== previous.forkNodeId
    ? "branch_to_trunk"
    : undefined;
}

export function findPrefixViolations(requests: readonly AdapterRequest[]): {
  transitions: Map<RequestTransition, number>;
  failures: string[];
} {
  const transitions = new Map<RequestTransition, number>();
  const failures: string[] = [];
  requests.slice(1).forEach((next, index) => {
    const previous = requests[index]!;
    const label = `${previous.requestId} -> ${next.requestId}`;
    const transition = classifyTransition(previous, next);
    if (!transition) {
      failures.push(`${label}: unexplained divergence`);
      return;
    }
    transitions.set(transition, (transitions.get(transition) ?? 0) + 1);
    const before = stripCacheMarkers(previous.serializedPayload);
    const after = stripCacheMarkers(next.serializedPayload);
    const forkIndex = previous.nodes.findIndex((node) => node.nodeId === previous.forkNodeId);
    const sharedLines =
      transition === "append" ? undefined : transition === "epoch" ? 1 : forkIndex + 2;
    const shared = `${payloadLines(before).slice(0, sharedLines).join("\n")}\n`;
    if (before !== after && !after.startsWith(shared)) {
      failures.push(`${label}: ${transition} request does not repeat the earlier bytes`);
    }
  });
  return { transitions, failures };
}

function recordsOf<K extends SessionRecord["kind"]>(
  records: readonly SessionRecord[],
  kind: K,
): Extract<SessionRecord, { kind: K }>[] {
  return records.filter(
    (record): record is Extract<SessionRecord, { kind: K }> => record.kind === kind,
  );
}

async function runScripted<T>(read: (session: EvalSession) => T, inline = false): Promise<T> {
  return withEvalSession(
    {
      arm: "B1",
      files: FILES,
      lane: inline ? {} : { ...COMPACTING_LANE, foldThresholdTokens: 0 },
    },
    async (session) => {
      await (inline ? runInlineScript(session) : runConformanceScript(session));
      return read(session);
    },
  );
}

async function checkPrefixes(): Promise<ConformanceCheck> {
  const main = await runScripted((session) => findPrefixViolations(session.requests));
  const inline = await runScripted((session) => findPrefixViolations(session.requests), true);
  const failures = [...main.failures, ...inline.failures];
  for (const expected of ["append", "branch_to_trunk", "epoch"] as const) {
    if (!main.transitions.has(expected)) failures.push(`no ${expected} transition was exercised`);
  }
  if (inline.transitions.size !== 1 || !inline.transitions.has("append")) {
    failures.push("an inline close must keep the whole branch prefix");
  }
  const counts = [...main.transitions.values(), ...inline.transitions.values()];
  return finish(
    "prefix_identity",
    "Parent-chain requests repeat earlier bytes",
    counts.reduce((sum, count) => sum + count, 0),
    failures,
  );
}

async function checkPostFold(): Promise<ConformanceCheck> {
  const failures: string[] = [];
  const cases = await runScripted(({ requests, store }) => {
    const opens = recordsOf(store.getRecords(), "branch_open");
    for (const open of opens) {
      const first = requests.findIndex((request) => request.forkNodeId === open.forkNodeId);
      const last = requests.findLastIndex((request) => request.forkNodeId === open.forkNodeId);
      const before = requests[first - 1];
      const after = requests[last + 1];
      if (first < 1 || !before || !after) {
        failures.push(`${open.branchId}: missing a request around the branch`);
        continue;
      }
      const inside = payloadLines(requests[first]!.serializedPayload);
      const forkLine = inside[before.nodes.length + 1]!;
      const expected = `${before.serializedPayload}\n${forkLine}\n`;
      if (!after.serializedPayload.startsWith(expected)) {
        failures.push(`${open.branchId}: trunk differs before the end of the branching turn`);
      }
      const answer = after.nodes[before.nodes.length + 1]?.irView.toolResults?.[0];
      const entry = requests[first]!.nodes[before.nodes.length + 1]?.irView.toolResults?.[0];
      if (answer?.toolUseId !== open.forkToolUseId || answer.content === entry?.content) {
        failures.push(`${open.branchId}: the trunk result does not replace the branch entry`);
      }
    }
    return opens.length;
  });
  return finish(
    "post_fold_trunk",
    "Trunk is unchanged through the branching turn",
    cases,
    failures,
  );
}

type FuzzCase =
  | "tool"
  | "parallel_tools"
  | "branch"
  | "branch_with_sibling"
  | "fold"
  | "fold_with_sibling"
  | "discard"
  | "discard_with_sibling"
  | "invalid_branch"
  | "invalid_fold"
  | "invalid_discard"
  | "unknown_tool"
  | "end_turn"
  | "max_tokens"
  | "refusal"
  | "api_error"
  | "abort";

const FUZZ_REPLIES: Record<Exclude<FuzzCase, "api_error" | "abort">, ScriptStep> = {
  tool: { calls: [readA] },
  parallel_tools: { text: "both", calls: [readA, readB] },
  branch: { calls: [openBranch] },
  branch_with_sibling: { calls: [openBranch, readA] },
  fold: { calls: [fold] },
  fold_with_sibling: { calls: [readA, fold] },
  discard: { calls: [discard] },
  discard_with_sibling: { calls: [discard, readB] },
  invalid_branch: { calls: [toolCall("branch", { goal: " " })] },
  invalid_fold: { calls: [toolCall("fold", { findings: "text" })] },
  invalid_discard: { calls: [toolCall("discard", { reason: "" })] },
  unknown_tool: { calls: [toolCall("missing_tool")] },
  end_turn: { text: "stopping" },
  max_tokens: { calls: [readA], stopReason: "max_tokens" },
  refusal: { text: "no", stopReason: "refusal" },
};
const FUZZ_CASES = [...Object.keys(FUZZ_REPLIES), "api_error", "abort"] as FuzzCase[];
const BRANCH_ONLY_CASES: readonly FuzzCase[] = [
  "branch",
  "fold",
  "fold_with_sibling",
  "discard",
  "discard_with_sibling",
];

async function fuzzSession(seed: number, covered: Set<string>, failures: string[]): Promise<number> {
  const random = createRandom(seed);
  return withEvalSession(
    {
      arm: "B1",
      files: FILES,
      lane: {
        foldThresholdTokens: random() < 0.5 ? 0 : undefined,
        branchBudget: { maxSteps: 6 },
      },
    },
    async (session) => {
      for (let turn = 0; turn < FUZZ_TURNS; turn += 1) {
        const abort = new AbortController();
        const pickReply: ScriptStep = () => {
          const choice = FUZZ_CASES[Math.floor(random() * FUZZ_CASES.length)]!;
          const place = session.lane.activeBranch ? "in_branch" : "on_trunk";
          covered.add(BRANCH_ONLY_CASES.includes(choice) ? `${choice}:${place}` : choice);
          if (choice === "abort") {
            abort.abort();
            throw new Error("aborted");
          }
          if (choice === "api_error") throw Object.assign(new Error("bad"), { status: 400 });
          return FUZZ_REPLIES[choice] as Exclude<ScriptStep, (...args: never[]) => unknown>;
        };
        await session.runTurn("go", Array.from({ length: 400 }, () => pickReply), {
          signal: abort.signal,
          allowUnusedSteps: true,
        });
        const dangling = session.lane.tree.getUnansweredToolCallIds();
        if (dangling.length > 0) failures.push(`seed ${seed}: unanswered calls ${dangling}`);
      }
      for (const request of session.requests) {
        for (const error of findPairingErrors(request.serializedPayload)) {
          failures.push(`seed ${seed} ${request.requestId}: ${error}`);
        }
      }
      return session.requests.length;
    },
  );
}

async function checkPairing(): Promise<ConformanceCheck> {
  const covered = new Set<string>();
  const failures: string[] = [];
  let requests = 0;
  for (let seed = 1; seed <= FUZZ_SEEDS; seed += 1) {
    requests += await fuzzSession(seed, covered, failures);
  }
  for (const choice of FUZZ_CASES) {
    const variants = BRANCH_ONLY_CASES.includes(choice)
      ? [`${choice}:in_branch`, `${choice}:on_trunk`]
      : [choice];
    for (const variant of variants) {
      if (!covered.has(variant)) failures.push(`fuzzer never exercised ${variant}`);
    }
  }
  return finish("tool_pairing", "Every tool call has exactly one result", requests, failures);
}

interface CrashCut {
  label: string;
  keptLines: number;
  tail: string;
}

function listCrashCuts(lines: readonly string[]): CrashCut[] {
  return lines.flatMap((line, index) => [
    { label: `after record ${index + 1}`, keptLines: index + 1, tail: "" },
    ...(index === 0
      ? []
      : [
          { label: `record ${index + 1} without newline`, keptLines: index, tail: line },
          {
            label: `half of record ${index + 1}`,
            keptLines: index,
            tail: line.slice(0, Math.ceil(line.length / 2)),
          },
        ]),
  ]);
}

function isRepairRecord(record: SessionRecord): boolean {
  if (record.kind === "head_move") return record.reason.startsWith("recovery:");
  if (record.kind !== "node_append") return false;
  return (record.irView.toolResults ?? []).every(
    ({ content }) => content === INTERRUPTED_TOOL_MESSAGE || content.startsWith("Entered branch "),
  );
}

async function replayCrash(
  workspace: EvalWorkspace,
  lines: readonly string[],
  cut: CrashCut,
  sessionId: string,
): Promise<string[]> {
  const kept = lines.slice(0, cut.keptLines);
  const keptRecords = kept.map((line) => JSON.parse(line) as SessionRecord);
  const sessionDir = resolveSessionDir(workspace.root, sessionId, stateDir(workspace));
  mkdirSync(sessionDir, { recursive: true });
  const logPath = path.join(sessionDir, "session.jsonl");
  writeFileSync(logPath, `${kept.join("\n")}\n${cut.tail}`);

  const failures: string[] = [];
  const expect = (condition: boolean, problem: string): void => {
    if (!condition) failures.push(`${cut.label}: ${problem}`);
  };
  const session = openEvalSession({ workspace, arm: "B1", sessionId });
  try {
    const { lane, store } = session;
    const loggedLines = readFileSync(logPath, "utf8").split("\n").slice(0, kept.length);
    expect(loggedLines.join("\n") === kept.join("\n"), "recovery rewrote existing records");
    const repairs = store
      .getRecords()
      .slice(kept.length)
      .filter((record) => record.kind !== "lane_create");
    expect(repairs.every(isRepairRecord), "recovery appended an unexpected record");
    expect(cut.tail === "" || store.recoveryNotices.length > 0, "torn record was not reported");

    const lifecycle = keptRecords.findLast(
      (record) => record.kind === "branch_open" || record.kind === "branch_close",
    );
    const openFork = lifecycle?.kind === "branch_open" ? lifecycle.forkNodeId : undefined;
    expect(Boolean(lane.activeBranch) === Boolean(openFork), "open branch state was lost");
    if (openFork) expect(lane.tree.trunkHeadId === openFork, "trunk moved while a branch was open");
    const last = keptRecords.at(-1)!;
    if (last.kind === "branch_close" || last.kind === "epoch_compact") {
      const target = last.kind === "branch_close" ? last.trunkResultNodeId : last.newRootNodeId;
      expect(
        lane.tree.trunkHeadId === target && lane.tree.activeHeadId === target,
        `${last.kind} was not replayed onto both heads`,
      );
    }
    expect(lane.tree.getUnansweredToolCallIds().length === 0, "active head has unanswered calls");

    const events = await session.runTurn("continue", [{ text: "ok" }, { text: "ok" }], {
      allowUnusedSteps: true,
    });
    const end = events.at(-1);
    expect(end?.type === "turn_end" && end.stopReason === "end_turn", "the lane cannot continue");
    expect(session.metrics().validityFailures === 0, "the next request is invalid");
    expect(session.executedTools.length === 0, "a tool was executed again");
  } finally {
    await session.close();
  }
  return failures;
}

async function checkCrashRecovery(): Promise<ConformanceCheck> {
  const workspace = createWorkspace(FILES);
  const failures: string[] = [];
  let cases = 0;
  try {
    for (const inline of [false, true]) {
      const session = openEvalSession({
        workspace,
        arm: "B1",
        sessionId: `original_${inline}`,
        lane: inline ? {} : { ...COMPACTING_LANE, foldThresholdTokens: 0 },
      });
      await (inline ? runInlineScript(session) : runConformanceScript(session));
      await session.close();
      const log = readFileSync(path.join(session.store.sessionDir, "session.jsonl"), "utf8");
      const lines = log.trimEnd().split("\n");
      const kinds = new Set(lines.map((line) => (JSON.parse(line) as SessionRecord).kind));
      if (!inline && !(kinds.has("branch_close") && kinds.has("epoch_compact"))) {
        failures.push("the crash script did not cover branch_close and epoch_compact");
      }
      for (const cut of listCrashCuts(lines)) {
        cases += 1;
        failures.push(...(await replayCrash(workspace, lines, cut, `cut_${cases}`)));
      }
    }
  } finally {
    workspace.dispose();
  }
  return finish(
    "crash_recovery",
    "Every crash point reloads to a valid, continuable lane",
    cases,
    failures,
  );
}

export function hashRequests(requests: readonly AdapterRequest[]): string[] {
  return requests.map((request) =>
    createHash("sha256").update(request.serializedPayload).digest("hex"),
  );
}

async function checkReplay(): Promise<ConformanceCheck> {
  const first = await runScripted((session) => hashRequests(session.requests));
  const second = await runScripted((session) => hashRequests(session.requests));
  const failures = first.flatMap((hash, index) =>
    hash === second[index] ? [] : [`request ${index + 1} differs between runs`],
  );
  if (first.length !== second.length) failures.push("the runs sent different request counts");
  return finish("replay_hashes", "Replaying a script sends identical requests", first.length, failures);
}

function finish(
  id: string,
  name: string,
  casesChecked: number,
  failures: string[],
): ConformanceCheck {
  if (casesChecked === 0) failures.push("no cases were checked");
  return { id, name, passed: failures.length === 0, casesChecked, failures };
}

export async function runConformanceSuite(signal?: AbortSignal): Promise<ConformanceReport> {
  const checks: ConformanceCheck[] = [];
  for (const check of [checkPrefixes, checkPostFold, checkPairing, checkCrashRecovery, checkReplay]) {
    await yieldToEventLoop();
    signal?.throwIfAborted();
    checks.push(await check());
  }
  return { passed: checks.every((check) => check.passed), checks };
}
