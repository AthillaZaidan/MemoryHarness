import { ContextNodeTree } from "../../api-lane/node-tree.js";
import { visibleRecords } from "../../core/session-store.js";
import type { BranchExit, ContextNode, SessionRecord, SessionStore } from "../../core/types.js";
import { isRich, layoutWidth, style, type StyleName, type TermCaps } from "./caps.js";
import { ellipsisFor } from "./cards.js";
import { sanitizeLine, truncateWidth } from "./width.js";

export type TreeNodeKind = "lane" | "epoch" | "prompt" | "branch" | "artifact" | "note";

export interface TreeNode {
  kind: TreeNodeKind;
  label: string;
  tag?: string;
  isActive?: boolean;
  refs?: readonly string[];
  children?: readonly TreeNode[];
}

type RecordOf<K extends SessionRecord["kind"]> = Extract<SessionRecord, { kind: K }>;

const CLI_LANE_ID = /^(?:claude|agy)-cli/;
const EXIT_TAGS: Readonly<Record<BranchExit, string>> = {
  fold: "fold",
  auto_folded: "auto-fold",
  discard: "discard",
  inline: "inline",
};

const KIND_STYLES: Readonly<Record<TreeNodeKind, StyleName | undefined>> = {
  lane: "bold",
  epoch: "accent",
  prompt: undefined,
  branch: undefined,
  artifact: "accent",
  note: "muted",
};

const TAG_STYLES: Readonly<Record<string, StyleName>> = {
  discard: "warning",
  open: "accent",
};

function recordsOf<K extends SessionRecord["kind"]>(
  records: readonly SessionRecord[],
  kind: K,
): RecordOf<K>[] {
  return records.filter((record): record is RecordOf<K> => record.kind === kind);
}

function buildBranch(
  open: RecordOf<"branch_open">,
  closes: readonly RecordOf<"branch_close">[],
): TreeNode {
  const close = closes.find(({ branchId }) => branchId === open.branchId);
  const refs = close ? [close.renderedRef, close.diffArtifactRef] : [];
  return {
    kind: "branch",
    label: `${open.branchId} ${open.goal}`,
    tag: close ? EXIT_TAGS[close.exit] : "open",
    refs: [...new Set(refs.filter((ref): ref is string => Boolean(ref)))],
    children:
      close?.exit === "discard" && close.reason
        ? [{ kind: "note", label: `reason: ${close.reason}` }]
        : [],
  };
}

function buildTrunk(nodes: readonly ContextNode[], records: readonly SessionRecord[]): TreeNode[] {
  const opens = recordsOf(records, "branch_open");
  const closes = recordsOf(records, "branch_close");
  const summaryRoots = new Set(
    recordsOf(records, "epoch_compact").map(({ newRootNodeId }) => newRootNodeId),
  );
  const top: TreeNode[] = [];
  let children = top;
  for (const node of nodes) {
    const isPrompt = node.role === "user" && node.irView.text.trim() !== "";
    if (summaryRoots.has(node.nodeId)) {
      top.push({ kind: "note", label: "continues from the previous epoch's summary" });
    } else if (isPrompt) {
      children = [];
      top.push({ kind: "prompt", label: node.irView.text, children });
    }
    for (const open of opens) {
      if (open.forkNodeId === node.nodeId) children.push(buildBranch(open, closes));
    }
    const spilled = (node.artifactRefs ?? []).filter((ref) => ref.startsWith("out_"));
    for (const ref of spilled) children.push({ kind: "artifact", label: ref });
  }
  return top;
}

function buildApiLane(store: SessionStore, laneId: string): TreeNode[] {
  const records = visibleRecords(store);
  const tree = ContextNodeTree.reconstructFromStore(store, laneId);
  const compactions = recordsOf(records, "epoch_compact").filter(
    (record) => record.laneId === laneId,
  );
  const trunk = buildTrunk(tree.getTrunkPath(), records);
  if (compactions.length === 0) return trunk;
  const closed = compactions.map(
    ({ newEpoch, previousHeadNodeId, epochArtifactRef }): TreeNode => ({
      kind: "epoch",
      label: `epoch ${newEpoch - 1}`,
      tag: "compacted",
      refs: [epochArtifactRef],
      children: buildTrunk(tree.getPathTo(previousHeadNodeId), records),
    }),
  );
  const current = compactions.at(-1)!.newEpoch;
  return [...closed, { kind: "epoch", label: `epoch ${current}`, children: trunk }];
}

function buildCliLane(records: readonly SessionRecord[], laneId: string): TreeNode[] {
  const top: TreeNode[] = [];
  let children: TreeNode[] = [];
  for (const event of recordsOf(records, "turn_event")) {
    if (event.laneId !== laneId) continue;
    if (event.type === "user") {
      children = [];
      top.push({ kind: "prompt", label: event.text ?? "", children });
    }
    for (const ref of event.artifactRefs ?? []) children.push({ kind: "artifact", label: ref });
  }
  return top;
}

export function buildSessionTree(store: SessionStore, activeLaneId?: string): TreeNode[] {
  const records = visibleRecords(store);
  return recordsOf(records, "lane_create").map(({ laneId, laneKind, modelId }) => {
    const children =
      laneKind === "api" ? buildApiLane(store, laneId) : buildCliLane(records, laneId);
    return {
      kind: "lane",
      label: `${laneId} (${CLI_LANE_ID.test(laneId) ? "cli" : laneKind}, ${modelId})`,
      isActive: laneId === activeLaneId,
      children: children.length > 0 ? children : [{ kind: "note", label: "no messages yet" }],
    };
  });
}

const RICH_MARKS: Readonly<Record<TreeNodeKind, readonly [string, StyleName]>> = {
  lane: ["◉", "muted"],
  epoch: ["◇", "accent"],
  prompt: ["❯", "ember"],
  branch: ["╮", "bough"],
  artifact: ["▪", "accent"],
  note: ["·", "muted"],
};

function renderMark(caps: TermCaps, { kind, isActive }: TreeNode): string {
  if (!isRich(caps)) return isActive ? `${style(caps, "accent", "*")} ` : "";
  const [glyph, color] = RICH_MARKS[kind];
  return `${style(caps, isActive ? "ember" : color, glyph)} `;
}

function renderNode(caps: TermCaps, node: TreeNode, prefix: string, childPrefix: string): string[] {
  const { kind, tag, refs = [], children = [] } = node;
  const labelStyle = KIND_STYLES[kind];
  const label = sanitizeLine(node.label);
  const marker = renderMark(caps, node);
  const arrow = caps.unicode ? "→" : "->";
  const suffix = refs.length > 0 ? ` ${arrow} ${refs.map(sanitizeLine).join(", ")}` : "";
  const width = layoutWidth(caps);
  const head = `${style(caps, isRich(caps) ? "ember" : "muted", prefix)}${marker}${tag ? `${style(caps, TAG_STYLES[tag] ?? "success", `[${tag}]`)} ` : ""}`;
  const room = Math.max(8, width - prefix.length - (isRich(caps) ? 2 : 0) - (tag ? tag.length + 3 : 0) - suffix.length);
  const text = truncateWidth(label, room, ellipsisFor(caps));
  const line = `${head}${labelStyle ? style(caps, labelStyle, text) : text}${style(caps, "accent", suffix)}`;
  const [tee, elbow, pipe] = caps.unicode ? ["├─ ", "└─ ", "│  "] : ["|- ", "`- ", "|  "];
  const nested = children.flatMap((child, index) => {
    const isLast = index === children.length - 1;
    return renderNode(
      caps,
      child,
      `${childPrefix}${isLast ? elbow : tee}`,
      `${childPrefix}${isLast ? "   " : pipe}`,
    );
  });
  return [truncateWidth(line, width, ellipsisFor(caps)), ...nested];
}

export function renderTree(nodes: readonly TreeNode[], { caps }: { caps: TermCaps }): string {
  return nodes.flatMap((node) => renderNode(caps, node, "", "")).join("\n");
}
