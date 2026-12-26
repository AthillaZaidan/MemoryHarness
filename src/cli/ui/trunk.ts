import type { LaneEvent, ToolCall, ToolResult, Warmth } from "../../core/types.js";
import { style, type StyleName, type TermCaps } from "./caps.js";
import { describeToolCall, formatDuration, type BranchEvent, type ToolResultCard } from "./cards.js";
import { countDiff, renderDiffStat } from "./diff-view.js";
import { breathe, easeOut, glow, type Hue, renderEmber, renderSap, renderWave, shimmer } from "./motion.js";
import { describeTightLimit, formatCost, type FooterState } from "./footer.js";
import { displayWidth, escapeControls, expandTabs, sanitizeLine, sanitizeText, truncateWidth, wrapProse } from "./width.js";

const MAX_WIDTH = 100;
const VERB_WIDTH = 7;
const OUTPUT_LINES = 3;
const ERROR_LINES = 8;
const DIFF_LINES = 8;
const SHOWN_DURATION_MS = 1_000;
export const SHOWN_THOUGHT_MS = 2_000;
export const MAX_THOUGHT_CHARS = 4_000;
const METER_CELLS = 10;
const MAX_PATH_WIDTH = 48;

interface Verb {
  text: string;
  color: StyleName;
}

const LOOK = "frost";
const CHANGE = "warning";
const RUN = "bough";
const TALK = "success";

const VERBS: Readonly<Record<string, Verb>> = {
  read_file: { text: "read", color: LOOK },
  grep: { text: "grep", color: LOOK },
  glob: { text: "find", color: LOOK },
  unfold: { text: "recall", color: LOOK },
  websearch: { text: "search", color: LOOK },
  webfetch: { text: "fetch", color: LOOK },
  mcp_resource: { text: "data", color: LOOK },
  shell_output: { text: "watch", color: LOOK },
  edit_file: { text: "edit", color: CHANGE },
  run_shell: { text: "shell", color: RUN },
  execute: { text: "script", color: RUN },
  shell_stop: { text: "stop", color: RUN },
  agent: { text: "agent", color: TALK },
  agent_send: { text: "tell", color: TALK },
  agent_wait: { text: "wait", color: TALK },
  agent_stop: { text: "stop", color: TALK },
  question: { text: "ask", color: TALK },
  skill: { text: "skill", color: TALK },
  session: { text: "mh", color: TALK },
};

const PHASES: Readonly<Record<string, string>> = { responding: "writing" };
const HUES: Readonly<Partial<Record<StyleName, Hue>>> = { frost: "frost", bough: "bough", success: "leaf" };
const SHOOT_CELLS = 14;
const SHOOT_GROWTH_MS = 700;
const WAVE_OPENING_MS = 900;
const MAX_QUEUED_LINES = 2;
const SAP_WIDTH = 8;

const COUNTED_TOOLS: ReadonlySet<string> = new Set(["read_file", "grep", "glob", "unfold"]);
const PREVIEWED_TOOLS: ReadonlySet<string> = new Set(["run_shell", "execute", "shell_output"]);

export function friendlyModel(modelId: string): string {
  return sanitizeLine(modelId)
    .replace(/^claude-/, "")
    .replace(/-\d{8}$/, "")
    .replace(/(\d)-(\d+)(?=-|$)/, "$1.$2")
    .replaceAll("-", " ");
}

export function heatStyle(warmth: Warmth | undefined): StyleName {
  if (warmth === "likely_warm") return "ember";
  return warmth === "likely_cold" ? "frost" : "muted";
}

export function describeActivity(toolName: string): string {
  return VERBS[toolName]?.text ?? sanitizeLine(toolName);
}

export function stepColor(toolName: string): StyleName {
  return VERBS[toolName]?.color ?? "accent";
}

export interface LiveWork {
  phase: string;
  since: number;
  now: number;
  thought?: string;
  tools: readonly { name: string; target: string; startedAt: number }[];
  agents: readonly { id: string; activity: string; startedAt: number }[];
}

export function summarizeThought(text: string): string {
  const heading = [...text.matchAll(/^\s*(?:\*\*([^*\n]+)\*\*|#{1,6} +(.+?))\s*$/gm)].at(-1);
  const whole = /^[^]*(?:\n|[.!?](?=\s))/.exec(text)?.[0] ?? "";
  const sentence = whole.split(/\n+|(?<=[.!?])\s+/).findLast((part) => part.trim());
  return sanitizeLine((heading?.[1] ?? heading?.[2] ?? sentence ?? "").replace(/[*`]/g, "").trim());
}

function describeSeconds(ms: number): string {
  return ms >= SHOWN_DURATION_MS ? formatDuration(Math.floor(ms / 1_000) * 1_000).replace(".0s", "s") : "";
}

type EventOf<T extends LaneEvent["type"]> = Extract<LaneEvent, { type: T }>;
type LastShown = "prompt" | "step" | "text";

export interface TrunkOptions {
  caps: TermCaps;
  heat: StyleName;
  isInBranch?: boolean;
}

export interface TrunkFrame {
  spacer: string;
  fork: string;
  rail: string;
}

export class Trunk {
  private readonly options: TrunkOptions;
  private last: LastShown = "prompt";
  private isInBranch: boolean;

  constructor(options: TrunkOptions) {
    this.options = options;
    this.isInBranch = options.isInBranch ?? false;
  }

  copy(): Trunk {
    const twin = new Trunk({ ...this.options, isInBranch: this.isInBranch });
    twin.last = this.last;
    return twin;
  }

  get hue(): Hue {
    if (this.isInBranch) return "bough";
    return this.options.heat === "frost" ? "frost" : "ember";
  }

  live({ phase, since, now, thought = "", tools, agents }: LiveWork, frame: number): string[] {
    const { caps } = this.options;
    const spacer = this.last === "step" ? [] : [this.rail()];
    const helpers = agents.map(({ id, activity, startedAt }) => ({
      verb: id,
      hue: "bough" as const,
      target: sanitizeLine(activity),
      startedAt,
    }));
    const calls = tools
      .filter(({ name }) => helpers.length === 0 || !name.startsWith("agent"))
      .map(({ name, target, startedAt }) => {
        const { text, color } = VERBS[name] ?? { text: sanitizeLine(name), color: "accent" as const };
        return { verb: text, hue: HUES[color] ?? ("ember" as const), target, startedAt };
      });
    const work = [...calls, ...helpers];
    if (work.length > 0) {
      const lines = work.map(({ verb, hue, target, startedAt }, index) => {
        const isFocus = index === work.length - 1;
        const word = verb.padEnd(VERB_WIDTH);
        const head = `${this.fork("├─")} ${isFocus ? shimmer(caps, hue, frame, word) : glow(caps, hue, 0.6, word)}`;
        const seconds = this.muted(describeSeconds(now - startedAt).padStart(4));
        return this.spread(head, target, isFocus ? `${renderSap(caps, hue, frame, SAP_WIDTH)} ${seconds}` : seconds);
      });
      return [...spacer, ...lines];
    }
    const elapsed = now - since;
    const isThinking = phase === "thinking";
    const cells = isThinking ? SHOOT_CELLS : Math.max(1, Math.round(SHOOT_CELLS * easeOut(elapsed / SHOOT_GROWTH_MS)));
    const stem = isThinking
      ? renderWave(caps, this.hue, frame, cells, easeOut(elapsed / WAVE_OPENING_MS))
      : renderSap(caps, this.hue, frame, SHOOT_CELLS, cells);
    const shoot = `${this.fork("├")}${stem}${glow(caps, this.hue, breathe(frame), "●")}${" ".repeat(SHOOT_CELLS - cells)}`;
    const label = PHASES[phase] ?? sanitizeLine(phase);
    const word = isThinking ? shimmer(caps, this.hue, frame, label) : this.muted(label);
    const rest = [describeSeconds(elapsed), isThinking ? thought : ""].filter(Boolean).join("  ");
    return [...spacer, this.fit(`${shoot} ${word}${rest ? `  ${this.muted(rest)}` : ""}`)];
  }

  beginText(): string {
    const spacer = this.rail();
    this.last = "text";
    return spacer;
  }

  frame(): TrunkFrame {
    const spacer = this.last === "step" ? "" : `${this.rail()}\n`;
    this.last = "step";
    return { spacer, fork: this.fork("├─"), rail: `${this.fork("│ ")} ` };
  }

  step(card: ToolResultCard): string {
    const { toolCall, toolResult, durationMs = 0 } = card;
    const name = toolCall?.name ?? "tool";
    const verb = VERBS[name] ?? { text: sanitizeLine(name), color: "accent" as const };
    const isDenied = toolResult.isError && /permission denied/i.test(toolResult.content.slice(0, 200));
    const meta = [
      ...this.describeOutcome(card, isDenied),
      ...(durationMs >= SHOWN_DURATION_MS ? [this.muted(formatDuration(durationMs))] : []),
      ...(toolResult.artifactRefs ?? []).map((ref) => this.paint("accent", sanitizeLine(ref))),
    ].join("  ");
    const head = `${this.fork("├─")} ${this.paint(verb.color, verb.text.padEnd(VERB_WIDTH))}`;
    const target = toolCall ? describeToolCall(toolCall) : "";
    return this.block([
      this.spread(head, target, meta),
      ...(isDenied ? [] : this.preview(name, toolCall, toolResult)),
    ]);
  }

  branch(event: BranchEvent, goal?: string): string {
    const { action, exit, branchId, renderedRef } = event;
    const id = sanitizeLine(branchId);
    if (action === "open") {
      const line = `${this.trunk("├─")}${this.bough("╮")} ${this.bough(id)} ${sanitizeLine(goal ?? "")}`;
      const lines = this.block([this.fit(line)]);
      this.isInBranch = true;
      return lines;
    }
    if (action === "pause") {
      return this.block([`${this.trunk("│ ")}${this.paint("warning", `‖ ${id} paused`)}`]);
    }
    this.isInBranch = false;
    if (exit === "discard") {
      const note = this.muted("dead end, kept out of your context");
      return this.block([
        this.fit(`${this.trunk("├─")}${this.bough("╳")} ${this.bough(id)} ${this.paint("warning", "discarded")}  ${note}`),
      ]);
    }
    const word = exit === "inline" ? "merged whole" : "folded into a summary";
    const ref = renderedRef && renderedRef !== branchId ? `  ${this.paint("accent", sanitizeLine(renderedRef))}` : "";
    return this.block([
      this.fit(`${this.trunk("├─")}${this.bough("╯")} ${this.bough(id)} ${this.paint("success", word)}${ref}`),
    ]);
  }

  thought(elapsedMs: number, text: string): string {
    const head = `${this.fork("├─")} ${this.muted("think".padEnd(VERB_WIDTH))}`;
    return this.block([this.spread(head, text && this.muted(text), this.muted(formatDuration(elapsedMs)))]);
  }

  note(text: string, color: StyleName = "accent"): string {
    return this.block([this.fit(`${this.fork("├─")}${this.paint(color, "◆")} ${sanitizeLine(text)}`)]);
  }

  steer(text: string): string {
    return this.block([this.fit(`${this.fork("├─")}${this.paint("ember", "❯")} ${sanitizeLine(text)}`)]);
  }

  problem({ message, retryable }: EventOf<"error">): string {
    const color = retryable ? "warning" : "error";
    const [first = "", ...rest] = sanitizeText(message).trimEnd().split("\n");
    const label = retryable ? "retrying after" : "";
    return this.block([
      `${this.fork("├─")}${this.paint(color, `✗ ${[label, first].filter(Boolean).join(" ")}`)}`,
      ...rest.map((line) => `${this.fork("│ ")}  ${this.paint(color, line)}`),
    ]);
  }

  private describeOutcome({ toolCall, toolResult, exitCode }: ToolResultCard, isDenied: boolean): string[] {
    if (isDenied) return [this.paint("warning", "not allowed")];
    const code = exitCode ?? toolResult.exitCode;
    if (toolResult.isError) {
      return [this.paint("error", code === undefined ? "✗ failed" : `✗ exit ${code}`)];
    }
    if (toolCall?.name === "edit_file") return [renderDiffStat(this.options.caps, countEdit(toolCall))];
    if (!toolCall || !COUNTED_TOOLS.has(toolCall.name)) return [this.paint("success", "✓")];
    const lines = countOutputLines(toolResult, splitLines(toolResult.content).length);
    return [this.muted(`${lines} line${lines === 1 ? "" : "s"}`)];
  }

  private preview(name: string, call: ToolCall | undefined, result: ToolResult): string[] {
    const { content, isError } = result;
    if (!isError && name === "edit_file") {
      return call ? this.previewEdit(call) : [];
    }
    if (!isError && !PREVIEWED_TOOLS.has(name)) return [];
    const all = splitLines(content.replace(/\n?\[exit code \d+\]\s*$/, ""));
    const shown = all.slice(isError ? -ERROR_LINES : -OUTPUT_LINES);
    const hidden = countOutputLines(result, all.length) - shown.length;
    const color = isError ? "error" : "muted";
    return [
      ...(hidden > 0 ? [this.muted(`… ${hidden} earlier line${hidden === 1 ? "" : "s"}`)] : []),
      ...shown.map((line) => (isError ? line : this.muted(line))),
    ].map((line) => this.aside(line, color));
  }

  private previewEdit({ args }: ToolCall): string[] {
    const signed = editLines(args);
    const hidden = signed.length - DIFF_LINES;
    return [
      ...signed
        .slice(0, DIFF_LINES)
        .map((line) => this.aside(this.paint(line.startsWith("+") ? "success" : "error", line), "muted")),
      ...(hidden > 0 ? [this.aside(this.muted(`… ${hidden} more`), "muted")] : []),
    ];
  }

  private aside(line: string, color: StyleName): string {
    return this.fit(`${this.fork("│ ")} ${" ".repeat(VERB_WIDTH)}${this.paint(color, "┆")} ${line}`);
  }

  private block(lines: readonly string[]): string {
    const spacer = this.last === "step" ? [] : [this.rail()];
    this.last = "step";
    return [...spacer, ...lines].join("\n");
  }

  private rail(): string {
    return this.fork("│");
  }

  private fork(shape: string): string {
    return this.isInBranch ? `${this.trunk("│ ")}${this.bough(shape)}` : this.trunk(shape);
  }

  private spread(head: string, target: string, meta: string): string {
    const width = this.width;
    const room = Math.max(4, width - displayWidth(head) - displayWidth(meta) - 2);
    const text = truncateWidth(target, room, "…");
    const gap = " ".repeat(Math.max(1, width - displayWidth(head) - displayWidth(text) - displayWidth(meta)));
    return truncateWidth(`${head}${text}${gap}${meta}`, width, "…");
  }

  private get width(): number {
    return Math.min(MAX_WIDTH, this.options.caps.columns - 1);
  }

  private fit(line: string): string {
    return truncateWidth(line, this.width, "…");
  }

  private paint(color: StyleName, text: string): string {
    return style(this.options.caps, color, text);
  }

  private muted(text: string): string {
    return this.paint("muted", text);
  }

  private trunk(shape: string): string {
    return this.paint(this.options.heat, shape);
  }

  private bough(text: string): string {
    return this.paint("bough", text);
  }
}

function splitLines(content: string): string[] {
  const text = expandTabs(sanitizeText(content)).trimEnd();
  return text ? text.split("\n") : [];
}

function countOutputLines({ lines = 0 }: ToolResult, visible: number): number {
  return lines > visible + 1 ? lines : visible;
}

function editLines(args: ToolCall["args"]): string[] {
  const sign = (mark: string, value: unknown): string[] =>
    typeof value === "string" && value
      ? expandTabs(escapeControls(value.replace(/\n$/, "")))
          .split("\n")
          .map((line) => `${mark} ${line}`)
      : [];
  const removed = sign("-", args["oldString"]);
  const added = sign("+", args["newString"]);
  let start = 0;
  while (start < removed.length && removed[start]!.slice(1) === added[start]?.slice(1)) start += 1;
  let end = 0;
  while (
    end < removed.length - start &&
    end < added.length - start &&
    removed.at(-1 - end)!.slice(1) === added.at(-1 - end)!.slice(1)
  ) {
    end += 1;
  }
  return [...removed.slice(start, removed.length - end), ...added.slice(start, added.length - end)];
}

function countEdit({ args }: ToolCall) {
  return countDiff(editLines(args).join("\n"));
}

export function renderTypedAhead(
  { lines, draft }: { lines: readonly string[]; draft: string },
  hints: readonly string[],
  caps: TermCaps,
): string[] {
  const muted = (text: string): string => style(caps, "muted", text);
  const width = Math.min(MAX_WIDTH, caps.columns - 1);
  const hidden = lines.length - MAX_QUEUED_LINES;
  const rows = [
    ...lines.slice(-MAX_QUEUED_LINES).map((line) => `${muted("❯")} ${muted(sanitizeLine(line))}`),
    ...(hidden > 0 ? [muted(`  and ${hidden} more waiting`)] : []),
    ...(draft ? [`${style(caps, "ember", "❯")} ${sanitizeLine(draft)}${style(caps, "ember", "▏")}`] : []),
  ];
  const shown = rows.length > 0 ? rows : hints.length > 0 ? [`  ${muted(hints.join("   "))}`] : [];
  return shown.map((row) => truncateWidth(row, width, "…"));
}

export interface TrunkFooterState extends FooterState {
  elapsedMs: number;
}

export function renderBar(caps: TermCaps, ratio: number, color: StyleName): string {
  const filled = Math.max(ratio > 0 ? 1 : 0, Math.round(ratio * METER_CELLS));
  return `${style(caps, color, "━".repeat(filled))}${style(caps, "muted", "╌".repeat(METER_CELLS - filled))} ${Math.round(ratio * 100)}%`;
}

export function renderMeter(caps: TermCaps, tokens: number, budget: number, color: StyleName): string {
  const ratio = budget > 0 ? Math.min(1, Math.max(0, tokens / budget)) : 0;
  const shade = ratio >= 0.9 ? "error" : ratio >= 0.7 ? "warning" : color;
  return renderBar(caps, ratio, shade);
}

export function describeWarmth({ warmth, warmRemainingMs }: Pick<FooterState, "warmth" | "warmRemainingMs">): string | undefined {
  if (warmth === "likely_cold") return "cold";
  if (warmth !== "likely_warm") return undefined;
  if (warmRemainingMs === undefined) return "warm";
  const minutes = Math.floor(warmRemainingMs / 60_000);
  return minutes < 1 ? "warm <1m" : `warm ${minutes}m`;
}

export function renderTrunkFooter(state: TrunkFooterState, caps: TermCaps): string {
  const { elapsedMs, pausedBranchId, runningAgents = 0, queuedAgents = 0 } = state;
  const heat = heatStyle(state.warmth);
  const muted = (text: string): string => style(caps, "muted", text);
  const warmth = describeWarmth(state);
  const limit = describeTightLimit(state);
  const parts = [
    renderMeter(caps, state.contextTokens, state.contextBudgetTokens, heat),
    warmth && style(caps, heat, warmth),
    state.costUsd === undefined ? undefined : muted(formatCost(state.costUsd, state.laneKind)),
    muted(formatDuration(elapsedMs)),
  ].filter((part): part is string => Boolean(part));
  const alerts = [
    state.planMode && style(caps, "accent", "[PLAN]"),
    limit && style(caps, "warning", limit),
    pausedBranchId && style(caps, "warning", `‖ ${sanitizeLine(pausedBranchId)} paused`),
    runningAgents > 0 && style(caps, "success", `${runningAgents} agent${runningAgents === 1 ? "" : "s"} working${queuedAgents > 0 ? `, ${queuedAgents} queued` : ""}`),
  ].filter((part): part is string => Boolean(part));
  const width = Math.min(MAX_WIDTH, caps.columns - 1);
  const head = style(caps, heat, "╰─");
  const render = (): string => [head, [...parts, ...alerts].join("  ")].join(" ");
  while (parts.length > 1 && displayWidth(render()) > width) parts.pop();
  return truncateWidth(`${render()}`, width, "…");
}

export interface TrunkPromptState {
  modelId: string;
  warmth?: Warmth;
  mode?: string;
  pausedBranchId?: string;
}

export function renderTrunkPrompt({ modelId, warmth, mode, pausedBranchId }: TrunkPromptState, caps: TermCaps): string {
  return [
    style(caps, heatStyle(warmth), "◉"),
    style(caps, "bold", friendlyModel(modelId)),
    ...(mode ? [style(caps, "warning", mode)] : []),
    ...(pausedBranchId ? [style(caps, "bough", `╮ ${sanitizeLine(pausedBranchId)}`)] : []),
    style(caps, "ember", "❯ "),
  ].join(" ");
}

export function renderLivePrompt(
  state: TrunkPromptState & { remaining?: number },
  caps: TermCaps,
  frame: number,
): string {
  const { remaining } = state;
  const bud = remaining === undefined ? glow(caps, "leaf", frame < 0 ? 0.6 : 0.3 + 0.6 * breathe(frame), "◉") : renderEmber(caps, remaining, frame, "◉");
  return `${bud}${renderTrunkPrompt(state, caps).replace(/^[^◉]*◉(?:\x1b\[39m)?/, "")}`;
}

export function shortenPath(directory: string): string {
  if (displayWidth(directory) <= MAX_PATH_WIDTH) return directory;
  return `…/${directory.split("/").slice(-2).join("/")}`;
}

export interface TrunkBannerState {
  modelId: string;
  source: string;
  directory: string;
  mode: string;
  notes: readonly string[];
}

export function describeKeys(caps: TermCaps): string {
  const key = (name: string, text: string): string =>
    `${style(caps, "accent", name)} ${style(caps, "muted", text)}`;
  return [key("/", "commands"), key("@", "files"), key("!", "shell"), key("/model", "switch model")].join("   ");
}

export function renderTrunkNotes(notes: readonly string[], caps: TermCaps): string {
  const trunk = (shape: string): string => style(caps, "ember", shape);
  const width = caps.columns - 1;
  return [
    trunk("│"),
    ...notes.flatMap((note) =>
      wrapProse(sanitizeLine(note), Math.min(MAX_WIDTH, width) - 5)
        .split("\n")
        .map((line, index) =>
          index === 0
            ? `${trunk("├─")}${style(caps, "warning", "◆")}  ${style(caps, "muted", line)}`
            : `${trunk("│")}    ${style(caps, "muted", line)}`,
        ),
    ),
    ...(notes.length > 0 ? [trunk("│")] : []),
  ]
    .map((line) => truncateWidth(line, width, "…"))
    .join("\n");
}

export function renderTrunkBanner({ modelId, source, directory, mode, notes }: TrunkBannerState, caps: TermCaps): string {
  const trunk = (shape: string): string => style(caps, "ember", shape);
  const bough = (shape: string): string => style(caps, "bough", shape);
  const muted = (text: string): string => style(caps, "muted", text);
  return [
    "",
    trunk("│"),
    `${trunk("├─")}${bough("╮")}  ${style(caps, "bold", "MemoryHarness")}`,
    `${trunk("│")} ${bough("◉")}  ${style(caps, "bold", friendlyModel(modelId))} ${muted(`through ${sanitizeLine(source)}`)}`,
    `${trunk("├─")}${bough("╯")}  ${muted(`${shortenPath(sanitizeLine(directory))}  ·  ${mode}`)}`,
    trunk("│"),
    `${trunk("│")}    ${describeKeys(caps)}`,
    renderTrunkNotes(notes, caps),
    "",
  ]
    .map((block) => block.split("\n").map((line) => truncateWidth(line, caps.columns - 1, "…")).join("\n"))
    .join("\n");
}
