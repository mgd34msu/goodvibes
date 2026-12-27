/** The computers the desktop app can work on: the list, what it signs in to them with, and going there. */
import { useSyncExternalStore } from 'react';
import type { MultiEnvironmentConnectionPool, RouteKind } from '@goodvibes/client-runtime';
import {
  accessWith,
  connectOrFail,
  formatRouteTierBadge,
  HostNotPairedError,
  keyForAddress,
  removedBy,
  saveTypedHost,
  takeBackPairing,
  typedHostOf,
  whyNoConnection,
  whyNotOpen,
  withOwnName,
  type HostKey,
  type HostStore,
  type SavedHost,
  type TypedHost,
} from '@goodvibes/client-runtime/hosts';
import { getDesktopInfo } from './desktop-actions.ts';
import { HOST_ENV, HOST_OF_WINDOW, invokeTauri, isWindowOpenedToShow, isWindowUsed, tellDesktopProblem } from './desktop-bridge.ts';
import { canKeepSealed, forgetSealed, keepSealed, readSealed } from './relay-pairings.ts';
import { safeGetSessionStorage, safeSetSessionStorage } from './safe-browser.ts';

/** The computer the app runs on. It is always in the list. */
export const THIS_COMPUTER = 'local';

/** What the connection to a host is called among the connections of the page. */
export const environmentOfHost = (hostId: string): string => (hostId === THIS_COMPUTER ? 'default' : `${HOST_ENV}${hostId}`);
/** Which host a connection belongs to. None for one that isn't in the list. */
export const hostOfEnvironment = (envId: string): string | undefined =>
  envId === 'default' ? THIS_COMPUTER : envId.startsWith(HOST_ENV) ? envId.slice(HOST_ENV.length) : undefined;

export const quotedHost = ({ label }: Pick<SavedHost, 'label'>): string => `“${label}”`;

/** What is said about a host in one line, with what helps. */
export interface HostNote {
  readonly text: string;
  readonly host: SavedHost;
  readonly helps?: 'going' | 'pairing' | undefined;
  /** It says why the window has come to where it is now. */
  readonly isOfMove?: boolean | undefined;
}

export interface HostForm {
  readonly typed: TypedHost;
  /** Why it is open. */
  readonly why?: string | undefined;
  /** The window goes to the host once it is saved. */
  readonly goesThere: boolean;
}

/** An entry of the list that can't be used, as the desktop app hands it on. */
export interface LeftOutHost {
  readonly id: string;
  readonly why: string;
  readonly entry: unknown;
}

export interface HostsView {
  readonly hosts: readonly SavedHost[];
  readonly leftOut?: readonly LeftOutHost[] | undefined;
  /** The host this window is on. */
  readonly shownId?: string | undefined;
  /** The one that was chosen and is being called. */
  readonly callingId?: string | undefined;
  readonly note?: HostNote | undefined;
  readonly form?: HostForm | undefined;
}

let view: HostsView = { hosts: [] };
const listeners = new Set<() => void>();

export function showHosts(change: Partial<HostsView>): void {
  view = { ...view, ...change };
  for (const listener of listeners) listener();
}

export const hostsView = (): HostsView => view;

export const useHostsView = (): HostsView => useSyncExternalStore(
  (listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  hostsView,
  hostsView,
);

/** Whether this is a window of the desktop app that shows the computer it runs on, so that the files and ports shown are here. */
export const useIsOnThisComputer = (): boolean => useHostsView().shownId === THIS_COMPUTER;

/** A host the way the desktop app stores it. */
interface StoredHost {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly relayUrl?: string | null | undefined;
  readonly routeTier: string;
  readonly isDefault: boolean;
}

interface StoredHosts {
  readonly hosts: readonly StoredHost[];
  readonly leftOut?: readonly LeftOutHost[] | undefined;
  /** Where the list is that couldn't be read. */
  readonly putAside?: string | undefined;
}

let saidPutAside: string | undefined;

const KIND_OF_TIER: Readonly<Record<string, RouteKind>> = {
  local: 'loopback', lan: 'lan', tailscale: 'tailnet', public: 'public', ssh: 'ssh', relay: 'relay',
};

/** Takes over the list, as the answer of the desktop app or as what it tells all its windows. */
export function takeHosts(stored: unknown): readonly SavedHost[] {
  const { hosts, leftOut, putAside } = Object(stored) as Partial<StoredHosts>;
  if (putAside && putAside !== saidPutAside) {
    saidPutAside = putAside;
    tellDesktopProblem(`The list of your other computers couldn't be read, so it is empty now. What was in it is kept in ${putAside}.`);
  }
  if (Array.isArray(hosts)) {
    const before = new Map(view.hosts.map((host) => [JSON.stringify(host), host]));
    showHosts({
      leftOut,
      hosts: (hosts as readonly StoredHost[]).map(({ id, label, url, relayUrl, routeTier, isDefault }) => {
        const host: SavedHost = {
          id,
          label,
          url,
          ...(relayUrl ? { relayUrl } : {}),
          routeTier: KIND_OF_TIER[routeTier] ?? 'public',
          isDefault,
        };
        return before.get(JSON.stringify(host)) ?? host;
      }),
    });
  }
  return view.hosts;
}

/** What an entry that can't be used says of its host. */
export function hostOfLeftOut({ id, entry }: LeftOutHost): SavedHost {
  const { label, url, isDefault } = Object(entry) as Partial<StoredHost>;
  return { id, label: label ? String(label) : id, url: String(url ?? ''), routeTier: 'public', isDefault: isDefault === true };
}

export const readHosts = async (): Promise<readonly SavedHost[]> => takeHosts(await invokeTauri<StoredHosts>('list_desktop_hosts'));

async function storeHost(host: SavedHost): Promise<SavedHost> {
  const stored: StoredHost = {
    id: host.id,
    label: host.label,
    url: host.url,
    relayUrl: host.relayUrl ?? null,
    routeTier: formatRouteTierBadge(host.routeTier),
    isDefault: host.isDefault === true,
  };
  return takeHosts(await invokeTauri<StoredHosts>('save_desktop_host', { host: stored })).find(({ id }) => id === host.id) ?? host;
}

const nameOfKey = ({ id }: SavedHost): string => `host:${id}`;

async function readKey(host: SavedHost): Promise<HostKey | undefined> {
  const kept = await readSealed(nameOfKey(host));
  return kept === undefined ? undefined : keyForAddress(host, kept as HostKey & { readonly address: string });
}

async function openStore(): Promise<HostStore<SavedHost>> {
  const name = (await getDesktopInfo())?.computerName;
  return {
    deviceName: name ? `Desktop app on ${name}` : 'Desktop app',
    list: async () => (await readHosts()).filter(({ id }) => id !== THIS_COMPUTER),
    readKey,
    save: storeHost,
    openKeys: async () => {
      if (!await canKeepSealed()) throw new Error("The app can't store a key on this computer, so it can't be paired with another one.");
      return async (host, key) => {
        const stored = await storeHost(host);
        if (!await keepSealed(nameOfKey(stored), { ...key, address: stored.url })) throw new Error("The key for the other computer couldn't be stored.");
        return stored;
      };
    },
  };
}

export const saveHost = async (typed: TypedHost, signal: AbortSignal): Promise<SavedHost> => saveTypedHost(await openStore(), typed, signal);

/** Takes a host from the list, and the pairing with it back when it can be reached. */
export async function removeHost(host: SavedHost): Promise<void> {
  const key = await readKey(host).catch(() => undefined);
  takeHosts(await invokeTauri<StoredHosts>('remove_desktop_host', { hostId: host.id }));
  forgetSealed(nameOfKey(host));
  if (key) await takeBackPairing(host, key);
}

/**
 * A host has removed this computer. The key to it goes, unless another window has paired with it again. The host stays in
 * the list, to be paired with again.
 * @param hasOtherWay it can still be reached over another connection
 * @param isLeft the window was on it and has gone to this computer
 * @param sayAside for one that nobody has opened: the line of the window is for the host it is on or goes to, and several
 * can have something to say when the app starts
 */
export async function forgetRemovedHost(
  envId: string,
  token: string | undefined,
  hasOtherWay: boolean,
  isLeft: boolean,
  sayAside?: (text: string) => void,
): Promise<void> {
  const host = view.hosts.find(({ id }) => id === hostOfEnvironment(envId));
  if (!host) return;
  if ((await readKey(host).catch(() => undefined))?.token === token) forgetSealed(nameOfKey(host));
  const text = removedBy(host, hasOtherWay);
  if (sayAside) {
    sayAside(text);
    return;
  }
  // The form for a new code says it too
  if (view.form) return;
  const where = isLeft ? 'This window is on this computer now.' : whereWindowIs();
  showHosts({ note: { text: `${text} ${where}`, host, helps: 'pairing', isOfMove: isLeft } });
}

export const accessOf = async (host: SavedHost) => accessWith(host, await readKey(host));

const calls = new Map<string, Promise<string>>();

/** Opens a host beside the one the window is on. The answer is what the connection is called. */
export async function openHost(pool: MultiEnvironmentConnectionPool, host: SavedHost): Promise<string> {
  const access = await accessOf(host);
  const envId = environmentOfHost(host.id);
  const before = pool.getClient(envId);
  const isSameKey = before?.getAuthToken() === access.token;
  const isOpen = isSameKey && before?.getState().connection === 'connected';
  const running = calls.get(envId);
  if (!isOpen && running && isSameKey) return running;

  if (!isOpen) before?.disconnect();
  // Also when it is open: it may have a new name
  const client = pool.registerEnvironment({
    environmentId: envId,
    label: host.label,
    routes: access.routes,
    powerState: 'online',
    ...(access.token ? { token: access.token } : { clearToken: true }),
  });
  if (isOpen && client === before) return envId;
  const call = connectOrFail(client, host.id).then(
    () => {
      const named = withOwnName(host, client.getState().computerName, () => view.hosts);
      if (named) {
        pool.registerEnvironment({ environmentId: envId, label: named.label, routes: access.routes, powerState: 'online' });
        void storeHost(named).catch(() => { /* It is stored the next time. */ });
      }
      return envId;
    },
    async (err: unknown) => {
      // The window on this host stays there and goes on calling
      if (pool.getClient(envId) === client && view.shownId !== host.id) pool.removeEnvironment(envId);
      throw await whyNoConnection(err, host, access);
    },
  ).finally(() => {
    if (calls.get(envId) === call) calls.delete(envId);
  });
  calls.set(envId, call);
  return call;
}

/** Asks for a new pairing code, and goes to the host with it. */
export const pairAgain = (host: SavedHost, why: string): void =>
  showHosts({ note: undefined, form: { typed: typedHostOf(host), why, goesThere: true } });

/** Where the window is, for a line that says why it isn't somewhere else. */
export const whereWindowIs = (): string => {
  const shown = view.hosts.find(({ id }) => id === view.shownId);
  if (!shown) return 'This window stays where it is.';
  return shown.id === THIS_COMPUTER ? 'This window is on this computer.' : `This window is on ${quotedHost(shown)}.`;
};

/** Opens the host that a person chose. Nothing comes back when that didn't work, or when another one was chosen meanwhile. */
export async function openChosenHost(pool: MultiEnvironmentConnectionPool, host: SavedHost): Promise<string | undefined> {
  if (host.id === THIS_COMPUTER) {
    showHosts({ callingId: undefined, note: undefined });
    return environmentOfHost(host.id);
  }
  showHosts({ callingId: host.id, note: undefined });
  try {
    const envId = await openHost(pool, host);
    return view.callingId === host.id ? envId : undefined;
  } catch (err) {
    if (view.callingId !== host.id) return undefined;
    if (err instanceof HostNotPairedError) pairAgain(host, err.message);
    // On this host already, the window goes on calling it by itself.
    else if (view.shownId === host.id) return environmentOfHost(host.id);
    else showHosts({ note: { text: `${whyNotOpen(quotedHost(host), err)} ${whereWindowIs()}`, host } });
    return undefined;
  } finally {
    if (view.callingId === host.id) showHosts({ callingId: undefined });
  }
}

/** Has the window go to a host, as the menu of the desktop app does. */
export const goToHost = (hostId: string): void => {
  window.dispatchEvent(new CustomEvent('goodvibes:switch-host', { detail: { hostId } }));
};

export const rememberHost = (hostId: string | undefined): void => { safeSetSessionStorage(HOST_OF_WINDOW, hostId ?? ''); };

/** Where a window goes by itself after it opened on this computer: the host it was on before, or the default one. */
export function hostOfNewWindow(hosts: readonly SavedHost[]): SavedHost | undefined {
  const last = safeGetSessionStorage(HOST_OF_WINDOW);
  if (last !== null) return hosts.find(({ id }) => id === last && id !== THIS_COMPUTER);
  // The page goes back to such a connection by itself
  const isBackElsewhere = ['gv_relay_env', 'gv_ws_url'].some((key) => safeGetSessionStorage(key));
  return isBackElsewhere || isWindowOpenedToShow() ? undefined : hosts.find(({ id, isDefault }) => isDefault && id !== THIS_COMPUTER);
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    // Loaded again, a window that was in use stays where it was
    if (isWindowUsed() && safeGetSessionStorage(HOST_OF_WINDOW) === null) rememberHost(view.shownId);
  });
}
