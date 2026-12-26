import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { DEFAULT_SWARM_CHANNEL, type SwarmBoardMessage } from "../runtime/swarm-board.js";
import {
  buildCoordinatorGuidance,
  COORDINATOR_NAME,
  SWARM_STATE_FILENAME,
  type SwarmManager,
} from "../runtime/swarm.js";
import { isRich, type TermCaps } from "./ui/caps.js";
import { renderSwarmBoardInline, renderSwarmStatus } from "./ui/swarm-board.js";

const DEFAULT_INLINE_LIMIT = 25;
const MAX_TITLE_CHARS = 60;

export interface SwarmCommandContext {
  getManager: () => SwarmManager | undefined;
  ensureSwarm: (options?: { title?: string }) => SwarmManager;
  runCoordinatorTurn: (goal: string, guidance: string) => Promise<void>;
  openBoardWindow: (channel?: string) => Promise<void>;
  print: (text: string) => void;
  caps: TermCaps;
  isInteractive: boolean;
}

export function isSwarmInstantSubcommand(rest: string): boolean {
  const sub = rest.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return sub === "board" || sub === "status";
}

export function hasActiveSwarmState(sessionDir: string): boolean {
  const statePath = path.join(sessionDir, SWARM_STATE_FILENAME);
  if (!existsSync(statePath)) return false;
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8")) as { active?: unknown };
    return raw.active === true;
  } catch {
    return false;
  }
}

export function postUserMessage(
  manager: Pick<SwarmManager, "isActive" | "postMessage">,
  text: string,
  channel?: string,
): SwarmBoardMessage {
  if (!manager.isActive()) {
    throw new Error("Swarm is not active. Start one with /swarm <goal>.");
  }
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error("Message text must not be empty.");
  }
  const normalizedChannel = channel
    ? channel.trim().toLowerCase().replace(/^#/, "")
    : DEFAULT_SWARM_CHANNEL;
  return manager.postMessage({
    actor: "user",
    text: trimmed,
    channel: normalizedChannel || DEFAULT_SWARM_CHANNEL,
  });
}

function deriveSwarmTitle(goal: string): string {
  const singleLine = goal.replace(/\s+/g, " ").trim();
  if (singleLine.length <= MAX_TITLE_CHARS) return singleLine;
  return `${singleLine.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…`;
}

function parseBoardArgs(rest: string): { channel: string; limit?: number; hasLimit: boolean } {
  const tokens = rest.trim().split(/\s+/).filter(Boolean);
  let channel = DEFAULT_SWARM_CHANNEL;
  let limit: number | undefined;

  for (const token of tokens) {
    if (/^\d+$/.test(token)) {
      const parsed = Number.parseInt(token, 10);
      if (parsed >= 1) limit = parsed;
      continue;
    }
    if (token === "*") {
      channel = "*";
    } else {
      channel = token.toLowerCase().replace(/^#/, "");
    }
  }

  return { channel, limit, hasLimit: limit !== undefined };
}

function renderInlineBoard(
  manager: SwarmManager,
  channel: string,
  limit: number | undefined,
  caps: TermCaps,
): string {
  const picture = manager.getBoardPicture(channel, 0);
  const shownLimit = limit ?? DEFAULT_INLINE_LIMIT;
  const messages = picture.messages.slice(-shownLimit);
  return renderSwarmBoardInline(
    {
      title: picture.title,
      headSeq: picture.headSeq,
      activeChannel: picture.activeChannel,
      members: picture.members,
      channels: picture.channels,
      messages,
      ...(picture.messages.length > shownLimit
        ? { statusHint: `Showing last ${shownLimit} of ${picture.messages.length} messages.` }
        : {}),
    },
    caps,
  );
}

function requireActiveManager(ctx: SwarmCommandContext): SwarmManager {
  const manager = ctx.getManager();
  if (!manager || !manager.isActive()) {
    throw new Error("No active swarm in this session. Start one with /swarm <goal>.");
  }
  return manager;
}

function formatChannelLine(ch: { name: string; topic: string; subscribers: readonly string[]; archived: boolean }): string {
  const flags: string[] = [];
  if (ch.archived) flags.push("archived");
  flags.push(`${ch.subscribers.length} sub${ch.subscribers.length === 1 ? "" : "s"}`);
  const topic = ch.topic ? ` — ${ch.topic}` : "";
  return `  #${ch.name} (${flags.join(", ")})${topic}`;
}

export async function runSwarmCommand(rest: string, ctx: SwarmCommandContext): Promise<void> {
  const trimmed = rest.trim();

  if (trimmed === "") {
    const manager = requireActiveManager(ctx);
    if (isRich(ctx.caps) && ctx.isInteractive) {
      await ctx.openBoardWindow(DEFAULT_SWARM_CHANNEL);
    } else {
      ctx.print(renderInlineBoard(manager, DEFAULT_SWARM_CHANNEL, undefined, ctx.caps));
    }
    return;
  }

  const firstSpace = trimmed.search(/\s/);
  const sub = (firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)).toLowerCase();
  const tail = firstSpace === -1 ? "" : trimmed.slice(firstSpace + 1).trim();

  switch (sub) {
    case "board": {
      const manager = requireActiveManager(ctx);
      const { channel, limit, hasLimit } = parseBoardArgs(tail);
      if (!hasLimit && isRich(ctx.caps) && ctx.isInteractive) {
        await ctx.openBoardWindow(channel);
      } else {
        ctx.print(renderInlineBoard(manager, channel, limit, ctx.caps));
      }
      return;
    }

    case "status": {
      const manager = requireActiveManager(ctx);
      const picture = manager.getBoardPicture(DEFAULT_SWARM_CHANNEL, 0);
      const monitor = manager.isMonitorEnabled() ? "on" : "off";
      ctx.print(`${renderSwarmStatus(picture, ctx.caps)}\nMonitor: ${monitor}`);
      return;
    }

    case "post": {
      const manager = requireActiveManager(ctx);
      if (!tail) {
        throw new Error("Usage: /swarm post [#channel] <message>");
      }
      let channel = DEFAULT_SWARM_CHANNEL;
      let message = tail;
      if (tail.startsWith("#")) {
        const sp = tail.search(/\s/);
        if (sp === -1) {
          throw new Error("Usage: /swarm post [#channel] <message>");
        }
        channel = tail.slice(1, sp).toLowerCase();
        message = tail.slice(sp + 1).trim();
      }
      const posted = postUserMessage(manager, message, channel);
      ctx.print(`Posted #${posted.seq} to #${posted.channel}.`);
      return;
    }

    case "channel": {
      const manager = requireActiveManager(ctx);
      const parts = tail ? tail.split(/\s+/) : [];
      const op = (parts[0] ?? "list").toLowerCase();
      switch (op) {
        case "list": {
          const result = manager.channelOp({ actor: COORDINATOR_NAME, op: "list" });
          const channels = result.channels ?? [];
          if (channels.length === 0) {
            ctx.print("No channels.");
          } else {
            ctx.print(["Channels:", ...channels.map(formatChannelLine)].join("\n"));
          }
          return;
        }
        case "create": {
          const name = parts[1];
          if (!name) throw new Error("Usage: /swarm channel create <name> [topic]");
          const topic = parts.slice(2).join(" ").trim() || undefined;
          const result = manager.channelOp({
            actor: COORDINATOR_NAME,
            op: "create",
            channel: name,
            topic,
          });
          ctx.print(`Created channel #${result.channel!.name}.`);
          return;
        }
        case "subscribe": {
          const channel = parts[1];
          const member = parts[2];
          if (!channel || !member) {
            throw new Error("Usage: /swarm channel subscribe <channel> <member>");
          }
          const result = manager.channelOp({
            actor: COORDINATOR_NAME,
            op: "subscribe",
            channel,
            name: member,
          });
          ctx.print(`Subscribed ${result.member!.name} to #${result.channel!.name}.`);
          return;
        }
        case "unsubscribe": {
          const channel = parts[1];
          const member = parts[2];
          if (!channel || !member) {
            throw new Error("Usage: /swarm channel unsubscribe <channel> <member>");
          }
          const result = manager.channelOp({
            actor: COORDINATOR_NAME,
            op: "unsubscribe",
            channel,
            name: member,
          });
          ctx.print(`Unsubscribed ${result.member!.name} from #${result.channel!.name}.`);
          return;
        }
        case "archive": {
          const channel = parts[1];
          if (!channel) throw new Error("Usage: /swarm channel archive <channel>");
          const result = manager.channelOp({
            actor: COORDINATOR_NAME,
            op: "archive",
            channel,
          });
          ctx.print(`Archived channel #${result.channel!.name}.`);
          return;
        }
        default:
          throw new Error(
            "Usage: /swarm channel <list | create <name> [topic] | subscribe <ch> <member> | unsubscribe <ch> <member> | archive <ch>>",
          );
      }
    }

    case "kill": {
      const manager = requireActiveManager(ctx);
      const tokens = tail.split(/\s+/).filter(Boolean);
      const deleteBranch = tokens.includes("--delete-branch");
      const target = tokens.find((token) => !token.startsWith("--"));
      if (!target) {
        throw new Error("Usage: /swarm kill <name|all> [--delete-branch]");
      }
      if (target === "all") {
        const liveWorkers = manager
          .status()
          .members.filter((m) => m.role === "worker" && m.state !== "killed");
        if (liveWorkers.length === 0) {
          ctx.print("No live swarm workers to kill.");
          return;
        }
        const killedNames: string[] = [];
        for (const worker of liveWorkers) {
          const killed = await manager.killWorker({
            actor: COORDINATOR_NAME,
            name: worker.name,
            deleteBranch,
          });
          killedNames.push(...killed.map((m) => m.name));
        }
        ctx.print(
          `Killed ${killedNames.length} worker${killedNames.length === 1 ? "" : "s"}: ${killedNames.join(", ")}${deleteBranch ? " (branches deleted)" : " (branches preserved)"}.`,
        );
        return;
      }
      const killed = await manager.killWorker({
        actor: COORDINATOR_NAME,
        name: target,
        deleteBranch,
      });
      ctx.print(
        `Killed ${killed.length} worker${killed.length === 1 ? "" : "s"}: ${killed.map((m) => m.name).join(", ")}${deleteBranch ? " (branches deleted)" : " (branches preserved)"}.`,
      );
      return;
    }

    case "monitor": {
      const manager = requireActiveManager(ctx);
      const op = (tail.split(/\s+/)[0] || "status").toLowerCase();
      if (op === "on") {
        manager.setMonitorEnabled(true);
        ctx.print("Swarm stall monitor enabled.");
        return;
      }
      if (op === "off") {
        manager.setMonitorEnabled(false);
        ctx.print("Swarm stall monitor disabled.");
        return;
      }
      if (op === "status") {
        ctx.print(`Swarm stall monitor is ${manager.isMonitorEnabled() ? "on" : "off"}.`);
        return;
      }
      throw new Error("Usage: /swarm monitor <on|off|status>");
    }

    default: {
      const title = deriveSwarmTitle(trimmed);
      const manager = ctx.ensureSwarm({ title });
      const guidance = buildCoordinatorGuidance(manager.status().title);
      await ctx.runCoordinatorTurn(trimmed, guidance);
      return;
    }
  }
}
