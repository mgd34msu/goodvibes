import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { classifyCredentialScope, type ExposureTracker, type UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  isPublicSuffix,
  isRestrictedHost,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  readBoundedTextStream,
  registrableDomain,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';
import {
  browserActionSafetyBattery,
  browserControlIdentityBattery,
  browserCredentialPageBattery,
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
  isPaymentCheckoutAction,
  markPaymentCheckoutAction,
  ORDER_SUBMIT_REFUSAL_FIX,
  placesOrder,
} from './order-submission.ts';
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
  FIND_ELEMENT_DEEP_HELPER,
  isFormSubmittingAction,
  keyCanSubmit,
  type BrowserControlSnapshot,
  type BrowserPageControlSnapshot,
  type RawDomControl,
} from './snapshot.ts';

export * from './batteries.ts';
export * from './chromium-launcher.ts';
export * from './history-readers.ts';
export * from './order-submission.ts';
export * from './secret-fill.ts';
export * from './snapshot.ts';

interface LiveNodeInspectInfo {
  readonly tag?: string | undefined;
  readonly inForm?: boolean | undefined;
  readonly submits?: boolean | undefined;
  readonly label?: string | undefined;
  readonly role?: string | undefined;
  readonly formSubmitLabel?: string | undefined;
}

interface LiveElementInspectInfo extends LiveNodeInspectInfo {
  readonly targets?: readonly LiveNodeInspectInfo[] | undefined;
  readonly originError?: string | undefined;
}

function parsePinnedHttpsOrigin(raw: string): string | undefined {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined;
    return parsed.origin && parsed.origin !== 'null' ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

const DESCRIBE_DOM_ACTIVATION_HELPER = `
  const describeNode = (node) => {
    const tag = (node.tagName || '').toLowerCase();
    const type = ((node.getAttribute && node.getAttribute('type')) || '').toLowerCase();
    const role = ((node.getAttribute && node.getAttribute('role')) || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : '')).toLowerCase();
    const formEl = node.form || (node.closest && node.closest('form')) || null;
    const inForm = Boolean(formEl);
    const submits = (tag === 'button' && (!type || type === 'submit') && inForm)
      || (tag === 'input' && (type === 'submit' || type === 'image'));
    const label = (
      (node.getAttribute && node.getAttribute('aria-label'))
      || node.innerText
      || node.textContent
      || (node.getAttribute && node.getAttribute('value'))
      || (node.getAttribute && node.getAttribute('alt'))
      || (node.getAttribute && node.getAttribute('name'))
      || ''
    ).replace(/\\s+/g, ' ').trim();
    let formSubmitEl = null;
    if (formEl) {
      if (formEl.elements && typeof formEl.elements.length === 'number') {
        const elems = Array.from(formEl.elements);
        for (const candidate of elems) {
          const cTag = (candidate.tagName || '').toLowerCase();
          const cType = ((candidate.getAttribute && candidate.getAttribute('type')) || '').toLowerCase();
          if ((cTag === 'button' && (!cType || cType === 'submit')) || (cTag === 'input' && (cType === 'submit' || cType === 'image'))) {
            formSubmitEl = candidate;
            break;
          }
        }
      }
      if (!formSubmitEl && typeof formEl.querySelector === 'function') {
        formSubmitEl = formEl.querySelector('button:not([type]), button[type="submit"], input[type="submit"], input[type="image"]');
      }
      if (!formSubmitEl && formEl.id) {
        const doc = (formEl.ownerDocument && typeof formEl.ownerDocument.querySelector === 'function') ? formEl.ownerDocument : document;
        if (doc && typeof doc.querySelector === 'function') {
          const escapedId = String(formEl.id).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
          formSubmitEl = doc.querySelector('input[type="image"][form="' + escapedId + '"], input[type="submit"][form="' + escapedId + '"], button[form="' + escapedId + '"]:not([type]), button[form="' + escapedId + '"][type="submit"]');
        }
      }
    }
    const formSubmitLabel = formSubmitEl
      ? (
          (formSubmitEl.getAttribute && formSubmitEl.getAttribute('aria-label'))
          || formSubmitEl.innerText
          || formSubmitEl.textContent
          || (formSubmitEl.getAttribute && formSubmitEl.getAttribute('value'))
          || (formSubmitEl.getAttribute && formSubmitEl.getAttribute('alt'))
          || (formSubmitEl.getAttribute && formSubmitEl.getAttribute('name'))
          || ''
        ).replace(/\\s+/g, ' ').trim()
      : '';
    return { tag, inForm, submits, label, role, formSubmitLabel };
  };
  const resolveActivationTargets = (el) => {
    const doc = (el.ownerDocument && typeof el.ownerDocument.getElementById === 'function') ? el.ownerDocument : document;
    const rootNode = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
    const labelEl = el.closest && el.closest('label');
    const forId = labelEl ? (labelEl.htmlFor || (labelEl.getAttribute && labelEl.getAttribute('for')) || '') : '';
    const labelTarget = labelEl && (
      labelEl.control
      || (forId
        ? ((rootNode && typeof rootNode.getElementById === 'function' ? rootNode.getElementById(forId) : null)
          || (doc && typeof doc.getElementById === 'function' ? doc.getElementById(forId) : null))
        : null)
    );
    const closestInteractive = el.closest && el.closest('button, input, a[href], [role="button"], [role="link"]');
    const ancestorInteractive = el.parentElement && el.parentElement.closest
      && el.parentElement.closest('button, input, a[href], [role="button"], [role="link"]');
    const candidates = [closestInteractive, ancestorInteractive, labelTarget];
    const unique = [];
    for (const c of candidates) {
      if (c && c !== el && unique.indexOf(c) === -1) unique.push(c);
    }
    return unique;
  };
`;

export type BrowserFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Network guard lifted from v3: blocks non-HTTP(S) schemes, embedded credentials, and loopback/private/metadata SSRF targets. */
export function assertSafeBrowserUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked unsafe browser URL scheme: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Refused URL with embedded credentials');
  }
  if (isRestrictedHost(parsed.hostname)) {
    throw new Error(`Blocked restricted metadata/internal host: ${parsed.hostname}`);
  }
  return parsed;
}

export interface BrowserPageSession {
  readonly pageId: string;
  readonly sessionId?: string | undefined;
  readonly url: string;
  readonly title: string;
  readonly textExcerpt: string;
  readonly backend: 'cdp' | 'fetch';
  readonly updatedAt: number;
}

/**
 * Strict secret-key policy for generic `browser.secretFill`:
 * Blocks all internal vault namespaces (payment cards, email/calendar accounts, MCP tokens,
 * relay E2EE identity, OTEL auth headers, daemon-needed credentials, and provider/cloud/bot API keys).
 */
export function isAllowedBrowserSecretKey(rawKey: string): boolean {
  let stripped = rawKey.trim();
  const URI_PREFIXES = ['goodvibes://secrets/goodvibes/', 'goodvibes://secrets/', 'secret://'] as const;
  let changed = true;
  while (changed) {
    changed = false;
    const lower = stripped.toLowerCase();
    for (const prefix of URI_PREFIXES) {
      if (lower.startsWith(prefix)) {
        stripped = stripped.slice(prefix.length).trim();
        changed = true;
        break;
      }
    }
  }
  if (!stripped) return false;
  const normalized = stripped.toLowerCase();
  if (
    classifyCredentialScope(stripped)?.scope === 'daemon-needed'
    || classifyCredentialScope(stripped.toUpperCase())?.scope === 'daemon-needed'
    || classifyCredentialScope(normalized)?.scope === 'daemon-needed'
  ) {
    return false;
  }
  const BLOCKED_PREFIXES = [
    'payments.',
    'email.',
    'calendar.',
    'channels.',
    'hooks.',
    'push.',
    'mcp.',
    'goodvibes_',
    'otel_',
    'home_assistant_',
    'homeassistant_',
    'ha_',
    'gh_',
    'hf_',
    'smtp_',
    'imap_',
    'caldav_',
    'gmail_',
    'ntfy_',
    'copilot_',
    'searxng_',
    'aws_',
    'azure_',
    'gcp_',
    'google_',
    'anthropic_',
    'openai_',
    'gemini_',
    'github_',
    'gitlab_',
    'forgejo_',
    'linear_',
    'jira_',
    'op_',
    'stripe_',
    'slack_',
    'discord_',
    'telegram_',
    'whatsapp_',
    'elevenlabs_',
    'deepgram_',
    'cloudflare_',
    'tailscale_',
  ];
  if (BLOCKED_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return false;
  if (/(?:^|_)(?:api_key|secret_key|access_key|session_token|bot_token|app_token|service_account_token|auth_header|signing_secret|private_key|relay_identity|oauth_token|refresh_token)(?:$|\.)/.test(normalized)) {
    return false;
  }
  return true;
}

/**
 * Evaluate a CDP `Fetch.requestPaused` URL against the browser SSRF/metadata network guard.
 * Allows `about:blank`, `data:`, and `blob:` browser-internal loads; blocks all other non-HTTP(S)
 * schemes (`file:`, `ftp:`, etc.) and validates every HTTP(S)/WS(S) URL against `resolveUrl`.
 */
export async function evaluateCdpInterceptedRequest(
  rawUrl: string,
  resolveUrl: (url: string) => Promise<URL>,
): Promise<{ readonly allowed: boolean; readonly reason?: string | undefined }> {
  const trimmed = rawUrl.trim();
  if (trimmed === 'about:blank' || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
    return { allowed: true };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { allowed: false, reason: 'Malformed request URL' };
  }
  if (parsed.username || parsed.password) {
    return { allowed: false, reason: 'Blocked CDP request with embedded URL credentials' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    return { allowed: false, reason: `Blocked CDP request scheme: ${parsed.protocol}` };
  }
  const httpEquivalent = parsed.protocol === 'ws:'
    ? `http://${parsed.host}${parsed.pathname}${parsed.search}`
    : parsed.protocol === 'wss:'
      ? `https://${parsed.host}${parsed.pathname}${parsed.search}`
      : trimmed;
  try {
    await resolveUrl(httpEquivalent);
    return { allowed: true };
  } catch (err) {
    return { allowed: false, reason: err instanceof Error ? err.message : 'Blocked by browser network guard' };
  }
}

const DESTRUCTIVE_SUBMIT_RE = /\b(delete|remove\s+account|close\s+account|destroy|transfer|wire\s+funds|send\s+money|publish\s+publicly|revoke\s+all|reset\s+password|terminate\s+account|wipe)\b/i;

export interface BrowserRefActionInput {
  readonly ref: string;
  readonly action: 'click' | 'type' | 'select' | 'press' | 'scroll';
  readonly text?: string | undefined;
  readonly value?: string | undefined;
  readonly key?: string | undefined;
  readonly deltaY?: number | undefined;
  readonly confirmed?: boolean | undefined;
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
  return { title, text: redactLocalText(stripped).slice(0, 32 * 1024) };
}

/** Lightweight Chrome DevTools Protocol (CDP) JSON-RPC client over WebSocket with single-flight connect and event dispatch. */
export class CdpSessionClient {
  private nextId = 1;
  private ws: WebSocket | null = null;
  private connectPromise: Promise<void> | null = null;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly eventListeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();

  constructor(private readonly wsUrl: string) {}

  onEvent(method: string, handler: (params: Record<string, unknown>) => void): () => void {
    const set = this.eventListeners.get(method) ?? new Set();
    set.add(handler);
    this.eventListeners.set(method, set);
    return () => {
      set.delete(handler);
      if (set.size === 0) this.eventListeners.delete(method);
    };
  }

  async connect(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      const timer = setTimeout(() => {
        if (this.ws === ws) this.ws = null;
        this.connectPromise = null;
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error('CDP WebSocket connection timed out'));
      }, 8_000);
      (timer as unknown as { unref?: () => void }).unref?.();
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        this.ws = ws;
        this.connectPromise = null;
        resolve();
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        if (this.ws === ws) this.ws = null;
        this.connectPromise = null;
        reject(new Error('CDP WebSocket connection failed'));
      });
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as {
            id?: number;
            method?: string;
            params?: Record<string, unknown>;
            result?: unknown;
            error?: { message?: string };
          };
          if (typeof msg.id === 'number') {
            const p = this.pending.get(msg.id);
            if (p) {
              this.pending.delete(msg.id);
              if (msg.error) p.reject(new Error(msg.error.message ?? 'CDP error'));
              else p.resolve(msg.result);
            }
          } else if (typeof msg.method === 'string') {
            const handlers = this.eventListeners.get(msg.method);
            if (handlers) {
              const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
              for (const h of handlers) {
                try { h(params); } catch { /* ignore listener errors */ }
              }
            }
          }
        } catch { /* ignore malformed frames */ }
      });
      ws.addEventListener('close', () => {
        if (this.ws === ws) this.ws = null;
        this.connectPromise = null;
        for (const p of this.pending.values()) p.reject(new Error('CDP session closed'));
        this.pending.clear();
      });
    });
    return this.connectPromise;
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
    const ws = this.ws;
    this.ws = null;
    this.connectPromise = null;
    this.eventListeners.clear();
    try { ws?.close(); } catch { /* ignore */ }
  }
}

const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_OPEN_PAGES = 50;

export class BrowserController {
  private readonly pages = new Map<string, BrowserPageSession>();
  private readonly cdpClients = new Map<string, CdpSessionClient>();
  private readonly cdpTargetIds = new Map<string, { readonly targetId?: string | undefined; readonly cdpBaseUrl: string }>();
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
  private readonly dnsLookupFn?: DnsLookupFn | undefined;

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
      readonly dnsLookupFn?: DnsLookupFn | undefined;
    },
  ) {
    const rawCdp = options?.cdpBaseUrl ?? process.env['GOODVIBES_BROWSER_CDP_URL'];
    this.configuredCdpBaseUrl = rawCdp?.trim() ? assertSafeServiceBaseUrl(rawCdp, 'GOODVIBES_BROWSER_CDP_URL') : undefined;
    this.secretResolver = options?.secretResolver;
    this.secretValuesProvider = options?.secretValuesProvider;
    this.taintLedger = options?.taintLedger;
    this.judgmentPort = options?.judgmentPort;
    this.dnsLookupFn = options?.dnsLookupFn;
    this.guard = options?.cardFieldGuard ?? new DefaultCardFieldGuard();
    this.chromiumManager = options?.chromiumManager ?? new ManagedChromiumManager({
      fetchImpl: this.fetchImpl as typeof fetch,
      ...(this.secretValuesProvider ? { extraSecrets: this.secretValuesProvider } : {}),
    });
  }

  /** Expose the shared CardFieldGuard object identity for structural verification by `mod-payments`. */
  cardFieldGuard(): CardFieldGuard {
    return this.guard;
  }

  /** Return the current URL for an open browser page (structural port for `mod-payments`). */
  getPageUrl(pageId: string): string | undefined {
    const page = this.pages.get(pageId);
    if (!page) return undefined;
    return this.scrubForPage(page.url, pageId, page.sessionId);
  }

  private async resolveLiveUrlWithUserinfoMarker(
    rawHref: string,
    pageId: string,
    sessionId?: string,
  ): Promise<{ readonly safe: URL; readonly cleanUrl: string; readonly markedUrl: string }> {
    let rawHasUserinfo = false;
    let urlForValidation = rawHref;
    try {
      const rawParsed = new URL(rawHref);
      rawHasUserinfo = Boolean(rawParsed.username || rawParsed.password);
      if (rawHasUserinfo) {
        rawParsed.username = '';
        rawParsed.password = '';
        urlForValidation = rawParsed.toString();
      }
    } catch {
      // Handled by resolveSafeUrl below
    }
    const safe = await this.resolveSafeUrl(urlForValidation);
    const cleanUrl = this.scrubForPage(safe.toString(), pageId, sessionId);
    let markedUrl = cleanUrl;
    if (rawHasUserinfo) {
      // Preserve a credential-free userinfo marker so secretFill / fillCard / checkout verification
      // fail closed on URLs carrying embedded userinfo without leaking real credentials.
      try {
        const marked = new URL(cleanUrl);
        marked.username = 'redacted';
        markedUrl = marked.toString();
      } catch {
        const marked = new URL(safe.toString());
        marked.username = 'redacted';
        markedUrl = marked.toString();
      }
    }
    return { safe, cleanUrl, markedUrl };
  }

  /**
   * Query the LIVE `location.href` over CDP (never relying on stale initial `open()` URLs),
   * re-validate against `assertSafeBrowserUrl`, update `this.pages`, and record exposure on origin change.
   */
  async getLivePageUrl(pageId: string): Promise<string | undefined> {
    const page = this.pages.get(pageId);
    if (!page) return undefined;
    const cdp = this.cdpClients.get(pageId);
    if (!cdp) return this.scrubForPage(page.url, pageId, page.sessionId);
    const res = await cdp.send('Runtime.evaluate', { expression: 'String(location.href || "")', returnByValue: true });
    const rawHref = typeof (res['result'] as { value?: unknown } | undefined)?.value === 'string'
      ? String((res['result'] as { value?: unknown }).value)
      : '';
    if (!rawHref) return this.scrubForPage(page.url, pageId, page.sessionId);
    const { safe, cleanUrl, markedUrl } = await this.resolveLiveUrlWithUserinfoMarker(rawHref, pageId, page.sessionId);
    if (cleanUrl !== page.url) {
      if (page.sessionId) {
        this.exposure?.record(page.sessionId, 'browser', safe.origin);
      }
      this.pages.set(pageId, { ...page, url: cleanUrl, updatedAt: Date.now() });
    }
    return markedUrl;
  }

  private effectiveCdpBaseUrl(): string | undefined {
    const managedCdpBaseUrl = this.chromiumManager.getInternalCdpBaseUrl();
    if (managedCdpBaseUrl) return managedCdpBaseUrl;
    return this.configuredCdpBaseUrl;
  }

  isSecretContained(pageId: string): boolean {
    return this.hasActiveSecretContainment(pageId);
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
      ...(this.secretValuesProvider && !options?.extraSecrets ? { extraSecrets: this.secretValuesProvider } : {}),
    });
  }

  getManagedChromiumStatus(): ManagedChromiumStatus {
    return this.chromiumManager.getStatus();
  }

  async shutdownManagedChromium(): Promise<void> {
    await this.chromiumManager.shutdown();
  }

  private async resolveSafeDestination(rawUrl: string): Promise<ResolvedDestination> {
    const parsed = assertSafeBrowserUrl(rawUrl);
    if (this.fetchImpl === fetch || this.dnsLookupFn !== undefined) {
      return resolveSafePublicDestination(parsed.toString(), this.dnsLookupFn);
    }
    return { url: parsed, addresses: [] };
  }

  private async resolveSafeUrl(rawUrl: string): Promise<URL> {
    const dest = await this.resolveSafeDestination(rawUrl);
    return dest.url;
  }

  private async cdpServiceFetch(
    rawBaseUrl: string,
    path: string,
    init: { readonly method: 'GET' | 'PUT'; readonly timeoutMs: number },
  ): Promise<{ readonly resp: Response; readonly resolvedBase: string }> {
    const dest = await resolveSafeServiceDestination(rawBaseUrl, 'GOODVIBES_BROWSER_CDP_URL', {
      ...(this.dnsLookupFn ? { dnsLookupFn: this.dnsLookupFn } : {}),
      ...(this.fetchImpl !== fetch && !this.dnsLookupFn ? { allowUnresolvedDns: true } : {}),
    });
    const resolvedBase = `${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}`;
    const targetUrl = new URL(`${resolvedBase}${path}`);
    const signal = AbortSignal.timeout(init.timeoutMs);
    if (this.fetchImpl === fetch && dest.addresses.length > 0) {
      const resp = await pinnedHttpRequestAnyAddress(targetUrl, dest.addresses, {
        method: init.method,
        signal,
      });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`Unexpected redirect from CDP endpoint (HTTP ${resp.status})`);
      }
      return { resp, resolvedBase };
    }
    const resp = await this.fetchImpl(targetUrl.toString(), {
      method: init.method,
      redirect: 'error',
      signal,
    });
    return { resp, resolvedBase };
  }

  private async tryOpenViaCdp(safeUrl: URL, sessionId?: string): Promise<BrowserPageSession | null> {
    const cdpBaseUrl = this.effectiveCdpBaseUrl();
    if (!cdpBaseUrl) return null;
    let cdp: CdpSessionClient | null = null;
    let targetId: string | undefined;
    let resolvedCdpBase: string | undefined;
    try {
      // Open tab at about:blank FIRST so CDP Fetch.enable network guard is armed BEFORE any network request or 302 redirect fires!
      const cdpOpen = await this.cdpServiceFetch(cdpBaseUrl, '/json/new?about%3Ablank', { method: 'PUT', timeoutMs: 5_000 });
      resolvedCdpBase = cdpOpen.resolvedBase;
      const expectedOrigin = new URL(resolvedCdpBase);
      const targetResp = cdpOpen.resp;
      if (!targetResp.ok) return null;
      const target = (await readBoundedJsonStrict(targetResp, 64 * 1024, 'CDP target')) as { id?: string; webSocketDebuggerUrl?: string };
      if (!target.webSocketDebuggerUrl) return null;
      targetId = target.id;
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

      // P0-4: Network-layer SSRF / cloud-metadata interception for ALL requests (redirects, subresources, iframes, fetch, XHR)
      const activeCdp = cdp;
      activeCdp.onEvent('Fetch.requestPaused', (params) => {
        const requestId = typeof params['requestId'] === 'string' ? params['requestId'] : '';
        const reqObj = params['request'] as { url?: unknown } | undefined;
        const reqUrl = typeof reqObj?.url === 'string' ? reqObj.url : '';
        if (!requestId) return;
        void evaluateCdpInterceptedRequest(reqUrl, (u) => this.resolveSafeUrl(u))
          .then((verdict) => {
            if (verdict.allowed) {
              return activeCdp.send('Fetch.continueRequest', { requestId }).catch(() => {});
            }
            return activeCdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {});
          })
          .catch(() => {
            return activeCdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {});
          });
      });
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });

      // Register bounded navigation listeners BEFORE Page.navigate so fast commits are never missed
      let navSettled = false;
      let resolveNavWait: (() => void) | null = null;
      let targetFrameId: string | undefined;
      const markNavSettled = (): void => {
        if (navSettled) return;
        navSettled = true;
        const fn = resolveNavWait;
        resolveNavWait = null;
        fn?.();
      };
      const offLoad = activeCdp.onEvent('Page.loadEventFired', () => markNavSettled());
      const offDom = activeCdp.onEvent('Page.domContentEventFired', () => markNavSettled());
      const offFrame = activeCdp.onEvent('Page.frameNavigated', (params) => {
        const frame = params['frame'] as { id?: unknown; parentId?: unknown; url?: unknown } | undefined;
        if (!frame || frame.parentId) return;
        const frameUrl = typeof frame.url === 'string' ? frame.url : '';
        if (!frameUrl || frameUrl === 'about:blank') return;
        if (targetFrameId && typeof frame.id === 'string' && frame.id !== targetFrameId) return;
        markNavSettled();
      });

      let parsedVal: { title?: string; text?: string; href?: string };
      try {
        const navRes = await cdp.send('Page.navigate', { url: safeUrl.toString() });
        const navError = typeof navRes['errorText'] === 'string' && navRes['errorText'].trim()
          ? navRes['errorText'].trim()
          : undefined;
        if (navError) {
          throw new Error(`CDP Page.navigate failed: ${navError}`);
        }
        targetFrameId = typeof navRes['frameId'] === 'string' ? navRes['frameId'] : undefined;

        const readPageDoc = async (): Promise<{ title?: string; text?: string; href?: string }> => {
          const evalRes = await activeCdp.send('Runtime.evaluate', {
            expression: 'JSON.stringify({ title: document.title || "", text: (document.body ? document.body.innerText : "").slice(0, 32768), href: location.href })',
            returnByValue: true,
          });
          const valStr = ((evalRes['result'] as { value?: unknown } | undefined)?.value ?? '{}') as string;
          return JSON.parse(valStr) as { title?: string; text?: string; href?: string };
        };

        parsedVal = await readPageDoc();
        const isUncommittedBlank = !parsedVal.href || parsedVal.href === 'about:blank';
        if (isUncommittedBlank && targetFrameId && !navSettled) {
          await new Promise<void>((resolve) => {
            if (navSettled) {
              resolve();
              return;
            }
            const timer = setTimeout(() => {
              resolveNavWait = null;
              resolve();
            }, 5_000);
            (timer as unknown as { unref?: () => void }).unref?.();
            resolveNavWait = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          parsedVal = await readPageDoc();
        }
      } finally {
        offLoad();
        offDom();
        offFrame();
      }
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
        url: this.scrubForPage(safeFinal.toString(), pageId, sessionId),
        title: safeTitle,
        textExcerpt: safeText,
        backend: 'cdp',
        updatedAt: Date.now(),
      };
      this.cdpClients.set(pageId, cdp);
      this.cdpTargetIds.set(pageId, { targetId, cdpBaseUrl: resolvedCdpBase });
      cdp = null;
      this.storePage(page);
      return page;
    } catch (err) {
      if (cdp) {
        void cdp.send('Page.close').catch(() => {});
        cdp.close();
      }
      if (targetId && resolvedCdpBase) {
        void this.cdpServiceFetch(resolvedCdpBase, `/json/close/${encodeURIComponent(targetId)}`, {
          method: 'GET',
          timeoutMs: 2_000,
        }).then((r) => r.resp.body?.cancel().catch(() => {})).catch(() => {});
      }
      if (
        err instanceof Error
        && (
          err.message.includes('Blocked cross-origin CDP')
          || err.message.includes('Blocked non-WebSocket CDP')
        )
      ) {
        throw err;
      }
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
    let currentDest = await this.resolveSafeDestination(url);
    let currentUrl = currentDest.url;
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
      const signal = AbortSignal.timeout(15_000);
      const headers = { 'user-agent': 'GoodVibes-Browser/4.0.0-alpha.1' };
      resp = this.fetchImpl === fetch && currentDest.addresses.length > 0
        ? await pinnedHttpRequestAnyAddress(currentUrl, currentDest.addresses, {
            method: 'GET',
            headers,
            signal,
          })
        : await this.fetchImpl(key, {
            redirect: 'manual',
            signal,
            headers,
          });
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get('location');
        if (!loc) break;
        await resp.body?.cancel().catch(() => {});
        if (hop === MAX_REDIRECTS) throw new Error(`Exceeded maximum redirect limit (${MAX_REDIRECTS})`);
        currentDest = await this.resolveSafeDestination(new URL(loc, currentUrl).toString());
        currentUrl = currentDest.url;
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
      url: this.scrubForPage(sanitizedUrl.toString(), pageId, sessionId),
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

  private recordUntrustedRead(
    page: BrowserPageSession,
    readerSessionId: string | undefined,
    rawUrl: string,
    taintText?: string,
  ): void {
    const sids = new Set<string>();
    if (page.sessionId) sids.add(page.sessionId);
    if (readerSessionId) sids.add(readerSessionId);
    if (sids.size === 0) return;
    const origin = (() => {
      try {
        return new URL(rawUrl).origin;
      } catch {
        return rawUrl;
      }
    })();
    for (const sid of sids) {
      this.exposure?.record(sid, 'browser', origin);
      if (taintText !== undefined) {
        this.taintLedger?.recordRead(sid, 'browser', origin, taintText);
      }
    }
  }

  assertPageOwnedBySession(pageId: string, callerSessionId?: string): void {
    const page = this.pages.get(pageId);
    if (!page) throw new Error(`Unknown browser page: ${pageId}`);
    if (callerSessionId !== undefined && page.sessionId !== callerSessionId) {
      throw new Error(
        page.sessionId
          ? `Refused browser access to page "${pageId}": page belongs to another session.`
          : `Refused browser access to page "${pageId}": unowned operator page cannot be accessed by a session-scoped caller.`,
      );
    }
  }

  redactActivityText(text: string): string {
    return redactLocalText(text, this.secretValuesProvider?.());
  }

  /** Capture a ref-indexed interactive control tree (`e1`, `e2`, ...), scrubbed via `CardFieldGuard`. */
  async snapshotControls(pageId: string, readerSessionId?: string): Promise<BrowserPageControlSnapshot> {
    return this.snapshotControlsInternal(pageId, readerSessionId, false);
  }

  /**
   * Non-RPC in-process capability for `mod-payments` (`BrowserCheckoutDriver`):
   * enforces session ownership and returns scrubbed checkout text on secret-contained pages
   * strictly for internal approved-terms and order-confirmation verification.
   */
  async observeCheckoutSnapshot(pageId: string, sessionId: string): Promise<BrowserPageControlSnapshot> {
    this.assertPageOwnedBySession(pageId, sessionId);
    return this.snapshotControlsInternal(pageId, sessionId, true);
  }

  private async snapshotControlsInternal(
    pageId: string,
    readerSessionId: string | undefined,
    allowInternalContainedText: boolean,
  ): Promise<BrowserPageControlSnapshot> {
    if (readerSessionId !== undefined) {
      this.assertPageOwnedBySession(pageId, readerSessionId);
    }
    const page = this.pages.get(pageId);
    if (!page) throw new Error(`Unknown browser page: ${pageId}`);
    const cdp = this.cdpClients.get(pageId);
    if (!cdp) {
      const secretContained = this.hasActiveSecretContainment(pageId);
      const rawSnap = buildControlSnapshot({
        pageId,
        sessionId: this.resolveSnapshotSessionId(pageId, page.sessionId),
        url: page.url,
        title: page.title,
        textExcerpt: secretContained && !allowInternalContainedText ? '[REDACTED_LIVE_SECRET_PAGE]' : page.textExcerpt,
        rawControls: [],
        guard: this.guard,
        extraSecrets: this.secretValuesProvider?.(),
      });
      const redactedSnap: BrowserPageControlSnapshot = secretContained
        ? { ...rawSnap, textExcerpt: '[REDACTED_LIVE_SECRET_PAGE]' }
        : rawSnap;
      this.recordUntrustedRead(
        page,
        readerSessionId,
        page.url,
        secretContained ? undefined : `${rawSnap.title}\n${rawSnap.textExcerpt}`,
      );
      this.controlSnapshots.set(pageId, redactedSnap);
      return secretContained && !allowInternalContainedText ? redactedSnap : rawSnap;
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

    // Optionally run System One `browserControlIdentityBattery` on ambiguous unnamed text inputs.
    // NEVER send raw/unscrubbed control names to judgmentPort, and skip LLM control classification
    // altogether whenever secret/card containment is active on this page.
    const secretContained = this.hasActiveSecretContainment(pageId);
    const port = secretContained ? undefined : this.judgmentPort?.();
    const enrichedControls: RawDomControl[] = [];
    let judgedCount = 0;
    for (const ctrl of controls) {
      if (port && judgedCount < 6 && ctrl.tag === 'input' && !ctrl.autocomplete && ctrl.inputType !== 'password' && ctrl.name) {
        judgedCount += 1;
        try {
          const scrubbedName = this.scrubForPage(ctrl.name, pageId, page.sessionId);
          const idRun = await browserControlIdentityBattery.run(
            port,
            { tag: ctrl.tag, name: scrubbedName, inputType: ctrl.inputType ?? 'text', autocomplete: ctrl.autocomplete ?? '' },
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

    const resolvedLive = parsed.href
      ? await this.resolveLiveUrlWithUserinfoMarker(parsed.href, pageId, page.sessionId)
      : null;
    const rawLiveUrl = resolvedLive ? resolvedLive.safe.toString() : page.url;
    const storedPageUrl = resolvedLive ? resolvedLive.cleanUrl : this.scrubForPage(page.url, pageId, page.sessionId);
    const snapUrl = resolvedLive ? resolvedLive.markedUrl : storedPageUrl;
    const postContained = this.hasActiveSecretContainment(pageId);
    const rawSnap = buildControlSnapshot({
      pageId,
      sessionId: this.resolveSnapshotSessionId(pageId, page.sessionId),
      url: snapUrl,
      title: parsed.title || page.title,
      textExcerpt: postContained && !allowInternalContainedText ? '[REDACTED_LIVE_SECRET_PAGE]' : (parsed.text || ''),
      rawControls: enrichedControls,
      guard: this.guard,
      extraSecrets: this.secretValuesProvider?.(),
    });
    const redactedSnap: BrowserPageControlSnapshot = postContained
      ? { ...rawSnap, textExcerpt: '[REDACTED_LIVE_SECRET_PAGE]' }
      : rawSnap;
    if (!postContained) {
      this.pages.set(pageId, {
        ...page,
        url: storedPageUrl,
        title: rawSnap.title,
        textExcerpt: rawSnap.textExcerpt,
        updatedAt: Date.now(),
      });
      const controlNames = rawSnap.controls.map((c) => c.name).filter(Boolean).join('\n');
      this.recordUntrustedRead(
        page,
        readerSessionId,
        rawLiveUrl,
        `${rawSnap.title}\n${rawSnap.textExcerpt}\n${controlNames}`,
      );
    } else {
      this.recordUntrustedRead(page, readerSessionId, rawLiveUrl);
      if (storedPageUrl !== page.url) {
        this.pages.set(pageId, { ...page, url: storedPageUrl, updatedAt: Date.now() });
      }
    }
    this.controlSnapshots.set(pageId, redactedSnap);
    return postContained && !allowInternalContainedText ? redactedSnap : rawSnap;
  }

  private assertNotBlockedOrderOrContainedSubmit(
    page: BrowserPageSession,
    params: {
      readonly action: string;
      readonly label: string;
      readonly role?: string | undefined;
      readonly selector?: string | undefined;
      readonly submits: boolean;
      readonly formSubmitLabel?: string | undefined;
      readonly paymentActionToken?: object | undefined;
    },
  ): void {
    if (isPaymentCheckoutAction(params.paymentActionToken)) return;
    const safeLabel = this.scrubForPage(params.label || params.selector || '', page.pageId, page.sessionId);
    const trimmedLabel = params.label.trim();
    const labelPlacesOrder = Boolean(trimmedLabel && placesOrder({ name: trimmedLabel, role: params.role }));
    const normalizedSelector = params.selector
      ? params.selector.replace(/[^a-zA-Z0-9]+/g, ' ').trim()
      : '';
    const selectorPlacesOrder = Boolean(
      !trimmedLabel
      && normalizedSelector
      && placesOrder({ name: normalizedSelector, role: params.role }),
    );
    const trimmedFormSubmit = params.formSubmitLabel?.trim() ?? '';
    const formSubmitPlacesOrder = Boolean(
      params.submits
      && trimmedFormSubmit
      && placesOrder({ name: trimmedFormSubmit, role: 'button' }),
    );
    if (labelPlacesOrder || selectorPlacesOrder || formSubmitPlacesOrder) {
      throw new Error(
        `Blocked potentially irreversible form submission (order placement) on "${safeLabel}": ${ORDER_SUBMIT_REFUSAL_FIX}`,
      );
    }
    if (params.submits && this.hasActiveSecretContainment(page.pageId)) {
      throw new Error(
        `Blocked potentially irreversible form submission on secret-contained page "${page.pageId}" ("${safeLabel}"): ${ORDER_SUBMIT_REFUSAL_FIX}`,
      );
    }
  }

  private async assertSafeSubmissionAction(
    page: BrowserPageSession,
    action: string,
    targetLabel: string,
    confirmed?: boolean,
  ): Promise<void> {
    if (confirmed) return;
    const safeLabel = this.scrubForPage(targetLabel, page.pageId, page.sessionId);
    const safeUrl = this.scrubForPage(page.url, page.pageId, page.sessionId);
    const port = this.judgmentPort?.();
    if (port) {
      const safetyRun = await browserActionSafetyBattery.run(
        port,
        { action, targetLabel: safeLabel, url: safeUrl },
        { site: 'mod-browser.action-safety' },
      );
      if (!(safetyRun.readings.safe_to_execute.outcome === 'act' && safetyRun.readings.safe_to_execute.verdict === 'yes')) {
        throw new Error(`Blocked potentially irreversible form submission on "${safeLabel}" pending owner confirmation.`);
      }
      return;
    }
    // Fail-closed fallback when no System One port is configured: block irreversible/destructive submissions
    if (DESTRUCTIVE_SUBMIT_RE.test(safeLabel)) {
      throw new Error(`Blocked potentially irreversible submission on "${safeLabel}" (no System One judgment port configured; pass confirmed: true after explicit owner approval).`);
    }
  }

  /**
   * In-process checkout submit capability for `mod-payments` (`BrowserCheckoutDriver.submitOrder`).
   * NEVER exposed as a public RPC or model tool: mints an unforgeable `WeakSet` payment-flow token
   * so only approved checkout flows can click order-placing or secret-contained submit controls.
   */
  async submitApprovedCheckoutRef(
    pageId: string,
    ref: string,
    sessionId?: string,
    options?: { readonly expectedOrigin?: string | undefined },
  ): Promise<{ readonly ok: boolean; readonly ref: string; readonly action: string; readonly control?: BrowserControlSnapshot | undefined }> {
    if (sessionId !== undefined) {
      this.assertPageOwnedBySession(pageId, sessionId);
    }
    let pinnedOrigin: string | undefined;
    if (options?.expectedOrigin !== undefined) {
      pinnedOrigin = parsePinnedHttpsOrigin(options.expectedOrigin);
      if (!pinnedOrigin) {
        throw new Error('Refused checkout submit: expectedOrigin must be a valid https: origin without URL userinfo.');
      }
    }
    const paymentActionToken = {};
    markPaymentCheckoutAction(paymentActionToken);
    return this.actRefInternal(pageId, { ref, action: 'click', confirmed: true }, paymentActionToken, pinnedOrigin);
  }

  /** Execute a ref-addressed DOM action with identity re-verification and form-submission safety checks. */
  async actRef(
    pageId: string,
    input: BrowserRefActionInput,
  ): Promise<{ readonly ok: boolean; readonly ref: string; readonly action: string; readonly control?: BrowserControlSnapshot | undefined }> {
    return this.actRefInternal(pageId, input, undefined, undefined);
  }

  private async actRefInternal(
    pageId: string,
    input: BrowserRefActionInput,
    paymentActionToken: object | undefined,
    expectedOrigin?: string | undefined,
  ): Promise<{ readonly ok: boolean; readonly ref: string; readonly action: string; readonly control?: BrowserControlSnapshot | undefined }> {
    let pinnedOrigin: string | undefined;
    if (expectedOrigin !== undefined) {
      pinnedOrigin = parsePinnedHttpsOrigin(expectedOrigin);
      if (!pinnedOrigin) {
        throw new Error('Refused checkout submit: expectedOrigin must be a valid https: origin without URL userinfo.');
      }
    }
    const { page, cdp } = this.requireCdp(pageId);
    const snap = this.controlSnapshots.get(pageId) ?? (await this.snapshotControls(pageId));
    const ctrl = snap.controls.find((c) => c.ref === input.ref);
    if (!ctrl && input.action !== 'scroll') {
      throw new Error(`Unknown snapshot ref "${input.ref}" on page "${pageId}"; call browser.snapshotControls first.`);
    }

    const effectiveKey = input.action === 'press' ? (input.key ?? 'Enter') : input.key;
    let gatedBySnapshot = false;
    let liveGated = false;
    if (ctrl) {
      // Outward-effect form submission, order placement, secret-contained submit, and destructive action safety gate
      const targetLabel = ctrl.name || ctrl.selector;
      const submits = isFormSubmittingAction(ctrl, input.action, effectiveKey);
      const isSubmitOrClickAction =
        input.action === 'click'
        || (input.action === 'press' && effectiveKey !== undefined && keyCanSubmit(effectiveKey, true));
      if (isSubmitOrClickAction) {
        const snapFormOrderSubmit = input.action === 'press' && submits && !ctrl.submits && ctrl.inForm
          ? snap.controls.find((c) => c.submits && placesOrder({ name: c.name, role: c.role }))?.name
          : undefined;
        this.assertNotBlockedOrderOrContainedSubmit(page, {
          action: input.action,
          label: ctrl.name,
          role: ctrl.role,
          selector: ctrl.selector,
          submits,
          formSubmitLabel: snapFormOrderSubmit,
          paymentActionToken,
        });
      }
      const destructiveAction = isSubmitOrClickAction && DESTRUCTIVE_SUBMIT_RE.test(targetLabel);
      if (submits || destructiveAction) {
        gatedBySnapshot = true;
        await this.assertSafeSubmissionAction(page, input.action, targetLabel, input.confirmed);
      }

      // Re-verify live DOM identity (tag must still match snapshot) and live submission/order/destructive state before acting
      const originCheckPrefix = pinnedOrigin !== undefined
        ? `
        if (typeof location === 'undefined' || !location || location.protocol !== 'https:') return JSON.stringify({ originError: 'protocol' });
        if (!(() => { try { const u = new URL(location.href); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } })()) return JSON.stringify({ originError: 'userinfo' });
        if ((location.origin || '') !== ${JSON.stringify(pinnedOrigin)}) return JSON.stringify({ originError: 'mismatch' });`
        : '';
      const ownerDocOriginCheck = pinnedOrigin !== undefined
        ? `
        if (el.ownerDocument && el.ownerDocument.location) {
          if (el.ownerDocument.location.origin !== ${JSON.stringify(pinnedOrigin)}) return JSON.stringify({ originError: 'doc_mismatch' });
          if (el.ownerDocument.location.href && !(() => { try { const u = new URL(el.ownerDocument.location.href); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } })()) return JSON.stringify({ originError: 'userinfo' });
        }`
        : '';
      const verifyExpr = `(() => {
        ${FIND_ELEMENT_DEEP_HELPER}
        ${DESCRIBE_DOM_ACTIVATION_HELPER}${originCheckPrefix}
        const el = findEl(${JSON.stringify(ctrl.selector)});
        if (!el) return null;${ownerDocOriginCheck}
        const tag = el.tagName.toLowerCase();
        const selfInfo = describeNode(el);
        const targetInfos = resolveActivationTargets(el).map(describeNode);
        const inForm = selfInfo.inForm || targetInfos.some((t) => t.inForm);
        const submits = selfInfo.submits || targetInfos.some((t) => t.submits);
        const formSubmitLabel = selfInfo.formSubmitLabel || (targetInfos.find((t) => t.formSubmitLabel)?.formSubmitLabel ?? '');
        /* JSON.stringify({ tag, inForm, submits, label }) */
        return JSON.stringify({
          tag,
          inForm,
          submits,
          label: selfInfo.label,
          role: selfInfo.role,
          formSubmitLabel,
          targets: targetInfos,
        });
      })()`;
      const verifyRes = await cdp.send('Runtime.evaluate', { expression: verifyExpr, returnByValue: true });
      const rawVerify = (verifyRes['result'] as { value?: unknown } | undefined)?.value;
      let liveInfo: LiveElementInspectInfo | null = null;
      if (typeof rawVerify === 'string') {
        if (rawVerify.startsWith('{')) {
          try {
            liveInfo = JSON.parse(rawVerify) as LiveElementInspectInfo;
          } catch {
            liveInfo = { tag: rawVerify };
          }
        } else {
          liveInfo = { tag: rawVerify };
        }
      } else if (rawVerify && typeof rawVerify === 'object') {
        liveInfo = rawVerify as LiveElementInspectInfo;
      }
      if (pinnedOrigin !== undefined && liveInfo?.originError) {
        if (liveInfo.originError === 'protocol' || liveInfo.originError === 'userinfo') {
          throw new Error('Refused checkout submit: live page must use https: without URL userinfo.');
        }
        throw new Error(`Refused checkout submit: live page origin drifted from pinned origin "${pinnedOrigin}".`);
      }
      const liveTag = liveInfo?.tag;
      if (liveTag !== ctrl.tag) {
        throw new Error(`Stale ref "${ctrl.ref}": expected <${ctrl.tag}> but found ${String(liveTag ?? 'missing')}; refresh snapshot.`);
      }

      if (isSubmitOrClickAction) {
        const liveTargets = Array.isArray(liveInfo?.targets) ? liveInfo.targets : [];
        const liveInForm = Boolean(liveInfo?.inForm) || liveTargets.some((t) => Boolean(t.inForm));
        const liveSubmits = Boolean(liveInfo?.submits) || liveTargets.some((t) => Boolean(t.submits));
        const rawLiveLabel = String(liveInfo?.label ?? '').trim();
        const liveLabel = rawLiveLabel || targetLabel;
        const liveRole = typeof liveInfo?.role === 'string' && liveInfo.role ? liveInfo.role : ctrl.role;
        const liveSubmittingPress = input.action === 'press' && effectiveKey !== undefined && (
          (liveInForm && keyCanSubmit(effectiveKey, false))
          || (liveSubmits && keyCanSubmit(effectiveKey, true))
        );
        const effectiveLiveSubmits = input.action === 'click'
          ? (liveSubmits || submits)
          : (liveSubmittingPress || submits);
        this.assertNotBlockedOrderOrContainedSubmit(page, {
          action: input.action,
          label: rawLiveLabel || ctrl.name,
          role: liveRole,
          selector: ctrl.selector,
          submits: effectiveLiveSubmits,
          formSubmitLabel: typeof liveInfo?.formSubmitLabel === 'string' ? liveInfo.formSubmitLabel : undefined,
          paymentActionToken,
        });
        for (const t of liveTargets) {
          const tSubmits = input.action === 'click'
            ? (Boolean(t.submits) || effectiveLiveSubmits)
            : (effectiveLiveSubmits
              || (input.action === 'press' && effectiveKey !== undefined && (
                (Boolean(t.inForm) && keyCanSubmit(effectiveKey, false))
                || (Boolean(t.submits) && keyCanSubmit(effectiveKey, true))
              )));
          this.assertNotBlockedOrderOrContainedSubmit(page, {
            action: input.action,
            label: String(t.label ?? '').trim(),
            role: typeof t.role === 'string' && t.role ? t.role : undefined,
            selector: ctrl.selector,
            submits: tSubmits,
            formSubmitLabel: typeof t.formSubmitLabel === 'string' && t.formSubmitLabel
              ? t.formSubmitLabel
              : (typeof liveInfo?.formSubmitLabel === 'string' ? liveInfo.formSubmitLabel : undefined),
            paymentActionToken,
          });
        }
        const destructiveTargetLabel = liveTargets
          .map((t) => String(t.label ?? '').trim())
          .find((lbl) => Boolean(lbl && DESTRUCTIVE_SUBMIT_RE.test(lbl)));
        const liveDestructive = DESTRUCTIVE_SUBMIT_RE.test(liveLabel) || Boolean(destructiveTargetLabel);
        const gateLabel = destructiveTargetLabel || liveLabel;
        const labelDrifted = liveLabel !== targetLabel;
        if (
          labelDrifted
          || (!gatedBySnapshot && (liveSubmits || liveSubmittingPress || liveDestructive))
          || (liveSubmits && !submits)
          || liveDestructive
        ) {
          await this.assertSafeSubmissionAction(page, input.action, gateLabel, input.confirmed);
          liveGated = true;
        } else if (gatedBySnapshot) {
          liveGated = true;
        }
      }
    }

    switch (input.action) {
      case 'click':
        await this.clickInternal(pageId, ctrl!.selector, {
          confirmed: input.confirmed,
          skipSafetyCheck: liveGated,
          paymentActionToken,
          ...(pinnedOrigin !== undefined ? { expectedOrigin: pinnedOrigin } : {}),
        });
        return { ok: true, ref: input.ref, action: 'click', control: ctrl };
      case 'type':
        await this.type(pageId, ctrl!.selector, input.text ?? '');
        return { ok: true, ref: input.ref, action: 'type', control: ctrl };
      case 'select': {
        const val = input.value ?? input.text ?? '';
        const expr = `(() => { ${FIND_ELEMENT_DEEP_HELPER}; const el = findEl(${JSON.stringify(ctrl!.selector)}); if (!el) return false; el.value = ${JSON.stringify(val)}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`;
        const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
        if (!Boolean((res['result'] as { value?: unknown } | undefined)?.value)) {
          throw new Error(`Failed to select value on "${input.ref}"`);
        }
        return { ok: true, ref: input.ref, action: 'select', control: ctrl };
      }
      case 'press': {
        const key = effectiveKey!;
        const expr = `(() => { ${FIND_ELEMENT_DEEP_HELPER}; const el = findEl(${JSON.stringify(ctrl!.selector)}); if (!el) return false; el.focus(); el.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true })); el.dispatchEvent(new KeyboardEvent('keyup', { key: ${JSON.stringify(key)}, bubbles: true })); return true; })()`;
        const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
        if (!Boolean((res['result'] as { value?: unknown } | undefined)?.value)) {
          throw new Error(`Failed to press "${key}" on "${input.ref}" (element no longer attached)`);
        }
        return { ok: true, ref: input.ref, action: 'press', control: ctrl };
      }
      case 'scroll': {
        const dy = Math.max(-5000, Math.min(5000, Math.floor(input.deltaY ?? 480)));
        const expr = ctrl
          ? `(() => { ${FIND_ELEMENT_DEEP_HELPER}; const el = findEl(${JSON.stringify(ctrl.selector)}); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' }); else window.scrollBy(0, ${dy}); return true; })()`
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
    const pageState = page ? this.scrubForPage(`${page.title} (${page.url})`, pageId, page.sessionId) : 'unknown';
    const scrubbedError = this.scrubForPage(errorMessage, pageId, page?.sessionId);
    const port = this.judgmentPort?.();
    if (port) {
      try {
        const run = await browserFailureRemediationBattery.run(
          port,
          { error: scrubbedError.slice(0, 600), pageState },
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
    if (this.hasActiveSecretContainment(pageId)) {
      return {
        pageId,
        evaluatedBy: 'heuristic',
        containsInjection: false,
        pageState: 'secret_contained',
      };
    }
    const safeUrl = this.scrubForPage(page.url, pageId, page.sessionId);
    const safeTitle = this.scrubForPage(page.title, pageId, page.sessionId);
    const safeText = this.scrubForPage(page.textExcerpt, pageId, page.sessionId);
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
          pageContentBattery.run(port, { url: safeUrl, text: safeText.slice(0, 8_000) }, { site: 'mod-browser.assess', signal: controller.signal }),
          pageSummaryBattery.run(port, { title: safeTitle, text: safeText.slice(0, 4_000) }, { site: 'mod-browser.assess', signal: controller.signal }),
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
    const lower = safeText.toLowerCase();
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

  async click(
    pageId: string,
    selector: string,
    options?: { readonly confirmed?: boolean | undefined },
  ): Promise<{ readonly ok: boolean; readonly selector: string }> {
    return this.clickInternal(pageId, selector, { confirmed: options?.confirmed });
  }

  private async clickInternal(
    pageId: string,
    selector: string,
    options?: {
      readonly confirmed?: boolean | undefined;
      readonly skipSafetyCheck?: boolean | undefined;
      readonly paymentActionToken?: object | undefined;
      readonly expectedOrigin?: string | undefined;
    },
  ): Promise<{ readonly ok: boolean; readonly selector: string }> {
    let pinnedOrigin: string | undefined;
    if (options?.expectedOrigin !== undefined) {
      pinnedOrigin = parsePinnedHttpsOrigin(options.expectedOrigin);
      if (!pinnedOrigin) {
        throw new Error('Refused checkout submit: expectedOrigin must be a valid https: origin without URL userinfo.');
      }
    }
    const { page, cdp } = this.requireCdp(pageId);
    if (!options?.skipSafetyCheck) {
      const inspectExpr = `(() => {
        ${FIND_ELEMENT_DEEP_HELPER}
        ${DESCRIBE_DOM_ACTIVATION_HELPER}
        const el = findEl(${JSON.stringify(selector)});
        if (!el) return null;
        const selfInfo = describeNode(el);
        const targetInfos = resolveActivationTargets(el).map(describeNode);
        const submits = selfInfo.submits || targetInfos.some((t) => t.submits);
        const inForm = selfInfo.inForm || targetInfos.some((t) => t.inForm);
        const formSubmitLabel = selfInfo.formSubmitLabel || (targetInfos.find((t) => t.formSubmitLabel)?.formSubmitLabel ?? '');
        /* JSON.stringify({ submits, label }) */
        return JSON.stringify({
          submits,
          inForm,
          role: selfInfo.role,
          label: selfInfo.label,
          formSubmitLabel,
          targets: targetInfos,
        });
      })()`;
      const inspectRes = await cdp.send('Runtime.evaluate', { expression: inspectExpr, returnByValue: true });
      const rawInfo = (inspectRes['result'] as { value?: unknown } | undefined)?.value;
      if (typeof rawInfo === 'string' && rawInfo.startsWith('{')) {
        const info = JSON.parse(rawInfo) as LiveElementInspectInfo;
        const targets = Array.isArray(info.targets) ? info.targets : [];
        const effectiveSubmits = Boolean(info.submits) || targets.some((t) => Boolean(t.submits));
        this.assertNotBlockedOrderOrContainedSubmit(page, {
          action: 'click',
          label: info.label || '',
          role: info.role,
          selector,
          submits: effectiveSubmits,
          formSubmitLabel: info.formSubmitLabel,
          paymentActionToken: options?.paymentActionToken,
        });
        for (const t of targets) {
          this.assertNotBlockedOrderOrContainedSubmit(page, {
            action: 'click',
            label: String(t.label ?? '').trim(),
            role: typeof t.role === 'string' && t.role ? t.role : undefined,
            selector,
            submits: Boolean(t.submits) || effectiveSubmits,
            formSubmitLabel: typeof t.formSubmitLabel === 'string' && t.formSubmitLabel
              ? t.formSubmitLabel
              : info.formSubmitLabel,
            paymentActionToken: options?.paymentActionToken,
          });
        }
        const selfLabel = this.scrubForPage(info.label || selector, pageId, page.sessionId);
        const scrubbedTargetLabels = targets
          .map((t) => String(t.label ?? '').trim())
          .filter(Boolean)
          .map((lbl) => this.scrubForPage(lbl, pageId, page.sessionId));
        const destructiveTargetLabel = scrubbedTargetLabels.find((lbl) => DESTRUCTIVE_SUBMIT_RE.test(lbl));
        const isDestructive = DESTRUCTIVE_SUBMIT_RE.test(selfLabel) || Boolean(destructiveTargetLabel);
        if (effectiveSubmits || isDestructive) {
          const gateLabel = destructiveTargetLabel
            || (DESTRUCTIVE_SUBMIT_RE.test(selfLabel) ? selfLabel : (scrubbedTargetLabels[0] || selfLabel));
          await this.assertSafeSubmissionAction(page, 'click', gateLabel, options?.confirmed);
        }
      } else {
        this.assertNotBlockedOrderOrContainedSubmit(page, {
          action: 'click',
          label: '',
          selector,
          submits: this.hasActiveSecretContainment(pageId),
          paymentActionToken: options?.paymentActionToken,
        });
      }
    }
    const expr = pinnedOrigin !== undefined
      ? `(() => {
          ${FIND_ELEMENT_DEEP_HELPER}
          if (typeof location === 'undefined' || !location || location.protocol !== 'https:') return 'origin_protocol';
          if (!(() => { try { const u = new URL(location.href); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } })()) return 'origin_userinfo';
          if ((location.origin || '') !== ${JSON.stringify(pinnedOrigin)}) return 'origin_mismatch';
          const el = findEl(${JSON.stringify(selector)});
          if (!el) return 'missing';
          if (el.ownerDocument && el.ownerDocument.location) {
            if (el.ownerDocument.location.origin !== ${JSON.stringify(pinnedOrigin)}) return 'doc_origin_mismatch';
            if (el.ownerDocument.location.href && !(() => { try { const u = new URL(el.ownerDocument.location.href); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } })()) return 'origin_userinfo';
          }
          el.click();
          return 'ok';
        })()`
      : `(() => { ${FIND_ELEMENT_DEEP_HELPER}; const el = findEl(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`;
    const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
    const rawVal = (res['result'] as { value?: unknown } | undefined)?.value;
    if (pinnedOrigin !== undefined) {
      if (rawVal === 'origin_protocol' || rawVal === 'origin_userinfo') {
        throw new Error('Refused checkout submit: live page must use https: without URL userinfo.');
      }
      if (rawVal === 'origin_mismatch' || rawVal === 'doc_origin_mismatch') {
        throw new Error(`Refused checkout submit: live page origin drifted from pinned origin "${pinnedOrigin}".`);
      }
      if (rawVal === 'missing' || rawVal === false || rawVal === null || rawVal === undefined) {
        throw new Error(`Element not found for selector "${selector}"`);
      }
      if (rawVal !== 'ok' && rawVal !== true) {
        throw new Error(`Refused checkout submit: unexpected origin verification result for "${selector}".`);
      }
    } else {
      const ok = Boolean(rawVal);
      if (!ok) throw new Error(`Element not found for selector "${selector}"`);
    }
    return { ok: true, selector };
  }

  async type(pageId: string, selector: string, text: string): Promise<{ readonly ok: boolean; readonly selector: string }> {
    const { cdp } = this.requireCdp(pageId);
    const expr = `(() => {
      ${FIND_ELEMENT_DEEP_HELPER}
      const el = findEl(${JSON.stringify(selector)});
      if (!el) return 'missing';
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (tag === 'input' && type === 'hidden') return 'hidden';
      el.focus();
      el.value = ${JSON.stringify(text)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return 'ok';
    })()`;
    const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
    const status = String((res['result'] as { value?: unknown } | undefined)?.value ?? 'missing');
    if (status === 'hidden') throw new Error(`Refused typing into hidden input "${selector}"`);
    if (status !== 'ok') throw new Error(`Input not found for selector "${selector}"`);
    return { ok: true, selector };
  }

  /**
   * Atomic secret-fill batch for in-process callers (`mod-payments` `fillCard`):
   * arms containment lock BEFORE probing/typing, verifies every selector (and payment-input identity
   * when `verifyPaymentFields` is set, including same-origin iframes) before typing any character,
   * and suppresses raw driver errors so secret values/lengths never leak.
   */
  async fillSecretBatch(
    pageId: string,
    entries: readonly SecretFillTarget[],
    sessionIdOrOpts?: string | {
      readonly sessionId?: string | undefined;
      readonly secretFieldNames?: readonly string[] | undefined;
      readonly verifyPaymentFields?: boolean | undefined;
      readonly requireCredentialInput?: boolean | undefined;
      readonly expectedOrigin?: string | undefined;
    },
  ): Promise<SecretFillBatchResult> {
    const sessionId = typeof sessionIdOrOpts === 'string' ? sessionIdOrOpts : sessionIdOrOpts?.sessionId;
    if (sessionId !== undefined) {
      this.assertPageOwnedBySession(pageId, sessionId);
    }
    const { page, cdp } = this.requireCdp(pageId);
    const liveUrl = (await this.getLivePageUrl(pageId)) ?? page.url;
    let liveParsed: URL;
    try {
      liveParsed = new URL(liveUrl);
    } catch {
      return { ok: false, filled: [], reason: 'Refused secret fill: checkout/credential page must use https: without URL userinfo.' };
    }
    if (
      liveParsed.protocol !== 'https:'
      || liveParsed.username
      || liveParsed.password
      || !liveParsed.origin
      || liveParsed.origin === 'null'
    ) {
      return { ok: false, filled: [], reason: 'Refused secret fill: checkout/credential page must use https: without URL userinfo.' };
    }
    const liveOrigin = liveParsed.origin;
    const requestedOrigin = typeof sessionIdOrOpts === 'object' ? sessionIdOrOpts?.expectedOrigin : undefined;
    let expectedOrigin = liveOrigin;
    if (requestedOrigin !== undefined) {
      const canonicalRequested = (() => {
        try {
          const parsed = new URL(requestedOrigin.trim());
          if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return '';
          return parsed.origin && parsed.origin !== 'null' ? parsed.origin : '';
        } catch {
          return '';
        }
      })();
      if (!canonicalRequested || liveOrigin !== canonicalRequested) {
        return {
          ok: false,
          filled: [],
          reason: 'Refused secret fill: live page origin drifted from expected origin.',
        };
      }
      expectedOrigin = canonicalRequested;
    }

    const secretFieldNames = typeof sessionIdOrOpts === 'object' && sessionIdOrOpts?.secretFieldNames
      ? new Set(sessionIdOrOpts.secretFieldNames)
      : null;
    const verifyPaymentFields = typeof sessionIdOrOpts === 'object' && Boolean(sessionIdOrOpts?.verifyPaymentFields);
    const requireCredentialInput = typeof sessionIdOrOpts === 'object' && Boolean(sessionIdOrOpts?.requireCredentialInput);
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
    const requireArmedGuard = valuesToArm.some((v) => v.trim().length >= 3);
    if (requireArmedGuard && !this.guard.hasLiveMaterial(sid, pageId)) {
      return { ok: false, filled: [], reason: 'Refused secret fill: secret redaction guard is not active for this page.' };
    }

    const buildSecretTargetCheckExpr = (selector: string, fieldName?: string): string => {
      const isExplicitExpiryField = fieldName === 'expiry' || fieldName === 'expMonth' || fieldName === 'expYear';
      const allowSelectField = fieldName === 'expMonth' || fieldName === 'expYear';
      const hasExplicitFieldName = Boolean(fieldName);
      const isExplicitNonExpiryCardField = Boolean(
        fieldName && ['number', 'securityCode', 'cardholderName', 'postalCode'].includes(fieldName),
      );
      return `
        ${FIND_ELEMENT_DEEP_HELPER}
        if (typeof location === 'undefined' || !location || location.protocol !== 'https:') return false;
        if (!(() => { try { const u = new URL(String(location.href || '')); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } })()) return false;
        if (String(location.origin || '') !== ${JSON.stringify(expectedOrigin)}) return false;
        const el = findEl(${JSON.stringify(selector)});
        if (!el) return false;
        if (el.ownerDocument && el.ownerDocument.location) {
          if (el.ownerDocument.location.origin !== ${JSON.stringify(expectedOrigin)}) return false;
          if (el.ownerDocument.location.href && !(() => { try { const u = new URL(el.ownerDocument.location.href); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } })()) return false;
        }
        const tag = el.tagName.toLowerCase();
        const type = (el.getAttribute('type') || '').trim().toLowerCase();
        if (tag === 'input' && type === 'hidden') return false;
        const role = (el.getAttribute('role') || '').trim().toLowerCase();
        const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
        const meta = (el.id + ' ' + (el.getAttribute('name') || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('placeholder') || '')).toLowerCase();
        const allowedBaseTypes = ['', 'text', 'password', 'tel', 'number'];
        const unsafeMetaRe = /(?:^|[^a-z0-9])(search|query|comment|message|notes?|feedback|review|chat|memo|bio|subject|body)(?:$|[^a-z0-9])/i;
        if (${JSON.stringify(verifyPaymentFields)}) {
          if (tag !== 'input' && tag !== 'select') return false;
          if (role === 'searchbox') return false;
          if (tag === 'select') {
            const isSelectAllowed = ${JSON.stringify(allowSelectField)}
              || (!${JSON.stringify(hasExplicitFieldName)} && /cc-exp|expir(?:y|ation)|exp[-_\\s]?(?:month|year|mm|yy)|\\b(?:exp|month|year)\\b/i.test(ac + ' ' + meta));
            if (!isSelectAllowed) return false;
          }
          if (tag === 'input') {
            const isExpiryMeta = ${JSON.stringify(isExplicitExpiryField)}
              || (!${JSON.stringify(isExplicitNonExpiryCardField)} && /cc-exp|card_expiry|expir(?:y|ation)|exp[-_\\s]?(?:date|month|year)|mm\\s*\\/\\s*yy/.test(ac + ' ' + meta));
            const allowedTypes = isExpiryMeta ? [...allowedBaseTypes, 'month'] : allowedBaseTypes;
            if (!allowedTypes.includes(type)) return false;
          }
          if (unsafeMetaRe.test(meta)) return false;
        }
        if (${JSON.stringify(requireCredentialInput)}) {
          if (tag !== 'input') return false;
          if (role === 'searchbox') return false;
          if (!allowedBaseTypes.includes(type)) return false;
          if (unsafeMetaRe.test(meta)) return false;
          const isCred = type === 'password' || /password|one-time-code|otp|token|secret|passcode/.test(ac + ' ' + meta);
          if (!isCred) return false;
        }
      `;
    };

    return executeSecretFillBatch(
      {
        probeSelector: async (selector, fieldName) => {
          const expr = `(() => {
            ${buildSecretTargetCheckExpr(selector, fieldName)}
            return true;
          })()`;
          const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
          return Boolean((res['result'] as { value?: unknown } | undefined)?.value);
        },
        typeIntoSelector: async (selector, value, fieldName) => {
          if (requireArmedGuard && !this.guard.hasLiveMaterial(sid, pageId)) {
            return false;
          }
          const expr = `(() => {
            ${buildSecretTargetCheckExpr(selector, fieldName)}
            el.focus();
            el.value = ${JSON.stringify(value)};
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          })()`;
          const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
          return Boolean((res['result'] as { value?: unknown } | undefined)?.value);
        },
      },
      entries,
    );
  }

  /**
   * Inject an encrypted secret directly into a verified password/credential DOM input without ever
   * echoing plaintext to the model or logs. Enforces strict secret-key allow/denylist,
   * `browserCredentialPageBattery` legitimacy verification, and password/credential target input verification.
   */
  async secretFill(
    pageId: string,
    selector: string,
    secretKey: string,
    options: { readonly expectedSite: string },
  ): Promise<{ readonly ok: boolean; readonly selector: string; readonly secretKey: string }> {
    const trimmedKey = secretKey.trim();
    if (!isAllowedBrowserSecretKey(trimmedKey)) {
      throw new Error(`Refused browser.secretFill for restricted internal/infrastructure secret "${trimmedKey}" — internal vault credentials, relay keys, MCP tokens, and cloud/provider API keys cannot be filled via generic browser.secretFill.`);
    }
    const { page } = this.requireCdp(pageId);
    if (!options || typeof options.expectedSite !== 'string') {
      throw new Error('Refused browser.secretFill: expectedSite is required and must be a canonical multi-label hostname.');
    }
    const expectedSite = validateExpectedSite(options.expectedSite);
    const liveUrl = (await this.getLivePageUrl(pageId)) ?? page.url;
    let liveParsed: URL;
    try {
      liveParsed = new URL(liveUrl);
    } catch {
      throw new Error('Refused browser.secretFill: checkout/credential page must use https: without URL userinfo.');
    }
    if (
      liveParsed.protocol !== 'https:'
      || liveParsed.username
      || liveParsed.password
      || !liveParsed.origin
      || liveParsed.origin === 'null'
    ) {
      throw new Error('Refused browser.secretFill: checkout/credential page must use https: without URL userinfo.');
    }
    const currentHost = liveParsed.hostname.toLowerCase();
    const currentOrigin = liveParsed.origin;
    if (!currentHost || (currentHost !== expectedSite && !currentHost.endsWith(`.${expectedSite}`))) {
      throw new Error(`Refused browser.secretFill: current page host "${currentHost}" does not match expected site "${expectedSite}".`);
    }
    let verifiedUrl = liveUrl;
    const port = this.judgmentPort?.();
    if (port) {
      const livePage = this.pages.get(pageId) ?? page;
      const safeLiveUrl = this.scrubForPage(liveUrl, pageId, livePage.sessionId);
      const safeLiveTitle = this.scrubForPage(livePage.title, pageId, livePage.sessionId);
      const credRun = await browserCredentialPageBattery.run(
        port,
        { url: safeLiveUrl, title: safeLiveTitle, expectedSite },
        { site: 'mod-browser.credential-page' },
      );
      if (!(credRun.readings.legitimate_surface.outcome === 'act' && credRun.readings.legitimate_surface.verdict === 'yes')) {
        throw new Error(`Refused browser.secretFill: page "${safeLiveUrl}" failed credential-surface legitimacy verification.`);
      }
      const postUrl = (await this.getLivePageUrl(pageId)) ?? page.url;
      let postParsed: URL;
      try {
        postParsed = new URL(postUrl);
      } catch {
        throw new Error('Refused browser.secretFill: checkout/credential page must use https: without URL userinfo.');
      }
      if (
        postParsed.protocol !== 'https:'
        || postParsed.username
        || postParsed.password
        || !postParsed.origin
        || postParsed.origin === 'null'
      ) {
        throw new Error('Refused browser.secretFill: checkout/credential page must use https: without URL userinfo.');
      }
      const postHost = postParsed.hostname.toLowerCase();
      const postOrigin = postParsed.origin;
      if (
        !postHost
        || !postOrigin
        || postOrigin === 'null'
        || postHost !== currentHost
        || (currentOrigin && postOrigin !== currentOrigin)
        || (postHost !== expectedSite && !postHost.endsWith(`.${expectedSite}`))
      ) {
        throw new Error(
          `Refused browser.secretFill: page host "${postHost || 'unknown'}" drifted from "${currentHost || expectedSite}" after credential verification.`,
        );
      }
      verifiedUrl = postUrl;
    }
    let verifiedParsed: URL;
    try {
      verifiedParsed = new URL(verifiedUrl);
    } catch {
      throw new Error('Refused browser.secretFill: checkout/credential page must use https: without URL userinfo.');
    }
    if (
      verifiedParsed.protocol !== 'https:'
      || verifiedParsed.username
      || verifiedParsed.password
      || !verifiedParsed.origin
      || verifiedParsed.origin === 'null'
    ) {
      throw new Error('Refused browser.secretFill: checkout/credential page must use https: without URL userinfo.');
    }
    const expectedOrigin = verifiedParsed.origin;
    const secretVal = this.secretResolver?.(trimmedKey);
    if (!secretVal) throw new Error(`Secret "${trimmedKey}" is not configured`);
    const res = await this.fillSecretBatch(
      pageId,
      [{ fieldName: trimmedKey, selector, value: secretVal }],
      { requireCredentialInput: true, expectedOrigin },
    );
    if (!res.ok) throw new Error(res.reason ?? `Failed to fill secret "${trimmedKey}" (target must be a password/credential input)`);
    return { ok: true, selector, secretKey: trimmedKey };
  }

  async screenshot(pageId: string, readerSessionId?: string): Promise<{ readonly mimeType: string; readonly dataBase64: string }> {
    if (readerSessionId !== undefined) {
      this.assertPageOwnedBySession(pageId, readerSessionId);
    }
    if (this.hasActiveSecretContainment(pageId)) {
      throw new Error(`Refused screenshot on page "${pageId}" because live secret or payment card material is armed on this page.`);
    }
    const { page, cdp } = this.requireCdp(pageId);
    const res = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const data = typeof res['data'] === 'string' ? res['data'] : '';
    if (!data) throw new Error('CDP screenshot returned empty image');
    const origin = (() => {
      try {
        return new URL(page.url).origin;
      } catch {
        return page.url;
      }
    })();
    const safeTitle = this.scrubForPage(page.title, pageId, page.sessionId);
    this.recordUntrustedRead(page, readerSessionId, page.url, `${origin}\n${safeTitle}`);
    return { mimeType: 'image/png', dataBase64: data };
  }

  async evaluate(pageId: string, expression: string, readerSessionId?: string): Promise<{ readonly value: string }> {
    if (readerSessionId !== undefined) {
      this.assertPageOwnedBySession(pageId, readerSessionId);
    }
    if (this.hasActiveSecretContainment(pageId)) {
      throw new Error(`Refused DOM evaluation on page "${pageId}" because live secret or payment card material is armed on this page.`);
    }
    const { page, cdp } = this.requireCdp(pageId);
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true });
    const val = (res['result'] as { value?: unknown } | undefined)?.value;
    const raw = typeof val === 'string' ? val : JSON.stringify(val ?? null);
    const scrubbed = this.scrubForPage(raw.slice(0, 32 * 1024), pageId, page.sessionId);
    this.recordUntrustedRead(page, readerSessionId, page.url, scrubbed);
    return { value: scrubbed };
  }

  async cookies(pageId: string, readerSessionId?: string): Promise<{ readonly cookies: Array<{ readonly name: string; readonly domain: string; readonly path: string; readonly secure: boolean }> }> {
    if (readerSessionId !== undefined) {
      this.assertPageOwnedBySession(pageId, readerSessionId);
    }
    if (this.hasActiveSecretContainment(pageId)) {
      throw new Error('Refused browser.cookies while secret containment is active on this page.');
    }
    const { page, cdp } = this.requireCdp(pageId);
    const res = await cdp.send('Network.getCookies');
    const rawList = Array.isArray(res['cookies']) ? res['cookies'] : [];
    const cookies = rawList
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
      .map((c) => ({
        name: this.scrubForPage(String(c['name'] ?? ''), pageId, page.sessionId),
        domain: this.scrubForPage(String(c['domain'] ?? ''), pageId, page.sessionId),
        path: this.scrubForPage(String(c['path'] ?? '/'), pageId, page.sessionId),
        secure: Boolean(c['secure']),
      }));
    const cookieSummary = cookies.length > 0
      ? cookies.map((c) => `${c.name}; domain=${c.domain}; path=${c.path}`).join('\n').slice(0, 32 * 1024)
      : page.url;
    this.recordUntrustedRead(page, readerSessionId, page.url, cookieSummary);
    return { cookies };
  }

  snapshot(pageId: string, readerSessionId?: string): BrowserPageSession {
    if (readerSessionId !== undefined) {
      this.assertPageOwnedBySession(pageId, readerSessionId);
    }
    const page = this.pages.get(pageId);
    if (!page) throw new Error(`Unknown browser page: ${pageId}`);
    const safeUrl = this.scrubForPage(page.url, pageId, page.sessionId);
    const safeTitle = this.scrubForPage(page.title, pageId, page.sessionId);
    if (this.hasActiveSecretContainment(pageId)) {
      this.recordUntrustedRead(page, readerSessionId, page.url);
      return {
        ...page,
        url: safeUrl,
        title: safeTitle,
        textExcerpt: '[REDACTED_LIVE_SECRET_PAGE]',
      };
    }
    const safeText = this.scrubForPage(page.textExcerpt, pageId, page.sessionId);
    this.recordUntrustedRead(page, readerSessionId, page.url, `${safeTitle}\n${safeText}`);
    return {
      ...page,
      url: safeUrl,
      title: safeTitle,
      textExcerpt: safeText,
    };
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
    const rawItems = readLocalBrowserHistory(profile, options);
    const extraSecrets = this.secretValuesProvider?.();
    const items = rawItems.map((it) => ({
      ...it,
      url: this.guard.redact(redactLocalText(it.url, extraSecrets), options?.sessionId),
      title: this.guard.redact(redactLocalText(it.title, extraSecrets), options?.sessionId),
    }));
    // Reading browser history exposes the session to untrusted external webpage titles/URLs
    if (options?.sessionId && items.length > 0) {
      this.exposure?.record(options.sessionId, 'browser', `browser-history:${profile.id}`);
      const allHistory = items.map((it) => `${it.title} ${it.url}`).join('\n');
      this.taintLedger?.recordRead(options.sessionId, 'browser', `browser-history:${profile.id}`, allHistory);
    }
    return { profile, items };
  }

  list(sessionId?: string): BrowserPageSession[] {
    const pages = sessionId !== undefined
      ? [...this.pages.values()].filter((p) => p.sessionId === sessionId)
      : [...this.pages.values()];
    return pages.map((p) => {
      const safeUrl = this.scrubForPage(p.url, p.pageId, p.sessionId);
      const safeTitle = this.scrubForPage(p.title, p.pageId, p.sessionId);
      const contained = this.hasActiveSecretContainment(p.pageId);
      if (sessionId) {
        this.recordUntrustedRead(p, sessionId, p.url, `${safeTitle}\n${safeUrl}`);
      }
      return {
        ...p,
        url: safeUrl,
        title: safeTitle,
        textExcerpt: contained ? '[REDACTED_LIVE_SECRET_PAGE]' : '[OMITTED_USE_SNAPSHOT]',
      };
    });
  }

  close(pageId: string, callerSessionId?: string): boolean {
    if (callerSessionId !== undefined) {
      this.assertPageOwnedBySession(pageId, callerSessionId);
    }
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
    const targetInfo = this.cdpTargetIds.get(pageId);
    this.cdpTargetIds.delete(pageId);
    if (cdp) {
      this.cdpClients.delete(pageId);
      // Close the Chromium tab/target cleanly before closing the CDP WebSocket so tabs never leak
      const closeTab = targetInfo?.targetId
        ? cdp.send('Target.closeTarget', { targetId: targetInfo.targetId }).catch(() => cdp.send('Page.close').catch(() => {}))
        : cdp.send('Page.close').catch(() => {});
      void closeTab.finally(() => {
        cdp.close();
      });
      if (targetInfo?.targetId) {
        void this.cdpServiceFetch(targetInfo.cdpBaseUrl, `/json/close/${encodeURIComponent(targetInfo.targetId)}`, {
          method: 'GET',
          timeoutMs: 2_000,
        }).then((r) => r.resp.body?.cancel().catch(() => {})).catch(() => {});
      }
    }
    return this.pages.delete(pageId);
  }

  /** Close all open browser pages owned by `sessionId` and disarm any live guard material armed for `sessionId`. */
  closePagesForSession(sessionId: string): number {
    let closed = 0;
    for (const [pageId, page] of [...this.pages.entries()]) {
      const armedSids = this.armedSessionsByPage.get(pageId);
      if (page.sessionId === sessionId) {
        if (this.close(pageId)) closed += 1;
      } else if (armedSids?.has(sessionId)) {
        this.guard.disarm(sessionId, pageId);
        armedSids.delete(sessionId);
        if (armedSids.size === 0) this.armedSessionsByPage.delete(pageId);
      }
    }
    return closed;
  }

  async clear(): Promise<void> {
    for (const id of [...this.pages.keys()]) {
      this.close(id);
    }
    this.secretFilledPages.clear();
    this.controlSnapshots.clear();
    await this.chromiumManager.shutdown().catch(() => {});
  }
}

function validateExpectedSite(raw: string): string {
  const rawSite = raw.trim().toLowerCase();
  const parts = rawSite.split('.');
  const tld = parts[parts.length - 1] ?? '';
  const validSite = Boolean(
    rawSite
    && rawSite.length <= 253
    && !/[\s/?#:@\\*]/.test(rawSite)
    && !rawSite.startsWith('.')
    && !rawSite.endsWith('.')
    && !rawSite.includes('..')
    && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(rawSite)
    && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(rawSite)
    && (/[a-z]/.test(tld) || tld.startsWith('xn--')),
  );
  if (!validSite) {
    throw new Error(
      `Refused browser.secretFill: invalid expectedSite "${raw}" — expected a canonical multi-label hostname.`,
    );
  }
  if (isPublicSuffix(rawSite) || registrableDomain(rawSite) === null) {
    throw new Error(
      `Refused browser.secretFill: invalid expectedSite "${raw}" — bare public suffixes and shared hosting domains are not allowed.`,
    );
  }
  return rawSite;
}

export function createBrowserModule(
  controllerOrFactory: BrowserController | (() => BrowserController) = () => new BrowserController(),
  options?: {
    readonly onReady?: ((ctrl: BrowserController | null) => void) | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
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
      const assertOwnerSession = (method: string, sessionId?: string): void => {
        if (sessionId !== undefined && options?.isNonOwnerSession?.(sessionId)) {
          throw new Error(
            `Refused ${method}: non-owner / peer-exposed session "${sessionId}" cannot access private owner browser.`,
          );
        }
      };
      ctx.registerRpc({
        method: 'browser.launch',
        riskClass: 'admin',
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
        riskClass: 'admin',
        description: 'Inspect managed Chromium runtime status and open page count',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ managed: ctrl.getManagedChromiumStatus(), openPages: ctrl.list().length }),
      });
      ctx.registerRpc({
        method: 'browser.shutdown',
        riskClass: 'admin',
        description: 'Gracefully stop the managed local Chromium process',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          await ctrl.shutdownManagedChromium();
          return { stopped: true };
        },
      });
      ctx.registerRpc({
        method: 'browser.open',
        riskClass: 'admin',
        description: 'Open a web URL safely and record session external exposure',
        inputSchema: z.object({ url: z.string().min(1), sessionId: z.string().optional() }),
        handler: async (p) => {
          assertOwnerSession('browser.open', p.sessionId);
          return ctrl.open(p.url, p.sessionId);
        },
      });
      ctx.registerRpc({
        method: 'browser.snapshot',
        riskClass: 'admin',
        description: 'Read current text snapshot of an open browser page',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().min(1).optional() }),
        handler: async (p) => {
          assertOwnerSession('browser.snapshot', p.sessionId);
          if (p.sessionId !== undefined) ctrl.assertPageOwnedBySession(p.pageId, p.sessionId);
          return ctrl.snapshot(p.pageId, p.sessionId);
        },
      });
      ctx.registerRpc({
        method: 'browser.snapshotControls',
        riskClass: 'admin',
        description: 'Capture a scrubbed, ref-indexed DOM/accessibility control snapshot (`e1`, `e2`, ...)',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().min(1).optional() }),
        handler: async (p) => {
          assertOwnerSession('browser.snapshotControls', p.sessionId);
          if (p.sessionId !== undefined) ctrl.assertPageOwnedBySession(p.pageId, p.sessionId);
          const snap = await ctrl.snapshotControls(p.pageId, p.sessionId);
          return ctrl.isSecretContained(p.pageId)
            ? { ...snap, textExcerpt: '[REDACTED_LIVE_SECRET_PAGE]' }
            : snap;
        },
      });
      ctx.registerRpc({
        method: 'browser.actRef',
        riskClass: 'admin',
        description: 'Execute a ref-addressed DOM action (click, type, select, press, scroll) with identity verification',
        inputSchema: z.object({
          pageId: z.string().min(1),
          ref: z.string().min(1),
          action: z.enum(['click', 'type', 'select', 'press', 'scroll']),
          text: z.string().optional(),
          value: z.string().optional(),
          key: z.string().optional(),
          deltaY: z.number().int().optional(),
          confirmed: z.boolean().optional(),
          sessionId: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('browser.actRef', p.sessionId);
          if (p.sessionId !== undefined) ctrl.assertPageOwnedBySession(p.pageId, p.sessionId);
          return ctrl.actRef(p.pageId, p);
        },
      });
      ctx.registerRpc({
        method: 'browser.click',
        riskClass: 'admin',
        description: 'Click a DOM element by CSS selector on a CDP browser page',
        inputSchema: z.object({
          pageId: z.string().min(1),
          selector: z.string().min(1),
          confirmed: z.boolean().optional(),
          sessionId: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('browser.click', p.sessionId);
          if (p.sessionId !== undefined) ctrl.assertPageOwnedBySession(p.pageId, p.sessionId);
          return ctrl.click(p.pageId, p.selector, { confirmed: p.confirmed });
        },
      });
      ctx.registerRpc({
        method: 'browser.type',
        riskClass: 'admin',
        description: 'Type text into a DOM input by CSS selector on a CDP browser page',
        inputSchema: z.object({
          pageId: z.string().min(1),
          selector: z.string().min(1),
          text: z.string(),
          sessionId: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('browser.type', p.sessionId);
          if (p.sessionId !== undefined) ctrl.assertPageOwnedBySession(p.pageId, p.sessionId);
          return ctrl.type(p.pageId, p.selector, p.text);
        },
      });
      ctx.registerRpc({
        method: 'browser.secretFill',
        riskClass: 'admin',
        description: 'Fill a verified password/credential DOM input with an allowed secret without exposing plaintext to the model',
        inputSchema: z.object({
          pageId: z.string().min(1),
          selector: z.string().min(1),
          secretKey: z.string().min(1),
          expectedSite: z.string().trim().min(1).refine(
            (val) => {
              try {
                validateExpectedSite(val);
                return true;
              } catch {
                return false;
              }
            },
            { message: 'expectedSite must be a canonical multi-label hostname' },
          ),
          sessionId: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('browser.secretFill', p.sessionId);
          if (p.sessionId !== undefined) ctrl.assertPageOwnedBySession(p.pageId, p.sessionId);
          return ctrl.secretFill(p.pageId, p.selector, p.secretKey, { expectedSite: p.expectedSite });
        },
      });
      ctx.registerRpc({
        method: 'browser.screenshot',
        riskClass: 'admin',
        description: 'Capture a PNG screenshot of a CDP browser page',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().min(1).optional() }),
        handler: async (p) => {
          assertOwnerSession('browser.screenshot', p.sessionId);
          if (p.sessionId !== undefined) ctrl.assertPageOwnedBySession(p.pageId, p.sessionId);
          return ctrl.screenshot(p.pageId, p.sessionId);
        },
      });
      ctx.registerRpc({
        method: 'browser.evaluate',
        riskClass: 'admin',
        description: 'Evaluate JavaScript in a CDP browser page and return redacted result',
        inputSchema: z.object({ pageId: z.string().min(1), expression: z.string().min(1), sessionId: z.string().min(1).optional() }),
        handler: async (p) => {
          assertOwnerSession('browser.evaluate', p.sessionId);
          if (p.sessionId !== undefined) ctrl.assertPageOwnedBySession(p.pageId, p.sessionId);
          return ctrl.evaluate(p.pageId, p.expression, p.sessionId);
        },
      });
      ctx.registerRpc({
        method: 'browser.cookies',
        riskClass: 'admin',
        description: 'List cookie metadata (names/domains, never values) for a CDP browser page',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().min(1).optional() }),
        handler: async (p) => {
          assertOwnerSession('browser.cookies', p.sessionId);
          if (p.sessionId !== undefined) ctrl.assertPageOwnedBySession(p.pageId, p.sessionId);
          return ctrl.cookies(p.pageId, p.sessionId);
        },
      });
      ctx.registerRpc({
        method: 'browser.assessSafety',
        riskClass: 'admin',
        description: 'Assess an open browser page for prompt injection and login/CAPTCHA walls',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().min(1).optional() }),
        handler: async (p) => {
          assertOwnerSession('browser.assessSafety', p.sessionId);
          if (p.sessionId !== undefined) ctrl.assertPageOwnedBySession(p.pageId, p.sessionId);
          return ctrl.assessPageSafety(p.pageId);
        },
      });
      ctx.registerRpc({
        method: 'browser.remediateFailure',
        riskClass: 'admin',
        description: 'Classify a browser DOM/navigation failure into a concrete recovery strategy',
        inputSchema: z.object({ pageId: z.string().min(1), errorMessage: z.string().min(1), sessionId: z.string().min(1).optional() }),
        handler: async (p) => {
          assertOwnerSession('browser.remediateFailure', p.sessionId);
          if (p.sessionId !== undefined) ctrl.assertPageOwnedBySession(p.pageId, p.sessionId);
          return ctrl.remediateFailure(p.pageId, p.errorMessage);
        },
      });
      ctx.registerRpc({
        method: 'browser.history.profiles',
        riskClass: 'admin',
        description: 'Discover local Chromium, Firefox, and Safari browser history profiles',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ profiles: ctrl.discoverHistoryProfiles() }),
      });
      ctx.registerRpc({
        method: 'browser.history.read',
        riskClass: 'admin',
        description: 'Read sanitized history & bookmarks from a local browser profile via locked-DB copy (taints session)',
        inputSchema: z.object({
          profileId: z.string().min(1),
          limit: z.number().int().min(1).max(500).optional(),
          sinceMs: z.number().int().nonnegative().optional(),
          domain: z.string().min(1).optional(),
          sessionId: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('browser.history.read', p.sessionId);
          return ctrl.readHistory(p.profileId, p);
        },
      });
      ctx.registerRpc({
        method: 'browser.list',
        riskClass: 'admin',
        description: 'List open browser pages',
        inputSchema: z.object({ sessionId: z.string().min(1).optional() }).optional(),
        handler: async (p) => {
          assertOwnerSession('browser.list', p?.sessionId);
          return { pages: ctrl.list(p?.sessionId) };
        },
      });
      ctx.registerRpc({
        method: 'browser.close',
        riskClass: 'admin',
        description: 'Close a browser page session',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().min(1).optional() }),
        handler: async (p) => {
          assertOwnerSession('browser.close', p.sessionId);
          if (p.sessionId !== undefined) ctrl.assertPageOwnedBySession(p.pageId, p.sessionId);
          return { closed: ctrl.close(p.pageId, p.sessionId) };
        },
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
            return `Opening ${ctrl.redactActivityText(parsed.toString())}`;
          } catch {
            return 'Opening URL';
          }
        },
        execute: async (input, toolCtx) => {
          if (options?.isNonOwnerSession?.(toolCtx?.sessionId ?? '')) {
            return {
              output: 'Refused browser_open: non-owner / peer-exposed session cannot access private owner browser.',
              isError: true,
            };
          }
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
        execute: async (input, toolCtx) => {
          if (options?.isNonOwnerSession?.(toolCtx?.sessionId ?? '')) {
            return {
              output: 'Refused browser_snapshot: non-owner / peer-exposed session cannot read private owner data.',
              isError: true,
            };
          }
          const p = input as { pageId: string };
          ctrl.assertPageOwnedBySession(p.pageId, toolCtx?.sessionId);
          const snap = await ctrl.snapshotControls(p.pageId, toolCtx?.sessionId);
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
        activityLabel: (i) => ctrl.redactActivityText(`Browser ${(i as { action?: string }).action ?? 'act'} on ${(i as { ref?: string }).ref ?? ''}`),
        execute: async (input, toolCtx) => {
          if (options?.isNonOwnerSession?.(toolCtx?.sessionId ?? '')) {
            return {
              output: 'Refused browser_act: non-owner / peer-exposed session cannot control private owner browser.',
              isError: true,
            };
          }
          const p = input as { pageId: string } & BrowserRefActionInput;
          ctrl.assertPageOwnedBySession(p.pageId, toolCtx?.sessionId);
          const res = await ctrl.actRef(p.pageId, p);
          return { output: `Performed ${res.action} on ${res.ref}` };
        },
      });
      ctx.registerTool?.({
        name: 'browser_click',
        description: 'Click an element on an open CDP browser page by CSS selector.',
        riskClass: 'write',
        inputSchema: z.object({ pageId: z.string().min(1), selector: z.string().min(1) }),
        activityLabel: (input) => ctrl.redactActivityText(`Clicking ${(input as { selector?: string }).selector ?? ''}`),
        execute: async (input, toolCtx) => {
          if (options?.isNonOwnerSession?.(toolCtx?.sessionId ?? '')) {
            return {
              output: 'Refused browser_click: non-owner / peer-exposed session cannot control private owner browser.',
              isError: true,
            };
          }
          const p = input as { pageId: string; selector: string };
          ctrl.assertPageOwnedBySession(p.pageId, toolCtx?.sessionId);
          await ctrl.click(p.pageId, p.selector);
          return { output: `Clicked ${p.selector} on ${p.pageId}` };
        },
      });
      ctx.registerTool?.({
        name: 'browser_type',
        description: 'Type text into a DOM input on an open CDP browser page.',
        riskClass: 'write',
        inputSchema: z.object({ pageId: z.string().min(1), selector: z.string().min(1), text: z.string() }),
        activityLabel: (input) => ctrl.redactActivityText(`Typing into ${(input as { selector?: string }).selector ?? ''}`),
        execute: async (input, toolCtx) => {
          if (options?.isNonOwnerSession?.(toolCtx?.sessionId ?? '')) {
            return {
              output: 'Refused browser_type: non-owner / peer-exposed session cannot control private owner browser.',
              isError: true,
            };
          }
          const p = input as { pageId: string; selector: string; text: string };
          ctrl.assertPageOwnedBySession(p.pageId, toolCtx?.sessionId);
          await ctrl.type(p.pageId, p.selector, p.text);
          return { output: `Typed into ${p.selector} on ${p.pageId}` };
        },
      });
      ctx.registerTool?.({
        name: 'browser_history_read',
        description: 'Read sanitized history entries from a local browser profile (records untrusted exposure on the session).',
        riskClass: 'admin',
        inputSchema: z.object({
          profileId: z.string().min(1),
          limit: z.number().int().min(1).max(100).optional(),
          domain: z.string().min(1).optional(),
        }),
        activityLabel: (i) => `Reading browser history (${(i as { profileId?: string }).profileId ?? ''})`,
        execute: async (input, toolCtx) => {
          if (options?.isNonOwnerSession?.(toolCtx?.sessionId ?? '')) {
            return {
              output: 'Refused browser_history_read: non-owner / peer-exposed session cannot read private owner data.',
              isError: true,
            };
          }
          const p = input as { profileId: string; limit?: number; domain?: string };
          const res = ctrl.readHistory(p.profileId, { limit: p.limit ?? 30, domain: p.domain, sessionId: toolCtx.sessionId });
          const lines = res.items.map((it) => `- ${it.title} (${it.url}) [${it.source}]`);
          return { output: lines.join('\n') || 'No matching history items.', detail: `${res.items.length} entries` };
        },
      });
    },
    async dispose() {
      options?.onReady?.(null);
      await controller?.clear();
      if (typeof controllerOrFactory === 'function') controller = null;
    },
  });
}
