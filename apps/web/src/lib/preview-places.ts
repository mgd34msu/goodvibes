/**
 * Where a browser can't go to a dev server itself, over a relay or from the page of another computer, the page of the dev
 * server gets an address of the computer that this app came from. A service worker answers there (`apps/web/public/preview`),
 * and hands to this window all that the page asks for. It goes over the connection of this app, and back the same way.
 */
import { isRefused, type GoodVibesClient } from '@goodvibes/client-runtime';
import { PREVIEW_CLOSED_HEADER, type Pipe } from '@goodvibes/contracts/pipes';
import { bootstrapLocalLoopbackSessionDetailed, getAppBasePath, isLoopbackBrowserOrigin } from './desktop-bridge.ts';
import { PAGE_ADDRESS } from './pooled-machines.ts';
import { CloudflareAsksError, isAnswered, letIn, PreviewNotReachedError, REPORT_WITHIN_MS, type OpenedPreview } from './preview-from-elsewhere.ts';
import { PreviewLine } from './preview-line.ts';
import { openSocket, request, type AnswerHead, type HeaderList } from './preview-requests.ts';
import { readPairings } from './relay-pairings.ts';
import { safeGetLocalStorage, safeGetSessionStorage, safeSetLocalStorage, safeSetSessionStorage } from './safe-browser.ts';
import { freeCookie } from './sign-out.ts';
import { unwrapStepUpRawClient } from './step-up-rpc.ts';

const PLACES_KEY = 'gv_preview_places';
/** So many are there for previews that are opened while the computer of this app can't be reached. */
const AHEAD = 3;
/** How `frame.js` and this talk with each other. */
const VERSION = 1;
const FRAME_PATH = '/.goodvibes/frame';
const ANSWER_WITHIN_MS = 8_000;
/** The worker asks again at once. A page that is gone doesn't. */
const ASKED_AGAIN_WITHIN_MS = 60_000;
const TRIES = 3;
/** What a browser says on the sockets of a page that it leaves. */
const PAGE_LEFT = 1001;

interface KeptPlace {
  readonly nth: number;
  readonly address: string;
  /** The dev server whose page has stored something there. */
  readonly owner?: string | undefined;
  readonly usedAt: number;
}

function keptPlaces(): readonly KeptPlace[] {
  try {
    const kept: unknown = JSON.parse(safeGetLocalStorage(PLACES_KEY) ?? '[]');
    return Array.isArray(kept) ? kept.filter((one: Partial<KeptPlace> | null) => typeof one?.nth === 'number' && typeof one.address === 'string') as KeptPlace[] : [];
  } catch {
    return [];
  }
}

/** A dev server has one of them. The browser can have deleted what was at the one before. */
function keepPlace(place: KeptPlace): void {
  const others = keptPlaces().filter(({ nth }) => nth !== place.nth)
    .map(({ owner, ...one }) => (owner === undefined || owner === place.owner ? one : { ...one, owner }));
  safeSetLocalStorage(PLACES_KEY, JSON.stringify([...others, place]));
}

class NotSignedInError extends Error {}

/** Asks the computer that this page came from, whichever one the app is connected to. */
async function askOwn<T>(method: string, params: Record<string, unknown>): Promise<T> {
  const ask = async (): Promise<Response> => {
    const own = (await readPairings()).find(({ environmentId }) => environmentId === PAGE_ADDRESS);
    return await fetch(`${getAppBasePath()}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(own ? { authorization: `Bearer ${own.token}` } : {}) },
      body: JSON.stringify({ method, params }),
      signal: AbortSignal.timeout(ANSWER_WITHIN_MS),
    });
  };
  let answer = await ask();
  if (answer.status === 401 && await freeCookie() && (await bootstrapLocalLoopbackSessionDetailed({ preferFreshNonce: true })).ok) answer = await ask();
  if (answer.status === 401) throw new NotSignedInError(`This browser is not signed in at ${location.host}, where this page is from. The page of the preview gets its address from there, so sign in there once.`);
  const said = await answer.json().catch(() => undefined) as { readonly ok: boolean; readonly code?: string; readonly message?: string; readonly result: T } | undefined;
  if (!said?.ok) throw Object.assign(new Error(said?.message ?? `${location.host} gave no address for this preview.`), { code: said?.code });
  return said.result;
}

interface GivenPlace extends Pick<OpenedPreview, 'atCloudflare'> {
  readonly address?: string | undefined;
}

/** This page can have been paired over a relay alone. Then its own computer is most likely the one that `client` leads to. */
async function askForPlace(client: GoodVibesClient, nth: number, isAhead: boolean): Promise<GivenPlace> {
  const params = { at: location.origin, nth, ...(isAhead ? { isAhead } : {}) };
  try {
    return await askOwn('preview.place', params);
  } catch (err) {
    // Another computer has no address to give for this page. A port of its own `localhost` it would have.
    if (!(err instanceof NotSignedInError) || isLoopbackBrowserOrigin()) throw err;
    return await unwrapStepUpRawClient(client).call<GivenPlace>('preview.place', params).catch(() => { throw err; });
  }
}

export interface FrameSays {
  readonly kind: 'here' | 'ready' | 'failed' | 'taken' | 'again';
  readonly owner?: string | undefined;
  readonly version?: number | undefined;
  readonly why?: string | undefined;
  /** Where the page in it is. */
  readonly at?: string | undefined;
}

/** What a frame at a preview address says, and not the page in it. */
const frameSays = (data: unknown): FrameSays | undefined => (data as { readonly goodvibesFrame?: FrameSays } | null)?.goodvibesFrame;

/** By address. What this browser has it keeps for as long as this page is open. */
const seen = new Map<string, number>();

/** The version of what answers at this address, also when only this browser has it. The browser also looks for a newer one. */
async function lookAt(address: string, signal: AbortSignal): Promise<number | undefined> {
  const known = seen.get(address);
  if (known !== undefined) return known;
  const frame = document.createElement('iframe');
  const done = new AbortController();
  frame.hidden = true;
  frame.src = address + FRAME_PATH;
  try {
    const version = await new Promise<number | undefined>((resolve, reject) => {
      let isHere = false;
      signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true, signal: done.signal });
      // The first time the worker has to come here, which takes as long as the line needs.
      const silence = setTimeout(() => { if (!isHere) resolve(undefined); }, ANSWER_WITHIN_MS);
      done.signal.addEventListener('abort', () => clearTimeout(silence), { once: true });
      addEventListener('message', ({ source, data }: MessageEvent) => {
        const said = source === frame.contentWindow ? frameSays(data) : undefined;
        if (!said) return;
        isHere = true;
        if (said.kind === 'ready') resolve(said.version);
        if (said.kind === 'failed') reject(new Error(`This browser can’t show a preview from another computer: ${said.why ?? ''}`));
      }, { signal: done.signal });
      // Something else is there in its place, or only the page of the browser that says so.
      frame.addEventListener('load', () => { setTimeout(() => { if (!isHere) resolve(undefined); }, REPORT_WITHIN_MS); }, { signal: done.signal });
      document.body.append(frame);
    });
    if (version !== undefined) seen.set(address, version);
    return version;
  } finally {
    done.abort();
    frame.remove();
  }
}

const lockOf = (address: string): string => `gv_preview:${address}`;

/** First the ones that nobody has used for longest, and last those that another window shows now. */
async function longestUnused(places: readonly KeptPlace[]): Promise<readonly KeptPlace[]> {
  const { held = [] } = await navigator.locks.query();
  const isShown = ({ address }: KeptPlace): boolean => held.some(({ name }) => name === lockOf(address));
  return places.toSorted((one, other) => Number(isShown(one)) - Number(isShown(other)) || one.usedAt - other.usedAt);
}

/** The place that `owner` has, or one that nobody has. On this computer there is always another one. */
async function chosenPlace(owner: string, not: readonly number[]): Promise<Pick<KeptPlace, 'nth'> & Partial<KeptPlace>> {
  const all = keptPlaces().filter(({ nth }) => !not.includes(nth));
  const own = all.find((one) => one.owner === owner) ?? all.find((one) => one.owner === undefined);
  if (own) return own;
  const free = Array.from({ length: all.length + not.length + 1 }, (_, nth) => nth).find((nth) => !not.includes(nth) && !all.some((one) => one.nth === nth))!;
  return isLoopbackBrowserOrigin() || all.length < AHEAD ? { nth: free } : (await longestUnused(all))[0]!;
}

const OVER_HTTP = 'This page is open over http, and there a browser can’t show a preview from another computer. Open GoodVibes over https, which Tailscale and Cloudflare can give it, or use the desktop app.';
const nothingKept = (): string => `A browser keeps a small part of GoodVibes for previews from another computer. This one doesn’t have it, or has deleted it, and ${location.host} can’t be reached right now to get it again. Open GoodVibes once where ${location.host} can be reached. After that, previews open from anywhere.`;
const otherVersion = (): string => `What this browser keeps of GoodVibes for previews is from another version. Open GoodVibes once where ${location.host} can be reached, and load it again there. The browser then gets the new one.`;

async function placeFor(client: GoodVibesClient, owner: string, not: readonly number[], signal: AbortSignal): Promise<KeptPlace> {
  if (!globalThis.isSecureContext) throw new Error(OVER_HTTP);
  let { nth, address } = await chosenPlace(owner, not);
  // On this computer another program can have the port by now, and there it is quick to ask.
  if (isLoopbackBrowserOrigin()) address = undefined;
  let version = address === undefined ? undefined : await lookAt(address, signal);
  if (version === undefined) {
    const given = await askForPlace(client, nth, false).catch((err: unknown) => {
      signal.throwIfAborted();
      if (err instanceof TypeError || (err instanceof DOMException && err.name === 'TimeoutError')) return undefined;
      throw err;
    });
    if (given) {
      address = given.address!;
      version = await lookAt(address, signal);
      if (version === undefined) {
        const opened: OpenedPreview = { address, openPath: '', port: Number(new URL(address).port) || 443, computer: location.hostname, atCloudflare: given.atCloudflare };
        const isAsked = given.atCloudflare !== undefined && await isAnswered(address, signal);
        throw isAsked ? new CloudflareAsksError(opened) : new PreviewNotReachedError(opened);
      }
    } else {
      // Away from there any other one will do that this browser still has.
      for (const other of await longestUnused(keptPlaces().filter((one) => one.nth !== nth && !not.includes(one.nth)))) {
        version = await lookAt(other.address, signal);
        if (version === undefined) continue;
        ({ nth, address } = other);
        break;
      }
      if (version === undefined) throw new Error(nothingKept());
    }
  }
  if (version !== VERSION) throw new Error(otherVersion());
  const place: KeptPlace = { nth, address: address!, owner, usedAt: Date.now() };
  keepPlace(place);
  return place;
}

/**
 * Has this browser keep some places, for an app that is opened over https where its computer can be reached, and then used
 * elsewhere over a relay. Also has it look for the newest version of them.
 */
export async function keepPlaces(client: GoodVibesClient, signal: AbortSignal): Promise<void> {
  if (!('serviceWorker' in navigator)) return;
  if (!(await readPairings()).some((pairing) => 'relay' in pairing)) return;
  for (let nth = 0; nth < AHEAD; nth += 1) {
    const { address } = await askForPlace(client, nth, true);
    if (address === undefined) return;
    // One that was opened just now can take a moment.
    let version: number | undefined;
    for (let tries = 0; version === undefined && tries < TRIES; tries += 1) version = await lookAt(address, signal);
    if (version !== undefined && keptPlaces().find((one) => one.nth === nth)?.address !== address) keepPlace({ nth, address, usedAt: 0 });
  }
}

/** What the page asks for, as its worker says it. */
interface Asked {
  readonly method: string;
  /** With what is asked for. */
  readonly path: string;
  readonly mode: string;
  readonly destination: string;
  readonly referrer: string;
  readonly headers: HeaderList;
  readonly body?: ArrayBuffer | undefined;
  readonly cookie: string;
}

interface AskedSocket {
  /** The page it ends with. */
  readonly page: string;
  readonly path: string;
  readonly protocols: readonly string[];
  readonly cookie: string;
}

interface FromFrame {
  readonly id: string;
  readonly asked?: Asked | undefined;
  readonly again?: string | undefined;
  readonly socket?: AskedSocket | undefined;
  readonly left?: string | undefined;
  readonly kept?: number | undefined;
}

/** One request of the page. Its worker can leave, and come back for the answer. */
class Answering {
  pipe: Pipe | undefined;
  isStopped = false;
  hasHead = false;
  /** The browser was sent elsewhere for the answer. */
  isLate = false;
  private port: MessagePort | undefined;
  private unsaid: { readonly message: object; readonly passed: Transferable[] }[] = [];
  private waiting: ReturnType<typeof setTimeout> | undefined;

  /** `left` hears that the worker comes back, or that this has waited for it in vain. */
  constructor(readonly asked: Asked, port: MessagePort, private readonly left: (isInVain: boolean) => void) {
    this.goOn(port);
  }

  goOn(port: MessagePort): void {
    clearTimeout(this.waiting);
    this.port = port;
    port.onmessage = ({ data }: MessageEvent<{ readonly took?: number; readonly stop?: true; readonly later?: true }>) => {
      if (this.port !== port) return;
      if (data.took !== undefined) this.pipe?.took(data.took);
      if (data.stop) this.stop();
      // An answer that is on its way there is not one for later.
      if (data.later && !this.hasHead) {
        this.isLate = true;
        this.leave({ isLater: true });
      }
    };
    for (const { message, passed } of this.unsaid.splice(0)) port.postMessage(message, passed);
  }

  /** The page, and what else is there, has to have the address that was asked for. */
  get isForItsPath(): boolean {
    return this.isLate && this.hasHead && this.asked.method === 'GET';
  }

  /** The port hears this head, and the next one all that follows. */
  leave(head: object): void {
    this.port?.postMessage({ head });
    this.port = undefined;
    this.left(false);
    clearTimeout(this.waiting);
    this.waiting = setTimeout(() => {
      this.stop();
      this.left(true);
    }, ASKED_AGAIN_WITHIN_MS);
  }

  say(message: object, passed: Transferable[] = []): void {
    if (this.port) this.port.postMessage(message, passed);
    else this.unsaid.push({ message, passed });
  }

  get hasPort(): boolean {
    return this.port !== undefined;
  }

  stop(): void {
    this.isStopped = true;
    this.pipe?.break();
  }
}

/** The cookies with which previews have let this app in. */
const cookies = new WeakMap<GoodVibesClient, Map<string, string>>();

const NOT_FROM_THE_WORKER: ReadonlySet<string> = new Set(['host', 'cookie', 'connection', 'content-length', 'accept-encoding']);
const valueOf = ({ headers }: AnswerHead, name: string): string | undefined => headers.find(([one]) => one.toLowerCase() === name)?.[1];

export class PlacedPreview {
  private readonly line: PreviewLine;
  private readonly letInTo: Map<string, string>;
  private pipe = '';
  private path = '/';
  private lettingIn: Promise<unknown> = Promise.resolve();
  /** Requests whose worker has left, by the name it has given them. */
  private readonly later = new Map<string, Answering>();
  /** Those of them that the browser asks for once more by their path. */
  private readonly byPath = new Map<string, Answering>();
  private noted = 0;
  private readonly noting = new Map<number, () => void>();
  /** The pages that have sockets. */
  private readonly pages = new Map<string, AbortController>();

  /** `closed` hears that the preview doesn't let this app in any more. */
  constructor(private readonly client: GoodVibesClient, readonly address: string, private readonly owner: string, private readonly closed: () => void, end: AbortSignal) {
    this.line = new PreviewLine(client);
    this.letInTo = cookies.get(client) ?? new Map<string, string>();
    cookies.set(client, this.letInTo);
    end.addEventListener('abort', () => this.line.close(), { once: true });
    void navigator.locks.request(lockOf(address), { mode: 'shared' }, () => new Promise<void>((resolve) => {
      if (end.aborted) resolve();
      end.addEventListener('abort', () => resolve(), { once: true });
    }));
    addEventListener('message', ({ source, origin, data }: MessageEvent) => {
      const said = origin === address ? frameSays(data) : undefined;
      if (said?.kind === 'ready' && said.owner === owner) this.fill(source as Window);
    }, { signal: end });
  }

  get frameAt(): string {
    return `${this.address}${FRAME_PATH}?${new URLSearchParams({ for: this.owner }).toString()}`;
  }

  /** What the next frame begins with. */
  show(path: string): void {
    this.path = path;
  }

  /** Lets this app in. The page asks for nothing before. */
  letIn(from: Pick<GoodVibesClient, 'call'>, server: string, failed: PreviewNotReachedError | undefined, isPressed: boolean, signal: AbortSignal): Promise<OpenedPreview> {
    const letting = letIn(this.client, from, server, { at: this.address, carry: (pipe) => { this.pipe = pipe; }, ask: (opened) => this.isLetIn(opened, signal) }, failed, isPressed, signal);
    this.lettingIn = letting.catch(() => {});
    this.again = () => this.letIn(unwrapStepUpRawClient(this.client), server, undefined, false, signal);
    return letting;
  }

  private again: (() => Promise<unknown>) | undefined;
  private renewing: Promise<void> | undefined;

  /** After the other computer has started again it doesn't know this app any more. */
  private renew(): Promise<void> {
    return this.renewing ??= (async () => {
      try {
        await this.again?.();
      } catch {
        // Then it is up to the person.
        this.closed();
      }
    })().finally(() => { this.renewing = undefined; });
  }

  private async isLetIn(opened: OpenedPreview, signal: AbortSignal): Promise<boolean> {
    const pipes = await this.line.pipes().catch((err: unknown) => { throw signal.aborted ? err : new PreviewNotReachedError(opened); });
    const head = await new Promise<AnswerHead | undefined>((resolve) => {
      const pipe = request(pipes, opened.pipe!, 'POST', opened.openPath, this.headersFor(''), undefined, {
        onHead: resolve,
        onData: (bytes) => pipe.took(bytes.byteLength),
        onEnd: () => resolve(undefined),
        onBroken: () => resolve(undefined),
      });
      signal.addEventListener('abort', () => pipe.break(), { once: true });
    });
    signal.throwIfAborted();
    if (!head) throw new PreviewNotReachedError(opened);
    const given = head.headers.flatMap(([name, value]) => (name.toLowerCase() === 'set-cookie' ? /^gv_preview_\d+=[^;]+/.exec(value) ?? [] : []))[0];
    if (given !== undefined) this.letInTo.set(this.key, given);
    return head.status === 200;
  }

  private get key(): string {
    return `${this.address} ${this.owner}`;
  }

  /** A frame is ready: from here on it is one with this window. */
  private fill(frame: Window): void {
    // The one before is gone, whether it could still say so or not.
    for (const page of [...this.pages.keys()]) this.leave(page);
    const { port1: here, port2: there } = new MessageChannel();
    here.onmessage = ({ data, ports: [port] }: MessageEvent<FromFrame>) => {
      if (data.kept !== undefined) this.noting.get(data.kept)?.();
      else if (data.left !== undefined) this.leave(data.left);
      else if (data.socket) void this.openSocket(data.socket, port!);
      else if (data.again !== undefined) this.goOn(data.again, port!);
      else if (data.asked) this.answer(data.id, data.asked, port!, here);
    };
    const isNewInTab = safeGetSessionStorage(lockOf(this.address)) !== this.owner;
    if (isNewInTab) safeSetSessionStorage(lockOf(this.address), this.owner);
    frame.postMessage({ goodvibesOpen: { path: this.path, isNewInTab } }, this.address, [there]);
  }

  private goOn(id: string, port: MessagePort): void {
    const answering = this.later.get(id);
    this.later.delete(id);
    if (!answering) {
      port.postMessage({ isBroken: true });
      return;
    }
    // Before the rest is said.
    if (answering.isForItsPath) this.sendToItsPath(answering, port);
    else answering.goOn(port);
  }

  private sendToItsPath(answering: Answering, port?: MessagePort): void {
    const { path } = answering.asked;
    this.byPath.set(path, answering);
    const head = { status: 303, headers: [['location', path]] };
    if (port) port.postMessage({ head });
    else answering.leave(head);
  }

  private answer(id: string, asked: Asked, port: MessagePort, frame: MessagePort): void {
    const known = asked.method === 'GET' ? this.byPath.get(asked.path) : undefined;
    if (known) {
      this.byPath.delete(asked.path);
      return known.goOn(port);
    }
    const answering: Answering = new Answering(asked, port, (isInVain) => {
      if (!isInVain && !answering.hasHead) this.later.set(id, answering);
      if (!isInVain) return;
      this.later.delete(id);
      if (this.byPath.get(asked.path) === answering) this.byPath.delete(asked.path);
    });
    const onHead = async (head: AnswerHead): Promise<void> => {
      const { pathname } = new URL(asked.path, this.address);
      const set = head.headers.flatMap(([name, value]) => (name.toLowerCase() === 'set-cookie' ? [value] : []));
      if (set.length > 0) await this.noteCookies(set, pathname, frame);
      answering.hasHead = true;
      if (answering.isForItsPath && answering.hasPort) this.sendToItsPath(answering);
      answering.say({ head: { status: head.status, headers: head.headers.filter(([name]) => name.toLowerCase() !== 'set-cookie') } });
    };
    void this.run(answering, onHead).catch(() => answering.say({ isBroken: true }));
  }

  /** The page sees an answer only when its cookies are there. */
  private async noteCookies(set: readonly string[], path: string, frame: MessagePort): Promise<void> {
    const nth = this.noted += 1;
    await new Promise<void>((resolve) => {
      this.noting.set(nth, resolve);
      frame.postMessage({ cookies: set, path, nth });
    });
    this.noting.delete(nth);
  }

  private headersFor(cookie: string): HeaderList {
    const cookies = [this.letInTo.get(this.key), cookie].filter(Boolean).join('; ');
    return [['host', new URL(this.address).host], ['user-agent', navigator.userAgent], ...(cookies === '' ? [] : [['cookie', cookies] as const])];
  }

  /** As a browser asks. Once more where the preview had closed, or the connection broke before anything has come. */
  private async run(answering: Answering, onHead: (head: AnswerHead) => Promise<void>): Promise<void> {
    const { method, path, mode, destination, referrer, headers, body } = answering.asked;
    const isReading = method === 'GET' || method === 'HEAD';
    // It makes sure of what stands in it.
    const more = new Headers(headers.filter(([name]) => !NOT_FROM_THE_WORKER.has(name.toLowerCase())) as [string, string][]);
    if (!more.has('accept-language')) more.set('accept-language', navigator.languages.join(','));
    more.set('sec-fetch-site', 'same-origin');
    more.set('sec-fetch-mode', mode);
    more.set('sec-fetch-dest', destination || 'empty');
    if (!isReading) more.set('origin', this.address);
    if (referrer.startsWith(`${this.address}/`)) more.set('referer', referrer);
    const { pathname, search } = new URL(path, this.address);
    for (let tries = 1; ; tries += 1) {
      await this.lettingIn;
      const pipes = await this.line.pipes();
      if (answering.isStopped) return;
      const isDone = await new Promise<boolean>((resolve) => {
        let isClosed = false;
        /** What follows the head waits for it. */
        let said = Promise.resolve();
        const then = (work: () => void): void => { said = said.then(work); };
        const pipe = answering.pipe = request(pipes, this.pipe, method, pathname + search, [...this.headersFor(answering.asked.cookie), ...more], body && new Uint8Array(body), {
          onHead: (head) => {
            isClosed = valueOf(head, PREVIEW_CLOSED_HEADER) !== undefined && tries < TRIES;
            if (isClosed) pipe.break();
            else said = onHead(head);
            if (isClosed) resolve(false);
          },
          onData: (bytes) => {
            if (isClosed) return;
            const piece = bytes.slice();
            then(() => answering.say({ piece }, [piece.buffer]));
          },
          onEnd: () => {
            then(() => answering.say({}));
            resolve(true);
          },
          onBroken: () => {
            if (isClosed) return;
            const mayAskAgain = !answering.hasHead && isReading && !answering.isStopped && tries < TRIES;
            if (!mayAskAgain) then(() => answering.say({ isBroken: true }));
            resolve(!mayAskAgain);
          },
        });
      });
      if (isDone) return;
      await this.renew();
    }
  }

  private leave(page: string): void {
    this.pages.get(page)?.abort();
    this.pages.delete(page);
  }

  private async openSocket(asked: AskedSocket, port: MessagePort): Promise<void> {
    const page = this.pages.get(asked.page) ?? new AbortController();
    this.pages.set(asked.page, page);
    const { signal } = page;
    const close = (code: number, reason: string, isFailed: boolean): void => port.postMessage({ closed: { code, reason, wasClean: !isFailed, isFailed } });
    try {
      await this.lettingIn;
      const { pathname, search } = new URL(asked.path, this.address);
      const pipes = await this.line.pipes();
      if (signal.aborted) return;
      const leave = (): void => socket.close(PAGE_LEFT);
      const socket = openSocket(pipes, this.pipe, pathname + search, asked.protocols, [...this.headersFor(asked.cookie), ['origin', this.address]], {
        onOpen: (protocol) => port.postMessage({ opened: { protocol } }),
        onMessage: (message) => port.postMessage({ message }, typeof message === 'string' ? [] : [message]),
        onClose: (code, reason, isFailed) => {
          signal.removeEventListener('abort', leave);
          close(code, reason, isFailed);
          // The next one finds this app let in.
          if (isFailed && !signal.aborted) void this.renew();
        },
      });
      signal.addEventListener('abort', leave, { once: true });
      port.onmessage = ({ data }: MessageEvent<{ readonly message?: string | ArrayBuffer; readonly close?: { readonly code?: number; readonly reason: string } }>) => {
        if (data.close) socket.close(data.close.code, data.close.reason);
        else if (data.message !== undefined) socket.send(data.message);
      };
    } catch {
      close(1006, '', true);
    }
  }
}

/** The one that is shown until this signal ends. */
const shown = new WeakMap<AbortSignal, { readonly nth: number; readonly place: PlacedPreview; readonly over: AbortController }>();

/** As `letIn`, at an address of this browser that is held until `end`. */
export async function letInAtPlace(
  client: GoodVibesClient, from: Pick<GoodVibesClient, 'call'>, server: string,
  failed: PreviewNotReachedError | undefined, isPressed: boolean, signal: AbortSignal, end: AbortSignal, closed: () => void,
): Promise<OpenedPreview & { readonly place: PlacedPreview }> {
  const owner = `${client.getState().serviceId ?? ''} ${server}`;
  for (const not: number[] = [];;) {
    let here = shown.get(end);
    if (!here) {
      const { nth, address } = await placeFor(client, owner, not, signal);
      signal.throwIfAborted();
      const over = new AbortController();
      here = { nth, over, place: new PlacedPreview(client, address, owner, closed, AbortSignal.any([end, over.signal])) };
      shown.set(end, here);
    }
    const { nth, over, place } = here;
    try {
      return { ...await place.letIn(from, server, failed?.opened.pipe === undefined ? undefined : failed, isPressed, signal), place };
    } catch (err) {
      if (!isRefused(err, 'PORT_NOT_POSSIBLE')) throw err;
      not.push(nth);
      over.abort();
      shown.delete(end);
    }
  }
}
