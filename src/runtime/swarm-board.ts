import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { systemClock, type Clock } from "../core/types.js";

export const DEFAULT_SWARM_CHANNEL = "main";
export const SWARM_BOARD_FILENAME = "swarm-board.jsonl";
export const SWARM_CHANNELS_FILENAME = "swarm-channels.json";
export const SWARM_CHANNEL_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const SWARM_MENTION_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/;

const RESERVED_CHANNEL_NAMES: ReadonlySet<string> = new Set(["*", "all"]);
const DEFAULT_READ_LIMIT = 20;
const NEWLINE_BYTE = 0x0a;
const CHANNELS_FILE_VERSION = 1;

const MEMBER_MENTION_REGEX = /(?<!\w)@([a-z0-9][a-z0-9_-]{0,23})(?![a-z0-9_-])/gi;
const CHANNEL_MENTION_REGEX = /(?<!\w)@#([a-z0-9][a-z0-9_-]{0,23})(?![a-z0-9_-])/gi;

export interface SwarmBoardMessage {
  seq: number;
  ts: string;
  channel: string;
  agent: string;
  text: string;
  mentions: string[];
  channelMentions: string[];
}

export interface SwarmChannel {
  name: string;
  topic: string;
  createdBy: string;
  createdAt: string;
  subscribers: string[];
  archived: boolean;
}

export interface SwarmBoardReadOptions {
  member?: string;
  subscribedChannels?: readonly string[];
  isPrivileged?: boolean;
  channel?: string;
  since?: number;
  limit?: number;
  seqs?: readonly number[];
}

export interface SwarmWaitOptions {
  member: string;
  since: number;
  mentionsOnly?: boolean;
  subscribedChannels?: readonly string[];
  isPrivileged?: boolean;
  groupPrefix?: string;
  signal?: AbortSignal;
}

export interface SwarmBoardOptions {
  sessionDir: string;
  clock?: Clock;
  fsync?: boolean;
  onNotice?: (notice: string) => void;
}

export interface CreateSwarmChannelInput {
  name: string;
  topic?: string;
  createdBy: string;
}

export interface PostSwarmMessageInput {
  agent: string;
  text: string;
  channel?: string;
}

export interface ParsedBoardMentions {
  mentions: string[];
  channelMentions: string[];
}

export class SwarmBoardCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SwarmBoardCorruptError";
  }
}

interface ChannelsFileShape {
  version: number;
  channels: SwarmChannel[];
}

interface Waiter {
  options: SwarmWaitOptions;
  member: string;
  groupPrefix: string | undefined;
  mentionsOnly: boolean;
  explicitSubscribed: Set<string> | undefined;
  resolve: () => void;
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase();
}

function cloneMessage(msg: SwarmBoardMessage): SwarmBoardMessage {
  return {
    seq: msg.seq,
    ts: msg.ts,
    channel: msg.channel,
    agent: msg.agent,
    text: msg.text,
    mentions: [...msg.mentions],
    channelMentions: [...msg.channelMentions],
  };
}

function cloneChannel(channel: SwarmChannel): SwarmChannel {
  return {
    name: channel.name,
    topic: channel.topic,
    createdBy: channel.createdBy,
    createdAt: channel.createdAt,
    subscribers: [...channel.subscribers],
    archived: channel.archived,
  };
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

function extractUniqueMatches(text: string, regex: RegExp): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const value = match[1]!.toLowerCase();
    if (!seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}

export function parseBoardMentions(text: string): ParsedBoardMentions {
  return {
    mentions: extractUniqueMatches(text, MEMBER_MENTION_REGEX),
    channelMentions: extractUniqueMatches(text, CHANNEL_MENTION_REGEX),
  };
}

export function matchesMemberMention(
  mentions: readonly string[],
  memberName: string,
  groupPrefix?: string,
): boolean {
  const normalizedMember = normalizeName(memberName);
  const normalizedPrefix = groupPrefix !== undefined ? normalizeName(groupPrefix) : "";
  for (const raw of mentions) {
    const mention = raw.toLowerCase();
    if (mention === "all") return true;
    if (normalizedMember.length > 0 && mention === normalizedMember) return true;
    if (normalizedPrefix.length > 0 && mention === normalizedPrefix) return true;
  }
  return false;
}

function validateChannelName(name: string): void {
  if (RESERVED_CHANNEL_NAMES.has(name)) {
    throw new Error(`Channel name "${name}" is reserved`);
  }
  if (!SWARM_CHANNEL_NAME_PATTERN.test(name)) {
    throw new Error(
      `Invalid channel name "${name}": must match ${SWARM_CHANNEL_NAME_PATTERN.source}`,
    );
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parseBoardLine(line: string, lineNumber: number, lastSeq: number): SwarmBoardMessage {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new SwarmBoardCorruptError(`${SWARM_BOARD_FILENAME} line ${lineNumber} is not valid JSON`);
  }
  if (typeof raw !== "object" || raw === null) {
    throw new SwarmBoardCorruptError(
      `${SWARM_BOARD_FILENAME} line ${lineNumber} is not a JSON object`,
    );
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.seq !== "number" || !Number.isInteger(obj.seq) || obj.seq <= lastSeq) {
    throw new SwarmBoardCorruptError(
      `${SWARM_BOARD_FILENAME} line ${lineNumber} has non-monotonic seq`,
    );
  }
  if (typeof obj.ts !== "string" || typeof obj.agent !== "string" || typeof obj.text !== "string") {
    throw new SwarmBoardCorruptError(
      `${SWARM_BOARD_FILENAME} line ${lineNumber} is missing required string fields`,
    );
  }
  const channel = typeof obj.channel === "string" ? obj.channel : DEFAULT_SWARM_CHANNEL;
  const mentions = isStringArray(obj.mentions) ? [...obj.mentions] : [];
  const channelMentions = isStringArray(obj.channelMentions) ? [...obj.channelMentions] : [];
  return {
    seq: obj.seq,
    ts: obj.ts,
    channel,
    agent: obj.agent,
    text: obj.text,
    mentions,
    channelMentions,
  };
}

function parseChannelsFile(content: string): SwarmChannel[] {
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    throw new SwarmBoardCorruptError(`${SWARM_CHANNELS_FILENAME} is not valid JSON`);
  }
  if (typeof raw !== "object" || raw === null) {
    throw new SwarmBoardCorruptError(`${SWARM_CHANNELS_FILENAME} must be a JSON object`);
  }
  const shape = raw as { channels?: unknown };
  if (!Array.isArray(shape.channels)) {
    throw new SwarmBoardCorruptError(`${SWARM_CHANNELS_FILENAME} is missing channels array`);
  }
  const channels: SwarmChannel[] = [];
  for (const entry of shape.channels as unknown[]) {
    if (typeof entry !== "object" || entry === null) {
      throw new SwarmBoardCorruptError(`${SWARM_CHANNELS_FILENAME} contains invalid channel entry`);
    }
    const ch = entry as Record<string, unknown>;
    if (
      typeof ch.name !== "string" ||
      typeof ch.topic !== "string" ||
      typeof ch.createdBy !== "string" ||
      typeof ch.createdAt !== "string" ||
      !isStringArray(ch.subscribers) ||
      typeof ch.archived !== "boolean"
    ) {
      throw new SwarmBoardCorruptError(`${SWARM_CHANNELS_FILENAME} contains malformed channel entry`);
    }
    if (ch.name === DEFAULT_SWARM_CHANNEL && ch.archived) {
      throw new SwarmBoardCorruptError(
        `${SWARM_CHANNELS_FILENAME}: default channel "${DEFAULT_SWARM_CHANNEL}" cannot be archived`,
      );
    }
    channels.push({
      name: ch.name,
      topic: ch.topic,
      createdBy: ch.createdBy,
      createdAt: ch.createdAt,
      subscribers: ch.subscribers.map(normalizeName),
      archived: ch.archived,
    });
  }
  return channels;
}

export class SwarmBoard {
  readonly sessionDir: string;
  readonly boardPath: string;
  readonly channelsPath: string;
  readonly recoveryNotices: string[] = [];

  private readonly clock: Clock;
  private readonly fsyncEnabled: boolean;
  private readonly onNotice: ((notice: string) => void) | undefined;
  private readonly channels = new Map<string, SwarmChannel>();
  private readonly waiters = new Set<Waiter>();
  private readonly listeners = new Set<(msg: SwarmBoardMessage) => void>();
  private messages: SwarmBoardMessage[] = [];
  private boardSize = 0;

  constructor(options: SwarmBoardOptions) {
    this.sessionDir = path.resolve(options.sessionDir);
    this.boardPath = path.join(this.sessionDir, SWARM_BOARD_FILENAME);
    this.channelsPath = path.join(this.sessionDir, SWARM_CHANNELS_FILENAME);
    this.clock = options.clock ?? systemClock;
    this.fsyncEnabled = options.fsync ?? true;
    this.onNotice = options.onNotice;

    mkdirSync(this.sessionDir, { recursive: true, mode: 0o700 });
    this.loadChannels();
    this.loadBoard();
  }

  headSeq(): number {
    return this.messages.at(-1)?.seq ?? 0;
  }

  createChannel(input: CreateSwarmChannelInput): SwarmChannel {
    const { name } = input;
    validateChannelName(name);
    if (this.channels.has(name)) {
      throw new Error(`Channel "${name}" already exists`);
    }
    const createdBy = input.createdBy.trim();
    if (createdBy.length === 0) {
      throw new Error("Channel createdBy must not be empty");
    }
    const channel: SwarmChannel = {
      name,
      topic: input.topic ?? "",
      createdBy,
      createdAt: new Date(this.clock.now()).toISOString(),
      subscribers: [],
      archived: false,
    };
    this.channels.set(name, channel);
    try {
      this.saveChannels();
    } catch (error) {
      this.channels.delete(name);
      throw error;
    }
    return cloneChannel(channel);
  }

  subscribe(channel: string, member: string): SwarmChannel {
    const existing = this.requireChannel(channel);
    const normalizedMember = normalizeName(member);
    if (normalizedMember.length === 0) {
      throw new Error("Member name must not be empty");
    }
    if (!existing.subscribers.includes(normalizedMember)) {
      existing.subscribers.push(normalizedMember);
      try {
        this.saveChannels();
      } catch (error) {
        existing.subscribers.pop();
        throw error;
      }
    }
    return cloneChannel(existing);
  }

  unsubscribe(channel: string, member: string): SwarmChannel {
    if (channel === DEFAULT_SWARM_CHANNEL) {
      throw new Error(`Cannot unsubscribe from default channel "${DEFAULT_SWARM_CHANNEL}"`);
    }
    const existing = this.requireChannel(channel);
    const normalizedMember = normalizeName(member);
    const index = existing.subscribers.indexOf(normalizedMember);
    if (index !== -1) {
      existing.subscribers.splice(index, 1);
      try {
        this.saveChannels();
      } catch (error) {
        existing.subscribers.splice(index, 0, normalizedMember);
        throw error;
      }
    }
    return cloneChannel(existing);
  }

  archiveChannel(channel: string): SwarmChannel {
    if (channel === DEFAULT_SWARM_CHANNEL) {
      throw new Error(`Cannot archive default channel "${DEFAULT_SWARM_CHANNEL}"`);
    }
    const existing = this.requireChannel(channel);
    if (!existing.archived) {
      existing.archived = true;
      try {
        this.saveChannels();
      } catch (error) {
        existing.archived = false;
        throw error;
      }
    }
    return cloneChannel(existing);
  }

  listChannels(): SwarmChannel[] {
    return [...this.channels.values()].map(cloneChannel);
  }

  getChannel(name: string): SwarmChannel | undefined {
    const channel = this.channels.get(name);
    return channel ? cloneChannel(channel) : undefined;
  }

  post(input: PostSwarmMessageInput): SwarmBoardMessage {
    const agent = input.agent.trim();
    if (agent.length === 0) {
      throw new Error("Message agent must not be empty");
    }
    const channelName = input.channel ?? DEFAULT_SWARM_CHANNEL;
    const channel = this.channels.get(channelName);
    if (!channel) {
      throw new Error(`Unknown swarm channel: "${channelName}"`);
    }
    if (channel.archived) {
      throw new Error(`Swarm channel "${channelName}" is archived and cannot accept new posts`);
    }
    const { mentions, channelMentions } = parseBoardMentions(input.text);
    if (channelMentions.includes(DEFAULT_SWARM_CHANNEL)) {
      throw new Error(
        `Cannot mention @#${DEFAULT_SWARM_CHANNEL}; use @all to notify everyone in the swarm`,
      );
    }

    const msg: SwarmBoardMessage = {
      seq: this.headSeq() + 1,
      ts: new Date(this.clock.now()).toISOString(),
      channel: channelName,
      agent,
      text: input.text,
      mentions,
      channelMentions,
    };

    const bytes = Buffer.from(`${JSON.stringify(msg)}\n`, "utf8");
    const fd = openSync(this.boardPath, "a+", 0o600);
    try {
      writeFully(fd, bytes);
      if (this.fsyncEnabled) fsyncSync(fd);
    } catch (error) {
      try {
        ftruncateSync(fd, this.boardSize);
      } catch {
        // Ignore rollback truncate errors so the original write error surfaces.
      }
      throw error;
    } finally {
      closeSync(fd);
    }

    this.boardSize += bytes.length;
    this.messages.push(msg);

    for (const waiter of [...this.waiters]) {
      if (!this.waiters.has(waiter)) continue;
      const subscribed = this.resolveSubscribedSet(waiter.member, waiter.explicitSubscribed);
      if (this.doesMessageWake(msg, waiter.member, waiter.mentionsOnly, subscribed, waiter.options.isPrivileged, waiter.groupPrefix)) {
        waiter.resolve();
      }
    }

    for (const listener of [...this.listeners]) {
      listener(cloneMessage(msg));
    }

    return cloneMessage(msg);
  }

  read(options: SwarmBoardReadOptions = {}): SwarmBoardMessage[] {
    const member = options.member !== undefined ? normalizeName(options.member) : undefined;
    const explicitSubscribed =
      options.subscribedChannels !== undefined
        ? new Set(options.subscribedChannels.map(normalizeName))
        : undefined;
    const subscribed = this.resolveSubscribedSet(member, explicitSubscribed);
    const isPrivileged = options.isPrivileged === true;
    const requestedChannel = options.channel;

    const visible = this.messages.filter((msg) =>
      this.isMessageVisible(msg, {
        member,
        subscribed,
        isPrivileged,
        channel: requestedChannel,
        groupPrefix: undefined,
      }),
    );

    if (options.seqs !== undefined) {
      const wanted = new Set(options.seqs);
      return visible.filter((msg) => wanted.has(msg.seq)).map(cloneMessage);
    }

    const limit = options.limit ?? DEFAULT_READ_LIMIT;
    if (limit <= 0) return [];

    if (options.since !== undefined) {
      const since = options.since;
      return visible
        .filter((msg) => msg.seq > since)
        .slice(0, limit)
        .map(cloneMessage);
    }

    return visible.slice(-limit).map(cloneMessage);
  }

  onPost(listener: (msg: SwarmBoardMessage) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  waitForMessage(options: SwarmWaitOptions): Promise<SwarmBoardMessage[]> {
    const member = normalizeName(options.member);
    if (member.length === 0) {
      return Promise.reject(new Error("Waiter member name must not be empty"));
    }
    const groupPrefix =
      options.groupPrefix !== undefined ? normalizeName(options.groupPrefix) : undefined;
    const mentionsOnly = options.mentionsOnly ?? true;
    const explicitSubscribed =
      options.subscribedChannels !== undefined
        ? new Set(options.subscribedChannels.map(normalizeName))
        : undefined;
    const subscribed = this.resolveSubscribedSet(member, explicitSubscribed);
    const isPrivileged = options.isPrivileged === true;

    const hasExistingMatch = this.messages.some(
      (msg) =>
        msg.seq > options.since &&
        this.doesMessageWake(msg, member, mentionsOnly, subscribed, isPrivileged, groupPrefix),
    );
    if (hasExistingMatch) {
      return Promise.resolve(this.visibleAfter(options.since, member, subscribed, isPrivileged, groupPrefix));
    }

    if (options.signal?.aborted) {
      return Promise.resolve([]);
    }

    return new Promise<SwarmBoardMessage[]>((resolve) => {
      const { signal } = options;
      const cleanup = (): void => {
        this.waiters.delete(waiter);
        signal?.removeEventListener("abort", onAbort);
      };
      const onWake = (): void => {
        cleanup();
        const latestSubscribed = this.resolveSubscribedSet(member, explicitSubscribed);
        resolve(this.visibleAfter(options.since, member, latestSubscribed, isPrivileged, groupPrefix));
      };
      const onAbort = (): void => {
        cleanup();
        resolve([]);
      };
      const waiter: Waiter = {
        options,
        member,
        groupPrefix,
        mentionsOnly,
        explicitSubscribed,
        resolve: onWake,
      };
      this.waiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private visibleAfter(
    since: number,
    member: string,
    subscribed: ReadonlySet<string>,
    isPrivileged: boolean,
    groupPrefix: string | undefined,
  ): SwarmBoardMessage[] {
    return this.messages
      .filter(
        (msg) =>
          msg.seq > since &&
          this.isMessageVisible(msg, {
            member,
            subscribed,
            isPrivileged,
            channel: undefined,
            groupPrefix,
          }),
      )
      .map(cloneMessage);
  }

  private isMessageVisible(
    msg: SwarmBoardMessage,
    scope: {
      member: string | undefined;
      subscribed: ReadonlySet<string>;
      isPrivileged: boolean;
      channel: string | undefined;
      groupPrefix: string | undefined;
    },
  ): boolean {
    if (scope.isPrivileged || scope.channel === "*") {
      if (scope.channel !== undefined && scope.channel !== "*") {
        return msg.channel === scope.channel;
      }
      return true;
    }
    if (scope.channel !== undefined) {
      return msg.channel === scope.channel;
    }
    if (msg.channel === DEFAULT_SWARM_CHANNEL || scope.subscribed.has(msg.channel)) {
      return true;
    }
    if (scope.member && matchesMemberMention(msg.mentions, scope.member, scope.groupPrefix)) {
      return true;
    }
    if (msg.channelMentions.some((ch) => scope.subscribed.has(ch))) {
      return true;
    }
    return false;
  }

  private doesMessageWake(
    msg: SwarmBoardMessage,
    member: string,
    mentionsOnly: boolean,
    subscribed: ReadonlySet<string>,
    isPrivileged: boolean | undefined,
    groupPrefix: string | undefined,
  ): boolean {
    if (normalizeName(msg.agent) === member) return false;

    if (matchesMemberMention(msg.mentions, member, groupPrefix)) return true;
    if (isPrivileged && msg.channelMentions.length > 0) return true;
    if (msg.channelMentions.some((ch) => subscribed.has(ch))) return true;

    if (!mentionsOnly) {
      if (isPrivileged) return true;
      if (msg.channel === DEFAULT_SWARM_CHANNEL || subscribed.has(msg.channel)) return true;
    }
    return false;
  }

  private resolveSubscribedSet(
    member: string | undefined,
    explicit: ReadonlySet<string> | undefined,
  ): Set<string> {
    if (explicit !== undefined) return new Set(explicit);
    const result = new Set<string>();
    if (!member) return result;
    for (const channel of this.channels.values()) {
      if (channel.name !== DEFAULT_SWARM_CHANNEL && channel.subscribers.includes(member)) {
        result.add(channel.name);
      }
    }
    return result;
  }

  private requireChannel(name: string): SwarmChannel {
    const channel = this.channels.get(name);
    if (!channel) {
      throw new Error(`Unknown swarm channel: "${name}"`);
    }
    return channel;
  }

  private notice(message: string): void {
    this.recoveryNotices.push(message);
    this.onNotice?.(message);
  }

  private loadChannels(): void {
    if (existsSync(this.channelsPath)) {
      chmodSync(this.channelsPath, 0o600);
      const parsed = parseChannelsFile(readFileSync(this.channelsPath, "utf8"));
      for (const ch of parsed) this.channels.set(ch.name, ch);
      if (!this.channels.has(DEFAULT_SWARM_CHANNEL)) {
        this.channels.set(DEFAULT_SWARM_CHANNEL, this.makeDefaultChannel());
        this.saveChannels();
      }
      return;
    }
    this.channels.set(DEFAULT_SWARM_CHANNEL, this.makeDefaultChannel());
    this.saveChannels();
  }

  private makeDefaultChannel(): SwarmChannel {
    return {
      name: DEFAULT_SWARM_CHANNEL,
      topic: "Default swarm channel",
      createdBy: "system",
      createdAt: new Date(this.clock.now()).toISOString(),
      subscribers: [],
      archived: false,
    };
  }

  private saveChannels(): void {
    const payload: ChannelsFileShape = {
      version: CHANNELS_FILE_VERSION,
      channels: [...this.channels.values()],
    };
    writeAtomic(this.channelsPath, `${JSON.stringify(payload, null, 2)}\n`, this.fsyncEnabled);
  }

  private loadBoard(): void {
    const fd = openSync(this.boardPath, "a+", 0o600);
    try {
      chmodSync(this.boardPath, 0o600);
      let bytes = readFileSync(this.boardPath);
      if (bytes.length > 0 && bytes[bytes.length - 1] !== NEWLINE_BYTE) {
        const keep = bytes.lastIndexOf(NEWLINE_BYTE) + 1;
        ftruncateSync(fd, keep);
        if (this.fsyncEnabled) fsyncSync(fd);
        this.notice(
          `Recovered ${SWARM_BOARD_FILENAME}: truncated ${bytes.length - keep} bytes of an unterminated final line`,
        );
        bytes = bytes.subarray(0, keep);
      }

      const records: SwarmBoardMessage[] = [];
      let lastSeq = 0;
      if (bytes.length > 0) {
        const lines = bytes.toString("utf8").split("\n");
        lines.pop();
        for (let i = 0; i < lines.length; i += 1) {
          const parsed = parseBoardLine(lines[i]!, i + 1, lastSeq);
          lastSeq = parsed.seq;
          records.push(parsed);
        }
      }
      this.messages = records;
      this.boardSize = bytes.length;
    } finally {
      closeSync(fd);
    }
  }
}
