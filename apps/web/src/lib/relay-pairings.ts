/**
 * The pairings over a relay that this browser keeps, so that they are there after a reload and after the page was closed.
 * A pairing is kept encrypted. The key for it is made here and lies in the browser's database as one that cannot be read
 * out. Signing out deletes the pairings and the key. The desktop app keeps what it signs in to other computers with here too.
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

interface Sealed {
  readonly iv: Uint8Array<ArrayBuffer>;
  readonly sealed: ArrayBuffer;
}

interface KeptPairing extends Sealed {
  readonly environmentId: string;
}

const KEY_ID = 'key';
/** What a sign-out still has to end in the service is kept under names that begin with this. */
export const SIGN_OUT = 'sign-out:';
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

const isSealed = (value: unknown): value is Sealed =>
  typeof value === 'object' && value !== null && 'iv' in value && value.iv instanceof Uint8Array
  && 'sealed' in value && value.sealed instanceof ArrayBuffer;

const isKeptPairing = (value: unknown): value is KeptPairing =>
  isSealed(value) && 'environmentId' in value && typeof value.environmentId === 'string';

const bytesOf = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

/** @param name what it belongs to. Under another name it can't be opened. */
async function seal(key: CryptoKey, name: string, what: unknown): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return { iv, sealed: await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: bytesOf(name) }, key, bytesOf(JSON.stringify(what))) };
}

async function unseal(key: CryptoKey, name: string, { iv, sealed }: Sealed): Promise<unknown> {
  const text = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: bytesOf(name) }, key, sealed);
  return JSON.parse(new TextDecoder().decode(text));
}

/** Whether this browser can keep something encrypted at all. */
export const canKeepSealed = (): Promise<boolean> => inTurn(encryptionKey).then((key) => key !== undefined, () => false);

/** Keeps something else the way a pairing is kept. False when it could not be kept. */
export function keepSealed(name: string, what: unknown): Promise<boolean> {
  return inTurn(async () => {
    const key = await encryptionKey();
    if (!key) return false;
    const kept = await seal(key, name, what);
    return await withPairings('readwrite', (store) => store.put(kept, name)) !== undefined;
  }).catch(() => false);
}

export function readSealed(name: string): Promise<unknown> {
  return inTurn(async () => {
    const [key, kept] = await Promise.all([KEY_ID, name].map((id) => withPairings<unknown>('readonly', (store) => store.get(id))));
    return key instanceof CryptoKey && isSealed(kept) ? await unseal(key, name, kept) : undefined;
  }).catch(() => undefined);
}

/** False when this browser cannot keep it: the pairing then ends with the page. */
export function keepRelayPairing({ environmentId, routeId, label, token, relay }: RelayPairing): Promise<boolean> {
  return inTurn(async () => {
    const key = await encryptionKey();
    if (!key) return false;
    const { daemonStaticPub: _bytes, ...rest } = relay;
    const kept: KeptPairing = { environmentId, ...await seal(key, environmentId, { routeId, label, token, relay: rest }) };
    return await withPairings('readwrite', (store) => store.put(kept, `pairing:${environmentId}`)) !== undefined;
  }).catch(() => false);
}

export function readRelayPairings(): Promise<readonly RelayPairing[]> {
  return inTurn(async () => {
    const all = await withPairings<unknown[]>('readonly', (store) => store.getAll()) ?? [];
    const key = all.find((entry) => entry instanceof CryptoKey);
    if (!key) return [];
    const pairings = await Promise.all(all.filter(isKeptPairing).map(async ({ environmentId, ...kept }) => {
      try {
        const { routeId, label, token, relay } = await unseal(key, environmentId, kept) as Omit<RelayPairing, 'environmentId'>;
        const daemonStaticPub = relayBase64UrlDecode(relay.daemonStaticPubBase64Url);
        return { environmentId, routeId, label, token, relay: { ...relay, daemonStaticPub } };
      } catch {
        return undefined;
      }
    }));
    return pairings.filter((pairing) => pairing !== undefined);
  }).catch(() => []);
}

export function forgetSealed(name: string): void {
  void inTurn(() => withPairings('readwrite', (store) => store.delete(name)));
}

/** For one that GoodVibes refuses, as after its device was removed there. */
export const forgetRelayPairing = (environmentId: string): void => forgetSealed(`pairing:${environmentId}`);

/** For a sign-out. What a tab still has to end in the service stays. */
export function forgetAllRelayPairings(): void {
  void inTurn(async () => {
    const names = await withPairings('readonly', (store) => store.getAllKeys()) ?? [];
    const left = names.filter((name) => String(name).startsWith(SIGN_OUT));
    await Promise.all(names
      .filter((name) => !left.includes(name) && (left.length === 0 || name !== KEY_ID))
      .map((name) => withPairings('readwrite', (store) => store.delete(name))));
  });
  rememberConnection(undefined);
}

/** The other tabs of this browser sign out too. */
export function tellOtherTabs(): void {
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
