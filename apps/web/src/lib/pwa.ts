import { useSyncExternalStore } from 'react';
import { appOnDisk, restartDesktopApp, type AppOnDisk } from './desktop-app.ts';
import { getAppBasePath, isTauriDesktop } from './desktop-bridge.ts';
import { keepPage, watchTyping } from './page-place.ts';

export type PwaSwState = 'idle' | 'registering' | 'active' | 'update-ready' | 'error' | 'unsupported';
export type PwaInstallOutcome = 'accepted' | 'dismissed' | 'unavailable';

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms?: readonly string[] | undefined;
  readonly userChoice: Promise<{ readonly outcome: 'accepted' | 'dismissed'; readonly platform: string }>;
  prompt(): Promise<void>;
}

export interface PwaState {
  readonly supported: boolean;
  readonly installed: boolean;
  readonly canInstall: boolean;
  readonly iosSafari: boolean;
  readonly online: boolean;
  readonly swState: PwaSwState;
  readonly swScope?: string | undefined;
  readonly swError?: string | undefined;
  readonly updateAvailable: boolean;
  /** Tells the new version apart from others. */
  readonly servedBuild?: string | undefined;
}

export interface PwaController {
  readonly getState: () => PwaState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly init: () => void;
  readonly dispose: () => void;
  readonly promptInstall: () => Promise<PwaInstallOutcome>;
  readonly checkForUpdate: () => Promise<boolean>;
  /** Loads the page again, or starts the desktop app again. That fails while something would be lost by it. `say` hears why it takes long. */
  readonly applyUpdate: (say?: (why: string) => void) => Promise<void>;
}

export interface PwaServiceWorkerRegistrationLike {
  readonly scope?: string | undefined;
  readonly waiting?: { postMessage: (msg: unknown) => void } | null | undefined;
  readonly installing?: {
    readonly state?: string | undefined;
    addEventListener: (type: string, listener: () => void) => void;
  } | null | undefined;
  readonly active?: unknown;
  update?: (() => Promise<unknown>) | undefined;
  addEventListener?: ((type: string, listener: () => void) => void) | undefined;
}

export interface PwaServiceWorkerContainerLike {
  readonly controller?: unknown;
  register: (scriptUrl: string, options?: { readonly scope?: string | undefined }) => Promise<PwaServiceWorkerRegistrationLike>;
  addEventListener?: ((type: string, listener: () => void) => void) | undefined;
  removeEventListener?: ((type: string, listener: () => void) => void) | undefined;
}

export interface PwaEnvironment {
  readonly isDesktop?: (() => boolean) | undefined;
  readonly getBasePath?: (() => string) | undefined;
  readonly protocol?: string | undefined;
  readonly userAgent?: string | undefined;
  readonly navigatorStandalone?: boolean | undefined;
  readonly isOnline?: (() => boolean) | undefined;
  readonly isStandaloneDisplayMode?: (() => boolean) | undefined;
  readonly serviceWorker?: PwaServiceWorkerContainerLike | null | undefined;
  readonly addWindowListener?: ((type: string, fn: EventListener) => void) | undefined;
  readonly removeWindowListener?: ((type: string, fn: EventListener) => void) | undefined;
  readonly readyState?: string | undefined;
  readonly reload?: (() => void) | undefined;
  /** The start page as it is served now. */
  readonly loadStartPage?: (() => Promise<string>) | undefined;
  /** The head of the page that is open. */
  readonly getOpenPage?: (() => string) | undefined;
  readonly getAppOnDisk?: (() => Promise<AppOnDisk | null>) | undefined;
}

/** The files a build of the app is made of, by their names in its page. They change with every build. */
function buildFiles(html: string): readonly string[] {
  return [...html.matchAll(/\s(?:src|href)="[^"]*\/assets\/([^"/?#]+)/g)].map((m) => m[1] ?? '');
}

async function loadStartPage(basePath: string): Promise<string> {
  const response = await fetch(`${basePath}/`, { cache: 'no-store', headers: { accept: 'text/html' } }).catch(() => undefined);
  if (!response?.ok) throw new Error('GoodVibes could not be reached to look for a new version.');
  return response.text();
}

/** The Service Worker keeps the start page for times without a connection, and gives it out when the network is slow. */
async function forgetStoredStartPage(): Promise<void> {
  if (typeof caches === 'undefined') return;
  const names = await caches.keys();
  await Promise.all(names.filter((name) => /^goodvibes-.*shell/.test(name)).map((name) => caches.delete(name)));
}

export function detectIosSafari(userAgent: string): boolean {
  if (!userAgent) return false;
  const isIos = /iPhone|iPad|iPod/i.test(userAgent);
  const isSafari = /Safari/i.test(userAgent) && !/CriOS|FxiOS|EdgiOS|OPiOS/i.test(userAgent);
  return isIos && isSafari;
}

function defaultStandaloneDisplayMode(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(display-mode: standalone)').matches;
  } catch {
    return false;
  }
}

function defaultNavigatorStandalone(): boolean {
  if (typeof navigator === 'undefined') return false;
  return Reflect.get(navigator, 'standalone') === true;
}

function isBeforeInstallPromptEvent(event: Event): event is BeforeInstallPromptEvent {
  return (
    typeof Reflect.get(event, 'prompt') === 'function' &&
    typeof Reflect.get(event, 'userChoice') === 'object' &&
    Reflect.get(event, 'userChoice') !== null
  );
}

export function createPwaController(env?: PwaEnvironment): PwaController {
  const isDesktop = env?.isDesktop ?? isTauriDesktop;
  const getBasePath = env?.getBasePath ?? getAppBasePath;
  const getProtocol = (): string =>
    env?.protocol ?? (typeof window !== 'undefined' ? window.location.protocol : '');
  const getUserAgent = (): string =>
    env?.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  const getOnline = (): boolean =>
    env?.isOnline ? env.isOnline() : (typeof navigator === 'undefined' ? true : navigator.onLine !== false);
  const getInstalled = (): boolean =>
    Boolean(
      (env?.isStandaloneDisplayMode ? env.isStandaloneDisplayMode() : defaultStandaloneDisplayMode()) ||
      (env?.navigatorStandalone !== undefined ? env.navigatorStandalone : defaultNavigatorStandalone()),
    );
  const getSwContainer = (): PwaServiceWorkerContainerLike | null => {
    if (env && 'serviceWorker' in env) return env.serviceWorker ?? null;
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      const sw = navigator.serviceWorker;
      return {
        get controller(): unknown {
          return sw.controller;
        },
        register: (scriptUrl, options) =>
          sw.register(scriptUrl, options?.scope !== undefined ? { scope: options.scope } : undefined),
        addEventListener: (type, listener) => sw.addEventListener(type, listener),
        removeEventListener: (type, listener) => sw.removeEventListener(type, listener),
      };
    }
    return null;
  };
  const addWinListener = (type: string, fn: EventListener): void => {
    if (env?.addWindowListener) env.addWindowListener(type, fn);
    else if (typeof window !== 'undefined') window.addEventListener(type, fn);
  };
  const removeWinListener = (type: string, fn: EventListener): void => {
    if (env?.removeWindowListener) env.removeWindowListener(type, fn);
    else if (typeof window !== 'undefined') window.removeEventListener(type, fn);
  };
  let isLossKnown = false;
  const doReload = async (): Promise<void> => {
    const isKept = keepPage();
    // The page says what can't be kept. Whoever presses again after that loads it all the same.
    if (isKept !== true && !(await isKept) && !isLossKnown) {
      isLossKnown = true;
      reloadedForUpdate = false;
      return;
    }
    if (env?.reload) env.reload();
    else if (typeof window !== 'undefined') window.location.reload();
  };

  const computeSupported = (): boolean =>
    !isDesktop() && Boolean(getSwContainer()) && getProtocol().startsWith('http');

  const initialSupported = computeSupported();
  const initialInstalled = getInstalled();

  let state: PwaState = {
    supported: initialSupported,
    installed: initialInstalled,
    canInstall: false,
    iosSafari: !initialInstalled && detectIosSafari(getUserAgent()),
    online: getOnline(),
    swState: initialSupported ? 'idle' : 'unsupported',
    updateAvailable: false,
  };

  const listeners = new Set<() => void>();
  let initialized = false;
  let deferredPrompt: BeforeInstallPromptEvent | null = null;
  let registration: PwaServiceWorkerRegistrationLike | null = null;
  let hadInitialController = false;
  let reloadOnControllerChange = false;
  let reloadedForUpdate = false;

  const emit = (): void => {
    for (const listener of listeners) listener();
  };

  const setState = (patch: Partial<PwaState>): void => {
    const next: PwaState = {
      supported: patch.supported ?? state.supported,
      installed: patch.installed ?? state.installed,
      canInstall: patch.canInstall ?? state.canInstall,
      iosSafari: patch.iosSafari ?? state.iosSafari,
      online: patch.online ?? state.online,
      swState: patch.swState ?? state.swState,
      ...(('swScope' in patch ? patch.swScope : state.swScope) !== undefined
        ? { swScope: 'swScope' in patch ? patch.swScope : state.swScope }
        : {}),
      ...(('swError' in patch ? patch.swError : state.swError) !== undefined
        ? { swError: 'swError' in patch ? patch.swError : state.swError }
        : {}),
      updateAvailable: patch.updateAvailable ?? state.updateAvailable,
      servedBuild: patch.servedBuild ?? state.servedBuild,
    };
    if (
      next.supported === state.supported &&
      next.installed === state.installed &&
      next.canInstall === state.canInstall &&
      next.iosSafari === state.iosSafari &&
      next.online === state.online &&
      next.swState === state.swState &&
      next.swScope === state.swScope &&
      next.swError === state.swError &&
      next.updateAvailable === state.updateAvailable &&
      next.servedBuild === state.servedBuild
    ) {
      return;
    }
    state = next;
    emit();
  };

  const onBeforeInstallPrompt: EventListener = (event) => {
    if (isDesktop() || !isBeforeInstallPromptEvent(event)) return;
    event.preventDefault();
    deferredPrompt = event;
    setState({ canInstall: !state.installed });
  };

  const onAppInstalled: EventListener = () => {
    deferredPrompt = null;
    setState({ installed: true, canInstall: false, iosSafari: false });
  };

  const onOnline: EventListener = () => setState({ online: true });
  const onOffline: EventListener = () => setState({ online: false });

  const onControllerChange = (): void => {
    if (reloadOnControllerChange) {
      if (!reloadedForUpdate) {
        reloadedForUpdate = true;
        void doReload();
      }
      return;
    }
    if (hadInitialController) {
      setState({ swState: 'update-ready', updateAvailable: true });
    } else {
      hadInitialController = true;
      if (state.swState !== 'update-ready') {
        setState({ swState: 'active' });
      }
    }
  };

  const bindRegistration = (reg: PwaServiceWorkerRegistrationLike): void => {
    registration = reg;
    const scope = typeof reg.scope === 'string' && reg.scope ? reg.scope : undefined;
    if (reg.waiting) {
      setState({ swState: 'update-ready', swScope: scope, swError: undefined, updateAvailable: true });
    } else {
      setState({ swState: 'active', swScope: scope, swError: undefined });
    }
    reg.addEventListener?.('updatefound', () => {
      const installing = reg.installing;
      if (!installing) return;
      installing.addEventListener('statechange', () => {
        const swc = getSwContainer();
        if (installing.state === 'installed' && (swc?.controller || hadInitialController)) {
          setState({ swState: 'update-ready', updateAvailable: true });
        }
      });
    });
  };

  const registerServiceWorker = (): void => {
    const swc = getSwContainer();
    if (!swc || !computeSupported()) {
      setState({ supported: false, swState: 'unsupported' });
      return;
    }
    hadInitialController = Boolean(swc.controller);
    const basePath = getBasePath();
    setState({ swState: 'registering', swError: undefined });
    void swc
      .register(`${basePath}/sw.js`, { scope: `${basePath}/` })
      .then((reg) => {
        bindRegistration(reg);
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        setState({ swState: 'error', swError: message });
      });
  };

  const onLoad: EventListener = () => {
    registerServiceWorker();
  };

  /** The desktop app brings its own copy of the page, so a new version comes with the next start of the app. */
  const checkForApp = async (): Promise<boolean> => {
    const app = await (env?.getAppOnDisk ?? appOnDisk)().catch(() => null);
    setState({ updateAvailable: app?.isAnother === true });
    return state.updateAvailable;
  };
  const onFocus: EventListener = () => { void checkForApp(); };

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    init: () => {
      if (initialized) return;
      initialized = true;
      addWinListener('beforeinstallprompt', onBeforeInstallPrompt);
      addWinListener('appinstalled', onAppInstalled);
      addWinListener('online', onOnline);
      addWinListener('offline', onOffline);
      if (isDesktop()) addWinListener('focus', onFocus);

      const swc = getSwContainer();
      if (swc && computeSupported()) {
        swc.addEventListener?.('controllerchange', onControllerChange);
        const ready = env?.readyState ?? (typeof document !== 'undefined' ? document.readyState : 'complete');
        if (ready === 'complete') {
          registerServiceWorker();
        } else {
          addWinListener('load', onLoad);
        }
      }
    },
    dispose: () => {
      if (!initialized) return;
      initialized = false;
      removeWinListener('beforeinstallprompt', onBeforeInstallPrompt);
      removeWinListener('appinstalled', onAppInstalled);
      removeWinListener('online', onOnline);
      removeWinListener('offline', onOffline);
      removeWinListener('load', onLoad);
      removeWinListener('focus', onFocus);
      getSwContainer()?.removeEventListener?.('controllerchange', onControllerChange);
      deferredPrompt = null;
      registration = null;
    },
    promptInstall: async () => {
      const promptEvt = deferredPrompt;
      if (!promptEvt) return 'unavailable';
      deferredPrompt = null;
      setState({ canInstall: false });
      await promptEvt.prompt();
      const choice = await promptEvt.userChoice;
      if (choice.outcome === 'accepted') {
        setState({ installed: true, canInstall: false, iosSafari: false });
        return 'accepted';
      }
      return 'dismissed';
    },
    checkForUpdate: async () => {
      if (isDesktop()) return checkForApp();
      const [served] = await Promise.all([
        env?.loadStartPage ? env.loadStartPage() : loadStartPage(getBasePath()),
        // Without it the comparison below still holds.
        registration?.update?.().catch(() => undefined),
      ]);
      const open = new Set(buildFiles(env?.getOpenPage ? env.getOpenPage() : document.head.outerHTML));
      const files = buildFiles(served);
      if (open.size > 0 && files.length === 0) throw new Error('GoodVibes could not be reached to look for a new version.');
      const servedBuild = files.join(' ');
      if (registration?.waiting) setState({ swState: 'update-ready', updateAvailable: true, servedBuild });
      else if (files.some((file) => !open.has(file))) setState({ updateAvailable: true, servedBuild });
      return state.updateAvailable;
    },
    applyUpdate: async (say) => {
      if (isDesktop()) return restartDesktopApp(say);
      if (registration?.waiting) {
        reloadOnControllerChange = true;
        registration.waiting.postMessage({ type: 'SKIP_WAITING' });
        return;
      }
      if (!reloadedForUpdate) {
        reloadedForUpdate = true;
        void forgetStoredStartPage().catch(() => undefined).then(doReload);
      }
    },
  };
}

let defaultController: PwaController | null = null;

function getDefaultPwaController(): PwaController {
  if (!defaultController) {
    defaultController = createPwaController();
  }
  return defaultController;
}

export function initPwaLifecycle(): void {
  watchTyping();
  getDefaultPwaController().init();
}

export function getPwaState(): PwaState {
  return getDefaultPwaController().getState();
}

export function subscribePwaState(listener: () => void): () => void {
  return getDefaultPwaController().subscribe(listener);
}

export function promptPwaInstall(): Promise<PwaInstallOutcome> {
  return getDefaultPwaController().promptInstall();
}

export function checkForPwaUpdate(): Promise<boolean> {
  return getDefaultPwaController().checkForUpdate();
}

export function applyPwaUpdate(say?: (why: string) => void): Promise<void> {
  return getDefaultPwaController().applyUpdate(say);
}

export function usePwaState(): PwaState {
  return useSyncExternalStore(subscribePwaState, getPwaState, getPwaState);
}
