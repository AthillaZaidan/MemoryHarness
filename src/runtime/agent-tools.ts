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
  type AgentManager,
  type AgentRuntime,
  type AgentSeat,
  type AgentView,
} from "./agents.js";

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

export function createAgentTools<R extends AgentRuntime>({
  manager,
  seat,
  permissions,
}: AgentToolsOptions<R>): HarnessTool[] {
  const describeResult = (agent: AgentView): string =>
    agent.status === "running"
      ? `${manager.describe(agent)}: ${agent.description}${agent.activity ? ` (now: ${agent.activity})` : ""}`
      : `${manager.describe(agent)}: ${agent.description}\n${agent.report}`;
  const isMain = seat.id === MAIN_AGENT_ID;

  const send: HarnessTool = {
    isConcurrencySafe: true,
    definition: {
      name: "agent_send",
      description: `Send a message to an agent. A finished agent continues with its context intact and reports back; a running agent sees the message at its next step.${isMain ? "" : ` Use "${MAIN_AGENT_ID}" as the id for something the main agent should know before you finish; your final report goes there by itself.`} Set wait to block until the agent reports.`,
      inputSchema: objectSchema(
        {
          id: { type: "string", description: `Agent id such as ag_1, or "${MAIN_AGENT_ID}".` },
          message: { type: "string", description: "The question or instruction." },
          wait: { type: "boolean", description: "Wait for the agent's next report." },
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
        const note = agent ? " Its report arrives when it finishes." : "";
        return { rawText: `Sent to ${id}.${note}`, isError: false };
      }
      const [answered] = await manager.wait(seat, [id], { signal });
      return { rawText: describeResult(answered!), isError: answered!.status === "failed" };
    },
  };
  if (seat.depth >= MAX_AGENT_DEPTH) return [send];

  const types = manager.definitions
    .map(({ name, description }) => `${name} (${description.slice(0, 200)})`)
    .join("; ");
  const lanes = manager.lanes.length > 0 ? ` Ready here: ${manager.lanes.join(", ")}.` : "";
  const start: HarnessTool = {
    isConcurrencySafe: true,
    definition: {
      name: "agent",
      description:
        "Start another agent with its own context for a self-contained task. It runs in the background and you are told when it finishes; set background to false to wait for its report instead. Several agents can run at once.",
      inputSchema: objectSchema(
        {
          description: { type: "string", description: "The task in three to eight words." },
          prompt: {
            type: "string",
            description:
              "The complete brief: goal, relevant paths, constraints, and what to report. The agent sees nothing else of this conversation.",
          },
          agent: { type: "string", description: `Agent type, general by default. Types: ${types}.` },
          lane: {
            type: "string",
            description: `Provider that runs the agent, as <lane> or <lane>:<model>. Defaults to yours.${lanes}`,
          },
          background: { type: "boolean", description: "Defaults to true." },
        },
        ["description", "prompt"],
      ),
    },
    execute: async (args, { signal }) => {
      const definition = readOptionalText(args, "agent") ?? "general";
      const lane = readOptionalText(args, "lane");
      const description = readTextArgument(args, "description").split("\n", 1)[0]!.slice(0, 120);
      const prompt = readTextArgument(args, "prompt");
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
      const agent = await manager.start(seat, { description, prompt, definition, lane });
      if (isBackground) {
        return {
          rawText: `Started ${agent.id} (${agent.definition} on ${agent.target.lane}) in the background. Its report arrives when it finishes.`,
          isError: false,
        };
      }
      try {
        await manager.wait(seat, [agent.id], { signal });
      } catch (error) {
        await manager.stop(agent.id);
        throw error;
      }
      return { rawText: describeResult(agent), isError: agent.status === "failed" };
    },
  };

  const wait: HarnessTool = {
    isConcurrencySafe: true,
    definition: {
      name: "agent_wait",
      description:
        "Block until agents finish and return their reports. Use it only when you can do nothing useful without them. Returns early when a message arrives for you. Without ids, waits for all agents that you started.",
      inputSchema: objectSchema({
        ids: { type: "array", items: { type: "string" }, description: "Agent ids such as ag_1." },
        timeoutMs: {
          type: "integer",
          minimum: 1,
          maximum: MAX_WAIT_MS,
          description: `Longest wait in milliseconds. Defaults to ${DEFAULT_WAIT_MS}.`,
        },
      }),
    },
    execute: async (args, { signal }) => {
      const timeoutMs =
        readOptionalInteger(args, "timeoutMs", { max: MAX_WAIT_MS }) ?? DEFAULT_WAIT_MS;
      const running = manager.ownedBy(seat.id).filter(({ status }) => status === "running");
      const ids = readIds(args) ?? running.map(({ id }) => id);
      if (ids.length === 0) return { rawText: "No agents are running.", isError: false };
      const agents = await manager.wait(seat, ids, { signal, timeoutMs, stopOnNotice: true });
      return { rawText: agents.map(describeResult).join("\n\n"), isError: false };
    },
  };

  const stop: HarnessTool = {
    definition: {
      name: "agent_stop",
      description: "Stop a running agent and the agents it started.",
      inputSchema: objectSchema(
        { id: { type: "string", description: "Agent id such as ag_1." } },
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
