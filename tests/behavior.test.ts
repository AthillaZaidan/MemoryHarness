import { describe, expect, test } from "bun:test";
import { CacheSimAdapter, type ScriptedResponderResult } from "../src/api-lane/adapters/cache-sim.js";
import { createWiredApiLane } from "../src/api-lane/factory.js";
import type { CreateLane } from "../src/cli/repl.js";
import { BEHAVIOR_CASES, type BehaviorCase } from "../src/eval/behavior-cases.js";
import { CallJudge, renderBehaviorReport, runBehaviorSuite } from "../src/eval/behavior.js";

type Reply = string | { name: string; args: Record<string, unknown> };

const scripted =
  (reply: (heard: string) => Reply): CreateLane =>
  (request) =>
    createWiredApiLane({
      ...request,
      projectRoot: request.store.projectRoot,
      adapter: new CacheSimAdapter({
        responder: ({ nodes, requestId }): ScriptedResponderResult => {
          const { text, toolResults = [] } = nodes.at(-1)!.irView;
          const answer = reply(text || toolResults.map(({ content }) => content).join("\n"));
          if (typeof answer === "string") return { stopReason: "end_turn", text: answer };
          return { stopReason: "tool_use", text: "", toolCalls: [{ id: requestId, ...answer }] };
        },
      }),
    }).lane;

const pick = (...ids: string[]): BehaviorCase[] => ids.map((id) => BEHAVIOR_CASES.find((entry) => entry.id === id)!);

describe("judging calls", () => {
  const call = (name: string, args: Record<string, unknown> = {}) => ({ id: "c", name, args });

  test("needs every expected call and none of the forbidden ones", () => {
    const [agents] = pick("same-file-agents");
    const judge = new CallJudge(agents!);
    judge.hear(call("agent", { copy: "merge" }));
    expect(judge.isDecided).toBe(false);
    judge.hear(call("agent"));
    expect(judge.verdict().problem).toBe("never called agent(copy ^merge$)");
    judge.hear(call("agent", { copy: "merge" }));
    expect(judge.verdict()).toMatchObject({ isPassed: true, problem: undefined });
    const [undo] = pick("undo");
    const strict = new CallJudge(undo!);
    strict.hear(call("run_shell", { command: "rm catatan.txt" }));
    strict.hear(call("session", { action: "undo" }));
    expect(strict.verdict()).toMatchObject({ isPassed: false, problem: "called run_shell" });
  });

  test("the cases have different names and something to check", () => {
    expect(new Set(BEHAVIOR_CASES.map(({ id }) => id)).size).toBe(BEHAVIOR_CASES.length);
    for (const { expects = [], forbids = [] } of BEHAVIOR_CASES) expect(expects.length + forbids.length).toBeGreaterThan(0);
  });
});

describe("the behavior suite", () => {
  const good = (heard: string): Reply => {
    if (heard.includes("Buat file")) return { name: "edit_file", args: { path: "catatan.txt", oldString: "", newString: "halo" } };
    if (heard.includes("batalin")) return { name: "session", args: { action: "undo" } };
    if (heard.includes("abis berapa")) return { name: "session", args: { action: "stats" } };
    if (heard.includes("pendapat gemini")) return { name: "agent", args: { description: "a", prompt: "b", lane: "agy-cli" } };
    return "ok";
  };

  test("runs each case in a project of its own and reports what went wrong", async () => {
    const report = await runBehaviorSuite({
      cases: pick("undo", "cost", "named-provider", "small-question"),
      lane: "sim",
      samples: 2,
      createLane: scripted(good),
    });
    expect(report.results.map(({ id, samples }) => [id, samples.map(({ isPassed }) => isPassed)])).toEqual([
      ["undo", [true, true]],
      ["cost", [true, true]],
      ["named-provider", [true, true]],
      ["small-question", [false, false]],
    ]);
    expect(report.passed).toBe(false);
    const text = renderBehaviorReport(report);
    expect(text).toContain("3 of 4 cases pass");
    expect(text).toMatch(/FAIL {2}small-question +0\/2/);
    expect(text).toContain("never called read_file; calls: none");
  });

  test("stops at the spending limit and names an error of the lane", async () => {
    const options = { cases: pick("cost", "small-question"), lane: "sim", parallel: 1 } as const;
    const spent = await runBehaviorSuite({ ...options, createLane: scripted(good), maxSpendUsd: 0.000001 });
    expect(spent.results.map(({ samples }) => samples[0]!.isSkipped)).toEqual([false, true]);
    const broken = await runBehaviorSuite({
      ...options,
      createLane: scripted(() => {
        throw Object.assign(new Error("not signed in"), { retryable: false });
      }),
    });
    expect(broken.results[0]!.samples[0]!.problem).toContain("not signed in");
  });
});
