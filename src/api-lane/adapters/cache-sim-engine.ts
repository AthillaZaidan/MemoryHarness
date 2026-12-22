import { createHash } from "node:crypto";
import { detectPrefixDivergence, type PrefixDivergence } from "../../core/telemetry.js";
import { type Clock, type ProviderProfile, systemClock } from "../../core/types.js";

export const PROVIDER_PROFILES: Record<string, ProviderProfile> = {
  "claude-sonnet-5-6": {
    provider: "anthropic",
    modelId: "claude-sonnet-5-6",
    minPrefixTokens: 512,
    maxBreakpoints: 4,
    lookbackPositions: 20,
    trailingUncachedTokens: 0,
    cacheReadMultiplier: 0.05,
    cacheWriteMultiplier: 1.25,
    cacheWriteLongMultiplier: 2.0,
    defaultTtlMs: 300_000,
    roundingQuantumTokens: 1,
    supportsExplicitBreakpoints: true,
  },
  "gpt-5-6": {
    provider: "openai",
    modelId: "gpt-5-6",
    minPrefixTokens: 1024,
    maxBreakpoints: 4,
    lookbackPositions: 0,
    trailingUncachedTokens: 0,
    cacheReadMultiplier: 0.1,
    cacheWriteMultiplier: 1.25,
    defaultTtlMs: 1_800_000,
    roundingQuantumTokens: 128,
    supportsExplicitBreakpoints: false,
  },
  "gemini-4": {
    provider: "gemini",
    modelId: "gemini-4",
    minPrefixTokens: 4096,
    maxBreakpoints: 0,
    lookbackPositions: 0,
    trailingUncachedTokens: 2050,
    cacheReadMultiplier: 0.05,
    cacheWriteMultiplier: 1.0,
    defaultTtlMs: 300_000,
    roundingQuantumTokens: 1,
    supportsExplicitBreakpoints: false,
  },
};

export interface SimCacheBlock {
  content: string;
  tokens: number;
  positionCost?: number;
  cacheBreakpoint?: boolean;
}

export interface SimRequestResult {
  totalTokens: number;
  inputUncached: number;
  cacheWrite: number;
  cacheRead: number;
  avoidableMissTokens: number;
  hitBlockIndex: number;
  missReasons: string[];
  prefixDivergence: PrefixDivergence | null;
}

interface CacheEntry {
  tokens: number;
  expiresAt: number;
  lastSeenAt: number;
  hitCount: number;
}

interface LaneSimState {
  cache: Map<string, CacheEntry>;
  everSeenCumHashes: Map<string, number>;
  prevSerialized: string | null;
  prevBlockHashes: string[];
  prevBlockTokens: number[];
  lastResult: SimRequestResult | null;
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function roundDownToQuantum(tokens: number, quantum: number): number {
  if (quantum <= 1) {
    return tokens;
  }
  return Math.floor(tokens / quantum) * quantum;
}

export interface CacheSimEngineOptions {
  profile: ProviderProfile;
  clock?: Clock;
}

export class CacheSimEngine {
  readonly profile: ProviderProfile;
  private readonly clock: Clock;
  private readonly lanes = new Map<string, LaneSimState>();

  constructor(options: CacheSimEngineOptions) {
    this.profile = options.profile;
    this.clock = options.clock ?? systemClock;
  }

  private getOrCreateLane(laneId: string): LaneSimState {
    let state = this.lanes.get(laneId);
    if (state === undefined) {
      state = {
        cache: new Map<string, CacheEntry>(),
        everSeenCumHashes: new Map<string, number>(),
        prevSerialized: null,
        prevBlockHashes: [],
        prevBlockTokens: [],
        lastResult: null,
      };
      this.lanes.set(laneId, state);
    }
    return state;
  }

  getLastResult(laneId: string): SimRequestResult | null {
    return this.lanes.get(laneId)?.lastResult ?? null;
  }

  resetLane(laneId: string): void {
    this.lanes.delete(laneId);
  }

  simulateRequest(
    laneId: string,
    blocks: readonly SimCacheBlock[],
    serializedPayload?: string,
  ): SimRequestResult {
    const now = this.clock.now();
    const state = this.getOrCreateLane(laneId);
    const profile = this.profile;
    const missReasons: string[] = [];

    const blockHashes: string[] = [];
    const cumHashes: string[] = [];
    const cumTokens: number[] = [];
    const cumPos: number[] = [];

    let runningHash = "GENESIS";
    let runningTokens = 0;
    let runningPos = 0;

    for (let i = 0; i < blocks.length; i += 1) {
      const b = blocks[i]!;
      const bHash = sha256Hex(b.content);
      blockHashes.push(bHash);
      runningHash = sha256Hex(`${runningHash}\0${bHash}`);
      cumHashes.push(runningHash);
      runningTokens += Math.max(0, b.tokens);
      cumTokens.push(runningTokens);
      runningPos += Math.max(1, b.positionCost ?? 1);
      cumPos.push(runningPos);
    }

    const totalTokens = runningTokens;
    const cacheableCeiling = Math.max(0, totalTokens - profile.trailingUncachedTokens);

    // Collect effective breakpoint indices for explicit breakpoint providers.
    const breakpointIndices: number[] = [];
    if (profile.supportsExplicitBreakpoints) {
      for (let i = 0; i < blocks.length; i += 1) {
        if (blocks[i]!.cacheBreakpoint === true) {
          breakpointIndices.push(i);
        }
      }
      if (profile.maxBreakpoints > 0 && breakpointIndices.length > profile.maxBreakpoints) {
        breakpointIndices.splice(0, breakpointIndices.length - profile.maxBreakpoints);
      }
    }

    const isReachableFromBreakpoint = (idx: number): boolean => {
      if (!profile.supportsExplicitBreakpoints) {
        return true;
      }
      for (const bp of breakpointIndices) {
        if (bp < idx) {
          continue;
        }
        if (profile.lookbackPositions <= 0) {
          return true;
        }
        const distance = cumPos[bp]! - cumPos[idx]!;
        if (distance <= profile.lookbackPositions) {
          return true;
        }
      }
      return false;
    };

    // Find longest valid cache hit.
    let hitIndex = -1;
    let rawHitTokens = 0;
    let sawExpired = false;
    let sawLookbackMiss = false;
    let longestEverSeenCacheable = 0;

    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const cHash = cumHashes[i]!;
      const cTokens = cumTokens[i]!;

      if (cTokens > cacheableCeiling || cTokens < profile.minPrefixTokens) {
        continue;
      }

      if (state.everSeenCumHashes.has(cHash) && cTokens > longestEverSeenCacheable) {
        longestEverSeenCacheable = cTokens;
      }

      const cached = state.cache.get(cHash);
      if (cached === undefined) {
        continue;
      }
      if (cached.expiresAt <= now) {
        sawExpired = true;
        continue;
      }
      if (!isReachableFromBreakpoint(i)) {
        sawLookbackMiss = true;
        continue;
      }

      if (hitIndex === -1) {
        hitIndex = i;
        rawHitTokens = cTokens;
        // Refresh TTL on hit (Anthropic 5m rolling TTL & implicit rolling TTLs).
        cached.expiresAt = now + profile.defaultTtlMs;
        cached.lastSeenAt = now;
        cached.hitCount += 1;
      }
    }

    const cacheRead = roundDownToQuantum(rawHitTokens, profile.roundingQuantumTokens);

    // Compute cache write tokens.
    let cacheWrite = 0;
    if (profile.supportsExplicitBreakpoints) {
      let maxWriteTokens = 0;
      for (const bp of breakpointIndices) {
        const bpTokens = cumTokens[bp]!;
        if (bpTokens < profile.minPrefixTokens || bpTokens > cacheableCeiling) {
          continue;
        }
        const cHash = cumHashes[bp]!;
        const existing = state.cache.get(cHash);
        const isWarmHit = existing !== undefined && existing.expiresAt > now && bp <= hitIndex;
        if (!isWarmHit) {
          state.cache.set(cHash, {
            tokens: bpTokens,
            expiresAt: now + profile.defaultTtlMs,
            lastSeenAt: now,
            hitCount: 0,
          });
        }
        if (bp > hitIndex && bpTokens > maxWriteTokens) {
          maxWriteTokens = bpTokens;
        }
      }
      cacheWrite = Math.max(0, maxWriteTokens - cacheRead);
    } else {
      // Implicit prefix caching (OpenAI / Gemini): write prefix up to ceiling.
      const writableTotal = roundDownToQuantum(cacheableCeiling, profile.roundingQuantumTokens);
      if (writableTotal >= profile.minPrefixTokens) {
        let bestWriteIdx = -1;
        for (let i = blocks.length - 1; i >= 0; i -= 1) {
          if (cumTokens[i]! <= cacheableCeiling) {
            bestWriteIdx = i;
            break;
          }
        }
        if (bestWriteIdx !== -1 && cumTokens[bestWriteIdx]! >= profile.minPrefixTokens) {
          const writeTokens = roundDownToQuantum(
            cumTokens[bestWriteIdx]!,
            profile.roundingQuantumTokens,
          );
          const cHash = cumHashes[bestWriteIdx]!;
          if (bestWriteIdx !== hitIndex) {
            state.cache.set(cHash, {
              tokens: writeTokens,
              expiresAt: now + profile.defaultTtlMs,
              lastSeenAt: now,
              hitCount: 0,
            });
          }
          cacheWrite = Math.max(0, writeTokens - cacheRead);
        }
      }
    }

    const inputUncached = Math.max(0, totalTokens - cacheRead - cacheWrite);

    // Detect avoidable misses:
    // 1) Exact cumulative prefixes seen before that missed due to TTL, lookback, or breakpoint gap.
    let avoidableMissTokens = 0;
    const roundedLongestSeen = roundDownToQuantum(
      longestEverSeenCacheable,
      profile.roundingQuantumTokens,
    );
    if (roundedLongestSeen > cacheRead) {
      avoidableMissTokens = Math.max(avoidableMissTokens, roundedLongestSeen - cacheRead);
      if (sawExpired) {
        missReasons.push("ttl_expired");
      } else if (sawLookbackMiss) {
        missReasons.push("lookback_or_breakpoint_miss");
      } else {
        missReasons.push("breakpoint_gap");
      }
    }

    // 2) Upstream prefix mutation invalidating subsequent byte-identical blocks from previous request.
    let prefixDivergence: PrefixDivergence | null = null;
    if (serializedPayload !== undefined && state.prevSerialized !== null) {
      prefixDivergence = detectPrefixDivergence(state.prevSerialized, serializedPayload);
    }

    if (state.prevBlockHashes.length > 0) {
      const minLen = Math.min(state.prevBlockHashes.length, blockHashes.length);
      let firstDiverge = -1;
      for (let i = 0; i < minLen; i += 1) {
        if (blockHashes[i] !== state.prevBlockHashes[i]) {
          firstDiverge = i;
          break;
        }
      }
      if (firstDiverge !== -1) {
        let identicalAfterDiverge = 0;
        for (let i = firstDiverge + 1; i < minLen; i += 1) {
          if (blockHashes[i] === state.prevBlockHashes[i]) {
            identicalAfterDiverge += Math.max(0, blocks[i]!.tokens);
          }
        }
        if (identicalAfterDiverge > 0) {
          missReasons.push("prefix_mutation");
          avoidableMissTokens = Math.max(
            avoidableMissTokens,
            Math.min(
              Math.max(0, cacheableCeiling - cacheRead),
              identicalAfterDiverge,
            ),
          );
        }
      }
    }

    // Record all seen cumulative hashes for future avoidable-miss detection.
    for (let i = 0; i < blocks.length; i += 1) {
      state.everSeenCumHashes.set(cumHashes[i]!, cumTokens[i]!);
    }
    state.prevSerialized = serializedPayload ?? null;
    state.prevBlockHashes = blockHashes;
    state.prevBlockTokens = blocks.map((b) => Math.max(0, b.tokens));

    const result: SimRequestResult = {
      totalTokens,
      inputUncached,
      cacheWrite,
      cacheRead,
      avoidableMissTokens,
      hitBlockIndex: hitIndex,
      missReasons,
      prefixDivergence,
    };
    state.lastResult = result;
    return result;
  }
}
