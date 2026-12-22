import { setTimeout as delay } from "node:timers/promises";

const trackedPids = new Set<number>();

function isValidPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 0;
}

function sendSignal(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ESRCH") {
      try {
        process.kill(pid, signal);
      } catch (innerError) {
        const innerCode = (innerError as NodeJS.ErrnoException | undefined)?.code;
        if (innerCode !== "ESRCH" && innerCode !== "EPERM") {
          throw innerError;
        }
      }
      return;
    }
    if (code === "EPERM") {
      return;
    }
    try {
      process.kill(pid, signal);
    } catch (innerError) {
      const innerCode = (innerError as NodeJS.ErrnoException | undefined)?.code;
      if (innerCode !== "ESRCH" && innerCode !== "EPERM") {
        throw innerError;
      }
    }
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EPERM") return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

export function registerChildProcess(pid: number | undefined): void {
  if (pid !== undefined && isValidPid(pid)) {
    trackedPids.add(pid);
  }
}

export function unregisterChildProcess(pid: number | undefined): void {
  if (pid !== undefined) {
    trackedPids.delete(pid);
  }
}

export function listTrackedPids(): number[] {
  return [...trackedPids];
}

export function killAllChildProcesses(signal: NodeJS.Signals = "SIGTERM"): void {
  const snapshot = [...trackedPids];
  for (const pid of snapshot) {
    sendSignal(pid, signal);
    if (signal === "SIGKILL" || !isAlive(pid)) {
      trackedPids.delete(pid);
    }
  }
  if (signal === "SIGKILL") {
    trackedPids.clear();
  }
}

export async function terminateAllChildProcesses(graceMs = 300): Promise<void> {
  if (trackedPids.size === 0) return;
  killAllChildProcesses("SIGTERM");
  if (trackedPids.size === 0) return;
  const deadline = Date.now() + Math.max(0, graceMs);
  while (trackedPids.size > 0 && Date.now() < deadline) {
    for (const pid of [...trackedPids]) {
      if (!isAlive(pid)) {
        trackedPids.delete(pid);
      }
    }
    if (trackedPids.size === 0) return;
    await delay(Math.min(25, Math.max(1, deadline - Date.now())));
  }
  if (trackedPids.size > 0) {
    killAllChildProcesses("SIGKILL");
  }
}
