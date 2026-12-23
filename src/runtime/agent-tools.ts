import {
  objectSchema,
  readOptionalFlag,
  readOptionalInteger,
  readOptionalText,
  readTextArgument,
  ToolArgumentError,
  type HarnessTool,
} from "../api-lane/toolset.js";
import type { PermissionPolicy } from "../core/types.js";
import {
  MAIN_AGENT_ID,
  MAX_AGENT_DEPTH,
  MAX_RUNNING_AGENTS,
  isUnfinished,
  type AgentManager,
  type AgentRuntime,
  type AgentSeat,
  type AgentView,
  type CopyMode,
} from "./agents.js";
import { describeLane } from "./second-opinion.js";

const DEFAULT_WAIT_MS = 600_000;
const MAX_WAIT_MS = 3_600_000;

export interface AgentToolsOptions<R extends AgentRuntime> {
  manager: AgentManager<R>;
  seat: AgentSeat;
  permissions: PermissionPolicy;
}

function readIds(args: Record<string, unknown>): string[] | undefined {
  const { ids } = args;
  if (ids === undefined || ids === null) return undefined;
  if (Array.isArray(ids) && ids.length > 0 && ids.every((id) => typeof id === "string")) return ids;
  throw new ToolArgumentError("ids must be a list of agent ids");
}

function readCopyMode(args: Record<string, unknown>): CopyMode | undefined {
  const mode = readOptionalText(args, "copy");
  if (mode === undefined || mode === "merge" || mode === "keep") return mode;
  throw new ToolArgumentError("copy must be merge or keep");
}

export function createAgentTools<R extends AgentRuntime>({
  manager,
  seat,
  permissions,
}: AgentToolsOptions<R>): HarnessTool[] {
  const describeResult = (agent: AgentView): string =>
    isUnfinished(agent)
      ? `${manager.describe(agent)}: ${agent.description}${agent.activity ? ` (now: ${agent.activity})` : ""}`
      : `${manager.describe(agent)}: ${agent.description}\n${agent.report}`;
  const describeWait = (agent: AgentView): { rawText: string; isError: boolean } => ({
    rawText:
      isUnfinished(agent)
        ? `The user did not want to wait, so ${agent.id} ${agent.status === "queued" ? "stays in the queue" : "continues in the background"}. Its report arrives when it finishes.`
        : describeResult(agent),
    isError: agent.status === "failed",
  });
  const isMain = seat.id === MAIN_AGENT_ID;

  const send: HarnessTool = {
    isConcurrencySafe: true,
    definition: {
      name: "agent_send",
      description: `Send a message to a running or finished agent. It keeps its context and reports back.${isMain ? "" : ` Use "${MAIN_AGENT_ID}" as the id for something the main agent should know before you finish; your final report goes there by itself.`}`,
      inputSchema: objectSchema(
        {
          id: { type: "string", description: `Such as ag_1, or "${MAIN_AGENT_ID}".` },
          message: { type: "string" },
          wait: { type: "boolean", description: "Block until it reports." },
        },
        ["id", "message"],
      ),
    },
    execute: async (args, { signal }) => {
      const id = readTextArgument(args, "id");
      const shouldWait = readOptionalFlag(args, "wait");
      if (shouldWait && id === MAIN_AGENT_ID) {
        throw new ToolArgumentError(`you cannot wait for ${MAIN_AGENT_ID}; keep working`);
      }
      const agent = await manager.send(seat, id, readTextArgument(args, "message"));
      if (!agent || !shouldWait) {
        const queued = agent?.status === "queued" ? " It is in the queue and reads this when it starts." : "";
        const note = agent ? `${queued} Its report arrives when it finishes.` : "";
        return { rawText: `Sent to ${id}.${note}`, isError: false };
      }
      const [answered] = await manager.wait(seat, [id], { signal });
      return describeWait(answered!);
    },
  };
  if (seat.depth >= MAX_AGENT_DEPTH) return [send];

  const types = manager.definitions
    .map(({ name, description }) => `${name} (${description.slice(0, 200)})`)
    .join("; ");
  const lanes = manager.lanes.length > 0 ? ` Ready here: ${manager.lanes.map(describeLane).join(", ")}.` : "";
  const start: HarnessTool = {
    isConcurrencySafe: true,
    definition: {
      name: "agent",
      description:
        "Start another agent with its own context. You get only its final report. Several agents can run at once.",
      inputSchema: objectSchema(
        {
          description: { type: "string", description: "Three to eight words." },
          prompt: {
            type: "string",
            description:
              "Complete brief: goal, relevant paths, constraints, and what to report. The agent sees nothing else of this conversation.",
          },
          agent: { type: "string", description: `Defaults to general. Types: ${types}.` },
          lane: {
            type: "string",
            description: `Provider, as <lane> or <lane>:<model>. Defaults to yours. Use another for a second opinion or when the user names one.${lanes}`,
          },
          copy: {
            type: "string",
            enum: ["merge", "keep"],
            description:
              "Own copy of the git repository, so agents can change the same files at once. merge: its changes come into the workspace when it finishes. keep: they stay apart, to compare.",
          },
          background: { type: "boolean", description: "Defaults to true. False waits for the report." },
        },
        ["description", "prompt"],
      ),
    },
    execute: async (args, { signal }) => {
      const definition = readOptionalText(args, "agent") ?? "general";
      const named = readOptionalText(args, "lane");
      const roomier = named ? undefined : manager.findRoomierLane(seat, definition);
      const lane = named ?? roomier?.lane;
      const description = readTextArgument(args, "description").split("\n", 1)[0]!.slice(0, 120);
      const prompt = readTextArgument(args, "prompt");
      const copy = readCopyMode(args);
      const isBackground = args["background"] === undefined || readOptionalFlag(args, "background");
      const decision = await permissions.check({
        toolName: "agent",
        target: lane ? `${definition} on ${lane}` : definition,
        subjects: [definition, ...(lane ? [lane] : [])],
        reason: description,
        args,
        access: "read",
        signal,
      });
      if (decision === "deny") {
        return { rawText: `Permission denied to start the agent ${definition}.`, isError: true };
      }
      const agent = await manager.start(seat, { description, prompt, definition, lane, copy });
      if (isBackground) {
        const name = `${agent.id} (${agent.definition} on ${agent.target.lane})`;
        const state =
          agent.status === "queued"
            ? `Queued ${name}, ${manager.countAhead(agent.id)} ahead of it: ${MAX_RUNNING_AGENTS} agents work at a time. It starts by itself.`
            : `Started ${name} in the background.`;
        return {
          rawText: `${state}${roomier ? ` It runs there because ${roomier.reason}.` : ""} Its report arrives when it finishes.`,
          isError: false,
        };
      }
      try {
        await manager.wait(seat, [agent.id], { signal });
      } catch (error) {
        await manager.stop(agent.id);
        throw error;
      }
      return describeWait(agent);
    },
  };

  const wait: HarnessTool = {
    isConcurrencySafe: true,
    definition: {
      name: "agent_wait",
      description:
        "Block until agents finish. Use it only when you can do nothing useful without their reports. Returns early when a message arrives for you.",
      inputSchema: objectSchema({
        ids: { type: "array", items: { type: "string" }, description: "Defaults to all that you started." },
        timeoutMs: {
          type: "integer",
          minimum: 1,
          maximum: MAX_WAIT_MS,
          description: `Defaults to ${DEFAULT_WAIT_MS}.`,
        },
      }),
    },
    execute: async (args, { signal }) => {
      const timeoutMs =
        readOptionalInteger(args, "timeoutMs", { max: MAX_WAIT_MS }) ?? DEFAULT_WAIT_MS;
      const pending = manager.ownedBy(seat.id).filter((agent) => isUnfinished(agent) && !agent.isUserLed);
      const ids = readIds(args) ?? pending.map(({ id }) => id);
      if (ids.length === 0) return { rawText: "No agents are running.", isError: false };
      const agents = await manager.wait(seat, ids, { signal, timeoutMs, stopOnNotice: true });
      return { rawText: agents.map(describeResult).join("\n\n"), isError: false };
    },
  };

  const stop: HarnessTool = {
    definition: {
      name: "agent_stop",
      description: "Stop a running or queued agent and the agents it started.",
      inputSchema: objectSchema(
        { id: { type: "string" } },
        ["id"],
      ),
    },
    execute: async (args) => {
      const agent = await manager.stop(readTextArgument(args, "id"));
      return { rawText: describeResult(agent), isError: false };
    },
  };
  return [start, send, wait, stop];
}
