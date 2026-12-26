import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { safeGetLocalStorage } from './safe-browser.ts';

export const PUSH_DEVICE_ID_KEY = 'gv_push_device_id';
export const PUSH_ENDPOINT_KEY = 'gv_push_last_endpoint';
export const PUSH_OWNER_SCOPE_KEY = 'gv_push_owner_scope';

/** For when this browser got a new address for its notifications, and GoodVibes takes it only with the passkey. */
export const PUSH_NEEDS_PASSKEY = 'This device gets no notifications any more: its address for them has changed, and over this connection a new one needs your passkey. Switch them on again in Places, under Phone Node.';

function normalizePushScopeString(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    if (proto === 'http:' || proto === 'https:' || proto === 'ws:' || proto === 'wss:') {
      const httpProto = proto === 'https:' || proto === 'wss:' ? 'https:' : 'http:';
      const basePath = parsed.pathname.replace(/\/+$/, '').replace(/\/ws$/i, '');
      return `${httpProto}//${parsed.host.toLowerCase()}${basePath}`;
    }
  } catch {
    // Non-URL scope identifier (e.g. relay:<id>)
  }
  return trimmed.toLowerCase();
}

/**
 * Derive a stable storage scope key for a daemon host/origin (or relay route) so push device IDs
 * and last-registered endpoints never collide across cluster peers. Returns `null` when no route
 * metadata is attached to the client (preserving unscoped legacy keys for minimal test stubs).
 */
export function resolvePushHostScope(
  clientOrScope?: Pick<GoodVibesClient, 'getActiveRoute'> | string | null,
): string | null {
  if (typeof clientOrScope === 'string') {
    return normalizePushScopeString(clientOrScope);
  }
  if (!clientOrScope || typeof clientOrScope.getActiveRoute !== 'function') {
    return null;
  }
  const route = clientOrScope.getActiveRoute();
  if (!route) return null;
  if (route.kind === 'relay') {
    const rid = route.relay?.rendezvousId?.trim();
    const relayUrl = (route.url || '').trim().toLowerCase();
    const relayId = rid
      ? `${relayUrl ? `${relayUrl}:` : ''}${rid}`
      : (route.id || route.url || '').trim();
    return relayId ? `relay:${relayId.toLowerCase()}` : null;
  }
  const raw = route.httpBaseUrl || route.url;
  return raw ? normalizePushScopeString(raw) : null;
}

export function getPushOwnerScope(): string | null {
  return safeGetLocalStorage(PUSH_OWNER_SCOPE_KEY)?.trim() || null;
}

export function isPushOwnedByClient(
  clientOrScope?: Pick<GoodVibesClient, 'getActiveRoute'> | string | null,
): boolean {
  const scope = resolvePushHostScope(clientOrScope);
  const ownerScope = getPushOwnerScope();
  if (!scope || !ownerScope) return true;
  return ownerScope === scope;
}
