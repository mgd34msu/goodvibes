import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createInitialClientState,
  relayBase64UrlDecode,
  relayBase64UrlEncode,
  type GoodVibesClient,
} from '@goodvibes/client-runtime';
import {
  buildPreviewTunnelProtocols,
  buildPreviewTunnelWsUrl,
  extractPreviewTargetPort,
  openPreviewTunnelClient,
  resolvePreviewTunnelUrl,
} from '../lib/preview-tunnel-client.ts';
import {
  getSharedPhoneNodeExecutor,
  NOT_ALLOWED,
  parseDispatchEnvelope,
  resetSharedPhoneNodeExecutorForTests,
} from '../lib/phone-node.ts';
import {
  STEP_UP_ASSERTION_HEADER,
  callRpcWithStepUp,
  resolveStepUpRpcBinding,
} from '../lib/step-up-rpc.ts';
import { VoiceStreamClient, type VoiceRpcCaller } from '../lib/voice-stream-client.ts';
import { SignedOutGate } from '../app/SignedOutGate.tsx';
import { buildClusterMembershipNodes } from '../App.tsx';
import { ChatView } from './ChatView.tsx';
import { ClusterRoutesCard, fetchClusterNodeRoutes } from './InfraView.tsx';
import { InspectorPanels } from './InspectorPanels.tsx';
import {
  ConnectionGate,
  StepUpVerificationModal,
  extractStepUpPrompt,
  isStepUpRequiredError,
  requestWebAuthnStepUpAssertion,
} from './Overlays.tsx';

const noop = (): void => {};

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readonly url: string;
  readonly protocols: string | string[] | undefined;
  readonly sent: Array<string | Uint8Array | ArrayBuffer> = [];
  binaryType = 'blob';
  closedWith: { code?: number | undefined; reason?: string | undefined } | null = null;
  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (ev: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set<(ev: unknown) => void>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
    this.emit('close', { code: code ?? 1000, reason: reason ?? '' });
  }

  emit(type: string, ev: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(ev);
    }
  }
}

describe('PreviewTunnel client helper & InspectorPanels wiring', () => {
  test('buildPreviewTunnelWsUrl normalizes HTTP/WS origins, validates ports, and keeps tickets out of URLs', () => {
    expect(buildPreviewTunnelWsUrl('http://127.0.0.1:4878', 5173)).toBe(
      'ws://127.0.0.1:4878/api/preview/tunnel?port=5173',
    );
    expect(buildPreviewTunnelWsUrl('https://box.tailnet.ts.net/ws', 3000)).toBe(
      'wss://box.tailnet.ts.net/api/preview/tunnel?port=3000',
    );
    expect(buildPreviewTunnelWsUrl('http://127.0.0.1:4878', 8080, { host: '::1' })).toBe(
      'ws://127.0.0.1:4878/api/preview/tunnel?port=8080&host=%3A%3A1',
    );
    // Ticket passed as 3rd arg MUST NOT leak into URL query parameters
    const urlWithTicketArg = buildPreviewTunnelWsUrl('https://box.tailnet.ts.net', 5173, 'ephemeral-ticket-123');
    expect(urlWithTicketArg).toBe('wss://box.tailnet.ts.net/api/preview/tunnel?port=5173');
    expect(urlWithTicketArg).not.toContain('ephemeral-ticket-123');

    expect(buildPreviewTunnelProtocols('ephemeral-ticket-123')).toEqual([
      'goodvibes-v4',
      'gv-ticket.ephemeral-ticket-123',
    ]);
    expect(buildPreviewTunnelProtocols()).toEqual(['goodvibes-v4']);

    expect(() => buildPreviewTunnelWsUrl('http://127.0.0.1:4878', 0)).toThrow(/Invalid preview tunnel port/i);
    expect(() => buildPreviewTunnelWsUrl('http://127.0.0.1:4878', 70000)).toThrow(/Invalid preview tunnel port/i);
    expect(() => buildPreviewTunnelWsUrl('javascript:alert(1)', 3000)).toThrow(/Invalid daemon base URL/i);

    expect(extractPreviewTargetPort('http://localhost:5173/app')).toEqual({ port: 5173, host: '127.0.0.1', path: '/app' });
    expect(extractPreviewTargetPort('http://[::1]:4173/')).toEqual({ port: 4173, host: '::1' });
  });

  test('openPreviewTunnelClient negotiates gv-ticket subprotocol, streams data, probes HTTP, and closes cleanly', () => {
    FakeWebSocket.instances = [];
    const received: Array<Uint8Array | string> = [];
    let opened = false;
    const closedEvents: Array<{ code: number; reason: string }> = [];

    const handle = openPreviewTunnelClient(
      'ws://127.0.0.1:4878/api/preview/tunnel?port=5173',
      {
        onOpen: () => { opened = true; },
        onData: (chunk) => { received.push(chunk); },
        onClose: (code, reason) => { closedEvents.push({ code, reason }); },
      },
      {
        ticket: 'ws-ticket-xyz',
        webSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
      },
    );

    const ws = FakeWebSocket.instances[0]!;
    expect(ws.protocols).toEqual(['goodvibes-v4', 'gv-ticket.ws-ticket-xyz']);
    expect(handle.getState()).toBe('connecting');
    expect(handle.send('early')).toBe(false);

    ws.emit('open', {});
    expect(opened).toBe(true);
    expect(handle.getState()).toBe('open');

    expect(handle.probeHttp('/health')).toBe(true);
    expect(ws.sent[0]).toBe('GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
    expect(handle.getBytesSent()).toBeGreaterThan(0);

    const payloadBytes = new TextEncoder().encode('HTTP/1.1 200 OK\r\n\r\nok');
    ws.emit('message', { data: payloadBytes.buffer });
    expect(received.length).toBe(1);
    expect(handle.getBytesReceived()).toBe(payloadBytes.byteLength);

    handle.close(1000, 'done');
    expect(handle.getState()).toBe('closed');
    expect(closedEvents).toEqual([{ code: 1000, reason: 'done' }]);
  });

  test('InspectorPanels renders Tunnel Probe trigger when preview servers are discovered', () => {
    const fakeClient = {
      call: async () => ({}),
      getActiveRoute: () => ({ id: 'local', kind: 'loopback', url: 'ws://127.0.0.1:4878/ws' }),
    } as unknown as GoodVibesClient;
    const state = {
      ...createInitialClientState(),
      connection: 'connected' as const,
      previews: [
        {
          id: 'prev_5173',
          projectId: 'proj_1',
          port: 5173,
          url: 'http://127.0.0.1:5173',
          title: 'Vite Dev',
          alive: true,
          detectedAt: 1000,
        },
      ],
    };

    const html = renderToStaticMarkup(
      <InspectorPanels
        client={fakeClient}
        state={state}
        activeTab="preview"
        onSelectTab={noop}
        activeCwd="/tmp/repo"
        onClose={noop}
        onNotify={noop}
      />,
    );
    expect(html).toContain('Tunnel Probe');
    expect(html).toContain('Vite Dev');
  });
});

describe('VoiceStreamClient streaming capture, spoken turns, barge-in & fallback', () => {
  test('capture lifecycle calls voice.capture.start -> voice.capture.stop -> voice.transcribe and falls back cleanly on unknown RPC', async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const rpc: VoiceRpcCaller = {
      async call<T = unknown>(method: string, params?: unknown): Promise<T> {
        calls.push({ method, params });
        if (method === 'voice.capture.start') {
          return {
            captureId: 'vcap_42',
            spec: { backend: 'pw-record', sampleRate: 16000, channels: 1 },
          } as T;
        }
        if (method === 'voice.capture.stop') {
          return {
            durationMs: 1200,
            sampleCount: 19200,
            rms: 0.25,
            isSilent: false,
            noiseSuppressed: true,
            wavBase64: 'UklGRg==',
          } as T;
        }
        if (method === 'voice.transcribe') {
          return { text: 'hello from daemon mic' } as T;
        }
        if (method === 'voice.capture.status') {
          throw new Error('Unknown RPC method: voice.capture.status');
        }
        if (method === 'voice.capture.backends') {
          return { backends: [{ backend: 'pw-record', path: '/usr/bin/pw-record' }] } as T;
        }
        if (method === 'voice.capture.noiseSuppressionSupport') {
          return { supported: true } as T;
        }
        throw new Error(`Unexpected RPC: ${method}`);
      },
    };

    const client = new VoiceStreamClient(rpc);
    const started = await client.startCapture({ enableNoiseSuppression: true });
    expect(started).toEqual({
      mode: 'daemon',
      captureId: 'vcap_42',
      spec: { backend: 'pw-record', sampleRate: 16000, channels: 1 },
    });
    expect(client.getCaptureStatus()).toEqual({
      state: 'capturing',
      captureId: 'vcap_42',
      backend: 'pw-record',
      sampleRate: 16000,
    });

    const remoteStatus = await client.fetchCaptureStatus();
    expect(remoteStatus.noiseSuppressionSupported).toBe(true);
    expect(remoteStatus.availableBackends).toEqual([{ backend: 'pw-record', path: '/usr/bin/pw-record' }]);

    const transcribed = await client.stopCaptureAndTranscribe();
    expect(transcribed.text).toBe('hello from daemon mic');
    expect(client.getCaptureStatus().state).toBe('idle');
    expect(calls.map((c) => c.method)).toEqual([
      'voice.capture.start',
      'voice.capture.status',
      'voice.capture.backends',
      'voice.capture.noiseSuppressionSupport',
      'voice.capture.stop',
      'voice.transcribe',
    ]);

    // When mod-voice capture RPC is unavailable, startCapture gracefully returns mode: 'fallback'
    const fallbackClient = new VoiceStreamClient({
      async call() {
        throw new Error('Method not found: voice.capture.start');
      },
    });
    const fb = await fallbackClient.startCapture();
    expect(fb.mode).toBe('fallback');
  });

  test('spoken output streams via voice.spoken.*, supports barge-in interrupt, and falls back to batch voice.synthesize', async () => {
    const calledMethods: string[] = [];
    let localPlaybackStopped = 0;

    const streamingClient = new VoiceStreamClient(
      {
        async call<T = unknown>(method: string): Promise<T> {
          calledMethods.push(method);
          if (method === 'voice.spoken.start') return { sessionId: 'vsess_1' } as T;
          if (method === 'voice.spoken.push') return { queuedChunks: 2 } as T;
          if (method === 'voice.spoken.finish') {
            return {
              id: 'vsess_1',
              interrupted: false,
              chunks: [
                { index: 0, text: 'First sentence.', mimeType: 'audio/mpeg', audioBase64: 'QUFB' },
                { index: 1, text: 'Second sentence.', mimeType: 'audio/mpeg', audioBase64: 'QkJC' },
              ],
            } as T;
          }
          if (method === 'voice.spoken.interrupt') return { interrupted: true } as T;
          throw new Error(`Unexpected RPC: ${method}`);
        },
      },
      { onStopLocalPlayback: () => { localPlaybackStopped += 1; } },
    );

    const spokenRes = await streamingClient.speakText('First sentence. Second sentence.', { voice: 'alloy' });
    expect(spokenRes.mode).toBe('streaming');
    expect(spokenRes.chunks.length).toBe(2);
    expect(calledMethods).toEqual(['voice.spoken.start', 'voice.spoken.push', 'voice.spoken.finish']);

    // Start another spoken session, verify real voice.spoken.status, and trigger barge-in interrupt
    await streamingClient.startSpoken('alloy');
    expect(streamingClient.getSpokenStatus().state).toBe('speaking');
    const interrupted = await streamingClient.bargeInSpoken();
    expect(interrupted).toBe(true);
    expect(localPlaybackStopped).toBe(1);
    expect(streamingClient.getSpokenStatus().state).toBe('idle');
    expect(calledMethods).toContain('voice.spoken.interrupt');
    expect(calledMethods).not.toContain('voice.spoken.bargeIn');

    // Verify real voice.capture.status and voice.spoken.status RPCs work directly without phantom bargeIn fallback
    const statusCalls: string[] = [];
    const statusClient = new VoiceStreamClient({
      async call<T = unknown>(method: string): Promise<T> {
        statusCalls.push(method);
        if (method === 'voice.capture.status') {
          return {
            active: true,
            activeSessionId: 'vcap_live_1',
            backend: 'pw-record',
            noiseSuppressionSupported: true,
          } as T;
        }
        if (method === 'voice.spoken.status') {
          return {
            active: true,
            activeSessionId: 'vsess_live_1',
            chunkCount: 3,
            interrupted: false,
          } as T;
        }
        if (method === 'voice.spoken.start') return { sessionId: 'vsess_live_2' } as T;
        if (method === 'voice.spoken.interrupt') throw new Error('Method not found: voice.spoken.interrupt');
        throw new Error(`Unexpected RPC: ${method}`);
      },
    });
    const capStatus = await statusClient.fetchCaptureStatus();
    expect(capStatus.state).toBe('capturing');
    expect(capStatus.captureId).toBe('vcap_live_1');
    expect(capStatus.backend).toBe('pw-record');
    expect(capStatus.noiseSuppressionSupported).toBe(true);

    const spkStatus = await statusClient.fetchSpokenStatus();
    expect(spkStatus.state).toBe('speaking');
    expect(spkStatus.sessionId).toBe('vsess_live_1');
    expect(spkStatus.chunkCount).toBe(3);

    await statusClient.startSpoken('alloy');
    const missingInterrupt = await statusClient.bargeInSpoken();
    expect(missingInterrupt).toBe(false);
    expect(statusCalls).toEqual([
      'voice.capture.status',
      'voice.spoken.status',
      'voice.spoken.start',
      'voice.spoken.interrupt',
    ]);
    expect(statusCalls).not.toContain('voice.spoken.bargeIn');

    // Batch fallback when voice.spoken.start is unavailable
    const batchCalls: string[] = [];
    const batchFallbackClient = new VoiceStreamClient({
      async call<T = unknown>(method: string): Promise<T> {
        batchCalls.push(method);
        if (method === 'voice.spoken.start') throw new Error('Unknown RPC method: voice.spoken.start');
        if (method === 'voice.synthesize') {
          return { mimeType: 'audio/mpeg', audioBase64: 'Q0ND' } as T;
        }
        throw new Error(`Unexpected RPC: ${method}`);
      },
    });
    const batchRes = await batchFallbackClient.speakText('Fallback batch audio');
    expect(batchRes.mode).toBe('batch');
    expect(batchRes.chunks).toHaveLength(1);
    expect(batchRes.chunks[0]?.audioBase64).toBe('Q0ND');
    expect(batchCalls).toEqual(['voice.spoken.start', 'voice.synthesize']);

    // Verify ChatView renders cleanly with VoiceStreamClient wiring intact
    const chatHtml = renderToStaticMarkup(
      <ChatView
        client={null}
        state={createInitialClientState()}
        activeCwd="/tmp/repo"
        reasoningEffort="medium"
        onChangeReasoningEffort={noop}
        onSlashCommand={async () => false}
        onNotify={noop}
        onSelectSession={noop}
        onEnsureSession={async () => undefined}
        onOpenSettings={noop}
        onOpenInspectorTab={noop}
      />,
    );
    expect(chatHtml).toContain('aria-label="Speak your message"');
  });
});

describe('Cluster routes display, Relay auth tab, & WebAuthn step-up verification', () => {
  test('fetchClusterNodeRoutes queries cluster.routes first, falls back to cluster.listNodes, and degrades gracefully when mod-cluster is disabled', async () => {
    const routesRes = await fetchClusterNodeRoutes({
      async call<T = unknown>(method: string): Promise<T> {
        expect(method).toBe('cluster.routes');
        return {
          routes: [
            { id: 'r_local', nodeId: 'n1', label: 'Workstation', url: 'http://127.0.0.1:4878', kind: 'loopback', online: true, awake: true },
            { id: 'r_lan', nodeId: 'n2', label: 'Mac Studio', url: 'http://192.168.1.40:4878', kind: 'lan', online: true, powerState: 'keep-awake' },
            { id: 'r_ts', nodeId: 'n3', label: 'GPU Box', url: 'https://gpu.tailnet.ts.net', kind: 'tailnet', online: true, awake: true },
            { id: 'r_relay', nodeId: 'n4', label: 'Travel Laptop', url: 'wss://relay.example.test/ws', kind: 'relay', online: false, awake: false },
          ],
        } as T;
      },
    });
    expect(routesRes.available).toBe(true);
    expect(routesRes.source).toBe('cluster.routes');
    expect(routesRes.routes.map((r) => r.kind)).toEqual(['loopback', 'lan', 'tailnet', 'relay']);

    const cardHtml = renderToStaticMarkup(
      <ClusterRoutesCard routes={routesRes.routes} available={routesRes.available} />,
    );
    expect(cardHtml).toContain('Workstation');
    expect(cardHtml).toContain('loopback');
    expect(cardHtml).toContain('lan');
    expect(cardHtml).toContain('tailnet');
    expect(cardHtml).toContain('relay');
    expect(cardHtml).toContain('keep-awake');
    expect(cardHtml).toContain('asleep');

    // Fallback to cluster.listNodes when cluster.routes is not registered
    const fallbackRes = await fetchClusterNodeRoutes({
      async call<T = unknown>(method: string): Promise<T> {
        if (method === 'cluster.routes') throw new Error('Unknown RPC: cluster.routes');
        if (method === 'cluster.listNodes') {
          return {
            nodes: [
              { id: 'n_ts', label: 'Tailnet Worker', endpoint: 'https://worker.tailnet.ts.net', loadScore: 12, draining: false, online: true },
            ],
          } as T;
        }
        if (method === 'power.status') return { active: true } as T;
        throw new Error(`Unexpected: ${method}`);
      },
    });
    expect(fallbackRes.available).toBe(true);
    expect(fallbackRes.source).toBe('cluster.listNodes');
    expect(fallbackRes.routes[0]?.kind).toBe('tailnet');
    expect(fallbackRes.routes[0]?.powerState).toBe('awake');

    // Graceful degradation when mod-cluster is disabled
    const disabledRes = await fetchClusterNodeRoutes({
      async call() {
        throw new Error('Unknown RPC method: cluster');
      },
    });
    expect(disabledRes).toEqual({ available: false, source: 'disabled', routes: [] });
    const disabledHtml = renderToStaticMarkup(<ClusterRoutesCard routes={[]} available={false} />);
    expect(disabledHtml).toContain('mod-cluster');
  });

  test('ConnectionGate renders Relay mode alongside Direct & Pair Code, plus WebAuthn step-up trigger on STEP_UP_REQUIRED', () => {
    const disconnectedHtml = renderToStaticMarkup(
      <ConnectionGate
        connection="disconnected"
        lastError="428 STEP_UP_REQUIRED: Passkey required for relayed action"
        onReconnect={noop}
      />,
    );
    expect(disconnectedHtml).toContain('Direct');
    expect(disconnectedHtml).toContain('Pair Code');
    expect(disconnectedHtml).toContain('Relay');
    expect(disconnectedHtml).toContain('Passkey Step-Up Required');
    expect(disconnectedHtml).toContain('Verify with Passkey');
  });

  test('requestWebAuthnStepUpAssertion mints challenge, calls credentials.get, and encodes assertion cleanly', async () => {
    const errObj = {
      code: 'STEP_UP_REQUIRED',
      status: 428,
      message: 'Relayed approval requires WebAuthn passkey confirmation',
      refusalCode: 'missing-assertion',
      nextAction: 'Verify passkey',
      next: ['Call stepup.challenge.mint', 'Sign with registered passkey'],
    };
    expect(isStepUpRequiredError(errObj)).toBe(true);
    const prompt = extractStepUpPrompt(errObj, { method: 'WS', path: 'approval.resolve', sessionId: 'sess_1' });
    expect(prompt).not.toBeNull();
    expect(prompt?.path).toBe('approval.resolve');

    const modalHtml = renderToStaticMarkup(
      <StepUpVerificationModal
        open={true}
        prompt={prompt}
        client={null}
        onVerified={noop}
        onCancel={noop}
      />,
    );
    expect(modalHtml).toContain('Passkey Step-Up Verification');
    expect(modalHtml).toContain('approval.resolve');
    expect(modalHtml).toContain('Verify with Passkey');
    expect(modalHtml).toContain('missing-assertion');

    const mintedCalls: Array<{ method: string; params: unknown }> = [];
    const challengeB64Url = relayBase64UrlEncode(new Uint8Array([1, 2, 3, 4]));
    const allowCredB64Url = relayBase64UrlEncode(new Uint8Array([9, 8, 7]));

    const capturedRequestOptions: CredentialRequestOptions[] = [];
    const assertion = await requestWebAuthnStepUpAssertion({
      client: {
        async call<T = unknown>(method: string, params?: unknown): Promise<T> {
          mintedCalls.push({ method, params });
          return {
            challengeId: 'ch_test_1',
            challenge: challengeB64Url,
            rpId: 'goodvibes.test',
            allowCredentialIds: [allowCredB64Url],
            timeoutMs: 45_000,
          } as T;
        },
      },
      prompt: prompt!,
      credentialsGet: async (opts) => {
        capturedRequestOptions.push(opts);
        return {
          id: 'cred_pk_1',
          type: 'public-key',
          response: {
            clientDataJSON: new Uint8Array([11, 12]).buffer,
            authenticatorData: new Uint8Array([21, 22]).buffer,
            signature: new Uint8Array([31, 32]).buffer,
          },
        } as unknown as Credential;
      },
    });

    expect(mintedCalls).toEqual([
      {
        method: 'stepup.challenge.mint',
        params: { method: 'WS', path: 'approval.resolve', sessionId: 'sess_1' },
      },
    ]);
    expect(capturedRequestOptions[0]?.publicKey?.rpId).toBe('goodvibes.test');
    expect(capturedRequestOptions[0]?.publicKey?.userVerification).toBe('required');

    const decoded = JSON.parse(new TextDecoder().decode(relayBase64UrlDecode(assertion))) as Record<string, unknown>;
    expect(decoded['credentialId']).toBe('cred_pk_1');
    expect(decoded['clientDataJSONBase64Url']).toBe(relayBase64UrlEncode(new Uint8Array([11, 12])));
    expect(decoded['authenticatorDataBase64Url']).toBe(relayBase64UrlEncode(new Uint8Array([21, 22])));
    expect(decoded['signatureBase64Url']).toBe(relayBase64UrlEncode(new Uint8Array([31, 32])));
    expect(decoded['clientDataJSON']).toBeUndefined();
    expect(decoded['authenticatorData']).toBeUndefined();
    expect(decoded['signature']).toBeUndefined();
  });

  test('callRpcWithStepUp and resolveStepUpRpcBinding use transport-specific binding and headers across WS vs Relay/SSE', async () => {
    // WS transport: top-level `{ stepUpAssertion }` 3rd arg (NEVER mutating `params` with `_stepUpAssertion`)
    const wsCalls: Array<{ method: string; params: unknown; opts: unknown }> = [];
    const wsClient = {
      getActiveTransport: () => 'ws' as const,
      call: async <T = unknown>(method: string, params?: unknown, opts?: unknown): Promise<T> => {
        wsCalls.push({ method, params, opts });
        return { ok: true } as T;
      },
    };
    expect(resolveStepUpRpcBinding(wsClient, 'approval.resolve', 'sess_42')).toEqual({
      transport: 'ws',
      method: 'WS',
      path: 'approval.resolve',
      sessionId: 'sess_42',
    });
    await callRpcWithStepUp(
      wsClient,
      'approval.resolve',
      { approvalId: 'apr_1', approved: true, sessionId: 'sess_42' },
      'assertion_ws_1',
    );
    expect(wsCalls).toEqual([
      {
        method: 'approval.resolve',
        params: { approvalId: 'apr_1', approved: true, sessionId: 'sess_42' },
        opts: { stepUpAssertion: 'assertion_ws_1' },
      },
    ]);

    // Relay transport: POST /api/rpc/<method> + top-level stepUpAssertion & header (NOT params._stepUpAssertion)
    const relayFetches: Array<{ url: string; init: RequestInit }> = [];
    const relayClient = {
      getActiveTransport: () => 'relay' as const,
      getRelayTunnel: () => ({
        isConnected: true,
        activePipeId: 'pipe_1',
        transcriptHash: null,
        verificationCode: null,
        ping: async () => 1,
        request: async () => ({ status: 200, headers: {}, body: new Uint8Array() }),
        cancelRequest: async () => {},
        close: () => {},
        onClose: () => () => {},
        fetch: async (input: string | URL, init?: RequestInit): Promise<Response> => {
          relayFetches.push({ url: String(input), init: init ?? {} });
          return new Response(JSON.stringify({ ok: true, result: { resolved: true } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      }),
      call: async <T = unknown>(): Promise<T> => {
        throw new Error('should not call client.call when relay stepUpAssertion is provided');
      },
    };
    expect(resolveStepUpRpcBinding(relayClient, 'approval.resolve', 'sess_42')).toEqual({
      transport: 'relay',
      method: 'POST',
      path: '/api/rpc/approval.resolve',
      sessionId: 'sess_42',
    });
    const relayRes = await callRpcWithStepUp<{ resolved: boolean }>(
      relayClient,
      'approval.resolve',
      { approvalId: 'apr_1', approved: true, sessionId: 'sess_42' },
      'assertion_relay_1',
      { token: 'gv_tok_test' },
    );
    expect(relayRes).toEqual({ resolved: true });
    expect(relayFetches).toHaveLength(1);
    expect(relayFetches[0]?.url).toBe('/api/rpc');
    const relayHeaders = relayFetches[0]?.init.headers as Record<string, string>;
    expect(relayHeaders[STEP_UP_ASSERTION_HEADER]).toBe('assertion_relay_1');
    expect(relayHeaders['Authorization']).toBe('Bearer gv_tok_test');
    const relayBody = JSON.parse(String(relayFetches[0]?.init.body)) as {
      method: string;
      params: Record<string, unknown>;
      stepUpAssertion: string;
    };
    expect(relayBody.method).toBe('approval.resolve');
    expect(relayBody.stepUpAssertion).toBe('assertion_relay_1');
    expect(relayBody.params['sessionId']).toBe('sess_42');
    expect(relayBody.params['_stepUpAssertion']).toBeUndefined();
  });

  test('fetchClusterNodeRoutes surfaces top-level power status, ClusterRoutesCard renders power & Switch action, and buildClusterMembershipNodes builds pool entries', async () => {
    const res = await fetchClusterNodeRoutes({
      async call<T = unknown>(): Promise<T> {
        return {
          nodeId: 'local-host',
          routes: [
            { id: 'local-host', label: 'Local Daemon', url: 'http://127.0.0.1:4878', kind: 'local', online: true, draining: false },
            { id: 'peer-1', label: 'Studio Peer', url: 'https://studio.tailnet.ts.net', kind: 'tailnet', online: true, draining: false },
          ],
          power: {
            active: true,
            powerSource: 'battery',
            blockedByBattery: true,
            keepAwake: { enabled: true, held: false, state: 'paused', note: 'Paused on battery' },
          },
        } as T;
      },
    });
    expect(res.power?.powerSource).toBe('battery');
    expect(res.power?.blockedByBattery).toBe(true);
    expect(res.power?.label).toContain('Battery');

    const html = renderToStaticMarkup(
      <ClusterRoutesCard
        routes={res.routes}
        available={res.available}
        power={res.power}
        activeRouteUrl="http://127.0.0.1:4878"
        onConnectRoute={noop}
      />,
    );
    expect(html).toContain('Power: Battery');
    expect(html).toContain('Connected');
    expect(html).toContain('Switch');

    const membership = buildClusterMembershipNodes(res.routes);
    expect(membership).toHaveLength(2);
    expect(membership.find((m) => m.environmentId === 'peer-1')?.routes[0]?.url).toBe('wss://studio.tailnet.ts.net/ws');
  });

  test('resolvePreviewTunnelUrl emits /api/preview/http remotely (never WS-only /api/preview/tunnel) and uses relay-fetch over E2EE Relay', () => {
    const localClient = {
      getActiveTransport: () => 'ws' as const,
      getActiveRoute: () => ({ id: 'local', kind: 'loopback' as const, url: 'ws://127.0.0.1:4878/ws' }),
    };
    expect(resolvePreviewTunnelUrl(localClient, 'http://127.0.0.1:5173')).toEqual({
      url: 'http://127.0.0.1:5173',
      tunneled: false,
      mode: 'direct',
    });

    const tailnetClient = {
      getActiveTransport: () => 'ws' as const,
      getActiveRoute: () => ({
        id: 'ts',
        kind: 'tailnet' as const,
        url: 'wss://box.tailnet.ts.net/ws',
        httpBaseUrl: 'https://box.tailnet.ts.net',
      }),
      call: async () => ({}),
    } as unknown as GoodVibesClient;
    expect(resolvePreviewTunnelUrl(tailnetClient, 'http://127.0.0.1:5173/app')).toEqual({
      url: 'https://box.tailnet.ts.net/api/preview/http?port=5173&host=127.0.0.1&path=%2Fapp',
      tunneled: true,
      mode: 'http-proxy',
    });

    const relayClient = {
      getActiveTransport: () => 'relay' as const,
      getActiveRoute: () => ({ id: 'relay', kind: 'relay' as const, url: 'wss://relay.example/ws' }),
      call: async () => ({}),
    } as unknown as GoodVibesClient;
    expect(resolvePreviewTunnelUrl(relayClient, 'http://127.0.0.1:5173/app')).toEqual({
      url: '',
      tunneled: true,
      mode: 'relay-fetch',
      relayPath: '/api/preview/http?port=5173&host=127.0.0.1&path=%2Fapp',
    });
    expect(resolvePreviewTunnelUrl(relayClient, 'http://[::1]:4173')).toEqual({
      url: '',
      tunneled: true,
      mode: 'relay-fetch',
      relayPath: '/api/preview/http?port=4173&host=%3A%3A1',
    });

    const state = {
      ...createInitialClientState(),
      connection: 'connected' as const,
      previews: [
        {
          id: 'prev_5173',
          projectId: 'proj_1',
          port: 5173,
          url: 'http://127.0.0.1:5173',
          title: 'Remote Vite',
          alive: true,
          detectedAt: 1000,
        },
      ],
    };
    const tailnetHtml = renderToStaticMarkup(
      <InspectorPanels
        client={tailnetClient}
        state={state}
        activeTab="preview"
        onSelectTab={noop}
        activeCwd="/tmp/repo"
        onClose={noop}
        onNotify={noop}
      />,
    );
    expect(tailnetHtml).toContain('https://box.tailnet.ts.net/api/preview/http?port=5173&amp;host=127.0.0.1');
    expect(tailnetHtml).not.toContain('src="/api/preview/tunnel');

    const relayHtml = renderToStaticMarkup(
      <InspectorPanels
        client={relayClient}
        state={state}
        activeTab="preview"
        onSelectTab={noop}
        activeCwd="/tmp/repo"
        onClose={noop}
        onNotify={noop}
      />,
    );
    expect(relayHtml).toContain('data-preview-relay-mode="true"');
    expect(relayHtml).toContain('/api/preview/http?port=5173&amp;host=127.0.0.1');
    expect(relayHtml).not.toContain('/api/preview/tunnel');
  });

  test('VoiceStreamClient forwards provider option on voice.spoken.start', async () => {
    const startParams: unknown[] = [];
    const client = new VoiceStreamClient({
      async call<T = unknown>(method: string, params?: unknown): Promise<T> {
        if (method === 'voice.spoken.start') {
          startParams.push(params);
          return { sessionId: 'vsess_prov_1' } as T;
        }
        if (method === 'voice.spoken.push') return { queuedChunks: 1 } as T;
        if (method === 'voice.spoken.finish') {
          return {
            id: 'vsess_prov_1',
            interrupted: false,
            chunks: [{ index: 0, text: 'Hi', mimeType: 'audio/mpeg', audioBase64: 'QUFB' }],
          } as T;
        }
        throw new Error(`Unexpected RPC: ${method}`);
      },
    });
    const res = await client.speakText('Hi', { voice: 'nova', provider: 'openai' });
    expect(res.mode).toBe('streaming');
    expect(startParams).toEqual([{ voice: 'nova', provider: 'openai' }]);
  });

  test('SignedOutGate renders Relay connection tab with onReconnectRelay wired', () => {
    const html = renderToStaticMarkup(
      <SignedOutGate
        connection="disconnected"
        onDismissBlockedExternal={noop}
        onReconnect={noop}
        onReconnectRelay={noop}
      />,
    );
    expect(html).toContain('Signed out of GoodVibes');
    expect(html).toContain('Relay');
  });

  test('getSharedPhoneNodeExecutor returns a single shared instance whose grant revocation takes immediate effect and parses goodvibes:phone-command', async () => {
    resetSharedPhoneNodeExecutorForTests();
    const execA = getSharedPhoneNodeExecutor();
    const execB = getSharedPhoneNodeExecutor();
    expect(execA).toBe(execB);

    let notifications = 0;
    const unsub = execA.subscribe(() => { notifications += 1; });
    execB.setGrant('clipboard', 'allow');
    expect(execA.getGrants().clipboard).toBe('allow');
    expect(notifications).toBeGreaterThan(0);

    // Revoking on execB immediately blocks execution on execA
    execB.setGrant('clipboard', 'deny');
    expect(execA.getGrants().clipboard).toBe('deny');
    const denied = await execA.executeWork({ workId: 'wk_revoke_1', capability: 'clipboard' });
    expect(denied.status).toBe('failed');
    expect(denied.error).toBe(NOT_ALLOWED);
    unsub();

    const parsedSwMsg = parseDispatchEnvelope({
      type: 'goodvibes:phone-command',
      kind: 'phone.command',
      commandId: 'cmd_sw_9',
      deviceId: 'dev_9',
      command: 'clipboard',
    });
    expect(parsedSwMsg).toEqual({
      eventType: 'phone.command',
      workId: 'cmd_sw_9',
      rawCapability: 'clipboard',
      targetDeviceId: 'dev_9',
    });
    resetSharedPhoneNodeExecutorForTests();
  });
});
