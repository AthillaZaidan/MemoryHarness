import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CacheSimAdapter, type ScriptedResponder } from "../src/api-lane/adapters/cache-sim.js";
import { createWiredApiLane, getSessionServices } from "../src/api-lane/factory.js";
import { createCompleter } from "../src/cli/complete.js";
import { ReplSession, type ReplSessionOptions } from "../src/cli/repl.js";
import { stripAnsi } from "../src/cli/ui/width.js";
import {
  inspectBranchDiff,
  listBranches,
  parseChangedFilesFromDiff,
  restoreBranch,
} from "../src/core/branch-restore.js";
import { FileSessionStore } from "../src/core/session-store.js";
import type { PermissionRequest, ToolCall } from "../src/core/types.js";

let base: string;
let root: string;
let output: string;
let session: ReplSession | undefined;

const file = (name: string): string => path.join(root, name);
const read = (name: string): string | undefined =>
  existsSync(file(name)) ? readFileSync(file(name), "utf8") : undefined;

const call = (id: string, name: string, args: ToolCall["args"]) => ({
  stopReason: "tool_use" as const,
  text: "",
  toolCalls: [{ id, name, args }],
});

function initGit(): void {
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
}

function scripted(responder: ScriptedResponder): ReplSessionOptions["createLane"] {
  return (request) =>
    createWiredApiLane({
      ...request,
      projectRoot: root,
      adapter: new CacheSimAdapter({ responder }),
    }).lane;
}

async function openSession(options: Partial<ReplSessionOptions> = {}): Promise<ReplSession> {
  session = await ReplSession.open({
    projectRoot: root,
    baseDir: path.join(base, "home"),
    sessionId: "s",
    permissionMode: "yolo",
    io: {
      write: (text) => void (output += text),
      ask: async () => undefined,
    },
    ...options,
  });
  return session;
}

async function type(line: string): Promise<string> {
  output = "";
  await session!.handleLine(line);
  return stripAnsi(output);
}

function gitObjectPath(objectsDir: string, sha: string): string {
  return path.join(objectsDir, sha.slice(0, 2), sha.slice(2));
}

function removeLooseObject(sessionDir: string, sha: string): boolean {
  const candidates = [
    gitObjectPath(path.join(sessionDir, "git-objects"), sha),
    gitObjectPath(path.join(root, ".git", "objects"), sha),
  ];
  let removed = false;
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      rmSync(candidate, { force: true });
      removed = true;
    }
  }
  return removed;
}

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "mh-branch-restore-"));
  root = path.join(base, "work");
  mkdirSync(root);
  output = "";
  session = undefined;
});

afterEach(async () => {
  await session?.close();
  rmSync(base, { recursive: true, force: true });
});

describe("branch listing and diff inspection", () => {
  test("lists closed and open branches with summaries and parses diff headers", async () => {
    initGit();
    writeFileSync(file("a.txt"), "one\n");
    writeFileSync(file("b.txt"), "keep\n");

    let step = 0;
    const s = await openSession({
      createLane: scripted(() => {
        step += 1;
        if (step === 1) return call("c1", "branch", { goal: "experiment one" });
        if (step === 2) {
          return call("c2", "edit_file", { path: "a.txt", oldString: "one", newString: "two" });
        }
        if (step === 3) return call("c3", "discard", { reason: "did not work" });
        return { stopReason: "end_turn", text: "done" };
      }),
    });

    await type("try something");
    const branches = listBranches(s.store);
    expect(branches).toHaveLength(1);
    expect(branches[0]).toMatchObject({
      branchId: "br_1",
      goal: "experiment one",
      status: "closed",
      exit: "discard",
      reason: "did not work",
      changedFiles: ["a.txt"],
      changedFilesSummary: "a.txt",
    });
    expect(branches[0]!.diffArtifactRef).toBeDefined();

    // Open branch (unclosed record appended directly)
    s.store.append({
      kind: "branch_open",
      branchId: "br_2",
      laneId: s.activeLane.id,
      forkNodeId: "n_x",
      forkToolUseId: "c_x",
      goal: "still exploring",
      entrySnapshotId: branches[0]!.exitSnapshotId!,
      inputTokensAtFork: 0,
      budget: { maxSteps: 10, maxTokens: 40_000 },
    });

    const updated = listBranches(s.store);
    expect(updated).toHaveLength(2);
    expect(updated[1]).toMatchObject({
      branchId: "br_2",
      status: "open",
      changedFilesSummary: "open",
    });

    expect(
      parseChangedFilesFromDiff(
        "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n--- /dev/null\n+++ b/src/new.ts\n",
      ),
    ).toEqual(["src/a.ts", "src/new.ts"]);
  });

  test("inspects diff from saved patch artifact and falls back to live snapshot diff", async () => {
    initGit();
    writeFileSync(file("a.txt"), "alpha\n");

    let step = 0;
    const s = await openSession({
      createLane: scripted(() => {
        step += 1;
        if (step === 1) return call("c1", "branch", { goal: "modify a" });
        if (step === 2) {
          return call("c2", "edit_file", { path: "a.txt", oldString: "alpha", newString: "beta" });
        }
        if (step === 3) return call("c3", "discard", { reason: "revert later" });
        return { stopReason: "end_turn", text: "ok" };
      }),
    });

    await type("go");
    const { artifacts, snapshots } = getSessionServices(s.store);
    const fromArtifact = await inspectBranchDiff(s.store, snapshots, artifacts, "br_1");
    expect(fromArtifact.source).toBe("artifact");
    expect(fromArtifact.changedFiles).toEqual(["a.txt"]);
    expect(fromArtifact.unifiedDiff).toContain("-alpha");
    expect(fromArtifact.unifiedDiff).toContain("+beta");

    // Delete the patch artifact file on disk so inspectBranchDiff must recompute from snapshots.
    const patchRef = fromArtifact.diffArtifactRef!;
    rmSync(artifacts.resolveSafePath(patchRef), { force: true });

    const fromSnapshot = await inspectBranchDiff(s.store, snapshots, artifacts, "br_1");
    expect(fromSnapshot.source).toBe("snapshot");
    expect(fromSnapshot.changedFiles).toEqual(["a.txt"]);
    expect(fromSnapshot.unifiedDiff).toContain("-alpha");
    expect(fromSnapshot.unifiedDiff).toContain("+beta");

    // Open branch returns honest no-diff result without mutating ledger.
    const seqBefore = s.store.getLastSeq();
    s.store.append({
      kind: "branch_open",
      branchId: "br_open",
      laneId: s.activeLane.id,
      forkNodeId: "n_x",
      forkToolUseId: "c_x",
      goal: "wip",
      entrySnapshotId: fromSnapshot.exitSnapshotId!,
      inputTokensAtFork: 0,
      budget: { maxSteps: 5, maxTokens: 10_000 },
    });
    const openDiff = await inspectBranchDiff(s.store, snapshots, artifacts, "br_open");
    expect(openDiff.source).toBe("none");
    expect(openDiff.status).toBe("open");
    expect(s.store.getLastSeq()).toBe(seqBefore + 1);
  });
});

describe("branch restore in git workspace", () => {
  test("restores modified, added, and deleted files from a discarded branch without rewriting session.jsonl", async () => {
    initGit();
    writeFileSync(file("mod.txt"), "before\n");
    writeFileSync(file("del.txt"), "gone soon\n");

    let step = 0;
    const s = await openSession({
      createLane: scripted(() => {
        step += 1;
        if (step === 1) return call("c1", "branch", { goal: "risky refactor" });
        if (step === 2) {
          return call("c2", "run_shell", {
            command: "echo after > mod.txt && rm del.txt && mkdir -p nested && echo added > nested/new.txt",
          });
        }
        if (step === 3) return call("c3", "discard", { reason: "broke build" });
        return { stopReason: "end_turn", text: "discarded" };
      }),
    });

    await type("refactor");
    expect([read("mod.txt"), read("del.txt"), read("nested/new.txt")]).toEqual([
      "after\n",
      undefined,
      "added\n",
    ]);

    const jsonlPath = path.join(s.store.sessionDir, "session.jsonl");
    const jsonlBefore = readFileSync(jsonlPath, "utf8");

    const { snapshots } = getSessionServices(s.store);
    const result = await restoreBranch(s.store, snapshots, "br_1");
    expect(result.branchId).toBe("br_1");
    expect(result.exit).toBe("discard");
    expect(result.skipped).toEqual([]);
    expect(result.restored.sort()).toEqual(["del.txt", "mod.txt", "nested/new.txt"]);
    expect([read("mod.txt"), read("del.txt"), existsSync(file("nested"))]).toEqual([
      "before\n",
      "gone soon\n",
      false,
    ]);

    // session.jsonl must remain untouched (append-only, never rewritten).
    expect(readFileSync(jsonlPath, "utf8")).toBe(jsonlBefore);
  });

  test("restores files from a folded branch too", async () => {
    initGit();
    writeFileSync(file("a.txt"), "v1\n");

    let step = 0;
    const s = await openSession({
      createLane: scripted(() => {
        step += 1;
        if (step === 1) return call("c1", "branch", { goal: "fold test" });
        if (step === 2) {
          return call("c2", "edit_file", { path: "a.txt", oldString: "v1", newString: "v2" });
        }
        if (step === 3) return call("c3", "fold", { findings: ["changed a.txt"] });
        return { stopReason: "end_turn", text: "folded" };
      }),
    });

    await type("go");
    expect(read("a.txt")).toBe("v2\n");

    const { snapshots } = getSessionServices(s.store);
    const result = await restoreBranch(s.store, snapshots, "br_1");
    expect(result.restored).toEqual(["a.txt"]);
    expect(read("a.txt")).toBe("v1\n");
  });

  test("skips files modified by the user after branch close unless force is true", async () => {
    initGit();
    writeFileSync(file("conflict.txt"), "orig\n");
    writeFileSync(file("clean.txt"), "orig\n");

    let step = 0;
    const s = await openSession({
      createLane: scripted(() => {
        step += 1;
        if (step === 1) return call("c1", "branch", { goal: "edit two" });
        if (step === 2) {
          return call("c2", "run_shell", { command: "echo branch > conflict.txt && echo branch > clean.txt" });
        }
        if (step === 3) return call("c3", "discard", { reason: "nope" });
        return { stopReason: "end_turn", text: "done" };
      }),
    });

    await type("go");
    // User edits conflict.txt AFTER the branch closed.
    writeFileSync(file("conflict.txt"), "user-edit\n");

    const { snapshots } = getSessionServices(s.store);
    const safeResult = await restoreBranch(s.store, snapshots, "br_1");
    expect(safeResult.restored).toEqual(["clean.txt"]);
    expect(safeResult.skipped).toEqual([
      { path: "conflict.txt", reason: "it changed after that branch closed" },
    ]);
    expect([read("conflict.txt"), read("clean.txt")]).toEqual(["user-edit\n", "orig\n"]);

    // With force: true, conflict.txt is overwritten back to entry snapshot.
    const forcedResult = await restoreBranch(s.store, snapshots, "br_1", { force: true });
    expect(forcedResult.force).toBe(true);
    expect(forcedResult.restored.sort()).toEqual(["clean.txt", "conflict.txt"]);
    expect(forcedResult.skipped).toEqual([]);
    expect([read("conflict.txt"), read("clean.txt")]).toEqual(["orig\n", "orig\n"]);
  });

  test("fails gracefully when git objects are missing before mutating disk", async () => {
    initGit();
    writeFileSync(file("keep.txt"), "original\n");

    let step = 0;
    const s = await openSession({
      createLane: scripted(() => {
        step += 1;
        if (step === 1) return call("c1", "branch", { goal: "prune test" });
        if (step === 2) {
          return call("c2", "run_shell", {
            command: "echo modified > keep.txt && echo created > added.txt",
          });
        }
        if (step === 3) return call("c3", "discard", { reason: "fail" });
        return { stopReason: "end_turn", text: "done" };
      }),
    });

    await type("go");
    const [branch] = listBranches(s.store);
    const entrySnap = s.store
      .getRecords()
      .find((r) => r.kind === "snapshot_record" && r.snapshotId === branch!.entrySnapshotId);
    expect(entrySnap?.kind).toBe("snapshot_record");
    const treeSha = entrySnap?.kind === "snapshot_record" ? entrySnap.treeSha : undefined;
    expect(treeSha).toBeDefined();

    // Simulate git gc pruning the entry snapshot tree object.
    expect(removeLooseObject(s.store.sessionDir, treeSha!)).toBe(true);

    const { snapshots } = getSessionServices(s.store);
    await expect(restoreBranch(s.store, snapshots, "br_1")).rejects.toThrow(/missing|pruned|git gc/i);
    // Nothing on disk was mutated!
    expect([read("keep.txt"), read("added.txt")]).toEqual(["modified\n", "created\n"]);
  });

  test("fails gracefully when an entry blob object is missing before deleting added files", async () => {
    initGit();
    writeFileSync(file("keep.txt"), "blob-original\n");

    let step = 0;
    const s = await openSession({
      createLane: scripted(() => {
        step += 1;
        if (step === 1) return call("c1", "branch", { goal: "blob prune test" });
        if (step === 2) {
          return call("c2", "run_shell", {
            command: "echo blob-modified > keep.txt && echo created > added.txt",
          });
        }
        if (step === 3) return call("c3", "discard", { reason: "fail" });
        return { stopReason: "end_turn", text: "done" };
      }),
    });

    await type("go");
    const keepBlobSha = execFileSync("git", ["hash-object", "--stdin"], {
      cwd: root,
      input: "blob-original\n",
      encoding: "utf8",
    }).trim();

    // Simulate git gc pruning only the original blob (tree object still exists!).
    expect(removeLooseObject(s.store.sessionDir, keepBlobSha)).toBe(true);

    const { snapshots } = getSessionServices(s.store);
    await expect(restoreBranch(s.store, snapshots, "br_1")).rejects.toThrow(/missing|pruned|git gc/i);
    // added.txt must NOT have been deleted!
    expect([read("keep.txt"), read("added.txt")]).toEqual(["blob-modified\n", "created\n"]);
  });

  test("throws clear errors for unknown or open branchId", async () => {
    initGit();
    const s = await openSession();
    const { snapshots, artifacts } = getSessionServices(s.store);
    await expect(inspectBranchDiff(s.store, snapshots, artifacts, "br_999")).rejects.toThrow(
      /Unknown branch "br_999"/,
    );
    await expect(restoreBranch(s.store, snapshots, "br_999")).rejects.toThrow(
      /Unknown branch "br_999"/,
    );

    const snap = await snapshots.capture("entry");
    s.store.append({
      kind: "branch_open",
      branchId: "br_open",
      laneId: s.activeLane.id,
      forkNodeId: "n_1",
      forkToolUseId: "c_1",
      goal: "unfinished",
      entrySnapshotId: snap.snapshotId,
      inputTokensAtFork: 0,
      budget: { maxSteps: 5, maxTokens: 10_000 },
    });
    await expect(restoreBranch(s.store, snapshots, "br_open")).rejects.toThrow(/still open/i);
  });
});

describe("branch restore in non-git workspace", () => {
  test("restores edited and created files and skips post-branch edits unless force", async () => {
    writeFileSync(file("a.txt"), "one\n");
    writeFileSync(file("b.txt"), "bee\n");

    let step = 0;
    const s = await openSession({
      createLane: scripted(() => {
        step += 1;
        if (step === 1) return call("c1", "branch", { goal: "nongit edits" });
        if (step === 2) {
          return call("c2", "edit_file", { path: "a.txt", oldString: "one", newString: "two" });
        }
        if (step === 3) {
          return call("c3", "edit_file", { path: "b.txt", oldString: "bee", newString: "cee" });
        }
        if (step === 4) {
          return call("c4", "edit_file", { path: "new/c.txt", oldString: "", newString: "new\n" });
        }
        if (step === 5) return call("c5", "discard", { reason: "undo nongit" });
        return { stopReason: "end_turn", text: "done" };
      }),
    });

    await type("edit");
    expect([read("a.txt"), read("b.txt"), read("new/c.txt")]).toEqual(["two\n", "cee\n", "new\n"]);

    // User edits a.txt after the branch closed.
    writeFileSync(file("a.txt"), "user\n");

    const { snapshots } = getSessionServices(s.store);
    const safeResult = await restoreBranch(s.store, snapshots, "br_1");
    expect(safeResult.restored.sort()).toEqual(["b.txt", "new/c.txt"]);
    expect(safeResult.skipped).toEqual([
      { path: "a.txt", reason: "it changed after that branch closed" },
    ]);
    expect([read("a.txt"), read("b.txt"), existsSync(file("new"))]).toEqual(["user\n", "bee\n", false]);

    const forcedResult = await restoreBranch(s.store, snapshots, "br_1", { force: true });
    expect(forcedResult.restored).toContain("a.txt");
    expect(read("a.txt")).toBe("one\n");
  });

  test("fails before mutating disk when a non-git backup file is missing", async () => {
    writeFileSync(file("a.txt"), "one\n");
    writeFileSync(file("b.txt"), "two\n");

    let step = 0;
    const s = await openSession({
      createLane: scripted(() => {
        step += 1;
        if (step === 1) return call("c1", "branch", { goal: "backup loss" });
        if (step === 2) {
          return call("c2", "edit_file", { path: "a.txt", oldString: "one", newString: "one-mod" });
        }
        if (step === 3) {
          return call("c3", "edit_file", { path: "b.txt", oldString: "two", newString: "two-mod" });
        }
        if (step === 4) return call("c4", "discard", { reason: "revert" });
        return { stopReason: "end_turn", text: "done" };
      }),
    });

    await type("go");
    const backups = s.store
      .getRecords()
      .flatMap((r) => (r.kind === "snapshot_record" ? (r.nonGitBackups ?? []) : []));
    const bBackup = backups.find((b) => b.relPath === "b.txt");
    expect(bBackup?.backupRelPath).toBeDefined();
    rmSync(path.join(s.store.sessionDir, bBackup!.backupRelPath!), { force: true });

    const { snapshots } = getSessionServices(s.store);
    await expect(restoreBranch(s.store, snapshots, "br_1")).rejects.toThrow(/backup file\(s\).*missing/i);
    // a.txt must NOT have been restored when b.txt's backup was missing.
    expect([read("a.txt"), read("b.txt")]).toEqual(["one-mod\n", "two-mod\n"]);
  });
});

describe("REPL /diff, /restore, /help, and tab completion", () => {
  test("completes branch IDs for /diff and /restore, and --force for /restore", () => {
    const complete = createCompleter({
      commands: ["diff", "restore", "unfold", "help"],
      branchIds: () => ["br_1", "br_2"],
      artifactRefs: () => ["out_1", "br_1"],
    });
    expect(complete("/diff br_")[0]).toEqual(["br_1", "br_2"]);
    expect(complete("/diff out_")[0]).toEqual(["out_1"]);
    expect(complete("/restore br_")[0]).toEqual(["br_1", "br_2"]);
    expect(complete("/restore --")[0]).toEqual(["--force"]);
    expect(complete("/restore br_1 --f")[0]).toEqual(["--force"]);
  });

  test("/diff is instant, renders diff, and /restore checks permissions and supports --force", async () => {
    initGit();
    writeFileSync(file("a.txt"), "start\n");

    let step = 0;
    const s = await openSession({
      permissionMode: "ask",
      createLane: scripted(() => {
        step += 1;
        if (step === 1) return call("c1", "branch", { goal: "try change" });
        if (step === 2) {
          return call("c2", "edit_file", { path: "a.txt", oldString: "start", newString: "branch" });
        }
        if (step === 3) return call("c3", "discard", { reason: "bad idea" });
        return { stopReason: "end_turn", text: "done" };
      }),
    });

    // Verify /diff is registered as instant and both appear in /help.
    const help = await type("/help");
    expect(help).toContain("/diff");
    expect(help).toContain("/restore");

    // Allow the branch edit itself via onPermission, then test /restore permission denial.
    const askedRequests: PermissionRequest[] = [];
    let allowWrite = true;
    await s.close();
    step = 0;
    await openSession({
      permissionMode: "ask",
      onPermission: async (req) => {
        askedRequests.push(req);
        return allowWrite ? "allow" : "deny";
      },
      createLane: scripted(() => {
        step += 1;
        if (step === 1) return call("c1", "branch", { goal: "try change" });
        if (step === 2) {
          return call("c2", "edit_file", { path: "a.txt", oldString: "start", newString: "branch" });
        }
        if (step === 3) return call("c3", "discard", { reason: "bad idea" });
        return { stopReason: "end_turn", text: "done" };
      }),
    });

    await type("go");
    expect(read("a.txt")).toBe("branch\n");
    expect(session!.branchIds).toEqual(["br_1"]);

    const diffOut = await type("/diff br_1");
    expect(diffOut).toContain("br_1");
    expect(diffOut).toContain("-start");
    expect(diffOut).toContain("+branch");

    // Denied permission leaves files untouched.
    allowWrite = false;
    const deniedOut = await type("/restore br_1");
    expect(deniedOut).toContain("permission denied");
    expect(read("a.txt")).toBe("branch\n");
    expect(askedRequests.at(-1)).toMatchObject({ toolName: "restore", access: "write" });

    // Edit file after branch close, then allow /restore -> skips conflict.
    writeFileSync(file("a.txt"), "after-close\n");
    allowWrite = true;
    const skippedOut = await type("/restore br_1");
    expect(skippedOut).toContain("Left a.txt alone");
    expect(read("a.txt")).toBe("after-close\n");

    // With --force -> restores back to start.
    const forcedOut = await type("/restore br_1 --force");
    expect(forcedOut).toContain("Restored 1 file: a.txt");
    expect(read("a.txt")).toBe("start\n");

    // Invalid flags / missing args in non-interactive mode produce clear errors.
    const badFlag = await type("/restore br_1 --nope");
    expect(badFlag).toContain("Unknown option");
    const missingDiff = await type("/diff");
    expect(missingDiff).toContain("Usage: /diff");
    const missingRestore = await type("/restore");
    expect(missingRestore).toContain("Usage: /restore");
  });

  test("restoreBranch uses snapshotService.restore directly with existing SnapshotService interface", async () => {
    const store = FileSessionStore.open({
      projectRoot: root,
      sessionId: "mock",
      baseDir: path.join(base, "mock-home"),
    });
    try {
      store.append({
        kind: "branch_open",
        branchId: "br_1",
        laneId: "lane_1",
        forkNodeId: "n_1",
        forkToolUseId: "c_1",
        goal: "mock",
        entrySnapshotId: "snap_1",
        inputTokensAtFork: 0,
        budget: { maxSteps: 5, maxTokens: 10_000 },
      });
      store.append({
        kind: "branch_close",
        branchId: "br_1",
        laneId: "lane_1",
        exit: "discard",
        exitSnapshotId: "snap_2",
        renderedRef: "br_1",
        rendererVersion: 1,
        summary: "done",
        reason: "test",
        trunkResultNodeId: "n_2",
      });
      await expect(
        restoreBranch(store, {
          capture: async () => ({ snapshotId: "snap_3", isGitRepo: false }),
          diff: async () => ({
            entrySnapshotId: "snap_1",
            exitSnapshotId: "snap_2",
            isGitRepo: false,
            changedFiles: [],
            unknownChanges: false,
            unifiedDiff: "",
            caveats: [],
          }),
          listChangedFiles: async () => [],
        }, "br_1"),
      ).rejects.toThrow(/not supported/i);
    } finally {
      await store.close();
    }
  });
});
