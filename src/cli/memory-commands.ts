import type { CodeMapIndex } from "../core/code-map.js";
import {
  auditStaleReferences,
  formatStaleAudit,
  isProjectMemoryKind,
  PROJECT_MEMORY_KINDS,
  type ProjectMemoryEntry,
  type ProjectMemoryKind,
  type ProjectMemoryStore,
} from "../core/project-memory.js";
import { splitArguments } from "../customize/commands.js";

export const REMEMBER_USAGE =
  "/remember [--kind decision|rule|fact|pitfall] [--tag <t>] <text>";
export const MEMORY_USAGE =
  "/memory [list | search <words> | remove <id> | audit | clear]";

export interface MemoryCommandContext {
  store: ProjectMemoryStore;
  projectRoot: string;
  codeMap?: CodeMapIndex;
  print: (text: string) => void;
}

export function isMemoryInstantSubcommand(rest: string): boolean {
  const sub = rest.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return sub === "" || sub === "list" || sub === "search" || sub === "audit";
}

function parseRememberArgs(rest: string): {
  kind: ProjectMemoryKind;
  tags: string[];
  text: string;
} {
  const tokens = splitArguments(rest);
  let kind: ProjectMemoryKind = "fact";
  const tags: string[] = [];
  const textParts: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "--") {
      textParts.push(...tokens.slice(i + 1));
      break;
    }
    if (token === "--kind" || token === "-k") {
      const value = tokens[i + 1];
      if (!value) {
        throw new Error(`Missing value after ${token}. Usage: ${REMEMBER_USAGE}`);
      }
      const lower = value.toLowerCase();
      if (!isProjectMemoryKind(lower)) {
        throw new Error(
          `Unknown memory kind "${value}". Use one of: ${PROJECT_MEMORY_KINDS.join(", ")}.`,
        );
      }
      kind = lower;
      i += 1;
      continue;
    }
    if (token.startsWith("--kind=")) {
      const value = token.slice("--kind=".length).toLowerCase();
      if (!isProjectMemoryKind(value)) {
        throw new Error(
          `Unknown memory kind "${value}". Use one of: ${PROJECT_MEMORY_KINDS.join(", ")}.`,
        );
      }
      kind = value;
      continue;
    }
    if (token === "--tag" || token === "-t") {
      const value = tokens[i + 1];
      if (!value) {
        throw new Error(`Missing value after ${token}. Usage: ${REMEMBER_USAGE}`);
      }
      tags.push(...value.split(",").map((part) => part.trim()).filter(Boolean));
      i += 1;
      continue;
    }
    if (token.startsWith("--tag=")) {
      const value = token.slice("--tag=".length);
      tags.push(...value.split(",").map((part) => part.trim()).filter(Boolean));
      continue;
    }
    textParts.push(token);
  }

  const text = textParts.join(" ").trim();
  if (!text) {
    throw new Error(`Usage: ${REMEMBER_USAGE}`);
  }
  return { kind, tags, text };
}

function formatMemoryList(entries: readonly ProjectMemoryEntry[], heading?: string): string {
  if (entries.length === 0) {
    return heading
      ? `${heading}\nNo matching project memories.`
      : "No project memories saved yet. Add one with /remember <text>.";
  }
  const lines: string[] = [];
  if (heading) lines.push(heading);
  for (const entry of entries) {
    const meta: string[] = [entry.kind];
    if (entry.tags.length > 0) meta.push(entry.tags.map((t) => `#${t}`).join(" "));
    if (entry.files.length > 0) meta.push(`files: ${entry.files.join(", ")}`);
    lines.push(`- ${entry.id} [${meta.join(" | ")}] ${entry.text}`);
  }
  return lines.join("\n");
}

export function runRememberCommand(ctx: MemoryCommandContext, rest: string): void {
  const { kind, tags, text } = parseRememberArgs(rest);
  const entry = ctx.store.add({ kind, tags, text });
  const extras: string[] = [];
  if (entry.tags.length > 0) extras.push(`tags: ${entry.tags.join(", ")}`);
  if (entry.files.length > 0) extras.push(`files: ${entry.files.join(", ")}`);
  const suffix = extras.length > 0 ? ` (${extras.join("; ")})` : "";
  ctx.print(`Saved ${entry.id} [${entry.kind}]${suffix}: ${entry.text}`);
}

export async function runMemoryCommand(ctx: MemoryCommandContext, rest: string): Promise<void> {
  const trimmed = rest.trim();
  if (!trimmed) {
    ctx.print(formatMemoryList(ctx.store.list()));
    return;
  }

  const spaceIdx = trimmed.search(/\s/);
  const sub = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const arg = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

  switch (sub) {
    case "list": {
      ctx.print(formatMemoryList(ctx.store.list()));
      return;
    }
    case "search": {
      if (!arg) {
        throw new Error("Usage: /memory search <words>");
      }
      const matches = ctx.store.list({ query: arg });
      ctx.print(
        formatMemoryList(
          matches,
          `${matches.length} memory match${matches.length === 1 ? "" : "es"} for "${arg}":`,
        ),
      );
      return;
    }
    case "remove":
    case "rm":
    case "delete": {
      if (!arg) {
        throw new Error("Usage: /memory remove <id>");
      }
      const removed = ctx.store.remove(arg);
      if (!removed) {
        throw new Error(`No project memory with id "${arg}".`);
      }
      ctx.print(`Removed ${arg}.`);
      return;
    }
    case "clear": {
      const count = ctx.store.clear();
      ctx.print(
        count === 0
          ? "No project memories to clear."
          : `Cleared ${count} project memor${count === 1 ? "y" : "ies"}.`,
      );
      return;
    }
    case "audit": {
      const report = await auditStaleReferences({
        projectRoot: ctx.projectRoot,
        memoryStore: ctx.store,
        codeMap: ctx.codeMap,
      });
      ctx.print(formatStaleAudit(report));
      return;
    }
    default:
      throw new Error(`Unknown /memory subcommand "${sub}". Usage: ${MEMORY_USAGE}`);
  }
}
