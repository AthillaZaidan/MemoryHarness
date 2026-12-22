import path from "node:path";
import type { LaneExtensions } from "../api-lane/factory.js";
import { CORE_TOOL_DEFINITIONS } from "../api-lane/tools.js";
import type { HarnessTool } from "../api-lane/toolset.js";
import type { Clock, PermissionPolicy, SessionStore } from "../core/types.js";
import { NO_CUSTOMIZATIONS, type Customizations } from "../customize/index.js";
import { createSkillTool } from "../customize/skills.js";
import { findGitRoot } from "../customize/sources.js";
import { WebSearch, type SearchSettings } from "../web/search.js";
import { createWebTools } from "../web/web-tools.js";
import { BackgroundShells } from "./background-shells.js";
import { NoticeBoard } from "./notices.js";
import { createQuestionTool, type AskUser } from "./question.js";
import { buildSystemPrompt, type PromptEnvironment } from "./system-prompt.js";

export interface HarnessRuntimeOptions {
  store: SessionStore;
  permissions: PermissionPolicy;
  search?: SearchSettings;
  askUser?: AskUser;
  customizations?: Customizations;
  clock?: Clock;
}

function describeEnvironment(workspace: string, now: number): PromptEnvironment {
  return {
    workspace,
    platform: `${process.platform} ${process.arch}`,
    today: new Date(now).toLocaleDateString("en-CA"),
    isGitRepo: findGitRoot(workspace) !== undefined,
  };
}

export class HarnessRuntime {
  readonly notices = new NoticeBoard();
  readonly shells: BackgroundShells;
  private readonly sharedTools: readonly HarnessTool[];
  private readonly customizations: Customizations;
  private readonly environment: PromptEnvironment;

  constructor(options: HarnessRuntimeOptions) {
    const { store, permissions, search, askUser, customizations = NO_CUSTOMIZATIONS } = options;
    const { skills } = customizations;
    this.customizations = customizations;
    this.environment = describeEnvironment(store.projectRoot, options.clock?.now() ?? Date.now());
    this.shells = new BackgroundShells({
      cwd: store.projectRoot,
      logDir: path.join(store.sessionDir, "background"),
      notices: this.notices,
    });
    this.sharedTools = [
      ...createWebTools({ permissions, search: new WebSearch({ settings: search }) }),
      createQuestionTool(askUser),
      ...(skills.some(({ isModelInvocable }) => isModelInvocable)
        ? [createSkillTool({ skills, permissions })]
        : []),
    ];
  }

  get tools(): readonly HarnessTool[] {
    return [...this.shells.tools(), ...this.sharedTools];
  }

  get laneExtensions(): LaneExtensions {
    return {
      extensions: () => this.tools,
      startBackground: this.shells.start,
      systemPrompt: () => this.renderSystemPrompt(),
    };
  }

  private renderSystemPrompt(): string {
    const definitions = [...CORE_TOOL_DEFINITIONS, ...this.tools.map(({ definition }) => definition)];
    return buildSystemPrompt({
      toolNames: new Set(definitions.map(({ name }) => name)),
      environment: this.environment,
      skills: this.customizations.skills,
    });
  }

  close(): void {
    this.shells.close();
  }
}
