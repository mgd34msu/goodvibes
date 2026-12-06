// Proves: R25 WebUI fixes — ChatView scopes MicButton via Composer scopeKey={draftScopeId} so switching chats or starting New Chat aborts active browser and daemon STT dictation and clears dictation error state without leaking transcripts across chats; PaymentWindows enforces mayOfferCardEntryHere() + transport gating and Condition 5 (no <form>, no type="password", spreads CARD_INPUT_GUARDS, conceals via settings-card-concealed, submits via button click or Enter); useChatSearch resets isLoadingMoreResults/isLoadingMoreSessions/loadMoreResultsError on query/filter changes (including clearing to empty), aborts stale load-more requests, and guards finally blocks by generation; sw.js push handler normalizes non-object JSON payloads (null/primitives/arrays) without throwing synchronous TypeError before event.waitUntil().
// Red when: Switching chats leaks spoken transcripts or error banners from MicButton into another chat, PaymentWindows offers a CVV input on a refused surface or wraps it in <form>/type="password" without CARD_INPUT_GUARDS, useChatSearch leaves load-more flags or errors stale across query changes or lets a stale finally clear a newer generation's loading flag, or sw.js throws synchronously on a JSON null/primitive/array push payload.

import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describeCardEntryRefusal } from '@goodvibes/engine/platform/platform/payments/browser';
import { IDENTITY_MARKER_COOKIE, invalidateClientLifetime, tokenStore } from '../lib/client-lifetime.ts';
import { setActiveRoute, unpairRelay } from '../lib/relay-connection.ts';
import { readDraftText, writeDraftText } from '../lib/chat-drafts.ts';
import { createChatSelectionTracker } from '../lib/chat-selection.ts';
import { ToastProvider } from '../lib/toast.ts';
import { PeekProvider } from '../components/peek/PeekPanel.tsx';
import { ChatView } from '../views/ChatView.tsx';
import { PaymentWindows } from '../components/settings/PaymentWindows.tsx';
import { CARD_INPUT_GUARDS } from '../lib/payments-cards.ts';
import { micArbiter } from '../lib/voice/mic-arbiter.ts';
import { createBrowserCaptureOpener } from '../lib/voice/capture.ts';
import { useChatSearch, type UseChatSearchReturn } from '../views/chat/useChatSearch.ts';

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
      return {
        onaudioprocess: null as ((event: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null,
        connect() { return this; },
        disconnect() {},
      };
    }
    createGain() {
      return { gain: { value: 0 }, connect() { return this; }, disconnect() {} };
    }
    async resume() {}
    async close() {}
  };
}

interface FakeSpeechRecognitionInstance {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((event: { readonly results: { readonly length: number; readonly [index: number]: { readonly isFinal: boolean; readonly 0: { readonly transcript: string } } } }) => void) | null;
  onerror: ((event: { readonly error: string }) => void) | null;
  onend: (() => void) | null;
  started: boolean;
  stopped: boolean;
  aborted: boolean;
  start(): void;
  stop(): void;
  abort(): void;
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

describe('R25 WebUI fixes', () => {
  test('C1-R25-1: ChatView remounts MicButton per draftScopeId so browser and daemon STT dictation never leak transcripts or errors across chat switches', async () => {
    setIdentityCookie('alice', 'gen-r25-mic');
    const origFetch = globalThis.fetch;
    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    const prevSecureDesc = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    const scope = window as unknown as {
      SpeechRecognition?: new () => FakeSpeechRecognitionInstance;
      AudioContext?: unknown;
    };
    const prevSpeech = scope.SpeechRecognition;
    const prevAudioContext = scope.AudioContext;
    const prevMediaDevicesDesc = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    const prevOpenCaptureDesc = Object.getOwnPropertyDescriptor(micArbiter, 'openCapture');
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    const createdRecognitions: FakeSpeechRecognitionInstance[] = [];
    class FakeSpeechRecognition implements FakeSpeechRecognitionInstance {
      lang = '';
      interimResults = false;
      continuous = false;
      onresult: FakeSpeechRecognitionInstance['onresult'] = null;
      onerror: FakeSpeechRecognitionInstance['onerror'] = null;
      onend: FakeSpeechRecognitionInstance['onend'] = null;
      started = false;
      stopped = false;
      aborted = false;
      constructor() {
        createdRecognitions.push(this);
      }
      start() { this.started = true; }
      stop() { this.stopped = true; }
      abort() { this.aborted = true; }
    }

    let scriptNode: { onaudioprocess: ((event: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null } | null = null;
    const BaseAudioContext = makeFakeAudioContextClass();
    class CapturingAudioContext extends BaseAudioContext {
      override createScriptProcessor() {
        const node = super.createScriptProcessor();
        scriptNode = node;
        return node;
      }
    }
    let trackStopped = 0;

    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    scope.SpeechRecognition = FakeSpeechRecognition;
    scope.AudioContext = CapturingAudioContext;
    const fakeMediaDevices = {
      getUserMedia: async () => ({
        getTracks: () => [{ label: 'fake-mic', stop: () => { trackStopped += 1; } }],
      }),
    };
    Object.defineProperty(navigator, 'mediaDevices', {
      value: fakeMediaDevices,
      configurable: true,
    });
    const fakeOpener = createBrowserCaptureOpener({
      isSecureContext: true,
      mediaDevices: fakeMediaDevices,
      createAudioContext: () => new CapturingAudioContext(),
      createWorkletNode: undefined,
      createModuleUrl: undefined,
    });
    Object.defineProperty(micArbiter, 'openCapture', {
      value: fakeOpener,
      configurable: true,
      writable: true,
    });

    let sttAvailable = false;
    let resolveStt: ((response: Response) => void) | null = null;
    let sttEntered: (() => void) | null = null;
    let sttCalls = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/voice') || url.includes('/voice/status') || url.includes('voice.status')) {
        return new Response(JSON.stringify({
          enabled: sttAvailable,
          providers: sttAvailable
            ? [{ id: 'test-stt', label: 'Test STT', state: 'ready', configured: true, capabilities: ['stt'] }]
            : [],
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/voice/stt') || url.includes('voice.stt')) {
        sttCalls += 1;
        return await new Promise<Response>((resolve) => {
          resolveStt = resolve;
          sttEntered?.();
        });
      }
      if (url.includes('/messages')) {
        return new Response(JSON.stringify({ messages: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/models')) {
        return new Response(JSON.stringify({ providers: [], pinned: [], recent: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true, harnesses: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const selection = createChatSelectionTracker('chat', 'session-a');
    let qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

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
              onActiveSessionChange: () => {},
              onDraftSessionRequestedChange: () => {},
              onLocalSessionCreated: () => {},
              onLocalSessionUpdated: () => {},
              onSessionMissing: () => {},
            }),
          ),
        ),
      );
    };

    try {
      // Part A: Browser dictation aborted and error state cleared across chat switch + New Chat.
      writeDraftText('session-a', '');
      writeDraftText('session-b', 'Session B draft');
      await act(async () => { root.render(renderFor('session-a')); });

      // Open unavailable-STT reason bubble and opt into browser dictation.
      const micBtnA = container.querySelector<HTMLButtonElement>('button.voice-mic-btn');
      expect(micBtnA).not.toBeNull();
      await act(async () => { micBtnA!.click(); });
      const agreeBtn = container.querySelector<HTMLButtonElement>('button.voice-mic-note__action');
      expect(agreeBtn).not.toBeNull();
      await act(async () => { agreeBtn!.click(); });

      expect(createdRecognitions.length).toBe(1);
      const recA = createdRecognitions[0]!;
      expect(recA.started).toBe(true);
      expect(recA.aborted).toBe(false);

      // Switch to Session B while browser dictation is active.
      await act(async () => { root.render(renderFor('session-b')); });
      expect(recA.aborted).toBe(true);
      // Late handlers on the old recognition instance are cleared/ignored.
      expect(recA.onresult).toBeNull();
      expect(recA.onend).toBeNull();
      expect(readDraftText('session-b')).toBe('Session B draft');

      // Start browser dictation in Session B and trigger a failure, then switch to New Chat.
      const micBtnB = container.querySelector<HTMLButtonElement>('button.voice-mic-btn');
      expect(micBtnB).not.toBeNull();
      await act(async () => { micBtnB!.click(); });
      expect(createdRecognitions.length).toBe(2);
      const recB = createdRecognitions[1]!;
      await act(async () => {
        recB.onerror?.({ error: 'network' });
        recB.onend?.();
      });
      expect(container.querySelector('.voice-mic-note')?.textContent).toContain('could not reach its speech service');

      // Switching to New Chat remounts MicButton and clears the failure banner.
      await act(async () => { root.render(renderFor('')); });
      expect(container.querySelector('.voice-mic-note')).toBeNull();

      // Part B: Daemon STT (useVoiceInput) in-flight transcription does not leak into another chat.
      sttAvailable = true;
      await act(async () => { root.unmount(); });
      qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const root2 = createRoot(container);
      try {
        writeDraftText('session-a', '');
        writeDraftText('session-b', 'Keep B clean');
        await act(async () => { root2.render(renderFor('session-a')); });
        await act(async () => { await qc.refetchQueries({ queryKey: ['voice', 'status'] }); });

        const micBtn = container.querySelector<HTMLButtonElement>('button.voice-mic-btn');
        expect(micBtn?.getAttribute('aria-label')).toBe('Dictate a message');
        // Start recording in Session A.
        await act(async () => { micBtn!.click(); });
        expect(container.querySelector<HTMLButtonElement>('button.voice-mic-btn')?.getAttribute('aria-label')).toBe('Stop and transcribe');

        // Push a non-empty PCM frame so stop() yields an utterance and invokes voice.stt.
        expect(scriptNode).not.toBeNull();
        const frame = new Float32Array(2048).fill(0.1);
        scriptNode!.onaudioprocess?.({ inputBuffer: { getChannelData: () => frame } });

        // Stop and start transcribing (stt fetch stays pending).
        let sttReady = new Promise<void>((resolve) => { sttEntered = resolve; });
        await act(async () => {
          container.querySelector<HTMLButtonElement>('button.voice-mic-btn')!.click();
          await sttReady;
        });
        expect(sttCalls).toBe(1);
        expect(trackStopped).toBeGreaterThanOrEqual(1);
        expect(container.querySelector<HTMLButtonElement>('button.voice-mic-btn')?.getAttribute('aria-label')).toBe('Transcribing…');

        // Switch to Session B while Session A's transcription is in flight.
        await act(async () => { root2.render(renderFor('session-b')); });
        expect(container.querySelector<HTMLButtonElement>('button.voice-mic-btn')?.getAttribute('aria-label')).toBe('Dictate a message');

        // Resolve Session A's late STT transcript -> must NOT leak into Session B!
        await act(async () => {
          resolveStt?.(new Response(JSON.stringify({ text: 'secret from session A' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }));
          resolveStt = null;
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('Keep B clean');
        expect(readDraftText('session-b')).toBe('Keep B clean');

        // Control: dictating while staying on Session B appends normally.
        await act(async () => {
          container.querySelector<HTMLButtonElement>('button.voice-mic-btn')!.click();
        });
        scriptNode!.onaudioprocess?.({ inputBuffer: { getChannelData: () => frame } });
        sttReady = new Promise<void>((resolve) => { sttEntered = resolve; });
        await act(async () => {
          container.querySelector<HTMLButtonElement>('button.voice-mic-btn')!.click();
          await sttReady;
        });
        expect(sttCalls).toBe(2);
        await act(async () => {
          resolveStt?.(new Response(JSON.stringify({ text: 'spoken in B' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }));
          resolveStt = null;
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('Keep B clean spoken in B');
      } finally {
        await act(async () => { root2.unmount(); });
      }
    } finally {
      try { await act(async () => { root.unmount(); }); } catch { /* already unmounted */ }
      container.remove();
      globalThis.fetch = origFetch;
      scope.SpeechRecognition = prevSpeech;
      scope.AudioContext = prevAudioContext;
      if (prevSecureDesc) Object.defineProperty(window, 'isSecureContext', prevSecureDesc);
      if (prevMediaDevicesDesc) Object.defineProperty(navigator, 'mediaDevices', prevMediaDevicesDesc);
      else delete (navigator as { mediaDevices?: unknown }).mediaDevices;
      if (prevOpenCaptureDesc) Object.defineProperty(micArbiter, 'openCapture', prevOpenCaptureDesc);
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  test('C1-R25-2: PaymentWindows enforces surface/transport card-entry gates and Condition 5 (no form, no type="password", CARD_INPUT_GUARDS, button+Enter submit)', async () => {
    setIdentityCookie('alice', 'gen-r25-pay');
    const origFetch = globalThis.fetch;
    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    const submittedCodes: Array<{ purchaseId: string; windowId: string; code: string; confirm: boolean }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && url.includes('/payments/')) {
        return new Response(JSON.stringify({
          windows: [],
          operations: [],
          securityCodes: [
            {
              purchaseId: 'pur-1',
              windowId: 'win-cvv-1',
              merchantDomain: 'shop.example',
              cardLast4: '4242',
              deadlineMs: Date.now() + 60_000,
            },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'POST' && url.includes('security')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { purchaseId: string; windowId: string; code: string; confirm: boolean };
        submittedCodes.push(body);
        return new Response(JSON.stringify({
          purchaseId: body.purchaseId,
          windowId: body.windowId,
          accepted: true,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      // 1. Disallowed surface: mayOfferCardEntryHere('telegram') is false -> refuses and renders NO input.
      const qcRefused = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      await act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client: qcRefused },
            createElement(PaymentWindows, { surface: 'telegram' }),
          ),
        );
      });
      await act(async () => { await Promise.resolve(); });

      const refusedSection = container.querySelector('section[aria-label="Security code for purchase pur-1"]');
      expect(refusedSection).not.toBeNull();
      expect(refusedSection!.querySelector('input')).toBeNull();
      expect(refusedSection!.querySelector('[role="alert"]')?.textContent).toBe(describeCardEntryRefusal('telegram'));

      // 2. Allowed surface ('webui' on loopback/secure transport): Condition 5 guards + button click & Enter submission.
      const qcAllowed = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      await act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client: qcAllowed },
            createElement(PaymentWindows),
          ),
        );
      });
      await act(async () => { await Promise.resolve(); });

      const section = container.querySelector('section[aria-label="Security code for purchase pur-1"]');
      expect(section).not.toBeNull();
      expect(section!.querySelector('form')).toBeNull();

      const input = section!.querySelector<HTMLInputElement>('input');
      expect(input).not.toBeNull();
      expect(input!.type).toBe('text');
      expect(input!.classList.contains('settings-card-concealed')).toBe(true);
      expect(input!.closest('form')).toBeNull();
      expect(input!.getAttribute('name')).toBeNull();
      expect(input!.getAttribute('autocomplete')).toBe(CARD_INPUT_GUARDS.autoComplete);
      expect(input!.getAttribute('autocorrect')).toBe(CARD_INPUT_GUARDS.autoCorrect);
      expect(input!.getAttribute('autocapitalize')).toBe(CARD_INPUT_GUARDS.autoCapitalize);
      expect(input!.getAttribute('spellcheck')).toBe(String(CARD_INPUT_GUARDS.spellCheck));
      expect(input!.getAttribute('data-1p-ignore')).toBe(CARD_INPUT_GUARDS['data-1p-ignore']);
      expect(input!.getAttribute('data-lpignore')).toBe(CARD_INPUT_GUARDS['data-lpignore']);
      expect(input!.getAttribute('data-bwignore')).toBe(CARD_INPUT_GUARDS['data-bwignore']);
      expect(input!.getAttribute('data-form-type')).toBe(CARD_INPUT_GUARDS['data-form-type']);

      const submitBtn = section!.querySelector<HTMLButtonElement>('button');
      expect(submitBtn).not.toBeNull();
      expect(submitBtn!.type).toBe('button');

      // Type a 3-digit code and submit via button click.
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      await act(async () => {
        nativeSetter?.call(input, '314');
        input!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(submitBtn!.disabled).toBe(false);
      await act(async () => { submitBtn!.click(); });
      expect(submittedCodes).toEqual([{ purchaseId: 'pur-1', windowId: 'win-cvv-1', code: '314', confirm: true }]);
      expect(input!.value).toBe('');

      // Type a 4-digit code and submit via Enter key on the input.
      await act(async () => {
        nativeSetter?.call(input, '2718');
        input!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      });
      expect(submittedCodes).toEqual([
        { purchaseId: 'pur-1', windowId: 'win-cvv-1', code: '314', confirm: true },
        { purchaseId: 'pur-1', windowId: 'win-cvv-1', code: '2718', confirm: true },
      ]);
      expect(input!.value).toBe('');
    } finally {
      await act(async () => { root.unmount(); });
      container.remove();
      globalThis.fetch = origFetch;
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  test('C1-R25-3: useChatSearch resets load-more flags and errors across query changes, aborts stale load-more requests, and guards finally by generation', async () => {
    setIdentityCookie('alice', 'gen-r25-search');
    const origFetch = globalThis.fetch;
    const origSetTimeout = window.setTimeout;
    const origClearTimeout = window.clearTimeout;
    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    // Deterministic timer stand-in so debounce flushes without real clock waits.
    let nextTimerId = 1;
    const pendingTimers = new Map<number, () => void>();
    window.setTimeout = ((fn: TimerHandler) => {
      const id = nextTimerId++;
      if (typeof fn === 'function') pendingTimers.set(id, fn as () => void);
      return id;
    }) as unknown as typeof window.setTimeout;
    window.clearTimeout = ((id: number) => {
      pendingTimers.delete(id);
    }) as unknown as typeof window.clearTimeout;
    const flushTimers = () => {
      const callbacks = [...pendingTimers.values()];
      pendingTimers.clear();
      for (const cb of callbacks) cb();
    };

    interface DeferredRequest {
      readonly kind: 'messages' | 'sessions';
      readonly query: string;
      readonly cursor: string | undefined;
      readonly signal: AbortSignal | null | undefined;
      resolve: (response: Response) => void;
      reject: (error: unknown) => void;
    }
    const requests: DeferredRequest[] = [];

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const signal = init?.signal;
      if (url.includes('sessions.search')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { body?: { query?: string; cursor?: string } };
        return new Promise<Response>((resolve, reject) => {
          requests.push({
            kind: 'sessions',
            query: parsed.body?.query ?? '',
            cursor: parsed.body?.cursor,
            signal,
            resolve,
            reject,
          });
        });
      }
      const parsedUrl = new URL(url, window.location.origin);
      return new Promise<Response>((resolve, reject) => {
        requests.push({
          kind: 'messages',
          query: parsedUrl.searchParams.get('query') ?? '',
          cursor: parsedUrl.searchParams.get('cursor') ?? undefined,
          signal,
          resolve,
          reject,
        });
      });
    }) as unknown as typeof fetch;

    const jsonResponse = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

    let latest: UseChatSearchReturn | null = null;
    function Harness({ query }: { readonly query: string }) {
      latest = useChatSearch(query);
      return null;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      // 1. Generation 1: query "alpha", page 1 returns hasMore=true for both stages.
      await act(async () => { root.render(createElement(Harness, { query: 'alpha' })); });
      await act(async () => { flushTimers(); });

      const msgPage1 = requests.find((r) => r.kind === 'messages' && r.query === 'alpha' && !r.cursor);
      const sesPage1 = requests.find((r) => r.kind === 'sessions' && r.query === 'alpha' && !r.cursor);
      expect(msgPage1).toBeDefined();
      expect(sesPage1).toBeDefined();

      await act(async () => {
        msgPage1!.resolve(jsonResponse({
          items: [{ sessionId: 's1', messageId: 'm1', snippet: 'alpha 1', sessionTitle: 'A1' }],
          nextCursor: 'msg-cur-1',
          hasMore: true,
        }));
        sesPage1!.resolve(jsonResponse({
          sessions: [{ id: 's1', title: 'Alpha 1', status: 'active' }],
          nextCursor: 'ses-cur-1',
          hasMore: true,
        }));
      });
      expect(latest!.hasMoreResults).toBe(true);
      expect(latest!.hasMoreSessions).toBe(true);

      // 2. Start load-more for both stages in generation 1 (keep both pending).
      await act(async () => {
        latest!.loadMoreResults();
        latest!.loadMoreSessions();
      });
      expect(latest!.isLoadingMoreResults).toBe(true);
      expect(latest!.isLoadingMoreSessions).toBe(true);

      const gen1MsgMore = requests.find((r) => r.kind === 'messages' && r.cursor === 'msg-cur-1');
      const gen1SesMore = requests.find((r) => r.kind === 'sessions' && r.cursor === 'ses-cur-1');
      expect(gen1MsgMore).toBeDefined();
      expect(gen1SesMore).toBeDefined();

      // 3. Switch query to "beta" while gen-1 load-more requests are still pending.
      await act(async () => { root.render(createElement(Harness, { query: 'beta' })); });
      // Flags MUST reset immediately and stale load-more signals MUST be aborted.
      expect(latest!.isLoadingMoreResults).toBe(false);
      expect(latest!.isLoadingMoreSessions).toBe(false);
      expect(gen1MsgMore!.signal?.aborted).toBe(true);
      expect(gen1SesMore!.signal?.aborted).toBe(true);

      // 4. Generation 2: flush debounce and resolve page 1 for "beta" with hasMore=true.
      await act(async () => { flushTimers(); });
      const msgBeta1 = requests.find((r) => r.kind === 'messages' && r.query === 'beta' && !r.cursor);
      const sesBeta1 = requests.find((r) => r.kind === 'sessions' && r.query === 'beta' && !r.cursor);
      expect(msgBeta1).toBeDefined();
      expect(sesBeta1).toBeDefined();

      await act(async () => {
        msgBeta1!.resolve(jsonResponse({
          items: [{ sessionId: 's2', messageId: 'm2', snippet: 'beta 1', sessionTitle: 'B1' }],
          nextCursor: 'msg-cur-2',
          hasMore: true,
        }));
        sesBeta1!.resolve(jsonResponse({
          sessions: [{ id: 's2', title: 'Beta 1', status: 'active' }],
          nextCursor: 'ses-cur-2',
          hasMore: true,
        }));
      });

      // Start gen-2 load-more for both stages.
      await act(async () => {
        latest!.loadMoreResults();
        latest!.loadMoreSessions();
      });
      expect(latest!.isLoadingMoreResults).toBe(true);
      expect(latest!.isLoadingMoreSessions).toBe(true);
      const gen2MsgMore = requests.find((r) => r.kind === 'messages' && r.cursor === 'msg-cur-2');
      const gen2SesMore = requests.find((r) => r.kind === 'sessions' && r.cursor === 'ses-cur-2');
      expect(gen2MsgMore).toBeDefined();
      expect(gen2SesMore).toBeDefined();

      // 5. Now settle stale gen-1 load-more promises -> MUST NOT clobber gen-2 loading flags or results!
      await act(async () => {
        gen1MsgMore!.resolve(jsonResponse({
          items: [{ sessionId: 's1', messageId: 'm-stale', snippet: 'stale', sessionTitle: 'Stale' }],
          hasMore: false,
        }));
        gen1SesMore!.reject(new Error('stale session error'));
      });
      expect(latest!.isLoadingMoreResults).toBe(true);
      expect(latest!.isLoadingMoreSessions).toBe(true);
      expect(latest!.results.map((r) => r.messageId)).toEqual(['m2']);
      expect(latest!.loadMoreSessionsError).toBeUndefined();

      // 6. Settle gen-2 load-more: message load-more fails (sets loadMoreResultsError), session load-more succeeds.
      await act(async () => {
        gen2MsgMore!.reject(new Error('network blip'));
        gen2SesMore!.resolve(jsonResponse({
          sessions: [{ id: 's3', title: 'Beta 2', status: 'active' }],
          hasMore: false,
        }));
      });
      expect(latest!.isLoadingMoreResults).toBe(false);
      expect(latest!.isLoadingMoreSessions).toBe(false);
      expect(latest!.loadMoreResultsError).toContain('network blip');
      expect(latest!.sessionResults.map((s) => s.sessionId)).toEqual(['s2', 's3']);

      // 7. Clear query to '' -> loadMoreResultsError MUST be cleared before the empty-query early return.
      await act(async () => { root.render(createElement(Harness, { query: '' })); });
      expect(latest!.loadMoreResultsError).toBeUndefined();
      expect(latest!.isLoadingMoreResults).toBe(false);
      expect(latest!.isLoadingMoreSessions).toBe(false);
    } finally {
      await act(async () => { root.unmount(); });
      container.remove();
      globalThis.fetch = origFetch;
      window.setTimeout = origSetTimeout;
      window.clearTimeout = origClearTimeout;
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  test('C1-R25-4: sw.js push handler normalizes JSON null, primitive, and array payloads without throwing TypeError before event.waitUntil()', async () => {
    const swPath = resolve(import.meta.dir, '../../public/sw.js');
    const swSource = readFileSync(swPath, 'utf8');

    const listeners = new Map<string, (event: unknown) => void>();
    const shown: Array<{ title: string; options: Record<string, unknown> }> = [];

    const fakeSelf = {
      location: { origin: 'https://goodvibes.test' },
      addEventListener(type: string, fn: (event: unknown) => void) {
        listeners.set(type, fn);
      },
      skipWaiting() { return Promise.resolve(); },
      clients: {
        claim() { return Promise.resolve(); },
        matchAll: async () => [],
        openWindow: async () => undefined,
      },
      registration: {
        showNotification: async (title: string, options: Record<string, unknown>) => {
          shown.push({ title, options });
        },
        pushManager: { subscribe: async () => ({ toJSON: () => ({}) }) },
      },
    };

    const runSw = new Function('self', 'caches', 'fetch', swSource);
    runSw(fakeSelf, {}, () => Promise.resolve(new Response('')));

    const onPush = listeners.get('push');
    expect(typeof onPush).toBe('function');

    const dispatchPush = async (rawJson: unknown) => {
      const waitPromises: Promise<unknown>[] = [];
      onPush!({
        data: {
          json: () => rawJson,
          text: () => String(rawJson),
        },
        waitUntil(promise: Promise<unknown>) {
          waitPromises.push(promise);
        },
      });
      expect(waitPromises.length).toBe(1);
      await Promise.all(waitPromises);
    };

    // Valid JSON non-object payloads must never throw synchronously and must normalize to defaults.
    for (const nonObject of [null, 42, 'just a string', true, ['item-1', 'item-2']]) {
      shown.length = 0;
      await dispatchPush(nonObject);
      expect(shown.length).toBe(1);
      expect(shown[0]!.title).toBe('GoodVibes');
      expect(shown[0]!.options.body).toBe('');
      expect(shown[0]!.options.data).toEqual({});
    }

    // Payload with non-object/array `data` normalizes `data` to `{}`.
    shown.length = 0;
    await dispatchPush({ title: 'Notice', body: 'Hello', data: ['not-an-object'] });
    expect(shown[0]!.title).toBe('Notice');
    expect(shown[0]!.options.body).toBe('Hello');
    expect(shown[0]!.options.data).toEqual({});

    // Control: valid approval push payload preserves title, body, data, tag, and Allow/Deny actions.
    shown.length = 0;
    await dispatchPush({
      title: 'Approval needed',
      body: 'Approve deploy?',
      data: { kind: 'approval', approvalId: 'ap-99' },
    });
    expect(shown[0]!.title).toBe('Approval needed');
    expect(shown[0]!.options.body).toBe('Approve deploy?');
    expect(shown[0]!.options.tag).toBe('approval-ap-99');
    expect(shown[0]!.options.actions).toEqual([
      { action: 'approve', title: 'Allow' },
      { action: 'deny', title: 'Deny' },
    ]);
  });
});
