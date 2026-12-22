import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";

const FILE_LIST_TTL_MS = 5_000;
const LIST_TIMEOUT_MS = 1_000;
const MAX_FILE_LIST_BYTES = 16 * 1024 * 1024;
const MAX_NAME_MATCHES = 50;
const MIN_NAME_CHARS = 2;

function listTrackedFiles(root: string): string[] {
  try {
    const output = execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      {
        cwd: root,
        encoding: "utf8",
        timeout: LIST_TIMEOUT_MS,
        maxBuffer: MAX_FILE_LIST_BYTES,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    return output.split("\0").filter(Boolean);
  } catch {
    return [];
  }
}

function listEntries(root: string, fragment: string): string[] {
  const slash = fragment.lastIndexOf("/") + 1;
  const [directory, prefix] = [fragment.slice(0, slash), fragment.slice(slash)];
  try {
    return readdirSync(path.resolve(root, directory), { withFileTypes: true })
      .filter(({ name }) => name.startsWith(prefix) && (prefix !== "" || !name.startsWith(".")))
      .map((entry) => `${directory}${entry.name}${entry.isDirectory() ? "/" : ""}`);
  } catch {
    return [];
  }
}

export function createPathLister(root: string, now: () => number = Date.now) {
  let files: string[] = [];
  let listedAt = Number.NEGATIVE_INFINITY;
  return (fragment: string): string[] => {
    const entries = listEntries(root, fragment);
    if (entries.length > 0 || fragment.length < MIN_NAME_CHARS) return entries;
    if (now() - listedAt > FILE_LIST_TTL_MS) {
      files = listTrackedFiles(root);
      listedAt = now();
    }
    const wanted = fragment.toLowerCase();
    return files
      .filter((file) => path.basename(file).toLowerCase().startsWith(wanted))
      .slice(0, MAX_NAME_MATCHES);
  };
}
