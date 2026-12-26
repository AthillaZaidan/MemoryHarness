import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parsePermissionRules, type PermissionRule } from "../core/permission-rules.js";
import { normalizeSandboxConfig, type SandboxMode } from "../core/sandbox.js";
import type { PermissionMode, PricingEntry } from "../core/types.js";
import {
  mergeMcpServers,
  parseMcpServers,
  readSharedMcpFile,
  type ParsedMcpServers,
} from "../mcp/config.js";
import { isPluginSettings, type PluginSetting } from "../plugins/discover.js";
import {
  HOOK_EVENTS,
  isHooksConfig,
  parseHooksConfig,
  type HooksConfig,
  type ParsedHooks,
} from "../runtime/hooks.js";
import { SEARCH_PROVIDERS, type SearchSettings } from "../web/search.js";
import { NOTIFICATION_METHODS, isNotificationsConfig, type NotificationsConfig } from "./notify.js";
import { isLaneKind, type LaneKind } from "./repl.js";
import type { Theme } from "./ui/caps.js";
import { sanitizeLine, truncateWidth } from "./ui/width.js";

export const WORKSPACE_CONFIG_NAME = ".memoryharness.json";
const USER_CONFIG_LABEL = "~/.memoryharness/config.json";

export interface WorkspaceConfig {
  lane?: LaneKind;
  model?: string;
  effort?: string;
  contextBudgetTokens?: number;
  theme?: Theme;
  motion?: boolean;
  codeMap?: boolean;
  permissionRules?: Record<string, unknown>;
  mcpServers?: Record<string, unknown>;
  hooks?: HooksConfig;
}

export interface UserConfig extends WorkspaceConfig {
  permission?: PermissionMode;
  sandbox?: SandboxMode | boolean;
  pricing?: Record<string, PricingEntry>;
  search?: SearchSettings;
  plugins?: PluginSetting[];
  notifications?: NotificationsConfig;
}

export interface LoadedConfig {
  config: UserConfig;
  user: UserConfig;
  workspace: WorkspaceConfig;
  warnings: string[];
  hasErrors: boolean;
}

export interface LoadConfigOptions {
  workspace: string;
  homeDir?: string;
}

interface Rule {
  expected: string;
  accepts(value: unknown): boolean;
  describeLimit?(value: unknown): string | undefined;
}

const THEMES: readonly Theme[] = ["auto", "dark", "light", "none"];
export const PERMISSION_MODES: readonly PermissionMode[] = ["ask", "auto-read", "allow-session", "yolo"];
export const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORTS)[number];
const MODEL_ID = /^[A-Za-z0-9][\w./:@-]{0,127}$/;
const SECRET_KEY = /api_?-?key|token$|secret|password|credential/i;
const PRICE_FIELDS = [
  "inputPerMTok",
  "outputPerMTok",
  "cacheWrite5mPerMTok",
  "cacheReadPerMTok",
] as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function oneOf(values: readonly string[]): Rule {
  return {
    expected: `one of ${values.join(", ")}`,
    accepts: (value) => typeof value === "string" && values.includes(value),
  };
}

function isPrice(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isLongPromptRates(value: unknown): boolean {
  return isObject(value) && isPrice(value["aboveTokens"]) && PRICE_FIELDS.every((field) => isPrice(value[field]));
}

function isContextWindow(value: unknown): boolean {
  return Number.isInteger(value) && (value as number) >= 1_000 && (value as number) <= 10_000_000;
}

function isPricingEntry(value: unknown): boolean {
  return (
    isObject(value) &&
    typeof value["provider"] === "string" &&
    typeof value["modelId"] === "string" &&
    (value["contextWindowTokens"] === undefined || isContextWindow(value["contextWindowTokens"])) &&
    (value["longPrompt"] === undefined || isLongPromptRates(value["longPrompt"])) &&
    PRICE_FIELDS.every((field) => isPrice(value[field]))
  );
}

function isSearchSettings(value: unknown): boolean {
  if (!isObject(value)) return false;
  const { provider, url, ...rest } = value;
  return (
    Object.keys(rest).length === 0 &&
    (provider === undefined || (SEARCH_PROVIDERS as readonly unknown[]).includes(provider)) &&
    (url === undefined || (typeof url === "string" && /^https?:\/\//.test(url)))
  );
}

const WORKSPACE_RULES: Readonly<Record<keyof WorkspaceConfig, Rule>> = {
  lane: {
    expected: "a lane name",
    accepts: (value) => typeof value === "string" && isLaneKind(value),
  },
  model: {
    expected: "a model id",
    accepts: (value) => typeof value === "string" && MODEL_ID.test(value),
  },
  effort: oneOf(EFFORTS),
  contextBudgetTokens: {
    expected: "a whole number from 1000 to 10000000",
    accepts: (value) =>
      Number.isInteger(value) && (value as number) >= 1_000 && (value as number) <= 10_000_000,
  },
  theme: oneOf(THEMES),
  motion: { expected: "true or false", accepts: (value) => typeof value === "boolean" },
  codeMap: { expected: "true or false", accepts: (value) => typeof value === "boolean" },
  permissionRules: {
    expected: "tools mapped to ask or deny, or to patterns that map to ask or deny",
    accepts: (value) => parsePermissionRules(value) !== undefined,
    describeLimit: (value) =>
      parsePermissionRules(value)?.some(({ action }) => action === "allow")
        ? "allow grants nothing here; put it in ~/.memoryharness/config.json"
        : undefined,
  },
  mcpServers: { expected: "an object that maps names to MCP servers", accepts: isObject },
  hooks: {
    expected: `an object mapping ${HOOK_EVENTS.join(", ")} to a command string or array of strings/objects`,
    accepts: isHooksConfig,
  },
};

const USER_RULES: Readonly<Record<keyof UserConfig, Rule>> = {
  ...WORKSPACE_RULES,
  permissionRules: {
    expected: "tools mapped to allow, ask or deny, or to patterns that map to one of them",
    accepts: (value) => parsePermissionRules(value) !== undefined,
  },
  permission: oneOf(PERMISSION_MODES),
  sandbox: {
    expected: 'false, true, "off", "workspace", or "strict"',
    accepts: (value) => normalizeSandboxConfig(value) !== undefined,
  },
  pricing: {
    expected: "an object of complete pricing entries keyed by model id",
    accepts: (value) => isObject(value) && Object.values(value).every(isPricingEntry),
  },
  search: {
    expected: `a provider (${SEARCH_PROVIDERS.join(", ")}) and, for searxng, a url`,
    accepts: isSearchSettings,
  },
  plugins: {
    expected: "a list of paths or packages, or of [path or package, options] pairs",
    accepts: isPluginSettings,
  },
  notifications: {
    expected: `true, false, or an object with enabled, minTurnSeconds, onPermission, onAgentDone, method (${NOTIFICATION_METHODS.join(", ")})`,
    accepts: isNotificationsConfig,
  },
};

interface Layer<T> {
  config: T;
  warnings: string[];
  hasErrors: boolean;
}

function readLayer<T extends object>(
  filePath: string,
  label: string,
  rules: Readonly<Record<string, Rule>>,
): Layer<T> {
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const warnings =
      code === "ENOENT" || code === "ENOTDIR" ? [] : [`${label}: cannot be read (${code})`];
    return { config: {} as T, warnings, hasErrors: warnings.length > 0 };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.replace(/^\ufeff/, ""));
  } catch {
    parsed = undefined;
  }
  if (!isObject(parsed)) {
    return {
      config: {} as T,
      warnings: [`${label}: ignored because it is not a JSON object`],
      hasErrors: true,
    };
  }
  const accepted: Record<string, unknown> = {};
  const warnings: string[] = [];
  let hasErrors = false;
  for (const [key, value] of Object.entries(parsed)) {
    const shown = truncateWidth(sanitizeLine(key), 40);
    if (!Object.hasOwn(rules, key)) {
      if (SECRET_KEY.test(key)) {
        warnings.push(`${label}: ignored "${shown}"; run mh login to save a key`);
      } else if (Object.hasOwn(USER_RULES, key)) {
        warnings.push(`${label}: ignored "${shown}"; only the user config may set it`);
      } else {
        warnings.push(`${label}: ignored unknown key "${shown}"`);
      }
      continue;
    }
    const rule = rules[key]!;
    if (rule.accepts(value)) {
      accepted[key] = value;
      const limit = rule.describeLimit?.(value);
      if (limit) warnings.push(`${label}: "${shown}": ${limit}`);
    } else {
      warnings.push(`${label}: ignored "${shown}"; expected ${rule.expected}`);
      hasErrors = true;
    }
  }
  return { config: accepted as T, warnings, hasErrors };
}

export function readPermissionRules({ permissionRules }: WorkspaceConfig): PermissionRule[] {
  return parsePermissionRules(permissionRules ?? {}) ?? [];
}

export function readMcpServers({
  user,
  workspace,
  projectRoot,
}: Pick<LoadedConfig, "user" | "workspace"> & { projectRoot: string }): ParsedMcpServers {
  return mergeMcpServers([
    parseMcpServers(user.mcpServers, { scope: "user", source: USER_CONFIG_LABEL }),
    parseMcpServers(workspace.mcpServers, { scope: "workspace", source: WORKSPACE_CONFIG_NAME }),
    readSharedMcpFile(projectRoot),
  ]);
}

export function readHooksConfig({
  user,
  workspace,
}: Pick<LoadedConfig, "user" | "workspace">): { user: ParsedHooks; workspace: ParsedHooks } {
  return {
    user: parseHooksConfig(user.hooks, { scope: "user", source: USER_CONFIG_LABEL }),
    workspace: parseHooksConfig(workspace.hooks, { scope: "workspace", source: WORKSPACE_CONFIG_NAME }),
  };
}

export function userConfigPath(homeDir: string = homedir()): string {
  return path.join(homeDir, ".memoryharness", "config.json");
}

function mergeLayers(user: UserConfig, workspace: WorkspaceConfig): UserConfig {
  const { lane, model, ...shared } = user;
  const isTargetOverridden = workspace.lane !== undefined || workspace.model !== undefined;
  return {
    ...shared,
    ...(isTargetOverridden ? {} : { ...(lane && { lane }), ...(model && { model }) }),
    ...workspace,
  };
}

export function loadConfig({ workspace, homeDir }: LoadConfigOptions): LoadedConfig {
  const user = readLayer<UserConfig>(
    userConfigPath(homeDir),
    USER_CONFIG_LABEL,
    USER_RULES,
  );
  const local = readLayer<WorkspaceConfig>(
    path.join(workspace, WORKSPACE_CONFIG_NAME),
    WORKSPACE_CONFIG_NAME,
    WORKSPACE_RULES,
  );
  return {
    config: mergeLayers(user.config, local.config),
    user: user.config,
    workspace: local.config,
    warnings: [...user.warnings, ...local.warnings],
    hasErrors: user.hasErrors || local.hasErrors,
  };
}
