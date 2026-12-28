import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  createPwaController,
  detectIosSafari,
  type BeforeInstallPromptEvent,
  type PwaServiceWorkerContainerLike,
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

  test('a page is out of date when another build is served, not when there is another Service Worker', async () => {
    const onUpdateFound = new Set<() => void>();
    const anotherWorkerComes = async (): Promise<void> => {
      for (const listener of onUpdateFound) listener();
      await flushMicrotasks();
    };
    let served = 'index-one.js';
    let reloadCount = 0;
    const ctrl = createPwaController({
      isDesktop: () => false,
      getBasePath: () => '/gv',
      protocol: 'https:',
      serviceWorker: {
        controller: { scriptURL: 'https://gv.example/gv/sw.js' },
        register: async () => ({
          scope: 'https://gv.example/gv/',
          update: async () => {},
          addEventListener: (_type: string, listener: () => void) => { onUpdateFound.add(listener); },
        }),
      },
      readyState: 'complete',
      reload: () => { reloadCount += 1; },
      addWindowListener: () => {},
      removeWindowListener: () => {},
      getOpenPage: () => page('index-one.js'),
      loadStartPage: async () => page(served),
    });
    ctrl.init();
    await flushMicrotasks();

    await anotherWorkerComes();
    expect(ctrl.getState().updateAvailable).toBe(false);

    served = 'index-two.js';
    await anotherWorkerComes();
    expect(ctrl.getState().updateAvailable).toBe(true);

    // The version before has come back
    served = 'index-one.js';
    expect(await ctrl.checkForUpdate()).toBe(false);
    expect(ctrl.getState().updateAvailable).toBe(false);

    served = 'index-two.js';
    expect(await ctrl.checkForUpdate()).toBe(true);
    await ctrl.applyUpdate();
    expect(reloadCount).toBe(1);
    ctrl.dispose();
  });
});
