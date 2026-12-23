import type { SupportsMedia } from "../core/read-media.js";
import type { ToolCall, ToolDefinition } from "../core/types.js";
import { CORE_TOOL_DEFINITIONS, type ToolExecution } from "./tools.js";

export interface ToolCallContext {
  toolCallId: string;
  signal?: AbortSignal;
  supportsMedia?: SupportsMedia;
  toolSet?: ToolExecutor;
}

export interface HarnessTool {
  definition: ToolDefinition;
  isConcurrencySafe?: boolean;
  execute(args: Record<string, unknown>, context: ToolCallContext): Promise<ToolExecution>;
}

export interface ToolExecutor {
  readonly definitions?: readonly ToolDefinition[];
  isConcurrencySafe?(call: ToolCall): boolean;
  execute(call: ToolCall, signal?: AbortSignal): Promise<ToolExecution>;
}

export interface ToolHooks {
  before(
    call: ToolCall,
    signal?: AbortSignal,
  ): Promise<{ args: Record<string, unknown> } | { block: string }>;
  after(call: ToolCall, execution: ToolExecution, signal?: AbortSignal): Promise<ToolExecution>;
}

export interface ToolSetOptions {
  core: ToolExecutor;
  coreDefinitions?: readonly ToolDefinition[];
  extensions?: () => readonly HarnessTool[];
  isEnabled?: (name: string) => boolean;
  supportsMedia?: SupportsMedia;
  hooks?: ToolHooks;
}

export class ToolArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolArgumentError";
  }
}

const CONCURRENT_CORE_TOOLS: ReadonlySet<string> = new Set(["read_file", "grep", "glob"]);
const CONTROL_TOOLS: ReadonlySet<string> = new Set(["branch", "fold", "discard", "unfold"]);

export class ToolSet implements ToolExecutor {
  private readonly options: ToolSetOptions;

  constructor(options: ToolSetOptions) {
    this.options = options;
  }

  get definitions(): readonly ToolDefinition[] {
    const { coreDefinitions = CORE_TOOL_DEFINITIONS, isEnabled = () => true } = this.options;
    const names = new Set<string>();
    return [...coreDefinitions, ...this.extensions.map(({ definition }) => definition)].filter(
      ({ name }) => {
        if (names.has(name) || !isEnabled(name)) return false;
        names.add(name);
        return true;
      },
    );
  }

  isConcurrencySafe({ name }: ToolCall): boolean {
    if (CONCURRENT_CORE_TOOLS.has(name)) return true;
    return this.find(name)?.isConcurrencySafe === true;
  }

  async execute(call: ToolCall, signal?: AbortSignal): Promise<ToolExecution> {
    const { isEnabled = () => true, hooks } = this.options;
    if (!isEnabled(call.name)) {
      return { rawText: `${call.name} is not available to this agent.`, isError: true };
    }
    if (!hooks) return this.run(call, signal);
    const decision = await hooks.before(call, signal);
    if ("block" in decision) return { rawText: decision.block, isError: true };
    const changed = { ...call, args: decision.args };
    return hooks.after(changed, await this.run(changed, signal), signal);
  }

  private async run(call: ToolCall, signal?: AbortSignal): Promise<ToolExecution> {
    const { core, supportsMedia } = this.options;
    const tool = this.isCoreTool(call.name) ? undefined : this.find(call.name);
    if (!tool) return core.execute(call, signal);
    try {
      signal?.throwIfAborted();
      return await tool.execute(call.args, {
        toolCallId: call.id,
        signal,
        supportsMedia,
        toolSet: this,
      });
    } catch (error) {
      if (signal?.aborted) return { rawText: `${call.name} interrupted by user.`, isError: true };
      const message = error instanceof Error ? error.message : String(error);
      return { rawText: `${call.name} failed: ${message}`, isError: true };
    }
  }

  private get extensions(): readonly HarnessTool[] {
    return this.options.extensions?.() ?? [];
  }

  private find(name: string): HarnessTool | undefined {
    return this.extensions.find(({ definition }) => definition.name === name);
  }

  private isCoreTool(name: string): boolean {
    const { coreDefinitions = CORE_TOOL_DEFINITIONS } = this.options;
    return CONTROL_TOOLS.has(name) || coreDefinitions.some((definition) => definition.name === name);
  }
}

export function readTextArgument(
  args: Record<string, unknown>,
  key: string,
  { allowEmpty = false } = {},
): string {
  const value = args[key];
  if (typeof value !== "string" || (!allowEmpty && value.trim() === "")) {
    throw new ToolArgumentError(`${key} must be a ${allowEmpty ? "" : "non-empty "}string`);
  }
  return value;
}

export function readOptionalText(args: Record<string, unknown>, key: string): string | undefined {
  return args[key] === undefined || args[key] === null ? undefined : readTextArgument(args, key);
}

export function readOptionalFlag(args: Record<string, unknown>, key: string): boolean {
  const value = args[key];
  if (value !== undefined && value !== null && typeof value !== "boolean") {
    throw new ToolArgumentError(`${key} must be a boolean`);
  }
  return value === true;
}

export function readOptionalInteger(
  args: Record<string, unknown>,
  key: string,
  { min = 1, max = Number.MAX_SAFE_INTEGER } = {},
): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new ToolArgumentError(`${key} must be an integer from ${min} to ${max}`);
  }
  return value;
}

export function objectSchema(
  properties: Record<string, unknown>,
  required: readonly string[] = [],
): Record<string, unknown> {
  return { type: "object", properties, required: [...required], additionalProperties: false };
}
