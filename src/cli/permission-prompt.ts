import type { PermissionRule } from "../core/permission-rules.js";
import type { PermissionDecision, PermissionRequest } from "../core/types.js";
import type { InputController } from "./input.js";
import { style, type TermCaps } from "./ui/caps.js";
import { renderDiff } from "./ui/diff-view.js";
import { escapeControls } from "./ui/width.js";

export interface PermissionPromptOptions {
  input: Pick<InputController, "isInteractive" | "ask" | "readKey" | "drain">;
  write: (text: string) => void;
  caps: TermCaps;
  signal?: AbortSignal;
  grants?: readonly PermissionRule[];
}

const CANCEL_KEYS: ReadonlySet<string> = new Set(["\x03", "\x04", "\x1b"]);

const OUTCOMES: Readonly<Record<PermissionDecision, string>> = {
  allow: "allowed once",
  allow_session: "allowed for this session",
  allow_project: "always allowed in this project",
  deny: "denied",
};

export function parsePermissionAnswer(answer: string): PermissionDecision | undefined {
  switch (answer.trim().toLowerCase()) {
    case "y":
    case "yes":
      return "allow";
    case "s":
    case "session":
    case "a":
    case "always":
      return "allow_session";
    case "p":
    case "project":
      return "allow_project";
    case "n":
    case "no":
      return "deny";
    default:
      return undefined;
  }
}

function indent(text: string): string {
  return escapeControls(text)
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n");
}

function signLines(sign: string, value: unknown): string[] {
  return typeof value === "string" && value
    ? value.replace(/\n$/, "").split("\n").map((line) => `${sign}${line}`)
    : [];
}

function renderChange({ preview, toolName, args, target }: PermissionRequest, caps: TermCaps) {
  if (preview) return [renderDiff(preview, { caps, title: target })];
  if (toolName !== "edit_file") return [];
  const lines = [...signLines("-", args["oldString"]), ...signLines("+", args["newString"])];
  return lines.length > 0 ? [renderDiff(["@@ edit @@", ...lines].join("\n"), { caps })] : [];
}

export function renderPermissionRequest(request: PermissionRequest, caps: TermCaps): string {
  const { toolName, target, reason, agent } = request;
  return [
    `${style(caps, ["bold", "warning"], "Permission needed")} ${style(caps, "bold", escapeControls(toolName).replaceAll("\n", " "))}`,
    indent(target),
    ...(agent ? [style(caps, "muted", indent(`agent: ${agent}`))] : []),
    ...(reason ? [style(caps, "muted", indent(`reason: ${reason}`))] : []),
    ...renderChange(request, caps),
  ].join("\n");
}

async function readDecision(
  question: string,
  { input, write, signal, grants = [] }: PermissionPromptOptions,
): Promise<PermissionDecision> {
  const parse = (answer: string): PermissionDecision | undefined => {
    const decision = parsePermissionAnswer(answer);
    return decision === "allow_project" && grants.length === 0 ? undefined : decision;
  };
  if (!input.isInteractive) return parse((await input.ask(question, signal)) ?? "") ?? "deny";
  write(question);
  for (;;) {
    const key = await input.readKey(signal);
    if (key === undefined || CANCEL_KEYS.has(key)) return "deny";
    const decision = parse(key);
    if (decision) return decision;
  }
}

const oneLine = (text: string): string => escapeControls(text).replaceAll("\n", " ");

function describeChoices(request: PermissionRequest, grants: readonly PermissionRule[]): string {
  const scope = oneLine(request.grantScope ?? request.toolName);
  const patterns = grants.map(({ tool, pattern }) =>
    pattern === "*" ? oneLine(tool) : oneLine(pattern),
  );
  return [
    "Allow? [y] once",
    `[s] session (${scope})`,
    ...(patterns.length > 0 ? [`[p] always in this project (${patterns.join(", ")})`] : []),
    "[n] deny: ",
  ].join("  ");
}

export async function promptPermission(
  request: PermissionRequest,
  options: PermissionPromptOptions,
): Promise<PermissionDecision> {
  const { input, write, caps, signal, grants = [] } = options;
  if (signal?.aborted) return "deny";
  write(`${renderPermissionRequest(request, caps)}\n`);
  await input.drain();
  if (signal?.aborted) return "deny";
  const answer = await readDecision(describeChoices(request, grants), options);
  const decision = signal?.aborted ? "deny" : answer;
  if (input.isInteractive) {
    write(`${style(caps, decision === "deny" ? "warning" : "success", OUTCOMES[decision])}\n`);
  }
  return decision;
}
