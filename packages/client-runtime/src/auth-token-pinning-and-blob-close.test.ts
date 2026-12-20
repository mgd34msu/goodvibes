import { describe, expect, test } from 'bun:test';
import { GoodVibesClient, MultiRouteSelector, type ClientRoute } from './index.ts';
import { wrapWebSocketAsRelaySocket } from './relay-client.ts';

type WsListener = (ev: unknown) => void;

class StubWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readyState = StubWebSocket.OPEN;
  private readonly listeners = new Map<string, Set<WsListener>>();
  readonly closeCalls: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }> = [];

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, fn: WsListener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: WsListener): void {
    this.listeners.get(type)?.delete(fn);
  }

  emit(type: string, ev: unknown = {}): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(ev);
    }
  }

  send(_data: string | Uint8Array): void {}

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.readyState = StubWebSocket.CLOSED;
    this.emit('close', { code: code ?? 1000, reason: reason ?? '' });
  }
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('GoodVibesClient auth token pinning and relay Blob close safety', () => {
  test('getAuthToken() enforces boundEndpointKeys when a shared MultiRouteSelector is retargeted to an unbound host', async () => {
    const selector = new MultiRouteSelector();
    const boundRoute: ClientRoute = {
      id: 'local_bound',
      kind: 'loopback',
      url: 'ws://127.0.0.1:4791/ws',
      httpBaseUrl: 'http://127.0.0.1:4791',
      primary: true,
    };
    const foreignRoute: ClientRoute = {
      id: 'foreign_host',
      kind: 'lan',
      url: 'ws://10.99.0.55:4791/ws',
      httpBaseUrl: 'http://10.99.0.55:4791',
      primary: true,
    };
    selector.setRoutes([boundRoute], 'default');

    const seenSockets: StubWebSocket[] = [];
    class AutoOpenWs extends StubWebSocket {
      constructor(url: string) {
        super(url);
        seenSockets.push(this);
        queueMicrotask(() => {
          this.readyState = StubWebSocket.OPEN;
          this.emit('open');
        });
      }
    }

    const client = new GoodVibesClient({
      routeSelector: selector,
      token: '  tok_pinned_bound_host  ',
      reconnect: false,
      webSocketImpl: AutoOpenWs as unknown as typeof WebSocket,
    });

    // Bound initial route returns trimmed bearer token
    expect(client.getAuthToken()).toBe('tok_pinned_bound_host');

    // Mutate the shared MultiRouteSelector directly (bypassing client.setRoutes) to an unbound foreign host
    selector.setRoutes([foreignRoute], 'default');
    await client.connect();

    expect(client.getActiveRoute()?.url).toBe(foreignRoute.url);
    // getAuthToken() MUST fail closed for the unbound active route
    expect(client.getAuthToken()).toBeUndefined();

    // Unbindable initial route (empty boundEndpointKeys) also fails closed immediately
    const unbindableClient = new GoodVibesClient({
      routes: [{ id: 'bad', kind: 'lan', url: 'not-a-valid-url', primary: true }],
      token: 'tok_must_not_expose',
      reconnect: false,
      webSocketImpl: AutoOpenWs as unknown as typeof WebSocket,
    });
    expect(unbindableClient.getAuthToken()).toBeUndefined();

    client.dispose();
    unbindableClient.dispose();
  });

  test('wrapWebSocketAsRelaySocket suppresses unhandled rejections for queued Blobs rejecting after socket close', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const ws = new StubWebSocket('wss://relay.example.test/ws');
      const closes: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }> = [];
      const relaySock = wrapWebSocketAsRelaySocket(ws as unknown as WebSocket);
      relaySock.onClose((code, reason) => closes.push({ code, reason }));

      let resolveFirst!: (buf: ArrayBuffer) => void;
      let rejectSecond!: (err: Error) => void;

      const blob1 = new Blob([new Uint8Array(8)]);
      blob1.arrayBuffer = () => new Promise<ArrayBuffer>((res) => { resolveFirst = res; });

      const blob2 = new Blob([new Uint8Array(8)]);
      blob2.arrayBuffer = () => new Promise<ArrayBuffer>((_res, rej) => { rejectSecond = rej; });

      ws.emit('message', { data: blob1 });
      ws.emit('message', { data: blob2 });

      // Close the socket BEFORE blob1 finishes and BEFORE blob2 rejects
      relaySock.close(1000, 'client-shutdown');
      rejectSecond(new Error('blob2 decode aborted after close'));
      resolveFirst(new ArrayBuffer(8));

      await flushMicrotasks(12);
      expect(unhandled).toHaveLength(0);
      expect(closes[0]).toEqual({ code: 1000, reason: 'client-shutdown' });

      // Synchronous arrayBuffer() throw also fails closed cleanly without unhandled rejection
      const ws2 = new StubWebSocket('wss://relay.example.test/ws');
      const closes2: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }> = [];
      const relaySock2 = wrapWebSocketAsRelaySocket(ws2 as unknown as WebSocket);
      relaySock2.onClose((code, reason) => closes2.push({ code, reason }));

      const syncThrowBlob = new Blob([new Uint8Array(8)]);
      syncThrowBlob.arrayBuffer = () => {
        throw new Error('sync blob decode failure');
      };
      ws2.emit('message', { data: syncThrowBlob });
      await flushMicrotasks();

      expect(closes2[0]).toEqual({ code: 1002, reason: 'blob-decode-failed' });
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
