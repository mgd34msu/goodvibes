/**
 * Dev servers of this computer for somebody who is at another one. Each gets a port of its own here, and with that an
 * origin of its own in the browser: its page has storage, finds its scripts, and reaches neither GoodVibes nor another
 * dev server. A port is opened when its dev server is first asked for, and lets in who brings a key that GoodVibes gave to
 * a signed-in app. Everything else goes through to the dev server as it is.
 *
 * Cloudflare leads names here instead of ports. So there each dev server gets a name of its own, and one port is for all.
 *
 * The desktop app opens a port on its own computer instead, and carries what comes there to the dev server (`preview-pipes.ts`).
 *
 * A browser can't open one. When its app shows a preview of another computer that it can't go to itself, the page gets an
 * address of the computer that the app came from. Nothing is there but a service worker, which the browser keeps, and which
 * hands all that the page asks for to the app (`apps/web/public/preview`).
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { isThisComputer, RefusedError } from '@goodvibes/contracts';
import { PREVIEW_CLOSED_HEADER } from '@goodvibes/contracts/preview-pipes';
import type { EventSink } from '@goodvibes/kernel';
import type { ManagedPolicy } from '@goodvibes/policy';
import type { OpenedPreview } from '@goodvibes/preview';
import { answerConnection, headerOf, type AskedRequest, type HeaderLines, type OwnAnswer, type PassedOn } from '@goodvibes/sandbox';
import {
  FORWARDING_HEADERS,
  isPeerPrincipal,
  needsLocalAddress,
  SHARE_COOKIE,
  toPrincipalKey,
  type CallLogin,
  type DaemonAuthManager,
} from './auth-principals.ts';
import { OIDC_TX_COOKIE_NAME } from './oidc-routes.ts';
import {
  keepCarriedPreview, keepPreviewAddress, keepUsedPreviewNames, previewAddresses, usedPreviewNames, type UsedPreviewName,
} from './preview-addresses.ts';
import { hasPreviewTunnelScope, OWN_NAMES_OF_DEV_SERVERS, validatePreviewTunnelRequest } from './preview-tunnel.ts';

export interface OpenPreviewRequest {
  /** The dev server as this computer names it, such as http://localhost:5173. */
  readonly server: string;
  /** Where the app reaches GoodVibes. */
  readonly at: string;
  /** The app has got an address before, and nothing answers there. */
  readonly isLost?: boolean | undefined;
  /** `at` is a port that the app has opened on its own computer, and it carries the connections from there to here. */
  readonly isCarried?: boolean | undefined;
}

export interface PreviewPlaceRequest {
  /** The origin of the app. */
  readonly at: string;
  /** Which of the addresses that the app has for previews. */
  readonly nth: number;
  /** For a preview that may be opened later, when the app can't come here. */
  readonly isAhead?: boolean | undefined;
}

/** Where Tailscale takes this port over https, for an app that is opened over https itself. */
export type PublishPreview = (hostname: string, port: number, httpsPort: number | undefined) => Promise<{ readonly address: string; readonly httpsPort: number } | undefined>;

/** Cloudflare has names for previews beside the one of GoodVibes itself. All of them lead to one port here. */
export interface PreviewNamesAtCloudflare {
  previewNames(): { readonly hostname?: string | undefined; readonly names: readonly { readonly name: string; readonly port: number }[] };
  /** Has this name, or a new one, lead to `port`. */
  preparePreviewName(wanted: { readonly port: number; readonly name?: string | undefined }): Promise<{ readonly name: string; readonly isNew: boolean }>;
}

export interface PreviewGatesDeps {
  readonly host: string;
  readonly sink: EventSink;
  readonly auth: DaemonAuthManager;
  readonly managedPolicy: ManagedPolicy | null;
  readonly computer: string;
  readonly getBoundPort: () => number;
  readonly clockNow: () => number;
  readonly publish: PublishPreview;
  /** Where the files of the web app are. */
  readonly webDir: string | undefined;
  /** Not there while GoodVibes doesn't use Cloudflare. */
  readonly cloudflare: () => PreviewNamesAtCloudflare | undefined;
}

/** The only paths here that aren't the dev server's. */
export const OPEN_PATH = '/.goodvibes/open';
/** Whoever sees this page has got past the sign-in of Cloudflare. */
export const HERE_PATH = '/.goodvibes/here';
const KEY_LASTS_MS = 60_000;
/** At a name there the person may have to sign in before the app can use the key. */
const KEY_FOR_NAME_LASTS_MS = 10 * 60_000;
/** So long after its last request a page may still be looked at. */
const SHOWN_MS = 5 * 60_000;
/** Whoever can have another name made leaves this one to its dev server for so long, with what its page has stored. */
const UNUSED_FOR_MS = 24 * 60 * 60_000;
/** Whoever comes without a key is let go after this. */
const STRANGER_MS = 30_000;
const HERE_LASTS_MS = 10_000;
const FOR_AN_APP = 'A preview is opened by an app, for the person who uses it.';
const COOKIE = 'gv_preview_';
/** Says whose storage this browser has at a name that can go from one dev server to another. */
const OWNER_COOKIE = `${COOKIE}of`;
const OWNER_LASTS_S = 400 * 24 * 60 * 60;
/** Browsers keep cookies by the name of a computer, not by the port. So those of GoodVibes come along here too, and those of the sign-in of Cloudflare in front of it. */
const NOT_FOR_THE_PAGE = new RegExp(`^(?:gv_session|${SHARE_COOKIE}|${OIDC_TX_COOKIE_NAME}|${COOKIE}.*|CF_.*|__cf.*|_cfuvid|cf_(?:clearance|ob_info|use_ob|chl_.*))$`);
/** What stands in front of GoodVibes says with these who asks and from where. */
const OF_THE_WAY: ReadonlySet<string> = new Set([...FORWARDING_HEADERS, 'cdn-loop']);
const isOfTheWay = (name: string): boolean => OF_THE_WAY.has(name) || /^(?:x-forwarded-|tailscale-|cf-)/.test(name);
/** They would hold for every port of this computer, GoodVibes included, or lead the browser past this one. */
const NOT_FROM_THE_PAGE: ReadonlySet<string> = new Set(['strict-transport-security', 'public-key-pins', 'alt-svc', 'x-frame-options', PREVIEW_CLOSED_HEADER]);

interface DevServer {
  /** As it is kept. */
  readonly name: string;
  readonly isSecure: boolean;
  readonly port: number;
  /** `localhost` can be either, and is asked for in this order. */
  readonly hosts: readonly string[];
  /** There is no dev server here: the address is for previews of other computers, in the app at this origin. */
  readonly forApp?: string | undefined;
}

const PLACE = /^place /;
const placeFor = (app: string, nth: number): DevServer => ({ name: `place ${nth} ${app}`, isSecure: false, port: 0, hosts: [], forApp: app });

/** The way to one dev server, by a port or by a name. */
interface Gate {
  readonly server: DevServer;
  /** At Cloudflare. */
  readonly name?: string | undefined;
  /** The name has led to another dev server before. */
  readonly hadOther?: boolean | undefined;
  /** Requests that are not over, an open WebSocket too. */
  running: number;
  usedAt: number;
}

type GateOf = (headers: HeaderLines) => Gate | undefined;

interface FoundGate extends Pick<OpenedPreview, 'address' | 'port' | 'atCloudflare' | 'pipe'> {
  readonly gate: Gate;
}

interface Key {
  readonly gate: Gate;
  readonly login: CallLogin;
  readonly address: string;
  readonly until: number;
}

/** A browser that came with a key. */
interface Visitor {
  readonly gate: Gate;
  readonly login: CallLogin;
  readonly address: string;
  readonly end: AbortController;
}

const secret = (): string => randomBytes(32).toString('base64url');
const escaped = (text: string): string => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

/** It says so to the app around it as well, which then asks for a new key. */
const TELL_THE_APP = `if(parent!==self)parent.postMessage({goodvibesPreview:"closed",at:location.pathname+location.search+location.hash},"*")`;

function ownPage(status: number, text: string, more: string): OwnAnswer {
  return {
    status,
    headers: [
      ['content-type', 'text/html; charset=utf-8'], ['cache-control', 'no-store'], ['referrer-policy', 'no-referrer'],
      ['content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"],
    ],
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light dark"><title>Preview</title>${more}</head>`
      + `<body style="font:16px/1.5 system-ui,sans-serif;margin:2rem"><p role="status">${escaped(text)}</p></body></html>`,
  };
}

const HERE = ownPage(200, 'Cloudflare lets this browser through now. You can close this page and go on in GoodVibes.', '<script>parent.postMessage({goodvibesPreview:"here"},"*")</script>');

/** What the app shows, with the page of the dev server in it. */
const FRAME_PATH = '/.goodvibes/frame';
const WORKER_PATH = '/.goodvibes/worker.js';
/** Only the app may show it. */
const FRAME_RULES = "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors";
const frameFor = (app: string): string => `<!doctype html><html lang="en" data-app="${escaped(app)}"><head><meta charset="utf-8"><title>Preview</title>`
  + '<style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block;overflow:hidden}</style><script src="/.goodvibes/frame.js" defer></script></head><body></body></html>';

const cookiesFor = (header: string): string => header.split(';').map((one) => one.trim())
  .filter((one) => one !== '' && !NOT_FOR_THE_PAGE.test(one.slice(0, one.includes('=') ? one.indexOf('=') : undefined).trim())).join('; ');

/** A browser stores what has no name by its value alone, and sends that as it is. */
function cookieFrom(header: string, isSecure: boolean): string | undefined {
  const [first = '', ...attributes] = header.split(';');
  if (NOT_FOR_THE_PAGE.test(first.replace(/^[\s=]+/, '').split('=')[0]!.trim())) return undefined;
  const kept = attributes.filter((attribute) => {
    const [name = '', value = ''] = attribute.split('=').map((part) => part.trim().toLowerCase());
    if (name === 'domain') return false;
    // Without https a browser would refuse the cookie for these.
    return isSecure || !(name === 'secure' || name === 'partitioned' || (name === 'samesite' && value === 'none'));
  });
  return [first, ...kept].join(';');
}

/** The rule is about who may frame the page of the dev server, and here the app does. */
const withoutFrameRule = (policies: string): string => policies.split(',')
  .map((policy) => policy.split(';').filter((rule) => !/^\s*frame-ancestors\b/i.test(rule)).join(';'))
  .filter((policy) => policy.trim() !== '').join(',');

/**
 * Notes in the browser whose page stores something at this name. If another page did before, that is deleted. Its cookies
 * stay: those of GoodVibes would go with them.
 */
function ownedBy({ name, server, hadOther }: Gate, headers: HeaderLines): HeaderLines {
  if (name === undefined) return [];
  const owner = createHash('sha256').update(server.name).digest('base64url').slice(0, 16);
  const before = headers.filter(([header]) => header.toLowerCase() === 'cookie').flatMap(([, value]) => value.split(';')).map((one) => one.trim())
    .filter((one) => one.startsWith(`${OWNER_COOKIE}=`)).map((one) => one.slice(OWNER_COOKIE.length + 1));
  const isItsOwn = before.length > 0 ? before.every((one) => one === owner) : !hadOther;
  return [
    ...(isItsOwn ? [] : [['clear-site-data', '"cache", "storage"'] as const]),
    ['set-cookie', `${OWNER_COOKIE}=${owner}; Path=/; Max-Age=${OWNER_LASTS_S}; HttpOnly; SameSite=Strict; Secure`],
  ];
}

/** Where everything that hangs on a sign-in is told that it has ended. The function it returns takes this out again. */
export function whenSignedOut(
  { activeCookieWsClosers: closers, activeDeviceWsEntries: devices, activeRelayCodeWsEntries: codes }: DaemonAuthManager,
  { principal, cookieId, relayCode }: CallLogin, close: () => void,
): () => void {
  const undo: (() => void)[] = [];
  if (cookieId !== undefined) {
    const ofCookie = closers.get(cookieId) ?? new Set();
    closers.set(cookieId, ofCookie.add(close));
    undo.push(() => {
      ofCookie.delete(close);
      if (ofCookie.size === 0 && closers.get(cookieId) === ofCookie) closers.delete(cookieId);
    });
  }
  if (principal.kind === 'device' || principal.kind === 'user') {
    const principalKey = toPrincipalKey(principal);
    const entry = {
      deviceId: principal.kind === 'device' ? principal.deviceId : principalKey,
      authKind: isPeerPrincipal(principal) ? 'peer' as const : 'device' as const,
      principalKey,
      close,
    };
    devices.add(entry);
    undo.push(() => devices.delete(entry));
  }
  if (relayCode !== undefined) {
    const entry = { relayCode, close };
    codes.add(entry);
    undo.push(() => codes.delete(entry));
  }
  return () => { for (const one of undo) one(); };
}

const originOf = (address: string | undefined): string | undefined => (address !== undefined && URL.canParse(address) ? new URL(address).origin : undefined);
const portOf = ({ port, protocol }: URL): number => Number(port) || (protocol === 'https:' ? 443 : 80);

export class PreviewGates {
  /** Those with a port of their own, by their dev server. */
  private readonly byPort = new Map<string, Promise<{ readonly gate: Gate; readonly port: number }>>();
  /** Those with a name at Cloudflare. */
  private readonly byName = new Map<string, Gate>();
  /** Those that apps carry connections to, by what an app calls them. It gives nobody anything without a key. */
  private readonly byPipe = new Map<string, Gate>();
  /** Where all names lead to, once one was asked for. */
  private portOfNames: Promise<number> | undefined;
  /** A name is given to one dev server at a time. */
  private naming: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Map<Server, number>();
  private readonly keys = new Map<string, Key>();
  private readonly visitors = new Map<string, Visitor>();
  private readonly connections = new Set<Duplex>();
  private isClosed = false;

  constructor(private readonly deps: PreviewGatesDeps) {}

  /** Whether GoodVibes itself listens there. A preview of that would lead back here. */
  isOwn(port: number): boolean {
    return port === this.deps.getBoundPort() || [...this.listeners.values()].includes(port);
  }

  async open({ server: asked, at, isLost = false, isCarried = false }: OpenPreviewRequest, login: CallLogin | undefined): Promise<OpenedPreview> {
    if (!login) throw new RefusedError('FORBIDDEN', FOR_AN_APP);
    const url = new URL(asked);
    if (!/^https?:$/.test(url.protocol)) throw new RefusedError('FORBIDDEN', 'Only what a dev server shows over http or https can be a preview.');
    const allowed = validatePreviewTunnelRequest({
      principal: login.principal,
      rawPort: String(portOf(url)),
      rawHost: url.hostname,
      servedPort: this.deps.getBoundPort(),
      managedPolicy: this.deps.managedPolicy,
      isRemoteAccess: login.isRemoteAccess,
    });
    if (!allowed.ok) throw new RefusedError('FORBIDDEN', allowed.message);
    const isSecure = url.protocol === 'https:';
    const host = allowed.target.host === '::1' ? '[::1]' : allowed.target.host;
    const server: DevServer = {
      name: `${url.protocol}//${host}:${allowed.target.port}`,
      isSecure,
      port: allowed.target.port,
      hosts: host === '[::1]' ? [host] : [host, '[::1]'],
    };
    if (this.isOwn(server.port)) throw new RefusedError('FORBIDDEN', 'GoodVibes itself listens at this port.');
    const from = new URL(at);
    const cloudflare = from.protocol === 'https:' ? this.deps.cloudflare() : undefined;
    const { gate, address, port, atCloudflare, pipe } = isCarried ? this.atPipe(server, from)
      : cloudflare && cloudflare.previewNames().hostname === from.hostname ? await this.atName(cloudflare, server, login, isLost)
        : await this.atPort(server, from);
    const now = this.deps.clockNow();
    for (const [key, { until }] of this.keys) if (until < now) this.keys.delete(key);
    const key = secret();
    this.keys.set(key, { gate, login, address, until: now + (atCloudflare ? KEY_FOR_NAME_LASTS_MS : KEY_LASTS_MS) });
    return {
      address, openPath: `${OPEN_PATH}?key=${key}`, port, computer: this.deps.computer,
      ...(atCloudflare ? { atCloudflare } : {}), ...(pipe === undefined ? {} : { pipe }),
    };
  }

  /** An address for previews of other computers. Whoever comes there gets nothing but the worker. */
  async openPlace({ at, nth, isAhead = false }: PreviewPlaceRequest, login: CallLogin | undefined): Promise<Partial<Pick<OpenedPreview, 'address' | 'atCloudflare'>>> {
    if (!login) throw new RefusedError('FORBIDDEN', FOR_AN_APP);
    const app = new URL(at);
    const place = placeFor(app.origin, nth);
    const cloudflare = app.protocol === 'https:' ? this.deps.cloudflare() : undefined;
    if (cloudflare && cloudflare.previewNames().hostname === app.hostname) {
      // An app that can't get there can't get to a preview of its own address either.
      if (isAhead) return {};
      const { address, atCloudflare } = await this.atName(cloudflare, place, login, false);
      return { address, atCloudflare };
    }
    return { address: (await this.atPort(place, app)).address };
  }

  /**
   * For an app that has come here by an address of its own computer. That can be this one, or the near end of a tunnel. Only
   * a browser that is here gets to this port, and hears the word.
   */
  async openHere(): Promise<{ readonly port: number; readonly word: string }> {
    const word = secret();
    const answer: OwnAnswer = { status: 200, headers: [['access-control-allow-origin', '*'], ['cache-control', 'no-store']], body: word };
    const listener = createServer((client) => {
      client.on('error', () => {});
      void answerConnection(client, async () => answer);
    });
    await new Promise<void>((resolve, reject) => { listener.once('error', reject).listen({ host: '127.0.0.1', port: 0 }, resolve); });
    setTimeout(() => {
      listener.close();
      this.listeners.delete(listener);
    }, HERE_LASTS_MS).unref();
    const { port } = listener.address() as AddressInfo;
    this.listeners.set(listener, port);
    return { port, word };
  }

  /** A connection that an app has carried here. */
  take(pipe: string, connection: Duplex): void {
    const gate = this.byPipe.get(pipe);
    if (gate) this.serve(connection, () => gate);
    // The service was started again since then. The app hears so when it asks whether it is still let in.
    else connection.destroy();
  }

  close(): void {
    this.isClosed = true;
    for (const { end } of this.visitors.values()) end.abort();
    this.visitors.clear();
    this.keys.clear();
    for (const connection of this.connections) connection.destroy();
    for (const listener of this.listeners.keys()) listener.close();
    this.listeners.clear();
    this.byPort.clear();
    this.byName.clear();
    this.byPipe.clear();
  }

  private atPipe(server: DevServer, at: URL): FoundGate {
    const port = portOf(at);
    const isThere = isThisComputer(at.hostname);
    if (!isThere && at.protocol !== 'https:') throw new RefusedError('FORBIDDEN', 'A preview can only be carried to the computer that the app runs on, or to an address with https.');
    // A page there would pass for one of GoodVibes itself.
    if (isThere && port === this.deps.getBoundPort()) throw new RefusedError('PORT_NOT_POSSIBLE', `A preview can't be at port ${port}, because GoodVibes has that number on ${this.deps.computer}.`);
    const known = [...this.byPipe].find(([, { server: { name } }]) => name === server.name);
    const [pipe, gate] = known ?? [secret(), { server, running: 0, usedAt: this.deps.clockNow() }];
    this.byPipe.set(pipe, gate);
    keepCarriedPreview(this.deps.sink, at.origin);
    return { gate, port, address: at.origin, pipe };
  }

  private async atPort(server: DevServer, at: URL): Promise<FoundGate> {
    let opening = this.byPort.get(server.name);
    if (!opening) {
      const { sink, clockNow } = this.deps;
      const gate: Gate = { server, running: 0, usedAt: clockNow() };
      const before = previewAddresses(sink).get(server.name)?.port;
      opening = this.openPort(before, server.port, () => gate).then((port) => {
        if (port !== before) keepPreviewAddress(sink, server.name, { port });
        return { gate, port };
      });
      this.byPort.set(server.name, opening);
      opening.catch(() => this.byPort.delete(server.name));
    }
    const { gate, port } = await opening;
    return { gate, port, address: await this.addressOf(server, port, at) };
  }

  /**
   * A dev server keeps its name. A new one gets a name that nobody uses, or has one made if this person may change what is
   * set up at Cloudflare.
   */
  private atName(cloudflare: PreviewNamesAtCloudflare, server: DevServer, { principal }: CallLogin, isLost: boolean): Promise<FoundGate> {
    const mayChange = this.deps.auth.authorizeDaemonRpc(principal, 'cloudflare.provision', 'admin') === null;
    const turn = this.naming.then(async (): Promise<FoundGate> => {
      const { port, names: used } = usedPreviewNames(this.deps.sink);
      this.portOfNames ??= this.openPort(port, server.port, (headers) => this.byName.get(headerOf(headers, 'host')?.toLowerCase() ?? ''));
      this.portOfNames.catch(() => { this.portOfNames = undefined; });
      const here = await this.portOfNames;
      const now = this.deps.clockNow();
      const usedAt = (name: string): number => Math.max(used.get(name)?.usedAt ?? 0, this.byName.get(name)?.usedAt ?? 0);
      // Browsers keep the worker of a place, which nobody comes here for.
      const isFree = ({ name }: { readonly name: string }): boolean => !used.has(name)
        || (!PLACE.test(used.get(name)!.server) && !this.byName.get(name)?.running && usedAt(name) < now - (mayChange ? UNUSED_FOR_MS : SHOWN_MS));
      const { names } = cloudflare.previewNames();
      const known = names.find(({ name }) => used.get(name)?.server === server.name)
        ?? names.filter(isFree).sort((one, other) => usedAt(one.name) - usedAt(other.name))[0];
      const isReady = known?.port === here;
      if (!isReady && !mayChange) throw new RefusedError('NO_NAME_AT_CLOUDFLARE', this.whyNoName(names.length, known));
      const { name, isNew } = isReady && !(isLost && mayChange) ? { name: known.name, isNew: false }
        : await cloudflare.preparePreviewName({ port: here, name: known?.name }).catch((err: unknown) => {
          throw new RefusedError('NO_NAME_AT_CLOUDFLARE', err instanceof Error ? err.message : String(err));
        });
      return { gate: this.giveName(name, server, here), port: here, address: `https://${name}`, atCloudflare: isNew ? 'new' : 'known' };
    });
    this.naming = turn.catch(() => {});
    return turn;
  }

  private whyNoName(count: number, known: { readonly port: number } | undefined): string {
    const once = 'Open a preview once over Cloudflare on a device that may change the settings of GoodVibes.';
    if (known) return `The names for previews still lead to port ${known.port} of ${this.deps.computer}, which another program has now, and this device may not change that. ${once}`;
    if (count === 0) return `Cloudflare has no name for a preview yet, and this device may not add one. ${once}`;
    return 'All names that Cloudflare has for previews are in use right now, and this device may not add one. Close another preview, then try again.';
  }

  /** Whoever has the page of the dev server before it open there has to ask for that again. */
  private giveName(name: string, server: DevServer, port: number): Gate {
    const { sink, clockNow } = this.deps;
    const { names } = usedPreviewNames(sink);
    const before = names.get(name);
    let gate = this.byName.get(name);
    if (gate?.server.name !== server.name) {
      for (const visitor of [...this.visitors.values()]) if (visitor.gate === gate) visitor.end.abort();
      gate = { server, name, hadOther: before !== undefined && (before.hadOther === true || before.server !== server.name), running: 0, usedAt: 0 };
      this.byName.set(name, gate);
    }
    gate.usedAt = clockNow();
    const now: UsedPreviewName = { server: server.name, usedAt: gate.usedAt, ...(gate.hadOther ? { hadOther: true } : {}) };
    keepUsedPreviewNames(sink, { port, names: new Map([...names, [name, now]]) });
    return gate;
  }

  /** At the one it was before, so that a page finds what it has stored. If another program has that now, at the next free one. */
  private async openPort(before: number | undefined, notThis: number, gateOf: GateOf): Promise<number> {
    const { sink, host, getBoundPort } = this.deps;
    const taken = new Set([getBoundPort(), notThis, usedPreviewNames(sink).port, ...[...previewAddresses(sink).values()].map(({ port }) => port)]);
    for (let port = before ?? getBoundPort() + 1, isBefore = before !== undefined; port <= 65535; port = isBefore ? getBoundPort() + 1 : port + 1, isBefore = false) {
      if (!isBefore && taken.has(port)) continue;
      const opened: Server[] = [];
      const undo = (): void => { for (const listener of opened) listener.close(); };
      try {
        for (const at of needsLocalAddress(host) ? [host, '127.0.0.1'] : [host]) opened.push(await this.listen(gateOf, port, at.replace(/^\[|\]$/g, '')));
      } catch (err) {
        undo();
        if (['EADDRINUSE', 'EACCES'].includes((err as NodeJS.ErrnoException).code ?? '')) continue;
        throw err;
      }
      if (this.isClosed) {
        undo();
        throw new Error('GoodVibes is stopping.');
      }
      for (const listener of opened) this.listeners.set(listener, port);
      return port;
    }
    throw new Error(`No port is free on ${this.deps.computer} for this preview.`);
  }

  private listen(gateOf: GateOf, port: number, host: string): Promise<Server> {
    return new Promise((resolve, reject) => {
      const listener = createServer((client) => {
        client.setTimeout(STRANGER_MS, () => client.destroy());
        this.serve(client, gateOf, () => client.setTimeout(0));
      });
      listener.once('error', reject);
      listener.listen({ host, port }, () => {
        listener.off('error', reject);
        listener.on('error', () => {});
        resolve(listener);
      });
    });
  }

  /** `isKnown` hears when somebody asks over it who is let in. */
  private serve(client: Duplex, gateOf: GateOf, isKnown?: () => void): void {
    this.connections.add(client);
    client.on('error', () => {});
    client.on('close', () => this.connections.delete(client));
    void answerConnection(client, async (asked) => {
      const answer = this.answer(gateOf(asked.headers), asked);
      if (!('status' in answer)) isKnown?.();
      return answer;
    });
  }

  private async addressOf(server: DevServer, port: number, at: URL): Promise<string> {
    if (at.protocol !== 'https:') return `http://${at.hostname}:${port}`;
    const own = previewAddresses(this.deps.sink).get(server.name);
    const published = await this.deps.publish(at.hostname, port, own?.httpsPort);
    if (!published) {
      throw new RefusedError('NEEDS_HTTPS', 'This page is open over https, and there a browser only shows a preview that has an https address too. Tailscale and Cloudflare can give it one: open GoodVibes over the address that Tailscale has for it, or over the name at Cloudflare that was set up in GoodVibes.');
    }
    if (published.httpsPort !== own?.httpsPort) keepPreviewAddress(this.deps.sink, server.name, { port, httpsPort: published.httpsPort });
    return published.address;
  }

  private answer(gate: Gate | undefined, asked: AskedRequest): OwnAnswer | PassedOn {
    const [path] = asked.target.split('?');
    if (path === HERE_PATH) return HERE;
    const app = gate?.server.forApp;
    if (app !== undefined) return this.fileOfPlace(app, path ?? '');
    const visitor = gate && this.visitorOf(gate, asked.headers);
    if (path === OPEN_PATH) return this.letIn(gate, asked, visitor);
    if (!visitor) {
      const page = ownPage(403, 'This preview opens in GoodVibes: choose the dev server there, under “Preview”.', `<script>${TELL_THE_APP}</script>`);
      return { ...page, headers: [...page.headers, [PREVIEW_CLOSED_HEADER, '1']] };
    }
    if (this.isFromAnotherPage(visitor, asked.headers)) return { status: 403, headers: [['content-type', 'text/plain']], body: 'Only the preview itself may ask for this.' };
    return this.passOn(visitor, asked);
  }

  /** The worker has all other files in it, so that what a browser keeps is always of one version. */
  private fileOfPlace(app: string, path: string): OwnAnswer {
    const read = (name: string): string => readFileSync(join(this.deps.webDir ?? '', 'preview', name), 'utf8');
    let [frame, page, worker] = ['', '', ''];
    try {
      [frame, page, worker] = [read('frame.js'), read('page.js'), read('worker.js')];
    } catch {
      return ownPage(503, 'The files of the web app are not here right now.', '');
    }
    const script = [['content-type', 'text/javascript; charset=utf-8'], ['cache-control', 'no-cache']] as const;
    const files: Readonly<Record<string, OwnAnswer>> = {
      [FRAME_PATH]: { status: 200, headers: [['content-type', 'text/html; charset=utf-8'], ['cache-control', 'no-cache'], ['content-security-policy', `${FRAME_RULES} ${app}`]], body: frameFor(app) },
      '/.goodvibes/frame.js': { status: 200, headers: script, body: frame },
      '/.goodvibes/page.js': { status: 200, headers: script, body: page },
    };
    if (path === WORKER_PATH) return { status: 200, headers: [...script, ['service-worker-allowed', '/']], body: `const FILES = ${JSON.stringify(files)};\n${worker}` };
    return files[path] ?? ownPage(404, 'GoodVibes shows previews of other computers here. They open in the app.', '');
  }

  /** The same gate can have two addresses, one of them over https, and the browser sends the cookies of both. */
  private visitorOf(gate: Gate, headers: HeaderLines): Visitor | undefined {
    const here = headers.filter(([name]) => name.toLowerCase() === 'cookie').flatMap(([, value]) => value.split(';')).flatMap((one) => {
      const visitor = one.trim().startsWith(COOKIE) ? this.visitors.get(one.slice(one.indexOf('=') + 1).trim()) : undefined;
      return visitor?.gate === gate && this.isSignedIn(visitor) ? [visitor] : [];
    });
    const host = headerOf(headers, 'host')?.toLowerCase();
    return here.find(({ address }) => new URL(address).host === host) ?? here[0];
  }

  /** The key holds for one browser. A second one gets nothing with it. Without a key this says whether the browser is still in. */
  private letIn(gate: Gate | undefined, { method, target, headers }: AskedRequest, visitor: Visitor | undefined): OwnAnswer {
    const id = new URL(target, 'http://here').searchParams.get('key');
    const key = method === 'POST' && id !== null ? this.keys.get(id) : undefined;
    const app = headerOf(headers, 'origin');
    const forTheApp: HeaderLines = [
      ['cache-control', 'no-store'],
      ...(app === undefined ? [] : [['access-control-allow-origin', app], ['access-control-allow-credentials', 'true'], ['vary', 'origin']] as const),
    ];
    if (id === null && visitor) return { status: 200, headers: forTheApp, body: '' };
    if (id === null || !gate || key?.gate !== gate || key.until < this.deps.clockNow()) return { status: 403, headers: forTheApp, body: 'This key is no longer good.' };
    this.keys.delete(id);
    const isKnown = visitor?.address === key.address && isSameLogin(visitor.login, key.login);
    return { status: 200, headers: isKnown ? forTheApp : [...forTheApp, ...ownedBy(gate, headers), ['set-cookie', this.cookieOf(this.admit(key))]], body: '' };
  }

  private admit({ gate, login, address }: Key): { readonly id: string; readonly address: string } {
    const id = secret();
    const end = new AbortController();
    this.visitors.set(id, { gate, login, address, end });
    end.signal.addEventListener('abort', whenSignedOut(this.deps.auth, login, () => end.abort()), { once: true });
    end.signal.addEventListener('abort', () => this.visitors.delete(id), { once: true });
    return { id, address };
  }

  private cookieOf({ id, address }: { readonly id: string; readonly address: string }): string {
    const url = new URL(address);
    return `${COOKIE}${portOf(url)}=${id}; Path=/; HttpOnly; SameSite=Strict${url.protocol === 'https:' ? '; Secure' : ''}`;
  }

  /** What a device may do can change at any time. */
  private isSignedIn({ login, end }: Visitor): boolean {
    const { auth } = this.deps;
    const isIt = !end.signal.aborted
      && auth.isCookieSessionAlive(login.cookieId)
      && (login.relayCode === undefined || auth.isPresentedRelayCodeActive(login.relayCode))
      && hasPreviewTunnelScope(auth.revalidateStoredPrincipal(login));
    if (!isIt) end.abort();
    return isIt;
  }

  /** The page of another dev server is at the same computer for the browser, which sends the cookie along for it. */
  private isFromAnotherPage({ address }: Visitor, headers: HeaderLines): boolean {
    const site = headerOf(headers, 'sec-fetch-site');
    // Of a form in the page WebKit says so only here, and names no origin.
    if (site === 'same-origin') return false;
    const origin = headerOf(headers, 'origin');
    if (origin !== undefined) return origin !== new URL(address).origin;
    return (site === 'same-site' || site === 'cross-site') && headerOf(headers, 'sec-fetch-mode') !== 'navigate';
  }

  private passOn(visitor: Visitor, { headers }: AskedRequest): PassedOn {
    const { gate } = visitor;
    const { server } = gate;
    const { computer, clockNow } = this.deps;
    gate.running += 1;
    gate.usedAt = clockNow();
    const scheme = server.isSecure ? 'https' : 'http';
    const own = new URL(visitor.address).origin;
    /** What dev servers expect of a browser on this computer, and check. */
    const there = `${scheme}://localhost:${server.port}`;
    return {
      to: server.hosts.map((host) => new URL(`${scheme}://${host}:${server.port}`)),
      headers: headers.flatMap(([name, value]): HeaderLines => {
        const lower = name.toLowerCase();
        if (isOfTheWay(lower)) return [];
        if (lower === 'host') return [[name, `localhost:${server.port}`]];
        if (lower === 'origin') return [[name, there]];
        if (lower === 'referer') return originOf(value) === own ? [[name, there + value.slice(own.length)]] : [];
        if (lower !== 'cookie') return [[name, value]];
        const cookies = cookiesFor(value);
        return cookies === '' ? [] : [[name, cookies]];
      }),
      answered: (answered) => answered.flatMap(([name, value]): HeaderLines => {
        const lower = name.toLowerCase();
        if (NOT_FROM_THE_PAGE.has(lower)) return [];
        if (lower === 'location' && URL.canParse(value)) {
          const to = new URL(value);
          const isHere = portOf(to) === server.port && OWN_NAMES_OF_DEV_SERVERS.has(to.hostname);
          return [[name, isHere ? own + to.pathname + to.search + to.hash : value]];
        }
        if (lower === 'set-cookie') {
          const cookie = cookieFrom(value, own.startsWith('https:'));
          return cookie === undefined ? [] : [[name, cookie]];
        }
        if (lower === 'content-security-policy') {
          const policies = withoutFrameRule(value);
          return policies === '' ? [] : [[name, policies]];
        }
        if (lower === 'clear-site-data') {
          // The cookies would be those of GoodVibes too.
          const kept = value.includes('"*"') ? ['"cache"', '"storage"'] : ['"cache"', '"storage"'].filter((one) => value.includes(one));
          return kept.length === 0 ? [] : [[name, kept.join(', ')]];
        }
        return [[name, value]];
      }),
      failed: (isThere) => (isThere
        ? ownPage(502, `What listens at port ${server.port} of ${computer} gave no answer.`, '')
        : ownPage(502, `Nothing answers at port ${server.port} of ${computer}. Once the dev server runs there, this page opens by itself.`, '<meta http-equiv="refresh" content="2">')),
      signal: visitor.end.signal,
      ended: () => {
        gate.running -= 1;
        gate.usedAt = clockNow();
      },
    };
  }
}

const isSameLogin = (one: CallLogin, other: CallLogin): boolean =>
  one.cookieId === other.cookieId && one.rawToken === other.rawToken && one.relayCode === other.relayCode && toPrincipalKey(one.principal) === toPrincipalKey(other.principal);
