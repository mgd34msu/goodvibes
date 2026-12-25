import {
  isSignInOver,
  programKey,
  PROGRAM_NAMES,
  type DriverId,
  type ProgramAccountStatus,
  type ProgramModels,
  type ProgramSignIn,
} from '@goodvibes/contracts';
import {
  sanitizeDriverErrorText,
  type AgentDriver,
  type DriverAuthStatus,
  type DriverUsageLimits,
  type OpenSignInTerminal,
} from './index.ts';
import { AccountUnavailableError } from './program-accounts.ts';
import { mergeSessionList, mergeSessionModels, ProgramSignInNeededError, SavedModelLists, type DriverModelList } from './program-models.ts';
import { ProgramSignIns } from './program-sign-ins.ts';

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
  private readonly now: () => number;
  /** The sign-ins to the programs' accounts, and to the MCP servers the programs have themselves. */
  readonly signIns = new ProgramSignIns();
  /** Ends the running conversations of a program's account, before that account changes. */
  stopSessions: ((driverId: DriverId, account: ProgramAccount) => Promise<void>) | undefined;
  /** Missing where no terminal can be opened. */
  openTerminal: OpenSignInTerminal | undefined;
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
  accountChanged(driverId: DriverId, account: ProgramAccount): void {
    this.invalidate(driverId, account.profileId);
    this.subscriptions.delete(this.cacheKey(driverId, account.profileId));
    const key = this.accountKey(driverId, account);
    this.savedLists.delete(key);
    this.askAgain(key);
    this.refreshModels(driverId, account);
  }

  /** The program itself is another one now, after an installation or update; the account is the same. */
  programUpdated(driverId: DriverId, profileId?: string): void {
    this.invalidate(driverId, profileId);
    this.askAgain(this.accountKey(driverId, { profileId }));
    this.refreshModels(driverId, { profileId });
  }

  /** The account is set up in another way: what is known of it is asked for again when somebody looks. */
  accountSetAnew(driverId: DriverId, account: ProgramAccount): void {
    this.invalidate(driverId, account.profileId);
    this.askAgain(this.accountKey(driverId, account));
  }

  private askAgain(key: string): void {
    this.modelGenerations.set(key, (this.modelGenerations.get(key) ?? 0) + 1);
    this.askedModels.delete(key);
    this.modelFailures.delete(key);
    this.modelRequests.delete(key);
  }

  private refreshModels(driverId: DriverId, account: ProgramAccount): void {
    void this.getModels(driverId, account).catch(() => {});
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

  private accountKey(driverId: DriverId, account?: ProgramAccount): string {
    return `${programKey(driverId, account?.acpAgentId)} ${account?.profileId?.trim() || 'default'}`;
  }

  /** The list known now; the program is not started. */
  savedModels(driverId: DriverId, account?: ProgramAccount): ProgramModels {
    const key = this.accountKey(driverId, account);
    const list = this.savedLists.get(key);
    const failure = this.modelFailures.get(key);
    const age = list && this.askedModels.has(key) ? this.now() - list.checkedAt : Number.POSITIVE_INFINITY;
    return {
      driverId,
      models: list?.models ?? [],
      ...(list?.options ? { options: list.options } : {}),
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
    const key = this.accountKey(driverId, options);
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
  noteModels(driverId: DriverId, reported: DriverModelList, account?: ProgramAccount): void {
    const key = this.accountKey(driverId, account);
    const saved = this.savedLists.get(key);
    if (reported.models.length === 0 && !reported.options?.length) return;
    // An agent can name only the model in use, or none, while it is still reading its list.
    if (reported.models.length < 2 && (saved?.models.length ?? 0) > reported.models.length) return;
    this.savedLists.set(key, { ...mergeSessionList(saved, reported), driverId, checkedAt: this.now() });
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
      if (list.models.length > 0 || list.options?.length) {
        // The account changed while the program answered: this list may be the earlier account's.
        if ((this.modelGenerations.get(key) ?? 0) !== generation) return this.getModels(driver.id, account);
        // What conversations have shown of the account's other models stays known.
        const saved = this.savedLists.get(key);
        const models = saved && saved.account === list.account ? mergeSessionModels(saved.models, list.models) : list.models;
        this.savedLists.set(key, { ...list, models, driverId: driver.id, checkedAt: this.now() });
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
    if (err instanceof AccountUnavailableError) return { reason: 'no-answer', message: err.message };
    const status = await driver.probeStatus(account).catch(() => undefined);
    const name = status?.displayName ?? driver.displayName;
    if (status && !status.installed) return { reason: 'not-installed', message: `${name} is not installed.` };
    const auth = await driver.authStatus?.({ profileId: account?.profileId, acpAgentId: account?.acpAgentId }).catch(() => undefined);
    if (!(auth ? auth.loggedIn || auth.isUnknown || auth.isNotNeeded : status?.authenticated ?? true)) {
      return { reason: 'not-signed-in', message: `${name} is not signed in.` };
    }
    const saved = this.savedLists.get(key);
    if (saved?.account && auth?.email && saved.account !== auth.email) this.savedLists.delete(key);
    const detail = err === undefined ? '' : sanitizeDriverErrorText(err);
    return { reason: 'no-answer', message: detail ? `${name} gave no model list: ${detail}` : `${name} gave no model list.` };
  }

  /** Has a program say again whether it is signed in. Not while it or its account changes. */
  async refreshStatus(driverId: DriverId, account: ProgramAccount): Promise<void> {
    if (this.isUpdating?.(driverId) || this.isSigningIn(driverId, account)) return;
    await this.getDriver(driverId)?.refreshStatus?.(account);
  }

  /** The account of a program as the program itself describes it, with the sign-in that runs for it. */
  async accountStatus(driverId: DriverId, wanted: ProgramAccount, device: string): Promise<ProgramAccountStatus> {
    const driver = this.getDriver(driverId);
    if (!driver) throw new Error(`There is no program "${driverId}".`);
    const account = accountOf(wanted);
    const key = this.accountKey(driverId, account);
    const found = await driver.probeStatus(account);
    const shared = {
      driverId,
      ...account,
      name: driverId === 'acp' ? found.displayName : PROGRAM_NAMES[driverId],
      ...(found.version ? { version: found.version } : {}),
    };
    if (!found.installed) return { ...shared, state: 'not-installed', methods: [], canSignOut: false };
    if (this.isUpdating?.(driverId)) {
      return { ...shared, state: 'unknown', detail: `${shared.name} is being updated.`, methods: [], canSignOut: false };
    }
    const under = this.signIns.isUnderway(key);
    // Nothing else may run on the account while it changes.
    const auth: DriverAuthStatus = under
      ? { driverId, loggedIn: false, supported: true, isUnknown: true }
      : await driver.authStatus?.(account) ?? { driverId, loggedIn: found.authenticated, supported: false };
    if (auth.loggedIn && auth.supported) this.subscriptions.set(this.cacheKey(driverId, account.profileId), auth.subscriptionType !== undefined);
    const methods = under ? [] : await driver.signInMethods?.(account) ?? [];
    const help = auth.help ?? driver.signInHelp;
    const latest = this.signIns.of(key, device);
    // What went wrong earlier is of no interest once the program is signed in. Who follows that sign-in still hears of it.
    const signIn = latest && auth.loggedIn && isSignInOver(latest) ? undefined : latest;
    return {
      ...shared,
      state: auth.loggedIn ? 'signed-in' : auth.isNotNeeded ? 'not-needed' : auth.isUnknown ? 'unknown' : 'signed-out',
      ...(auth.email ? { email: auth.email } : {}),
      ...(auth.planLabel ?? auth.subscriptionType ? { plan: auth.planLabel ?? auth.subscriptionType } : {}),
      ...(auth.detail ? { detail: auth.detail } : {}),
      methods,
      canSignOut: auth.canSignOut ?? (auth.loggedIn && driver.logoutAuth !== undefined),
      ...(help ? { help } : {}),
      ...(signIn ? { signIn } : {}),
    };
  }

  async startSignIn(
    driverId: DriverId,
    options: ProgramAccount & {
      readonly method?: string | undefined;
      readonly remote?: boolean | undefined;
      readonly device: string;
    },
  ): Promise<ProgramSignIn> {
    const driver = this.getDriver(driverId);
    const start = driver?.startAuthLogin?.bind(driver);
    if (!driver || !start) throw new Error(`${driver?.displayName ?? driverId} cannot be signed in to from here.`);
    if (this.isUpdating?.(driverId)) throw new Error(`${driver.displayName} is being updated. Sign in when that is done.`);
    const account = accountOf(options);
    return this.signIns.start({
      key: this.accountKey(driverId, account),
      driverId,
      account,
      method: options.method ?? (await driver.signInMethods?.(account))?.[0]?.id ?? '',
      device: options.device,
      source: {
        get: (flowId) => driver.getAuthFlow?.(flowId),
        answer: async (flowId, answer) => {
          if (!driver.answerAuthLogin) throw new Error(`${driver.displayName} asks for nothing during a sign-in.`);
          return driver.answerAuthLogin(flowId, answer);
        },
        cancel: async (flowId) => await driver.cancelAuthLogin?.(flowId) ?? false,
      },
      begin: () => {
        this.invalidate(driverId, account.profileId);
        return start({
          ...account,
          method: options.method,
          remote: options.remote,
          stopSessions: async () => this.stopSessions?.(driverId, account),
          openTerminal: this.openTerminal,
        });
      },
    });
  }

  /** Comes back when no sign-in changes the account any more, so that a conversation can begin on it. */
  async accountReady(driverId: DriverId, account: ProgramAccount): Promise<void> {
    await this.signIns.untilOver(this.accountKey(driverId, account));
  }

  isSigningIn(driverId: DriverId, account: ProgramAccount): boolean {
    return this.signIns.isUnderway(this.accountKey(driverId, account));
  }

  async signOut(driverId: DriverId, account: ProgramAccount): Promise<{ readonly ok: boolean; readonly detail?: string | undefined }> {
    const driver = this.getDriver(driverId);
    if (!driver?.logoutAuth) throw new Error(`${driver?.displayName ?? driverId} cannot be signed out from here.`);
    if (this.isSigningIn(driverId, account)) throw new Error(`${driver.displayName} is being signed in. Cancel that first.`);
    const res = await driver.logoutAuth({ ...account, stopSessions: async () => this.stopSessions?.(driverId, account) });
    this.accountChanged(driverId, account);
    return res;
  }
}

function accountOf({ profileId, acpAgentId }: ProgramAccount): ProgramAccount {
  return { ...(profileId?.trim() ? { profileId: profileId.trim() } : {}), ...(acpAgentId?.trim() ? { acpAgentId: acpAgentId.trim() } : {}) };
}
