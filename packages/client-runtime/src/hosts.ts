/** GoodVibes on other computers, as a person saves it: signing in there, connecting, and calling until it answers. */
import { firstChars, isCalledAfter, ownNameBeside, unrefTimer } from '@goodvibes/contracts';
import { GoodVibesClient } from './client.ts';
import { askWhyRefused, DeviceRemovedError } from './device-removed.ts';
import { isLoopbackHostName, normalizeDaemonWsUrl, sameEndpointUrl, whyNobodyThere } from './host-address.ts';
import { NotReachedError, RELAY_BROKE, SignInRefusedError, SOMETHING_ELSE, StillStartingError, whyNotDone } from './connection-errors.ts';
import { PairingRefusedError, refusedCode } from './pairing-errors.ts';
import { parseRelayPairingPayload } from './relay-client.ts';
import { redeemPairingCodeOverRelay } from './relay-pair-redeem.ts';
import { inferRouteKindFromUrl, type ClientRoute, type RouteKind } from './routes.ts';

export * from './host-address.ts';

export interface SavedHost {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly relayUrl?: string | undefined;
  readonly routeTier: RouteKind;
  readonly isDefault?: boolean | undefined;
}

/** What a host is called, and where it is. */
export type NamedHost = Pick<SavedHost, 'id' | 'label' | 'url'>;

/** What this computer signs in to a saved host with. */
export interface HostKey {
  readonly token: string;
  /** What the other computer calls this one, when the key comes from a pairing. */
  readonly deviceId?: string | undefined;
  /** The text the other computer gave for reaching it over a relay. There is a secret in it. */
  readonly relay?: string | undefined;
}

/** A host that doesn't let this computer in. A new pairing code from there puts it right. */
export class HostNotPairedError extends Error {
  constructor(
    readonly host: NamedHost,
    message: string,
    /** Set when it says itself that it removed this computer. The key to it is of no use then. */
    readonly removal?: DeviceRemovedError | undefined,
  ) {
    super(message);
    this.name = 'HostNotPairedError';
  }
}

const quoted = ({ label }: Pick<SavedHost, 'label'>): string => `“${label}”`;

export const neverPaired = (host: NamedHost): HostNotPairedError =>
  new HostNotPairedError(host, `This computer isn't paired with ${quoted(host)} yet. It needs a pairing code from there.`);

export const noLongerPaired = (host: NamedHost): HostNotPairedError =>
  new HostNotPairedError(host, `${quoted(host)} no longer lets this computer in. It needs a new pairing code from there.`);

/** What is said when a host has removed this computer. */
export const removedBy = (host: Pick<SavedHost, 'label'>): string =>
  `${quoted(host)} has removed this computer. What you typed in its chats is kept. To go there again, it needs a new pairing code from there.`;

/** The code in what was typed or pasted, which may be the whole link that the other computer shows. */
export function readPairingCode(typed: string): { readonly code: string; readonly address?: string | undefined } {
  const text = typed.replace(/\s+/g, '');
  const link = /^(https?:\/\/[^#\s]+)#(?:.*&)?pair=([^&\s]+)/i.exec(text);
  return link ? { code: decodeURIComponent(link[2]!), address: link[1]! } : { code: text };
}

interface Device {
  readonly deviceName: string;
  readonly principalId: string;
}

async function redeemDirectly(address: string, code: string, device: Device, signal?: AbortSignal): Promise<HostKey> {
  const response = await fetch(`${address}/api/pair/redeem`, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, ...device }),
    ...(signal ? { signal } : {}),
  }).catch((err: unknown) => {
    throw signal?.aborted ? err : new Error(`The code couldn't be used: ${whyNobodyThere(err)}.`, { cause: err });
  });
  const said = await response.json().catch(() => undefined) as
    { readonly ok?: boolean; readonly bearerToken?: string; readonly message?: string; readonly device?: { readonly id?: string } } | undefined;
  if (typeof said?.ok !== 'boolean') throw new Error(`${SOMETHING_ELSE}.`);
  if (!said.ok || !said.bearerToken) throw refusedCode(response.status, said.message);
  return { token: said.bearerToken, deviceId: said.device?.id };
}

async function redeemOverRelay(relay: string, code: string, device: Device, signal?: AbortSignal): Promise<HostKey> {
  const { token, deviceId } = await redeemPairingCodeOverRelay({ pairing: relay, pairCode: code, ...device, ...(signal ? { signal } : {}) });
  return { token, deviceId, relay };
}

/** Pairs this computer with a host. A code is good for one time: what else can fail has to be tried before. */
async function redeemHostCode(host: SavedHost, way: { readonly code: string; readonly relay?: string | undefined }, deviceName: string, signal?: AbortSignal): Promise<HostKey> {
  const { code, relay } = way;
  const device = { deviceName: firstChars(deviceName, 120), principalId: `${deviceName.split(' ', 1)[0]!.toLowerCase()}-${Date.now().toString(36)}` };
  if (relay !== undefined) {
    try {
      return await redeemOverRelay(relay, code, device, signal);
    } catch (err) {
      if (isOverRelayOnly(host) || signal?.aborted || err instanceof PairingRefusedError) throw err;
    }
  }
  return { ...await redeemDirectly(host.url, code, device, signal), relay };
}

/** The ways to a saved host, and what this computer signs in with there. */
export interface HostAccess {
  readonly routes: readonly ClientRoute[];
  readonly token: string | undefined;
  /** What the other computer calls this one, as long as it was paired with it. */
  readonly deviceId: string | undefined;
}

/** A host that was saved with nothing but the text for a relay is reached over that relay alone. */
export const isOverRelayOnly = ({ url, relayUrl }: Pick<SavedHost, 'url' | 'relayUrl'>): boolean =>
  relayUrl !== undefined && sameEndpointUrl(url, relayUrl);

/** What a host is called in the list. Another one with that name keeps it, and this one gets a number. */
const nameInList = (name: string, saved: readonly NamedHost[], id: string | undefined): string =>
  ownNameBeside(name, saved.filter((host) => host.id !== id).map(({ label }) => label));

/**
 * The host as it is to be stored once it has told what its computer is called. Nothing when it has a name of its own
 * already, and isn't called after the relay that leads to it.
 */
export const withOwnName = <Host extends SavedHost>(host: Host, computerName: string | undefined, saved: () => readonly NamedHost[]): Host | undefined =>
  computerName && isOverRelayOnly(host) && isCalledAfter(new URL(host.url).hostname, host.label)
    ? { ...host, label: nameInList(computerName, saved(), host.id) }
    : undefined;

export async function accessWith(host: SavedHost, key: HostKey | undefined): Promise<HostAccess> {
  // The key keeps the text for a relay that was taken out of the form
  const relay = host.relayUrl && key?.relay ? await parseRelayPairingPayload(key.relay) : undefined;
  const isForRelay = host.routeTier === 'relay';
  // Its own address is no relay. It is left out only when the relay was chosen and there is one.
  const address = isOverRelayOnly(host) || (isForRelay && relay) ? null : normalizeDaemonWsUrl(host.url);
  const kind = isForRelay ? wayTo(host.url) : host.routeTier;
  return {
    routes: [
      ...(address ? [{ id: host.id, kind, url: address.wsUrl, httpBaseUrl: address.httpBaseUrl, label: host.label, primary: true }] : []),
      ...(relay
        ? [{
            id: `${host.id}:relay`,
            kind: 'relay' as const,
            url: relay.relayUrl,
            label: host.label,
            relay: { rendezvousId: relay.rendezvousId, daemonStaticPub: relay.daemonStaticPub, relayCode: relay.relayCode },
          }]
        : []),
    ],
    token: key?.token,
    deviceId: key?.deviceId,
  };
}

const ANSWER_WITHIN_MS = 10_000;
const LONGEST_ANSWER_MS = 60_000;
/** For a host that was waited for in vain: how long it is given the next time, since its line may be a slow one. */
const answerWithin = new Map<string, number>();

class NoAnswerError extends Error {
  constructor(waitedMs: number) {
    super(`it hasn't answered within ${Math.round(waitedMs / 1_000)} seconds`);
    this.name = 'NoAnswerError';
  }
}

/** Connects, and fails at the first sign that it doesn't work instead of trying on. */
export async function connectOrFail(client: GoodVibesClient, hostId: string): Promise<void> {
  const withinMs = answerWithin.get(hostId) ?? ANSWER_WITHIN_MS;
  let stopListening: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      stopListening = client.subscribeState(({ connection, lastError, isRemoved, serviceId }) => {
        if (isRemoved) reject(new DeviceRemovedError(serviceId));
        else if (connection === 'reconnecting' || (connection === 'disconnected' && lastError)) reject(lastError ?? new NotReachedError());
      });
      timer = setTimeout(() => {
        answerWithin.set(hostId, Math.min(withinMs * 2, LONGEST_ANSWER_MS));
        reject(new NoAnswerError(withinMs));
      }, withinMs);
      unrefTimer(timer);
      client.connect().then(resolve, (err: unknown) => reject(err instanceof Error ? err : new Error(String(err))));
    });
  } finally {
    stopListening?.();
    clearTimeout(timer);
  }
}

/** A connection that isn't made gives no reason. This asks for it: the key may have been refused. */
export async function whyNoConnection(err: unknown, host: NamedHost, { routes, token }: Pick<HostAccess, 'routes' | 'token'>): Promise<Error> {
  const refused = (removal?: DeviceRemovedError): HostNotPairedError => {
    if (removal) return new HostNotPairedError(host, removedBy(host), removal);
    return token ? noLongerPaired(host) : neverPaired(host);
  };
  const said = err instanceof Error ? err : new Error(String(err));
  if (said instanceof HostNotPairedError || said instanceof NoAnswerError) return said;
  if (said instanceof DeviceRemovedError) return refused(said);
  if (routes.length === 0 || said instanceof SignInRefusedError) return refused();
  /** The reason alone, for a line that says already that the host can't be reached. */
  const reasonOr = (otherwise: string): Error => (said instanceof NotReachedError ? new Error(said.why ?? otherwise, { cause: said }) : said);
  const address = routes.find(({ kind }) => kind !== 'relay')?.httpBaseUrl;
  if (address === undefined) return reasonOr(RELAY_BROKE);
  try {
    const { status, removal } = await askWhyRefused(fetch, address, token, AbortSignal.timeout(ANSWER_WITHIN_MS));
    if (status === 401) return refused(removal);
    if (status >= 500 && !(said instanceof StillStartingError)) return new Error("GoodVibes doesn't answer at its address", { cause: err });
    return reasonOr('its address answers, but lets no connection through');
  } catch (reason) {
    return new Error(whyNobodyThere(reason), { cause: err });
  }
}

/** Tells the other computer to forget this one. False when it couldn't be told. */
export async function takeBackPairing(host: SavedHost, key: HostKey): Promise<boolean> {
  if (!key.deviceId) return false;
  try {
    const { routes, token } = await accessWith(host, key);
    const client = new GoodVibesClient({ environmentId: host.id, routes, ...(token ? { token } : {}), compact: true, showsFiles: false });
    try {
      await connectOrFail(client, host.id);
      await client.call('remote.revokeDevice', { deviceId: key.deviceId });
      return true;
    } finally {
      client.dispose();
    }
  } catch (err) {
    // The connection ends with it, which can be here before the answer
    return err instanceof DeviceRemovedError;
  }
}

/** A host the way it stands in the form. */
export interface TypedHost {
  /** Which host is changed; without it the name tells. */
  readonly id?: string | undefined;
  readonly label: string;
  readonly url: string;
  readonly relayUrl: string;
  /** Without one the address tells. */
  readonly routeTier?: RouteKind | undefined;
  readonly isDefault: boolean;
  readonly pairingCode: string;
}

export const emptyHost = (): TypedHost => ({ label: '', url: '', relayUrl: '', isDefault: false, pairingCode: '' });

/** How another computer is reached at this address. An address of this computer is the near end of a tunnel to it. */
function wayTo(url: string): RouteKind {
  const kind = inferRouteKindFromUrl(url);
  return kind === 'loopback' ? 'ssh' : kind;
}

/** What a host in the form is reached over by its address, as far as it can be told by now. */
export const wayByAddress = ({ url, relayUrl }: Pick<TypedHost, 'url' | 'relayUrl'>): RouteKind | undefined =>
  url.trim() ? wayTo(url.trim()) : relayUrl.trim() ? 'relay' : undefined;

/** What a host in the form is reached over, as far as it can be told by now. */
export const reachedOver = (typed: TypedHost): RouteKind | undefined => typed.routeTier ?? wayByAddress(typed);

/** A host the way it is changed in the form. What it is reached over follows a new address, unless another way was chosen. */
export function typedHostOf(host: SavedHost): TypedHost {
  const where = { url: isOverRelayOnly(host) ? '' : host.url, relayUrl: host.relayUrl ?? '' };
  return {
    id: host.id,
    label: host.label,
    ...where,
    routeTier: host.routeTier === wayByAddress(where) ? undefined : host.routeTier,
    isDefault: host.isDefault === true,
    pairingCode: '',
  };
}

/** What a way to a host is called on the screen. */
export function formatRouteTierBadge(tier: RouteKind): string {
  switch (tier) {
    case 'loopback':
      return 'local';
    case 'tailnet':
      return 'tailscale';
    default:
      return tier;
  }
}

/** The host that doesn't let this computer in, to be saved with a new pairing code. */
export const hostToPair = (saved: readonly SavedHost[], { host }: HostNotPairedError): TypedHost =>
  typedHostOf(saved.find(({ id }) => id === host.id) ?? { ...host, routeTier: wayTo(host.url) });

/** The saved host with this name. Saving it once more changes it. */
export function findHostByName<Host extends SavedHost>(hosts: readonly Host[], label: string): Host | undefined {
  const wanted = label.trim().toLowerCase();
  return wanted ? hosts.find((host) => host.label.toLowerCase() === wanted) : undefined;
}

const HOST_ID = /^[a-zA-Z0-9._-]{1,64}$/;

/** An id that says something to a person, and that no other host has. */
function newHostId(label: string, url: string, taken: readonly SavedHost[]): string {
  const cleaned = (text: string): string => text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 60);
  const id = cleaned(label) || cleaned(new URL(url).hostname) || 'host';
  for (let number = 1; ; number += 1) {
    const wanted = number === 1 ? id : `${id}-${number}`;
    if (wanted !== 'local' && !taken.some((host) => host.id === wanted)) return wanted;
  }
}

/** Where an app keeps its hosts and their keys. */
export interface HostStore<Host extends SavedHost> {
  /** What the other computer calls this app: its kind first, as in "Terminal on my-laptop". */
  readonly deviceName: string;
  readonly list: () => Promise<readonly Host[]>;
  readonly readKey: (host: Host) => Promise<HostKey | undefined>;
  /** Saves a host, under the id it has. */
  readonly save: (host: SavedHost, before: Host | undefined) => Promise<Host>;
  /** Opens the place for the keys, before a code is used up. What comes back saves a host together with its key. */
  readonly openKeys: () => Promise<(host: SavedHost, key: HostKey) => Promise<Host>>;
}

const RELAY_TEXT = 'gvrelay1.';

export const ADDRESS_EXAMPLE = 'https://my-server.tailnet.ts.net';
export const HOW_TO_GET_ADDRESS = 'Tailscale Serve or a tunnel gives a computer one. A relay works without one.';
/** Without an address of its own, the other computer shows the one that leads to itself, wherever it is opened. */
const LINK_LEADS_HERE = `This link leads to the computer you are on. Enter the address of the other one too, which begins with https:// or wss://. ${HOW_TO_GET_ADDRESS}`;
const isOnThisComputer = (url: string): boolean => isLoopbackHostName(new URL(url).hostname);

/** The saved host that a text for a relay is from, and the key to it. That one is paired already, so no pairing code came with the text. */
async function hostOfRelayText<Host extends SavedHost>(
  { readKey }: HostStore<Host>, saved: readonly Host[], text: string,
): Promise<{ readonly host: Host; readonly key: HostKey }> {
  const { readRelayCode } = await import('./relay-code-sign-in.ts');
  const kept = await Promise.all(saved.map(async (host) => {
    const key = await readKey(host).catch(() => undefined);
    const relay = key?.relay ? await parseRelayPairingPayload(key.relay).catch(() => undefined) : undefined;
    return key ? [{ host, key, token: key.token, relay }] : [];
  }));
  const reading = readRelayCode(text, kept.flat());
  if (!reading?.isForPaired) throw new Error('A relay needs a pairing code too. "goodvibes pair" on the other computer shows one.');
  if (!reading.own) {
    throw new Error('This text is for a device that is paired already, and this computer isn\'t paired with that one. On the other computer, have it show the code for a new device. A pairing code comes with that.');
  }
  return reading.own;
}

/** Saves a host, and pairs this computer with it when there is a code. Nothing is changed unless all of it works. */
export async function saveTypedHost<Host extends SavedHost>(store: HostStore<Host>, form: TypedHost, signal?: AbortSignal): Promise<Host> {
  const saved = await store.list();
  const named = form.id === undefined ? findHostByName(saved, form.label) : saved.find((host) => host.id === form.id);
  const inAddress = readPairingCode(form.url);
  const inCode = readPairingCode(form.pairingCode);
  const code = inCode.code || (inAddress.address ? inAddress.code : '');

  const relayText = form.relayUrl.replace(/\s+/g, '');
  const isNewRelay = relayText.startsWith(RELAY_TEXT);
  if (relayText && !isNewRelay && relayText !== named?.relayUrl) {
    throw new Error(`For a relay it needs the text from the other computer that begins with "${RELAY_TEXT}".`);
  }
  const newRelay = isNewRelay ? await parseRelayPairingPayload(relayText) : undefined;
  const relayUrl = newRelay ? normalizeDaemonWsUrl(newRelay.relayUrl)?.httpBaseUrl : relayText;
  const own = newRelay && !code ? await hostOfRelayText(store, saved, relayText) : undefined;
  if (own && named && named.id !== own.host.id) throw new Error(`This text for a relay is from ${quoted(own.host)}, not from ${quoted(named)}.`);
  const before = own?.host ?? named;
  let typed = form;
  if (own && !named) {
    // It was added once more, and stays as it is in the list but for what was entered.
    const { label, url, routeTier, isDefault } = typedHostOf(own.host);
    typed = { ...form, label: form.label.trim() || label, url: form.url.trim() || url, routeTier: form.routeTier ?? routeTier, isDefault: form.isDefault || isDefault };
  }
  const typedLabel = typed.label.trim();
  // The text for a relay tells what the computer is called
  const label = typedLabel || newRelay?.label?.trim() || '';

  const inLink = inCode.address && !isOnThisComputer(inCode.address) ? inCode.address : undefined;
  const ownAddress = inAddress.address ?? (typed.url.trim() || inLink);
  const wanted = ownAddress ?? relayUrl;
  if (!wanted) throw new Error(inCode.address ? LINK_LEADS_HERE : `The address of the other computer is missing, such as ${ADDRESS_EXAMPLE}`);
  const url = normalizeDaemonWsUrl(wanted)?.httpBaseUrl;
  if (!url) throw new Error(`The address of another computer has to begin with https:// or wss://. ${HOW_TO_GET_ADDRESS}`);
  const host: SavedHost = {
    id: before?.id ?? (typed.id !== undefined && typed.id !== 'local' && HOST_ID.test(typed.id) && !typed.id.includes('..')
      ? typed.id
      : newHostId(label, url, saved)),
    label: nameInList(label || new URL(url).hostname, saved, before?.id),
    url,
    ...(relayUrl ? { relayUrl } : {}),
    routeTier: ownAddress ? typed.routeTier ?? wayTo(url) : 'relay',
    ...(typed.isDefault ? { isDefault: true } : {}),
  };
  if (!code && !own) return store.save(host, before);

  const saveWithKey = await store.openKeys();
  if (own) return saveWithKey(host, { ...own.key, relay: relayText });
  const oldKey = before && await store.readKey(before).catch(() => undefined);
  const way = isNewRelay ? relayText : isOverRelayOnly(host) ? oldKey?.relay : undefined;
  if (isOverRelayOnly(host) && !way) throw new Error(`For a relay it needs the text from the other computer that begins with "${RELAY_TEXT}".`);
  const key = await redeemHostCode(host, { code, relay: way }, store.deviceName, signal).catch((err: unknown) => {
    throw inAddress.address && isOnThisComputer(inAddress.address) && !signal?.aborted ? new Error(LINK_LEADS_HERE, { cause: err }) : err;
  });
  // The way over a relay belongs to the pairing it came with, so that one stays as long as the way is used.
  const relay = key.relay ?? (relayText ? oldKey?.relay : undefined);
  const { relayUrl: relayOfHost, ...rest } = host;
  try {
    const paired = await saveWithKey({ ...rest, ...(relay && relayOfHost ? { relayUrl: relayOfHost } : {}) }, { ...key, relay });
    if (before && oldKey && (relay === undefined || relay !== oldKey.relay)) void takeBackPairing(before, oldKey);
    return paired;
  } catch (err) {
    void takeBackPairing(host, key);
    throw err;
  }
}

const LONGEST_PAUSE_MS = 30_000;
const asError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));

/** Why a host can't be used right now, in one sentence. */
export function whyNotOpen(name: string, err: unknown): string {
  const { message } = asError(err);
  return err instanceof HostNotPairedError ? message : `${whyNotDone(`${name} can't be reached`, message.trim().replace(/\.$/, ''))}.`;
}

/** Calls a host from now on, and goes on calling while it can't be reached. */
export class HostCall<Opened> {
  /** Ends with the first answer, or when it is known that there is none. */
  readonly firstTry: Promise<void>;
  hasTried = false;
  /** Why the last call didn't work. */
  problem: Error | undefined;
  /** What is waited for beside this call ends with it too. */
  readonly stopped: Promise<undefined>;
  isStopped = false;
  private opened: { readonly it: Opened } | undefined;
  private stopPause: (() => void) | undefined;
  private readonly endWaiting: () => void;

  constructor(
    /** What the host is called in a line for a person. */
    readonly name: string,
    /** Nothing comes back when the host isn't wanted any more. That ends the calls. */
    private readonly open: () => Promise<Opened | undefined>,
    private readonly close: (opened: Opened) => void,
  ) {
    const { promise, resolve } = Promise.withResolvers<undefined>();
    this.stopped = promise;
    this.endWaiting = () => resolve(undefined);
    this.firstTry = this.call().then(() => { this.hasTried = true; });
  }

  private async call(): Promise<void> {
    try {
      const opened = await this.open();
      if (opened === undefined) this.stop();
      else if (this.isStopped) this.close(opened);
      else this.opened = { it: opened };
    } catch (err) {
      this.problem = asError(err);
    }
  }

  /** The connection, when there is one. It is the caller's from then on. */
  take(): Opened | undefined {
    const { opened } = this;
    this.opened = undefined;
    return opened?.it;
  }

  /** Nothing when it was stopped, or when calling on is of no use. */
  async untilOpen(): Promise<Opened | undefined> {
    await Promise.race([this.firstTry, this.stopped]);
    for (let pause = 1_000; !this.opened && !this.isStopped; pause = Math.min(pause * 2, LONGEST_PAUSE_MS)) {
      // Only a new pairing code helps then.
      if (this.problem instanceof HostNotPairedError) return undefined;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pause);
        this.stopPause = () => { clearTimeout(timer); resolve(); };
      });
      if (!this.isStopped) await Promise.race([this.call(), this.stopped]);
    }
    return this.isStopped ? undefined : this.take();
  }

  stop(): void {
    this.isStopped = true;
    this.stopPause?.();
    this.endWaiting();
    const opened = this.take();
    if (opened !== undefined) this.close(opened);
  }

  /** Why the window isn't on this host. */
  whyNotThere(): string {
    return this.problem ? whyNotOpen(this.name, this.problem) : `${this.name} hasn't answered yet.`;
  }
}
