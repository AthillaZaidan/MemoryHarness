import type { PermissionMode } from "../core/types.js";

export const PLAN_MODE_PROMPT_PREFIX =
  "[Plan Mode — read-only] File edits and shell commands are disabled. Explore the codebase with read-only tools and output a clear, actionable implementation plan (files to change, key steps, trade-offs, and verification). Do not attempt to edit files, run shell commands, or exit Plan Mode.";

export interface PlanModeState {
  active: boolean;
  previousMode: PermissionMode | null;
  goal?: string;
}

export interface PlanModePolicyTarget {
  readonly mode: PermissionMode;
  setMode(mode: PermissionMode): void;
}

export class PlanModeController {
  private readonly policy: PlanModePolicyTarget;
  private isActive = false;
  private savedMode: PermissionMode | null = null;
  private currentGoal: string | undefined;

  constructor(policy: PlanModePolicyTarget) {
    this.policy = policy;
  }

  get active(): boolean {
    return this.isActive;
  }

  get previousMode(): PermissionMode | null {
    return this.savedMode;
  }

  get goal(): string | undefined {
    return this.currentGoal;
  }

  get state(): PlanModeState {
    return {
      active: this.isActive,
      previousMode: this.savedMode,
      ...(this.currentGoal !== undefined ? { goal: this.currentGoal } : {}),
    };
  }

  enter(goal?: string): PlanModeState {
    if (!this.isActive) {
      this.savedMode = this.policy.mode;
      this.isActive = true;
    }
    this.policy.setMode("auto-read");
    if (goal !== undefined && goal.trim().length > 0) {
      this.currentGoal = goal.trim();
    }
    return this.state;
  }

  exit(): PlanModeState {
    if (!this.isActive) return this.state;
    const restore = this.savedMode ?? "ask";
    this.policy.setMode(restore);
    this.isActive = false;
    this.savedMode = null;
    this.currentGoal = undefined;
    return this.state;
  }

  toggle(): PlanModeState {
    return this.isActive ? this.exit() : this.enter();
  }

  formatPlanTurnPrompt(userText: string): string {
    if (!this.isActive) return userText;
    if (userText.startsWith(PLAN_MODE_PROMPT_PREFIX)) return userText;
    if (!userText.trim()) return PLAN_MODE_PROMPT_PREFIX;
    return `${PLAN_MODE_PROMPT_PREFIX}\n\n${userText}`;
  }
}
