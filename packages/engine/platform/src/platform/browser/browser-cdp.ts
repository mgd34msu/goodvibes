/** Native debugger discovery and diagnostics; no browser execution authority. */
import { isCloudMetadataAddress } from '../runtime/network/destination.js';
import { isLoopbackHost } from '../utils/reachable-base-url.js';

const MAX_CDP_DISCOVERY_BYTES = 64 * 1024;

export function debuggerWebSocket(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return (url.protocol === 'ws:' || url.protocol === 'wss:') && url.hostname && !url.hash ? value : null;
  } catch { return null; }
}

/**
 * What may be shown of a debugger endpoint: its scheme, host and port. A path,
 * query or user name can carry a capability (a proxy route, a token), and a
 * session description or an error message reaches screens, logs and the
 * model, so they are left out.
 */
export function cdpEndpointOrigin(endpoint: string): string {
  const trimmed = endpoint.trim();
  if (/^\d+$/.test(trimmed)) return `http://127.0.0.1:${trimmed}`;
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '(the given debugger endpoint)';
  }
}

/**
 * Endpoints to try for an attach, in order.
 *
 * A browser started with --remote-debugging-port may end up listening on IPv6
 * loopback only, in which case connecting to 127.0.0.1 hangs until it times
 * out. Accepting a bare port number and trying both loopback families turns a
 * confusing 30-second stall into a connection that just works.
 */
export function cdpEndpointCandidates(endpoint: string): readonly string[] {
  const trimmed = endpoint.trim();
  const bare = /^\d+$/.test(trimmed) ? trimmed : null;
  if (bare) return [`http://127.0.0.1:${bare}`, `http://[::1]:${bare}`];
  if (/^wss?:\/\//i.test(trimmed)) return [trimmed];
  let parsed: URL | null = null;
  try {
    parsed = new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`);
  } catch {
    return [trimmed];
  }
  // A proxy route, query capability or credentials select a specific debugger.
  // Dropping them and probing only the origin could attach another browser.
  if (parsed.pathname !== '/' || parsed.search || parsed.username || parsed.password) return [parsed.href];
  const port = parsed.port || '9222';
  const host = parsed.hostname;
  const alternates = host === '127.0.0.1' || host === 'localhost'
    ? [`http://127.0.0.1:${port}`, `http://[::1]:${port}`]
    : host === '[::1]' || host === '::1'
      ? [`http://[::1]:${port}`, `http://127.0.0.1:${port}`]
      : [parsed.origin];
  return [...new Set([parsed.origin, ...alternates])];
}

export interface ReachableCdpEndpoint {
  readonly endpoint: string;
  readonly webSocketDebuggerUrl: string | null;
}

async function readBoundedCdpVersionJson(response: Response): Promise<{ readonly webSocketDebuggerUrl?: unknown } | null> {
  if (!response.headers.has('transfer-encoding')) {
    const rawLength = response.headers.get('content-length')?.trim();
    if (rawLength && /^\d+$/.test(rawLength)) {
      const parsedLength = Number(rawLength);
      if (!Number.isSafeInteger(parsedLength) || parsedLength > MAX_CDP_DISCOVERY_BYTES) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
    }
  }
  const reader = response.body?.getReader();
  let text: string;
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_CDP_DISCOVERY_BYTES) return null;
    text = new TextDecoder().decode(bytes);
  } else {
    const decoder = new TextDecoder();
    let totalBytes = 0;
    text = '';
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
        if (totalBytes > MAX_CDP_DISCOVERY_BYTES) {
          cancelled = true;
          await reader.cancel().catch(() => undefined);
          return null;
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      if (!completed && !cancelled) {
        await reader.cancel().catch(() => undefined);
      }
      reader.releaseLock();
    }
  }
  const parsed: unknown = JSON.parse(text);
  return typeof parsed === 'object' && parsed !== null
    ? parsed as { readonly webSocketDebuggerUrl?: unknown }
    : null;
}

/** Finds which candidate endpoint actually has a browser behind it. */
export async function firstReachableCdpEndpoint(candidates: readonly string[], signal?: AbortSignal): Promise<ReachableCdpEndpoint | null> {
  for (const candidate of candidates) {
    signal?.throwIfAborted();
    if (/^wss?:\/\//i.test(candidate)) {
      const webSocketDebuggerUrl = debuggerWebSocket(candidate);
      if (webSocketDebuggerUrl) return { endpoint: candidate, webSocketDebuggerUrl };
      continue;
    }
    let response: Response | undefined;
    try {
      const discovery = new URL(candidate);
      discovery.pathname = `${discovery.pathname.replace(/\/$/, '')}/json/version`;
      response = await fetch(discovery, {
        redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(2_500)]) : AbortSignal.timeout(2_500),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        continue;
      }
      const payload = await readBoundedCdpVersionJson(response);
      signal?.throwIfAborted();
      if (!payload) continue;
      const webSocketDebuggerUrl = debuggerWebSocket(payload.webSocketDebuggerUrl);
      if (!webSocketDebuggerUrl) continue;
      const discoveryHost = discovery.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      const wsHost = new URL(webSocketDebuggerUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase();
      if (isLoopbackHost(discoveryHost)) {
        if (!isLoopbackHost(wsHost)) continue;
      } else if (wsHost !== discoveryHost || isLoopbackHost(wsHost) || isCloudMetadataAddress(wsHost)) {
        continue;
      }
      return {
        endpoint: candidate,
        webSocketDebuggerUrl,
      };
    } catch {
      await response?.body?.cancel().catch(() => undefined);
      signal?.throwIfAborted();
      // Try the next candidate.
    }
  }
  return null;
}

/**
 * Whether a plain WebSocket can complete the debugger handshake this runtime's
 * HTTP client could not. When this succeeds and the driver still failed, the
 * browser is fine and the limitation is ours, which is what the caller is
 * told, instead of a message implying they set something up wrong.
 */
export async function cdpWebSocketHandshakeWorks(webSocketDebuggerUrl: string | null, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  if (!webSocketDebuggerUrl) return false;
  return new Promise<boolean>((resolve, reject) => {
    let settled = false;
    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const close = (): void => {
      if (!socket) return;
      socket.onopen = null; socket.onerror = null; socket.onclose = null;
      try { socket.close(); } catch { /* A never-opened socket may already be closed. */ }
    };
    const abort = (): void => { finish(false, true); };
    const finish = (value: boolean, aborted = false): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      close();
      if (aborted) reject(signal?.reason); else resolve(value);
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    try {
      socket = new WebSocket(webSocketDebuggerUrl);
      if (settled) { close(); return; }
      socket.onopen = () => finish(true);
      socket.onerror = () => finish(false);
      socket.onclose = () => finish(false);
      timer = setTimeout(() => finish(false), 3_000);
    } catch {
      finish(false);
    }
  });
}
