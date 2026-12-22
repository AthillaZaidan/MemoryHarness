import readline from "node:readline";
import { AnthropicAdapter } from "../api-lane/adapters/anthropic.js";
import { PROVIDER_PROFILES } from "../api-lane/adapters/cache-sim-engine.js";
import {
  CacheSimAdapter,
  type ScriptedResponderResult,
} from "../api-lane/adapters/cache-sim.js";
import { GeminiAdapter } from "../api-lane/adapters/gemini.js";
import { OpenAICompatAdapter } from "../api-lane/adapters/openai-compat.js";
import { ApiLane } from "../api-lane/agent-loop.js";
import {
  createWiredApiLane,
  getSessionServices,
  type SessionServices,
} from "../api-lane/factory.js";
import { ContextNodeTree } from "../api-lane/node-tree.js";
import { AgyCliLane } from "../cli-lane/agy-cli-lane.js";
import { ClaudeCliLane } from "../cli-lane/claude-cli-lane.js";
import { stripAnsiAndCr } from "../core/artifact-store.js";
import {
  LaneManager,
  type ReturnStrategy,
  type SwitchMode,
  type TransferOptions,
} from "../core/lane-manager.js";
import { AllowAllPermissionPolicy, InteractivePermissionPolicy } from "../core/permissions.js";
import { FileSessionStore } from "../core/session-store.js";
import { truncateText } from "../core/summarizer.js";
import {
  systemClock,
  type AdapterRequest,
  type Clock,
  type ContextNode,
  type Lane,
  type LaneEvent,
  type PermissionDecision,
  type PermissionMode,
  type PermissionPolicy,
  type PermissionRequest,
  type PricingTable,
  type ProviderAdapter,
  type SessionRecord,
  type SessionStore,
  type ToolCall,
} from "../core/types.js";
import { executeUnfold } from "../core/unfold.js";
import type { EvalSuiteOptions, runEvalSuite } from "../eval/runner.js";
import { ollamaBaseUrl, pickOllamaModel, probeOllama } from "./detect-lane.js";

export const LANE_KINDS = [
  "sim",
  "anthropic",
  "gemini",
  "openai",
  "ollama",
  "claude-cli",
  "agy-cli",
] as const;
export type LaneKind = (typeof LANE_KINDS)[number];

export const DEFAULT_MODELS: Readonly<Record<LaneKind, string>> = {
  sim: "claude-sonnet-5-6",
  anthropic: "claude-sonnet-5-6",
  gemini: "gemini-4",
  openai: "gpt-5-6",
  ollama: "qwen3",
  "claude-cli": "claude-sonnet-5-6",
  "agy-cli": "gemini-4-neon-high",
};

const MODEL_FAMILIES: readonly { pattern: RegExp; api: LaneKind; cli?: LaneKind }[] = [
  { pattern: /^claude-/, api: "anthropic", cli: "claude-cli" },
  { pattern: /^gemini-/, api: "gemini", cli: "agy-cli" },
  { pattern: /^(gpt-|o\d)/, api: "openai" },
];

const OLLAMA_CONTEXT_BUDGET_TOKENS = 32_768;
const PREVIEW_CHARS = 160;
const UNSAFE_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const BRANCH_REQUEST = /Call branch\(\{ goal: (".*") \}\) as your only tool call\.$/;

export interface LaneTarget {
  kind: LaneKind;
  modelId: string;
  endpoint?: string;
}

export interface LaneSettings {
  permissionMode?: PermissionMode;
  cacheRetention?: "5m" | "1h";
  pricingTable?: PricingTable;
  effort?: string;
  contextBudgetTokens?: number;
}

export interface CreateLaneRequest extends LaneTarget, LaneSettings {
  laneId: string;
  store: SessionStore;
  permissions: PermissionPolicy;
  clock: Clock;
}

export type CreateLane = (request: CreateLaneRequest) => Lane;

export interface ReplIo {
  write(text: string): void;
  ask(question: string, signal?: AbortSignal): Promise<string | undefined>;
}

export interface ReplSessionOptions extends LaneSettings {
  projectRoot: string;
  io: ReplIo;
  lane?: LaneKind;
  modelId?: string;
  endpoint?: string;
  sessionId?: string;
  baseDir?: string;
  clock?: Clock;
  createLane?: CreateLane;
  runEval?: typeof runEvalSuite;
}

export type CommandOutcome = "continue" | "exit";
export type InterruptOutcome = "aborted" | "busy" | "idle";

export function isLaneKind(value: string): value is LaneKind {
  return (LANE_KINDS as readonly string[]).includes(value);
}

export function isCliLaneKind(kind: LaneKind): boolean {
  return kind === "claude-cli" || kind === "agy-cli";
}

export function assertPermissionMode(kind: LaneKind, mode: PermissionMode | undefined): void {
  if (mode !== "yolo" || !isCliLaneKind(kind)) return;
  throw new Error(
    `Permission mode yolo is not available on ${kind}. Use ask, auto-read, or allow-session.`,
  );
}

export function laneKey({ kind, modelId }: LaneTarget): string {
  return modelId === DEFAULT_MODELS[kind] ? kind : `${kind}:${modelId}`;
}

function validateTarget(target: LaneTarget): LaneTarget {
  if (target.kind === "sim" && !Object.hasOwn(PROVIDER_PROFILES, target.modelId)) {
    const known = Object.keys(PROVIDER_PROFILES).join(", ");
    throw new Error(`The sim lane cannot simulate "${target.modelId}". Use ${known}.`);
  }
  return target;
}

export function resolveLaneTarget(
  text: string,
  known: readonly LaneTarget[] = [],
  active?: LaneTarget,
): LaneTarget {
  const separator = text.indexOf(":");
  const prefix = separator === -1 ? text : text.slice(0, separator);
  if (isLaneKind(prefix)) {
    if (separator !== -1) {
      const modelId = text.slice(separator + 1);
      if (!modelId) throw new Error(`Add a model after "${text}", or use "${prefix}" alone.`);
      return validateTarget({ kind: prefix, modelId });
    }
    const ofKind = known.filter(({ kind }) => kind === prefix);
    return (
      ofKind.find(({ modelId }) => modelId === DEFAULT_MODELS[prefix]) ??
      ofKind.at(-1) ?? { kind: prefix, modelId: DEFAULT_MODELS[prefix] }
    );
  }
  const live = known.filter(({ kind, modelId }) => kind !== "sim" && modelId === text);
  const existing = live.find(({ kind }) => kind !== active?.kind) ?? live[0];
  if (existing) return existing;
  const family = MODEL_FAMILIES.find(({ pattern }) => pattern.test(text));
  if (!family) {
    throw new Error(
      `Unknown lane or model "${text}". Use ${LANE_KINDS.join(", ")}, or <lane>:<model>.`,
    );
  }
  const staysOnCli = active !== undefined && active.kind === family.cli;
  return { kind: staysOnCli ? active.kind : family.api, modelId: text };
}

async function findOllamaModel(target: LaneTarget): Promise<LaneTarget> {
  const modelId = pickOllamaModel(await probeOllama());
  return modelId === undefined ? target : { ...target, modelId };
}

export function parseList(text: string): string[] {
  return text
    .split(",")
    .map((item) => item.trim().toUpperCase())
    .filter(Boolean);
}

function simulatedReply(request: AdapterRequest): ScriptedResponderResult {
  const last = request.nodes.at(-1)?.irView;
  const call = (name: string, args: ToolCall["args"]): ScriptedResponderResult => {
    const toolCalls = [{ id: `sim_${request.requestId}`, name, args }];
    return { stopReason: "tool_use", text: "", toolCalls, rawProviderBlocks: toolCalls };
  };
  const goal = BRANCH_REQUEST.exec(last?.text ?? "")?.[1];
  if (goal) return call("branch", { goal: JSON.parse(goal) as string });
  if (last?.toolResults?.some(({ content }) => content.startsWith("Entered branch"))) {
    return call("fold", { findings: ["Simulated branch: no model explored this goal."] });
  }
  return {
    stopReason: "end_turn",
    text: "Simulated reply: no model is connected. Use /switch <lane|model> to reach a real one.",
  };
}

function createAdapter(request: CreateLaneRequest, endpoint: string | undefined): ProviderAdapter {
  const { kind, modelId, clock, cacheRetention, store } = request;
  const { sessionId } = store;
  switch (kind) {
    case "sim":
      return new CacheSimAdapter({ modelId, clock, responder: simulatedReply });
    case "anthropic":
      return new AnthropicAdapter({ cacheRetention });
    case "gemini":
      return new GeminiAdapter();
    case "openai":
      return new OpenAICompatAdapter({ baseUrl: endpoint, sessionId });
    case "ollama":
      return new OpenAICompatAdapter({
        provider: "ollama",
        baseUrl: endpoint,
        sessionId,
        systemRole: "system",
        sendReasoningEffort: false,
      });
    default:
      throw new Error(`Lane ${kind} does not use an API adapter`);
  }
}

function resolveEndpoint({ kind, endpoint }: LaneTarget): string | undefined {
  if (kind === "openai") return endpoint ?? (process.env["OPENAI_BASE_URL"] || undefined);
  return kind === "ollama" ? (endpoint ?? ollamaBaseUrl()) : undefined;
}

export function createDefaultLane(request: CreateLaneRequest): Lane {
  const { kind, laneId, modelId, store, permissions, clock, pricingTable } = request;
  const { permissionMode, effort, contextBudgetTokens } = request;
  if (isCliLaneKind(kind)) {
    const { artifacts } = getSessionServices(store, { clock, pricingTable });
    const options = {
      id: laneId,
      modelId,
      store,
      artifacts,
      clock,
      permissionMode,
      pricingTable,
      contextBudgetTokens,
    };
    return kind === "claude-cli" ? new ClaudeCliLane(options) : new AgyCliLane(options);
  }
  const endpoint = resolveEndpoint(request);
  return createWiredApiLane({
    projectRoot: store.projectRoot,
    adapter: createAdapter(request, endpoint),
    endpoint,
    pricingTable,
    effort,
    contextBudgetTokens:
      contextBudgetTokens ?? (kind === "ollama" ? OLLAMA_CONTEXT_BUDGET_TOKENS : undefined),
    store,
    permissions,
    laneId,
    modelId,
    clock,
  }).lane;
}

function createPermissionPolicy(
  mode: PermissionMode,
  prompt: (request: PermissionRequest) => Promise<PermissionDecision>,
): PermissionPolicy {
  switch (mode) {
    case "yolo":
      return new AllowAllPermissionPolicy();
    case "auto-read":
      return new InteractivePermissionPolicy(async () => "deny");
    case "allow-session":
      return new InteractivePermissionPolicy(async (request) =>
        request.toolName === "edit_file" ? "allow_session" : prompt(request),
      );
    default:
      return new InteractivePermissionPolicy(prompt);
  }
}

function printable(text: string): string {
  return stripAnsiAndCr(text).replace(UNSAFE_CHARACTERS, "");
}

function escaped(text: string): string {
  return text.replace(
    UNSAFE_CHARACTERS,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function preview(text: string, maxChars = PREVIEW_CHARS): string {
  return truncateText(printable(text).replace(/\s+/g, " ").trim(), maxChars);
}

const count = (value: number): string => Math.round(value).toLocaleString("en-US");

function plural(value: number, noun: string): string {
  return `${count(value)} ${noun}${value === 1 ? "" : "s"}`;
}

function renderEvent(event: LaneEvent): string | undefined {
  switch (event.type) {
    case "text":
      return printable(event.text);
    case "tool_call":
      return `  > ${event.toolCall.name} ${preview(JSON.stringify(event.toolCall.args))}`;
    case "tool_result":
      return `  ${event.toolResult.isError ? "x" : "<"} ${preview(event.toolResult.content)}`;
    case "branch_event": {
      const { action, branchId, exit } = event;
      if (action === "close") return `  * branch ${branchId} closed: ${exit}`;
      return `  * branch ${branchId} ${action === "open" ? "opened" : "paused"}`;
    }
    case "error":
      return `${event.retryable ? "retrying after" : "error:"} ${printable(event.message)}`;
    default:
      return undefined;
  }
}

function describePermission({ toolName, target, reason, args }: PermissionRequest): string {
  const details =
    toolName === "edit_file"
      ? ["oldString", "newString"].map((name) => `${name}:\n${escaped(String(args[name] ?? ""))}`)
      : [];
  return [`${toolName}: ${escaped(target)}`, `reason: ${escaped(reason)}`, ...details].join("\n");
}

type RecordOf<K extends SessionRecord["kind"]> = Extract<SessionRecord, { kind: K }>;

function recordsOf<K extends SessionRecord["kind"]>(store: SessionStore, kind: K): RecordOf<K>[] {
  return store.getRecords().filter((record): record is RecordOf<K> => record.kind === kind);
}

function findAcceptedLanes(store: SessionStore): Set<string> {
  const updates = recordsOf(store, "lane_update").filter(({ lastSeenSeq }) => lastSeenSeq > 0);
  return new Set(updates.map(({ laneId }) => laneId));
}

interface PlannedLane extends LaneTarget {
  laneId: string;
}

interface ResumePlan {
  activeKey: string;
  lanes: Map<string, PlannedLane>;
}

function planResume(store: SessionStore): ResumePlan | undefined {
  const created = recordsOf(store, "lane_create");
  const first = created[0];
  if (!first) return undefined;
  const activeId =
    recordsOf(store, "lane_switch").findLast(({ mode }) => mode !== "borrow")?.toLaneId ??
    first.laneId;
  const accepted = findAcceptedLanes(store);
  const lanes = new Map<string, PlannedLane>();
  let activeKey = "";
  for (const { laneId, modelId, endpoint } of created) {
    if (laneId !== activeId && !accepted.has(laneId)) continue;
    const kind = laneId.split(/[:_]/, 1)[0]!;
    if (!isLaneKind(kind)) {
      throw new Error(`Session ${store.sessionId} has a lane that mh did not create: ${laneId}`);
    }
    const key = laneKey({ kind, modelId });
    lanes.set(key, { kind, modelId, laneId, endpoint });
    if (laneId === activeId) activeKey = key;
  }
  return { activeKey, lanes };
}

interface Command {
  name: string;
  usage: string;
  summary: string;
  run(rest: string): Promise<CommandOutcome | void> | CommandOutcome | void;
}

export class ReplSession {
  readonly store: FileSessionStore;
  readonly manager: LaneManager;
  readonly notices: string[] = [];

  private readonly io: ReplIo;
  private readonly services: SessionServices;
  private readonly clock: Clock;
  private readonly settings: LaneSettings & { permissionMode: PermissionMode };
  private readonly permissions: PermissionPolicy;
  private readonly createLane: CreateLane;
  private readonly runEval: typeof runEvalSuite | undefined;
  private readonly targets = new Map<string, LaneTarget>();
  private readonly commands: readonly Command[];
  private turn: AbortController | undefined;
  private busy = false;
  private isStarted = false;

  private constructor(options: ReplSessionOptions, store: FileSessionStore) {
    this.io = options.io;
    this.store = store;
    this.clock = options.clock ?? systemClock;
    this.createLane = options.createLane ?? createDefaultLane;
    this.runEval = options.runEval;
    const { permissionMode = "ask", cacheRetention, pricingTable } = options;
    const { effort, contextBudgetTokens } = options;
    this.settings = { permissionMode, cacheRetention, pricingTable, effort, contextBudgetTokens };
    this.services = getSessionServices(store, { clock: this.clock, pricingTable });
    this.permissions = createPermissionPolicy(permissionMode, (request) =>
      this.askPermission(request),
    );
    this.manager = new LaneManager({
      store,
      artifacts: this.services.artifacts,
      snapshots: this.services.snapshots,
      clock: this.clock,
      hasPendingToolUse: (lane) => lane instanceof ApiLane && lane.activeBranch !== null,
      onNotice: (notice) => this.notify(notice),
    });
    this.commands = this.defineCommands();
  }

  static async open(options: ReplSessionOptions): Promise<ReplSession> {
    const { projectRoot, sessionId, baseDir, clock } = options;
    const store = FileSessionStore.open({ projectRoot, sessionId, baseDir, clock });
    try {
      const session = new ReplSession(options, store);
      session.notices.push(...store.recoveryNotices);
      await session.start(options);
      session.isStarted = true;
      return session;
    } catch (error) {
      await store.close();
      throw error;
    }
  }

  get activeLane(): Lane {
    const lane = this.manager.activeLane;
    if (!lane) throw new Error("No lane is active");
    return lane;
  }

  get prompt(): string {
    const branch = this.activeLane instanceof ApiLane ? this.activeLane.activeBranch : null;
    return `mh:${this.manager.activeKey}${branch ? `[${branch.branchId} paused]` : ""}> `;
  }

  get banner(): string {
    const lane = this.activeLane;
    const isSimulated = this.targets.get(this.manager.activeKey!)?.kind === "sim";
    return [
      `MemoryHarness session ${this.store.sessionId} in ${this.store.projectRoot}`,
      `Lane ${lane.id} (${lane.modelId}). Type /help for commands.`,
      ...(isSimulated ? ["The sim lane is offline: replies are canned and costs are simulated."] : []),
      ...this.notices,
      ...this.cliPermissionHint(),
      "",
    ].join("\n");
  }

  async handleLine(line: string): Promise<CommandOutcome> {
    const text = line.trim();
    if (!text) return "continue";
    if (this.busy) throw new Error("A command is already running");
    this.busy = true;
    try {
      if (!text.startsWith("/")) {
        await this.runPrompt(text);
        return "continue";
      }
      const [, name = "", rest = ""] = /^\/(\S*)\s*([\s\S]*)$/.exec(text)!;
      const command = this.commands.find((candidate) => candidate.name === name);
      if (!command) throw new Error(`Unknown command /${name}. Type /help for the list.`);
      return (await command.run(rest)) ?? "continue";
    } catch (error) {
      this.print(`error: ${printable(error instanceof Error ? error.message : String(error))}`);
      return "continue";
    } finally {
      this.busy = false;
    }
  }

  interrupt(): InterruptOutcome {
    if (!this.busy) return "idle";
    if (!this.turn || this.turn.signal.aborted) return "busy";
    this.turn.abort();
    return "aborted";
  }

  async close(): Promise<void> {
    await this.store.close();
  }

  private async start({ lane, modelId, endpoint }: ReplSessionOptions): Promise<void> {
    const { permissionMode } = this.settings;
    const requested =
      lane !== undefined
        ? resolveLaneTarget(modelId === undefined ? lane : `${lane}:${modelId}`)
        : modelId !== undefined
          ? resolveLaneTarget(modelId)
          : undefined;
    const plan = planResume(this.store);
    if (!plan) {
      let target = requested ?? resolveLaneTarget("sim");
      if (endpoint) target = { ...target, endpoint };
      if (target.kind === "ollama" && modelId === undefined) target = await findOllamaModel(target);
      assertPermissionMode(target.kind, permissionMode);
      await this.manager.activate(this.ensureRegistered(target));
      return;
    }
    for (const [key, lane] of plan.lanes) {
      const isUnavailable = permissionMode === "yolo" && isCliLaneKind(lane.kind);
      if (isUnavailable && key !== plan.activeKey) continue;
      assertPermissionMode(lane.kind, permissionMode);
      this.ensureRegistered(lane, this.buildLane(lane, lane.laneId));
    }
    await this.manager.activate(plan.activeKey);
    this.notices.push(`Resumed on lane ${plan.activeKey}.`);
    if (requested && laneKey(requested) !== plan.activeKey) {
      this.notices.push(`To move to ${laneKey(requested)}, use /switch ${laneKey(requested)}.`);
    }
  }

  private ensureRegistered(target: LaneTarget, lane?: Lane): string {
    const key = laneKey(target);
    if (this.targets.has(key)) return key;
    const { kind, modelId, endpoint } = target;
    this.manager.register(key, { lane, createLane: (laneId) => this.buildLane(target, laneId) });
    this.targets.set(key, { kind, modelId, endpoint });
    return key;
  }

  private buildLane({ kind, modelId, endpoint }: LaneTarget, laneId: string): Lane {
    const { store, permissions, clock, settings } = this;
    return this.createLane({
      ...settings,
      kind,
      modelId,
      endpoint,
      laneId,
      store,
      permissions,
      clock,
    });
  }

  private cliPermissionHint(): string[] {
    if (this.activeLane.kind !== "cli" || this.settings.permissionMode !== "ask") return [];
    return [
      "This CLI lane cannot ask for approval, so it will not edit files. Restart with --permission allow-session to enable edits.",
    ];
  }

  private notify(notice: string): void {
    if (this.isStarted) this.print(`note: ${printable(notice)}`);
    else this.notices.push(printable(notice));
  }

  private defineCommands(): Command[] {
    return [
      {
        name: "branch",
        usage: "/branch <goal>",
        summary: "Ask the model to explore a goal in a branch (API lanes)",
        run: (goal) => this.branch(goal),
      },
      {
        name: "fold",
        usage: "/fold",
        summary: "Close the paused branch with an automatic summary",
        run: () => this.closeBranch("fold"),
      },
      {
        name: "discard",
        usage: "/discard <reason>",
        summary: "Drop the paused branch from context; files are not reverted",
        run: (reason) => this.closeBranch("discard", reason),
      },
      {
        name: "tree",
        usage: "/tree",
        summary: "Show each lane's trunk, branches, and recall refs",
        run: () => this.print(this.renderTree()),
      },
      {
        name: "unfold",
        usage: "/unfold <ref> [query]",
        summary: "Read or search a stored artifact (out_N, br_N, cap_N, ep_N)",
        run: (rest) => this.unfold(rest),
      },
      {
        name: "switch",
        usage: "/switch <lane|model> [--fresh|--resume]",
        summary: "Hand the session to another lane",
        run: (rest) => this.switchLane(rest),
      },
      {
        name: "borrow",
        usage: "/borrow <lane|model> <task>",
        summary: "Get one answer from another lane, then return",
        run: (rest) => this.borrow(rest),
      },
      {
        name: "stats",
        usage: "/stats",
        summary: "Show cache hit rate, cost, tokens, and lane warmth",
        run: () => this.print(this.renderStats()),
      },
      {
        name: "bench",
        usage: "/bench [S1,S2...]",
        summary: "Run the offline evaluation suite",
        run: (rest) => this.bench(rest),
      },
      {
        name: "help",
        usage: "/help",
        summary: "Show this list",
        run: () => this.print(this.renderHelp()),
      },
      { name: "exit", usage: "/exit", summary: "Close the session", run: () => "exit" },
    ];
  }

  private print(text: string): void {
    this.io.write(`${text}\n`);
  }

  private printEvent(event: LaneEvent): void {
    const text = renderEvent(event);
    if (text) this.print(text);
  }

  private async askPermission(request: PermissionRequest): Promise<PermissionDecision> {
    this.print(`\nPermission needed\n${describePermission(request)}`);
    const answer = await this.io.ask(
      `Allow? [y]es / [a]lways allow ${request.toolName} this session / [N]o: `,
      this.turn?.signal,
    );
    if (this.turn?.signal.aborted) return "deny";
    const choice = answer?.trim().toLowerCase() ?? "";
    if (["a", "always"].includes(choice)) return "allow_session";
    return ["y", "yes"].includes(choice) ? "allow" : "deny";
  }

  private async withTurn<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const turn = new AbortController();
    this.turn = turn;
    try {
      return await run(turn.signal);
    } finally {
      this.turn = undefined;
      const branch = this.findOpenBranch();
      if (turn.signal.aborted) this.print("Interrupted.");
      if (branch) {
        this.print(
          `Branch ${branch.branchId} is paused. Send a message to continue it, or use /fold or /discard <reason>.`,
        );
      }
    }
  }

  private async runPrompt(text: string): Promise<void> {
    await this.withTurn(async (signal) => {
      for await (const event of this.manager.runTurn({ text }, signal)) {
        this.printEvent(event);
        if (event.type === "turn_end" && ["max_tokens", "refusal"].includes(event.stopReason)) {
          this.print(`Turn ended early: ${event.stopReason}`);
        }
      }
    });
  }

  private findOpenBranch(): { branchId: string; lane: ApiLane } | undefined {
    const lanes = [this.activeLane, ...this.manager.listLanes().map(({ lane }) => lane)];
    for (const lane of lanes) {
      if (lane instanceof ApiLane && lane.activeBranch) {
        return { branchId: lane.activeBranch.branchId, lane };
      }
    }
    return undefined;
  }

  private async branch(rest: string): Promise<void> {
    const goal = rest.trim();
    if (!goal) throw new Error("Usage: /branch <goal>");
    const lane = this.activeLane;
    if (lane.kind === "cli") {
      throw new Error(
        `/branch needs an API lane. ${lane.id} is a CLI lane, and its vendor CLI manages the transcript. Use /switch to move to an API lane.`,
      );
    }
    if (lane instanceof ApiLane && lane.activeBranch) {
      throw new Error(`Branch ${lane.activeBranch.branchId} is already open. Close it first.`);
    }
    await this.runPrompt(
      `Explore this in a separate branch, then fold the findings or discard the attempt.\nCall branch({ goal: ${JSON.stringify(goal)} }) as your only tool call.`,
    );
  }

  private async closeBranch(exit: "fold" | "discard", rest = ""): Promise<void> {
    const reason = rest.trim();
    if (exit === "discard" && !reason) throw new Error("Usage: /discard <reason>");
    const open = this.findOpenBranch();
    if (!open) throw new Error("No branch is paused. Press Ctrl-C inside a branch to pause it.");
    const outcome = await open.lane.closePausedBranch(exit, reason || undefined);
    this.print(`Branch ${outcome.branchId} closed: ${outcome.exit}`);
    this.print(printable(outcome.toolResult.content));
  }

  private async unfold(rest: string): Promise<void> {
    const [, ref = "", startLine, charOffset, query = ""] =
      /^(\S*)(?:\s+--from\s+(\d+)(?::(\d+))?(?=\s|$))?\s*([\s\S]*)$/.exec(rest)!;
    if (!ref) throw new Error("Usage: /unfold <ref> [query]");
    const result = await executeUnfold(this.services.artifacts, {
      ref,
      pattern: query.trim() || undefined,
      startLine: startLine === undefined ? undefined : Number(startLine),
      charOffset: charOffset === undefined ? undefined : Number(charOffset),
    });
    const { nextStartLine, nextCharOffset } = result;
    const line = nextStartLine ?? (nextCharOffset === undefined ? undefined : (startLine ?? 1));
    const offset = nextCharOffset === undefined ? "" : `:${nextCharOffset}`;
    this.print(`[${ref}] ${plural(result.totalLines, "line")}, view=${result.view}`);
    this.print(printable(result.content));
    if (line !== undefined) {
      this.print(`More: /unfold ${[ref, `--from ${line}${offset}`, query.trim()].join(" ").trim()}`);
    }
  }

  private async prepareTransfer(name: string, mode: SwitchMode): Promise<string> {
    const active = this.activeLane;
    const known = [...this.targets.values()];
    let target = resolveLaneTarget(name, known, this.targets.get(this.manager.activeKey!));
    if (name === "ollama" && !this.targets.has(laneKey(target))) {
      target = await findOllamaModel(target);
    }
    assertPermissionMode(target.kind, this.settings.permissionMode);
    const key = laneKey(target);
    if (key === this.manager.activeKey) throw new Error(`Lane ${key} is already active.`);
    const open = this.findOpenBranch();
    if (open && [active, this.manager.getLane(key)].includes(open.lane)) {
      throw new Error(
        `Branch ${open.branchId} is still open. Use /fold or /discard <reason> before changing lanes.`,
      );
    }
    this.ensureRegistered(target);
    const estimate = await this.manager.estimateSwitchCost({
      fromLaneId: active.id,
      targetLaneId: key,
      mode,
    });
    this.print(`Switch Cost Guard: ${estimate.summary}`);
    return key;
  }

  private async switchLane(rest: string): Promise<void> {
    const words = rest.split(/\s+/).filter(Boolean);
    const names = words.filter((word) => !word.startsWith("--"));
    const flags = new Set(words.filter((word) => word.startsWith("--")));
    const isValid =
      names.length === 1 &&
      flags.size <= 1 &&
      [...flags].every((flag) => flag === "--fresh" || flag === "--resume");
    if (!isValid) throw new Error("Usage: /switch <lane|model> [--fresh|--resume]");
    const forceStrategy: ReturnStrategy | undefined = flags.has("--fresh")
      ? "fresh_capsule"
      : flags.has("--resume")
        ? "resume_delta"
        : undefined;
    const key = await this.prepareTransfer(names[0]!, "switch");
    if (forceStrategy) this.print(`Override: ${[...flags][0]}`);
    await this.withTurn(async (signal) => {
      const result = await this.manager.switchTo(key, {
        signal,
        forceStrategy,
        onEvent: (event) => this.printEvent(event),
      });
      this.print(
        result.accepted
          ? `Now on ${result.laneId} (${result.returnStrategy}${result.capsuleRef ? `, ${result.capsuleRef}` : ""}).`
          : `Switch failed; still on ${this.activeLane.id}.`,
      );
      if (result.accepted) for (const hint of this.cliPermissionHint()) this.print(hint);
    });
  }

  private async borrow(rest: string): Promise<void> {
    const [, name = "", task = ""] = /^(\S*)\s*([\s\S]*)$/.exec(rest)!;
    if (!name || !task.trim()) throw new Error("Usage: /borrow <lane|model> <task>");
    const key = await this.prepareTransfer(name, "borrow");
    const primary = this.activeLane;
    const onEvent: TransferOptions["onEvent"] = (event, lane) => {
      if (lane.id === primary.id || event.type !== "text") this.printEvent(event);
    };
    await this.withTurn(async (signal) => {
      const { answer, borrowed, returned } = await this.manager.borrow(key, task.trim(), {
        signal,
        onEvent,
      });
      if (!borrowed.accepted) {
        this.print(`Borrow failed; still on ${primary.id}.`);
        return;
      }
      this.print(`Borrowed answer from ${borrowed.laneId} (${borrowed.capsuleRef}):`);
      this.print(printable(answer));
      this.print(
        returned?.accepted
          ? `Returned to ${returned.laneId} (${returned.returnStrategy}).`
          : `Return failed: ${this.activeLane.id} did not accept the answer.`,
      );
    });
  }

  private async bench(rest: string): Promise<void> {
    const { formatEvalReportMarkdown, runEvalSuite } = await import("../eval/runner.js");
    const scenarios = parseList(rest);
    this.print("Running the offline suite...");
    const report = await (this.runEval ?? runEvalSuite)({
      scenarios: scenarios.length > 0 ? (scenarios as EvalSuiteOptions["scenarios"]) : undefined,
    });
    this.print(formatEvalReportMarkdown(report));
  }

  private renderHelp(): string {
    const width = Math.max(...this.commands.map(({ usage }) => usage.length));
    return [
      ...this.commands.map(({ usage, summary }) => `${usage.padEnd(width)}  ${summary}`),
      "",
      `Lanes: ${LANE_KINDS.join(", ")}. Pick a model with <lane>:<model>.`,
      "Ctrl-C stops the current turn and pauses an open branch. Press it twice when idle to quit.",
    ].join("\n");
  }

  private renderStats(): string {
    const { telemetry } = this.services;
    const summary = telemetry.getSummary();
    const percent = (rate: number, requests: number): string =>
      requests === 0 ? "n/a" : `${(rate * 100).toFixed(1)}%`;
    const unpriced = recordsOf(this.store, "usage_record").filter(
      ({ costUsd, modelId, provider }) =>
        costUsd === 0 && !telemetry.getPricingEntry(modelId, provider),
    ).length;
    const now = this.clock.now();
    const lanes = this.manager.listLanes().flatMap(({ key, lane }) => {
      if (!lane) return [];
      const own = telemetry.getSummary(lane.id);
      return [
        `${key === this.manager.activeKey ? "*" : " "} ${lane.id} (${lane.modelId}): ${lane.warmth(now)}, ~${count(lane.estimatedTokens)} of ${count(lane.contextBudgetTokens)} tok, ${plural(own.requestCount, "request")}, hit rate ${percent(own.cacheHitRate, own.requestCount)}, $${own.totalCostUsd.toFixed(4)}`,
      ];
    });
    return [
      `KV-cache hit rate:  ${percent(summary.cacheHitRate, summary.requestCount)}`,
      `Effective cost:     $${summary.totalCostUsd.toFixed(4)} over ${plural(summary.requestCount, "request")}`,
      ...(unpriced > 0
        ? [`                    excludes ${plural(unpriced, "request")} with no known price`]
        : []),
      `Input tokens:       ${count(summary.totalInputUncached)} uncached, ${count(summary.totalCacheWrite)} cache write, ${count(summary.totalCacheRead)} cache read`,
      `Output tokens:      ${count(summary.totalOutputTokens)}`,
      `Avoidable misses:   ${count(summary.totalAvoidableMissTokens)} tok (measured on sim lanes only)`,
      `Peak context:       ${count(summary.peakContext)} tok`,
      "Lanes:",
      ...lanes,
    ].join("\n");
  }

  private renderTree(): string {
    const activeId = this.activeLane.id;
    const accepted = findAcceptedLanes(this.store);
    const shown = recordsOf(this.store, "lane_create").filter(
      ({ laneId }) => laneId === activeId || accepted.has(laneId),
    );
    const lines = shown.flatMap(
      ({ laneId, laneKind, modelId }) => [
        `${laneId === activeId ? "*" : " "} ${laneId} (${laneKind}, ${modelId})`,
        ...(laneKind === "cli" ? this.renderCliLane(laneId) : this.renderApiLane(laneId)),
      ],
    );
    return lines.join("\n");
  }

  private renderCliLane(laneId: string): string[] {
    const prompts = recordsOf(this.store, "turn_event").filter(
      (event) => event.laneId === laneId && event.type === "user",
    );
    return [
      ...prompts.map((event) => `    user: ${preview(event.text ?? "", 80)}`),
      `    ${plural(prompts.length, "turn")}; the vendor CLI holds the transcript`,
    ];
  }

  private renderApiLane(laneId: string): string[] {
    const tree = ContextNodeTree.reconstructFromStore(this.store, laneId);
    const epochs = recordsOf(this.store, "epoch_compact").filter((item) => item.laneId === laneId);
    const lines = epochs.flatMap(({ previousHeadNodeId, epochArtifactRef }) => [
      ...this.renderTrunk(tree.getPathTo(previousHeadNodeId)),
      `    compacted -> ${epochArtifactRef}`,
    ]);
    const trunk = tree.getTrunkPath();
    if (trunk.length === 0 && lines.length === 0) return ["    (no messages yet)"];
    return [...lines, ...this.renderTrunk(trunk)];
  }

  private renderTrunk(nodes: readonly ContextNode[]): string[] {
    const closes = recordsOf(this.store, "branch_close");
    const opens = recordsOf(this.store, "branch_open");
    const lines: string[] = [];
    let hidden = 0;
    const flush = (): void => {
      if (hidden > 0) lines.push(`    ... ${plural(hidden, "node")}`);
      hidden = 0;
    };
    for (const node of nodes) {
      const branches = opens.filter(({ forkNodeId }) => forkNodeId === node.nodeId);
      const isPrompt = node.role === "user" && node.irView.text.trim() !== "";
      if (!isPrompt && branches.length === 0) {
        hidden += 1;
        continue;
      }
      flush();
      if (isPrompt) lines.push(`    ${node.nodeId} user: ${preview(node.irView.text, 80)}`);
      for (const { branchId, goal } of branches) {
        const close = closes.find((record) => record.branchId === branchId);
        const state = close
          ? `${close.exit} -> ${[close.renderedRef, close.diffArtifactRef].filter(Boolean).join(", ")}`
          : "open";
        lines.push(`    ${node.nodeId} +- ${branchId} [${state}] ${preview(goal, 80)}`);
        if (close?.exit === "discard") {
          lines.push(`         reason: ${preview(close.reason ?? "", 80)}`);
        }
      }
    }
    flush();
    return lines;
  }
}

interface LineWaiter {
  resolve(line: string | undefined): void;
}

class LineReader {
  private readonly rl: readline.Interface;
  private readonly queue: string[] = [];
  private waiter: LineWaiter | undefined;
  private closed = false;

  constructor(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, onInterrupt: () => void) {
    this.rl = readline.createInterface({ input, output });
    this.rl.on("line", (line) => {
      if (this.waiter) this.settle(line);
      else this.queue.push(line);
    });
    this.rl.on("SIGINT", onInterrupt);
    this.rl.on("close", () => {
      this.closed = true;
      this.settle(undefined);
    });
  }

  next(prompt: string): Promise<string | undefined> {
    const queued = this.queue.shift();
    return queued === undefined ? this.ask(prompt) : Promise.resolve(queued);
  }

  ask(prompt: string, signal?: AbortSignal): Promise<string | undefined> {
    if (this.closed || signal?.aborted) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const cancel = (): void => this.settle(undefined);
      signal?.addEventListener("abort", cancel, { once: true });
      this.waiter = {
        resolve: (line) => {
          signal?.removeEventListener("abort", cancel);
          resolve(line);
        },
      };
      this.rl.setPrompt(prompt);
      this.rl.prompt();
    });
  }

  redraw(): void {
    if (this.waiter) this.rl.prompt();
  }

  stop(): void {
    this.queue.length = 0;
    this.rl.close();
  }

  private settle(line: string | undefined): void {
    const { waiter } = this;
    this.waiter = undefined;
    waiter?.resolve(line);
  }
}

export interface ReplStreams {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
}

export async function runRepl(
  options: Omit<ReplSessionOptions, "io">,
  { input, output }: ReplStreams = { input: process.stdin, output: process.stdout },
): Promise<void> {
  let session: ReplSession | undefined;
  let interruptedOnce = false;
  const write = (text: string): void => void output.write(text);
  const onInterrupt = (): void => {
    const outcome = session?.interrupt() ?? "idle";
    if (outcome === "aborted") return;
    if (!interruptedOnce) {
      interruptedOnce = true;
      write("\nPress Ctrl-C again to quit.\n");
      reader.redraw();
      return;
    }
    if (outcome === "idle") return reader.stop();
    void session?.close().finally(() => process.exit(130));
  };
  const onTerminate = (): void => {
    session?.interrupt();
    reader.stop();
  };
  const reader = new LineReader(input, output, onInterrupt);
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  try {
    session = await ReplSession.open({
      ...options,
      io: { write, ask: (question, signal) => reader.ask(question, signal) },
    });
    write(session.banner);
    for (;;) {
      const line = await reader.next(session.prompt);
      if (line === undefined) break;
      interruptedOnce = false;
      if ((await session.handleLine(line)) === "exit") break;
      interruptedOnce = false;
    }
    write(`\nSession saved. Resume it with --session ${session.store.sessionId}\n`);
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    reader.stop();
    await session?.close();
  }
}
