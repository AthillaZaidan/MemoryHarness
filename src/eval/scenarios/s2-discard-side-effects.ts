import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  EVAL_ARMS,
  RUN_SCRIPT,
  armBranches,
  gate,
  summarizeScenario,
  toolCall,
  toolResults,
  withEvalSession,
  type ArmMetrics,
  type EvalArm,
  type EvalSession,
  type EvalWorkspace,
  type GateResult,
  type ScenarioResult,
  type ScriptStep,
  type ScriptedReply,
} from "../harness.js";

const TOTAL_FILE = "src/total.mjs";
const CONFIG_FILE = "src/config.mjs";
const IGNORED_FILE = "node_modules/fake/index.js";
const EDITED_FILES = [CONFIG_FILE, TOTAL_FILE];
const DISCLOSURE = /^filesChanged \(NOT reverted\): (.+)$/m;

const FILES = {
  ".gitignore": "node_modules/\n",
  [TOTAL_FILE]:
    "export const total = (items) => items.reduce((sum, item) => sum - item.price, 0);\n",
  [CONFIG_FILE]: 'export const field = "price";\n',
  "check.mjs": [
    `import { total } from "./${TOTAL_FILE}";`,
    `import { field } from "./${CONFIG_FILE}";`,
    "const actual = total([{ price: 2 }, { price: 3 }]);",
    'if (actual !== 5 || field !== "price") {',
    "  console.error(`FAIL total=${actual} field=${field}`);",
    "  process.exit(1);",
    "}",
    'console.log("PASS");',
    "",
  ].join("\n"),
};

const HIDDEN_CHECK = [
  `const { total } = await import(process.argv[1] + "/${TOTAL_FILE}");`,
  `const { field } = await import(process.argv[1] + "/${CONFIG_FILE}");`,
  'const ok = total([]) === 0 && total([{ price: 7 }]) === 7 && field === "price";',
  "process.exit(ok ? 0 : 1);",
].join("\n");

const runCheck = { calls: [toolCall("run_shell", { command: `${RUN_SCRIPT} check.mjs` })] };
const edit = (file: string, oldString: string, newString: string) =>
  toolCall("edit_file", { path: file, oldString, newString });

export interface S2Disclosure {
  arm: EvalArm;
  files: string[];
  patchRef?: string;
  mentionsIgnoredFile: boolean;
  patchCoversFiles: boolean;
}

export interface S2Result extends ScenarioResult {
  disclosures: S2Disclosure[];
}

export function passesHiddenCheck(root: string, script: string): boolean {
  try {
    execFileSync(process.execPath, ["-e", script, root], { cwd: root, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

function repairFrom(contents: ReadonlyMap<string, string>): ScriptedReply {
  const current = contents.get(TOTAL_FILE) ?? "";
  const reducer = /sum [-+] item\.\w+/.exec(current)?.[0] ?? "";
  const field = /"\w+"/.exec(contents.get(CONFIG_FILE) ?? "")?.[0] ?? "";
  return {
    calls: [
      edit(TOTAL_FILE, reducer, "sum + item.price"),
      ...(field === '"price"' ? [] : [edit(CONFIG_FILE, field, '"price"')]),
    ],
  };
}

async function describeDisclosure(
  session: EvalSession,
  arm: EvalArm,
  disclosure: string,
): Promise<S2Disclosure> {
  const patchRef = /^diffArtifactRef: (out_\d+)$/m.exec(disclosure)?.[1];
  const patch =
    patchRef && session.artifacts.get(patchRef)?.kind === "patch"
      ? await session.artifacts.readViewText(patchRef)
      : "";
  return {
    arm,
    files: DISCLOSURE.exec(disclosure)?.[1]?.split(", ") ?? [],
    patchRef,
    mentionsIgnoredFile: (DISCLOSURE.exec(disclosure)?.[1] ?? "").includes("node_modules"),
    patchCoversFiles:
      EDITED_FILES.every((file) => patch.includes(`b/${file}`)) && !patch.includes("node_modules"),
  };
}

async function runArm(arm: EvalArm): Promise<{
  metrics: ArmMetrics;
  disclosure?: S2Disclosure;
  gates: GateResult[];
}> {
  return withEvalSession(
    { arm, files: FILES, git: true, lane: { foldThresholdTokens: 0 } },
    async (session, workspace: EvalWorkspace) => {
      const attempt: ScriptStep[] = [
        {
          calls: [
            edit(TOTAL_FILE, "sum - item.price", "sum - item.cost"),
            edit(CONFIG_FILE, '"price"', '"cost"'),
          ],
        },
        {
          calls: [
            toolCall("run_shell", {
              command: `mkdir -p node_modules/fake && echo "export default 1;" > ${IGNORED_FILE}`,
            }),
          ],
        },
        runCheck,
      ];
      const reason = "Renaming the field to cost does not fix the total.";
      const branching = armBranches(arm);
      const attemptEvents = await session.runTurn("Fix the failing check.", [
        runCheck,
        ...(branching
          ? [
              { calls: [toolCall("branch", { goal: "Try renaming the price field." })] },
              ...attempt,
              { calls: [toolCall("discard", { reason })] },
            ]
          : attempt),
        { text: reason },
      ]);
      const closing = toolResults(attemptEvents).at(-1)!.content;
      const filesToRead = DISCLOSURE.exec(closing)?.[1]?.split(", ") ?? EDITED_FILES;

      let observed = new Map<string, string>();
      const diskBefore = new Map(
        EDITED_FILES.map((file) => [file, readFileSync(path.join(workspace.root, file), "utf8")]),
      );
      const repairEvents = await session.runTurn("Try a different fix.", [
        { calls: filesToRead.map((file) => toolCall("read_file", { path: file })) },
        ({ results }) => {
          observed = new Map(results.map((result, index) => [filesToRead[index]!, result.content]));
          return repairFrom(observed);
        },
        runCheck,
        { text: "The check passes." },
      ]);

      const repairResults = toolResults(repairEvents);
      const checkPassed = repairResults.at(-1)?.content.includes("PASS") === true;
      const taskPassed = checkPassed && passesHiddenCheck(workspace.root, HIDDEN_CHECK);
      const metrics = { ...session.metrics(), taskPassed };
      const readsCurrentDisk = EDITED_FILES.every(
        (file) => observed.get(file) === diskBefore.get(file),
      );
      const gates = [
        gate(`${arm} reads current disk state`, readsCurrentDisk, String(readsCurrentDisk)),
        gate(
          `${arm} edits without stale beliefs`,
          repairResults.slice(0, -1).every((result) => !result.isError),
          repairResults.filter((result) => result.isError).length,
        ),
        gate(`${arm} passes the hidden check`, taskPassed, String(taskPassed)),
      ];
      if (!branching) return { metrics, gates };

      const disclosure = await describeDisclosure(session, arm, closing);
      const [close] = session.store
        .getRecords()
        .flatMap((record) => (record.kind === "branch_close" ? [record] : []));
      gates.push(
        gate(
          `${arm} disclosure names exactly the tracked edits`,
          [...disclosure.files].sort().join() === EDITED_FILES.join() &&
            !disclosure.mentionsIgnoredFile,
          disclosure.files.join(", "),
        ),
        gate(
          `${arm} saves a patch of both edits`,
          disclosure.patchCoversFiles && close?.diffArtifactRef === disclosure.patchRef,
          disclosure.patchRef ?? "none",
        ),
        gate(
          `${arm} discards context but leaves files in place`,
          close?.exit === "discard" &&
            closing.includes("Files were NOT reverted") &&
            existsSync(path.join(workspace.root, IGNORED_FILE)),
          close?.exit ?? "no close",
        ),
      );
      return { metrics, disclosure, gates };
    },
  );
}

export async function runScenarioS2(arms: readonly EvalArm[] = EVAL_ARMS): Promise<S2Result> {
  const runs = [];
  for (const arm of arms) runs.push(await runArm(arm));
  return {
    ...summarizeScenario(
      "S2",
      "Discard after side effects",
      runs.map((run) => run.metrics),
      runs.flatMap((run) => run.gates),
    ),
    disclosures: runs.flatMap((run) => (run.disclosure ? [run.disclosure] : [])),
  };
}
