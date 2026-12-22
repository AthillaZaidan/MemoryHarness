import { describe, expect, test } from "bun:test";
import { GeminiAdapter } from "../src/api-lane/adapters/gemini.js";
import { OpenAICompatAdapter } from "../src/api-lane/adapters/openai-compat.js";
import { SAMPLE_TOOLS, makeNode, requestParams, stubFetch, withEnv } from "./support/nodes.js";

const user = makeNode("n0", { role: "user", text: "go" });
const call = { id: "c1", name: "read_file", args: { path: "a" } };
const results = makeNode("n2", {
  role: "user",
  toolResults: [
    { toolUseId: "c1", content: "data", isError: false },
    { toolUseId: "c2", content: "boom", isError: true },
  ],
});

describe("GeminiAdapter", () => {
  const adapter = new GeminiAdapter();
  const format = (nodes: Parameters<typeof requestParams>[0]) =>
    JSON.parse(adapter.formatRequest(requestParams(nodes, "gemini-4")).serializedPayload);

  test("uses implicit caching only", () => {
    expect(adapter.profile).toMatchObject({
      supportsExplicitBreakpoints: false,
      minPrefixTokens: 4096,
      trailingUncachedTokens: 2050,
    });
    const body = format([user]);
    expect(JSON.stringify(body)).not.toContain("cache");
    expect(body).toMatchObject({
      systemInstruction: { parts: [{ text: "system prompt" }] },
      generationConfig: { thinkingConfig: { thinkingLevel: "HIGH" } },
      contents: [{ role: "user", parts: [{ text: "go" }] }],
    });
    expect(body.tools[0].functionDeclarations[0]).toEqual({
      name: "read_file",
      description: "read",
      parametersJsonSchema: SAMPLE_TOOLS[0]!.inputSchema,
    });
  });

  test("replays thought signatures verbatim and names function responses", () => {
    const raw = [
      { functionCall: { id: "c1", name: "read_file", args: { path: "a" } }, thoughtSignature: "s==" },
      { functionCall: { name: "grep", args: {} } },
    ];
    const assistant = makeNode(
      "n1",
      { role: "assistant", toolCalls: [call, { id: "c2", name: "grep", args: {} }] },
      raw,
    );
    const { contents } = format([user, assistant, results]);
    expect(contents[1]).toEqual({ role: "model", parts: raw });
    expect(contents[2].parts).toEqual([
      { functionResponse: { id: "c1", name: "read_file", response: { output: "data" } } },
      { functionResponse: { name: "grep", response: { error: "boom" } } },
    ]);
  });

  test("normalizes usage, hides thoughts, and synthesizes missing call ids", () => {
    const parts = [
      { text: "secret", thought: true },
      { text: "hi" },
      { functionCall: { name: "grep", args: { pattern: "x" } }, thoughtSignature: "s" },
    ];
    const response = adapter.parseResponse(
      {
        candidates: [{ finishReason: "STOP", content: { role: "model", parts } }],
        usageMetadata: {
          promptTokenCount: 5000,
          cachedContentTokenCount: 4096,
          candidatesTokenCount: 12,
          thoughtsTokenCount: 30,
        },
      },
      "req_7",
      "gemini-4",
    );
    expect(response).toMatchObject({
      stopReason: "tool_use",
      text: "hi",
      toolCalls: [{ id: "req_7_call_1", name: "grep", args: { pattern: "x" } }],
      rawProviderBlocks: parts,
      usage: { inputUncached: 904, cacheWrite: 0, cacheRead: 4096, outputTokens: 42 },
    });
  });

  test("maps terminal states", () => {
    const stop = (raw: unknown) => adapter.parseResponse(raw, "r", "gemini-4").stopReason;
    const finish = (finishReason: string, parts: unknown[] = [{ text: "x" }]) =>
      stop({ candidates: [{ finishReason, content: { parts } }] });
    expect(finish("STOP")).toBe("end_turn");
    expect(finish("MAX_TOKENS", [{ functionCall: { name: "grep" } }])).toBe("max_tokens");
    expect(finish("SAFETY")).toBe("refusal");
    expect(finish("MALFORMED_FUNCTION_CALL")).toBe("error");
    expect(stop({ promptFeedback: { blockReason: "SAFETY" } })).toBe("refusal");
    expect(stop({})).toBe("error");
  });

  test("posts to generateContent with either key variable", async () => {
    const { calls, fetchImpl } = stubFetch(200, {
      candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }],
    });
    const live = new GeminiAdapter({ fetchImpl });
    const request = live.formatRequest(requestParams([user], "gemini-4"));
    await withEnv({ GEMINI_API_KEY: undefined, GOOGLE_API_KEY: "g" }, async () => {
      expect((await live.send(request)).text).toBe("ok");
    });
    expect(calls[0]!.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4:generateContent",
    );
    expect(calls[0]!.init.headers).toMatchObject({ "x-goog-api-key": "g" });
    const failing = new GeminiAdapter({ apiKey: "k", ...stubFetch(503, "overloaded") });
    await expect(failing.send(request)).rejects.toMatchObject({ status: 503 });
  });
});

describe("OpenAICompatAdapter", () => {
  const format = (
    nodes: Parameters<typeof requestParams>[0],
    options?: ConstructorParameters<typeof OpenAICompatAdapter>[0],
  ) =>
    JSON.parse(
      new OpenAICompatAdapter(options).formatRequest(requestParams(nodes, "gpt-5-6"))
        .serializedPayload,
    );

  test("puts the system prompt in a configurable leading role", () => {
    const body = format([user]);
    expect(body.messages).toEqual([
      { role: "developer", content: "system prompt" },
      { role: "user", content: "go" },
    ]);
    expect(body.instructions).toBeUndefined();
    expect(body.reasoning_effort).toBe("high");
    expect(body.tools[0].function.name).toBe("read_file");
    const local = format([user], { systemRole: "system", sendReasoningEffort: false });
    expect(local.messages[0].role).toBe("system");
    expect(local.reasoning_effort).toBeUndefined();
  });

  test("replays native messages and builds missing ones from the canonical view", () => {
    const native = { role: "assistant", content: null, refusal: null, reasoning_details: [{ z: 1 }] };
    const built = makeNode("n1", { role: "assistant", toolCalls: [call] });
    const { messages } = format([user, makeNode("n1", { role: "assistant" }, [native]), built, results]);
    expect(messages.slice(2)).toEqual([
      native,
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "data" },
      { role: "tool", tool_call_id: "c2", content: "boom" },
    ]);
  });

  const completion = (message: object, finish_reason = "stop") => ({
    choices: [{ finish_reason, message: { role: "assistant", ...message } }],
    usage: {
      prompt_tokens: 2000,
      completion_tokens: 9,
      prompt_tokens_details: { cached_tokens: 1920 },
    },
  });
  const toolMessage = (args: string) => ({
    content: null,
    tool_calls: [{ id: "c1", type: "function", function: { name: "grep", arguments: args } }],
  });

  test("normalizes usage, tool calls, and stop reasons", () => {
    const adapter = new OpenAICompatAdapter();
    const parse = (raw: unknown) => adapter.parseResponse(raw, "r", "gpt-5-6");
    const raw = completion(toolMessage('{"pattern":"x"}'));
    expect(parse(raw)).toMatchObject({
      stopReason: "tool_use",
      toolCalls: [{ id: "c1", name: "grep", args: { pattern: "x" } }],
      rawProviderBlocks: [raw.choices[0]!.message],
      usage: { inputUncached: 80, cacheWrite: 0, cacheRead: 1920, outputTokens: 9 },
    });
    expect(parse(completion(toolMessage('{"patt'), "length"))).toMatchObject({
      stopReason: "max_tokens",
      toolCalls: [{ args: { invalidArguments: '{"patt' } }],
    });
    expect(parse(completion({ refusal: "no" }))).toMatchObject({ stopReason: "refusal", text: "no" });
    expect(parse({ choices: [] }).stopReason).toBe("error");
  });

  test("selects the key by host and never sends one to an unknown gateway", async () => {
    const { calls, fetchImpl } = stubFetch(200, completion({ content: "ok" }));
    const send = async (baseUrl?: string) => {
      const adapter = new OpenAICompatAdapter({ baseUrl, fetchImpl });
      await adapter.send(adapter.formatRequest(requestParams([user], "m")));
      return adapter;
    };
    await withEnv({ OPENAI_API_KEY: "oa", OPENROUTER_API_KEY: "or" }, async () => {
      expect((await send()).provider).toBe("openai");
      expect((await send("https://openrouter.ai/api/v1")).provider).toBe("openrouter");
      await send("http://localhost:11434/v1/");
    });
    expect(calls.map(({ url }) => url)).toEqual([
      "https://api.openai.com/v1/chat/completions",
      "https://openrouter.ai/api/v1/chat/completions",
      "http://localhost:11434/v1/chat/completions",
    ]);
    const sent = calls.map(({ init }) => new Headers(init.headers).get("authorization"));
    expect(sent).toEqual(["Bearer oa", "Bearer or", null]);
    await withEnv({ OPENAI_API_KEY: undefined }, async () => {
      await expect(send()).rejects.toThrow("OPENAI_API_KEY");
    });
  });

  test("raises HTTP errors, including ones embedded in a 200 response", async () => {
    for (const stub of [
      stubFetch(429, { error: { message: "slow down" } }),
      stubFetch(200, { error: { code: 429, message: "slow down" } }),
    ]) {
      const adapter = new OpenAICompatAdapter({ apiKey: "k", ...stub });
      const request = adapter.formatRequest(requestParams([user], "m"));
      await expect(adapter.send(request)).rejects.toMatchObject({
        status: 429,
        message: expect.stringContaining("slow down"),
      });
    }
  });
});
