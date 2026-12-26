import { homedir } from "node:os";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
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
  trackNonGitChanges,
  type LaneExtensions,
  type SessionServices,
} from "../api-lane/factory.js";
import { interceptToolOutputs } from "../api-lane/output-interceptor.js";
import { ToolArgumentError } from "../api-lane/toolset.js";
import { AgyCliLane } from "../cli-lane/agy-cli-lane.js";
import { ClaudeCliLane } from "../cli-lane/claude-cli-lane.js";
import { createAgyCliAdapter, createClaudeCliAdapter } from "../cli-lane/session-lanes.js";
import { isUnreadableCall } from "../core/tool-arguments.js";
import { CapsuleCompiler, HARNESS_TEXT_PREFIX, SETTLED_SWITCH_TEXT } from "../core/capsule.js";
import {
  LaneManager,
  type ReturnStrategy,
  type SwitchMode,
  type TransferOptions,
  type TransferResult,
} from "../core/lane-manager.js";
import {
  RulePermissionPolicy,
  type PromptDetails,
  type RulePermissionPrompt,
} from "../core/permission-policy.js";
import type { PermissionRule } from "../core/permission-rules.js";
import { killAllChildProcesses, terminateAllChildProcesses } from "../core/process-registry.js";
import { reportContext } from "../core/context-parts.js";
import { defaultContextBudgetTokens } from "../core/context-window.js";
import { KeyStore } from "../core/credentials.js";
import { describeLimit, describeReset, LimitBook, percentLeft } from "../core/limits.js";
import { ProjectGrants } from "../core/project-grants.js";
import {
  detectSandboxSupport,
  normalizeSandboxConfig,
  type SandboxMode,
} from "../core/sandbox.js";
import { FileSessionStore, resolveSessionDir, visibleRecords } from "../core/session-store.js";
import { forkSession, validateForkSessionId } from "../core/session-fork.js";
import { collectAnalytics } from "../core/analytics.js";
import { loadPricingTable } from "../core/telemetry.js";
import {
  systemClock,
  type AdapterRequest,
  type Clock,
  type Lane,
  type LaneEvent,
  type LaneTurnInput,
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
import {
  inspectBranchDiff,
  listBranches,
  previewBranchRestore,
  restoreBranch,
} from "../core/branch-restore.js";
import { executeUnfold } from "../core/unfold.js";
import {
  isUnfinished,
  MAIN_AGENT_ID,
  MAX_RUNNING_AGENTS,
  type AgentManager,
  type AgentView,
} from "../runtime/agents.js";
import { HarnessRuntime } from "../runtime/harness-runtime.js";
import type { HookRunner } from "../runtime/hooks.js";
import { NavigationContext } from "../runtime/navigation-context.js";
import { createSwarmTools } from "../runtime/swarm-tools.js";
import {
  COORDINATOR_NAME,
  SwarmManager,
  type SwarmModelInfo,
  type SwarmTarget,
  type SwarmWorkerHandle,
} from "../runtime/swarm.js";
import type { PlannedChange, SessionControl, SessionReportName } from "../runtime/session-tool.js";
import { describeElapsed } from "../runtime/background-shells.js";
import { describeNotice, type BackgroundNotice } from "../runtime/notices.js";
import type { AskUser } from "../runtime/question.js";
import { listOtherProviders, providerOf } from "../runtime/second-opinion.js";
import { loadCustomizations, NO_CUSTOMIZATIONS, type Customizations } from "../customize/index.js";
import { renderCommand, splitArguments, type CustomCommand } from "../customize/commands.js";
import { describeSkills, renderSkill, type Skill } from "../customize/skills.js";
import type { McpServerConfig } from "../mcp/config.js";
import type { McpHub, McpServerView } from "../mcp/hub.js";
import type { PluginHost } from "../plugins/host.js";
import type { PluginCommand } from "../plugins/types.js";
import type { EvalSuiteOptions, runEvalSuite } from "../eval/runner.js";
import type { SearchSettings } from "../web/search.js";
import { createAgentHost, listReadyLanes } from "./agent-host.js";
import { PermissionDesk, showAgentWindow, type WindowState } from "./agent-window.js";
import { createCompleter } from "./complete.js";
import { createPathLister } from "./complete-paths.js";
import {
  EFFORTS,
  loadConfig,
  PERMISSION_MODES,
  readMcpServers,
  readPermissionRules,
  type EffortLevel,
} from "./config.js";
import {
  detectLane,
  ollamaBaseUrl,
  ollamaSupportsImages,
  pickOllamaModel,
  probeOllama,
  type DetectedLane, probeAgy, probeClaude } from "./detect-lane.js";
import { renderDoctorReport, runDoctor } from "./doctor.js";
import { exportSession } from "./export.js";
import { defaultHistoryPath, openHistory } from "./history.js";
import { createHookRunner, describeHookProblems, renderHooks } from "./hook-commands.js";
import {
  BACKGROUND_KEY,
  createInputController,
  type InputController,
  SWARM_BOARD_KEY,
  WATCH_KEY,
} from "./input.js";
import { loadInstructions, type WorkspaceInstructions } from "./instructions.js";
import {
  createMcpHub,
  describeMcpProblems,
  MCP_USAGE,
  renderMcpServers,
  renderMcpTools,
  signInFromTerminal,
} from "./mcp-commands.js";
import { findAccountProblem, offerWaysOut, type AccountFailure } from "./account-problems.js";
import { login, logout, type LoginTools } from "./login.js";
import {
  isMemoryInstantSubcommand,
  MEMORY_USAGE,
  REMEMBER_USAGE,
  runMemoryCommand,
  runRememberCommand,
} from "./memory-commands.js";
import { expandMentions } from "./mentions.js";
import { Notifier, type NotificationsConfig } from "./notify.js";
import { describePluginProblems, renderPlugins, startPluginHost } from "./plugin-commands.js";
import { PLAN_MODE_PROMPT_PREFIX, PlanModeController, type PlanModeState } from "./plan-mode.js";
import { describePermission, promptPermission } from "./permission-prompt.js";
import { promptQuestions } from "./question-prompt.js";
import { runReviewCommand } from "./review-commands.js";
import { readSecret } from "./secret-input.js";
import { searchSessions } from "./session-search.js";
import { formatAge, listSessions, renderSessionList, type SessionSummary } from "./sessions.js";
import { hasActiveSwarmState, isSwarmInstantSubcommand, runSwarmCommand } from "./swarm-commands.js";
import {
  createSwarmWindowState,
  showSwarmBoardWindow,
  type SwarmWindowState,
} from "./swarm-window.js";
import { detectTermCaps, isRich, style, type TermCaps, type TermStream, type Theme } from "./ui/caps.js";
import { describeToolCall, renderBranchEvent, renderToolResult, renderToolStart } from "./ui/cards.js";
import { renderContextView } from "./ui/context-view.js";
import { renderDiff } from "./ui/diff-view.js";
import { renderFooter, type FooterState } from "./ui/footer.js";
import { pickFromMenu, type MenuItem } from "./menu.js";
import { listModels, type ModelChoice } from "./models.js";
import { createSuggest, type Suggest } from "./suggest.js";
import { renderMarkdown, StreamingMarkdownRenderer } from "./ui/markdown.js";
import { BONSAI_MIN_COLUMNS, growBonsai, type Leaf } from "./ui/bonsai.js";
import { growLogo } from "./ui/logo.js";
import { CLOSING, OPENING, playSplash } from "./ui/splash.js";
import { AgentFeed } from "./ui/agent-feed.js";
import { renderAgentStrip, type HelperView } from "./ui/agent-tabs.js";
import { fitsCard, type Person } from "./ui/agent-window.js";
import { LiveScreen } from "./ui/live-screen.js";
import type { Period } from "./ui/timeline.js";
import { cascade, easeOut, type Hue, play, renderSap, type Reveal, wipe } from "./ui/motion.js";
import { InlineScreen, SAP_FRAMES, type Screen } from "./ui/screen.js";
import { renderAnalytics } from "./ui/analytics-view.js";
import { renderTrunkStats } from "./ui/stats.js";
import { buildSessionTree, renderTree } from "./ui/tree.js";
import {
  describeActivity,
  describeKeys,
  friendlyModel,
  heatStyle,
  renderLivePrompt,
  renderMeter,
  renderTrunkBanner,
  renderTrunkNotes,
  renderTrunkFooter,
  renderTrunkPrompt,
  renderTypedAhead,
  Trunk,
  type LiveWork,
  MAX_THOUGHT_CHARS,
  SHOWN_THOUGHT_MS,
  summarizeThought,
  shortenPath,
  type TrunkBannerState,
  type TrunkFrame,
  type TrunkPromptState,
} from "./ui/trunk.js";
import { sanitizeLine, sanitizeText, stripAnsi, truncateWidth } from "./ui/width.js";
import { runUserShell } from "./user-shell.js";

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

const SWITCH_CONFIRM_TOKENS = 10_000;
const EFFORT_TEXT: Readonly<Record<EffortLevel, string>> = {
  none: "turn off extra reasoning",
  minimal: "shortest thinking",
  low: "quick answers, less thinking",
  medium: "balanced speed and depth",
  high: "deeper reasoning (default)",
  xhigh: "extended reasoning for hard work",
  max: "maximum reasoning budget",
};
const SHUTDOWN_GRACE_MS = 5_000;
const MAX_STARTUP_PROBLEMS = 3;
const SELF_SHOWN_TOOLS: ReadonlySet<string> = new Set(["branch", "fold", "discard", "question"]);
const REF_KINDS: Readonly<Record<string, string>> = {
  out: "large tool output",
  br: "closed branch",
  cap: "handoff to another model",
  ep: "earlier conversation",
};
const MODEL_LIST_TTL_MS = 300_000;
const REPORT_CAPS: TermCaps = { ...detectTermCaps({ stream: {}, plain: true }), columns: 1_000 };
const ACCOUNTLESS_LANES: ReadonlySet<LaneKind> = new Set(["sim", "ollama"]);
const MAX_PLANNED_TURNS = 20;
const SIGNED_IN_TEXT = `${HARNESS_TEXT_PREFIX}The account works again. Continue with the user's last request.`;
const SLOW_COMMAND_MS = 2_000;
const MAX_TASK_TITLE = 100;
const WATCH_HINT = "ctrl-t to open";
const SWARM_WATCHER_SEAT = { id: "__swarm_watcher__", depth: 0 } as const;
const STEP_REVEAL_MS = 260;
const THOUGHT_ENDS: ReadonlySet<LaneEvent["type"]> = new Set(["text", "text_delta", "tool_call"]);
const FOOTER_REVEAL_MS = 420;
const LIST_REVEAL_MS = 380;
const BANNER_MS = 1_100;
const FAREWELL_MS = 700;
const LEAVES_WINDOW = /^\/(?:login|logout|mcp|plugins|hooks|clear|fork|sessions|resume|exit|quit)\b/;
const BRANCH_REQUEST = /Call branch\(\{ goal: (".*") \}\) as your only tool call\.$/;

export interface LaneTarget {
  kind: LaneKind;
  modelId: string;
  endpoint?: string;
}

export interface LaneSettings {
  permissionMode?: PermissionMode;
  sandboxMode?: SandboxMode;
  cacheRetention?: "5m" | "1h";
  pricingTable?: PricingTable;
  effort?: string;
  contextBudgetTokens?: number;
  limits?: LimitBook;
}

export interface CreateLaneRequest extends LaneTarget, LaneSettings, LaneExtensions {
  laneId: string;
  store: SessionStore;
  permissions: PermissionPolicy;
  clock: Clock;
  instructions?: string;
  getSteering?: () => string[];
  discoveredContextWindow?: number;
}

export type CreateLane = (request: CreateLaneRequest) => Lane;

export interface ReplIo {
  write(text: string): void;
  ask(question: string, signal?: AbortSignal): Promise<string | undefined>;
  askSecret?(question: string): Promise<string | undefined>;
  input?: InputController;
  caps?: TermCaps;
  suggest?: Suggest;
  isHeadless?: boolean;
}

export interface ReplSessionOptions extends LaneSettings {
  findModels?: () => Promise<ModelChoice[]>;
  projectRoot: string;
  io: ReplIo;
  lane?: LaneKind;
  modelId?: string;
  endpoint?: string;
  sessionId?: string;
  baseDir?: string;
  homeDir?: string;
  clock?: Clock;
  createLane?: CreateLane;
  runEval?: typeof runEvalSuite;
  instructions?: WorkspaceInstructions;
  customizations?: Customizations;
  notices?: readonly string[];
  switchConfirmTokens?: number;
  permissionRules?: { user: readonly PermissionRule[]; workspace: readonly PermissionRule[] };
  search?: SearchSettings;
  mcp?: McpHub;
  mcpServers?: readonly McpServerConfig[];
  plugins?: PluginHost;
  hooks?: HookRunner;
  codeMap?: boolean;
  navigation?: NavigationContext;
  notifications?: NotificationsConfig;
  onPermission?: RulePermissionPrompt;
  onQuestion?: AskUser;
  agentLanes?: readonly string[];
  onAgentChange?: (agent: AgentView) => void;
}

export type SessionChange = Pick<
  ReplSessionOptions,
  "sessionId" | "lane" | "modelId" | "endpoint"
>;
type RewindDirection = "undo" | "redo";
type PlannedStep =
  | { line: string; rewinds?: RewindDirection; skipsLast?: boolean }
  | { input: LaneTurnInput; done: readonly string[]; undone: string[] };

export type CommandOutcome = "continue" | "exit" | SessionChange;
export type InterruptOutcome = "aborted" | "busy" | "idle";

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export function isLaneKind(value: string): value is LaneKind {
  return (LANE_KINDS as readonly string[]).includes(value);
}

export function isCliLaneKind(kind: LaneKind): boolean {
  return kind === "claude-cli" || kind === "agy-cli";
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

const SIBLING_LANES: Readonly<Partial<Record<LaneKind, LaneKind>>> = {
  anthropic: "claude-cli",
  gemini: "agy-cli",
};
const NICKNAMES: readonly { pattern: RegExp; target: LaneTarget }[] = [
  { pattern: /^(?:claude|sonnet)$/i, target: { kind: "anthropic", modelId: "claude-sonnet-5-6" } },
  { pattern: /^opus$/i, target: { kind: "anthropic", modelId: "claude-opus-5-6" } },
  { pattern: /^haiku$/i, target: { kind: "anthropic", modelId: "claude-haiku-5-5" } },
  { pattern: /^(?:google|gemini)$/i, target: { kind: "gemini", modelId: DEFAULT_MODELS.gemini } },
  { pattern: /^(?:gpt|chatgpt)$/i, target: { kind: "openai", modelId: DEFAULT_MODELS.openai } },
];

export function resolveReadyTarget(
  text: string,
  { known, active, ready }: { known?: readonly LaneTarget[]; active?: LaneTarget; ready: readonly string[] },
): LaneTarget {
  const nickname = NICKNAMES.find(({ pattern }) => pattern.test(text))?.target;
  const target = nickname ?? resolveLaneTarget(text, known, active);
  const sibling = SIBLING_LANES[target.kind];
  if (text.includes(":") || !sibling || ready.includes(target.kind) || !ready.includes(sibling)) return target;
  const isDefault = target.modelId === DEFAULT_MODELS[target.kind];
  return { kind: sibling, modelId: isDefault ? DEFAULT_MODELS[sibling] : target.modelId };
}

function readTurnCount(argument: string): number {
  const count = argument === "" ? 1 : Number(argument);
  if (Number.isInteger(count) && count >= 1 && count <= MAX_PLANNED_TURNS) return count;
  throw new ToolArgumentError(`argument must be a number of turns from 1 to ${MAX_PLANNED_TURNS}`);
}

function continueRequest({
  input,
  done,
  undone,
}: Extract<PlannedStep, { input: LaneTurnInput }>): LaneTurnInput & { typed: string } {
  const past = undone.length > 0 ? ` These earlier requests were undone, with their files:\n${undone.join("\n")}\n` : "";
  const text = `${HARNESS_TEXT_PREFIX}${done.join(", ")} already ran for the message below.${past} Do only the rest of it, without the session tool.\n\n${input.text}`;
  return { ...input, typed: input.typed ?? input.text, text };
}

export async function findOllamaModel(target: LaneTarget): Promise<LaneTarget> {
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
    text: "Simulated reply: no model is connected. Use /model <lane|model> to reach a real one.",
  };
}

function createAdapter(request: CreateLaneRequest, endpoint: string | undefined): ProviderAdapter {
  const { kind, modelId, clock, cacheRetention, store, limits } = request;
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
        supportsImages: () => ollamaSupportsImages(endpoint ?? ollamaBaseUrl(), modelId),
      });
    case "claude-cli":
      return createClaudeCliAdapter({
        cwd: store.projectRoot,
        modelId,
        store,
        cacheRetention,
        onLimits: (windows) => limits?.record(kind, windows),
      });
    case "agy-cli":
      return createAgyCliAdapter({ cwd: store.projectRoot, modelId, store });
  }
}

function hasNativeCliLane({ store, laneId }: CreateLaneRequest): boolean {
  return recordsOf(store, "lane_create").some(
    (record) => record.laneId === laneId && record.laneKind === "cli",
  );
}

function resolveEndpoint({ kind, endpoint }: LaneTarget): string | undefined {
  if (kind === "openai") return endpoint ?? (process.env["OPENAI_BASE_URL"] || undefined);
  return kind === "ollama" ? (endpoint ?? ollamaBaseUrl()) : undefined;
}

function defaultContextBudget({
  kind,
  modelId,
  pricingTable,
  discoveredContextWindow,
}: CreateLaneRequest): number {
  return defaultContextBudgetTokens(modelId, {
    provider: kind === "ollama" ? "ollama" : undefined,
    pricingTable,
    discoveredContextWindow,
  });
}

function parseEffort(value: string): EffortLevel | undefined {
  const normalized = value.trim().toLowerCase();
  return EFFORTS.find((level) => level === normalized);
}

export function createDefaultLane(request: CreateLaneRequest): Lane {
  const { kind, laneId, modelId, store, permissions, clock, pricingTable } = request;
  const { permissionMode, sandboxMode, effort, contextBudgetTokens, instructions, getSteering } = request;
  const { systemPrompt, extensions, isToolEnabled, workspaceHooks, startBackground, shellHandOff } = request;
  const { toolHooks, readableRoots, autoOutline, onFileModified } = request;
  const resolvedBudget = contextBudgetTokens ?? defaultContextBudget(request);
  if (hasNativeCliLane(request)) {
    const { artifacts } = getSessionServices(store, { clock, pricingTable });
    const options = {
      id: laneId,
      modelId,
      store,
      artifacts,
      clock,
      permissionMode: permissionMode === "yolo" ? "allow-session" : permissionMode,
      pricingTable,
      contextBudgetTokens: resolvedBudget,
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
    instructions,
    getSteering,
    systemPrompt,
    extensions,
    isToolEnabled,
    workspaceHooks,
    startBackground,
    shellHandOff,
    readableRoots,
    toolHooks,
    autoOutline,
    onFileModified,
    contextBudgetTokens: resolvedBudget,
    store,
    permissions,
    sandboxMode,
    laneId,
    modelId,
    clock,
  }).lane;
}

const describeError = (error: unknown): string =>
  sanitizeText(error instanceof Error ? error.message : String(error));

const count = (value: number): string => Math.round(value).toLocaleString("en-US");

function describeHandOver(tokens: number, whole: number): string {
  const saved = whole > tokens ? ` instead of ${count(whole)}` : "";
  return `hands over about ${count(tokens)} tokens${saved}`;
}

function plural(value: number, noun: string): string {
  return `${count(value)} ${noun}${value === 1 ? "" : "s"}`;
}

interface TrackedCall {
  toolCall: ToolCall;
  durationMs?: number;
  exitCode?: number;
}

type EventOf<T extends LaneEvent["type"]> = Extract<LaneEvent, { type: T }>;

class TurnView {
  private readonly screen: Screen;
  private readonly calls = new Map<string, TrackedCall>();
  private readonly streamed = new Set<string>();
  private markdown: StreamingMarkdownRenderer | undefined;
  private branchGoal: string | undefined;
  private isAtLineStart = true;
  private readonly running = new Map<string, { name: string; target: string; startedAt: number }>();
  private readonly waits = new Map<string, number>();
  private phase = "waiting";
  private thought = "";
  private readonly deferred: (() => void)[] = [];
  waitedMs = 0;
  private since = Date.now();

  readonly trunk: Trunk | undefined;

  constructor(screen: Screen, trunk?: Trunk, listAgents: () => LiveWork["agents"] = () => []) {
    this.screen = screen;
    this.trunk = trunk;
    if (!trunk || !screen.setLive) return;
    screen.setLive((frame) =>
      trunk.live(
        {
          phase: this.phase,
          since: this.since,
          now: Date.now(),
          thought: summarizeThought(this.thought),
          tools: [...this.running.values()],
          agents: listAgents(),
        },
        frame,
      ),
    );
  }

  excludeWait(ms: number): void {
    this.waitedMs += ms;
    this.since += ms;
    for (const [id, tool] of this.running) {
      const waited = Math.min(ms, Date.now() - tool.startedAt);
      tool.startedAt += waited;
      this.waits.set(id, (this.waits.get(id) ?? 0) + waited);
    }
  }

  get hasSlowShell(): boolean {
    return [...this.running.values()].some(
      ({ name, startedAt }) => name === "run_shell" && Date.now() - startedAt > SLOW_COMMAND_MS,
    );
  }

  betweenTexts(run: () => void): void {
    if (this.markdown) this.deferred.push(run);
    else run();
  }

  setPhase(phase: string): void {
    if (!this.trunk || !this.screen.setLive) return this.screen.setStatus(phase);
    if (phase === this.phase) return;
    const thoughtMs = this.phase === "thinking" ? Date.now() - this.since : 0;
    const thought = summarizeThought(this.thought);
    this.phase = phase;
    this.since = Date.now();
    this.thought = "";
    if (thoughtMs >= SHOWN_THOUGHT_MS) this.grow(this.trunk.thought(thoughtMs, thought), this.trunk.hue);
  }

  show(event: LaneEvent): void {
    if (event.type !== "text_delta" && event.type !== "text") this.closeText();
    if (this.phase === "thinking" && THOUGHT_ENDS.has(event.type)) this.setPhase("waiting");
    switch (event.type) {
      case "status":
        this.showStatus(event);
        return;
      case "thinking_delta":
        this.thought = (this.thought + event.text).slice(-MAX_THOUGHT_CHARS);
        return;
      case "text_delta":
        this.streamText(event);
        return;
      case "text":
        this.closeText();
        if (event.messageId !== undefined && this.streamed.has(event.messageId)) return;
        this.beginText();
        this.commit(renderMarkdown(event.text, { caps: this.screen.caps }));
        return;
      case "message_reset":
        if (this.streamed.delete(event.messageId)) {
          this.commit(style(this.screen.caps, "muted", "(response interrupted; text above is void)"));
        }
        return;
      case "tool_call":
        this.calls.set(event.toolCall.id, { toolCall: event.toolCall });
        if (event.toolCall.name === "branch") {
          this.branchGoal = String(event.toolCall.args["goal"] ?? "");
        }
        return;
      case "tool_start":
        this.showToolStart(event);
        return;
      case "tool_end":
        Object.assign(this.calls.get(event.toolCallId) ?? {}, {
          durationMs: event.durationMs,
          exitCode: event.exitCode,
        });
        return;
      case "tool_result":
        this.showToolResult(event);
        return;
      case "branch_progress":
        this.setPhase(`${event.branchId} step ${event.step}/${event.maxSteps}`);
        return;
      case "branch_event":
        this.showBranch(event);
        this.setPhase("waiting");
        return;
      case "error":
        this.showError(event);
    }
  }

  frame(): TrunkFrame | undefined {
    this.closeText();
    return this.trunk?.frame();
  }

  finish(): void {
    this.closeText();
    this.screen.setStatus(undefined);
  }

  private commit(text: string): void {
    this.screen.commit(text);
  }

  private grow(text: string, hue: Hue): void {
    if (this.screen.reveal) this.screen.reveal(wipe(this.screen.caps, hue, text), STEP_REVEAL_MS);
    else this.commit(text);
  }

  private beginText(): void {
    if (this.trunk) this.commit(this.trunk.beginText());
  }

  private showBranch(event: EventOf<"branch_event">): void {
    const goal = event.action === "open" ? this.branchGoal : undefined;
    if (this.trunk) this.grow(this.trunk.branch(event, goal), "bough");
    else this.commit(renderBranchEvent(event, { caps: this.screen.caps, goal }));
  }

  private showStatus({ phase, retryInMs }: EventOf<"status">): void {
    const wait = retryInMs === undefined ? "" : ` in ${(retryInMs / 1_000).toFixed(1)}s`;
    this.setPhase(`${phase}${wait}`);
  }

  private streamText({ messageId, text }: EventOf<"text_delta">): void {
    if (!this.markdown) {
      if (!this.trunk || !this.screen.setLive) this.screen.setStatus(undefined);
      this.beginText();
    }
    this.markdown ??= new StreamingMarkdownRenderer({ caps: this.screen.caps });
    this.streamed.add(messageId);
    this.writeText(this.markdown.push(text));
  }

  private closeText(): void {
    if (!this.markdown) return;
    const rest = this.markdown.end();
    this.markdown = undefined;
    this.writeText(rest);
    if (!this.isAtLineStart) this.writeText("\n");
    for (const run of this.deferred.splice(0)) run();
  }

  private writeText(text: string): void {
    const visible = stripAnsi(text);
    if (visible) this.isAtLineStart = visible.endsWith("\n");
    this.screen.stream(text);
  }

  private showToolStart({ toolCallId, toolName }: EventOf<"tool_start">): void {
    const call = this.calls.get(toolCallId);
    if (this.trunk) {
      const target = call ? describeToolCall(call.toolCall) : "";
      if (this.screen.setLive) {
        this.running.set(toolCallId, { name: toolName, target, startedAt: Date.now() });
        this.screen.flush();
      } else this.screen.setStatus(`${describeActivity(toolName)} ${target}`);
      return;
    }
    if (call) this.commit(renderToolStart(call.toolCall, { caps: this.screen.caps }));
    this.screen.setStatus(`running ${toolName}`);
  }

  private showToolResult({ toolResult }: EventOf<"tool_result">): void {
    const call = this.calls.get(toolResult.toolUseId);
    this.running.delete(toolResult.toolUseId);
    if (this.running.size === 0) this.since = Date.now();
    if (call?.toolCall.name === "branch" && toolResult.content.startsWith("Entered branch")) return;
    if (this.trunk && call && isUnreadableCall(call.toolCall.args)) return;
    if (this.trunk && SELF_SHOWN_TOOLS.has(call?.toolCall.name ?? "") && !toolResult.isError) return;
    if (this.trunk) {
      const { hue } = this.trunk;
      const waitedMs = this.waits.get(toolResult.toolUseId) ?? 0;
      const durationMs = call?.durationMs === undefined ? undefined : Math.max(0, call.durationMs - waitedMs);
      this.grow(this.trunk.step({ toolResult, ...call, durationMs }), hue);
    } else this.commit(renderToolResult({ toolResult, ...call }, { caps: this.screen.caps }));
  }

  private showError(event: EventOf<"error">): void {
    if (this.trunk) return this.commit(this.trunk.problem(event));
    const { message, retryable } = event;
    const { caps } = this.screen;
    const text = `${retryable ? "retrying after" : "error:"} ${sanitizeText(message)}`;
    this.commit(style(caps, retryable ? "warning" : "error", text));
  }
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

export function isSessionId(text: string): boolean {
  return /^[\w-][\w.-]*$/.test(text);
}

export function hasSession(projectRoot: string, sessionId: string, baseDir?: string): boolean {
  if (!isSessionId(sessionId)) return false;
  const logPath = path.join(resolveSessionDir(projectRoot, sessionId, baseDir), "session.jsonl");
  return statSync(logPath, { throwIfNoEntry: false })?.isFile() ?? false;
}

function parseSlash(text: string): { name: string; rest: string } {
  const [, name = "", rest = ""] = /^\/(\S*)\s*([\s\S]*)$/.exec(text) ?? [];
  return { name, rest };
}

const CLI_PERMISSION_MODE: PermissionMode = "yolo";

const MODE_TEXT: Readonly<Record<PermissionMode, string>> = {
  ask: "asks before edits and commands",
  "auto-read": "read-only",
  "allow-session": "edits freely, asks before commands",
  yolo: "does everything without asking",
};

const COMMAND_GROUPS = ["Models", "Conversation", "Context", "Tools", "Session"] as const;
type CommandGroup = (typeof COMMAND_GROUPS)[number];

interface Command {
  name: string;
  aliases?: readonly string[];
  group: CommandGroup;
  usage: string;
  summary: string;
  isInstant?: boolean | ((rest: string) => boolean);
  yieldsToSkill?: boolean;
  run(rest: string): Promise<CommandOutcome | void> | CommandOutcome | void;
}

export interface PromptResult {
  stopReason: string;
  text: string;
  error?: string;
}

export class ReplSession {
  readonly store: FileSessionStore;
  readonly manager: LaneManager;
  readonly notices: string[] = [];
  declinedLane: string | undefined;

  private readonly io: ReplIo;
  private readonly screen: Screen;
  private readonly options: ReplSessionOptions;
  private readonly services: SessionServices;
  private readonly navigation: NavigationContext;
  private readonly ownsNavigation: boolean;
  private readonly runtime: HarnessRuntime;
  private readonly clock: Clock;
  private readonly settings: LaneSettings & { permissionMode: PermissionMode; limits: LimitBook };
  private readonly permissions: RulePermissionPolicy;
  private readonly planMode: PlanModeController;
  private readonly grants: ProjectGrants;
  private readonly createLane: CreateLane;
  private readonly runEval: typeof runEvalSuite | undefined;
  private readonly notifier: Notifier;
  private readonly agentStates = new Map<string, AgentView["status"]>();
  private readonly targets = new Map<string, LaneTarget>();
  private readonly commands: readonly Command[];
  private readonly customizations: Customizations;
  private turn: AbortController | undefined;
  private busy = false;
  private view: TurnView | undefined;
  private modelList: { at: number; found: ModelChoice[] } | undefined;
  private modelLookup: Promise<void> | undefined;
  private isStarted = false;
  private isSteerable = false;
  private readonly sideContext: string[] = [];
  private planned: PlannedStep[] = [];
  private request: LaneTurnInput | undefined;
  private readonly feeds = new Map<string, AgentFeed>();
  private readonly arrivals: (() => void)[] = [];
  private readonly shownNotices = new WeakSet<BackgroundNotice>();
  private readonly jobs = new Set<AbortController>();
  private instant: Promise<void> = Promise.resolve();
  private wake: (() => void) | undefined;
  private shellDetach: AbortController | undefined;
  private watcher: AbortController | undefined;
  private readonly window: WindowState = { selected: "", scroll: 0, drafts: new Map() };
  private readonly swarmWindow: SwarmWindowState = createSwarmWindowState();
  private swarmManager: SwarmManager<HarnessRuntime> | undefined;
  private isWindowWanted = false;
  private windowKind: "agents" | "board" = "agents";
  private desk: PermissionDesk | undefined;
  private queued: (() => void) | undefined;
  private mirror: AgentFeed | undefined;
  private readonly periods: Period[] = [];
  private readonly seenAnswers = new Map<string, number>();
  private promptQueue: Promise<unknown> = Promise.resolve();
  private openPrompts = 0;
  private isClosing = false;

  private constructor(options: ReplSessionOptions, store: FileSessionStore) {
    this.io = options.io;
    this.options = options;
    const caps = options.io.caps ?? detectTermCaps({ stream: {}, plain: true });
    this.screen = caps.motion
      ? new LiveScreen({ output: options.io, caps })
      : new InlineScreen({
          output: options.io,
          caps,
          ...(isRich(caps) ? { frames: SAP_FRAMES, showsElapsed: true } : {}),
        });
    this.store = store;
    this.clock = options.clock ?? systemClock;
    this.createLane = options.createLane ?? createDefaultLane;
    this.runEval = options.runEval;
    this.notifier = new Notifier({
      config: options.notifications,
      caps,
      write: (text) => options.io.write(text),
    });
    const { permissionMode = "ask", sandboxMode, cacheRetention, pricingTable } = options;
    const { effort, contextBudgetTokens, limits = new LimitBook() } = options;
    this.settings = {
      permissionMode,
      sandboxMode,
      cacheRetention,
      pricingTable,
      effort,
      contextBudgetTokens,
      limits,
    };
    this.services = getSessionServices(store, { clock: this.clock, pricingTable });
    this.grants = new ProjectGrants(options);
    this.permissions = new RulePermissionPolicy({
      mode: permissionMode,
      userRules: options.permissionRules?.user,
      workspaceRules: options.permissionRules?.workspace,
      grants: this.grants,
      prompt:
        options.onPermission ?? ((request, details) => this.askPermission(request, details)),
    });
    this.planMode = new PlanModeController(this.permissions);
    this.customizations = options.customizations ?? NO_CUSTOMIZATIONS;
    this.ownsNavigation = options.navigation === undefined;
    this.navigation =
      options.navigation ??
      new NavigationContext({
        projectRoot: store.projectRoot,
        baseDir: options.baseDir,
        clock: this.clock,
        enabled: options.codeMap !== false,
      });
    this.runtime = new HarnessRuntime({
      store,
      baseDir: options.baseDir,
      navigation: this.navigation,
      codeMapEnabled: options.codeMap !== false,
      workspaceHooks: trackNonGitChanges(this.services),
      agentHost: createAgentHost({
        createLane: this.createLane,
        activeTarget: () => this.targets.get(this.manager.activeKey!)!,
        permissions: this.permissions,
        settings: this.settings,
        instructions: options.instructions?.text,
        clock: this.clock,
        lanes: options.agentLanes ?? [],
        onChange: (agent) => {
          options.onAgentChange?.(agent);
          const previous = this.agentStates.get(agent.id);
          this.agentStates.set(agent.id, agent.status);
          if (
            previous !== agent.status &&
            (agent.status === "done" || agent.status === "failed" || agent.status === "stopped")
          ) {
            options.hooks?.emitEvent("onAgentDone", { agentId: agent.id, status: agent.status });
            this.notifier.agentDone(agent.id, agent.status, agent.description);
          }
        },
        onEvent: (agent, event) => {
          options.plugins?.emit(event, agent.id);
          this.feedOf(agent.id).record(event);
          this.showAgentActivity(agent, event);
        },
      }),
      clock: this.clock,
      customizations: this.customizations,
      permissions: this.permissions,
      sandboxMode: this.settings.sandboxMode,
      search: options.search,
      mcp: options.mcp,
      plugins: options.plugins,
      hooks: options.hooks,
      swarmToolsFor: ({ isMain, memberName, permissions }) => {
        const manager = this.swarmManager;
        if (!manager || !manager.isActive()) return [];
        if (isMain) {
          return createSwarmTools({ manager, memberName: COORDINATOR_NAME, permissions });
        }
        if (memberName && manager.status().members.some((m) => m.name === memberName)) {
          return createSwarmTools({ manager, memberName, permissions });
        }
        return [];
      },
      sessionControl: options.io.isHeadless ? undefined : this.createSessionControl(),
      askUser: options.io.isHeadless
        ? options.onQuestion
        : (questions, signal) =>
            this.withPrompt(async (write) => {
              await this.io.input?.drain();
              return promptQuestions(questions, {
                ask: (question, stop) => this.io.ask(question, stop),
                pick:
                  this.isInteractive && caps.cursor
                    ? (title, items, stop) =>
                        pickFromMenu(title, items, { input: this.io.input!, write, caps, signal: stop })
                    : undefined,
                write,
                caps,
                signal: signal ?? this.turn?.signal,
                frame: () => this.view?.frame(),
              });
            }),
    });
    this.manager = new LaneManager({
      store,
      artifacts: this.services.artifacts,
      snapshots: this.services.snapshots,
      clock: this.clock,
      hasPendingToolUse: (lane) => lane instanceof ApiLane && lane.activeBranch !== null,
      onNotice: (notice) => this.notify(notice),
    });
    this.commands = this.defineCommands();
    this.runtime.notices.onPost((notice) => {
      if (notice.isQuiet && this.view) this.view.betweenTexts(() => this.showAnswer(notice));
    });
    this.screen.setPinned?.(() => this.renderTypedAhead());
    if (options.plugins) options.plugins.onLog = (message) => this.notify(message);
    if (options.hooks) options.hooks.onLog = (message) => this.notify(message);
  }

  static async open(options: ReplSessionOptions): Promise<ReplSession> {
    const { projectRoot, sessionId, baseDir, clock } = options;
    const store = FileSessionStore.open({ projectRoot, sessionId, baseDir, clock });
    try {
      const session = new ReplSession(options, store);
      session.notices.push(...(options.notices ?? []), ...store.recoveryNotices);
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

  get continuationPrompt(): string {
    const { caps } = this.screen;
    return isRich(caps) ? style(caps, "muted", "┊ ") : "... ";
  }

  get commandList(): { name: string; detail: string }[] {
    const { commands, skills } = this.customizations;
    const order = (group: CommandGroup): number => COMMAND_GROUPS.indexOf(group);
    return [
      ...this.commands
        .toSorted((left, right) => order(left.group) - order(right.group))
        .map(({ name, summary }) => ({ name, detail: summary })),
      ...[
        ...commands,
        ...(this.options.plugins?.commands ?? []),
        ...skills,
        ...(this.options.mcp?.prompts ?? []).map(({ name, server }) => ({ name, description: `prompt from ${server}` })),
      ].map(({ name, description }) => ({ name, detail: description })),
    ];
  }

  get commandNames(): string[] {
    const { commands, skills } = this.customizations;
    return [
      ...this.commands.flatMap(({ name, aliases = [] }) => [name, ...aliases]),
      ...[
        ...commands,
        ...skills,
        ...(this.options.plugins?.commands ?? []),
        ...(this.options.mcp?.prompts ?? []),
      ].map(({ name }) => name),
    ];
  }

  get artifactRefs(): string[] {
    return this.services.artifacts.list().map(({ ref }) => ref);
  }

  get branchIds(): string[] {
    return listBranches(this.store).map(({ branchId }) => branchId);
  }

  get swarm(): SwarmManager<HarnessRuntime> | undefined {
    return this.swarmManager;
  }

  get swarmWorkerNames(): string[] {
    if (!this.swarmManager?.isActive()) return [];
    return this.swarmManager
      .status()
      .members.filter((m) => m.role === "worker" && m.state !== "killed")
      .map((m) => m.name);
  }

  get swarmChannelNames(): string[] {
    if (!this.swarmManager?.isActive()) return [];
    return this.swarmManager.status().channels.map((ch) => ch.name);
  }

  get memoryIds(): string[] {
    return this.navigation.projectMemory.list().map((entry) => entry.id);
  }

  get prompt(): string {
    const lane = this.activeLane;
    const branch = lane instanceof ApiLane ? lane.activeBranch : null;
    if (isRich(this.screen.caps)) return renderTrunkPrompt(this.promptState, this.screen.caps);
    return `mh:${this.manager.activeKey}${branch ? `[${branch.branchId} paused]` : ""}> `;
  }

  private get promptState(): TrunkPromptState {
    const lane = this.activeLane;
    const { mode } = this.permissions;
    return {
      modelId: lane.modelId,
      warmth: lane.lastActiveAt > 0 ? lane.warmth(this.clock.now()) : undefined,
      mode: mode === "ask" ? undefined : mode,
      pausedBranchId: lane instanceof ApiLane ? lane.activeBranch?.branchId : undefined,
    };
  }

  animatePrompt(frame: number): string {
    const { lastActiveAt, ttlMs } = this.activeLane;
    const remaining = lastActiveAt > 0 ? (lastActiveAt + ttlMs - this.clock.now()) / ttlMs : undefined;
    return renderLivePrompt({ ...this.promptState, remaining }, this.screen.caps, frame);
  }

  private get leaves(): Leaf[] {
    return visibleRecords(this.store).flatMap((record): Leaf[] => {
      if (record.kind === "branch_close") return [record.exit === "discard" ? "discard" : "fold"];
      const isPrompt =
        record.kind === "turn_event" &&
        record.type === "user" &&
        !record.text?.startsWith(HARNESS_TEXT_PREFIX);
      return isPrompt ? ["turn"] : [];
    });
  }

  async greet(isSkipped: () => boolean, { isIntroduced = false } = {}): Promise<void> {
    const { caps } = this.screen;
    const write = (text: string): void => this.io.write(text);
    if (!isRich(caps) || caps.columns < BONSAI_MIN_COLUMNS) return write(this.banner);
    const { source, directory, mode, notes } = this.describeSession();
    const muted = (text: string): string => style(caps, "muted", text);
    const { leaves } = this;
    const isNew = leaves.length === 0;
    const text = [
      style(caps, "bold", "MemoryHarness"),
      `${style(caps, "bold", friendlyModel(this.activeLane.modelId))} ${muted(`through ${source}`)}`,
      muted(`${directory}  ·  ${mode}`),
      "",
      describeKeys(caps),
    ];
    const drawing = isNew
      ? growLogo(text, caps)
      : growBonsai({ seed: this.store.sessionId, leaves, text }, caps);
    const ground = renderTrunkNotes(notes, caps);
    await play((progress) => (progress < 1 ? `\n${drawing(progress)}` : `\n${drawing(1)}\n${ground}`), {
      write,
      caps,
      durationMs: BANNER_MS,
      isSkipped: () => (isNew && isIntroduced) || isSkipped(),
    });
  }

  async sayGoodbye(isSkipped: () => boolean): Promise<void> {
    const { caps } = this.screen;
    const { sessionId } = this.store;
    const write = (text: string): void => this.io.write(text);
    const { leaves } = this;
    if (!isRich(caps) || caps.columns < BONSAI_MIN_COLUMNS || leaves.length === 0) {
      return write(`\nSession saved. Resume it with --session ${sessionId}\n`);
    }
    const turns = leaves.filter((leaf) => leaf === "turn").length;
    const branches = leaves.length - turns;
    const muted = (text: string): string => style(caps, "muted", text);
    const grown = [plural(turns, "turn"), ...(branches > 0 ? [`${branches} ${branches === 1 ? "branch" : "branches"}`] : [])];
    const tree = growBonsai(
      {
        seed: sessionId,
        leaves,
        isRooted: false,
        text: [
          style(caps, "bold", "Session saved"),
          muted(`it grew ${grown.join(" and ")}`),
          "",
          muted("pick it up again with"),
          `mh --resume ${sessionId}`,
        ],
      },
      caps,
    );
    await play((progress) => `\n${tree(progress)}`, { write, caps, durationMs: FAREWELL_MS, isSkipped });
  }

  private describeSession(): Omit<TrunkBannerState, "modelId"> {
    const { kind } = this.targets.get(this.manager.activeKey!)!;
    const home = this.options.homeDir ?? homedir();
    const { projectRoot } = this.store;
    const directory = projectRoot.startsWith(`${home}/`) ? `~${projectRoot.slice(home.length)}` : projectRoot;
    return {
      source: kind === "sim" ? "the offline simulator" : kind,
      directory: shortenPath(sanitizeLine(directory)),
      mode: MODE_TEXT[this.permissions.mode],
      notes: this.startupNotes.flatMap((note) => note.split("\n")),
    };
  }

  get banner(): string {
    const lane = this.activeLane;
    const isSimulated = this.targets.get(this.manager.activeKey!)!.kind === "sim";
    if (isRich(this.screen.caps)) {
      return renderTrunkBanner({ modelId: lane.modelId, ...this.describeSession() }, this.screen.caps);
    }
    return [
      `MemoryHarness session ${this.store.sessionId} in ${this.store.projectRoot}`,
      `Lane ${lane.id} (${lane.modelId}). Type /help for commands.`,
      ...(isSimulated ? ["The sim lane is offline: replies are canned and costs are simulated."] : []),
      ...this.startupNotes,
      "",
    ].join("\n");
  }

  get startupNotes(): string[] {
    return [...this.notices, ...this.cliPermissionHint()];
  }

  async runOnce(
    prompt: string,
    onEvent: (event: LaneEvent) => void,
    { suffix = "", signal }: { suffix?: string; signal?: AbortSignal } = {},
  ): Promise<PromptResult> {
    if (signal?.aborted) return { stopReason: "aborted", text: "" };
    await this.prepare();
    const input = (await this.expandSlash(prompt)) ?? (await this.readInput(prompt));
    if (!`${input.text}${suffix}`.trim()) return { stopReason: "end_turn", text: "" };
    this.navigation.notePrompt(input.typed ?? input.text);
    const isFreshSession = !this.store
      .getRecords()
      .some((r) => r.kind === "turn_event" && r.type === "user");
    const turn1Map = isFreshSession
      ? await this.navigation.renderTurn1StartingMap(input.typed ?? input.text)
      : "";
    const turn = new AbortController();
    const stop = (): void => turn.abort();
    if (signal?.aborted) stop();
    signal?.addEventListener("abort", stop, { once: true });
    this.turn = turn;
    this.busy = true;
    const baseText = `${input.text}${suffix}`;
    let next: LaneTurnInput = {
      ...input,
      typed: input.typed ?? input.text,
      text: turn1Map && !baseText.includes("<starting_map>") ? `${turn1Map}\n\n${baseText}` : baseText,
    };
    try {
      for (;;) {
        const result = await this.runHeadlessTurn(next, turn.signal, onEvent);
        if (!COMPLETED_STOP_REASONS.has(result.stopReason)) return result;
        await this.agents.waitForUpdate(turn.signal);
        if (turn.signal.aborted) return { ...result, stopReason: "aborted" };
        if (!this.hasNotices) return result;
        next = { text: this.takeNotices().texts.join("\n\n") };
      }
    } finally {
      signal?.removeEventListener("abort", stop);
      this.turn = undefined;
      this.busy = false;
    }
  }

  private async runHeadlessTurn(
    input: LaneTurnInput,
    signal: AbortSignal,
    onEvent: (event: LaneEvent) => void,
  ): Promise<PromptResult> {
    const answer: string[] = [];
    const result: PromptResult = { stopReason: "error", text: "" };
    for await (const event of this.runLaneTurn(input, signal)) {
      onEvent(event);
      if (event.type === "tool_call") answer.length = 0;
      else if (event.type === "text") {
        answer.push(event.text);
        result.text = answer.join("\n\n");
      } else if (event.type === "error" && !event.retryable) result.error = event.message;
      else if (event.type === "turn_end") result.stopReason = event.stopReason;
    }
    await this.options.hooks?.runEvent("onTurnEnd", {
      agentId: MAIN_AGENT_ID,
      status: result.stopReason,
    });
    return result;
  }

  private async *runLaneTurn(input: LaneTurnInput, signal: AbortSignal): AsyncGenerator<LaneEvent> {
    for await (const event of this.manager.runTurn(input, signal)) {
      this.options.plugins?.emit(event, MAIN_AGENT_ID);
      if (this.isInteractive) this.feedOf(MAIN_AGENT_ID).record(event);
      yield event;
    }
  }

  get hasPlanned(): boolean {
    return this.planned.length > 0;
  }

  takeOverPlan(from: ReplSession): void {
    this.planned = from.planned.splice(0);
  }

  async runPlanned(): Promise<CommandOutcome> {
    const step = this.planned.shift()!;
    if ("input" in step) {
      this.print(style(this.screen.caps, "muted", "Continuing with the rest of your message."));
      const input = continueRequest(step);
      return this.perform(input.typed, async () => {
        await this.runPrompt(input);
        return "continue";
      });
    }
    const { line, rewinds, skipsLast } = step;
    this.screen.commit(`${this.prompt}${sanitizeText(line)}`);
    if (!rewinds) return this.handleLine(line);
    return this.perform(line, async () => {
      await this.rewind(rewinds, { isPlanned: true, skipsLast });
      return "continue";
    });
  }

  async handleLine(line: string): Promise<CommandOutcome> {
    const text = line.trim();
    return text ? this.perform(text, () => this.runLine(text)) : "continue";
  }

  private async runLine(text: string): Promise<CommandOutcome> {
    if (text.startsWith("!")) {
      await this.runShellCommand(text.slice(1).trim());
      return "continue";
    }
    if (!text.startsWith("/")) {
      await this.runPrompt(await this.readInput(text));
      return "continue";
    }
    const { name, rest } = parseSlash(text);
    const command = this.findCommand(name);
    if (
      command &&
      !(command.yieldsToSkill && this.customizations.skills.some((skill) => skill.name === name))
    ) {
      return (await command.run(rest)) ?? "continue";
    }
    const input = await this.expandSlash(text);
    if (!input) throw new Error(`Unknown command /${name}. Type /help for the list.`);
    if (input.text.trim()) await this.runPrompt(input);
    return "continue";
  }

  private async perform(text: string, run: () => Promise<CommandOutcome>): Promise<CommandOutcome> {
    if (this.busy) throw new Error("A command is already running");
    this.busy = true;
    if (LEAVES_WINDOW.test(text)) await this.leaveWindow();
    const feed = this.feedOf(MAIN_AGENT_ID);
    feed.say(text);
    if (/^[/!]/.test(text)) this.mirror = feed;
    try {
      return await run();
    } catch (error) {
      this.planned = [];
      this.printError(error);
      return "continue";
    } finally {
      await this.instant;
      await this.screen.settled?.();
      this.mirror = undefined;
      this.busy = false;
    }
  }

  get agents(): AgentManager<HarnessRuntime> {
    return this.runtime.agents!;
  }

  get hasNotices(): boolean {
    return !this.runtime.notices.isEmpty || this.arrivals.length > 0;
  }

  get isWatching(): boolean {
    return this.watcher !== undefined;
  }

  onNotice(listener: () => void): () => void {
    this.wake = listener;
    const stopListening = this.runtime.notices.onPost(listener);
    return () => {
      this.wake = undefined;
      stopListening();
    };
  }

  async whenPromptsClose(): Promise<void> {
    while (this.openPrompts > 0) await this.promptQueue;
  }

  async runNotices(): Promise<void> {
    if (this.busy || !this.hasNotices) return;
    this.busy = true;
    try {
      for (const show of this.arrivals.splice(0)) show();
      if (this.runtime.notices.isEmpty) return;
      const { notices, texts } = this.takeNotices();
      if (notices.every(({ isQuiet }) => isQuiet)) this.sideContext.push(...texts);
      else await this.runPrompt({ text: texts.join("\n\n") });
    } catch (error) {
      this.printError(error);
    } finally {
      await this.instant;
      await this.screen.settled?.();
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
    this.isClosing = true;
    this.watcher?.abort();
    for (const job of this.jobs) job.abort();
    this.screen.close();
    if (this.swarmManager) await this.swarmManager.close();
    await this.agents.close();
    await this.options.hooks?.drain();
    this.navigation.recordSessionClose();
    if (this.ownsNavigation) this.navigation.close();
    this.runtime.close();
    for (const { lane } of this.manager.listLanes()) lane?.close?.();
    await this.store.close();
  }

  private async start({ lane, modelId, endpoint }: ReplSessionOptions): Promise<void> {
    this.feedOf(MAIN_AGENT_ID);
    const { permissionMode } = this.settings;
    const { warnings = [], sources = [] } = this.options.instructions ?? {};
    this.notices.push(...warnings.map((warning) => `Instructions: ${warning}`));
    this.notices.push(
      ...this.describeCustomizationProblems(),
      ...describeMcpProblems(this.options.mcp?.list() ?? []),
      ...describePluginProblems(this.options.plugins?.list() ?? []),
      ...(this.options.plugins?.takeMessages() ?? []),
      ...describeHookProblems(this.options.hooks?.list() ?? []),
      ...(this.options.hooks?.takeMessages() ?? []),
    );
    await this.navigation.prepare();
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
      await this.manager.activate(this.ensureRegistered(target));
      if (sources.length > 0) {
        this.notices.push(`Instructions from ${sources.join(", ")}.`);
      }
      return;
    }
    for (const [key, lane] of plan.lanes) {
      this.ensureRegistered(lane, this.buildLane(lane, lane.laneId));
    }
    await this.manager.activate(plan.activeKey);
    this.notices.push(`Resumed on lane ${plan.activeKey}.`);
    if (hasActiveSwarmState(this.store.sessionDir)) {
      const swarm = this.ensureSwarmManager();
      const status = swarm.status();
      this.notices.push(
        `Swarm "${status.title}" restored (${status.members.length} members, board #${status.headSeq}). Alt-S opens the board.`,
      );
    }
    if (requested && laneKey(requested) !== plan.activeKey) {
      this.declinedLane = laneKey(requested);
      this.notices.push(`To move to ${laneKey(requested)}, use /model ${laneKey(requested)}.`);
    }
  }

  private describeCustomizationProblems(): string[] {
    const { warnings, commands } = this.customizations;
    const shadowed = commands
      .filter(({ name }) => this.findCommand(name))
      .map(({ name, label }) => `${label}: cannot be used because /${name} is a built-in command`);
    const problems = [...warnings, ...shadowed];
    const hidden = problems.length - MAX_STARTUP_PROBLEMS;
    return [
      ...problems.slice(0, MAX_STARTUP_PROBLEMS),
      ...(hidden > 0 ? [`${plural(hidden, "more problem")} with skills and commands.`] : []),
    ];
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
    const discoveredContextWindow = this.modelList?.found.find(
      (model) => model.kind === kind && model.modelId === modelId,
    )?.contextWindowTokens;
    return this.createLane({
      ...settings,
      instructions: this.options.instructions?.text,
      getSteering: () => this.takeSteering(),
      ...this.runtime.laneExtensions,
      kind,
      modelId,
      endpoint,
      discoveredContextWindow,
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

  private takeSteering(): string[] {
    const lines = this.isSteerable ? (this.io.input?.takeQueuedLines() ?? []) : [];
    if (lines.length > 0) this.request = { text: lines.join("\n") };
    for (const line of lines) {
      this.feedOf(MAIN_AGENT_ID).say(line);
      this.print(
        this.view?.trunk?.steer(line) ??
          style(this.screen.caps, "accent", `> ${sanitizeText(line)}`),
      );
    }
    return [...lines, ...this.takeNotices().texts];
  }

  private takeNotices(): { notices: BackgroundNotice[]; texts: string[] } {
    const notices = this.runtime.notices.take();
    for (const notice of notices) {
      if (notice.isQuiet) this.showAnswer(notice);
      else this.printNote(sanitizeLine(notice.title));
    }
    return { notices, texts: notices.map(describeNotice) };
  }

  private printNote(title: string): void {
    const mark = this.screen.caps.unicode ? "◆" : "*";
    this.feedOf(MAIN_AGENT_ID).output(style(this.screen.caps, "accent", `${mark} ${title}`));
    this.print(this.view?.trunk?.note(title) ?? style(this.screen.caps, "accent", `${mark} ${title}`));
  }

  private showAnswer(notice: BackgroundNotice): void {
    if (this.shownNotices.has(notice)) return;
    this.shownNotices.add(notice);
    const { caps } = this.screen;
    const { source, title, answer } = notice;
    const agent = this.agents.find(source);
    if (!agent) return this.printNote(sanitizeLine(title));
    const elapsed = describeElapsed((agent.endedAt ?? this.clock.now()) - agent.startedAt);
    const outcome = { queued: "answers", running: "answers", done: "answers", failed: "could not finish", stopped: "was stopped" };
    const model = style(caps, "bold", friendlyModel(agent.target.modelId));
    const task = style(caps, "muted", `${source} after ${elapsed}: ${sanitizeLine(agent.userMessages.at(-1) ?? agent.description)}`);
    const mark = style(caps, "bough", caps.unicode ? "⇄" : "*");
    const headline = truncateWidth(`${mark} ${model} ${outcome[agent.status]}  ${task}`, caps.columns - 1, "…");
    this.feedOf(MAIN_AGENT_ID).output(headline);
    this.print(headline);
    this.print(`${renderMarkdown(answer ?? "", { caps }).trimEnd()}\n\n`);
  }

  private feedOf(id: string): AgentFeed {
    const known = this.feeds.get(id);
    if (known) return known;
    const feed = new AgentFeed(() => this.clock.now());
    this.feeds.set(id, feed);
    if (id === MAIN_AGENT_ID) this.replayConversation(feed);
    return feed;
  }

  private listHelpers(): HelperView[] {
    return this.agents.list().map((agent) => ({
      ...agent,
      modelId: agent.target.modelId,
      activity: agent.activity.replace(/^\S+/, describeActivity),
      requests: agent.usage.requests,
    }));
  }

  private countAgents(wanted: AgentView["status"]): number {
    return this.agents.list().filter(({ status }) => status === wanted).length;
  }

  private listRunningHelpers(): HelperView[] {
    return this.listHelpers().filter(({ status }) => status === "running");
  }

  promptHeader(frame: number): readonly string[] {
    return renderAgentStrip(this.listRunningHelpers(), this.screen.caps, {
      now: this.clock.now(),
      frame,
      hint: WATCH_HINT,
      queued: this.countAgents("queued"),
    });
  }

  private renderTypedAhead(): readonly string[] {
    const { input } = this.io;
    if (!input?.isInteractive) return [];
    const canMove = this.shellDetach !== undefined || (this.view?.hasSlowShell ?? false);
    const hints = [
      ...(this.view && this.listRunningHelpers().length > 0 ? [WATCH_HINT] : []),
      ...(canMove ? ["ctrl-b to keep it running in the background"] : []),
    ];
    return renderTypedAhead(input.typedAhead, hints, this.screen.caps);
  }

  acceptTyped(): void {
    const { input } = this.io;
    if (!this.busy) {
      this.wake?.();
      this.queued?.();
    }
    if (!this.busy || !input) return;
    const isInstant = (line: string): boolean => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("/")) return false;
      const { name, rest } = parseSlash(trimmed);
      const flag = this.findCommand(name)?.isInstant;
      return typeof flag === "function" ? flag(rest) : flag === true;
    };
    for (let line = input.takeQueuedCommand(isInstant); line; line = input.takeQueuedCommand(isInstant)) {
      const { name, rest } = parseSlash(line.trim());
      const command = this.findCommand(name)!;
      const echo = line.trim();
      const previous = this.instant;
      this.instant = previous.then(async () => {
        await new Promise<void>((resolve) => {
          if (this.view) this.view.betweenTexts(resolve);
          else resolve();
        });
        const feed = this.feedOf(MAIN_AGENT_ID);
        const { mirror } = this;
        try {
          this.print(
            this.view?.trunk?.steer(echo) ?? style(this.screen.caps, "accent", `> ${sanitizeText(echo)}`),
          );
          feed.say(echo);
          this.mirror = feed;
          await command.run(rest);
        } catch (error) {
          this.printError(error);
        } finally {
          this.mirror = mirror;
        }
      });
    }
    const hasMessage = input.typedAhead.lines.some((line) => !/^\s*[/!]/.test(line));
    if (this.isSteerable && hasMessage) this.runtime.notices.hurry("message");
  }

  moveToBackground(): void {
    if (this.shellDetach) this.shellDetach.abort();
    else if (this.busy) this.runtime.notices.hurry("background");
  }

  async watchAgents(id?: string): Promise<void> {
    if (this.watcher || !isRich(this.screen.caps) || !this.isInteractive) return;
    await this.runWindowLoop({ kind: "agents", id });
  }

  async watchSwarmBoard(channel?: string): Promise<void> {
    if (this.watcher || !isRich(this.screen.caps) || !this.isInteractive) return;
    if (!this.swarmManager?.isActive()) return;
    await this.runWindowLoop({ kind: "board", channel });
  }

  private async runWindowLoop(
    initial: { kind: "agents"; id?: string } | { kind: "board"; channel?: string },
  ): Promise<void> {
    const { caps } = this.screen;
    const { input, suggest } = this.io;
    if (this.watcher || !isRich(caps) || !this.isInteractive) return;
    if (initial.kind === "agents") {
      this.window.selected = initial.id ?? this.choosePerson();
      this.window.scroll = 0;
    } else if (initial.channel) {
      this.swarmWindow.activeChannel = initial.channel.toLowerCase().replace(/^#/, "") || "main";
      this.swarmWindow.scroll = 0;
    }
    this.windowKind = initial.kind;
    this.isWindowWanted = true;
    this.seenAnswers.set(MAIN_AGENT_ID, this.feedOf(MAIN_AGENT_ID).answers);
    while (this.isWindowWanted) {
      const watcher = new AbortController();
      const desk = new PermissionDesk();
      this.watcher = watcher;
      let switchedTo: "agents" | "board" | undefined;
      try {
        if (this.windowKind === "agents") {
          const exit = await this.withPrompt(
            (write) => {
              this.desk = desk;
              return showAgentWindow({
                input: input!,
                write,
                caps,
                signal: watcher.signal,
                state: this.window,
                desk,
                suggest,
                listPeople: () => this.listPeople(),
                transcriptOf: (personId, frame) => this.renderTranscript(personId, frame),
                queued: () => (this.busy ? input!.typedAhead.lines : []),
                status: () => ({
                  mode: this.permissions.mode === "ask" ? undefined : this.permissions.mode,
                  costUsd: this.footerState(undefined).costUsd,
                }),
                send: (personId, text) => this.sendFromWindow(personId, text),
                stop: (personId) => this.stopPerson(personId),
                background: (personId) => {
                  if (personId === MAIN_AGENT_ID) this.moveToBackground();
                  else this.agents.hurry(personId, "background");
                },
                canOpenBoard: () => this.swarmManager?.isActive() === true,
              });
            },
            { isWatching: true },
          );
          if (exit === "board" && this.swarmManager?.isActive()) switchedTo = "board";
        } else {
          const manager = this.swarmManager;
          if (!manager?.isActive()) {
            this.isWindowWanted = false;
            break;
          }
          const result = await this.withPrompt(
            (write) =>
              showSwarmBoardWindow({
                input: input!,
                write,
                caps,
                signal: watcher.signal,
                state: this.swarmWindow,
                manager,
                desk,
              }),
            { isWatching: true },
          );
          if (result.switchTo === "agents") switchedTo = "agents";
        }
      } finally {
        this.watcher = undefined;
        this.desk = undefined;
        desk.close();
      }
      if (switchedTo) {
        this.windowKind = switchedTo;
        if (switchedTo === "agents") {
          this.window.selected = this.choosePerson();
          this.window.scroll = 0;
        }
        continue;
      }
      if (!watcher.signal.aborted || this.isClosing) this.isWindowWanted = false;
    }
    this.queued?.();
  }

  async leaveWindow(): Promise<void> {
    this.isWindowWanted = false;
    this.watcher?.abort();
    await this.whenPromptsClose();
  }

  async readFromWindow(): Promise<string | undefined> {
    const { input } = this.io;
    while (this.openPrompts > 0) {
      if (this.isWatching) {
        if (this.hasNotices) return undefined;
        const line = input?.takeQueuedCommand(() => true);
        if (line !== undefined) {
          this.screen.commit(`${this.prompt}${sanitizeText(line)}`);
          return line;
        }
      }
      const queued = new Promise<void>((resolve) => (this.queued = resolve));
      await Promise.race([this.promptQueue, queued]);
    }
    return undefined;
  }

  private choosePerson(): string {
    const people = this.listPeople();
    const isRunning = ({ status }: Person): boolean => status === "running";
    const last = people.find(({ id }) => id === this.window.selected);
    const agents = people.slice(1);
    return ((last && isRunning(last) ? last : agents.findLast(isRunning)) ?? last ?? agents.at(-1) ?? people[0]!).id;
  }

  private sendFromWindow(id: string, text: string): void {
    if (id !== MAIN_AGENT_ID && !/^[/!]/.test(text)) return void this.tellAgent(id, text);
    this.window.selected = MAIN_AGENT_ID;
    this.io.input!.enqueue(text);
  }

  private stopPerson(id: string): void {
    if (id === MAIN_AGENT_ID) this.interrupt();
    else void this.agents.stop(id).catch((error) => this.printError(error));
  }

  private listPeople(): Person[] {
    const { window, desk } = this;
    const describe = (id: string, lane: Lane | undefined, isRunning: boolean): Partial<Person> & Pick<Person, "marks"> => {
      const feed = this.feedOf(id);
      return {
        marks: feed.marks,
        isAsking: desk?.isAsking(id),
        hasNews: !isRunning && id !== window.selected && feed.answers > (this.seenAnswers.get(id) ?? 0),
        ...(lane
          ? {
              contextTokens: lane.estimatedTokens,
              contextBudgetTokens: lane.contextBudgetTokens,
              ...(lane.lastActiveAt > 0
                ? {
                    warmth: lane.warmth(this.clock.now()),
                    warmRemainingMs: lane.lastActiveAt + lane.ttlMs - this.clock.now(),
                  }
                : {}),
            }
          : {}),
      };
    };
    const isBusy = this.view !== undefined;
    const last = this.periods.at(-1);
    const { requestCount, totalCostUsd } = this.services.telemetry.getSummary();
    return [
      {
        ...describe(MAIN_AGENT_ID, this.activeLane, isBusy),
        id: MAIN_AGENT_ID,
        modelId: this.activeLane.modelId,
        status: isBusy ? "running" : "done",
        description: "",
        activity: "",
        startedAt: last?.startedAt ?? this.clock.now(),
        endedAt: last?.endedAt,
        periods: this.periods,
        requests: requestCount,
        costUsd: totalCostUsd > 0 ? totalCostUsd : undefined,
        laneKind: isCliLaneKind(this.targets.get(this.manager.activeKey!)!.kind) ? "cli" : "api",
      },
      ...this.listHelpers().map((helper): Person => {
        const { id, ownerId, periods, usage, target } = this.agents.find(helper.id)!;
        return {
          ...helper,
          ...describe(id, this.agents.laneOf(id), isUnfinished(helper)),
          ownerId,
          periods,
          costUsd: usage.costUsd > 0 ? usage.costUsd : undefined,
          laneKind: isCliLaneKind(target.lane.split(":")[0] as LaneKind) ? "cli" : "api",
        };
      }),
    ];
  }

  private renderTranscript(id: string, frame: number): readonly string[] {
    const { caps } = this.screen;
    const muted = (text: string): string => style(caps, "muted", text);
    const feed = this.feedOf(id);
    const isMain = id === MAIN_AGENT_ID;
    const agent = this.agents.find(id);
    const isActive = isMain ? this.view !== undefined : agent?.status === "running";
    this.seenAnswers.set(id, feed.answers);
    if (!feed.isEmpty || isActive) return feed.render(caps, frame, { isActive });
    if (agent?.report) return renderMarkdown(agent.report, { caps }).split("\n");
    if (agent?.status === "queued") {
      return [muted(`In the queue: ${MAX_RUNNING_AGENTS} agents work at the same time. It starts by itself.`)];
    }
    if (!isMain) return [muted("nothing to show")];
    return [
      muted("Type a message to talk to this model."),
      ...(this.agents.list().length > 0
        ? []
        : [muted("/borrow <model> <task> starts another model beside it, and you can talk to both here.")]),
    ];
  }

  private async tellAgent(id: string, text: string): Promise<void> {
    const feed = this.feedOf(id);
    const { report } = this.agents.find(id)!;
    if (feed.isEmpty && report) feed.record({ type: "text", text: report });
    feed.say(text);
    try {
      const { context, attached } = await expandMentions(text, {
        projectRoot: this.store.projectRoot,
        homeDir: this.options.homeDir,
        supportsMedia: () => false,
      });
      if (attached.length > 0) feed.output(this.describeAttached(attached));
      await this.agents.tell(id, text, context);
    } catch (error) {
      feed.record({ type: "error", message: describeError(error), retryable: false });
    }
  }

  private describeAttached(attached: readonly string[]): string {
    const names = attached.map((name) => `@${sanitizeLine(name)}`).join(", ");
    return style(this.screen.caps, "muted", `Attached ${names}`);
  }

  private replayConversation(feed: AgentFeed): void {
    this.periods.length = 0;
    for (const record of visibleRecords(this.store)) {
      if (record.kind !== "turn_event") continue;
      const { type, text = "", toolCallId = "", toolName = "" } = record;
      const at = Date.parse(record.ts);
      if (type === "user") {
        if (this.periods.at(-1)?.endedAt === undefined && this.periods.length > 0) this.periods.at(-1)!.endedAt = at;
        this.periods.push({ startedAt: at });
        if (!/^\[Harness\b/.test(text)) feed.say(text, at);
      } else if (type === "assistant_text") feed.record({ type: "text", text }, at);
      else if (type === "tool_call") {
        feed.record({ type, toolCall: { id: toolCallId, name: toolName, args: record.toolArgs ?? {} } }, at);
      } else if (type === "tool_result") {
        const { toolResult = "", isError = false, artifactRefs } = record;
        feed.record({ type, toolResult: { toolUseId: toolCallId, content: toolResult, isError, artifactRefs } }, at);
      } else if (this.periods.length > 0) this.periods.at(-1)!.endedAt = at;
    }
    const last = this.periods.at(-1);
    if (last) last.endedAt ??= last.startedAt;
    this.seenAnswers.set(MAIN_AGENT_ID, feed.answers);
  }

  private async inBackground(label: string, run: (signal: AbortSignal) => Promise<string>): Promise<void> {
    const job = new AbortController();
    this.jobs.add(job);
    this.print(style(this.screen.caps, "muted", `${label} in the background; the result appears here.`));
    void run(job.signal)
      .then((text) => () => this.print(text))
      .catch((error: unknown) => () => this.printError(error))
      .then((show) => {
        this.jobs.delete(job);
        if (job.signal.aborted) return;
        if (this.view) return this.view.betweenTexts(show);
        this.arrivals.push(show);
        this.wake?.();
      });
  }

  private showAgentActivity({ id, activity }: AgentView, event: LaneEvent): void {
    if (event.type !== "tool_call" || !this.turn || this.screen.setLive) return;
    this.screen.setStatus(sanitizeLine(`${id} ${activity}`));
  }

  private notify(notice: string): void {
    const text = sanitizeText(notice);
    if (this.isStarted) this.print(style(this.screen.caps, "warning", `note: ${text}`));
    else this.notices.push(text);
  }

  private defineCommands(): Command[] {
    return [
      {
        name: "branch",
        group: "Context",
        usage: "/branch <goal>",
        summary: "Ask the model to explore a goal in a branch",
        run: (goal) => this.branch(goal),
      },
      {
        name: "fold",
        group: "Context",
        usage: "/fold",
        summary: "Close the paused branch with an automatic summary",
        run: () => this.closeBranch("fold"),
      },
      {
        name: "discard",
        group: "Context",
        usage: "/discard <reason>",
        summary: "Drop the paused branch from context; files are not reverted",
        run: (reason) => this.closeBranch("discard", reason),
      },
      {
        name: "tree",
        isInstant: true,
        group: "Context",
        usage: "/tree",
        summary: "Show each lane's trunk, branches, and recall refs",
        run: () => this.unfurl(cascade(this.screen.caps, "bough", this.renderTree())),
      },
      {
        name: "unfold",
        isInstant: true,
        group: "Context",
        usage: "/unfold <ref|*> [--fts|--regex|--literal] [query]",
        summary: "Read or search stored artifacts (out_N, br_N, cap_N, ep_N, or *)",
        run: (rest) => this.unfold(rest),
      },
      {
        name: "diff",
        isInstant: true,
        group: "Context",
        usage: "/diff [branchId]",
        summary: "Show the workspace diff of a branch",
        run: (rest) => this.showBranchDiff(rest),
      },
      {
        name: "restore",
        group: "Context",
        usage: "/restore [branchId] [--force]",
        summary: "Revert workspace file changes made during a branch",
        run: (rest) => this.restoreBranchChanges(rest),
      },
      {
        name: "model",
        group: "Models",
        aliases: ["switch"],
        usage: "/model [lane|model] [--fresh|--resume]",
        summary: "Switch to another model and keep the session (alias /switch)",
        run: (rest) => this.switchLane(rest),
      },
      {
        name: "effort",
        group: "Models",
        usage: `/effort [${EFFORTS.join("|")}]`,
        summary: "Show or change the model's reasoning effort",
        run: (rest) => this.changeEffort(rest),
      },
      {
        name: "borrow",
        isInstant: true,
        group: "Models",
        usage: "/borrow [lane|model] [task]",
        summary: "Give another model one task while you keep working",
        run: (rest) => this.borrow(rest),
      },
      {
        name: "review",
        group: "Tools",
        yieldsToSkill: true,
        usage: "/review [base] [--staged] [--lanes <a,b>]",
        summary: "Run parallel adversarial read-only code review across models or lenses",
        run: (rest) => this.review(rest),
      },
      {
        name: "context",
        isInstant: true,
        group: "Context",
        usage: "/context",
        summary: "Show what fills the context",
        run: () => this.unfurl((growth) => this.renderContext(easeOut(growth))),
      },
      {
        name: "compact",
        group: "Context",
        usage: "/compact [focus]",
        summary: "Summarize the conversation into a new epoch",
        run: (focus) => this.compact(focus),
      },
      {
        name: "undo",
        group: "Conversation",
        usage: "/undo",
        summary: "Take back the last message and the file changes it caused",
        run: () => this.rewind("undo"),
      },
      {
        name: "redo",
        group: "Conversation",
        usage: "/redo",
        summary: "Bring back what /undo removed",
        run: () => this.rewind("redo"),
      },
      {
        name: "permissions",
        isInstant: true,
        group: "Tools",
        usage: "/permissions [mode <mode> | remove <n>]",
        summary: "Show or change the permission mode and this project's saved approvals",
        run: (rest) => this.managePermissions(rest),
      },
      {
        name: "stats",
        isInstant: true,
        group: "Session",
        aliases: ["cost"],
        usage: "/stats",
        summary: "Show cache hit rate, cost, tokens, limits left, and lane warmth (alias /cost)",
        run: () => this.unfurl((growth) => this.renderStats(easeOut(growth))),
      },
      {
        name: "analytics",
        isInstant: true,
        group: "Session",
        usage: "/analytics [--all] [--days <n>]",
        summary: "Show cross-session cost, cache reuse, and offloading savings",
        run: (rest) => this.showAnalytics(rest),
      },
      {
        name: "tasks",
        isInstant: true,
        group: "Tools",
        usage: "/tasks [<id> | stop <id|all>]",
        summary: "Show agents and background commands, or stop them",
        run: (rest) => this.manageTasks(rest),
      },
      {
        name: "login",
        group: "Models",
        usage: "/login [account]",
        summary: "Sign in to Claude or Google, or save an API key",
        run: (rest) => this.signIn(rest.trim() || undefined),
      },
      {
        name: "logout",
        group: "Models",
        usage: "/logout <account>",
        summary: "Sign out, or remove a saved API key",
        run: async (rest) => {
          if (!rest.trim() && !this.isInteractive) throw new Error("Usage: /logout <account>");
          await logout(rest.trim() || undefined, this.loginTools);
          this.modelList = undefined;
        },
      },
      {
        name: "mcp",
        group: "Tools",
        usage: "/mcp [trust|login|logout|restart|tools <name>]",
        summary: "Show the MCP servers, approve them, or sign in to them",
        run: (rest) => this.manageMcp(rest),
      },
      {
        name: "plugins",
        group: "Tools",
        usage: "/plugins [trust]",
        summary: "Show the plugins, or approve the ones in this repository",
        run: (rest) => this.managePlugins(rest),
      },
      {
        name: "hooks",
        group: "Tools",
        usage: "/hooks [trust]",
        summary: "Show shell hooks, or approve the ones in this repository",
        run: (rest) => this.manageHooks(rest),
      },
      {
        name: "skills",
        isInstant: true,
        group: "Tools",
        usage: "/skills",
        summary: "List the skills that the model and you can start",
        run: () => this.listSkills(),
      },
      {
        name: "clear",
        group: "Conversation",
        usage: "/clear",
        summary: "Close this session and start a new one on the same lane",
        run: () => this.startOver(),
      },
      {
        name: "fork",
        group: "Conversation",
        usage: "/fork [name]",
        summary: "Fork this session into an independent copy and switch to it",
        run: (rest) => this.forkCurrentSession(rest),
      },
      {
        name: "plan",
        group: "Conversation",
        usage: "/plan [on|off|status|<goal>]",
        summary: "Toggle or enter read-only plan mode (saves and restores permission mode)",
        run: (rest) => this.handlePlan(rest),
      },
      {
        name: "swarm",
        group: "Tools",
        isInstant: isSwarmInstantSubcommand,
        usage: "/swarm [<goal> | board | status | post | channel | kill | monitor]",
        summary: "Coordinate a native agent swarm on a shared board (Alt-S opens the board)",
        run: (rest) => this.handleSwarm(rest),
      },
      {
        name: "remember",
        group: "Context",
        usage: REMEMBER_USAGE,
        summary: "Save a structured project memory outside the repository",
        run: (rest) =>
          runRememberCommand(
            {
              store: this.navigation.projectMemory,
              projectRoot: this.store.projectRoot,
              codeMap: this.navigation.enabled ? this.navigation.codeMap : undefined,
              print: (text) => this.print(text),
            },
            rest,
          ),
      },
      {
        name: "memory",
        isInstant: isMemoryInstantSubcommand,
        group: "Context",
        usage: MEMORY_USAGE,
        summary: "List, search, remove, clear, or audit project memories and doc references",
        run: (rest) =>
          runMemoryCommand(
            {
              store: this.navigation.projectMemory,
              projectRoot: this.store.projectRoot,
              codeMap: this.navigation.enabled ? this.navigation.codeMap : undefined,
              print: (text) => this.print(text),
            },
            rest,
          ),
      },
      {
        name: "sessions",
        group: "Conversation",
        aliases: ["resume"],
        usage: "/sessions [id or words]",
        summary: "Open an earlier session of this project, also by words that appear in it (alias /resume)",
        run: (id) => this.openSession(id),
      },
      {
        name: "export",
        isInstant: true,
        group: "Conversation",
        usage: "/export [path]",
        summary: "Save the transcript as Markdown",
        run: (filePath) => this.exportTranscript(filePath),
      },
      {
        name: "doctor",
        isInstant: true,
        group: "Session",
        usage: "/doctor",
        summary: "Check the runtime, configuration, and model access",
        run: () => this.diagnose(),
      },
      {
        name: "bench",
        isInstant: true,
        group: "Session",
        usage: "/bench [S1,S2...]",
        summary: "Run the offline evaluation suite",
        run: (rest) => this.bench(rest),
      },
      {
        name: "help",
        isInstant: true,
        group: "Session",
        usage: "/help",
        summary: "Show this list",
        run: () => this.unfurl(cascade(this.screen.caps, "ember", this.renderHelp())),
      },
      { name: "exit", group: "Session", usage: "/exit", summary: "Close the session", run: () => "exit" },
    ];
  }

  private printError(error: unknown): void {
    const { caps } = this.screen;
    this.print(style(caps, "error", `${isRich(caps) ? "✗" : "error:"} ${describeError(error)}`));
  }

  private print(text: string): void {
    this.mirror?.output(text);
    this.screen.commit(text);
  }

  private unfurl(reveal: Reveal, durationMs = LIST_REVEAL_MS): void {
    if (this.screen.reveal) this.mirror?.output(reveal(1));
    if (this.screen.reveal) this.screen.reveal(reveal, durationMs);
    else this.print(reveal(1));
  }

  private get isInteractive(): boolean {
    return this.io.input?.isInteractive ?? false;
  }

  private withPrompt<T>(
    run: (write: (text: string) => void) => Promise<T>,
    { isWatching = false } = {},
  ): Promise<T> {
    const { io, screen } = this;
    if (!isWatching) this.watcher?.abort();
    const write = (text: string): void => io.write(screen.caps.plain ? stripAnsi(text) : text);
    const show = async (): Promise<T> => {
      const release = screen.hold();
      const startedAt = Date.now();
      try {
        return await run(write);
      } finally {
        if (!isWatching) this.view?.excludeWait(Date.now() - startedAt);
        release();
        this.openPrompts -= 1;
      }
    };
    this.openPrompts += 1;
    const result = this.promptQueue.then(() => (io.input ? io.input.interject(show) : show()));
    this.promptQueue = result.catch(() => undefined);
    return result;
  }

  private async askPermission(
    request: PermissionRequest,
    { grants }: PromptDetails,
  ): Promise<PermissionDecision> {
    const { io, screen, desk } = this;
    const signal = request.signal ?? this.turn?.signal;
    this.options.hooks?.emitEvent("onPermissionNeeded", {
      tool: request.toolName,
      path: typeof request.args["path"] === "string" ? request.args["path"] : undefined,
      agentId: request.agent ?? MAIN_AGENT_ID,
    });
    this.notifier.permissionNeeded(request.toolName, request.target);
    if (desk) {
      const card = describePermission(request, grants, screen.caps);
      const startedAt = Date.now();
      const asker = /^ag_\d+/.exec(request.agent ?? "")?.[0] ?? MAIN_AGENT_ID;
      const decision = fitsCard(card.lines, screen.caps) ? await desk.ask(asker, card, signal) : undefined;
      this.view?.excludeWait(Date.now() - startedAt);
      if (decision) return decision;
    }
    const input = io.input ?? {
      isInteractive: false,
      ask: (question: string, signal?: AbortSignal) => io.ask(question, signal),
      readKey: async () => undefined,
      drain: async () => undefined,
    };
    return this.withPrompt((write) =>
      promptPermission(request, {
        input,
        write,
        caps: screen.caps,
        signal,
        grants,
        frame: this.view?.frame(),
      }),
    );
  }

  private async askLine(question: string): Promise<string | undefined> {
    return this.asTurn((signal) => this.withPrompt(() => this.io.ask(question, signal)));
  }

  private async pick<T>(title: string, items: readonly MenuItem<T>[]): Promise<T | undefined> {
    const { input } = this.io;
    if (!input?.isInteractive || items.length === 0) return undefined;
    return this.asTurn((signal) =>
      this.withPrompt((write) => pickFromMenu(title, items, { input, write, caps: this.screen.caps, signal })),
    );
  }

  private async asTurn<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const pending = new AbortController();
    const outer = this.turn;
    this.turn = pending;
    try {
      return await run(pending.signal);
    } finally {
      if (this.turn === pending) this.turn = this.view ? outer : undefined;
    }
  }

  private async askFor(question: string, usage: string): Promise<string | undefined> {
    if (!this.isInteractive) throw new Error(usage);
    return (await this.askLine(`${style(this.screen.caps, "bough", "?")} ${question} `))?.trim() || undefined;
  }

  lookUpModels(): Promise<void> {
    const now = this.clock.now();
    if (this.modelList && now - this.modelList.at <= MODEL_LIST_TTL_MS) return Promise.resolve();
    this.modelLookup ??= this.findModels()
      .then((found) => void (this.modelList = { at: now, found }))
      .finally(() => (this.modelLookup = undefined));
    return this.modelLookup;
  }

  private async findModels(): Promise<ModelChoice[]> {
    if (this.options.findModels) return this.options.findModels();
    const [claude, agy, ollama] = await Promise.all([probeClaude(), probeAgy(), probeOllama()]);
    const ready = listReadyLanes().filter(
      (kind) => (kind !== "claude-cli" || claude) && (kind !== "agy-cli" || agy),
    );
    return listModels([...ready, ...(ollama.isReachable ? (["ollama"] as const) : []), "sim"]);
  }

  private async pickModel(title: string, { skipsActive = false } = {}): Promise<string | undefined> {
    const lookup = this.lookUpModels();
    if (!this.modelList) await this.withStatus("looking up the models you can use", () => lookup);
    else void lookup.catch(() => undefined);
    const { found } = this.modelList!;
    const active = this.targets.get(this.manager.activeKey!)!;
    const known = [...this.targets.values()].filter(
      ({ kind, modelId }) =>
        !found.some((model) => model.kind === kind && model.modelId === modelId),
    );
    const all: ModelChoice[] = [...known.map(({ kind, modelId }) => ({ kind, modelId })), ...found];
    const order = (kind: LaneKind): number =>
      kind === active.kind ? -1 : kind === "sim" ? LANE_KINDS.length : LANE_KINDS.indexOf(kind);
    const isActive = ({ kind, modelId }: ModelChoice): boolean =>
      kind === active.kind && modelId === active.modelId;
    return this.pick(
      title,
      all
        .filter((model) => !skipsActive || !isActive(model))
        .toSorted((left, right) => order(left.kind) - order(right.kind))
        .map((model) => ({
          value: `${model.kind}:${model.modelId}`,
          label: `${model.kind}:${model.modelId}`,
          detail: model.detail,
          isCurrent: isActive(model),
        })),
    );
  }

  private async confirm(question: string): Promise<boolean> {
    return /^y(es)?$/i.test((await this.askLine(question))?.trim() ?? "");
  }

  private async pickTask(): Promise<void> {
    const { shells } = this.runtime;
    const agents = this.agents.list().map((agent) => ({
      value: agent.id,
      label: `${agent.id} ${agent.status}`,
      detail: agent.description,
      isCurrent: isUnfinished(agent),
    }));
    const jobs = shells.list().map((job) => ({
      value: job.id,
      label: `${job.id} ${job.status}`,
      detail: job.command,
      isCurrent: job.status === "running",
    }));
    const tasks = [...agents, ...jobs];
    const id = await this.pick("Agents and background commands", tasks);
    if (id === undefined) return;
    const isRunning = tasks.find(({ value }) => value === id)!.isCurrent;
    const action = isRunning
      ? await this.pick(id, [
          { value: "show", label: "Show", detail: "status and output" },
          { value: "stop", label: "Stop" },
        ])
      : "show";
    if (action === "show") {
      if (this.agents.find(id) && isRich(this.screen.caps)) await this.watchAgents(id);
      else this.showTask(id);
    }
    if (action === "stop") await this.stopTasks(id);
  }

  private async pickMcpServer(mcp: McpHub): Promise<void> {
    const name = await this.pick(
      "MCP servers",
      mcp.list().map(({ config, status, tools }) => ({
        value: config.name,
        label: config.name,
        detail: `${status.replaceAll("_", " ")}${tools.length > 0 ? `, ${plural(tools.length, "tool")}` : ""}`,
        isCurrent: status === "ready",
      })),
    );
    const server = mcp.list().find(({ config }) => config.name === name);
    if (!server || name === undefined) return;
    const actions = {
      tools: { label: "Show its tools" },
      trust: { label: "Approve and start", detail: "it runs with your access" },
      login: { label: "Sign in" },
      logout: { label: "Sign out" },
      restart: { label: "Restart" },
    };
    const offered: (keyof typeof actions)[] =
      server.status === "untrusted" ? ["trust"] : ["tools", "restart", "login", "logout"];
    const action = await this.pick(name, offered.map((value) => ({ value, ...actions[value] })));
    if (action) await this.manageMcp(`${action} ${name}`);
  }

  private async pickPermission(): Promise<void> {
    const { mode } = this.permissions;
    const choice = await this.pick("What may the model do?", [
      ...PERMISSION_MODES.map((value) => ({
        value: `mode ${value}`,
        label: value,
        detail: MODE_TEXT[value],
        isCurrent: value === mode,
      })),
      ...this.grants.list().map(({ tool, pattern }, index) => ({
        value: `remove ${index + 1}`,
        label: `Forget: ${tool} ${pattern}`,
        detail: "always allowed in this project",
      })),
    ]);
    if (choice && choice !== `mode ${mode}`) await this.managePermissions(choice);
  }

  private requireCompactable(): ApiLane {
    const lane = this.activeLane;
    if (lane instanceof ApiLane) return lane;
    throw new Error(`/compact cannot run on ${lane.id}: its vendor CLI manages the transcript.`);
  }

  private compact(rest: string): void | Promise<void> {
    const lane = this.requireCompactable();
    this.screen.setStatus("compacting");
    return lane
      .compactNow(rest.trim() || undefined)
      .then((result) => {
        this.print(
          result
            ? `Compacted. The full history is in ${result.epochArtifactRef}.\n${sanitizeText(result.summary)}`
            : "Nothing to compact yet.",
        );
      })
      .finally(() => this.screen.setStatus(undefined));
  }

  private createSessionControl(): SessionControl {
    return {
      report: (name, argument) => this.report(name, argument),
      check: (change) => this.checkChange(change),
      plan: (change) => this.planChange(change),
    };
  }

  private report(name: SessionReportName, argument: string): string | Promise<string> {
    const { projectRoot, baseDir, homeDir, mcp } = this.options;
    const caps = REPORT_CAPS;
    switch (name) {
      case "stats":
        return this.renderStats(1, caps);
      case "context":
        return this.renderContext(1, caps);
      case "tree":
        return this.renderTree(caps);
      case "sessions":
        return `This session is ${this.store.sessionId}.\n${this.renderSessions(argument, caps)}`;
      case "permissions":
        return this.renderPermissions();
      case "mcp":
        return renderMcpServers(mcp?.list() ?? [], caps);
      case "doctor":
        return runDoctor({
          workspace: projectRoot,
          homeDir,
          sandboxMode: this.settings.sandboxMode,
        }).then((found) => renderDoctorReport(found, { caps }));
      case "help":
        return `The user can also ask for these in plain words: undo, redo, another model, cost, compact, a new or earlier session, export, setup problems, agents.\n\n${this.renderHelp(caps)}`;
    }
  }

  private checkChange({ name, argument }: PlannedChange): void {
    switch (name) {
      case "undo":
      case "redo":
        this.requireQuietWorkspace(name);
        readTurnCount(argument);
        return;
      case "model":
        return this.checkModel(argument);
      case "effort": {
        if (!parseEffort(argument)) {
          throw new ToolArgumentError(`argument must be one of ${EFFORTS.join(", ")}`);
        }
        return;
      }
      case "compact":
        this.requireCompactable();
        return;
      case "resume":
        if (!argument) throw new ToolArgumentError("argument must be a session id; the action sessions lists them");
        return this.requireOtherSession(argument);
      case "export": {
        const { projectRoot } = this.store;
        const target = path.resolve(projectRoot, argument || ".");
        const isInside = target === projectRoot || target.startsWith(projectRoot + path.sep);
        if (!isInside) throw new ToolArgumentError("Only the user can export to a path outside the workspace");
        if (argument && existsSync(target)) throw new ToolArgumentError(`${argument} exists already`);
        return;
      }
      case "clear":
        return;
      case "fork": {
        if (!argument) return;
        let validated: string;
        try {
          validated = validateForkSessionId(argument);
        } catch (error) {
          throw new ToolArgumentError(error instanceof Error ? error.message : String(error));
        }
        const { projectRoot, baseDir } = this.options;
        if (hasSession(projectRoot, validated, baseDir)) {
          throw new ToolArgumentError(`Session ${validated} already exists.`);
        }
        return;
      }
      case "plan": {
        if (argument.toLowerCase() === "off") {
          throw new ToolArgumentError("The model cannot exit plan mode; only the user can run /plan off.");
        }
        return;
      }
    }
  }

  private checkModel(name: string): void {
    if (!name || /\s/.test(name)) throw new ToolArgumentError("argument must be one model name");
    const ready = this.options.agentLanes ?? [];
    const known = [...this.targets.values()];
    const target = resolveReadyTarget(name, { known, active: this.targets.get(this.manager.activeKey!), ready });
    const key = laneKey(target);
    if (key === this.manager.activeKey) throw new Error(`${friendlyModel(target.modelId)} is already the model.`);
    if (!this.targets.has(key) && !ACCOUNTLESS_LANES.has(target.kind) && !ready.includes(target.kind)) {
      throw new Error(`${target.kind} is not set up. The user can add it with /login. Ready: ${ready.join(", ")}.`);
    }
  }

  private planChange({ name, argument, continues }: PlannedChange): void {
    const steps = this.planned.filter((step) => "line" in step);
    if (name === "undo" || name === "redo") {
      const isFirst = !steps.some(({ rewinds }) => rewinds);
      const count = readTurnCount(argument);
      for (let index = 0; index < count; index += 1) {
        steps.push({ line: `/${name}`, rewinds: name, skipsLast: isFirst && index === 0 });
      }
    } else if (name === "plan") {
      const normalized = argument.toLowerCase();
      const planArg =
        normalized === "" || normalized === "on"
          ? "on"
          : normalized === "status"
            ? "status"
            : argument;
      steps.push({ line: `/plan ${planArg}` });
    } else {
      steps.push({ line: `/${name}${argument ? ` ${argument}` : ""}` });
    }
    const isContinued = continues || this.planned.some((step) => "input" in step);
    this.planned = [...steps];
    if (isContinued && this.request) {
      this.planned.push({ input: this.request, done: steps.map(({ line }) => line), undone: [] });
    }
  }

  private requireQuietWorkspace(direction: RewindDirection): void {
    if (!this.agents.hasUnfinished) return;
    throw new Error(
      `Agents are still changing the workspace. Wait for them, or use /tasks stop all, before /${direction}.`,
    );
  }

  private async rewind(
    direction: RewindDirection,
    { isPlanned = false, skipsLast = false }: { isPlanned?: boolean; skipsLast?: boolean } = {},
  ): Promise<void> {
    this.requireQuietWorkspace(direction);
    const result = await this.manager[direction]({ skipsLast });
    if (!result) {
      throw new Error(
        direction === "undo"
          ? "There is nothing to undo since this lane became active."
          : "There is nothing to redo.",
      );
    }
    const { text, restored, skipped, hasUnknownChanges, filesError } = result;
    const { caps } = this.screen;
    const rest = this.planned.find((step) => "input" in step);
    if (direction === "undo") rest?.undone.unshift(text);
    this.feeds.delete(MAIN_AGENT_ID);
    this.mirror = this.feedOf(MAIN_AGENT_ID);
    const verb = direction === "undo" ? "Undid" : "Redid";
    const title = sanitizeLine(text.split("\n", 1)[0]!);
    this.print(`${verb}: ${truncateWidth(title, 80, "...")}`);
    if (restored.length > 0) {
      this.print(`Restored ${plural(restored.length, "file")}: ${restored.map(sanitizeLine).join(", ")}`);
    }
    const warnings = [
      ...skipped.map(({ path: name, reason }) => `Left ${sanitizeLine(name)} alone because ${reason}.`),
      ...(filesError ? [`Files were not restored: ${sanitizeLine(filesError)}.`] : []),
      ...(hasUnknownChanges
        ? ["Shell commands ran in this turn. Without git, their file changes cannot be restored."]
        : []),
    ];
    for (const warning of warnings) this.print(style(caps, "warning", warning));
    this.sideContext.length = 0;
    if (direction === "undo" && isPlanned && !rest) {
      this.sideContext.push(`The user had this earlier request undone, with its files. The session tool can redo it.\n${text}`);
    }
    if (direction === "undo" && this.isInteractive && !isPlanned) this.io.input!.prefill(text);
  }

  private async manageTasks(rest: string): Promise<void> {
    const [first = "", id = ""] = rest.trim().split(/\s+/);
    if (first === "stop" && id) return this.stopTasks(id);
    if (first === "stop") throw new Error("Usage: /tasks [<id> | stop <id|all>]");
    if (first) return this.showTask(first);
    const { shells } = this.runtime;
    if (this.isInteractive && this.agents.list().length + shells.list().length > 0) {
      return this.pickTask();
    }
    const lines = [
      ...this.agents.list().map((agent) => {
        const { description, activity } = agent;
        return `${this.agents.describe(agent)}: ${description}${activity ? `  [${activity}]` : ""}`;
      }),
      ...shells.list().map((job) => `${job.id} ${shells.describeState(job)}: ${job.command}`),
    ];
    this.print(lines.map(sanitizeLine).join("\n") || "No agents or background commands.");
  }

  private async stopTasks(id: string): Promise<void> {
    const { shells } = this.runtime;
    const agents = this.agents.list().filter(isUnfinished);
    const jobs = shells.list().filter(({ status }) => status === "running");
    const isWanted = (task: { id: string }): boolean => id === "all" || task.id === id;
    if (id !== "all" && ![...this.agents.list(), ...shells.list()].some(isWanted)) {
      throw new Error(`There is no task ${id}. Use /tasks for the list.`);
    }
    for (const agent of agents.filter(isWanted)) {
      this.print(sanitizeLine(`${this.agents.describe(await this.agents.stop(agent.id))}.`));
    }
    for (const job of jobs.filter(isWanted)) {
      this.print(`${job.id} ${shells.describeState(await shells.stop(job.id))}.`);
    }
    if (![...agents, ...jobs].some(isWanted)) this.print("Nothing to stop.");
  }

  private showTask(id: string): void {
    const agent = this.agents.find(id);
    const job = this.runtime.shells.list().find((candidate) => candidate.id === id);
    if (job) {
      const state = this.runtime.shells.describeState(job);
      this.print(sanitizeText(`${job.id} ${state}: ${job.command}\nLog: ${job.logPath}`));
      return;
    }
    if (!agent) throw new Error(`There is no task ${id}. Use /tasks for the list.`);
    const { description, activity, report, sessionId } = agent;
    this.print(sanitizeText(`${this.agents.describe(agent)}: ${description}\nSession: ${sessionId}`));
    if (activity) this.print(sanitizeLine(`Now: ${activity}`));
    if (report) this.print(renderMarkdown(report, { caps: this.screen.caps }));
  }

  private async manageMcp(rest: string): Promise<void> {
    const { mcp } = this.options;
    const { caps } = this.screen;
    const [action, name] = rest.trim().split(/\s+/);
    const show = (servers: readonly McpServerView[]): void =>
      this.print(renderMcpServers(servers, caps));
    if (!action && mcp && mcp.list().length > 0 && this.isInteractive) return this.pickMcpServer(mcp);
    if (!action) return show(mcp?.list() ?? []);
    if (!mcp || !name) throw new Error(MCP_USAGE);
    switch (action) {
      case "tools": {
        const server = mcp.list().find(({ config }) => config.name === name);
        if (!server) throw new Error(`There is no MCP server "${name}".`);
        return this.print(renderMcpTools(server, caps));
      }
      case "trust": {
        const trusted = await this.withStatus("connecting", () => mcp.trust(name));
        if (trusted.length === 0) throw new Error(`No MCP server "${name}" is waiting for approval.`);
        return show(trusted);
      }
      case "restart":
        return show([await this.withStatus("connecting", () => mcp.restart(name))]);
      case "logout":
        return this.print(
          (await mcp.signOut(name)) ? `Signed out of ${name}.` : `${name} has no saved sign-in.`,
        );
      case "login":
        return show([await this.signInToMcp(mcp, name)]);
      default:
        throw new Error(MCP_USAGE);
    }
  }

  private get loginTools(): LoginTools {
    const { io, screen, isInteractive } = this;
    return {
      keys: new KeyStore(this.options.homeDir),
      caps: screen.caps,
      print: (text) => this.print(text),
      ask: isInteractive ? (question) => this.askLine(question) : undefined,
      pick: isInteractive ? (title, items) => this.pick(title, items) : undefined,
      askSecret:
        isInteractive && io.askSecret
          ? (question) => this.withPrompt(() => io.askSecret!(question))
          : undefined,
      handOver: (run) =>
        this.withPrompt(async () => (io.input ? io.input.handOver(run) : run())),
      runVendor: isInteractive
        ? undefined
        : async () => {
            throw new Error("This sign-in needs a terminal");
          },
    };
  }

  private async signIn(name: string | undefined): Promise<void> {
    const account = await login(name, this.loginTools);
    this.modelList = undefined;
    const active = this.targets.get(this.manager.activeKey!)?.kind;
    if (!account?.lane || account.lane === active) return;
    if (active === "sim") await this.switchLane(account.lane);
    else this.print(`Move this session there with /model ${account.lane}.`);
  }

  private async managePlugins(rest: string): Promise<void> {
    const { plugins } = this.options;
    const action = rest.trim();
    if (action && action !== "trust") throw new Error("Usage: /plugins [trust]");
    await this.prepare();
    const approved = action ? await this.withStatus("loading plugins", async () => plugins?.trust()) : [];
    if (action && !approved?.length) throw new Error("No plugin is waiting for approval.");
    this.print(renderPlugins(plugins?.list() ?? [], this.screen.caps));
    const isWaiting = !action && plugins?.list().some(({ status }) => status === "untrusted");
    if (!isWaiting) return;
    const choice = await this.pick("Plugins in this repository want to run code with your access", [
      { value: "later", label: "Not now", detail: "read them first" },
      { value: "trust", label: "Approve and load them" },
    ]);
    if (choice === "trust") await this.managePlugins("trust");
  }

  private async manageHooks(rest: string): Promise<void> {
    const { hooks } = this.options;
    const action = rest.trim();
    if (action && action !== "trust") throw new Error("Usage: /hooks [trust]");
    const approved = action ? (hooks?.trust() ?? []) : [];
    if (action && approved.length === 0) throw new Error("No workspace hooks are waiting for approval.");
    this.print(renderHooks(hooks?.list() ?? [], this.screen.caps));
    const isWaiting = !action && (hooks?.hasUntrusted ?? false);
    if (!isWaiting) return;
    const choice = await this.pick("Hooks in this repository want to run shell commands", [
      { value: "later", label: "Not now", detail: "read .memoryharness.json first" },
      { value: "trust", label: "Approve and enable them" },
    ]);
    if (choice === "trust") await this.manageHooks("trust");
  }

  private async signInToMcp(mcp: McpHub, name: string): Promise<McpServerView> {
    const pending = new AbortController();
    this.turn = pending;
    try {
      return await signInFromTerminal(mcp, name, {
        print: (text) => this.print(text),
        ask: this.isInteractive
          ? (question, signal) => this.withPrompt(() => this.io.ask(question, signal))
          : undefined,
        signal: pending.signal,
      });
    } finally {
      this.turn = undefined;
    }
  }

  private async withStatus<T>(status: string, run: () => Promise<T>): Promise<T> {
    this.screen.setStatus(status);
    try {
      return await run();
    } finally {
      this.screen.setStatus(undefined);
    }
  }

  private get currentEffort(): string {
    const lane = this.activeLane;
    if (lane instanceof ApiLane) return lane.effort;
    return this.settings.effort ?? "high";
  }

  private async changeEffort(rest: string): Promise<void> {
    const trimmed = rest.trim();
    if (!trimmed) {
      const current = this.currentEffort;
      if (!this.isInteractive) {
        this.print(`Effort: ${current} (options: ${EFFORTS.join(", ")})`);
        return;
      }
      const chosen = await this.pick(
        "Reasoning effort",
        EFFORTS.map((value) => ({
          value,
          label: value,
          detail: EFFORT_TEXT[value],
          isCurrent: value === current,
        })),
      );
      if (chosen === undefined || chosen === current) return;
      this.applyEffort(chosen);
      return;
    }
    const parts = trimmed.split(/\s+/);
    const level = parts.length === 1 ? parseEffort(parts[0]!) : undefined;
    if (!level) throw new Error(`Usage: /effort [${EFFORTS.join("|")}]`);
    this.applyEffort(level);
  }

  private applyEffort(level: EffortLevel): void {
    const lane = this.activeLane;
    if (!(lane instanceof ApiLane)) {
      throw new Error(`/effort cannot run on ${lane.id}: its vendor CLI manages the session.`);
    }
    this.settings.effort = level;
    for (const entry of this.manager.listLanes()) {
      if (entry.lane instanceof ApiLane) entry.lane.setEffort(level);
    }
    const target = this.targets.get(this.manager.activeKey!);
    const note =
      target?.kind === "agy-cli"
        ? " (agy-cli picks effort from the model name, e.g. /model)"
        : target?.kind === "ollama"
          ? " (ollama ignores reasoning effort)"
          : "";
    this.print(`Effort: ${level}${note}`);
  }

  private async managePermissions(rest: string): Promise<void> {
    const [action, value] = rest.trim().split(/\s+/);
    if (action === "mode") {
      if (!PERMISSION_MODES.includes(value as PermissionMode)) {
        throw new Error(`Usage: /permissions mode <${PERMISSION_MODES.join("|")}>`);
      }
      this.permissions.setMode(value as PermissionMode);
      this.print(`Permission mode: ${value}`);
      return;
    }
    if (action === "remove") {
      const removed = this.grants.remove(Number(value) - 1);
      if (!removed) throw new Error("Usage: /permissions remove <n>, with a number from the list");
      this.print(`Removed: ${sanitizeText(`${removed.tool} ${removed.pattern}`)}`);
      return;
    }
    if (action) throw new Error("Usage: /permissions [mode <mode> | remove <n>]");
    this.print(this.renderPermissions());
    await this.pickPermission();
  }

  private renderPermissions(): string {
    const { user = [], workspace = [] } = this.options.permissionRules ?? {};
    const describe = ({ tool, pattern, action }: PermissionRule): string =>
      sanitizeText(`${action.padEnd(5)} ${tool} ${pattern}`);
    const section = (title: string, lines: readonly string[]): string[] =>
      lines.length > 0 ? ["", title, ...lines.map((line) => `  ${line}`)] : [];
    const mode = this.settings.sandboxMode ?? "off";
    const support = detectSandboxSupport();
    const sandboxDetail = support.supported
      ? mode === "off"
        ? `${support.backend} available`
        : support.backend
      : `unavailable: ${support.reason ?? "no supported OS sandbox backend"}`;
    return [
      `Permission mode: ${this.permissions.mode}`,
      `Sandbox: ${mode} (${sandboxDetail})`,
      ...section("Rules from ~/.memoryharness/config.json", user.map(describe)),
      ...section("Rules from .memoryharness.json", workspace.map(describe)),
      ...section(
        "Always allowed in this project",
        this.grants.list().map((rule, index) => `${index + 1}. ${describe(rule)}`),
      ),
    ].join("\n");
  }

  private startOver(): SessionChange {
    const { kind, modelId, endpoint } = this.targets.get(this.manager.activeKey!)!;
    return { sessionId: undefined, lane: kind, modelId, endpoint };
  }

  private forkCurrentSession(rest: string): SessionChange {
    const sourceSessionId = this.store.sessionId;
    const requestedId = rest.trim() || undefined;
    const forked = forkSession({
      sourceStore: this.store,
      newSessionId: requestedId,
    });
    this.print(
      [
        `Forked session ${sourceSessionId} -> ${forked.sessionId}`,
        `Original preserved. Return anytime with /sessions ${sourceSessionId} or mh --resume ${sourceSessionId}`,
      ].join("\n"),
    );
    return { sessionId: forked.sessionId, lane: undefined, modelId: undefined, endpoint: undefined };
  }

  private async handlePlan(rest: string): Promise<void> {
    const trimmed = rest.trim();
    const lower = trimmed.toLowerCase();
    if (!trimmed) {
      this.printPlanState(this.planMode.toggle());
      return;
    }
    if (lower === "on") {
      this.printPlanState(this.planMode.enter());
      return;
    }
    if (lower === "off") {
      this.printPlanState(this.planMode.exit());
      return;
    }
    if (lower === "status") {
      this.printPlanStatus();
      return;
    }
    const wasActive = this.planMode.active;
    this.planMode.enter(trimmed);
    if (!wasActive) {
      this.print("Plan mode ON (read-only: file edits and shell commands disabled). Use /plan off to exit.");
    }
    await this.runPrompt(await this.readInput(trimmed));
  }

  private async handleSwarm(rest: string): Promise<void> {
    await runSwarmCommand(rest, {
      getManager: () => this.swarmManager,
      ensureSwarm: (options) => this.ensureSwarmManager(options),
      runCoordinatorTurn: async (goal, guidance) => {
        const input = await this.readInput(goal);
        await this.runPrompt({
          ...input,
          typed: input.typed ?? goal,
          text: `${guidance}\n\nGoal:\n${input.text}`,
        });
      },
      openBoardWindow: (channel) => this.watchSwarmBoard(channel),
      print: (text) => this.print(text),
      caps: this.screen.caps,
      isInteractive: this.isInteractive,
    });
  }

  private currentSwarmTarget(): SwarmTarget {
    const active = this.targets.get(this.manager.activeKey!);
    if (active) {
      return { lane: active.kind, modelId: active.modelId };
    }
    const [lane, ...rest] = (this.manager.activeKey ?? "sim:claude-sonnet-5-6").split(":");
    return { lane: lane || "sim", modelId: rest.join(":") || this.activeLane.modelId };
  }

  private resolveActorAgentId(memberName: string): string {
    return (
      this.swarmManager?.status().members.find((m) => m.name === memberName)?.agentId ??
      MAIN_AGENT_ID
    );
  }

  private ensureSwarmManager(options: { title?: string } = {}): SwarmManager<HarnessRuntime> {
    const coordinatorTarget = this.currentSwarmTarget();
    if (!this.swarmManager) {
      this.swarmManager = new SwarmManager<HarnessRuntime>({
        store: this.store,
        agentManager: this.agents,
        clock: this.clock,
        coordinatorTarget,
        enrichWorkerPrompt: (brief, memberName) =>
          this.navigation.renderWorkerStartingMap(
            [memberName, brief].filter(Boolean).join("\n"),
          ),
        listModels: () => {
          const found = this.modelList?.found;
          if (found && found.length > 0) {
            return found.map(
              (m): SwarmModelInfo => ({
                lane: m.kind,
                modelId: m.modelId,
                label: `${m.kind}:${m.modelId}`,
                available: true,
              }),
            );
          }
          const lanes = this.options.agentLanes ?? [];
          if (lanes.length > 0) {
            return lanes.map((lane): SwarmModelInfo => {
              const resolved = resolveLaneTarget(lane);
              return {
                lane: resolved.kind,
                modelId: resolved.modelId,
                label: laneKey(resolved),
                available: true,
              };
            });
          }
          const current = this.currentSwarmTarget();
          return [
            {
              lane: current.lane,
              modelId: current.modelId,
              label: `${current.lane}:${current.modelId}`,
              available: true,
            },
          ];
        },
        resolveTarget: async ({ lane, model, current }) => {
          const fallback = current ?? this.currentSwarmTarget();
          const ready = this.options.agentLanes ?? [];
          const active = this.targets.get(this.manager.activeKey!);
          const spec =
            lane && model
              ? lane.includes(":")
                ? lane
                : `${lane}:${model}`
              : lane
                ? lane
                : model
                  ? `${fallback.lane}:${model}`
                  : `${fallback.lane}:${fallback.modelId}`;
          const resolved = resolveReadyTarget(spec, { active, ready });
          const finalTarget =
            resolved.kind === "ollama" ? await findOllamaModel(resolved) : resolved;
          return { lane: finalTarget.kind, modelId: finalTarget.modelId };
        },
        spawnWorker: async (launch) => {
          const agentView = await this.agents.start(
            {
              id:
                launch.member.addedBy === COORDINATOR_NAME
                  ? MAIN_AGENT_ID
                  : this.resolveActorAgentId(launch.member.addedBy),
              depth: 0,
            },
            {
              description: `swarm:${launch.member.name}`,
              prompt: launch.prompt,
              lane: launch.target.lane.includes(":")
                ? launch.target.lane
                : `${launch.target.lane}:${launch.target.modelId}`,
              projectRoot: launch.projectRoot,
              ...(launch.sessionId ? { sessionId: launch.sessionId } : {}),
            },
          );
          const agentId = agentView.id;
          const wrapFinished = () =>
            this.agents.wait(SWARM_WATCHER_SEAT, [agentId]).then(() => undefined);
          const handle: SwarmWorkerHandle = {
            agentId,
            sessionId: agentView.sessionId,
            finished: wrapFinished(),
            abort: async () => {
              await this.agents.stop(agentId);
            },
            wake: async (message, target) => {
              const agentTarget = target
                ? {
                    lane: target.lane.includes(":")
                      ? target.lane
                      : `${target.lane}:${target.modelId}`,
                    modelId: target.modelId,
                  }
                : undefined;
              await this.agents.wake(agentId, message, {
                source: "swarm-board",
                title: `Swarm update for ${launch.member.name}`,
                projectRoot: launch.member.worktree?.path ?? this.store.projectRoot,
                ...(agentTarget ? { target: agentTarget } : {}),
              });
              handle.finished = wrapFinished();
            },
            switchTarget: async (target) => {
              await this.agents.switchTarget(agentId, {
                lane: target.lane.includes(":")
                  ? target.lane
                  : `${target.lane}:${target.modelId}`,
                modelId: target.modelId,
              });
            },
            park: () => this.agents.park(agentId),
            unpark: () => this.agents.unpark(agentId),
          };
          return handle;
        },
        onSwitchCoordinator: async (target, notice) => {
          const key = this.ensureRegistered({
            kind: target.lane as LaneKind,
            modelId: target.modelId,
          });
          await this.manager.activate(key);
          this.print(style(this.screen.caps, "muted", `[swarm] ${notice}`));
        },
        onWakeCoordinator: (messages) => {
          const lines = messages
            .map((m) => `#${m.seq} [${m.channel}] ${m.agent}: ${m.text}`)
            .join("\n");
          this.runtime.notices.post({
            source: "swarm-board",
            title: `Swarm board update (${messages.length})`,
            text: `[Swarm board update]\n${lines}`,
          });
        },
        onNotice: (notice) => this.notify(notice),
      });
    }
    const existingTitle = this.swarmManager.status().title;
    const nextTitle =
      options.title && (!this.swarmManager.isActive() || existingTitle === "Swarm")
        ? options.title
        : undefined;
    if (!this.swarmManager.isActive() || nextTitle !== undefined) {
      this.swarmManager.activate({
        coordinatorTarget,
        ...(nextTitle !== undefined ? { title: nextTitle } : {}),
      });
    }
    this.runtime.setSwarmTools(
      createSwarmTools({
        manager: this.swarmManager,
        memberName: COORDINATOR_NAME,
        permissions: this.permissions,
      }),
    );
    return this.swarmManager;
  }

  private printPlanState(state: PlanModeState): void {
    if (state.active) {
      this.print(
        `Plan mode ON (read-only: file edits and shell commands disabled; was ${state.previousMode ?? "ask"}). Use /plan off to exit.`,
      );
      return;
    }
    this.print(`Plan mode OFF (permission mode: ${this.permissions.mode}).`);
  }

  private printPlanStatus(): void {
    const state = this.planMode.state;
    if (!state.active) {
      this.print(`Plan mode is OFF (permission mode: ${this.permissions.mode}).`);
      return;
    }
    const lines = [
      `Plan mode is ON (read-only; saved mode: ${state.previousMode ?? "ask"}).`,
      ...(state.goal ? [`Goal: ${sanitizeLine(state.goal)}`] : []),
    ];
    this.print(lines.join("\n"));
  }

  private findSessions(words: string): (SessionSummary & { snippet?: string })[] {
    const { projectRoot, baseDir } = this.options;
    if (!words) return listSessions({ projectRoot, baseDir });
    return searchSessions(words, { projectRoot, baseDir }).filter(({ sessionId }) => sessionId !== this.store.sessionId);
  }

  private renderSessions(words: string, caps = this.screen.caps): string {
    const sessions = this.findSessions(words);
    if (words && sessions.length === 0) return `No earlier session mentions ${sanitizeLine(words)}.`;
    return renderSessionList(sessions, { caps, now: this.clock.now() });
  }

  private async openSession(rest: string): Promise<SessionChange | void> {
    const { projectRoot, baseDir } = this.options;
    const typed = rest.trim();
    const isId = isSessionId(typed) && hasSession(projectRoot, typed, baseDir);
    const items = isId || !this.isInteractive ? [] : this.listSessionItems(typed);
    const sessionId = isId ? typed : await this.pick(typed ? `Sessions that mention ${sanitizeLine(typed)}` : "Continue a session", items);
    if (!sessionId) return items.length > 0 ? undefined : this.print(this.renderSessions(typed));
    this.requireOtherSession(sessionId);
    return { sessionId, lane: undefined, modelId: undefined, endpoint: undefined };
  }

  private listSessionItems(words: string): MenuItem<string>[] {
    return this.findSessions(words)
      .filter(({ sessionId }) => sessionId !== this.store.sessionId)
      .map(({ sessionId: value, title, updatedAt, modelId, turns, snippet }) => ({
        value,
        label: title,
        detail: [
          formatAge(updatedAt, this.clock.now()),
          snippet && snippet !== title ? snippet : [plural(turns, "turn"), modelId && friendlyModel(modelId)].filter(Boolean).join("  "),
        ].join("  "),
      }));
  }

  private requireOtherSession(sessionId: string): void {
    const { projectRoot, baseDir } = this.options;
    if (sessionId === this.store.sessionId) throw new Error(`Session ${sessionId} is already open.`);
    if (!hasSession(projectRoot, sessionId, baseDir)) {
      throw new Error(`No session ${sessionId} in this project. Use /sessions to list them.`);
    }
  }

  private exportTranscript(rest: string): void {
    const { sessionId, projectRoot } = this.store;
    const { filePath, warning } = exportSession({
      sessionId,
      records: this.store.getRecords(),
      filePath: path.resolve(projectRoot, rest.trim() || `mh-${sessionId}.md`),
    });
    this.print(`Saved ${filePath}\n${style(this.screen.caps, "warning", warning)}`);
  }

  private async diagnose(): Promise<void> {
    const { projectRoot: workspace, homeDir } = this.options;
    this.screen.setStatus("checking");
    const report = await runDoctor({
      workspace,
      homeDir,
      sandboxMode: this.settings.sandboxMode,
    });
    this.screen.setStatus(undefined);
    this.print(renderDoctorReport(report, { caps: this.screen.caps }));
  }

  private async withTurn<T>(
    run: (signal: AbortSignal, view: TurnView) => Promise<T>,
  ): Promise<T> {
    const turn = new AbortController();
    const { caps } = this.screen;
    const lane = this.activeLane;
    const startedAt = this.clock.now();
    const isCached = lane.lastActiveAt > 0 ? lane.warmth(startedAt) : "likely_warm";
    const trunk = isRich(caps)
      ? new Trunk({
          caps,
          heat: heatStyle(isCached),
          isInBranch: this.findOpenBranch() !== undefined,
        })
      : undefined;
    const { mirror } = this;
    this.mirror = undefined;
    const period: Period = { startedAt };
    this.periods.push(period);
    const view = new TurnView(this.screen, trunk, () =>
      this.listRunningHelpers()
        .map(({ id, activity, description, startedAt }) => ({ id, activity: activity || description, startedAt })),
    );
    this.view = view;
    this.turn = turn;
    view.setPhase("waiting");
    if (!this.screen.setLive) this.screen.setStatus("waiting");
    try {
      return await run(turn.signal, view);
    } finally {
      this.turn = undefined;
      view.finish();
      this.view = undefined;
      this.mirror = mirror;
      period.endedAt = this.clock.now();
      const branch = this.findOpenBranch();
      if (turn.signal.aborted) this.print("Interrupted.");
      if (branch) {
        this.print(
          `Branch ${branch.branchId} is paused. Send a message to continue it, or use /fold or /discard <reason>.`,
        );
      }
      if (trunk) {
        const progress = { elapsedMs: Math.max(0, this.clock.now() - startedAt - view.waitedMs) };
        const state = { ...this.footerState(branch?.branchId), ...progress };
        const spacer = trunk.beginText();
        this.unfurl((grown) => {
          const contextTokens = state.contextTokens * easeOut(grown);
          return `${spacer}\n${renderTrunkFooter({ ...state, contextTokens }, caps)}`;
        }, FOOTER_REVEAL_MS);
      } else if (this.isInteractive) {
        this.print(renderFooter(this.footerState(branch?.branchId), { caps }));
      }
    }
  }

  private footerState(pausedBranchId: string | undefined): FooterState {
    const lane = this.activeLane;
    const now = this.clock.now();
    const { requestCount, cacheHitRate, totalCostUsd } = this.services.telemetry.getSummary();
    const isUnpriced = this.countUnpricedRequests() > 0 && totalCostUsd === 0;
    return {
      lane: this.manager.activeKey!,
      modelId: lane.modelId,
      limit: this.settings.limits.tightest(this.manager.activeKey!, lane.modelId),
      laneKind: isCliLaneKind(this.targets.get(this.manager.activeKey!)!.kind) ? "cli" : "api",
      contextTokens: lane.estimatedTokens,
      contextBudgetTokens: lane.contextBudgetTokens,
      cacheHitRate: requestCount > 0 ? cacheHitRate : undefined,
      warmth: lane.warmth(now),
      warmRemainingMs: lane.lastActiveAt + lane.ttlMs - now,
      costUsd: isUnpriced ? undefined : totalCostUsd + this.agents.usage.costUsd,
      pausedBranchId,
      planMode: this.planMode.active || undefined,
      runningAgents: this.countAgents("running"),
      queuedAgents: this.countAgents("queued"),
    };
  }

  private findCommand(name: string): Command | undefined {
    return this.commands.find(
      (candidate) => candidate.name === name || candidate.aliases?.includes(name),
    );
  }

  private async expandSlash(typed: string): Promise<LaneTurnInput | undefined> {
    const { name, rest } = parseSlash(typed);
    const { commands, skills } = this.customizations;
    const command = commands.find((candidate) => candidate.name === name);
    if (command) return this.expandCommand(command, rest, typed);
    const skill = skills.find((candidate) => candidate.name === name);
    if (skill) return this.expandSkill(skill, rest, typed);
    const pluginCommand = await this.findPluginCommand(name);
    if (pluginCommand) return this.runPluginCommand(pluginCommand, rest, typed);
    return this.expandMcpPrompt(name, rest, typed);
  }

  private async findPluginCommand(name: string): Promise<PluginCommand | undefined> {
    const { plugins } = this.options;
    if (plugins?.isLoading) await this.prepare();
    return plugins?.commands.find((command) => command.name === name);
  }

  private async runPluginCommand(
    command: PluginCommand,
    argumentText: string,
    typed: string,
  ): Promise<LaneTurnInput> {
    const { projectRoot: workspace } = this.store;
    const result = (await command.run(argumentText.trim(), { workspace })) ?? {};
    const { prompt = "", message } = typeof result === "string" ? { prompt: result } : result;
    if (message) this.print(sanitizeText(message));
    return { text: prompt, typed };
  }

  private async expandMcpPrompt(
    name: string,
    argumentText: string,
    typed: string,
  ): Promise<LaneTurnInput | undefined> {
    const { mcp } = this.options;
    if (!mcp || !name.includes(":")) return undefined;
    await this.prepare();
    const command = mcp.prompts.find((candidate) => candidate.name === name);
    if (!command) return undefined;
    const text = await mcp.getPrompt(command, splitArguments(argumentText));
    if (!text) throw new Error(`/${name} returned an empty prompt`);
    return { text, typed };
  }

  private async prepare(): Promise<boolean> {
    if (!this.runtime.isPreparing) return true;
    return this.asTurn((signal) =>
      this.withStatus("starting plugins and MCP servers", async () => {
        const stopped = new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        await Promise.race([this.runtime.prepare(), stopped]);
        return !signal.aborted;
      }),
    );
  }

  private async expandCommand(
    { template, scope, label }: CustomCommand,
    argumentText: string,
    typed: string,
  ): Promise<LaneTurnInput> {
    const segments = renderCommand(template, argumentText);
    const parts: string[] = [];
    for (const { type, content } of segments) {
      parts.push(type === "text" ? content : await this.runCommandShell(content, label));
    }
    const input = await this.readInput(parts.join("").trim(), {
      mentions: segments.flatMap(({ type, content }) => (type === "text" ? [content] : [])).join(" "),
      isConfined: (mention) => scope === "project" && !argumentText.includes(mention),
    });
    return { ...input, typed };
  }

  private async expandSkill(
    skill: Skill,
    argumentText: string,
    typed: string,
  ): Promise<LaneTurnInput> {
    const { context, ...input } = await this.readInput(
      argumentText || `Use the ${skill.name} skill.`,
    );
    const loaded = `The user started the ${skill.name} skill. Follow it for the message below.\n${renderSkill(skill)}`;
    return { ...input, context: [loaded, context].filter(Boolean).join("\n\n"), typed };
  }

  private async runCommandShell(command: string, label: string): Promise<string> {
    const { store, services, permissions } = this;
    const running = new AbortController();
    this.turn = running;
    try {
      const decision = await permissions.check({
        toolName: "run_shell",
        target: command,
        reason: `Run a shell command from ${label}`,
        args: { command },
        grantScope: command,
        signal: running.signal,
      });
      if (decision === "deny") throw new Error(`Permission denied: ${command}`);
      const { output, exitCode } = await runUserShell(command, {
        cwd: store.projectRoot,
        signal: running.signal,
        onOutput: () => undefined,
      });
      if (running.signal.aborted) throw new Error("Interrupted.");
      const [result] = await interceptToolOutputs(services.artifacts, [
        {
          toolUseId: "command_shell",
          toolName: "run_shell",
          content: output.trimEnd(),
          isError: false,
          command,
          exitCode: exitCode ?? undefined,
        },
      ]);
      return exitCode === 0 ? result!.content : `${result!.content}\n[exit code ${exitCode}]`;
    } finally {
      this.turn = undefined;
      services.snapshots.markUnknownChanges();
    }
  }

  private async readInput(
    text: string,
    { mentions = text, isConfined }: { mentions?: string; isConfined?: (label: string) => boolean } = {},
  ): Promise<LaneTurnInput> {
    const { activeLane } = this;
    const { context, media, attached } = await expandMentions(mentions, {
      isConfined,
      projectRoot: this.store.projectRoot,
      homeDir: this.options.homeDir,
      supportsMedia: (mediaType) => activeLane.supportsMedia?.(mediaType) ?? false,
    });
    if (attached.length > 0) this.print(this.describeAttached(attached));
    const contexts = [...this.sideContext.splice(0), context].filter(Boolean);
    return {
      text,
      ...(contexts.length > 0 ? { context: contexts.join("\n\n") } : {}),
      ...(media.length > 0 ? { media: media.map((item) => this.services.media.save(item)) } : {}),
    };
  }

  private async runShellCommand(typed: string): Promise<void> {
    const command = typed.replace(/(?<![&\\])&\s*$/, "").trim();
    if (!command) throw new Error("Usage: !<command>, for example !git status");
    const { store, screen, services } = this;
    const { shells } = this.runtime;
    const running = new AbortController();
    const detach = new AbortController();
    const startedAt = Date.now();
    this.turn = running;
    if (this.isInteractive && shells.hasRoom) this.shellDetach = detach;
    if (command !== typed.trim() && this.shellDetach) detach.abort();
    const hint = setTimeout(() => screen.setStatus("running"), SLOW_COMMAND_MS);
    try {
      const { output, exitCode, detached } = await runUserShell(command, {
        cwd: store.projectRoot,
        signal: running.signal,
        onOutput: (text) => {
          screen.stream(sanitizeText(text));
          this.mirror?.append(sanitizeText(text));
        },
        detach: detach.signal,
      });
      if (detached) {
        const shell = { child: detached, output: Buffer.from(output), startedAt };
        const { id, logPath } = shells.adopt(command, shell, { isUserLed: true });
        this.printNote(`${id} keeps running in the background: ${sanitizeLine(command)}  (/tasks stop ${id} ends it)`);
        this.sideContext.push(
          `The user started a command that keeps running in the background as ${id}. Read it with shell_output.\n$ ${command}\nLog: ${logPath}`,
        );
        return;
      }
      const state = exitCode === null ? "ended by a signal" : `exit code ${exitCode}`;
      if (exitCode !== 0) screen.commit(style(screen.caps, "warning", `[${state}]`));
      const [result] = await interceptToolOutputs(services.artifacts, [
        {
          toolUseId: "user_shell",
          toolName: "run_shell",
          content: output,
          isError: false,
          command,
          exitCode: exitCode ?? undefined,
        },
      ]);
      this.sideContext.push(
        `The user ran a command in the workspace.\n$ ${command}\n${result!.content}\n[${state}]`,
      );
    } finally {
      clearTimeout(hint);
      screen.setStatus(undefined);
      this.shellDetach = undefined;
      this.turn = undefined;
      services.snapshots.markUnknownChanges();
    }
  }

  private async runPrompt(input: LaneTurnInput): Promise<void> {
    if (!(await this.prepare())) return this.print("Interrupted.");
    this.navigation.notePrompt(input.typed ?? input.text);
    const isFreshSession = !this.store
      .getRecords()
      .some((r) => r.kind === "turn_event" && r.type === "user");
    const turn1Map = isFreshSession
      ? await this.navigation.renderTurn1StartingMap(input.typed ?? input.text)
      : "";
    if (this.isInteractive) void this.settings.limits.refresh(this.limitLanes);
    const baseInput: LaneTurnInput =
      turn1Map && !input.text.includes("<starting_map>")
        ? {
            ...input,
            typed: input.typed ?? input.text,
            text: `${turn1Map}\n\n${input.text}`,
          }
        : input;
    const effectiveInput: LaneTurnInput =
      this.planMode.active && !baseInput.text.startsWith(PLAN_MODE_PROMPT_PREFIX)
        ? {
            ...baseInput,
            typed: baseInput.typed ?? baseInput.text,
            text: this.planMode.formatPlanTurnPrompt(baseInput.text),
          }
        : baseInput;
    this.request = input;
    this.isSteerable = true;
    let failure: AccountFailure | undefined;
    let isFinished = false;
    let stopReason = "error";
    let elapsedMs = 0;
    const turnStartedAt = this.clock.now();
    if (this.swarmManager?.isActive()) this.swarmManager.setCoordinatorState("working");
    try {
      await this.withTurn(async (signal, view) => {
        for await (const event of this.runLaneTurn(effectiveInput, signal)) {
          view.show(event);
          if (event.type === "error" && !event.retryable) failure = event;
          if (event.type === "turn_end") {
            stopReason = event.stopReason;
            isFinished = event.stopReason === "end_turn";
            if (event.stopReason !== "error") failure = undefined;
          }
          if (event.type === "turn_end" && ["max_tokens", "refusal"].includes(event.stopReason)) {
            this.print(`Turn ended early: ${event.stopReason}`);
          }
          const previous = event.type === "turn_end" && event.stopReason === "error" && this.manager.unprovenSwitchFrom;
          if (previous) this.print(`${this.activeLane.modelId} has not answered yet. /model ${previous} goes back.`);
        }
        if (signal.aborted) {
          stopReason = "aborted";
          isFinished = false;
        }
        elapsedMs = Math.max(0, this.clock.now() - turnStartedAt - view.waitedMs);
      });
    } finally {
      this.isSteerable = false;
      if (!isFinished) this.planned = [];
      if (this.swarmManager?.isActive() && !this.isClosing) {
        this.swarmManager.setCoordinatorState("waiting");
      }
    }
    await this.options.hooks?.runEvent("onTurnEnd", {
      agentId: MAIN_AGENT_ID,
      status: stopReason,
    });
    this.notifier.turnEnd(elapsedMs, stopReason);
    if (failure) await this.offerWayOut(failure);
    else this.warnAboutLimit();
  }

  private warnAboutLimit(): void {
    const { limits } = this.settings;
    const lane = this.manager.activeKey!;
    const warning = limits.takeWarning(lane, this.activeLane.modelId);
    if (!warning) return;
    const now = this.clock.now();
    const [other] = listOtherProviders(this.options.agentLanes ?? [], lane);
    const room = other && limits.tightest(other);
    this.print(
      style(
        this.screen.caps,
        "warning",
        [
          `${providerOf(lane) ?? lane} has ${describeLimit(warning.window, now)}.`,
          ...(other && warning.isLast
            ? [`/model ${providerOf(other)!.toLowerCase()} continues there${room ? `, with ${describeLimit(room, now)}` : ""}.`]
            : []),
        ].join(" "),
      ),
    );
  }

  private async offerWayOut(failure: AccountFailure): Promise<void> {
    const problem = findAccountProblem(failure);
    const target = this.targets.get(this.manager.activeKey!);
    if (!problem || !target || !this.isInteractive) return;
    const menu = offerWaysOut(problem, { lane: target.kind, ready: this.options.agentLanes ?? [] });
    const way = menu && (await this.pick(menu.title, menu.items));
    if (!way) return;
    if (way.type === "switch") {
      if (this.findOpenBranch()) await this.closeBranch("fold");
      return this.switchLane(way.lane, { isConfirmed: true });
    }
    if (await login(way.account.name, this.loginTools)) await this.runPrompt({ text: SIGNED_IN_TEXT });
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
    const goal = rest.trim() || (await this.askFor("What should the branch find out?", "Usage: /branch <goal>"));
    if (!goal) return;
    const lane = this.activeLane;
    if (lane.kind === "cli") {
      throw new Error(
        `/branch cannot run on ${lane.id}: this session started before mh managed CLI transcripts. Start a new session to branch.`,
      );
    }
    if (lane instanceof ApiLane && lane.activeBranch) {
      throw new Error(`Branch ${lane.activeBranch.branchId} is already open. Close it first.`);
    }
    await this.runPrompt({
      text: `Explore this in a separate branch, then fold the findings or discard the attempt.\nCall branch({ goal: ${JSON.stringify(goal)} }) as your only tool call.`,
    });
  }

  private async closeBranch(exit: "fold" | "discard", rest = ""): Promise<void> {
    const open = this.findOpenBranch();
    if (exit === "discard" && !rest.trim() && !this.isInteractive) {
      throw new Error("Usage: /discard <reason>");
    }
    if (!open) throw new Error("No branch is paused. Press Ctrl-C inside a branch to pause it.");
    const reason =
      rest.trim() ||
      (exit === "discard" ? await this.askFor("Why did this lead nowhere?", "Usage: /discard <reason>") : "");
    if (exit === "discard" && !reason) return;
    const outcome = await open.lane.closePausedBranch(exit, reason || undefined);
    this.print(`Branch ${outcome.branchId} closed: ${outcome.exit}`);
    this.print(sanitizeText(outcome.toolResult.content));
  }

  private async unfold(rest: string): Promise<void> {
    const [, ref = "", flagText = ""] = /^(\S*)\s*([\s\S]*)$/.exec(rest)!;
    if (!ref) {
      const items = this.services.artifacts.list().toReversed();
      if (!this.isInteractive) throw new Error("Usage: /unfold <ref|*> [--fts|--regex|--literal] [query]");
      if (items.length === 0) return this.print("Nothing is stored yet. Long tool output and closed branches appear here.");
      const chosen = await this.pick(
        "Stored outputs",
        items.map((item) => ({ value: item.ref, label: item.ref, detail: REF_KINDS[item.ref.split("_", 1)[0]!] })),
      );
      return chosen === undefined ? undefined : this.unfold(chosen);
    }
    let tail = flagText;
    let startLine: number | undefined;
    let charOffset: number | undefined;
    let mode: "literal" | "fts" | "regex" | undefined;
    for (;;) {
      const fromMatch = /^--from\s+(\d+)(?::(\d+))?(?=\s|$)\s*/.exec(tail);
      if (fromMatch) {
        startLine = Number(fromMatch[1]);
        charOffset = fromMatch[2] === undefined ? undefined : Number(fromMatch[2]);
        tail = tail.slice(fromMatch[0].length);
        continue;
      }
      const modeMatch = /^--(fts|regex|literal)(?=\s|$)\s*/.exec(tail);
      if (modeMatch) {
        mode = modeMatch[1] as "literal" | "fts" | "regex";
        tail = tail.slice(modeMatch[0].length);
        continue;
      }
      break;
    }
    const query = tail.trim();
    const result = await executeUnfold(this.services.artifacts, {
      ref,
      pattern: query || undefined,
      mode,
      startLine,
      charOffset,
    });
    const { nextStartLine, nextCharOffset } = result;
    const line = nextStartLine ?? (nextCharOffset === undefined ? undefined : (startLine ?? 1));
    const offset = nextCharOffset === undefined ? "" : `:${nextCharOffset}`;
    const modeLabel = result.mode && result.mode !== "literal" ? `, mode=${result.mode}` : "";
    this.print(
      ref === "*"
        ? `[*] ${plural(result.totalLines, "line")}, view=${result.view}${modeLabel}`
        : `[${ref}] ${plural(result.totalLines, "line")}, view=${result.view}${modeLabel}`,
    );
    this.print(sanitizeText(result.content));
    if (line !== undefined) {
      const modeFlag = mode ? `--${mode}` : "";
      this.print(`More: /unfold ${[ref, modeFlag, `--from ${line}${offset}`, query].filter(Boolean).join(" ")}`);
    }
  }

  private async showBranchDiff(rest: string): Promise<void> {
    let branchId = rest.trim();
    if (!branchId) {
      if (!this.isInteractive) throw new Error("Usage: /diff <branchId>");
      const branches = listBranches(this.store);
      if (branches.length === 0) {
        this.print("No branches recorded in this session yet.");
        return;
      }
      const chosen = await this.pick(
        "Branch diffs",
        branches.map((branch) => ({
          value: branch.branchId,
          label: `${branch.branchId} [${branch.exit ?? branch.status}]`,
          detail: `${sanitizeLine(branch.goal)} (${branch.changedFilesSummary})`,
        })),
      );
      if (chosen === undefined) return;
      branchId = chosen;
    }

    const info = await inspectBranchDiff(
      this.store,
      this.services.snapshots,
      this.services.artifacts,
      branchId,
    );
    const { caps } = this.screen;
    const title = `${info.branchId} (${info.exit ?? info.status}) · ${sanitizeLine(info.goal)}`;
    if (!info.unifiedDiff.trim()) {
      this.print(style(caps, "bold", title));
      this.print(
        info.status === "open"
          ? "Branch is still open; no exit snapshot has been recorded yet."
          : "No file changes recorded.",
      );
      return;
    }
    this.print(renderDiff(info.unifiedDiff, { caps, title, maxLines: 200 }));
    const meta = [
      `source: ${info.source}${info.diffArtifactRef ? ` (${info.diffArtifactRef})` : ""}`,
      ...(info.unknownChanges ? ["some file changes were unknown"] : []),
    ];
    this.print(style(caps, "muted", meta.join(" · ")));
    if (info.source === "artifact" && info.caveats[0]?.includes("unavailable")) {
      this.print(style(caps, "warning", info.caveats[0]));
    }
  }

  private async restoreBranchChanges(rest: string): Promise<void> {
    const usage = "Usage: /restore [branchId] [--force]";
    const tokens = rest.trim().split(/\s+/).filter(Boolean);
    let force = false;
    const positional: string[] = [];
    for (const token of tokens) {
      if (token === "--force") {
        force = true;
      } else if (token.startsWith("--")) {
        throw new Error(`Unknown option "${token}". ${usage}`);
      } else {
        positional.push(token);
      }
    }
    if (positional.length > 1) throw new Error(usage);

    let branchId = positional[0];
    if (!branchId) {
      if (!this.isInteractive) throw new Error("Usage: /restore <branchId> [--force]");
      const closed = listBranches(this.store).filter((branch) => branch.status === "closed");
      if (closed.length === 0) {
        this.print("No closed branches to restore.");
        return;
      }
      const chosen = await this.pick(
        "Restore branch files",
        closed.map((branch) => ({
          value: branch.branchId,
          label: `${branch.branchId} [${branch.exit}]`,
          detail: `${sanitizeLine(branch.goal)} (${branch.changedFilesSummary})`,
        })),
      );
      if (chosen === undefined) return;
      branchId = chosen;
    }

    const preview = await previewBranchRestore(this.store, this.services.snapshots, branchId);
    const { caps } = this.screen;
    if (preview.files.length === 0) {
      this.print(`No file changes to revert for ${branchId}.`);
      return;
    }
    this.print(
      `Restore ${branchId} (${preview.branch.exit}): reverting ${plural(preview.files.length, "file")} to ${preview.branch.entrySnapshotId}`,
    );
    for (const file of preview.files) {
      this.print(`  ${sanitizeLine(file)}`);
    }
    if (force) {
      this.print(style(caps, "warning", "Force mode: post-branch edits to these files will be overwritten."));
    }

    const decision = await this.permissions.check({
      toolName: "restore",
      target: `${branchId} (${preview.files.join(", ")})`,
      reason: force
        ? `Force-revert ${plural(preview.files.length, "file")} from ${branchId} (overwrites post-branch edits)`
        : `Revert ${plural(preview.files.length, "file")} changed during ${branchId}`,
      args: { branchId, force, files: preview.files },
      access: "write",
      subjects: preview.files,
      grantScope: `restore:${branchId}`,
    });
    if (decision === "deny") {
      this.print("Restore cancelled (permission denied).");
      return;
    }

    const result = await restoreBranch(this.store, this.services.snapshots, branchId, { force });
    if (result.restored.length > 0) {
      this.print(`Restored ${plural(result.restored.length, "file")}: ${result.restored.map(sanitizeLine).join(", ")}`);
    }
    for (const { path: name, reason } of result.skipped) {
      this.print(style(caps, "warning", `Left ${sanitizeLine(name)} alone because ${reason}.`));
    }
    if (result.hasUnknownChanges) {
      this.print(style(caps, "warning", "Some file changes during this branch were not tracked."));
    }
  }

  private async prepareTransfer(
    name: string,
    mode: SwitchMode,
    isForced = false,
  ): Promise<string | undefined> {
    const active = this.activeLane;
    const known = [...this.targets.values()];
    let target = resolveReadyTarget(name, {
      known,
      active: this.targets.get(this.manager.activeKey!),
      ready: this.options.agentLanes ?? [],
    });
    if (name === "ollama" && !this.targets.has(laneKey(target))) {
      target = await findOllamaModel(target);
    }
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
    const { returnStrategy, warmth, capsuleTokens, deltaTokens, targetEstimatedTokens } = estimate;
    const heldTokens = warmth === "likely_warm" ? 0 : targetEstimatedTokens;
    const tokens = returnStrategy === "resume_delta" ? deltaTokens + heldTokens : capsuleTokens;
    const carried = this.hasConversation
      ? `  ${style(this.screen.caps, "muted", describeHandOver(tokens, active.estimatedTokens))}`
      : "";
    this.print(
      isRich(this.screen.caps)
        ? `${style(this.screen.caps, "bough", "⇄")} ${friendlyModel(active.modelId)} → ${style(this.screen.caps, "bold", friendlyModel(target.modelId))}${carried}`
        : `Switch Cost Guard: ${estimate.summary}`,
    );
    const threshold = this.options.switchConfirmTokens ?? SWITCH_CONFIRM_TOKENS;
    if (isForced || !this.isInteractive || tokens <= threshold) return key;
    if (await this.confirm(`Send about ${count(tokens)} uncached tokens? [y/N] `)) return key;
    this.print(`Cancelled; still on ${active.id}.`);
    return undefined;
  }

  private async switchLane(rest: string, { isConfirmed = false } = {}): Promise<void> {
    const words = rest.split(/\s+/).filter(Boolean);
    const names = words.filter((word) => !word.startsWith("--"));
    const flags = new Set(words.filter((word) => word.startsWith("--")));
    if (names.length === 0 && this.isInteractive) {
      const chosen = await this.pickModel("Switch to which model?");
      const active = this.targets.get(this.manager.activeKey!)!;
      if (chosen === undefined || chosen === `${active.kind}:${active.modelId}`) return;
      names.push(chosen);
    }
    const isValid =
      names.length === 1 &&
      flags.size <= 1 &&
      [...flags].every((flag) => flag === "--fresh" || flag === "--resume");
    if (!isValid) throw new Error("Usage: /model <lane|model> [--fresh|--resume]");
    const forceStrategy: ReturnStrategy | undefined = flags.has("--fresh")
      ? "fresh_capsule"
      : flags.has("--resume")
        ? "resume_delta"
        : undefined;
    const key = await this.prepareTransfer(names[0]!, "switch", isConfirmed || forceStrategy !== undefined);
    if (key === undefined) return;
    if (forceStrategy) this.print(`Override: ${[...flags][0]}`);
    const isSettled = this.isLastTurnSettled();
    const deferred = isSettled ? await this.manager.switchBeforeNextTurn(key, { forceStrategy }) : undefined;
    if (deferred) {
      this.print(this.describeArrival(deferred));
      return;
    }
    await this.withTurn(async (signal, view) => {
      const result = await this.manager.switchTo(key, {
        signal,
        forceStrategy,
        text: isSettled ? SETTLED_SWITCH_TEXT : undefined,
        onEvent: (event) => view.show(event),
      });
      view.finish();
      this.print(
        result.accepted
          ? this.describeArrival(result)
          : `Switch failed; still on ${this.activeLane.id}.`,
      );
      if (result.accepted) for (const hint of this.cliPermissionHint()) this.print(hint);
    });
  }

  private describeArrival({
    laneId,
    returnStrategy,
    capsuleRef,
  }: Pick<TransferResult, "laneId" | "returnStrategy" | "capsuleRef">): string {
    const { caps } = this.screen;
    if (!isRich(caps)) {
      return `Now on ${laneId} (${returnStrategy}${capsuleRef ? `, ${capsuleRef}` : ""}).`;
    }
    const carried =
      returnStrategy === "resume_delta"
        ? "picked up its own session, plus what changed since"
        : capsuleRef
          ? `started from a summary you can read with /unfold ${capsuleRef}`
          : this.hasConversation
            ? "gets a summary with your next message"
            : "ready for your first message";
    return `${style(caps, "bough", "⇄")} now on ${style(caps, "bold", friendlyModel(this.activeLane.modelId))}  ${style(caps, "muted", carried)}`;
  }

  private get hasConversation(): boolean {
    return visibleRecords(this.store).some(({ kind }) => kind === "turn_event");
  }

  private isLastTurnSettled(): boolean {
    const last = visibleRecords(this.store).findLast((record) => record.kind === "turn_event");
    if (last?.kind !== "turn_event") return true;
    return last.type === "turn_end" && last.text === "end_turn";
  }

  private async lend(name: string, task: string): Promise<void> {
    const { caps } = this.screen;
    const active = this.targets.get(this.manager.activeKey!)!;
    let target = resolveReadyTarget(name, {
      known: [...this.targets.values()],
      active,
      ready: this.options.agentLanes ?? [],
    });
    if (name === "ollama") target = await findOllamaModel(target);
    const summary = await this.summarizeForAgent();
    const tokens = Math.ceil(summary.length / 4);
    const threshold = this.options.switchConfirmTokens ?? SWITCH_CONFIRM_TOKENS;
    if (tokens > threshold && !(await this.confirm(`Send about ${count(tokens)} uncached tokens? [y/N] `))) {
      return this.print("Cancelled.");
    }
    const agent = await this.agents.start(
      { id: MAIN_AGENT_ID, depth: 0 },
      {
        description: truncateWidth(sanitizeLine(task), MAX_TASK_TITLE, "…"),
        prompt: [
          ...(summary
            ? [
                "Another model leads this conversation and keeps working on it. This is what happened so far, for background only. The files it names are readable with read_file and grep; unfold does not know their refs:",
                summary,
              ]
            : []),
          `The user asks you for this one task. Complete only this, and reply with a compact answer that the user reads directly:\n${task}`,
        ].join("\n\n"),
        lane: `${target.kind}:${target.modelId}`,
        isUserLed: true,
      },
    );
    this.window.selected = agent.id;
    const carried = summary ? `, handed over about ${count(tokens)} tokens` : "";
    this.print(
      `${style(caps, "bough", caps.unicode ? "⇄" : "*")} ${style(caps, "bold", friendlyModel(target.modelId))} ${agent.status === "queued" ? "is in the queue and starts by itself" : "works on it in the background"}  ${style(caps, "muted", `${agent.id}${carried}`)}`,
    );
  }

  private async summarizeForAgent(): Promise<string> {
    if (!this.leaves.includes("turn")) return "";
    const { store } = this;
    const { artifacts, snapshots } = this.services;
    const { text } = await new CapsuleCompiler().compileCapsule({ store, artifacts, snapshots, targetKind: "cli" });
    return text;
  }

  private async review(rest: string): Promise<void> {
    await this.asTurn((signal) =>
      runReviewCommand(rest, {
        projectRoot: this.store.projectRoot,
        activeLane: this.manager.activeKey!,
        availableLanes: this.options.agentLanes ?? this.agents.lanes,
        agents: this.agents,
        caps: this.screen.caps,
        signal,
        print: (text) => this.print(text),
        setStatus: (status) => this.screen.setStatus(status),
      }),
    );
  }

  private async borrow(rest: string): Promise<void> {
    const usage = "Usage: /borrow <lane|model> <task>";
    const [, typedName = "", typedTask = ""] = /^(\S*)\s*([\s\S]*)$/.exec(rest)!;
    const name = typedName || (await this.pickModel("Borrow which model for one task?", { skipsActive: true }));
    if (!name && this.isInteractive) return;
    const task = typedTask.trim() || (name && (await this.askFor(`What should ${name} do?`, usage)));
    if (!name && !this.isInteractive) throw new Error(usage);
    if (!name || !task) return;
    if (this.isInteractive) return this.lend(name, task.trim());
    const key = await this.prepareTransfer(name, "borrow");
    if (key === undefined) return;
    const primary = this.activeLane;
    await this.withTurn(async (signal, view) => {
      const onEvent: TransferOptions["onEvent"] = (event, lane) => {
        const isText = ["text", "text_delta", "message_reset"].includes(event.type);
        if (!isText || (lane.id === primary.id && !isRich(this.screen.caps))) view.show(event);
      };
      const { answer, borrowed, returned } = await this.manager.borrow(key, task.trim(), {
        signal,
        onEvent,
      });
      view.finish();
      if (!borrowed.accepted) {
        this.print(`Borrow failed; still on ${primary.id}.`);
        return;
      }
      if (isRich(this.screen.caps)) {
        const { caps } = this.screen;
        const lender = style(caps, "bold", friendlyModel(this.manager.getLane(key)?.modelId ?? name));
        this.print(`${style(caps, "bough", "⇄")} ${lender} ${style(caps, "muted", "answers, and the session stays here")}\n`);
        this.print(renderMarkdown(answer, { caps }));
        if (!returned?.accepted) this.print(`${this.activeLane.id} did not accept the answer.`);
        return;
      }
      this.print(`Borrowed answer from ${borrowed.laneId} (${borrowed.capsuleRef}):`);
      this.print(sanitizeText(answer));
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
    const suite = (signal: AbortSignal): Promise<string> =>
      (this.runEval ?? runEvalSuite)({
        scenarios: scenarios.length > 0 ? (scenarios as EvalSuiteOptions["scenarios"]) : undefined,
        signal,
      }).then(formatEvalReportMarkdown);
    if (this.isInteractive) return this.inBackground("Running the offline suite", suite);
    this.print("Running the offline suite...");
    const running = new AbortController();
    this.turn = running;
    this.screen.setStatus("running the offline suite");
    try {
      this.print(await suite(running.signal));
    } catch (error) {
      if (!running.signal.aborted) throw error;
      this.print("Benchmark cancelled.");
    } finally {
      this.turn = undefined;
      this.screen.setStatus(undefined);
    }
  }

  private async listSkills(): Promise<void> {
    const { skills } = this.customizations;
    if (this.isInteractive && skills.length > 0) {
      const name = await this.pick(
        "Start a skill",
        skills.map((skill) => ({ value: skill.name, label: skill.name, detail: skill.description })),
      );
      if (name) this.io.input!.prefill(`/${name} `);
      return;
    }
    if (skills.length === 0) {
      this.print(
        "No skills. Add one as .memoryharness/skills/<name>/SKILL.md, here or in your home directory.",
      );
      return;
    }
    const { caps } = this.screen;
    const lines = skills.map(({ name, description, label }) => {
      const text = truncateWidth(sanitizeLine(`${name}  ${description}`), Math.max(20, caps.columns - 2));
      return `${text}\n  ${style(caps, "muted", sanitizeLine(label))}`;
    });
    this.print([...lines, "", "Start one with /<name> [request]."].join("\n"));
  }

  private renderHelp(caps = this.screen.caps): string {
    const { commands: custom, skills } = this.customizations;
    const own = custom
      .filter(({ name }) => !this.findCommand(name))
      .map(({ name, argumentHint, description }) => ({
        usage: sanitizeLine(`/${name}${argumentHint ? ` ${argumentHint}` : ""}`),
        summary: truncateWidth(sanitizeLine(description), 100, "..."),
      }));
    if (isRich(caps)) return this.renderCommandGroups(own);
    const width = Math.max(...this.commands.map(({ usage }) => usage.length));
    const list = (entries: readonly { usage: string; summary: string }[]): string[] =>
      entries.map(({ usage, summary }) => `${usage.padEnd(width)}  ${summary}`);
    return [
      ...list(this.commands),
      ...(own.length > 0 ? ["", "Your commands:", ...list(own)] : []),
      ...(skills.length > 0 ? ["", `${plural(skills.length, "skill")}: see /skills.`] : []),
      "",
      `Lanes: ${LANE_KINDS.join(", ")}. Pick a model with <lane>:<model>.`,
      "Attach files with @path or @path:10-20, and run a shell command yourself with !command.",
      "Ctrl-C stops the current turn and pauses an open branch. Press it twice when idle to quit.",
    ].join("\n");
  }

  private renderCommandGroups(own: readonly { usage: string; summary: string }[]): string {
    const { caps } = this.screen;
    const muted = (text: string): string => style(caps, "muted", text);
    const width = Math.max(...this.commands.map(({ name }) => name.length)) + 3;
    const row = (name: string, summary: string): string =>
      truncateWidth(`${muted("├─")} ${style(caps, "accent", name.padEnd(width))}${summary}`, caps.columns - 1);
    const section = (title: string, rows: readonly string[]): string[] =>
      rows.length > 0 ? [`${style(caps, "ember", "◉")} ${style(caps, "bold", title)}`, ...rows, ""] : [];
    return [
      ...COMMAND_GROUPS.flatMap((group) =>
        section(
          group,
          this.commands
            .filter((command) => command.group === group)
            .map(({ name, summary }) => row(`/${name}`, summary)),
        ),
      ),
      ...section("Yours", own.map(({ usage, summary }) => row(usage, summary))),
      muted("Type / to search commands and skills, @ for files, ! for a shell command."),
      muted("A command without its argument opens a menu. Ctrl-C stops a turn, twice quits."),
      `${style(caps, "ember", "━━")} ${muted("trunk is warm, the next turn is cheap")}   ${style(caps, "frost", "━━")} ${muted("cache is cold")}   ${style(caps, "bough", "━━")} ${muted("a branch")}`,
    ].join("\n");
  }

  private countUnpricedRequests(): number {
    const { telemetry } = this.services;
    return recordsOf(this.store, "usage_record").filter(
      ({ costUsd, modelId, provider }) =>
        costUsd === 0 && !telemetry.getPricingEntry(modelId, provider),
    ).length;
  }

  private renderContext(growth = 1, caps = this.screen.caps): string {
    const lane = this.activeLane;
    if (!(lane instanceof ApiLane)) {
      return `${lane.id} keeps its transcript itself: about ${count(lane.estimatedTokens)} of ${count(lane.contextBudgetTokens)} tokens.`;
    }
    const report = reportContext(lane.contextContent, {
      measured: lane.estimatedTokens,
      instructions: this.options.instructions?.text,
      skillList: describeSkills(this.customizations.skills),
      remoteTools: this.runtime.remoteToolNames,
    });
    return renderContextView({ report, modelId: lane.modelId, budget: lane.contextBudgetTokens }, caps, growth);
  }

  private get limitLanes(): string[] {
    const own = [...this.targets.values()].map(({ kind }) => kind);
    return [...new Set([...own, ...(this.options.agentLanes ?? [])])];
  }

  private listLimits(): { provider: string; window: string; left: number; reset: string }[] {
    const now = this.clock.now();
    return this.limitLanes.flatMap((lane) =>
      this.settings.limits.windowsOf(lane).map((window) => ({
        provider: providerOf(lane) ?? lane,
        window: window.name,
        left: percentLeft(window),
        reset: describeReset(window, now),
      })),
    );
  }

  private showAnalytics(rest: string): void {
    const tokens = rest.trim() ? rest.trim().split(/\s+/) : [];
    let allProjects = false;
    let days: number | undefined;
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token === "--all") {
        allProjects = true;
      } else if (token === "--days") {
        const value = tokens[i + 1];
        const parsed = value === undefined ? Number.NaN : Number(value);
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new UsageError("--days needs a positive integer. Usage: /analytics [--all] [--days <n>]");
        }
        days = parsed;
        i += 1;
      } else if (token.startsWith("--days=")) {
        const value = token.slice("--days=".length);
        const parsed = value === "" ? Number.NaN : Number(value);
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new UsageError("--days needs a positive integer. Usage: /analytics [--all] [--days <n>]");
        }
        days = parsed;
      } else {
        throw new UsageError(`Unknown argument "${token}". Usage: /analytics [--all] [--days <n>]`);
      }
    }
    const report = collectAnalytics({
      projectRoot: this.options.projectRoot,
      baseDir: this.options.baseDir,
      allProjects,
      days,
      pricingTable: this.settings.pricingTable,
      clock: this.clock,
    });
    this.print(renderAnalytics(report, this.screen.caps));
  }

  private renderStats(growth = 1, caps = this.screen.caps): string {
    const { telemetry } = this.services;
    const summary = telemetry.getSummary();
    const percent = (rate: number, requests: number): string =>
      requests === 0 ? "n/a" : `${(rate * 100).toFixed(1)}%`;
    const unpriced = this.countUnpricedRequests();
    const agents = this.agents.usage;
    const now = this.clock.now();
    if (isRich(caps)) {
      const lanes = this.manager.listLanes().flatMap(({ key, lane }) =>
        lane
          ? [
              {
                modelId: lane.modelId,
                source: this.targets.get(key)?.kind ?? key,
                isActive: key === this.manager.activeKey,
                warmth: lane.warmth(now),
                contextTokens: lane.estimatedTokens,
                contextBudgetTokens: lane.contextBudgetTokens,
                requestCount: telemetry.getSummary(lane.id).requestCount,
              },
            ]
          : [],
      );
      const limits = this.listLimits();
      return renderTrunkStats({ summary, unpricedRequests: unpriced, agents, lanes, limits }, caps, growth);
    }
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
      ...(agents.requests > 0
        ? [
            `Agents:             $${agents.costUsd.toFixed(4)} over ${plural(agents.requests, "request")}, not included above`,
          ]
        : []),
      ...this.listLimits().map(({ provider, window, left, reset }, index) =>
        `${(index === 0 ? "Limits:" : "").padEnd(20)}${provider}, ${window}: ${left}% left${reset && `, ${reset}`}`,
      ),
      "Lanes:",
      ...lanes,
    ].join("\n");
  }

  private renderTree(caps = this.screen.caps): string {
    const activeId = this.activeLane.id;
    const accepted = findAcceptedLanes(this.store);
    const lanes = recordsOf(this.store, "lane_create");
    const shown = buildSessionTree(this.store, activeId).flatMap((node, index) => {
      const { laneId, laneKind } = lanes[index]!;
      if (laneId !== activeId && !accepted.has(laneId)) return [];
      if (laneKind === "api") return [node];
      const note = { kind: "note", label: "the vendor CLI holds the transcript" } as const;
      return [{ ...node, children: [...(node.children ?? []), note] }];
    });
    return renderTree(shown, { caps });
  }
}

export interface ReplStreams {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream & TermStream;
  signal?: AbortSignal;
}

export type RunReplOptions = Omit<ReplSessionOptions, "io" | "instructions"> & {
  theme?: Theme;
  plain?: boolean;
  noColor?: boolean;
  motion?: boolean;
};

export function applyConfig(options: RunReplOptions): RunReplOptions {
  const { projectRoot, homeDir, notices = [] } = options;
  const { config, user, workspace, warnings } = loadConfig({ workspace: projectRoot, homeDir });
  const mcp = readMcpServers({ user, workspace, projectRoot });
  const defaults = loadPricingTable();
  return {
    ...options,
    baseDir: options.baseDir ?? (homeDir && path.join(homeDir, ".memoryharness")),
    permissionMode: options.permissionMode ?? config.permission,
    sandboxMode: options.sandboxMode ?? normalizeSandboxConfig(user.sandbox),
    effort: options.effort ?? config.effort,
    contextBudgetTokens: options.contextBudgetTokens ?? config.contextBudgetTokens,
    theme: options.theme ?? config.theme,
    motion: options.motion ?? config.motion,
    codeMap: options.codeMap ?? config.codeMap,
    search: options.search ?? user.search,
    notifications: options.notifications ?? user.notifications,
    mcpServers: options.mcpServers ?? mcp.servers,
    permissionRules: options.permissionRules ?? {
      user: readPermissionRules(user),
      workspace: readPermissionRules(workspace),
    },
    pricingTable:
      options.pricingTable ??
      (config.pricing && { ...defaults, models: { ...defaults.models, ...config.pricing } }),
    notices: [
      ...notices,
      ...[...warnings, ...mcp.warnings].map((warning) => `Config: ${warning}`),
    ],
  };
}

function configureCli(options: RunReplOptions): RunReplOptions {
  const configured = applyConfig(options);
  return { ...configured, permissionMode: configured.permissionMode ?? CLI_PERMISSION_MODE };
}

export function startMcp(options: RunReplOptions): McpHub | undefined {
  const { mcp, mcpServers = [] } = options;
  if (mcp || mcpServers.length === 0) return mcp;
  const hub = createMcpHub({ ...options, servers: mcpServers });
  hub.start();
  return hub;
}

export type SessionMode = "terminal" | "piped" | "headless";

function describeDetection({ kind, modelId, reason, available, baseUrl }: DetectedLane): string {
  if (!available) return `Lane ${kind} from the ${reason} is not ready. Run mh doctor to see why.`;
  if (kind === "sim" && reason === "no model provider was found") {
    return [
      "No model provider was found, so this session uses the offline sim lane. To reach a real model:",
      "  - type /login to sign in or to save an API key",
      "  - or set ANTHROPIC_API_KEY, GEMINI_API_KEY, or OPENAI_API_KEY",
      "  - or start Ollama with a chat model",
      "Run mh doctor to check each one.",
    ].join("\n");
  }
  return `Using ${baseUrl ? "ollama" : kind} with ${modelId} (${reason}).`;
}

export async function chooseLane(
  options: RunReplOptions,
  mode: SessionMode,
): Promise<RunReplOptions> {
  const { projectRoot, homeDir, lane, modelId } = options;
  if (lane !== undefined || modelId !== undefined) return options;
  const { user, workspace } = loadConfig({ workspace: projectRoot, homeDir });
  const isConfigured = [user, workspace].some(({ lane, model }) => lane ?? model);
  if (mode === "piped" && !isConfigured) return options;
  const detected = await detectLane({
    workspaceConfig: workspace,
    userConfig: user,
    interactive: mode !== "headless",
  });
  const notice = describeDetection(detected);
  return {
    ...options,
    lane: detected.baseUrl ? "ollama" : detected.kind,
    modelId: detected.modelId,
    endpoint: detected.baseUrl,
    notices: [...(options.notices ?? []), notice],
  };
}

export interface HeadlessStreams {
  output: NodeJS.WritableStream;
  error: NodeJS.WritableStream;
  signal?: AbortSignal;
}

const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
const COMPLETED_STOP_REASONS: ReadonlySet<string> = new Set(["end_turn", "stop_sequence"]);

export async function runHeadless(
  options: RunReplOptions & { prompt: string; promptSuffix?: string; json?: boolean },
  { output, error: log, signal }: HeadlessStreams,
): Promise<number> {
  const { prompt, promptSuffix, json = false, ...rest } = options;
  const configured = configureCli(rest);
  const { projectRoot, homeDir } = configured;
  const mcp = startMcp(configured);
  const plugins = configured.plugins ?? startPluginHost(configured);
  const hooks = configured.hooks ?? createHookRunner(configured);
  const emit = (value: object): void => {
    if (json) output.write(`${JSON.stringify({ v: 1, ...value })}\n`);
  };
  const report = (text: string): void => void log.write(`mh: ${sanitizeText(text)}\n`);
  const usage = { requests: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0 };
  let session: ReplSession | undefined;
  let interruptCode: number | undefined;
  let forcedQuit: NodeJS.Timeout | undefined;
  const quitNow = (): void => {
    killAllChildProcesses("SIGKILL");
    process.exit(interruptCode ?? 1);
  };
  const stop = (): void => {
    session?.interrupt();
    forcedQuit ??= setTimeout(quitNow, SHUTDOWN_GRACE_MS);
  };
  const onSignal = (name: NodeJS.Signals): void => {
    if (interruptCode !== undefined) return quitNow();
    interruptCode = SIGNAL_EXIT_CODES[name as keyof typeof SIGNAL_EXIT_CODES];
    stop();
  };
  const signals = Object.keys(SIGNAL_EXIT_CODES) as NodeJS.Signals[];
  for (const name of signals) process.on(name, onSignal);
  signal?.addEventListener("abort", stop, { once: true });
  const finish = (result: PromptResult): number => {
    const isComplete = COMPLETED_STOP_REASONS.has(result.stopReason);
    const exitCode = interruptCode ?? (isComplete ? 0 : 1);
    if (!json && result.text) output.write(`${sanitizeText(result.text)}\n`);
    if (exitCode !== 0 && !signal?.aborted) report(result.error ?? `turn ended early: ${result.stopReason}`);
    const sessionId = session?.store.sessionId;
    const agents = session?.agents.usage;
    if (agents) {
      usage.requests += agents.requests;
      usage.costUsd += agents.costUsd;
    }
    emit({ type: "result", ok: exitCode === 0, exitCode, sessionId, ...result, usage });
    return exitCode;
  };
  try {
    session = await ReplSession.open({
      ...configured,
      mcp,
      plugins,
      hooks,
      instructions: loadInstructions({ workspace: projectRoot, homeDir }),
      customizations: loadCustomizations({ workspace: projectRoot, homeDir }),
      agentLanes: listReadyLanes(configured.lane),
      onAgentChange: ({ id, status, description, target, sessionId, usage: cost }) =>
        emit({ type: "agent", id, status, description, ...target, sessionId, usage: { ...cost } }),
      io: {
        isHeadless: true,
        write: (text) => void log.write(text),
        ask: async () => {
          report("denied: nobody can approve this. Use --permission allow-session or yolo.");
          return undefined;
        },
      },
    });
    if (session.declinedLane) {
      throw new UsageError(
        `Session ${session.store.sessionId} runs on ${session.manager.activeKey}. Omit --lane and --model, or start a new session on ${session.declinedLane}.`,
      );
    }
    for (const note of session.startupNotes) report(note);
    const { activeLane, store } = session;
    emit({
      type: "session",
      sessionId: store.sessionId,
      projectRoot: store.projectRoot,
      laneId: activeLane.id,
      modelId: activeLane.modelId,
    });
    if (interruptCode !== undefined || signal?.aborted) {
      return finish({ stopReason: "aborted", text: "" });
    }
    const result = await session.runOnce(
      prompt,
      (event) => {
        emit(event);
        if (event.type === "error" && event.retryable) report(`retrying after ${event.message}`);
        if (event.type !== "usage") return;
        const { inputUncached, cacheWrite, cacheRead, outputTokens } = event.usage;
        usage.requests += 1;
        usage.inputTokens += inputUncached + cacheWrite + cacheRead;
        usage.cacheReadTokens += cacheRead;
        usage.outputTokens += outputTokens;
        usage.costUsd += event.costUsd;
      },
      { suffix: promptSuffix },
    );
    return finish(result);
  } catch (error) {
    if (error instanceof UsageError) throw error;
    return finish({ stopReason: "error", text: "", error: describeError(error) });
  } finally {
    for (const name of signals) process.off(name, onSignal);
    signal?.removeEventListener("abort", stop);
    mcp?.close();
    await terminateAllChildProcesses();
    await session?.close();
    await plugins.close();
    clearTimeout(forcedQuit);
  }
}

async function readLineOrNotice(
  session: ReplSession,
  input: InputController,
): Promise<string | null | undefined> {
  const line = await session.readFromWindow();
  if (line !== undefined) return line;
  if (session.hasNotices) return null;
  const wake = new AbortController();
  const stopListening = session.onNotice(() => wake.abort());
  try {
    const line = await input.read(session.prompt, {
      signal: wake.signal,
      keepDraft: true,
      continuationPrompt: session.continuationPrompt,
      animate: (frame) => session.animatePrompt(frame),
      header: (frame) => session.promptHeader(frame),
    });
    return line === undefined && wake.signal.aborted ? null : line;
  } finally {
    stopListening();
  }
}

export async function runRepl(
  options: RunReplOptions,
  { input: source, output, signal: closed }: ReplStreams = {
    input: process.stdin,
    output: process.stdout,
  },
): Promise<number> {
  const configured = configureCli(options);
  const { projectRoot, homeDir, baseDir } = configured;
  const { theme, plain, noColor, motion } = configured;
  const mcp = startMcp(configured);
  const plugins = configured.plugins ?? startPluginHost(configured);
  const hooks = configured.hooks ?? createHookRunner(configured);
  const caps = detectTermCaps({ stream: output, theme, plain, noColor, motion });
  let session: ReplSession | undefined;
  let interruptedOnce = false;
  let exitCode = 0;
  let isLeaving = false;
  let isRushed = false;
  let held: string[] | undefined;
  const write = (text: string): void => void (held ? held.push(text) : output.write(text));
  const quitNow = (): void => {
    killAllChildProcesses("SIGKILL");
    input.close();
    process.exit(exitCode);
  };
  const onInterrupt = (): void => {
    if (input.isHandedOver || session?.isWatching) return;
    if (isLeaving) {
      isRushed = true;
      return;
    }
    const outcome = session?.interrupt() ?? "idle";
    if (outcome === "aborted") {
      interruptedOnce = true;
      return;
    }
    if (!interruptedOnce) {
      interruptedOnce = true;
      write("\nPress Ctrl-C again to quit.\n");
      input.redraw();
      return;
    }
    exitCode = 130;
    if (outcome === "idle") return input.close();
    void terminateAllChildProcesses()
      .then(() => session?.close())
      .finally(quitNow);
  };
  let forcedQuit: NodeJS.Timeout | undefined;
  const onTerminate = (signal: NodeJS.Signals): void => {
    exitCode = SIGNAL_EXIT_CODES[signal as keyof typeof SIGNAL_EXIT_CODES];
    session?.interrupt();
    input.close();
    forcedQuit ??= setTimeout(quitNow, SHUTDOWN_GRACE_MS);
  };
  const isInteractive =
    (source as { isTTY?: boolean }).isTTY === true && caps.isTTY && process.env["TERM"] !== "dumb";
  const suggest = createSuggest({
    commands: () => {
      if (!configured.createLane) void session?.lookUpModels().catch(() => undefined);
      return session?.commandList ?? [];
    },
    paths: createPathLister(projectRoot),
  });
  const input = createInputController({
    input: source,
    output,
    onInterrupt,
    caps,
    onQueue: () => session?.acceptTyped(),
    onShortcut: (key) => {
      if (key === BACKGROUND_KEY) session?.moveToBackground();
      if (key === WATCH_KEY) void session?.watchAgents();
      if (key === SWARM_BOARD_KEY) void session?.watchSwarmBoard();
    },
    suggest,
    history: isInteractive ? openHistory({ filePath: defaultHistoryPath(homeDir) }) : undefined,
    completer: createCompleter({
      get commands() {
        return session?.commandNames ?? [];
      },
      lanes: LANE_KINDS,
      models: [...new Set([...Object.values(DEFAULT_MODELS), ...Object.keys(loadPricingTable().models)])],
      artifactRefs: () => session?.artifactRefs ?? [],
      branchIds: () => session?.branchIds ?? [],
      swarmWorkers: () => session?.swarmWorkerNames ?? [],
      swarmChannels: () => session?.swarmChannelNames ?? [],
      memoryIds: () => session?.memoryIds ?? [],
      paths: createPathLister(projectRoot),
      sessionIds: () => listSessions({ projectRoot, baseDir }).map(({ sessionId }) => sessionId),
    }),
  });
  const io: ReplIo = {
    write,
    ask: (question, signal) => input.ask(question, signal),
    askSecret: (question) => input.handOver(() => readSecret(question, { input: source, output })),
    input,
    caps,
    suggest,
  };
  const open = (change: SessionChange = {}): Promise<ReplSession> =>
    ReplSession.open({
      ...configured,
      mcp,
      plugins,
      hooks,
      ...change,
      instructions: loadInstructions({ workspace: projectRoot, homeDir }),
      customizations: loadCustomizations({ workspace: projectRoot, homeDir }),
      agentLanes: configured.agentLanes ?? listReadyLanes(configured.lane),
      io,
    });
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  process.on("SIGHUP", onTerminate);
  const onClosed = (): void => {
    session?.interrupt();
    input.close();
  };
  closed?.addEventListener("abort", onClosed, { once: true });
  try {
    const greet = (opened: ReplSession, isIntroduced = false): Promise<void> => {
      const { lastInputAt } = input;
      return opened.greet(() => input.lastInputAt !== lastInputAt || exitCode !== 0, { isIntroduced });
    };
    let hasFailed = false;
    held = [];
    const opening = open().catch((error: unknown) => {
      hasFailed = true;
      throw error;
    });
    const [opened, isIntroduced] = await Promise.allSettled([
      opening,
      isInteractive &&
        playSplash(OPENING, {
          write: (text) => void output.write(text),
          caps,
          isSkipped: () => input.lastInputAt > 0 || exitCode !== 0 || hasFailed,
        }),
    ]);
    const heldText = held.join("");
    held = undefined;
    if (heldText) write(heldText);
    if (opened.status === "rejected") throw opened.reason;
    session = opened.value;
    if (isIntroduced.status === "rejected") throw isIntroduced.reason;
    await greet(session, isIntroduced.value);
    for (;;) {
      const line = session.hasPlanned ? undefined : await readLineOrNotice(session, input);
      if (line === null) {
        await session.runNotices();
        continue;
      }
      if (line === undefined && !session.hasPlanned) break;
      interruptedOnce = false;
      const outcome = line === undefined ? await session.runPlanned() : await session.handleLine(line);
      interruptedOnce = false;
      if (outcome !== "continue") await session.leaveWindow();
      if (outcome === "exit") break;
      if (outcome === "continue") continue;
      try {
        const next = await open(outcome);
        next.takeOverPlan(session);
        await session.close();
        session = next;
        await greet(session);
      } catch (error) {
        write(`error: ${describeError(error)}\n`);
      }
    }
    isLeaving = true;
    const { lastInputAt } = input;
    const isSkipped = (): boolean => isRushed || exitCode !== 0 || input.lastInputAt !== lastInputAt;
    const isShown =
      isInteractive &&
      (await playSplash(CLOSING, { write: (text) => void output.write(text), caps, isSkipped }));
    await session.sayGoodbye(() => isShown || isSkipped());
    return exitCode;
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    process.off("SIGHUP", onTerminate);
    closed?.removeEventListener("abort", onClosed);
    input.close();
    mcp?.close();
    await terminateAllChildProcesses();
    await session?.close();
    await plugins.close();
    clearTimeout(forcedQuit);
  }
}
