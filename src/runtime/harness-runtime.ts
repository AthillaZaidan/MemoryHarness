import path from "node:path";
import type { LaneExtensions, WorkspaceHooks } from "../api-lane/factory.js";
import { CORE_TOOL_DEFINITIONS } from "../api-lane/tools.js";
import type { HarnessTool } from "../api-lane/toolset.js";
import { matchesWildcard } from "../core/permission-rules.js";
import type { SandboxMode } from "../core/sandbox.js";
import type { Clock, PermissionPolicy, SessionStore } from "../core/types.js";
import type { AgentDefinition } from "../customize/agents.js";
import { NO_CUSTOMIZATIONS, type Customizations } from "../customize/index.js";
import { createSkillTool } from "../customize/skills.js";
import { findGitRoot } from "../customize/sources.js";
import { MCP_READY_TIMEOUT_MS, type McpHub } from "../mcp/hub.js";
import type { PluginHost } from "../plugins/host.js";
import { WebSearch, type SearchSettings } from "../web/search.js";
import { createWebTools } from "../web/web-tools.js";
import { createAgentTools } from "./agent-tools.js";
import {
  AgentManager,
  MAIN_AGENT_ID,
  type AgentHost,
  type AgentRuntime,
  type AgentSeat,
} from "./agents.js";
import { BackgroundShells } from "./background-shells.js";
import { createExecuteTool, EXECUTE_TOOL_NAME, findScriptRuntime } from "./code-mode.js";
import { createCodeMapTool } from "./code-map-tool.js";
import { composeToolHooks, type HookRunner } from "./hooks.js";
import type { NavigationContext } from "./navigation-context.js";
import { NoticeBoard } from "./notices.js";
import { createQuestionTool, type AskUser } from "./question.js";
import { createSessionTool, type SessionControl } from "./session-tool.js";
import { hasSeveralProviders, listOtherProviders, StuckWatch } from "./second-opinion.js";
import { AGENT_ROLE, buildSystemPrompt, type PromptEnvironment } from "./system-prompt.js";

interface SharedOptions {
  search?: SearchSettings;
  customizations?: Customizations;
  workspaceHooks?: WorkspaceHooks;
  mcp?: McpHub;
  plugins?: PluginHost;
  hooks?: HookRunner;
  clock?: Clock;
  sandboxMode?: SandboxMode;
  sandboxExtraWritePaths?: readonly string[];
  navigation?: NavigationContext;
  codeMapEnabled?: boolean;
}

export interface SwarmToolsContext {
  isMain: boolean;
  memberName?: string;
  description?: string;
  permissions: PermissionPolicy;
}

export interface HarnessRuntimeOptions extends SharedOptions {
  store: SessionStore;
  permissions: PermissionPolicy;
  askUser?: AskUser;
  sessionControl?: SessionControl;
  agentHost?: AgentHost<HarnessRuntime>;
  baseDir?: string;
  swarmToolsFor?: (context: SwarmToolsContext) => readonly HarnessTool[];
}

interface Membership {
  manager: AgentManager<HarnessRuntime>;
  seat: AgentSeat;
  definition?: AgentDefinition;
}

const ALWAYS_AVAILABLE = ["branch", "fold", "discard", "unfold", "agent_send", EXECUTE_TOOL_NAME];
const COMPANION_TOOLS: Readonly<Record<string, readonly string[]>> = {
  run_shell: ["shell_output", "shell_stop"],
  agent: ["agent_wait", "agent_stop"],
};

function describeEnvironment(workspace: string, now: number): PromptEnvironment {
  return {
    workspace,
    platform: `${process.platform} ${process.arch}`,
    today: new Date(now).toLocaleDateString("en-CA"),
    isGitRepo: findGitRoot(workspace) !== undefined,
  };
}

function listAllowedTools({ tools }: AgentDefinition): ReadonlySet<string> | undefined {
  if (!tools) return undefined;
  return new Set([...ALWAYS_AVAILABLE, ...tools.flatMap((name) => [name, ...(COMPANION_TOOLS[name] ?? [])])]);
}

export class HarnessRuntime implements AgentRuntime {
  readonly notices = new NoticeBoard();
  readonly shells: BackgroundShells;
  readonly agents: AgentManager<HarnessRuntime> | undefined;
  private readonly options: HarnessRuntimeOptions;
  private readonly membership: Membership | undefined;
  private readonly allowedTools: ReadonlySet<string> | undefined;
  private readonly customizations: Customizations;
  private readonly environment: PromptEnvironment;
  private readonly sharedTools: readonly HarnessTool[];
  private readonly codeMapTool: HarnessTool | undefined;
  private swarmTools: readonly HarnessTool[] = [];
  private readonly stuckWatch: StuckWatch | undefined;

  constructor(options: HarnessRuntimeOptions, membership?: Membership) {
    const { store, clock } = options;
    this.options = options;
    this.customizations = options.customizations ?? NO_CUSTOMIZATIONS;
    this.environment = describeEnvironment(store.projectRoot, clock?.now() ?? Date.now());
    this.shells = new BackgroundShells({
      cwd: store.projectRoot,
      logDir: path.join(store.sessionDir, "background"),
      notices: this.notices,
      sandboxMode: options.sandboxMode,
      sandboxExtraWritePaths: options.sandboxExtraWritePaths,
    });
    this.agents = membership?.manager ?? this.createAgentManager();
    this.membership =
      membership ??
      (this.agents && { manager: this.agents, seat: { id: MAIN_AGENT_ID, depth: 0 } });
    this.allowedTools = membership?.definition && listAllowedTools(membership.definition);
    this.sharedTools = this.createTools();
    this.codeMapTool = this.isCodeMapEnabled
      ? createCodeMapTool({
          codeMap: options.navigation!.codeMap,
          permissions: options.permissions,
        })
      : undefined;
    this.swarmTools = this.createInitialSwarmTools();
    this.stuckWatch = this.createStuckWatch();
  }

  setSwarmTools(tools: readonly HarnessTool[]): void {
    this.swarmTools = tools;
  }

  get isPreparing(): boolean {
    const { mcp, plugins } = this.options;
    return (mcp?.isConnecting ?? false) || (plugins?.isLoading ?? false);
  }

  async prepare(): Promise<void> {
    const { mcp, plugins, navigation } = this.options;
    await Promise.all([
      mcp?.ready(MCP_READY_TIMEOUT_MS),
      plugins?.ready(),
      this.isCodeMapEnabled ? navigation?.prepare() : undefined,
    ]);
  }

  get tools(): readonly HarnessTool[] {
    const { local, remote } = this.collectTools();
    return [...local, ...remote].filter(({ definition }) => this.isToolEnabled(definition.name));
  }

  get remoteToolNames(): ReadonlySet<string> {
    return new Set(this.collectTools().remote.map(({ definition }) => definition.name));
  }

  private collectTools(): Record<"local" | "remote", readonly HarnessTool[]> {
    const { mcp, plugins, permissions } = this.options;
    const codeMapTools =
      this.codeMapTool && this.options.navigation?.hasFiles ? [this.codeMapTool] : [];
    const own = [...this.shells.tools(), ...this.sharedTools, ...codeMapTools, ...this.swarmTools];
    const namesOf = (tools: readonly HarnessTool[]): string[] =>
      tools.map(({ definition }) => definition.name);
    const reserved = [...CORE_TOOL_DEFINITIONS.map(({ name }) => name), ...namesOf(own)];
    const added = plugins?.tools(permissions, reserved) ?? [];
    const remote = mcp?.tools(permissions, [...reserved, ...namesOf(added)]) ?? [];
    return { local: [...own, ...added], remote };
  }

  get laneExtensions(): LaneExtensions {
    const { workspaceHooks, plugins, hooks } = this.options;
    const agentId = this.membership?.seat.id ?? MAIN_AGENT_ID;
    const combinedHooks = composeToolHooks(plugins?.hooksFor(agentId), hooks?.hooksFor(agentId));
    return {
      extensions: () => this.tools,
      isToolEnabled: (name) => this.isToolEnabled(name),
      startBackground: this.shells.start,
      shellHandOff: this.shells.handOff,
      toolHooks: this.stuckWatch?.wrap(combinedHooks) ?? combinedHooks,
      systemPrompt: () => this.renderSystemPrompt(),
      workspaceHooks: this.isMain || !workspaceHooks ? [] : [workspaceHooks],
      autoOutline: this.isCodeMapEnabled,
      onFileModified: this.isCodeMapEnabled
        ? (relPath) => this.options.navigation!.onFileModified(relPath)
        : undefined,
    };
  }

  settle(): Promise<void> {
    return this.shells.stopAll();
  }

  close(): void {
    this.shells.close();
  }

  private get isMain(): boolean {
    return this.membership === undefined || this.membership.seat.id === MAIN_AGENT_ID;
  }

  private get isCodeMapEnabled(): boolean {
    return this.options.codeMapEnabled !== false && this.options.navigation?.enabled === true;
  }

  private get canConsult(): boolean {
    return this.isMain && hasSeveralProviders(this.options.agentHost?.lanes ?? []);
  }

  private createStuckWatch(): StuckWatch | undefined {
    const { agentHost } = this.options;
    if (!agentHost || !this.canConsult) return undefined;
    return new StuckWatch(() => listOtherProviders(agentHost.lanes, agentHost.mainTarget().lane));
  }

  private isToolEnabled(name: string): boolean {
    const { allowedTools } = this;
    if (!allowedTools || allowedTools.has(name)) return true;
    return [...allowedTools].some((pattern) => pattern.includes("*") && matchesWildcard(pattern, name));
  }

  private createAgentManager(): AgentManager<HarnessRuntime> | undefined {
    const { store, agentHost, baseDir, clock } = this.options;
    if (!agentHost) return undefined;
    const manager: AgentManager<HarnessRuntime> = new AgentManager({
      store,
      host: agentHost,
      baseDir,
      clock,
      definitions: this.customizations.agents,
      notices: this.notices,
      enrichWorkerPrompt: this.isCodeMapEnabled
        ? (prompt, description) =>
            this.options.navigation!.renderWorkerStartingMap(
              [description, prompt].filter(Boolean).join("\n"),
            )
        : undefined,
      createRuntime: ({ seat, definition, ...own }) =>
        new HarnessRuntime({ ...this.options, ...own }, { manager, seat, definition }),
    });
    return manager;
  }

  private createTools(): readonly HarnessTool[] {
    const { permissions, search, askUser, sessionControl } = this.options;
    const { skills } = this.customizations;
    const scriptRuntime = findScriptRuntime();
    return [
      ...createWebTools({ permissions, search: new WebSearch({ settings: search }) }),
      ...(scriptRuntime ? [createExecuteTool({ runtime: scriptRuntime, permissions })] : []),
      ...(this.isMain
        ? [createQuestionTool(askUser), createSessionTool({ control: sessionControl, permissions })]
        : []),
      ...(skills.some(({ isModelInvocable }) => isModelInvocable)
        ? [createSkillTool({ skills, permissions })]
        : []),
      ...(this.membership ? createAgentTools({ ...this.membership, permissions }) : []),
    ];
  }

  private createInitialSwarmTools(): readonly HarnessTool[] {
    const { swarmToolsFor, permissions } = this.options;
    if (!swarmToolsFor) return [];
    const description = (this.membership?.seat as { description?: string } | undefined)?.description;
    const match = typeof description === "string" ? /^swarm:(.+)$/.exec(description) : null;
    if (!this.isMain && !match) return [];
    return swarmToolsFor({
      isMain: this.isMain,
      memberName: match?.[1],
      description,
      permissions,
    });
  }

  private renderSystemPrompt(): string {
    const names = [...CORE_TOOL_DEFINITIONS, ...this.tools.map(({ definition }) => definition)]
      .map(({ name }) => name)
      .filter((name) => this.isToolEnabled(name));
    const prompt = this.membership?.definition?.prompt;
    const { mcp, plugins, navigation } = this.options;
    const repoMap = this.isMain && this.isCodeMapEnabled ? (navigation?.frozenRepoMap ?? "") : "";
    return buildSystemPrompt({
      toolNames: new Set(names),
      environment: this.environment,
      canConsult: this.canConsult,
      skills: this.customizations.skills,
      extraSections: [repoMap, plugins?.systemPrompt ?? "", mcp?.instructions ?? ""].filter(Boolean),
      ...(this.isMain ? {} : { role: [AGENT_ROLE, prompt].filter(Boolean).join("\n\n") }),
    });
  }
}
