import { describe, expect, test } from "bun:test";
import { parseQuestionAnswer, promptQuestions } from "../src/cli/question-prompt.js";
import { detectTermCaps } from "../src/cli/ui/caps.js";
import { createQuestionTool, readQuestions, type UserQuestion } from "../src/runtime/question.js";

const caps = detectTermCaps({ stream: {}, plain: true });
const database: UserQuestion = {
  question: "Which database?",
  options: [{ label: "Postgres", description: "shared" }, { label: "SQLite" }],
  allowsMultiple: false,
};
const features: UserQuestion = { ...database, question: "Which ones?", allowsMultiple: true };

describe("parseQuestionAnswer", () => {
  test.each([
    ["2", database, ["SQLite"]],
    ["", database, []],
    ["MySQL 8", database, ["MySQL 8"]],
    ["1,2", database, ["1,2"]],
    ["7", database, undefined],
    ["2, 1 2", features, ["SQLite", "Postgres"]],
    ["1 9", features, undefined],
    ["42", { ...database, options: [] }, ["42"]],
  ] as const)("reads %j", (answer, question, expected) => {
    expect(parseQuestionAnswer(answer, question)).toEqual(expected as string[] | undefined);
  });
});

test("the prompt asks again after a number that is not in the list", async () => {
  let written = "";
  const answers: (string | undefined)[] = ["9", "1", "\u001b[31mmine"];
  const result = await promptQuestions([database, features], {
    ask: async () => answers.shift(),
    write: (text) => void (written += text),
    caps,
  });
  expect(result).toEqual([["Postgres"], ["\u001b[31mmine"]]);
  expect(written).toContain("1. Postgres  shared");
  expect(written).toContain("Use a number from 1-2.");
  expect(written).toContain("Pick several with commas");
});

describe("question tool", () => {
  const args = { questions: [{ question: "Q1?", options: [{ label: "A" }] }, { question: "Q2?" }] };

  test("returns each answer and marks the skipped ones", async () => {
    const tool = createQuestionTool(async () => [["A"]]);
    const { rawText, isError } = await tool.execute(args, { toolCallId: "1" });
    expect(isError).toBe(false);
    expect(rawText).toBe(
      "The user answered:\n\nQ1?\n- A\n\nQ2?\n(skipped; use your best judgment)",
    );
  });

  test("tells the model when nobody can answer", async () => {
    const result = await createQuestionTool(undefined).execute(args, { toolCallId: "1" });
    expect(result).toMatchObject({ isError: true });
    expect(result.rawText).toContain("Nobody can answer");
  });

  test("rejects malformed questions", () => {
    expect(() => readQuestions({})).toThrow("questions must be a list");
    expect(() => readQuestions({ questions: [] })).toThrow("must not be empty");
    expect(() => readQuestions({ questions: [{ options: [] }] })).toThrow("question must be");
    expect(() => readQuestions({ questions: [{ question: "q", options: ["a"] }] })).toThrow(
      "options must be a list",
    );
  });
});
