import { visibleRecords } from "./session-store.js";
import type {
  ArtifactStore,
  BranchCloseRecord,
  BranchExit,
  BranchOpenRecord,
  NodeAppendRecord,
  RestoreResult,
  SessionStore,
  SnapshotRecord,
  SnapshotService,
} from "./types.js";

const BRANCH_CONFLICT_REASON = "it changed after that branch closed";
const FILES_CHANGED_PATTERN = /^filesChanged \(NOT reverted\): (.+)$/m;

export type BranchStatus = "open" | "closed";

export interface BranchInfo {
  branchId: string;
  laneId: string;
  goal: string;
  status: BranchStatus;
  exit?: BranchExit;
  reason?: string;
  entrySnapshotId: string;
  exitSnapshotId?: string;
  diffArtifactRef?: string;
  renderedRef?: string;
  changedFiles: string[];
  changedFilesSummary: string;
}

export interface BranchDiffInfo {
  branchId: string;
  laneId: string;
  goal: string;
  status: BranchStatus;
  exit?: BranchExit;
  entrySnapshotId: string;
  exitSnapshotId?: string;
  diffArtifactRef?: string;
  changedFiles: string[];
  unifiedDiff: string;
  source: "artifact" | "snapshot" | "none";
  unknownChanges: boolean;
  caveats: string[];
}

export interface BranchRestorePreview {
  branch: BranchInfo;
  files: string[];
  unknownChanges: boolean;
}

export interface RestoreBranchOptions {
  force?: boolean;
}

export interface RestoreBranchResult extends RestoreResult {
  branchId: string;
  goal: string;
  exit: BranchExit;
  entrySnapshotId: string;
  exitSnapshotId: string;
  force: boolean;
}

function summarizeFiles(files: readonly string[], status: BranchStatus, unknown: boolean): string {
  if (status === "open") return "open";
  if (files.length === 0) return unknown ? "unknown changes" : "no file changes";
  if (files.length <= 3) return files.join(", ");
  return `${files.slice(0, 3).join(", ")} (+${files.length - 3} more)`;
}

function parseFilesFromDisclosure(node: NodeAppendRecord | undefined): string[] | undefined {
  if (node === undefined) return undefined;
  const texts: string[] = [node.irView.text];
  for (const res of node.irView.toolResults ?? []) {
    texts.push(res.content);
  }
  for (const text of texts) {
    const match = FILES_CHANGED_PATTERN.exec(text);
    if (match === null) continue;
    const raw = match[1]!.trim();
    if (raw === "(none detected)") return [];
    return raw
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return undefined;
}

function collectNonGitChangedFiles(
  snapshotOrder: readonly string[],
  snapshotsById: ReadonlyMap<string, SnapshotRecord>,
  entrySnapshotId: string,
  exitSnapshotId: string,
): string[] {
  const startIdx = snapshotOrder.indexOf(entrySnapshotId);
  const endIdx = snapshotOrder.indexOf(exitSnapshotId);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) return [];
  const seen = new Set<string>();
  for (const snapshotId of snapshotOrder.slice(startIdx, endIdx)) {
    const snap = snapshotsById.get(snapshotId);
    for (const backup of snap?.nonGitBackups ?? []) {
      seen.add(backup.relPath);
    }
  }
  return [...seen];
}

export function parseChangedFilesFromDiff(unifiedDiff: string): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string | undefined): void => {
    if (!candidate || candidate === "/dev/null") return;
    const clean = candidate.replace(/^[ab]\//, "").trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      files.push(clean);
    }
  };
  for (const line of unifiedDiff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      if (match) add(match[2]);
    } else if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      const target = line.slice(4).split("\t", 1)[0];
      add(target);
    }
  }
  return files;
}

export function listBranches(store: SessionStore): BranchInfo[] {
  const records = visibleRecords(store);
  const opens: BranchOpenRecord[] = [];
  const closesByBranch = new Map<string, BranchCloseRecord>();
  const snapshotsById = new Map<string, SnapshotRecord>();
  const snapshotOrder: string[] = [];
  const nodesById = new Map<string, NodeAppendRecord>();

  for (const record of records) {
    if (record.kind === "branch_open") {
      opens.push(record);
    } else if (record.kind === "branch_close") {
      closesByBranch.set(record.branchId, record);
    } else if (record.kind === "snapshot_record") {
      if (!snapshotsById.has(record.snapshotId)) {
        snapshotOrder.push(record.snapshotId);
      }
      snapshotsById.set(record.snapshotId, record);
    } else if (record.kind === "node_append") {
      nodesById.set(record.nodeId, record);
    }
  }

  return opens.map((open): BranchInfo => {
    const close = closesByBranch.get(open.branchId);
    if (close === undefined) {
      return {
        branchId: open.branchId,
        laneId: open.laneId,
        goal: open.goal,
        status: "open",
        entrySnapshotId: open.entrySnapshotId,
        changedFiles: [],
        changedFilesSummary: summarizeFiles([], "open", false),
      };
    }

    const exitSnap = snapshotsById.get(close.exitSnapshotId);
    const entrySnap = snapshotsById.get(open.entrySnapshotId);
    const changedFiles =
      exitSnap?.changedFiles !== undefined
        ? [...exitSnap.changedFiles]
        : (parseFilesFromDisclosure(nodesById.get(close.trunkResultNodeId)) ??
          collectNonGitChangedFiles(
            snapshotOrder,
            snapshotsById,
            open.entrySnapshotId,
            close.exitSnapshotId,
          ));
    const unknown = Boolean(entrySnap?.unknownChanges || exitSnap?.unknownChanges);

    return {
      branchId: open.branchId,
      laneId: open.laneId,
      goal: open.goal,
      status: "closed",
      exit: close.exit,
      ...(close.reason !== undefined ? { reason: close.reason } : {}),
      entrySnapshotId: open.entrySnapshotId,
      exitSnapshotId: close.exitSnapshotId,
      ...(close.diffArtifactRef !== undefined ? { diffArtifactRef: close.diffArtifactRef } : {}),
      renderedRef: close.renderedRef,
      changedFiles,
      changedFilesSummary: summarizeFiles(changedFiles, "closed", unknown),
    };
  });
}

function findBranch(store: SessionStore, branchId: string): BranchInfo {
  const branch = listBranches(store).find((item) => item.branchId === branchId);
  if (branch === undefined) {
    throw new Error(`Unknown branch "${branchId}".`);
  }
  return branch;
}

function requireClosedBranch(store: SessionStore, branchId: string): BranchInfo & {
  exit: BranchExit;
  exitSnapshotId: string;
} {
  const branch = findBranch(store, branchId);
  if (branch.status !== "closed" || branch.exit === undefined || branch.exitSnapshotId === undefined) {
    throw new Error(
      `Branch "${branchId}" is still open. Close it with /fold or /discard before restoring.`,
    );
  }
  return { ...branch, exit: branch.exit, exitSnapshotId: branch.exitSnapshotId };
}

function assertSnapshotObjectsAvailable(
  store: SessionStore,
  snapshotService: SnapshotService,
  entrySnapshotId: string,
  exitSnapshotId: string,
): void {
  if (!snapshotService.verifySnapshotObjects) return;
  const snapshots = store
    .getRecords()
    .filter((record) => record.kind === "snapshot_record");
  for (const snapshotId of [exitSnapshotId, entrySnapshotId]) {
    const check = snapshotService.verifySnapshotObjects(snapshotId);
    if (!check.ok) {
      const snap = snapshots.find((record) => record.snapshotId === snapshotId);
      const isGit = snap?.isGitRepo ?? false;
      const hint = isGit ? " They may have been pruned by git gc." : "";
      const noun = isGit ? "git snapshot object(s)" : "backup file(s)";
      throw new Error(
        `Cannot restore because ${noun} for "${snapshotId}" are missing (${check.missing.join(", ")}).${hint}`,
      );
    }
  }
}

export async function inspectBranchDiff(
  store: SessionStore,
  snapshotService: SnapshotService,
  artifactStore: ArtifactStore,
  branchId: string,
): Promise<BranchDiffInfo> {
  const branch = findBranch(store, branchId);
  if (branch.status === "open" || branch.exitSnapshotId === undefined) {
    return {
      branchId: branch.branchId,
      laneId: branch.laneId,
      goal: branch.goal,
      status: branch.status,
      entrySnapshotId: branch.entrySnapshotId,
      changedFiles: [],
      unifiedDiff: "",
      source: "none",
      unknownChanges: false,
      caveats: ["Branch is still open; no exit snapshot has been recorded yet."],
    };
  }

  if (branch.diffArtifactRef !== undefined && artifactStore.get(branch.diffArtifactRef) !== undefined) {
    try {
      const unifiedDiff = await artifactStore.readViewText(branch.diffArtifactRef);
      let changedFiles = parseChangedFilesFromDiff(unifiedDiff);
      let unknownChanges = false;
      let caveats: string[] = [];
      try {
        const meta = await snapshotService.diff(branch.entrySnapshotId, branch.exitSnapshotId, {
          namesOnly: true,
        });
        changedFiles = meta.changedFiles;
        unknownChanges = meta.unknownChanges;
        caveats = meta.caveats;
      } catch {
        if (changedFiles.length === 0) changedFiles = branch.changedFiles;
        caveats = ["Loaded from saved patch artifact; live snapshot objects are unavailable."];
      }
      return {
        branchId: branch.branchId,
        laneId: branch.laneId,
        goal: branch.goal,
        status: branch.status,
        exit: branch.exit,
        entrySnapshotId: branch.entrySnapshotId,
        exitSnapshotId: branch.exitSnapshotId,
        diffArtifactRef: branch.diffArtifactRef,
        changedFiles,
        unifiedDiff,
        source: "artifact",
        unknownChanges,
        caveats,
      };
    } catch {
      // Fall back to computing diff directly from snapshots.
    }
  }

  const diff = await snapshotService.diff(branch.entrySnapshotId, branch.exitSnapshotId);
  return {
    branchId: branch.branchId,
    laneId: branch.laneId,
    goal: branch.goal,
    status: branch.status,
    exit: branch.exit,
    entrySnapshotId: branch.entrySnapshotId,
    exitSnapshotId: branch.exitSnapshotId,
    ...(branch.diffArtifactRef !== undefined ? { diffArtifactRef: branch.diffArtifactRef } : {}),
    changedFiles: diff.changedFiles,
    unifiedDiff: diff.unifiedDiff,
    source: "snapshot",
    unknownChanges: diff.unknownChanges,
    caveats: diff.caveats,
  };
}

export async function previewBranchRestore(
  store: SessionStore,
  snapshotService: SnapshotService,
  branchId: string,
): Promise<BranchRestorePreview> {
  const branch = requireClosedBranch(store, branchId);
  assertSnapshotObjectsAvailable(store, snapshotService, branch.entrySnapshotId, branch.exitSnapshotId);
  const diff = await snapshotService.diff(branch.entrySnapshotId, branch.exitSnapshotId, {
    namesOnly: true,
  });
  return {
    branch,
    files: diff.changedFiles,
    unknownChanges: diff.unknownChanges,
  };
}

export async function restoreBranch(
  store: SessionStore,
  snapshotService: SnapshotService,
  branchId: string,
  options: RestoreBranchOptions = {},
): Promise<RestoreBranchResult> {
  const branch = requireClosedBranch(store, branchId);
  if (!snapshotService.restore) {
    throw new Error("Workspace restore is not supported by this snapshot service.");
  }
  assertSnapshotObjectsAvailable(store, snapshotService, branch.entrySnapshotId, branch.exitSnapshotId);
  const force = options.force ?? false;
  const restored = await snapshotService.restore(branch.exitSnapshotId, branch.entrySnapshotId, {
    force,
    conflictReason: BRANCH_CONFLICT_REASON,
  });
  return {
    branchId: branch.branchId,
    goal: branch.goal,
    exit: branch.exit,
    entrySnapshotId: branch.entrySnapshotId,
    exitSnapshotId: branch.exitSnapshotId,
    force,
    ...restored,
  };
}
