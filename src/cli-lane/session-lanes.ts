import type { LimitWindow } from "../core/limits.js";
import type { ProviderAdapter, ProviderProfile, SessionStore } from "../core/types.js";
import { PROVIDER_PROFILES } from "../api-lane/adapters/cache-sim-engine.js";
import { AgySessionDriver } from "./agy-session.js";
import { ClaudeSessionDriver } from "./claude-session.js";
import { DEFAULT_CLI_TTL_MS, SHORT_CLI_TTL_MS, type SpawnImpl } from "./cli-runner.js";
import { createLatestStepCheck, VendorSessionAdapter } from "./session-adapter.js";

export interface CliAdapterOptions {
  cwd: string;
  modelId: string;
  binaryPath?: string;
  env?: NodeJS.ProcessEnv;
  spawnImpl?: SpawnImpl;
  store?: SessionStore;
  cacheRetention?: "5m" | "1h";
  onLimits?: (windows: readonly LimitWindow[]) => void;
}

function profileFor(base: string, overrides: Partial<ProviderProfile>): ProviderProfile {
  return { ...PROVIDER_PROFILES[base]!, ...overrides };
}

export function createClaudeCliAdapter({
  modelId,
  store,
  ...options
}: CliAdapterOptions): ProviderAdapter {
  return new VendorSessionAdapter({
    driver: new ClaudeSessionDriver(options),
    isLatestStep: store && createLatestStepCheck(store),
    profile: profileFor("claude-sonnet-5-6", {
      modelId,
      defaultTtlMs: options.cacheRetention === "5m" ? SHORT_CLI_TTL_MS : DEFAULT_CLI_TTL_MS,
    }),
  });
}

export function createAgyCliAdapter({
  modelId,
  store,
  ...options
}: CliAdapterOptions): ProviderAdapter {
  return new VendorSessionAdapter({
    driver: new AgySessionDriver(options),
    isLatestStep: store && createLatestStepCheck(store),
    profile: profileFor("gemini-4", { modelId }),
  });
}
