import { setTimeout as delay } from "node:timers/promises";
import {
  CONVERSATION_TOOL,
  countTools,
  extractRequest,
  HARNESS_TEXT_PREFIX,
  listExchanges,
  renderConversation,
  type Exchange,
  type LineRange,
} from "./conversation.js";
import { ensureArtifactRecorded, visibleRecords } from "./session-store.js";
import { truncateText } from "./summarizer.js";
import type {
  ArtifactRegisterRecord,
  ArtifactStore,
  BranchCloseRecord,
  Capsule,
  DeltaPayload,
  SessionRecord,
  SessionStore,
  SnapshotService,
  TurnEventRecord,
} from "./types.js";

const DEFAULT_ENRICHMENT_TIMEOUT_MS = 10_000;
const MAX_CONSTRAINT_CHARS = 8_000;
const MAX_CONSTRAINT_MESSAGE_CHARS = 2_000;
const MAX_OBJECTIVE_CHARS = 4_000;
const MAX_BRANCHES = 8;
const MAX_BRANCH_CHARS = 1_200;
const MAX_REASON_CHARS = 600;
const MAX_COMMANDS = 12;
const MAX_COMMAND_CHARS = 200;
const MAX_REFS = 20;
const MAX_FILES = 60;
const MAX_ASSISTANT_CHARS = 1_500;
const MAX_CONCLUSIONS_CHARS = 12_000;
const MAX_CONCLUSION_CHARS = 1_500;
const MAX_TITLES_CHARS = 6_000;
const MAX_REQUEST_ECHO_CHARS = 120;
const PREVIEW_REF = "out_0";
const MAX_DELTA_MESSAGES = 12;
const MAX_MODEL_ITEM_CHARS = 400;
const MAX_MODEL_ITEMS = 8;

const CONSTRAINT_RE =
  /\b(?:must|never|always|only|don'?t|do not|avoid|without|required?|keep|ensure|constraint|jangan|harus|wajib)\b/i;
const LEDGER_REF_RE =
  /(?<![\w/\\])((?:out|br|cap|ep)_\d+)(?!\w|\.\w)(\s*[:,(]?\s*(?:#?L|lines?\s+)\d+(?:\s*[-–]\s*L?\d+)?\)?|:\d+(?:-\d+)?)?/gi;

export { HARNESS_TEXT_PREFIX, SETTLED_SWITCH_TEXT, TAKE_OVER_NOTE } from "./conversation.js";

export type CapsuleTarget = "api" | "cli";
export type ModelSection = NonNullable<Capsule["modelSection"]>;

interface CompileSources {
  store: SessionStore;
  artifacts: ArtifactStore;
  snapshots: SnapshotService;
  targetKind: CapsuleTarget;
  sinceSnapshotId?: string;
}

export interface CompileCapsuleOptions extends CompileSources {
  optionalModelEnrichment?: () => Promise<Capsule["modelSection"]>;
  enrichmentTimeoutMs?: number;
}

export interface CompileDeltaOptions extends CompileSources {
  sinceSeq: number;
  excludeLaneIds?: readonly string[];
}

interface WorkspaceState {
  baseline?: string;
  changedFiles: string[] | "unknown";
  knownFiles: string[];
  diffRef?: string;
}

type CapsuleFacts = Omit<Capsule, "ref" | "text" | "cliRenderedText" | "compiledAtSeq">;

function isKind<K extends SessionRecord["kind"]>(kind: K) {
  return (record: SessionRecord): record is Extract<SessionRecord, { kind: K }> =>
    record.kind === kind;
}

function section(title: string, items: readonly string[]): string[] {
  return items.length === 0 ? [] : [`## ${title}`, ...items, ""];
}

function bullets(items: readonly string[]): string[] {
  return items.map((item) => `- ${item}`);
}

function keepLatest(items: readonly string[], limit: number): string[] {
  const omitted = items.length - limit;
  return omitted > 0 ? [`(${omitted} earlier omitted)`, ...items.slice(-limit)] : [...items];
}

function listUserMessages(records: readonly SessionRecord[]): string[] {
  return records
    .filter(isKind("turn_event"))
    .filter((event) => event.type === "user" && !event.text?.startsWith(HARNESS_TEXT_PREFIX))
    .map((event) => extractRequest(event.text?.trim() ?? ""))
    .filter(Boolean);
}

function selectConstraints(messages: readonly string[]): string[] {
  const unique = [...new Set(messages)];
  const byPriority = [...unique.keys()].sort((left, right) => {
    const rank = (index: number): number =>
      CONSTRAINT_RE.test(unique[index]!) ? 0 : index === 0 ? 1 : 2;
    return rank(left) - rank(right) || right - left;
  });
  const kept = new Map<number, string>();
  let remaining = MAX_CONSTRAINT_CHARS;
  for (const index of byPriority) {
    const text = truncateText(unique[index]!, MAX_CONSTRAINT_MESSAGE_CHARS);
    if (text.length > remaining) continue;
    remaining -= text.length;
    kept.set(index, text);
  }
  const omitted = unique.length - kept.size;
  return [
    ...(omitted > 0 ? [`(${omitted} user messages omitted for length)`] : []),
    ...[...kept.entries()].sort(([left], [right]) => left - right).map(([, text]) => text),
  ];
}

interface Archive {
  ref: string;
  ranges: ReadonlyMap<number, LineRange>;
}

function cite({ ref, ranges }: Archive, exchanges: readonly Exchange[]): string {
  const found = exchanges.flatMap(({ seq }) => ranges.get(seq) ?? []);
  return found.length === 0 ? ref : `${ref}:${found[0]!.start}-${found.at(-1)!.end}`;
}

function describeTurn(exchange: Exchange, archive: Archive): string {
  const request = exchange.request.replace(HARNESS_TEXT_PREFIX, "");
  const title = JSON.stringify(truncateLine(request, MAX_REQUEST_ECHO_CHARS));
  const tools = countTools(exchange);
  return `${title} (${cite(archive, [exchange])}${tools && `; ${tools}`})`;
}

function describeConclusions(exchanges: readonly Exchange[], archive: Archive): string[] {
  const items: string[] = [];
  let answerBudget = MAX_CONCLUSIONS_CHARS;
  let titleBudget = MAX_TITLES_CHARS;
  for (const exchange of exchanges.toReversed()) {
    const title = describeTurn(exchange, archive);
    const answer = truncateText(exchange.answer || "(no answer)", MAX_CONCLUSION_CHARS);
    const item = `${title} -> ${answer}`;
    if (item.length <= answerBudget) {
      answerBudget -= item.length;
      items.unshift(item);
      continue;
    }
    answerBudget = 0;
    if (title.length > titleBudget) break;
    titleBudget -= title.length;
    items.unshift(title);
  }
  const omitted = exchanges.slice(0, exchanges.length - items.length);
  return omitted.length === 0
    ? items
    : [`(${omitted.length} earlier turns omitted, see ${cite(archive, omitted)})`, ...items];
}

function truncateLine(text: string, maxChars: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= maxChars ? line : `${line.slice(0, maxChars).trimEnd()}…`;
}

function describeFolds(closes: readonly BranchCloseRecord[]): string[] {
  return closes
    .filter((close) => close.exit !== "discard")
    .slice(-MAX_BRANCHES)
    .map(
      (close) =>
        `${close.renderedRef} (${close.exit}): ${truncateText(close.summary, MAX_BRANCH_CHARS)}`,
    );
}

function describeDiscards(closes: readonly BranchCloseRecord[]): string[] {
  return closes
    .filter((close) => close.exit === "discard")
    .slice(-MAX_BRANCHES)
    .map((close) => {
      const reason = truncateText(close.reason ?? close.summary, MAX_REASON_CHARS);
      const patch = close.diffArtifactRef ? `, files NOT reverted, patch ${close.diffArtifactRef}` : "";
      return `${reason} (discarded ${close.renderedRef}${patch})`;
    });
}

function describeExit(
  call: TurnEventRecord,
  result: TurnEventRecord | undefined,
  registered: ReadonlyMap<string, ArtifactRegisterRecord>,
): string {
  if (!result) return "no recorded outcome";
  const refs = result.artifactRefs ?? [];
  const suffix = refs.length > 0 ? ` -> ${refs.join(", ")}` : "";
  const recorded = refs
    .map((ref) => registered.get(ref)?.exitCode)
    .find((exitCode) => exitCode !== undefined);
  const noted = /\[exit code (\d+)\]\s*$/.exec(result.toolResult ?? "")?.[1];
  const exitCode = recorded ?? noted ?? (call.toolName === "run_shell" && !result.isError ? 0 : undefined);
  if (exitCode !== undefined) return `exit=${exitCode}${suffix}`;
  return `${result.isError ? "error" : "ok"}${suffix}`;
}

function listCommands(
  records: readonly SessionRecord[],
  registered: ReadonlyMap<string, ArtifactRegisterRecord>,
): string[] {
  const results = new Map<string, TurnEventRecord>();
  const calls: TurnEventRecord[] = [];
  for (const event of records.filter(isKind("turn_event"))) {
    if (event.type === "tool_result") results.set(`${event.laneId}\0${event.toolCallId}`, event);
    if (event.type === "tool_call" && typeof event.toolArgs?.["command"] === "string") {
      calls.push(event);
    }
  }
  return calls.slice(-MAX_COMMANDS).map((call) => {
    const command = truncateText(String(call.toolArgs!["command"]), MAX_COMMAND_CHARS);
    const result = results.get(`${call.laneId}\0${call.toolCallId}`);
    return `${JSON.stringify(command)} ${describeExit(call, result, registered)}`;
  });
}

function indexArtifacts(records: readonly SessionRecord[]): Map<string, ArtifactRegisterRecord> {
  return new Map(records.filter(isKind("artifact_register")).map((record) => [record.ref, record]));
}

function describeArtifact(entry: ArtifactRegisterRecord, targetKind: CapsuleTarget): string {
  const origin = entry.command
    ? ` ${JSON.stringify(truncateText(entry.command, MAX_COMMAND_CHARS))}`
    : entry.tool
      ? ` ${entry.tool}`
      : "";
  const exit = entry.exitCode === undefined ? "" : ` exit=${entry.exitCode}`;
  const size =
    targetKind === "cli" && entry.view === "json_pretty"
      ? `raw JSON, ${entry.bytes} bytes`
      : `${entry.lines} lines, view=${entry.view}`;
  return `${entry.ref} ${entry.artifactKind}${origin}${exit} (${size})`;
}

function listRecallRefs(registered: ReadonlyMap<string, ArtifactRegisterRecord>): string[] {
  return [...registered.values()]
    .filter((entry) => entry.artifactKind !== "capsule" && entry.tool !== CONVERSATION_TOOL)
    .slice(-MAX_REFS)
    .map((entry) => entry.ref);
}

function renderRefs(text: string, artifacts: ArtifactStore, targetKind: CapsuleTarget): string {
  if (targetKind === "api") return text;
  return text.replace(LEDGER_REF_RE, (match, ref: string, citation: string | undefined) => {
    const entry = artifacts.get(ref);
    if (!entry) return match;
    const location = entry.view === "json_pretty" ? "" : (citation ?? "");
    return `${artifacts.resolveSafePath(ref)}${location}`;
  });
}

function findBaseline(
  records: readonly SessionRecord[],
  sinceSnapshotId: string | undefined,
  sinceSeq: number,
): { snapshotId: string; seq: number } | undefined {
  const snapshots = records.filter(isKind("snapshot_record"));
  if (sinceSnapshotId) {
    const seq = snapshots.find((record) => record.snapshotId === sinceSnapshotId)?.seq ?? 0;
    return { snapshotId: sinceSnapshotId, seq };
  }
  return snapshots.findLast((record) => record.seq <= sinceSeq) ?? snapshots[0];
}

function hasUntrackedCliActivity(records: readonly SessionRecord[], sinceSeq: number): boolean {
  if (records.find(isKind("session_init"))?.isGitRepo !== false) return false;
  const cliLanes = new Set(
    records
      .filter(isKind("lane_create"))
      .filter((lane) => lane.laneKind === "cli")
      .map((lane) => lane.laneId),
  );
  return records
    .filter(isKind("turn_event"))
    .some((event) => event.seq > sinceSeq && cliLanes.has(event.laneId));
}

async function inspectWorkspace(
  { store, artifacts, snapshots, sinceSnapshotId }: CompileSources,
  sinceSeq: number,
  persist: boolean,
): Promise<WorkspaceState> {
  const records = visibleRecords(store);
  const baseline = findBaseline(records, sinceSnapshotId, sinceSeq);
  const untracked = hasUntrackedCliActivity(records, baseline?.seq ?? sinceSeq);
  if (!baseline) return { changedFiles: untracked ? "unknown" : [], knownFiles: [] };
  const base = baseline.snapshotId;
  try {
    if (!persist) {
      const latest = records.findLast(isKind("snapshot_record"))?.snapshotId ?? base;
      const names = await snapshots.diff(base, latest, { namesOnly: true });
      return {
        baseline: base,
        changedFiles: untracked || names.unknownChanges ? "unknown" : names.changedFiles,
        knownFiles: names.changedFiles,
      };
    }
    const current = await snapshots.capture("handoff");
    const diff = await snapshots.diff(base, current.snapshotId);
    let diffRef = diff.diffArtifactRef;
    if (!diffRef && diff.unifiedDiff) {
      const patch = await artifacts.writeArtifact({
        kind: "patch",
        view: "text",
        refPrefix: "out",
        content: diff.unifiedDiff,
      });
      ensureArtifactRecorded(store, patch);
      diffRef = patch.ref;
    }
    return {
      baseline: base,
      changedFiles: untracked || diff.unknownChanges ? "unknown" : diff.changedFiles,
      knownFiles: diff.changedFiles,
      diffRef,
    };
  } catch {
    return { baseline: base, changedFiles: "unknown", knownFiles: [] };
  }
}

function describeWorkspace(
  { baseline, changedFiles, knownFiles, diffRef }: WorkspaceState,
  label = "Files changed",
): string[] {
  const files = knownFiles.slice(0, MAX_FILES).join(", ");
  const more =
    knownFiles.length > MAX_FILES ? ` (+${knownFiles.length - MAX_FILES} more)` : "";
  const listed =
    changedFiles === "unknown"
      ? `unknown${files ? ` (tracked edits: ${files}${more})` : ""}`
      : files
        ? `${files}${more}`
        : baseline
          ? "(none detected)"
          : "(no baseline snapshot)";
  return [`${label}: ${listed}`, ...(diffRef ? [`Diff: ${diffRef}`] : [])];
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function validateModelSection(value: unknown): ModelSection | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const { goal, decisions, rejected, nextStep } = value as Record<string, unknown>;
  if (typeof goal !== "string" || typeof nextStep !== "string") return undefined;
  if (!isStringList(decisions) || !isStringList(rejected)) return undefined;
  const clip = (text: string): string => truncateText(text, MAX_MODEL_ITEM_CHARS);
  return {
    goal: clip(goal),
    decisions: decisions.slice(0, MAX_MODEL_ITEMS).map(clip),
    rejected: rejected.slice(0, MAX_MODEL_ITEMS).map(clip),
    nextStep: clip(nextStep),
  };
}

async function enrich(options: CompileCapsuleOptions): Promise<ModelSection | undefined> {
  const { optionalModelEnrichment, enrichmentTimeoutMs } = options;
  if (!optionalModelEnrichment) return undefined;
  const finished = new AbortController();
  const timeout = delay(enrichmentTimeoutMs ?? DEFAULT_ENRICHMENT_TIMEOUT_MS, undefined, {
    signal: finished.signal,
  }).catch(() => undefined);
  try {
    return validateModelSection(await Promise.race([optionalModelEnrichment(), timeout]));
  } catch {
    return undefined;
  } finally {
    finished.abort();
  }
}

function describeModelSection(model: ModelSection | undefined): string[] {
  if (!model) return [];
  return [
    `Goal: ${model.goal}`,
    ...bullets(model.decisions.map((item) => `decided: ${item}`)),
    ...bullets(model.rejected.map((item) => `rejected: ${item}`)),
    `Next step: ${model.nextStep}`,
  ];
}

function recallHint(targetKind: CapsuleTarget): string {
  return targetKind === "api"
    ? "Read any ref with unfold({ ref })."
    : "Read these files directly from disk.";
}

export class CapsuleCompiler {
  async compileCapsule(options: CompileCapsuleOptions): Promise<Capsule> {
    const { store, artifacts } = options;
    const compiledAtSeq = store.getLastSeq();
    const modelSection = await enrich(options);
    const workspace = await inspectWorkspace(options, 0, true);
    const exchanges = listExchanges(visibleRecords(store));
    const archive = await this.keepConversation(options, exchanges);
    const { facts, text } = this.renderCapsule(options, workspace, archive, modelSection);
    const entry = await artifacts.writeArtifact({
      kind: "capsule",
      view: "text",
      refPrefix: "cap",
      content: text,
    });
    ensureArtifactRecorded(store, entry);
    return {
      ...facts,
      ref: entry.ref,
      compiledAtSeq,
      text,
      ...(options.targetKind === "cli" ? { cliRenderedText: text } : {}),
    };
  }

  async compileDelta(options: CompileDeltaOptions): Promise<DeltaPayload> {
    const toSeq = options.store.getLastSeq();
    const workspace = await inspectWorkspace(options, options.sinceSeq, true);
    const hasNews = this.listNews(options).length > 0;
    const exchanges = hasNews ? listExchanges(visibleRecords(options.store)) : [];
    const archive = await this.keepConversation(options, exchanges);
    return this.renderDelta(options, workspace, toSeq, archive);
  }

  async previewCapsuleText(options: CompileSources): Promise<string> {
    const workspace = await inspectWorkspace(options, 0, false);
    return this.renderCapsule(options, workspace, this.previewArchive(options)).text;
  }

  async previewDeltaText(options: CompileDeltaOptions): Promise<string> {
    const workspace = await inspectWorkspace(options, options.sinceSeq, false);
    const toSeq = options.store.getLastSeq();
    return this.renderDelta(options, workspace, toSeq, this.previewArchive(options)).text;
  }

  private async keepConversation(
    { store, artifacts }: CompileSources,
    exchanges: readonly Exchange[],
  ): Promise<Archive | undefined> {
    if (exchanges.length === 0) return undefined;
    const { text, ranges } = renderConversation(exchanges);
    const latest = visibleRecords(store)
      .filter(isKind("artifact_register"))
      .findLast(({ tool }) => tool === CONVERSATION_TOOL);
    const latestText = latest && (await artifacts.readViewText(latest.ref).catch(() => undefined));
    if (latest && latestText === text) return { ref: latest.ref, ranges };
    const entry = await artifacts.writeArtifact({
      kind: "output",
      view: "text",
      refPrefix: "out",
      tool: CONVERSATION_TOOL,
      content: text,
    });
    ensureArtifactRecorded(store, entry);
    return { ref: entry.ref, ranges };
  }

  private previewArchive({ store }: CompileSources): Archive {
    const { ranges } = renderConversation(listExchanges(visibleRecords(store)));
    return { ref: PREVIEW_REF, ranges };
  }

  private listNews({ store, sinceSeq, excludeLaneIds = [] }: CompileDeltaOptions): Exchange[] {
    return listExchanges(visibleRecords(store)).filter(
      ({ seq, laneId }) => seq > sinceSeq && !excludeLaneIds.includes(laneId),
    );
  }

  private renderArchiveHint(
    archive: Archive,
    exchanges: readonly Exchange[],
    targetKind: CapsuleTarget,
  ): string[] {
    const { start, end } = archive.ranges.get(exchanges.at(-1)?.seq ?? -1) ?? { start: 1, end: 1 };
    const how =
      targetKind === "api"
        ? `for example unfold({ ref: "${archive.ref}", startLine: ${start}, endLine: ${end} }) for the last turn`
        : "straight from that file";
    return [
      `Everything said and every tool call is stored in ${archive.ref}. Each turn is listed with its lines there. When you need a detail that is not written here, read only those lines, ${how}, before you guess, ask, or redo the work.`,
    ];
  }

  private renderCapsule(
    { store, artifacts, targetKind }: CompileSources,
    workspace: WorkspaceState,
    archive: Archive | undefined,
    modelSection?: ModelSection,
  ): { facts: CapsuleFacts; text: string } {
    const records = visibleRecords(store);
    const registered = indexArtifacts(records);
    const closes = records.filter(isKind("branch_close"));
    const messages = listUserMessages(records);
    const exchanges = listExchanges(records);
    const last = exchanges.findLast(({ answer }) => answer);
    const earlier = exchanges.filter((exchange) => exchange !== last);
    const objective = truncateText(messages.at(-1) ?? "", MAX_OBJECTIVE_CHARS);
    const facts: CapsuleFacts = {
      constraints: selectConstraints(messages.slice(0, -1)),
      objective,
      foldSummaries: describeFolds(closes),
      negativeMemory: describeDiscards(closes),
      changedFiles: workspace.changedFiles === "unknown" ? ["unknown"] : workspace.changedFiles,
      diffRef: workspace.diffRef,
      recentCommands: listCommands(records, registered),
      recallRefs: listRecallRefs(registered),
      modelSection,
    };
    const linked = (items: readonly string[]): string[] =>
      items.map((item) => renderRefs(item, artifacts, targetKind));
    const text = [
      "# Handoff capsule",
      "",
      ...section("Active objective (latest user message)", [objective || "(none recorded)"]),
      ...section("Earlier user messages and constraints (verbatim)", bullets(facts.constraints)),
      ...section("Notes from the previous model", linked(describeModelSection(modelSection))),
      ...section(
        "Full conversation",
        archive ? linked(this.renderArchiveHint(archive, exchanges, targetKind)) : [],
      ),
      ...section(
        "Earlier turns and how they ended",
        archive ? linked(bullets(describeConclusions(earlier, archive))) : [],
      ),
      ...section("Branch findings", linked(bullets(facts.foldSummaries))),
      ...section("Rejected approaches (do not retry)", linked(bullets(facts.negativeMemory))),
      ...section("Workspace", linked(describeWorkspace(workspace))),
      ...section("Recent commands", linked(bullets(facts.recentCommands))),
      ...section(
        "Last assistant message",
        last && archive
          ? linked([truncateText(last.answer, MAX_ASSISTANT_CHARS), `(turn: ${cite(archive, [last])})`])
          : [],
      ),
      ...this.renderRecall(facts.recallRefs, registered, artifacts, targetKind),
    ].join("\n");
    return { facts, text };
  }

  private renderDelta(
    options: CompileDeltaOptions,
    workspace: WorkspaceState,
    toSeq: number,
    archive: Archive | undefined,
  ): DeltaPayload {
    const { store, artifacts, targetKind, sinceSeq, excludeLaneIds = [] } = options;
    const news = this.listNews(options);
    const all = visibleRecords(store);
    const recent = all.filter(
      (record) =>
        record.seq > sinceSeq && !("laneId" in record && excludeLaneIds.includes(record.laneId)),
    );
    const registered = indexArtifacts(all);
    const recallRefs = listRecallRefs(indexArtifacts(recent));
    const closes = recent.filter(isKind("branch_close"));
    const branchCloses = [...describeFolds(closes), ...describeDiscards(closes)];
    const conversation = recent.filter(isKind("turn_event")).flatMap((event) => {
      const [request] = listUserMessages([event]);
      if (request) return [`user: ${truncateText(request, MAX_CONSTRAINT_MESSAGE_CHARS)}`];
      return event.type === "assistant_text" && event.text?.trim()
        ? [`assistant: ${truncateText(event.text.trim(), MAX_ASSISTANT_CHARS)}`]
        : [];
    });
    const linked = (items: readonly string[]): string[] =>
      bullets(items).map((item) => renderRefs(item, artifacts, targetKind));
    const text = [
      ...section(
        "Conversation",
        keepLatest(conversation, MAX_DELTA_MESSAGES).flatMap((item) =>
          item.startsWith("user: ") ? bullets([item]) : linked([item]),
        ),
      ),
      ...section(
        "Full conversation",
        archive && news.length > 0
          ? [
              ...this.renderArchiveHint(archive, news, targetKind).map((item) =>
                renderRefs(item, artifacts, targetKind),
              ),
              ...linked(
                news.slice(-MAX_DELTA_MESSAGES).map((exchange) => describeTurn(exchange, archive)),
              ),
            ]
          : [],
      ),
      ...section("Closed branches", linked(branchCloses)),
      ...section(
        "Workspace",
        describeWorkspace(workspace, "Files changed since your last turn").map((item) => renderRefs(item, artifacts, targetKind)),
      ),
      ...section("Commands", linked(listCommands(recent, registered))),
      ...this.renderRecall(recallRefs, registered, artifacts, targetKind),
    ].join("\n");
    return {
      sinceSeq,
      toSeq,
      text,
      ...(targetKind === "cli" ? { cliRenderedText: text } : {}),
      changedFiles: workspace.changedFiles,
      diffRef: workspace.diffRef,
      turnEventsCount: recent.filter(isKind("turn_event")).length,
      branchCloses,
      recallRefs,
    };
  }

  private renderRecall(
    refs: readonly string[],
    registered: ReadonlyMap<string, ArtifactRegisterRecord>,
    artifacts: ArtifactStore,
    targetKind: CapsuleTarget,
  ): string[] {
    const entries = refs.map((ref) =>
      renderRefs(describeArtifact(registered.get(ref)!, targetKind), artifacts, targetKind),
    );
    return entries.length === 0
      ? []
      : section("Stored artifacts", [recallHint(targetKind), ...bullets(entries)]);
  }
}
