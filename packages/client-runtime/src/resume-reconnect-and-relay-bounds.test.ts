import { describe, expect, test } from 'bun:test';
import {
  GoodVibesClient,
  MultiRouteSelector,
  wrapWebSocketAsRelaySocket,
  type ClientRoute,
  type RelayTunnelConnection,
  type ResumeRaceTimer,
} from './index.ts';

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
});
