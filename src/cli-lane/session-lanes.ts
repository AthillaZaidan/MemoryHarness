import type { ProviderAdapter, ProviderProfile } from "../core/types.js";
import { PROVIDER_PROFILES } from "../api-lane/adapters/cache-sim-engine.js";
import { AgySessionDriver } from "./agy-session.js";
import { ClaudeSessionDriver } from "./claude-session.js";
import { DEFAULT_CLI_TTL_MS, type SpawnImpl } from "./cli-runner.js";
import { VendorSessionAdapter } from "./session-adapter.js";

export interface CliAdapterOptions {
  cwd: string;
  modelId: string;
  binaryPath?: string;
  env?: NodeJS.ProcessEnv;
  spawnImpl?: SpawnImpl;
}

function profileFor(base: string, overrides: Partial<ProviderProfile>): ProviderProfile {
  return { ...PROVIDER_PROFILES[base]!, ...overrides };
}

export function createClaudeCliAdapter({ modelId, ...options }: CliAdapterOptions): ProviderAdapter {
  return new VendorSessionAdapter({
    driver: new ClaudeSessionDriver(options),
    profile: profileFor("claude-sonnet-5-6", { modelId, defaultTtlMs: DEFAULT_CLI_TTL_MS }),
  });
}

export function createAgyCliAdapter({ modelId, ...options }: CliAdapterOptions): ProviderAdapter {
  return new VendorSessionAdapter({
    driver: new AgySessionDriver(options),
    profile: profileFor("gemini-4", { modelId }),
  });
}
