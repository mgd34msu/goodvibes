import { describe, expect, test } from 'bun:test';
import {
  GoodVibesClient,
  MultiRouteSelector,
  type ClientRoute,
  type RelayTunnelConnection,
  type ResumeRaceTimer,
} from './index.ts';
import { wrapWebSocketAsRelaySocket } from './relay-tunnel.ts';

class FakeResumeTimer implements ResumeRaceTimer {
  private readonly callbacks = new Set<() => void>();

  schedule(_ms: number, fn: () => void): () => void {
    this.callbacks.add(fn);
    return () => {
      this.callbacks.delete(fn);
    };
  }

  fireAll(): void {
    for (const fn of [...this.callbacks]) {
      this.callbacks.delete(fn);
      fn();
    }
  }
}

class ControllableWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  static instances: ControllableWebSocket[] = [];
  static failUrls = new Set<string>();
  static autoOpenUrls = new Set<string>();

  readonly url: string;
  readonly protocols: string | string[] | undefined;
  readyState = ControllableWebSocket.CONNECTING;
  binaryType = 'arraybuffer';
  readonly sent: string[] = [];
  readonly closeCalls: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }> = [];
  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
    ControllableWebSocket.instances.push(this);

    if (ControllableWebSocket.failUrls.has(url)) {
      queueMicrotask(() => {
        if (this.readyState === ControllableWebSocket.CLOSED) return;
        this.readyState = ControllableWebSocket.CLOSED;
        this.emit('error', {});
        this.emit('close', { code: 1006, reason: 'connect-failed' });
      });
    } else if (ControllableWebSocket.autoOpenUrls.has(url)) {
      queueMicrotask(() => {
        if (this.readyState !== ControllableWebSocket.CONNECTING) return;
        this.readyState = ControllableWebSocket.OPEN;
        this.emit('open', {});
      });
    }
  }

  addEventListener(type: string, cb: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
  }

  removeEventListener(type: string, cb: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(cb);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    if (this.readyState === ControllableWebSocket.CLOSED) return;
    this.readyState = ControllableWebSocket.CLOSED;
    this.emit('close', { code: code ?? 1000, reason: reason ?? '' });
  }

  emit(type: string, ev: unknown): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const cb of [...set]) cb(ev);
  }
}

async function flushMicrotasks(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('GoodVibesClient resume/reconnect invariants and relay WebSocket adapter bounds', () => {
  test('wrapWebSocketAsRelaySocket enforces Blob size and pending queue bounds without decoding oversized Blobs', async () => {
    const ws = new ControllableWebSocket('wss://relay.example.test/ws');
    ws.readyState = ControllableWebSocket.OPEN;
    const closes: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }> = [];
    const received: Uint8Array[] = [];

    const relaySock = wrapWebSocketAsRelaySocket(ws as unknown as WebSocket, {
      maxBinaryFrameBytes: 1024,
      maxPendingFrames: 2,
      maxPendingBytes: 1500,
    });
    relaySock.onBinary((bytes) => received.push(bytes));
    relaySock.onClose((code, reason) => closes.push({ code, reason }));

    // 1. Oversized Blob MUST fail closed (1009) before calling arrayBuffer()
    let oversizedDecodeCalled = false;
    const oversizedBlob = new Blob([new Uint8Array(1025)]);
    oversizedBlob.arrayBuffer = async () => {
      oversizedDecodeCalled = true;
      return new ArrayBuffer(1025);
    };
    ws.emit('message', { data: oversizedBlob });

    expect(oversizedDecodeCalled).toBe(false);
    expect(closes[0]).toEqual({ code: 1009, reason: 'message-too-large' });
    expect(ws.closeCalls[0]).toEqual({ code: 1009, reason: 'message-too-large' });
    expect(received).toHaveLength(0);

    // 2. Pending Blob queue overflow MUST reject before arrayBuffer() on excess Blobs
    const ws2 = new ControllableWebSocket('wss://relay.example.test/ws');
    ws2.readyState = ControllableWebSocket.OPEN;
    const closes2: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }> = [];
    const relaySock2 = wrapWebSocketAsRelaySocket(ws2 as unknown as WebSocket, {
      maxBinaryFrameBytes: 1024,
      maxPendingFrames: 2,
      maxPendingBytes: 2048,
    });
    relaySock2.onClose((code, reason) => closes2.push({ code, reason }));

    let resolveBlob1!: (buf: ArrayBuffer) => void;
    const blob1 = new Blob([new Uint8Array(100)]);
    blob1.arrayBuffer = () => new Promise<ArrayBuffer>((res) => { resolveBlob1 = res; });

    const blob2 = new Blob([new Uint8Array(100)]);
    blob2.arrayBuffer = () => new Promise<ArrayBuffer>(() => {});

    let blob3DecodeCalled = false;
    const blob3 = new Blob([new Uint8Array(100)]);
    blob3.arrayBuffer = async () => {
      blob3DecodeCalled = true;
      return new ArrayBuffer(100);
    };

    ws2.emit('message', { data: blob1 });
    ws2.emit('message', { data: blob2 });
    expect(closes2).toHaveLength(0);
    ws2.emit('message', { data: blob3 });
    expect(blob3DecodeCalled).toBe(false);
    expect(closes2[0]).toEqual({ code: 1009, reason: 'recv-queue-overflow' });
    resolveBlob1(new ArrayBuffer(100));

    // 3. Oversized ArrayBuffer MUST fail closed (1009)
    const ws3 = new ControllableWebSocket('wss://relay.example.test/ws');
    ws3.readyState = ControllableWebSocket.OPEN;
    const closes3: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }> = [];
    const relaySock3 = wrapWebSocketAsRelaySocket(ws3 as unknown as WebSocket, {
      maxBinaryFrameBytes: 512,
    });
    relaySock3.onClose((code, reason) => closes3.push({ code, reason }));
    ws3.emit('message', { data: new ArrayBuffer(513) });
    expect(closes3[0]).toEqual({ code: 1009, reason: 'message-too-large' });
  });

  test('GoodVibesClient.resume() re-arms auto-reconnect after transient failure instead of permanently killing reconnect loop', async () => {
    ControllableWebSocket.instances = [];
    ControllableWebSocket.failUrls = new Set();
    ControllableWebSocket.autoOpenUrls = new Set(['ws://127.0.0.1:4701/ws']);

    const route: ClientRoute = { id: 'local_1', kind: 'loopback', url: 'ws://127.0.0.1:4701/ws', primary: true };
    const client = new GoodVibesClient({
      routes: [route],
      reconnect: true,
      maxReconnectDelayMs: 5,
      webSocketImpl: ControllableWebSocket as unknown as typeof WebSocket,
    });

    await client.connect();
    expect(client.getState().connection).toBe('connected');

    // Drop the active socket -> client enters 'reconnecting' with an active backoff timer
    ControllableWebSocket.autoOpenUrls.clear();
    ControllableWebSocket.failUrls.add('ws://127.0.0.1:4701/ws');
    ControllableWebSocket.instances[0]!.close(1006, 'network-drop');
    expect(client.getState().connection).toBe('reconnecting');

    // Trigger resume() while network is still down -> raceResumeConnection rejects
    const resumeTimer = new FakeResumeTimer();
    const resumeP = client.resume({ resumeReplacementAfterMs: 10, timer: resumeTimer });
    await flushMicrotasks();
    resumeTimer.fireAll();
    await expect(resumeP).rejects.toThrow();

    // Auto-reconnect MUST still be armed ('reconnecting', NOT wedged with no timer)
    expect(client.getState().connection).toBe('reconnecting');

    // Network recovers -> the re-armed reconnect timer connects automatically!
    ControllableWebSocket.failUrls.clear();
    ControllableWebSocket.autoOpenUrls.add('ws://127.0.0.1:4701/ws');

    await new Promise<void>((resolve, reject) => {
      const unsub = client.subscribeState((st) => {
        if (st.connection === 'connected') {
          unsub();
          resolve();
        }
      });
      if (client.getState().connection === 'connected') {
        unsub();
        resolve();
      }
      const guard = setTimeout(() => {
        unsub();
        reject(new Error(`Client never auto-reconnected (state=${client.getState().connection})`));
      }, 1500);
      (guard as unknown as { unref?: () => void }).unref?.();
    });

    expect(client.getState().connection).toBe('connected');
    client.disconnect();
  });

  test('GoodVibesClient.resume() re-arms auto-reconnect when replacement relay SSE adoption fails', async () => {
    let dialCount = 0;
    let sseShouldSucceed = false;

    const makeTunnel = (): RelayTunnelConnection => ({
      isConnected: true,
      activePipeId: `pipe_${dialCount}`,
      transcriptHash: new Uint8Array(32),
      verificationCode: { numericCode: '123456', hexFingerprint: '0000-0000-0000-0000', words: ['a', 'b', 'c', 'd'] },
      ping: async () => 1,
      request: async () => ({ status: 200, headers: {}, body: new Uint8Array() }),
      cancelRequest: async () => {},
      fetch: async () => {
        if (!sseShouldSucceed) {
          return new Response('transient 503', { status: 503 });
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(': keepalive\n\n'));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
      close: () => {},
      onClose: () => () => {},
    });

    const relaySelector = new MultiRouteSelector();
    const relayRoute: ClientRoute = {
      id: 'rel_adopt',
      kind: 'relay',
      url: 'wss://relay.example.test/ws',
      relay: { rendezvousId: 'rid_adopt_retry', daemonStaticPub: new Uint8Array(65).fill(4) },
    };
    relaySelector.setRoutes([relayRoute]);

    const client = new GoodVibesClient({
      routeSelector: relaySelector,
      reconnect: true,
      maxReconnectDelayMs: 5,
      relay: {
        dialer: {
          dial: async () => {
            dialCount += 1;
            return makeTunnel();
          },
        },
      },
    });

    const resumeTimer = new FakeResumeTimer();
    const resumeP = client.resume({ resumeReplacementAfterMs: 10, timer: resumeTimer });
    await flushMicrotasks();
    resumeTimer.fireAll();
    await expect(resumeP).rejects.toThrow(/SSE connection failed \(503\)/);

    // Must be re-armed in 'reconnecting', NOT permanently 'disconnected'
    expect(client.getState().connection).toBe('reconnecting');

    sseShouldSucceed = true;
    await new Promise<void>((resolve, reject) => {
      const unsub = client.subscribeState((st) => {
        if (st.connection === 'connected') {
          unsub();
          resolve();
        }
      });
      if (client.getState().connection === 'connected') {
        unsub();
        resolve();
      }
      const guard = setTimeout(() => {
        unsub();
        reject(new Error(`Relay client never auto-reconnected (state=${client.getState().connection})`));
      }, 1500);
      (guard as unknown as { unref?: () => void }).unref?.();
    });

    expect(dialCount).toBeGreaterThanOrEqual(2);
    expect(client.getState().connection).toBe('connected');
    client.disconnect();
  });

  test('GoodVibesClient.setRoutes(..., { reconnect: true }) re-arms auto-reconnect on transient dial failure while keeping boundEndpointKeys strict', async () => {
    ControllableWebSocket.instances = [];
    ControllableWebSocket.failUrls = new Set(['ws://127.0.0.1:4712/ws']);
    ControllableWebSocket.autoOpenUrls = new Set(['ws://127.0.0.1:4711/ws']);

    const routeA: ClientRoute = { id: 'r_a', kind: 'loopback', url: 'ws://127.0.0.1:4711/ws', primary: true };
    const routeB: ClientRoute = { id: 'r_b', kind: 'lan', url: 'ws://127.0.0.1:4712/ws' };

    const client = new GoodVibesClient({
      routes: [routeA, routeB],
      token: 'secret-token-for-host',
      reconnect: true,
      maxReconnectDelayMs: 5,
      webSocketImpl: ControllableWebSocket as unknown as typeof WebSocket,
    });

    await client.connect();
    expect(client.getState().connection).toBe('connected');
    expect(client.getAuthToken()).toBe('secret-token-for-host');

    // Switch to already-bound routeB with { reconnect: true } while routeB is transiently failing
    client.setRoutes([routeB], { reconnect: true });
    await flushMicrotasks();

    // Token stays bound for same host's bound route, and client enters 'reconnecting' (not stuck 'disconnected')
    expect(client.getAuthToken()).toBe('secret-token-for-host');
    expect(client.getState().connection).toBe('reconnecting');

    // Route B recovers -> auto-reconnect brings it online!
    ControllableWebSocket.failUrls.clear();
    ControllableWebSocket.autoOpenUrls.add('ws://127.0.0.1:4712/ws');

    await new Promise<void>((resolve, reject) => {
      const unsub = client.subscribeState((st) => {
        if (st.connection === 'connected') {
          unsub();
          resolve();
        }
      });
      if (client.getState().connection === 'connected') {
        unsub();
        resolve();
      }
      const guard = setTimeout(() => {
        unsub();
        reject(new Error(`setRoutes reconnect never recovered (state=${client.getState().connection})`));
      }, 1500);
      (guard as unknown as { unref?: () => void }).unref?.();
    });
    expect(client.getState().connection).toBe('connected');

    // Foreign unbound endpoint MUST still fail closed and wipe bearer token immediately
    const foreignRoute: ClientRoute = { id: 'foreign', kind: 'lan', url: 'ws://10.0.0.99:4799/ws', primary: true };
    client.setRoutes([foreignRoute], { reconnect: true });
    expect(client.getAuthToken()).toBeUndefined();
    expect(client.getState().connection).toBe('disconnected');
    client.disconnect();
  });

  test('GoodVibesClient.resume() settles pending connect() openReject when aborting in-flight browser pre-auth', async () => {
    ControllableWebSocket.instances = [];
    ControllableWebSocket.failUrls = new Set(['ws://127.0.0.1:4720/ws']);
    ControllableWebSocket.autoOpenUrls = new Set();

    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { location: { origin: 'http://127.0.0.1:9999' } };
    try {
      let preAuthStartedResolve!: () => void;
      const preAuthStarted = new Promise<void>((res) => { preAuthStartedResolve = res; });

      // Simulate a hung /api/ws-ticket fetch that ignores AbortSignal to verify immediate settlement
      const hangingFetch = async (): Promise<Response> => {
        preAuthStartedResolve();
        return new Promise<Response>(() => {});
      };

      const route: ClientRoute = {
        id: 'browser_preauth',
        kind: 'loopback',
        url: 'ws://127.0.0.1:4720/ws',
        httpBaseUrl: 'http://127.0.0.1:4720',
        primary: true,
      };
      const client = new GoodVibesClient({
        routes: [route],
        token: 'browser-bearer-token',
        reconnect: false,
        rpcTimeoutMs: 0,
        fetchImpl: hangingFetch as unknown as typeof fetch,
        webSocketImpl: ControllableWebSocket as unknown as typeof WebSocket,
      });

      const connectP = client.connect();
      await preAuthStarted;

      // resume() runs while openSocket() is blocked in prepareBrowserWsProtocols() and fails
      const resumeTimer = new FakeResumeTimer();
      const resumeP = client.resume({ resumeReplacementAfterMs: 10, timer: resumeTimer });

      // The original connect() promise MUST reject promptly instead of hanging forever!
      await expect(connectP).rejects.toThrow(/Superseded by resume\(\)/i);

      // Abort resume() cleanly so test exits immediately
      client.disconnect();
      await expect(resumeP).rejects.toThrow();
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });

  test('wrapWebSocketAsRelaySocket replays close to late onClose() listeners after immediate close or already-CLOSED socket', () => {
    // 1. Socket closes immediately after wrap, before onClose() is registered
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    const immediateCloseWs = {
      readyState: WebSocket.OPEN as number,
      binaryType: 'arraybuffer',
      addEventListener: (type: string, cb: (ev: unknown) => void) => {
        let set = listeners.get(type);
        if (!set) { set = new Set(); listeners.set(type, set); }
        set.add(cb);
      },
      send: () => {},
      close: () => { immediateCloseWs.readyState = WebSocket.CLOSED; },
    };
    const wrapped = wrapWebSocketAsRelaySocket(immediateCloseWs as unknown as WebSocket);
    immediateCloseWs.readyState = WebSocket.CLOSED;
    for (const cb of listeners.get('close') ?? []) {
      cb({ code: 1006, reason: 'immediate-drop' });
    }
    const lateSeen: Array<{ code?: number; reason?: string }> = [];
    wrapped.onClose((code, reason) => {
      lateSeen.push({
        ...(code !== undefined ? { code } : {}),
        ...(reason !== undefined ? { reason } : {}),
      });
    });
    expect(lateSeen).toEqual([{ code: 1006, reason: 'immediate-drop' }]);

    // 2. Socket is already CLOSED at wrap time
    const alreadyClosedWs = {
      readyState: WebSocket.CLOSED,
      binaryType: 'arraybuffer',
      addEventListener: () => {},
      send: () => {},
      close: () => {},
    };
    const wrappedClosed = wrapWebSocketAsRelaySocket(alreadyClosedWs as unknown as WebSocket);
    let closedReplayCount = 0;
    wrappedClosed.onClose((code) => {
      closedReplayCount += 1;
      expect(code).toBe(1006);
    });
    expect(closedReplayCount).toBe(1);
  });

  test('GoodVibesClient.resume() fails fast on half-open Relay tunnel when replacement routes fail, tears down dead tunnel, and arms reconnect', async () => {
    let tunnelClosedReason: string | null = null;
    let dialCount = 0;
    const relayRoute: ClientRoute = {
      id: 'relay-1',
      kind: 'relay',
      url: 'wss://relay.example.test/ws',
      primary: true,
      relay: {
        rendezvousId: 'rid_test_halfopen',
        daemonStaticPub: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      },
    };
    const fakeTunnel: RelayTunnelConnection = {
      get isConnected() { return tunnelClosedReason === null; },
      activePipeId: 'pipe-halfopen',
      transcriptHash: null,
      verificationCode: null,
      request: async () => ({ status: 200, headers: {}, body: new Uint8Array() }),
      cancelRequest: async () => {},
      fetch: async () => {
        // Long-lived open SSE response stream that stays open until aborted
        return new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
      ping: () => new Promise<number>(() => {}), // Blackholed half-open TCP socket: never resolves!
      close: (reason?: string) => { tunnelClosedReason = reason ?? 'closed'; },
      onClose: () => () => {},
    };

    const client = new GoodVibesClient({
      routes: [relayRoute],
      reconnect: true,
      maxReconnectDelayMs: 60_000,
      rpcTimeoutMs: 0,
      relay: {
        dialer: {
          dial: async () => {
            dialCount += 1;
            if (dialCount === 1) return fakeTunnel;
            throw new Error('network unreachable');
          },
        },
      },
    });

    await client.connect();
    expect(client.getState().connection).toBe('connected');

    const resumeTimer = new FakeResumeTimer();
    const resumeP = client.resume({ resumeReplacementAfterMs: 10, timer: resumeTimer });
    // Fire the 10ms replacement timer -> replacement dial fails immediately while half-open ping is still within existingProbeTimeoutMs
    resumeTimer.fireAll();
    await flushMicrotasks();
    expect(tunnelClosedReason).toBeNull();
    // Fire the existingProbeTimeoutMs deadline -> half-open ping MUST now be aborted and torn down cleanly!
    resumeTimer.fireAll();
    await expect(resumeP).rejects.toThrow(/All resume connection probes and replacement routes failed/i);

    // Dead tunnel was torn down and reconnect backoff is armed (not stuck in 'connected'!)
    expect(tunnelClosedReason).not.toBeNull();
    expect(client.getState().connection).toBe('reconnecting');
    client.disconnect();
  });

  test('GoodVibesClient.resume() tears down confirmed-dead half-open SSE transport and schedules reconnect, while preserving live transport on external abort', async () => {
    let healthShouldFail = false;
    let sseOpenCount = 0;
    let sseAborted = false;

    const sseRoute: ClientRoute = {
      id: 'sse-1',
      kind: 'loopback',
      url: 'http://127.0.0.1:4731/api/events',
      httpBaseUrl: 'http://127.0.0.1:4731',
      primary: true,
    };

    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/health')) {
        if (healthShouldFail) {
          throw new Error('network down');
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      sseOpenCount += 1;
      if (sseOpenCount > 1) {
        throw new Error('sse replacement dial failed');
      }
      init?.signal?.addEventListener('abort', () => { sseAborted = true; });
      return new Response(new ReadableStream({ start() {} }), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;

    const client = new GoodVibesClient({
      routes: [sseRoute],
      transport: 'sse',
      reconnect: true,
      maxReconnectDelayMs: 60_000,
      rpcTimeoutMs: 0,
      fetchImpl,
    });

    await client.connect();
    expect(client.getState().connection).toBe('connected');

    // 1. External caller abort MUST NOT tear down the live SSE transport
    const externalAbort = new AbortController();
    externalAbort.abort(new Error('caller cancelled'));
    await expect(client.resume({ signal: externalAbort.signal })).rejects.toThrow(/caller cancelled/i);
    expect(sseAborted).toBe(false);
    expect(client.getState().connection).toBe('connected');

    // 2. Confirmed-dead half-open SSE wake probe + failed replacement MUST tear down dead SSE and arm reconnect
    healthShouldFail = true;
    const resumeTimer = new FakeResumeTimer();
    const resumeP = client.resume({ resumeReplacementAfterMs: 10, timer: resumeTimer });
    await expect(resumeP).rejects.toThrow(/All resume connection probes and replacement routes failed/i);
    expect(sseAborted).toBe(true);
    expect(client.getState().connection).toBe('reconnecting');

    client.disconnect();
  });

  test('GoodVibesClient.resume() bounds hanging WS probe with existingProbeTimeoutMs when replacement dialers are absent or slow', async () => {
    ControllableWebSocket.instances = [];
    ControllableWebSocket.failUrls = new Set();
    ControllableWebSocket.autoOpenUrls = new Set(['ws://127.0.0.1:4732/ws']);

    const wsRoute: ClientRoute = {
      id: 'ws-halfopen',
      kind: 'loopback',
      url: 'ws://127.0.0.1:4732/ws',
      primary: true,
    };
    const client = new GoodVibesClient({
      routes: [wsRoute],
      transport: 'ws',
      reconnect: true,
      maxReconnectDelayMs: 60_000,
      heartbeatIntervalMs: 0,
      rpcTimeoutMs: 0,
      webSocketImpl: ControllableWebSocket as unknown as typeof WebSocket,
    });
    await client.connect();
    expect(client.getState().connection).toBe('connected');
    const firstWs = ControllableWebSocket.instances[0]!;

    // Replacement route fails quickly; first WS ignores ping completely
    ControllableWebSocket.autoOpenUrls = new Set();
    ControllableWebSocket.failUrls = new Set(['ws://127.0.0.1:4732/ws']);

    const resumeTimer = new FakeResumeTimer();
    const resumeP = client.resume({
      resumeReplacementAfterMs: 150,
      existingProbeTimeoutMs: 500,
      timer: resumeTimer,
    });
    // Fire 150ms replacement timer -> replacement route fails fast, probe remains alive within 500ms budget
    resumeTimer.fireAll();
    await flushMicrotasks();
    expect(firstWs.closeCalls.length).toBe(0);
    // Fire remaining 350ms existingProbeTimeoutMs deadline -> hanging probe is aborted and socket closed
    resumeTimer.fireAll();
    await expect(resumeP).rejects.toThrow(/All resume connection probes and replacement routes failed/i);
    expect(firstWs.closeCalls.length).toBeGreaterThanOrEqual(1);
    expect(client.getState().connection).toBe('reconnecting');
    client.disconnect();
  });

  test('GoodVibesClient.resume() keeps healthy 250ms-RTT existing WS alive when backup replacement routes fail fast at 155ms', async () => {
    ControllableWebSocket.instances = [];
    ControllableWebSocket.failUrls = new Set();
    ControllableWebSocket.autoOpenUrls = new Set(['ws://127.0.0.1:4733/ws']);

    const primaryRoute: ClientRoute = {
      id: 'ws-healthy-250ms',
      kind: 'loopback',
      url: 'ws://127.0.0.1:4733/ws',
      primary: true,
    };
    const backupRoute: ClientRoute = {
      id: 'lan-backup-down',
      kind: 'lan',
      url: 'ws://192.168.1.200:4733/ws',
    };
    const client = new GoodVibesClient({
      routes: [primaryRoute, backupRoute],
      transport: 'ws',
      reconnect: true,
      maxReconnectDelayMs: 60_000,
      heartbeatIntervalMs: 0,
      rpcTimeoutMs: 0,
      webSocketImpl: ControllableWebSocket as unknown as typeof WebSocket,
    });
    await client.connect();
    expect(client.getState().connection).toBe('connected');
    const firstWs = ControllableWebSocket.instances[0]!;

    // All replacement routes fail immediately once launched at 150ms
    ControllableWebSocket.autoOpenUrls = new Set();
    ControllableWebSocket.failUrls = new Set(['ws://127.0.0.1:4733/ws', 'ws://192.168.1.200:4733/ws']);

    const resumeTimer = new FakeResumeTimer();
    const resumeP = client.resume({
      resumeReplacementAfterMs: 150,
      existingProbeTimeoutMs: 5000,
      timer: resumeTimer,
    });

    // At 150ms, replacement dialers start and reject in 5ms -> existing probe MUST NOT be aborted!
    resumeTimer.fireAll();
    await flushMicrotasks();
    expect(firstWs.closeCalls.length).toBe(0);

    // At 250ms (well before 5000ms existingProbeTimeoutMs), existing WS replies with pong -> wins!
    firstWs.emit('message', { data: JSON.stringify({ kind: 'pong', ts: Date.now() }) });
    const winner = await resumeP;
    expect(winner?.id).toBe('ws-healthy-250ms');
    expect(firstWs.closeCalls.length).toBe(0);
    expect(client.getState().connection).toBe('connected');
    client.disconnect();
  });
});
