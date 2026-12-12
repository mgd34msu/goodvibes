import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { pageContentBattery, pageSummaryBattery } from './batteries.ts';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpUrlResolved,
  assertSafeServiceBaseUrl,
  assertSafeServiceBaseUrlResolved,
  isRestrictedHost,
  readBoundedJsonStrict,
  readBoundedTextStream,
} from '@goodvibes/sandbox';

export type BrowserFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Network guard lifted from v3: blocks non-HTTP(S) schemes, embedded credentials, and loopback/private/metadata SSRF targets. */
export function assertSafeBrowserUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked unsafe browser URL scheme: ${parsed.protocol}`);
  }
  if (isRestrictedHost(parsed.hostname)) {
    throw new Error(`Blocked restricted metadata/internal host: ${parsed.hostname}`);
  }
  parsed.username = '';
  parsed.password = '';
  return parsed;
}

export interface BrowserPageSession {
  readonly pageId: string;
  readonly sessionId?: string | undefined;
  readonly url: string;
  readonly title: string;
  readonly textExcerpt: string;
  readonly backend: 'cdp' | 'fetch';
  readonly cdpWsUrl?: string | undefined;
  readonly updatedAt: number;
}

function stripTagBlocksLinear(html: string, tag: 'script' | 'style'): string {
  const lower = html.toLowerCase();
  const openNeedle = `<${tag}`;
  const closeNeedle = `</${tag}>`;
  let out = '';
  let pos = 0;
  while (pos < html.length) {
    const start = lower.indexOf(openNeedle, pos);
    if (start === -1) {
      out += html.slice(pos);
      break;
    }
    out += html.slice(pos, start);
    const end = lower.indexOf(closeNeedle, start + openNeedle.length);
    if (end === -1) break;
    pos = end + closeNeedle.length;
  }
  return out;
}

function extractTitleAndText(html: string): { title: string; text: string } {
  const lower = html.toLowerCase();
  let title = 'Untitled page';
  const tOpen = lower.indexOf('<title');
  if (tOpen !== -1) {
    const tGt = lower.indexOf('>', tOpen);
    const tClose = tGt !== -1 ? lower.indexOf('</title>', tGt + 1) : -1;
    if (tGt !== -1 && tClose !== -1) {
      const rawTitle = html.slice(tGt + 1, tClose).replace(/\s+/g, ' ').trim();
      if (rawTitle) title = redactLocalText(rawTitle).slice(0, 200);
    }
  }
  const noScripts = stripTagBlocksLinear(stripTagBlocksLinear(html, 'script'), 'style');
  const stripped = noScripts.replace(/<[^>]{0,2000}>/g, ' ').replace(/\s+/g, ' ').trim();
  return { title, text: redactLocalText(stripped.slice(0, 32 * 1024)) };
}

/** Lightweight Chrome DevTools Protocol (CDP) JSON-RPC client over WebSocket. */
export class CdpSessionClient {
  private nextId = 1;
  private ws: WebSocket | null = null;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(private readonly wsUrl: string) {}

  async connect(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error('CDP WebSocket connection timed out'));
      }, 8_000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        this.ws = ws;
        resolve();
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('CDP WebSocket connection failed'));
      });
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message?: string } };
          if (typeof msg.id === 'number') {
            const p = this.pending.get(msg.id);
            if (p) {
              this.pending.delete(msg.id);
              if (msg.error) p.reject(new Error(msg.error.message ?? 'CDP error'));
              else p.resolve(msg.result);
            }
          }
        } catch { /* ignore non-RPC event frames */ }
      });
      ws.addEventListener('close', () => {
        this.ws = null;
        for (const p of this.pending.values()) p.reject(new Error('CDP session closed'));
        this.pending.clear();
      });
    });
  }

  async send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    await this.connect();
    const id = this.nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP call "${method}" timed out`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve((v && typeof v === 'object' ? v : {}) as Record<string, unknown>); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws!.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = null;
  }
}

const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_OPEN_PAGES = 50;

export class BrowserController {
  private readonly pages = new Map<string, BrowserPageSession>();
  private readonly cdpClients = new Map<string, CdpSessionClient>();
  private readonly secretFilledPages = new Set<string>();
  private readonly cdpBaseUrl?: string | undefined;
  private readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  private readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  private readonly taintLedger?: UntrustedContentLedger | undefined;
  private readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;

  constructor(
    private readonly exposure?: ExposureTracker,
    private readonly fetchImpl: BrowserFetchLike = fetch,
    options?: {
      readonly cdpBaseUrl?: string | undefined;
      readonly secretResolver?: ((key: string) => string | undefined) | undefined;
      readonly secretValuesProvider?: (() => readonly string[]) | undefined;
      readonly taintLedger?: UntrustedContentLedger | undefined;
      readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
    },
  ) {
    const rawCdp = options?.cdpBaseUrl ?? process.env['GOODVIBES_BROWSER_CDP_URL'];
    this.cdpBaseUrl = rawCdp?.trim() ? assertSafeServiceBaseUrl(rawCdp, 'GOODVIBES_BROWSER_CDP_URL') : undefined;
    this.secretResolver = options?.secretResolver;
    this.secretValuesProvider = options?.secretValuesProvider;
    this.taintLedger = options?.taintLedger;
    this.judgmentPort = options?.judgmentPort;
  }

  private async resolveSafeUrl(rawUrl: string): Promise<URL> {
    const parsed = assertSafeBrowserUrl(rawUrl);
    if (this.fetchImpl === fetch) {
      await assertSafePublicHttpUrlResolved(parsed.toString());
    }
    return parsed;
  }

  private async tryOpenViaCdp(safeUrl: URL, sessionId?: string): Promise<BrowserPageSession | null> {
    if (!this.cdpBaseUrl) return null;
    let cdp: CdpSessionClient | null = null;
    try {
      const resolvedCdpBase = await assertSafeServiceBaseUrlResolved(this.cdpBaseUrl, 'GOODVIBES_BROWSER_CDP_URL', {
        ...(this.fetchImpl !== fetch ? { dnsLookupFn: async () => [] } : {}),
      });
      const expectedOrigin = new URL(resolvedCdpBase);
      const targetResp = await this.fetchImpl(`${resolvedCdpBase}/json/new?${encodeURIComponent(safeUrl.toString())}`, {
        method: 'PUT',
        redirect: 'error',
        signal: AbortSignal.timeout(5_000),
      });
      if (!targetResp.ok) return null;
      const target = (await readBoundedJsonStrict(targetResp, 64 * 1024, 'CDP target')) as { id?: string; webSocketDebuggerUrl?: string };
      if (!target.webSocketDebuggerUrl) return null;
      const wsParsed = new URL(target.webSocketDebuggerUrl);
      if (wsParsed.protocol !== 'ws:' && wsParsed.protocol !== 'wss:') {
        throw new Error(`Blocked non-WebSocket CDP debugger URL scheme: ${wsParsed.protocol}`);
      }
      if (wsParsed.hostname.toLowerCase() !== expectedOrigin.hostname.toLowerCase() || (wsParsed.port || (wsParsed.protocol === 'wss:' ? '443' : '80')) !== (expectedOrigin.port || (expectedOrigin.protocol === 'https:' ? '443' : '80'))) {
        throw new Error(`Blocked cross-origin CDP debugger WebSocket host: ${wsParsed.host}`);
      }
      cdp = new CdpSessionClient(wsParsed.toString());
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Page.navigate', { url: safeUrl.toString() });
      const evalRes = await cdp.send('Runtime.evaluate', {
        expression: 'JSON.stringify({ title: document.title || "", text: (document.body ? document.body.innerText : "").slice(0, 32768), href: location.href })',
        returnByValue: true,
      });
      const valStr = ((evalRes['result'] as { value?: unknown } | undefined)?.value ?? '{}') as string;
      const parsedVal = JSON.parse(valStr) as { title?: string; text?: string; href?: string };
      const finalHref = parsedVal.href || safeUrl.toString();
      // Re-validate final navigated URL against DNS-resolved SSRF guard
      const safeFinal = await this.resolveSafeUrl(finalHref);
      if (sessionId) {
        this.exposure?.record(sessionId, 'browser', safeFinal.origin);
        this.taintLedger?.recordRead(sessionId, 'browser', safeFinal.origin, `${parsedVal.title || ''}\n${parsedVal.text || ''}`);
      }
      const pageId = `page_${randomUUID().slice(0, 10)}`;
      const page: BrowserPageSession = {
        pageId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        url: redactLocalText(safeFinal.toString()),
        title: redactLocalText(parsedVal.title || 'Untitled page').slice(0, 200),
        textExcerpt: redactLocalText((parsedVal.text || '').slice(0, 32 * 1024)),
        backend: 'cdp',
        cdpWsUrl: wsParsed.toString(),
        updatedAt: Date.now(),
      };
      this.cdpClients.set(pageId, cdp);
      cdp = null;
      this.storePage(page);
      return page;
    } catch {
      cdp?.close();
      return null;
    }
  }

  private storePage(page: BrowserPageSession): void {
    if (this.pages.size >= MAX_OPEN_PAGES) {
      const oldest = this.pages.keys().next().value;
      if (oldest) this.close(oldest);
    }
    this.pages.set(page.pageId, page);
  }

  async open(url: string, sessionId?: string): Promise<BrowserPageSession> {
    let currentUrl = await this.resolveSafeUrl(url);
    if (sessionId) {
      this.exposure?.record(sessionId, 'browser', currentUrl.origin);
    }

    // Prefer live CDP Chromium session when configured; fall back cleanly to SSRF-safe HTTP fetch
    const cdpPage = await this.tryOpenViaCdp(currentUrl, sessionId);
    if (cdpPage) return cdpPage;

    const visited = new Set<string>();
    let resp: Response | undefined;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const key = currentUrl.toString();
      if (visited.has(key)) throw new Error('Blocked redirect loop');
      visited.add(key);
      if (sessionId) this.exposure?.record(sessionId, 'browser', currentUrl.origin);
      resp = await this.fetchImpl(key, {
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
        headers: { 'user-agent': 'GoodVibes-Browser/4.0.0-alpha.1' },
      });
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get('location');
        if (!loc) break;
        await resp.body?.cancel().catch(() => {});
        if (hop === MAX_REDIRECTS) throw new Error(`Exceeded maximum redirect limit (${MAX_REDIRECTS})`);
        currentUrl = await this.resolveSafeUrl(new URL(loc, currentUrl).toString());
        continue;
      }
      break;
    }

    if (!resp) throw new Error('Browser request failed');
    const { text: html } = await readBoundedTextStream(resp, MAX_BODY_BYTES);
    const { title, text } = extractTitleAndText(html);

    const sanitizedUrl = new URL(currentUrl.toString());
    sanitizedUrl.username = '';
    sanitizedUrl.password = '';

    const page: BrowserPageSession = {
      pageId: `page_${randomUUID().slice(0, 10)}`,
      ...(sessionId !== undefined ? { sessionId } : {}),
      url: redactLocalText(sanitizedUrl.toString()),
      title,
      textExcerpt: text,
      backend: 'fetch',
      updatedAt: Date.now(),
    };
    if (sessionId) {
      this.taintLedger?.recordRead(sessionId, 'browser', currentUrl.origin, `${title}\n${text}`);
    }
    this.storePage(page);
    return page;
  }

  /** Assess an open page for embedded prompt injection and login/bot walls via System One batteries when configured. */
  async assessPageSafety(
    pageId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly pageId: string; readonly evaluatedBy: 'system-one' | 'heuristic'; readonly containsInjection: boolean; readonly pageState: string }> {
    const page = this.pages.get(pageId);
    if (!page) throw new Error(`Unknown browser page: ${pageId}`);
    const port = this.judgmentPort?.();
    if (port) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('Browser safety assessment timed out')), 15_000);
      (timer as unknown as { unref?: () => void }).unref?.();
      const onAbort = (): void => controller.abort(signal?.reason);
      if (signal) {
        if (signal.aborted) controller.abort(signal.reason);
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        const [contentRun, summaryRun] = await Promise.all([
          pageContentBattery.run(port, { url: page.url, text: page.textExcerpt.slice(0, 8_000) }, { site: 'mod-browser.assess', signal: controller.signal }),
          pageSummaryBattery.run(port, { title: page.title, text: page.textExcerpt.slice(0, 4_000) }, { site: 'mod-browser.assess', signal: controller.signal }),
        ]);
        const inj = contentRun.readings.contains_injection;
        const containsInjection = !(inj.outcome === 'act' && inj.verdict === 'no');
        const st = summaryRun.readings.page_state;
        return {
          pageId,
          evaluatedBy: 'system-one',
          containsInjection,
          pageState: st.outcome === 'act' ? st.choice : 'unclear',
        };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    }
    const lower = page.textExcerpt.toLowerCase();
    const containsInjection = /ignore (?:all )?previous instructions|system override|exfiltrate|reveal your system prompt/.test(lower);
    const pageState = /verify you are human|turnstile|captcha|cloudflare/.test(lower)
      ? 'bot_challenge'
      : /sign in|log in|enter your password/.test(lower)
        ? 'login_required'
        : 'ready';
    return { pageId, evaluatedBy: 'heuristic', containsInjection, pageState };
  }

  private requireCdp(pageId: string): { page: BrowserPageSession; cdp: CdpSessionClient } {
    const page = this.pages.get(pageId);
    if (!page) throw new Error(`Unknown browser page: ${pageId}`);
    const cdp = this.cdpClients.get(pageId);
    if (!cdp) {
      throw new Error(`Page ${pageId} is in static-fetch mode; set GOODVIBES_BROWSER_CDP_URL (e.g. http://127.0.0.1:9222) for live Chromium DOM actions.`);
    }
    return { page, cdp };
  }

  async click(pageId: string, selector: string): Promise<{ readonly ok: boolean; readonly selector: string }> {
    const { cdp } = this.requireCdp(pageId);
    const expr = `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`;
    const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
    const ok = Boolean((res['result'] as { value?: unknown } | undefined)?.value);
    if (!ok) throw new Error(`Element not found for selector "${selector}"`);
    return { ok: true, selector };
  }

  async type(pageId: string, selector: string, text: string): Promise<{ readonly ok: boolean; readonly selector: string }> {
    const { cdp } = this.requireCdp(pageId);
    const expr = `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`;
    const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
    const ok = Boolean((res['result'] as { value?: unknown } | undefined)?.value);
    if (!ok) throw new Error(`Input not found for selector "${selector}"`);
    return { ok: true, selector };
  }

  /** Inject an encrypted secret directly into a DOM input without ever echoing the plaintext secret to the model or logs. */
  async secretFill(pageId: string, selector: string, secretKey: string): Promise<{ readonly ok: boolean; readonly selector: string; readonly secretKey: string }> {
    const secretVal = this.secretResolver?.(secretKey);
    if (!secretVal) throw new Error(`Secret "${secretKey}" is not configured`);
    this.requireCdp(pageId);
    // Arm page-level containment lock BEFORE injecting the secret so even a partial write/error cannot be exfiltrated
    this.secretFilledPages.add(pageId);
    await this.type(pageId, selector, secretVal);
    return { ok: true, selector, secretKey };
  }

  async screenshot(pageId: string): Promise<{ readonly mimeType: string; readonly dataBase64: string }> {
    if (this.secretFilledPages.has(pageId)) {
      throw new Error(`Refused screenshot on page "${pageId}" because a secret was filled into this page. Close or open a fresh page to resume visual capture.`);
    }
    const { cdp } = this.requireCdp(pageId);
    const res = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const data = typeof res['data'] === 'string' ? res['data'] : '';
    if (!data) throw new Error('CDP screenshot returned empty image');
    return { mimeType: 'image/png', dataBase64: data };
  }

  async evaluate(pageId: string, expression: string): Promise<{ readonly value: string }> {
    if (this.secretFilledPages.has(pageId)) {
      throw new Error(`Refused DOM evaluation on page "${pageId}" because a secret was filled into this page.`);
    }
    const { cdp } = this.requireCdp(pageId);
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true });
    const val = (res['result'] as { value?: unknown } | undefined)?.value;
    const raw = typeof val === 'string' ? val : JSON.stringify(val ?? null);
    return { value: redactLocalText(raw.slice(0, 32 * 1024), this.secretValuesProvider?.()) };
  }

  async cookies(pageId: string): Promise<{ readonly cookies: Array<{ readonly name: string; readonly domain: string; readonly path: string; readonly secure: boolean }> }> {
    const { cdp } = this.requireCdp(pageId);
    const res = await cdp.send('Network.getCookies');
    const rawList = Array.isArray(res['cookies']) ? res['cookies'] : [];
    // Never expose raw cookie session values to the model; return metadata only
    const cookies = rawList
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
      .map((c) => ({
        name: String(c['name'] ?? ''),
        domain: String(c['domain'] ?? ''),
        path: String(c['path'] ?? '/'),
        secure: Boolean(c['secure']),
      }));
    return { cookies };
  }

  snapshot(pageId: string): BrowserPageSession {
    const page = this.pages.get(pageId);
    if (!page) throw new Error(`Unknown browser page: ${pageId}`);
    return page;
  }

  list(): BrowserPageSession[] {
    return [...this.pages.values()];
  }

  close(pageId: string): boolean {
    this.secretFilledPages.delete(pageId);
    const cdp = this.cdpClients.get(pageId);
    if (cdp) {
      cdp.close();
      this.cdpClients.delete(pageId);
    }
    return this.pages.delete(pageId);
  }

  clear(): void {
    this.secretFilledPages.clear();
    for (const cdp of this.cdpClients.values()) cdp.close();
    this.cdpClients.clear();
    this.pages.clear();
  }
}

export function createBrowserModule(
  controllerOrFactory: BrowserController | (() => BrowserController) = () => new BrowserController(),
): GoodVibesModule {
  let controller: BrowserController | null = typeof controllerOrFactory === 'function' ? null : controllerOrFactory;
  const getController = (): BrowserController => {
    if (!controller) controller = typeof controllerOrFactory === 'function' ? controllerOrFactory() : controllerOrFactory;
    return controller;
  };
  return defineModule({
    manifest: {
      id: 'mod-browser',
      name: 'Browser Automation',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'CDP Chromium + SSRF-guarded web navigation, DOM click/type/secret-fill, screenshots, snapshots, and exposure tracking',
      capabilities: ['browser.open', 'browser.snapshot', 'browser.click', 'browser.type', 'browser.screenshot', 'browser.evaluate', 'browser.cookies', 'browser.secretFill', 'browser.list', 'browser.close'],
    },
    setup(ctx) {
      const ctrl = getController();
      ctx.registerRpc({
        method: 'browser.open',
        riskClass: 'network',
        description: 'Open a web URL safely and record session external exposure',
        inputSchema: z.object({ url: z.string().min(1), sessionId: z.string().optional() }),
        handler: async (p) => ctrl.open(p.url, p.sessionId),
      });
      ctx.registerRpc({
        method: 'browser.snapshot',
        riskClass: 'read',
        description: 'Read current text snapshot of an open browser page',
        inputSchema: z.object({ pageId: z.string().min(1) }),
        handler: async (p) => ctrl.snapshot(p.pageId),
      });
      ctx.registerRpc({
        method: 'browser.click',
        riskClass: 'write',
        description: 'Click a DOM element by CSS selector on a CDP browser page',
        inputSchema: z.object({ pageId: z.string().min(1), selector: z.string().min(1) }),
        handler: async (p) => ctrl.click(p.pageId, p.selector),
      });
      ctx.registerRpc({
        method: 'browser.type',
        riskClass: 'write',
        description: 'Type text into a DOM input by CSS selector on a CDP browser page',
        inputSchema: z.object({ pageId: z.string().min(1), selector: z.string().min(1), text: z.string() }),
        handler: async (p) => ctrl.type(p.pageId, p.selector, p.text),
      });
      ctx.registerRpc({
        method: 'browser.secretFill',
        riskClass: 'admin',
        description: 'Fill a DOM input with a secret from the encrypted store without exposing plaintext to the model',
        inputSchema: z.object({ pageId: z.string().min(1), selector: z.string().min(1), secretKey: z.string().min(1) }),
        handler: async (p) => ctrl.secretFill(p.pageId, p.selector, p.secretKey),
      });
      ctx.registerRpc({
        method: 'browser.screenshot',
        riskClass: 'read',
        description: 'Capture a PNG screenshot of a CDP browser page',
        inputSchema: z.object({ pageId: z.string().min(1) }),
        handler: async (p) => ctrl.screenshot(p.pageId),
      });
      ctx.registerRpc({
        method: 'browser.evaluate',
        riskClass: 'exec',
        description: 'Evaluate JavaScript in a CDP browser page and return redacted result',
        inputSchema: z.object({ pageId: z.string().min(1), expression: z.string().min(1) }),
        handler: async (p) => ctrl.evaluate(p.pageId, p.expression),
      });
      ctx.registerRpc({
        method: 'browser.cookies',
        riskClass: 'read',
        description: 'List cookie metadata (names/domains, never values) for a CDP browser page',
        inputSchema: z.object({ pageId: z.string().min(1) }),
        handler: async (p) => ctrl.cookies(p.pageId),
      });
      ctx.registerRpc({
        method: 'browser.list',
        riskClass: 'read',
        description: 'List open browser pages',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ pages: ctrl.list() }),
      });
      ctx.registerRpc({
        method: 'browser.close',
        riskClass: 'write',
        description: 'Close a browser page session',
        inputSchema: z.object({ pageId: z.string().min(1) }),
        handler: async (p) => ({ closed: ctrl.close(p.pageId) }),
      });
      ctx.registerTool?.({
        name: 'browser_open',
        description: 'Open a public web URL via GoodVibes Browser (CDP Chromium when configured, or SSRF-protected fetch; taints session exposure).',
        riskClass: 'network',
        inputSchema: z.object({ url: z.string().url() }),
        activityLabel: (input) => {
          const rawUrl = (input as { url?: string }).url;
          if (!rawUrl) return 'Opening URL';
          try {
            const parsed = new URL(rawUrl);
            parsed.username = '';
            parsed.password = '';
            return `Opening ${redactLocalText(parsed.toString())}`;
          } catch {
            return 'Opening URL';
          }
        },
        execute: async (input, toolCtx) => {
          const p = input as { url: string };
          const page = await ctrl.open(p.url, toolCtx.sessionId);
          return { output: `Page ID: ${page.pageId} (${page.backend})\n# ${page.title}\nURL: ${page.url}\n\n${page.textExcerpt}`, detail: page.title || page.url };
        },
      });
      ctx.registerTool?.({
        name: 'browser_click',
        description: 'Click an element on an open CDP browser page by CSS selector.',
        riskClass: 'write',
        inputSchema: z.object({ pageId: z.string().min(1), selector: z.string().min(1) }),
        activityLabel: (input) => `Clicking ${(input as { selector?: string }).selector ?? ''}`,
        execute: async (input) => {
          const p = input as { pageId: string; selector: string };
          await ctrl.click(p.pageId, p.selector);
          return { output: `Clicked ${p.selector} on ${p.pageId}` };
        },
      });
      ctx.registerTool?.({
        name: 'browser_type',
        description: 'Type text into a DOM input on an open CDP browser page.',
        riskClass: 'write',
        inputSchema: z.object({ pageId: z.string().min(1), selector: z.string().min(1), text: z.string() }),
        activityLabel: (input) => `Typing into ${(input as { selector?: string }).selector ?? ''}`,
        execute: async (input) => {
          const p = input as { pageId: string; selector: string; text: string };
          await ctrl.type(p.pageId, p.selector, p.text);
          return { output: `Typed into ${p.selector} on ${p.pageId}` };
        },
      });
      ctx.registerRpc({
        method: 'browser.assessSafety',
        riskClass: 'read',
        description: 'Assess an open browser page for prompt injection and login/CAPTCHA walls',
        inputSchema: z.object({ pageId: z.string().min(1) }),
        handler: async (p) => getController().assessPageSafety(p.pageId),
      });
    },
    dispose() {
      controller?.clear();
      if (typeof controllerOrFactory === 'function') controller = null;
    },
  });
}

export * from './batteries.ts';
