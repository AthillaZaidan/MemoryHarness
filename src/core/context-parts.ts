import type { ContextNode, ToolDefinition } from "./types.js";

const MAX_LARGEST = 3;

export interface ContextContent {
  systemPrompt: string;
  tools: readonly ToolDefinition[];
  nodes: readonly ContextNode[];
  countText(text: string): number;
  countMedia(node: ContextNode): number;
}

export interface ContextPart {
  name: string;
  tokens: number;
  detail?: string;
}

export interface LargeResult {
  tokens: number;
  tool: string;
  target: string;
}

export interface ContextReport {
  total: number;
  parts: readonly ContextPart[];
  largest: readonly LargeResult[];
}

export interface ContextReportOptions {
  measured: number;
  instructions?: string;
  skillList?: string;
  remoteTools?: ReadonlySet<string>;
}

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;
const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

function describeTarget(args: Record<string, unknown>): string {
  const first = Object.values(args).find((value) => typeof value === "string" && value.trim());
  return String(first ?? "").split("\n", 1)[0]!;
}

function listResults({ nodes, countText }: ContextContent): LargeResult[] {
  const calls = new Map(nodes.flatMap(({ irView }) => (irView.toolCalls ?? []).map((call) => [call.id, call] as const)));
  return nodes.flatMap(({ irView }) =>
    (irView.toolResults ?? []).map(({ toolUseId, content }) => {
      const call = calls.get(toolUseId);
      return { tokens: countText(content), tool: call?.name ?? "tool", target: call ? describeTarget(call.args) : "" };
    }),
  );
}

export function reportContext(
  content: ContextContent,
  { measured, instructions = "", skillList = "", remoteTools = new Set() }: ContextReportOptions,
): ContextReport {
  const { systemPrompt, tools, nodes, countText, countMedia } = content;
  const skillTokens = skillList && systemPrompt.includes(skillList) ? countText(skillList) : 0;
  const projectText = instructions.trim();
  const projectTokens = projectText && systemPrompt.includes(projectText) ? countText(projectText) : 0;
  const isRemote = ({ name }: ToolDefinition): boolean => remoteTools.has(name);
  const remote = tools.filter(isRemote);
  const own = tools.filter((tool) => !isRemote(tool));
  const countTools = (list: readonly ToolDefinition[]): number => (list.length > 0 ? countText(JSON.stringify(list)) : 0);
  const results = listResults(content);
  const users = nodes.filter(({ role }) => role === "user");
  const answers = nodes.filter(({ role }) => role === "assistant");
  const parts: ContextPart[] = [
    { name: "guidance", tokens: Math.max(0, countText(systemPrompt) - skillTokens - projectTokens), detail: "how mh tells the model to work" },
    { name: "tools", tokens: countTools(own), detail: plural(own.length, "tool") },
    { name: "mcp", tokens: countTools(remote), detail: `${plural(remote.length, "tool")} from MCP servers` },
    { name: "skills", tokens: skillTokens, detail: "names and descriptions" },
    { name: "project", tokens: projectTokens, detail: "instruction files" },
    {
      name: "messages",
      tokens: sum(users.map((node) => countText(node.irView.text) + countMedia(node))),
      detail: "from you and mh, with attachments",
    },
    {
      name: "answers",
      tokens: sum(answers.map(({ irView }) => countText(irView.text + (irView.toolCalls?.length ? JSON.stringify(irView.toolCalls) : "")))),
      detail: "from the model, with its tool calls",
    },
    { name: "results", tokens: sum(results.map(({ tokens }) => tokens)), detail: plural(results.length, "tool result") },
  ];
  const counted = sum(parts.map(({ tokens }) => tokens));
  const total = Math.max(measured, counted);
  return {
    total,
    parts: [
      ...parts,
      { name: "other", tokens: total - counted, detail: "the provider's own text, thinking, and rounding" },
    ].filter(({ tokens }) => tokens > 0),
    largest: results
      .filter(({ tokens }) => tokens > 0)
      .toSorted((left, right) => right.tokens - left.tokens)
      .slice(0, MAX_LARGEST),
  };
}
