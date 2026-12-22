import { findUnansweredToolCallIds, nextNodeId, recordsOfLane } from "../core/session-store.js";
import type {
  CanonicalMessageView,
  ContextNode,
  NodeAppendRecord,
  SessionStore,
} from "../core/types.js";

export type HeadTarget = "trunk" | "active";

export interface AppendNodeInput {
  parentId: string | null;
  irView: CanonicalMessageView;
  rawProviderBlocks?: unknown[];
  provider: string;
  modelId: string;
  epoch?: number;
  linkedBranchId?: string;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function toContextNode(record: NodeAppendRecord): ContextNode {
  const { kind: _kind, schemaVersion: _version, seq: _seq, ts: _ts, ...node } = record;
  return deepFreeze(node);
}

export class ContextNodeTree {
  readonly laneId: string;
  private readonly store: SessionStore;
  private readonly nodes = new Map<string, ContextNode>();
  private readonly heads: Record<HeadTarget, string | null> = { trunk: null, active: null };

  constructor(store: SessionStore, laneId: string) {
    this.store = store;
    this.laneId = laneId;
  }

  static reconstructFromStore(store: SessionStore, laneId: string): ContextNodeTree {
    const tree = new ContextNodeTree(store, laneId);
    for (const record of recordsOfLane(store, laneId)) {
      if (record.kind === "node_append") {
        tree.nodes.set(record.nodeId, toContextNode(record));
      } else if (record.kind === "head_move") {
        tree.requireNode(record.nodeId);
        tree.heads[record.target] = record.nodeId;
      }
    }
    return tree;
  }

  get trunkHeadId(): string | null {
    return this.heads.trunk;
  }

  get activeHeadId(): string | null {
    return this.heads.active;
  }

  get size(): number {
    return this.nodes.size;
  }

  getNode(nodeId: string): ContextNode | undefined {
    return this.nodes.get(nodeId);
  }

  requireNode(nodeId: string): ContextNode {
    const node = this.nodes.get(nodeId);
    if (!node) throw new Error(`Unknown context node ${nodeId} in lane ${this.laneId}`);
    return node;
  }

  appendNode(input: AppendNodeInput): ContextNode {
    const parent = input.parentId === null ? undefined : this.requireNode(input.parentId);
    const epoch = input.epoch ?? parent?.epoch ?? 1;
    if (parent && parent.epoch !== epoch) {
      throw new Error("A node must share the epoch of its parent");
    }
    const { irView } = input;
    const artifactRefs = [
      ...new Set((irView.toolResults ?? []).flatMap((result) => result.artifactRefs ?? [])),
    ];
    const record = this.store.append({
      kind: "node_append",
      nodeId: nextNodeId(this.store),
      parentId: input.parentId,
      laneId: this.laneId,
      epoch,
      role: irView.role,
      irView,
      rawProviderBlocks: input.rawProviderBlocks ?? [],
      provider: input.provider,
      modelId: input.modelId,
      toolCallIds: [
        ...(irView.toolCalls ?? []).map((call) => call.id),
        ...(irView.toolResults ?? []).map((result) => result.toolUseId),
      ],
      linkedBranchId: input.linkedBranchId,
      artifactRefs: artifactRefs.length > 0 ? artifactRefs : undefined,
    });
    const node = toContextNode(record);
    this.nodes.set(node.nodeId, node);
    return node;
  }

  moveHead(target: HeadTarget, nodeId: string, reason: string): void {
    this.requireNode(nodeId);
    this.store.append({ kind: "head_move", laneId: this.laneId, target, nodeId, reason });
    this.heads[target] = nodeId;
  }

  moveBothHeads(nodeId: string, reason: string): void {
    this.moveHead("trunk", nodeId, reason);
    this.moveHead("active", nodeId, reason);
  }

  getPathTo(nodeId: string): ContextNode[] {
    const path: ContextNode[] = [];
    let current: string | null = nodeId;
    while (current !== null) {
      const node = this.requireNode(current);
      path.push(node);
      current = node.parentId;
    }
    return path.reverse();
  }

  getActivePath(): ContextNode[] {
    return this.heads.active === null ? [] : this.getPathTo(this.heads.active);
  }

  getTrunkPath(): ContextNode[] {
    return this.heads.trunk === null ? [] : this.getPathTo(this.heads.trunk);
  }

  getEpochNodes(epoch: number): ContextNode[] {
    return [...this.nodes.values()].filter((node) => node.epoch === epoch);
  }

  getUnansweredToolCallIds(): string[] {
    return findUnansweredToolCallIds(this.getActivePath());
  }
}
