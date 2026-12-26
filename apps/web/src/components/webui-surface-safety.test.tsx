import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInitialClientState, type ClientRuntimeState, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { ApprovalRecord, SessionRecord } from '@goodvibes/contracts';
import { executeAppSlashCommand } from '../app/commands-and-palette.ts';
import {
  APPROVAL_HOTKEY_GRACE_MS,
  evaluateApprovalHotkey,
  isApprovalCardVisibleInViewport,
  nextApprovalVisibilityState,
} from '../lib/approval-hotkey-guard.ts';
import {
  bootstrapLocalLoopbackSessionDetailed,
  clearLocalReauthReloadGuard,
  extractLocalBootstrapNonceFromHtml,
  resolveDaemonConnection,
  triggerGuardedLocalReauthReload,
} from '../lib/desktop-bridge.ts';
import { ArtifactsPanel } from './ArtifactsPanel.tsx';
import { ChatView } from './ChatView.tsx';
import { ModelPicker } from './ModelPicker.tsx';
import { ConfirmDialog, ConnectionGate, StepUpVerificationModal } from './Overlays.tsx';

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
const origDocument = (globalThis as { document?: unknown }).document;
const origFetch = globalThis.fetch;

function installFakeBrowser(href: string, initialMetaNonce?: string): {
  readonly sessionStorage: MemoryStorage;
  readonly localStorage: MemoryStorage;
  reloadCount: number;
  getMetaNonce: () => string | null;
} {
  const url = new URL(href);
  const sessionStorage = new MemoryStorage();
  const localStorage = new MemoryStorage();
  let metaNonce: string | null = initialMetaNonce ?? null;
  let reloadCount = 0;

  const state = {
    sessionStorage,
    localStorage,
    get reloadCount() {
      return reloadCount;
    },
    set reloadCount(v: number) {
      reloadCount = v;
    },
    getMetaNonce: () => metaNonce,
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
      reload() {
        reloadCount += 1;
      },
    },
    history: {
      replaceState() {},
    },
    localStorage,
    sessionStorage,
    addEventListener() {},
    removeEventListener() {},
  };

  (globalThis as { document?: unknown }).document = {
    visibilityState: 'visible',
    head: {
      appendChild(el: { readonly content?: string }) {
        if (typeof el.content === 'string') metaNonce = el.content;
      },
    },
    createElement() {
      const node: { name?: string; content?: string; setAttribute(k: string, v: string): void } = {
        setAttribute(k: string, v: string) {
          if (k === 'name') this.name = v;
          if (k === 'content') this.content = v;
        },
      };
      return node;
    },
    querySelector(sel: string) {
      if (sel === 'meta[name="gv-local-bootstrap"]' && metaNonce !== null) {
        return {
          getAttribute(attr: string) {
            return attr === 'content' ? metaNonce : null;
          },
          setAttribute(attr: string, val: string) {
            if (attr === 'content') metaNonce = val;
          },
        };
      }
      return null;
    },
  };

  return state;
}

afterEach(() => {
  if (origWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = origWindow;
  }
  if (origDocument === undefined) {
    delete (globalThis as { document?: unknown }).document;
  } else {
    (globalThis as { document?: unknown }).document = origDocument;
  }
  globalThis.fetch = origFetch;
});

function readWebFile(relPath: string): string {
  return readFileSync(resolve(import.meta.dir, '..', relPath), 'utf8');
}

function mkSession(id: string, title: string): SessionRecord {
  return {
    id,
    projectId: 'proj_1',
    title,
    driverId: 'native',
    status: 'idle',
    activeTurnId: null,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function mkApproval(id: string, sessionId: string, summary: string): ApprovalRecord {
  return {
    id,
    callId: `call_${id}`,
    sessionId,
    turnId: 'turn_1',
    toolName: 'exec',
    riskClass: 'exec',
    status: 'pending',
    summary,
    createdAt: 1000,
  };
}

describe('Approval hotkey visibility, grace window, and docking guards', () => {
  test('evaluateApprovalHotkey enforces arrival grace, visibility, modifier, and overlay/focus guards', () => {
    const base = {
      key: 'y',
      inFlight: false,
      hasBlockingOverlay: false,
      focusOrTargetBlocked: false,
      documentVisible: true,
      cardVisible: true,
      shownAt: 1000,
      now: 1000 + APPROVAL_HOTKEY_GRACE_MS,
    };

    // Allowed strictly once grace elapsed, card visible, no modifiers, no blocking UI
    expect(evaluateApprovalHotkey(base)).toEqual({ action: 'approve', scope: 'once' });
    expect(evaluateApprovalHotkey({ ...base, key: 'a' })).toEqual({ action: 'approve', scope: 'session' });
    expect(evaluateApprovalHotkey({ ...base, key: 'w' })).toEqual({ action: 'approve', scope: 'workspace' });
    expect(evaluateApprovalHotkey({ ...base, key: 'n' })).toEqual({ action: 'deny', scope: 'once' });

    // Blocked during arrival grace window or when never shown
    expect(evaluateApprovalHotkey({ ...base, now: 1000 + APPROVAL_HOTKEY_GRACE_MS - 1 })).toBeNull();
    expect(evaluateApprovalHotkey({ ...base, shownAt: 0 })).toBeNull();

    // Blocked when card is off-screen or document hidden
    expect(evaluateApprovalHotkey({ ...base, cardVisible: false })).toBeNull();
    expect(evaluateApprovalHotkey({ ...base, documentVisible: false })).toBeNull();

    // Blocked when Shift/Ctrl/Meta/Alt held, repeat/IME composing, or in-flight
    expect(evaluateApprovalHotkey({ ...base, shiftKey: true, key: 'Y' })).toBeNull();
    expect(evaluateApprovalHotkey({ ...base, shiftKey: true })).toBeNull();
    expect(evaluateApprovalHotkey({ ...base, ctrlKey: true })).toBeNull();
    expect(evaluateApprovalHotkey({ ...base, repeat: true })).toBeNull();
    expect(evaluateApprovalHotkey({ ...base, isComposing: true })).toBeNull();
    expect(evaluateApprovalHotkey({ ...base, inFlight: true })).toBeNull();

    // Blocked when modal/menu/inspector is open or focused
    expect(evaluateApprovalHotkey({ ...base, hasBlockingOverlay: true })).toBeNull();
    expect(evaluateApprovalHotkey({ ...base, focusOrTargetBlocked: true })).toBeNull();
  });

  test('isApprovalCardVisibleInViewport rejects off-screen and tray-clipped approval cards', () => {
    const makeFakeCard = (
      rect: { top: number; bottom: number; left: number; right: number; width: number; height: number },
      trayRect?: { top: number; bottom: number },
    ): HTMLElement =>
      ({
        getBoundingClientRect: () => rect,
        closest: () =>
          trayRect
            ? {
                getBoundingClientRect: () => ({
                  top: trayRect.top,
                  bottom: trayRect.bottom,
                  left: 0,
                  right: 1000,
                  width: 1000,
                  height: trayRect.bottom - trayRect.top,
                }),
              }
            : null,
      }) as unknown as HTMLElement;

    const vp = { width: 1280, height: 800 };
    // Scrolled off top of viewport
    expect(
      isApprovalCardVisibleInViewport(
        makeFakeCard({ top: -180, bottom: -40, left: 100, right: 600, width: 500, height: 140 }),
        vp,
      ),
    ).toBe(false);
    // Clipped out of approval tray scroll area
    expect(
      isApprovalCardVisibleInViewport(
        makeFakeCard(
          { top: 700, bottom: 820, left: 100, right: 600, width: 500, height: 120 },
          { top: 450, bottom: 710 },
        ),
        vp,
      ),
    ).toBe(false);
    // Clearly visible inside tray & viewport
    expect(
      isApprovalCardVisibleInViewport(
        makeFakeCard(
          { top: 520, bottom: 640, left: 100, right: 600, width: 500, height: 120 },
          { top: 480, bottom: 700 },
        ),
        vp,
      ),
    ).toBe(true);
  });

  test('ChatView docks pending approvals inside .gv-approval-tray outside .gv-chat-scroll and directly above composer', () => {
    installFakeBrowser('http://127.0.0.1:4878/');
    const state: ClientRuntimeState = {
      ...createInitialClientState(),
      connection: 'connected',
      sessions: [mkSession('sess_1', 'Active Chat')],
      approvals: [mkApproval('apr_1', 'sess_1', 'Run rm -rf build/')],
    };
    const html = renderToStaticMarkup(
      <ChatView
        client={null}
        state={state}
        activeSession={state.sessions[0]}
        activeCwd="/tmp/repo"
        reasoningEffort="medium"
        onChangeReasoningEffort={() => {}}
        onSlashCommand={async () => false}
        onNotify={() => {}}
        onSelectSession={() => {}}
        onEnsureSession={async () => 'sess_1'}
        onOpenSettings={() => {}}
        onOpenInspectorTab={() => {}}
      />,
    );

    const scrollIdx = html.indexOf('class="gv-chat-scroll"');
    const scrollCloseIdx = html.indexOf('</section>', scrollIdx);
    const trayIdx = html.indexOf('class="gv-approval-tray"');
    const composerIdx = html.indexOf('class="gv-composer-wrap"');
    expect(scrollIdx).toBeGreaterThan(-1);
    expect(trayIdx).toBeGreaterThan(scrollCloseIdx);
    expect(trayIdx).toBeLessThan(composerIdx);
    expect(html).toContain('Approve Once (y)');
  });
});

describe('Local loopback auto-reauth, nonce refresh, and bearer token isolation', () => {
  test('extractLocalBootstrapNonceFromHtml parses meta tags with either attribute ordering', () => {
    expect(
      extractLocalBootstrapNonceFromHtml(
        '<html><head><meta name="gv-local-bootstrap" content="nonce_abc_123"></head></html>',
      ),
    ).toBe('nonce_abc_123');
    expect(
      extractLocalBootstrapNonceFromHtml(
        "<html><head><meta content='nonce_xyz_789' name='gv-local-bootstrap' /></head></html>",
      ),
    ).toBe('nonce_xyz_789');
    expect(extractLocalBootstrapNonceFromHtml('<html><head><title>No nonce</title></head></html>')).toBeNull();
  });

  test('bootstrapLocalLoopbackSessionDetailed recovers from stale DOM nonce via live GET / no-store', async () => {
    const fake = installFakeBrowser('http://127.0.0.1:4878/', 'stale-boot-nonce');
    const calls: Array<{ url: string; method: string; nonce?: string | null; cache?: string | undefined }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      calls.push({ url, method, nonce: headers.get('x-goodvibes-local-bootstrap'), cache: init?.cache });

      if (url === '/api/local-session' && method === 'POST') {
        if (headers.get('x-goodvibes-local-bootstrap') === 'stale-boot-nonce') {
          return new Response(JSON.stringify({ ok: false, code: 'FORBIDDEN' }), { status: 403 });
        }
        if (headers.get('x-goodvibes-local-bootstrap') === 'fresh-boot-nonce') {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
      }
      if (url === '/' && method === 'GET') {
        return new Response(
          '<!doctype html><head><meta name="gv-local-bootstrap" content="fresh-boot-nonce"></head><body>ok</body>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const res = await bootstrapLocalLoopbackSessionDetailed();
    expect(res).toEqual({ ok: true, status: 'ok' });
    expect(fake.getMetaNonce()).toBe('fresh-boot-nonce');
    expect(calls[0]?.nonce).toBe('stale-boot-nonce');
    expect(calls[1]).toEqual({ url: '/', method: 'GET', nonce: null, cache: 'no-store' });
    expect(calls[2]?.nonce).toBe('fresh-boot-nonce');
  });

  test('bootstrapLocalLoopbackSessionDetailed distinguishes stale-nonce from unreachable when GET / omits nonce', async () => {
    installFakeBrowser('http://127.0.0.1:4878/', 'old-nonce');
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === '/api/local-session' && init?.method === 'POST') {
        return new Response('forbidden', { status: 403 });
      }
      if (url === '/') {
        // Strict Sec-Fetch-Mode: navigate daemon returns 200 HTML without meta nonce on fetch()
        return new Response('<!doctype html><html><body>GoodVibes</body></html>', { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const stale = await bootstrapLocalLoopbackSessionDetailed({ preferFreshNonce: true });
    expect(stale).toEqual({ ok: false, status: 'stale-nonce' });

    // Network failure reports unreachable cleanly
    globalThis.fetch = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const down = await bootstrapLocalLoopbackSessionDetailed({ preferFreshNonce: true });
    expect(down).toEqual({ ok: false, status: 'unreachable' });
  });

  test('triggerGuardedLocalReauthReload enforces cooldown against reload loops while allowing forced user retry', () => {
    const fake = installFakeBrowser('http://127.0.0.1:4878/');
    expect(triggerGuardedLocalReauthReload()).toBe(true);
    expect(fake.reloadCount).toBe(1);
    // Second automatic attempt within cooldown is suppressed
    expect(triggerGuardedLocalReauthReload()).toBe(false);
    expect(fake.reloadCount).toBe(1);
    // Explicit user click with force: true still reloads
    expect(triggerGuardedLocalReauthReload({ force: true })).toBe(true);
    expect(fake.reloadCount).toBe(2);
    // Clearing guard on connect re-enables future guarded auto-reload
    clearLocalReauthReloadGuard();
    expect(triggerGuardedLocalReauthReload()).toBe(true);
    expect(fake.reloadCount).toBe(3);
  });

  test('resolveDaemonConnection never reads or returns persisted gv_ws_token and scrubs legacy sessionStorage tokens', async () => {
    const fake = installFakeBrowser('https://my-box.tailnet.ts.net/');
    fake.sessionStorage.setItem('gv_ws_url', 'wss://my-box.tailnet.ts.net/ws');
    fake.sessionStorage.setItem('gv_ws_token', 'legacy-persisted-bearer-token');

    const resolved = await resolveDaemonConnection();
    expect(resolved.wsUrl).toBe('wss://my-box.tailnet.ts.net/ws');
    expect(resolved.token).toBeUndefined();
    expect(fake.sessionStorage.getItem('gv_ws_token')).toBeNull();
  });

  test('App.tsx never writes gv_ws_token to sessionStorage and suppresses loopback 401 auto-reauth for explicit manual tokens', () => {
    const appSrc = readWebFile('App.tsx');
    const clientPoolSrc = readWebFile('app/useClientPool.ts');
    const signedOutSrc = readWebFile('app/SignedOutGate.tsx');
    const combinedAppSrc = `${appSrc}\n${clientPoolSrc}\n${signedOutSrc}`;
    expect(combinedAppSrc).not.toContain("safeSetSessionStorage('gv_ws_token'");
    expect(combinedAppSrc).not.toContain('sessionStorage.setItem(\'gv_ws_token\'');
    expect(clientPoolSrc).toContain('manualExplicitTokenRef');
    expect(clientPoolSrc).toContain('bootstrapLocalLoopbackSessionDetailed({ preferFreshNonce: true })');
  });
});

describe('Modal z-index hierarchy, session fork protection, destructive confirmations, and lock hygiene', () => {
  test('ConfirmDialog and StepUpVerificationModal emit tiered layer classes and aria-modal="true"', () => {
    const confirmHtml = renderToStaticMarkup(
      <ConfirmDialog
        open
        title="Delete Item"
        message="Are you sure?"
        danger
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(confirmHtml).toContain('gv-modal-backdrop gv-modal-layer-confirm');
    expect(confirmHtml).toContain('aria-modal="true"');

    const stepUpHtml = renderToStaticMarkup(
      <StepUpVerificationModal
        open
        prompt={{ method: 'POST', path: '/api/rpc' }}
        client={null}
        onCancel={() => {}}
        onVerified={() => {}}
      />,
    );
    expect(stepUpHtml).toContain('gv-modal-backdrop gv-modal-layer-stepup');
    expect(stepUpHtml).toContain('aria-modal="true"');

    const overlaysCss = readWebFile('styles/overlays.css');
    const shellCss = readWebFile('styles/shell.css');
    const mobileCss = readWebFile('styles/mobile.css');
    expect(overlaysCss).toContain('.gv-modal-backdrop.gv-modal-layer-confirm');
    expect(overlaysCss).toContain('z-index: 1050;');
    expect(overlaysCss).toContain('.gv-modal-backdrop.gv-modal-layer-stepup');
    expect(overlaysCss).toContain('z-index: 1100;');
    expect(overlaysCss).toContain('z-index: 1200;');
    expect(shellCss).toContain('z-index: 50;');
    expect(mobileCss).not.toContain('.gv-settings-nav-footer { display: none; }');
  });

  test('/fork slash command marks forked session as freshlyCreated to prevent snap-back race', async () => {
    const selected: Array<{ id: string; freshlyCreated?: boolean | undefined }> = [];
    const client: Pick<GoodVibesClient, 'call'> = {
      async call<T>(method: string): Promise<T> {
        if (method === 'session.fork') {
          return mkSession('sess_forked_1', 'Forked Chat') as unknown as T;
        }
        throw new Error(`Unexpected RPC ${method}`);
      },
    };
    const handled = await executeAppSlashCommand('/fork', {
      client,
      activeSessionId: 'sess_orig',
      ensureSession: async () => 'sess_orig',
      setActiveSessionId: (id, opts) => {
        selected.push({ id, freshlyCreated: opts?.freshlyCreated });
      },
      handleNewChat: async () => {},
      navigate: () => {},
      openInspector: () => {},
      openSettingsTab: () => {},
      requestAutonomyChange: () => {},
      requestPermissionModeChange: () => {},
      notify: () => {},
    });
    expect(handled).toBe(true);
    expect(selected).toEqual([{ id: 'sess_forked_1', freshlyCreated: true }]);
  });

  test('InfraView resets sshRunning and ttsBusy unconditionally on tab switch / reconnect and guards finally locks', () => {
    const infraSrc = readWebFile('components/InfraView.tsx');
    expect(infraSrc).toContain('sshRunningRef.current = false;\n    setSshRunning(false);\n    setTtsBusy(false);');
    expect(infraSrc).toContain('if (reqGen === sshExecGenRef.current && isCurrentHost(reqClient, reqHostGen))');
    expect(infraSrc).not.toContain('creatingPeerLinkRef.current = false;\n                      if (isCurrentHost');
  });

  test('InspectorPanels snapshots cwd for Git confirmations, gates destructive actions, guards mutations, and keeps steer text on error', () => {
    const src = readWebFile('components/InspectorPanels.tsx');
    expect(src).toContain('setConfirmKillPty');
    expect(src).toContain('setConfirmStopFleetNode');
    expect(src).toContain('setConfirmPluginAction');
    expect(src).toContain('pending.cwd !== activeCwdRef.current');
    expect(src).toContain('Shell ${prev.length + 1}');
    expect(src).toContain('spawningDelegateRef');
    expect(src).toContain('savingCheckpointRef');
    expect(src).toContain('creatingWorktreeRef');
    expect(src).toContain('creatingPrRef');
    // Fleet steer input clears inside .then, not optimistically before turn.steer
    expect(src).toMatch(/turn\.steer[\s\S]{0,220}setFleetSteerById/);
  });

  test('Destructive confirmations, cross-host finally guards, and tab-switch secret clearing hold across sibling views', () => {
    const chatSrc = readWebFile('components/ChatView.tsx');
    const phoneSrc = readWebFile('components/PhoneNodeView.tsx');
    const settingsSrc = readWebFile('components/SettingsModal.tsx');
    const autoSrc = readWebFile('components/AutomationView.tsx');
    const placesSrc = readWebFile('components/PlacesView.tsx');
    const personalSrc = readWebFile('components/PersonalView.tsx');
    const workSrc = readWebFile('components/WorkView.tsx');

    // M4 & L1 confirmations
    expect(chatSrc).toContain('title="Rewind Conversation?"');
    expect(phoneSrc).toContain('title="Unbind Phone Node?"');
    expect(settingsSrc).toContain("title: 'Revoke Permission Rule?'");

    // M5 cross-host finally lock guards & double-submit guards
    expect(autoSrc).toContain('if (lockKey && isCurrentHost(reqClient, reqHostGen) && busyActionRef.current === lockKey)');
    expect(placesSrc).not.toContain('mintingPairingRef.current = false;\n                      if (isCurrentHost');
    expect(placesSrc).not.toContain('pushBusyRef.current = false;\n                        if (isCurrentHost');
    expect(placesSrc).not.toContain('mintingRelayRef.current = false;\n                      if (isCurrentHost');
    expect(phoneSrc).not.toContain('generatingQrRef.current = false;\n      if (isCurrentHost');
    expect(workSrc).toContain('creatingContractRef');
    expect(workSrc).toContain('runningContractRef');
    expect(workSrc).toContain('addingTaskRef');

    // L2 tab-switch secret clearing
    expect(placesSrc).toContain("if (tab !== 'secrets') {\n      setSecVal('');");
    // The typed access token goes with the page that holds it.
    expect(personalSrc).toContain("{tab === 'home' && (\n            <HomePage");
    expect(settingsSrc).toContain("if (section !== 'providers')");
    expect(readWebFile('components/DecisionModel.tsx')).toContain('if (!isShown) setTyped(withoutKeys);');
  });

  test('Approval hotkey grace window resets when obscured by background tab, blur, or blocking modal', () => {
    // Approval arrives in a background tab -> shownAt remains 0
    const hidden = nextApprovalVisibilityState(
      { visible: false, shownAt: 0 },
      { viewportVisible: true, documentVisible: false, windowFocused: true, hasBlockingOverlay: false },
      1_000,
    );
    expect(hidden).toEqual({ visible: false, shownAt: 0 });

    // Approval arrives behind a blocking modal in a foreground tab -> shownAt remains 0
    const behindModal = nextApprovalVisibilityState(
      hidden,
      { viewportVisible: true, documentVisible: true, windowFocused: true, hasBlockingOverlay: true },
      2_000,
    );
    expect(behindModal).toEqual({ visible: false, shownAt: 0 });

    // User closes modal at t=5000 -> grace window starts fresh at 5000
    const uncovered = nextApprovalVisibilityState(
      behindModal,
      { viewportVisible: true, documentVisible: true, windowFocused: true, hasBlockingOverlay: false },
      5_000,
    );
    expect(uncovered).toEqual({ visible: true, shownAt: 5_000 });

    // Pressing 'y' 100ms after closing modal is blocked by the 600ms grace window
    expect(
      evaluateApprovalHotkey({
        key: 'y',
        inFlight: false,
        hasBlockingOverlay: false,
        focusOrTargetBlocked: false,
        documentVisible: true,
        cardVisible: uncovered.visible,
        shownAt: uncovered.shownAt,
        now: 5_100,
        graceMs: APPROVAL_HOTKEY_GRACE_MS,
      }),
    ).toBeNull();

    // Switching tabs resets shownAt to 0; returning restarts the 600ms grace window
    const blurred = nextApprovalVisibilityState(
      uncovered,
      { viewportVisible: true, documentVisible: true, windowFocused: false, hasBlockingOverlay: false },
      5_900,
    );
    expect(blurred).toEqual({ visible: false, shownAt: 0 });

    const refocused = nextApprovalVisibilityState(
      blurred,
      { viewportVisible: true, documentVisible: true, windowFocused: true, hasBlockingOverlay: false },
      7_000,
    );
    expect(refocused).toEqual({ visible: true, shownAt: 7_000 });

    const chatSrc = readWebFile('components/ChatView.tsx');
    expect(chatSrc).toContain('nextApprovalVisibilityState');
    expect(chatSrc).toContain("document.addEventListener('visibilitychange'");
    expect(chatSrc).toContain('new MutationObserver');
  });

  test('ConnectionGate stays open for #pair= handoff even when connected, with explicit dismiss, and App.tsx isolates manualExplicitTokenRef per host and gates push auto-deny', () => {
    const html = renderToStaticMarkup(
      <ConnectionGate
        connection="connected"
        initialPairCode="ABCD-1234"
        initialDaemonUrl="https://peer.tailnet.ts.net"
        crossOriginWarning
        onDismissPair={() => {}}
        onReconnect={() => {}}
      />,
    );
    expect(html).toContain('ABCD-1234');
    expect(html).toContain('Dismiss &amp; Keep Current Daemon');
    expect(html).toContain('Pairing handoff ready');

    // Same-origin #pair= while connected also renders dismiss action
    const sameOriginHtml = renderToStaticMarkup(
      <ConnectionGate
        connection="connected"
        initialPairCode="LOCAL-9999"
        onDismissPair={() => {}}
        onReconnect={() => {}}
      />,
    );
    expect(sameOriginHtml).toContain('LOCAL-9999');
    expect(sameOriginHtml).toContain('Dismiss &amp; Keep Current Daemon');

    // Without pending pair or notice, connected ConnectionGate stays hidden
    const connectedQuiet = renderToStaticMarkup(
      <ConnectionGate connection="connected" onReconnect={() => {}} />,
    );
    expect(connectedQuiet).toBe('');

    const deepLinksSrc = readWebFile('app/useDeepLinks.ts');
    const clientPoolSrc = readWebFile('app/useClientPool.ts');
    // M2: useDeepLinks requires explicit action === 'deny' before skipping ConfirmDialog on SW push
    expect(deepLinksSrc).toContain("opts?.originatingPush === true && opts?.originatingPushAction === 'deny'");
    // M5: handleSignOut clears pendingPair and blockedExternalNotice
    expect(clientPoolSrc).toContain('setPendingPair(null);\n        setBlockedExternalNotice(undefined);');
    // M6: manualExplicitTokenRef is keyed per environmentId Set, never a single global boolean
    expect(clientPoolSrc).toContain('const manualExplicitTokenRef = useRef<Set<string>>(new Set())');
    expect(clientPoolSrc).toContain("manualExplicitTokenRef.current.has('default')");
    expect(clientPoolSrc).toContain('setManualExplicitTokenForEnv(targetEnvId, Boolean(cleanToken))');
  });

  test('ArtifactsPanel and ModelPicker use responsive mobile-safe layout classes without hardcoded mobile clipping', () => {
    const artifactsHtml = renderToStaticMarkup(
      <ArtifactsPanel
        open
        messages={[
          {
            id: 'm1',
            sessionId: 's1',
            role: 'assistant',
            content: '```ts demo.ts\nexport const answer = 42;\n```',
            createdAt: 1,
            updatedAt: 1,
            deliveryState: 'sent',
          },
        ]}
        onClose={() => {}}
        onNotify={() => {}}
      />,
    );
    expect(artifactsHtml).toContain('gv-artifacts-modal');
    expect(artifactsHtml).toContain('gv-artifacts-layout');
    expect(artifactsHtml).toContain('gv-artifacts-detail-actions');
    expect(artifactsHtml).not.toContain('grid-template-columns:220px 1fr');

    const modelPickerHtml = renderToStaticMarkup(
      <ModelPicker
        open
        onClose={() => {}}
        client={null}
        currentModel="openai/gpt-5"
        reasoningEffort="medium"
        onSelectModel={() => {}}
        onChangeReasoningEffort={() => {}}
      />,
    );
    expect(modelPickerHtml).toContain('gv-model-picker-modal');
    expect(modelPickerHtml).toContain('gv-model-picker-footer');
    expect(modelPickerHtml).toContain('3. Reasoning Effort:');

    const overlaysCss = readWebFile('styles/overlays.css');
    const mobileCss = readWebFile('styles/mobile.css');
    const modelPickerSrc = readWebFile('components/ModelPicker.tsx');
    expect(overlaysCss).toContain('.gv-artifacts-layout');
    expect(mobileCss).toContain('.gv-artifacts-layout');
    expect(mobileCss).toContain('grid-template-columns: minmax(0, 1fr);');
    expect(mobileCss).toContain('.gv-model-picker-modal {\n    max-height: 92dvh;\n    overflow-y: auto;');
    expect(mobileCss).toContain('grid-template-rows: minmax(110px, 1fr) minmax(140px, 1.3fr);');
    expect(modelPickerSrc).toContain('shouldAutoFocusModelSearch()');
  });

  test('ChatView guards branch actions against double-submit/session-switch and clears confirmRewind; LibraryView forwards projectId on templates.render', () => {
    const chatSrc = readWebFile('components/ChatView.tsx');
    expect(chatSrc).toContain('branchActionInFlightRef');
    expect(chatSrc).toContain('activeSessionIdRef.current !== reqSessionId');
    expect(chatSrc).toMatch(/prevSessionIdRef\.current !== currentSessionId[\s\S]{0,600}setConfirmRewind\(null\)/);

    const librarySrc = readWebFile('components/LibraryView.tsx');
    expect(librarySrc).toContain("readonly scope?: 'global' | 'project' | undefined;");
    expect(librarySrc).toContain('readonly projectId?: string | undefined;');
    expect(librarySrc).toContain('const tplProjectId = renderModalTpl.projectId?.trim() || undefined;');
    expect(librarySrc).toContain('...(tplProjectId ? { projectId: tplProjectId } : {}),');
  });
});
