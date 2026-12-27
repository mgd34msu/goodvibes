/** The sign-in of a connection, for a request that doesn't go through its client. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { safeGetSessionStorage } from './safe-browser.ts';

export interface ClientWithOptionalAuthToken {
  readonly getAuthToken?: (() => string | undefined) | undefined;
  readonly getActiveRoute?: GoodVibesClient['getActiveRoute'] | undefined;
}

/**
 * Resolve the active bearer token strictly for the target client/host:
 * 1. Explicit caller override (`explicitToken`), if provided;
 * 2. Authoritative live in-memory token on `GoodVibesClient` (`client.getAuthToken()`): when the
 *    client implements `getAuthToken`, its return value (including `undefined` for cookie-auth or
 *    `clearToken: true` peers) is authoritative and NEVER falls back to unscoped `sessionStorage`;
 * 3. For minimal legacy stubs lacking `getAuthToken()`, only consult `sessionStorage['gv_ws_token']`
 *    when `sessionStorage['gv_ws_url']` is present and matches the client's exact non-relay active route.
 */
export function resolveClientAuthToken(
  client: (object & ClientWithOptionalAuthToken) | null | undefined,
  explicitToken?: string | undefined,
): string | undefined {
  if (typeof explicitToken === 'string' && explicitToken.trim().length > 0) {
    return explicitToken.trim();
  }
  if (typeof client?.getAuthToken === 'function') {
    const liveToken = client.getAuthToken();
    return typeof liveToken === 'string' && liveToken.trim().length > 0
      ? liveToken.trim()
      : undefined;
  }
  if (typeof client?.getActiveRoute !== 'function') {
    return undefined;
  }
  const route = client.getActiveRoute();
  if (!route || route.kind === 'relay') {
    return undefined;
  }
  const storedUrl = safeGetSessionStorage('gv_ws_url');
  const storedToken = safeGetSessionStorage('gv_ws_token');
  if (!storedUrl || !storedToken || !storedToken.trim()) {
    return undefined;
  }
  const routeTarget = normalizeHttpUrlCandidate(route.httpBaseUrl ?? route.url ?? '');
  const storedTarget = normalizeHttpUrlCandidate(storedUrl);
  if (!routeTarget || !storedTarget || routeTarget.toLowerCase() !== storedTarget.toLowerCase()) {
    return undefined;
  }
  return storedToken.trim();
}

export function normalizeHttpUrlCandidate(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
    else if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
    parsed.pathname = parsed.pathname.replace(/\/+$/, '').replace(/\/ws$/, '');
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}
