import type { LaneEvent } from "../core/types.js";

export interface PluginToolContext {
  workspace: string;
  toolCallId: string;
  signal?: AbortSignal;
}

export interface PluginToolOutput {
  text: string;
  isError?: boolean;
  images?: readonly { mediaType: string; data: Uint8Array }[];
}

export interface PluginTool {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
  isReadOnly?: boolean;
  execute(
    args: Record<string, any>,
    context: PluginToolContext,
  ): Promise<string | PluginToolOutput> | string | PluginToolOutput;
}

export interface PluginCommand {
  name: string;
  description: string;
  run(
    argumentText: string,
    context: { workspace: string },
  ): Promise<PluginCommandResult> | PluginCommandResult;
}

export type PluginCommandResult = string | { prompt?: string; message?: string } | void;

export interface PluginToolCall {
  toolName: string;
  args: Record<string, unknown>;
  agentId: string;
  signal?: AbortSignal;
}

export type BeforeToolResult = { args?: Record<string, unknown>; block?: string } | void;
export type AfterToolResult = { text?: string; isError?: boolean } | void;

export interface PluginParts {
  tools?: readonly PluginTool[];
  commands?: readonly PluginCommand[];
  systemPrompt?: string;
  beforeTool?(call: PluginToolCall): Promise<BeforeToolResult> | BeforeToolResult;
  afterTool?(
    call: PluginToolCall,
    result: { text: string; isError: boolean },
  ): Promise<AfterToolResult> | AfterToolResult;
  onEvent?(event: LaneEvent, context: { agentId: string }): void;
  dispose?(): Promise<void> | void;
}

export interface PluginContext {
  workspace: string;
  options: Readonly<Record<string, unknown>>;
  log(message: string): void;
}

export interface Plugin {
  name: string;
  setup(context: PluginContext): Promise<PluginParts | void> | PluginParts | void;
}

export function definePlugin(plugin: Plugin): Plugin {
  return plugin;
}

export function defineTool(tool: PluginTool): PluginTool {
  return tool;
}
