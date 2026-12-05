import type { LLMProvider, ChatRequest, ChatResponse, ProviderModelSource } from './interface.js';
import { trackDeliveredOutput } from './stream-delivery.js';
import type { Outcome } from '@goodvibes/judgment';
import { ProviderError, isBillingOrCreditError, isRateLimitOrQuotaError, peekRecordedErrorFailure, readRetryWait } from '../types/errors.js';
import { recordDecisionTruth } from '../runtime/judge.js';
import { logger } from '../utils/logger.js';
import type { BenchmarkEntry } from './model-benchmarks.js';
import { compositeScore } from './model-benchmarks.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import { emitModelFallback } from '../runtime/emitters/index.js';
import { admitsCandidate } from './route-constraint.js';
import { summarizeError } from '../utils/error-display.js';

// --- Types ---

export interface SyntheticBackend {
  /** Provider name as registered in the provider registry. */
  providerName: string;
  /** Model ID as understood by the provider. */
  modelId: string;
  /**
   * Compound registry key for this backend: `${providerName}:${modelId}`.
   * Used for unambiguous routing and provider lookup.
   */
  registryKey?: string | undefined;
  /** Context window in tokens (used for backend sort order). */
  contextWindow?: number | undefined;
  /** Maximum output tokens (used as tiebreaker in sort order). */
  maxOutputTokens?: number | undefined;
  /**
   * Environment variable names that gate this backend.
   * Empty array or undefined means no key required (always available).
   */
  envVars?: string[] | undefined;
  /** How this backend bills; the synthetic model admits only backends of its own tier. */
  tier?: SyntheticTier | undefined;
}

/** Whether a backend can be called now: its provider is registered and configured. */
type BackendUsable = (backend: SyntheticBackend) => boolean;

/** True when the call ended because the caller cancelled it. */
function isAbort(err: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted) return true;
  return err instanceof Error && err.name === 'AbortError';
}

export type SyntheticTier = 'free' | 'paid' | 'subscription';

/**
 * Maps normalised synthetic model IDs to their ordered backend list.
 * Type annotation used by registry.ts for backend resolution.
 */
export type SyntheticModelMap = Record<string, SyntheticBackend[]>;

/**
 * A canonical model offered by the SyntheticProvider.
 * Groups backends by tier so failover never crosses tier boundaries.
 */
export interface CanonicalModel {
  /** Canonical model ID exposed to callers (e.g. 'kimi-k2.5'). */
  id: string;
  /** Pricing tier, determines which backend pool is used for failover. */
  tier: SyntheticTier;
  /** Ordered list of backends to try within this tier. */
  backends: SyntheticBackend[];
  /** Total number of provider backends offering this model. */
  backendCount: number;
  /** Number of backends for which the user has configured API keys. */
  keyedBackendCount: number;
}

type SyntheticCatalogAccessor = () => readonly CanonicalModel[];
type BenchmarkLookup = (modelId: string) => BenchmarkEntry | undefined;

/**
 * Returns backend count metadata for a synthetic model ID.
 * Used by the model picker to display provider availability.
 *
 * @returns Object with backendCount, keyedBackendCount, and tier, or null if not found.
 */
export function getSyntheticModelInfo(
  modelId: string,
  getCatalogModels: SyntheticCatalogAccessor,
): { backendCount: number; keyedBackendCount: number; tier: SyntheticTier } | null {
  const catalog = [...getCatalogModels()];
  const model = catalog.find(m => m.id === modelId);
  if (!model) return null;
  return {
    backendCount: model.backendCount,
    keyedBackendCount: model.keyedBackendCount,
    tier: model.tier,
  };
}

// --- Backend selection ---

/**
 * Build a filtered and sorted backend list for a given synthetic model ID.
 *
 * Filtering rules:
 * - Only backends matching the canonical model's tier (tier-isolated failover)
 * - Only backends where the user has a configured API key (key-aware)
 *
 * Sort order: contextWindow descending → maxOutputTokens descending.
 *
 * Returns null if the model is not found in the catalog.
 * Returns an empty array if the model exists but no backends have keys.
 */
function buildBackendList(
  syntheticId: string,
  getCatalogModels: SyntheticCatalogAccessor,
  isUsable: BackendUsable,
): { backends: SyntheticBackend[]; canonical: CanonicalModel } | null {
  const catalog = [...getCatalogModels()];
  const canonical = catalog.find(m => m.id === syntheticId);
  if (!canonical) return null;

  // Only backends of the model's own tier (a free model never fails over to a
  // paid backend), whose provider is configured (a key in the environment or
  // the credential store). A backend that does not state its tier is not admitted.
  const keyed = canonical.backends.filter((backend) => backend.tier !== undefined
    && admitsCandidate({ tier: canonical.tier }, { registryKey: backend.registryKey ?? `${backend.providerName}:${backend.modelId}`, tier: backend.tier, local: false })
    && isUsable(backend));

  // Sort: context desc → maxOutput desc
  const sorted = keyed.slice().sort((a, b) => {
    const ctxDiff = (b.contextWindow ?? 0) - (a.contextWindow ?? 0);
    if (ctxDiff !== 0) return ctxDiff;
    return (b.maxOutputTokens ?? 0) - (a.maxOutputTokens ?? 0);
  });

  return { backends: sorted, canonical };
}

function bestCompositeScoreForModelWithLookup(
  model: CanonicalModel,
  getBenchmarks: BenchmarkLookup,
): number {
  let best = -1;
  for (const b of model.backends) {
    const entry = getBenchmarks(b.modelId);
    if (entry) {
      const score = compositeScore(entry.benchmarks);
      if (score !== null && score > best) best = score;
    }
  }
  return best;
}

/**
 * Resolve 'best-free' to the canonical ID of the highest composite-scored
 * free model for which the user has at least one backend key configured.
 *
 * Returns null if no free models have keys or benchmark data.
 */
function resolveBestFree(
  getCatalogModels: SyntheticCatalogAccessor,
  getBenchmarks: BenchmarkLookup,
  isUsable: BackendUsable,
): string | null {
  const catalog = [...getCatalogModels()];
  const freeModels = catalog.filter(m => m.tier === 'free');

  let bestId: string | null = null;
  let bestScore = -Infinity;

  for (const model of freeModels) {
    const hasAnyKey = model.backends.some(isUsable);
    if (!hasAnyKey) continue;

    const effectiveScore = bestCompositeScoreForModelWithLookup(model, getBenchmarks);

    if (effectiveScore > bestScore) {
      bestScore = effectiveScore;
      bestId = model.id;
    }
  }

  return bestId;
}

/**
 * Resolve the next-best free model by benchmark score, excluding models in `excludeIds`.
 * Returns the canonical model ID or null if no alternatives exist.
 */
function resolveNextBestFree(
  excludeIds: Set<string>,
  getCatalogModels: SyntheticCatalogAccessor,
  getBenchmarks: BenchmarkLookup,
  isUsable: BackendUsable,
): string | null {
  const catalog = [...getCatalogModels()];
  const freeModels = catalog.filter(m => m.tier === 'free' && !excludeIds.has(m.id));

  let bestId: string | null = null;
  let bestScore = -Infinity;

  for (const model of freeModels) {
    const hasAnyKey = model.backends.some(isUsable);
    if (!hasAnyKey) continue;

    const effectiveScore = bestCompositeScoreForModelWithLookup(model, getBenchmarks);

    if (effectiveScore > bestScore) {
      bestScore = effectiveScore;
      bestId = model.id;
    }
  }

  return bestId;
}

// --- Default cooldown ---
const DEFAULT_COOLDOWN_MS = 60_000;
/** A provider-stated wait never benches a backend longer than this. */
const MAX_COOLDOWN_MS = 3_600_000;

/** The cooldown for a stated wait: the default when none, never above the ceiling. */
export function boundedCooldownMs(waitMs: number | undefined): number {
  return Math.min(waitMs && waitMs > 0 ? waitMs : DEFAULT_COOLDOWN_MS, MAX_COOLDOWN_MS);
}

/** Short cooldown applied to a backend that returns a transient/server error (5xx, network, timeout). */
const TRANSIENT_COOLDOWN_MS = 5_000;

/**
 * Maximum duration to wait for a cooling-down backend before surfacing a 429
 * error to the caller. A wait of up to 2 minutes is taken and reported through
 * `onRetry` (who is cooling down and for how long); a longer one is escalated.
 */
const MAX_AUTO_WAIT_MS = 120_000;

/** Buffer added to the computed wait time to absorb clock skew and scheduling jitter. */
const COOLDOWN_BUFFER_MS = 100;

// --- SyntheticProvider ---

export class SyntheticProvider implements LLMProvider {
  readonly name = 'synthetic';
  readonly credentialAuthority = 'anonymous' as const;
  /**
   * The `models` getter below is intentionally secondary, this provider's
   * real selectable models are sourced from the shared, independently
   * refreshed model catalog (`getCatalogModels`) plus the `best-free` alias.
   */
  readonly modelSource: ProviderModelSource = { kind: 'catalog-backed' };
  private readonly getCatalogModels: SyntheticCatalogAccessor;
  private readonly getBenchmarks: BenchmarkLookup;
  private readonly runtimeBus: RuntimeEventBus | null;

  /** Returns a live snapshot of canonical model IDs each time it is accessed. */
  get models(): string[] {
    return [
      ...this.getCatalogModels().map(m => m.id),
      'best-free',
    ];
  }

  describeRuntime(): import('./interface.js').ProviderRuntimeMetadata {
    return {
      setup: { description: 'Multi-backend router delegates to independent provider instances with potentially different hosting, credentials and billing. It has no single setup/payment class.' },
      models: { models: this.models },
    };
  }

  // Track cooldowns: syntheticModelId -> array of expiresAt timestamps indexed by resolved backend position
  private cooldowns = new Map<string, number[]>();
  // Track active backend index per resolved model ID
  private activeBackend = new Map<string, number>();
  // Parallel to `cooldowns`: the auth/permission/model-missing error behind a
  // backend's cooldown. Waiting out such a cooldown cannot help, so it is
  // never auto-waited for and its error is reported when every backend fails.
  private clientFailures = new Map<string, Array<ProviderError | undefined>>();
  private readonly resolveProvider: (providerName: string) => LLMProvider;

  constructor(options: {
    resolveProvider: (providerName: string) => LLMProvider;
    getCatalogModels: SyntheticCatalogAccessor;
    getBenchmarks: BenchmarkLookup;
    runtimeBus?: RuntimeEventBus | null | undefined;
  }) {
    this.resolveProvider = options.resolveProvider;
    this.getCatalogModels = options.getCatalogModels;
    this.getBenchmarks = options.getBenchmarks;
    this.runtimeBus = options.runtimeBus ?? null;
  }

  /** A backend is usable when its provider is registered and says it is configured (environment or stored key). */
  private readonly isUsable: BackendUsable = (backend) => {
    let provider: LLMProvider | undefined;
    try {
      provider = this.resolveProvider(backend.providerName);
    } catch {
      return false;
    }
    if (!provider) return false;
    return provider.isConfigured?.() ?? true;
  };

  async chat(params: ChatRequest): Promise<ChatResponse> {
    let syntheticId = params.model;
    const isUsable = this.isUsable;
    // This layer is the one that retries: each backend gets one attempt, and
    // every rotation and cooldown wait is reported through the caller's onRetry.
    let attempt = 0;
    const report = (maxAttempts: number, delayMs: number, message: string, cause?: unknown): void => {
      attempt += 1;
      params.onRetry?.(attempt, Math.max(maxAttempts, attempt), delayMs, new Error(message, cause === undefined ? undefined : { cause }));
    };
    // One backend attempt: its request, and whether answer or reasoning text has
    // reached the caller yet (tool-call previews do not count, as in every
    // provider's retry), which is what decides whether a failure may rotate.
    const backendAttempt = (modelId: string): { readonly request: ChatRequest; readonly canRetry: () => boolean } => {
      const tracked = trackDeliveredOutput(params.onDelta);
      return {
        request: {
          ...params,
          model: modelId,
          maxRetries: 0,
          onRetry: undefined,
          ...(tracked.onDelta ? { onDelta: tracked.onDelta } : {}),
        },
        canRetry: tracked.canRetry,
      };
    };

    // Resolve 'best-free' alias
    if (syntheticId === 'best-free') {
      const resolved = resolveBestFree(this.getCatalogModels, this.getBenchmarks, isUsable);
      if (!resolved) {
        throw new ProviderError(
          'No configured provider offers a free model, so best-free has nothing to run on.',
          {
            statusCode: 400,
            provider: this.name,
            operation: 'chat',
            phase: 'routing',
            guidance: 'Add an API key for a provider that serves free models (for example OpenRouter), or pick another model.',
          },
        );
      }
      logger.debug(`[Synthetic] best-free resolved to: ${resolved}`);
      syntheticId = resolved;
    }

    const result = buildBackendList(syntheticId, this.getCatalogModels, isUsable);

    if (!result) {
      throw new ProviderError(`Unknown synthetic model: ${syntheticId}`, {
        statusCode: 400,
        provider: this.name,
        operation: 'chat',
        phase: 'routing',
      });
    }

    const { backends, canonical } = result;

    if (backends.length === 0) {
      throw new ProviderError(
        `None of the ${canonical.backendCount} providers offering ${canonical.id} is configured.`,
        {
          statusCode: 400,
          provider: this.name,
          operation: 'chat',
          phase: 'routing',
          guidance: `Add an API key for one of: ${[...new Set(canonical.backends.map((backend) => backend.providerName))].join(', ')}.`,
        },
      );
    }

    const now = Date.now();
    if (!this.cooldowns.has(syntheticId)) {
      this.cooldowns.set(syntheticId, new Array(backends.length).fill(0));
    }

    // Resize cooldown array if backend count changed (catalog updated)
    let cooldownArr = this.cooldowns.get(syntheticId)!;
    if (cooldownArr.length !== backends.length) {
      cooldownArr = new Array(backends.length).fill(0);
      this.cooldowns.set(syntheticId, cooldownArr);
      this.clientFailures.delete(syntheticId);
    }
    let failureArr = this.clientFailures.get(syntheticId);
    if (!failureArr || failureArr.length !== backends.length) {
      failureArr = new Array<ProviderError | undefined>(backends.length).fill(undefined);
      this.clientFailures.set(syntheticId, failureArr);
    }

    // Reset to preferred backend if its cooldown expired
    if (cooldownArr[0]! <= now) {
      this.activeBackend.set(syntheticId, 0);
    }

    const startIndex = this.activeBackend.get(syntheticId) ?? 0;
    const errors: Array<{ backend: SyntheticBackend; error: Error }> = [];
    const pendingRotationTruth: Array<{ readonly decisionId: string; readonly aspect: 'billing' | 'rate_limited'; readonly signal: number; readonly outcome: Outcome }> = [];
    let shortestCooldown = Infinity;

    // Try each backend in order, starting from active
    for (let i = 0; i < backends.length; i++) {
      const idx = (startIndex + i) % backends.length;
      const backend = backends[idx]!;

      // Skip if still in cooldown
      const loopNow = Date.now();
      if (cooldownArr[idx]! > loopNow) {
        const clientFailure = failureArr[idx];
        if (clientFailure) {
          errors.push({ backend, error: clientFailure });
        } else {
          const remaining = cooldownArr[idx]! - loopNow;
          if (remaining < shortestCooldown) shortestCooldown = remaining;
        }
        continue;
      }

      // Resolve provider
      let provider: LLMProvider;
      try {
        provider = this.resolveProvider(backend.providerName);
      } catch (err) {
        logger.debug(`[Synthetic] Backend ${backend.providerName} not available: ${err}`);
        continue;
      }

      // Attempt the call. Once a backend has delivered answer or reasoning text
      // the caller holds it, so a later backend would append a second answer to
      // it: from that point the failure is surfaced instead of rotated past.
      const backendCall = backendAttempt(backend.modelId);
      try {
        const response = await provider.chat(backendCall.request);

        // Success, update active backend
        this.activeBackend.set(syntheticId, idx);
        failureArr[idx] = undefined;
        logger.info(`[Synthetic] ${syntheticId} served by ${backend.providerName} (${backend.modelId})`);
        if (pendingRotationTruth.length > 0) {
          for (const obs of pendingRotationTruth) {
            recordDecisionTruth(obs.decisionId, {
              source: 'outcome',
              checks: [{
                fixture: 'live:synthetic-provider-rotate',
                aspect: obs.aspect,
                expected: 'yes',
                got: 'yes',
                correct: true,
                signal: obs.signal,
                outcome: obs.outcome,
                answers: ['yes', 'no'],
              }],
            }, { site: 'providers.synthetic.rotate' });
          }
          pendingRotationTruth.length = 0;
        }
        return response;
      } catch (err) {
        // A cancel is not a backend fault: no cooldown, no rotation.
        if (isAbort(err, params.signal)) throw err;
        if (!backendCall.canRetry()) {
          logger.warn(`[Synthetic] ${backend.providerName} failed mid-stream for ${syntheticId}; not rotating after partial output`, { error: summarizeError(err) });
          throw err;
        }
        // Rotating to the next backend is the right response to BOTH a rate
        // limit and a spent account, a different key may well have credit,
        // so they share this branch. They are still named apart in the log,
        // and billing is tested first so a credit failure that arrives as a
        // 400 (Anthropic's shape) rotates here instead of falling into the
        // "malformed request, stop trying" branch below.
        const outOfCredit = await isBillingOrCreditError(err, 'providers.synthetic.rotate');
        const rateLimited = !outOfCredit && await isRateLimitOrQuotaError(err, 'providers.synthetic.rotate');
        if (outOfCredit || rateLimited) {
          const aspect = outOfCredit ? 'billing' : 'rate_limited';
          const reading = peekRecordedErrorFailure(err, aspect);
          const r = outOfCredit ? reading?.readings?.billing : reading?.readings?.rate_limited;
          if (reading?.decisionId && r) {
            pendingRotationTruth.push({
              decisionId: reading.decisionId,
              aspect,
              signal: Number.isFinite(r.probability) ? Math.max(0, Math.min(1, r.probability)) : 0.5,
              outcome: r.outcome,
            });
          }
          // Record cooldown: the wait the provider gave (its Retry-After, or
          // the wait its message states, read by Jev), else the default.
          const cooldownMs = boundedCooldownMs(await readRetryWait(err, 'providers.synthetic.rotate'));
          cooldownArr[idx]! = Date.now() + cooldownMs;
          failureArr[idx] = undefined;
          this.cooldowns.set(syntheticId, cooldownArr);
          if (cooldownMs < shortestCooldown) shortestCooldown = cooldownMs;

          logger.info(`[Synthetic] ${backend.providerName} ${outOfCredit ? 'out of credit' : 'rate-limited'} for ${syntheticId}, cooldown ${Math.round(cooldownMs / 1000)}s`);
          errors.push({ backend, error: err as Error });
          report(backends.length, 0, `${backend.providerName} is ${outOfCredit ? 'out of credit' : 'rate-limited'} for ${syntheticId}; trying the next provider.`, err);
          continue;
        }
        // 400 Bad Request, the request itself is malformed, no point trying other backends
        const isBadRequest = err instanceof ProviderError
          && err.statusCode === 400;

        if (isBadRequest) {
          if (pendingRotationTruth.length > 0) {
            for (const obs of pendingRotationTruth) {
              recordDecisionTruth(obs.decisionId, {
                source: 'outcome',
                checks: [{
                  fixture: 'live:synthetic-provider-rotate',
                  aspect: obs.aspect,
                  expected: 'no',
                  got: 'yes',
                  correct: false,
                  signal: obs.signal,
                  outcome: obs.outcome,
                  answers: ['yes', 'no'],
                }],
              }, { site: 'providers.synthetic.rotate' });
            }
            pendingRotationTruth.length = 0;
          }
          throw err;
        }

        // Other client errors (401 auth, 403 billing/forbidden, 404 model not found, etc.)
        // are provider-specific, failover to next backend with long cooldown
        const isProviderClientError = err instanceof ProviderError
          && err.statusCode !== undefined
          && err.statusCode > 400
          && err.statusCode < 500;

        if (isProviderClientError) {
          cooldownArr[idx]! = Date.now() + DEFAULT_COOLDOWN_MS;
          failureArr[idx] = err as ProviderError;
          this.cooldowns.set(syntheticId, cooldownArr);
          logger.info(`[Synthetic] ${backend.providerName} returned ${(err as ProviderError).statusCode} for ${syntheticId}, trying next backend`);
          errors.push({ backend, error: err as Error });
          report(backends.length, 0, `${backend.providerName} refused ${syntheticId} (${(err as ProviderError).statusCode}); trying the next provider.`, err);
          continue;
        }

        // Transient/server error, short cooldown, failover to next backend
        cooldownArr[idx]! = Date.now() + TRANSIENT_COOLDOWN_MS;
        failureArr[idx] = undefined;
        this.cooldowns.set(syntheticId, cooldownArr);
        if (TRANSIENT_COOLDOWN_MS < shortestCooldown) shortestCooldown = TRANSIENT_COOLDOWN_MS;
        logger.debug(`[Synthetic] ${backend.providerName} failed for ${syntheticId}: ${summarizeError(err) ?? err}, trying next backend`);
        errors.push({ backend, error: err as Error });
        report(backends.length, 0, `${backend.providerName} failed for ${syntheticId}: ${summarizeError(err)}; trying the next provider.`, err);
        continue;
      }
    }

    // All backends exhausted, auto-wait if the shortest cooldown is within threshold
    if (shortestCooldown !== Infinity && shortestCooldown <= MAX_AUTO_WAIT_MS) {
      // Find the backend index with the shortest remaining cooldown
      const nowForWait = Date.now();
      let waitIdx = 0;
      let minExpiry = Infinity;
      for (let i = 0; i < cooldownArr.length; i++) {
        if (failureArr[i]) continue;
        if (cooldownArr[i]! > nowForWait && cooldownArr[i]! < minExpiry) {
          minExpiry = cooldownArr[i]!;
          waitIdx = i;
        }
      }
      const waitBackend = backends[waitIdx]!;
      const waitMs = minExpiry - nowForWait;

      logger.debug(
        `[Synthetic] All backends cooling down for ${syntheticId}, auto-waiting ${
          Math.round(waitMs / 1000)
        }s for ${waitBackend.providerName}…`,
      );
      report(backends.length + 1, waitMs + COOLDOWN_BUFFER_MS,
        `Every provider for ${syntheticId} is cooling down; waiting ${Math.ceil(waitMs / 1000)} s for ${waitBackend.providerName}'s rate limit.`);

      // Wait with AbortSignal support
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          reject(new ProviderError('Request aborted during cooldown wait', {
            statusCode: 499,
            provider: this.name,
            operation: 'chat',
            phase: 'cooldown',
          }));
        };
        const timer = setTimeout(() => {
          if (params.signal) params.signal.removeEventListener('abort', onAbort);
          resolve();
        }, waitMs + COOLDOWN_BUFFER_MS);
        timer.unref?.();
        if (params.signal) {
          if (params.signal.aborted) {
            clearTimeout(timer);
            reject(new ProviderError('Request aborted during cooldown wait', {
              statusCode: 499,
              provider: this.name,
              operation: 'chat',
              phase: 'cooldown',
            }));
            return;
          }
          params.signal.addEventListener('abort', onAbort, { once: true });
        }
      });

      // Single retry attempt on the backend that just came off cooldown
      const retryCall = backendAttempt(waitBackend.modelId);
      try {
        const waitProvider = this.resolveProvider(waitBackend.providerName);
        const response = await waitProvider.chat(retryCall.request);
        this.activeBackend.set(syntheticId, waitIdx);
        logger.info(
          `[Synthetic] ${syntheticId} served by ${waitBackend.providerName} (${waitBackend.modelId}) after auto-wait`,
        );
        return response;
      } catch (retryErr) {
        if (isAbort(retryErr, params.signal)) throw retryErr;
        // The caller already holds this backend's partial text; a fallback model would append a second answer.
        if (!retryCall.canRetry()) throw retryErr;
        // Retry failed, fall through to throw below
        logger.debug(
          `[Synthetic] Auto-wait retry failed for ${syntheticId} via ${
            waitBackend.providerName
          }: ${retryErr}`,
        );
      }
    }

    // All backends exhausted (or cooldown exceeded threshold, or retry failed)
    const cooldownSec = shortestCooldown === Infinity ? 'n/a (no backend is cooling down for a retryable reason)' : `${Math.round(shortestCooldown / 1000)}s`;

    // Cross-model failover for free tier only
    if (canonical.tier === 'free') {
      const tried = new Set<string>([syntheticId]);
      let fallbackId = resolveNextBestFree(tried, this.getCatalogModels, this.getBenchmarks, isUsable);

      while (fallbackId) {
        tried.add(fallbackId);
        const fallbackResult = buildBackendList(fallbackId, this.getCatalogModels, isUsable);
        if (!fallbackResult || fallbackResult.backends.length === 0) {
          fallbackId = resolveNextBestFree(tried, this.getCatalogModels, this.getBenchmarks, isUsable);
          continue;
        }
        report(attempt + 1, 0, `Every provider for ${syntheticId} is unavailable; trying the free model ${fallbackId}.`);

        for (const backend of fallbackResult.backends) {
          const fallbackCall = backendAttempt(backend.modelId);
          try {
            const provider = this.resolveProvider(backend.providerName);
            const response = await provider.chat(fallbackCall.request);

            this.activeBackend.set(fallbackId, 0);
            logger.info(`[Synthetic] ${syntheticId} exhausted, fell back to ${fallbackId} via ${backend.providerName}`);

            if (this.runtimeBus) {
              try {
                emitModelFallback(this.runtimeBus, {
                  sessionId: 'system',
                  traceId: `synthetic:fallback:${syntheticId}:${fallbackId}`,
                  source: 'synthetic-provider',
                }, {
                  from: syntheticId,
                  to: fallbackId,
                  provider: backend.providerName,
                });
              } catch (e) {
                logger.warn('[Synthetic] runtime bus emit failed', { error: summarizeError(e) });
              }
            }

            return response;
          } catch (err) {
            if (isAbort(err, params.signal) || !fallbackCall.canRetry()) throw err;
            logger.debug(`[Synthetic] Fallback ${fallbackId} via ${backend.providerName} failed: ${summarizeError(err)}`);
            continue;
          }
        }

        // All backends for this fallback exhausted, try next model
        fallbackId = resolveNextBestFree(tried, this.getCatalogModels, this.getBenchmarks, isUsable);
      }

      // All free models exhausted
      throw new ProviderError(
        `All free models exhausted. No alternatives available. Last tried: ${[...tried].join(', ')}`,
        {
          statusCode: 429,
          provider: this.name,
          operation: 'chat',
          phase: 'routing',
        },
      );
    }

    throw new ProviderError(
      `All backends for ${syntheticId} exhausted. Shortest cooldown expires in ${cooldownSec}. ` +
      `Tried: ${errors.map(e => `${e.backend.providerName} (${e.error instanceof ProviderError && e.error.statusCode !== undefined ? `${e.error.statusCode} ` : ''}${e.error.message})`).join(', ')}`,
      {
        statusCode: 429,
        provider: this.name,
        operation: 'chat',
        phase: 'routing',
      },
    );
  }
}
