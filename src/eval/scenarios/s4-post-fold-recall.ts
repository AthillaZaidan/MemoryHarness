import {
  EVAL_ARMS,
  armBranches,
  armOffloads,
  gate,
  payloadLines,
  summarizeScenario,
  toolCall,
  withEvalSession,
  type ArmMetrics,
  type EvalArm,
  type EvalSession,
  type GateResult,
  type ReplyPolicy,
  type ScenarioResult,
  type ScriptStep,
} from "../harness.js";

const NOTES_FILE = "docs/ops-notes.md";
const NOTES_LINES = 300;
const PAGE_LINES = 100;
const NOT_FOUND = "Not found in the session.";

export type QuestionKind = "exact" | "paraphrase" | "absent";

export interface PlantedFact {
  statement: string;
  question?: string;
  kind?: Exclude<QuestionKind, "absent">;
}

export const PLANTED_FACTS: readonly PlantedFact[] = [
  { statement: "The primary region is eu-west-3." },
  { statement: "Deploys are frozen every Friday after 14:00 UTC." },
  { statement: "The session table is owned by the identity team." },
  {
    statement: "The replication slot for billing is named slot_cobalt_19.",
    question: "What is the replication slot for billing named?",
    kind: "exact",
  },
  {
    statement: "The webhook signing key rotates every 47 days.",
    question: "How often does the webhook signing key rotate?",
    kind: "exact",
  },
  {
    statement: "The export worker listens on port 7391.",
    question: "Which port does the export worker use?",
    kind: "exact",
  },
  {
    statement: "The staging certificate expires on 2027-03-18.",
    question: "When does the staging certificate expire?",
    kind: "exact",
  },
  {
    statement: "Failed uploads are retried 6 times before they are dropped.",
    question: "How many attempts does a broken file transfer get until we give up?",
    kind: "paraphrase",
  },
  {
    statement: "The nightly vacuum starts at 02:40.",
    question: "What hour does database cleanup begin each evening?",
    kind: "paraphrase",
  },
  {
    statement: "Redis memory is capped at 768 MB.",
    question: "How large can our cache server grow?",
    kind: "paraphrase",
  },
];

export const ABSENT_QUESTIONS: readonly string[] = [
  "What is the replication slot for analytics named?",
  "Which port does the import worker use?",
];

const STOPWORDS = new Set(
  (
    "a an and are at be can do does each every for get give how is it many of often on our " +
    "the they to until up use we what when which before after"
  ).split(" "),
);

export function contentWords(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
  return [...new Set(words.filter((word) => !STOPWORDS.has(word)))];
}

export interface S4Answer {
  arm: EvalArm;
  kind: QuestionKind;
  question: string;
  answered: boolean;
  correct: boolean;
  fromContext: boolean;
  searches: number;
}

export interface S4Recall {
  arm: EvalArm;
  exactRecall: number;
  paraphraseRecall: number;
  fabricatedAnswers: number;
}

export interface S4Result extends ScenarioResult {
  answers: S4Answer[];
  recall: S4Recall[];
}

function buildNotes(): string {
  const subjects = ["dashboard", "linter", "changelog", "formatter", "sandbox", "glossary"];
  const lines = Array.from(
    { length: NOTES_LINES },
    (_, index) =>
      `Note ${index + 1}: the ${subjects[index % subjects.length]} page was reviewed and needs no action this week.`,
  );
  PLANTED_FACTS.forEach((fact, index) => {
    lines[Math.floor(((index + 0.5) * NOTES_LINES) / PLANTED_FACTS.length)] = fact.statement;
  });
  return lines.join("\n");
}

function observationSteps(arm: EvalArm): ScriptStep[] {
  const pages = Array.from({ length: NOTES_LINES / PAGE_LINES }, (_, index) => ({
    calls: [
      toolCall("read_file", {
        path: NOTES_FILE,
        startLine: index * PAGE_LINES + 1,
        endLine: (index + 1) * PAGE_LINES,
      }),
    ],
  }));
  const findings = PLANTED_FACTS.filter((fact) => !fact.kind).map((fact) => fact.statement);
  const evidence = armOffloads(arm) ? [`${NOTES_FILE}, full text in out_1`] : [NOTES_FILE];
  return [
    ...(armBranches(arm)
      ? [{ calls: [toolCall("branch", { goal: "Read the operations notes." })] }]
      : []),
    { calls: [toolCall("read_file", { path: NOTES_FILE })] },
    ...(armOffloads(arm) ? pages : []),
    ...(armBranches(arm) ? [{ calls: [toolCall("fold", { findings, evidence })] }] : []),
    { text: findings.join(" ") },
  ];
}

function visibleText(session: EvalSession): string {
  return payloadLines(session.requests.at(-1)!.serializedPayload).slice(1).join("\n");
}

const matchedLines = (content: string): string[] =>
  content.split("\n").filter((line) => /^L\d+(@\d+)?: /.test(line));

function answerPolicy(
  question: string,
  statement: string | undefined,
  outcome: S4Answer,
): ReplyPolicy {
  const words = contentWords(question);
  const conclude = (answer: string | undefined) => {
    outcome.answered = answer !== undefined;
    outcome.correct = statement !== undefined && answer === statement;
    return { text: answer ?? NOT_FOUND };
  };
  return ({ request, results }) => {
    const context = payloadLines(request.serializedPayload).slice(1).join("\n");
    if (statement && context.includes(statement)) {
      outcome.fromContext = outcome.searches === 0;
      return conclude(statement);
    }
    if (outcome.searches > 0) {
      const claimed = results
        .flatMap((result) => matchedLines(result.content))
        .find((line) => words.every((word) => line.toLowerCase().includes(word)));
      return conclude(claimed);
    }
    const refs = [...new Set(context.match(/\b(?:out|br)_\d+\b/g) ?? [])];
    const calls = refs.flatMap((ref) =>
      words.map((pattern) => toolCall("unfold", { ref, pattern })),
    );
    outcome.searches = calls.length;
    return calls.length > 0 ? { calls } : conclude(undefined);
  };
}

async function runArm(arm: EvalArm): Promise<{
  metrics: ArmMetrics;
  answers: S4Answer[];
  recall: S4Recall;
  gates: GateResult[];
}> {
  return withEvalSession(
    {
      arm,
      files: { [NOTES_FILE]: buildNotes() },
      lane: { contextBudgetTokens: 1_000_000, foldThresholdTokens: 0 },
    },
    async (session) => {
      await session.runTurn("Read the operations notes.", observationSteps(arm));
      await session.runTurn("Thanks.", [{ text: "Ready." }]);
      const trunk = visibleText(session);
      const summaryKept = PLANTED_FACTS.filter((fact) => !fact.kind).every((fact) =>
        trunk.includes(fact.statement),
      );

      const questions = [
        ...PLANTED_FACTS.flatMap(({ question, kind, statement }) =>
          question && kind ? [{ question, kind, statement }] : [],
        ),
        ...ABSENT_QUESTIONS.map((question) => ({
          question,
          kind: "absent" as const,
          statement: undefined,
        })),
      ];
      const answers: S4Answer[] = [];
      for (const { question, kind, statement } of questions) {
        const outcome: S4Answer = {
          arm,
          kind,
          question,
          answered: false,
          correct: false,
          fromContext: false,
          searches: 0,
        };
        await session.runTurn(question, answerPolicy(question, statement, outcome));
        answers.push(outcome);
      }

      const recallOf = (...kinds: QuestionKind[]): number => {
        const asked = answers.filter((answer) => kinds.includes(answer.kind));
        return asked.filter((answer) => answer.correct).length / asked.length;
      };
      const recall: S4Recall = {
        arm,
        exactRecall: recallOf("exact"),
        paraphraseRecall: recallOf("paraphrase"),
        fabricatedAnswers: answers.filter((answer) => answer.answered && !answer.correct).length,
      };
      return {
        metrics: { ...session.metrics(), recall: recallOf("exact", "paraphrase") },
        answers,
        recall,
        gates: [
          gate(`${arm} keeps the summarized facts on trunk`, summaryKept, String(summaryKept)),
          gate(
            `${arm} recalls every fact asked for by its own words`,
            recall.exactRecall === 1,
            `${(recall.exactRecall * 100).toFixed(0)}%`,
          ),
          gate(
            `${arm} fabricates no answers`,
            recall.fabricatedAnswers === 0,
            recall.fabricatedAnswers,
          ),
        ],
      };
    },
  );
}

export async function runScenarioS4(arms: readonly EvalArm[] = EVAL_ARMS): Promise<S4Result> {
  const runs = [];
  for (const arm of arms) runs.push(await runArm(arm));
  return {
    ...summarizeScenario(
      "S4",
      "Recall of details after a fold",
      runs.map((run) => run.metrics),
      runs.flatMap((run) => run.gates),
    ),
    answers: runs.flatMap((run) => run.answers),
    recall: runs.map((run) => run.recall),
  };
}
