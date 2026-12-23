import type { UserQuestion } from "../runtime/question.js";
import type { InputController } from "./input.js";
import type { MenuItem } from "./menu.js";
import { style, type TermCaps } from "./ui/caps.js";
import type { TrunkFrame } from "./ui/trunk.js";
import { escapeControls } from "./ui/width.js";

export interface QuestionPromptOptions {
  ask: InputController["ask"];
  pick?: (
    title: string,
    items: readonly MenuItem<string>[],
    signal?: AbortSignal,
  ) => Promise<string | undefined>;
  write: (text: string) => void;
  caps: TermCaps;
  signal?: AbortSignal;
  frame?: () => TrunkFrame | undefined;
}

const OWN_ANSWER = "Something else";

const oneLine = (text: string): string => escapeControls(text).replaceAll("\n", " ");

export function parseQuestionAnswer(
  answer: string,
  { options, allowsMultiple }: UserQuestion,
): readonly string[] | undefined {
  const text = answer.trim();
  if (!text) return [];
  const isNumeric = allowsMultiple ? /^\d+(?:[\s,]+\d+)*$/.test(text) : /^\d+$/.test(text);
  if (!isNumeric || options.length === 0) return [text];
  const labels = text.split(/[\s,]+/).map((item) => options[Number(item) - 1]?.label);
  if (labels.some((label) => label === undefined)) return undefined;
  return [...new Set(labels as string[])];
}

export function renderQuestion(
  { question, options, allowsMultiple }: UserQuestion,
  caps: TermCaps,
): string {
  const mark = caps.unicode ? "◆" : "?";
  return [
    `${style(caps, "accent", mark)} ${style(caps, "bold", escapeControls(question))}`,
    ...options.map(({ label, description }, index) => {
      const detail = description ? style(caps, "muted", `  ${oneLine(description)}`) : "";
      return `  ${style(caps, "accent", String(index + 1))}. ${oneLine(label)}${detail}`;
    }),
    ...(allowsMultiple && options.length > 0
      ? [style(caps, "muted", "  Pick several with commas, for example 1,3.")]
      : []),
  ].join("\n");
}

async function pickAnswer(
  { question, options }: UserQuestion,
  { ask, pick, write, caps, signal, frame }: QuestionPromptOptions,
): Promise<string[] | undefined> {
  const { spacer = "", fork = "", rail = "" } = frame?.() ?? {};
  write(spacer);
  const chosen = await pick!(
    oneLine(question),
    [
      ...options.map(({ label, description }) => ({ value: label, label, detail: description })),
      { value: OWN_ANSWER, label: OWN_ANSWER, detail: "type your own answer" },
    ],
    signal,
  );
  if (signal?.aborted) return undefined;
  const isOwn = chosen === OWN_ANSWER && !options.some(({ label }) => label === OWN_ANSWER);
  const mark = `${fork}${style(caps, "bough", "◆")} ${style(caps, "bold", oneLine(question))}`;
  if (!isOwn) {
    write(`${mark}  ${chosen ? oneLine(chosen) : style(caps, "muted", "skipped")}\n`);
    return chosen ? [chosen] : [];
  }
  write(`${mark}\n`);
  const line = await ask(`${rail || "  "}your answer: `, signal);
  return line === undefined ? undefined : line.trim() ? [line.trim()] : [];
}

export async function promptQuestions(
  questions: readonly UserQuestion[],
  prompt: QuestionPromptOptions,
): Promise<string[][]> {
  const { ask, pick, write, caps, signal, frame } = prompt;
  const answers: string[][] = [];
  for (const question of questions) {
    if (pick && question.options.length > 0 && !question.allowsMultiple) {
      const answer = await pickAnswer(question, prompt);
      if (!answer) return answers;
      answers.push(answer);
      continue;
    }
    write(`${frame?.()?.spacer ?? ""}${renderQuestion(question, caps)}\n`);
    const { length } = question.options;
    const range = length > 1 ? `1-${length}` : "1";
    const hint = length > 0 ? `${range}, or your own answer` : "your answer";
    for (;;) {
      const line = await ask(`  ${hint} (Enter skips): `, signal);
      if (line === undefined) {
        write("\n");
        return answers;
      }
      const chosen = parseQuestionAnswer(line, question);
      if (chosen) {
        answers.push([...chosen]);
        break;
      }
      write(`  Use a number from ${range}.\n`);
    }
  }
  return answers;
}
