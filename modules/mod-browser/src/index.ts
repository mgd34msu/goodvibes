import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpUrlResolved,
  assertSafeServiceBaseUrl,
  assertSafeServiceBaseUrlResolved,
  isRestrictedHost,
  readBoundedJsonStrict,
  readBoundedTextStream,
} from '@goodvibes/sandbox';
import {
  browserActionSafetyBattery,
  browserControlIdentityBattery,
  browserFailureRemediationBattery,
  pageContentBattery,
  pageSummaryBattery,
} from './batteries.ts';
import {
  ManagedChromiumManager,
  type ManagedChromiumOptions,
  type ManagedChromiumStatus,
} from './chromium-launcher.ts';
import {
  discoverLocalBrowserProfiles,
  readLocalBrowserHistory,
  type BrowserHistoryItem,
  type BrowserHistoryProfile,
} from './history-readers.ts';
import {
  DefaultCardFieldGuard,
  executeSecretFillBatch,
  type CardFieldGuard,
  type SecretFillBatchResult,
  type SecretFillTarget,
} from './secret-fill.ts';
import {
  buildControlSnapshot,
  COLLECT_CONTROLS_CDP_SCRIPT,
  isFormSubmittingAction,
  type BrowserControlSnapshot,
  type BrowserPageControlSnapshot,
  type RawDomControl,
} from './snapshot.ts';

export * from './batteries.ts';
export * from './chromium-launcher.ts';
export * from './history-readers.ts';
export * from './secret-fill.ts';
export * from './snapshot.ts';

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

export interface BrowserRefActionInput {
  readonly ref: string;
  readonly action: 'click' | 'type' | 'select' | 'press' | 'scroll';
  readonly text?: string | undefined;
  readonly value?: string | undefined;
  readonly key?: string | undefined;
  readonly deltaY?: number | undefined;
}

export interface BrowserFailureRemediationResult {
  readonly evaluatedBy: 'system-one' | 'heuristic';
  readonly remediation: 'wait_and_resnapshot' | 'scroll_into_view' | 'ask_owner' | 'abort';
  readonly reason: string;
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
      (timer as unknown as { unref?: () => void }).unref?.();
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
      (timer as unknown as { unref?: () => void }).unref?.();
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
  private readonly controlSnapshots = new Map<string, BrowserPageControlSnapshot>();
  private readonly secretFilledPages = new Set<string>();
  private readonly armedSessionsByPage = new Map<string, Set<string>>();
  private readonly guard: CardFieldGuard;
  private readonly chromiumManager: ManagedChromiumManager;
  private configuredCdpBaseUrl?: string | undefined;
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
      readonly cardFieldGuard?: CardFieldGuard | undefined;
      readonly chromiumManager?: ManagedChromiumManager | undefined;
    },
  ) {
    const rawCdp = options?.cdpBaseUrl ?? process.env['GOODVIBES_BROWSER_CDP_URL'];
    this.configuredCdpBaseUrl = rawCdp?.trim() ? assertSafeServiceBaseUrl(rawCdp, 'GOODVIBES_BROWSER_CDP_URL') : undefined;
    this.secretResolver = options?.secretResolver;
    this.secretValuesProvider = options?.secretValuesProvider;
    this.taintLedger = options?.taintLedger;
    this.judgmentPort = options?.judgmentPort;
    this.guard = options?.cardFieldGuard ?? new DefaultCardFieldGuard();
    this.chromiumManager = options?.chromiumManager ?? new ManagedChromiumManager({ fetchImpl: this.fetchImpl as typeof fetch });
  }

  /** Expose the shared CardFieldGuard object identity for structural verification by `mod-payments`. */
  cardFieldGuard(): CardFieldGuard {
    return this.guard;
  }

  /** Return the current URL for an open browser page (structural port for `mod-payments`). */
  getPageUrl(pageId: string): string | undefined {
    return this.pages.get(pageId)?.url;
  }

  /**
   * Query the LIVE `location.href` over CDP (never relying on stale initial `open()` URLs),
   * re-validate against `assertSafeBrowserUrl`, update `this.pages`, and record exposure on origin change.
   */
  async getLivePageUrl(pageId: string): Promise<string | undefined> {
    const page = this.pages.get(pageId);
    if (!page) return undefined;
    const cdp = this.cdpClients.get(pageId);
    if (!cdp) return page.url;
    const res = await cdp.send('Runtime.evaluate', { expression: 'String(location.href || "")', returnByValue: true });
    const rawHref = typeof (res['result'] as { value?: unknown } | undefined)?.value === 'string'
      ? String((res['result'] as { value?: unknown }).value)
      : '';
    if (!rawHref) return page.url;
    const safe = await this.resolveSafeUrl(rawHref);
    const updatedUrl = redactLocalText(safe.toString());
    if (updatedUrl !== page.url) {
      if (page.sessionId) {
        this.exposure?.record(page.sessionId, 'browser', safe.origin);
      }
      this.pages.set(pageId, { ...page, url: updatedUrl, updatedAt: Date.now() });
    }
    return updatedUrl;
  }

  private effectiveCdpBaseUrl(): string | undefined {
    const managed = this.chromiumManager.getStatus();
    if (managed.running && managed.cdpBaseUrl) return managed.cdpBaseUrl;
    return this.configuredCdpBaseUrl;
  }

  private hasActiveSecretContainment(pageId: string): boolean {
    if (this.secretFilledPages.has(pageId)) return true;
    const page = this.pages.get(pageId);
    if (page?.sessionId && this.guard.hasLiveMaterial(page.sessionId, pageId)) return true;
    const armedSids = this.armedSessionsByPage.get(pageId);
    if (armedSids) {
      for (const sid of armedSids) {
        if (this.guard.hasLiveMaterial(sid, pageId)) return true;
      }
    }
    return this.guard.hasLiveMaterial('', pageId);
  }

  private resolveSnapshotSessionId(pageId: string, pageSessionId?: string): string | undefined {
    const armedSids = this.armedSessionsByPage.get(pageId);
    if (armedSids && armedSids.size > 0 && (!pageSessionId || !armedSids.has(pageSessionId) || armedSids.size > 1)) {
      // Returning undefined instructs CardFieldGuard.redact to scrub across all armed sessions
      return undefined;
    }
    return pageSessionId;
  }

  private scrubForPage(text: string, pageId: string, sessionId?: string): string {
    let out = redactLocalText(text, this.secretValuesProvider?.());
    out = this.guard.redact(out, sessionId, pageId);
    const armedSids = this.armedSessionsByPage.get(pageId);
    if (armedSids) {
      for (const sid of armedSids) {
        if (sid !== sessionId) out = this.guard.redact(out, sid, pageId);
      }
    }
    return out;
  }

  async launchManagedChromium(options?: ManagedChromiumOptions): Promise<ManagedChromiumStatus> {
    return this.chromiumManager.launch({
      ...options,
      judgmentPort: this.judgmentPort?.(),
    });
  }

  getManagedChromiumStatus(): ManagedChromiumStatus {
    return this.chromiumManager.getStatus();
  }

  async shutdownManagedChromium(): Promise<void> {
    await this.chromiumManager.shutdown();
  }

  private async resolveSafeUrl(rawUrl: string): Promise<URL> {
    const parsed = assertSafeBrowserUrl(rawUrl);
    if (this.fetchImpl === fetch) {
      await assertSafePublicHttpUrlResolved(parsed.toString());
    }
    return parsed;
  }

  private async tryOpenViaCdp(safeUrl: URL, sessionId?: string): Promise<BrowserPageSession | null> {
    const cdpBaseUrl = this.effectiveCdpBaseUrl();
    if (!cdpBaseUrl) return null;
    let cdp: CdpSessionClient | null = null;
    try {
      const resolvedCdpBase = await assertSafeServiceBaseUrlResolved(cdpBaseUrl, 'GOODVIBES_BROWSER_CDP_URL', {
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
      if (
        wsParsed.hostname.toLowerCase() !== expectedOrigin.hostname.toLowerCase()
        || (wsParsed.port || (wsParsed.protocol === 'wss:' ? '443' : '80')) !== (expectedOrigin.port || (expectedOrigin.protocol === 'https:' ? '443' : '80'))
      ) {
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
      const safeFinal = await this.resolveSafeUrl(finalHref);
      const pageId = `page_${randomUUID().slice(0, 10)}`;
      const safeTitle = this.scrubForPage(parsedVal.title || 'Untitled page', pageId, sessionId).slice(0, 200);
      const safeText = this.scrubForPage((parsedVal.text || '').slice(0, 32 * 1024), pageId, sessionId);
      if (sessionId) {
        this.exposure?.record(sessionId, 'browser', safeFinal.origin);
        this.taintLedger?.recordRead(sessionId, 'browser', safeFinal.origin, `${safeTitle}\n${safeText}`);
      }
      const page: BrowserPageSession = {
        pageId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        url: redactLocalText(safeFinal.toString()),
        title: safeTitle,
        textExcerpt: safeText,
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

    const pageId = `page_${randomUUID().slice(0, 10)}`;
    const page: BrowserPageSession = {
      pageId,
      ...(sessionId !== undefined ? { sessionId } : {}),
      url: redactLocalText(sanitizedUrl.toString()),
      title: this.scrubForPage(title, pageId, sessionId),
      textExcerpt: this.scrubForPage(text, pageId, sessionId),
      backend: 'fetch',
      updatedAt: Date.now(),
    };
    if (sessionId) {
      this.taintLedger?.recordRead(sessionId, 'browser', currentUrl.origin, `${page.title}\n${page.textExcerpt}`);
    }
    this.storePage(page);
    return page;
  }

  /** Capture a ref-indexed interactive control tree (`e1`, `e2`, ...), scrubbed via `CardFieldGuard`. */
  async snapshotControls(pageId: string): Promise<BrowserPageControlSnapshot> {
    const page = this.pages.get(pageId);
    if (!page) throw new Error(`Unknown browser page: ${pageId}`);
    const cdp = this.cdpClients.get(pageId);
    if (!cdp) {
      const snap = buildControlSnapshot({
        pageId,
        sessionId: this.resolveSnapshotSessionId(pageId, page.sessionId),
        url: page.url,
        title: page.title,
        textExcerpt: page.textExcerpt,
        rawControls: [],
        guard: this.guard,
        extraSecrets: this.secretValuesProvider?.(),
      });
      this.controlSnapshots.set(pageId, snap);
      return snap;
    }

    const res = await cdp.send('Runtime.evaluate', {
      expression: COLLECT_CONTROLS_CDP_SCRIPT,
      returnByValue: true,
    });
    const rawStr = ((res['result'] as { value?: unknown } | undefined)?.value ?? '{}') as string;
    const parsed = JSON.parse(rawStr) as {
      title?: string;
      href?: string;
      text?: string;
      controls?: RawDomControl[];
    };
    const controls = Array.isArray(parsed.controls) ? parsed.controls : [];

    // Optionally run System One `browserControlIdentityBattery` on ambiguous unnamed text inputs
    const port = this.judgmentPort?.();
    const enrichedControls: RawDomControl[] = [];
    let judgedCount = 0;
    for (const ctrl of controls) {
      if (port && judgedCount < 6 && ctrl.tag === 'input' && !ctrl.autocomplete && ctrl.inputType !== 'password' && ctrl.name) {
        judgedCount += 1;
        try {
          const idRun = await browserControlIdentityBattery.run(
            port,
            { tag: ctrl.tag, name: ctrl.name, inputType: ctrl.inputType ?? 'text', autocomplete: ctrl.autocomplete ?? '' },
            { site: 'mod-browser.control-identity' },
          );
          if (idRun.readings.field_kind.outcome === 'act' && idRun.readings.field_kind.choice !== 'normal') {
            enrichedControls.push({ ...ctrl, autocomplete: idRun.readings.field_kind.choice });
            continue;
          }
        } catch { /* fall back to deterministic detector */ }
      }
      enrichedControls.push(ctrl);
    }

    const liveUrl = parsed.href ? redactLocalText((await this.resolveSafeUrl(parsed.href)).toString()) : page.url;
    if (liveUrl !== page.url) {
      if (page.sessionId) {
        try { this.exposure?.record(page.sessionId, 'browser', new URL(liveUrl).origin); } catch { /* ignore */ }
      }
      this.pages.set(pageId, { ...page, url: liveUrl, updatedAt: Date.now() });
    }
    const snap = buildControlSnapshot({
      pageId,
      sessionId: this.resolveSnapshotSessionId(pageId, page.sessionId),
      url: liveUrl,
      title: parsed.title || page.title,
      textExcerpt: parsed.text || '',
      rawControls: enrichedControls,
      guard: this.guard,
      extraSecrets: this.secretValuesProvider?.(),
    });
    this.controlSnapshots.set(pageId, snap);
    return snap;
  }

  /** Execute a ref-addressed DOM action with identity re-verification and form-submission safety checks. */
  async actRef(
    pageId: string,
    input: BrowserRefActionInput,
  ): Promise<{ readonly ok: boolean; readonly ref: string; readonly action: string; readonly control?: BrowserControlSnapshot | undefined }> {
    const { page, cdp } = this.requireCdp(pageId);
    const snap = this.controlSnapshots.get(pageId) ?? (await this.snapshotControls(pageId));
    const ctrl = snap.controls.find((c) => c.ref === input.ref);
    if (!ctrl && input.action !== 'scroll') {
      throw new Error(`Unknown snapshot ref "${input.ref}" on page "${pageId}"; call browser.snapshotControls first.`);
    }

    if (ctrl) {
      // Outward-effect form submission safety gate via System One when session is tainted or action submits
      const submits = isFormSubmittingAction(ctrl, input.action, input.key);
      const port = this.judgmentPort?.();
      if (submits && port) {
        const safetyRun = await browserActionSafetyBattery.run(
          port,
          { action: input.action, targetLabel: ctrl.name || ctrl.selector, url: page.url },
          { site: 'mod-browser.action-safety' },
        );
        if (!(safetyRun.readings.safe_to_execute.outcome === 'act' && safetyRun.readings.safe_to_execute.verdict === 'yes')) {
          throw new Error(`Blocked potentially irreversible form submission on "${ctrl.name || ctrl.ref}" pending owner confirmation.`);
        }
      }

      // Re-verify live DOM identity (tag must still match snapshot) before acting
      const verifyExpr = `(() => { const el = document.querySelector(${JSON.stringify(ctrl.selector)}); return el ? el.tagName.toLowerCase() : null; })()`;
      const verifyRes = await cdp.send('Runtime.evaluate', { expression: verifyExpr, returnByValue: true });
      const liveTag = (verifyRes['result'] as { value?: unknown } | undefined)?.value;
      if (liveTag !== ctrl.tag) {
        throw new Error(`Stale ref "${ctrl.ref}": expected <${ctrl.tag}> but found ${String(liveTag ?? 'missing')}; refresh snapshot.`);
      }
    }

    switch (input.action) {
      case 'click':
        await this.click(pageId, ctrl!.selector);
        return { ok: true, ref: input.ref, action: 'click', control: ctrl };
      case 'type':
        await this.type(pageId, ctrl!.selector, input.text ?? '');
        return { ok: true, ref: input.ref, action: 'type', control: ctrl };
      case 'select': {
        const val = input.value ?? input.text ?? '';
        const expr = `(() => { const el = document.querySelector(${JSON.stringify(ctrl!.selector)}); if (!el) return false; el.value = ${JSON.stringify(val)}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`;
        const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
        if (!Boolean((res['result'] as { value?: unknown } | undefined)?.value)) {
          throw new Error(`Failed to select value on "${input.ref}"`);
        }
        return { ok: true, ref: input.ref, action: 'select', control: ctrl };
      }
      case 'press': {
        const key = input.key ?? 'Enter';
        const expr = `(() => { const el = document.querySelector(${JSON.stringify(ctrl!.selector)}); if (!el) return false; el.focus(); el.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true })); el.dispatchEvent(new KeyboardEvent('keyup', { key: ${JSON.stringify(key)}, bubbles: true })); return true; })()`;
        await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
        return { ok: true, ref: input.ref, action: 'press', control: ctrl };
      }
      case 'scroll': {
        const dy = Math.max(-5000, Math.min(5000, Math.floor(input.deltaY ?? 480)));
        const expr = ctrl
          ? `(() => { const el = document.querySelector(${JSON.stringify(ctrl.selector)}); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' }); else window.scrollBy(0, ${dy}); return true; })()`
          : `(() => { window.scrollBy(0, ${dy}); return true; })()`;
        await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
        return { ok: true, ref: input.ref, action: 'scroll', ...(ctrl ? { control: ctrl } : {}) };
      }
    }
  }

  /** Classify a browser DOM/navigation failure into a concrete next recovery action. */
  async remediateFailure(
    pageId: string,
    errorMessage: string,
  ): Promise<BrowserFailureRemediationResult> {
    const page = this.pages.get(pageId);
    const pageState = page ? `${page.title} (${page.url})` : 'unknown';
    const port = this.judgmentPort?.();
    if (port) {
      try {
        const run = await browserFailureRemediationBattery.run(
          port,
          { error: redactLocalText(errorMessage).slice(0, 600), pageState },
          { site: 'mod-browser.remediate' },
        );
        if (run.readings.remediation.outcome === 'act') {
          return {
            evaluatedBy: 'system-one',
            remediation: run.readings.remediation.choice,
            reason: `System One recommended ${run.readings.remediation.choice}`,
          };
        }
      } catch { /* fall back to heuristic */ }
    }
    const lower = errorMessage.toLowerCase();
    if (/captcha|turnstile|verify.*human|2fa|login|sign in|password/.test(lower)) {
      return { evaluatedBy: 'heuristic', remediation: 'ask_owner', reason: 'Blocked by human verification or authentication wall.' };
    }
    if (/outside viewport|intercepted|not visible|scroll/.test(lower)) {
      return { evaluatedBy: 'heuristic', remediation: 'scroll_into_view', reason: 'Target element is off-screen or obscured.' };
    }
    if (/404|not found|err_name_not_resolved|blocked/.test(lower)) {
      return { evaluatedBy: 'heuristic', remediation: 'abort', reason: 'Target page or URL is unreachable.' };
    }
    return { evaluatedBy: 'heuristic', remediation: 'wait_and_resnapshot', reason: 'Element likely detached or still loading; refresh snapshot.' };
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
      throw new Error(`Page ${pageId} is in static-fetch mode; call browser.launch or set GOODVIBES_BROWSER_CDP_URL for live Chromium DOM actions.`);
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

  /**
   * Atomic secret-fill batch for in-process callers (`mod-payments` `fillCard`):
   * arms containment lock BEFORE probing/typing, verifies every selector before typing any character,
   * and suppresses raw driver errors so secret values/lengths never leak.
   */
  async fillSecretBatch(
    pageId: string,
    entries: readonly SecretFillTarget[],
    sessionIdOrOpts?: string | { readonly sessionId?: string | undefined; readonly secretFieldNames?: readonly string[] | undefined },
  ): Promise<SecretFillBatchResult> {
    const { page, cdp } = this.requireCdp(pageId);
    const sessionId = typeof sessionIdOrOpts === 'string' ? sessionIdOrOpts : sessionIdOrOpts?.sessionId;
    const secretFieldNames = typeof sessionIdOrOpts === 'object' && sessionIdOrOpts?.secretFieldNames
      ? new Set(sessionIdOrOpts.secretFieldNames)
      : null;
    const sid = sessionId ?? page.sessionId ?? '';
    this.secretFilledPages.add(pageId);
    const valuesToArm = secretFieldNames
      ? entries.filter((e) => secretFieldNames.has(e.fieldName)).map((e) => e.value)
      : entries.map((e) => e.value);
    if (valuesToArm.length > 0) {
      const set = this.armedSessionsByPage.get(pageId) ?? new Set<string>();
      set.add(sid);
      this.armedSessionsByPage.set(pageId, set);
      this.guard.arm(sid, pageId, valuesToArm);
    }

    return executeSecretFillBatch(
      {
        probeSelector: async (selector) => {
          const expr = `Boolean(document.querySelector(${JSON.stringify(selector)}))`;
          const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
          return Boolean((res['result'] as { value?: unknown } | undefined)?.value);
        },
        typeIntoSelector: async (selector, value) => {
          const expr = `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`;
          const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
          return Boolean((res['result'] as { value?: unknown } | undefined)?.value);
        },
      },
      entries,
    );
  }

  /** Inject an encrypted secret directly into a DOM input without ever echoing the plaintext secret to the model or logs. */
  async secretFill(pageId: string, selector: string, secretKey: string): Promise<{ readonly ok: boolean; readonly selector: string; readonly secretKey: string }> {
    const trimmedKey = secretKey.trim();
    const normalizedKey = trimmedKey.replace(/^(?:secret:\/\/\s*)+/i, '').trim().toLowerCase();
    const BLOCKED_PREFIXES = ['payments.card.', 'email.account.', 'calendar.account.'];
    if (BLOCKED_PREFIXES.some((prefix) => normalizedKey.startsWith(prefix))) {
      throw new Error(`Refused browser.secretFill for restricted vault prefix "${normalizedKey.split('.').slice(0, 2).join('.')}." — payment cards and account vaults cannot be filled via generic browser secretFill.`);
    }
    const secretVal = this.secretResolver?.(trimmedKey);
    if (!secretVal) throw new Error(`Secret "${trimmedKey}" is not configured`);
    const res = await this.fillSecretBatch(pageId, [{ fieldName: trimmedKey, selector, value: secretVal }]);
    if (!res.ok) throw new Error(res.reason ?? `Failed to fill secret "${trimmedKey}"`);
    return { ok: true, selector, secretKey: trimmedKey };
  }

  async screenshot(pageId: string): Promise<{ readonly mimeType: string; readonly dataBase64: string }> {
    if (this.hasActiveSecretContainment(pageId)) {
      throw new Error(`Refused screenshot on page "${pageId}" because live secret or payment card material is armed on this page.`);
    }
    const { cdp } = this.requireCdp(pageId);
    const res = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const data = typeof res['data'] === 'string' ? res['data'] : '';
    if (!data) throw new Error('CDP screenshot returned empty image');
    return { mimeType: 'image/png', dataBase64: data };
  }

  async evaluate(pageId: string, expression: string): Promise<{ readonly value: string }> {
    if (this.hasActiveSecretContainment(pageId)) {
      throw new Error(`Refused DOM evaluation on page "${pageId}" because live secret or payment card material is armed on this page.`);
    }
    const { cdp } = this.requireCdp(pageId);
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true });
    const val = (res['result'] as { value?: unknown } | undefined)?.value;
    const raw = typeof val === 'string' ? val : JSON.stringify(val ?? null);
    const page = this.pages.get(pageId);
    return { value: this.scrubForPage(raw.slice(0, 32 * 1024), pageId, page?.sessionId) };
  }

  async cookies(pageId: string): Promise<{ readonly cookies: Array<{ readonly name: string; readonly domain: string; readonly path: string; readonly secure: boolean }> }> {
    const { cdp } = this.requireCdp(pageId);
    const res = await cdp.send('Network.getCookies');
    const rawList = Array.isArray(res['cookies']) ? res['cookies'] : [];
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
    if (this.hasActiveSecretContainment(pageId)) {
      return {
        ...page,
        textExcerpt: '[REDACTED_LIVE_SECRET_PAGE]',
      };
    }
    return page;
  }

  discoverHistoryProfiles(homeDir?: string, platform?: NodeJS.Platform): BrowserHistoryProfile[] {
    return discoverLocalBrowserProfiles(homeDir, platform);
  }

  readHistory(
    profileId: string,
    options?: {
      readonly limit?: number | undefined;
      readonly sinceMs?: number | undefined;
      readonly domain?: string | undefined;
      readonly sessionId?: string | undefined;
      readonly homeDir?: string | undefined;
      readonly platform?: NodeJS.Platform | undefined;
    },
  ): { readonly profile: BrowserHistoryProfile; readonly items: readonly BrowserHistoryItem[] } {
    const profiles = discoverLocalBrowserProfiles(options?.homeDir, options?.platform);
    const profile = profiles.find((p) => p.id === profileId);
    if (!profile) throw new Error(`Unknown browser history profile: "${profileId}"`);
    const items = readLocalBrowserHistory(profile, options);
    // Reading browser history exposes the session to untrusted external webpage titles/URLs
    if (options?.sessionId && items.length > 0) {
      this.exposure?.record(options.sessionId, 'browser', `browser-history:${profile.id}`);
      const sample = items.slice(0, 10).map((it) => `${it.title} ${it.url}`).join('\n');
      this.taintLedger?.recordRead(options.sessionId, 'browser', `browser-history:${profile.id}`, sample);
    }
    return { profile, items };
  }

  list(): BrowserPageSession[] {
    return [...this.pages.values()].map((p) =>
      this.hasActiveSecretContainment(p.pageId)
        ? { ...p, textExcerpt: '[REDACTED_LIVE_SECRET_PAGE]' }
        : p,
    );
  }

  close(pageId: string): boolean {
    const page = this.pages.get(pageId);
    const armedSids = this.armedSessionsByPage.get(pageId);
    if (armedSids) {
      for (const sid of armedSids) this.guard.disarm(sid, pageId);
      this.armedSessionsByPage.delete(pageId);
    }
    if (page?.sessionId) {
      this.guard.disarm(page.sessionId, pageId);
    }
    this.guard.disarm('', pageId);
    this.secretFilledPages.delete(pageId);
    this.controlSnapshots.delete(pageId);
    const cdp = this.cdpClients.get(pageId);
    if (cdp) {
      cdp.close();
      this.cdpClients.delete(pageId);
    }
    return this.pages.delete(pageId);
  }

  clear(): void {
    for (const id of [...this.pages.keys()]) {
      this.close(id);
    }
    this.secretFilledPages.clear();
    this.controlSnapshots.clear();
    void this.chromiumManager.shutdown().catch(() => {});
  }
}

export function createBrowserModule(
  controllerOrFactory: BrowserController | (() => BrowserController) = () => new BrowserController(),
  options?: {
    readonly onReady?: ((ctrl: BrowserController | null) => void) | undefined;
  },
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
      description: 'Managed Chromium, CDP/ref DOM control engine, CardFieldGuard secret containment, failure remediation, and browser history readers',
      capabilities: [
        'browser.launch',
        'browser.status',
        'browser.shutdown',
        'browser.open',
        'browser.snapshot',
        'browser.snapshotControls',
        'browser.actRef',
        'browser.click',
        'browser.type',
        'browser.screenshot',
        'browser.evaluate',
        'browser.cookies',
        'browser.secretFill',
        'browser.assessSafety',
        'browser.remediateFailure',
        'browser.history.profiles',
        'browser.history.read',
        'browser.list',
        'browser.close',
      ],
    },
    setup(ctx) {
      const ctrl = getController();
      options?.onReady?.(ctrl);
      ctx.registerRpc({
        method: 'browser.launch',
        riskClass: 'exec',
        description: 'Launch a managed local Chromium instance with isolated v4 profile and loopback CDP',
        inputSchema: z.object({
          executablePath: z.string().min(1).optional(),
          profileName: z.string().min(1).max(48).optional(),
          headless: z.boolean().optional(),
          debugPort: z.number().int().min(1024).max(65535).optional(),
        }).optional(),
        handler: async (p) => ctrl.launchManagedChromium(p),
      });
      ctx.registerRpc({
        method: 'browser.status',
        riskClass: 'read',
        description: 'Inspect managed Chromium runtime status and open page count',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ managed: ctrl.getManagedChromiumStatus(), openPages: ctrl.list().length }),
      });
      ctx.registerRpc({
        method: 'browser.shutdown',
        riskClass: 'write',
        description: 'Gracefully stop the managed local Chromium process',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          await ctrl.shutdownManagedChromium();
          return { stopped: true };
        },
      });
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
        method: 'browser.snapshotControls',
        riskClass: 'read',
        description: 'Capture a scrubbed, ref-indexed DOM/accessibility control snapshot (`e1`, `e2`, ...)',
        inputSchema: z.object({ pageId: z.string().min(1) }),
        handler: async (p) => ctrl.snapshotControls(p.pageId),
      });
      ctx.registerRpc({
        method: 'browser.actRef',
        riskClass: 'write',
        description: 'Execute a ref-addressed DOM action (click, type, select, press, scroll) with identity verification',
        inputSchema: z.object({
          pageId: z.string().min(1),
          ref: z.string().min(1),
          action: z.enum(['click', 'type', 'select', 'press', 'scroll']),
          text: z.string().optional(),
          value: z.string().optional(),
          key: z.string().optional(),
          deltaY: z.number().int().optional(),
        }),
        handler: async (p) => ctrl.actRef(p.pageId, p),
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
        method: 'browser.assessSafety',
        riskClass: 'read',
        description: 'Assess an open browser page for prompt injection and login/CAPTCHA walls',
        inputSchema: z.object({ pageId: z.string().min(1) }),
        handler: async (p) => ctrl.assessPageSafety(p.pageId),
      });
      ctx.registerRpc({
        method: 'browser.remediateFailure',
        riskClass: 'read',
        description: 'Classify a browser DOM/navigation failure into a concrete recovery strategy',
        inputSchema: z.object({ pageId: z.string().min(1), errorMessage: z.string().min(1) }),
        handler: async (p) => ctrl.remediateFailure(p.pageId, p.errorMessage),
      });
      ctx.registerRpc({
        method: 'browser.history.profiles',
        riskClass: 'read',
        description: 'Discover local Chromium, Firefox, and Safari browser history profiles',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ profiles: ctrl.discoverHistoryProfiles() }),
      });
      ctx.registerRpc({
        method: 'browser.history.read',
        riskClass: 'read',
        description: 'Read sanitized history & bookmarks from a local browser profile via locked-DB copy (taints session)',
        inputSchema: z.object({
          profileId: z.string().min(1),
          limit: z.number().int().min(1).max(500).optional(),
          sinceMs: z.number().int().nonnegative().optional(),
          domain: z.string().min(1).optional(),
          sessionId: z.string().min(1).optional(),
        }),
        handler: async (p) => ctrl.readHistory(p.profileId, p),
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
        name: 'browser_snapshot',
        description: 'Capture a scrubbed, ref-indexed DOM/accessibility control list (`e1`, `e2`, ...) for an open browser page.',
        riskClass: 'read',
        inputSchema: z.object({ pageId: z.string().min(1) }),
        activityLabel: (i) => `Snapshotting controls on ${(i as { pageId?: string }).pageId ?? 'page'}`,
        execute: async (input) => {
          const p = input as { pageId: string };
          const snap = await ctrl.snapshotControls(p.pageId);
          const lines = snap.controls.map((c) => `${c.ref} [${c.role}${c.submits ? ',submit' : ''}${c.sensitive ? ',sensitive' : ''}] ${c.name || c.selector}`);
          return {
            output: `# ${snap.title}\nURL: ${snap.url}\n\nControls (${snap.controls.length}):\n${lines.join('\n') || '(none)'}`,
            detail: `${snap.controls.length} controls`,
          };
        },
      });
      ctx.registerTool?.({
        name: 'browser_act',
        description: 'Interact with a ref-indexed control (`e1`, `e2`, ...) via click, type, select, press, or scroll.',
        riskClass: 'write',
        inputSchema: z.object({
          pageId: z.string().min(1),
          ref: z.string().min(1),
          action: z.enum(['click', 'type', 'select', 'press', 'scroll']),
          text: z.string().optional(),
          value: z.string().optional(),
          key: z.string().optional(),
          deltaY: z.number().int().optional(),
        }),
        activityLabel: (i) => `Browser ${(i as { action?: string }).action ?? 'act'} on ${(i as { ref?: string }).ref ?? ''}`,
        execute: async (input) => {
          const p = input as { pageId: string } & BrowserRefActionInput;
          const res = await ctrl.actRef(p.pageId, p);
          return { output: `Performed ${res.action} on ${res.ref}` };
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
      ctx.registerTool?.({
        name: 'browser_history_read',
        description: 'Read sanitized history entries from a local browser profile (records untrusted exposure on the session).',
        riskClass: 'read',
        inputSchema: z.object({
          profileId: z.string().min(1),
          limit: z.number().int().min(1).max(100).optional(),
          domain: z.string().min(1).optional(),
        }),
        activityLabel: (i) => `Reading browser history (${(i as { profileId?: string }).profileId ?? ''})`,
        execute: async (input, toolCtx) => {
          const p = input as { profileId: string; limit?: number; domain?: string };
          const res = ctrl.readHistory(p.profileId, { limit: p.limit ?? 30, domain: p.domain, sessionId: toolCtx.sessionId });
          const lines = res.items.map((it) => `- ${it.title} (${it.url}) [${it.source}]`);
          return { output: lines.join('\n') || 'No matching history items.', detail: `${res.items.length} entries` };
        },
      });
    },
    dispose() {
      options?.onReady?.(null);
      controller?.clear();
      if (typeof controllerOrFactory === 'function') controller = null;
    },
  });
}
