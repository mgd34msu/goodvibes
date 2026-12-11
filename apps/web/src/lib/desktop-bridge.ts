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

declare global {
  interface Window {
    __TAURI_INTERNALS__?: {
      invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    };
  }
}

export function isTauriDesktop(): boolean {
  return typeof window !== 'undefined' && typeof window.__TAURI_INTERNALS__?.invoke === 'function';
}

async function invokeTauri<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!isTauriDesktop()) return null;
  const result = await window.__TAURI_INTERNALS__!.invoke!(cmd, args);
  return result as T;
}

export async function resolveDaemonConnection(): Promise<{ readonly wsUrl: string; readonly token?: string | undefined }> {
  const params = new URLSearchParams(window.location.search);
  const queryWs = params.get('ws');
  const queryToken = params.get('token') ?? undefined;
  if (queryWs) return { wsUrl: queryWs, token: queryToken };

  const storedWs = window.sessionStorage.getItem('gv_ws_url');
  const storedToken = window.sessionStorage.getItem('gv_ws_token') ?? undefined;
  if (storedWs) return { wsUrl: storedWs, token: storedToken };

  if (isTauriDesktop()) {
    // Retry briefly so an auto-started local daemon has time to write daemon.json on cold boot
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        const info = await invokeTauri<DaemonDiscoveryInfo>('discover_daemon');
        if (info?.wsUrl) return { wsUrl: info.wsUrl, token: info.token };
      } catch {
        // Wait briefly before retrying
      }
      if (attempt < 9) {
        await new Promise<void>((resolve) => setTimeout(resolve, 250));
      }
    }
    return { wsUrl: 'ws://127.0.0.1:4878/ws', token: queryToken };
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return { wsUrl: `${proto}//${window.location.host}/ws`, token: queryToken };
}

export async function discoverLocalDaemon(): Promise<DaemonDiscoveryInfo | null> {
  if (!isTauriDesktop()) return null;
  try {
    const info = await invokeTauri<DaemonDiscoveryInfo>('discover_daemon');
    return info?.wsUrl ? info : null;
  } catch {
    return null;
  }
}

export async function openExternalUrl(url: string): Promise<boolean> {
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  if (isTauriDesktop()) {
    try {
      await invokeTauri<void>('open_external_url', { url: trimmed });
      return true;
    } catch {
      return false;
    }
  }
  window.open(trimmed, '_blank', 'noopener,noreferrer');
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

function isLoopbackHostName(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

/** Parse a `#pair=` handoff URL fragment (`#pair=<code>` or `#pair=<code>&url=<daemonUrl>`), strictly validating any `url`. */
export function consumePairingFragment(): { readonly code: string; readonly daemonUrl?: string; readonly crossOriginWarning?: boolean } | null {
  if (typeof window === 'undefined') return null;
  const hash = window.location.hash || '';
  if (!hash.startsWith('#pair=')) return null;
  const raw = hash.slice('#pair='.length);
  const params = new URLSearchParams(raw.startsWith('code=') ? raw : `code=${raw}`);
  const code = (params.get('code') ?? '').trim();
  const rawUrl = params.get('url')?.trim();
  if (!code) return null;
  let daemonUrl: string | undefined;
  let crossOriginWarning = false;
  if (rawUrl) {
    const parsed = parseSafeDaemonUrl(rawUrl);
    if (parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
      const sameOrigin = window.location.protocol.startsWith('http') && parsed.origin === window.location.origin;
      const loopback = isLoopbackHostName(parsed.hostname);
      // Only accept same-origin, loopback, or explicit HTTPS remote URLs (never plaintext remote HTTP)
      if (sameOrigin || loopback || parsed.protocol === 'https:') {
        daemonUrl = parsed.origin;
        crossOriginWarning = !sameOrigin && !loopback;
      }
    }
  }
  // Scrub pairing code from browser URL bar immediately
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#/chat`);
  return {
    code,
    ...(daemonUrl ? { daemonUrl } : {}),
    ...(crossOriginWarning ? { crossOriginWarning } : {}),
  };
}
