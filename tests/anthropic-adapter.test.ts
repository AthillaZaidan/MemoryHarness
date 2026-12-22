import { describe, expect, test } from "bun:test";
import { AnthropicAdapter } from "../src/api-lane/adapters/anthropic.js";
import { isTransientError } from "../src/api-lane/agent-loop.js";
import type { ContextNode } from "../src/core/types.js";
import { SAMPLE_TOOLS, makeNode, requestParams, stubFetch, withEnv } from "./support/nodes.js";

const MODEL = "claude-sonnet-5-6";
const thinking = { type: "thinking", thinking: "", signature: "sig+/=" };

function turns(count: number): ContextNode[] {
  return Array.from({ length: count }, (_, index) =>
    index % 2 === 0
      ? makeNode(`n${index}`, { role: "user", text: `message ${index}` })
      : makeNode(`n${index}`, { role: "assistant", text: "reply" }, [
          thinking,
          { type: "text", text: `reply ${index}` },
        ]),
  );
}

function format(nodes: ContextNode[], forkNodeId?: string, adapter = new AnthropicAdapter()) {
  const request = adapter.formatRequest(requestParams(nodes, MODEL, forkNodeId));
  return { request, body: JSON.parse(request.serializedPayload) };
}

const isMarked = (message: { content: { cache_control?: unknown }[] }) =>
  message.content.some((block) => block.cache_control);
const markers = (payload: string) => payload.split('"cache_control"').length - 1;

describe("AnthropicAdapter.formatRequest", () => {
  test("places system, fork, previous, and tail breakpoints and never exceeds four", () => {
    const { request, body } = format(turns(9), "n3");
    expect(markers(request.serializedPayload)).toBe(4);
    expect(body.system.at(-1).cache_control).toEqual({ type: "ephemeral" });
    expect(body.tools.at(-1).cache_control).toBeUndefined();
    expect(body.messages.flatMap((m: never, i: number) => (isMarked(m) ? [i] : []))).toEqual([
      3, 7, 8,
    ]);
    expect(body.messages[3].content).toEqual([
      thinking,
      { type: "text", text: "reply 3", cache_control: { type: "ephemeral" } },
    ]);
  });

  test("does not spend an extra breakpoint when the fork is the previous message", () => {
    expect(markers(format(turns(9), "n7").request.serializedPayload)).toBe(3);
    expect(markers(format(turns(1)).request.serializedPayload)).toBe(2);
  });

  test("marks tools when no system prompt is declared", () => {
    const request = new AnthropicAdapter().formatRequest({
      ...requestParams(turns(1), MODEL),
      systemPrompt: "",
    });
    const body = JSON.parse(request.serializedPayload);
    expect(body.system).toBeUndefined();
    expect(body.tools.at(-1).cache_control).toEqual({ type: "ephemeral" });
  });

  test("replays native blocks verbatim without mutating them", () => {
    const raw = Object.freeze([
      Object.freeze({ ...thinking }),
      Object.freeze({ type: "tool_use", id: "c1", name: "read_file", input: { z: 1, a: 2 } }),
    ]) as unknown as unknown[];
    const before = JSON.stringify(raw);
    const { request, body } = format([
      makeNode("n0", { role: "user", text: "go" }),
      makeNode("n1", { role: "assistant", text: "ignored" }, raw),
      makeNode("n2", { role: "user", toolResults: [{ toolUseId: "c1", content: "x", isError: false }] }),
      makeNode("n3", { role: "assistant", text: "" }, [{ type: "text", text: "done" }]),
      makeNode("n4", { role: "user", text: "next" }),
    ]);
    expect(request.serializedPayload).toContain(before);
    expect(body.messages[1].content).toEqual(JSON.parse(before));
    expect(JSON.stringify(raw)).toBe(before);
  });

  test("skips messages holding only thinking blocks", () => {
    const { body } = format([
      makeNode("n0", { role: "user", text: "go" }),
      makeNode("n1", { role: "assistant" }, [thinking]),
      makeNode("n2", { role: "user", text: "next" }),
    ]);
    expect(body.messages[1].content).toEqual([thinking]);
  });

  test("formats harness-written tool results before text", () => {
    const { body } = format([
      makeNode("n0", {
        role: "user",
        text: "also this",
        toolResults: [
          { toolUseId: "c1", content: "ok", isError: false, artifactRefs: ["out_1"] },
          { toolUseId: "c2", content: "bad", isError: true },
        ],
      }),
    ]);
    expect(body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "c1", content: "ok" },
          { type: "tool_result", tool_use_id: "c2", content: "bad", is_error: true },
          { type: "text", text: "also this", cache_control: { type: "ephemeral" } },
        ],
      },
    ]);
  });

  test("keeps the prefix byte-identical across turns apart from cache markers", () => {
    const strip = (payload: string) =>
      payload.replaceAll(',"cache_control":{"type":"ephemeral"}', "");
    const earlier = strip(format(turns(5)).request.serializedPayload);
    const later = strip(format(turns(7)).request.serializedPayload);
    expect(later).toStartWith(earlier.slice(0, -"]}".length));
    expect(format(turns(5)).request).toEqual(format(turns(5)).request);
  });

  test("maps the prefix mismatch setting to the thinking binding beta", () => {
    const plain = format(turns(1));
    expect(plain.body.thinking).toEqual({ type: "adaptive" });
    expect(plain.request.headers).not.toHaveProperty("anthropic-beta");
    for (const [setting, wire] of [["error", "error"], ["ignore", "drop_block"]] as const) {
      const { request, body } = format(
        turns(1),
        undefined,
        new AnthropicAdapter({ prefixMismatchBehavior: setting }),
      );
      expect(body.thinking.block_binding).toEqual({ prefix_mismatch_behavior: wire });
      expect(request.headers).toHaveProperty("anthropic-beta");
    }
  });
});

const reply = {
  type: "message",
  stop_reason: "tool_use",
  content: [
    thinking,
    { type: "text", text: "looking" },
    { type: "tool_use", id: "c1", name: "read_file", input: { path: "a" } },
  ],
  usage: {
    input_tokens: 5,
    cache_creation_input_tokens: 70,
    cache_read_input_tokens: 900,
    output_tokens: 33,
  },
};

describe("AnthropicAdapter responses", () => {
  test("normalizes usage, text, tool calls, and native blocks", () => {
    const response = new AnthropicAdapter().parseResponse(reply, "req_1", MODEL);
    expect(response).toMatchObject({
      stopReason: "tool_use",
      text: "looking",
      toolCalls: [{ id: "c1", name: "read_file", args: { path: "a" } }],
      usage: { inputUncached: 5, cacheWrite: 70, cacheRead: 900, outputTokens: 33 },
    });
    expect(response.rawProviderBlocks).toEqual(reply.content);
  });

  test("sends the serialized payload with the key kept out of the request record", async () => {
    const { calls, fetchImpl } = stubFetch(200, reply);
    const adapter = new AnthropicAdapter({ apiKey: "k", baseUrl: "https://proxy.test/", fetchImpl });
    const { request } = format(turns(1));
    const controller = new AbortController();
    expect((await adapter.send(request, controller.signal)).text).toBe("looking");
    expect(calls[0]!.url).toBe("https://proxy.test/v1/messages");
    expect(calls[0]!.init.body).toBe(request.serializedPayload);
    expect(calls[0]!.init.signal).toBe(controller.signal);
    expect(calls[0]!.init.headers).toMatchObject({ "x-api-key": "k" });
    expect(JSON.stringify(request)).not.toContain("x-api-key");
  });

  test("surfaces HTTP status so the loop can classify retries", async () => {
    const { request } = format(turns(1));
    for (const [status, transient] of [[400, false], [429, true], [529, true]] as const) {
      const { fetchImpl } = stubFetch(status, { error: { message: "nope" } });
      const error = await new AnthropicAdapter({ apiKey: "k", fetchImpl })
        .send(request)
        .catch((caught: unknown) => caught);
      expect(error).toMatchObject({ status, message: expect.stringContaining("nope") });
      expect(isTransientError(error)).toBe(transient);
    }
  });

  test("reads the key from the environment and fails clearly without one", async () => {
    const { calls, fetchImpl } = stubFetch(200, reply);
    const adapter = new AnthropicAdapter({ fetchImpl });
    const { request } = format(turns(1));
    await withEnv({ ANTHROPIC_API_KEY: "env-key" }, async () => void (await adapter.send(request)));
    expect(calls[0]!.init.headers).toMatchObject({ "x-api-key": "env-key" });
    await withEnv({ ANTHROPIC_API_KEY: undefined }, async () => {
      await expect(adapter.send(request)).rejects.toThrow("ANTHROPIC_API_KEY");
    });
    expect(calls).toHaveLength(1);
  });

  test("exposes the Sonnet 5.6 profile", () => {
    expect(new AnthropicAdapter().profile).toMatchObject({
      modelId: MODEL,
      minPrefixTokens: 512,
      maxBreakpoints: 4,
      lookbackPositions: 20,
      cacheReadMultiplier: 0.05,
      cacheWriteMultiplier: 1.25,
      cacheWriteLongMultiplier: 2,
      defaultTtlMs: 300_000,
    });
    expect(SAMPLE_TOOLS[1]).not.toHaveProperty("cache_control");
  });
});
