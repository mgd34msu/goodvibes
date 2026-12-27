import type { ActiveClientTransport, GoodVibesClient } from '@goodvibes/client-runtime';
import { firstChars } from '@goodvibes/contracts';
import { getAppBasePath, isLoopbackHostName, isTauriDesktop, parseSafeDaemonUrl, reachableHost } from './desktop-bridge.ts';
import { errMsg } from './rpc-helpers.ts';
import { makePageSafe } from './safe-page.ts';
import { SandboxedHtmlHardeningError } from './sandbox-html-csp.ts';
import { resolveClientAuthToken, type ClientWithOptionalAuthToken } from './step-up-rpc.ts';

export type PreviewTunnelHost = '127.0.0.1' | '::1';
export type PreviewTunnelState = 'connecting' | 'open' | 'closing' | 'closed';

/** Canonical daemon HTTP preview proxy path (distinct from WebSocket-only `/api/preview/tunnel`). */
export const PREVIEW_HTTP_PROXY_PATH = '/api/preview/http';

export interface PreviewTunnelUrlOptions {
  readonly host?: PreviewTunnelHost | undefined;
}

export interface PreviewTunnelHandlers {
  readonly onOpen?: (() => void) | undefined;
  readonly onData?: ((data: Uint8Array | string) => void) | undefined;
  readonly onClose?: ((code: number, reason: string) => void) | undefined;
  readonly onError?: ((error: Error) => void) | undefined;
}

export interface PreviewTunnelOpenOptions {
  readonly ticket?: string | undefined;
  readonly protocols?: readonly string[] | undefined;
  readonly webSocketImpl?: typeof WebSocket | undefined;
}

export interface PreviewTunnelClientHandle {
  readonly url: string;
  readonly protocols: readonly string[];
  getState(): PreviewTunnelState;
  getBytesReceived(): number;
  getBytesSent(): number;
  send(data: string | Uint8Array | ArrayBuffer): boolean;
  probeHttp(path?: string): boolean;
  close(code?: number, reason?: string): void;
}

export interface ResolvedPreviewUrl {
  readonly url: string;
  readonly tunneled: boolean;
  readonly mode: 'direct' | 'own-address' | 'own-port' | 'http-proxy' | 'relay-fetch';
  readonly relayPath?: string | undefined;
  /** Where the app reaches the computer that gives the dev server an address of its own. */
  readonly at?: string | undefined;
}

export interface RelayedPreviewDocument {
  readonly ok: boolean;
  readonly status: number;
  readonly contentType: string;
  readonly html?: string | undefined;
  readonly text?: string | undefined;
  /** Why it could not be loaded, or why the end is missing. */
  readonly error?: string | undefined;
}

/** What has arrived of a page. */
export interface PreviewPart {
  readonly bytes: number;
  /** The whole length, when the dev server says it. */
  readonly total: number | undefined;
  /** A page that is no HTML can be shown as it comes. */
  readonly text: string | undefined;
  /** Nothing more is loaded; the page is made ready to be shown. */
  readonly isAll?: true | undefined;
}

/** How much of a page that is no HTML a browser shows well at once. */
const MAX_SHOWN_CHARS = 1_000_000;
/** How much of an HTML page, which is shown only once it is whole, is collected before somebody is asked whether it goes on. */
const MAX_COLLECTED_CHARS = 8_000_000;

const VALID_TICKET_RE = /^[A-Za-z0-9._~-]+$/;

/**
 * Build WebSocket subprotocols for `/api/preview/tunnel`.
 * Single-use tickets travel strictly in `Sec-WebSocket-Protocol` (`gv-ticket.<ticket>`)
 * rather than query parameters so they never leak into URL history or proxy logs.
 */
export function buildPreviewTunnelProtocols(ticket?: string): string[] {
  const clean = ticket?.trim();
  if (clean && VALID_TICKET_RE.test(clean)) {
    return ['goodvibes-v4', `gv-ticket.${clean}`];
  }
  return ['goodvibes-v4'];
}

/**
 * Build the daemon PreviewTunnel WebSocket URL matching `apps/daemon/src/preview-tunnel.ts`
 * (`/api/preview/tunnel?port=<p>`). Strictly for WebSocket TCP tunnel probes — NEVER use in `<iframe src>`.
 */
export function buildPreviewTunnelWsUrl(
  daemonBaseUrl: string,
  port: number,
  ticketOrOptions?: string | PreviewTunnelUrlOptions,
): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${String(port)} is not a port. Ports go from 1 to 65535.`);
  }
  const parsed = parseSafeDaemonUrl(daemonBaseUrl);
  if (!parsed) {
    throw new Error('The address of the service is not valid.');
  }
  const wsProto = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 'wss:' : 'ws:';
  const basePath = parsed.pathname.replace(/\/+$/, '').replace(/\/ws$/, '');
  const tunnelUrl = new URL(`${wsProto}//${parsed.host}${basePath}/api/preview/tunnel`);
  tunnelUrl.searchParams.set('port', String(port));
  if (typeof ticketOrOptions === 'object' && ticketOrOptions !== null && ticketOrOptions.host) {
    tunnelUrl.searchParams.set('host', ticketOrOptions.host);
  }
  return tunnelUrl.toString();
}

/**
 * Extract a loopback port, IPv4/IPv6 host, and optional path+search from a discovered preview target URL.
 * Strictly returns `null` for non-loopback hostnames so remote/public preview URLs are NEVER
 * silently rewritten to the remote daemon's `127.0.0.1:<port>`.
 */
export function extractPreviewTargetPort(previewUrl: string): {
  readonly port: number;
  readonly host: PreviewTunnelHost;
  readonly path?: string | undefined;
} | null {
  try {
    const parsed = new URL(previewUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const isLoopbackOrBindAll = isLoopbackHostName(rawHost) || rawHost === '0.0.0.0' || rawHost === '::';
    if (!isLoopbackOrBindAll) return null;
    const host: PreviewTunnelHost = rawHost === '::1' || rawHost === '::' ? '::1' : '127.0.0.1';
    const port = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : (parsed.protocol === 'https:' ? 443 : 80);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    const targetPath = `${parsed.pathname || '/'}${parsed.search || ''}`;
    return {
      port,
      host,
      ...(targetPath !== '/' ? { path: targetPath } : {}),
    };
  } catch {
    return null;
  }
}

function normalizeHttpDaemonBase(rawUrl: string): string | null {
  const parsed = parseSafeDaemonUrl(rawUrl);
  if (!parsed) return null;
  const httpProto = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 'https:' : 'http:';
  const basePath = parsed.pathname.replace(/\/+$/, '').replace(/\/ws$/, '');
  return `${httpProto}//${parsed.host}${basePath}`;
}

/**
 * Resolve the active direct daemon HTTP(S) base URL for preview proxying or WS tunneling.
 * Returns `null` when connected over E2EE Relay so callers NEVER fall back to `window.location.origin`
 * or localhost when talking to a relayed daemon.
 */
export function resolveDaemonBaseUrlForPreviewTunnel(
  client: (Pick<GoodVibesClient, 'getActiveRoute'> & {
    readonly getActiveTransport?: (() => ActiveClientTransport) | undefined;
  }) | null,
): string | null {
  const transport = typeof client?.getActiveTransport === 'function' ? client.getActiveTransport() : undefined;
  const route = client?.getActiveRoute();
  if (transport === 'relay' || route?.kind === 'relay') {
    return null;
  }
  if (route?.httpBaseUrl) {
    return normalizeHttpDaemonBase(route.httpBaseUrl) ?? route.httpBaseUrl.replace(/\/+$/, '');
  }
  if (route?.url) {
    return normalizeHttpDaemonBase(route.url) ?? route.url;
  }
  if (typeof window !== 'undefined' && window.location?.protocol?.startsWith('http') && window.location.host) {
    return `${window.location.origin}${getAppBasePath()}`;
  }
  return 'http://127.0.0.1:4878';
}

/**
 * Build the daemon HTTP preview proxy path (`/api/preview/http?port=<p>&host=<h>[&path=...]`).
 */
export function buildPreviewHttpProxyPath(target: {
  readonly port: number;
  readonly host: PreviewTunnelHost;
  readonly path?: string | undefined;
}): string {
  const params = new URLSearchParams({
    port: String(target.port),
    host: target.host,
  });
  if (target.path && target.path !== '/') {
    params.set('path', target.path);
  }
  return `${PREVIEW_HTTP_PROXY_PATH}?${params.toString()}`;
}

/**
 * Resolve a preview target URL for direct local, remote direct, or E2EE Relay daemon connections:
 * - Local loopback: direct target URL (`mode: 'direct'`).
 * - In the desktop app, remote in any way: a port of this computer (`mode: 'own-port'`, see `preview-ports.ts`).
 * - Remote direct, and the web app is that computer's too: an address of its own there (`mode: 'own-address'`, see `PreviewFromElsewhere`).
 * - Remote direct otherwise: daemon HTTP preview proxy `/api/preview/http?port=<p>&host=<h>` (`mode: 'http-proxy'`).
 * - E2EE Relay: NEVER emits WebSocket-only `/api/preview/tunnel` or `window.location.origin`; returns
 *   `mode: 'relay-fetch'` with `relayPath: '/api/preview/http?port=<p>&host=<h>'` for `fetchRelayedPreviewDocument()`.
 */
export function resolvePreviewTunnelUrl(
  client: (Pick<GoodVibesClient, 'getActiveTransport' | 'getActiveRoute'>) | null,
  targetUrl: string,
): ResolvedPreviewUrl {
  const trimmed = targetUrl.trim();
  if (!client) {
    return { url: trimmed, tunneled: false, mode: 'direct' };
  }
  const transport = typeof client.getActiveTransport === 'function' ? client.getActiveTransport() : 'ws';
  const route = typeof client.getActiveRoute === 'function' ? client.getActiveRoute() : null;
  const isRelay = transport === 'relay' || route?.kind === 'relay';
  const isRemote = isRelay || (route !== null && route !== undefined && route.kind !== 'loopback');
  if (!isRemote) {
    return { url: trimmed.replace(/^https?:\/\/\[::1\]/i, reachableHost), tunneled: false, mode: 'direct' };
  }
  const target = extractPreviewTargetPort(trimmed);
  if (!target) {
    return { url: trimmed, tunneled: false, mode: 'direct' };
  }
  const there = new URL(trimmed);
  there.hostname = target.host === '::1' ? '[::1]' : target.host;
  if (isTauriDesktop()) return { url: there.href, tunneled: true, mode: 'own-port' };
  const proxyPath = buildPreviewHttpProxyPath(target);
  if (isRelay) {
    return {
      url: '',
      tunneled: true,
      mode: 'relay-fetch',
      relayPath: proxyPath,
    };
  }
  const daemonBase = resolveDaemonBaseUrlForPreviewTunnel(client);
  if (daemonBase) {
    // Only next to a page of the same computer does every browser keep the cookie of the preview.
    if (new URL(daemonBase).hostname === globalThis.location?.hostname) {
      return { url: there.href, tunneled: true, mode: 'own-address', at: new URL(daemonBase).origin };
    }
    try {
      return {
        url: new URL(proxyPath.replace(/^\/+/, ''), `${daemonBase.replace(/\/+$/, '')}/`).toString(),
        tunneled: true,
        mode: 'http-proxy',
      };
    } catch {
      // Fall through to relative path
    }
  }
  return { url: proxyPath, tunneled: true, mode: 'http-proxy' };
}

/** What the service says in its answer to a page that could not be loaded, or the beginning of what the dev server says. */
function messageOf(answer: string): string {
  try {
    const said = JSON.parse(answer) as { readonly message?: unknown } | null;
    if (typeof said?.message === 'string') return said.message;
  } catch {
    // Not from the service.
  }
  return firstChars(answer.trim(), 300);
}

/**
 * Fetch an HTTP preview document over the active E2EE Relay tunnel using `/api/preview/http?port=<p>&host=<h>`.
 * Never falls back to `window.location.origin`.
 */
export async function fetchRelayedPreviewDocument(
  client: (Pick<GoodVibesClient, 'getRelayTunnel'> & ClientWithOptionalAuthToken) | null,
  relayPath: string,
  options?: {
    readonly token?: string | undefined;
    readonly signal?: AbortSignal | undefined;
    /** Ends the reading; the page is what has arrived. */
    readonly enough?: AbortSignal | undefined;
    readonly onPart?: ((part: PreviewPart) => void) | undefined;
    /** Asked when a part of the page is there, and again after each further one. The rest waits at the dev server for the answer. */
    readonly isMoreWanted?: (() => Promise<boolean>) | undefined;
    readonly hardenHtml?: typeof makePageSafe | undefined;
  },
): Promise<RelayedPreviewDocument> {
  const tunnel = typeof client?.getRelayTunnel === 'function' ? client.getRelayTunnel() : null;
  if (!tunnel || !tunnel.isConnected) {
    return {
      ok: false,
      status: 503,
      contentType: 'text/plain',
      error: 'The page can only be loaded once the connection over the relay is there again.',
    };
  }
  const token = resolveClientAuthToken(client, options?.token);
  const headers: Record<string, string> = {};
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  try {
    const res = await tunnel.fetch(relayPath, {
      method: 'GET',
      headers,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const contentType = res.headers.get('content-type') ?? 'text/plain';
    const isHtml = res.ok && /text\/html|application\/xhtml\+xml/i.test(contentType);
    const reader = res.body?.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let bytes = 0;
    const total = Number(res.headers.get('content-length')) || undefined;
    const step = isHtml ? MAX_COLLECTED_CHARS : MAX_SHOWN_CHARS;
    let maxChars = step;
    let brokeOff: string | undefined;
    const endReading = (): void => { void reader?.cancel().catch(() => {}); };
    options?.enough?.addEventListener('abort', endReading, { once: true });
    try {
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        text += decoder.decode(value, { stream: true });
        options?.onPart?.({ bytes, total, text: isHtml || !res.ok ? undefined : text });
        if (text.length <= maxChars) continue;
        maxChars = text.length + step;
        // Of an error only the beginning is shown.
        if (!res.ok || (options?.isMoreWanted && !await options.isMoreWanted())) {
          endReading();
          break;
        }
      }
    } catch (err) {
      if (bytes === 0 || options?.signal?.aborted) throw err;
      brokeOff = `Only the beginning of the page has arrived. ${errMsg(err)}`;
    } finally {
      options?.enough?.removeEventListener('abort', endReading);
    }
    text += decoder.decode();
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        contentType,
        error: messageOf(text) || `The page could not be loaded (HTTP ${res.status}).`,
      };
    }
    if (isHtml) {
      try {
        options?.onPart?.({ bytes, total, text: undefined, isAll: true });
        const harden = options?.hardenHtml ?? makePageSafe;
        return {
          ok: true,
          status: res.status,
          contentType,
          html: await harden(text, { allowForms: true, maxBytes: Number.POSITIVE_INFINITY }, options?.signal),
          error: brokeOff,
        };
      } catch (err) {
        if (err instanceof SandboxedHtmlHardeningError) {
          return { ok: false, status: 422, contentType: 'text/plain', error: err.message };
        }
        throw err;
      }
    }
    return {
      ok: true,
      status: res.status,
      contentType,
      text,
      error: brokeOff,
    };
  } catch (err) {
    return { ok: false, status: 0, contentType: 'text/plain', error: errMsg(err) };
  }
}

/**
 * Mint a single-use WebSocket ticket from `POST /api/ws-ticket` for browser WebSocket auth.
 */
export async function mintPreviewTunnelTicket(
  daemonBaseUrl: string,
  token?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  const parsed = parseSafeDaemonUrl(daemonBaseUrl);
  if (!parsed) return undefined;
  const httpProto = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 'https:' : 'http:';
  const basePath = parsed.pathname.replace(/\/+$/, '').replace(/\/ws$/, '');
  const endpoint = `${httpProto}//${parsed.host}${basePath}/api/ws-ticket`;
  const headers: Record<string, string> = {};
  if (token?.trim()) {
    headers['authorization'] = `Bearer ${token.trim()}`;
  }
  try {
    const resp = await fetchImpl(endpoint, {
      method: 'POST',
      credentials: 'include',
      headers,
    });
    if (!resp.ok) return undefined;
    const data = (await resp.json().catch(() => null)) as { ok?: boolean; ticket?: string } | null;
    return data?.ok && typeof data.ticket === 'string' && data.ticket.trim() ? data.ticket.trim() : undefined;
  } catch {
    return undefined;
  }
}

function measurePayloadBytes(data: string | Uint8Array | ArrayBuffer): number {
  if (typeof data === 'string') return new TextEncoder().encode(data).byteLength;
  return data.byteLength;
}

/**
 * Open a live bidirectional WebSocket preview tunnel to `/api/preview/tunnel?port=<p>`.
 */
export function openPreviewTunnelClient(
  url: string,
  handlers: PreviewTunnelHandlers,
  options?: PreviewTunnelOpenOptions,
): PreviewTunnelClientHandle {
  const WsCtor = options?.webSocketImpl ?? WebSocket;
  const protocols = options?.protocols
    ? [...options.protocols]
    : buildPreviewTunnelProtocols(options?.ticket);

  let state: PreviewTunnelState = 'connecting';
  let bytesReceived = 0;
  let bytesSent = 0;
  let closedNotified = false;

  const ws = protocols.length > 0 ? new WsCtor(url, protocols) : new WsCtor(url);
  try {
    ws.binaryType = 'arraybuffer';
  } catch {
    // Some minimal WebSocket stubs do not implement binaryType setter
  }

  const onOpen = (): void => {
    if (state === 'closed') return;
    state = 'open';
    handlers.onOpen?.();
  };

  const onMessage = (ev: MessageEvent): void => {
    if (state === 'closed') return;
    const raw = ev.data as unknown;
    if (typeof raw === 'string') {
      bytesReceived += measurePayloadBytes(raw);
      handlers.onData?.(raw);
      return;
    }
    if (raw instanceof ArrayBuffer) {
      const view = new Uint8Array(raw);
      bytesReceived += view.byteLength;
      handlers.onData?.(view);
      return;
    }
    if (raw instanceof Uint8Array) {
      bytesReceived += raw.byteLength;
      handlers.onData?.(raw);
    }
  };

  const onError = (): void => {
    handlers.onError?.(new Error('The connection to the dev server did not come up.'));
  };

  const onClose = (ev: CloseEvent): void => {
    state = 'closed';
    if (closedNotified) return;
    closedNotified = true;
    ws.removeEventListener('open', onOpen);
    ws.removeEventListener('message', onMessage);
    ws.removeEventListener('error', onError);
    ws.removeEventListener('close', onClose);
    handlers.onClose?.(typeof ev.code === 'number' ? ev.code : 1000, typeof ev.reason === 'string' ? ev.reason : '');
  };

  ws.addEventListener('open', onOpen);
  ws.addEventListener('message', onMessage);
  ws.addEventListener('error', onError);
  ws.addEventListener('close', onClose);

  return {
    url,
    protocols,
    getState: () => state,
    getBytesReceived: () => bytesReceived,
    getBytesSent: () => bytesSent,
    send(data) {
      if (state !== 'open') return false;
      try {
        ws.send(data);
        bytesSent += measurePayloadBytes(data);
        return true;
      } catch (err) {
        handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
        return false;
      }
    },
    probeHttp(path = '/') {
      const safePath = path.startsWith('/') ? path : `/${path}`;
      const request = `GET ${safePath} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`;
      return this.send(request);
    },
    close(code = 1000, reason = 'Closed by client') {
      if (state === 'closed' || state === 'closing') return;
      state = 'closing';
      try {
        ws.close(code, reason);
      } catch {
        state = 'closed';
      }
    },
  };
}
