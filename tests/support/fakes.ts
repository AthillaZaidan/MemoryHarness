import { createHash } from "node:crypto";
import type {
  ArtifactEntry,
  ArtifactKind,
  ArtifactStore,
  ContextNode,
  RegisterArtifactOptions,
  SessionStore,
  SnapshotDiffResult,
  SnapshotEntry,
  SnapshotService,
  WriteArtifactOptions,
} from "../../src/core/types.js";

const PREFIX: Record<ArtifactKind, "out" | "br" | "cap" | "ep"> = {
  output: "out",
  patch: "out",
  branch: "br",
  capsule: "cap",
  epoch: "ep",
};

export class FakeArtifactStore implements ArtifactStore {
  readonly contents = new Map<string, string>();
  failKind: ArtifactKind | undefined;
  private readonly entries = new Map<string, ArtifactEntry>();
  private readonly store: SessionStore | undefined;

  constructor(store?: SessionStore) {
    this.store = store;
    for (const record of store?.getRecords() ?? []) {
      if (record.kind !== "artifact_register") continue;
      const { artifactKind: kind, ...fields } = record;
      this.entries.set(record.ref, { ...fields, kind });
    }
  }

  async writeArtifact(options: WriteArtifactOptions): Promise<ArtifactEntry> {
    if (options.kind === this.failKind) throw new Error(`cannot write ${options.kind}`);
    const prefix = options.refPrefix ?? PREFIX[options.kind];
    const count = [...this.entries.keys()].filter((ref) => ref.startsWith(`${prefix}_`)).length;
    const ref = `${prefix}_${count + 1}`;
    const content = Buffer.from(options.content).toString("utf8");
    const folder = prefix === "br" || prefix === "ep" ? "branches" : "outputs";
    this.contents.set(ref, content);
    return this.registerExisting({
      ref,
      kind: options.kind,
      view: options.view,
      relPath: `${folder}/${ref}.txt`,
      sha256: createHash("sha256").update(content).digest("hex"),
      bytes: Buffer.byteLength(content),
      lines: content.split("\n").length,
    });
  }

  async registerExisting(options: RegisterArtifactOptions): Promise<ArtifactEntry> {
    this.entries.set(options.ref, options);
    if (this.store) {
      const { kind: artifactKind, ...fields } = options;
      this.store.append({ kind: "artifact_register", artifactKind, ...fields });
    }
    return options;
  }

  get(ref: string): ArtifactEntry | undefined {
    return this.entries.get(ref);
  }

  list(kind?: ArtifactKind): ArtifactEntry[] {
    return [...this.entries.values()].filter((entry) => !kind || entry.kind === kind);
  }

  async readViewText(ref: string): Promise<string> {
    const content = this.contents.get(ref);
    if (content === undefined) throw new Error(`Unknown ref ${ref}`);
    return content;
  }

  resolveSafePath(ref: string): string {
    return this.entries.get(ref)!.relPath;
  }
}

export class FakeSnapshotService implements SnapshotService {
  changedFiles: string[] = [];
  unifiedDiff = "";
  unknownChanges = false;
  failNext = false;
  failFullDiff = false;
  failNamesDiff = false;
  private counter = 0;

  async capture(): Promise<SnapshotEntry> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("snapshot failed");
    }
    this.counter += 1;
    return { snapshotId: `snap_${this.counter}`, isGitRepo: true, treeSha: `tree${this.counter}` };
  }

  async diff(
    entrySnapshotId: string,
    exitSnapshotId: string,
    options: { namesOnly?: boolean } = {},
  ): Promise<SnapshotDiffResult> {
    if (options.namesOnly ? this.failNamesDiff : this.failFullDiff) {
      throw new Error("stdout maxBuffer length exceeded");
    }
    return {
      entrySnapshotId,
      exitSnapshotId,
      isGitRepo: true,
      changedFiles: this.changedFiles,
      unknownChanges: this.unknownChanges,
      unifiedDiff: this.unifiedDiff,
      caveats: [],
    };
  }

  async listChangedFiles(): Promise<string[]> {
    return this.changedFiles;
  }
}

export function findPairingErrors(nodes: readonly ContextNode[]): string[] {
  const errors: string[] = [];
  nodes.forEach((node, index) => {
    const expected = node.role === "assistant" ? node.toolCallIds : [];
    const next = nodes[index + 1];
    const answered =
      node.role === "assistant" && next
        ? (next.irView.toolResults ?? []).map((result) => result.toolUseId)
        : [];
    if ([...expected].sort().join() !== [...answered].sort().join()) {
      errors.push(`${node.nodeId}: calls [${expected}] answered by [${answered}]`);
    }
    const previous = nodes[index - 1];
    if (node.irView.toolResults?.length && previous?.role !== "assistant") {
      errors.push(`${node.nodeId}: results do not follow an assistant turn`);
    }
  });
  return errors;
}
