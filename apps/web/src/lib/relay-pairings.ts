/**
 * What this browser signs in to other computers with, over a relay or directly, so that it is there after a reload and after
 * the page was closed. It is kept encrypted. The key for it is made here and lies in the browser's database as one that cannot
 * be read out. Signing out deletes all of it and the key. The desktop app keeps what it signs in to its hosts with here too.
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

interface SignIn {
  /** The connection it belongs to, as it is called in the list of connections. */
  readonly environmentId: string;
  readonly label: string;
  readonly token: string;
}

export interface RelayPairing extends SignIn {
  readonly routeId: string;
  readonly relay: ParsedRelayPairingPayload;
}

/** For a computer that is reached by its address. */
export interface DirectPairing extends SignIn {
  readonly wsUrl: string;
}

export type Pairing = RelayPairing | DirectPairing;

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
/** In the tab: its own connection, empty for one without a pairing. In the browser: the one used last, for new tabs. */
const LAST_RELAY_KEY = 'gv_relay_env';
const SIGNED_OUT_KEY = 'gv_relay_signed_out';
const BY_LINK = ' link';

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
export function keepPairing({ environmentId, ...pairing }: Pairing): Promise<boolean> {
  return inTurn(async () => {
    const key = await encryptionKey();
    if (!key) return false;
    // The bytes of the relay's key can be made again from its text
    const what = 'relay' in pairing ? { ...pairing, relay: { ...pairing.relay, daemonStaticPub: undefined } } : pairing;
    const kept: KeptPairing = { environmentId, ...await seal(key, environmentId, what) };
    return await withPairings('readwrite', (store) => store.put(kept, `pairing:${environmentId}`)) !== undefined;
  }).catch(() => false);
}

export function readPairings(): Promise<readonly Pairing[]> {
  return inTurn(async () => {
    const all = await withPairings<unknown[]>('readonly', (store) => store.getAll()) ?? [];
    const key = all.find((entry) => entry instanceof CryptoKey);
    if (!key) return [];
    const pairings = await Promise.all(all.filter(isKeptPairing).map(async ({ environmentId, ...kept }): Promise<Pairing | undefined> => {
      try {
        const pairing = { environmentId, ...await unseal(key, environmentId, kept) as Omit<RelayPairing, 'environmentId'> | Omit<DirectPairing, 'environmentId'> };
        if (!('relay' in pairing)) return pairing;
        return { ...pairing, relay: { ...pairing.relay, daemonStaticPub: relayBase64UrlDecode(pairing.relay.daemonStaticPubBase64Url) } };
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
export const forgetPairing = (environmentId: string): void => forgetSealed(`pairing:${environmentId}`);

/** For a sign-out. What a tab still has to end in the service stays. */
export function forgetAllPairings(): void {
  void inTurn(async () => {
    const names = await withPairings('readonly', (store) => store.getAllKeys()) ?? [];
    const left = names.filter((name) => String(name).startsWith(SIGN_OUT));
    await Promise.all(names
      .filter((name) => !left.includes(name) && (left.length === 0 || name !== KEY_ID))
      .map((name) => withPairings('readwrite', (store) => store.delete(name))));
  });
  rememberConnection(undefined);
}

/** The other tabs of this browser sign out too. With `isByLink` it was a page that a link let in, with a cookie of its own. */
export function tellOtherTabs(isByLink = false): void {
  safeSetLocalStorage(SIGNED_OUT_KEY, `${Date.now()}${isByLink ? BY_LINK : ''}`);
}

/** Runs `signOut` when another tab of this browser signs out. */
export function onSignOutInOtherTab(signOut: (isByLink: boolean) => void): () => void {
  const listen = (event: StorageEvent): void => {
    if (event.key === SIGNED_OUT_KEY && event.newValue) signOut(event.newValue.endsWith(BY_LINK));
  };
  window.addEventListener('storage', listen);
  return () => window.removeEventListener('storage', listen);
}

/** This tab uses no kept pairing from now on. New tabs still open with the one used last. */
export const openWithoutPairing = (): void => {
  safeSetSessionStorage(LAST_RELAY_KEY, '');
};

/** @param environmentId the kept pairing this tab uses from now on, nothing when it needs none */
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
  if (!last) openWithoutPairing();
  return last || undefined;
}
