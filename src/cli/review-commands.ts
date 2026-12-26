import { MAIN_AGENT_ID, type AgentManager, type AgentView } from "../runtime/agents.js";
import type { HarnessRuntime } from "../runtime/harness-runtime.js";
import {
  buildReviewerPrompt,
  collectReviewDiff,
  formatReviewReport,
  pickReviewers,
  synthesizeReview,
  type ReviewerResult,
} from "../runtime/review.js";
import { splitArguments } from "../customize/commands.js";
import type { TermCaps } from "./ui/caps.js";

const REVIEW_WATCHER_SEAT = { id: "__review_watcher__", depth: 0 } as const;

export const REVIEW_USAGE = "Usage: /review [base] [--staged] [--lanes <a,b>]";

export interface ParsedReviewArgs {
  base?: string;
  staged: boolean;
  requestedLanes?: string[];
}

export interface ReviewCommandContext {
  projectRoot: string;
  activeLane: string;
  availableLanes: readonly string[];
  agents: AgentManager<HarnessRuntime>;
  caps: Pick<TermCaps, "color" | "theme" | "unicode">;
  signal: AbortSignal;
  print: (text: string) => void;
  setStatus?: (status: string | undefined) => void;
}

export function parseReviewArgs(rest: string): ParsedReviewArgs {
  const tokens = splitArguments(rest.trim());
  let base: string | undefined;
  let staged = false;
  let requestedLanes: string[] | undefined;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "--staged") {
      staged = true;
      continue;
    }
    if (token === "--lanes") {
      const value = tokens[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(`Missing value for --lanes. ${REVIEW_USAGE}`);
      }
      i += 1;
      requestedLanes = parseLaneList(value);
      continue;
    }
    if (token.startsWith("--lanes=")) {
      requestedLanes = parseLaneList(token.slice("--lanes=".length));
      continue;
    }
    if (token.startsWith("--")) {
      throw new Error(`Unknown option "${token}". ${REVIEW_USAGE}`);
    }
    if (base !== undefined) {
      throw new Error(`Unexpected extra argument "${token}". ${REVIEW_USAGE}`);
    }
    base = token;
  }

  if (staged && base !== undefined) {
    throw new Error(`Cannot combine --staged with base ref "${base}". ${REVIEW_USAGE}`);
  }
  return { base, staged, requestedLanes };
}

function parseLaneList(raw: string): string[] {
  const lanes = raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (lanes.length === 0) {
    throw new Error(`--lanes requires at least one lane name. ${REVIEW_USAGE}`);
  }
  return lanes;
}

function toResultStatus(status: AgentView["status"]): ReviewerResult["status"] {
  if (status === "done") return "done";
  if (status === "failed") return "failed";
  return "stopped";
}

export async function runReviewCommand(rest: string, ctx: ReviewCommandContext): Promise<void> {
  const { base, staged, requestedLanes } = parseReviewArgs(rest);
  const diff = collectReviewDiff({ projectRoot: ctx.projectRoot, base, staged });
  if (diff.isEmpty) {
    ctx.print(`Nothing to review (${diff.label} is empty).`);
    return;
  }

  const reviewers = pickReviewers({
    activeLane: ctx.activeLane,
    availableLanes: ctx.availableLanes,
    requestedLanes,
  });

  ctx.print(
    `Starting adversarial review of ${diff.label} (${diff.files.length} file${diff.files.length === 1 ? "" : "s"}) with ${reviewers.length} reviewer${reviewers.length === 1 ? "" : "s"}: ${reviewers.map((r) => r.label).join(" | ")}`,
  );
  ctx.setStatus?.(`reviewing (${reviewers.length} agents)`);

  let launched: AgentView[] = [];
  try {
    launched = await Promise.all(
      reviewers.map((reviewer) =>
        ctx.agents.start(
          { id: MAIN_AGENT_ID, depth: 0 },
          {
            description: `review (${reviewer.lens}) ${diff.label}`,
            prompt: buildReviewerPrompt({
              diff,
              lens: reviewer.lens,
              reviewerLabel: reviewer.label,
            }),
            definition: "explore",
            lane: reviewer.lane,
            isUserLed: false,
          },
        ),
      ),
    );

    const ids = launched.map((agent) => agent.id);
    let completed: readonly AgentView[];
    try {
      completed = await ctx.agents.wait(REVIEW_WATCHER_SEAT, ids, { signal: ctx.signal });
    } catch (error) {
      if (ctx.signal.aborted) {
        await Promise.allSettled(ids.map((id) => ctx.agents.stop(id)));
        ctx.print("Review cancelled.");
        return;
      }
      throw error;
    }

    const results: ReviewerResult[] = reviewers.map((reviewer, index) => {
      const view = completed[index]!;
      const status = toResultStatus(view.status);
      return {
        reviewer,
        rawReport: view.report,
        status,
        ...(status === "failed" ? { error: view.report } : {}),
      };
    });

    const synthesized = synthesizeReview(results, {
      diffLabel: diff.label,
      diffFiles: diff.files,
      truncated: diff.truncated,
    });
    ctx.print(formatReviewReport(synthesized, ctx.caps));
  } catch (error) {
    if (launched.length > 0 && ctx.signal.aborted) {
      await Promise.allSettled(launched.map((agent) => ctx.agents.stop(agent.id)));
      ctx.print("Review cancelled.");
      return;
    }
    throw error;
  } finally {
    ctx.setStatus?.(undefined);
  }
}
