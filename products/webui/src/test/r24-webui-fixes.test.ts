// Proves: R24 WebUI fixes — useVoiceInput holds its MicArbiter lease until session.start() settles and closes capture before releasing the lease on mid-start cancel/unmount/error; ChatView scopes slashSendWaiting to draftScopeId so switching chats while the command catalog loads never wipes or sends into another chat; displayValues/PlaceForm and all plain-object dynamic lookup tables guard against Object.prototype keys ('toString'/'constructor'/'valueOf'/'__proto__'); PhoneNodeClient.pumpOnce handles 204/non-JSON null bodies without throwing TypeError; sw.js notificationclick awaits and catches both client.focus() and client.navigate() inside event.waitUntil().
// Red when: Mid-start cancel releases MicArbiter lease while openStreams===1 causing wake resume 'device-unavailable', ChatView replays a stale slash command into another session after switching chats, Object.prototype members leak into PlaceForm/displayValues/transport/provider-models/config-redaction/native-execution/useUrlState/session-context-usage/object helpers, PhoneNodeClient.pumpOnce throws TypeError on null JSON, or sw.js notificationclick leaves focus/navigate unawaited or unhandled.

import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { IDENTITY_MARKER_COOKIE, invalidateClientLifetime, tokenStore } from '../lib/client-lifetime.ts';
import { setActiveRoute, unpairRelay } from '../lib/relay-connection.ts';
import { commandCatalog, loadCommandCatalog } from '../lib/command-catalog.ts';
import { readDraftText, writeDraftText } from '../lib/chat-drafts.ts';
import { createChatSelectionTracker } from '../lib/chat-selection.ts';
import { ToastProvider } from '../lib/toast.ts';
import { PeekProvider } from '../components/peek/PeekPanel.tsx';
import { ChatView } from '../views/ChatView.tsx';
import { displayValues, type PlaceCapability } from '../lib/place-capabilities.ts';
import { PlaceForm } from '../views/places/PlaceForm.tsx';
import { EXTRA_METHOD_ROUTES, invokeOwnerMethod, isExtraRoutedMethod } from '../lib/goodvibes/transport.ts';
import { reasoningOptionsForModel } from '../lib/provider-models.ts';
import { categoryLabelForKey } from '../lib/config-redaction.ts';
import { groupLabelForNamespace } from '../lib/settings-model.ts';
import { createNativeIntakeExecution } from '../lib/native-execution.ts';
import { useUrlState, type UseUrlStateReturn } from '../hooks/useUrlState.ts';
import { formatSessionContextUsage } from '../lib/session-context-usage.ts';
import { firstString, readPath } from '../lib/object.ts';
import { readModelPriceTable } from '../lib/model-prices.ts';
import { PhoneNodeClient, type PhoneNodeIdentity } from '../lib/device-node/phone-node-client.ts';

function setIdentityCookie(principal: string | null, generation = 'gen1'): void {
  if (principal === null) {
    document.cookie = `${IDENTITY_MARKER_COOKIE}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
    return;
  }
  const encoded = btoa(principal).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  document.cookie = `${IDENTITY_MARKER_COOKIE}=${generation}.${encoded}; path=/`;
}

function makeFakeAudioContextClass() {
  return class FakeAudioContext {
    readonly sampleRate = 16_000;
    readonly destination = {};
    createMediaStreamSource() {
      return { connect() { return this; }, disconnect() {} };
    }
    createScriptProcessor() {
      return { onaudioprocess: null, connect() { return this; }, disconnect() {} };
    }
    createGain() {
      return { gain: { value: 0 }, connect() { return this; }, disconnect() {} };
    }
    async resume() {}
    async close() {}
  };
}

function makeFakeMediaStream(onStop?: () => void) {
  return {
    getTracks() {
      return [{ label: 'fake-mic', stop: () => { onStop?.(); } }];
    },
  };
}

afterEach(async () => {
  unpairRelay();
  setActiveRoute('direct');
  await tokenStore.clearToken();
  setIdentityCookie(null);
  invalidateClientLifetime();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe('R24 WebUI fixes', () => {
  // Runs first so commandCatalog() starts unloaded in this isolated test process.
  test('C1-R24-2: ChatView scopes slashSendWaiting to draftScopeId so switching sessions while command catalog loads never wipes or runs in the new chat', async () => {
    expect(commandCatalog()).toBeNull();
    setIdentityCookie('alice', 'gen-r24-slash');

    const origFetch = globalThis.fetch;
    const postUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST') postUrls.push(url);
      if (url.includes('/messages')) {
        return new Response(JSON.stringify({ messages: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/models')) {
        return new Response(JSON.stringify({ providers: [], pinned: [], recent: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true, harnesses: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const sessionChanges: string[] = [];
    const draftRequestedChanges: boolean[] = [];
    const selection = createChatSelectionTracker('chat', 'session-a');
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const renderFor = (activeSessionId: string) => {
      selection.update('chat', activeSessionId, true);
      return createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          ToastProvider,
          null,
          createElement(
            PeekProvider,
            null,
            createElement(ChatView, {
              activeSessionId,
              chatSelection: selection,
              sessionItems: [
                { id: 'session-a', sessionId: 'session-a', title: 'Session A' },
                { id: 'session-b', sessionId: 'session-b', title: 'Session B' },
              ],
              onActiveSessionChange: (id: string) => { sessionChanges.push(id); },
              onDraftSessionRequestedChange: (requested: boolean) => { draftRequestedChanges.push(requested); },
              onLocalSessionCreated: () => {},
              onLocalSessionUpdated: () => {},
              onSessionMissing: () => {},
            }),
          ),
        ),
      );
    };

    try {
      // Seed Session B with an unsent draft and Session A with a plain draft first (so catalog stays unloaded).
      writeDraftText('session-b', 'Keep Session B draft');
      writeDraftText('session-a', 'not a slash yet');

      await act(async () => { root.render(renderFor('session-a')); });
      expect(commandCatalog()).toBeNull();

      // Update Session A composer to '/new' and submit while commandCatalog is still null.
      const textarea = container.querySelector<HTMLTextAreaElement>('textarea');
      expect(textarea).not.toBeNull();
      const form = textarea!.closest('form');
      expect(form).not.toBeNull();

      // Change value + submit synchronously before the dynamic chunk resolves, then switch to session-b.
      const nativeValueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      act(() => {
        nativeValueSetter?.call(textarea, '/new');
        textarea!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(commandCatalog()).toBeNull();
      act(() => {
        form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        root.render(renderFor('session-b'));
      });

      // Wait for the command catalog chunk to finish loading and flush effects.
      await act(async () => {
        await loadCommandCatalog();
      });

      // Session B's draft MUST remain intact and '/new' from Session A MUST NOT fire on Session B.
      const textareaAfter = container.querySelector<HTMLTextAreaElement>('textarea');
      expect(textareaAfter?.value).toBe('Keep Session B draft');
      expect(readDraftText('session-b')).toBe('Keep Session B draft');
      expect(sessionChanges).toEqual([]);
      expect(draftRequestedChanges).toEqual([]);
      expect(postUrls.filter((u) => u.includes('session-b'))).toEqual([]);

      // Control: submitting '/new' while staying on the same session executes normally.
      await act(async () => {
        nativeValueSetter?.call(textareaAfter, '/new');
        textareaAfter!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        textareaAfter!.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(sessionChanges).toEqual(['']);
      expect(draftRequestedChanges).toEqual([true]);
    } finally {
      await act(async () => { root.unmount(); });
      container.remove();
      globalThis.fetch = origFetch;
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  test('C1-R24-1: useVoiceInput holds MicArbiter lease until session.start() settles and closes capture before resuming wake on mid-start cancel, unmount, or error', async () => {
    setIdentityCookie('alice', 'gen-r24-voice');
    const origFetch = globalThis.fetch;
    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    globalThis.fetch = (async () => new Response(JSON.stringify({
      sttAvailable: true,
      ttsAvailable: true,
      voice: { wake: { noiseSuppression: 'none' } },
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;

    let openMode: 'deferred' | 'immediate' | 'reject' = 'immediate';
    let resolveDeferredGum: ((stream: ReturnType<typeof makeFakeMediaStream>) => void) | null = null;
    let deferredGumEntered: (() => void) | null = null;
    let gumCalls = 0;

    const { MicArbiter } = await import('../lib/voice/mic-arbiter.ts');
    const { createBrowserCaptureOpener } = await import('../lib/voice/capture.ts');
    const { useVoiceInput } = await import('../lib/voice/useVoice.ts');
    const FakeAudioContext = makeFakeAudioContextClass();

    const arbiter = new MicArbiter(createBrowserCaptureOpener({
      isSecureContext: true,
      mediaDevices: {
        getUserMedia: async () => {
          gumCalls += 1;
          if (openMode === 'deferred') {
            return await new Promise<ReturnType<typeof makeFakeMediaStream>>((resolve) => {
              resolveDeferredGum = resolve;
              deferredGumEntered?.();
            });
          }
          if (openMode === 'reject') {
            throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
          }
          return makeFakeMediaStream();
        },
      },
      createAudioContext: () => new FakeAudioContext(),
      createWorkletNode: undefined,
      createModuleUrl: undefined,
    }));

    // Real wake consumer registered on the real MicArbiter:
    // resume() calls arbiter.openCapture just like WakeHost does.
    let wakeStream: { stop(): Promise<void> } | null = null;
    let wakeResumeCount = 0;
    const wakeResumeErrors: string[] = [];
    const openStreamsAtResume: number[] = [];

    const openWakeStream = async () => {
      openMode = 'immediate';
      wakeStream = await arbiter.openCapture(
        { frameSamples: 1280, device: '', backend: 'auto', noiseSuppression: 'none' },
        { onFrame: () => {}, onStopped: () => {} },
      );
    };

    const unregisterWake = arbiter.registerWake({
      suspend: async () => {
        const s = wakeStream;
        wakeStream = null;
        if (s) await s.stop();
      },
      resume: async () => {
        wakeResumeCount += 1;
        openStreamsAtResume.push(arbiter.openStreams);
        try {
          await openWakeStream();
        } catch (err) {
          wakeResumeErrors.push(err instanceof Error ? err.message : String(err));
        }
      },
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let voiceApi!: ReturnType<typeof useVoiceInput>;
    function VoiceProbe() {
      voiceApi = useVoiceInput(() => {}, arbiter);
      return null;
    }

    try {
      // Wake listener starts holding the single mic stream.
      await openWakeStream();
      expect(arbiter.openStreams).toBe(1);

      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(VoiceProbe)));
      });

      // 1. Mid-start cancel while PushToTalkSession.start() (getUserMedia) is pending.
      openMode = 'deferred';
      const gumEntered = new Promise<void>((resolve) => { deferredGumEntered = resolve; });
      let startPromise!: Promise<void>;
      await act(async () => {
        startPromise = voiceApi.start();
        await gumEntered;
      });
      // Dictation now holds #openStreams === 1 inside arbiter.openCapture while getUserMedia is pending.
      expect(arbiter.openStreams).toBe(1);
      expect(wakeStream).toBeNull();

      await act(async () => {
        voiceApi.cancel();
      });
      // Lease MUST NOT have been released while openCapture is still pending!
      expect(wakeResumeCount).toBe(0);
      expect(arbiter.openStreams).toBe(1);

      // A second start() pressed before cleanup completes is guarded by startingRef.
      const callsBefore = gumCalls;
      await act(async () => {
        await voiceApi.start();
      });
      expect(gumCalls).toBe(callsBefore);

      // Now getUserMedia resolves: start() MUST cancel the session (openStreams -> 0) BEFORE calling lease() (wake.resume).
      await act(async () => {
        resolveDeferredGum!(makeFakeMediaStream());
        await startPromise;
      });
      expect(wakeResumeCount).toBe(1);
      expect(openStreamsAtResume).toEqual([0]);
      expect(wakeResumeErrors).toEqual([]);
      expect(arbiter.openStreams).toBe(1);
      expect(wakeStream).not.toBeNull();

      // 2. Subsequent press works cleanly (startingRef was cleared in finally).
      openMode = 'immediate';
      await act(async () => { await voiceApi.start(); });
      expect(voiceApi.phase).toBe('recording');
      expect(arbiter.openStreams).toBe(1);
      await act(async () => { voiceApi.cancel(); });
      // Allow cancel's async session.cancel() + lease() to settle.
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(wakeResumeCount).toBe(2);
      expect(openStreamsAtResume).toEqual([0, 0]);
      expect(wakeResumeErrors).toEqual([]);

      // 3. Rejection inside openCapture releases the lease cleanly after openCapture decrements openStreams.
      openMode = 'reject';
      await act(async () => { await voiceApi.start(); });
      expect(voiceApi.phase).toBe('error');
      expect(wakeResumeCount).toBe(3);
      expect(openStreamsAtResume).toEqual([0, 0, 0]);
      expect(wakeResumeErrors).toEqual([]);

      // 4. Unmount while session.start() is pending closes capture BEFORE releasing lease.
      openMode = 'deferred';
      const gumEntered2 = new Promise<void>((resolve) => { deferredGumEntered = resolve; });
      let startPromise2!: Promise<void>;
      await act(async () => {
        startPromise2 = voiceApi.start();
        await gumEntered2;
      });
      await act(async () => { root.unmount(); });
      expect(wakeResumeCount).toBe(3);
      expect(arbiter.openStreams).toBe(1);
      await act(async () => {
        resolveDeferredGum!(makeFakeMediaStream());
        await startPromise2;
      });
      expect(wakeResumeCount).toBe(4);
      expect(openStreamsAtResume).toEqual([0, 0, 0, 0]);
      expect(wakeResumeErrors).toEqual([]);
    } finally {
      unregisterWake();
      if (wakeStream) await (wakeStream as { stop(): Promise<void> }).stop();
      container.remove();
      globalThis.fetch = origFetch;
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  test('C1-R24-3: displayValues and PlaceForm guard names/labels lookups with Object.hasOwn so Object.prototype functions never leak', async () => {
    const capability = {
      id: 'demo.run',
      command: { name: 'demo', label: 'Demo', group: 'system' },
      action: {
        id: 'run',
        label: 'Run demo',
        button: 'Run',
        risk: 'none',
        sentence: 'Run {target} with {note}',
        inputs: [
          { id: 'target', label: 'Target', kind: 'text', help: 'Target id', required: true, typed: { kind: 'text' } },
          { id: 'note', label: 'Note', kind: 'text', help: 'Note', required: { default: '', defaultMeans: 'none' }, typed: { kind: 'text' } },
        ],
        operator: { method: 'demo.run', fields: [] },
      },
      shape: {
        id: 'run',
        label: 'Run demo',
        button: 'Run',
        risk: 'none',
        lasts: 'not-a-change',
        sentence: 'Run {target} with {note}',
        inputs: [
          { id: 'target', label: 'Target', kind: 'text', help: 'Target id', required: true },
          { id: 'note', label: 'Note', kind: 'text', help: 'Note', required: { default: '', defaultMeans: 'none' } },
        ],
      },
      runsOnDaemon: true,
    } as unknown as PlaceCapability;

    const protoKeys = ['toString', 'constructor', 'valueOf', 'hasOwnProperty'];
    for (const key of protoKeys) {
      const shown = displayValues(capability, { target: key, note: 'real-id' }, { 'real-id': 'Friendly Name' });
      expect(typeof shown.target).toBe('string');
      expect(shown.target).toBe(key);
      expect(shown.note).toBe('Friendly Name');
    }

    // PlaceForm renders givenFacts using Object.hasOwn(names, value): prototype keys stay strings, never '[Function]'.
    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(PlaceForm, {
          request: {
            capability,
            place: 'Demo place',
            given: { target: 'toString' },
            names: { 'known-id': 'Known Label' },
          },
          onSubmit: () => {},
          onClose: () => {},
        }));
      });
      const text = document.body.textContent ?? '';
      expect(text).toContain('toString');
      expect(text).not.toContain('function toString');
      expect(text).not.toContain('[native code]');
    } finally {
      await act(async () => { root.unmount(); });
      container.remove();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  test('C1-R24-4: transport, provider-models, config-redaction, settings-model, native-execution, useUrlState, and swept helpers block Object.prototype leakage', async () => {
    const protoKeys = ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty'];

    // 1. transport.ts: EXTRA_METHOD_ROUTES has null prototype; isExtraRoutedMethod and invokeOwnerMethod guard prototype keys.
    expect(Object.getPrototypeOf(EXTRA_METHOD_ROUTES)).toBeNull();
    for (const key of protoKeys) {
      expect(isExtraRoutedMethod(key)).toBe(false);
    }
    expect(isExtraRoutedMethod('sessions.close')).toBe(true);

    const origFetch = globalThis.fetch;
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    try {
      await invokeOwnerMethod('toString', {});
      expect(requestedUrls.map((u) => new URL(u, 'http://localhost').pathname)).toEqual(['/api/control-plane/methods/toString/invoke']);
    } finally {
      globalThis.fetch = origFetch;
    }

    // 2. provider-models.ts: effectiveByRequested uses null prototype so prototype lookups return undefined.
    const opts = reasoningOptionsForModel(
      [{
        id: 'openai',
        models: [{
          registryKey: 'openai/gpt-5',
          reasoningOptions: {
            levels: ['low', 'high'],
            source: 'catalog',
            effectiveByRequested: { medium: 'high' },
          },
        }],
      }],
      'openai/gpt-5',
    );
    expect(opts).not.toBeNull();
    expect(Object.getPrototypeOf(opts!.effectiveByRequested)).toBeNull();
    expect(opts!.effectiveByRequested?.medium).toBe('high');
    for (const key of protoKeys) {
      expect(opts!.effectiveByRequested?.[key]).toBeUndefined();
    }

    // 3. config-redaction.ts & settings-model.ts: prototype namespaces title-case instead of leaking Object.prototype functions.
    for (const key of protoKeys) {
      const cat = categoryLabelForKey(`${key}.setting`);
      const grp = groupLabelForNamespace(key);
      expect(typeof cat).toBe('string');
      expect(typeof grp).toBe('string');
      expect(cat).not.toContain('native code');
      expect(grp).not.toContain('native code');
    }
    expect(categoryLabelForKey('voice.wake.enabled')).toBe('Voice');
    expect(groupLabelForNamespace('voice')).toBe('Voice');

    // 4. native-execution.ts: failure() with prototype error code returns fallback message, never Object.prototype function text.
    const exec = createNativeIntakeExecution({
      binding: { endpoint: 'http://localhost', projectId: 'p-1', principalId: 'alice', transport: 'direct' },
      client: {
        status: async () => { throw Object.assign(new Error('boom'), { code: 'toString' }); },
        start: async () => { throw new Error('unused'); },
        resume: async () => { throw new Error('unused'); },
        cancel: async () => { throw new Error('unused'); },
      } as unknown as Parameters<typeof createNativeIntakeExecution>[0]['client'],
      journal: {
        get: async () => ({
          binding: { endpoint: 'http://localhost', projectId: 'p-1', principalId: 'alice', transport: 'direct' },
          inputId: 'in-1',
          requestId: 'req-1',
          target: { workId: 'w-1', attemptId: 'a-1', expectedRevision: { work: 1, criteria: 1, attempt: 1 } },
        }),
        save: async () => {},
        delete: async () => {},
      } as unknown as Parameters<typeof createNativeIntakeExecution>[0]['journal'],
      confirm: async () => {},
      inspect: async () => ({ kind: 'not-found' }) as unknown as Awaited<ReturnType<Parameters<typeof createNativeIntakeExecution>[0]['inspect']>>,
      active: () => {},
    });
    let caughtMessage = '';
    try {
      await exec.inspect({
        binding: { endpoint: 'http://localhost', projectId: 'p-1', principalId: 'alice', transport: 'direct' },
        command: { inputId: 'in-1', requestId: 'req-1', text: 'do work' },
        createdAt: 1,
      } as unknown as Parameters<typeof exec.inspect>[0]);
    } catch (err) {
      caughtMessage = err instanceof Error ? err.message : String(err);
    }
    expect(caughtMessage).toContain('Whether the work started is not known');
    expect(caughtMessage).not.toContain('native code');

    // 5. useUrlState.ts: setFilters, resetFilters, and setUrlState preserve null-prototype on filters.
    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let urlApi!: UseUrlStateReturn;
    function UrlProbe() {
      urlApi = useUrlState();
      return null;
    }
    try {
      await act(async () => { root.render(createElement(UrlProbe)); });
      await act(async () => { urlApi.setFilters({ status: 'open' }, { replace: true }); });
      expect(Object.getPrototypeOf(urlApi.filters)).toBeNull();
      expect(urlApi.filters.status).toBe('open');
      expect(urlApi.filters.toString).toBeUndefined();

      await act(async () => { urlApi.resetFilters({ owner: 'me' }, { replace: true }); });
      expect(Object.getPrototypeOf(urlApi.filters)).toBeNull();
      expect(urlApi.filters.owner).toBe('me');
      expect(urlApi.filters.constructor).toBeUndefined();

      await act(async () => { urlApi.setUrlState({ filters: { kind: 'work' } }, { replace: true }); });
      expect(Object.getPrototypeOf(urlApi.filters)).toBeNull();
      expect(urlApi.filters.kind).toBe('work');
      expect(urlApi.filters.valueOf).toBeUndefined();
    } finally {
      await act(async () => { root.unmount(); });
      container.remove();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }

    // 6. Swept siblings: session-context-usage, object.ts, model-prices.ts.
    const usageLine = formatSessionContextUsage({
      estimatedContextTokens: 1000,
      contextWindow: 128000,
      contextUsagePct: 1,
      contextWindowSource: 'toString' as unknown as Parameters<typeof formatSessionContextUsage>[0]['contextWindowSource'],
      contextWindowOrigin: null,
      contextWindowAcceptedFloor: null,
    } as unknown as Parameters<typeof formatSessionContextUsage>[0]);
    expect(usageLine).not.toContain('native code');
    expect(readPath({}, ['toString'])).toBeUndefined();
    expect(firstString({}, ['toString', 'constructor'])).toBe('');
    const priceTable = readModelPriceTable({ 'openai:gpt-5': { input: 1, output: 2 } });
    expect(Object.getPrototypeOf(priceTable)).toBeNull();
    expect(priceTable['openai:gpt-5']).toEqual({ input: 1, output: 2 });
  });

  test('C1-R24-5: PhoneNodeClient.pumpOnce handles 204 and non-JSON null responses without throwing TypeError', async () => {
    let responseMode: '204' | 'non-json' | 'work' = '204';
    const ranWork: string[] = [];
    const identity: PhoneNodeIdentity = { nodeId: 'node-1', label: 'Phone' };
    const bindings = {
      isSecureContext: true,
      hasCamera: false,
      hasGeolocation: false,
      hasClipboardWrite: false,
      hasNotification: false,
      hasWakeLock: false,
    } as unknown as ConstructorParameters<typeof PhoneNodeClient>[0]['bindings'];

    const client = new PhoneNodeClient({
      baseUrl: 'http://127.0.0.1:4421',
      label: 'Phone',
      bindings,
      storage: {
        read: () => identity,
        write: () => {},
        clear: () => {},
      },
      runCapability: async (id) => {
        ranWork.push(id);
        return { ok: true, data: { ran: id } };
      },
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/work/pull')) {
          if (responseMode === '204') return new Response(null, { status: 204 });
          if (responseMode === 'non-json') return new Response('plain text ok', { status: 200 });
          return new Response(JSON.stringify({
            work: [{ id: 'w-1', type: 'device.capability', command: 'device.ping', payload: { capabilityId: 'device.ping', input: {} } }],
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch,
    });

    // 204 No Content (json === null) -> resolves cleanly, no TypeError.
    responseMode = '204';
    await client.pumpOnce();
    expect(ranWork).toEqual([]);

    // 200 with non-JSON body (json === null) -> resolves cleanly, no TypeError.
    responseMode = 'non-json';
    await client.pumpOnce();
    expect(ranWork).toEqual([]);

    // Control: valid JSON work batch executes normally.
    responseMode = 'work';
    await client.pumpOnce();
    expect(ranWork).toEqual(['device.ping']);
  });

  test('C1-R24-6: sw.js notificationclick awaits and catches both client.focus() and client.navigate() inside event.waitUntil()', async () => {
    const swPath = resolve(import.meta.dir, '../../public/sw.js');
    const swSource = readFileSync(swPath, 'utf8');

    const listeners = new Map<string, (event: unknown) => void>();
    let matchedClients: Array<{
      focus?: () => Promise<unknown>;
      navigate?: (url: string) => Promise<unknown>;
    }> = [];
    const openedWindows: string[] = [];

    const fakeSelf = {
      location: { origin: 'https://goodvibes.test' },
      addEventListener(type: string, fn: (event: unknown) => void) {
        listeners.set(type, fn);
      },
      skipWaiting: async () => {},
      clients: {
        matchAll: async () => matchedClients,
        claim: async () => {},
        openWindow: async (url: string) => { openedWindows.push(url); return null; },
      },
      registration: {
        showNotification: async () => {},
        pushManager: { subscribe: async () => ({ toJSON: () => ({ endpoint: '', keys: {} }) }) },
      },
    };

    // Execute sw.js in an isolated Function scope with fakeSelf as `self`.
    const runSw = new Function('self', 'caches', swSource);
    runSw(fakeSelf, { open: async () => ({ addAll: async () => {}, match: async () => null, put: async () => {} }), keys: async () => [], delete: async () => true });

    const onNotificationClick = listeners.get('notificationclick');
    expect(onNotificationClick).toBeDefined();

    // 1. Existing window: waitUntil MUST NOT settle until both focus() and navigate() settle.
    let resolveFocus!: () => void;
    let resolveNavigate!: () => void;
    let navigatedTo = '';
    matchedClients = [{
      focus: () => new Promise<void>((r) => { resolveFocus = r; }),
      navigate: (url: string) => {
        navigatedTo = url;
        return new Promise<void>((r) => { resolveNavigate = r; });
      },
    }];

    let waitUntilPromise: Promise<unknown> | null = null;
    let closed = false;
    onNotificationClick!({
      notification: {
        close: () => { closed = true; },
        data: { kind: 'approval', approvalId: 'appr-1' },
      },
      action: 'approve',
      waitUntil: (p: Promise<unknown>) => { waitUntilPromise = p; },
    });

    expect(closed).toBe(true);
    expect(waitUntilPromise).not.toBeNull();

    let settled = false;
    const tracked = waitUntilPromise!.then(() => { settled = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(navigatedTo).toBe('/?view=approvals-tasks#approval-action=approve&approval-id=appr-1');
    expect(settled).toBe(false);

    resolveFocus();
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveNavigate();
    await tracked;
    expect(settled).toBe(true);

    // 2. Rejections from focus() and navigate() are caught and do not reject waitUntil.
    matchedClients = [{
      focus: () => Promise.reject(new Error('focus refused')),
      navigate: () => Promise.reject(new Error('navigate refused')),
    }];
    let rejectTestPromise: Promise<unknown> | null = null;
    onNotificationClick!({
      notification: { close: () => {}, data: { kind: 'approval' } },
      action: '',
      waitUntil: (p: Promise<unknown>) => { rejectTestPromise = p; },
    });
    expect(await rejectTestPromise).toBeUndefined();

    // 3. Control: when no client window is open, openWindow(target) is called and awaited.
    matchedClients = [];
    let openWindowPromise: Promise<unknown> | null = null;
    onNotificationClick!({
      notification: { close: () => {}, data: { kind: 'completion', nodeId: 'node-42' } },
      action: '',
      waitUntil: (p: Promise<unknown>) => { openWindowPromise = p; },
    });
    await openWindowPromise;
    expect(openedWindows).toEqual(['/?view=fleet#fleet-node=node-42']);
  });
});
