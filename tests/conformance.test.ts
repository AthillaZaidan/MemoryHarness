import { describe, expect, test } from "bun:test";
import type { AdapterRequest } from "../src/core/types.js";
import {
  findPrefixViolations,
  hashRequests,
  runConformanceScript,
  runConformanceSuite,
  stripCacheMarkers,
} from "../src/eval/conformance.js";
import { createRandom, findPairingErrors, withEvalSession } from "../src/eval/harness.js";

test("all five invariants hold", async () => {
  const report = await runConformanceSuite();
  expect(report.checks.flatMap((check) => check.failures)).toEqual([]);
  expect(report.checks.map((check) => [check.id, check.passed])).toEqual([
    ["prefix_identity", true],
    ["post_fold_trunk", true],
    ["tool_pairing", true],
    ["crash_recovery", true],
    ["replay_hashes", true],
  ]);
  expect(report.passed).toBe(true);
  for (const check of report.checks) expect(check.casesChecked).toBeGreaterThan(0);
}, 60_000);

describe("the checks can fail", () => {
  const collectRequests = (): Promise<AdapterRequest[]> =>
    withEvalSession(
      {
        arm: "B1",
        files: { "a.txt": "a", "b.txt": "b", "large.txt": "x".repeat(40_000) },
        lane: { contextBudgetTokens: 9_000, foldThresholdTokens: 0 },
      },
      async (session) => {
        await runConformanceScript(session);
        return session.requests;
      },
    );

  test("a changed earlier message is a prefix violation", async () => {
    const requests = await collectRequests();
    expect(findPrefixViolations(requests).failures).toEqual([]);
    const edited = [...requests];
    edited[1] = {
      ...requests[1]!,
      serializedPayload: requests[1]!.serializedPayload.replace("inspect", "Inspect"),
    };
    expect(findPrefixViolations(edited).failures.length).toBeGreaterThan(0);
    expect(hashRequests(edited)).not.toEqual(hashRequests(requests));
  });

  test("an unrelated history is an unexplained divergence", async () => {
    const requests = await collectRequests();
    const swapped = [requests[2]!, { ...requests[1]!, forkNodeId: undefined }];
    expect(findPrefixViolations(swapped).failures[0]).toContain("unexplained divergence");
  });

  test("pairing errors are found on the wire payload", () => {
    const payload = (...messages: object[]) =>
      ["{}", ...messages.map((message) => JSON.stringify(message))].join("\n");
    const call = (id: string) => ({ role: "assistant", blocks: [{ type: "tool_use", id }] });
    const result = (toolUseId: string) => ({ role: "user", toolResults: [{ toolUseId }] });
    const user = { role: "user", text: "hi" };
    expect(findPairingErrors(payload(user, call("1"), result("1")))).toEqual([]);
    expect(findPairingErrors(payload(user, call("1"), user))).toHaveLength(1);
    expect(findPairingErrors(payload(user, call("1"), result("2")))).toHaveLength(1);
    expect(findPairingErrors(payload(user, result("1")))).toHaveLength(1);
    expect(findPairingErrors(payload(user, call("1")))).toHaveLength(2);
    expect(
      findPairingErrors(payload(user, call("1"), result("1"), call("1"), result("1"))),
    ).toHaveLength(1);
  });
});

test("cache markers are ignored and the random source is reproducible", () => {
  expect(stripCacheMarkers('{"a":1,"cache_control":{"type":"ephemeral"}}')).toBe('{"a":1}');
  const draw = (seed: number) => Array.from({ length: 5 }, createRandom(seed));
  expect(draw(7)).toEqual(draw(7));
  expect(draw(7)).not.toEqual(draw(8));
});
