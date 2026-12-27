import { describe, expect, test } from 'bun:test';
import {
  GoodVibesClient,
  MultiEnvironmentConnectionPool,
  MultiRouteSelector,
  endSignIn,
} from './index.ts';

type WsListener = (ev: { data?: string }) => void;

class ControlledWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = ControlledWebSocket.CONNECTING;
  readonly sent: string[] = [];
  closed = false;
  throwOnSend: Error | null = null;
  readonly initOpts: unknown;
  private readonly listeners = new Map<string, WsListener[]>();

  constructor(readonly url: string, initOpts?: unknown) {
    this.initOpts = initOpts;
  }

  addEventListener(type: string, fn: WsListener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  send(data: string): void {
    if (this.throwOnSend) {
      throw this.throwOnSend;
    }
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = ControlledWebSocket.CLOSED;
  }

  emit(type: string, ev: { data?: string } = {}): void {
    if (type === 'open') {
      this.readyState = ControlledWebSocket.OPEN;
    } else if (type === 'close') {
      this.readyState = ControlledWebSocket.CLOSED;
    }
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(ev);
    }
  }
}

function makeFakeWebSocketCtor(
  onCreate: (sock: ControlledWebSocket) => void,
): typeof WebSocket {
  return class extends ControlledWebSocket {
    constructor(url: string, initOpts?: unknown) {
      super(url, initOpts);
      onCreate(this);
    }
  } as unknown as typeof WebSocket;
}

describe('client-runtime logout credential wipe, WS open guards, and route pool cleanup', () => {
  test('logout() immediately wipes in-memory authToken, relayOptions, and boundEndpointKeys while sending captured Authorization header', async () => {
    const capturedLogoutHeaders: Array<string | null> = [];
    const sockets: ControlledWebSocket[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/logout')) capturedLogoutHeaders.push(new Headers(init?.headers).get('Authorization'));
      return Response.json({ ok: true, result: { pong: true } });
    }) as typeof fetch;

    const client = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4878/ws',
      httpBaseUrl: 'http://127.0.0.1:4878',
      token: 'secret-live-token-xyz',
      relay: {
        relayUrl: 'wss://relay.example.test/ws',
        rendezvousId: 'rid_test_1',
        daemonStaticPub: 'pub_test_1',
        relayCode: 'gvrc_secret_code',
      },
      reconnect: false,
      webSocketImpl: makeFakeWebSocketCtor((s) => { sockets.push(s); }),
      fetchImpl,
    });

    const connectP = client.connect();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.initOpts).toEqual({ headers: { Authorization: 'Bearer secret-live-token-xyz' } });
    sockets[0]!.emit('open');
    await connectP;
    expect(client.getAuthToken()).toBe('secret-live-token-xyz');

    const signIn = client.logout();
    // Wiped before the service is told
    expect(client.getAuthToken()).toBeUndefined();
    expect(await endSignIn(signIn!, { fetchImpl })).toBe(true);

    expect(capturedLogoutHeaders).toEqual(['Bearer secret-live-token-xyz']);

    // Reconnecting after logout must NOT pass the old bearer token to WebSocket
    const reconnectP = client.connect();
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.initOpts).toBeUndefined();
    sockets[1]!.emit('open');
    await reconnectP;
    client.dispose();
  });

  test('attachSocket open handler handles synchronous listener disconnect() and synchronous ws.send() throw without uncaught errors or hung connect()', async () => {
    // 1. State listener synchronously calls disconnect() upon connection === 'connected'
    const sockets1: ControlledWebSocket[] = [];
    const client1 = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4878/ws',
      reconnect: false,
      webSocketImpl: makeFakeWebSocketCtor((s) => { sockets1.push(s); }),
    });
    client1.subscribeState((st) => {
      if (st.connection === 'connected') {
        client1.disconnect();
      }
    });
    const p1 = client1.connect();
    expect(() => sockets1[0]!.emit('open')).not.toThrow();
    await expect(p1).rejects.toThrow(/Client disconnected/);
    expect(client1.getState().connection).toBe('disconnected');
    expect(client1.getState().lastError).toBeUndefined();
    expect(sockets1[0]!.sent.length).toBe(1);
    expect(sockets1[0]!.closed).toBe(true);
    client1.dispose();

    // 2. ws.send() throws synchronously inside 'open' handler -> connect() rejects cleanly, no uncaught throw, socket closed
    const sockets2: ControlledWebSocket[] = [];
    const client2 = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4878/ws',
      reconnect: false,
      webSocketImpl: makeFakeWebSocketCtor((s) => {
        s.throwOnSend = new Error('sync-socket-reset');
        sockets2.push(s);
      }),
    });
    const p2 = client2.connect();
    expect(() => sockets2[0]!.emit('open')).not.toThrow();
    await expect(p2).rejects.toMatchObject({ message: "GoodVibes can't be reached at the moment", cause: { message: 'sync-socket-reset' } });
    expect(client2.getState().connection).toBe('disconnected');
    expect(client2.getState().lastError?.message).toBe("GoodVibes can't be reached at the moment");
    expect(sockets2[0]!.closed).toBe(true);
    client2.dispose();
  });

  test('adoptConnectedWebSocket tolerates synchronous disconnect() in state listener without throwing or clobbering lastError', async () => {
    const sockets: ControlledWebSocket[] = [];
    const client = new GoodVibesClient({
      routes: [
        { id: 'r1', kind: 'loopback', url: 'ws://127.0.0.1:4878/ws', httpBaseUrl: 'http://127.0.0.1:4878' },
        { id: 'r2', kind: 'lan', url: 'ws://192.0.2.10:4878/ws', httpBaseUrl: 'http://192.0.2.10:4878' },
      ],
      reconnect: false,
      webSocketImpl: makeFakeWebSocketCtor((s) => {
        sockets.push(s);
        queueMicrotask(() => s.emit('open'));
      }),
    });

    client.subscribeState((st) => {
      if (st.connection === 'connected') {
        client.disconnect();
      }
    });

    await expect(client.connect()).resolves.toBeUndefined();
    expect(client.getState().connection).toBe('disconnected');
    expect(client.getState().lastError).toBeUndefined();
    expect(sockets[0]!.sent.length).toBe(1);
    expect(sockets[0]!.closed).toBe(true);
    client.dispose();
  });

  test('MultiRouteSelector and MultiEnvironmentConnectionPool delete empty environment maps on removeEnvironment, setRoutes([]), and removeRoute', () => {
    const selector = new MultiRouteSelector();
    selector.addRoute({ id: 'r1', kind: 'loopback', url: 'ws://127.0.0.1:4878/ws' }, 'env-a');
    selector.addRoute({ id: 'r2', kind: 'loopback', url: 'ws://127.0.0.1:4879/ws' }, 'env-b');
    expect(selector.listEnvironments()).toEqual(['env-a', 'env-b']);

    // setRoutes([]) deletes empty env map
    selector.setRoutes([], 'env-a');
    expect(selector.listEnvironments()).toEqual(['env-b']);

    // removeRoute deleting last route also removes empty env map
    expect(selector.removeRoute('r2', 'env-b')).toBe(true);
    expect(selector.listEnvironments()).toEqual([]);

    // Pool removeEnvironment cleans up routeSelector environment entry
    const poolSelector = new MultiRouteSelector();
    const pool = new MultiEnvironmentConnectionPool({ routeSelector: poolSelector });
    pool.registerEnvironment({
      environmentId: 'host-1',
      routes: [{ id: 'h1', kind: 'loopback', url: 'ws://127.0.0.1:4901/ws' }],
    });
    pool.registerEnvironment({
      environmentId: 'host-2',
      routes: [{ id: 'h2', kind: 'loopback', url: 'ws://127.0.0.1:4902/ws' }],
    });
    expect(poolSelector.listEnvironments()).toEqual(['host-1', 'host-2']);

    expect(pool.removeEnvironment('host-1')).toBe(true);
    expect(poolSelector.listEnvironments()).toEqual(['host-2']);

    expect(pool.removeEnvironment('host-2')).toBe(true);
    expect(poolSelector.listEnvironments()).toEqual([]);
    pool.dispose();
  });
});
