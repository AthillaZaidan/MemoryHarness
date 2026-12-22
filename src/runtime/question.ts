import {
  objectSchema,
  readOptionalFlag,
  readOptionalText,
  readTextArgument,
  ToolArgumentError,
  type HarnessTool,
} from "../api-lane/toolset.js";

const MAX_QUESTIONS = 4;
const MAX_OPTIONS = 9;

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface UserQuestion {
  question: string;
  options: readonly QuestionOption[];
  allowsMultiple: boolean;
}

export type AskUser = (
  questions: readonly UserQuestion[],
  signal?: AbortSignal,
) => Promise<readonly (readonly string[])[]>;

function readObjects(value: unknown, key: string, max: number): Record<string, unknown>[] {
  const isValid =
    Array.isArray(value) &&
    value.length <= max &&
    value.every((item) => typeof item === "object" && item !== null && !Array.isArray(item));
  if (!isValid) throw new ToolArgumentError(`${key} must be a list of at most ${max} objects`);
  return value as Record<string, unknown>[];
}

export function readQuestions(args: Record<string, unknown>): UserQuestion[] {
  const questions = readObjects(args["questions"], "questions", MAX_QUESTIONS);
  if (questions.length === 0) throw new ToolArgumentError("questions must not be empty");
  return questions.map((item) => ({
    question: readTextArgument(item, "question"),
    options: readObjects(item["options"] ?? [], "options", MAX_OPTIONS).map((option) => ({
      label: readTextArgument(option, "label"),
      description: readOptionalText(option, "description"),
    })),
    allowsMultiple: readOptionalFlag(item, "multiple"),
  }));
}

const NOBODY_ANSWERS =
  "Nobody can answer questions in this run. Choose the most sensible option yourself and mention the choice in your answer.";

export function createQuestionTool(ask: AskUser | undefined): HarnessTool {
  return {
    definition: {
      name: "question",
      description:
        "Ask the user up to four questions and wait for the answers. Use it only for a decision that is the user's to make and that the request, the code, and sensible defaults do not settle. Put the option you recommend first. The user can always type a different answer, so do not add an option for that.",
      inputSchema: objectSchema(
        {
          questions: {
            type: "array",
            minItems: 1,
            maxItems: MAX_QUESTIONS,
            items: objectSchema(
              {
                question: { type: "string", description: "The complete question." },
                options: {
                  type: "array",
                  maxItems: MAX_OPTIONS,
                  description: "Suggested answers. Leave it out for an open question.",
                  items: objectSchema(
                    {
                      label: { type: "string", description: "The answer, in a few words." },
                      description: { type: "string", description: "What choosing it means." },
                    },
                    ["label"],
                  ),
                },
                multiple: { type: "boolean", description: "Allow more than one option." },
              },
              ["question"],
            ),
          },
        },
        ["questions"],
      ),
    },
    execute: async (args, { signal }) => {
      const questions = readQuestions(args);
      if (!ask) return { rawText: NOBODY_ANSWERS, isError: true };
      const answers = await ask(questions, signal);
      signal?.throwIfAborted();
      const lines = questions.map(({ question }, index) => {
        const chosen = answers[index] ?? [];
        return `${question}\n${chosen.length > 0 ? chosen.map((answer) => `- ${answer}`).join("\n") : "(skipped; use your best judgment)"}`;
      });
      return { rawText: `The user answered:\n\n${lines.join("\n\n")}`, isError: false };
    },
  };
}
