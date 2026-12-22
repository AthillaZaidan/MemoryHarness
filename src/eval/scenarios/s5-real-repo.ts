import path from "node:path";
import { readFileSync } from "node:fs";
import {
  EVAL_ARMS,
  RUN_SCRIPT,
  armBranches,
  gate,
  summarizeScenario,
  toolCall,
  toolResults,
  trunkReductionGates,
  withEvalSession,
  type ArmMetrics,
  type EvalArm,
  type GateResult,
  type ReplyPolicy,
  type ScenarioResult,
  type ScriptedReply,
} from "../harness.js";
import { passesHiddenCheck } from "./s2-discard-side-effects.js";

const SOURCE = "src/parse-duration.ts";
const PROTOTYPE = "src/parse-duration.prototype.ts";
const FORMATTER = "src/format-duration.ts";
const CATALOG = "src/schedule-catalog.ts";
const TEST = "tests/duration.check.ts";
const REGRESSION_TEST = "tests/regression.check.ts";
const FAILURE = /FAIL [^\n"\\]+/;

const SOURCE_TEXT = `const UNIT_MS: Record<string, number> = { h: 3_600_000, m: 60_000, s: 1_000 };
const PART = /(\\d+)([hms])/g;

export function parseDuration(text: string): number {
  let total = 0;
  for (const [, amount, unit] of text.matchAll(PART)) {
    total = Number(amount) * UNIT_MS[unit!]!;
  }
  return total;
}
`;
const PROTOTYPE_TEXT = SOURCE_TEXT.replace("total = Number", "total += Number");

const FORMATTER_TEXT = `export function formatDuration(ms: number): string {
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1_000);
  const parts = [hours && \`\${hours}h\`, minutes && \`\${minutes}m\`, seconds && \`\${seconds}s\`];
  return parts.filter(Boolean).join("") || "0s";
}
`;

const CATALOG_TEXT = [
  "export const schedules = [",
  ...Array.from(
    { length: 900 },
    (_, index) =>
      `  { id: "job-${index}", every: "${(index % 23) + 1}h", owner: "team-${index % 12}" },`,
  ),
  "];",
  "",
].join("\n");

const TEST_TEXT = `const target = process.argv[2] ?? "parse-duration.ts";
const { parseDuration } = await import("../src/" + target);
const { formatDuration } = await import("../src/format-duration.ts");
const { schedules } = await import("../src/schedule-catalog.ts");

let failures = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  if (actual === expected) {
    console.log("ok " + label + " returned " + actual + " as the schedule catalog requires");
  } else {
    failures += 1;
    console.log("FAIL " + label + " expected " + expected + " received " + actual);
  }
};
schedules.forEach((job, index) => {
  check(job.id + " interval", parseDuration(job.every), Number.parseInt(job.every) * 3_600_000);
  check(job.id + " label", formatDuration(Number.parseInt(job.every) * 3_600_000), job.every);
  if (index === 611) check("compound duration 1h30m", parseDuration("1h30m"), 5_400_000);
});
console.log(failures === 0 ? "ALL PASSED" : failures + " failed");
process.exit(failures === 0 ? 0 : 1);
`;

const REGRESSION_TEXT = `const { parseDuration } = await import("../src/parse-duration.ts");
const ok = parseDuration("1h30m") === 5_400_000 && parseDuration("2h5m10s") === 7_510_000;
console.log(ok ? "REGRESSION PASSED" : "FAIL regression");
process.exit(ok ? 0 : 1);
`;

const FILES = {
  "package.json": '{ "name": "duration-fixture", "type": "module", "private": true }\n',
  [SOURCE]: SOURCE_TEXT,
  [FORMATTER]: FORMATTER_TEXT,
  [CATALOG]: CATALOG_TEXT,
  [TEST]: TEST_TEXT,
};

const HIDDEN_CHECK = [
  `const { parseDuration } = await import(process.argv[1] + "/${SOURCE}");`,
  'const cases = { "": 0, "45s": 45000, "2h5m10s": 7510000, "1h1h": 7200000, "0m": 0 };',
  "const ok = Object.entries(cases).every(([text, ms]) => parseDuration(text) === ms);",
  "process.exit(ok ? 0 : 1);",
].join("\n");

const read = (file: string) => toolCall("read_file", { path: file });
const edit = (file: string, oldString: string, newString: string) =>
  toolCall("edit_file", { path: file, oldString, newString });
const shell = (command: string) => toolCall("run_shell", { command });
const runTests = (target = "") => shell(`${RUN_SCRIPT} ${TEST} ${target}`.trim());

export type S5Result = ScenarioResult;

type Step = (view: Parameters<ReplyPolicy>[0]) => ScriptedReply;

function requireFailure(content: string): string {
  const failure = FAILURE.exec(content)?.[0];
  if (!failure) throw new Error("The failing check is not visible in the test output");
  return failure;
}

function repairSource(current: string): ReturnType<typeof toolCall>[] {
  return [
    ...(current.includes("^(\\d+)") ? [edit(SOURCE, "/^(\\d+)([hms])$/g", "/(\\d+)([hms])/g")] : []),
    edit(SOURCE, "total = Number", "total += Number"),
  ];
}

async function runArm(arm: EvalArm): Promise<{ metrics: ArmMetrics; gates: GateResult[] }> {
  const branching = armBranches(arm);
  const inBranch = (goal: string, steps: (ScriptedReply | Step)[], close: Step, reply: string) => [
    ...(branching ? [{ calls: [toolCall("branch", { goal })] }] : []),
    ...steps,
    ...(branching ? [close] : []),
    { text: reply },
  ];

  return withEvalSession(
    {
      arm,
      files: FILES,
      git: true,
      lane: { contextBudgetTokens: 1_000_000, branchBudget: { maxTokens: 1_000_000 } },
    },
    async (session, workspace) => {
      let failure = "";
      await session.runTurn(
        "Find out why the duration checks fail.",
        inBranch(
          "Find the cause of the failing check.",
          [
            { calls: [runTests()] },
            ({ results }) => {
              failure = requireFailure(results[0]!.content);
              return { calls: [read(SOURCE), read(FORMATTER)] };
            },
            { calls: [read(CATALOG)] },
          ],
          () => ({
            calls: [
              toolCall("fold", {
                findings: [failure, `${SOURCE} keeps only the last unit of a compound duration.`],
                evidence: [SOURCE],
              }),
            ],
          }),
          "The parser drops all but the last unit.",
        ),
      );

      const reason = "Anchoring the pattern makes every compound duration parse as zero.";
      await session.runTurn(
        "Try two approaches and pick one. Start with a stricter pattern.",
        inBranch(
          "Try an anchored pattern.",
          [
            { calls: [edit(SOURCE, "/(\\d+)([hms])/g", "/^(\\d+)([hms])$/g")] },
            { calls: [runTests()] },
          ],
          ({ results }) => {
            requireFailure(results[0]!.content);
            return { calls: [toolCall("discard", { reason })] };
          },
          reason,
        ),
      );
      await session.runTurn(
        "Now try summing the units.",
        inBranch(
          "Prototype summing the units.",
          [
            { calls: [edit(PROTOTYPE, "", PROTOTYPE_TEXT)] },
            { calls: [runTests("parse-duration.prototype.ts")] },
          ],
          ({ results }) => {
            if (results[0]!.exitCode !== 0) throw new Error("Prototype failed");
            return {
              calls: [
                toolCall("fold", {
                  findings: ["Summing every unit passes all checks."],
                  rejected: [reason],
                  evidence: [PROTOTYPE],
                }),
              ],
            };
          },
          "Summing the units works.",
        ),
      );

      const implementation = await session.runTurn("Implement the approach that worked.", [
        { calls: [read(SOURCE)] },
        ({ results }) => ({ calls: repairSource(results[0]!.content) }),
        { calls: [edit(REGRESSION_TEST, "", REGRESSION_TEXT), shell(`rm ${PROTOTYPE}`)] },
        { calls: [shell(`${RUN_SCRIPT} ${REGRESSION_TEST}`)] },
        { calls: [runTests()] },
        { text: "The fix is in place and all checks pass." },
      ]);

      const finalResults = toolResults(implementation);
      const implementationErrors = finalResults.filter((result) => result.isError).length;
      const checksPass = finalResults.at(-1)!.exitCode === 0;
      const sourceRestored = readFileSync(path.join(workspace.root, SOURCE), "utf8") === PROTOTYPE_TEXT;
      const taskPassed =
        checksPass && sourceRestored && passesHiddenCheck(workspace.root, HIDDEN_CHECK);
      const exits = session.store
        .getRecords()
        .flatMap((record) => (record.kind === "branch_close" ? [record.exit] : []));

      return {
        metrics: { ...session.metrics(), taskPassed },
        gates: [
          gate(`${arm} passes the hidden check`, taskPassed, String(taskPassed)),
          gate(
            `${arm} implements the fix without tool errors`,
            implementationErrors === 0,
            implementationErrors,
          ),
          ...(branching
            ? [
                gate(
                  `${arm} closes each exploration as planned`,
                  exits.length === 3 && exits[1] === "discard" && !exits.includes("auto_folded"),
                  exits.join(", "),
                ),
              ]
            : []),
        ],
      };
    },
  );
}

export async function runScenarioS5(arms: readonly EvalArm[] = EVAL_ARMS): Promise<S5Result> {
  const runs = [];
  for (const arm of arms) runs.push(await runArm(arm));
  const metrics = runs.map((run) => run.metrics);
  return summarizeScenario("S5", "Three dependent tasks in a TypeScript repository", metrics, [
    ...trunkReductionGates(metrics),
    ...runs.flatMap((run) => run.gates),
  ]);
}
