/** What the screens do through the desktop app. It comes with them, not with the start of the web app. */
import {
  discoverLocalDaemon,
  invokeTauri,
  isLoopbackHostName,
  isTauriDesktop,
  parseSafeDaemonUrl,
  rememberLocalDaemonWsUrl,
  subscribeDesktopEvent,
  validateDaemonWsUrl,
  type DaemonBootErrorEvent,
  type DaemonDiscoveryInfo,
  type DesktopHostProfile,
  type DesktopHostsStore,
} from './desktop-bridge.ts';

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

export interface DaemonReadyEvent {
  readonly url: string;
  readonly wsUrl: string;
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
            if (v.isLoopback) rememberLocalDaemonWsUrl(v.wsUrl);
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
