import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  createPwaController,
  detectIosSafari,
  type BeforeInstallPromptEvent,
  type PwaServiceWorkerContainerLike,
  type PwaServiceWorkerRegistrationLike,
} from './pwa.ts';

const page = (script: string): string => `<head><script type="module" crossorigin src="/gv/assets/${script}"></script></head>`;

function flushMicrotasks(): Promise<void> {
  return Promise.resolve()
    .then(() => Promise.resolve())
    .then(() => Promise.resolve());
}

describe('PWA lifecycle controller & web manifest contract', () => {
  test('manifest.webmanifest uses subpath-safe URLs and separate any/maskable icon entries', () => {
    const raw = readFileSync(resolve(import.meta.dir, '../../public/manifest.webmanifest'), 'utf8');
    const manifest = JSON.parse(raw) as {
      id?: string;
      name: string;
      start_url: string;
      scope: string;
      display: string;
      icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
      shortcuts: Array<{ name: string; url: string }>;
    };
    expect(manifest.id).toBe('./');
    expect(manifest.start_url).toBe('./');
    expect(manifest.scope).toBe('./');
    expect(manifest.display).toBe('standalone');
    expect(manifest.icons.length).toBeGreaterThanOrEqual(4);
    for (const icon of manifest.icons) {
      expect(icon.purpose).not.toBe('any maskable');
      expect(['any', 'maskable']).toContain(icon.purpose ?? '');
    }
    expect(manifest.shortcuts.some((s) => s.url === './#/phone')).toBe(true);
    expect(manifest.shortcuts.some((s) => s.url === './#/chat')).toBe(true);
  });

  test('detectIosSafari identifies iPhone/iPad Safari and excludes Chrome/Firefox/Edge on iOS', () => {
    expect(
      detectIosSafari('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'),
    ).toBe(true);
    expect(
      detectIosSafari('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.0.0 Mobile/15E148 Safari/604.1'),
    ).toBe(false);
    expect(
      detectIosSafari('Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36'),
    ).toBe(false);
  });

  test('captures beforeinstallprompt, handles install accept/dismiss, tracks online/offline, and suppresses on Tauri desktop', async () => {
    const winListeners = new Map<string, Set<EventListener>>();
    const emitWin = (type: string, event: Event) => {
      for (const fn of winListeners.get(type) ?? []) fn(event);
    };
    const registerCalls: Array<{ url: string; scope?: string | undefined }> = [];
    const swContainer: PwaServiceWorkerContainerLike = {
      controller: null,
      register: async (url, opts) => {
        registerCalls.push({ url, scope: opts?.scope });
        return { scope: 'https://gv.example/app/' };
      },
    };

    const ctrl = createPwaController({
      isDesktop: () => false,
      getBasePath: () => '/app',
      protocol: 'https:',
      userAgent: 'Mozilla/5.0 (Linux; Android 15) Chrome/130.0.0.0 Mobile Safari/537.36',
      isOnline: () => true,
      isStandaloneDisplayMode: () => false,
      navigatorStandalone: false,
      serviceWorker: swContainer,
      readyState: 'complete',
      addWindowListener: (type, fn) => {
        let set = winListeners.get(type);
        if (!set) {
          set = new Set();
          winListeners.set(type, set);
        }
        set.add(fn);
      },
      removeWindowListener: (type, fn) => {
        winListeners.get(type)?.delete(fn);
      },
    });

    ctrl.init();
    await flushMicrotasks();

    expect(registerCalls).toEqual([{ url: '/app/sw.js', scope: '/app/' }]);
    expect(ctrl.getState().swState).toBe('active');
    expect(ctrl.getState().swScope).toBe('https://gv.example/app/');
    expect(ctrl.getState().canInstall).toBe(false);
    expect(ctrl.getState().online).toBe(true);

    // Offline / online transitions
    emitWin('offline', new Event('offline'));
    expect(ctrl.getState().online).toBe(false);
    emitWin('online', new Event('online'));
    expect(ctrl.getState().online).toBe(true);

    // Capture beforeinstallprompt
    let promptCalled = 0;
    let prevented = false;
    const installEvent = new Event('beforeinstallprompt') as BeforeInstallPromptEvent;
    Object.defineProperty(installEvent, 'preventDefault', {
      value: () => {
        prevented = true;
      },
    });
    Object.defineProperty(installEvent, 'prompt', {
      value: async () => {
        promptCalled += 1;
      },
    });
    Object.defineProperty(installEvent, 'userChoice', {
      value: Promise.resolve({ outcome: 'accepted' as const, platform: 'web' }),
    });
    emitWin('beforeinstallprompt', installEvent);

    expect(prevented).toBe(true);
    expect(ctrl.getState().canInstall).toBe(true);

    const outcome = await ctrl.promptInstall();
    expect(promptCalled).toBe(1);
    expect(outcome).toBe('accepted');
    expect(ctrl.getState().installed).toBe(true);
    expect(ctrl.getState().canInstall).toBe(false);
    expect(await ctrl.promptInstall()).toBe('unavailable');

    ctrl.dispose();

    // Tauri desktop suppresses SW registration and install prompt
    const desktopCtrl = createPwaController({
      isDesktop: () => true,
      protocol: 'http:',
      serviceWorker: swContainer,
      readyState: 'complete',
    });
    desktopCtrl.init();
    expect(desktopCtrl.getState().supported).toBe(false);
    expect(desktopCtrl.getState().swState).toBe('unsupported');
  });

  test('a page of an earlier build is out of date although the Service Worker is the same', async () => {
    const ctrl = createPwaController({
      isDesktop: () => false,
      getBasePath: () => '/gv',
      serviceWorker: null,
      getOpenPage: () => page('index-one.js'),
      loadStartPage: async () => page('index-two.js'),
    });
    expect(await ctrl.checkForUpdate()).toBe(true);
    expect(ctrl.getState().updateAvailable).toBe(true);
  });

  test('detects waiting/updatefound Service Worker, posts SKIP_WAITING on applyUpdate, and reloads once on controllerchange', async () => {
    const swListeners = new Map<string, Set<() => void>>();
    const regListeners = new Map<string, Set<() => void>>();
    const installingListeners = new Set<() => void>();
    const postedToWaiting: unknown[] = [];
    let reloadCount = 0;
    let updateCalls = 0;

    const installingWorker = {
      state: 'installing',
      addEventListener: (_type: string, fn: () => void) => {
        installingListeners.add(fn);
      },
    };
    const waitingWorker = {
      postMessage: (msg: unknown) => {
        postedToWaiting.push(msg);
      },
    };
    let currentWaiting: { postMessage: (msg: unknown) => void } | null = null;

    const reg: PwaServiceWorkerRegistrationLike = {
      scope: 'https://gv.example/',
      get waiting() {
        return currentWaiting;
      },
      installing: installingWorker,
      update: async () => {
        updateCalls += 1;
      },
      addEventListener: (type, fn) => {
        let set = regListeners.get(type);
        if (!set) {
          set = new Set();
          regListeners.set(type, set);
        }
        set.add(fn);
      },
    };

    const swContainer: PwaServiceWorkerContainerLike = {
      controller: { scriptURL: 'https://gv.example/sw.js' },
      register: async () => reg,
      addEventListener: (type, fn) => {
        let set = swListeners.get(type);
        if (!set) {
          set = new Set();
          swListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type, fn) => {
        swListeners.get(type)?.delete(fn);
      },
    };

    const ctrl = createPwaController({
      isDesktop: () => false,
      getBasePath: () => '',
      protocol: 'https:',
      serviceWorker: swContainer,
      readyState: 'complete',
      reload: () => {
        reloadCount += 1;
      },
      addWindowListener: () => {},
      removeWindowListener: () => {},
      getOpenPage: () => page('index-one.js'),
      loadStartPage: async () => page('index-one.js'),
    });

    ctrl.init();
    await flushMicrotasks();
    expect(ctrl.getState().swState).toBe('active');
    expect(ctrl.getState().updateAvailable).toBe(false);

    expect(await ctrl.checkForUpdate()).toBe(false);
    expect(updateCalls).toBe(1);

    // Simulate updatefound -> installing -> installed with active controller
    for (const fn of regListeners.get('updatefound') ?? []) fn();
    installingWorker.state = 'installed';
    currentWaiting = waitingWorker;
    for (const fn of installingListeners) fn();

    expect(ctrl.getState().swState).toBe('update-ready');
    expect(ctrl.getState().updateAvailable).toBe(true);

    ctrl.applyUpdate();
    expect(postedToWaiting).toEqual([{ type: 'SKIP_WAITING' }]);
    expect(reloadCount).toBe(0);

    // Controller change triggers a single reload (never looping)
    for (const fn of swListeners.get('controllerchange') ?? []) fn();
    for (const fn of swListeners.get('controllerchange') ?? []) fn();
    expect(reloadCount).toBe(1);
    ctrl.dispose();
  });
});
