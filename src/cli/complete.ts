import { EFFORTS } from "./config.js";

export interface CompletionSources {
  commands: readonly string[];
  lanes?: readonly string[];
  models?: readonly string[];
  artifactRefs?: () => readonly string[];
  sessionIds?: () => readonly string[];
  paths?: (fragment: string) => readonly string[];
}

export type Completer = (line: string) => [string[], string];

const LANE_COMMANDS: ReadonlySet<string> = new Set(["/model", "/switch", "/borrow", "/lane"]);
const EFFORT_COMMANDS: ReadonlySet<string> = new Set(["/effort"]);
const PLAN_COMMANDS: ReadonlySet<string> = new Set(["/plan"]);
const PLAN_SUBCOMMANDS = ["on", "off", "status"] as const;
const REF_COMMANDS: ReadonlySet<string> = new Set(["/unfold", "/diff"]);
const SESSION_COMMANDS: ReadonlySet<string> = new Set(["/resume", "/session", "/sessions"]);
const REF_FRAGMENT = /^(?:out|br|cap|ep)_/;

function withSlash(command: string): string {
  return command.startsWith("/") ? command : `/${command}`;
}

function candidatesFor(
  words: readonly string[],
  fragment: string,
  sources: CompletionSources,
): readonly string[] {
  const { lanes = [], models = [], artifactRefs, sessionIds } = sources;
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
  if (EFFORT_COMMANDS.has(command) && isFirstArgument) return EFFORTS;
  if (PLAN_COMMANDS.has(command) && isFirstArgument) return PLAN_SUBCOMMANDS;
  if (SESSION_COMMANDS.has(command) && isFirstArgument) return sessionIds?.() ?? [];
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
