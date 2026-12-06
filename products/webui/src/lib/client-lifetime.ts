import type { GoodVibesExpiringTokenStore } from '@goodvibes/engine/platform/auth';
import { getActiveRoute, subscribeActiveRoute, type ConnectionRoute } from './active-route';
import { randomUuid } from './uuid';

/**
 * Who this page is signed in as, and the generation every cache, reply and in-flight
 * action belongs to. No credential is ever kept where a script could read it later:
 *
 * - Direct route (the page talks to the daemon's own origin): the daemon binds the
 *   credential to an HttpOnly, SameSite=Strict cookie (`POST /api/browser-session`) that
 *   no page script can read. The page sees only the readable marker beside it,
 *   `goodvibes_identity` = `<generation>.<principal, base64url>`, which changes with
 *   every sign-in and goes with every sign-out, so this tab and every other tab can tell
 *   who is signed in and that the identity changed without seeing the token.
 * - Relay route: the relay tunnel builds each request in the page, so the bearer is
 *   held in memory here, for the life of the page. A reload forgets it and asks to sign
 *   in again. The relay pairing (relay-pairing.ts) is held the same way.
 *
 * Nothing token-shaped is written to localStorage, sessionStorage or IndexedDB.
 */
export const IDENTITY_MARKER_COOKIE = 'goodvibes_identity';

/** Local generation only. Credentials and pairing material never leave this module. */
export interface ClientLifetime { readonly revision: number }
let lifetime: ClientLifetime = Object.freeze({ revision: 0 });
const listeners = new Set<() => void>();

/** The marker cookie's value, '' when signed out on the direct route (or outside a browser). */
function readMarker(): string {
  try {
    const cookies = globalThis.document?.cookie ?? '';
    for (const segment of cookies.split(';')) {
      const [name, ...value] = segment.split('=');
      if (name?.trim() === IDENTITY_MARKER_COOKIE) return value.join('=').trim();
    }
  } catch { /* No readable cookies: no direct-route identity. */ }
  return '';
}

/** The relay-route bearer, in memory only; `id` is a per-sign-in random nonce that names this hold without naming the token. */
let held: { readonly token: string; readonly expiresAt?: number; readonly id: string } | null = null;
/** Moves each time the relay pairing changes (relay-pairing.ts), so a pairing change is an identity change. */
let relayGeneration = randomUuid();
let observedMarker = readMarker();
let observedRoute: ConnectionRoute = getActiveRoute();

export function invalidateClientLifetime(): void {
  lifetime = Object.freeze({ revision: lifetime.revision + 1 });
  observedMarker = readMarker();
  observedRoute = getActiveRoute();
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* An observer cannot prevent other requests from being invalidated. */ }
  }
}

/** Reconciles a sign-in, sign-out, or route transition (marker cookie or active route moved). */
export function getClientLifetime(): ClientLifetime {
  if (readMarker() !== observedMarker || getActiveRoute() !== observedRoute) invalidateClientLifetime();
  return lifetime;
}

export function isClientLifetimeCurrent(snapshot: ClientLifetime): boolean {
  return getClientLifetime() === snapshot;
}

/** True only when both the client lifetime generation AND the active connection route still match. */
export function isRouteAndLifetimeCurrent(snapshot: ClientLifetime, route: ConnectionRoute): boolean {
  return isClientLifetimeCurrent(snapshot) && getActiveRoute() === route;
}

subscribeActiveRoute(() => {
  if (getActiveRoute() !== observedRoute) invalidateClientLifetime();
});

export function subscribeClientLifetime(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** True while this page holds a sign-in for the active route: the relay-route bearer on relay, or the direct-route marker on direct. Never a verdict on it. */
export function hasSignInSync(): boolean {
  return getActiveRoute() === 'relay' ? held !== null : readMarker() !== '';
}

/**
 * The raw relay-route bearer held in memory, regardless of active route; for internal
 * relay-state readers (account-storage, push-client, signOut) and never for direct-route HTTP headers.
 */
export function heldBearerSync(): string | null {
  return held?.token ?? null;
}

/** Who the direct-route marker names, or null; the daemon's auth read stays the authority. */
export function readSignedInIdentity(): { readonly generation: string; readonly principal: string } | null {
  const marker = readMarker();
  const dot = marker.indexOf('.');
  if (dot <= 0) return null;
  try {
    const encoded = marker.slice(dot + 1).replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
    return { generation: marker.slice(0, dot), principal: new TextDecoder().decode(bytes) };
  } catch {
    return { generation: marker.slice(0, dot), principal: '' };
  }
}

/**
 * Names the sign-in this page holds for `route` without containing any credential:
 * on `'relay'`, the memory hold's nonce and the relay pairing's generation; on `'direct'`,
 * the direct-route marker cookie. Scoped by route so drafts, attachments, and held input
 * never cross between direct and relay daemons or accounts.
 */
export function currentIdentityKey(route: ConnectionRoute = getActiveRoute()): string {
  if (route === 'relay') return `relay|${held?.id ?? ''}|${relayGeneration}`;
  return `direct|${readMarker()}`;
}

/**
 * relay-pairing.ts: the pairing changed, which is a change of identity.
 * When `clearBearer` is true, any in-memory relay-route bearer is dropped BEFORE
 * the relay generation rotates and lifetime listeners run, so no listener or remount
 * can observe the old daemon's bearer on a new pairing or the direct route.
 */
export function noteRelayPairingChanged(options?: { readonly clearBearer?: boolean }): void {
  if (options?.clearBearer) held = null;
  relayGeneration = randomUuid();
  invalidateClientLifetime();
}

/**
 * Synchronously drop any in-memory relay-route bearer (never touching the direct-route
 * HttpOnly cookie), invalidating client lifetime when a bearer was held.
 */
export function clearHeldBearerSync(): void {
  if (held === null) return;
  held = null;
  invalidateClientLifetime();
}

function hold(token: string | null | undefined, expiresAt?: number): void {
  const normalized = token?.trim() || null;
  if (normalized === held?.token && (normalized === null || expiresAt === held?.expiresAt)) return;
  const changed = normalized !== (held?.token ?? null);
  // The same token with a new end is the same sign-in: it keeps its nonce and generation.
  const id = changed || held === null ? randomUuid() : held.id;
  held = normalized === null ? null : { token: normalized, ...(expiresAt === undefined ? {} : { expiresAt }), id };
  if (changed) invalidateClientLifetime();
}

/**
 * The platform client's token store: the relay-route bearer in memory while the active
 * route is `'relay'`, or none on `'direct'` so a relay bearer is never sent over an
 * un-tunnelled direct request (direct requests carry the HttpOnly cookie instead).
 */
export const tokenStore: GoodVibesExpiringTokenStore = {
  async getToken() { return getActiveRoute() === 'relay' ? (held?.token ?? null) : null; },
  async setToken(token) { hold(token); },
  async clearToken() { hold(null); },
  async getTokenEntry() {
    if (getActiveRoute() !== 'relay' || held === null) return { token: null };
    return held.expiresAt === undefined ? { token: held.token } : { token: held.token, expiresAt: held.expiresAt };
  },
  async setTokenEntry(token, expiresAt) { hold(token, expiresAt); },
};

// Another tab signing in or out moves the marker cookie: notice it when the browser says
// a cookie changed, and when this tab comes back into view.
if (typeof window !== 'undefined') {
  const reconcile = () => { getClientLifetime(); };
  const cookieStore = (globalThis as unknown as { readonly cookieStore?: EventTarget }).cookieStore;
  try { cookieStore?.addEventListener('change', reconcile); } catch { /* Not offered: the focus checks below still run. */ }
  window.addEventListener('focus', reconcile);
  window.addEventListener('pageshow', reconcile);
  document.addEventListener('visibilitychange', reconcile);
}
