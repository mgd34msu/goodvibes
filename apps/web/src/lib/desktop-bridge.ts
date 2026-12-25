import {
  safeGetSessionStorage,
  safeRemoveSessionStorage,
  safeSetSessionStorage,
} from './safe-browser.ts';

export interface DaemonDiscoveryInfo {
  readonly pid?: number;
  readonly host?: string;
  readonly port?: number;
  readonly url?: string;
  readonly wsUrl: string;
  readonly token?: string | undefined;
}

export interface DesktopInfo {
  readonly version: string;
  readonly platform: string;
  readonly stateDir: string;
  readonly isDesktop: boolean;
}

export interface DesktopScreenshotResult {
  readonly dataUrl: string;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly bytes: number;
}

export interface DesktopSpeechResult {
  readonly available: boolean;
  readonly text?: string | undefined;
  readonly backend: string;
  readonly reason?: string | undefined;
}

export type DaemonWsUrlValidation =
  | {
      readonly ok: true;
      readonly wsUrl: string;
      readonly httpOrigin: string;
      readonly httpBaseUrl: string;
      readonly isSameOrigin: boolean;
      readonly isLoopback: boolean;
      readonly isTls: boolean;
      readonly crossOriginWarning: boolean;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export interface DaemonReadyEvent {
  readonly url: string;
  readonly wsUrl: string;
}

export interface DaemonBootErrorEvent {
  readonly message: string;
  readonly logTail: string;
}

export interface DaemonBootDiagnostics {
  readonly logPath: string;
  readonly lastError: string | null;
  readonly tailLines: readonly string[];
  readonly daemonAlive: boolean;
}

export interface RestartLocalDaemonResult {
  readonly ok: boolean;
  readonly message: string;
  readonly url: string | null;
  readonly wsUrl: string | null;
  readonly logPath: string;
  readonly lastError: string | null;
  readonly tailLines: readonly string[];
  readonly daemonAlive: boolean;
}

export interface DesktopDaemonEventHandlers {
  readonly onReady?: ((event: DaemonReadyEvent) => void) | undefined;
  readonly onBootError?: ((event: DaemonBootErrorEvent) => void) | undefined;
}

export interface DesktopHostProfile {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly relayUrl?: string | null | undefined;
  readonly relay_url?: string | null | undefined;
  readonly routeTier?: string | undefined;
  readonly route_tier?: string | undefined;
  readonly isDefault?: boolean | undefined;
  readonly is_default?: boolean | undefined;
}

export interface DesktopHostsStore {
  readonly activeHostId?: string | undefined;
  readonly active_host_id?: string | undefined;
  readonly hosts: readonly DesktopHostProfile[];
}

export interface DesktopMenuEventHandlers {
  readonly onOpenSettings?: (() => void) | undefined;
  readonly onToggleInspector?: (() => void) | undefined;
  readonly onSwitchHost?: ((hostId: string) => void) | undefined;
}

export interface WaitForDesktopDaemonOptions {
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fallbackPollIntervalMs?: number | undefined;
}

export type WaitForDesktopDaemonResult =
  | {
      readonly status: 'ready';
      readonly info: DaemonDiscoveryInfo;
    }
  | {
      readonly status: 'boot-error';
      readonly error: DaemonBootErrorEvent;
    }
  | {
      readonly status: 'timeout' | 'aborted';
    };

export interface ResolvedDaemonConnection {
  readonly wsUrl: string;
  readonly token?: string | undefined;
  readonly discoveryPending?: boolean | undefined;
  readonly bootError?: DaemonBootErrorEvent | undefined;
  readonly blockedExternalWs?: {
    readonly wsUrl: string;
    readonly token?: string | undefined;
    readonly reason: string;
  } | undefined;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: {
      invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    };
    __TAURI__?: {
      event?: {
        listen?: (
          event: string,
          handler: (ev: { readonly payload?: unknown }) => void,
        ) => Promise<() => void> | (() => void);
      };
    };
  }
}

export function isTauriDesktop(): boolean {
  return typeof window !== 'undefined' && typeof window.__TAURI_INTERNALS__?.invoke === 'function';
}

export function isDesktopShell(): boolean {
  return isTauriDesktop();
}

async function invokeTauri<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!isTauriDesktop()) return null;
  const result = await window.__TAURI_INTERNALS__!.invoke!(cmd, args);
  return result as T;
}

export function isLoopbackHostName(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

/** Validate a daemon HTTP(S) or WS(S) origin strictly (no embedded credentials, no non-HTTP(S)/WS(S) schemes). */
export function parseSafeDaemonUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw.trim());
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) return null;
    if (parsed.username || parsed.password || !parsed.hostname) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Centrally validates and normalizes a daemon WebSocket/HTTP URL:
 * - Rejects malformed URLs, embedded credentials, and non-HTTP(S)/WS(S) schemes.
 * - Rejects plaintext `ws://` / `http://` targets unless loopback or same-origin.
 * - Flags `crossOriginWarning` when target differs from the current HTTP(S) origin
 *   (including cross-port or cross-origin loopback targets in HTTP(S) browsers),
 *   or when targeting non-loopback hosts outside an HTTP(S) origin.
 */
export function validateDaemonWsUrl(raw: string): DaemonWsUrlValidation {
  const parsed = parseSafeDaemonUrl(raw);
  if (!parsed) {
    return {
      ok: false,
      error: 'Invalid daemon URL (expected ws://, wss://, http://, or https:// without embedded credentials).',
    };
  }
  const isTls = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  const isLoopback = isLoopbackHostName(parsed.hostname);
  const httpOrigin = `${isTls ? 'https:' : 'http:'}//${parsed.host}`;
  const currentOrigin =
    typeof window !== 'undefined' &&
    window.location?.protocol?.startsWith('http') &&
    window.location.origin &&
    window.location.origin !== 'null'
      ? window.location.origin
      : undefined;
  const isSameOrigin = currentOrigin !== undefined && httpOrigin === currentOrigin;

  if (!isTls && !isLoopback && !isSameOrigin) {
    return {
      ok: false,
      error: `Refusing plaintext remote daemon URL (${parsed.host}); use wss:// or https:// for non-loopback hosts.`,
    };
  }

  const cleanPath = parsed.pathname.replace(/\/index\.html?$/i, '').replace(/\/+$/, '');
  const wsPath = cleanPath.endsWith('/ws') ? cleanPath : `${cleanPath}/ws`;
  const wsUrl = `${isTls ? 'wss:' : 'ws:'}//${parsed.host}${wsPath}`;
  const basePath = cleanPath.replace(/\/ws$/, '');
  const httpBaseUrl = `${httpOrigin}${basePath}`;

  return {
    ok: true,
    wsUrl,
    httpOrigin,
    httpBaseUrl,
    isSameOrigin,
    isLoopback,
    isTls,
    crossOriginWarning: currentOrigin !== undefined ? !isSameOrigin : !isLoopback,
  };
}

let lastDiscoveredLocalDaemonWsUrl: string | null = null;

/** Returns the last auto-discovered local desktop daemon WebSocket URL (if any). */
export function getLastDiscoveredLocalDaemonWsUrl(): string | null {
  return lastDiscoveredLocalDaemonWsUrl;
}

/**
 * Derive the reverse-proxy subpath base (e.g. `'/goodvibes'` for `https://proxy.example/goodvibes/`
 * or `https://proxy.example/goodvibes/index.html` or `https://proxy.example/goodvibes/chat`,
 * and `''` for origin-root `/` or `/chat`) from `pathname` (defaulting to `window.location.pathname`).
 * Matches `public/sw.js`'s `getScopeBasePath()` RFC 3986 directory-prefix rule.
 */
export function getAppBasePath(pathname?: string): string {
  const raw = pathname ?? (typeof window !== 'undefined' ? window.location?.pathname : undefined);
  if (!raw || raw === '/') return '';
  let path = raw;
  if (!path.endsWith('/')) {
    const lastSlash = path.lastIndexOf('/');
    path = lastSlash >= 0 ? path.slice(0, lastSlash + 1) : '/';
  }
  const cleaned = path.replace(/\/+$/, '');
  return cleaned === '/' ? '' : cleaned;
}

/**
 * Verify that a Service Worker `postMessage` payload's `swScope` belongs to this
 * WebUI instance's own reverse-proxy subpath scope (preventing cross-instance/subpath
 * leakage when multiple apps share an origin).
 */
export function matchesCurrentSwScope(swScope: unknown): boolean {
  if (typeof swScope !== 'string' || !swScope.trim()) return true;
  const raw = swScope.trim();
  let pathname = raw;
  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      if (
        typeof window !== 'undefined' &&
        window.location?.origin &&
        window.location.origin !== 'null' &&
        parsed.origin !== window.location.origin
      ) {
        return false;
      }
      pathname = parsed.pathname;
    } catch {
      return false;
    }
  }
  const normalizedScope = pathname.replace(/\/index\.html?$/i, '').replace(/\/+$/, '');
  const scopeBase = normalizedScope === '/' ? '' : normalizedScope;
  return scopeBase === getAppBasePath();
}

export function defaultSameOriginWsUrl(): string {
  if (typeof window !== 'undefined' && window.location?.protocol?.startsWith('http') && window.location.host) {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const basePath = getAppBasePath();
    return `${proto}//${window.location.host}${basePath}/ws`;
  }
  return 'ws://127.0.0.1:4878/ws';
}

function scrubSensitiveQueryParams(): { readonly queryWs: string | null; readonly queryToken: string | undefined } {
  if (typeof window === 'undefined') return { queryWs: null, queryToken: undefined };
  const params = new URLSearchParams(window.location.search);
  const queryWs = params.get('ws');
  const queryToken = params.get('token') ?? undefined;
  if (params.has('token') || params.has('ws')) {
    params.delete('token');
    params.delete('ws');
    const remaining = params.toString();
    const nextUrl = `${window.location.pathname}${remaining ? `?${remaining}` : ''}${window.location.hash}`;
    try {
      window.history.replaceState(null, '', nextUrl);
    } catch {
      // Restricted history API
    }
  }
  return { queryWs, queryToken };
}

export async function resolveDaemonConnection(opts?: {
  readonly signal?: AbortSignal | undefined;
}): Promise<ResolvedDaemonConnection> {
  const signal = opts?.signal;
  const { queryWs, queryToken } = scrubSensitiveQueryParams();
  let blockedExternalWs: ResolvedDaemonConnection['blockedExternalWs'];

  if (queryWs) {
    const validated = validateDaemonWsUrl(queryWs);
    if (validated.ok) {
      if (!validated.crossOriginWarning) {
        return { wsUrl: validated.wsUrl, token: queryToken };
      }
      // Never auto-connect silently to a cross-origin `?ws=` target; require explicit user confirmation in ConnectionGate.
      blockedExternalWs = {
        wsUrl: validated.wsUrl,
        ...(queryToken ? { token: queryToken } : {}),
        reason: `Blocked unconfirmed external daemon URL from query parameter (${validated.wsUrl}). Confirm in the connection bar if you trust this host.`,
      };
    } else {
      blockedExternalWs = {
        wsUrl: defaultSameOriginWsUrl(),
        reason: validated.error,
      };
    }
  }

  // Scrub any legacy persisted bearer token immediately: raw long-lived daemon bearer
  // tokens must never live in plaintext sessionStorage (same-origin uses HttpOnly `gv_session`
  // cookies; cross-origin keeps tokens strictly in closure memory inside `GoodVibesClient`).
  safeRemoveSessionStorage('gv_ws_token');
  const storedWs = safeGetSessionStorage('gv_ws_url');
  if (storedWs) {
    const validated = validateDaemonWsUrl(storedWs);
    if (validated.ok) {
      return {
        wsUrl: validated.wsUrl,
        ...(blockedExternalWs ? { blockedExternalWs } : {}),
      };
    }
    // Clear corrupt/invalid persisted URL so reload recovery is never wedged
    safeRemoveSessionStorage('gv_ws_url');
    safeRemoveSessionStorage('gv_env_id');
    safeRemoveSessionStorage('gv_env_label');
  }

  if (isTauriDesktop()) {
    const waited = await waitForDesktopDaemon({ signal });
    if (waited.status === 'ready') {
      return {
        wsUrl: waited.info.wsUrl,
        token: waited.info.token,
        ...(blockedExternalWs ? { blockedExternalWs } : {}),
      };
    }
    return {
      wsUrl: 'ws://127.0.0.1:4878/ws',
      token: blockedExternalWs ? undefined : queryToken,
      discoveryPending: true,
      ...(waited.status === 'boot-error' ? { bootError: waited.error } : {}),
      ...(blockedExternalWs ? { blockedExternalWs } : {}),
    };
  }

  return {
    wsUrl: defaultSameOriginWsUrl(),
    token: blockedExternalWs ? undefined : queryToken,
    ...(blockedExternalWs ? { blockedExternalWs } : {}),
  };
}

export function isLoopbackBrowserOrigin(): boolean {
  if (typeof window === 'undefined' || isTauriDesktop()) return false;
  const loc = window.location;
  if (!loc || typeof loc.protocol !== 'string' || typeof loc.hostname !== 'string') return false;
  if (loc.protocol !== 'http:' && loc.protocol !== 'https:') return false;
  return isLoopbackHostName(loc.hostname);
}

export type LocalLoopbackBootstrapStatus = 'ok' | 'stale-nonce' | 'unreachable' | 'ineligible';

export interface LocalLoopbackBootstrapResult {
  readonly ok: boolean;
  readonly status: LocalLoopbackBootstrapStatus;
}

const LOCAL_REAUTH_RELOAD_KEY = 'gv_local_reauth_reload_at';
const LOCAL_REAUTH_RELOAD_COOLDOWN_MS = 15_000;

export function readLocalBootstrapNonce(): string | null {
  if (typeof document === 'undefined') return null;
  const raw = document
    .querySelector('meta[name="gv-local-bootstrap"]')
    ?.getAttribute('content')
    ?.trim();
  return raw && raw.length > 0 ? raw : null;
}

/** Extract `<meta name="gv-local-bootstrap" content="...">` from live server HTML. */
export function extractLocalBootstrapNonceFromHtml(html: string): string | null {
  const metaTagRe = /<meta\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = metaTagRe.exec(html)) !== null) {
    const tag = match[0];
    const nameMatch = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const nameVal = (nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3] ?? '').trim().toLowerCase();
    if (nameVal !== 'gv-local-bootstrap') continue;
    const contentMatch = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const contentVal = (contentMatch?.[1] ?? contentMatch?.[2] ?? contentMatch?.[3] ?? '').trim();
    if (contentVal.length > 0) return contentVal;
  }
  return null;
}

function syncLocalBootstrapMeta(nonce: string): void {
  if (typeof document === 'undefined') return;
  try {
    const existing = document.querySelector?.('meta[name="gv-local-bootstrap"]');
    if (existing && typeof existing.setAttribute === 'function') {
      existing.setAttribute('content', nonce);
      return;
    }
    if (document.head && typeof document.createElement === 'function') {
      const meta = document.createElement('meta');
      meta.setAttribute('name', 'gv-local-bootstrap');
      meta.setAttribute('content', nonce);
      document.head.appendChild(meta);
    }
  } catch {
    // Non-DOM or read-only test stub
  }
}

export async function fetchFreshLocalBootstrapNonce(signal?: AbortSignal): Promise<
  | { readonly status: 'fresh'; readonly nonce: string }
  | { readonly status: 'missing' }
  | { readonly status: 'unreachable' }
> {
  if (!isLoopbackBrowserOrigin() || signal?.aborted) {
    return { status: 'unreachable' };
  }
  try {
    const basePath = getAppBasePath();
    const resp = await fetch(`${basePath}/`, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { accept: 'text/html' },
      ...(signal ? { signal } : {}),
    });
    if (!resp.ok) {
      return { status: 'unreachable' };
    }
    const html = await resp.text();
    const nonce = extractLocalBootstrapNonceFromHtml(html);
    if (!nonce) {
      return { status: 'missing' };
    }
    syncLocalBootstrapMeta(nonce);
    return { status: 'fresh', nonce };
  } catch {
    return { status: 'unreachable' };
  }
}

/**
 * Establish a same-origin HttpOnly owner session cookie when opened directly on the
 * local loopback daemon (e.g. `http://127.0.0.1:4878`), so local browsers connect
 * immediately with zero manual token copying and recover cleanly after daemon restarts.
 *
 * Distinguishes `'stale-nonce'` (daemon reachable, but current DOM `<meta>` nonce is stale
 * or absent and requires a fresh live server nonce / top-level document navigation) from
 * `'unreachable'` (daemon down / network failure).
 */
export async function bootstrapLocalLoopbackSessionDetailed(opts?: {
  readonly signal?: AbortSignal | undefined;
  readonly preferFreshNonce?: boolean | undefined;
}): Promise<LocalLoopbackBootstrapResult> {
  const signal = opts?.signal;
  if (!isLoopbackBrowserOrigin() || signal?.aborted) {
    return { ok: false, status: 'ineligible' };
  }
  const basePath = getAppBasePath();

  const postLocalSession = async (nonce: string): Promise<'ok' | 'forbidden' | 'unreachable'> => {
    try {
      const resp = await fetch(`${basePath}/api/local-session`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'content-type': 'application/json',
          'x-goodvibes-local-bootstrap': nonce,
        },
        body: '{}',
        ...(signal ? { signal } : {}),
      });
      if (resp.ok) return 'ok';
      if (resp.status === 403) return 'forbidden';
      return 'unreachable';
    } catch {
      return 'unreachable';
    }
  };

  let triedDomNonce: string | null = null;
  if (!opts?.preferFreshNonce) {
    const domNonce = readLocalBootstrapNonce();
    if (domNonce) {
      triedDomNonce = domNonce;
      const attempt = await postLocalSession(domNonce);
      if (attempt === 'ok') return { ok: true, status: 'ok' };
      if (attempt === 'unreachable') return { ok: false, status: 'unreachable' };
    }
  }

  if (signal?.aborted) {
    return { ok: false, status: 'ineligible' };
  }

  // Fetch live server HTML (`GET /` with `cache: 'no-store'`) to obtain a fresh per-boot nonce
  // instead of looping on a stale `<meta>` tag or nonce-less cached shell.
  const fresh = await fetchFreshLocalBootstrapNonce(signal);
  if (fresh.status === 'unreachable') {
    return { ok: false, status: 'unreachable' };
  }
  if (fresh.status === 'fresh' && fresh.nonce !== triedDomNonce) {
    const retry = await postLocalSession(fresh.nonce);
    if (retry === 'ok') return { ok: true, status: 'ok' };
    if (retry === 'unreachable') return { ok: false, status: 'unreachable' };
    return { ok: false, status: 'stale-nonce' };
  }
  // Daemon responded 200 to `GET /`, so it IS reachable, but a top-level document navigation
  // (`window.location.reload()`) is needed to receive the new boot's `<meta>` nonce.
  return { ok: false, status: 'stale-nonce' };
}

export async function bootstrapLocalLoopbackSession(signal?: AbortSignal): Promise<boolean> {
  const result = await bootstrapLocalLoopbackSessionDetailed({ signal });
  return result.ok;
}

export function clearLocalReauthReloadGuard(): void {
  safeRemoveSessionStorage(LOCAL_REAUTH_RELOAD_KEY);
}

/**
 * Perform a guarded top-level reload to acquire a fresh per-boot `<meta name="gv-local-bootstrap">`
 * nonce after a local daemon restart. When `force` is false, enforces a 15s cooldown in
 * `sessionStorage` so a daemon with `localSessionAutoLogin: false` can never cause a reload loop.
 */
export function triggerGuardedLocalReauthReload(opts?: { readonly force?: boolean | undefined }): boolean {
  if (typeof window === 'undefined' || typeof window.location?.reload !== 'function') {
    return false;
  }
  const now = Date.now();
  if (!opts?.force) {
    const prevRaw = safeGetSessionStorage(LOCAL_REAUTH_RELOAD_KEY);
    const prevTs = prevRaw ? Number(prevRaw) : NaN;
    if (Number.isFinite(prevTs) && now - prevTs < LOCAL_REAUTH_RELOAD_COOLDOWN_MS) {
      return false;
    }
  }
  safeSetSessionStorage(LOCAL_REAUTH_RELOAD_KEY, String(now));
  try {
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}

export async function discoverLocalDaemon(): Promise<DaemonDiscoveryInfo | null> {
  if (!isTauriDesktop()) return null;
  try {
    const info = await invokeTauri<DaemonDiscoveryInfo>('discover_daemon');
    if (!info?.wsUrl) return null;
    const validated = validateDaemonWsUrl(info.wsUrl);
    if (!validated.ok) return null;
    if (validated.isLoopback) {
      lastDiscoveredLocalDaemonWsUrl = validated.wsUrl;
    }
    return { ...info, wsUrl: validated.wsUrl };
  } catch {
    return null;
  }
}

export async function openExternalUrl(url: string): Promise<boolean> {
  const trimmed = url.trim();
  const parsed = parseSafeDaemonUrl(trimmed);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return false;
  if (isTauriDesktop()) {
    try {
      await invokeTauri<void>('open_external_url', { url: parsed.toString() });
      return true;
    } catch {
      return false;
    }
  }
  window.open(parsed.toString(), '_blank', 'noopener,noreferrer');
  return true;
}

export async function sendDesktopNotification(title: string, body: string): Promise<void> {
  if (isTauriDesktop()) {
    await invokeTauri<void>('send_notification', { title, body }).catch(() => {});
    return;
  }
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    new Notification(title, { body });
  }
}

export async function openNewDesktopWindow(route?: string): Promise<boolean> {
  if (!isTauriDesktop()) {
    window.open(route ?? window.location.href, '_blank', 'noopener,noreferrer');
    return true;
  }
  try {
    const res = await invokeTauri<string>('open_new_window', route ? { route } : {});
    return Boolean(res);
  } catch {
    return false;
  }
}

export async function startLocalDaemon(): Promise<string> {
  if (!isTauriDesktop()) {
    throw new Error('Start the daemon from your terminal with: goodvibes daemon');
  }
  const msg = await invokeTauri<string>('start_local_daemon');
  return msg ?? 'Daemon start requested';
}

function normalizeDaemonBootDiagnostics(raw: unknown): DaemonBootDiagnostics | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const lastErr = typeof obj['lastError'] === 'string' && obj['lastError'].trim() ? obj['lastError'] : null;
  return {
    logPath: typeof obj['logPath'] === 'string' ? obj['logPath'] : '',
    lastError: lastErr,
    tailLines: Array.isArray(obj['tailLines']) ? obj['tailLines'].filter((l): l is string => typeof l === 'string') : [],
    daemonAlive: obj['daemonAlive'] === true,
  };
}

export async function getDaemonBootDiagnostics(): Promise<DaemonBootDiagnostics | null> {
  if (!isTauriDesktop()) return null;
  try {
    return normalizeDaemonBootDiagnostics(await invokeTauri<unknown>('get_daemon_boot_diagnostics'));
  } catch {
    return null;
  }
}

export async function restartLocalDaemon(): Promise<RestartLocalDaemonResult | null> {
  if (!isTauriDesktop()) return null;
  try {
    const raw = await invokeTauri<unknown>('restart_local_daemon');
    const diag = normalizeDaemonBootDiagnostics(raw);
    if (!diag || !raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    return {
      ok: obj['ok'] === true,
      message: typeof obj['message'] === 'string' ? obj['message'] : '',
      url: typeof obj['url'] === 'string' && obj['url'].trim() ? obj['url'] : null,
      wsUrl: typeof obj['wsUrl'] === 'string' && obj['wsUrl'].trim() ? obj['wsUrl'] : null,
      ...diag,
    };
  } catch {
    return null;
  }
}

function parseDaemonReadyPayload(raw: unknown): DaemonReadyEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const wsUrl = typeof obj['wsUrl'] === 'string' ? obj['wsUrl'].trim() : '';
  const url = typeof obj['url'] === 'string' ? obj['url'].trim() : '';
  return wsUrl || url ? { url, wsUrl } : null;
}

function parseDaemonBootErrorPayload(raw: unknown): DaemonBootErrorEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const message = typeof obj['message'] === 'string' ? obj['message'].trim() : '';
  const logTail = typeof obj['logTail'] === 'string' ? obj['logTail'] : '';
  return message || logTail ? { message: message || 'Local daemon failed to start.', logTail } : null;
}

function subscribeDesktopEvent(
  eventName: string,
  deliver: (raw: unknown) => void,
  dedupeKey?: (raw: unknown) => string,
): () => void {
  if (typeof window === 'undefined') return () => {};
  let disposed = false;
  const unsubs: Array<() => void> = [];
  let hasDual = false;
  let lastKey = '';
  let lastAt = 0;

  const fire = (raw: unknown): void => {
    if (disposed) return;
    if (hasDual) {
      const key = dedupeKey ? dedupeKey(raw) : '';
      const now = Date.now();
      if (key === lastKey && now - lastAt < 50) return;
      lastKey = key;
      lastAt = now;
    }
    deliver(raw);
  };

  if (typeof window.addEventListener === 'function' && typeof window.removeEventListener === 'function') {
    const onDom = (ev: Event): void => fire((ev as CustomEvent<unknown>).detail);
    window.addEventListener(eventName, onDom);
    unsubs.push(() => window.removeEventListener(eventName, onDom));
  }

  const tauriListen = window.__TAURI__?.event?.listen;
  if (typeof tauriListen === 'function') {
    try {
      const res = tauriListen(eventName, (ev) => fire(ev?.payload));
      hasDual = true;
      if (typeof res === 'function') unsubs.push(res);
      else if (res && typeof res.then === 'function') {
        void res.then((u) => { if (disposed) u(); else unsubs.push(u); }).catch(() => {});
      }
    } catch { /* ignore */ }
  }

  return () => {
    disposed = true;
    for (const u of unsubs) {
      try { u(); } catch { /* ignore */ }
    }
    unsubs.length = 0;
  };
}

/** Subscribe to `goodvibes:daemon-ready` and `goodvibes:daemon-boot-error` desktop push events. */
export function subscribeDesktopDaemonEvents(handlers: DesktopDaemonEventHandlers): () => void {
  const unsubs: Array<() => void> = [];
  if (handlers.onReady) {
    const fn = handlers.onReady;
    unsubs.push(subscribeDesktopEvent(
      'goodvibes:daemon-ready',
      (raw) => { const p = parseDaemonReadyPayload(raw); if (p) fn(p); },
      (raw) => { const p = parseDaemonReadyPayload(raw); return p ? `${p.wsUrl}|${p.url}` : ''; },
    ));
  }
  if (handlers.onBootError) {
    const fn = handlers.onBootError;
    unsubs.push(subscribeDesktopEvent(
      'goodvibes:daemon-boot-error',
      (raw) => { const p = parseDaemonBootErrorPayload(raw); if (p) fn(p); },
      (raw) => { const p = parseDaemonBootErrorPayload(raw); return p ? `${p.message}|${p.logTail}` : ''; },
    ));
  }
  return () => { for (const u of unsubs) u(); };
}

function parseSwitchHostPayload(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj['hostId'] === 'string'
    ? obj['hostId'].trim()
    : typeof obj['host_id'] === 'string'
      ? obj['host_id'].trim()
      : '';
  return id || null;
}

/** Subscribe to `goodvibes:open-settings`, `goodvibes:toggle-inspector`, and `goodvibes:switch-host` native desktop events. */
export function subscribeDesktopMenuEvents(handlers: DesktopMenuEventHandlers): () => void {
  const unsubs: Array<() => void> = [];
  if (handlers.onOpenSettings) {
    const fn = handlers.onOpenSettings;
    unsubs.push(subscribeDesktopEvent('goodvibes:open-settings', () => fn()));
  }
  if (handlers.onToggleInspector) {
    const fn = handlers.onToggleInspector;
    unsubs.push(subscribeDesktopEvent('goodvibes:toggle-inspector', () => fn()));
  }
  if (handlers.onSwitchHost) {
    const fn = handlers.onSwitchHost;
    unsubs.push(subscribeDesktopEvent(
      'goodvibes:switch-host',
      (raw) => { const id = parseSwitchHostPayload(raw); if (id) fn(id); },
      (raw) => parseSwitchHostPayload(raw) ?? '',
    ));
  }
  return () => { for (const u of unsubs) u(); };
}

export async function listDesktopHosts(): Promise<DesktopHostsStore | null> {
  if (!isTauriDesktop()) return null;
  try {
    return await invokeTauri<DesktopHostsStore>('list_desktop_hosts');
  } catch {
    return null;
  }
}

export async function saveDesktopHost(host: DesktopHostProfile): Promise<DesktopHostsStore | null> {
  if (!isTauriDesktop()) return null;
  try {
    return await invokeTauri<DesktopHostsStore>('save_desktop_host', {
      host: {
        id: host.id,
        label: host.label,
        url: host.url,
        relayUrl: host.relayUrl ?? host.relay_url ?? null,
        routeTier: host.routeTier ?? host.route_tier ?? 'local',
        isDefault: host.isDefault ?? host.is_default ?? false,
      },
    });
  } catch {
    return null;
  }
}

export async function switchDesktopHost(hostId: string): Promise<DesktopHostProfile | null> {
  const cleanId = hostId.trim();
  if (!cleanId || !isTauriDesktop()) return null;
  try {
    return await invokeTauri<DesktopHostProfile>('switch_desktop_host', { hostId: cleanId });
  } catch {
    return null;
  }
}

/**
 * Wait for the local Tauri desktop daemon to become discoverable.
 * Resolves immediately on `goodvibes:daemon-ready` or `goodvibes:daemon-boot-error` push events,
 * keeping only a short fallback poll if no push arrives before `timeoutMs`.
 */
export async function waitForDesktopDaemon(
  opts?: WaitForDesktopDaemonOptions,
): Promise<WaitForDesktopDaemonResult> {
  const signal = opts?.signal;
  if (signal?.aborted) return { status: 'aborted' };
  if (!isTauriDesktop()) return { status: 'timeout' };

  const timeoutMs = opts?.timeoutMs ?? 4000;
  const pollMs = opts?.fallbackPollIntervalMs ?? 500;
  if (timeoutMs <= 0) return { status: 'timeout' };

  return new Promise<WaitForDesktopDaemonResult>((resolve) => {
    let settled = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let probing = false;

    const finish = (result: WaitForDesktopDaemonResult): void => {
      if (settled) return;
      settled = true;
      if (pollTimer !== null) clearTimeout(pollTimer);
      clearTimeout(timeoutTimer);
      unsub();
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const onAbort = (): void => finish({ status: 'aborted' });

    const runProbe = async (): Promise<void> => {
      if (settled || probing) return;
      probing = true;
      try {
        const info = await discoverLocalDaemon();
        if (!settled && info) {
          finish({ status: 'ready', info });
          return;
        }
      } finally {
        probing = false;
      }
      if (!settled && pollMs > 0) {
        pollTimer = setTimeout(() => { pollTimer = null; void runProbe(); }, pollMs);
      }
    };

    const unsub = subscribeDesktopDaemonEvents({
      onReady: (ev) => {
        if (settled) return;
        void discoverLocalDaemon().then((info) => {
          if (settled) return;
          if (info) { finish({ status: 'ready', info }); return; }
          const v = validateDaemonWsUrl(ev.wsUrl || ev.url);
          if (v.ok) {
            if (v.isLoopback) lastDiscoveredLocalDaemonWsUrl = v.wsUrl;
            finish({ status: 'ready', info: { ...(ev.url ? { url: ev.url } : {}), wsUrl: v.wsUrl } });
          }
        });
      },
      onBootError: (error) => finish({ status: 'boot-error', error }),
    });

    signal?.addEventListener('abort', onAbort, { once: true });
    const timeoutTimer = setTimeout(() => finish({ status: 'timeout' }), timeoutMs);
    void runProbe();
  });
}

export async function getDesktopInfo(): Promise<DesktopInfo | null> {
  try {
    return await invokeTauri<DesktopInfo>('get_desktop_info');
  } catch {
    return null;
  }
}

export async function takePendingDeepLink(): Promise<string | null> {
  if (!isTauriDesktop()) return null;
  try {
    return await invokeTauri<string | null>('take_pending_deep_link');
  } catch {
    return null;
  }
}

export async function openDeepLink(url: string): Promise<string | null> {
  if (!isTauriDesktop()) {
    const clean = url.replace(/^goodvibes:\/\//i, '').replace(/^\/+/, '');
    if (clean) window.location.hash = `#/${clean}`;
    return window.location.hash;
  }
  try {
    return await invokeTauri<string>('open_deep_link', { url });
  } catch {
    return null;
  }
}

export async function openDesktopPreviewWindow(url: string, title?: string): Promise<boolean> {
  if (!isTauriDesktop()) return false;
  const parsed = parseSafeDaemonUrl(url);
  if (
    !parsed
    || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || !isLoopbackHostName(parsed.hostname)
    || !parsed.port
  ) {
    return false;
  }
  try {
    const label = await invokeTauri<string>('open_preview_window', {
      url: parsed.toString(),
      ...(title?.trim() ? { title: title.trim() } : {}),
    });
    return Boolean(label);
  } catch {
    return false;
  }
}

export async function closeDesktopPreviewWindow(): Promise<boolean> {
  if (!isTauriDesktop()) return false;
  try {
    const closed = await invokeTauri<boolean>('close_preview_window');
    return closed === true;
  } catch {
    return false;
  }
}

export async function captureDesktopScreenshot(
  mode: 'region' | 'screen' = 'region',
): Promise<DesktopScreenshotResult | null> {
  if (!isTauriDesktop()) return null;
  const raw = await invokeTauri<unknown>('capture_desktop_screenshot', { mode });
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const dataUrl = typeof obj['dataUrl'] === 'string' ? obj['dataUrl'] : '';
  const bytes = typeof obj['bytes'] === 'number' ? obj['bytes'] : 0;
  if (!dataUrl.startsWith('data:image/png;base64,') || !Number.isFinite(bytes) || bytes <= 0) {
    return null;
  }
  const width = typeof obj['width'] === 'number' && Number.isFinite(obj['width']) ? obj['width'] : undefined;
  const height = typeof obj['height'] === 'number' && Number.isFinite(obj['height']) ? obj['height'] : undefined;
  return {
    dataUrl,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    bytes,
  };
}

export async function transcribeDesktopSpeech(
  timeoutSecs?: number,
  language?: string,
): Promise<DesktopSpeechResult | null> {
  if (!isTauriDesktop()) return null;
  try {
    const raw = await invokeTauri<unknown>('transcribe_desktop_speech', {
      ...(timeoutSecs !== undefined ? { timeoutSecs } : {}),
      ...(language !== undefined ? { language } : {}),
    });
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    const available = obj['available'] === true;
    const backend = typeof obj['backend'] === 'string' ? obj['backend'] : 'none';
    const text = typeof obj['text'] === 'string' && obj['text'].trim() ? obj['text'].trim() : undefined;
    const reason = typeof obj['reason'] === 'string' && obj['reason'].trim() ? obj['reason'].trim() : undefined;
    return {
      available,
      backend,
      ...(text !== undefined ? { text } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
  } catch {
    return null;
  }
}

export async function revealInFileManager(path: string, workspaceRoot: string): Promise<boolean> {
  const cleanPath = path.trim();
  const cleanRoot = workspaceRoot.trim();
  if (!cleanPath || !cleanRoot || !isTauriDesktop()) return false;
  try {
    await invokeTauri<void>('reveal_in_file_manager', {
      path: cleanPath,
      workspaceRoot: cleanRoot,
    });
    return true;
  } catch {
    return false;
  }
}

export async function openWorkspaceFile(path: string, workspaceRoot: string): Promise<boolean> {
  const cleanPath = path.trim();
  const cleanRoot = workspaceRoot.trim();
  if (!cleanPath || !cleanRoot || !isTauriDesktop()) return false;
  try {
    await invokeTauri<void>('open_workspace_file', {
      path: cleanPath,
      workspaceRoot: cleanRoot,
    });
    return true;
  } catch {
    return false;
  }
}

/** Parse a `#pair=` handoff URL fragment (`#pair=<code>`, `#pair=<code>&url=<daemonUrl>`, or `#pair=<code>&daemon=<daemonUrl>`), strictly validating any daemon URL. */
export function consumePairingFragment(): { readonly code: string; readonly daemonUrl?: string; readonly crossOriginWarning?: boolean } | null {
  if (typeof window === 'undefined') return null;
  const hash = window.location.hash || '';
  if (!hash.startsWith('#pair=')) return null;
  const raw = hash.slice('#pair='.length);
  const params = new URLSearchParams(raw.startsWith('code=') ? raw : `code=${raw}`);
  const code = (params.get('code') ?? '').trim();
  const rawUrl = (params.get('url') ?? params.get('daemon'))?.trim();
  if (!code) return null;
  let daemonUrl: string | undefined;
  let crossOriginWarning = false;
  let rejectedDaemonUrl = false;
  if (rawUrl) {
    const validated = validateDaemonWsUrl(rawUrl);
    if (validated.ok) {
      daemonUrl = validated.httpBaseUrl;
      crossOriginWarning = validated.crossOriginWarning;
    } else {
      rejectedDaemonUrl = true;
    }
  }
  // Scrub pairing code from browser URL bar immediately
  try {
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#/chat`);
  } catch {
    // Restricted history API
  }
  // Fail closed when an explicitly supplied daemon URL was rejected so we never
  // populate Host B's live pairing code against Host A.
  if (rejectedDaemonUrl) {
    return null;
  }
  return {
    code,
    ...(daemonUrl ? { daemonUrl } : {}),
    ...(crossOriginWarning ? { crossOriginWarning } : {}),
  };
}
