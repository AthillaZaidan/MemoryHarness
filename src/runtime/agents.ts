import { existsSync } from "node:fs";
import path from "node:path";
import { evaluateRules } from "../core/permission-rules.js";
import { recordsOfKind, FileSessionStore } from "../core/session-store.js";
import type {
  AgentStatus,
  Clock,
  Lane,
  LaneEvent,
  PermissionPolicy,
  SessionStore,
} from "../core/types.js";
import type { AgentDefinition } from "../customize/agents.js";
import { describeElapsed } from "./background-shells.js";
import { describeNotice, type BackgroundNotice, type Hurry, type NoticeBoard } from "./notices.js";
import { WorkCopy, type CopySource } from "./work-copy.js";

export const MAIN_AGENT_ID = "main";
export const MAX_AGENT_DEPTH = 2;

const MAX_RUNNING = 8;
const MAX_OPEN_IDLE = 4;
const MAX_REPORT_CHARS = 24_000;
const CLOSE_GRACE_MS = 3_000;
const ARTIFACT_DIRECTORIES = ["outputs", "branches"];
const COPY_DIRECTORY = "worktrees";
const MAX_NAMED_FILES = 12;

export type CopyMode = "merge" | "keep";

export interface AgentTarget {
  lane: string;
  modelId: string;
}

export interface RoomierLane {
  lane: string;
  reason: string;
}

export interface AgentRuntime {
  readonly notices: NoticeBoard;
  settle(): Promise<void>;
  close(): void;
}

export interface AgentLaneRequest<R extends AgentRuntime> {
  target: AgentTarget;
  laneId: string;
  store: SessionStore;
  permissions: PermissionPolicy;
  runtime: R;
  takeUpdates: () => string[];
  readableRoots: readonly string[];
}

export interface AgentHost<R extends AgentRuntime> {
  readonly lanes: readonly string[];
  resolveTarget(lane: string | undefined, spawner: AgentTarget): Promise<AgentTarget> | AgentTarget;
  mainTarget(): AgentTarget;
  findRoomierLane?(spawner: AgentTarget): RoomierLane | undefined;
  createLane(request: AgentLaneRequest<R>): Lane;
  createPolicy(options: { agent: string; isReadOnly: boolean; signal: AbortSignal }): PermissionPolicy;
  onChange?(agent: AgentView): void;
  onEvent?(agent: AgentView, event: LaneEvent): void;
}

export interface AgentManagerOptions<R extends AgentRuntime> {
  store: SessionStore;
  host: AgentHost<R>;
  definitions: readonly AgentDefinition[];
  notices: NoticeBoard;
  createRuntime: (options: {
    store: SessionStore;
    permissions: PermissionPolicy;
    definition: AgentDefinition;
    seat: AgentSeat;
  }) => R;
  baseDir?: string;
  clock?: Clock;
}

export interface AgentSeat {
  readonly id: string;
  readonly depth: number;
}

export interface AgentUsage {
  requests: number;
  costUsd: number;
}

export interface AgentPeriod {
  startedAt: number;
  endedAt?: number;
}

export interface AgentView extends AgentSeat {
  readonly ownerId: string;
  readonly periods: readonly AgentPeriod[];
  readonly description: string;
  readonly definition: string;
  readonly target: AgentTarget;
  readonly sessionId: string;
  readonly status: AgentStatus;
  readonly startedAt: number;
  readonly endedAt: number | undefined;
  readonly report: string;
  readonly activity: string;
  readonly usage: Readonly<AgentUsage>;
  readonly isUserLed: boolean;
  readonly userMessages: readonly string[];
  readonly copy: CopyMode | undefined;
}

export interface StartAgentOptions {
  description: string;
  prompt: string;
  definition?: string;
  lane?: string;
  isUserLed?: boolean;
  copy?: CopyMode;
}

interface OpenSession<R extends AgentRuntime> {
  store: FileSessionStore;
  lane: Lane;
  runtime: R;
}

interface AgentRun<R extends AgentRuntime> extends AgentView {
  ownerId: string;
  periods: AgentPeriod[];
  status: AgentStatus;
  startedAt: number;
  endedAt: number | undefined;
  report: string;
  activity: string;
  usage: AgentUsage;
  isUserLed: boolean;
  userMessages: string[];
  isAnnounced: boolean;
  controller: AbortController;
  session: OpenSession<R> | undefined;
  opening: Promise<void> | undefined;
  finished: Promise<void>;
  home: AgentRun<R> | undefined;
  outer: AgentRun<R> | undefined;
  workCopy: WorkCopy | undefined;
  folder: Promise<void>;
  copyState: "changing" | "saved" | "clean";
}

const clip = (text: string): string =>
  text.length <= MAX_REPORT_CHARS
    ? text
    : `${text.slice(0, MAX_REPORT_CHARS)}\n[cut at ${MAX_REPORT_CHARS} characters; ask the agent for the rest]`;

const listFiles = (files: readonly string[]): string =>
  files.length <= MAX_NAMED_FILES
    ? files.join(", ")
    : `${files.slice(0, MAX_NAMED_FILES).join(", ")} and ${files.length - MAX_NAMED_FILES} more`;

function describeActivity({ name, args }: { name: string; args: Record<string, unknown> }): string {
  const detail = Object.values(args).find((value) => typeof value === "string" && value.trim());
  return [name, String(detail ?? "").split("\n", 1)[0]!.slice(0, 80)].filter(Boolean).join(" ");
}

export class AgentManager<R extends AgentRuntime = AgentRuntime> {
  private readonly options: AgentManagerOptions<R>;
  private readonly runs = new Map<string, AgentRun<R>>();
  private readonly waits = new Map<string, Set<string>>();
  private landing: Promise<unknown> = Promise.resolve();
  private nextNumber = 1;
  private isClosed = false;

  constructor(options: AgentManagerOptions<R>) {
    this.options = options;
    this.restore();
  }

  get definitions(): readonly AgentDefinition[] {
    return this.options.definitions;
  }

  get lanes(): readonly string[] {
    return this.options.host.lanes;
  }

  get hasRunning(): boolean {
    return this.running.length > 0;
  }

  get usage(): AgentUsage {
    return this.list().reduce(
      (total, { usage }) => ({
        requests: total.requests + usage.requests,
        costUsd: total.costUsd + usage.costUsd,
      }),
      { requests: 0, costUsd: 0 },
    );
  }

  list(): readonly AgentView[] {
    return [...this.runs.values()];
  }

  ownedBy(ownerId: string): readonly AgentView[] {
    return [...this.runs.values()].filter((run) => run.ownerId === ownerId);
  }

  find(id: string): AgentView | undefined {
    return this.runs.get(id);
  }

  describe({ id, definition, target, status, startedAt, endedAt, copy }: AgentView): string {
    const elapsed = describeElapsed((endedAt ?? this.now()) - startedAt);
    const state = status === "running" ? `running for ${elapsed}` : `${status} after ${elapsed}`;
    return `${id} (${definition} on ${target.lane}${copy ? ", own copy" : ""}) ${state}`;
  }

  findRoomierLane(seat: AgentSeat, definition: string): RoomierLane | undefined {
    if (this.options.definitions.find(({ name }) => name === definition)?.lane) return undefined;
    return this.options.host.findRoomierLane?.(this.targetOf(seat));
  }

  async start(seat: AgentSeat, options: StartAgentOptions): Promise<AgentView> {
    if (seat.depth >= MAX_AGENT_DEPTH) throw new Error("this agent may not start more agents");
    this.requireRoom();
    const { host, store } = this.options;
    const definition = this.requireDefinition(options.definition ?? "general");
    const spawner = this.targetOf(seat);
    const target = await host.resolveTarget(options.lane ?? definition.lane, spawner);
    this.requireRoom();
    const id = `ag_${this.nextNumber}`;
    this.nextNumber += 1;
    const controller = new AbortController();
    const startedAt = this.now();
    const copy = definition.isReadOnly ? undefined : options.copy;
    const outer = this.runs.get(seat.id)?.home;
    const run: AgentRun<R> = {
      id,
      depth: seat.depth + 1,
      ownerId: seat.id,
      description: options.description,
      definition: definition.name,
      target,
      sessionId: `${store.sessionId}.${id}`,
      status: "running",
      startedAt,
      periods: [{ startedAt }],
      endedAt: undefined,
      report: "",
      activity: "",
      usage: { requests: 0, costUsd: 0 },
      isUserLed: options.isUserLed ?? false,
      userMessages: [],
      isAnnounced: false,
      controller,
      session: undefined,
      opening: undefined,
      finished: Promise.resolve(),
      copy,
      home: outer,
      outer,
      workCopy: undefined,
      folder: Promise.resolve(),
      copyState: "changing",
    };
    if (copy) run.home = run;
    this.runs.set(id, run);
    try {
      if (run.home) await this.openInCopy(run);
      else this.openSession(run);
    } catch (error) {
      this.runs.delete(id);
      await run.workCopy?.remove();
      throw error;
    }
    store.append({
      kind: "agent_start",
      agentId: id,
      ownerId: seat.id,
      depth: run.depth,
      sessionId: run.sessionId,
      description: run.description,
      definition: run.definition,
      lane: target.lane,
      modelId: target.modelId,
      ...(run.isUserLed ? { isUserLed: true } : {}),
      ...(copy ? { copy } : {}),
    });
    this.launch(run, this.composeBrief(run, options.prompt));
    return run;
  }

  async send(seat: AgentSeat, id: string, message: string): Promise<AgentView | undefined> {
    if (id === seat.id) throw new Error("an agent cannot send a message to itself");
    const sender = this.runs.get(seat.id);
    const source = sender ? `${sender.id} (${sender.description})` : "the main agent";
    if (id === MAIN_AGENT_ID) {
      this.options.notices.post({
        source: seat.id,
        title: `Message from ${source}`,
        text: `Message from ${source}. Reply with agent_send if it needs an answer:\n${message}`,
      });
      return undefined;
    }
    const run = this.require(id);
    const text = `Message from ${source}:\n${message}`;
    await this.prepareFolder(run);
    if (run.status === "running") {
      run.session!.runtime.notices.post({ source: seat.id, title: `Message from ${source}`, text });
      return run;
    }
    this.resume(run, { ownerId: seat.id, isUserLed: false, notice: { source: seat.id, title: "", text } });
    return run;
  }

  async tell(id: string, message: string, context = ""): Promise<AgentView> {
    const run = this.require(id);
    await this.prepareFolder(run);
    const text = [message, context].filter(Boolean).join("\n\n");
    const notice = { source: "user", title: "Message from the user", text, isTyped: true };
    if (run.status === "running") run.session!.runtime.notices.post(notice);
    else this.resume(run, { ownerId: MAIN_AGENT_ID, isUserLed: true, notice });
    run.userMessages.push(message);
    return run;
  }

  laneOf(id: string): Lane | undefined {
    return this.runs.get(id)?.session?.lane;
  }

  hurry(id: string, reason: Hurry): void {
    this.runs.get(id)?.session?.runtime.notices.hurry(reason);
  }

  async wait(
    seat: AgentSeat,
    ids: readonly string[],
    { signal, timeoutMs, stopOnNotice = false }: {
      signal?: AbortSignal;
      timeoutMs?: number;
      stopOnNotice?: boolean;
    } = {},
  ): Promise<readonly AgentView[]> {
    const runs = ids.map((id) => this.require(id));
    for (const run of runs) {
      if (run.status === "running" && this.isWaitingFor(run.id, seat.id)) {
        throw new Error(`${run.id} is already waiting for you; answer it instead`);
      }
    }
    const pending = this.waits.get(seat.id) ?? new Set<string>();
    this.waits.set(seat.id, pending);
    for (const { id } of runs) pending.add(id);
    const board = this.boardOf(seat.id);
    const cleanups: (() => void)[] = [];
    const interrupted = new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      const onAbort = (): void => resolve();
      signal?.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => signal?.removeEventListener("abort", onAbort));
      if (board) cleanups.push(board.onHurry(() => resolve()));
      if (stopOnNotice && board) {
        if (!board.isEmpty) return resolve();
        cleanups.push(board.onPost(() => resolve()));
      }
      if (timeoutMs !== undefined) {
        const timer = setTimeout(resolve, timeoutMs);
        cleanups.push(() => clearTimeout(timer));
      }
    });
    try {
      await Promise.race([Promise.all(runs.map(({ finished }) => finished)), interrupted]);
      signal?.throwIfAborted();
      for (const run of runs) if (run.status !== "running" && !run.isUserLed) run.isAnnounced = true;
      return runs;
    } finally {
      for (const cleanup of cleanups) cleanup();
      for (const { id } of runs) pending.delete(id);
    }
  }

  async stop(id: string): Promise<AgentView> {
    const run = this.require(id);
    if (run.status !== "running") return run;
    run.isAnnounced = true;
    run.controller.abort();
    for (const child of this.ownedBy(id)) await this.stop(child.id);
    await run.finished;
    return run;
  }

  waitForUpdate(signal?: AbortSignal): Promise<void> {
    return this.nextUpdate(MAIN_AGENT_ID, this.options.notices, signal);
  }

  async close(): Promise<void> {
    this.isClosed = true;
    const { running } = this;
    for (const run of running) {
      run.isAnnounced = true;
      run.controller.abort();
    }
    let timer: NodeJS.Timeout | undefined;
    const grace = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CLOSE_GRACE_MS);
    });
    await Promise.race([Promise.all(running.map(({ finished }) => finished)), grace]);
    clearTimeout(timer);
    await Promise.all([...this.runs.values()].map((run) => this.closeSession(run)));
    for (const run of [...this.runs.values()].reverse()) {
      if (run.copyState !== "changing") await this.removeCopy(run);
    }
  }

  private get running(): AgentRun<R>[] {
    return [...this.runs.values()].filter(({ status }) => status === "running");
  }

  private now(): number {
    return this.options.clock?.now() ?? Date.now();
  }

  private restore(): void {
    const { store } = this.options;
    const finishes = recordsOfKind(store, "agent_finish");
    for (const record of recordsOfKind(store, "agent_start")) {
      const { agentId, lane, modelId, ownerId, depth, sessionId, description, definition } = record;
      const { isUserLed = false, copy } = record;
      const own = finishes.filter((finish) => finish.agentId === agentId);
      const last = own.at(-1);
      const startedAt = Date.parse(record.ts);
      const endedAt = last ? Date.parse(last.ts) : startedAt;
      const outer = this.runs.get(ownerId)?.home;
      const run: AgentRun<R> = {
        id: agentId,
        depth,
        ownerId,
        description,
        definition,
        target: { lane, modelId },
        sessionId,
        status: last?.status ?? "stopped",
        startedAt,
        periods: [{ startedAt, endedAt }],
        endedAt,
        report: last?.report ?? "The session ended before this agent finished.",
        activity: "",
        usage: { requests: last?.requests ?? 0, costUsd: last?.costUsd ?? 0 },
        isUserLed,
        userMessages: [],
        isAnnounced: true,
        controller: new AbortController(),
        session: undefined,
        opening: undefined,
        finished: Promise.resolve(),
        copy,
        home: outer,
        outer,
        workCopy: undefined,
        folder: Promise.resolve(),
        copyState: "saved",
      };
      if (copy) run.home = run;
      this.runs.set(agentId, run);
      this.nextNumber = Math.max(this.nextNumber, Number(/\d+$/.exec(agentId)?.[0] ?? 0) + 1);
    }
  }

  private targetOf({ id }: AgentSeat): AgentTarget {
    return this.runs.get(id)?.target ?? this.options.host.mainTarget();
  }

  private require(id: string): AgentRun<R> {
    const run = this.runs.get(id);
    if (run) return run;
    const known = [...this.runs.keys()].join(", ") || "none";
    throw new Error(`there is no agent ${id}; known agents: ${known}`);
  }

  private requireDefinition(name: string): AgentDefinition {
    const { definitions } = this.options;
    const found = definitions.find((definition) => definition.name === name);
    if (found) return found;
    const known = definitions.map((definition) => definition.name).join(", ");
    throw new Error(`there is no agent type "${name}"; use one of ${known}`);
  }

  private requireRoom(): void {
    if (this.isClosed) throw new Error("the session is closing");
    if (this.running.length >= MAX_RUNNING) {
      throw new Error(`${MAX_RUNNING} agents are already running; wait for one to finish`);
    }
  }

  private boardOf(id: string): NoticeBoard | undefined {
    if (id === MAIN_AGENT_ID) return this.options.notices;
    return this.runs.get(id)?.session?.runtime.notices;
  }

  private isWaitingFor(id: string, target: string, seen = new Set<string>()): boolean {
    if (id === target) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return [...(this.waits.get(id) ?? [])].some((next) => this.isWaitingFor(next, target, seen));
  }

  private composeBrief(run: AgentRun<R>, prompt: string): string {
    const parent = run.ownerId === MAIN_AGENT_ID ? "the main agent" : run.ownerId;
    const owner = run.isUserLed ? "the user" : parent;
    const peers = this.running
      .filter(({ id }) => id !== run.id)
      .map(({ id, description, target }) => `${id} on ${target.lane}: ${description}`);
    return [
      `You are agent ${run.id}, started by ${owner} for this task: ${run.description}`,
      ...(peers.length > 0 ? [`Other running agents: ${peers.join("; ")}`] : []),
      ...(run.workCopy ? [this.describeCopy(run, run.workCopy)] : []),
      "",
      prompt,
    ].join("\n");
  }

  private describeCopy({ copy }: AgentRun<R>, { shared }: WorkCopy): string {
    return [
      "You work in your own copy of the repository (a git worktree), so other agents do not see your edits.",
      "Ignored files such as .env and build output are not in it.",
      ...(shared.length > 0 ? [`${listFiles(shared)}: shared with the original, so do not install packages.`] : []),
      `Do not commit: your changed files are ${copy === "merge" ? "merged into the workspace" : "kept for comparison"} when you finish.`,
    ].join(" ");
  }

  private copyDirectory({ id }: AgentRun<R>): string {
    return path.join(this.options.store.sessionDir, COPY_DIRECTORY, id);
  }

  private async openInCopy(run: AgentRun<R>): Promise<void> {
    run.opening = this.createCopy(run.home!).then(() => this.openSession(run));
    await run.opening;
  }

  private createCopy(home: AgentRun<R>): Promise<void> {
    return this.changeFolder(home, async () => {
      if (home.workCopy) return;
      if (home.outer) await this.createCopy(home.outer);
      const source: CopySource = home.outer?.workCopy ?? { workspace: this.options.store.projectRoot };
      home.workCopy = await WorkCopy.create(source, this.copyDirectory(home));
    });
  }

  private changeFolder(home: AgentRun<R>, change: () => Promise<void>): Promise<void> {
    const changed = home.folder.then(change);
    home.folder = changed.catch(() => undefined);
    return changed;
  }

  private async prepareFolder(run: AgentRun<R>): Promise<void> {
    if (run.status === "running") return run.opening;
    if (!run.home || run.home.workCopy) return;
    const patchPath = `${this.copyDirectory(run.home)}.patch`;
    await this.createCopy(run.home);
    if (!existsSync(patchPath)) return;
    this.openSession(run);
    run.session!.runtime.notices.post({
      source: "your folder",
      title: "",
      text: `Your copy of the repository was made anew from the current workspace. What you changed before is only in ${patchPath}.`,
    });
  }

  private async bringBack(run: AgentRun<R>, status: AgentStatus): Promise<string> {
    const { workCopy, copy } = run;
    if (!workCopy) return "";
    try {
      const changes = await workCopy.collect();
      run.copyState = changes ? "saved" : "clean";
      if (!changes) return "[Harness: it changed no files.]";
      const { files, summary, patchPath } = changes;
      const place = `Folder, until the session closes: ${workCopy.workspace}\nPatch, for git apply in the workspace: ${patchPath}`;
      if (copy === "keep" || status !== "done") {
        return `[Harness: its changes are only in its own copy (${summary}): ${listFiles(files)}]\n${place}`;
      }
      const landing = this.landing.then(() => workCopy.land());
      this.landing = landing.catch(() => undefined);
      const landed = await landing;
      if ("files" in landed) {
        run.copyState = "clean";
        return `[Harness: its changes are now in the workspace (${summary}): ${listFiles(files)}]`;
      }
      return `[Harness: its changes are NOT in the workspace, because both sides changed ${listFiles(landed.conflicts)}. Read the patch and make the changes yourself.]\n${place}`;
    } catch (error) {
      return `[Harness: its changes are only in its own copy, ${workCopy.workspace}: ${error instanceof Error ? error.message : String(error)}]`;
    }
  }

  private removeCopy(run: AgentRun<R>): Promise<void> {
    return this.changeFolder(run, async () => {
      const { workCopy } = run;
      if (!workCopy || this.running.some(({ home }) => home === run)) return;
      run.workCopy = undefined;
      await workCopy.remove();
    });
  }

  private openSession(run: AgentRun<R>): void {
    if (run.session) return;
    const { host, store: parent, baseDir, clock, createRuntime } = this.options;
    const definition =
      this.options.definitions.find(({ name }) => name === run.definition) ??
      this.requireDefinition("general");
    const store = FileSessionStore.open({
      projectRoot: run.home?.workCopy?.workspace ?? parent.projectRoot,
      stateRoot: parent.projectRoot,
      sessionId: run.sessionId,
      parentSessionId: parent.sessionId,
      baseDir,
      clock,
    });
    let runtime: R | undefined;
    try {
      const permissions: PermissionPolicy = {
        check: async (request) => {
          const layers = { user: definition.limits ?? [], workspace: [], grants: [] };
          if (evaluateRules(layers, request) === "deny") return "deny";
          const policy = host.createPolicy({
            agent: `${run.id} (${run.description})`,
            isReadOnly: definition.isReadOnly,
            signal: run.controller.signal,
          });
          return policy.check(request);
        },
      };
      runtime = createRuntime({ store, permissions, definition, seat: run });
      const { notices } = runtime;
      const lane = host.createLane({
        target: run.target,
        laneId: recordsOfKind(store, "lane_create")[0]?.laneId ?? `${run.target.lane}_1`,
        store,
        permissions,
        runtime,
        takeUpdates: () => notices.take().map(describeNotice),
        readableRoots: [
          ...ARTIFACT_DIRECTORIES.map((name) => path.join(parent.sessionDir, name)),
          ...(run.home?.workCopy?.sharedRoots ?? []),
        ],
      });
      run.session = { store, lane, runtime };
    } catch (error) {
      runtime?.close();
      void store.close();
      throw error;
    }
  }

  private async closeSession(run: AgentRun<R>): Promise<void> {
    const { session } = run;
    if (!session) return;
    run.session = undefined;
    session.runtime.close();
    session.lane.close?.();
    await session.store.close();
  }

  private async closeIdleSessions(): Promise<void> {
    const idle = [...this.runs.values()]
      .filter(({ session, status }) => session && status !== "running")
      .sort((left, right) => (left.endedAt ?? 0) - (right.endedAt ?? 0));
    for (const run of idle.slice(0, Math.max(0, idle.length - MAX_OPEN_IDLE))) {
      await this.closeSession(run);
      if (run.copyState === "clean" && !this.isInUse(run)) await this.removeCopy(run);
    }
  }

  private isInUse(home: AgentRun<R>): boolean {
    return [...this.runs.values()].some((run) => run.session && (run.home === home || run.outer === home));
  }

  private resume(
    run: AgentRun<R>,
    { ownerId, isUserLed, notice }: { ownerId: string; isUserLed: boolean; notice: BackgroundNotice },
  ): void {
    this.requireRoom();
    this.openSession(run);
    const startedAt = this.now();
    run.periods.push({ startedAt });
    Object.assign(run, {
      ownerId,
      isUserLed,
      userMessages: [],
      status: "running",
      startedAt,
      endedAt: undefined,
      isAnnounced: false,
      controller: new AbortController(),
      copyState: "changing",
    });
    this.launch(run, describeNotice(notice));
  }

  private launch(run: AgentRun<R>, text: string): void {
    this.options.host.onChange?.(run);
    run.finished = this.drive(run, text)
      .catch((error: unknown) => {
        run.report = error instanceof Error ? error.message : String(error);
        return "failed" as const;
      })
      .then((status) => this.settle(run, status));
  }

  private async drive(run: AgentRun<R>, first: string): Promise<Exclude<AgentStatus, "running">> {
    const { runtime } = run.session!;
    const { notices } = runtime;
    const { signal } = run.controller;
    let text = first;
    for (;;) {
      const status = await this.runTurn(run, text);
      if (signal.aborted) return "stopped";
      if (status !== "done") return status;
      await this.nextUpdate(run.id, notices, signal);
      if (signal.aborted) return "stopped";
      if (notices.isEmpty) return "done";
      text = notices.take().map(describeNotice).join("\n\n");
    }
  }

  private async nextUpdate(
    ownerId: string,
    board: NoticeBoard,
    signal?: AbortSignal,
  ): Promise<void> {
    const isRunning = ({ status }: AgentView): boolean => status === "running";
    while (board.isEmpty && !signal?.aborted && this.ownedBy(ownerId).some(isRunning)) {
      const children = this.running.filter((child) => child.ownerId === ownerId);
      let stopWaiting = (): void => undefined;
      const woken = new Promise<void>((resolve) => {
        const stopListening = board.onPost(() => resolve());
        const onAbort = (): void => resolve();
        signal?.addEventListener("abort", onAbort, { once: true });
        stopWaiting = () => {
          stopListening();
          signal?.removeEventListener("abort", onAbort);
        };
      });
      await Promise.race([woken, ...children.map(({ finished }) => finished)]);
      stopWaiting();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  private async runTurn(run: AgentRun<R>, text: string): Promise<"done" | "failed" | "stopped"> {
    const { lane } = run.session!;
    const { host } = this.options;
    const answer: string[] = [];
    let error: string | undefined;
    let stopReason = "error";
    for await (const event of lane.runTurn({ text }, run.controller.signal)) {
      host.onEvent?.(run, event);
      switch (event.type) {
        case "tool_call":
          answer.length = 0;
          run.activity = describeActivity(event.toolCall);
          break;
        case "text":
          answer.push(event.text);
          break;
        case "usage":
          run.usage.requests += 1;
          run.usage.costUsd += event.costUsd;
          break;
        case "error":
          if (!event.retryable) error = event.message;
          break;
        case "turn_end":
          stopReason = event.stopReason;
      }
    }
    const report = answer.join("\n\n").trim();
    if (run.controller.signal.aborted) {
      run.report = report || "Stopped before it reported anything.";
      return "stopped";
    }
    if (stopReason === "end_turn" || stopReason === "stop_sequence") {
      run.report = report || "The agent finished without a report.";
      return "done";
    }
    run.report = [report, `The agent ended early: ${error ?? stopReason}`].filter(Boolean).join("\n\n");
    return "failed";
  }

  private async settle(
    run: AgentRun<R>,
    status: Exclude<AgentStatus, "running">,
  ): Promise<void> {
    await run.session?.runtime.settle().catch(() => undefined);
    const outcome = await this.bringBack(run, status);
    run.report = [clip(run.report), outcome].filter(Boolean).join("\n\n");
    run.status = status;
    run.endedAt = this.now();
    run.periods.at(-1)!.endedAt = run.endedAt;
    run.activity = "";
    const { requests, costUsd } = run.usage;
    try {
      this.options.store.append({
        kind: "agent_finish",
        agentId: run.id,
        status,
        report: run.report,
        requests,
        costUsd,
      });
    } catch (error) {
      if (!this.isClosed) throw error;
    }
    this.options.host.onChange?.(run);
    setTimeout(() => {
      this.announce(run);
      void this.closeIdleSessions();
    }, 0);
  }

  private announce(run: AgentRun<R>): void {
    if (run.isAnnounced || run.status === "running" || this.isClosed) return;
    run.isAnnounced = true;
    let ownerId = run.ownerId;
    while (ownerId !== MAIN_AGENT_ID && this.runs.get(ownerId)?.status !== "running") {
      ownerId = this.runs.get(ownerId)?.ownerId ?? MAIN_AGENT_ID;
    }
    const state = this.describe(run);
    const asked = run.userMessages.map((message) => `The user then wrote to it: ${message}\n`).join("");
    this.boardOf(ownerId)?.post({
      source: run.id,
      title: `${state}: ${run.description}`,
      text: run.isUserLed
        ? `Agent ${state}. The user talks to it directly and has already seen the answer. Task: ${run.description}\n${asked}Its answer:\n${run.report}`
        : `Agent ${state}. Task: ${run.description}\n${asked}Its report:\n${run.report}`,
      ...(run.isUserLed ? { isQuiet: true, answer: run.report } : {}),
    });
  }
}
