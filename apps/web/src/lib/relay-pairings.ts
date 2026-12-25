/**
 * The pairings over a relay that this browser keeps, so that they are there after a reload and after the page was closed.
 * A pairing is kept encrypted. The key for it is made here and lies in the browser's database as one that cannot be read
 * out. Signing out deletes the pairings and the key.
 */
import { relayBase64UrlDecode, type ParsedRelayPairingPayload } from '@goodvibes/client-runtime';
import {
  safeGetLocalStorage,
  safeGetSessionStorage,
  safeRemoveLocalStorage,
  safeSetLocalStorage,
  safeSetSessionStorage,
  withBrowserStore,
} from './safe-browser.ts';

export interface RelayPairing {
  /** The connection it belongs to, as it is called in the list of connections. */
  readonly environmentId: string;
  readonly routeId: string;
  readonly label: string;
  readonly token: string;
  readonly relay: ParsedRelayPairingPayload;
}

interface KeptPairing {
  readonly environmentId: string;
  readonly iv: Uint8Array<ArrayBuffer>;
  readonly sealed: ArrayBuffer;
}

const KEY_ID = 'key';
/** In the tab: its own connection, empty for a direct one. In the browser: the one used last, for new tabs. */
const LAST_RELAY_KEY = 'gv_relay_env';
const SIGNED_OUT_KEY = 'gv_relay_signed_out';

/** One after the other: a pairing that is still being kept must not come after the sign-out that deletes it. */
let work: Promise<unknown> = Promise.resolve();
function inTurn<T>(step: () => Promise<T>): Promise<T> {
  const done = work.then(step);
  work = done.catch(() => undefined);
  return done;
}

function withPairings<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  return withBrowserStore('goodvibes-relay-pairings', 'pairings', mode, run);
}

async function encryptionKey(): Promise<CryptoKey | undefined> {
  const read = (): Promise<unknown> => withPairings<unknown>('readonly', (store) => store.get(KEY_ID));
  const kept = await read();
  if (kept instanceof CryptoKey) return kept;
  const made = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  // Another tab may have made one in the meantime: that one stays
  await withPairings('readwrite', (store) => store.add(made, KEY_ID));
  const now = await read();
  return now instanceof CryptoKey ? now : undefined;
}

function isKeptPairing(value: unknown): value is KeptPairing {
  return typeof value === 'object' && value !== null && !(value instanceof CryptoKey) && 'environmentId' in value
    && typeof value.environmentId === 'string' && 'iv' in value && value.iv instanceof Uint8Array
    && 'sealed' in value && value.sealed instanceof ArrayBuffer;
}

/** False when this browser cannot keep it: the pairing then ends with the page. */
export function keepRelayPairing({ environmentId, routeId, label, token, relay }: RelayPairing): Promise<boolean> {
  return inTurn(async () => {
    const key = await encryptionKey();
    if (!key) return false;
    const { daemonStaticPub: _bytes, ...rest } = relay;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const text = new TextEncoder().encode(JSON.stringify({ routeId, label, token, relay: rest }));
    const sealed = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(environmentId) },
      key,
      text,
    );
    const kept: KeptPairing = { environmentId, iv, sealed };
    return await withPairings('readwrite', (store) => store.put(kept, `pairing:${environmentId}`)) !== undefined;
  }).catch(() => false);
}

export function readRelayPairings(): Promise<readonly RelayPairing[]> {
  return inTurn(async () => {
    const all = await withPairings<unknown[]>('readonly', (store) => store.getAll()) ?? [];
    const key = all.find((entry) => entry instanceof CryptoKey);
    if (!key) return [];
    const pairings = await Promise.all(all.filter(isKeptPairing).map(async ({ environmentId, iv, sealed }) => {
      try {
        const additionalData = new TextEncoder().encode(environmentId);
        const text = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, key, sealed);
        const { routeId, label, token, relay } = JSON.parse(new TextDecoder().decode(text)) as Omit<RelayPairing, 'environmentId'>;
        const daemonStaticPub = relayBase64UrlDecode(relay.daemonStaticPubBase64Url);
        return { environmentId, routeId, label, token, relay: { ...relay, daemonStaticPub } };
      } catch {
        return undefined;
      }
    }));
    return pairings.filter((pairing) => pairing !== undefined);
  }).catch(() => []);
}

/** For one that GoodVibes refuses, as after its device was removed there. */
export function forgetRelayPairing(environmentId: string): void {
  void inTurn(() => withPairings('readwrite', (store) => store.delete(`pairing:${environmentId}`)));
}

/** For a sign-out. The other tabs of this browser end theirs too. */
export function forgetAllRelayPairings(): void {
  void inTurn(() => withPairings('readwrite', (store) => store.clear()));
  rememberConnection(undefined);
  safeSetLocalStorage(SIGNED_OUT_KEY, String(Date.now()));
}

/** Runs `signOut` when another tab of this browser signs out. */
export function onSignOutInOtherTab(signOut: () => void): () => void {
  const listen = (event: StorageEvent): void => {
    if (event.key === SIGNED_OUT_KEY && event.newValue) signOut();
  };
  window.addEventListener('storage', listen);
  return () => window.removeEventListener('storage', listen);
}

/** @param environmentId the pairing this tab uses from now on, nothing for a direct connection */
export function rememberConnection(environmentId: string | undefined): void {
  safeSetSessionStorage(LAST_RELAY_KEY, environmentId ?? '');
  if (environmentId) safeSetLocalStorage(LAST_RELAY_KEY, environmentId);
  else safeRemoveLocalStorage(LAST_RELAY_KEY);
}

/**
 * The pairing this page opens with: that of the tab before its reload, in a new tab the one used last.
 * None when the address of the page names a connection itself. The tab then stays with a direct one.
 */
export function pairingToOpen(): string | undefined {
  const query = new URLSearchParams(window.location.search);
  const last = query.has('ws') || query.has('token')
    ? undefined
    : (safeGetSessionStorage(LAST_RELAY_KEY) ?? safeGetLocalStorage(LAST_RELAY_KEY));
  if (!last) safeSetSessionStorage(LAST_RELAY_KEY, '');
  return last || undefined;
}
