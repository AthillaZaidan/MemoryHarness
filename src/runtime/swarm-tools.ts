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
import type { AgentRuntime } from "./agents.js";
import type { SwarmBoardMessage } from "./swarm-board.js";
import type {
  SwarmChannelOpInput,
  SwarmManager,
  SwarmMember,
  SwarmStatus,
  SwarmWorkspaceMode,
} from "./swarm.js";

export interface SwarmToolsOptions<R extends AgentRuntime = AgentRuntime> {
  manager: SwarmManager<R>;
  memberName: string;
  permissions: PermissionPolicy;
}

const SWARM_ACTIONS = [
  "status",
  "models",
  "add",
  "model",
  "kill",
  "title",
  "channel",
] as const;

const CHANNEL_OPS = [
  "create",
  "subscribe",
  "unsubscribe",
  "list",
  "archive",
] as const;

type SwarmAction = (typeof SWARM_ACTIONS)[number];
type ChannelOp = (typeof CHANNEL_OPS)[number];

function readOptionalStringArray(
  args: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new ToolArgumentError(`${key} must be an array of strings`);
  }
  return value;
}

function readOptionalIntegerArray(
  args: Record<string, unknown>,
  key: string,
): number[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === "number" && Number.isInteger(item) && item >= 1)
  ) {
    throw new ToolArgumentError(`${key} must be an array of positive integers`);
  }
  return value;
}

function readAction(args: Record<string, unknown>): SwarmAction {
  const raw = readTextArgument(args, "action");
  if ((SWARM_ACTIONS as readonly string[]).includes(raw)) {
    return raw as SwarmAction;
  }
  throw new ToolArgumentError(`action must be one of: ${SWARM_ACTIONS.join(", ")}`);
}

function readChannelOp(args: Record<string, unknown>): ChannelOp {
  const raw = readTextArgument(args, "op");
  if ((CHANNEL_OPS as readonly string[]).includes(raw)) {
    return raw as ChannelOp;
  }
  throw new ToolArgumentError(`op must be one of: ${CHANNEL_OPS.join(", ")}`);
}

function readWorkspaceMode(args: Record<string, unknown>): SwarmWorkspaceMode | undefined {
  const raw = readOptionalText(args, "workspace");
  if (raw === undefined || raw === "inherit" || raw === "share") return raw;
  throw new ToolArgumentError('workspace must be "inherit" or "share"');
}

function formatMemberSummary(m: SwarmMember): string {
  const bits = [`${m.name} (${m.role}, ${m.state}, ${m.lane}:${m.model})`];
  if (m.channels.length > 0) bits.push(`channels: ${m.channels.map((c) => `#${c}`).join(",")}`);
  if (m.parkedOn) {
    bits.push(`parked since #${m.parkedOn.since}${m.parkedOn.mentionsOnly ? " (@)" : " (all)"}`);
  }
  if (m.lastPostSeq !== undefined) bits.push(`lastPost: #${m.lastPostSeq}`);
  if (m.worktree) bits.push(`branch: ${m.worktree.branch}`);
  if (m.groupPrefix) bits.push(`group: ${m.groupPrefix}`);
  return bits.join(" | ");
}

function formatStatus(status: SwarmStatus): string {
  const lines = [
    `Swarm "${status.title}" (${status.active ? "active" : "inactive"}, head #${status.headSeq}, monitor ${status.monitorEnabled ? "on" : "off"})`,
    `Members (${status.members.length}):`,
    ...status.members.map((m) => `  - ${formatMemberSummary(m)}`),
    `Channels (${status.channels.length}):`,
    ...status.channels.map(
      (ch) =>
        `  - #${ch.name} (${ch.subscribers.length} subs${ch.archived ? ", archived" : ""})${ch.topic ? `: ${ch.topic}` : ""}`,
    ),
  ];
  return lines.join("\n");
}

function formatMessages(messages: readonly SwarmBoardMessage[]): string {
  if (messages.length === 0) return "No messages.";
  return messages
    .map((msg) => `#${msg.seq} [${msg.channel}] ${msg.agent} (${msg.ts}): ${msg.text}`)
    .join("\n");
}

export function createSwarmTools<R extends AgentRuntime = AgentRuntime>({
  manager,
  memberName,
  permissions,
}: SwarmToolsOptions<R>): HarnessTool[] {
  const swarmTool: HarnessTool = {
    isConcurrencySafe: false,
    definition: {
      name: "swarm",
      description:
        "Manage the native swarm roster, models, title, and channels. Actions: status, models, add, model, kill, title, channel.",
      inputSchema: objectSchema(
        {
          action: {
            type: "string",
            enum: [...SWARM_ACTIONS],
            description: "Swarm action to perform.",
          },
          name: {
            type: "string",
            description:
              "Worker/member name (lowercase a-z0-9_-, max 24 chars), group prefix, or \"all\"/\"coordinator\" for model switches.",
          },
          brief: {
            type: "string",
            description: "Public assignment brief for add; posted to the board mentioning @<name>.",
          },
          lane: {
            type: "string",
            description: "Provider lane for add/model.",
          },
          model: {
            type: "string",
            description: "Model id for add/model.",
          },
          workspace: {
            type: "string",
            enum: ["inherit", "share"],
            description: 'Workspace mode for add: "inherit" shares root, "share" creates a persistent git worktree branch.',
          },
          fork: {
            type: "string",
            description: 'Existing member name or "coordinator" whose session history to fork for add.',
          },
          n: {
            type: "integer",
            minimum: 1,
            description: "Number of homogeneous worker copies to spawn (<name>-1..n) for add.",
          },
          tasks: {
            type: "array",
            items: { type: "string" },
            description: "Per-worker slice tasks (<name>-1..k) combined with brief for add.",
          },
          channels: {
            type: "array",
            items: { type: "string" },
            description: "Initial channel subscriptions for add (workers inherit actor channels if omitted).",
          },
          title: {
            type: "string",
            description: "New swarm title (coordinator only, for action=title).",
          },
          delete_branch: {
            type: "boolean",
            description: "For kill: also delete the worker's swarm-* git branch (defaults to false to keep unmerged commits).",
          },
          op: {
            type: "string",
            enum: [...CHANNEL_OPS],
            description: "Channel operation for action=channel.",
          },
          channel: {
            type: "string",
            description: "Channel name (without #) for action=channel.",
          },
          topic: {
            type: "string",
            description: "Channel topic for action=channel, op=create.",
          },
        },
        ["action"],
      ),
    },
    execute: async (args, { signal }) => {
      const action = readAction(args);

      switch (action) {
        case "status":
          return { rawText: formatStatus(manager.status()), isError: false };

        case "models": {
          const models = await manager.listModels();
          if (models.length === 0) {
            return { rawText: "No models available.", isError: false };
          }
          const lines = models.map((m) => {
            const avail = m.available === false ? " (unavailable)" : "";
            const label = m.label ? ` — ${m.label}` : "";
            return `- ${m.lane}:${m.modelId}${label}${avail}`;
          });
          return { rawText: lines.join("\n"), isError: false };
        }

        case "add": {
          const name = readTextArgument(args, "name");
          const brief = readTextArgument(args, "brief");
          const lane = readOptionalText(args, "lane");
          const model = readOptionalText(args, "model");
          const workspace = readWorkspaceMode(args);
          const fork = readOptionalText(args, "fork");
          const n = readOptionalInteger(args, "n", { min: 1 });
          const tasks = readOptionalStringArray(args, "tasks");
          const channels = readOptionalStringArray(args, "channels");

          const decision = await permissions.check({
            toolName: "swarm",
            target: lane ? `${name} on ${lane}` : name,
            subjects: [name, ...(lane ? [lane] : [])],
            reason: brief.slice(0, 120),
            args,
            access: "execute",
            signal,
          });
          if (decision === "deny") {
            return {
              rawText: `Permission denied to add swarm worker "${name}".`,
              isError: true,
            };
          }

          const added = await manager.addWorker({
            actor: memberName,
            name,
            brief,
            lane,
            model,
            workspace,
            fork,
            n,
            tasks,
            channels,
          });
          return {
            rawText: `Added ${added.length} worker${added.length === 1 ? "" : "s"}:\n${added.map((m) => `- ${formatMemberSummary(m)}`).join("\n")}`,
            isError: false,
          };
        }

        case "model": {
          const name = readOptionalText(args, "name");
          const lane = readOptionalText(args, "lane");
          const model = readOptionalText(args, "model");
          const updated = await manager.switchModel({
            actor: memberName,
            name,
            lane,
            model,
          });
          return {
            rawText: `Switched model for ${updated.length} member${updated.length === 1 ? "" : "s"}:\n${updated.map((m) => `- ${formatMemberSummary(m)}`).join("\n")}`,
            isError: false,
          };
        }

        case "kill": {
          const name = readTextArgument(args, "name");
          const deleteBranch = readOptionalFlag(args, "delete_branch");
          const killed = await manager.killWorker({
            actor: memberName,
            name,
            deleteBranch,
          });
          return {
            rawText: `Killed ${killed.length} worker${killed.length === 1 ? "" : "s"}: ${killed.map((m) => m.name).join(", ")}${deleteBranch ? " (branches deleted)" : " (branches preserved)"}.`,
            isError: false,
          };
        }

        case "title": {
          const title = readTextArgument(args, "title");
          const status = manager.setTitle({ actor: memberName, title });
          return { rawText: `Swarm title set to "${status.title}".`, isError: false };
        }

        case "channel": {
          const op = readChannelOp(args);
          const channel = readOptionalText(args, "channel");
          const topic = readOptionalText(args, "topic");
          const name = readOptionalText(args, "name");
          const result = manager.channelOp({
            actor: memberName,
            op,
            channel,
            topic,
            name,
          } satisfies SwarmChannelOpInput);

          if (result.op === "list") {
            const list = result.channels ?? [];
            return {
              rawText:
                list.length === 0
                  ? "No channels."
                  : list
                      .map(
                        (ch) =>
                          `- #${ch.name} (${ch.subscribers.length} subs${ch.archived ? ", archived" : ""})${ch.topic ? `: ${ch.topic}` : ""}`,
                      )
                      .join("\n"),
              isError: false,
            };
          }
          if (result.op === "create") {
            return { rawText: `Created channel #${result.channel!.name}.`, isError: false };
          }
          if (result.op === "archive") {
            return { rawText: `Archived channel #${result.channel!.name}.`, isError: false };
          }
          const verb = result.op === "subscribe" ? "Subscribed" : "Unsubscribed";
          return {
            rawText: `${verb} ${result.member!.name} ${result.op === "subscribe" ? "to" : "from"} #${result.channel!.name}.`,
            isError: false,
          };
        }
      }
    },
  };

  const postMessageTool: HarnessTool = {
    isConcurrencySafe: false,
    definition: {
      name: "post_message",
      description:
        "Post a message to the shared swarm board. Mention @name, @group, @#channel, or @all to wake sleeping members.",
      inputSchema: objectSchema(
        {
          text: { type: "string", description: "Message text to post." },
          channel: {
            type: "string",
            description: 'Target channel without "#" (defaults to "main").',
          },
        },
        ["text"],
      ),
    },
    execute: async (args) => {
      const text = readTextArgument(args, "text");
      const channel = readOptionalText(args, "channel");
      const msg = manager.postMessage({ actor: memberName, text, channel });
      return {
        rawText: `Posted #${msg.seq} to #${msg.channel}.`,
        isError: false,
      };
    },
  };

  const readBoardTool: HarnessTool = {
    isConcurrencySafe: true,
    definition: {
      name: "read_board",
      description:
        "Read messages from the shared swarm board (oldest first when since is provided), or inspect roster status.",
      inputSchema: objectSchema({
        since: {
          type: "integer",
          minimum: 0,
          description: "Return messages with seq > since.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Maximum messages to return (defaults to 20).",
        },
        seqs: {
          type: "array",
          items: { type: "integer", minimum: 1 },
          description: "Return exactly these sequence numbers.",
        },
        channel: {
          type: "string",
          description: 'Filter to a single channel (or "*" for all channels).',
        },
        status: {
          type: "boolean",
          description: "Return swarm roster status instead of messages.",
        },
      }),
    },
    execute: async (args) => {
      const since = readOptionalInteger(args, "since", { min: 0 });
      const limit = readOptionalInteger(args, "limit", { min: 1, max: 200 });
      const seqs = readOptionalIntegerArray(args, "seqs");
      const channel = readOptionalText(args, "channel");
      const status = readOptionalFlag(args, "status");

      const result = manager.readBoard({
        actor: memberName,
        since,
        limit,
        seqs,
        channel,
        status,
      });

      if (result.status) {
        return { rawText: formatStatus(result.status), isError: false };
      }
      return { rawText: formatMessages(result.messages ?? []), isError: false };
    },
  };

  const swarmWaitTool: HarnessTool = {
    isConcurrencySafe: true,
    definition: {
      name: "swarm_wait",
      description:
        "Sleep reactively on the swarm board until a matching message arrives after since. Releases concurrency slot while parked.",
      inputSchema: objectSchema(
        {
          since: {
            type: "integer",
            minimum: 0,
            description: "Highest sequence number you have already read.",
          },
          mentions_only: {
            type: "boolean",
            description:
              "When true (default), wake only for @<name>, @<group>, @all, or @#<subscribed-channel>.",
          },
        },
        ["since"],
      ),
    },
    execute: async (args, { signal }) => {
      const since = args["since"];
      if (typeof since !== "number" || !Number.isInteger(since) || since < 0) {
        throw new ToolArgumentError("since must be a non-negative integer");
      }
      const mentionsOnly =
        args["mentions_only"] === undefined || args["mentions_only"] === null
          ? true
          : readOptionalFlag(args, "mentions_only");

      const messages = await manager.waitBoard({
        actor: memberName,
        since,
        mentionsOnly,
        signal,
      });
      if (signal?.aborted) {
        return { rawText: "swarm_wait interrupted.", isError: true };
      }
      return { rawText: formatMessages(messages), isError: false };
    },
  };

  return [swarmTool, postMessageTool, readBoardTool, swarmWaitTool];
}
