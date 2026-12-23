import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ApiLane } from "../src/api-lane/agent-loop.js";
import { getSessionServices } from "../src/api-lane/factory.js";
import { AgyCliLane } from "../src/cli-lane/agy-cli-lane.js";
import { ClaudeCliLane } from "../src/cli-lane/claude-cli-lane.js";
import { McpToolServer } from "../src/cli-lane/mcp-tool-server.js";
import { createDefaultLane } from "../src/cli/repl.js";
import { AllowAllPermissionPolicy } from "../src/core/permissions.js";
import { FileSessionStore } from "../src/core/session-store.js";

const LANES = [
  ["claude-cli", "claude-sonnet-5-6", ClaudeCliLane],
  ["agy-cli", "gemini-4-neon-high", AgyCliLane],
] as const;

describe("the lane behind a vendor command", () => {
  let root: string;
  let store: FileSessionStore;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "mh-lane-setup-"));
    store = FileSessionStore.open({ projectRoot: root, sessionId: "s", baseDir: path.join(root, "home") });
  });

  afterEach(async () => {
    await store.close();
    rmSync(root, { recursive: true, force: true });
  });

  test.each([
    ["claude-cli", "claude-haiku-5-5", undefined, 90_000],
    ["claude-cli", "claude-haiku-5-5", 200_000, 200_000],
    ["claude-cli", "claude-sonnet-5-6", undefined, 120_000],
    ["ollama", "qwen3", undefined, 32_768],
  ] as const)("%s with %s and a budget of %p keeps %i tokens", (kind, modelId, contextBudgetTokens, budget) => {
    const lane = createDefaultLane({
      kind,
      modelId,
      contextBudgetTokens,
      laneId: "new",
      store,
      permissions: new AllowAllPermissionPolicy(),
      clock: { now: () => Date.now() },
    });
    expect(lane.contextBudgetTokens).toBe(budget);
  });

  test.each(LANES)("%s runs on the mh loop, except in a session from before it", (kind, modelId, Legacy) => {
    const create = (laneId: string) =>
      createDefaultLane({
        kind,
        modelId,
        laneId,
        store,
        permissions: new AllowAllPermissionPolicy(),
        clock: { now: () => Date.now() },
      });
    expect(create("new")).toBeInstanceOf(ApiLane);
    const { artifacts } = getSessionServices(store);
    new Legacy({ id: "old", modelId, store, artifacts });
    expect(create("old")).toBeInstanceOf(Legacy);
  });
});

describe("the local tool server", () => {
  test("answers only POST requests that carry its token", async () => {
    const calls: string[] = [];
    const server = new McpToolServer({ tools: [], onCall: ({ name }) => calls.push(name) });
    try {
      const { url, token } = await server.listen();
      expect(url).toStartWith("http://127.0.0.1:");
      const send = async (method: string, authorization?: string, body?: string) =>
        (await fetch(url, { method, body, headers: authorization ? { authorization } : {} })).status;
      const request = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"grep"}}';
      expect(await send("POST", undefined, request)).toBe(401);
      expect(await send("POST", `Bearer ${"0".repeat(token.length)}`, request)).toBe(401);
      expect(await send("GET", `Bearer ${token}`)).toBe(405);
      expect(await send("POST", `Bearer ${token}`, "not json")).toBe(400);
      expect(calls).toEqual([]);
    } finally {
      server.close();
    }
  });
});
