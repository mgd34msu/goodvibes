// Proves: R23 WebUI fixes — WakeHost drops queued applySettings/clearLatch across reset/stop/applySettings(null), owner-approval notices are cleared on sign-out/401-expiry/new-sign-in without breaking same-session route-flip 'left', prototype keys ('toString'/'constructor'/'__proto__') never crash compaction receipts / settings section resolution / router filters / route lookups, ModelPicker fires onDismiss only when closed without picking, and vite dev proxy forwards POST /logout to the daemon.
// Red when: A queued WakeHost.applySettings opens the mic after sign-out, Account A's 'left' owner-approval summary toasts to Account B, Object.prototype keys crash WebUI views, ModelPicker fails to notify dismissal, or Vite dev mode 404s POST /logout.

import { afterEach, describe, expect, test } from 'bun:test';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createWakeHost, type WakeModelSet } from '../lib/voice/wake-host.ts';
import { resolveWebuiWakeSettings } from '../lib/voice/wake-config.ts';
import {
  clearOwnerApprovals,
  ownerApprovalChanges,
  trackOwnerApproval,
} from '../lib/owner-approval.ts';
import { IDENTITY_MARKER_COOKIE, invalidateClientLifetime, tokenStore } from '../lib/client-lifetime.ts';
import { setActiveRoute, unpairRelay } from '../lib/relay-connection.ts';
import { login, signOut } from '../lib/goodvibes/auth.ts';
import { webuiRouteFor } from '../lib/goodvibes/transport.ts';
import AppShell from '../components/shell/AppShell.tsx';
import { useToastContext } from '../lib/toast.ts';
import { loadPersistedReceipts, savePersistedReceipts } from '../hooks/useCompactionReceipts.ts';
import { DEFAULT_SETTINGS_SECTION, resolveSettingsSection } from '../components/settings/dialog/sections.ts';
import { decodeUrlState } from '../lib/router.ts';
import { ModelPicker, type PickerProvider } from '../views/chat/ModelPicker.tsx';
import viteConfigFn from '../../vite.config.ts';
import type { CompactionReceipt } from '../lib/compaction.ts';

function setIdentityCookie(principal: string | null, generation = 'gen1'): void {
  if (principal === null) {
    document.cookie = `${IDENTITY_MARKER_COOKIE}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
    return;
  }
  const encoded = btoa(principal).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  document.cookie = `${IDENTITY_MARKER_COOKIE}=${generation}.${encoded}; path=/`;
}

function makeStubModelSet(): WakeModelSet {
  const dummySession = {
    inputNames: ['input'],
    outputNames: ['output'],
    run: async () => ({ output: { dims: [1, 1], data: new Float32Array([0]) } }),
    release: async () => {},
  };
  return {
    embedding: dummySession,
    models: [{ id: 'hey_goodvibes', session: dummySession }],
    backend: 'wasm',
    fallbackReason: null,
    limitations: [],
    release: async () => {},
  };
}

function makeActiveWakeSettings(threshold: number) {
  return resolveWebuiWakeSettings({
    voice: {
      wake: {
        enabled: true,
        surfaces: { webui: true },
        models: 'hey_goodvibes',
        threshold,
        confirmFrames: 1,
        silenceStopMs: 160,
        captureMaxSeconds: 5,
        vadThreshold: 0,
        noiseSuppression: 'none',
      },
    },
  }, false);
}

afterEach(async () => {
  clearOwnerApprovals();
  unpairRelay();
  setActiveRoute('direct');
  await tokenStore.clearToken();
  setIdentityCookie(null);
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe('R23 WebUI security, privacy, and wiring fixes', () => {
  test('C1-R23-1: WakeHost drops queued applySettings after resetForIdentityChange, stop, or applySettings(null) without loading models or opening mic', async () => {
    let rev = 1;
    let loadCalls = 0;
    let openCalls = 0;
    let lockCalls = 0;
    let releaseFirstLoad: ((modelSet: WakeModelSet) => void) | null = null;
    let firstLoadEntered: (() => void) | null = null;

    const host = createWakeHost({
      openCapture: async () => {
        openCalls += 1;
        return { label: 'fake-mic', deviceSelectable: false, stop: async () => {} };
      },
      loadModelSet: async () => {
        loadCalls += 1;
        if (loadCalls === 1) {
          return await new Promise<WakeModelSet>((resolve) => {
            releaseFirstLoad = resolve;
            firstLoadEntered?.();
          });
        }
        return makeStubModelSet();
      },
      transcribe: async () => '',
      identityRevision: () => rev,
      chime: () => true,
      arbiter: null,
      tabLock: {
        request: async () => {
          lockCalls += 1;
          return () => {};
        },
      },
      warn: () => {},
    });

    const settingsA1 = makeActiveWakeSettings(0.5);
    const settingsA2 = makeActiveWakeSettings(0.6);
    const settingsB = makeActiveWakeSettings(0.7);

    // 1. Start settingsA1 (pauses inside loadModelSet), queue settingsA2 behind it, then resetForIdentityChange().
    const entered = new Promise<void>((resolve) => { firstLoadEntered = resolve; });
    const p1 = host.applySettings(settingsA1);
    await entered;
    expect(loadCalls).toBe(1);
    expect(lockCalls).toBe(1);
    expect(openCalls).toBe(0);

    const p2 = host.applySettings(settingsA2);
    rev = 2;
    const pReset = host.resetForIdentityChange();
    expect(host.getState().phase).toBe('off');
    expect(host.getState().settings).toBeNull();

    // Unblock A1's model load and drain the whole chain.
    releaseFirstLoad!(makeStubModelSet());
    await Promise.all([p1, p2, pReset]);

    // A2 MUST NOT have loaded models, requested the Web Lock, opened the mic, or mutated state.
    expect(loadCalls).toBe(1);
    expect(lockCalls).toBe(1);
    expect(openCalls).toBe(0);
    expect(host.getState().phase).toBe('off');
    expect(host.getState().settings).toBeNull();

    // 2. Control: a new applySettings(settingsB) issued AFTER the reset starts cleanly under rev=2.
    await host.applySettings(settingsB);
    expect(host.getState().phase).toBe('listening');
    expect(loadCalls).toBe(2);
    expect(openCalls).toBe(1);

    // 3. Same guarantee when applySettings(null) or stop() supersedes a queued applySettings.
    const pSuperseded = host.applySettings(makeActiveWakeSettings(0.8));
    const pNull = host.applySettings(null);
    await Promise.all([pSuperseded, pNull]);
    expect(host.getState().phase).toBe('off');
    expect(host.getState().settings).toBeNull();
    expect(loadCalls).toBe(2);
    expect(openCalls).toBe(1);

    const pSupersededByStop = host.applySettings(makeActiveWakeSettings(0.85));
    const pStop = host.stop();
    await Promise.all([pSupersededByStop, pStop]);
    expect(host.getState().phase).toBe('off');
    expect(loadCalls).toBe(2);
    expect(openCalls).toBe(1);
  });

  test('C1-R23-2: owner-approval clears tracked entries on signOut, 401 expiry (signedIn=false), and new sign-in without breaking same-session route-flip left', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/logout')) {
        setIdentityCookie(null);
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/api/browser-session')) {
        setIdentityCookie('bob', 'gen-bob');
        return new Response(JSON.stringify({ authenticated: true, principalId: 'bob', expiresAt: Date.now() + 60_000 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      // 1. Account A tracks a pending owner approval, then signs out -> cleared completely (no 'left' entry left behind).
      setIdentityCookie('alice', 'gen-alice');
      trackOwnerApproval({ code: 'OWNER_APPROVAL_PENDING', approvalId: 'appr-alice-1', keys: ['security.mode'] });
      expect(ownerApprovalChanges()).toHaveLength(1);
      await signOut();
      expect(ownerApprovalChanges()).toEqual([]);

      // Mount AppShell for Account B: zero toasts from Account A's approval.
      let toastTitles: string[] = [];
      function ToastProbe() {
        const ctx = useToastContext();
        toastTitles = ctx.toasts.map((t) => `${t.title}:${t.description ?? ''}`);
        return null;
      }
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      await act(async () => {
        root.render(
          createElement(QueryClientProvider, { client: qc },
            createElement(AppShell, { view: 'chat', onNavigate: () => {}, signedIn: true, children: createElement(ToastProbe) })),
        );
      });
      expect(toastTitles).toEqual([]);

      // 2. 401 session expiry (signedIn: true -> false without signOut): AppShell clears pending/left approvals immediately.
      trackOwnerApproval({ code: 'OWNER_APPROVAL_PENDING', approvalId: 'appr-alice-2', keys: ['payments.maxPerPurchase'] });
      expect(ownerApprovalChanges()).toHaveLength(1);
      await act(async () => {
        root.render(
          createElement(QueryClientProvider, { client: qc },
            createElement(AppShell, { view: 'chat', onNavigate: () => {}, signedIn: false, children: createElement(ToastProbe) })),
        );
      });
      expect(ownerApprovalChanges()).toEqual([]);

      // 3. Even if an approval was left behind outside AppShell, completing a new sign-in clears it before Account B mounts.
      setIdentityCookie('alice', 'gen-alice-2');
      trackOwnerApproval({ code: 'OWNER_APPROVAL_PENDING', approvalId: 'appr-alice-3', keys: ['security.sandbox'] });
      invalidateClientLifetime();
      expect(ownerApprovalChanges().map((c) => c.outcome)).toEqual(['left']);
      await login('bob', 'not-a-real-secret');
      expect(ownerApprovalChanges()).toEqual([]);

      // 4. Control: same-session route flip while signed in still marks pending entries as 'left'.
      setActiveRoute('direct');
      trackOwnerApproval({ code: 'OWNER_APPROVAL_PENDING', approvalId: 'appr-route-1', keys: ['security.mode'] });
      setActiveRoute('relay');
      expect(ownerApprovalChanges().find((c) => c.approvalId === 'appr-route-1')?.outcome).toBe('left');
    } finally {
      await act(async () => { root.unmount(); });
      container.remove();
      globalThis.fetch = origFetch;
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  test('C1-R23-3: prototype-property keys never leak Object.prototype members from compaction receipts, settings aliases, URL filters, or route tables', () => {
    setIdentityCookie('alice', 'gen-proto');
    const protoKeys = ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty'];

    for (const key of protoKeys) {
      const loaded = loadPersistedReceipts(key);
      expect(Array.isArray(loaded)).toBe(true);
      expect(loaded.filter(() => true)).toEqual([]);
      expect(resolveSettingsSection(key)).toBe(DEFAULT_SETTINGS_SECTION);
      expect(webuiRouteFor(key)).toBeUndefined();
    }

    // Control: valid alias and real persisted receipts continue working (even if sessionId itself is 'toString').
    expect(resolveSettingsSection('permissions')).toBe('safety');
    const sampleReceipt: CompactionReceipt = {
      sessionId: 'toString',
      trigger: 'auto',
      strategy: 'structured',
      tokensBefore: 50_000,
      tokensAfter: 8_000,
      messagesBefore: 20,
      messagesAfter: 4,
      qualityScore: 0.9,
      qualityGrade: 'A',
      lowQuality: false,
      instructionsReinjected: true,
      validationPassed: true,
      outcome: 'applied',
      receivedAt: 1_700_000_000_000,
    };
    savePersistedReceipts('toString', [sampleReceipt]);
    expect(loadPersistedReceipts('toString')).toEqual([sampleReceipt]);
    expect(loadPersistedReceipts('constructor')).toEqual([]);

    // URL filters use a null-prototype map so filter[__proto__] / filter[toString] cannot pollute or return Object.prototype methods.
    const urlState = decodeUrlState('?view=work&filter[status]=open&filter[__proto__]=polluted');
    expect(Object.getPrototypeOf(urlState.filters)).toBeNull();
    expect(urlState.filters.status).toBe('open');
    expect(urlState.filters.toString).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test('C1-R23-4: ModelPicker invokes onDismiss when closed without picking and suppresses onDismiss when a model is picked', async () => {
    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const providers: readonly PickerProvider[] = [{
      id: 'openai',
      label: 'OpenAI',
      connected: true,
      models: [{
        registryKey: 'openai/gpt-5',
        label: 'GPT-5',
        providerId: 'openai',
        efforts: [],
        kindUnknown: false,
      }],
      connect: { kind: 'settings', subscription: false },
    }];

    const picks: Array<[string, string | null]> = [];
    let dismissCount = 0;

    try {
      await act(async () => {
        root.render(createElement(ModelPicker, {
          providers,
          pinned: [],
          recent: [],
          current: { registryKey: '', effort: '', requestedEffort: '' },
          isDefault: false,
          pending: false,
          disabled: false,
          onPick: (registryKey, effort) => { picks.push([registryKey, effort]); },
          onDismiss: () => { dismissCount += 1; },
          onMakeDefault: () => {},
          makeDefaultPending: false,
          onOpenSettings: () => {},
          onRefresh: async () => 'Refreshed.',
        }));
      });

      const trigger = container.querySelector<HTMLButtonElement>('[data-model-picker-trigger="true"]');
      expect(trigger).not.toBeNull();

      // 1. Open and dismiss via toggle click -> onDismiss fires, onPick does not.
      await act(async () => { trigger!.click(); });
      expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
      await act(async () => { trigger!.click(); });
      expect(document.body.querySelector('[role="dialog"]')).toBeNull();
      expect(dismissCount).toBe(1);
      expect(picks).toEqual([]);

      // 2. Open and pick a model -> onPick fires, onDismiss does NOT increment.
      await act(async () => { trigger!.click(); });
      const providerOption = document.body.querySelector<HTMLElement>('[role="option"]');
      expect(providerOption).not.toBeNull();
      await act(async () => { providerOption!.click(); });
      const modelOption = document.body.querySelector<HTMLElement>('[role="option"]');
      expect(modelOption).not.toBeNull();
      await act(async () => { modelOption!.click(); });
      expect(picks).toEqual([['openai/gpt-5', null]]);
      expect(dismissCount).toBe(1);
    } finally {
      await act(async () => { root.unmount(); });
      container.remove();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  test('C1-R23-5: Vite dev server proxy forwards /logout to the daemon alongside /login', () => {
    const prevDiscovery = process.env.GOODVIBES_WEBUI_BINDING_DISCOVERY;
    const prevTarget = process.env.GOODVIBES_DAEMON_BASE_URL;
    process.env.GOODVIBES_WEBUI_BINDING_DISCOVERY = '0';
    process.env.GOODVIBES_DAEMON_BASE_URL = 'http://127.0.0.1:4421';
    try {
      const config = typeof viteConfigFn === 'function'
        ? viteConfigFn({ command: 'serve', mode: 'development', isSsrBuild: false, isPreview: false })
        : viteConfigFn;
      const proxy = (config as { server?: { proxy?: Record<string, { target?: string; changeOrigin?: boolean }> } }).server?.proxy;
      expect(proxy?.['/login']).toEqual({ target: 'http://127.0.0.1:4421', changeOrigin: true });
      expect(proxy?.['/logout']).toEqual({ target: 'http://127.0.0.1:4421', changeOrigin: true });
    } finally {
      if (prevDiscovery === undefined) delete process.env.GOODVIBES_WEBUI_BINDING_DISCOVERY;
      else process.env.GOODVIBES_WEBUI_BINDING_DISCOVERY = prevDiscovery;
      if (prevTarget === undefined) delete process.env.GOODVIBES_DAEMON_BASE_URL;
      else process.env.GOODVIBES_DAEMON_BASE_URL = prevTarget;
    }
  });
});
