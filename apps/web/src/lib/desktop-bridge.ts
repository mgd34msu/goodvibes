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
