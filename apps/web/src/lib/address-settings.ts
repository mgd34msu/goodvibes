import {
  safeGetLocalStorage,
  safeGetSessionStorage,
  safeRemoveSessionStorage,
  safeSetLocalStorage,
  safeSetSessionStorage,
} from './safe-browser.ts';

/**
 * GoodVibes opens at localhost, because browsers have no passkeys for an address like 127.0.0.1, where it opened up to 4.3.0.
 * A browser keeps settings for each address, so the first start at localhost gets them from 127.0.0.1: it goes there and comes
 * back with them behind the `#`, which no server sees. Sign-ins and what belongs to one device stay where they are.
 */
const CARRIED_KEYS = [
  'gv_theme',
  'gv_theme_before_neon',
  'gv_density',
  'gv_reduced_motion',
  'gv_pinned_sessions',
  'gv_archived_sessions',
  'gv_dismissed_untrusted_workspaces',
  'gv_pinned_models',
  'gv_recent_models',
  'gv_show_memory_provenance',
  'gv_wake_word_enabled',
  'gv_wake_word_phrase',
];
const DONE_KEY = 'gv_settings_fetched';
/** Where the page was going when it left to fetch the settings. Only a page that asked takes any. */
const ASKED_KEY = 'gv_settings_asked';
const ASK_HASH = '#gv-ask-settings';
const GIVE_HASH = '#gv-settings=';

/** This page at localhost, when it is open at 127.0.0.1 or [::1] and so has no passkeys. */
export function localhostAddress(): string | undefined {
  if (typeof window === 'undefined' || !window.location) return undefined;
  const { protocol, hostname, port, pathname, hash } = window.location;
  if (protocol !== 'http:' || (hostname !== '127.0.0.1' && hostname !== '[::1]')) return undefined;
  return `http://localhost:${port || 80}${pathname}${hash}`;
}

function takeSettings(hash: string): void {
  let given: unknown;
  try {
    given = JSON.parse(decodeURIComponent(hash.slice(GIVE_HASH.length)));
  } catch {
    return;
  }
  if (typeof given !== 'object' || given === null) return;
  for (const key of CARRIED_KEYS) {
    const value: unknown = Reflect.get(given, key);
    if (typeof value === 'string' && safeGetLocalStorage(key) === null) safeSetLocalStorage(key, value);
  }
}

/** Runs before the page shows anything. True when the browser is on its way to the other address. */
export async function carrySettingsToLocalhost(): Promise<boolean> {
  const { protocol, hostname, port, pathname, search, hash } = window.location;
  if (protocol !== 'http:') return false;
  if (hostname === '127.0.0.1' && hash === ASK_HASH) {
    const settings = Object.fromEntries(CARRIED_KEYS.flatMap((key) => {
      const value = safeGetLocalStorage(key);
      return value === null ? [] : [[key, value]];
    }));
    window.location.replace(`http://localhost:${port || 80}${pathname}${GIVE_HASH}${encodeURIComponent(JSON.stringify(settings))}`);
    return true;
  }
  if (hostname !== 'localhost') return false;
  if (hash.startsWith(GIVE_HASH)) {
    const goal = safeGetSessionStorage(ASKED_KEY);
    if (goal !== null) takeSettings(hash);
    safeRemoveSessionStorage(ASKED_KEY);
    window.history.replaceState(null, '', `${pathname}${goal ?? ''}`);
    return false;
  }
  // Links with a pairing code or a sign-in go on as they are. The next start fetches the settings.
  if (search || !/^(#\/.*)?$/.test(hash) || safeGetLocalStorage(DONE_KEY) !== null) return false;
  if (!safeSetLocalStorage(DONE_KEY, '1') || !safeSetSessionStorage(ASKED_KEY, hash)) return false;
  const other = `http://127.0.0.1:${port || 80}${pathname}`;
  const isThere = await fetch(other, { mode: 'no-cors', signal: AbortSignal.timeout(2000) }).then(() => true, () => false);
  if (isThere) window.location.replace(`${other}${ASK_HASH}`);
  return isThere;
}
