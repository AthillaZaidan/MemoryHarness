import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readdirSync, readSync, writeSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  objectSchema,
  readOptionalInteger,
  readOptionalText,
  readTextArgument,
  type HarnessTool,
} from "../api-lane/toolset.js";
import type { ShellHandOff, ToolExecution } from "../api-lane/tools.js";
import { wrapSandboxedCommand, type SandboxMode } from "../core/sandbox.js";
import { createUnattendedShellEnv } from "../core/shell-env.js";
import { registerChildProcess, unregisterChildProcess } from "../core/process-registry.js";
import type { NoticeBoard } from "./notices.js";

const MAX_JOBS = 16;
const MAX_LOG_BYTES = 20 * 1024 * 1024;
const TAIL_BYTES = 64 * 1024;
const MAX_READ_BYTES = 256 * 1024;
const STOP_GRACE_MS = 2_000;
const EARLY_EXIT_MS = 1_000;
const DEFAULT_WAIT_MS = 30_000;
const MAX_WAIT_MS = 120_000;
const NOTICE_LINES = 15;

export type ShellJobStatus = "running" | "exited" | "stopped";

export interface ShellJobView {
  id: string;
  command: string;
  status: ShellJobStatus;
  exitCode: number | null;
  startedAt: number;
  endedAt: number | undefined;
  logPath: string;
}

export interface BackgroundShellsOptions {
  cwd: string;
  logDir: string;
  notices: NoticeBoard;
  env?: NodeJS.ProcessEnv;
  sandboxMode?: SandboxMode;
  sandboxExtraWritePaths?: readonly string[];
  now?: () => number;
  earlyExitMs?: number;
  onExit?: (job: ShellJobView) => void;
}

export interface AdoptedShell {
  child: ChildProcess;
  output: Buffer;
  startedAt: number;
}

class ShellJob implements ShellJobView {
  readonly id: string;
  readonly command: string;
  readonly logPath: string;
  readonly startedAt: number;
  status: ShellJobStatus = "running";
  exitCode: number | null = null;
  endedAt: number | undefined;
  isAnnounced = false;
  isUserLed = false;
  readonly closed: Promise<void>;
  private readonly child: ChildProcess;
  private readonly fd: number;
  private readonly now: () => number;
  private readonly watchers = new Set<() => void>();
  private written = 0;
  private readOffset = 0;
  private dropped = 0;
  private tail = Buffer.alloc(0);

  constructor(id: string, command: string, options: BackgroundShellsOptions, adopted?: AdoptedShell) {
    this.id = id;
    this.command = command;
    this.now = options.now ?? Date.now;
    this.startedAt = adopted?.startedAt ?? this.now();
    this.logPath = path.join(options.logDir, `${id}.log`);
    const shellEnv = createUnattendedShellEnv(options.env ?? process.env);
    const wrapped = adopted
      ? undefined
      : wrapSandboxedCommand(command, {
          mode: options.sandboxMode ?? "off",
          workspaceRoot: options.cwd,
          cwd: options.cwd,
          env: shellEnv,
          extraWritePaths: options.sandboxExtraWritePaths,
        });
    mkdirSync(options.logDir, { recursive: true, mode: 0o700 });
    this.fd = openSync(this.logPath, "w+", 0o600);
    this.child =
      adopted?.child ??
      spawn(wrapped!.file, wrapped!.args, {
        cwd: options.cwd,
        env: shellEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    registerChildProcess(this.child.pid);
    if (adopted) this.append(adopted.output);
    this.child.stdout!.on("data", (chunk: Buffer) => this.append(chunk));
    this.child.stderr!.on("data", (chunk: Buffer) => this.append(chunk));
    this.closed = new Promise((resolve) => {
      const finish = (exitCode: number | null): void => {
        if (this.endedAt !== undefined) return;
        unregisterChildProcess(this.child.pid);
        this.exitCode = exitCode;
        this.endedAt = this.now();
        if (this.status === "running") this.status = "exited";
        this.wake();
        resolve();
      };
      this.child.on("error", (error) => {
        this.append(Buffer.from(`${error.message}\n`));
        finish(null);
      });
      this.child.on("close", finish);
    });
    this.child.stdout!.resume();
    this.child.stderr!.resume();
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get isRunning(): boolean {
    return this.endedAt === undefined;
  }

  async stop(): Promise<void> {
    if (!this.isRunning) return;
    this.status = "stopped";
    this.signal("SIGTERM");
    const kill = setTimeout(() => this.signal("SIGKILL"), STOP_GRACE_MS);
    await this.closed;
    clearTimeout(kill);
  }

  signal(name: NodeJS.Signals): void {
    if (this.pid === undefined || !this.isRunning) return;
    try {
      process.kill(-this.pid, name);
    } catch {
      this.child.kill(name);
    }
  }

  takeNewOutput(): string {
    const start = Math.max(this.readOffset, this.written - MAX_READ_BYTES);
    const skipped = start - this.readOffset;
    const text = this.readFrom(start);
    this.readOffset = this.written;
    const { dropped } = this;
    this.dropped = 0;
    return [
      ...(skipped > 0 ? [`[${skipped} earlier bytes are in ${this.logPath}]\n`] : []),
      text,
      ...(dropped > 0
        ? [`\n[log is full; ${dropped} bytes were not saved]\n${this.tail.toString("utf8")}`]
        : []),
    ].join("");
  }

  lastLines(count: number): string {
    const recent =
      this.tail.length > 0
        ? this.tail.toString("utf8")
        : this.readFrom(Math.max(0, this.written - TAIL_BYTES));
    return recent.trimEnd().split("\n").slice(-count).join("\n");
  }

  async waitFor(isReady: (text: string) => boolean, timeoutMs: number, signal?: AbortSignal) {
    const start = this.readOffset;
    const decoder = new StringDecoder("utf8");
    let seen = "";
    let offset = start;
    const check = (): boolean => {
      seen += decoder.write(this.readBytes(offset));
      offset = this.written;
      return isReady(seen);
    };
    if (check()) return true;
    return new Promise<boolean>((resolve) => {
      const finish = (result: boolean): void => {
        clearTimeout(timer);
        this.watchers.delete(watch);
        signal?.removeEventListener("abort", cancel);
        resolve(result);
      };
      const watch = (): void => {
        if (check()) finish(true);
        else if (!this.isRunning) finish(false);
      };
      const cancel = (): void => finish(false);
      const timer = setTimeout(cancel, timeoutMs);
      signal?.addEventListener("abort", cancel, { once: true });
      this.watchers.add(watch);
      watch();
    });
  }

  dispose(): void {
    closeSync(this.fd);
  }

  private append(chunk: Buffer): void {
    const kept = chunk.subarray(0, Math.max(0, MAX_LOG_BYTES - this.written));
    let offset = 0;
    while (offset < kept.length) {
      offset += writeSync(this.fd, kept, offset, kept.length - offset, this.written + offset);
    }
    this.written += kept.length;
    if (kept.length < chunk.length) {
      const rest = chunk.subarray(kept.length);
      this.dropped += rest.length;
      this.tail = Buffer.concat([this.tail, rest]).subarray(-TAIL_BYTES);
    }
    this.wake();
  }

  private readBytes(start: number): Buffer {
    const buffer = Buffer.alloc(Math.max(0, this.written - start));
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(this.fd, buffer, length, buffer.length - length, start + length);
      if (count === 0) break;
      length += count;
    }
    return buffer.subarray(0, length);
  }

  private readFrom(start: number): string {
    return this.readBytes(start).toString("utf8");
  }

  private wake(): void {
    for (const watcher of [...this.watchers]) watcher();
  }
}

function nextJobNumber(logDir: string): number {
  try {
    const used = readdirSync(logDir).map((name) => Number(/^bg_(\d+)\.log$/.exec(name)?.[1] ?? 0));
    return Math.max(0, ...used) + 1;
  } catch {
    return 1;
  }
}

export function describeElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60
    ? `${minutes}m ${seconds % 60}s`
    : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export class BackgroundShells {
  private readonly options: BackgroundShellsOptions;
  private readonly jobs = new Map<string, ShellJob>();
  private readonly now: () => number;
  private readonly firstNumber: number;
  private isClosed = false;

  constructor(options: BackgroundShellsOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.firstNumber = nextJobNumber(options.logDir);
  }

  list(): ShellJobView[] {
    return [...this.jobs.values()];
  }

  get hasRoom(): boolean {
    return !this.isClosed && this.list().filter(({ status }) => status === "running").length < MAX_JOBS;
  }

  get handOff(): ShellHandOff {
    const { notices } = this.options;
    const { adopt } = this;
    const hasRoom = (): boolean => this.hasRoom;
    return {
      get hasRoom() {
        return hasRoom();
      },
      onRequest: (listener) =>
        notices.onHurry((reason) => {
          if (reason === "background") listener();
        }),
      adopt,
    };
  }

  readonly adopt = (command: string, shell: AdoptedShell, { isUserLed = false } = {}): ShellJobView => {
    const job = this.open(command, shell);
    job.isUserLed = isUserLed;
    job.takeNewOutput();
    return job;
  };

  readonly start = async (command: string): Promise<ToolExecution> => {
    if (this.isClosed) throw new Error("The session is closing");
    if (!this.hasRoom) {
      throw new Error(`${MAX_JOBS} background commands are already running; stop one first`);
    }
    const job = this.open(command);
    const early = new Promise<void>((resolve) => {
      setTimeout(resolve, this.options.earlyExitMs ?? EARLY_EXIT_MS);
    });
    await Promise.race([job.closed, early]);
    if (!job.isRunning) {
      job.isAnnounced = true;
      return {
        rawText: `${job.takeNewOutput()}\n[${job.id} ${this.describeState(job)}]`,
        isError: job.exitCode !== 0,
        exitCode: job.exitCode ?? undefined,
        command,
      };
    }
    const output = job.takeNewOutput();
    return {
      rawText: [
        `Started ${job.id} in the background. Read it with shell_output, end it with shell_stop. You are told when it exits.`,
        ...(output ? [output] : []),
      ].join("\n"),
      isError: false,
      command,
    };
  };

  async stop(id: string): Promise<ShellJobView> {
    const job = this.require(id);
    job.isAnnounced = true;
    await job.stop();
    return job;
  }

  async stopAll(): Promise<void> {
    const running = this.list().filter(({ status }) => status === "running");
    await Promise.all(running.map(({ id }) => this.stop(id)));
  }

  close(): void {
    this.isClosed = true;
    for (const job of this.jobs.values()) {
      job.isAnnounced = true;
      void job.closed.then(() => job.dispose());
      if (!job.isRunning) continue;
      job.status = "stopped";
      job.signal("SIGTERM");
    }
  }

  tools(): HarnessTool[] {
    return [
      {
        definition: {
          name: "shell_output",
          description:
            "Read new output of a background command. Without id, list all of them.",
          inputSchema: objectSchema({
            id: { type: "string", description: "Such as bg_1." },
            waitFor: {
              type: "string",
              description: "Block until this literal text appears, such as a server's ready message, or the command exits.",
            },
            timeoutMs: {
              type: "integer",
              minimum: 1,
              maximum: MAX_WAIT_MS,
              description: `Limit for waitFor. Defaults to ${DEFAULT_WAIT_MS}.`,
            },
          }),
        },
        execute: (args, { signal }) => this.readOutput(args, signal),
      },
      {
        definition: {
          name: "shell_stop",
          description: "Stop a background command. Do this once nobody needs it.",
          inputSchema: objectSchema(
            { id: { type: "string" } },
            ["id"],
          ),
        },
        execute: async (args) => {
          const job = await this.stop(readTextArgument(args, "id"));
          return { rawText: `${job.id} ${this.describeState(job)}.`, isError: false };
        },
      },
    ];
  }

  describeState({ status, exitCode, startedAt, endedAt }: ShellJobView): string {
    const elapsed = describeElapsed((endedAt ?? this.now()) - startedAt);
    if (status === "running") return `running for ${elapsed}`;
    if (status === "stopped") return `stopped after ${elapsed}`;
    return exitCode === null
      ? `ended by a signal after ${elapsed}`
      : `exited with code ${exitCode} after ${elapsed}`;
  }

  private async readOutput(
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolExecution> {
    const id = readOptionalText(args, "id");
    if (id === undefined) {
      const lines = this.list().map((job) => `${job.id} ${this.describeState(job)}: ${job.command}`);
      return { rawText: lines.join("\n") || "No background commands.", isError: false };
    }
    const job = this.require(id);
    const expected = readOptionalText(args, "waitFor");
    const timeoutMs =
      readOptionalInteger(args, "timeoutMs", { max: MAX_WAIT_MS }) ?? DEFAULT_WAIT_MS;
    let note = "";
    if (expected !== undefined) {
      const isFound = await job.waitFor((text) => text.includes(expected), timeoutMs, signal);
      if (!isFound && job.isRunning) note = `; ${JSON.stringify(expected)} did not appear in time`;
    }
    if (!job.isRunning) job.isAnnounced = true;
    const output = job.takeNewOutput();
    return {
      rawText: `[${job.id} ${this.describeState(job)}${note}]\n${output || "(no new output)"}`,
      isError: false,
      command: job.command,
    };
  }

  private open(command: string, adopted?: AdoptedShell): ShellJob {
    const job = new ShellJob(`bg_${this.firstNumber + this.jobs.size}`, command, this.options, adopted);
    this.jobs.set(job.id, job);
    void job.closed.then(() => this.settle(job));
    return job;
  }

  private require(id: string): ShellJob {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`No background command ${id} in this session`);
    return job;
  }

  private settle(job: ShellJob): void {
    this.options.onExit?.(job);
    setTimeout(() => {
      if (job.isAnnounced) return;
      job.isAnnounced = true;
      const state = this.describeState(job);
      const output = job.lastLines(NOTICE_LINES);
      this.options.notices.post({
        source: job.id,
        title: `${job.id} ${state}: ${job.command}`,
        text: `Background command ${job.id} (${job.command}) ${state}.${output ? ` Last output:\n${output}` : ""}`,
        ...(job.isUserLed ? { isQuiet: true } : {}),
      });
    }, 0);
  }
}
