import type { ToolExecution } from "../api-lane/tools.js";
import type { ToolHooks } from "../api-lane/toolset.js";
import type { ToolCall } from "../core/types.js";

const PROVIDERS: Readonly<Record<string, string>> = {
  "claude-cli": "Claude",
  anthropic: "Claude",
  "agy-cli": "Gemini",
  gemini: "Gemini",
  openai: "GPT",
  ollama: "a local model",
};
const TRIES_BEFORE_HINT = 3;
const LEADING_CD = /^\s*cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*/;
const OUTPUT_FILTER = /\s*(?:2>&1\s*)?(?:\|\s*(?:tail|head|grep|cat)\b.*)?$/;
const REPORTED_FAILURE = /\b[1-9]\d* (?:fail(?:ed|ing|ures?)?|errors?)\b/i;

const laneKindOf = (lane: string): string => lane.split(":", 1)[0]!;

export const providerOf = (lane: string): string | undefined => PROVIDERS[laneKindOf(lane)];

export function describeLane(lane: string): string {
  const provider = PROVIDERS[laneKindOf(lane)];
  return provider ? `${lane} (${provider})` : lane;
}

export function listOtherProviders(lanes: readonly string[], active: string): string[] {
  const own = PROVIDERS[laneKindOf(active)];
  const others = new Map<string, string>();
  for (const lane of lanes.toSorted((left, right) => Number(right.endsWith("-cli")) - Number(left.endsWith("-cli")))) {
    const provider = PROVIDERS[laneKindOf(lane)];
    if (provider && provider !== own && !others.has(provider)) others.set(provider, lane);
  }
  return [...others.values()];
}

export function hasSeveralProviders(lanes: readonly string[]): boolean {
  return new Set(lanes.flatMap((lane) => PROVIDERS[laneKindOf(lane)] ?? [])).size > 1;
}

interface Attempts {
  failures: number;
  revision: number;
}

export class StuckWatch {
  private readonly attempts = new Map<string, Attempts>();
  private readonly listOthers: () => readonly string[];
  private revision = 0;

  constructor(listOthers: () => readonly string[]) {
    this.listOthers = listOthers;
  }

  wrap(hooks: ToolHooks | undefined): ToolHooks {
    return {
      before: hooks ? (call, signal) => hooks.before(call, signal) : async ({ args }) => ({ args }),
      after: async (call, execution, signal) => {
        const result = hooks ? await hooks.after(call, execution, signal) : execution;
        const hint = this.note(call, result);
        return hint ? { ...result, rawText: `${result.rawText.trimEnd()}\n\n${hint}` } : result;
      },
    };
  }

  private note({ name, args }: ToolCall, { rawText, isError, exitCode }: ToolExecution): string | undefined {
    if (name === "edit_file" && !isError) this.revision += 1;
    if (name !== "run_shell" || typeof args["command"] !== "string") return undefined;
    const typed = args["command"].replace(LEADING_CD, "").trim();
    const command = typed.replace(OUTPUT_FILTER, "");
    const hasFailed = exitCode === undefined ? isError : exitCode !== 0;
    const isFilteredFailure = typed.includes("|") && REPORTED_FAILURE.test(rawText);
    if (!hasFailed && !isFilteredFailure) {
      this.attempts.delete(command);
      return undefined;
    }
    const last = this.attempts.get(command);
    if (last?.revision === this.revision) return undefined;
    const failures = (last?.failures ?? 0) + 1;
    this.attempts.set(command, { failures, revision: this.revision });
    if (failures !== TRIES_BEFORE_HINT) return undefined;
    const [other] = this.listOthers();
    if (!other) return undefined;
    return `[Harness: this command failed ${failures} times, with a change before each new try. Before another fix, get a fresh view: start an agent with lane ${describeLane(other)}. Give it the command, the error, the files, and what you tried.]`;
  }
}
