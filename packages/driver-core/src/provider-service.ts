import type { DriverId } from '@goodvibes/contracts';
import {
  sanitizeDriverErrorText,
  type AgentDriver,
  type DriverAuthFlowSnapshot,
  type DriverAuthStatus,
  type DriverModelInfo,
  type DriverUsageLimits,
} from './index.ts';

/**
 * Harness Provider Service lifted from `main@0793f5bee:harnesses/provider-service.ts`:
 * - Generation-guarded per-`(driverId, profileId)` usage (5m TTL) and model (10m TTL) caches
 * - In-flight probe coalescing so concurrent UI/RPC callers never stampede vendor CLIs
 * - Never negative-caches transient `probeFailed` or `unauthenticated` usage snapshots
 * - Ingests streamed partial usage updates (e.g., Claude `rate_limit_event`, Muse `usage/changed`)
 *   while allowing full probes to refresh on demand
 * - Bumps generation on auth login/logout/change so stale in-flight probes from a prior account cannot resurrect old data
 */

export const HARNESS_USAGE_CACHE_TTL_MS = 5 * 60_000;
export const HARNESS_MODELS_CACHE_TTL_MS = 10 * 60_000;

interface CachedUsageEntry {
  readonly usage: DriverUsageLimits;
  readonly cachedAt: number;
  readonly generation: number;
}

interface CachedModelsEntry {
  readonly models: readonly DriverModelInfo[];
  readonly cachedAt: number;
  readonly generation: number;
}

export class HarnessProviderService {
  private readonly usageCache = new Map<string, CachedUsageEntry>();
  private readonly modelsCache = new Map<string, CachedModelsEntry>();
  private readonly inflightUsage = new Map<string, Promise<DriverUsageLimits>>();
  private readonly inflightModels = new Map<string, Promise<readonly DriverModelInfo[]>>();
  private readonly generations = new Map<string, number>();
  private readonly usageProbeSeq = new Map<string, number>();
  private readonly modelsProbeSeq = new Map<string, number>();
  private readonly authFlowProfiles = new Map<string, { readonly profileId?: string | undefined; invalidated: boolean }>();
  private readonly now: () => number;

  constructor(
    private readonly getDriver: (id: DriverId) => AgentDriver | undefined,
    options?: { readonly now?: (() => number) | undefined },
  ) {
    this.now = options?.now ?? (() => Date.now());
  }

  private cacheKey(driverId: DriverId, profileId?: string): string {
    return `${driverId}:${profileId?.trim() || 'default'}`;
  }

  getGeneration(driverId: DriverId, profileId?: string): number {
    return this.generations.get(this.cacheKey(driverId, profileId)) ?? 0;
  }

  /** Bump generation and evict cached usage/models AND in-flight probes on auth state transitions. */
  invalidate(driverId: DriverId, profileId?: string): number {
    const key = this.cacheKey(driverId, profileId);
    const nextGen = (this.generations.get(key) ?? 0) + 1;
    this.generations.set(key, nextGen);
    this.usageProbeSeq.set(key, (this.usageProbeSeq.get(key) ?? 0) + 1);
    this.modelsProbeSeq.set(key, (this.modelsProbeSeq.get(key) ?? 0) + 1);
    this.usageCache.delete(key);
    this.modelsCache.delete(key);
    this.inflightUsage.delete(key);
    this.inflightModels.delete(key);
    return nextGen;
  }

  /** Ingest a streamed/partial usage update from an active harness turn into cache without clobbering full snapshots or extending stale window TTLs. */
  ingestLiveUsage(driverId: DriverId, usage: DriverUsageLimits, profileId?: string): void {
    if (!usage.available) return;
    const key = this.cacheKey(driverId, profileId);
    const gen = this.generations.get(key) ?? 0;
    const now = this.now();
    const existing = this.usageCache.get(key);
    if (
      existing
      && existing.generation === gen
      && usage.partial
      && !existing.usage.partial
      && now - existing.cachedAt < HARNESS_USAGE_CACHE_TTL_MS
    ) {
      const mergedByKey = new Map<string, (typeof usage.windows)[number]>();
      for (const w of existing.usage.windows) {
        mergedByKey.set(w.label.toLowerCase(), w);
      }
      for (const w of usage.windows) {
        mergedByKey.set(w.label.toLowerCase(), w);
      }
      const mergedWindows = [...mergedByKey.values()];
      const rebuiltSummary = mergedWindows.length > 0
        ? mergedWindows.map((w) => `${w.label}: ${w.usedPct}%`).join(' · ')
        : (existing.usage.summary ?? usage.summary);
      this.usageCache.set(key, {
        usage: {
          ...existing.usage,
          windows: mergedWindows,
          ...(rebuiltSummary !== undefined ? { summary: rebuiltSummary } : {}),
          partial: false,
        },
        // Keep the original full-snapshot `cachedAt` so partial updates never indefinitely
        // extend the TTL of stale unrefreshed windows.
        cachedAt: existing.cachedAt,
        generation: gen,
      });
      return;
    }
    this.usageCache.set(key, {
      usage,
      cachedAt: now,
      generation: gen,
    });
  }

  /** Probe usage with 5m TTL, in-flight coalescing, generation guard, and zero negative caching on transient failures. */
  async getUsage(
    driverId: DriverId,
    options?: { readonly profileId?: string | undefined; readonly forceRefresh?: boolean | undefined },
  ): Promise<DriverUsageLimits> {
    const driver = this.getDriver(driverId);
    if (!driver || !driver.probeUsage) {
      return {
        driverId,
        available: false,
        summary: `Usage probing not supported for "${driverId}"`,
        windows: [],
      };
    }
    const key = this.cacheKey(driverId, options?.profileId);
    const now = this.now();
    const cached = this.usageCache.get(key);
    if (
      !options?.forceRefresh
      && cached
      && cached.generation === (this.generations.get(key) ?? 0)
      && !cached.usage.partial
      && now - cached.cachedAt < HARNESS_USAGE_CACHE_TTL_MS
    ) {
      return cached.usage;
    }

    if (!options?.forceRefresh) {
      const existing = this.inflightUsage.get(key);
      if (existing) return existing;
    }

    const startGen = this.generations.get(key) ?? 0;
    const probeSeq = (this.usageProbeSeq.get(key) ?? 0) + 1;
    this.usageProbeSeq.set(key, probeSeq);
    const promise = (async (): Promise<DriverUsageLimits> => {
      try {
        const result = await driver.probeUsage!({ profileId: options?.profileId });
        // Never cache stale-generation or superseded-probe results or transient probe failures / unauthenticated snapshots
        if (
          (this.generations.get(key) ?? 0) === startGen
          && this.usageProbeSeq.get(key) === probeSeq
          && result.available
          && !result.probeFailed
          && !result.unauthenticated
        ) {
          this.usageCache.set(key, {
            usage: result,
            cachedAt: this.now(),
            generation: startGen,
          });
        }
        return result;
      } catch (err) {
        return {
          driverId,
          available: false,
          probeFailed: true,
          summary: sanitizeDriverErrorText(err) || 'Usage probe failed',
          windows: [],
        };
      }
    })().finally(() => {
      if (this.inflightUsage.get(key) === promise) {
        this.inflightUsage.delete(key);
      }
    });

    this.inflightUsage.set(key, promise);
    return promise;
  }

  /** Probe live model catalog with 10m TTL, in-flight coalescing, and generation guard. */
  async getModels(
    driverId: DriverId,
    options?: { readonly profileId?: string | undefined; readonly forceRefresh?: boolean | undefined },
  ): Promise<readonly DriverModelInfo[]> {
    const driver = this.getDriver(driverId);
    if (!driver) return [];
    const key = this.cacheKey(driverId, options?.profileId);
    const now = this.now();
    const cached = this.modelsCache.get(key);
    if (
      !options?.forceRefresh
      && cached
      && cached.generation === (this.generations.get(key) ?? 0)
      && now - cached.cachedAt < HARNESS_MODELS_CACHE_TTL_MS
    ) {
      return cached.models;
    }

    if (!options?.forceRefresh) {
      const existing = this.inflightModels.get(key);
      if (existing) return existing;
    }

    const startGen = this.generations.get(key) ?? 0;
    const probeSeq = (this.modelsProbeSeq.get(key) ?? 0) + 1;
    this.modelsProbeSeq.set(key, probeSeq);
    const promise = (async (): Promise<readonly DriverModelInfo[]> => {
      let models: readonly DriverModelInfo[];
      if (driver.probeModels) {
        models = await driver.probeModels({ profileId: options?.profileId });
      } else {
        const status = await driver.probeStatus();
        models = status.models.map((id) => ({ id, displayName: id }));
      }
      if (
        (this.generations.get(key) ?? 0) === startGen
        && this.modelsProbeSeq.get(key) === probeSeq
        && models.length > 0
      ) {
        this.modelsCache.set(key, {
          models,
          cachedAt: this.now(),
          generation: startGen,
        });
      }
      return models;
    })().finally(() => {
      if (this.inflightModels.get(key) === promise) {
        this.inflightModels.delete(key);
      }
    });

    this.inflightModels.set(key, promise);
    return promise;
  }

  async authStatus(driverId: DriverId, profileId?: string): Promise<DriverAuthStatus> {
    const driver = this.getDriver(driverId);
    if (!driver) return { driverId, loggedIn: false, supported: false, detail: `Unknown driver: ${driverId}` };
    if (driver.authStatus) {
      return driver.authStatus({ profileId });
    }
    const status = await driver.probeStatus();
    return { driverId, loggedIn: status.authenticated, supported: false };
  }

  async startAuthLogin(
    driverId: DriverId,
    options?: { readonly method?: string | undefined; readonly profileId?: string | undefined; readonly remote?: boolean | undefined },
  ): Promise<DriverAuthFlowSnapshot> {
    const driver = this.getDriver(driverId);
    if (!driver?.startAuthLogin) {
      throw new Error(`Interactive auth login is not supported for driver "${driverId}"`);
    }
    this.invalidate(driverId, options?.profileId);
    const snap = await driver.startAuthLogin(options);
    const flowKey = `${driverId}\0${snap.flowId}`;
    if (this.authFlowProfiles.size >= 256) {
      const oldest = this.authFlowProfiles.keys().next().value;
      if (oldest !== undefined) this.authFlowProfiles.delete(oldest);
    }
    const alreadySucceeded = snap.status === 'succeeded';
    this.authFlowProfiles.set(flowKey, {
      ...(options?.profileId !== undefined ? { profileId: options.profileId } : {}),
      invalidated: alreadySucceeded,
    });
    if (alreadySucceeded) {
      this.invalidate(driverId, options?.profileId);
    }
    return snap;
  }

  getAuthFlow(driverId: DriverId, flowId: string): DriverAuthFlowSnapshot | undefined {
    const driver = this.getDriver(driverId);
    const snap = driver?.getAuthFlow?.(flowId);
    if (snap?.status === 'succeeded') {
      const flowKey = `${driverId}\0${flowId}`;
      const tracked = this.authFlowProfiles.get(flowKey);
      if (tracked) {
        if (!tracked.invalidated) {
          tracked.invalidated = true;
          this.invalidate(driverId, tracked.profileId);
        }
      } else {
        if (this.authFlowProfiles.size >= 256) {
          const oldest = this.authFlowProfiles.keys().next().value;
          if (oldest !== undefined) this.authFlowProfiles.delete(oldest);
        }
        this.authFlowProfiles.set(flowKey, { invalidated: true });
        this.invalidate(driverId);
      }
    }
    return snap;
  }

  async submitAuthCode(driverId: DriverId, flowId: string, code: string, profileId?: string): Promise<DriverAuthFlowSnapshot> {
    const driver = this.getDriver(driverId);
    if (!driver?.submitAuthCode) {
      throw new Error(`Auth code submission is not supported for driver "${driverId}"`);
    }
    const snap = await driver.submitAuthCode(flowId, code);
    if (snap.status === 'succeeded') {
      const flowKey = `${driverId}\0${flowId}`;
      const tracked = this.authFlowProfiles.get(flowKey);
      const effectiveProfileId = profileId ?? tracked?.profileId;
      if (tracked) {
        tracked.invalidated = true;
      } else {
        if (this.authFlowProfiles.size >= 256) {
          const oldest = this.authFlowProfiles.keys().next().value;
          if (oldest !== undefined) this.authFlowProfiles.delete(oldest);
        }
        this.authFlowProfiles.set(flowKey, {
          ...(effectiveProfileId !== undefined ? { profileId: effectiveProfileId } : {}),
          invalidated: true,
        });
      }
      this.invalidate(driverId, effectiveProfileId);
    }
    return snap;
  }

  async cancelAuthLogin(driverId: DriverId, flowId: string): Promise<boolean> {
    const driver = this.getDriver(driverId);
    if (!driver?.cancelAuthLogin) return false;
    const cancelled = await driver.cancelAuthLogin(flowId);
    if (cancelled) {
      this.authFlowProfiles.delete(`${driverId}\0${flowId}`);
    }
    return cancelled;
  }

  async logoutAuth(driverId: DriverId, profileId?: string): Promise<{ readonly ok: boolean; readonly detail?: string | undefined }> {
    const driver = this.getDriver(driverId);
    if (!driver?.logoutAuth) {
      throw new Error(`Auth logout is not supported for driver "${driverId}"`);
    }
    const res = await driver.logoutAuth({ profileId });
    this.invalidate(driverId, profileId);
    return res;
  }
}
