import { describe, expect, test } from "bun:test";
import { findAccountProblem, offerWaysOut } from "../src/cli/account-problems.js";
import { repl, send, shown, start, useScriptedRepl, waitFor } from "./support/scripted-repl.js";

const PROMPT = /yolo ❯ $/;

describe("a limit or a missing sign-in", () => {
  test.each([
    [{ message: "You've hit your limit", code: "cli_usage_limit" }, "limit"],
    [{ message: "Your credit balance is too low", code: "http_400" }, "limit"],
    [{ message: "slow down", code: "http_429" }, "limit"],
    [{ message: "not logged in", code: "cli_auth_required" }, "signed_out"],
    [{ message: "overloaded", code: "http_529" }, undefined],
    [{ message: "boom" }, undefined],
  ] as const)("reads %j", (failure, expected) => {
    expect(findAccountProblem(failure)).toBe(expected as never);
  });

  test("offers other providers only, and a sign-in when that is the problem", () => {
    const ready = ["claude-cli", "anthropic", "agy-cli"];
    const labels = (problem: "limit" | "signed_out", lanes = ready): string[] | undefined =>
      offerWaysOut(problem, { lane: "claude-cli", ready: lanes })?.items.map(({ label }) => label);
    expect(labels("limit")).toEqual(["Continue with Gemini", "Not now"]);
    expect(labels("signed_out")).toEqual(["Sign in to Claude", "Continue with Gemini", "Not now"]);
    expect(labels("limit", ["claude-cli"])).toBeUndefined();
  });
});

describe("in a session", () => {
  useScriptedRepl();

  test("offers another provider when the limit is reached, and it continues the work", async () => {
    let isOut = true;
    repl.scripts["main"] = () => {
      if (!isOut) return "finished by the other one";
      throw Object.assign(new Error("You've hit your limit"), { code: "cli_usage_limit", retryable: false });
    };
    await start({ lane: "claude-cli", agentLanes: ["claude-cli", "agy-cli"] });
    const from = repl.written.length;
    send("build it\r");
    await waitFor("Claude has reached its limit", from);
    await waitFor("Continue with Gemini", from);
    isOut = false;
    await Bun.sleep(50);
    send("\r");
    await waitFor("finished by the other one", from);
    await waitFor(/now on gemini/, from);
    expect(repl.seen["main"]!.at(-1)).toContain("build it");
  });

  test("stays put when the user declines", async () => {
    repl.scripts["main"] = () => {
      throw Object.assign(new Error("You've hit your limit"), { code: "cli_usage_limit", retryable: false });
    };
    await start({ lane: "claude-cli", agentLanes: ["claude-cli", "agy-cli"] });
    const from = repl.written.length;
    send("build it\r");
    await waitFor("Not now", from);
    await Bun.sleep(50);
    send("\x1b[B\r");
    await waitFor(PROMPT, from);
    expect(shown(from)).not.toContain("now on");
  });
});
