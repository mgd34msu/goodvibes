import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  captureDesktopScreenshot,
  closeDesktopPreviewWindow,
  getDaemonBootDiagnostics,
  openDesktopPreviewWindow,
  openWorkspaceFile,
  restartLocalDaemon,
  revealInFileManager,
  saveDesktopHost,
  transcribeDesktopSpeech,
} from './desktop-actions.ts';
import {
  consumePairingFragment,
  defaultSameOriginWsUrl,
  getAppBasePath,
  isDesktopShell,
  matchesCurrentSwScope,
  parseSafeDaemonUrl,
  resolveDaemonConnection,
  subscribeDesktopDaemonEvents,
  subscribeDesktopMenuEvents,
  validateDaemonWsUrl,
  waitForDesktopDaemon,
  type DaemonBootErrorEvent,
  type DaemonReadyEvent,
} from './desktop-bridge.ts';
import {
  assessPairingOrigin,
  getDefaultPairingOrigin,
  savePairingOrigin,
} from './pairing-origin.ts';
import {
  safeAtob,
  safeBase64UrlToUint8Array,
  safeGetLocalStorage,
  safeSetLocalStorage,
} from './safe-browser.ts';

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.has(k) ? this.map.get(k)! : null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
  clear(): void {
    this.map.clear();
  }
}

const origWindow = (globalThis as { window?: unknown }).window;

function installFakeWindow(
  href: string,
  opts?: {
    readonly throwingStorage?: boolean;
    readonly tauriInvoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    readonly tauriListen?: (
      event: string,
      handler: (ev: { readonly payload?: unknown }) => void,
    ) => Promise<() => void> | (() => void);
  },
): {
  readonly replacedUrls: string[];
  readonly localStorage: MemoryStorage;
  readonly sessionStorage: MemoryStorage;
  readonly dispatchEvent: (event: Event) => boolean;
} {
  const url = new URL(href);
  const replacedUrls: string[] = [];
  const localStorage = new MemoryStorage();
  const sessionStorage = new MemoryStorage();
  const eventTarget = new EventTarget();

  const throwingStorage = {
    getItem() {
      throw new Error('SecurityError: storage blocked');
    },
    setItem() {
      throw new Error('SecurityError: storage blocked');
    },
    removeItem() {
      throw new Error('SecurityError: storage blocked');
    },
  };

  (globalThis as { window?: unknown }).window = {
    location: {
      href: url.href,
      origin: url.origin,
      protocol: url.protocol,
      host: url.host,
      hostname: url.hostname,
      pathname: url.pathname,
      search: url.search,
      hash: url.hash,
    },
    history: {
      replaceState(_state: unknown, _title: string, nextUrl: string) {
        replacedUrls.push(nextUrl);
      },
    },
    localStorage: opts?.throwingStorage ? throwingStorage : localStorage,
    sessionStorage: opts?.throwingStorage ? throwingStorage : sessionStorage,
    addEventListener: eventTarget.addEventListener.bind(eventTarget),
    removeEventListener: eventTarget.removeEventListener.bind(eventTarget),
    dispatchEvent: eventTarget.dispatchEvent.bind(eventTarget),
    ...(opts?.tauriInvoke ? { __TAURI_INTERNALS__: { invoke: opts.tauriInvoke } } : {}),
    ...(opts?.tauriListen ? { __TAURI__: { event: { listen: opts.tauriListen } } } : {}),
  };

  return {
    replacedUrls,
    localStorage,
    sessionStorage,
    dispatchEvent: eventTarget.dispatchEvent.bind(eventTarget),
  };
}

afterEach(() => {
  if (origWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = origWindow;
  }
});

describe('desktop-bridge URL validation, query scrubbing, and pairing origin posture', () => {
  test('parseSafeDaemonUrl and validateDaemonWsUrl reject unsafe schemes, credentials, and plaintext remotes', () => {
    installFakeWindow('https://app.goodvibes.test/');

    expect(parseSafeDaemonUrl('javascript:alert(1)')).toBeNull();
    expect(parseSafeDaemonUrl('file:///etc/passwd')).toBeNull();
    const credUrl = ['https://', 'alice', ':', 'secret', '@evil.example/ws'].join('');
    expect(parseSafeDaemonUrl(credUrl)).toBeNull();

    // Plaintext non-loopback remote is refused
    const badRemote = validateDaemonWsUrl('ws://attacker.example/ws');
    expect(badRemote.ok).toBe(false);

    // Cross-origin loopback plaintext is allowed ONLY with crossOriginWarning in HTTP(S) browsers
    const loopback = validateDaemonWsUrl('http://127.0.0.1:4878');
    expect(loopback.ok).toBe(true);
    if (loopback.ok) {
      expect(loopback.wsUrl).toBe('ws://127.0.0.1:4878/ws');
      expect(loopback.isLoopback).toBe(true);
      expect(loopback.crossOriginWarning).toBe(true);
    }

    // Same-origin loopback has no cross-origin warning, while cross-port loopback warns
    installFakeWindow('http://127.0.0.1:4878/');
    const sameLoopback = validateDaemonWsUrl('http://127.0.0.1:4878/index.html');
    expect(sameLoopback.ok).toBe(true);
    if (sameLoopback.ok) {
      expect(sameLoopback.wsUrl).toBe('ws://127.0.0.1:4878/ws');
      expect(sameLoopback.httpBaseUrl).toBe('http://127.0.0.1:4878');
      expect(sameLoopback.crossOriginWarning).toBe(false);
    }
    const crossPortLoopback = validateDaemonWsUrl('ws://127.0.0.1:9999/ws');
    expect(crossPortLoopback.ok).toBe(true);
    if (crossPortLoopback.ok) {
      expect(crossPortLoopback.crossOriginWarning).toBe(true);
    }
    installFakeWindow('https://app.goodvibes.test/');

    // Same-origin HTTPS normalizes cleanly without cross-origin warning
    const sameOrigin = validateDaemonWsUrl('https://app.goodvibes.test/api');
    expect(sameOrigin.ok).toBe(true);
    if (sameOrigin.ok) {
      expect(sameOrigin.wsUrl).toBe('wss://app.goodvibes.test/api/ws');
      expect(sameOrigin.isSameOrigin).toBe(true);
      expect(sameOrigin.crossOriginWarning).toBe(false);
    }

    // Remote TLS flags crossOriginWarning
    const crossOrigin = validateDaemonWsUrl('wss://box.tailnet.ts.net/ws');
    expect(crossOrigin.ok).toBe(true);
    if (crossOrigin.ok) {
      expect(crossOrigin.crossOriginWarning).toBe(true);
      expect(crossOrigin.httpOrigin).toBe('https://box.tailnet.ts.net');
    }
  });

  test('resolveDaemonConnection blocks cross-origin ?ws= hijack, scrubs ?token= & ?ws=, and clears corrupt sessionStorage', async () => {
    const fake = installFakeWindow(
      'https://app.goodvibes.test/chat?ws=wss://evil.example/ws&token=ephemeral_tok&keep=1#/chat',
    );
    fake.sessionStorage.setItem('gv_ws_url', 'not a valid url');

    const resolved = await resolveDaemonConnection();
    // Must NEVER silently connect to attacker host OR forward attacker query ?token= to fallback same-origin daemon
    expect(resolved.wsUrl).toBe('wss://app.goodvibes.test/ws');
    expect(resolved.token).toBeUndefined();
    expect(resolved.blockedExternalWs?.wsUrl).toBe('wss://evil.example/ws');
    expect(resolved.blockedExternalWs?.token).toBe('ephemeral_tok');
    expect(resolved.blockedExternalWs?.reason).toContain('Blocked unconfirmed external daemon URL');
    // Sensitive query params must be scrubbed via history.replaceState while keeping benign params
    expect(fake.replacedUrls).toEqual(['/chat?keep=1#/chat']);
    // Corrupt sessionStorage entry must be wiped so reload never wedges
    expect(fake.sessionStorage.getItem('gv_ws_url')).toBeNull();

    // Plaintext remote ?ws= must also drop query ?token= from fallback connection
    installFakeWindow('https://app.goodvibes.test/chat?ws=ws://evil.example/ws&token=attacker_tok');
    const resolvedPlain = await resolveDaemonConnection();
    expect(resolvedPlain.wsUrl).toBe('wss://app.goodvibes.test/ws');
    expect(resolvedPlain.token).toBeUndefined();
    expect(resolvedPlain.blockedExternalWs?.reason).toContain('Refusing plaintext remote daemon URL');

    // Reverse-proxy subpath deployments preserve directory subpath while root SPA routes resolve to `/`
    expect(getAppBasePath('/')).toBe('');
    expect(getAppBasePath('/chat')).toBe('');
    expect(getAppBasePath('/index.html')).toBe('');
    expect(getAppBasePath('/goodvibes/')).toBe('/goodvibes');
    expect(getAppBasePath('/goodvibes/index.html')).toBe('/goodvibes');
    expect(getAppBasePath('/goodvibes/chat')).toBe('/goodvibes');

    installFakeWindow('https://proxy.example/goodvibes/chat');
    expect(defaultSameOriginWsUrl()).toBe('wss://proxy.example/goodvibes/ws');
    expect(matchesCurrentSwScope('/goodvibes/')).toBe(true);
    expect(matchesCurrentSwScope('/other/')).toBe(false);
    expect(matchesCurrentSwScope('/')).toBe(false);
  });

  test('consumePairingFragment validates URL, sets crossOriginWarning, and scrubs fragment', () => {
    const fake = installFakeWindow(
      'https://app.goodvibes.test/#pair=code=ABCD-1234&url=https://remote.tailnet.ts.net',
    );
    const parsed = consumePairingFragment();
    expect(parsed).toEqual({
      code: 'ABCD-1234',
      daemonUrl: 'https://remote.tailnet.ts.net',
      crossOriginWarning: true,
    });
    expect(fake.replacedUrls).toEqual(['/#/chat']);
  });

  test('assessPairingOrigin warns on loopback and plaintext LAN HTTP, accepts remote HTTPS', () => {
    installFakeWindow('http://127.0.0.1:4878/');
    expect(getDefaultPairingOrigin()).toBe('http://127.0.0.1:4878');

    const loop = assessPairingOrigin('http://127.0.0.1:4878');
    expect(loop.posture).toBe('loopback-unreachable');
    expect(loop.reachableFromPhone).toBe(false);
    expect(loop.warning).toContain('loopback');

    const lan = assessPairingOrigin('http://192.168.1.42:4878');
    expect(lan.posture).toBe('lan-http');
    expect(lan.reachableFromPhone).toBe(true);
    expect(lan.supportsSecureMobileApis).toBe(false);

    const https = assessPairingOrigin('https://devbox.tailnet.ts.net');
    expect(https.posture).toBe('https-remote');
    expect(https.reachableFromPhone).toBe(true);
    expect(https.supportsSecureMobileApis).toBe(true);
    expect(https.warning).toBeUndefined();

    expect(savePairingOrigin('https://devbox.tailnet.ts.net/sub')).toBe('https://devbox.tailnet.ts.net/sub');
    expect(getDefaultPairingOrigin()).toBe('https://devbox.tailnet.ts.net/sub');
  });

  test('safe-browser helpers never throw on restricted storage or malformed base64', () => {
    installFakeWindow('https://app.goodvibes.test/', { throwingStorage: true });
    expect(safeGetLocalStorage('gv_theme')).toBeNull();
    expect(safeSetLocalStorage('gv_theme', 'dark')).toBe(false);
    expect(safeAtob('%%%not-valid-base64%%%')).toBeNull();
    expect(safeAtob('aGVsbG8=')).toBe('hello');
    expect(safeBase64UrlToUint8Array('%%%bad%%%')).toBeNull();
    const bytes = safeBase64UrlToUint8Array('AQID');
    expect(bytes ? [...bytes] : null).toEqual([1, 2, 3]);
  });

  test('getDaemonBootDiagnostics and restartLocalDaemon wrap Tauri commands cleanly', async () => {
    // Non-Tauri browser returns null
    installFakeWindow('https://app.goodvibes.test/');
    expect(await getDaemonBootDiagnostics()).toBeNull();
    expect(await restartLocalDaemon()).toBeNull();

    const calls: string[] = [];
    installFakeWindow('tauri://localhost/', {
      tauriInvoke: async (cmd) => {
        calls.push(cmd);
        if (cmd === 'get_daemon_boot_diagnostics') {
          return {
            logPath: '/home/dev/.goodvibes/v4/logs/desktop-daemon-boot.log',
            lastError: 'Address already in use',
            tailLines: ['[1] Launching local daemon', '[2] Error: EADDRINUSE'],
            daemonAlive: false,
          };
        }
        if (cmd === 'restart_local_daemon') {
          return {
            ok: true,
            message: 'Started goodvibes-daemon (pid 4242)',
            url: 'http://127.0.0.1:4878',
            wsUrl: 'ws://127.0.0.1:4878/ws',
            logPath: '/home/dev/.goodvibes/v4/logs/desktop-daemon-boot.log',
            lastError: null,
            tailLines: ['[3] Listening on 127.0.0.1:4878'],
            daemonAlive: true,
          };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
    });

    const diag = await getDaemonBootDiagnostics();
    expect(diag).toEqual({
      logPath: '/home/dev/.goodvibes/v4/logs/desktop-daemon-boot.log',
      lastError: 'Address already in use',
      tailLines: ['[1] Launching local daemon', '[2] Error: EADDRINUSE'],
      daemonAlive: false,
    });

    const restarted = await restartLocalDaemon();
    expect(restarted).toEqual({
      ok: true,
      message: 'Started goodvibes-daemon (pid 4242)',
      url: 'http://127.0.0.1:4878',
      wsUrl: 'ws://127.0.0.1:4878/ws',
      logPath: '/home/dev/.goodvibes/v4/logs/desktop-daemon-boot.log',
      lastError: null,
      tailLines: ['[3] Listening on 127.0.0.1:4878'],
      daemonAlive: true,
    });
    expect(calls).toEqual(['get_daemon_boot_diagnostics', 'restart_local_daemon']);
  });

  test('subscribeDesktopDaemonEvents and waitForDesktopDaemon resolve immediately on push events', async () => {
    let discoverCalls = 0;
    let daemonUp = false;
    const fake = installFakeWindow('tauri://localhost/', {
      tauriInvoke: async (cmd) => {
        if (cmd === 'discover_daemon') {
          discoverCalls += 1;
          if (!daemonUp) throw new Error('Not running yet');
          return {
            pid: 9001,
            host: '127.0.0.1',
            port: 4878,
            url: 'http://127.0.0.1:4878',
            wsUrl: 'ws://127.0.0.1:4878/ws',
            token: 'pushed_tok',
          };
        }
        return null;
      },
    });

    const readyEvents: DaemonReadyEvent[] = [];
    const errorEvents: DaemonBootErrorEvent[] = [];
    const unsub = subscribeDesktopDaemonEvents({
      onReady: (ev) => readyEvents.push(ev),
      onBootError: (ev) => errorEvents.push(ev),
    });

    // Start waiting with a huge poll interval so only the push event can resolve immediately
    const waitPromise = waitForDesktopDaemon({ timeoutMs: 30_000, fallbackPollIntervalMs: 30_000 });
    await Promise.resolve();
    daemonUp = true;
    fake.dispatchEvent(
      new CustomEvent('goodvibes:daemon-ready', {
        detail: { url: 'http://127.0.0.1:4878', wsUrl: 'ws://127.0.0.1:4878/ws' },
      }),
    );

    const result = await waitPromise;
    expect(result.status).toBe('ready');
    if (result.status === 'ready') {
      expect(result.info.wsUrl).toBe('ws://127.0.0.1:4878/ws');
      expect(result.info.token).toBe('pushed_tok');
    }
    expect(discoverCalls).toBe(2);
    expect(readyEvents).toEqual([{ url: 'http://127.0.0.1:4878', wsUrl: 'ws://127.0.0.1:4878/ws' }]);

    // Boot error push immediately settles resolveDaemonConnection without polling 16x250ms
    daemonUp = false;
    const connPromise = resolveDaemonConnection();
    await Promise.resolve();
    fake.dispatchEvent(
      new CustomEvent('goodvibes:daemon-boot-error', {
        detail: { message: 'Could not find goodvibes-daemon', logTail: '[1] Boot error: missing binary' },
      }),
    );
    const conn = await connPromise;
    expect(conn.discoveryPending).toBe(true);
    expect(conn.bootError).toEqual({
      message: 'Could not find goodvibes-daemon',
      logTail: '[1] Boot error: missing binary',
    });
    expect(errorEvents).toEqual([
      { message: 'Could not find goodvibes-daemon', logTail: '[1] Boot error: missing binary' },
    ]);

    // Unsubscribe stops further delivery
    unsub();
    fake.dispatchEvent(
      new CustomEvent('goodvibes:daemon-ready', {
        detail: { url: 'http://127.0.0.1:4878', wsUrl: 'ws://127.0.0.1:4878/ws' },
      }),
    );
    expect(readyEvents.length).toBe(1);

    // AbortSignal resolves immediately
    const ctrl = new AbortController();
    const abortedPromise = waitForDesktopDaemon({ signal: ctrl.signal, timeoutMs: 30_000, fallbackPollIntervalMs: 30_000 });
    ctrl.abort();
    expect(await abortedPromise).toEqual({ status: 'aborted' });
  });

  test('subscribeDesktopMenuEvents delivers goodvibes:open-settings and goodvibes:toggle-inspector and deduplicates dual channels', () => {
    const tauriHandlers = new Map<string, (ev: { readonly payload?: unknown }) => void>();
    const fake = installFakeWindow('tauri://localhost/', {
      tauriListen: (event, handler) => {
        tauriHandlers.set(event, handler);
        return () => {
          tauriHandlers.delete(event);
        };
      },
    });

    let settingsCount = 0;
    let inspectorCount = 0;
    const unsub = subscribeDesktopMenuEvents({
      onOpenSettings: () => {
        settingsCount += 1;
      },
      onToggleInspector: () => {
        inspectorCount += 1;
      },
    });

    // Dual delivery (Tauri emit + DOM CustomEvent) within same tick triggers once
    tauriHandlers.get('goodvibes:open-settings')?.({ payload: null });
    fake.dispatchEvent(new CustomEvent('goodvibes:open-settings'));
    expect(settingsCount).toBe(1);

    fake.dispatchEvent(new CustomEvent('goodvibes:toggle-inspector'));
    tauriHandlers.get('goodvibes:toggle-inspector')?.({ payload: null });
    expect(inspectorCount).toBe(1);

    unsub();
    expect(tauriHandlers.size).toBe(0);
    fake.dispatchEvent(new CustomEvent('goodvibes:open-settings'));
    fake.dispatchEvent(new CustomEvent('goodvibes:toggle-inspector'));
    expect(settingsCount).toBe(1);
    expect(inspectorCount).toBe(1);
  });

  test('saveDesktopHost sends exact camelCase DesktopHostProfile fields matching Rust #[serde(rename_all = "camelCase")]', async () => {
    const rustSrc = readFileSync(resolve(import.meta.dir, '../../../desktop/src-tauri/src/hosts.rs'), 'utf8');
    expect(rustSrc).toContain('#[serde(rename_all = "camelCase")]\npub struct DesktopHostProfile');

    const invocations: Array<{ readonly cmd: string; readonly args?: Record<string, unknown> | undefined }> = [];
    installFakeWindow('tauri://localhost/', {
      tauriInvoke: async (cmd, args) => {
        invocations.push({ cmd, args });
        return {
          activeHostId: 'prod-box',
          hosts: [
            {
              id: 'prod-box',
              label: 'Prod Box',
              url: 'https://prod.example.ts.net',
              relayUrl: 'https://relay.example.test',
              routeTier: 'tailscale',
              isDefault: true,
            },
          ],
        };
      },
    });

    const saved = await saveDesktopHost({
      id: 'prod-box',
      label: 'Prod Box',
      url: 'https://prod.example.ts.net',
      relayUrl: 'https://relay.example.test',
      routeTier: 'tailscale',
      isDefault: true,
    });
    expect(saved?.activeHostId).toBe('prod-box');
    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.cmd).toBe('save_desktop_host');
    const hostPayload = invocations[0]?.args?.['host'] as Record<string, unknown>;
    expect(hostPayload).toEqual({
      id: 'prod-box',
      label: 'Prod Box',
      url: 'https://prod.example.ts.net',
      relayUrl: 'https://relay.example.test',
      routeTier: 'tailscale',
      isDefault: true,
    });
    // Zero snake_case keys that Rust serde(rename_all = "camelCase") would silently drop!
    expect('relay_url' in hostPayload).toBe(false);
    expect('route_tier' in hostPayload).toBe(false);
    expect('is_default' in hostPayload).toBe(false);
  });

  test('Desktop Shell v2 IPC wrappers validate inputs, map arguments cleanly, and zero dead IPC commands remain', async () => {
    // Non-Tauri browser fails closed
    installFakeWindow('https://app.goodvibes.test/');
    expect(isDesktopShell()).toBe(false);
    expect(await openDesktopPreviewWindow('http://127.0.0.1:5173', 'Vite')).toBe(false);
    expect(await closeDesktopPreviewWindow()).toBe(false);
    expect(await captureDesktopScreenshot('region')).toBeNull();
    expect(await transcribeDesktopSpeech()).toBeNull();
    expect(await revealInFileManager('src/index.ts', '/repo')).toBe(false);
    expect(await openWorkspaceFile('src/index.ts', '/repo')).toBe(false);

    const calls: Array<{ readonly cmd: string; readonly args?: Record<string, unknown> | undefined }> = [];
    installFakeWindow('tauri://localhost/', {
      tauriInvoke: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === 'open_preview_window') return 'goodvibes-preview';
        if (cmd === 'close_preview_window') return true;
        if (cmd === 'capture_desktop_screenshot') {
          return {
            dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
            width: 320,
            height: 200,
            bytes: 1024,
          };
        }
        if (cmd === 'transcribe_desktop_speech') {
          return {
            available: true,
            text: 'open pull requests',
            backend: 'whisper-cli',
            endedBecause: 'The microphone is gone',
            kept: '1700000000000',
          };
        }
        if (cmd === 'reveal_in_file_manager' || cmd === 'open_workspace_file') {
          return undefined;
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
    });
    expect(isDesktopShell()).toBe(true);

    // Unsafe preview URLs are rejected before IPC invoke
    expect(await openDesktopPreviewWindow('https://evil.example:443/app')).toBe(false);
    expect(await openDesktopPreviewWindow('file:///etc/passwd')).toBe(false);
    expect(await openDesktopPreviewWindow('javascript:alert(1)')).toBe(false);
    expect(await openDesktopPreviewWindow('http://127.0.0.1/no-port')).toBe(false);
    expect(calls).toHaveLength(0);

    // Valid loopback preview URL + close
    expect(await openDesktopPreviewWindow('http://127.0.0.1:5173/app', 'Vite Dev')).toBe(true);
    expect(await closeDesktopPreviewWindow()).toBe(true);

    // Screenshot capture + speech transcription
    const shot = await captureDesktopScreenshot('region');
    expect(shot).toEqual({
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      width: 320,
      height: 200,
      bytes: 1024,
    });
    const speech = await transcribeDesktopSpeech('de-DE');
    expect(speech).toEqual({
      available: true,
      text: 'open pull requests',
      backend: 'whisper-cli',
      endedBecause: 'The microphone is gone',
      kept: '1700000000000',
    });

    // Workspace-contained file reveal & open
    expect(await revealInFileManager('src/index.ts', '/home/dev/repo')).toBe(true);
    expect(await openWorkspaceFile('src/index.ts', '/home/dev/repo')).toBe(true);
    expect(await revealInFileManager('', '/home/dev/repo')).toBe(false);
    expect(await openWorkspaceFile('src/index.ts', '   ')).toBe(false);

    expect(calls).toEqual([
      { cmd: 'open_preview_window', args: { url: 'http://127.0.0.1:5173/app', title: 'Vite Dev' } },
      { cmd: 'close_preview_window', args: undefined },
      { cmd: 'capture_desktop_screenshot', args: { mode: 'region' } },
      { cmd: 'transcribe_desktop_speech', args: { language: 'de-DE' } },
      { cmd: 'reveal_in_file_manager', args: { path: 'src/index.ts', workspaceRoot: '/home/dev/repo' } },
      { cmd: 'open_workspace_file', args: { path: 'src/index.ts', workspaceRoot: '/home/dev/repo' } },
    ]);

    // Verify 100% IPC sync & zero dead commands across lib.rs, build.rs, capabilities/default.json, desktop-bridge.ts, and desktop-actions.ts
    const tauriRoot = resolve(import.meta.dir, '../../../desktop/src-tauri');
    const libRs = readFileSync(resolve(tauriRoot, 'src/lib.rs'), 'utf8');
    const buildRs = readFileSync(resolve(tauriRoot, 'build.rs'), 'utf8');
    const capJson = JSON.parse(readFileSync(resolve(tauriRoot, 'capabilities/default.json'), 'utf8')) as {
      readonly permissions: readonly string[];
    };
    const bridgeSrc = ['desktop-bridge.ts', 'desktop-actions.ts'].map((name) => readFileSync(resolve(import.meta.dir, name), 'utf8')).join('\n');

    expect(libRs).not.toContain('fn load_window_state(');
    expect(libRs).not.toContain('fn save_window_state(');
    expect(buildRs).not.toContain('"load_window_state"');
    expect(buildRs).not.toContain('"save_window_state"');
    expect(capJson.permissions).not.toContain('allow-load-window-state');
    expect(capJson.permissions).not.toContain('allow-save-window-state');

    const buildCmds = [...buildRs.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]!);
    const handlerBlock = /generate_handler!\s*\[([\s\S]*?)\]/.exec(libRs)?.[1] ?? '';
    const handlerCmds = [...handlerBlock.matchAll(/\b([a-z][a-z0-9_]+)\b/g)].map((m) => m[1]!);
    const bridgeCmds = [...bridgeSrc.matchAll(/invokeTauri(?:<[^>]+>)?\s*\(\s*'([a-z0-9_]+)'/g)].map((m) => m[1]!);

    expect(new Set(handlerCmds)).toEqual(new Set(buildCmds));
    expect(new Set(bridgeCmds)).toEqual(new Set(buildCmds));
    for (const cmd of buildCmds) {
      expect(capJson.permissions).toContain(`allow-${cmd.replace(/_/g, '-')}`);
    }
  });
});
