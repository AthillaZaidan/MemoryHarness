import { RENDERER_VERSION, type ContextNode, type ToolCall, type ToolResult } from "./types.js";

const MAX_COMMANDS = 20;
const MAX_COMMAND_CHARS = 200;
const MAX_ASSISTANT_CHARS = 2_000;
const MAX_LATEST_USER_CHARS = 16_000;
const MAX_USER_CHARS = 1_000;
const MAX_USER_MESSAGES = 20;
const MAX_CARRIED_CHARS = 4_000;
const MAX_LEDGER_ITEMS = 20;
const MAX_LEDGER_CHARS = 1_500;
const MAX_RESULT_CHARS = 1_000;

export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}… [${text.length - end} chars omitted]`;
}

function isSpilledOutput(result: ToolResult): boolean {
  const refs = result.artifactRefs ?? [];
  return refs.length > 0 && refs.every((ref) => ref.startsWith("out_"));
}

function describeOutcome(result: ToolResult): string {
  const parts = [result.isError ? "error" : "ok"];
  if (result.exitCode !== undefined) parts.push(`exit=${result.exitCode}`);
  if (result.artifactRefs?.length) parts.push(`refs=${result.artifactRefs.join(",")}`);
  return parts.join(" ");
}

function renderNode(node: ContextNode): string[] {
  const lines = [`[${node.nodeId}] ${node.role}`];
  if (node.irView.text) lines.push(node.irView.text);
  for (const call of node.irView.toolCalls ?? []) {
    lines.push(`tool_call ${call.id} ${call.name} ${JSON.stringify(call.args)}`);
  }
  for (const result of node.irView.toolResults ?? []) {
    lines.push(`tool_result ${result.toolUseId} ${describeOutcome(result)}`);
    lines.push(
      isSpilledOutput(result)
        ? `[output stored in ${result.artifactRefs!.join(", ")}]`
        : result.content,
    );
  }
  return lines;
}

export function renderNodesAsBranchText(
  nodes: readonly ContextNode[],
  rendererVersion: number = RENDERER_VERSION,
): string {
  if (rendererVersion !== RENDERER_VERSION) {
    throw new Error(`Unsupported renderer version: ${rendererVersion}`);
  }
  const body = [`rendererVersion=${rendererVersion} nodes=${nodes.length}`];
  for (const node of nodes) body.push(...renderNode(node));
  return body
    .join("\n")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line, index) => `L${index + 1}: ${line}\n`)
    .join("");
}

function listCommands(nodes: readonly ContextNode[]): string[] {
  const results = new Map<string, ToolResult>();
  const calls: ToolCall[] = [];
  for (const node of nodes) {
    for (const result of node.irView.toolResults ?? []) results.set(result.toolUseId, result);
    calls.push(...(node.irView.toolCalls ?? []));
  }
  const commands = calls
    .filter((call) => call.name === "run_shell")
    .map((call) => {
      const result = results.get(call.id);
      const command = truncateText(String(call.args["command"] ?? ""), MAX_COMMAND_CHARS);
      return `- ${JSON.stringify(command)} ${result ? describeOutcome(result) : "no recorded outcome"}`;
    });
  const omitted = commands.length - MAX_COMMANDS;
  return omitted > 0
    ? [`- (${omitted} earlier commands omitted)`, ...commands.slice(-MAX_COMMANDS)]
    : commands;
}

function lastAssistantText(nodes: readonly ContextNode[]): string {
  const node = nodes.findLast((item) => item.role === "assistant" && item.irView.text.trim());
  return node ? truncateText(node.irView.text.trim(), MAX_ASSISTANT_CHARS) : "(none)";
}

function section(title: string, lines: readonly string[]): string[] {
  return [`${title}:`, ...(lines.length > 0 ? lines : ["(none)"])];
}

export function summarizeBranchDeterministic(
  nodes: readonly ContextNode[],
  filesChanged: readonly string[] | "unknown",
  diffRef: string | undefined,
  branchRef: string,
): string {
  const files = filesChanged === "unknown" ? ["unknown"] : filesChanged.map((file) => `- ${file}`);
  return [
    "Deterministic branch summary",
    `branchRef: ${branchRef}`,
    ...section("Commands run", listCommands(nodes)),
    ...section("Files changed during the branch (NOT reverted)", files),
    `diffArtifactRef: ${diffRef ?? "(none)"}`,
    ...section("Last assistant text", [lastAssistantText(nodes)]),
  ].join("\n");
}

function summarizeUserMessages(nodes: readonly ContextNode[]): string[] {
  const messages = nodes
    .filter(
      (node) =>
        node.role === "user" &&
        node.irView.text.trim() !== "" &&
        !(node.parentId === null && node.epoch > 1),
    )
    .map((node) => node.irView.text.trim());
  const latest = messages.pop();
  if (latest === undefined) return [];
  const first = messages.shift();
  const middle = messages.slice(-(MAX_USER_MESSAGES - 2));
  const omitted = messages.length - middle.length;
  return [
    ...(first === undefined ? [] : [`- ${truncateText(first, MAX_LATEST_USER_CHARS)}`]),
    ...(omitted > 0 ? [`- (${omitted} messages omitted)`] : []),
    ...middle.map((text) => `- ${truncateText(text, MAX_USER_CHARS)}`),
    `- (latest) ${truncateText(latest, MAX_LATEST_USER_CHARS)}`,
  ];
}

function summarizeLedger(items: readonly string[]): string[] {
  const kept = items.slice(-MAX_LEDGER_ITEMS);
  const omitted = items.length - kept.length;
  return [
    ...(omitted > 0 ? [`- (${omitted} earlier entries omitted)`] : []),
    ...kept.map((item) => `- ${truncateText(item, MAX_LEDGER_CHARS)}`),
  ];
}

export function summarizeEpochDeterministic(
  nodes: readonly ContextNode[],
  epochArtifactRef: string,
  foldSummaries: readonly string[],
  negativeMemory: readonly string[],
): string {
  const root = nodes[0];
  const carried =
    root && root.parentId === null && root.epoch > 1
      ? section("Carried forward from the previous epoch", [
          truncateText(root.irView.text, MAX_CARRIED_CHARS),
        ])
      : [];
  const latestResults = nodes.findLast((node) => node.irView.toolResults?.length)?.irView
    .toolResults;
  return [
    `Context compacted. Full earlier transcript: unfold({ ref: "${epochArtifactRef}" })`,
    ...carried,
    ...section("User messages", summarizeUserMessages(nodes)),
    ...section("Branch findings", summarizeLedger(foldSummaries)),
    ...section("Rejected approaches", summarizeLedger(negativeMemory)),
    ...section("Commands run", listCommands(nodes)),
    ...section("Last assistant text", [lastAssistantText(nodes)]),
    ...section(
      "Latest tool results",
      (latestResults ?? []).map(
        (result) =>
          `- ${result.toolUseId} ${describeOutcome(result)}\n${truncateText(result.content, MAX_RESULT_CHARS)}`,
      ),
    ),
  ].join("\n");
}
