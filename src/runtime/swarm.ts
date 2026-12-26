import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import type {
  SwarmBoardChannelView,
  SwarmBoardMemberView,
  SwarmBoardMessageView,
  SwarmBoardPicture,
  SwarmMemberState,
} from "../cli/ui/swarm-board.js";
import { forkSession } from "../core/session-fork.js";
import { systemClock, type Clock, type SessionStore } from "../core/types.js";
import type { AgentManager, AgentRuntime, AgentTarget } from "./agents.js";
import {
  DEFAULT_SWARM_CHANNEL,
  SwarmBoard,
  matchesMemberMention,
  type SwarmBoardMessage,
  type SwarmChannel,
} from "./swarm-board.js";
import { SwarmWorktreeManager, type SwarmWorktreeRecord } from "./swarm-worktree.js";

export type { SwarmMemberState };

export const SWARM_STATE_FILENAME = "swarm-state.json";
export const COORDINATOR_NAME = "coordinator";
export const SWARM_MEMBER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const DEFAULT_STALL_TIMEOUT_MS = 90_000;
export const DEFAULT_STALL_CHECK_INTERVAL_MS = 15_000;

const MONITOR_AGENT_NAME = "monitor";
const SWARM_WATCHER_SEAT = { id: "__swarm_watcher__", depth: 0 } as const;
const STALL_SUPPRESS_REGEX = /\[(done|stall)\]/i;
const RESERVED_ADD_NAMES: ReadonlySet<string> = new Set(["all", COORDINATOR_NAME]);
const BOARD_PICTURE_MESSAGE_LIMIT = 200;

export type SwarmRole = "coordinator" | "worker";
export type SwarmWorkspaceMode = "inherit" | "share";

export interface SwarmParkedOn {
  since: number;
  mentionsOnly: boolean;
}

export interface SwarmMember {
  name: string;
  role: SwarmRole;
  state: SwarmMemberState;
  lane: string;
  model: string;
  channels: string[];
  parkedOn?: SwarmParkedOn;
  lastReadSeq: number;
  lastPostSeq?: number;
  lastPostTime?: number;
  workspaceMode: SwarmWorkspaceMode;
  worktree?: SwarmWorktreeRecord;
  addedBy: string;
  agentId?: string;
  sessionId?: string;
  groupPrefix?: string;
}

export interface SwarmTarget {
  lane: string;
  modelId: string;
}

export interface SwarmModelInfo {
  lane: string;
  modelId: string;
  label?: string;
  available?: boolean;
}

export interface SwarmStatus {
  active: boolean;
  title: string;
  headSeq: number;
  monitorEnabled: boolean;
  channels: SwarmChannel[];
  members: SwarmMember[];
}

export interface SwarmChannelOpInput {
  actor: string;
  op: "create" | "subscribe" | "unsubscribe" | "list" | "archive";
  channel?: string;
  topic?: string;
  name?: string;
}

export interface SwarmChannelOpResult {
  op: SwarmChannelOpInput["op"];
  channels?: SwarmChannel[];
  channel?: SwarmChannel;
  member?: SwarmMember;
}

export interface SwarmWorkerLaunch {
  member: SwarmMember;
  prompt: string;
  brief: string;
  projectRoot: string;
  sessionId?: string;
  target: SwarmTarget;
  isRevival: boolean;
  unreadMessages?: readonly SwarmBoardMessage[];
}

export interface SwarmWorkerHandle {
  agentId?: string;
  sessionId?: string;
  finished: Promise<void>;
  abort(): Promise<void> | void;
  wake?(message: string, target?: SwarmTarget): Promise<void> | void;
  switchTarget?(target: SwarmTarget): Promise<void> | void;
  park?(): void;
  unpark?(): void;
}

export interface SwarmReadInput {
  actor: string;
  since?: number;
  limit?: number;
  seqs?: readonly number[];
  channel?: string;
  status?: boolean;
}

export interface SwarmReadResult {
  messages?: SwarmBoardMessage[];
  status?: SwarmStatus;
}

export interface SwarmWaitInput {
  actor: string;
  since: number;
  mentionsOnly?: boolean;
  signal?: AbortSignal;
}

export interface AddWorkerInput {
  actor: string;
  name: string;
  brief: string;
  lane?: string;
  model?: string;
  workspace?: SwarmWorkspaceMode;
  fork?: string;
  n?: number;
  tasks?: readonly string[];
  channels?: readonly string[];
}

export interface SwitchModelInput {
  actor: string;
  name?: string;
  lane?: string;
  model?: string;
}

export interface KillWorkerInput {
  actor: string;
  name: string;
  deleteBranch?: boolean;
}

export interface SwarmPostInput {
  actor: string;
  text: string;
  channel?: string;
}

export interface SwarmActivateInput {
  title?: string;
  coordinatorTarget?: SwarmTarget;
  monitorEnabled?: boolean;
}

export interface SwarmManagerOptions<R extends AgentRuntime = AgentRuntime> {
  store: SessionStore;
  board?: SwarmBoard;
  worktrees?: SwarmWorktreeManager;
  agentManager?: AgentManager<R>;
  clock?: Clock;
  fsync?: boolean;
  stallTimeoutMs?: number;
  stallCheckIntervalMs?: number;
  enableStallTimer?: boolean;
  coordinatorTarget?: SwarmTarget;
  listModels?: () => Promise<SwarmModelInfo[]> | SwarmModelInfo[];
  resolveTarget?: (input: {
    lane?: string;
    model?: string;
    current?: SwarmTarget;
  }) => Promise<SwarmTarget> | SwarmTarget;
  resolveMemberStore?: (
    member: SwarmMember,
  ) => Pick<SessionStore, "sessionId" | "sessionDir" | "projectRoot"> | undefined;
  spawnWorker?: (launch: SwarmWorkerLaunch) => Promise<SwarmWorkerHandle>;
  onSwitchCoordinator?: (target: SwarmTarget, notice: string) => Promise<void> | void;
  onWakeCoordinator?: (messages: readonly SwarmBoardMessage[]) => Promise<void> | void;
  onChange?: (status: SwarmStatus) => void;
  onNotice?: (notice: string) => void;
  enrichWorkerPrompt?: (brief: string, memberName?: string) => Promise<string> | string;
}

interface SwarmPersistedState {
  version: 1;
  active: boolean;
  title: string;
  members: SwarmMember[];
  monitorEnabled: boolean;
  updatedAt: string;
  lastStallAlertAt?: number;
  lastStallAlertSeq?: number;
}

interface ActiveWaiter {
  controller: AbortController;
  reason?: "model_switch" | "kill" | "close";
}

function writeFully(fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) {
    offset += writeSync(fd, bytes, offset, bytes.length - offset);
  }
}

function writeAtomic(filePath: string, content: string, fsyncEnabled: boolean): void {
  const tempPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const bytes = Buffer.from(content, "utf8");
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, "wx", 0o600);
    writeFully(fd, bytes);
    if (fsyncEnabled) fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, filePath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors during rollback.
      }
    }
    if (existsSync(tempPath)) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Ignore unlink errors during rollback.
      }
    }
    throw error;
  }
}

function cloneMember(member: SwarmMember): SwarmMember {
  return {
    ...member,
    channels: [...member.channels],
    ...(member.parkedOn ? { parkedOn: { ...member.parkedOn } } : {}),
    ...(member.worktree ? { worktree: { ...member.worktree } } : {}),
  };
}

function normalizeChannelList(channels: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of channels) {
    const ch = raw.trim().toLowerCase().replace(/^#/, "");
    if (!ch || ch === DEFAULT_SWARM_CHANNEL || seen.has(ch)) continue;
    seen.add(ch);
    out.push(ch);
  }
  return out;
}

export function validateSwarmMemberName(
  rawName: string,
  options: { allowReserved?: boolean } = {},
): string {
  const name = rawName.trim();
  if (!SWARM_MEMBER_NAME_PATTERN.test(name)) {
    throw new Error(
      `Invalid swarm member name "${rawName}": must be lowercase and match ${SWARM_MEMBER_NAME_PATTERN.source}`,
    );
  }
  if (!options.allowReserved) {
    if (RESERVED_ADD_NAMES.has(name) || name.startsWith(`${COORDINATOR_NAME}-`)) {
      throw new Error(`Swarm member name "${name}" is reserved`);
    }
  }
  return name;
}

function formatBoardMessages(messages: readonly SwarmBoardMessage[]): string {
  return messages
    .map((msg) => `[#${msg.seq} ${msg.channel} ${msg.agent}]: ${msg.text}`)
    .join("\n");
}

export function buildCoordinatorGuidance(title?: string): string {
  const heading = title ? `Swarm "${title}" — Coordinator instructions:` : "Swarm coordinator instructions:";
  return [
    heading,
    "- Use `swarm` to inspect status, list models, add/model/kill workers, set the title, and manage channels.",
    "- Every worker brief is posted publicly on the board with `@<name>`. Keep briefs self-contained with owned files and done criteria.",
    "- Use `post_message` to direct workers (`@name`, `@group`, `@#channel`, or `@all`) and `read_board` to review progress.",
    "- Use `swarm_wait({ since, mentions_only })` when waiting for replies; waiting releases your turn slot and costs nothing.",
    "- Never kill a worker with unmerged work on a `swarm-*` branch without reviewing it first.",
    "- Post `@coordinator [done] ...` or a final `[done]` summary when the swarm goal is complete so the stall monitor stays quiet.",
  ].join("\n");
}

export function buildWorkerGuidance(member: SwarmMember): string {
  const channels = [DEFAULT_SWARM_CHANNEL, ...member.channels].map((ch) => `#${ch}`).join(", ");
  const workspaceLine =
    member.workspaceMode === "share" && member.worktree
      ? `- Workspace: persistent git worktree at ${member.worktree.path} on branch ${member.worktree.branch}. Commit your work there; do not push unless asked.`
      : "- Workspace: shared with the coordinator. Only edit files assigned to you.";
  return [
    `You are swarm worker "${member.name}" (added by ${member.addedBy}, model ${member.lane}:${member.model}).`,
    `- Visible channels: ${channels}.`,
    workspaceLine,
    member.groupPrefix ? `- Group prefix: @${member.groupPrefix} also wakes you.` : "",
    "- Read the board with `read_board` and communicate concisely with `post_message`, referencing earlier posts by `#seq`.",
    "- Always `@mention` the member who should act next (`@coordinator` only for final `[done]` reports or blockers).",
    "- Use `swarm_wait({ since, mentions_only })` when waiting on peers; pass the highest `seq` you have actually read.",
    "- You may add helpers with `swarm` (`action: \"add\"`), switch/kill only yourself or helpers you added, and must kill your helpers before finishing.",
    "- Start your final report with `[done]` after the `@mention` (e.g. `@coordinator [done] ...`).",
  ]
    .filter(Boolean)
    .join("\n");
}

export class SwarmManager<R extends AgentRuntime = AgentRuntime> {
  readonly store: SessionStore;
  readonly board: SwarmBoard;
  readonly worktrees: SwarmWorktreeManager;
  readonly statePath: string;

  private readonly agentManager: AgentManager<R> | undefined;
  private readonly clock: Clock;
  private readonly fsyncEnabled: boolean;
  private readonly stallTimeoutMs: number;
  private readonly stallCheckIntervalMs: number;
  private readonly enableStallTimer: boolean;
  private readonly listModelsFn: SwarmManagerOptions<R>["listModels"];
  private readonly resolveTargetFn: SwarmManagerOptions<R>["resolveTarget"];
  private readonly resolveMemberStoreFn: SwarmManagerOptions<R>["resolveMemberStore"];
  private readonly spawnWorkerFn: SwarmManagerOptions<R>["spawnWorker"];
  private readonly onSwitchCoordinator: SwarmManagerOptions<R>["onSwitchCoordinator"];
  private readonly onWakeCoordinator: SwarmManagerOptions<R>["onWakeCoordinator"];
  private readonly onChange: SwarmManagerOptions<R>["onChange"];
  private readonly onNotice: SwarmManagerOptions<R>["onNotice"];
  private readonly enrichWorkerPromptFn: SwarmManagerOptions<R>["enrichWorkerPrompt"];

  private active = false;
  private title = "Swarm";
  private monitorEnabled = true;
  private readonly members = new Map<string, SwarmMember>();
  private readonly handles = new Map<string, SwarmWorkerHandle>();
  private readonly activeWaiters = new Map<string, ActiveWaiter>();
  private readonly switchingWorkers = new Set<string>();
  private readonly unsubscribeBoard: () => void;

  private lastActivityAt: number;
  private lastStallAlertAt: number | undefined;
  private lastStallAlertSeq: number | undefined;
  private stallTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;

  constructor(options: SwarmManagerOptions<R>) {
    this.store = options.store;
    this.clock = options.clock ?? systemClock;
    this.fsyncEnabled = options.fsync ?? true;
    this.stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
    this.stallCheckIntervalMs = options.stallCheckIntervalMs ?? DEFAULT_STALL_CHECK_INTERVAL_MS;
    this.enableStallTimer = options.enableStallTimer ?? options.clock === undefined;
    this.agentManager = options.agentManager;
    this.listModelsFn = options.listModels;
    this.resolveTargetFn = options.resolveTarget;
    this.resolveMemberStoreFn = options.resolveMemberStore;
    this.spawnWorkerFn = options.spawnWorker;
    this.onSwitchCoordinator = options.onSwitchCoordinator;
    this.onWakeCoordinator = options.onWakeCoordinator;
    this.onChange = options.onChange;
    this.onNotice = options.onNotice;
    this.enrichWorkerPromptFn = options.enrichWorkerPrompt;

    mkdirSync(this.store.sessionDir, { recursive: true, mode: 0o700 });
    this.statePath = path.join(this.store.sessionDir, SWARM_STATE_FILENAME);
    this.board =
      options.board ??
      new SwarmBoard({
        sessionDir: this.store.sessionDir,
        clock: this.clock,
        fsync: this.fsyncEnabled,
        onNotice: this.onNotice,
      });
    this.worktrees =
      options.worktrees ??
      new SwarmWorktreeManager({
        projectRoot: this.store.projectRoot,
        sessionDir: this.store.sessionDir,
      });

    this.lastActivityAt = this.clock.now();
    this.loadState();

    if (options.coordinatorTarget && this.members.has(COORDINATOR_NAME)) {
      const coord = this.members.get(COORDINATOR_NAME)!;
      coord.lane = options.coordinatorTarget.lane;
      coord.model = options.coordinatorTarget.modelId;
    }

    this.unsubscribeBoard = this.board.onPost((msg) => this.handleBoardPost(msg));
    if (this.active && this.monitorEnabled) {
      this.startStallTimer();
    }
  }

  isActive(): boolean {
    return this.active;
  }

  isMonitorEnabled(): boolean {
    return this.monitorEnabled;
  }

  setMonitorEnabled(enabled: boolean): void {
    this.monitorEnabled = enabled;
    if (enabled && this.active && !this.closed) {
      this.startStallTimer();
    } else {
      this.stopStallTimer();
    }
    this.saveState();
    this.emitChange();
  }

  setCoordinatorState(state: "working" | "waiting" | "stopped"): void {
    const coord = this.members.get(COORDINATOR_NAME);
    if (!coord) return;
    const wasWorking = coord.state === "working";
    coord.state = state;
    if (state !== "waiting") coord.parkedOn = undefined;
    if (state === "working" || wasWorking) this.lastActivityAt = this.clock.now();
    this.saveState();
    this.emitChange();
  }

  activate(input: SwarmActivateInput = {}): SwarmStatus {
    this.closed = false;
    this.active = true;
    if (input.title !== undefined) {
      const trimmed = input.title.trim();
      if (trimmed.length > 0) this.title = trimmed;
    }
    if (input.monitorEnabled !== undefined) {
      this.monitorEnabled = input.monitorEnabled;
    }

    const existing = this.members.get(COORDINATOR_NAME);
    const target = input.coordinatorTarget ?? {
      lane: existing?.lane ?? "default",
      modelId: existing?.model ?? "default",
    };

    if (!existing) {
      this.members.set(COORDINATOR_NAME, {
        name: COORDINATOR_NAME,
        role: "coordinator",
        state: "working",
        lane: target.lane,
        model: target.modelId,
        channels: [],
        lastReadSeq: this.board.headSeq(),
        workspaceMode: "inherit",
        addedBy: "user",
        sessionId: this.store.sessionId,
      });
    } else {
      existing.lane = target.lane;
      existing.model = target.modelId;
      existing.state = "working";
    }

    this.lastActivityAt = this.clock.now();
    this.lastStallAlertSeq = undefined;
    this.saveState();
    if (this.monitorEnabled) this.startStallTimer();
    const status = this.status();
    this.onChange?.(status);
    return status;
  }

  setTitle(input: { actor: string; title: string }): SwarmStatus {
    this.requireActive();
    const actor = this.requireMember(input.actor);
    if (actor.role !== "coordinator") {
      throw new Error(`Only ${COORDINATOR_NAME} can set the swarm title`);
    }
    const title = input.title.trim();
    if (title.length === 0) {
      throw new Error("Swarm title must not be empty");
    }
    this.title = title;
    this.lastActivityAt = this.clock.now();
    this.saveState();
    const status = this.status();
    this.onChange?.(status);
    return status;
  }

  status(): SwarmStatus {
    return {
      active: this.active,
      title: this.title,
      headSeq: this.board.headSeq(),
      monitorEnabled: this.monitorEnabled,
      channels: this.board.listChannels(),
      members: [...this.members.values()].map(cloneMember),
    };
  }

  async listModels(): Promise<SwarmModelInfo[]> {
    if (this.listModelsFn) {
      return await this.listModelsFn();
    }
    if (this.agentManager) {
      return this.agentManager.lanes.map((lane) => {
        const [provider, model] = lane.split(":", 2);
        return {
          lane: provider || lane,
          modelId: model || lane,
          label: lane,
          available: true,
        };
      });
    }
    const coord = this.members.get(COORDINATOR_NAME);
    return coord
      ? [{ lane: coord.lane, modelId: coord.model, available: true }]
      : [];
  }

  async addWorker(input: AddWorkerInput): Promise<SwarmMember[]> {
    this.requireActive();
    const actor = this.requireLiveMember(input.actor);
    const brief = input.brief.trim();
    if (brief.length === 0) {
      throw new Error("Worker brief must not be empty");
    }

    const hasTasks = input.tasks !== undefined;
    const hasMultipleN = input.n !== undefined && input.n > 1;
    if (hasMultipleN && hasTasks && input.tasks!.length > 0) {
      throw new Error("Cannot specify both n > 1 and tasks when adding workers");
    }
    if (input.n !== undefined && (!Number.isInteger(input.n) || input.n < 1)) {
      throw new Error("n must be a positive integer");
    }
    if (hasTasks && input.tasks!.length === 0) {
      throw new Error("tasks must contain at least one task description");
    }
    if (hasTasks && input.tasks!.some((task) => typeof task !== "string" || task.trim().length === 0)) {
      throw new Error("Every entry in tasks must be a non-empty string");
    }

    const workspaceMode: SwarmWorkspaceMode = input.workspace ?? "inherit";
    if (workspaceMode !== "inherit" && workspaceMode !== "share") {
      throw new Error(`Invalid workspace mode "${String(workspaceMode)}": use "inherit" or "share"`);
    }

    // Resolve and validate worker names before mutating state.
    const specs: Array<{ name: string; groupPrefix?: string; task?: string }> = [];
    const baseName = input.name.trim();
    if (hasTasks) {
      validateSwarmMemberName(baseName);
      for (let i = 0; i < input.tasks!.length; i += 1) {
        const workerName = validateSwarmMemberName(`${baseName}-${i + 1}`);
        specs.push({ name: workerName, groupPrefix: baseName, task: input.tasks![i]!.trim() });
      }
    } else if (hasMultipleN) {
      validateSwarmMemberName(baseName);
      for (let i = 0; i < input.n!; i += 1) {
        const workerName = validateSwarmMemberName(`${baseName}-${i + 1}`);
        specs.push({ name: workerName, groupPrefix: baseName });
      }
    } else {
      specs.push({ name: validateSwarmMemberName(baseName) });
    }

    const seenNames = new Set<string>();
    for (const spec of specs) {
      if (seenNames.has(spec.name)) {
        throw new Error(`Duplicate worker name "${spec.name}"`);
      }
      seenNames.add(spec.name);
      if (this.members.has(spec.name)) {
        throw new Error(`Swarm member "${spec.name}" already exists (names cannot be reused)`);
      }
    }

    // Resolve and validate channels (inherit actor's non-main channels if omitted by worker).
    const workerChannels =
      input.channels !== undefined
        ? normalizeChannelList(input.channels)
        : actor.role === "worker"
          ? [...actor.channels]
          : [];
    for (const chName of workerChannels) {
      const ch = this.board.getChannel(chName);
      if (!ch) throw new Error(`Unknown swarm channel: "${chName}"`);
      if (ch.archived) throw new Error(`Swarm channel "${chName}" is archived`);
    }

    // Validate fork source upfront.
    let forkSourceStore:
      | Pick<SessionStore, "sessionId" | "sessionDir" | "projectRoot">
      | undefined;
    if (input.fork !== undefined) {
      const forkName = input.fork.trim();
      const sourceMember = this.members.get(forkName);
      if (!sourceMember) {
        throw new Error(`Cannot fork from unknown swarm member "${forkName}"`);
      }
      forkSourceStore = this.lookupMemberStore(sourceMember);
      if (!forkSourceStore) {
        throw new Error(`Session store for "${forkName}" is not available to fork`);
      }
    }

    // Resolve target lane/model.
    const actorTarget: SwarmTarget = { lane: actor.lane, modelId: actor.model };
    const target = await this.resolveTarget(input.lane, input.model, actorTarget);

    // Prepare worktrees and forked sessions with rollback on partial failure.
    const createdWorktrees: SwarmWorktreeRecord[] = [];
    const createdMembers: SwarmMember[] = [];
    const createdForkIds: string[] = [];

    try {
      const prepared: Array<{
        spec: (typeof specs)[number];
        worktree?: SwarmWorktreeRecord;
        sessionId?: string;
      }> = [];

      for (const spec of specs) {
        let worktree: SwarmWorktreeRecord | undefined;
        if (workspaceMode === "share") {
          worktree = await this.worktrees.createWorktree({ name: spec.name });
          createdWorktrees.push(worktree);
        }

        let sessionId: string | undefined;
        if (forkSourceStore) {
          const desiredId = `${this.store.sessionId}.sw_${spec.name}_${randomBytes(3).toString("hex")}`;
          const forked = forkSession({
            sourceStore: forkSourceStore,
            newSessionId: desiredId,
            sessionsRoot: path.dirname(this.store.sessionDir),
          });
          sessionId = forked.sessionId;
          createdForkIds.push(sessionId);
        }

        prepared.push({ spec, worktree, sessionId });
      }

      for (const item of prepared) {
        const { spec, worktree, sessionId } = item;
        const member: SwarmMember = {
          name: spec.name,
          role: "worker",
          state: "working",
          lane: target.lane,
          model: target.modelId,
          channels: [...workerChannels],
          lastReadSeq: this.board.headSeq(),
          workspaceMode,
          ...(worktree ? { worktree } : {}),
          addedBy: actor.name,
          ...(sessionId ? { sessionId } : {}),
          ...(spec.groupPrefix ? { groupPrefix: spec.groupPrefix } : {}),
        };

        this.members.set(member.name, member);
        createdMembers.push(member);

        for (const chName of workerChannels) {
          this.board.subscribe(chName, member.name);
        }

        const postChannel = workerChannels[0] ?? DEFAULT_SWARM_CHANNEL;
        const rawBrief = spec.task ? `${brief}\n\nYour slice: ${spec.task}` : brief;
        const mentionPrefix = `@${member.name} `;
        const boardText = matchesMemberMention(
          this.extractQuickMentions(rawBrief),
          member.name,
        )
          ? rawBrief
          : `${mentionPrefix}${rawBrief}`;

        const briefMsg = this.board.post({
          agent: actor.name,
          text: boardText,
          channel: postChannel,
        });
        member.lastReadSeq = briefMsg.seq;
        actor.lastPostSeq = briefMsg.seq;
        actor.lastPostTime = Date.parse(briefMsg.ts) || this.clock.now();

        let startingMap = "";
        if (input.fork === undefined && this.enrichWorkerPromptFn) {
          try {
            startingMap = (await this.enrichWorkerPromptFn(rawBrief, member.name)).trim();
          } catch {
            // Starting-map enrichment is best-effort and must never fail worker launch.
          }
        }
        const launchPrompt = [
          buildWorkerGuidance(member),
          ...(startingMap ? ["", startingMap] : []),
          "",
          `Assignment (#${briefMsg.seq} in #${briefMsg.channel} from @${actor.name}):`,
          boardText,
        ].join("\n");

        await this.launchWorker(member, {
          member: cloneMember(member),
          prompt: launchPrompt,
          brief: boardText,
          projectRoot: member.worktree?.path ?? this.store.projectRoot,
          ...(member.sessionId ? { sessionId: member.sessionId } : {}),
          target: { lane: member.lane, modelId: member.model },
          isRevival: false,
        });
      }

      this.lastActivityAt = this.clock.now();
      this.lastStallAlertSeq = undefined;
      this.saveState();
      this.emitChange();
      return createdMembers.map(cloneMember);
    } catch (error) {
      // Roll back worktrees/members created in this failed batch before returning.
      for (const member of createdMembers) {
        const handle = this.handles.get(member.name);
        this.handles.delete(member.name);
        try {
          await handle?.abort();
        } catch {
          // Ignore abort errors during rollback.
        }
        for (const chName of member.channels) {
          try {
            this.board.unsubscribe(chName, member.name);
          } catch {
            // Ignore unsubscribe errors during rollback.
          }
        }
        this.members.delete(member.name);
      }
      for (const wt of createdWorktrees) {
        try {
          await this.worktrees.removeWorktree(wt, { deleteBranch: true });
        } catch {
          // Ignore cleanup errors during rollback.
        }
      }
      // Re-save clean state if anything had been written.
      const sessionsRoot = path.dirname(this.store.sessionDir);
      for (const forkId of createdForkIds) {
        try {
          rmSync(path.join(sessionsRoot, forkId), { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors during rollback.
        }
      }
      this.saveState();
      throw error;
    }
  }

  async switchModel(input: SwitchModelInput): Promise<SwarmMember[]> {
    this.requireActive();
    const actor = this.requireLiveMember(input.actor);
    const targets = this.resolveSwitchTargets(actor, input.name);

    // Validate all targets before mutating any.
    for (const target of targets) {
      if (target.role === "coordinator") {
        if (actor.role !== "coordinator") {
          throw new Error(`Only ${COORDINATOR_NAME} can switch the coordinator's model`);
        }
        continue;
      }
      if (target.state === "killed") {
        throw new Error(`Cannot switch model for killed worker "${target.name}"`);
      }
      if (actor.role !== "coordinator" && target.name !== actor.name && target.addedBy !== actor.name) {
        throw new Error(
          `Worker "${actor.name}" can only switch itself or helpers it added (not "${target.name}")`,
        );
      }
      if (target.state === "working" && !this.activeWaiters.has(target.name)) {
        throw new Error(
          `Cannot switch model for "${target.name}" while working; wait until it is waiting or stopped`,
        );
      }
    }

    const actorDefault: SwarmTarget = { lane: actor.lane, modelId: actor.model };
    const updated: SwarmMember[] = [];

    for (const member of targets) {
      const nextTarget =
        input.lane !== undefined || input.model !== undefined
          ? await this.resolveTarget(input.lane, input.model, {
              lane: member.lane,
              modelId: member.model,
            })
          : await this.resolveTarget(undefined, undefined, actorDefault);

      const previous = `${member.lane}:${member.model}`;
      member.lane = nextTarget.lane;
      member.model = nextTarget.modelId;
      const notice = `Model switched from ${previous} to ${nextTarget.lane}:${nextTarget.modelId}. Resume your unfinished work.`;

      if (member.role === "coordinator") {
        await this.onSwitchCoordinator?.(nextTarget, notice);
        this.lastActivityAt = this.clock.now();
        this.lastStallAlertSeq = undefined;
        updated.push(cloneMember(member));
        continue;
      }

      // If parked inside swarm_wait, abort the waiter cleanly so the worker resumes on the new target.
      const waiter = this.activeWaiters.get(member.name);
      if (waiter) {
        waiter.reason = "model_switch";
        this.switchingWorkers.add(member.name);
        waiter.controller.abort();
        const prevHandle = this.handles.get(member.name);
        if (prevHandle) {
          try {
            await prevHandle.abort();
            await prevHandle.finished;
          } catch {
            // Proceed with model switch after stopping old turn.
          }
        }
        this.switchingWorkers.delete(member.name);
        this.activeWaiters.delete(member.name);
        member.parkedOn = undefined;
      }

      member.state = "working";
      const channel = member.channels[0] ?? DEFAULT_SWARM_CHANNEL;
      const noticeMsg = this.board.post({
        agent: actor.name,
        text: `@${member.name} [model] ${notice}`,
        channel,
      });
      member.lastReadSeq = noticeMsg.seq;

      try {
        await this.wakeWorker(member, notice, nextTarget, []);
      } catch (error) {
        member.state = "stopped";
        member.parkedOn = undefined;
        this.saveState();
        this.emitChange();
        throw error;
      }
      updated.push(cloneMember(member));
    }

    this.lastActivityAt = this.clock.now();
    this.lastStallAlertSeq = undefined;
    this.saveState();
    this.emitChange();
    return updated;
  }

  async killWorker(input: KillWorkerInput): Promise<SwarmMember[]> {
    this.requireActive();
    const actor = this.requireLiveMember(input.actor);
    const requested = input.name.trim();
    if (requested === COORDINATOR_NAME) {
      throw new Error(`Cannot kill ${COORDINATOR_NAME}`);
    }

    const targets = this.resolveKillTargets(requested);
    if (targets.length === 0) {
      throw new Error(`Unknown swarm worker or group: "${requested}"`);
    }

    for (const target of targets) {
      if (actor.role !== "coordinator" && target.addedBy !== actor.name) {
        throw new Error(
          `Worker "${actor.name}" can only kill helpers it added (not "${target.name}")`,
        );
      }
    }

    const killed: SwarmMember[] = [];
    for (const member of targets) {
      const waiter = this.activeWaiters.get(member.name);
      if (waiter) {
        waiter.reason = "kill";
        waiter.controller.abort();
        this.activeWaiters.delete(member.name);
      }

      member.state = "killed";
      member.parkedOn = undefined;

      const handle = this.handles.get(member.name);
      this.handles.delete(member.name);
      if (handle) {
        try {
          handle.unpark?.();
          await handle.abort();
        } catch {
          // Best-effort abort during kill.
        }
      } else if (member.agentId && this.agentManager?.find(member.agentId)) {
        try {
          this.agentManager.unpark(member.agentId);
          await this.agentManager.stop(member.agentId);
        } catch {
          // Best-effort stop during kill.
        }
      }

      for (const chName of member.channels) {
        try {
          this.board.unsubscribe(chName, member.name);
        } catch {
          // Ignore if channel already missing.
        }
      }

      if (member.worktree) {
        // Default deleteBranch=false preserves swarm-* branch so unmerged commits are never lost.
        await this.worktrees.removeWorktree(member.worktree, {
          deleteBranch: input.deleteBranch ?? false,
        });
      }

      killed.push(cloneMember(member));
    }

    this.lastActivityAt = this.clock.now();
    this.saveState();
    this.emitChange();
    return killed;
  }

  channelOp(input: SwarmChannelOpInput): SwarmChannelOpResult {
    this.requireActive();
    const actor = this.requireLiveMember(input.actor);

    switch (input.op) {
      case "list":
        return { op: "list", channels: this.board.listChannels() };

      case "create": {
        if (!input.channel) throw new Error("channel is required for channel create");
        const name = input.channel.trim().toLowerCase().replace(/^#/, "");
        const channel = this.board.createChannel({
          name,
          topic: input.topic,
          createdBy: actor.name,
        });
        this.lastActivityAt = this.clock.now();
        this.saveState();
        this.emitChange();
        return { op: "create", channel };
      }

      case "subscribe": {
        if (!input.channel) throw new Error("channel is required for channel subscribe");
        const chName = input.channel.trim().toLowerCase().replace(/^#/, "");
        const target = this.requireMember(input.name ?? actor.name);
        this.assertCanManageMember(actor, target, "subscribe");
        if (target.state === "killed") {
          throw new Error(`Cannot subscribe killed worker "${target.name}"`);
        }
        const channel = this.board.subscribe(chName, target.name);
        this.syncMemberChannels(target);
        this.lastActivityAt = this.clock.now();
        this.saveState();
        this.emitChange();
        return { op: "subscribe", channel, member: cloneMember(target) };
      }

      case "unsubscribe": {
        if (!input.channel) throw new Error("channel is required for channel unsubscribe");
        const chName = input.channel.trim().toLowerCase().replace(/^#/, "");
        const target = this.requireMember(input.name ?? actor.name);
        this.assertCanManageMember(actor, target, "unsubscribe");
        const channel = this.board.unsubscribe(chName, target.name);
        this.syncMemberChannels(target);
        this.lastActivityAt = this.clock.now();
        this.saveState();
        this.emitChange();
        return { op: "unsubscribe", channel, member: cloneMember(target) };
      }

      case "archive": {
        if (!input.channel) throw new Error("channel is required for channel archive");
        const chName = input.channel.trim().toLowerCase().replace(/^#/, "");
        const existing = this.board.getChannel(chName);
        if (!existing) throw new Error(`Unknown swarm channel: "${chName}"`);
        if (actor.role !== "coordinator" && existing.createdBy !== actor.name) {
          throw new Error(
            `Only ${COORDINATOR_NAME} or channel creator "${existing.createdBy}" can archive "#${chName}"`,
          );
        }
        const channel = this.board.archiveChannel(chName);
        this.lastActivityAt = this.clock.now();
        this.saveState();
        this.emitChange();
        return { op: "archive", channel };
      }

      default:
        throw new Error(`Unknown channel operation: "${String(input.op)}"`);
    }
  }

  postMessage(input: SwarmPostInput): SwarmBoardMessage {
    this.requireActive();
    const actorName =
      input.actor.trim() === "user" ? "user" : this.requireLiveMember(input.actor).name;
    const channel = input.channel
      ? input.channel.trim().toLowerCase().replace(/^#/, "")
      : DEFAULT_SWARM_CHANNEL;
    const msg = this.board.post({
      agent: actorName,
      text: input.text,
      channel,
    });
    // handleBoardPost already ran synchronously inside board.post and updated lastPostSeq/lastActivityAt.
    this.saveState();
    return msg;
  }

  readBoard(input: SwarmReadInput): SwarmReadResult {
    const actor = this.requireMember(input.actor);
    if (input.status) {
      return { status: this.status() };
    }
    const channel =
      input.channel !== undefined
        ? input.channel === "*"
          ? "*"
          : input.channel.trim().toLowerCase().replace(/^#/, "")
        : undefined;
    const messages = this.board.read({
      member: actor.name,
      subscribedChannels: actor.channels,
      isPrivileged: actor.role === "coordinator",
      channel,
      since: input.since,
      limit: input.limit,
      seqs: input.seqs,
    });
    const maxSeq = messages.at(-1)?.seq;
    if (maxSeq !== undefined && maxSeq > actor.lastReadSeq) {
      actor.lastReadSeq = maxSeq;
      this.saveState();
    }
    return { messages };
  }

  async waitBoard(input: SwarmWaitInput): Promise<SwarmBoardMessage[]> {
    this.requireActive();
    const actor = this.requireLiveMember(input.actor);
    const mentionsOnly = input.mentionsOnly ?? true;

    const existing = this.activeWaiters.get(actor.name);
    if (existing) {
      existing.controller.abort();
      this.activeWaiters.delete(actor.name);
    }

    const controller = new AbortController();
    const waiterRecord: ActiveWaiter = { controller };
    this.activeWaiters.set(actor.name, waiterRecord);

    const onExternalAbort = (): void => controller.abort();
    input.signal?.addEventListener("abort", onExternalAbort, { once: true });

    actor.state = "waiting";
    actor.parkedOn = { since: input.since, mentionsOnly };
    const handle = this.handles.get(actor.name);
    if (handle?.park) {
      handle.park();
    } else if (actor.agentId && this.agentManager?.find(actor.agentId)) {
      this.agentManager.park(actor.agentId);
    }
    this.saveState();
    this.emitChange();

    try {
      const messages = await this.board.waitForMessage({
        member: actor.name,
        since: input.since,
        mentionsOnly,
        subscribedChannels: actor.channels,
        isPrivileged: actor.role === "coordinator",
        groupPrefix: actor.groupPrefix,
        signal: controller.signal,
      });

      if (waiterRecord.reason === "kill" || waiterRecord.reason === "close") {
        return [];
      }
      if (waiterRecord.reason === "model_switch") {
        return [];
      }

      const maxSeq = messages.at(-1)?.seq;
      if (maxSeq !== undefined && maxSeq > actor.lastReadSeq) {
        actor.lastReadSeq = maxSeq;
      }
      return messages;
    } finally {
      input.signal?.removeEventListener("abort", onExternalAbort);
      if (this.activeWaiters.get(actor.name) === waiterRecord) {
        this.activeWaiters.delete(actor.name);
      }
      const latestMember = this.members.get(actor.name);
      if (
        latestMember &&
        latestMember.state !== "killed" &&
        waiterRecord.reason !== "kill" &&
        waiterRecord.reason !== "close"
      ) {
        actor.parkedOn = undefined;
        if (handle?.unpark) {
          handle.unpark();
        } else if (actor.agentId && this.agentManager?.find(actor.agentId)) {
          this.agentManager.unpark(actor.agentId);
        }
        if (waiterRecord.reason !== "model_switch") {
          actor.state = "working";
          this.lastActivityAt = this.clock.now();
        }
        this.saveState();
        this.emitChange();
      }
    }
  }

  checkStall(): SwarmBoardMessage | undefined {
    if (this.closed || !this.active || !this.monitorEnabled) return undefined;

    const liveWorkers = [...this.members.values()].filter(
      (m) => m.role === "worker" && m.state !== "killed",
    );
    if (liveWorkers.length === 0) return undefined;
    if (liveWorkers.some((m) => m.state === "working")) return undefined;
    if (this.members.get(COORDINATOR_NAME)?.state === "working") return undefined;

    const elapsed = this.clock.now() - this.lastActivityAt;
    if (elapsed < this.stallTimeoutMs) return undefined;

    const [lastMsg] = this.board.read({ isPrivileged: true, limit: 1 });
    if (lastMsg && STALL_SUPPRESS_REGEX.test(lastMsg.text)) {
      return undefined;
    }

    const head = this.board.headSeq();
    if (this.lastStallAlertSeq !== undefined && this.lastStallAlertSeq === head) {
      return undefined;
    }

    const waitingNames = liveWorkers.map((m) => `${m.name}(${m.state})`).join(", ");
    const idleSecs = Math.floor(elapsed / 1000);
    const text = `@${COORDINATOR_NAME} [stall] No activity for ${idleSecs}s at board #${head}. Live workers: ${waitingNames}.`;

    const msg = this.board.post({
      agent: MONITOR_AGENT_NAME,
      text,
      channel: DEFAULT_SWARM_CHANNEL,
    });
    this.lastStallAlertAt = this.clock.now();
    this.lastStallAlertSeq = msg.seq;
    this.saveState();
    return msg;
  }

  getBoardPicture(
    activeChannel: string = DEFAULT_SWARM_CHANNEL,
    scroll: number = 0,
    draft?: string,
  ): SwarmBoardPicture {
    const cleanChannel =
      activeChannel === "*"
        ? "*"
        : activeChannel.trim().toLowerCase().replace(/^#/, "") || DEFAULT_SWARM_CHANNEL;

    const members: SwarmBoardMemberView[] = [...this.members.values()].map((m) => ({
      name: m.name,
      role: m.role,
      state: m.state,
      lane: m.lane,
      model: m.model,
      channels: [...m.channels],
      ...(m.parkedOn
        ? { parkedOn: `since #${m.parkedOn.since}${m.parkedOn.mentionsOnly ? " (@)" : " (all)"}` }
        : {}),
      ...(m.lastPostSeq !== undefined ? { lastPostSeq: m.lastPostSeq } : {}),
      ...(m.worktree ? { workspaceBranch: m.worktree.branch } : {}),
    }));

    const channels: SwarmBoardChannelView[] = this.board.listChannels().map((ch) => ({
      name: ch.name,
      topic: ch.topic,
      subscriberCount: ch.subscribers.length,
      archived: ch.archived,
    }));

    const messages: SwarmBoardMessageView[] = this.board
      .read({
        isPrivileged: true,
        channel: cleanChannel === "*" ? undefined : cleanChannel,
        limit: BOARD_PICTURE_MESSAGE_LIMIT,
      })
      .map((msg) => ({
        seq: msg.seq,
        ts: msg.ts,
        channel: msg.channel,
        agent: msg.agent,
        text: msg.text,
        mentions: [...msg.mentions],
        channelMentions: [...msg.channelMentions],
      }));

    return {
      title: this.title,
      headSeq: this.board.headSeq(),
      activeChannel: cleanChannel,
      members,
      channels,
      messages,
      scroll,
      ...(draft !== undefined ? { draft } : {}),
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopStallTimer();
    this.unsubscribeBoard();

    for (const [, waiter] of this.activeWaiters) {
      waiter.reason = "close";
      waiter.controller.abort();
    }
    this.activeWaiters.clear();

    const activeHandles = [...this.handles.entries()];
    this.handles.clear();
    await Promise.allSettled(
      activeHandles.map(async ([name, handle]) => {
        const member = this.members.get(name);
        if (member && (member.state === "working" || member.state === "waiting")) {
          member.state = "stopped";
          member.parkedOn = undefined;
        }
        handle.unpark?.();
        await handle.abort();
      }),
    );

    for (const member of this.members.values()) {
      if (member.state === "working" || member.state === "waiting") {
        member.state = "stopped";
        member.parkedOn = undefined;
      }
    }
    this.saveState();
  }

  private handleBoardPost(msg: SwarmBoardMessage): void {
    if (this.closed) return;

    const sender = this.members.get(msg.agent);
    if (sender) {
      sender.lastPostSeq = msg.seq;
      sender.lastPostTime = Date.parse(msg.ts) || this.clock.now();
    }

    if (msg.agent !== MONITOR_AGENT_NAME) {
      this.lastActivityAt = this.clock.now();
      this.lastStallAlertSeq = undefined;
    }

    for (const member of this.members.values()) {
      if (member.name === msg.agent) continue;
      if (member.state !== "waiting" && member.state !== "stopped") continue;
      if (this.activeWaiters.has(member.name)) continue;

      if (member.role === "coordinator") {
        const mentionsCoordinator = matchesMemberMention(msg.mentions, COORDINATOR_NAME);
        if (mentionsCoordinator || msg.channelMentions.length > 0) {
          this.onWakeCoordinator?.([msg]);
        }
        continue;
      }

      if (this.doesMessageWakeMember(msg, member)) {
        const unread = this.board.read({
          member: member.name,
          subscribedChannels: member.channels,
          since: member.lastReadSeq,
          limit: 100,
        });
        const maxSeq = unread.at(-1)?.seq ?? msg.seq;
        if (maxSeq > member.lastReadSeq) member.lastReadSeq = maxSeq;
        member.state = "working";
        member.parkedOn = undefined;
        const wakeText = formatBoardMessages(unread.length > 0 ? unread : [msg]);
        void this.wakeWorker(
          member,
          `New board messages:\n${wakeText}`,
          { lane: member.lane, modelId: member.model },
          unread.length > 0 ? unread : [msg],
        ).catch((error) => {
          this.onNotice?.(
            `Failed to wake swarm worker "${member.name}": ${error instanceof Error ? error.message : String(error)}`,
          );
          if (member.state !== "killed") {
            member.state = "stopped";
            this.saveState();
            this.emitChange();
          }
        });
      }
    }
  }

  private doesMessageWakeMember(msg: SwarmBoardMessage, member: SwarmMember): boolean {
    if (matchesMemberMention(msg.mentions, member.name, member.groupPrefix)) return true;
    if (msg.channelMentions.some((ch) => member.channels.includes(ch))) return true;
    if (member.parkedOn && !member.parkedOn.mentionsOnly) {
      return msg.channel === DEFAULT_SWARM_CHANNEL || member.channels.includes(msg.channel);
    }
    return false;
  }

  private async launchWorker(member: SwarmMember, launch: SwarmWorkerLaunch): Promise<void> {
    if (this.spawnWorkerFn) {
      const handle = await this.spawnWorkerFn(launch);
      member.agentId = handle.agentId ?? member.agentId;
      member.sessionId = handle.sessionId ?? member.sessionId;
      this.handles.set(member.name, handle);
      this.trackWorkerFinish(member, handle);
      return;
    }

    if (this.agentManager) {
      const ownerId =
        member.addedBy === COORDINATOR_NAME
          ? "main"
          : (this.members.get(member.addedBy)?.agentId ?? "main");
      const laneSpec = launch.target.lane.includes(":")
        ? launch.target.lane
        : `${launch.target.lane}:${launch.target.modelId}`;
      const agentView = await this.agentManager.start(
        { id: ownerId, depth: 0 },
        {
          description: `swarm:${member.name}`,
          prompt: launch.prompt,
          lane: laneSpec,
          projectRoot: launch.projectRoot,
          ...(launch.sessionId ? { sessionId: launch.sessionId } : {}),
        },
      );
      member.agentId = agentView.id;
      member.sessionId = agentView.sessionId;
      const handle = this.wrapAgentHandle(agentView.id, agentView.sessionId);
      this.handles.set(member.name, handle);
      this.trackWorkerFinish(member, handle);
      return;
    }

    // No runner configured: leave member ready/waiting on the board.
    member.state = "waiting";
  }

  private async wakeWorker(
    member: SwarmMember,
    message: string,
    target: SwarmTarget,
    unreadMessages: readonly SwarmBoardMessage[],
  ): Promise<void> {
    const existingHandle = this.handles.get(member.name);
    if (existingHandle?.wake) {
      if (existingHandle.switchTarget) {
        await existingHandle.switchTarget(target);
      }
      await existingHandle.wake(message, target);
      this.trackWorkerFinish(member, existingHandle);
      return;
    }

    if (this.agentManager && member.agentId && this.agentManager.find(member.agentId)) {
      await this.agentManager.switchTarget(member.agentId, target);
      await this.agentManager.wake(member.agentId, message, {
        source: "swarm-board",
        title: `Swarm update for ${member.name}`,
        projectRoot: member.worktree?.path ?? this.store.projectRoot,
        target,
      });
      const handle = this.wrapAgentHandle(member.agentId, member.sessionId);
      this.handles.set(member.name, handle);
      this.trackWorkerFinish(member, handle);
      return;
    }

    const prompt = [buildWorkerGuidance(member), "", message].join("\n");
    await this.launchWorker(member, {
      member: cloneMember(member),
      prompt,
      brief: message,
      projectRoot: member.worktree?.path ?? this.store.projectRoot,
      ...(member.sessionId ? { sessionId: member.sessionId } : {}),
      target,
      isRevival: true,
      unreadMessages,
    });
  }

  private wrapAgentHandle(agentId: string, sessionId?: string): SwarmWorkerHandle {
    const manager = this.agentManager!;
    const handle: SwarmWorkerHandle = {
      agentId,
      sessionId,
      finished: manager.wait(SWARM_WATCHER_SEAT, [agentId]).then(() => undefined),
      abort: async () => {
        await manager.stop(agentId);
      },
      wake: async (message, target) => {
        await manager.wake(agentId, message, {
          source: "swarm-board",
          title: "Swarm update",
          ...(target ? { target } : {}),
        });
        handle.finished = manager.wait(SWARM_WATCHER_SEAT, [agentId]).then(() => undefined);
      },
      switchTarget: async (target) => {
        await manager.switchTarget(agentId, target);
      },
      park: () => manager.park(agentId),
      unpark: () => manager.unpark(agentId),
    };
    return handle;
  }

  private trackWorkerFinish(member: SwarmMember, handle: SwarmWorkerHandle): void {
    void handle.finished
      .then(() => {
        if (this.closed || member.state === "killed" || this.switchingWorkers.has(member.name)) {
          return;
        }
        if (this.handles.get(member.name) !== handle) return;
        member.state = "waiting";
        member.parkedOn = undefined;
        this.lastActivityAt = this.clock.now();
        this.saveState();
        this.emitChange();
      })
      .catch((error) => {
        if (this.closed || member.state === "killed" || this.switchingWorkers.has(member.name)) {
          return;
        }
        this.onNotice?.(
          `Swarm worker "${member.name}" ended with error: ${error instanceof Error ? error.message : String(error)}`,
        );
        member.state = "stopped";
        member.parkedOn = undefined;
        this.lastActivityAt = this.clock.now();
        this.saveState();
        this.emitChange();
      });
  }

  private resolveSwitchTargets(actor: SwarmMember, rawName?: string): SwarmMember[] {
    const name = rawName?.trim();
    if (!name || name === COORDINATOR_NAME) {
      return [this.requireMember(COORDINATOR_NAME)];
    }
    if (name === "all") {
      return [...this.members.values()].filter(
        (m) =>
          m.role === "worker" &&
          m.state !== "killed" &&
          (actor.role === "coordinator" || m.addedBy === actor.name),
      );
    }
    const exact = this.members.get(name);
    if (exact) return [exact];

    const group = [...this.members.values()].filter(
      (m) => m.groupPrefix === name && m.state !== "killed",
    );
    if (group.length > 0) return group;

    throw new Error(`Unknown swarm member or group: "${name}"`);
  }

  private resolveKillTargets(name: string): SwarmMember[] {
    const exact = this.members.get(name);
    if (exact) {
      if (exact.state === "killed") {
        throw new Error(`Swarm worker "${name}" is already killed`);
      }
      return [exact];
    }
    return [...this.members.values()].filter(
      (m) => m.groupPrefix === name && m.state !== "killed",
    );
  }

  private async resolveTarget(
    lane: string | undefined,
    model: string | undefined,
    current: SwarmTarget,
  ): Promise<SwarmTarget> {
    if (this.resolveTargetFn) {
      return await this.resolveTargetFn({ lane, model, current });
    }
    return {
      lane: lane?.trim() || current.lane,
      modelId: model?.trim() || current.modelId,
    };
  }

  private lookupMemberStore(
    member: SwarmMember,
  ): Pick<SessionStore, "sessionId" | "sessionDir" | "projectRoot"> | undefined {
    const injected = this.resolveMemberStoreFn?.(cloneMember(member));
    if (injected) return injected;
    if (member.role === "coordinator") return this.store;
    if (!member.sessionId) return undefined;
    const sessionDir = path.join(path.dirname(this.store.sessionDir), member.sessionId);
    if (!existsSync(path.join(sessionDir, "session.jsonl"))) return undefined;
    return {
      sessionId: member.sessionId,
      sessionDir,
      projectRoot: member.worktree?.path ?? this.store.projectRoot,
    };
  }

  private syncMemberChannels(member: SwarmMember): void {
    const subscribed: string[] = [];
    for (const ch of this.board.listChannels()) {
      if (ch.name === DEFAULT_SWARM_CHANNEL) continue;
      if (ch.subscribers.includes(member.name)) {
        subscribed.push(ch.name);
      }
    }
    member.channels = subscribed;
  }

  private assertCanManageMember(actor: SwarmMember, target: SwarmMember, action: string): void {
    if (actor.role === "coordinator") return;
    if (target.name === actor.name || target.addedBy === actor.name) return;
    throw new Error(
      `Worker "${actor.name}" cannot ${action} "${target.name}" (only itself or helpers it added)`,
    );
  }

  private extractQuickMentions(text: string): string[] {
    const found: string[] = [];
    const regex = /(?<!\w)@([a-z0-9][a-z0-9_-]{0,23})(?![a-z0-9_-])/gi;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      found.push(match[1]!.toLowerCase());
    }
    return found;
  }

  private requireActive(): void {
    if (!this.active) {
      throw new Error("Swarm is not active");
    }
  }

  private requireMember(name: string): SwarmMember {
    const member = this.members.get(name.trim());
    if (!member) {
      throw new Error(`Unknown swarm member: "${name}"`);
    }
    return member;
  }

  private requireLiveMember(name: string): SwarmMember {
    const member = this.requireMember(name);
    if (member.state === "killed") {
      throw new Error(`Swarm member "${name}" has been killed`);
    }
    return member;
  }

  private startStallTimer(): void {
    if (!this.enableStallTimer || this.stallTimer !== undefined) return;
    this.stallTimer = setInterval(() => {
      try {
        this.checkStall();
      } catch (error) {
        this.onNotice?.(
          `Swarm stall monitor error: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }, this.stallCheckIntervalMs);
    this.stallTimer.unref?.();
  }

  private stopStallTimer(): void {
    if (this.stallTimer !== undefined) {
      clearInterval(this.stallTimer);
      this.stallTimer = undefined;
    }
  }

  private emitChange(): void {
    this.onChange?.(this.status());
  }

  private loadState(): void {
    if (!existsSync(this.statePath)) return;
    chmodSync(this.statePath, 0o600);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.statePath, "utf8"));
    } catch {
      this.onNotice?.(`Ignoring corrupt ${SWARM_STATE_FILENAME}; starting fresh swarm state`);
      return;
    }
    if (typeof raw !== "object" || raw === null) return;
    const data = raw as Partial<SwarmPersistedState>;
    if (typeof data.active === "boolean") this.active = data.active;
    if (typeof data.title === "string" && data.title.trim().length > 0) this.title = data.title;
    if (typeof data.monitorEnabled === "boolean") this.monitorEnabled = data.monitorEnabled;
    if (typeof data.lastStallAlertAt === "number") this.lastStallAlertAt = data.lastStallAlertAt;
    if (typeof data.lastStallAlertSeq === "number") this.lastStallAlertSeq = data.lastStallAlertSeq;
    if (typeof data.updatedAt === "string") {
      const parsed = Date.parse(data.updatedAt);
      if (Number.isFinite(parsed)) this.lastActivityAt = parsed;
    }
    if (Array.isArray(data.members)) {
      for (const entry of data.members) {
        if (!entry || typeof entry.name !== "string") continue;
        // On reload, any previously working/waiting member is not loaded in memory yet -> "stopped".
        const state: SwarmMemberState =
          entry.state === "killed" ? "killed" : "stopped";
        const member: SwarmMember = {
          name: entry.name,
          role: entry.role === "coordinator" ? "coordinator" : "worker",
          state,
          lane: typeof entry.lane === "string" ? entry.lane : "default",
          model: typeof entry.model === "string" ? entry.model : "default",
          channels: Array.isArray(entry.channels) ? normalizeChannelList(entry.channels) : [],
          lastReadSeq: typeof entry.lastReadSeq === "number" ? entry.lastReadSeq : 0,
          ...(typeof entry.lastPostSeq === "number" ? { lastPostSeq: entry.lastPostSeq } : {}),
          ...(typeof entry.lastPostTime === "number" ? { lastPostTime: entry.lastPostTime } : {}),
          workspaceMode: entry.workspaceMode === "share" ? "share" : "inherit",
          ...(entry.worktree ? { worktree: { ...entry.worktree } } : {}),
          addedBy: typeof entry.addedBy === "string" ? entry.addedBy : COORDINATOR_NAME,
          ...(typeof entry.agentId === "string" ? { agentId: entry.agentId } : {}),
          ...(typeof entry.sessionId === "string" ? { sessionId: entry.sessionId } : {}),
          ...(typeof entry.groupPrefix === "string" ? { groupPrefix: entry.groupPrefix } : {}),
        };
        this.members.set(member.name, member);
      }
    }
  }

  private saveState(): void {
    const payload: SwarmPersistedState = {
      version: 1,
      active: this.active,
      title: this.title,
      members: [...this.members.values()].map(cloneMember),
      monitorEnabled: this.monitorEnabled,
      updatedAt: new Date(this.clock.now()).toISOString(),
      ...(this.lastStallAlertAt !== undefined ? { lastStallAlertAt: this.lastStallAlertAt } : {}),
      ...(this.lastStallAlertSeq !== undefined ? { lastStallAlertSeq: this.lastStallAlertSeq } : {}),
    };
    writeAtomic(this.statePath, `${JSON.stringify(payload, null, 2)}\n`, this.fsyncEnabled);
  }
}
