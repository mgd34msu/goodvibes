import { afterEach, describe, expect, test } from 'bun:test';
import {
  consumePairingFragment,
  defaultSameOriginWsUrl,
  getAppBasePath,
  matchesCurrentSwScope,
  parseSafeDaemonUrl,
  resolveDaemonConnection,
  validateDaemonWsUrl,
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

function installFakeWindow(href: string, opts?: { readonly throwingStorage?: boolean }): {
  readonly replacedUrls: string[];
  readonly localStorage: MemoryStorage;
  readonly sessionStorage: MemoryStorage;
} {
  const url = new URL(href);
  const replacedUrls: string[] = [];
  const localStorage = new MemoryStorage();
  const sessionStorage = new MemoryStorage();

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
  };

  return { replacedUrls, localStorage, sessionStorage };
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
});
