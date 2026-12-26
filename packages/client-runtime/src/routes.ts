import { base64UrlDecode, base64UrlEncode, type RelayCipherSuite } from '@goodvibes/relay-protocol';
import { isNotReached, NotReachedError, StillStartingError } from './not-reached.ts';
import { unrefTimer } from './runtime-helpers.ts';

/**
 * 6-tier multi-route ranking, health/cooldown tracking, and deterministic
 * 150ms resume replacement racing for GoodVibes client transports.
 */

export type RouteKind = 'loopback' | 'lan' | 'tailnet' | 'public' | 'ssh' | 'relay';

export const ROUTE_KIND_RANK: Readonly<Record<RouteKind, number>> = {
  loopback: 0,
  lan: 1,
  tailnet: 2,
  public: 3,
  ssh: 4,
  relay: 5,
};

export const ROUTE_KINDS_BY_PRIORITY: readonly RouteKind[] = [
  'loopback',
  'lan',
  'tailnet',
  'public',
  'ssh',
  'relay',
];

export const DEFAULT_FLAKY_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_DEAD_BACKOFF_MS = 30 * 60 * 1000; // 30 minutes
export const DEFAULT_DEAD_FAILURE_THRESHOLD = 3;
export const DEFAULT_RESUME_REPLACEMENT_AFTER_MS = 150;
export const DEFAULT_RESUME_EXISTING_PROBE_TIMEOUT_MS = 5_000;
export const DEFAULT_ROUTE_ENVIRONMENT = 'default';

export interface ClientRelayRouteConfig {
  readonly rendezvousId: string;
  readonly daemonStaticPub: Uint8Array | string;
  readonly relayCode?: string | undefined;
  readonly cipherSuite?: RelayCipherSuite | undefined;
  readonly keyAgreement?: 'p256' | 'x25519' | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
}

export interface ClientRoute {
  readonly id?: string | undefined;
  readonly kind: RouteKind;
  readonly url: string;
  readonly httpBaseUrl?: string | undefined;
  readonly label?: string | undefined;
  readonly primary?: boolean | undefined;
  readonly relay?: ClientRelayRouteConfig | undefined;
}

export type RouteHealthStatus = 'healthy' | 'flaky' | 'dead';

export interface RouteHealthRecord {
  readonly routeKey: string;
  readonly status: RouteHealthStatus;
  readonly consecutiveFailures: number;
  readonly cooldownUntil: number;
  readonly inCooldown: boolean;
  readonly lastHealthyAt?: number | undefined;
  readonly lastFailedAt?: number | undefined;
  readonly lastError?: string | undefined;
}

export interface MultiRouteSelectorOptions {
  readonly flakyCooldownMs?: number | undefined;
  readonly deadBackoffMs?: number | undefined;
  readonly deadFailureThreshold?: number | undefined;
  readonly nowFn?: (() => number) | undefined;
}

export interface MarkRouteFailedOptions {
  readonly reason?: string | undefined;
  readonly dead?: boolean | undefined;
  readonly environmentId?: string | undefined;
}

export interface ListCandidatesOptions {
  readonly environmentId?: string | undefined;
  readonly includeInCooldown?: boolean | undefined;
}

export interface SelectBestRouteOptions {
  readonly environmentId?: string | undefined;
  readonly allowCooldownFallback?: boolean | undefined;
}

export interface ResumeRaceTimer {
  schedule(delayMs: number, cb: () => void): () => void;
}

export interface ResumeProbeResult<T> {
  readonly ok: boolean;
  readonly connection?: T | undefined;
}

export interface CandidateDialer<T> {
  readonly route: ClientRoute;
  readonly dial: (signal: AbortSignal) => Promise<T>;
  readonly dispose?: ((connection: T) => void) | undefined;
}

export interface RaceResumeOptions<T> {
  readonly resumeReplacementAfterMs?: number | undefined;
  readonly existingProbeTimeoutMs?: number | undefined;
  readonly timer?: ResumeRaceTimer | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly disposeConnection?: ((connection: T) => void) | undefined;
  readonly onCandidateSuccess?: ((route: ClientRoute) => void) | undefined;
  readonly onCandidateFailure?: ((route: ClientRoute, error: Error) => void) | undefined;
}

export interface RaceResumeResult<T> {
  readonly source: 'existing' | 'replacement';
  readonly connection: T;
  readonly route?: ClientRoute | undefined;
  readonly replacementRaceStarted: boolean;
  readonly cancelledCount: number;
}

interface InternalRouteEntry {
  readonly key: string;
  readonly route: ClientRoute;
  readonly order: number;
  status: RouteHealthStatus;
  consecutiveFailures: number;
  cooldownUntil: number;
  lastHealthyAt?: number | undefined;
  lastFailedAt?: number | undefined;
  lastError?: string | undefined;
}

function normalizeRelayStaticPubForKey(pub: Uint8Array | string | undefined): string {
  if (pub === undefined) return '';
  if (pub instanceof Uint8Array) {
    return pub.byteLength > 0 ? `b64u:${base64UrlEncode(pub)}` : '';
  }
  const trimmed = pub.trim();
  if (!trimmed) return '';
  try {
    const decoded = base64UrlDecode(trimmed);
    if (decoded.byteLength > 0) {
      return `b64u:${base64UrlEncode(decoded)}`;
    }
  } catch {
    // Non-base64url literal; compare trimmed string directly
  }
  return `str:${trimmed}`;
}

export function getRouteKey(
  route: Pick<ClientRoute, 'id' | 'kind' | 'url'> & { readonly relay?: ClientRelayRouteConfig | undefined },
): string {
  const normUrl = normalizeRouteUrlForDedupe(route.url) || route.url.trim();
  if (route.kind === 'relay' && route.relay) {
    const rid = route.relay.rendezvousId.trim();
    const pub = normalizeRelayStaticPubForKey(route.relay.daemonStaticPub);
    const ka = route.relay.keyAgreement ?? '';
    const cs = route.relay.cipherSuite ?? '';
    return `relay:${normUrl}#${rid}:${pub}:${ka}:${cs}`;
  }
  return `${route.kind}:${normUrl}`;
}

function normalizeRouteUrlForDedupe(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    const pathname = u.pathname.replace(/\/+$/, '');
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${pathname}${u.search}`;
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

function getRouteDedupeKey(route: ClientRoute): string {
  const normUrl = normalizeRouteUrlForDedupe(route.url);
  if (!normUrl) return '';
  if (route.kind === 'relay') {
    if (route.relay) {
      const rid = route.relay.rendezvousId.trim();
      const pub = normalizeRelayStaticPubForKey(route.relay.daemonStaticPub);
      const ka = route.relay.keyAgreement ?? '';
      const cs = route.relay.cipherSuite ?? '';
      return `relay:${normUrl}\0${rid}\0${pub}\0${ka}\0${cs}`;
    }
    return `relay:${normUrl}`;
  }
  return normUrl;
}

function isSyntheticRouteId(id: string | undefined): boolean {
  const trimmed = id?.trim();
  return !trimmed || trimmed === 'primary' || trimmed === 'default';
}

function routeRichnessScore(route: ClientRoute): number {
  let score = 0;
  if (!isSyntheticRouteId(route.id)) score += 4;
  if (route.httpBaseUrl) score += 2;
  if (route.relay) score += 4;
  if (route.kind === 'relay') score += 2;
  if (route.label) score += 1;
  return score;
}

/**
 * Deduplicate client routes by normalized URL (plus relay target identity `rendezvousId`,
 * `daemonStaticPub`, `keyAgreement`, and `cipherSuite` for relay routes) so synthetic fallback
 * routes never duplicate or strip metadata, while distinct relay routes sharing one relay server
 * URL are preserved.
 */
export function dedupeClientRoutes(routes: readonly ClientRoute[]): ClientRoute[] {
  const out: ClientRoute[] = [];
  const indexByKey = new Map<string, number>();
  for (const route of routes) {
    const dedupeKey = getRouteDedupeKey(route);
    if (!dedupeKey) continue;
    const existingIdx = indexByKey.get(dedupeKey);
    if (existingIdx === undefined) {
      indexByKey.set(dedupeKey, out.length);
      out.push(route);
      continue;
    }
    const existing = out[existingIdx]!;
    const preferIncoming = routeRichnessScore(route) > routeRichnessScore(existing);
    const winner = preferIncoming ? route : existing;
    const loser = preferIncoming ? existing : route;
    const merged: ClientRoute = {
      ...winner,
      ...(winner.id !== undefined ? { id: winner.id } : loser.id !== undefined ? { id: loser.id } : {}),
      ...(winner.httpBaseUrl !== undefined
        ? { httpBaseUrl: winner.httpBaseUrl }
        : loser.httpBaseUrl !== undefined
          ? { httpBaseUrl: loser.httpBaseUrl }
          : {}),
      ...(winner.label !== undefined ? { label: winner.label } : loser.label !== undefined ? { label: loser.label } : {}),
      ...(winner.relay !== undefined ? { relay: winner.relay } : loser.relay !== undefined ? { relay: loser.relay } : {}),
      ...(winner.primary || loser.primary ? { primary: true } : {}),
    };
    out[existingIdx] = merged;
  }
  return out;
}

export function inferRouteKindFromUrl(rawUrl: string): RouteKind {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') {
      return 'loopback';
    }
    if (
      host.endsWith('.ts.net')
      || /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(host)
    ) {
      return 'tailnet';
    }
    if (
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
      || /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)
      || /^172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host)
      || host.endsWith('.local')
    ) {
      return 'lan';
    }
    if (parsed.protocol === 'ssh:') {
      return 'ssh';
    }
  } catch {
    // Fall back to public tier when URL cannot be parsed
  }
  return 'public';
}

export function createDefaultResumeRaceTimer(): ResumeRaceTimer {
  return {
    schedule(delayMs: number, cb: () => void): () => void {
      const handle = setTimeout(cb, Math.max(0, delayMs));
      unrefTimer(handle);
      return () => {
        clearTimeout(handle);
      };
    },
  };
}

function normalizeAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'Operation aborted');
}

function safeDispose<T>(
  connection: T,
  dispose?: ((conn: T) => void) | undefined,
  fallback?: ((conn: T) => void) | undefined,
): void {
  const fn = dispose ?? fallback;
  if (!fn) return;
  try {
    fn(connection);
  } catch {
    // Never let loser cleanup crash the winning path
  }
}

/**
 * Probes an existing connection on wake/resume and, if it does not answer within
 * `resumeReplacementAfterMs` (default 150ms) or fails early, races replacement
 * candidates in tier order and cancels/disposes all losers as soon as the first route wins.
 */
export function raceResumeConnection<T>(
  existingProbe: (signal: AbortSignal) => Promise<ResumeProbeResult<T>>,
  candidateDialers: readonly CandidateDialer<T>[],
  options?: RaceResumeOptions<T>,
): Promise<RaceResumeResult<T>> {
  const replacementAfterMs = options?.resumeReplacementAfterMs ?? DEFAULT_RESUME_REPLACEMENT_AFTER_MS;
  const timer = options?.timer ?? createDefaultResumeRaceTimer();
  const outerSignal = options?.signal;

  if (outerSignal?.aborted) {
    return Promise.reject(normalizeAbortError(outerSignal.reason));
  }

  // Stable sort replacement dialers by 6-tier priority rank
  const orderedDialers = candidateDialers
    .map((dialer, idx) => ({ dialer, idx }))
    .sort((a, b) => {
      const rankDiff = ROUTE_KIND_RANK[a.dialer.route.kind] - ROUTE_KIND_RANK[b.dialer.route.kind];
      if (rankDiff !== 0) return rankDiff;
      const primaryDiff = (b.dialer.route.primary ? 1 : 0) - (a.dialer.route.primary ? 1 : 0);
      if (primaryDiff !== 0) return primaryDiff;
      return a.idx - b.idx;
    })
    .map((entry) => entry.dialer);

  return new Promise<RaceResumeResult<T>>((resolve, reject) => {
    let settled = false;
    let replacementRaceStarted = false;
    let existingFinished = false;
    let remainingCandidates = orderedDialers.length;
    let cancelTimer: (() => void) | null = null;
    let cancelProbeTimeout: (() => void) | null = null;
    const errors: string[] = [];
    /** One of the routes said something else than that nobody answers there. */
    let hasOtherReason = false;
    let starting: StillStartingError | undefined;

    const existingController = new AbortController();
    const candidateControllers = new Map<CandidateDialer<T>, AbortController>();

    const clearScheduledTimer = (): void => {
      if (cancelTimer) {
        const fn = cancelTimer;
        cancelTimer = null;
        fn();
      }
    };

    const clearAllTimers = (): void => {
      clearScheduledTimer();
      if (cancelProbeTimeout) {
        const fn = cancelProbeTimeout;
        cancelProbeTimeout = null;
        fn();
      }
    };

    const abortLosers = (winnerController: AbortController | null): number => {
      let cancelled = 0;
      if (winnerController !== existingController && !existingController.signal.aborted) {
        existingController.abort(new Error('Resume race won by replacement route'));
        if (!existingFinished) cancelled += 1;
      }
      for (const ctrl of candidateControllers.values()) {
        if (ctrl !== winnerController && !ctrl.signal.aborted) {
          ctrl.abort(new Error('Resume race won by another route'));
          cancelled += 1;
        }
      }
      return cancelled;
    };

    const cleanupOuterSignal = (): void => {
      outerSignal?.removeEventListener('abort', onOuterAbort);
    };

    const effectiveProbeTimeoutMs =
      options?.existingProbeTimeoutMs !== undefined
        ? options.existingProbeTimeoutMs
        : DEFAULT_RESUME_EXISTING_PROBE_TIMEOUT_MS;

    const scheduleProbeTimeout = (delayMs: number): void => {
      if (
        settled
        || existingFinished
        || cancelProbeTimeout !== null
        || !Number.isFinite(effectiveProbeTimeoutMs)
        || effectiveProbeTimeoutMs <= 0
      ) {
        return;
      }
      cancelProbeTimeout = timer.schedule(Math.max(0, delayMs), () => {
        cancelProbeTimeout = null;
        if (settled || existingFinished) return;
        existingFinished = true;
        if (!existingController.signal.aborted) {
          existingController.abort(new Error(`Existing connection probe timed out after ${effectiveProbeTimeoutMs}ms`));
        }
        errors.push(`existing-probe: timed out after ${effectiveProbeTimeoutMs}ms`);
        if (!replacementRaceStarted && orderedDialers.length > 0) {
          startReplacementRace();
        } else {
          failIfExhausted();
        }
      });
    };

    const failIfExhausted = (): void => {
      if (settled) return;
      if (existingFinished && (!replacementRaceStarted || remainingCandidates === 0)) {
        if (!replacementRaceStarted && orderedDialers.length > 0) {
          startReplacementRace();
          return;
        }
        settled = true;
        clearAllTimers();
        cleanupOuterSignal();
        const detail = errors.length > 0 ? `: ${errors.join('; ')}` : '';
        const error = new Error(`All resume connection probes and replacement routes failed${detail}`);
        reject(starting ?? (hasOtherReason ? error : new NotReachedError(error)));
      }
    };

    const onOuterAbort = (): void => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      cleanupOuterSignal();
      abortLosers(null);
      reject(normalizeAbortError(outerSignal?.reason));
    };

    outerSignal?.addEventListener('abort', onOuterAbort, { once: true });

    const startReplacementRace = (): void => {
      if (settled || replacementRaceStarted) return;
      replacementRaceStarted = true;
      clearScheduledTimer();
      if (!existingFinished && Number.isFinite(effectiveProbeTimeoutMs) && effectiveProbeTimeoutMs > 0) {
        const remainingProbeMs = Math.max(0, effectiveProbeTimeoutMs - Math.max(0, replacementAfterMs));
        scheduleProbeTimeout(remainingProbeMs);
      }
      if (orderedDialers.length === 0) {
        failIfExhausted();
        return;
      }
      for (const candidate of orderedDialers) {
        if (settled) break;
        const ctrl = new AbortController();
        candidateControllers.set(candidate, ctrl);
        let dialPromise: Promise<T>;
        try {
          dialPromise = Promise.resolve(candidate.dial(ctrl.signal));
        } catch (err) {
          dialPromise = Promise.reject(err);
        }
        void dialPromise.then(
          (connection) => {
            candidateControllers.delete(candidate);
            if (settled || ctrl.signal.aborted) {
              safeDispose(connection, candidate.dispose, options?.disposeConnection);
              return;
            }
            settled = true;
            clearAllTimers();
            cleanupOuterSignal();
            const cancelledCount = abortLosers(ctrl);
            try {
              options?.onCandidateSuccess?.(candidate.route);
            } catch {
              // Observer errors never break winner resolution
            }
            resolve({
              source: 'replacement',
              connection,
              route: candidate.route,
              replacementRaceStarted: true,
              cancelledCount,
            });
          },
          (err) => {
            candidateControllers.delete(candidate);
            const errorObj = err instanceof Error ? err : new Error(String(err));
            remainingCandidates -= 1;
            if (!settled && !ctrl.signal.aborted) {
              errors.push(`${candidate.route.kind}(${candidate.route.url}): ${errorObj.message}`);
              hasOtherReason ||= !isNotReached(errorObj);
              if (errorObj instanceof StillStartingError) starting = errorObj;
              try {
                options?.onCandidateFailure?.(candidate.route, errorObj);
              } catch {
                // Ignore observer errors
              }
            }
            failIfExhausted();
          },
        );
      }
    };

    // Schedule replacement race after configured threshold (default 150ms)
    if (orderedDialers.length > 0) {
      if (replacementAfterMs <= 0) {
        startReplacementRace();
      } else {
        cancelTimer = timer.schedule(replacementAfterMs, () => {
          cancelTimer = null;
          startReplacementRace();
        });
      }
    }

    // Bound how long an existing half-open probe can hang before timing out.
    // When replacement racing is scheduled later with a longer probe deadline, the remaining
    // timeout budget is armed inside startReplacementRace() so only the replacement timer is
    // active prior to replacementAfterMs while preserving the exact effectiveProbeTimeoutMs deadline.
    if (
      orderedDialers.length === 0
      || replacementAfterMs <= 0
      || effectiveProbeTimeoutMs <= replacementAfterMs
    ) {
      scheduleProbeTimeout(effectiveProbeTimeoutMs);
    }

    let probePromise: Promise<ResumeProbeResult<T>>;
    try {
      probePromise = Promise.resolve(existingProbe(existingController.signal));
    } catch (err) {
      probePromise = Promise.reject(err);
    }

    void probePromise.then(
      (probeResult) => {
        const wasAlreadyFinished = existingFinished;
        existingFinished = true;
        if (cancelProbeTimeout) {
          const fn = cancelProbeTimeout;
          cancelProbeTimeout = null;
          fn();
        }
        if (settled || wasAlreadyFinished || existingController.signal.aborted) {
          if (probeResult.ok && probeResult.connection !== undefined) {
            safeDispose(probeResult.connection, undefined, options?.disposeConnection);
          }
          return;
        }
        if (probeResult.ok && probeResult.connection !== undefined) {
          settled = true;
          clearAllTimers();
          cleanupOuterSignal();
          const cancelledCount = abortLosers(existingController);
          resolve({
            source: 'existing',
            connection: probeResult.connection,
            replacementRaceStarted,
            cancelledCount,
          });
          return;
        }
        errors.push('existing-probe: socket unresponsive');
        if (!replacementRaceStarted && orderedDialers.length > 0) {
          startReplacementRace();
        } else {
          failIfExhausted();
        }
      },
      (err) => {
        const wasAlreadyFinished = existingFinished;
        existingFinished = true;
        if (cancelProbeTimeout) {
          const fn = cancelProbeTimeout;
          cancelProbeTimeout = null;
          fn();
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (!settled && !wasAlreadyFinished && !existingController.signal.aborted) {
          errors.push(`existing-probe: ${msg}`);
        }
        if (!settled && !wasAlreadyFinished && !replacementRaceStarted && orderedDialers.length > 0) {
          startReplacementRace();
        } else {
          failIfExhausted();
        }
      },
    );
  });
}

/**
 * Multi-environment 6-tier route table with flaky cooldown (5m) and dead backoff (30m).
 */
export class MultiRouteSelector {
  private readonly environments = new Map<string, Map<string, InternalRouteEntry>>();
  private readonly flakyCooldownMs: number;
  private readonly deadBackoffMs: number;
  private readonly deadFailureThreshold: number;
  private readonly nowFn: () => number;
  private orderCounter = 0;

  constructor(
    initialRoutes?: readonly ClientRoute[],
    options?: MultiRouteSelectorOptions,
  ) {
    this.flakyCooldownMs = Math.max(1, options?.flakyCooldownMs ?? DEFAULT_FLAKY_COOLDOWN_MS);
    this.deadBackoffMs = Math.max(this.flakyCooldownMs, options?.deadBackoffMs ?? DEFAULT_DEAD_BACKOFF_MS);
    this.deadFailureThreshold = Math.max(1, options?.deadFailureThreshold ?? DEFAULT_DEAD_FAILURE_THRESHOLD);
    this.nowFn = options?.nowFn ?? (() => Date.now());
    if (initialRoutes && initialRoutes.length > 0) {
      this.setRoutes(initialRoutes, DEFAULT_ROUTE_ENVIRONMENT);
    }
  }

  private getEnvMap(environmentId = DEFAULT_ROUTE_ENVIRONMENT, create = false): Map<string, InternalRouteEntry> | undefined {
    let map = this.environments.get(environmentId);
    if (!map && create) {
      map = new Map<string, InternalRouteEntry>();
      this.environments.set(environmentId, map);
    }
    return map;
  }

  private findEntry(routeIdOrUrl: string, environmentId = DEFAULT_ROUTE_ENVIRONMENT): InternalRouteEntry | undefined {
    const env = this.getEnvMap(environmentId, false);
    if (!env) return undefined;
    const direct = env.get(routeIdOrUrl);
    if (direct) return direct;
    const normQuery = normalizeRouteUrlForDedupe(routeIdOrUrl);
    for (const entry of env.values()) {
      if (
        entry.route.url === routeIdOrUrl
        || (normQuery.length > 0 && normalizeRouteUrlForDedupe(entry.route.url) === normQuery)
        || entry.route.id === routeIdOrUrl
      ) {
        return entry;
      }
    }
    return undefined;
  }

  setRoutes(routes: readonly ClientRoute[], environmentId = DEFAULT_ROUTE_ENVIRONMENT): void {
    const prev = this.getEnvMap(environmentId, false);
    const next = new Map<string, InternalRouteEntry>();
    for (const route of dedupeClientRoutes(routes)) {
      const key = getRouteKey(route);
      const existing = prev?.get(key);
      next.set(key, {
        key,
        route,
        order: existing?.order ?? (this.orderCounter++),
        status: existing?.status ?? 'healthy',
        consecutiveFailures: existing?.consecutiveFailures ?? 0,
        cooldownUntil: existing?.cooldownUntil ?? 0,
        ...(existing?.lastHealthyAt !== undefined ? { lastHealthyAt: existing.lastHealthyAt } : {}),
        ...(existing?.lastFailedAt !== undefined ? { lastFailedAt: existing.lastFailedAt } : {}),
        ...(existing?.lastError !== undefined ? { lastError: existing.lastError } : {}),
      });
    }
    if (next.size === 0) {
      this.environments.delete(environmentId);
      return;
    }
    this.environments.set(environmentId, next);
  }

  addRoute(route: ClientRoute, environmentId = DEFAULT_ROUTE_ENVIRONMENT): void {
    const env = this.getEnvMap(environmentId, true)!;
    const key = getRouteKey(route);
    const existing = env.get(key);
    env.set(key, {
      key,
      route,
      order: existing?.order ?? (this.orderCounter++),
      status: existing?.status ?? 'healthy',
      consecutiveFailures: existing?.consecutiveFailures ?? 0,
      cooldownUntil: existing?.cooldownUntil ?? 0,
      ...(existing?.lastHealthyAt !== undefined ? { lastHealthyAt: existing.lastHealthyAt } : {}),
      ...(existing?.lastFailedAt !== undefined ? { lastFailedAt: existing.lastFailedAt } : {}),
      ...(existing?.lastError !== undefined ? { lastError: existing.lastError } : {}),
    });
  }

  removeRoute(routeIdOrUrl: string, environmentId = DEFAULT_ROUTE_ENVIRONMENT): boolean {
    const env = this.getEnvMap(environmentId, false);
    if (!env) return false;
    const entry = this.findEntry(routeIdOrUrl, environmentId);
    if (!entry) return false;
    const deleted = env.delete(entry.key);
    if (deleted && env.size === 0) {
      this.environments.delete(environmentId);
    }
    return deleted;
  }

  removeEnvironment(environmentId: string): boolean {
    return this.environments.delete(environmentId);
  }

  getRoutes(environmentId = DEFAULT_ROUTE_ENVIRONMENT): readonly ClientRoute[] {
    const env = this.getEnvMap(environmentId, false);
    if (!env) return [];
    return [...env.values()].map((e) => e.route);
  }

  listEnvironments(): readonly string[] {
    return [...this.environments.keys()];
  }

  markHealthy(routeIdOrUrl: string, environmentId = DEFAULT_ROUTE_ENVIRONMENT): RouteHealthRecord | null {
    const entry = this.findEntry(routeIdOrUrl, environmentId);
    if (!entry) return null;
    const now = this.nowFn();
    entry.status = 'healthy';
    entry.consecutiveFailures = 0;
    entry.cooldownUntil = 0;
    entry.lastHealthyAt = now;
    entry.lastError = undefined;
    return this.toHealthRecord(entry, now);
  }

  markFailed(routeIdOrUrl: string, options?: MarkRouteFailedOptions): RouteHealthRecord | null {
    const envId = options?.environmentId ?? DEFAULT_ROUTE_ENVIRONMENT;
    const entry = this.findEntry(routeIdOrUrl, envId);
    if (!entry) return null;
    const now = this.nowFn();
    entry.consecutiveFailures += 1;
    entry.lastFailedAt = now;
    if (options?.reason !== undefined) {
      entry.lastError = options.reason;
    }
    const isDead = options?.dead === true || entry.consecutiveFailures >= this.deadFailureThreshold;
    if (isDead) {
      entry.status = 'dead';
      entry.cooldownUntil = now + this.deadBackoffMs;
    } else {
      entry.status = 'flaky';
      entry.cooldownUntil = now + this.flakyCooldownMs;
    }
    return this.toHealthRecord(entry, now);
  }

  getRouteHealth(routeIdOrUrl: string, environmentId = DEFAULT_ROUTE_ENVIRONMENT): RouteHealthRecord | null {
    const entry = this.findEntry(routeIdOrUrl, environmentId);
    if (!entry) return null;
    return this.toHealthRecord(entry, this.nowFn());
  }

  listOrderedCandidates(options?: ListCandidatesOptions): readonly ClientRoute[] {
    const envId = options?.environmentId ?? DEFAULT_ROUTE_ENVIRONMENT;
    const includeInCooldown = options?.includeInCooldown ?? false;
    const env = this.getEnvMap(envId, false);
    if (!env || env.size === 0) return [];
    const now = this.nowFn();

    const entries = [...env.values()].filter((entry) => {
      if (includeInCooldown) return true;
      return entry.status === 'healthy' || now >= entry.cooldownUntil;
    });

    const bucketOf = (entry: InternalRouteEntry): number => {
      const inCooldown = entry.status !== 'healthy' && now < entry.cooldownUntil;
      if (entry.status === 'healthy') return 0;
      if (!inCooldown && entry.status === 'flaky') return 1;
      if (!inCooldown && entry.status === 'dead') return 2;
      if (entry.status === 'flaky') return 3;
      return 4;
    };

    entries.sort((a, b) => {
      const bucketDiff = bucketOf(a) - bucketOf(b);
      if (bucketDiff !== 0) return bucketDiff;
      const tierDiff = ROUTE_KIND_RANK[a.route.kind] - ROUTE_KIND_RANK[b.route.kind];
      if (tierDiff !== 0) return tierDiff;
      const primaryDiff = (b.route.primary ? 1 : 0) - (a.route.primary ? 1 : 0);
      if (primaryDiff !== 0) return primaryDiff;
      if (a.cooldownUntil !== b.cooldownUntil) return a.cooldownUntil - b.cooldownUntil;
      return a.order - b.order;
    });

    return entries.map((e) => e.route);
  }

  selectBestRoute(options?: SelectBestRouteOptions | string): ClientRoute | null {
    const resolvedOpts: SelectBestRouteOptions = typeof options === 'string'
      ? { environmentId: options }
      : (options ?? {});
    const eligible = this.listOrderedCandidates({
      environmentId: resolvedOpts.environmentId,
      includeInCooldown: false,
    });
    if (eligible.length > 0) return eligible[0]!;
    if (resolvedOpts.allowCooldownFallback) {
      const all = this.listOrderedCandidates({
        environmentId: resolvedOpts.environmentId,
        includeInCooldown: true,
      });
      return all[0] ?? null;
    }
    return null;
  }

  raceResumeConnection<T>(
    existingProbe: (signal: AbortSignal) => Promise<ResumeProbeResult<T>>,
    candidateDialers: readonly CandidateDialer<T>[],
    options?: RaceResumeOptions<T> & {
      readonly environmentId?: string | undefined;
      readonly allowCooldownFallback?: boolean | undefined;
    },
  ): Promise<RaceResumeResult<T>> {
    const envId = options?.environmentId ?? DEFAULT_ROUTE_ENVIRONMENT;
    const orderedHealthy = this.listOrderedCandidates({ environmentId: envId, includeInCooldown: false });
    const rankIndex = new Map<string, number>();
    orderedHealthy.forEach((route, idx) => rankIndex.set(getRouteKey(route), idx));

    const sortByRank = (dialers: readonly CandidateDialer<T>[], ranks: ReadonlyMap<string, number>): CandidateDialer<T>[] =>
      [...dialers].sort((a, b) => {
        const ai = ranks.get(getRouteKey(a.route));
        const bi = ranks.get(getRouteKey(b.route));
        if (ai !== undefined && bi !== undefined) return ai - bi;
        if (ai !== undefined) return -1;
        if (bi !== undefined) return 1;
        return ROUTE_KIND_RANK[a.route.kind] - ROUTE_KIND_RANK[b.route.kind];
      });

    let eligibleDialers = sortByRank(
      candidateDialers.filter((d) => {
        const entry = this.findEntry(getRouteKey(d.route), envId);
        if (!entry) return true;
        return entry.status === 'healthy' || this.nowFn() >= entry.cooldownUntil;
      }),
      rankIndex,
    );

    if (eligibleDialers.length === 0 && candidateDialers.length > 0 && options?.allowCooldownFallback !== false) {
      const allOrdered = this.listOrderedCandidates({ environmentId: envId, includeInCooldown: true });
      const fallbackRankIndex = new Map<string, number>();
      allOrdered.forEach((route, idx) => fallbackRankIndex.set(getRouteKey(route), idx));
      eligibleDialers = sortByRank(candidateDialers, fallbackRankIndex);
    }

    return raceResumeConnection(existingProbe, eligibleDialers, {
      ...options,
      onCandidateSuccess: (route) => {
        this.markHealthy(getRouteKey(route), envId);
        options?.onCandidateSuccess?.(route);
      },
      onCandidateFailure: (route, error) => {
        this.markFailed(getRouteKey(route), { reason: error.message, environmentId: envId });
        options?.onCandidateFailure?.(route, error);
      },
    });
  }

  private toHealthRecord(entry: InternalRouteEntry, now: number): RouteHealthRecord {
    const inCooldown = entry.status !== 'healthy' && now < entry.cooldownUntil;
    return {
      routeKey: entry.key,
      status: entry.status,
      consecutiveFailures: entry.consecutiveFailures,
      cooldownUntil: entry.cooldownUntil,
      inCooldown,
      ...(entry.lastHealthyAt !== undefined ? { lastHealthyAt: entry.lastHealthyAt } : {}),
      ...(entry.lastFailedAt !== undefined ? { lastFailedAt: entry.lastFailedAt } : {}),
      ...(entry.lastError !== undefined ? { lastError: entry.lastError } : {}),
    };
  }
}

export function deriveHttpBaseUrl(wsUrl: string, override?: string): string {
  const hasOverride = Boolean(override?.trim());
  const raw = hasOverride ? override!.trim() : wsUrl.trim();
  if (!raw) return '';
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return '';
  }
  if (u.username || u.password) {
    return '';
  }
  if (u.protocol === 'ws:' || u.protocol === 'wss:') {
    u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
    u.pathname = u.pathname.replace(/\/ws\/?$/, '') || '';
  } else if (u.protocol === 'http:' || u.protocol === 'https:') {
    if (!hasOverride) {
      u.pathname = u.pathname.replace(/\/ws\/?$/, '') || '';
    }
  } else {
    return '';
  }
  u.search = '';
  u.hash = '';
  return u.toString().replace(/\/+$/, '');
}

/**
 * Canonical endpoint URL normalization shared by credential-pinning guards in `pool.ts` and `index.ts`.
 * Fails closed (`''`) on unparseable URLs, protocol-relative URLs, embedded credentials, or non-HTTP(S)/WS(S) schemes.
 */
export function normalizeEndpointUrlForMatch(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return '';
  }
  if (u.username || u.password) {
    return '';
  }
  const proto = u.protocol.toLowerCase();
  if (proto !== 'http:' && proto !== 'https:' && proto !== 'ws:' && proto !== 'wss:') {
    return '';
  }
  return `${proto}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
}

/**
 * Canonical credential-binding identity key for a `ClientRoute`.
 * Returns `null` (fail closed) whenever endpoint URL, HTTP base URL, or relay daemon identity is invalid/missing.
 */
export function getRouteEndpointIdentityKey(
  route: ClientRoute,
  fallbackRelay?: {
    readonly rendezvousId?: string | undefined;
    readonly daemonStaticPub?: Uint8Array | string | undefined;
  } | undefined,
): string | null {
  const normUrl = normalizeEndpointUrlForMatch(route.url);
  if (!normUrl) return null;
  if (route.kind === 'relay') {
    const rendezvousId = (route.relay?.rendezvousId ?? fallbackRelay?.rendezvousId ?? '').trim();
    const staticPub = normalizeRelayStaticPubForKey(route.relay?.daemonStaticPub ?? fallbackRelay?.daemonStaticPub);
    if (!rendezvousId || !staticPub) {
      // Fail closed: never treat two relay routes as the same daemon based on relay server URL alone.
      return null;
    }
    return `relay:${normUrl}\0${rendezvousId}\0${staticPub}`;
  }
  const effectiveHttp = normalizeEndpointUrlForMatch(deriveHttpBaseUrl(route.url, route.httpBaseUrl));
  if (!effectiveHttp) return null;
  return `direct:${normUrl}\0${effectiveHttp}`;
}

export function computeRouteEndpointIdentityKeys(
  routes: readonly ClientRoute[],
  fallbackRelay?: {
    readonly rendezvousId?: string | undefined;
    readonly daemonStaticPub?: Uint8Array | string | undefined;
  } | undefined,
): readonly string[] {
  const keys: string[] = [];
  for (const r of routes) {
    const key = getRouteEndpointIdentityKey(r, fallbackRelay);
    if (key !== null) keys.push(key);
  }
  return keys;
}
