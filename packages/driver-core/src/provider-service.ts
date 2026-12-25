import { programKey, type DriverId, type ProgramModels } from '@goodvibes/contracts';
import {
  sanitizeDriverErrorText,
  type AgentDriver,
  type DriverAuthFlowSnapshot,
  type DriverAuthStatus,
  type DriverModelInfo,
  type DriverUsageLimits,
} from './index.ts';
import { mergeSessionModels, ProgramSignInNeededError, SavedModelLists } from './program-models.ts';

/**
 * Harness Provider Service lifted from `main@0793f5bee:harnesses/provider-service.ts`:
 * - Generation-guarded per-`(driverId, profileId)` usage cache (5m TTL) and the programs' own model lists
 * - In-flight probe coalescing so concurrent UI/RPC callers never stampede vendor CLIs
 * - Never negative-caches transient `probeFailed` or `unauthenticated` usage snapshots
 * - Ingests streamed partial usage updates (e.g., Claude `rate_limit_event`, Muse `usage/changed`)
 *   while allowing full probes to refresh on demand
 * - Bumps generation on auth login/logout/change so stale in-flight probes from a prior account cannot resurrect old data
 */

export const HARNESS_USAGE_CACHE_TTL_MS = 5 * 60_000;
/** How long a program's list holds before a picker asks for it again. */
const PROGRAM_MODELS_TTL_MS = 15 * 60_000;
/** A program that gave no list is not asked again before this, unless the user asks. */
const PROGRAM_MODELS_RETRY_MS = 30_000;

/** Which account of a program, and for an ACP agent which agent. */
export interface ProgramAccount {
  readonly profileId?: string | undefined;
  readonly acpAgentId?: string | undefined;
}

interface CachedUsageEntry {
  readonly usage: DriverUsageLimits;
  readonly cachedAt: number;
  readonly generation: number;
}

export class HarnessProviderService {
  private readonly usageCache = new Map<string, CachedUsageEntry>();
  private readonly inflightUsage = new Map<string, Promise<DriverUsageLimits>>();
  private readonly generations = new Map<string, number>();
  private readonly usageProbeSeq = new Map<string, number>();
  private readonly subscriptions = new Map<string, boolean>();
  private readonly savedLists: SavedModelLists;
  /** The lists that were read since the start; a saved one is shown, and the program asked again. */
  private readonly askedModels = new Set<string>();
  private readonly modelRequests = new Map<string, Promise<ProgramModels>>();
  private readonly modelGenerations = new Map<string, number>();
  private readonly modelFailures = new Map<string, {
    readonly problem: NonNullable<ProgramModels['problem']>;
    readonly at: number;
  }>();
  private readonly authFlowProfiles = new Map<string, { readonly profileId?: string | undefined; invalidated: boolean }>();
  private readonly now: () => number;
  /** Ends the running conversations of a program's account, before that account changes. */
  stopSessions: ((driverId: DriverId, profileId: string | undefined) => Promise<void>) | undefined;
  /** Whether the program is being replaced by another version, and must not be started. */
  isUpdating: ((driverId: DriverId) => boolean) | undefined;

  constructor(
    private readonly getDriver: (id: DriverId) => AgentDriver | undefined,
    options?: {
      readonly now?: (() => number) | undefined;
      /** Where the programs' model lists are kept. */
      readonly modelsFile?: string | undefined;
    },
  ) {
    this.now = options?.now ?? (() => Date.now());
    this.savedLists = new SavedModelLists(options?.modelsFile);
  }

  private cacheKey(driverId: DriverId, profileId?: string): string {
    return `${driverId}:${profileId?.trim() || 'default'}`;
  }

  getGeneration(driverId: DriverId, profileId?: string): number {
    return this.generations.get(this.cacheKey(driverId, profileId)) ?? 0;
  }

  /** Bump generation and evict cached usage AND in-flight probes on auth state transitions. */
  invalidate(driverId: DriverId, profileId?: string): number {
    const key = this.cacheKey(driverId, profileId);
    const nextGen = (this.generations.get(key) ?? 0) + 1;
    this.generations.set(key, nextGen);
    this.usageProbeSeq.set(key, (this.usageProbeSeq.get(key) ?? 0) + 1);
    this.usageCache.delete(key);
    this.inflightUsage.delete(key);
    return nextGen;
  }

  /** Whether a subscription pays for an account, once its program has said so since the start. Asks nobody. */
  isSubscription(driverId: DriverId, profileId?: string): boolean | undefined {
    const key = this.cacheKey(driverId, profileId);
    return this.subscriptions.get(key) ?? (this.usageCache.get(key)?.usage.windows.length ? true : undefined);
  }

  /** Another account is signed in, or none: the earlier one's list goes, and the program is asked again. */
  accountChanged(driverId: DriverId, profileId?: string): void {
    this.invalidate(driverId, profileId);
    this.subscriptions.delete(this.cacheKey(driverId, profileId));
    const key = this.modelsKey(driverId, { profileId });
    this.savedLists.delete(key);
    this.askAgain(key);
    this.refreshModels(driverId, profileId);
  }

  /** The program itself is another one now, after an installation or update; the account is the same. */
  programUpdated(driverId: DriverId, profileId?: string): void {
    this.invalidate(driverId, profileId);
    this.askAgain(this.modelsKey(driverId, { profileId }));
    this.refreshModels(driverId, profileId);
  }

  private askAgain(key: string): void {
    this.modelGenerations.set(key, (this.modelGenerations.get(key) ?? 0) + 1);
    this.askedModels.delete(key);
    this.modelFailures.delete(key);
    this.modelRequests.delete(key);
  }

  private refreshModels(driverId: DriverId, profileId: string | undefined): void {
    void this.getModels(driverId, { profileId }).catch(() => {});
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

    if (this.isUpdating?.(driverId)) {
      return cached?.usage ?? { driverId, available: false, summary: `${driver.displayName} is being updated.`, windows: [] };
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

  private modelsKey(driverId: DriverId, account?: ProgramAccount): string {
    return `${programKey(driverId, account?.acpAgentId)} ${account?.profileId?.trim() || 'default'}`;
  }

  /** The list known now; the program is not started. */
  savedModels(driverId: DriverId, account?: ProgramAccount): ProgramModels {
    const key = this.modelsKey(driverId, account);
    const list = this.savedLists.get(key);
    const failure = this.modelFailures.get(key);
    const age = list && this.askedModels.has(key) ? this.now() - list.checkedAt : Number.POSITIVE_INFINITY;
    return {
      driverId,
      models: list?.models ?? [],
      ...(list ? { checkedAt: list.checkedAt } : {}),
      stale: failure !== undefined || age >= PROGRAM_MODELS_TTL_MS,
      ...(failure ? { problem: failure.problem } : {}),
    };
  }

  /**
   * The models a program has for its signed-in account. The program is asked when the list is due;
   * when it gives none, the answer is the account's last list and the reason.
   */
  async getModels(
    driverId: DriverId,
    options?: ProgramAccount & { readonly forceRefresh?: boolean | undefined },
  ): Promise<ProgramModels> {
    const driver = this.getDriver(driverId);
    // After an update the program is asked in any case.
    if (!driver?.probeModels || this.isUpdating?.(driverId)) return this.savedModels(driverId, options);
    const key = this.modelsKey(driverId, options);
    const running = this.modelRequests.get(key);
    if (running) return running;
    if (!options?.forceRefresh) {
      const known = this.savedModels(driverId, options);
      const failedAt = this.modelFailures.get(key)?.at;
      if (!known.stale || (failedAt !== undefined && this.now() - failedAt < PROGRAM_MODELS_RETRY_MS)) return known;
    }
    const request = this.askForModels(driver, key, options, options?.forceRefresh).finally(() => {
      if (this.modelRequests.get(key) === request) this.modelRequests.delete(key);
    });
    this.modelRequests.set(key, request);
    return request;
  }

  /** Keeps what a running session says its program offers. */
  noteModels(driverId: DriverId, models: readonly DriverModelInfo[], account?: ProgramAccount): void {
    const key = this.modelsKey(driverId, account);
    const saved = this.savedLists.get(key);
    // An agent can name only the model in use while it is still reading its list.
    if (models.length === 0 || (models.length === 1 && (saved?.models.length ?? 0) > 1)) return;
    this.savedLists.set(key, {
      driverId,
      models: mergeSessionModels(saved?.models ?? [], models),
      checkedAt: this.now(),
      account: saved?.account,
    });
    this.askedModels.add(key);
    this.modelFailures.delete(key);
  }

  private async askForModels(
    driver: AgentDriver,
    key: string,
    account: ProgramAccount | undefined,
    forceRefresh: boolean | undefined,
  ): Promise<ProgramModels> {
    const generation = this.modelGenerations.get(key) ?? 0;
    let problem: ProgramModels['problem'];
    try {
      const list = await driver.probeModels!({
        profileId: account?.profileId,
        acpAgentId: account?.acpAgentId,
        forceRefresh,
      });
      if (list.models.length > 0) {
        // The account changed while the program answered: this list may be the earlier account's.
        if ((this.modelGenerations.get(key) ?? 0) !== generation) return this.getModels(driver.id, account);
        this.savedLists.set(key, { ...list, driverId: driver.id, checkedAt: this.now() });
        this.askedModels.add(key);
        this.modelFailures.delete(key);
        return this.savedModels(driver.id, account);
      }
      problem = await this.whyNoModels(driver, key, account, undefined);
    } catch (err) {
      problem = await this.whyNoModels(driver, key, account, err);
    }
    if ((this.modelGenerations.get(key) ?? 0) !== generation) return this.getModels(driver.id, account);
    if (problem.reason === 'not-signed-in') {
      this.savedLists.delete(key);
      problem = { ...problem, canSignIn: driver.startAuthLogin !== undefined };
    }
    this.modelFailures.set(key, { problem, at: this.now() });
    return this.savedModels(driver.id, account);
  }

  private async whyNoModels(
    driver: AgentDriver,
    key: string,
    account: ProgramAccount | undefined,
    err: unknown,
  ): Promise<NonNullable<ProgramModels['problem']>> {
    if (err instanceof ProgramSignInNeededError) return { reason: 'not-signed-in', message: err.message };
    const status = await driver.probeStatus({ acpAgentId: account?.acpAgentId }).catch(() => undefined);
    const name = status?.displayName ?? driver.displayName;
    if (status && !status.installed) return { reason: 'not-installed', message: `${name} is not installed.` };
    const auth = await driver.authStatus?.({ profileId: account?.profileId }).catch(() => undefined);
    if (!(auth ? auth.loggedIn : status?.authenticated ?? true)) {
      return { reason: 'not-signed-in', message: `${name} is not signed in.` };
    }
    const saved = this.savedLists.get(key);
    if (saved?.account && auth?.email && saved.account !== auth.email) this.savedLists.delete(key);
    const detail = err === undefined ? '' : sanitizeDriverErrorText(err);
    return { reason: 'no-answer', message: detail ? `${name} gave no model list: ${detail}` : `${name} gave no model list.` };
  }

  async authStatus(driverId: DriverId, profileId?: string): Promise<DriverAuthStatus> {
    const driver = this.getDriver(driverId);
    if (!driver) return { driverId, loggedIn: false, supported: false, detail: `Unknown driver: ${driverId}` };
    if (driver.authStatus) {
      const status = await driver.authStatus({ profileId });
      if (status.loggedIn && status.supported) {
        this.subscriptions.set(this.cacheKey(driverId, profileId), status.subscriptionType !== undefined);
      }
      return status;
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
    if (this.isUpdating?.(driverId)) throw new Error(`${driver.displayName} is being updated. Sign in when that is done.`);
    this.invalidate(driverId, options?.profileId);
    const snap = await driver.startAuthLogin({
      ...options,
      stopSessions: async () => this.stopSessions?.(driverId, options?.profileId),
    });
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
    const res = await driver.logoutAuth({
      profileId,
      stopSessions: async () => this.stopSessions?.(driverId, profileId),
    });
    this.accountChanged(driverId, profileId);
    return res;
  }
}
