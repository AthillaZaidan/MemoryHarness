import path from "node:path";
import type { LaneExtensions } from "../api-lane/factory.js";
import type { HarnessTool } from "../api-lane/toolset.js";
import type { PermissionPolicy, SessionStore } from "../core/types.js";
import { WebSearch, type SearchSettings } from "../web/search.js";
import { createWebTools } from "../web/web-tools.js";
import { BackgroundShells } from "./background-shells.js";
import { NoticeBoard } from "./notices.js";
import { createQuestionTool, type AskUser } from "./question.js";

export interface HarnessRuntimeOptions {
  store: SessionStore;
  permissions: PermissionPolicy;
  search?: SearchSettings;
  askUser?: AskUser;
}

export class HarnessRuntime {
  readonly notices = new NoticeBoard();
  readonly shells: BackgroundShells;
  private readonly sharedTools: readonly HarnessTool[];

  constructor({ store, permissions, search, askUser }: HarnessRuntimeOptions) {
    this.shells = new BackgroundShells({
      cwd: store.projectRoot,
      logDir: path.join(store.sessionDir, "background"),
      notices: this.notices,
    });
    this.sharedTools = [
      ...createWebTools({ permissions, search: new WebSearch({ settings: search }) }),
      createQuestionTool(askUser),
    ];
  }

  get tools(): readonly HarnessTool[] {
    return [...this.shells.tools(), ...this.sharedTools];
  }

  get laneExtensions(): LaneExtensions {
    return { extensions: () => this.tools, startBackground: this.shells.start };
  }

  close(): void {
    this.shells.close();
  }
}
