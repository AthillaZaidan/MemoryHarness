import type { PermissionRule } from "../core/permission-rules.js";
import type { PermissionDecision, PermissionRequest } from "../core/types.js";
import type { InputController } from "./input.js";
import { isRich, style, type TermCaps } from "./ui/caps.js";
import { breathe, FRAME_MS, glow } from "./ui/motion.js";
import { renderDiff } from "./ui/diff-view.js";
import type { TrunkFrame } from "./ui/trunk.js";
import { displayWidth, escapeControls, stripAnsi, truncateWidth, wrapProse } from "./ui/width.js";

export interface PermissionPromptOptions {
  input: Pick<InputController, "isInteractive" | "ask" | "readKey" | "drain">;
  write: (text: string) => void;
  caps: TermCaps;
  signal?: AbortSignal;
  grants?: readonly PermissionRule[];
  frame?: TrunkFrame;
}

const LOOSE_FRAME: TrunkFrame = { spacer: "", fork: "", rail: "" };
const PLAIN_REASONS: ReadonlySet<string> = new Set(["Modify a workspace file", "Run a shell command"]);
const CHANGE_HEADER = /^(?:--- |\+\+\+ |@@ -1(?:,\d+)? \+1(?:,\d+)? @@$|@@ edit @@$)/;
const STYLED_LINE = /^((?:\x1b\[[\d;]*m)*)(.*?)((?:\x1b\[[\d;]*m)*)$/s;
const CANCEL_KEYS: ReadonlySet<string> = new Set(["\x03", "\x04", "\x1b"]);

const oneLine = (text: string): string => escapeControls(text).replaceAll("\n", " ");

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

function hang(text: string, bar: string, caps: TermCaps): string[] {
  const room = Math.max(8, caps.columns - 1 - displayWidth(bar));
  const [, open = "", content = "", close = ""] = STYLED_LINE.exec(text)!;
  return wrapProse(content, room)
    .split("\n")
    .map((line) => `${bar}${open}${line}${close}`);
}

function askPolitely(toolName: string): string {
  if (toolName === "edit_file") return "May I edit";
  if (toolName === "run_shell") return "May I run";
  return `May I use ${oneLine(toolName)}`;
}

function renderRichRequest(request: PermissionRequest, caps: TermCaps, { fork, rail }: TrunkFrame): string {
  const { toolName, target, reason, agent } = request;
  const bar = `${rail}${style(caps, "warning", "┃")} `;
  const [change = ""] = renderChange(request, caps);
  const [stat, ...diff] = change.split("\n");
  const targetLines = escapeControls(target).split("\n");
  const isInline = toolName === "edit_file" && targetLines.length === 1;
  const asker = agent ? `${escapeControls(agent)}: ` : "";
  const question = `${style(caps, "warning", "◆")} ${style(caps, ["bold", "warning"], `${asker}${askPolitely(toolName)}`)}`;
  const body = [
    ...(isInline ? [] : targetLines.map((line) => style(caps, "bold", line))),
    ...(reason && !PLAIN_REASONS.has(reason) ? [style(caps, "muted", oneLine(reason))] : []),
    ...diff.filter((line) => !CHANGE_HEADER.test(stripAnsi(line))),
  ];
  const mark = style(caps, ["bold", "warning"], "?");
  const head = isInline
    ? `${question} ${[...(request.preview ? [] : [style(caps, "bold", targetLines[0]!)]), stat].filter(Boolean).join(" ")}${mark}`
    : `${question}${mark}`;
  return [truncateWidth(`${fork}${head}`, caps.columns - 1), ...body.flatMap((line) => hang(line, bar, caps))].join("\n");
}

async function withPulse<T>(
  question: string,
  { write, caps }: Pick<PermissionPromptOptions, "write" | "caps">,
  run: () => Promise<T>,
): Promise<T> {
  if (!caps.motion || displayWidth(question) >= caps.columns) return run();
  const start = question.replace(/\x1b\[[\d;]*m❯\x1b\[39m $/, "");
  let frame = 0;
  const timer = setInterval(() => {
    frame += 1;
    write(`\r${start}${glow(caps, "ember", 0.3 + 0.7 * breathe(frame * 2), "❯")} `);
  }, FRAME_MS);
  try {
    return await run();
  } finally {
    clearInterval(timer);
  }
}

async function readDecision(
  question: string,
  { input, write, caps, signal, grants = [] }: PermissionPromptOptions,
): Promise<PermissionDecision> {
  const parse = (answer: string): PermissionDecision | undefined => parseDecision(answer, grants);
  if (!input.isInteractive) return parse((await input.ask(question, signal)) ?? "") ?? "deny";
  write(question);
  return withPulse(question, { write, caps }, async () => {
    for (;;) {
      const key = await input.readKey(signal);
      if (key === undefined || CANCEL_KEYS.has(key)) return "deny";
      const decision = parse(key);
      if (decision) return decision;
    }
  });
}

function describeGrants(grants: readonly PermissionRule[]): string[] {
  return grants.map(({ tool, pattern }) => (pattern === "*" ? `every ${oneLine(tool)}` : oneLine(pattern)));
}

function renderRichChoices(
  grants: readonly PermissionRule[],
  caps: TermCaps,
  { rail }: TrunkFrame,
): { notes: string; question: string } {
  const bar = `${rail}${style(caps, "warning", "┃")} `;
  const muted = (text: string): string => style(caps, "muted", text);
  const key = (name: string, text: string): string => `${style(caps, ["bold", "ember"], name)} ${text}`;
  const patterns = describeGrants(grants).join(", ");
  const build = (always: string): string =>
    `${rail}${style(caps, "warning", "╹")} ${[
      key("y", "yes"),
      key("s", "this session"),
      ...(patterns ? [key("p", always)] : []),
      key("n", "no"),
    ].join(muted("  "))} ${style(caps, "ember", "❯")} `;
  const full = build(`always here ${muted(patterns)}`);
  if (displayWidth(full) < caps.columns) return { notes: "", question: full };
  const notes = patterns
    ? `${hang(muted(`p would always allow here: ${patterns}`), bar, caps).join("\n")}\n`
    : "";
  return { notes, question: truncateWidth(build("always here"), caps.columns - 1, "") };
}

function describeChoices(
  request: PermissionRequest,
  grants: readonly PermissionRule[],
  caps: TermCaps,
): string {
  const scope = oneLine(request.grantScope ?? request.toolName);
  const patterns = describeGrants(grants);
  return [
    "Allow? [y] once",
    `[s] session (${scope})`,
    ...(patterns.length > 0 ? [`[p] always in this project (${patterns.join(", ")})`] : []),
    "[n] deny: ",
  ].join("  ");
}

export interface PermissionCard {
  lines: readonly string[];
  question: string;
  decide(key: string): PermissionDecision | undefined;
}

function parseDecision(answer: string, grants: readonly PermissionRule[]): PermissionDecision | undefined {
  const decision = parsePermissionAnswer(answer);
  return decision === "allow_project" && grants.length === 0 ? undefined : decision;
}

export function describePermission(
  request: PermissionRequest,
  grants: readonly PermissionRule[],
  caps: TermCaps,
): PermissionCard {
  const { notes, question } = renderRichChoices(grants, caps, LOOSE_FRAME);
  return {
    lines: `${renderRichRequest(request, caps, LOOSE_FRAME)}\n${notes}`.trimEnd().split("\n"),
    question: question.trimEnd(),
    decide: (key) => parseDecision(key, grants),
  };
}

function foldRequest(
  block: string,
  decision: PermissionDecision,
  { grants, caps, frame }: { grants: readonly PermissionRule[]; caps: TermCaps; frame: TrunkFrame },
): string {
  const lines = block.split("\n");
  const fits = lines.length < caps.rows && lines.every((line) => displayWidth(line) < caps.columns);
  const outcome = style(caps, decision === "deny" ? "warning" : "success", OUTCOMES[decision]);
  if (!fits) return `\r\x1b[J${frame.rail}${style(caps, "warning", "╹")} ${outcome}\n`;
  const erased = `\x1b[${lines.length - 1}A\r\x1b[J`;
  if (decision === "allow" || decision === "deny") return erased;
  const scope = decision === "allow_project" ? `  ${style(caps, "muted", describeGrants(grants).join(", "))}` : "";
  return `${erased}${truncateWidth(`${frame.fork}${style(caps, "success", "◆")} ${outcome}${scope}`, caps.columns - 1)}\n`;
}

export async function promptPermission(
  request: PermissionRequest,
  options: PermissionPromptOptions,
): Promise<PermissionDecision> {
  const { input, write, caps, signal, grants = [], frame = LOOSE_FRAME } = options;
  if (signal?.aborted) return "deny";
  const isFramed = isRich(caps) && input.isInteractive;
  const choices = isFramed
    ? renderRichChoices(grants, caps, frame)
    : { notes: "", question: describeChoices(request, grants, caps) };
  const block = isFramed ? `${renderRichRequest(request, caps, frame)}\n${choices.notes}` : "";
  write(isFramed ? `${frame.spacer}${block}` : `${renderPermissionRequest(request, caps)}\n`);
  await input.drain();
  if (signal?.aborted) return "deny";
  const answer = await readDecision(choices.question, options);
  const decision = signal?.aborted ? "deny" : answer;
  if (isFramed) write(foldRequest(block, decision, { grants, caps, frame }));
  else if (input.isInteractive) {
    write(`${style(caps, decision === "deny" ? "warning" : "success", OUTCOMES[decision])}\n`);
  }
  return decision;
}
