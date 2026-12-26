import { EFFORTS } from "./config.js";

export interface CompletionSources {
  commands: readonly string[];
  lanes?: readonly string[];
  models?: readonly string[];
  artifactRefs?: () => readonly string[];
  branchIds?: () => readonly string[];
  sessionIds?: () => readonly string[];
  swarmWorkers?: () => readonly string[];
  swarmChannels?: () => readonly string[];
  memoryIds?: () => readonly string[];
  paths?: (fragment: string) => readonly string[];
}

export type Completer = (line: string) => [string[], string];

const LANE_COMMANDS: ReadonlySet<string> = new Set(["/model", "/switch", "/borrow", "/lane"]);
const EFFORT_COMMANDS: ReadonlySet<string> = new Set(["/effort"]);
const PLAN_COMMANDS: ReadonlySet<string> = new Set(["/plan"]);
const PLAN_SUBCOMMANDS = ["on", "off", "status"] as const;
const REF_COMMANDS: ReadonlySet<string> = new Set(["/unfold"]);
const DIFF_COMMANDS: ReadonlySet<string> = new Set(["/diff"]);
const REVIEW_COMMAND = "/review";
const REVIEW_FLAGS = ["--staged", "--lanes"] as const;
const RESTORE_COMMANDS: ReadonlySet<string> = new Set(["/restore"]);
const SESSION_COMMANDS: ReadonlySet<string> = new Set(["/resume", "/session", "/sessions"]);
const ANALYTICS_COMMANDS: ReadonlySet<string> = new Set(["/analytics"]);
const SWARM_COMMAND = "/swarm";
const SWARM_SUBCOMMANDS = ["board", "status", "post", "channel", "kill", "monitor"] as const;
const SWARM_CHANNEL_OPS = ["list", "create", "subscribe", "unsubscribe", "archive"] as const;
const SWARM_MONITOR_OPS = ["on", "off", "status"] as const;
const MEMORY_COMMAND = "/memory";
const MEMORY_SUBCOMMANDS = ["list", "search", "remove", "audit", "clear"] as const;
const REMEMBER_COMMAND = "/remember";
const REMEMBER_FLAGS = ["--kind", "--tag"] as const;
const REMEMBER_KINDS = ["decision", "rule", "fact", "pitfall"] as const;
const REF_FRAGMENT = /^(?:out|br|cap|ep)_/;

function withSlash(command: string): string {
  return command.startsWith("/") ? command : `/${command}`;
}

function candidatesFor(
  words: readonly string[],
  fragment: string,
  sources: CompletionSources,
): readonly string[] {
  const { lanes = [], models = [], artifactRefs, branchIds, sessionIds } = sources;
  const command = words[0];
  if (command === undefined) {
    return fragment.startsWith("/") ? sources.commands.map((name) => `${withSlash(name)} `) : [];
  }
  const isFirstArgument = words.length === 1;
  if (LANE_COMMANDS.has(command)) {
    const canForce = command === "/model" || command === "/switch";
    if (canForce && fragment.startsWith("--")) return ["--fresh", "--resume"];
    if (!isFirstArgument) return [];
    const [lane, model] = fragment.split(":", 2);
    if (model !== undefined) return models.map((name) => `${lane}:${name}`);
    return [...lanes, ...models];
  }
  if (RESTORE_COMMANDS.has(command)) {
    if (fragment.startsWith("--")) return ["--force"];
    if (isFirstArgument) return branchIds?.() ?? [];
    return [];
  }
  if (EFFORT_COMMANDS.has(command) && isFirstArgument) return EFFORTS;
  if (PLAN_COMMANDS.has(command) && isFirstArgument) return PLAN_SUBCOMMANDS;
  if (command === MEMORY_COMMAND) {
    if (isFirstArgument) return MEMORY_SUBCOMMANDS;
    const sub = words[1]?.toLowerCase();
    if (sub === "remove" && words.length === 2) return sources.memoryIds?.() ?? [];
    return [];
  }
  if (command === REMEMBER_COMMAND) {
    const prev = words.at(-1)?.toLowerCase();
    if (prev === "--kind" || prev === "-k") return REMEMBER_KINDS;
    if (fragment.startsWith("-")) return REMEMBER_FLAGS;
    return [];
  }
  if (command === SWARM_COMMAND) {
    const workers = sources.swarmWorkers?.() ?? [];
    const channels = sources.swarmChannels?.() ?? [];
    if (isFirstArgument) return SWARM_SUBCOMMANDS;
    const sub = words[1]?.toLowerCase();
    if (sub === "board" && words.length === 2) return ["*", ...channels];
    if (sub === "monitor" && words.length === 2) return SWARM_MONITOR_OPS;
    if (sub === "kill") {
      if (fragment.startsWith("--")) return ["--delete-branch"];
      if (words.length === 2) return ["all", ...workers];
      return [];
    }
    if (sub === "post" && words.length === 2 && fragment.startsWith("#")) {
      return channels.map((name) => `#${name}`);
    }
    if (sub === "channel") {
      if (words.length === 2) return SWARM_CHANNEL_OPS;
      const op = words[2]?.toLowerCase();
      if (
        words.length === 3 &&
        (op === "subscribe" || op === "unsubscribe" || op === "archive")
      ) {
        return channels;
      }
      if (words.length === 4 && (op === "subscribe" || op === "unsubscribe")) {
        return ["coordinator", ...workers];
      }
      return [];
    }
    return [];
  }
  if (SESSION_COMMANDS.has(command) && isFirstArgument) return sessionIds?.() ?? [];
  if (ANALYTICS_COMMANDS.has(command)) {
    if (words.at(-1) === "--days") return [];
    const options: string[] = [];
    if (!words.includes("--all")) options.push("--all");
    if (!words.includes("--days")) options.push("--days");
    return options;
  }
  if (DIFF_COMMANDS.has(command) && isFirstArgument) {
    return [...(branchIds?.() ?? []), ...(artifactRefs?.() ?? [])];
  }
  if (command === REVIEW_COMMAND) {
    if (words.at(-1) === "--lanes") {
      const comma = fragment.lastIndexOf(",");
      if (comma !== -1) {
        const prefix = fragment.slice(0, comma + 1);
        return lanes.map((name) => `${prefix}${name}`);
      }
      return lanes;
    }
    if (fragment.startsWith("--")) return REVIEW_FLAGS;
    return isFirstArgument ? REVIEW_FLAGS : [];
  }
  if (REF_COMMANDS.has(command) && isFirstArgument) return artifactRefs?.() ?? [];
  return REF_FRAGMENT.test(fragment) ? (artifactRefs?.() ?? []) : [];
}

export function createCompleter(sources: CompletionSources): Completer {
  return (line) => {
    const words = line.trimStart().split(/\s+/);
    const fragment = words.pop() ?? "";
    if (fragment.startsWith("@")) {
      const paths = sources.paths?.(fragment.slice(1)) ?? [];
      return [paths.map((name) => `@${name}`).sort(), fragment];
    }
    const matches = candidatesFor(words, fragment, sources).filter((candidate) =>
      candidate.startsWith(fragment),
    );
    return [[...new Set(matches)].sort(), fragment];
  };
}
