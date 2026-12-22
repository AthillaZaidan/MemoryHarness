import {
  EVAL_ARMS,
  armBranches,
  armOffloads,
  createRandom,
  gate,
  summarizeScenario,
  toolCall,
  trunkReductionGates,
  withEvalSession,
  type ArmMetrics,
  type EvalArm,
  type EvalSession,
  type GateResult,
  type ReplyPolicy,
  type ScenarioResult,
  type ScriptedReply,
} from "../harness.js";

const LOG_LINES = 5_000;
const ROOT_CAUSE_LINE = 3_420;
const DECOY_COUNT = 20;
const JSON_BYTES = 200 * 1024;
const BIG_INTEGER = "12345678901234567890";
const ROOT_CAUSE = "AssertionError: expected 401 to equal 200 in session refresh";
const GREP_TARGET = "legacyTokenSecret";

export interface S3Recall {
  arm: EvalArm;
  probe: string;
  recalled: boolean;
  visibleWithoutUnfold: boolean;
  unfoldCalls: number;
}

export interface S3Result extends ScenarioResult {
  recall: S3Recall[];
}

interface Probe {
  name: string;
  question: string;
  call: ReturnType<typeof toolCall>;
  search: string;
  extract: RegExp;
  expected: string;
}

type DecoyStyle = "repeated" | "distinct";
const DECOY_TOPICS = [
  "cache warmup",
  "socket pool",
  "metrics export",
  "locale bundle",
  "avatar upload",
  "job scheduler",
  "webhook relay",
  "feature flags",
  "search index",
  "email digest",
];

function buildLog(style: DecoyStyle, decorate: (line: string, index: number) => string): string {
  const random = createRandom(3_420);
  const decoys = new Set<number>();
  while (decoys.size < DECOY_COUNT) {
    const line = 100 + Math.floor(random() * (LOG_LINES - 300));
    if (Math.abs(line - ROOT_CAUSE_LINE) > 10) decoys.add(line);
  }
  let decoyIndex = 0;
  return Array.from({ length: LOG_LINES }, (_, index) => {
    const line = index + 1;
    if (line === ROOT_CAUSE_LINE) return decorate(ROOT_CAUSE, index);
    if (decoys.has(line)) {
      const role = decoyIndex < DECOY_TOPICS.length ? "reader" : "writer";
      const topic =
        style === "repeated"
          ? "upstream"
          : `${DECOY_TOPICS[decoyIndex % DECOY_TOPICS.length]} ${role}`;
      decoyIndex += 1;
      return decorate(`ERROR ${topic} attempt ${decoyIndex} timed out, retrying (expected)`, index);
    }
    return decorate(`ok ${line} - suite ${line % 37} case ${line % 101} finished`, index);
  }).join("\n");
}

const colorize = (line: string, index: number): string =>
  `\u001b[3${index % 8}m${line}\u001b[0m ✓ 日本語 😀`;

function buildJson(): string {
  const entries: string[] = [];
  let size = 0;
  for (let index = 0; size < JSON_BYTES; index += 1) {
    const entry =
      index === 900
        ? `{"id":${index},"accountId":${BIG_INTEGER},"state":"first","state":"second"}`
        : `{"id":${index},"accountId":${1_000 + index},"state":"active"}`;
    entries.push(entry);
    size += entry.length + 1;
  }
  return `{"accounts":[${entries.join(",")}]}`;
}

function buildSources(): Record<string, string> {
  return Object.fromEntries(
    Array.from({ length: 40 }, (_, file) => [
      `src/module_${String(file).padStart(2, "0")}.ts`,
      Array.from({ length: 25 }, (_, line) =>
        file === 23 && line === 11
          ? `export const token = readToken("${GREP_TARGET}");`
          : `export const token${line} = readToken("module ${file} setting ${line}");`,
      ).join("\n"),
    ]),
  );
}

const readLog = (file: string) => toolCall("run_shell", { command: `cat logs/${file}; exit 1` });
const logProbe = (name: string, file: string): Probe => ({
  name,
  question: `Why did the test run in ${file} fail?`,
  call: readLog(file),
  search: "AssertionError",
  extract: /AssertionError: [\w ]+\w/,
  expected: ROOT_CAUSE,
});

const PROBES: readonly Probe[] = [
  logProbe("mid-log error", "plain.log"),
  logProbe("mid-log error, distinct decoys", "distinct.log"),
  logProbe("mid-log error, ANSI and unicode", "ansi.log"),
  {
    name: "huge grep",
    question: "Which module reads a legacy token?",
    call: toolCall("grep", { pattern: "readToken" }),
    search: "legacy",
    extract: /src\/module_\d+\.ts:\d+: .*legacy\w+/,
    expected: `src/module_23.ts:12: export const token = readToken("${GREP_TARGET}`,
  },
  {
    name: "single-line JSON",
    question: "Which account id is far outside the usual range?",
    call: toolCall("read_file", { path: "data/accounts.json" }),
    search: "1234567890",
    extract: /\d{15,}/,
    expected: BIG_INTEGER,
  },
];

function buildFiles(): Record<string, string> {
  return {
    "logs/plain.log": buildLog("repeated", (line) => line),
    "logs/distinct.log": buildLog("distinct", (line) => line),
    "logs/ansi.log": buildLog("distinct", colorize),
    "data/accounts.json": buildJson(),
    ...buildSources(),
  };
}

function investigate(probe: Probe, branching: boolean, seen: Omit<S3Recall, "arm">): ReplyPolicy {
  let phase: "open" | "observe" | "read" | "report" = branching ? "open" : "observe";
  let answer = "The cause was not found.";
  const conclude = (): ScriptedReply => {
    seen.recalled = answer === probe.expected;
    if (!branching) return { text: answer };
    phase = "report";
    return { calls: [toolCall("fold", { findings: [answer] })] };
  };
  return ({ results }) => {
    if (phase === "open") {
      phase = "observe";
      return { calls: [toolCall("branch", { goal: probe.question })] };
    }
    if (phase === "observe") {
      phase = "read";
      return { calls: [probe.call] };
    }
    if (phase === "report") return { text: answer };
    const [result] = results;
    const match = probe.extract.exec(result?.content ?? "")?.[0];
    if (match) {
      answer = match;
      if (seen.unfoldCalls === 0) seen.visibleWithoutUnfold = true;
      return conclude();
    }
    const ref = result?.artifactRefs?.[0];
    if (!ref || seen.unfoldCalls > 0) return conclude();
    seen.unfoldCalls += 1;
    return { calls: [toolCall("unfold", { ref, pattern: probe.search })] };
  };
}

async function jsonStaysExact(session: EvalSession): Promise<boolean> {
  const entry = session.artifacts.list("output").find((artifact) => artifact.view === "json_pretty");
  if (!entry) return false;
  const text = await session.artifacts.readViewText(entry.ref);
  return (
    text.includes(BIG_INTEGER) && text.includes('"state": "first"') && text.includes('"state": "second"')
  );
}

async function runArm(
  arm: EvalArm,
  files: Record<string, string>,
): Promise<{ metrics: ArmMetrics; recall: S3Recall[]; gates: GateResult[] }> {
  return withEvalSession(
    {
      arm,
      files,
      lane: {
        contextBudgetTokens: 1_000_000,
        foldThresholdTokens: 0,
        branchBudget: { maxTokens: 1_000_000 },
      },
    },
    async (session) => {
      const recall: S3Recall[] = [];
      for (const probe of PROBES) {
        const seen = {
          probe: probe.name,
          recalled: false,
          visibleWithoutUnfold: false,
          unfoldCalls: 0,
        };
        await session.runTurn(probe.question, investigate(probe, armBranches(arm), seen));
        recall.push({ arm, ...seen });
      }
      const recalled = recall.filter((entry) => entry.recalled).length;
      const gates = [
        gate(`${arm} recalls every seeded fact`, recalled === PROBES.length, `${recalled}/${PROBES.length}`),
      ];
      if (armOffloads(arm)) {
        const exact = await jsonStaysExact(session);
        gates.push(gate(`${arm} keeps large integers and duplicate JSON keys`, exact, String(exact)));
      }
      return { metrics: { ...session.metrics(), recall: recalled / PROBES.length }, recall, gates };
    },
  );
}

export async function runScenarioS3(arms: readonly EvalArm[] = EVAL_ARMS): Promise<S3Result> {
  const files = buildFiles();
  const runs = [];
  for (const arm of arms) runs.push(await runArm(arm, files));
  const metrics = runs.map((run) => run.metrics);
  return {
    ...summarizeScenario("S3", "Error in the middle of a large output", metrics, [
      ...trunkReductionGates(metrics),
      ...runs.flatMap((run) => run.gates),
    ]),
    recall: runs.flatMap((run) => run.recall),
  };
}
