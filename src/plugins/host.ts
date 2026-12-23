import nodeModule from "node:module";
import { pathToFileURL } from "node:url";
import {
  objectSchema,
  ToolArgumentError,
  type HarnessTool,
  type ToolHooks,
} from "../api-lane/toolset.js";
import type { ToolExecution } from "../api-lane/tools.js";
import type { ProjectTrust } from "../core/project-trust.js";
import type { LaneEvent, PermissionPolicy } from "../core/types.js";
import type { PluginSource } from "./discover.js";
import type { Plugin, PluginCommand, PluginParts, PluginTool } from "./types.js";

const PACKAGE_NAME = "memory-harness";
const SETUP_TIMEOUT_MS = 15_000;
const TOOL_NAME = /^[A-Za-z][\w-]{0,49}$/;
const COMMAND_NAME = /^[A-Za-z][\w:-]{0,49}$/;
const MAX_TARGET_CHARS = 400;

export type PluginStatus = "loading" | "ready" | "untrusted" | "failed";

export interface PluginView {
  readonly name: string;
  readonly label: string;
  readonly status: PluginStatus;
  readonly error: string | undefined;
  readonly toolNames: readonly string[];
  readonly commandNames: readonly string[];
}

interface LoadedPlugin {
  name: string;
  label: string;
  status: PluginStatus;
  error: string | undefined;
  parts: PluginParts;
  source: PluginSource | undefined;
  plugin: Plugin | undefined;
  hasFailedOnEvent: boolean;
}

export interface PluginHostOptions {
  workspace: string;
  trust: ProjectTrust;
  sources?: readonly PluginSource[];
  plugins?: readonly Plugin[];
}

let isPackageMapped = false;

function mapOwnPackage(): void {
  if (isPackageMapped) return;
  isPackageMapped = true;
  const index = import.meta.url.endsWith(".ts") ? "../index.ts" : "../index.js";
  const { href } = new URL(index, import.meta.url);
  nodeModule.registerHooks?.({
    resolve: (specifier, context, nextResolve) =>
      specifier === PACKAGE_NAME
        ? { url: href, shortCircuit: true }
        : nextResolve(specifier, context),
  });
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readPlugin(module: Record<string, unknown>): Plugin {
  const value = module["default"] ?? module["plugin"];
  const { name, setup } = (value ?? {}) as Partial<Plugin>;
  if (typeof name !== "string" || !name.trim() || typeof setup !== "function") {
    throw new Error("its default export is not a plugin with a name and a setup function");
  }
  return value as Plugin;
}

function checkParts({ tools = [], commands = [] }: PluginParts): void {
  for (const { name, description, execute } of tools) {
    if (!TOOL_NAME.test(name) || !description || typeof execute !== "function") {
      throw new Error(`the tool ${JSON.stringify(name)} needs a valid name, a description, and execute`);
    }
  }
  for (const { name, run } of commands) {
    if (!COMMAND_NAME.test(name) || typeof run !== "function") {
      throw new Error(`the command ${JSON.stringify(name)} needs a valid name and run`);
    }
  }
}

async function withLimit<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    const seconds = SETUP_TIMEOUT_MS / 1_000;
    timer = setTimeout(() => reject(new Error(`setup took longer than ${seconds}s`)), SETUP_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

function checkRequired({ parameters }: PluginTool, args: Record<string, unknown>): void {
  const required = parameters?.["required"];
  if (!Array.isArray(required)) return;
  const missing = required.filter((key) => args[String(key)] === undefined);
  if (missing.length > 0) throw new ToolArgumentError(`missing ${missing.join(", ")}`);
}

export class PluginHost {
  onLog: (message: string) => void = (message) => void this.messages.push(message);
  private readonly options: PluginHostOptions;
  private readonly entries: LoadedPlugin[];
  private readonly messages: string[] = [];
  private loading: Promise<void> | undefined;
  private isClosed = false;

  constructor(options: PluginHostOptions) {
    this.options = options;
    const { sources = [], plugins = [], trust } = options;
    const blank = { error: undefined, parts: {}, hasFailedOnEvent: false };
    this.entries = [
      ...plugins.map((plugin): LoadedPlugin => ({
        ...blank,
        name: plugin.name,
        label: "added in code",
        status: "loading",
        source: undefined,
        plugin,
      })),
      ...sources.map((source): LoadedPlugin => {
        const isTrusted = source.scope === "user" || trust.has(source.fingerprint ?? "");
        return {
          ...blank,
          name: source.label,
          label: source.label,
          status: source.problem ? "failed" : isTrusted ? "loading" : "untrusted",
          error: source.problem,
          source,
          plugin: undefined,
        };
      }),
    ];
  }

  start(): void {
    void this.loadPending();
  }

  get isLoading(): boolean {
    return this.loading !== undefined;
  }

  async ready(): Promise<void> {
    await this.loading;
  }

  takeMessages(): string[] {
    return this.messages.splice(0);
  }

  list(): PluginView[] {
    return this.entries.map(({ name, label, status, error, parts }) => ({
      name,
      label,
      status,
      error,
      toolNames: (parts.tools ?? []).map((tool) => tool.name),
      commandNames: (parts.commands ?? []).map((command) => command.name),
    }));
  }

  async trust(): Promise<PluginView[]> {
    const waiting = this.entries.filter(({ status }) => status === "untrusted");
    this.options.trust.add(waiting.flatMap(({ source }) => source?.fingerprint ?? []));
    for (const entry of waiting) entry.status = "loading";
    await this.loading;
    await this.loadPending();
    const labels = new Set(waiting.map(({ label }) => label));
    return this.list().filter(({ label }) => labels.has(label));
  }

  get commands(): readonly PluginCommand[] {
    return this.loaded.flatMap(({ parts }) => parts.commands ?? []);
  }

  get systemPrompt(): string {
    const notes = this.loaded.flatMap(({ name, parts }) => {
      const text = parts.systemPrompt?.trim();
      return text ? [`## ${name}\n${text}`] : [];
    });
    return notes.length > 0 ? `# Plugins\n${notes.join("\n")}` : "";
  }

  tools(permissions: PermissionPolicy, reserved: Iterable<string> = []): HarnessTool[] {
    const used = new Set(reserved);
    return this.loaded.flatMap(({ name: plugin, parts }) =>
      (parts.tools ?? []).flatMap((tool) => {
        if (used.has(tool.name)) return [];
        used.add(tool.name);
        return [this.createTool(plugin, tool, permissions)];
      }),
    );
  }

  hooksFor(agentId: string): ToolHooks {
    return {
      before: async ({ name, args }, signal) => {
        let current = args;
        for (const { name: plugin, parts } of this.loaded) {
          try {
            const call = { toolName: name, args: structuredClone(current), agentId, signal };
            const result = await parts.beforeTool?.(call);
            if (result?.block !== undefined) return { block: `${plugin} blocked ${name}: ${result.block}` };
            if (result?.args) current = result.args;
          } catch (error) {
            return { block: `The plugin ${plugin} failed before ${name}: ${describeError(error)}` };
          }
        }
        return { args: current };
      },
      after: async ({ name, args }, execution, signal) => {
        let current = execution;
        for (const { name: plugin, parts } of this.loaded) {
          if (!parts.afterTool) continue;
          const call = { toolName: name, args: structuredClone(args), agentId, signal };
          try {
            const { rawText, isError } = current;
            const change = await parts.afterTool(call, { text: rawText, isError });
            if (change) current = applyChange(current, change);
          } catch (error) {
            this.onLog(`The plugin ${plugin} failed after ${name}: ${describeError(error)}`);
          }
        }
        return current;
      },
    };
  }

  emit(event: LaneEvent, agentId: string): void {
    for (const entry of this.loaded) {
      try {
        entry.parts.onEvent?.(event, { agentId });
      } catch (error) {
        if (entry.hasFailedOnEvent) continue;
        entry.hasFailedOnEvent = true;
        this.onLog(`The plugin ${entry.name} failed on an event: ${describeError(error)}`);
      }
    }
  }

  async close(): Promise<void> {
    if (this.isClosed) return;
    this.isClosed = true;
    await this.loading;
    const disposals = this.loaded.map(async ({ parts }) => parts.dispose?.());
    await withLimit(Promise.allSettled(disposals)).catch(() => undefined);
  }

  private get loaded(): readonly LoadedPlugin[] {
    return this.entries.filter(({ status }) => status === "ready");
  }

  private loadPending(): Promise<void> {
    const pending = this.entries.filter(({ status }) => status === "loading");
    if (pending.length === 0) return Promise.resolve();
    const work = (async () => {
      for (const entry of pending) await this.load(entry);
    })();
    this.loading = work.finally(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  private async load(entry: LoadedPlugin): Promise<void> {
    try {
      const { source } = entry;
      if (source?.filePath) {
        mapOwnPackage();
        const { href } = pathToFileURL(source.filePath);
        entry.plugin = readPlugin((await withLimit(import(href))) as Record<string, unknown>);
        entry.name = entry.plugin.name;
      }
      const plugin = entry.plugin!;
      const isDuplicate = this.loaded.some(({ name }) => name === plugin.name);
      if (isDuplicate) throw new Error(`a plugin named ${plugin.name} is already loaded`);
      const parts = await withLimit(
        Promise.resolve(
          plugin.setup({
            workspace: this.options.workspace,
            options: source?.options ?? {},
            log: (message) => this.onLog(`${plugin.name}: ${message}`),
          }),
        ),
      );
      checkParts(parts ?? {});
      entry.parts = parts ?? {};
      entry.status = "ready";
      if (this.isClosed) await entry.parts.dispose?.();
    } catch (error) {
      entry.status = "failed";
      entry.error = describeError(error);
      this.onLog(`Plugin ${entry.label} did not load: ${entry.error}`);
    }
  }

  private createTool(plugin: string, tool: PluginTool, permissions: PermissionPolicy): HarnessTool {
    const { name, description, parameters, isReadOnly = false } = tool;
    return {
      isConcurrencySafe: isReadOnly,
      definition: { name, description, inputSchema: parameters ?? objectSchema({}) },
      execute: async (args, { toolCallId, signal, supportsMedia }) => {
        checkRequired(tool, args);
        const text = JSON.stringify(args);
        const decision = await permissions.check({
          toolName: name,
          target: text.length <= MAX_TARGET_CHARS ? text : `${text.slice(0, MAX_TARGET_CHARS)}...`,
          reason: `Run ${name} from the plugin ${plugin}`,
          args,
          access: isReadOnly ? "read" : "external",
          signal,
        });
        if (decision === "deny") return { rawText: `Permission denied for ${name}.`, isError: true };
        const { workspace } = this.options;
        const output = await tool.execute(args, { workspace, toolCallId, signal });
        const result = typeof output === "string" ? { text: output } : output;
        if (typeof result?.text !== "string") throw new Error("the plugin returned no text");
        const { images = [], isError = false } = result;
        const media = images.map(({ mediaType, data }) => ({ mediaType, data: Buffer.from(data) }));
        const isShown = await Promise.all(media.map(({ mediaType }) => supportsMedia?.(mediaType)));
        const shown = media.filter((_, index) => isShown[index]);
        return { rawText: result.text, isError, ...(shown.length > 0 ? { media: shown } : {}) };
      },
    };
  }
}

function applyChange(
  { capture, ...execution }: ToolExecution,
  { text, isError }: { text?: string; isError?: boolean },
): ToolExecution {
  return {
    ...execution,
    ...(text === undefined && capture ? { capture } : {}),
    rawText: text ?? execution.rawText,
    isError: isError ?? execution.isError,
  };
}
