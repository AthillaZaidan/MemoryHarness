import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  killAllChildProcesses,
  listTrackedPids,
  registerChildProcess,
  terminateAllChildProcesses,
  unregisterChildProcess,
} from "../src/core/process-registry.js";

function spawnSleeper() {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    detached: true,
    stdio: "ignore",
  });
  return child;
}

function waitForExit(child: ReturnType<typeof spawn>, timeoutMs = 2000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Child did not exit in time")), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

describe("process registry", () => {
  test("tracks valid pids and ignores invalid ones", () => {
    const before = listTrackedPids();
    registerChildProcess(undefined);
    registerChildProcess(0);
    registerChildProcess(-5);
    registerChildProcess(1.5);
    expect(listTrackedPids()).toEqual(before);

    registerChildProcess(999_999);
    expect(listTrackedPids()).toContain(999_999);
    unregisterChildProcess(999_999);
    expect(listTrackedPids()).not.toContain(999_999);
  });

  test("killAllChildProcesses ignores missing pids and clears on SIGKILL", () => {
    registerChildProcess(999_998);
    expect(() => killAllChildProcesses("SIGTERM")).not.toThrow();
    expect(listTrackedPids()).not.toContain(999_998);

    registerChildProcess(999_997);
    killAllChildProcesses("SIGKILL");
    expect(listTrackedPids()).toEqual([]);
  });

  test("terminateAllChildProcesses kills a detached child process group", async () => {
    const child = spawnSleeper();
    const pid = child.pid!;
    registerChildProcess(pid);
    expect(listTrackedPids()).toContain(pid);

    await terminateAllChildProcesses(500);
    await waitForExit(child);
    expect(listTrackedPids()).not.toContain(pid);
  });
});
