import type { UserQuestion } from "../runtime/question.js";
import type { InputController } from "./input.js";
import { style, type TermCaps } from "./ui/caps.js";
import { escapeControls } from "./ui/width.js";

export interface QuestionPromptOptions {
  ask: InputController["ask"];
  write: (text: string) => void;
  caps: TermCaps;
  signal?: AbortSignal;
}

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

export async function promptQuestions(
  questions: readonly UserQuestion[],
  { ask, write, caps, signal }: QuestionPromptOptions,
): Promise<string[][]> {
  const answers: string[][] = [];
  for (const question of questions) {
    write(`${renderQuestion(question, caps)}\n`);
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
