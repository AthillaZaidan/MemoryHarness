import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { registerChildProcess, unregisterChildProcess } from "../core/process-registry.js";

const MAX_CAPTURE_CHARS = 10 * 1024 * 1024;
const STOP_GRACE_MS = 2_000;

export interface UserShellOptions {
  cwd: string;
  signal: AbortSignal;
  onOutput: (text: string) => void;
  env?: NodeJS.ProcessEnv;
}

export interface UserShellResult {
  output: string;
  exitCode: number | null;
}

export function runUserShell(
  command: string,
  { cwd, signal, onOutput, env = process.env }: UserShellOptions,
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
    stream.on("data", (chunk: Buffer) => accept(decoder.write(chunk)));
    stream.on("end", () => accept(decoder.end()));
  }
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  return new Promise<UserShellResult>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (exitCode) => resolve({ output, exitCode }));
  }).finally(() => {
    clearTimeout(killTimer);
    signal.removeEventListener("abort", stop);
    unregisterChildProcess(child.pid);
  });
}
