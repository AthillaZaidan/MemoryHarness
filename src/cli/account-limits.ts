import { homedir } from "node:os";
import path from "node:path";
import { readAgyLimits } from "../cli-lane/vendor-limits.js";
import { LimitBook } from "../core/limits.js";
import { probeAgy, runCommand, type ProbeDependencies } from "./detect-lane.js";

const USAGE_TIMEOUT_MS = 20_000;

export function openAccountLimits({ env = process.env, run = runCommand }: ProbeDependencies = {}): LimitBook {
  return new LimitBook({
    filePath: path.join(homedir(), ".memoryharness", "limits.json"),
    sources: {
      "agy-cli": async () => {
        if (!(await probeAgy({ env, run }))) return [];
        const { stdout } = await run("agy", ["usage"], { timeoutMs: USAGE_TIMEOUT_MS, env });
        return readAgyLimits(stdout);
      },
    },
  });
}
