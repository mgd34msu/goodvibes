import { isPublicSuffix } from '@goodvibes/sandbox';
import type { AuthPrincipal } from './auth-principals.ts';

export const WS_REVALIDATION_CACHE_TTL_MS = 500;

export const SUPPLEMENTAL_DISALLOWED_WILDCARD_SUFFIXES: ReadonlySet<string> = new Set([
  'amazonaws.com',
  'railway.app',
  'ts.net',
  'ngrok.io',
  'ngrok-free.app',
  'ngrok.app',
  'trycloudflare.com',
  'nip.io',
  'sslip.io',
  'xip.io',
  'koyeb.app',
  'glitch.me',
  'replit.dev',
  'replit.app',
  'azurestaticapps.net',
  'duckdns.org',
]);

export function isValidWildcardOriginPattern(entry: string): boolean {
  const clean = entry.trim().toLowerCase().replace(/\/+$/, '');
  if (!clean.includes('*')) return true; // not a wildcard
  // Wildcards MUST use https://*.<domain> (never http://*.foo or bare multi-wildcard)
  const suffix = clean.startsWith('https://*.')
    ? clean.slice('https://*.'.length)
    : clean.startsWith('*.')
      ? clean.slice(2)
      : '';
  if (!suffix || suffix.includes('*') || suffix.includes(':') || suffix.includes('/')) return false;
  if (isPublicSuffix(suffix) || SUPPLEMENTAL_DISALLOWED_WILDCARD_SUFFIXES.has(suffix)) return false;
  const labels = suffix.split('.');
  // Require at least 2 non-empty domain labels after `*.` (e.g. `*.example.com`, `*.tailnet.ts.net`), blocking `*.com`, trailing/double dots, & public suffixes
  return labels.length >= 2 && labels.every((l) => /^[a-z0-9-]+$/.test(l));
}

export type WsRevalidationOutcome =
  | { readonly ok: true; readonly principal: AuthPrincipal; readonly cached: boolean }
  | { readonly ok: false; readonly code: number; readonly reason: string };

export interface WsRevalidationCacheDeps {
  readonly clockNow: () => number;
  readonly perfNow?: (() => number) | undefined;
  readonly ttlMs?: number | undefined;
  readonly getAuthGeneration: () => number;
  readonly validateLive: () =>
    | { readonly ok: true; readonly principal: AuthPrincipal; readonly cookieExpiresAt?: number | undefined }
    | { readonly ok: false; readonly code: number; readonly reason: string };
}

export interface WsRevalidationCache {
  revalidate(): WsRevalidationOutcome;
  recordValidated(principal: AuthPrincipal, cookieExpiresAt?: number | undefined): void;
  invalidate(): void;
  getStats(): { readonly hits: number; readonly misses: number };
}

/**
 * Per-connection WebSocket revalidation cache with a bounded short TTL (default 500ms)
 * AND instant event-driven invalidation via the monotonic `authGeneration` epoch counter.
 *
 * - Streaming token bursts reuse the last verified `AuthPrincipal` in O(1) without repeating
 *   synchronous SQLite/crypto lookups on every frame.
 * - Any revocation (`logout`, `revokeBrowserSessions`, `revokeDevice`, `revokeRelayCode`),
 *   setting change (`permissions.mode`, `autonomy.level`, `cloudflare.*`), or module teardown
 *   increments `authGeneration` synchronously so the cache misses IMMEDIATELY (in addition to
 *   active socket closer callbacks tearing down the connection).
 * - Expiry timestamps (`cookieExpiresAt`, `principal.credentialExpiresAt`) cap the cache
 *   window so clock-driven expiry is never delayed by the TTL.
 */
export function createWsRevalidationCache(deps: WsRevalidationCacheDeps): WsRevalidationCache {
  const ttlMs = deps.ttlMs ?? WS_REVALIDATION_CACHE_TTL_MS;
  const perfNow = deps.perfNow ?? (() => performance.now());

  let cachedPrincipal: AuthPrincipal | null = null;
  let cachedGeneration = -1;
  let cachedClockAtMs = 0;
  let cachedClockExpiresAtMs = -Infinity;
  let cachedPerfAtMs = -Infinity;
  let hits = 0;
  let misses = 0;

  const invalidate = (): void => {
    cachedPrincipal = null;
    cachedGeneration = -1;
    cachedClockExpiresAtMs = -Infinity;
    cachedPerfAtMs = -Infinity;
  };

  const recordValidated = (principal: AuthPrincipal, cookieExpiresAt?: number | undefined): void => {
    const nowMs = deps.clockNow();
    const perfMs = perfNow();
    const hardExpiry = Math.min(
      nowMs + ttlMs,
      cookieExpiresAt ?? Infinity,
      principal.credentialExpiresAt ?? Infinity,
    );
    cachedPrincipal = principal;
    cachedGeneration = deps.getAuthGeneration();
    cachedClockAtMs = nowMs;
    cachedClockExpiresAtMs = hardExpiry;
    cachedPerfAtMs = perfMs;
  };

  const revalidate = (): WsRevalidationOutcome => {
    const nowMs = deps.clockNow();
    const perfMs = perfNow();
    const currentGen = deps.getAuthGeneration();
    if (
      cachedPrincipal !== null
      && cachedGeneration === currentGen
      && nowMs >= cachedClockAtMs
      && nowMs < cachedClockExpiresAtMs
      && perfMs >= cachedPerfAtMs
      && perfMs - cachedPerfAtMs < ttlMs
    ) {
      hits += 1;
      return { ok: true, principal: cachedPrincipal, cached: true };
    }
    misses += 1;
    const liveResult = deps.validateLive();
    if (!liveResult.ok) {
      invalidate();
      return liveResult;
    }
    recordValidated(liveResult.principal, liveResult.cookieExpiresAt);
    return { ok: true, principal: liveResult.principal, cached: false };
  };

  const getStats = (): { readonly hits: number; readonly misses: number } => ({ hits, misses });

  return {
    revalidate,
    recordValidated,
    invalidate,
    getStats,
  };
}
