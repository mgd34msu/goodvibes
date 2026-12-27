/**
 * Dev servers of this computer for somebody who is at another one. Each gets a port of its own here, and with that an
 * origin of its own in the browser: its page has storage, finds its scripts, and reaches neither GoodVibes nor another
 * dev server. A port is opened when its dev server is first asked for, and lets in who brings a key that GoodVibes gave to
 * a signed-in app. Everything else goes through to the dev server as it is.
 */
import { randomBytes } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { RefusedError } from '@goodvibes/contracts';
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
import { keepPreviewAddress, previewAddresses } from './preview-addresses.ts';
import { hasPreviewTunnelScope, validatePreviewTunnelRequest } from './preview-tunnel.ts';

export interface OpenPreviewRequest {
  /** The dev server as this computer names it, such as http://localhost:5173. */
  readonly server: string;
  /** Where the app reaches GoodVibes. */
  readonly at: string;
}

/** Where Tailscale takes this port over https, for an app that is opened over https itself. */
export type PublishPreview = (hostname: string, port: number, httpsPort: number | undefined) => Promise<{ readonly address: string; readonly httpsPort: number } | undefined>;

export interface PreviewGatesDeps {
  readonly host: string;
  readonly sink: EventSink;
  readonly auth: DaemonAuthManager;
  readonly managedPolicy: ManagedPolicy | null;
  readonly computer: string;
  readonly getBoundPort: () => number;
  readonly clockNow: () => number;
  readonly publish: PublishPreview;
}

/** The only path here that isn't the dev server's. */
export const OPEN_PATH = '/.goodvibes/open';
const KEY_LASTS_MS = 60_000;
/** Whoever comes without a key is let go after this. */
const STRANGER_MS = 30_000;
const COOKIE = 'gv_preview_';
/** Browsers keep cookies by the name of a computer, not by the port. So those of GoodVibes come along here too, and those of the sign-in of Cloudflare in front of it. */
const NOT_FOR_THE_PAGE = new RegExp(`^(?:gv_session|${SHARE_COOKIE}|${OIDC_TX_COOKIE_NAME}|${COOKIE}.*|CF_.*|__cf.*|_cfuvid|cf_(?:clearance|ob_info|use_ob|chl_.*))$`);
/** What stands in front of GoodVibes says with these who asks and from where. */
const OF_THE_WAY: ReadonlySet<string> = new Set([...FORWARDING_HEADERS, 'cdn-loop']);
const isOfTheWay = (name: string): boolean => OF_THE_WAY.has(name) || /^(?:x-forwarded-|tailscale-|cf-)/.test(name);
/** They would hold for every port of this computer, GoodVibes included, or lead the browser past this one. */
const NOT_FROM_THE_PAGE: ReadonlySet<string> = new Set(['strict-transport-security', 'public-key-pins', 'alt-svc', 'x-frame-options']);

interface DevServer {
  /** As it is kept. */
  readonly name: string;
  readonly isSecure: boolean;
  readonly port: number;
  /** `localhost` can be either, and is asked for in this order. */
  readonly hosts: readonly string[];
}

interface Gate {
  readonly server: DevServer;
  readonly port: number;
  readonly listeners: readonly Server[];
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

const originOf = (address: string | undefined): string | undefined => (address !== undefined && URL.canParse(address) ? new URL(address).origin : undefined);
const portOf = ({ port, protocol }: URL): number => Number(port) || (protocol === 'https:' ? 443 : 80);

export class PreviewGates {
  private readonly gates = new Map<string, Promise<Gate>>();
  private readonly keys = new Map<string, Key>();
  private readonly visitors = new Map<string, Visitor>();
  private readonly connections = new Set<Socket>();
  private isClosed = false;

  constructor(private readonly deps: PreviewGatesDeps) {}

  /** Whether GoodVibes itself listens there. A preview of that would lead back here. */
  isOwn(port: number): boolean {
    return port === this.deps.getBoundPort() || [...previewAddresses(this.deps.sink)].some(([server, one]) => one.port === port && this.gates.has(server));
  }

  async open({ server: asked, at }: OpenPreviewRequest, login: CallLogin | undefined): Promise<OpenedPreview> {
    if (!login) throw new RefusedError('FORBIDDEN', 'A preview is opened by an app, for the person who uses it.');
    const url = new URL(asked);
    if (!/^https?:$/.test(url.protocol)) throw new RefusedError('FORBIDDEN', 'Only what a dev server shows over http or https can be a preview.');
    const allowed = validatePreviewTunnelRequest({
      principal: login.principal,
      rawPort: String(portOf(url)),
      rawHost: url.hostname,
      servedPort: this.deps.getBoundPort(),
      managedPolicy: this.deps.managedPolicy,
      isRelayed: login.isRelayed,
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
    const gate = await this.gateFor(server);
    const address = await this.addressOf(gate, new URL(at));
    const now = this.deps.clockNow();
    for (const [key, { until }] of this.keys) if (until < now) this.keys.delete(key);
    const key = secret();
    this.keys.set(key, { gate, login, address, until: now + KEY_LASTS_MS });
    return { address, openPath: `${OPEN_PATH}?key=${key}`, port: gate.port, computer: this.deps.computer };
  }

  close(): void {
    this.isClosed = true;
    for (const { end } of this.visitors.values()) end.abort();
    this.visitors.clear();
    this.keys.clear();
    for (const connection of this.connections) connection.destroy();
    for (const gate of this.gates.values()) void gate.then(({ listeners }) => { for (const listener of listeners) listener.close(); }, () => {});
    this.gates.clear();
  }

  private gateFor(server: DevServer): Promise<Gate> {
    const known = this.gates.get(server.name);
    if (known) return known;
    const opening = this.openGate(server);
    this.gates.set(server.name, opening);
    opening.catch(() => this.gates.delete(server.name));
    return opening;
  }

  /** At the port this dev server had before, so that its page finds what it has stored. If another program has it now, at the next free one. */
  private async openGate(server: DevServer): Promise<Gate> {
    const { sink, host, getBoundPort } = this.deps;
    const kept = previewAddresses(sink);
    const own = kept.get(server.name);
    const taken = new Set([getBoundPort(), server.port, ...[...kept.values()].map(({ port }) => port)]);
    for (let port = own?.port ?? getBoundPort() + 1, isOwnPort = own !== undefined; port <= 65535; port = isOwnPort ? getBoundPort() + 1 : port + 1, isOwnPort = false) {
      if (!isOwnPort && taken.has(port)) continue;
      const gate: { server: DevServer; port: number; listeners: Server[] } = { server, port, listeners: [] };
      try {
        for (const at of needsLocalAddress(host) ? [host, '127.0.0.1'] : [host]) gate.listeners.push(await this.listen(gate, at.replace(/^\[|\]$/g, '')));
      } catch (err) {
        for (const listener of gate.listeners) listener.close();
        if (['EADDRINUSE', 'EACCES'].includes((err as NodeJS.ErrnoException).code ?? '')) continue;
        throw err;
      }
      if (this.isClosed) {
        for (const listener of gate.listeners) listener.close();
        throw new Error('GoodVibes is stopping.');
      }
      if (port !== own?.port) keepPreviewAddress(sink, server.name, { port });
      return gate;
    }
    throw new Error(`No port is free on ${this.deps.computer} for this preview.`);
  }

  private listen(gate: Gate, host: string): Promise<Server> {
    return new Promise((resolve, reject) => {
      const listener = createServer((client) => {
        this.connections.add(client);
        client.on('error', () => {});
        client.on('close', () => this.connections.delete(client));
        client.setTimeout(STRANGER_MS, () => client.destroy());
        void answerConnection(client, async (asked) => {
          const answer = this.answer(gate, asked);
          if (!('status' in answer)) client.setTimeout(0);
          return answer;
        });
      });
      listener.once('error', reject);
      listener.listen({ host, port: gate.port }, () => {
        listener.off('error', reject);
        listener.on('error', () => {});
        resolve(listener);
      });
    });
  }

  private async addressOf({ server, port }: Gate, at: URL): Promise<string> {
    if (at.protocol !== 'https:') return `http://${at.hostname}:${port}`;
    const own = previewAddresses(this.deps.sink).get(server.name);
    const published = await this.deps.publish(at.hostname, port, own?.httpsPort);
    if (!published) {
      throw new RefusedError('NEEDS_HTTPS', 'This page is open over https, and there a browser only shows a preview that has an https address too. Tailscale can give it one: open GoodVibes over the address that Tailscale has for it.');
    }
    if (published.httpsPort !== own?.httpsPort) keepPreviewAddress(this.deps.sink, server.name, { port, httpsPort: published.httpsPort });
    return published.address;
  }

  private answer(gate: Gate, asked: AskedRequest): OwnAnswer | PassedOn {
    const visitor = this.visitorOf(gate, asked.headers);
    if (asked.target.split('?')[0] === OPEN_PATH) return this.letIn(gate, asked, visitor);
    if (!visitor) return ownPage(403, 'This preview opens in GoodVibes: choose the dev server there, under “Preview”.', `<script>${TELL_THE_APP}</script>`);
    if (this.isFromAnotherPage(visitor, asked.headers)) return { status: 403, headers: [['content-type', 'text/plain']], body: 'Only the preview itself may ask for this.' };
    return this.passOn(visitor, asked);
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
  private letIn(gate: Gate, { method, target, headers }: AskedRequest, visitor: Visitor | undefined): OwnAnswer {
    const id = new URL(target, 'http://here').searchParams.get('key');
    const key = method === 'POST' && id !== null ? this.keys.get(id) : undefined;
    const app = headerOf(headers, 'origin');
    const forTheApp: HeaderLines = [
      ['cache-control', 'no-store'],
      ...(app === undefined ? [] : [['access-control-allow-origin', app], ['access-control-allow-credentials', 'true'], ['vary', 'origin']] as const),
    ];
    if (id === null && visitor) return { status: 200, headers: forTheApp, body: '' };
    if (id === null || key?.gate !== gate || key.until < this.deps.clockNow()) return { status: 403, headers: forTheApp, body: 'This key is no longer good.' };
    this.keys.delete(id);
    const isKnown = visitor?.address === key.address && isSameLogin(visitor.login, key.login);
    return { status: 200, headers: isKnown ? forTheApp : [...forTheApp, ['set-cookie', this.cookieOf(this.admit(key))]], body: '' };
  }

  private admit({ gate, login, address }: Key): { readonly id: string; readonly address: string } {
    const id = secret();
    const end = new AbortController();
    this.visitors.set(id, { gate, login, address, end });
    end.signal.addEventListener('abort', this.whenSignedOut(login, () => end.abort()), { once: true });
    end.signal.addEventListener('abort', () => this.visitors.delete(id), { once: true });
    return { id, address };
  }

  private cookieOf({ id, address }: { readonly id: string; readonly address: string }): string {
    const url = new URL(address);
    return `${COOKIE}${portOf(url)}=${id}; Path=/; HttpOnly; SameSite=Strict${url.protocol === 'https:' ? '; Secure' : ''}`;
  }

  /** Where everything that hangs on a sign-in is told that it has ended. The function it returns takes this out again. */
  private whenSignedOut({ principal, cookieId, relayCode }: CallLogin, close: () => void): () => void {
    const { activeCookieWsClosers: closers, activeDeviceWsEntries: devices, activeRelayCodeWsEntries: codes } = this.deps.auth;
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
    const origin = headerOf(headers, 'origin');
    if (origin !== undefined) return origin !== new URL(address).origin;
    const site = headerOf(headers, 'sec-fetch-site');
    return (site === 'same-site' || site === 'cross-site') && headerOf(headers, 'sec-fetch-mode') !== 'navigate';
  }

  private passOn(visitor: Visitor, { headers }: AskedRequest): PassedOn {
    const { server } = visitor.gate;
    const { computer } = this.deps;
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
          const isHere = portOf(to) === server.port && ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(to.hostname);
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
    };
  }
}

const isSameLogin = (one: CallLogin, other: CallLogin): boolean =>
  one.cookieId === other.cookieId && one.rawToken === other.rawToken && one.relayCode === other.relayCode && toPrincipalKey(one.principal) === toPrincipalKey(other.principal);
