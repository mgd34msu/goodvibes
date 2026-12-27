import type { ActiveClientTransport, GoodVibesClient } from '@goodvibes/client-runtime';
import { getAppBasePath, isLoopbackHostName, isTauriDesktop, parseSafeDaemonUrl, reachableHost } from './desktop-bridge.ts';

export type PreviewTunnelHost = '127.0.0.1' | '::1';
export type PreviewTunnelState = 'connecting' | 'open' | 'closing' | 'closed';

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
  readonly mode: 'direct' | 'own-address' | 'own-port' | 'placed';
  /** Where the app reaches the computer that gives the dev server an address of its own. */
  readonly at?: string | undefined;
}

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
 * Resolve the HTTP(S) base URL of the connected daemon, for what goes there besides its calls.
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
 * How the page of a dev server can be shown here. `isNear` says whether this is the computer it runs on (`use-near-preview.ts`).
 * - There the browser goes to it itself (`direct`).
 * - In the desktop app it comes to a port of this computer (`own-port`, see `preview-ports.ts`).
 * - Where this page is from the connected computer too, that one gives it an address (`own-address`, see `preview-from-elsewhere.ts`).
 * - Otherwise the computer that this page is from does, and this app brings what is asked for there (`placed`, see `preview-places.ts`).
 */
export function resolvePreviewTunnelUrl(
  client: Pick<GoodVibesClient, 'getActiveTransport' | 'getActiveRoute'>,
  targetUrl: string,
  isNear: boolean,
): ResolvedPreviewUrl {
  const trimmed = targetUrl.trim();
  if (isNear) return { url: trimmed.replace(/^https?:\/\/\[::1\]/i, reachableHost), mode: 'direct' };
  const target = extractPreviewTargetPort(trimmed);
  if (!target) return { url: trimmed, mode: 'direct' };
  const there = new URL(trimmed);
  there.hostname = target.host === '::1' ? '[::1]' : target.host;
  if (isTauriDesktop()) return { url: there.href, mode: 'own-port' };
  const base = resolveDaemonBaseUrlForPreviewTunnel(client);
  if (base !== null) {
    const { hostname, origin } = new URL(base);
    // Only next to a page of the same computer does every browser keep the cookie of the preview. Another port of this one can lead elsewhere.
    const isFromThere = isLoopbackHostName(hostname) ? origin === globalThis.location?.origin : hostname === globalThis.location?.hostname;
    if (isFromThere) return { url: there.href, mode: 'own-address', at: origin };
  }
  return { url: there.href, mode: 'placed' };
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
