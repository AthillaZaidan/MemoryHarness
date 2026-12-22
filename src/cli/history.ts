import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const MAX_HISTORY_ENTRIES = 1_000;

export interface InputHistory {
  readonly entries: readonly string[];
  add(text: string): boolean;
}

export interface OpenHistoryOptions {
  filePath?: string;
  maxEntries?: number;
}

export function defaultHistoryPath(homeDir: string = homedir()): string {
  return path.join(homeDir, ".memoryharness", "history");
}

function parseEntry(line: string): string | undefined {
  try {
    const text = (JSON.parse(line) as { text?: unknown } | null)?.text;
    return typeof text === "string" && text ? text : undefined;
  } catch {
    return undefined;
  }
}

function serialize(entries: readonly string[]): string {
  return entries.map((text) => `${JSON.stringify({ text })}\n`).join("");
}

function readEntries(filePath: string): string[] {
  try {
    return readFileSync(filePath, "utf8")
      .split("\n")
      .flatMap((line) => parseEntry(line) ?? []);
  } catch {
    return [];
  }
}

function replaceFile(filePath: string, entries: readonly string[]): void {
  const temporary = `${filePath}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, serialize(entries), { mode: 0o600 });
    renameSync(temporary, filePath);
  } finally {
    rmSync(temporary, { force: true });
  }
}

class FileInputHistory implements InputHistory {
  private readonly filePath: string | undefined;
  private readonly maxEntries: number;
  private items: string[] = [];
  private storedCount = 0;

  constructor(filePath: string | undefined, maxEntries: number) {
    this.filePath = filePath;
    this.maxEntries = maxEntries;
    if (!filePath) return;
    const stored = readEntries(filePath);
    this.storedCount = stored.length;
    this.items = stored.slice(-maxEntries);
    this.tryPersist(() => {
      mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      if (stored.length > maxEntries) this.compact(filePath);
      appendFileSync(filePath, "", { mode: 0o600 });
      chmodSync(filePath, 0o600);
    });
  }

  get entries(): readonly string[] {
    return this.items;
  }

  add(text: string): boolean {
    const isPrivate = /^\s/.test(text);
    if (!text || isPrivate || text === this.items.at(-1)) return false;
    this.items = [...this.items, text].slice(-this.maxEntries);
    const { filePath } = this;
    if (!filePath) return true;
    this.tryPersist(() => {
      appendFileSync(filePath, serialize([text]), { mode: 0o600 });
      this.storedCount += 1;
      if (this.storedCount > this.maxEntries) this.compact(filePath);
    });
    return true;
  }

  private compact(filePath: string): void {
    const kept = readEntries(filePath).slice(-this.maxEntries);
    replaceFile(filePath, kept);
    this.storedCount = kept.length;
  }

  private tryPersist(write: () => void): void {
    try {
      write();
    } catch {
      return;
    }
  }
}

export function createMemoryHistory(maxEntries = MAX_HISTORY_ENTRIES): InputHistory {
  return new FileInputHistory(undefined, maxEntries);
}

export function openHistory(options: OpenHistoryOptions = {}): InputHistory {
  const { filePath = defaultHistoryPath(), maxEntries = MAX_HISTORY_ENTRIES } = options;
  return new FileInputHistory(filePath, maxEntries);
}
