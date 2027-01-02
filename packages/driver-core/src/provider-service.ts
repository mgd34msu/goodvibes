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
import { SharedQuestion } from './shared-question.ts';

/**
 * Harness Provider Service:
 * - Generation-guarded usage cache of each program (5m TTL) and the programs' own model lists
 * - In-flight probe coalescing so concurrent UI/RPC callers never stampede vendor CLIs
 * - Never negative-caches transient `probeFailed` or `unauthenticated` usage snapshots
 * - Ingests streamed partial usage updates (e.g., Claude `rate_limit_event`, Muse `usage/changed`)
 *   while allowing full probes to refresh on demand
 * - Bumps generation on auth login/logout/change so stale in-flight probes from a prior account cannot resurrect old data
 */

export const HARNESS_USAGE_CACHE_TTL_MS = 5 * 60_000;
/** How long a program's list holds before a picker asks for it again. */
const PROGRAM_MODELS_TTL_MS = 15 * 60_000;
/** How long somebody who looks at an account waits before it is shown that the program has not answered yet. */
const ACCOUNT_WAIT_MS = 8_000;
/** A program that gave no list is not asked again before this, unless the user asks. */
const PROGRAM_MODELS_RETRY_MS = 30_000;

/** The account of a program, and for ACP of which agent. */
export interface ProgramAccount {
  readonly acpAgentId?: string | undefined;
}

interface CachedUsageEntry {
  readonly usage: DriverUsageLimits;
  readonly cachedAt: number;
  readonly generation: number;
}

export class HarnessProviderService {
  private readonly usageCache = new Map<DriverId, CachedUsageEntry>();
  private readonly inflightUsage = new Map<DriverId, Promise<DriverUsageLimits>>();
  private readonly generations = new Map<DriverId, number>();
  private readonly usageProbeSeq = new Map<DriverId, number>();
  private readonly subscriptions = new Map<DriverId, boolean>();
  private readonly savedLists: SavedModelLists;
  /** The lists that were read since the start; a saved one is shown, and the program asked again. */
  private readonly askedModels = new Set<string>();
  private readonly modelRequests = new Map<string, { readonly answer: Promise<ProgramModels>; readonly stop: AbortController }>();
  /** They give nothing when they were stopped. */
  private readonly accountQuestions = new Map<string, SharedQuestion<DriverAuthStatus | undefined>>();
  private isDisposed = false;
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

  /** Evicts cached usage AND in-flight probes on auth state transitions. */
  invalidate(driverId: DriverId): void {
    this.generations.set(driverId, (this.generations.get(driverId) ?? 0) + 1);
    this.usageProbeSeq.set(driverId, (this.usageProbeSeq.get(driverId) ?? 0) + 1);
    this.usageCache.delete(driverId);
    this.inflightUsage.delete(driverId);
  }

  /** Whether a subscription pays for a program, once it has said so since the start. Asks nobody. */
  isSubscription(driverId: DriverId): boolean | undefined {
    return this.subscriptions.get(driverId) ?? (this.usageCache.get(driverId)?.usage.windows.length ? true : undefined);
  }

  /** Somebody else is signed in, or nobody: the earlier account's list goes, and the program is asked again. */
  accountChanged(driverId: DriverId, account: ProgramAccount): void {
    this.invalidate(driverId);
    this.subscriptions.delete(driverId);
    const key = programKey(driverId, account.acpAgentId);
    this.savedLists.delete(key);
    this.askAgain(key);
    this.refreshModels(driverId, account);
  }

  /** The program itself is another one now, after an installation or update; the account is the same. */
  programUpdated(driverId: DriverId): void {
    this.invalidate(driverId);
    this.askAgain(programKey(driverId));
    this.refreshModels(driverId, {});
  }

  /** The account is set up in another way: what is known of it is asked for again when somebody looks. */
  accountSetAnew(driverId: DriverId, account: ProgramAccount): void {
    this.invalidate(driverId);
    this.askAgain(programKey(driverId, account.acpAgentId));
  }

  /** What was known no longer holds. Whoever waits for an answer gets the next one. */
  private askAgain(key: string): void {
    this.askedModels.delete(key);
    this.modelFailures.delete(key);
    this.accountQuestions.get(key)?.stop();
    const running = this.modelRequests.get(key);
    this.modelRequests.delete(key);
    running?.stop.abort();
  }

  private refreshModels(driverId: DriverId, account: ProgramAccount): void {
    void this.getModels(driverId, account).catch(() => {});
  }

  /** Ingest a streamed/partial usage update from an active harness turn into cache without clobbering full snapshots or extending stale window TTLs. */
  ingestLiveUsage(driverId: DriverId, usage: DriverUsageLimits): void {
    if (!usage.available) return;
    const gen = this.generations.get(driverId) ?? 0;
    const now = this.now();
    const existing = this.usageCache.get(driverId);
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
      this.usageCache.set(driverId, {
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
    this.usageCache.set(driverId, {
      usage,
      cachedAt: now,
      generation: gen,
    });
  }

  /** Probe usage with 5m TTL, in-flight coalescing, generation guard, and zero negative caching on transient failures. */
  async getUsage(
    driverId: DriverId,
    options?: { readonly forceRefresh?: boolean | undefined },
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
    const now = this.now();
    const cached = this.usageCache.get(driverId);
    if (
      !options?.forceRefresh
      && cached
      && cached.generation === (this.generations.get(driverId) ?? 0)
      && !cached.usage.partial
      && now - cached.cachedAt < HARNESS_USAGE_CACHE_TTL_MS
    ) {
      return cached.usage;
    }

    if (!options?.forceRefresh) {
      const existing = this.inflightUsage.get(driverId);
      if (existing) return existing;
    }

    if (this.isUpdating?.(driverId)) {
      return cached?.usage ?? { driverId, available: false, summary: `${driver.displayName} is being updated.`, windows: [] };
    }

    const startGen = this.generations.get(driverId) ?? 0;
    const probeSeq = (this.usageProbeSeq.get(driverId) ?? 0) + 1;
    this.usageProbeSeq.set(driverId, probeSeq);
    const promise = (async (): Promise<DriverUsageLimits> => {
      try {
        const result = await driver.probeUsage!();
        // Never cache stale-generation or superseded-probe results or transient probe failures / unauthenticated snapshots
        if (
          (this.generations.get(driverId) ?? 0) === startGen
          && this.usageProbeSeq.get(driverId) === probeSeq
          && result.available
          && !result.probeFailed
          && !result.unauthenticated
        ) {
          this.usageCache.set(driverId, {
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
      if (this.inflightUsage.get(driverId) === promise) {
        this.inflightUsage.delete(driverId);
      }
    });

    this.inflightUsage.set(driverId, promise);
    return promise;
  }

  /** The list known now; the program is not started. */
  savedModels(driverId: DriverId, account?: ProgramAccount): ProgramModels {
    const key = programKey(driverId, account?.acpAgentId);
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
    if (!driver?.probeModels || this.isDisposed || this.isUpdating?.(driverId)) return this.savedModels(driverId, options);
    const key = programKey(driverId, options?.acpAgentId);
    const running = this.modelRequests.get(key);
    if (running && !options?.forceRefresh) return running.answer;
    // Asked for again by the user, a program that says nothing does not hold the list up any longer.
    if (running) this.askAgain(key);
    if (!options?.forceRefresh) {
      const known = this.savedModels(driverId, options);
      const failedAt = this.modelFailures.get(key)?.at;
      if (!known.stale || (failedAt !== undefined && this.now() - failedAt < PROGRAM_MODELS_RETRY_MS)) return known;
    }
    const stop = new AbortController();
    const answer = this.askForModels(driver, key, options, options?.forceRefresh, stop.signal).finally(() => {
      if (this.modelRequests.get(key)?.stop === stop) this.modelRequests.delete(key);
    });
    this.modelRequests.set(key, { answer, stop });
    return answer;
  }

  /** The service ends, and with it the programs that were started for a question. */
  dispose(): void {
    this.isDisposed = true;
    for (const { stop } of this.modelRequests.values()) stop.abort();
    for (const question of this.accountQuestions.values()) question.stop();
  }

  /** Keeps what a running session says its program offers. */
  noteModels(driverId: DriverId, reported: DriverModelList, account?: ProgramAccount): void {
    const key = programKey(driverId, account?.acpAgentId);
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
    signal: AbortSignal,
  ): Promise<ProgramModels> {
    let problem: ProgramModels['problem'];
    try {
      const list = await driver.probeModels!({ acpAgentId: account?.acpAgentId, forceRefresh, signal });
      if (list.models.length > 0 || list.options?.length) {
        // The account changed while the program answered: this list may be the earlier account's.
        if (signal.aborted) return this.getModels(driver.id, account);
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
      if (signal.aborted) return this.getModels(driver.id, account);
      problem = await this.whyNoModels(driver, key, account, err);
    }
    if (signal.aborted) return this.getModels(driver.id, account);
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
    const auth = driver.authStatus && await this.askAccount(driver, key, accountOf(account ?? {})).catch(() => undefined);
    const isSignedOut = driver.authStatus
      ? auth !== undefined && !auth.loggedIn && !auth.isUnknown && !auth.isNotNeeded
      : status?.authenticated === false && !status.signInUnknown;
    if (isSignedOut) {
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

  /** What the program says of its account; undefined while it has not answered. */
  private async askAccount(driver: AgentDriver, key: string, account: ProgramAccount): Promise<DriverAuthStatus | undefined> {
    let question = this.accountQuestions.get(key);
    if (!question) {
      question = new SharedQuestion(async (signal) => {
        const answer = await driver.authStatus!({ ...account, signal }).catch((err: unknown) => {
          if (!signal.aborted) throw err;
          return undefined;
        });
        return signal.aborted ? undefined : answer;
      });
      this.accountQuestions.set(key, question);
    }
    const until = performance.now() + ACCOUNT_WAIT_MS;
    for (;;) {
      const said = await question.within(until - performance.now());
      if (!said || said.answer) return said?.answer;
      // The question was of no use any more. Nothing may ask the program while its account changes or it is replaced.
      if (this.isDisposed || this.isUpdating?.(driver.id) || this.signIns.isUnderway(key)) return undefined;
    }
  }

  /** The account of a program as the program itself describes it, with the sign-in that runs for it. */
  async accountStatus(driverId: DriverId, wanted: ProgramAccount, device: string): Promise<ProgramAccountStatus> {
    const driver = this.getDriver(driverId);
    if (!driver) throw new Error(`There is no program "${driverId}".`);
    const account = accountOf(wanted);
    const key = programKey(driverId, account.acpAgentId);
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
    // Before it has something to show, conversations may have to end, or an agent has to start up.
    if (!await this.signIns.hasBegun(key, ACCOUNT_WAIT_MS)) {
      return { ...shared, state: 'unknown', isStarting: true, detail: `A sign-in to ${shared.name} is beginning.`, methods: [], canSignOut: false };
    }
    const under = this.signIns.isUnderway(key);
    // Nothing else may run on the account while it changes.
    const asked = under ? undefined
      : driver.authStatus ? await this.askAccount(driver, key, account)
        : { driverId, loggedIn: found.authenticated, supported: false, isUnknown: found.signInUnknown };
    const isStarting = !under && asked === undefined;
    const auth: DriverAuthStatus = asked ?? {
      driverId,
      loggedIn: false,
      supported: true,
      isUnknown: true,
      // It may still be starting, or be a server of the user's that doesn't answer.
      ...(isStarting ? { detail: `${shared.name} has not answered yet.` } : {}),
    };
    if (auth.loggedIn && auth.supported) this.subscriptions.set(driverId, auth.subscriptionType !== undefined);
    // An ACP agent names them itself, once it has started.
    const methods = under || (isStarting && driverId === 'acp') ? [] : await driver.signInMethods?.(account) ?? [];
    const help = auth.help ?? driver.signInHelp;
    const latest = this.signIns.of(key, device);
    // What went wrong earlier is of no interest once the program is signed in. Who follows that sign-in still hears of it.
    const signIn = latest && auth.loggedIn && isSignInOver(latest) ? undefined : latest;
    return {
      ...shared,
      state: auth.loggedIn ? 'signed-in' : auth.isNotNeeded ? 'not-needed' : auth.isUnknown ? 'unknown' : 'signed-out',
      ...(isStarting ? { isStarting } : {}),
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
      key: programKey(driverId, account.acpAgentId),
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
        this.invalidate(driverId);
        this.accountQuestions.get(programKey(driverId, account.acpAgentId))?.stop();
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
    await this.signIns.untilOver(programKey(driverId, account.acpAgentId));
  }

  isSigningIn(driverId: DriverId, account: ProgramAccount): boolean {
    return this.signIns.isUnderway(programKey(driverId, account.acpAgentId));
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

function accountOf({ acpAgentId }: ProgramAccount): ProgramAccount {
  return acpAgentId?.trim() ? { acpAgentId: acpAgentId.trim() } : {};
}
