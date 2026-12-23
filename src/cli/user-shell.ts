import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { registerChildProcess, unregisterChildProcess } from "../core/process-registry.js";

const MAX_CAPTURE_CHARS = 10 * 1024 * 1024;
const STOP_GRACE_MS = 2_000;

export interface UserShellOptions {
  cwd: string;
  signal: AbortSignal;
  onOutput: (text: string) => void;
  env?: NodeJS.ProcessEnv;
  detach?: AbortSignal;
}

export interface UserShellResult {
  output: string;
  exitCode: number | null;
  detached?: ChildProcess;
}

export function runUserShell(
  command: string,
  { cwd, signal, onOutput, env = process.env, detach }: UserShellOptions,
): Promise<UserShellResult> {
  const child = spawn(env["SHELL"] || "/bin/sh", ["-c", command], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  registerChildProcess(child.pid);
  let output = "";
  let killTimer: NodeJS.Timeout | undefined;
  let release = (): void => undefined;
  const ignored: (() => void)[] = [];
  const send = (name: NodeJS.Signals): void => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, name);
    } catch {
      child.kill(name);
    }
  };
  const stop = (): void => {
    send("SIGINT");
    killTimer = setTimeout(() => send("SIGKILL"), STOP_GRACE_MS);
  };
  for (const stream of [child.stdout, child.stderr]) {
    const decoder = new StringDecoder("utf8");
    const accept = (text: string): void => {
      if (!text) return;
      output += text.slice(0, Math.max(0, MAX_CAPTURE_CHARS - output.length));
      onOutput(text);
    };
    const onData = (chunk: Buffer): void => accept(decoder.write(chunk));
    const onEnd = (): void => accept(decoder.end());
    stream.on("data", onData);
    stream.on("end", onEnd);
    ignored.push(() => stream.pause().off("data", onData).off("end", onEnd));
  }
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  return new Promise<UserShellResult>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (exitCode) => resolve({ output, exitCode }));
    release = (): void => {
      if (signal.aborted || child.pid === undefined) return;
      for (const ignore of ignored) ignore();
      resolve({ output, exitCode: null, detached: child });
    };
    if (detach?.aborted) release();
    else detach?.addEventListener("abort", release, { once: true });
  }).finally(() => {
    clearTimeout(killTimer);
    signal.removeEventListener("abort", stop);
    detach?.removeEventListener("abort", release);
    unregisterChildProcess(child.pid);
  });
}
