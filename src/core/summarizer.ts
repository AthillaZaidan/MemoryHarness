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
const MAX_FOCUS_CHARS = 2_000;
const MAX_FILES = 100;
const MAX_FILE_CHARS = 400;
const OMITTED_FILES = /^- \(\d+ earlier files omitted\)$/;
const FILES_READ_TITLE = "Files read";
const FILES_MODIFIED_TITLE = "Files modified";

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
  return (
    body
      .join("\n")
      .replace(/\r\n?/g, "\n") + "\n"
  );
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

export interface FileActivity {
  read: string[];
  modified: string[];
}

function splitCarriedSummary(root: ContextNode | undefined): { text: string; files: FileActivity } {
  const files: FileActivity = { read: [], modified: [] };
  if (!root || root.parentId !== null || root.epoch <= 1) return { text: "", files };
  const kept: string[] = [];
  let target: string[] | undefined;
  for (const line of root.irView.text.split("\n")) {
    if (line === `${FILES_READ_TITLE}:`) target = files.read;
    else if (line === `${FILES_MODIFIED_TITLE}:`) target = files.modified;
    else if (target && line.startsWith("- ")) {
      if (!OMITTED_FILES.test(line)) target.push(line.slice(2));
    } else if (!target || line !== "(none)") {
      target = undefined;
      kept.push(line);
    }
  }
  return { text: kept.join("\n"), files };
}

export function collectFileActivity(
  nodes: readonly ContextNode[],
  earlier: FileActivity = { read: [], modified: [] },
): FileActivity {
  const read = new Set(earlier.read);
  const modified = new Set(earlier.modified);
  const touch = (files: Set<string>, file: string): void => {
    files.delete(file);
    files.add(file);
  };
  const failed = new Set(
    nodes.flatMap((node) =>
      (node.irView.toolResults ?? []).filter((item) => item.isError).map((item) => item.toolUseId),
    ),
  );
  for (const { id, name, args } of nodes.flatMap((node) => node.irView.toolCalls ?? [])) {
    const file = args["path"];
    if (typeof file !== "string" || !file || failed.has(id)) continue;
    if (name === "read_file") touch(read, file);
    if (name === "edit_file") touch(modified, file);
  }
  return { read: [...read].filter((file) => !modified.has(file)), modified: [...modified] };
}

function summarizeFiles(files: readonly string[]): string[] {
  const kept = files.slice(-MAX_FILES);
  const omitted = files.length - kept.length;
  return [
    ...(omitted > 0 ? [`- (${omitted} earlier files omitted)`] : []),
    ...kept.map((file) => `- ${truncateText(file.replace(/[\r\n]+/g, " "), MAX_FILE_CHARS)}`),
  ];
}

export interface EpochSummaryOptions {
  focus?: string;
  fileNodes?: readonly ContextNode[];
}

export function summarizeEpochDeterministic(
  nodes: readonly ContextNode[],
  epochArtifactRef: string,
  foldSummaries: readonly string[],
  negativeMemory: readonly string[],
  options: EpochSummaryOptions = {},
): string {
  const previous = splitCarriedSummary(nodes[0]);
  const files = collectFileActivity(options.fileNodes ?? nodes, previous.files);
  const focus = options.focus?.trim();
  const carried = previous.text
    ? section("Carried forward from the previous epoch", [
        truncateText(previous.text, MAX_CARRIED_CHARS),
      ])
    : [];
  const latestResults = nodes.findLast((node) => node.irView.toolResults?.length)?.irView
    .toolResults;
  return [
    `Context compacted. Full earlier transcript: unfold({ ref: "${epochArtifactRef}" })`,
    ...(focus
      ? section("Focus requested for this summary", [truncateText(focus, MAX_FOCUS_CHARS)])
      : []),
    ...carried,
    ...section("User messages", summarizeUserMessages(nodes)),
    ...section("Branch findings", summarizeLedger(foldSummaries)),
    ...section("Rejected approaches", summarizeLedger(negativeMemory)),
    ...section("Commands run", listCommands(nodes)),
    ...section(FILES_READ_TITLE, summarizeFiles(files.read)),
    ...section(FILES_MODIFIED_TITLE, summarizeFiles(files.modified)),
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
