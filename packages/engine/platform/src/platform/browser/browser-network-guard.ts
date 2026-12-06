import type { BrowserContext, Page, Route, WebSocketRoute } from 'playwright-core';
import { checkDestination, createHostAdmission, DestinationRefusedError, pinnedFetch, type ResolvedAddressRange } from '../runtime/network/destination.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { UntrustedEffectError, type BrowserEngineOptions } from './browser-engine-contract.js';
import { BrowserSessionError } from './browser-sessions.js';
import type { UntrustedContentPort } from './browser-types.js';

/**
 * The Playwright abort code for a pinned fetch that failed, from its error
 * code (on the error or its cause): refused, unreachable, timed out, or any
 * other failure (TLS included), so the page sees the network failure it had.
 */
function pinnedFailureAbortCode(error: unknown): 'connectionrefused' | 'addressunreachable' | 'timedout' | 'failed' {
  for (const holder of [error, error instanceof Error ? error.cause : undefined]) {
    if (holder instanceof Error && holder.name === 'TimeoutError') return 'timedout';
    const code = typeof holder === 'object' && holder !== null ? (holder as { readonly code?: unknown }).code : undefined;
    if (typeof code !== 'string') continue;
    if (code === 'ECONNREFUSED' || code === 'ConnectionRefused') return 'connectionrefused';
    if (code === 'ENETUNREACH' || code === 'EHOSTUNREACH' || code === 'NetworkUnreachable' || code === 'HostUnreachable') return 'addressunreachable';
    if (code === 'ETIMEDOUT' || code === 'Timeout' || code === 'TimeoutError') return 'timedout';
  }
  return 'failed';
}

const PINNED_REQUEST_TIMEOUT_MS = 30_000;
const PINNED_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

async function readBoundedResponseBuffer(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.headers.has('transfer-encoding')) {
    const rawLength = response.headers.get('content-length')?.trim();
    if (rawLength && /^\d+$/.test(rawLength)) {
      const parsedLength = Number(rawLength);
      if (!Number.isSafeInteger(parsedLength) || parsedLength > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`Pinned browser response exceeded the ${maxBytes}-byte limit.`);
      }
    }
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new Error(`Pinned browser response exceeded the ${maxBytes}-byte limit.`);
    }
    return Buffer.from(bytes);
  }
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let completed = false;
  let cancelled = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        cancelled = true;
        await reader.cancel().catch(() => undefined);
        throw new Error(`Pinned browser response exceeded the ${maxBytes}-byte limit.`);
      }
      chunks.push(value);
    }
  } finally {
    if (!completed && !cancelled) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes);
}

/** No settings to read: no private host is listed as approved, so a private one needs the owner's approval. */
const NO_CONFIG = { get: (): unknown => undefined };

/** Headers the pinned fetch sets for itself (the written host, the body's length) or that belong to one connection. */
const PINNED_DROPPED_REQUEST_HEADERS: ReadonlySet<string> = new Set(['host', 'content-length', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection']);
/** The fetched body is handed over decoded and whole, so its encoding and framing headers no longer describe it. */
const PINNED_DROPPED_RESPONSE_HEADERS: ReadonlySet<string> = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'set-cookie']);

/** Ranges the owner may allow a page to reach (their own machine and network); metadata, link-local and reserved ranges never. */
const OWNER_APPROVABLE_RANGES: ReadonlySet<ResolvedAddressRange | 'scheme' | 'unresolved'> = new Set(['private', 'loopback', 'unique-local', 'shared']);

export interface BrowserNetworkGuardDeps {
  readonly untrusted: UntrustedContentPort;
  readonly options: BrowserEngineOptions;
  readonly requireOutwardEffectAllowed: (
    action: string,
    description: string,
    content?: Readonly<Record<string, string | undefined>>,
  ) => Promise<void>;
  readonly pinnedTimeoutMs?: number | undefined;
  readonly pinnedMaxResponseBytes?: number | undefined;
}

/**
 * Destination rules, local/private reach allowances, and per-context request
 * interception (including pinned fetch mode) for BrowserEngine.
 */
export class BrowserNetworkGuard {
  /**
   * Local or private origins a page was allowed to open, per session:page, so
   * reading that page again is not a new reach. Bound to the main-frame origin
   * they were allowed under: once the tab's main frame is seen on another
   * origin the allowance is gone, so a later page in the tab that redirects to
   * or frames the same local origin is checked again.
   */
  private readonly localReach = new Map<string, { readonly mainOrigin: string; readonly origins: Set<string> }>();
  /** Pages whose main-frame navigations are observed (in-process pages emit them; a host-backed page does not). */
  private readonly watchedPages = new WeakSet<Page>();
  /**
   * Each context's request guard, installed once and awaited by every page
   * action: one host admission per context (`createHostAdmission`, purpose
   * `browser-page`), so each host is resolved once for the context's life and
   * every request it makes (navigation, redirect, frame, subresource,
   * WebSocket) is held to the answer before it leaves.
   */
  private readonly contextGuards = new WeakMap<BrowserContext, Promise<void>>();
  /** Origins whose requests were refused, per session, reported with the next page result and then cleared. */
  private readonly blockedOrigins = new Map<string, Set<string>>();

  constructor(private readonly deps: BrowserNetworkGuardDeps) {}

  forgetSessionState(sessionId: string): void {
    this.blockedOrigins.delete(sessionId);
    for (const key of [...this.localReach.keys()]) if (key.startsWith(`${sessionId}:`)) this.localReach.delete(key);
  }

  forgetPageState(sessionId: string, pageId: string): void {
    this.localReach.delete(`${sessionId}:${pageId}`);
  }

  clearLocalReach(sessionId: string, pageId: string): void {
    this.localReach.delete(`${sessionId}:${pageId}`);
  }

  /**
   * Where a URL reaches, from the destination owner (runtime/network/destination.ts):
   * the host is resolved and every answer checked, so a name that resolves to
   * a private or metadata address is caught before the browser connects, not
   * only an address written as one. `public`: a host that may be reached (an
   * address on the public web, or a private host the owner lists in
   * `fetch.allowedPrivateHosts`). `local`: a local file, or a private-network
   * or loopback host the owner may allow for this page. Anything else (a
   * link-local or cloud-metadata address, a reserved range, a host that does
   * not resolve) is refused here.
   */
  private async navigationReach(url: string): Promise<'public' | 'local'> {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return 'public'; }
    if (parsed.protocol === 'file:') return 'local';
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'public';
    try {
      await checkDestination(parsed, 'browser-page', { config: this.deps.options.destinationConfig ?? NO_CONFIG, ...this.resolverOption() });
      return 'public';
    } catch (error) {
      if (error instanceof DestinationRefusedError && OWNER_APPROVABLE_RANGES.has(error.range)) return 'local';
      const origin = this.deps.untrusted.originOf(url);
      if (error instanceof DestinationRefusedError) {
        throw new BrowserSessionError(`${origin} is not opened: ${error.message.replace(/^Request blocked: /, '')}.`, `${error.next} Or ask the owner to open it in their own browser.`);
      }
      throw error;
    }
  }

  /**
   * Opening a local file or a private-network address reads it into the
   * conversation, so it is put through the same outward-effect check as a
   * submit: refused when this turn has read page content, unless the owner
   * approved it. Cloud metadata and link-local addresses are never opened.
   */
  async requireNavigationAllowed(url: string, page?: { readonly sessionId: string; readonly pageId: string; readonly mainOrigin: string }): Promise<string | null> {
    const reach = await this.navigationReach(url);
    if (reach === 'public') return null;
    const origin = this.deps.untrusted.originOf(url);
    if (page) {
      const allowed = this.localReach.get(`${page.sessionId}:${page.pageId}`);
      if (allowed?.mainOrigin === page.mainOrigin && allowed.origins.has(origin)) return origin;
    }
    await this.deps.requireOutwardEffectAllowed('browser.navigate-local', `open ${origin} (a local file or private-network address) in the browser`);
    if (page) this.rememberLocalReach(page.sessionId, page.pageId, page.mainOrigin, origin);
    return origin;
  }

  /**
   * Hold every request of a browser context to the destination rule before it
   * leaves: navigations, redirects, frames, subresources and WebSockets. A
   * request to a refused host is aborted and its origin reported with the next
   * page result; a private or loopback origin the owner allowed for a page of
   * this session (`localReach`) goes through.
   */
  private guardContextRequests(sessionId: string, page: Page): Promise<void> {
    // A page whose requests cannot be held is refused, launched or attached: nothing runs in it unchecked.
    const unguardable = (reason: string): Promise<never> => Promise.reject(new BrowserSessionError(
      `This browser's requests cannot be held to the destination rule (${reason}), so it is not used.`,
      'Use action:"launch" to open a browser this agent starts, or attach to a Chromium-based browser over its debugging port.'));
    let context: BrowserContext;
    try { context = page.context(); } catch (error) { return unguardable(error instanceof Error ? error.message : String(error)); }
    if (typeof (context as { route?: unknown }).route !== 'function') return unguardable('the connection offers no request interception');
    const installing = this.contextGuards.get(context);
    if (installing) return installing;
    const config = this.deps.options.destinationConfig ?? NO_CONFIG;
    const admit = createHostAdmission('browser-page', config, this.resolverOption());
    const block = (url: string): void => {
      const origin = this.deps.untrusted.originOf(url.replace(/^ws/, 'http'));
      const blocked = this.blockedOrigins.get(sessionId) ?? new Set<string>();
      blocked.add(origin);
      this.blockedOrigins.set(sessionId, blocked);
    };
    const allowed = async (url: string): Promise<boolean> => {
      let parsed: URL;
      try { parsed = new URL(url); } catch { return true; }
      const scheme = parsed.protocol;
      if (scheme !== 'http:' && scheme !== 'https:' && scheme !== 'ws:' && scheme !== 'wss:') return true;
      const verdict = await admit(parsed.hostname);
      if (verdict === 'allowed') return true;
      const origin = this.deps.untrusted.originOf(url.replace(/^ws/, 'http'));
      if (OWNER_APPROVABLE_RANGES.has(verdict.range) && this.sessionAllowsOrigin(sessionId, origin)) return true;
      const blocked = this.blockedOrigins.get(sessionId) ?? new Set<string>();
      blocked.add(origin);
      this.blockedOrigins.set(sessionId, blocked);
      return false;
    };
    // browser.network.pinned, read when the context is first guarded: every
    // HTTP request is resolved and checked afresh and fetched by this process
    // from the address that passed, so the browser never resolves a name itself.
    const pinned = config.get('browser.network.pinned') === true;
    const requests = context.route('**/*', async (route: Route) => {
      try {
        if (pinned && await this.fulfilPinned(sessionId, route, config, block)) return;
        if (await allowed(route.request().url())) await route.continue();
        else await route.abort('blockedbyclient');
      } catch {
        // The page or context went away while the request was held, or the
        // request could not be handled: it is never left held. An abort that
        // fails too means the page is gone or the request was already answered.
        await route.abort('failed').catch(() => {});
      }
    });
    const sockets = context.routeWebSocket(/.*/, async (socket: WebSocketRoute) => {
      try {
        if (await allowed(socket.url())) socket.connectToServer();
        else await socket.close({ code: 1008, reason: 'blocked by the browser destination rule' });
      } catch {
        // The page or context went away while the connection was held.
      }
    }).catch(() => { /* a context that cannot intercept WebSockets still has its HTTP requests held */ });
    // A context whose requests cannot be held is refused: nothing runs in it unchecked.
    const guarded = Promise.all([requests, sockets]).then(() => undefined, (error: unknown) => {
      this.contextGuards.delete(context);
      throw new BrowserSessionError(`The browser's requests could not be held to the destination rule, so nothing is opened (${error instanceof Error ? error.message : String(error)}).`, 'Close the browser session and start a new one.');
    });
    this.contextGuards.set(context, guarded);
    return guarded;
  }

  private resolverOption(): { readonly resolver?: NonNullable<BrowserEngineOptions['destinationResolver']> } {
    return this.deps.options.destinationResolver ? { resolver: this.deps.options.destinationResolver } : {};
  }

  /**
   * Pinned mode for one HTTP request: resolve and check the host now
   * (`checkDestination`, purpose `browser-page`), fetch the request from the
   * address that passed (`pinnedFetch`, the connection `egress` makes; TLS
   * still checks the written name), and hand the answer to the page. A
   * redirect is handed back as it is, so the browser's next request comes
   * through here and is checked again. A refused host is aborted and
   * reported, except a private or loopback origin the owner allowed for a page
   * of this session, which the browser reaches itself. Returns false for a
   * request this mode leaves to the ordinary check (not http or https).
   */
  private async fulfilPinned(sessionId: string, route: Route, config: { get(key: string): unknown }, block: (url: string) => void): Promise<boolean> {
    const request = route.request();
    const url = request.url();
    let parsed: URL;
    try { parsed = new URL(url); } catch { return false; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    let checked: Awaited<ReturnType<typeof checkDestination>>;
    try {
      checked = await checkDestination(parsed, 'browser-page', { config, ...this.resolverOption() });
    } catch (error) {
      if (error instanceof DestinationRefusedError && OWNER_APPROVABLE_RANGES.has(error.range) && this.sessionAllowsOrigin(sessionId, this.deps.untrusted.originOf(url))) {
        await route.continue();
        return true;
      }
      block(url);
      await route.abort('blockedbyclient');
      return true;
    }
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers())) {
      if (!PINNED_DROPPED_REQUEST_HEADERS.has(name.toLowerCase())) headers[name] = value;
    }
    const body = request.postDataBuffer();
    const timeoutMs = this.deps.pinnedTimeoutMs ?? PINNED_REQUEST_TIMEOUT_MS;
    const maxResponseBytes = this.deps.pinnedMaxResponseBytes ?? PINNED_MAX_RESPONSE_BYTES;
    let response: Response;
    let answerBody: Buffer;
    try {
      response = await pinnedFetch(checked.url.toString(), {
        method: request.method(),
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
        ...(body ? { body: new Uint8Array(body) } : {}),
      }, checked.addresses);
      answerBody = await readBoundedResponseBuffer(response, maxResponseBytes);
    } catch (error) {
      // The host was reached for and failed (refused, unreachable, TLS, reset, oversized):
      // the page gets that network failure now, not a request held until it closes.
      const code = pinnedFailureAbortCode(error);
      logger.debug('Browser pinned request failed', { origin: this.deps.untrusted.originOf(url), abort: code, error: summarizeError(error) });
      await route.abort(code);
      return true;
    }
    const answered: Record<string, string> = {};
    response.headers.forEach((value, name) => { if (!PINNED_DROPPED_RESPONSE_HEADERS.has(name)) answered[name] = value; });
    const cookies = response.headers.getSetCookie();
    if (cookies.length > 0) answered['set-cookie'] = cookies.join('\n');
    await route.fulfill({ status: response.status, headers: answered, body: answerBody });
    return true;
  }

  /** Whether the owner allowed `origin` for any page of the session (a local page and what it loads). */
  private sessionAllowsOrigin(sessionId: string, origin: string): boolean {
    for (const [key, entry] of this.localReach) if (key.startsWith(`${sessionId}:`) && entry.origins.has(origin)) return true;
    return false;
  }

  /** The origins refused since the last report, once, for a page result. */
  takeBlockedOrigins(sessionId: string): { readonly blockedRequests?: readonly string[] } {
    const blocked = this.blockedOrigins.get(sessionId);
    if (!blocked || blocked.size === 0) return {};
    this.blockedOrigins.delete(sessionId);
    return { blockedRequests: [...blocked].sort() };
  }

  rememberLocalReach(sessionId: string, pageId: string, mainOrigin: string, origin: string | null): void {
    if (origin === null) return;
    const key = `${sessionId}:${pageId}`;
    const existing = this.localReach.get(key);
    const entry = existing?.mainOrigin === mainOrigin ? existing : { mainOrigin, origins: new Set<string>() };
    entry.origins.add(origin);
    this.localReach.set(key, entry);
  }

  /**
   * Records where a page's main frame is. An allowance granted under another
   * main-frame origin is dropped, so leaving an allowed local page and coming
   * back to it through another page is a new reach.
   */
  observeMainFrame(sessionId: string, pageId: string, mainUrl: string): string {
    const mainOrigin = this.deps.untrusted.originOf(mainUrl);
    const key = `${sessionId}:${pageId}`;
    if (this.localReach.get(key)?.mainOrigin !== mainOrigin) this.localReach.delete(key);
    return mainOrigin;
  }

  /** Observes every main-frame navigation of an in-process page, including ones between tool calls. */
  async watchMainFrame(sessionId: string, pageId: string, page: Page): Promise<void> {
    // The request guard is in place before anything this engine asks of the page.
    await this.guardContextRequests(sessionId, page);
    if (this.watchedPages.has(page)) return;
    this.watchedPages.add(page);
    page.on('framenavigated', (frame) => {
      if (frame.parentFrame() === null) this.observeMainFrame(sessionId, pageId, frame.url());
    });
  }

  /**
   * The same rule, applied to where the page actually is: after a redirect,
   * and before anything from the page is handed back. A pure string check for
   * a public address; the outward-effect decision only for a local one not
   * already allowed on this page under the same main-frame origin. `mainUrl`
   * is the page's own address when `url` is an embedded frame's.
   */
  async requireReadableAddress(sessionId: string, pageId: string, url: string, mainUrl: string = url): Promise<void> {
    const mainOrigin = this.observeMainFrame(sessionId, pageId, mainUrl);
    await this.requireNavigationAllowed(url, { sessionId, pageId, mainOrigin });
  }

  /** Whether an embedded frame's content may be returned; a refused frame is left out, not fatal. */
  async frameReadable(sessionId: string, pageId: string, mainUrl: string, url: string): Promise<boolean> {
    try {
      await this.requireReadableAddress(sessionId, pageId, url, mainUrl);
      return true;
    } catch (error) {
      if (error instanceof BrowserSessionError || error instanceof UntrustedEffectError) return false;
      throw error;
    }
  }
}
