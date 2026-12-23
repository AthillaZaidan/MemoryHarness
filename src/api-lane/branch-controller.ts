import {
  branchEntryText,
  ensureArtifactRecorded,
  ensureSnapshotRecorded,
  recordsOfLane,
} from "../core/session-store.js";
import {
  renderNodesAsBranchText,
  summarizeBranchDeterministic,
  truncateText,
} from "../core/summarizer.js";
import {
  RENDERER_VERSION,
  totalInputTokens,
  type ArtifactStore,
  type BranchBudget,
  type BranchExit,
  type BranchFoldSummary,
  type BranchState,
  type ContextNode,
  type NormalizedUsage,
  type SessionStore,
  type SnapshotDiffResult,
  type SnapshotEntry,
  type SnapshotService,
  type ToolCall,
  type ToolResult,
} from "../core/types.js";
import { isUnreadableCall, UNREADABLE_CALL_ADVICE } from "../core/tool-arguments.js";
import type { ContextNodeTree } from "./node-tree.js";

export const DEFAULT_FOLD_THRESHOLD_TOKENS = 5_000;
export const DEFAULT_BRANCH_BUDGET: Readonly<BranchBudget> = Object.freeze({
  maxSteps: 15,
  maxTokens: 40_000,
});

const MAX_FAILURE_CHARS = 300;
const CONTROL_TOOLS: ReadonlySet<string> = new Set(["branch", "fold", "discard"]);

export interface BranchControllerOptions {
  tree: ContextNodeTree;
  store: SessionStore;
  artifacts: ArtifactStore;
  snapshots: SnapshotService;
  provider: string;
  modelId: string;
  foldThresholdTokens?: number;
  budget?: Partial<BranchBudget>;
}

export type CallDecision =
  | { kind: "execute" }
  | { kind: "reject"; result: ToolResult }
  | { kind: "branch"; goal: string }
  | { kind: "fold"; summary: BranchFoldSummary }
  | { kind: "discard"; reason: string };

export interface BranchOpenOutcome {
  branch: Readonly<BranchState>;
  toolResult: ToolResult;
}

export interface BranchCloseOutcome {
  branchId: string;
  exit: BranchExit;
  renderedRef: string;
  diffArtifactRef?: string;
  filesChanged: string[];
  trunkResultNodeId: string;
  toolResult: ToolResult;
}

interface CloseContent {
  text: string;
  summary: string;
}

interface CloseContext {
  branchRef: string;
  diffRef: string | undefined;
  nodes: readonly ContextNode[];
  files: string[] | "unknown";
  disclosure: string;
  notes: string[];
}

interface ClosePlan {
  exit: BranchExit;
  reason?: string;
  parentId: string;
  answersToolUseId: string;
  savePatch: boolean;
  compose: (context: CloseContext) => CloseContent;
}

function bulletList(title: string, items: readonly string[]): string {
  return items.length === 0
    ? `${title}: (none)`
    : `${title}:\n${items.map((item) => `- ${item}`).join("\n")}`;
}

function describeFold(summary: BranchFoldSummary): string {
  return [
    bulletList("findings", summary.findings),
    bulletList("rejected", summary.rejected),
    bulletList("evidence", summary.evidence),
    bulletList("openQuestions", summary.openQuestions),
  ].join("\n");
}

function carryUserMessages(branchId: string, droppedNodes: readonly ContextNode[]): string {
  const messages = droppedNodes
    .filter((node) => node.role === "user" && node.irView.text.trim())
    .map((node) => node.irView.text.trim());
  if (messages.length === 0) return "";
  return [`I sent this while ${branchId} was open:`, ...messages].join("\n\n");
}

function describeNotes(diff: SnapshotDiffResult): string[] {
  return [
    ...(diff.unknownChanges ? ["Other file changes are unknown."] : []),
    ...(diff.caveats.length > 0 ? [`Caveats: ${diff.caveats.join(" ")}`] : []),
  ];
}

function describeFiles(
  diff: SnapshotDiffResult,
  diffRef: string | undefined,
  notes: readonly string[],
): string {
  const files = diff.changedFiles.length > 0 ? diff.changedFiles.join(", ") : "(none detected)";
  return [
    `filesChanged (NOT reverted): ${files}`,
    ...(diffRef ? [`diffArtifactRef: ${diffRef}`] : []),
    ...notes,
  ].join("\n");
}

function parseStringList(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? value
    : undefined;
}

function parseFoldSummary(args: Record<string, unknown>): BranchFoldSummary | undefined {
  const findings = parseStringList(args["findings"]);
  const rejected = parseStringList(args["rejected"]);
  const evidence = parseStringList(args["evidence"]);
  const openQuestions = parseStringList(args["openQuestions"]);
  if (!findings?.some((item) => item.trim()) || !rejected || !evidence || !openQuestions) {
    return undefined;
  }
  return { findings, rejected, evidence, openQuestions };
}

function parseNonEmptyText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function describeFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return truncateText(message.replace(/\s+/g, " ").trim(), MAX_FAILURE_CHARS).replace(/\.$/, "");
}

export function requestTokens(usage: NormalizedUsage): number {
  return usage.contextTokens ?? totalInputTokens(usage) + usage.outputTokens;
}

export class BranchController {
  private readonly tree: ContextNodeTree;
  private readonly store: SessionStore;
  private readonly artifacts: ArtifactStore;
  private readonly snapshots: SnapshotService;
  private readonly provider: string;
  private readonly modelId: string;
  private readonly foldThresholdTokens: number;
  private readonly budget: BranchBudget;
  private branch: BranchState | null;

  constructor(options: BranchControllerOptions) {
    this.tree = options.tree;
    this.store = options.store;
    this.artifacts = options.artifacts;
    this.snapshots = options.snapshots;
    this.provider = options.provider;
    this.modelId = options.modelId;
    this.foldThresholdTokens = options.foldThresholdTokens ?? DEFAULT_FOLD_THRESHOLD_TOKENS;
    this.budget = { ...DEFAULT_BRANCH_BUDGET, ...options.budget };
    this.branch = this.restoreOpenBranch();
  }

  get activeBranch(): Readonly<BranchState> | null {
    return this.branch;
  }

  get branchTokens(): number {
    return this.branch ? this.branch.lastRequestTokens - this.branch.inputTokensAtFork : 0;
  }

  get exhaustedBudget(): "step_budget" | "token_budget" | undefined {
    if (!this.branch) return undefined;
    if (this.branch.stepsUsed >= this.branch.budget.maxSteps) return "step_budget";
    if (this.branchTokens >= this.branch.budget.maxTokens) return "token_budget";
    return undefined;
  }

  decide(call: ToolCall, callsInTurn: number): CallDecision {
    const reject = (content: string): CallDecision => ({
      kind: "reject",
      result: { toolUseId: call.id, content, isError: true },
    });
    if (isUnreadableCall(call.args)) return reject(UNREADABLE_CALL_ADVICE);
    if (!CONTROL_TOOLS.has(call.name)) return { kind: "execute" };
    if (callsInTurn > 1) {
      return reject(`${call.name} must be the only tool call in its turn. Call it again alone.`);
    }
    if (call.name === "branch") {
      if (this.branch) {
        return reject(
          `Nested branches are not supported. Close ${this.branch.branchId} with fold or discard first.`,
        );
      }
      const goal = parseNonEmptyText(call.args["goal"]);
      return goal ? { kind: "branch", goal } : reject("branch requires a non-empty string goal.");
    }
    if (!this.branch) return reject(`${call.name} is only valid inside an open branch.`);
    if (call.name === "discard") {
      const reason = parseNonEmptyText(call.args["reason"]);
      return reason
        ? { kind: "discard", reason }
        : reject("discard requires a non-empty string reason.");
    }
    const summary = parseFoldSummary(call.args);
    return summary
      ? { kind: "fold", summary }
      : reject(
          "fold requires findings with at least one entry; rejected, evidence, and openQuestions must be string arrays.",
        );
  }

  async openBranch(
    call: ToolCall,
    goal: string,
    inputTokensAtFork: number,
  ): Promise<BranchOpenOutcome> {
    if (this.branch) throw new Error(`Branch ${this.branch.branchId} is already open`);
    const forkNodeId = this.tree.activeHeadId;
    const forkCalls = forkNodeId ? this.tree.requireNode(forkNodeId).toolCallIds : [];
    if (!forkNodeId || forkCalls.length !== 1 || forkCalls[0] !== call.id) {
      throw new Error("A branch must fork from the assistant turn holding its only tool call");
    }
    const entrySnapshot = await this.snapshots.capture("branch_entry");
    ensureSnapshotRecorded(this.store, entrySnapshot);

    const branchId = this.nextBranchId();
    const toolResult: ToolResult = {
      toolUseId: call.id,
      content: branchEntryText(branchId, goal),
      isError: false,
    };
    const entryNode = this.appendResult(forkNodeId, toolResult, branchId);
    this.store.append({
      kind: "branch_open",
      branchId,
      laneId: this.tree.laneId,
      forkNodeId,
      forkToolUseId: call.id,
      goal,
      entrySnapshotId: entrySnapshot.snapshotId,
      inputTokensAtFork,
      budget: this.budget,
    });
    this.tree.moveHead("active", entryNode.nodeId, `enter ${branchId}`);
    this.branch = {
      branchId,
      laneId: this.tree.laneId,
      forkNodeId,
      forkToolUseId: call.id,
      goal,
      entrySnapshotId: entrySnapshot.snapshotId,
      inputTokensAtFork,
      lastRequestTokens: inputTokensAtFork,
      stepsUsed: 0,
      budget: { ...this.budget },
      paused: false,
    };
    return { branch: this.branch, toolResult };
  }

  recordStep(usage: NormalizedUsage): void {
    if (!this.branch) return;
    this.branch.stepsUsed += 1;
    this.branch.lastRequestTokens = requestTokens(usage);
  }

  async fold(call: ToolCall, summary: BranchFoldSummary): Promise<BranchCloseOutcome> {
    const branch = this.requireBranch();
    const tokens = this.branchTokens;
    const findings = describeFold(summary);
    if (tokens < this.foldThresholdTokens) {
      const foldNodeId = this.tree.activeHeadId!;
      if (!this.tree.requireNode(foldNodeId).toolCallIds.includes(call.id)) {
        throw new Error("The active head does not hold the fold call being answered");
      }
      return this.close({
        exit: "inline",
        parentId: foldNodeId,
        answersToolUseId: call.id,
        savePatch: false,
        compose: ({ branchRef, disclosure }) => ({
          text: [
            `Branch kept inline (${tokens} tokens < threshold) — now continuing on trunk.`,
            `branchRef: ${branchRef}`,
            disclosure,
          ].join("\n"),
          summary: findings,
        }),
      });
    }
    return this.close({
      exit: "fold",
      parentId: branch.forkNodeId,
      answersToolUseId: branch.forkToolUseId,
      savePatch: true,
      compose: ({ branchRef, disclosure }) => {
        const text = [
          `Branch folded: ${branch.goal}`,
          findings,
          `branchRef: ${branchRef}`,
          disclosure,
        ].join("\n");
        return { text, summary: text };
      },
    });
  }

  async discard(reason: string): Promise<BranchCloseOutcome> {
    const branch = this.requireBranch();
    const trimmed = reason.trim();
    if (!trimmed) throw new Error("discard requires a non-empty reason");
    return this.close({
      exit: "discard",
      reason: trimmed,
      parentId: branch.forkNodeId,
      answersToolUseId: branch.forkToolUseId,
      savePatch: true,
      compose: ({ branchRef, disclosure }) => {
        const text = [
          `Branch discarded: ${branch.goal}`,
          `reason: ${trimmed}`,
          "Context discarded. Files were NOT reverted",
          `branchRef: ${branchRef}`,
          disclosure,
        ].join("\n");
        return { text, summary: text };
      },
    });
  }

  async autoFold(reason: string): Promise<BranchCloseOutcome> {
    const branch = this.requireBranch();
    return this.close({
      exit: "auto_folded",
      reason,
      parentId: branch.forkNodeId,
      answersToolUseId: branch.forkToolUseId,
      savePatch: true,
      compose: ({ branchRef, diffRef, nodes, files, notes }) => {
        const text = [
          `Branch auto-folded (${reason}): ${branch.goal}`,
          summarizeBranchDeterministic(nodes, files, diffRef, branchRef),
          ...notes,
        ].join("\n");
        return { text, summary: text };
      },
    });
  }

  pauseActiveBranch(): Readonly<BranchState> | null {
    if (this.branch) this.branch.paused = true;
    return this.branch;
  }

  resumeActiveBranch(): void {
    if (this.branch) this.branch.paused = false;
  }

  async closePausedBranch(exit: "fold" | "discard", reason?: string): Promise<BranchCloseOutcome> {
    const branch = this.requireBranch();
    if (!branch.paused) throw new Error(`Branch ${branch.branchId} is not paused`);
    return exit === "discard" ? this.discard(reason ?? "") : this.autoFold(reason ?? "user_fold");
  }

  private requireBranch(): BranchState {
    if (!this.branch) throw new Error("No branch is open");
    return this.branch;
  }

  private nextBranchId(): string {
    let highest = 0;
    for (const record of this.store.getRecords()) {
      const ref =
        record.kind === "branch_open"
          ? record.branchId
          : record.kind === "artifact_register"
            ? record.ref
            : "";
      const match = /^br_(\d+)$/.exec(ref);
      if (match) highest = Math.max(highest, Number(match[1]));
    }
    return `br_${highest + 1}`;
  }

  private branchNodes(branch: BranchState): ContextNode[] {
    const path = this.tree.getActivePath();
    return path.slice(path.findIndex((node) => node.nodeId === branch.forkNodeId) + 1);
  }

  private appendResult(
    parentId: string,
    toolResult: ToolResult,
    linkedBranchId: string,
    text = "",
  ): ContextNode {
    return this.tree.appendNode({
      parentId,
      irView: { role: "user", text, toolResults: [toolResult] },
      provider: this.provider,
      modelId: this.modelId,
      linkedBranchId,
    });
  }

  private async captureExit(
    branch: BranchState,
  ): Promise<{ exitSnapshot?: SnapshotEntry; diff: SnapshotDiffResult }> {
    const { entrySnapshotId } = branch;
    let exitSnapshot: SnapshotEntry | undefined;
    try {
      exitSnapshot = await this.snapshots.capture("branch_exit");
      const diff = await this.snapshots.diff(entrySnapshotId, exitSnapshot.snapshotId);
      return { exitSnapshot, diff: { ...diff, caveats: [...diff.caveats] } };
    } catch (error) {
      return {
        exitSnapshot,
        diff: {
          entrySnapshotId,
          exitSnapshotId: exitSnapshot?.snapshotId ?? entrySnapshotId,
          isGitRepo: exitSnapshot?.isGitRepo ?? false,
          changedFiles: exitSnapshot
            ? await this.listChangedNames(entrySnapshotId, exitSnapshot.snapshotId)
            : [],
          unknownChanges: true,
          unifiedDiff: "",
          caveats: [`Workspace changes could not be compared: ${describeFailure(error)}.`],
        },
      };
    }
  }

  private async listChangedNames(entryId: string, exitId: string): Promise<string[]> {
    try {
      const { changedFiles } = await this.snapshots.diff(entryId, exitId, { namesOnly: true });
      return changedFiles;
    } catch {
      return [];
    }
  }

  private async close(plan: ClosePlan): Promise<BranchCloseOutcome> {
    const branch = this.requireBranch();
    const nodes = this.branchNodes(branch);
    const { exitSnapshot, diff } = await this.captureExit(branch);
    const exitSnapshotId = exitSnapshot?.snapshotId ?? branch.entrySnapshotId;

    const rendered = await this.artifacts.writeArtifact({
      kind: "branch",
      view: "text",
      refPrefix: "br",
      content: renderNodesAsBranchText(nodes),
      rendererVersion: RENDERER_VERSION,
    });
    ensureArtifactRecorded(this.store, rendered);
    let diffRef = diff.diffArtifactRef;
    if (plan.savePatch && !diffRef && diff.unifiedDiff) {
      try {
        const patch = await this.artifacts.writeArtifact({
          kind: "patch",
          view: "text",
          refPrefix: "out",
          content: diff.unifiedDiff,
        });
        ensureArtifactRecorded(this.store, patch);
        diffRef = patch.ref;
      } catch (error) {
        diff.caveats.push(`The branch patch could not be saved: ${describeFailure(error)}.`);
      }
    }

    const notes = describeNotes(diff);
    const { text, summary } = plan.compose({
      branchRef: rendered.ref,
      diffRef,
      nodes,
      files:
        diff.unknownChanges && diff.changedFiles.length === 0 ? "unknown" : diff.changedFiles,
      disclosure: describeFiles(diff, diffRef, notes),
      notes,
    });
    const toolResult: ToolResult = {
      toolUseId: plan.answersToolUseId,
      content: text,
      isError: false,
      artifactRefs: diffRef ? [rendered.ref, diffRef] : [rendered.ref],
    };

    if (exitSnapshot) ensureSnapshotRecorded(this.store, exitSnapshot);
    const carried = plan.exit === "inline" ? "" : carryUserMessages(branch.branchId, nodes);
    const trunkNode = this.appendResult(plan.parentId, toolResult, branch.branchId, carried);
    this.store.append({
      kind: "branch_close",
      branchId: branch.branchId,
      laneId: branch.laneId,
      exit: plan.exit,
      exitSnapshotId,
      diffArtifactRef: diffRef,
      renderedRef: rendered.ref,
      rendererVersion: RENDERER_VERSION,
      summary,
      reason: plan.reason,
      trunkResultNodeId: trunkNode.nodeId,
    });
    this.tree.moveBothHeads(trunkNode.nodeId, `close ${branch.branchId}: ${plan.exit}`);
    this.branch = null;
    return {
      branchId: branch.branchId,
      exit: plan.exit,
      renderedRef: rendered.ref,
      diffArtifactRef: diffRef,
      filesChanged: [...diff.changedFiles],
      trunkResultNodeId: trunkNode.nodeId,
      toolResult,
    };
  }

  private restoreOpenBranch(): BranchState | null {
    let restored: BranchState | null = null;
    for (const record of recordsOfLane(this.store, this.tree.laneId)) {
      if (record.kind === "branch_open") {
        const { branchId, laneId, forkNodeId, forkToolUseId, goal } = record;
        restored = {
          branchId,
          laneId,
          forkNodeId,
          forkToolUseId,
          goal,
          entrySnapshotId: record.entrySnapshotId,
          inputTokensAtFork: record.inputTokensAtFork,
          lastRequestTokens: record.inputTokensAtFork,
          stepsUsed: 0,
          budget: { ...record.budget },
          paused: true,
        };
      } else if (record.kind === "branch_close" && restored?.branchId === record.branchId) {
        restored = null;
      } else if (record.kind === "usage_record" && restored) {
        restored.lastRequestTokens = requestTokens(record);
      }
    }
    if (restored) {
      restored.stepsUsed = this.branchNodes(restored).filter(
        (node) => node.role === "assistant",
      ).length;
    }
    return restored;
  }
}
