import { registerChildProcess, unregisterChildProcess } from "../core/process-registry.js";
import {
  LineScanner,
  nodeSpawn,
  parseNdjsonLine,
  type JsonObject,
  type SpawnImpl,
} from "./cli-runner.js";

const STDERR_TAIL_CHARS = 2_000;
const KILL_GRACE_MS = 2_000;
const EXIT_DRAIN_MS = 1_000;

export interface LineProcessExit {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: Error;
  diagnostics: string;
}

export interface LineProcessOptions {
  binary: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  spawnImpl?: SpawnImpl;
  onMessage: (message: JsonObject) => void;
  onExit: (exit: LineProcessExit) => void;
}

export class LineProcess {
  private readonly child: ReturnType<SpawnImpl>;
  private readonly options: LineProcessOptions;
  private readonly scanner = new LineScanner();
  private tail = "";
  private ended = false;
  private stopping = false;

  constructor(options: LineProcessOptions) {
    this.options = options;
    this.child = (options.spawnImpl ?? nodeSpawn)(options.binary, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    const { child } = this;
    registerChildProcess(child.pid);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      for (const line of this.scanner.push(chunk)) this.accept(line);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => this.note(chunk));
    child.stdin.on("error", () => {});
    child.on("error", (spawnError) => this.end({ exitCode: null, signal: null, spawnError }));
    child.on("exit", (exitCode, signal) => {
      setTimeout(() => this.end({ exitCode, signal }), EXIT_DRAIN_MS).unref();
    });
    child.on("close", (exitCode, signal) => this.end({ exitCode, signal }));
  }

  get isRunning(): boolean {
    return !this.ended && !this.stopping;
  }

  get diagnostics(): string {
    return this.tail.trim();
  }

  write(message: JsonObject): void {
    if (this.isRunning) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  stop(): void {
    if (this.ended || this.stopping) return;
    this.stopping = true;
    this.child.stdin.end();
    this.signalGroup("SIGTERM");
    setTimeout(() => {
      if (!this.ended) this.signalGroup("SIGKILL");
    }, KILL_GRACE_MS).unref();
  }

  private accept(line: string): void {
    if (!line.trim()) return;
    const message = parseNdjsonLine(line);
    if (message) this.options.onMessage(message);
    else this.note(`${line}\n`);
  }

  private note(text: string): void {
    this.tail = (this.tail + text).slice(-STDERR_TAIL_CHARS);
  }

  private end(exit: Omit<LineProcessExit, "diagnostics">): void {
    if (this.ended) return;
    this.accept(this.scanner.flush());
    this.ended = true;
    unregisterChildProcess(this.child.pid);
    this.options.onExit({ ...exit, diagnostics: this.diagnostics });
  }

  private signalGroup(signal: NodeJS.Signals): void {
    const { pid } = this.child;
    try {
      if (pid === undefined) this.child.kill(signal);
      else process.kill(-pid, signal);
    } catch {
      this.child.kill(signal);
    }
  }
}
