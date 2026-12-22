import path from "node:path";
import type { LaneExtensions } from "../api-lane/factory.js";
import type { HarnessTool } from "../api-lane/toolset.js";
import type { SessionStore } from "../core/types.js";
import { BackgroundShells } from "./background-shells.js";
import { NoticeBoard } from "./notices.js";

export interface HarnessRuntimeOptions {
  store: SessionStore;
}

export class HarnessRuntime {
  readonly notices = new NoticeBoard();
  readonly shells: BackgroundShells;

  constructor({ store }: HarnessRuntimeOptions) {
    this.shells = new BackgroundShells({
      cwd: store.projectRoot,
      logDir: path.join(store.sessionDir, "background"),
      notices: this.notices,
    });
  }

  get tools(): readonly HarnessTool[] {
    return this.shells.tools();
  }

  get laneExtensions(): LaneExtensions {
    return { extensions: () => this.tools, startBackground: this.shells.start };
  }

  close(): void {
    this.shells.close();
  }
}
