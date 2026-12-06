/**
 * account-storage.ts, what this browser keeps for the person signed in: nothing of one signed-in person reaches the
 * next one in the same browser (a shared kiosk, a tab where the owner signed out and a member signed in).
 *
 * Every key the web UI writes for a person is kept under that person (the principal the readable sign-in marker names,
 * client-lifetime.ts), read only while that person is signed in, and removed at sign-out (goodvibes.ts `signOut`).
 * A value written before this record, under the bare key, is no one's: it is never read, and goes at the first
 * sign-out. Module state built from these keys (the project in use, a new chat's "No project") is read again when the
 * signed-in person changes (place-project.ts).
 *
 * The sweep of every key the web UI stores:
 *   kept for the person (here):
 *     - `goodvibes.places.project`: the project chosen in the places (place-project.ts);
 *     - `goodvibes.webui.companionSessions`, `goodvibes.webui.activeCompanionSessionId`: the web chats listed and the
 *       one open (companion-chat.ts);
 *     - `goodvibes.webui.preferences`: line numbers, wrapping, reduced motion, the memory chip, the setup steps put off,
 *       and the agreement to dictate with the browser's own speech service (ui-preferences.ts);
 *     - `goodvibes.webui.theme`: the theme (theme.ts);
 *     - `goodvibes.webui.sidebar`: the sidebar collapsed, pinned and its width (ShellContext.tsx);
 *     - `goodvibes.webui.stepup.credential`: the passkey this browser registered, a hint (stepup.ts);
 *     - `goodvibes.webui.compactionReceipts`: bounded per-session compaction restore receipts (useCompactionReceipts.ts).
 *   kept per person already, and cleared at sign-out (sessionStorage and IndexedDB, keyed by daemon and account):
 *     - `goodvibes.held-input:<daemon>:<account>` (held-input.ts), the chat drafts (chat-drafts.ts, its sessionStorage
 *       keys and its `goodvibes-chat-drafts` IndexedDB).
 *   the browser's own, not a person's (kept):
 *     - `goodvibes.webui.update-reloaded`, `goodvibes-preload-reload` (sessionStorage): the page reloaded once for an
 *       update or a failed chunk;
 *     - `goodvibes.webui.push.subscriptionId`, `goodvibes.webui.push.deviceId`, `goodvibes.webui.push.removalPending`,
 *       `goodvibes.webui.push.subscriber`, `goodvibes.webui.push.remakeAtSignIn`: this browser's push subscription
 *       (push-client.ts), which belongs to the person signed in: let go at sign-out (its daemon record removed, its
 *       endpoint dropped) and made again for whoever signs in next;
 *     - `goodvibes.webui.phoneNode`, `goodvibes.webui.phoneNode.executed`: this browser as a paired phone node, held
 *       by its own peer credential (phone-node-client.ts);
 *     - the native intake and execution journals (IndexedDB, native-intake-journal.ts, native-execution-journal.ts):
 *       written by no screen of the web UI.
 */
import { getActiveRoute } from './active-route';
import { currentIdentityKey, heldBearerSync, readSignedInIdentity } from './client-lifetime';

/** Every key the web UI keeps for the person signed in. */
export const ACCOUNT_STORAGE_KEYS = [
  'goodvibes.places.project',
  'goodvibes.webui.companionSessions',
  'goodvibes.webui.activeCompanionSessionId',
  'goodvibes.webui.preferences',
  'goodvibes.webui.theme',
  'goodvibes.webui.sidebar',
  'goodvibes.webui.stepup.credential',
  'goodvibes.webui.compactionReceipts',
] as const;

/** Legacy unscoped compaction-receipt key prefix, swept on sign-out and signed-out boot. */
const LEGACY_COMPACTION_RECEIPT_PREFIX = 'goodvibes:compaction-receipts:v1:';

/** Who is signed in, as a storage suffix: on the relay route the sign-in held in memory; on direct the marker's principal; '@nobody' when nobody is. */
function accountSuffix(): string {
  if (getActiveRoute() === 'relay') {
    return heldBearerSync() !== null ? `@relay:${encodeURIComponent(currentIdentityKey('relay'))}` : '@nobody';
  }
  const principal = readSignedInIdentity()?.principal;
  if (principal) return `@${encodeURIComponent(principal)}`;
  return '@nobody';
}

/** The storage key `base` has for the person signed in now. */
export function accountKey(base: (typeof ACCOUNT_STORAGE_KEYS)[number]): string {
  return `${base}${accountSuffix()}`;
}

function localStore(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.localStorage; } catch { return null; }
}

function sessionStore(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.sessionStorage; } catch { return null; }
}

/**
 * Storage backing account-scoped keys for the active session: relay sessions
 * (`@relay:*`) live in tab-scoped `sessionStorage` so closing the tab clears
 * them automatically and opening another signed-out tab never clobbers an
 * active relay tab; direct-route accounts live in `localStorage`.
 */
export function accountStorage(owner: string = accountSuffix()): Storage | null {
  return owner.startsWith('@relay:') ? sessionStore() : localStore();
}

/** Whose keys are read now (see {@link clearAccountStorage}). */
export function accountStorageOwner(): string {
  return accountSuffix();
}

/**
 * Every account storage owner held by this page across both routes: the active
 * route's owner plus any direct-route signed-in principal, so signing out while
 * on the relay route also erases the direct-route `@<principal>` keys whose
 * session `signOut` ends.
 */
export function accountStorageOwners(): readonly string[] {
  const owners = new Set<string>([accountSuffix()]);
  const principal = readSignedInIdentity()?.principal;
  if (principal) owners.add(`@${encodeURIComponent(principal)}`);
  if (heldBearerSync() !== null) owners.add(`@relay:${encodeURIComponent(currentIdentityKey('relay'))}`);
  return [...owners];
}

function collectStorageKeys(storage: Storage): string[] {
  const keys: string[] = [];
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key !== null) keys.push(key);
    }
  } catch {
    // Storage unavailable for key enumeration.
  }
  return keys;
}

function sweepRelayKeysFrom(storage: Storage | null, includeLegacyCompaction: boolean): void {
  if (!storage) return;
  const relayPrefixes = ACCOUNT_STORAGE_KEYS.map((base) => `${base}@relay:`);
  for (const key of collectStorageKeys(storage)) {
    if (
      relayPrefixes.some((prefix) => key.startsWith(prefix))
      || (includeLegacyCompaction && key.startsWith(LEGACY_COMPACTION_RECEIPT_PREFIX))
    ) {
      try { storage.removeItem(key); } catch { /* nothing kept */ }
    }
  }
}

/**
 * Remove `@relay:*` keys from this tab's `sessionStorage` and any legacy
 * `@relay:*` / unscoped compaction-receipt keys from `localStorage`.
 * Called explicitly on sign-out (`clearAccountStorage`) rather than on signed-out
 * module boot so opening a fresh tab cannot clobber another tab's relay session.
 */
export function sweepRelayAccountStorage(): void {
  sweepRelayKeysFrom(sessionStore(), false);
  sweepRelayKeysFrom(localStore(), true);
}

/**
 * Sign-out: every key kept for the person signing out goes (`owner`, read with {@link accountStorageOwner} while the
 * sign-in marker still names them; again once the sign-out ends, for what a screen wrote meanwhile), every bare key
 * written before this record (whoever's it was), what was written while nobody was signed in, and every orphaned
 * `@relay:*` key (from both `sessionStorage` and legacy `localStorage`).
 */
export function clearAccountStorage(owner: string | readonly string[] = accountSuffix()): void {
  const owners = typeof owner === 'string' ? [owner] : owner;
  for (const storage of [localStore(), sessionStore()]) {
    if (!storage) continue;
    for (const base of ACCOUNT_STORAGE_KEYS) {
      const keys = new Set<string>([base, `${base}@nobody`]);
      for (const suffix of owners) keys.add(`${base}${suffix}`);
      for (const key of keys) {
        try { storage.removeItem(key); } catch { /* nothing kept */ }
      }
    }
  }
  sweepRelayAccountStorage();
}
