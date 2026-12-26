import {
  objectSchema,
  readOptionalFlag,
  readOptionalText,
  readTextArgument,
  ToolArgumentError,
  type HarnessTool,
} from "../api-lane/toolset.js";
import type { PermissionPolicy } from "../core/types.js";

export const SESSION_TOOL_NAME = "session";

const REPORTS = ["stats", "context", "tree", "sessions", "permissions", "mcp", "doctor", "help"] as const;
const CHANGES = ["undo", "redo", "model", "effort", "compact", "clear", "resume", "export", "fork", "plan"] as const;
const FILE_CHANGES: ReadonlySet<SessionChangeName> = new Set(["undo", "redo", "export"]);

export type SessionReportName = (typeof REPORTS)[number];
export type SessionChangeName = (typeof CHANGES)[number];

export interface PlannedChange {
  name: SessionChangeName;
  argument: string;
  continues: boolean;
}

export interface SessionControl {
  report(name: SessionReportName, argument: string): string | Promise<string>;
  check(change: PlannedChange): void;
  plan(change: PlannedChange): void;
}

export interface SessionToolOptions {
  control: SessionControl | undefined;
  permissions: PermissionPolicy;
}

const includes = <T extends string>(names: readonly T[], name: string): name is T =>
  (names as readonly string[]).includes(name);

export function createSessionTool({ control, permissions }: SessionToolOptions): HarnessTool {
  return {
    definition: {
      name: SESSION_TOOL_NAME,
      description:
        "Run a session feature the user asks for, never unasked. Returns stats (cost, tokens, limits), context, tree, sessions, permissions, mcp, doctor, help. Runs after your turn: undo, redo, model, effort, compact, clear, resume, export, fork, plan (enter read-only plan mode only; never exit).",
      inputSchema: objectSchema(
        {
          action: { type: "string", enum: [...REPORTS, ...CHANGES] },
          argument: {
            type: "string",
            description:
              "sessions: search words. undo/redo: turn count. model: opus, gemini, ... effort: none..max. compact: focus. resume: id. export: path. fork: optional session name. plan: 'on', 'status', or goal (cannot pass 'off').",
          },
          continue: {
            type: "boolean",
            description: "The message asks for more work; you get it again then.",
          },
        },
        ["action"],
      ),
    },
    execute: async (args, { signal }) => {
      const name = readTextArgument(args, "action");
      const argument = readOptionalText(args, "argument")?.trim() ?? "";
      if (/[\r\n]/.test(argument)) throw new ToolArgumentError("argument must be one line");
      const isReport = includes(REPORTS, name);
      if (!isReport && !includes(CHANGES, name)) {
        throw new ToolArgumentError(`action must be one of ${[...REPORTS, ...CHANGES].join(", ")}`);
      }
      if (name === "plan" && argument.toLowerCase() === "off") {
        throw new ToolArgumentError("The model cannot exit plan mode; only the user can run /plan off.");
      }
      if (!control) return { rawText: "This run has no session to control.", isError: true };
      const change = isReport ? undefined : { name, argument, continues: readOptionalFlag(args, "continue") };
      if (change) control.check(change);
      const decision = await permissions.check({
        toolName: SESSION_TOOL_NAME,
        target: [name, argument].filter(Boolean).join(" "),
        subjects: [name],
        reason: "The user asked for it",
        args,
        access: change && FILE_CHANGES.has(change.name) ? "write" : "read",
        signal,
      });
      if (decision === "deny") return { rawText: `Permission denied: ${name}`, isError: true };
      if (isReport) return { rawText: (await control.report(name, argument)) || "Nothing to show.", isError: false };
      control.plan(change!);
      return {
        rawText: `Planned. ${name} runs as soon as your turn ends${change!.continues ? ", and then the user's message comes back for the rest of the work" : ""}. End your turn now, with at most one short sentence and no other work.`,
        isError: false,
      };
    },
  };
}
