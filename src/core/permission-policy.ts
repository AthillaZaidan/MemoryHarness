import {
  evaluateRules,
  suggestGrants,
  type PermissionRule,
  type RuleAction,
} from "./permission-rules.js";
import type {
  PermissionAccess,
  PermissionDecision,
  PermissionMode,
  PermissionPolicy,
  PermissionRequest,
} from "./types.js";

export interface PromptDetails {
  grants: readonly PermissionRule[];
}

export type RulePermissionPrompt = (
  request: PermissionRequest,
  details: PromptDetails,
) => Promise<PermissionDecision>;

export interface PermissionGrantStore {
  list(): readonly PermissionRule[];
  add(rules: readonly PermissionRule[]): void;
}

export interface RulePermissionPolicyOptions {
  mode: PermissionMode;
  prompt: RulePermissionPrompt;
  userRules?: readonly PermissionRule[];
  workspaceRules?: readonly PermissionRule[];
  grants?: PermissionGrantStore;
}

export interface AgentPolicyOptions {
  agent: string;
  isReadOnly?: boolean;
  signal?: AbortSignal;
}

const ACCESS_BY_TOOL: Readonly<Record<string, PermissionAccess>> = {
  read_file: "read",
  grep: "read",
  glob: "read",
  unfold: "read",
  branch: "read",
  fold: "read",
  discard: "read",
  edit_file: "write",
  run_shell: "execute",
};
const LOCAL_CHANGES: ReadonlySet<PermissionAccess> = new Set(["write", "execute", "external"]);

export function accessOf({ access, toolName }: PermissionRequest): PermissionAccess {
  return access ?? ACCESS_BY_TOOL[toolName] ?? "external";
}

export class RulePermissionPolicy implements PermissionPolicy {
  private readonly options: RulePermissionPolicyOptions;
  private readonly sessionScopes = new Set<string>();
  private currentMode: PermissionMode;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: RulePermissionPolicyOptions) {
    this.options = options;
    this.currentMode = options.mode;
  }

  get mode(): PermissionMode {
    return this.currentMode;
  }

  setMode(mode: PermissionMode): void {
    this.currentMode = mode;
  }

  async check(request: PermissionRequest): Promise<PermissionDecision> {
    return this.decide(request) ?? this.enqueue(() => this.ask(request));
  }

  forAgent({ agent, isReadOnly = false, signal }: AgentPolicyOptions): PermissionPolicy {
    return {
      check: async (request) => {
        if (isReadOnly && LOCAL_CHANGES.has(accessOf(request))) return "deny";
        return this.check({ ...request, agent, signal: request.signal ?? signal });
      },
    };
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private evaluate(request: PermissionRequest): RuleAction | undefined {
    const { userRules = [], workspaceRules = [], grants } = this.options;
    const layers = { user: userRules, workspace: workspaceRules, grants: grants?.list() ?? [] };
    return evaluateRules(layers, request);
  }

  private decide(request: PermissionRequest): PermissionDecision | undefined {
    const access = accessOf(request);
    const action = this.evaluate(request);
    if (action === "deny") return "deny";
    if (this.currentMode === "auto-read" && LOCAL_CHANGES.has(access)) return "deny";
    if (action === "allow") return "allow";
    if (this.sessionScopes.has(this.scopeOf(request, action === "ask"))) return "allow_session";
    if (action === "ask") return undefined;
    if (access === "read" || this.currentMode === "yolo") return "allow";
    if (this.currentMode === "allow-session" && access === "write") return "allow_session";
    return this.currentMode === "auto-read" ? "deny" : undefined;
  }

  private async ask(request: PermissionRequest): Promise<PermissionDecision> {
    if (request.signal?.aborted) return "deny";
    const settled = this.decide(request);
    if (settled) return settled;
    const grants = this.options.grants ? suggestGrants(request) : [];
    const isExact = this.evaluate(request) === "ask";
    const shown = isExact ? { ...request, grantScope: request.target } : request;
    const decision = await this.options.prompt(shown, { grants });
    if (decision === "allow_session") {
      this.sessionScopes.add(this.scopeOf(request, isExact));
      return decision;
    }
    if (decision === "allow_project") {
      this.options.grants?.add(grants);
      return decision;
    }
    return decision === "allow" ? "allow" : "deny";
  }

  private scopeOf({ toolName, target, grantScope }: PermissionRequest, isExact: boolean): string {
    return isExact ? `exact\0${toolName}\0${target}` : `scope\0${grantScope ?? toolName}`;
  }
}
