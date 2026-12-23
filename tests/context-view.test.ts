import { describe, expect, test } from "bun:test";
import { reportContext } from "../src/core/context-parts.js";
import type { ContextNode, ToolDefinition } from "../src/core/types.js";
import { repl, scriptedRoot, send, shown, start, useScriptedRepl, waitFor } from "./support/scripted-repl.js";
import { writeFileSync } from "node:fs";
import path from "node:path";

const tool = (name: string): ToolDefinition => ({ name, description: "", inputSchema: { type: "object" } });
const node = (role: "user" | "assistant", irView: Partial<ContextNode["irView"]>): ContextNode =>
  ({ role, irView: { role, text: "", ...irView } }) as ContextNode;

describe("the context report", () => {
  const nodes = [
    node("user", { text: "x".repeat(40) }),
    node("assistant", {
      text: "y".repeat(20),
      toolCalls: [{ id: "c1", name: "read_file", args: { path: "src/big.ts" } }],
    }),
    node("user", { toolResults: [{ toolUseId: "c1", content: "z".repeat(4_000), isError: false }] }),
  ];
  const content = {
    systemPrompt: `Work well.\n\n- a: skill\n\nPROJECT RULES`,
    tools: [tool("read_file"), tool("docs_find")],
    nodes,
    countText: (text: string) => Math.ceil(text.length / 4),
    countMedia: () => 0,
  };
  const options = { instructions: "PROJECT RULES\n", skillList: "- a: skill", remoteTools: new Set(["docs_find"]) };

  test("adds up to the measured size and names the largest results", () => {
    const { total, parts, largest } = reportContext(content, { ...options, measured: 5_000 });
    expect(total).toBe(5_000);
    expect(parts.reduce((sum, { tokens }) => sum + tokens, 0)).toBe(5_000);
    expect(parts.map(({ name }) => name)).toEqual([
      "guidance", "tools", "mcp", "skills", "project", "messages", "answers", "results", "other",
    ]);
    expect(largest).toEqual([{ tokens: 1_000, tool: "read_file", target: "src/big.ts" }]);
  });

  test("never shows less than what it counted", () => {
    const { total, parts } = reportContext(content, { measured: 0 });
    expect(total).toBeGreaterThan(1_000);
    expect(parts.map(({ name }) => name)).not.toContain("other");
  });
});

describe("/context", () => {
  useScriptedRepl();

  test("shows what fills the context of a real conversation", async () => {
    writeFileSync(path.join(scriptedRoot(), "notes.txt"), "line\n".repeat(400));
    let calls = 0;
    repl.scripts["main"] = () => ((calls += 1) === 1 ? { name: "read_file", args: { path: "notes.txt" } } : "read it");
    await start();
    const from = repl.written.length;
    send("read the notes\r");
    await waitFor("read it", from);
    const next = repl.written.length;
    send("/context\r");
    await waitFor("read_file notes.txt", next);
    for (const text of ["Context of", "guidance", "tools", "messages", "then mh compacts"]) expect(shown(next)).toContain(text);
  });
});
