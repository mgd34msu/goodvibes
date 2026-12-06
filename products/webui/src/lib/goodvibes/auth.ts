import {
  getClientLifetime,
  heldBearerSync,
  invalidateClientLifetime,
  readSignedInIdentity,
  tokenStore,
} from '../client-lifetime';
import { clearHeldInputs } from '../held-input';
import { clearChatDrafts } from '../chat-drafts';
import { clearOwnerApprovals } from '../owner-approval';
import { accountStorageOwners, clearAccountStorage } from '../account-storage';
import { getActiveRoute, getRelayClient, routedFetch } from '../relay-connection';
import { getStoredRelayPairingKey, subscribeRelayPairingChange } from '../relay-pairing';
import {
  GOODVIBES_BASE_URL,
  asRecord,
  daemonErrorFields,
  readJson,
  scopedPlatform,
} from './transport';

export const authClient = {
  current: () => scopedPlatform.auth.current(),
  getToken: () => tokenStore.getToken(),
  setToken: (token: string | null) => scopedPlatform.auth.setToken(token),
  clearToken: () => scopedPlatform.auth.clearToken(),
};

export async function getCurrentAuth(): Promise<unknown> {
  // The daemon's control-plane/auth is a STATUS endpoint: it answers 200 even when
  // the presented credential is invalid/expired, carrying the real verdict in the
  // `authenticated` boolean (authMode 'invalid'/'anonymous'). The signed-in gate
  // (App.tsx) and the health signed-in axis (useDaemonHealth) both key off this call
  // THROWING to detect "signed out", a resolved call is taken as signed-in. Reject on
  // `authenticated !== true` with a 401/authentication error (NOT network/status-0, so
  // it is treated as unauthorized, sign-in front door, not as a daemon-unreachable
  // outage). On the direct route this read also moves the sign-in cookie's end with the
  // daemon session's, so a session in use stays signed in.
  const snapshot = await authClient.current();
  const record = asRecord(snapshot);
  // Only an explicit `authenticated: true` is signed in: a reply without the field is a failed read, never a pass.
  if (record.authenticated !== true) {
    throw Object.assign(new Error('Sign-in rejected: the daemon reports this browser is not signed in.'), {
      status: 401,
      category: 'authentication',
      authMode: record.authMode,
    });
  }
  return snapshot;
}

interface LoginResponse {
  authenticated: boolean;
  token: string;
  username: string;
  expiresAt: number;
}

function buildLoginUrl(): string {
  return `${GOODVIBES_BASE_URL.replace(/\/+$/, '')}/login`;
}

function isLoginResponse(value: unknown): value is LoginResponse {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return record.authenticated === true
    && typeof record.token === 'string'
    && typeof record.username === 'string'
    && typeof record.expiresAt === 'number';
}

/**
 * Sign-ins and sign-outs of this page run one at a time, in the order they were asked
 * for, so a reply can never land over a newer one: on the direct route the reply itself
 * sets the cookie, so two sign-ins in flight at once would leave whichever answered last.
 */
let credentialQueue: Promise<unknown> = Promise.resolve();
function inCredentialOrder<T>(work: () => Promise<T>): Promise<T> {
  const run = credentialQueue.then(work, work);
  credentialQueue = run.catch(() => undefined);
  return run;
}

/**
 * Moves at every sign-in asked for and every sign-out. A sign-in whose number moved
 * before its reply (a sign-out, or another sign-in, was asked for meanwhile) is not
 * kept: what it set is ended at once.
 */
let credentialEpoch = 0;

function supersededSignIn(url: string): Error {
  return Object.assign(new Error('This sign-in finished after this browser signed out or signed in another way, so it was not kept. Sign in again if you still want this account.'), {
    status: 409,
    url,
    method: 'POST',
    category: 'superseded',
  });
}

/** The sign-in `POST /api/browser-session` or `POST /login` refused, in the shape every request error has. */
function signInRefusal(response: Response, url: string, body: unknown, label: string): Error {
  return Object.assign(new Error(`${label}: ${response.status} ${response.statusText}`.trim()), {
    status: response.status,
    url,
    method: 'POST',
    body,
    ...daemonErrorFields(response.status, body),
  });
}

/**
 * Direct route: the daemon binds what is presented (a code, a token, or a username and
 * password) to its HttpOnly, SameSite=Strict cookie and answers who is signed in, never
 * the credential. One request per sign-in.
 */
async function bindBrowserSession(credential: { readonly token: string } | { readonly username: string; readonly password: string; readonly newPassword?: string }, epoch: number): Promise<Record<string, unknown>> {
  const url = `${GOODVIBES_BASE_URL.replace(/\/+$/, '')}/api/browser-session`;
  const startLifetime = getClientLifetime();
  const startPairingKey = getStoredRelayPairingKey();
  const startMarker = readSignedInIdentity()?.generation ?? null;
  const response = await globalThis.fetch(url, {
    method: 'POST',
    credentials: 'include',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(credential),
  });
  const body = await readJson(response);
  if (!response.ok) throw signInRefusal(response, url, body, 'token' in credential ? 'Sign-in code refused' : 'Login failed');
  const markerUnchanged = (readSignedInIdentity()?.generation ?? null) === startMarker;
  const lifetimeMovedWithoutCookie = markerUnchanged && getClientLifetime() !== startLifetime;
  if (
    credentialEpoch !== epoch
    || getActiveRoute() !== 'direct'
    || getStoredRelayPairingKey() !== startPairingKey
    || lifetimeMovedWithoutCookie
  ) {
    // A sign-out, another sign-in, route flip, or pairing/lifetime transition happened while this one was answered: end what it set.
    await endDaemonSignIn({ bearer: null, pairingKey: null });
    throw supersededSignIn(url);
  }
  completeSignIn();
  invalidateClientLifetime();
  return asRecord(body);
}

/** The daemon's answer to a first sign-in with the generated first-run password that set no password of the owner's own. */
export const FIRST_SIGN_IN_SETS_PASSWORD = 'FIRST_SIGN_IN_SETS_PASSWORD';

/** Whether a sign-in was refused because it is the first one, which sets the owner's own password. */
export function isFirstSignInPasswordNeeded(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  return asRecord((error as { readonly body?: unknown }).body).code === FIRST_SIGN_IN_SETS_PASSWORD;
}

/**
 * Sign in with a username and password. `newPassword`: the owner's own password, set at the first sign-in with the
 * generated first-run one (the daemon refuses that sign-in with {@link FIRST_SIGN_IN_SETS_PASSWORD} without it).
 */
export function login(username: string, password: string, newPassword?: string): Promise<unknown> {
  // The sign-in this call is: a sign-out, or another sign-in, asked for while it is in flight is newer and wins.
  const epoch = ++credentialEpoch;
  const startRoute = getActiveRoute();
  const chosen = newPassword ? { newPassword } : {};
  return inCredentialOrder(async () => {
    const url = buildLoginUrl();
    if (credentialEpoch !== epoch || getActiveRoute() !== startRoute) throw supersededSignIn(url);
    if (startRoute !== 'relay') {
      const bound = await bindBrowserSession({ username, password, ...chosen }, epoch);
      return { authenticated: true, username: bound.principalId, expiresAt: bound.expiresAt };
    }
    // Relay route: the tunnel builds each request in this page, so the session token is held in memory only.
    const startLifetime = getClientLifetime();
    const startPairingKey = getStoredRelayPairingKey();
    const response = await routedFetch(url, {
      method: 'POST',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, ...chosen }),
    });
    const body = await readJson(response);
    if (!response.ok) throw signInRefusal(response, url, body, 'Login failed');
    if (!isLoginResponse(body)) {
      throw Object.assign(new Error('Login response did not include a session token'), {
        status: response.status, url, method: 'POST', body, category: 'contract',
      });
    }
    if (
      credentialEpoch !== epoch
      || getActiveRoute() !== 'relay'
      || getClientLifetime() !== startLifetime
      || getStoredRelayPairingKey() !== startPairingKey
    ) {
      // Only revoke on the exact same relay daemon; never transmit Daemon A's token to Daemon B or direct origin.
      if (startPairingKey !== null && getStoredRelayPairingKey() === startPairingKey) {
        void endDaemonSignIn({ bearer: body.token, pairingKey: startPairingKey });
      }
      throw supersededSignIn(url);
    }
    await tokenStore.setTokenEntry(body.token, body.expiresAt);
    completeSignIn();
    return { authenticated: body.authenticated, username: body.username, expiresAt: body.expiresAt };
  });
}

/** A pairing link's sign-in started before the app's first request, by the code it presented. */
let primedSignIn: { readonly token: string; readonly result: Promise<unknown> } | null = null;

function normalizeSignInCode(rawToken: string): string {
  return rawToken.replace(/^Bearer\s+/i, '').trim();
}

/**
 * Sign in with a pairing link's code before anything is sent, so the app's first
 * requests carry the new sign-in instead of going out with the old one (or none)
 * and being refused. The hand-off's setExplicitAuthToken reports its outcome.
 */
export async function primeAuthToken(rawToken: string): Promise<void> {
  const token = normalizeSignInCode(rawToken);
  if (!token) return;
  const result = signInWithCode(token);
  primedSignIn = { token, result };
  await result;
}

/**
 * Sign in with a code (`goodvibes pair`, a scanned QR, or a pasted device or operator
 * token). Direct route: bound to the daemon's HttpOnly cookie; a refused code changes
 * nothing, so the sign-in this browser already had stays. Relay route: held in memory
 * for this page and checked with the auth read; a code that is not accepted puts back
 * what was held before.
 */
export function setExplicitAuthToken(rawToken: string): Promise<unknown> {
  const token = normalizeSignInCode(rawToken);
  if (!token) return Promise.reject(new Error('Token is required'));
  const primed = primedSignIn;
  primedSignIn = null;
  if (primed?.token === token) return primed.result;
  return signInWithCode(token);
}

function signInWithCode(token: string): Promise<unknown> {
  const epoch = ++credentialEpoch;
  const startRoute = getActiveRoute();
  return inCredentialOrder(async () => {
    if (getActiveRoute() !== startRoute) {
      throw supersededSignIn(startRoute === 'relay' ? buildLoginUrl() : `${GOODVIBES_BASE_URL}/api/browser-session`);
    }
    if (startRoute !== 'relay') {
      if (credentialEpoch !== epoch) throw supersededSignIn(`${GOODVIBES_BASE_URL}/api/browser-session`);
      return await bindBrowserSession({ token }, epoch);
    }
    const startPairingKey = getStoredRelayPairingKey();
    const previous = await tokenStore.getTokenEntry();
    if (credentialEpoch !== epoch || getActiveRoute() !== 'relay' || getStoredRelayPairingKey() !== startPairingKey) {
      throw supersededSignIn(buildLoginUrl());
    }
    await tokenStore.setToken(token);
    const validationLifetime = getClientLifetime();
    try {
      if (credentialEpoch !== epoch || getActiveRoute() !== 'relay' || getStoredRelayPairingKey() !== startPairingKey) {
        throw supersededSignIn(buildLoginUrl());
      }
      const auth = await getCurrentAuth();
      if (
        credentialEpoch !== epoch
        || getActiveRoute() !== 'relay'
        || getClientLifetime() !== validationLifetime
        || getStoredRelayPairingKey() !== startPairingKey
      ) {
        throw supersededSignIn(buildLoginUrl());
      }
      completeSignIn();
      return auth;
    } catch (error) {
      if (credentialEpoch === epoch && getStoredRelayPairingKey() === startPairingKey && heldBearerSync() === token) {
        await tokenStore.setTokenEntry(previous.token, previous.expiresAt);
      }
      throw error;
    }
  });
}

/** What a sign-out did: always signed out here; `endedOnDaemon` false when the daemon's session could not be ended. */
export interface SignOutOutcome {
  readonly endedOnDaemon: boolean;
  readonly error?: string | undefined;
}

interface UnendedSignIn {
  readonly bearer: string | null;
  readonly pairingKey: string | null;
}

/**
 * What a sign-out could not end, held in memory only (never stored) so the retry can end
 * it: the relay-route bearer bound to its exact relay pairing key, and `{ bearer: null, pairingKey: null }`
 * for the direct-route sign-in (the browser still holds its cookie, which only the daemon can clear).
 * Gone on reload, and relay entries are retired immediately when the relay pairing changes or clears.
 */
let unendedSignIns: readonly UnendedSignIn[] = [];

function pruneStaleRelaySignIns(entries: readonly UnendedSignIn[]): readonly UnendedSignIn[] {
  const currentPairingKey = getStoredRelayPairingKey();
  return entries.filter((entry) => entry.bearer === null || (entry.pairingKey !== null && entry.pairingKey === currentPairingKey));
}

subscribeRelayPairingChange(() => {
  // Supersede any in-flight sign-in for the previous daemon/pairing and drop unended bearers bound to it.
  ++credentialEpoch;
  unendedSignIns = pruneStaleRelaySignIns(unendedSignIns);
});

/** Ends each sign-in in turn; the outcome is ended only when every one was, and names the first failure. */
async function endDaemonSignIns(held: readonly UnendedSignIn[]): Promise<{ readonly outcome: SignOutOutcome; readonly unended: readonly UnendedSignIn[] }> {
  const unended: UnendedSignIn[] = [];
  let error: string | undefined;
  for (const entry of held) {
    const ended = await endDaemonSignIn(entry);
    if (ended.endedOnDaemon) continue;
    unended.push(entry);
    error ??= ended.error;
  }
  return { outcome: unended.length === 0 ? { endedOnDaemon: true } : { endedOnDaemon: false, error }, unended };
}

/**
 * `POST /logout`: ends the daemon session `entry.bearer` names, or (null) the one this browser's
 * HttpOnly cookie holds, and clears that cookie and the identity marker. A credential that
 * is not a sign-in session (a device or operator token) leaves nothing to end.
 *
 * A non-null relay bearer is ONLY transmitted through the relay tunnel pinned to `entry.pairingKey`
 * (never over `globalThis.fetch`, even if `activeRoute` has switched back to `'direct'`). If the
 * stored relay pairing no longer matches `entry.pairingKey`, the bearer is dropped cleanly so
 * Daemon A's token is never sent to Daemon B.
 */
async function endDaemonSignIn(entry: UnendedSignIn): Promise<SignOutOutcome> {
  if (entry.bearer !== null) {
    const currentPairingKey = getStoredRelayPairingKey();
    if (entry.pairingKey === null || currentPairingKey !== entry.pairingKey) {
      return { endedOnDaemon: true };
    }
    const relayClient = getRelayClient();
    if (!relayClient) {
      return { endedOnDaemon: false, error: 'Relay connection is unavailable' };
    }
    try {
      const url = `${GOODVIBES_BASE_URL.replace(/\/+$/, '')}/logout`;
      const response = await relayClient.fetch(url, {
        method: 'POST',
        credentials: 'omit',
        headers: { Authorization: `Bearer ${entry.bearer}` },
      });
      if (response.ok) return { endedOnDaemon: true };
      const body = asRecord(await readJson(response));
      // A pasted operator or device token is not a sign-in session (and an ended one is already gone): nothing is left to end.
      if (response.status === 401 && body.code === 'SESSION_UNKNOWN') return { endedOnDaemon: true };
      const reason = typeof body.error === 'string' ? body.error : response.statusText;
      return { endedOnDaemon: false, error: `the daemon answered ${response.status}${reason ? ` (${reason})` : ''}` };
    } catch (error) {
      return { endedOnDaemon: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      // The bearer went: every reply still in flight for the old sign-in is dropped.
      invalidateClientLifetime();
    }
  }
  try {
    const url = `${GOODVIBES_BASE_URL.replace(/\/+$/, '')}/logout`;
    const response = await globalThis.fetch(url, { method: 'POST', credentials: 'include', cache: 'no-store' });
    if (response.ok) return { endedOnDaemon: true };
    const body = asRecord(await readJson(response));
    // A pasted operator or device token is not a sign-in session (and an ended one is already gone): nothing is left to end.
    if (response.status === 401 && body.code === 'SESSION_UNKNOWN') return { endedOnDaemon: true };
    const reason = typeof body.error === 'string' ? body.error : response.statusText;
    return { endedOnDaemon: false, error: `the daemon answered ${response.status}${reason ? ` (${reason})` : ''}` };
  } catch (error) {
    return { endedOnDaemon: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    // The marker cookie moved: every reply still in flight for the old sign-in is dropped.
    invalidateClientLifetime();
  }
}

/** What is let go at sign-out while the sign-in still works (registered by the module that holds it). */
const signOutReleases = new Set<() => Promise<void>>();

/**
 * Something the daemon holds for this browser under the person signed in, to let go at sign-out before the daemon
 * sign-in ends (push-client.ts: this browser's push subscription). Returns its removal.
 */
export function releaseAtSignOut(release: () => Promise<void>): () => void {
  signOutReleases.add(release);
  return () => { signOutReleases.delete(release); };
}

/**
 * Sign out: a new identity generation first (every reply, login or transcript still in
 * flight for the old sign-in is dropped), the bearer held in memory is forgotten, then the
 * daemon session is ended with `POST /logout`, which also clears the direct-route cookie,
 * so the old credential stops working everywhere.
 */
export async function signOut(): Promise<SignOutOutcome> {
  // What this browser kept for the person signing out (the project chosen, the chats listed, preferences): gone, read
  // while the sign-in marker still names them (account-storage.ts). Nothing of theirs reaches the next sign-in.
  const leaving = accountStorageOwners();
  clearAccountStorage(leaving);
  // What the daemon holds for this browser under the person leaving (its push subscription, push-client.ts) is let go
  // first, while their sign-in still works and its replies are still read; one that cannot be is made harmless by its
  // own release.
  for (const release of [...signOutReleases]) {
    try { await release(); } catch { /* each release makes its own failure harmless */ }
  }
  ++credentialEpoch;
  // Clear pending/left owner-approval notices before invalidating lifetime so Account A's privileged
  // change summaries never survive sign-out while <OwnerApprovalNotices /> is unmounted.
  clearOwnerApprovals();
  // A new identity generation even when nothing was held: a sign-in still in flight is older and is dropped.
  invalidateClientLifetime();
  // What was typed and not yet accepted belongs to this sign-in: it does not outlive it.
  clearHeldInputs();
  clearChatDrafts();
  return inCredentialOrder(async () => {
    const bearer = heldBearerSync();
    const pairingKey = bearer ? getStoredRelayPairingKey() : null;
    await tokenStore.clearToken();
    // The bearer held for the relay route (bound to its exact pairing), and the cookie the marker says this browser holds (both, after a route change).
    const held: UnendedSignIn[] = [
      ...(bearer ? [{ bearer, pairingKey }] : []),
      ...(readSignedInIdentity() !== null || !bearer ? [{ bearer: null, pairingKey: null }] : []),
    ];
    const { outcome, unended } = await endDaemonSignIns(held);
    unendedSignIns = pruneStaleRelaySignIns(unended);
    // What a screen wrote for the person signing out while the sign-out ran (its last state) goes too.
    clearAccountStorage(leaving);
    return outcome;
  });
}

/** Try again to end the daemon session a sign-out could not end. */
export async function retryDaemonSignOut(): Promise<SignOutOutcome> {
  const held = pruneStaleRelaySignIns(unendedSignIns);
  unendedSignIns = held;
  if (held.length === 0) return { endedOnDaemon: true };
  const { outcome, unended } = await inCredentialOrder(() => endDaemonSignIns(held));
  if (unendedSignIns === held) unendedSignIns = pruneStaleRelaySignIns(unended);
  return outcome;
}

/** Give up ending the daemon session (it ends by its own expiry); what was held for the retry is forgotten. */
export function forgetUnendedSignIn(): void {
  unendedSignIns = [];
}

/** Subscribers notified whenever a sign-in succeeds (direct cookie bind or relay token validation). */
const signInCompletedListeners = new Set<() => void>();

export function subscribeSignInCompleted(listener: () => void): () => void {
  signInCompletedListeners.add(listener);
  return () => { signInCompletedListeners.delete(listener); };
}

function completeSignIn(): void {
  forgetUnendedSignIn();
  clearOwnerApprovals();
  for (const listener of [...signInCompletedListeners]) listener();
}
