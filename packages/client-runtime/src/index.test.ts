import { describe, expect, test } from 'bun:test';
import {
  GoodVibesClient,
  SignInRefusedError,
  applyEnvelope,
  applySessionDetail,
  applyShellSnapshot,
  createInitialClientState,
  keptOfDeleted,
} from './index.ts';

describe('client-runtime state reducer', () => {
  test('applies shell snapshot, live streaming deltas, tool cards, and pinned queued follow-ups incrementally', () => {
    let state = createInitialClientState();
    state = applyShellSnapshot(state, {
      cursor: 1,
      permissionMode: 'jev-decides',
      defaultDriver: 'native',
      providerDrivers: { anthropic: 'claude-code' },
      drivers: [],
      projects: [],
      sessions: [{
        id: 's1',
        projectId: 'p1',
        title: 'Demo',
        driverId: 'native',
        status: 'idle',
        activeTurnId: null,
        createdAt: 1,
        updatedAt: 1,
      }],
      approvals: [],
      fleet: [],
      previews: [],
    });

    state = applyEnvelope(state, {
      seq: 2,
      eventId: 'e2',
      ts: 2,
      sessionId: 's1',
      event: {
        type: 'turn.started',
        sessionId: 's1',
        turnId: 't1',
        userMessageId: 'u1',
        assistantMessageId: 'a1',
        driverId: 'native',
      },
    });
    state = applyEnvelope(state, {
      seq: 3,
      eventId: 'e3',
      ts: 3,
      sessionId: 's1',
      event: {
        type: 'turn.delta',
        sessionId: 's1',
        turnId: 't1',
        assistantMessageId: 'a1',
        delta: 'Hello ',
      },
    });
    state = applyEnvelope(state, {
      seq: 4,
      eventId: 'e4',
      ts: 4,
      sessionId: 's1',
      event: {
        type: 'turn.tool_call',
        sessionId: 's1',
        turnId: 't1',
        tool: { callId: 'c1', toolName: 'read', status: 'running', label: 'Reading src/app.ts', startedAt: 4 },
      },
    });
    state = applyEnvelope(state, {
      seq: 5,
      eventId: 'e5',
      ts: 5,
      sessionId: 's1',
      event: {
        type: 'queue.enqueued',
        item: { id: 'q1', sessionId: 's1', content: 'Follow up question', position: 0, createdAt: 5 },
      },
    });

    expect(state.cursor).toBe(5);
    expect(state.messagesBySession['s1']?.[0]?.content).toBe('Hello ');
    expect(state.messagesBySession['s1']?.[0]?.tools?.[0]?.label).toBe('Reading src/app.ts');
    expect(state.queuedBySession['s1']?.[0]?.content).toBe('Follow up question');

    // Steer insertion at position 0 shifts existing queued items so steer stays first
    state = applyEnvelope(state, {
      seq: 6,
      eventId: 'e6',
      ts: 6,
      sessionId: 's1',
      event: {
        type: 'queue.enqueued',
        item: { id: 'q_steer', sessionId: 's1', content: 'Urgent steer', position: 0, createdAt: 6 },
      },
    });
    expect(state.queuedBySession['s1']?.map((q) => q.id)).toEqual(['q_steer', 'q1']);
    expect(state.queuedBySession['s1']?.map((q) => q.position)).toEqual([0, 1]);

    // Late turn.cancelled for a different turnId must NOT clobber activeTurnId
    state = applyEnvelope(state, {
      seq: 7,
      eventId: 'e7',
      ts: 7,
      sessionId: 's1',
      event: {
        type: 'turn.cancelled',
        sessionId: 's1',
        turnId: 'stale_turn',
        assistantMessageId: 'a_stale',
        partialContent: '',
      },
    });
    expect(state.sessions[0]?.activeTurnId).toBe('t1');

    // session.deleted cleans up all side maps
    state = applyEnvelope(state, {
      seq: 8,
      eventId: 'e8',
      ts: 8,
      sessionId: 's1',
      event: { type: 'session.deleted', sessionId: 's1' },
    });
    expect(state.sessions).toHaveLength(0);
    expect(state.messagesBySession['s1']).toBeUndefined();
    expect(state.queuedBySession['s1']).toBeUndefined();
  });

  test('turn.started resets thinkingByMessage on retry and duplicate durable seq events are ignored', () => {
    let state = createInitialClientState();
    state = applyShellSnapshot(state, {
      cursor: 10,
      permissionMode: 'jev-decides',
      defaultDriver: 'native',
      providerDrivers: {},
      drivers: [],
      projects: [],
      sessions: [{
        id: 's1',
        projectId: 'p1',
        title: 'Retry Test',
        driverId: 'native',
        status: 'running',
        activeTurnId: 't1',
        createdAt: 1,
        updatedAt: 1,
      }],
      approvals: [],
      fleet: [],
      previews: [],
    });
    state = applyEnvelope(state, {
      seq: 11,
      eventId: 'e11',
      ts: 11,
      sessionId: 's1',
      event: {
        type: 'turn.started',
        sessionId: 's1',
        turnId: 't1',
        userMessageId: 'u1',
        assistantMessageId: 'a1',
        driverId: 'native',
      },
    });
    state = applyEnvelope(state, {
      seq: 12,
      eventId: 'e12',
      ts: 12,
      sessionId: 's1',
      event: {
        type: 'turn.thinking_delta',
        sessionId: 's1',
        turnId: 't1',
        assistantMessageId: 'a1',
        delta: 'attempt 1 thinking',
      },
    });
    expect(state.thinkingByMessage['a1']).toBe('attempt 1 thinking');

    // Retry re-emits turn.started for the same assistantMessageId -> thinkingByMessage MUST reset!
    state = applyEnvelope(state, {
      seq: 13,
      eventId: 'e13',
      ts: 13,
      sessionId: 's1',
      event: {
        type: 'turn.started',
        sessionId: 's1',
        turnId: 't1',
        userMessageId: 'u1',
        assistantMessageId: 'a1',
        driverId: 'native',
      },
    });
    expect(state.thinkingByMessage['a1']).toBeUndefined();
  });

  test('#12: applySessionDetail preserves global cursor, a gap keeps chats, deduplicateDelta handles partial overlap, WS chunking & SSE error/disconnect guards', async () => {
    // 1. applySessionDetail MUST NOT advance or regress global state.cursor
    let state = createInitialClientState();
    state = applyShellSnapshot(state, {
      cursor: 42,
      permissionMode: 'jev-decides',
      defaultDriver: 'native',
      providerDrivers: {},
      drivers: [],
      projects: [],
      sessions: [{
        id: 's1',
        projectId: 'p1',
        title: 'Cursor Test',
        driverId: 'native',
        status: 'idle',
        activeTurnId: null,
        createdAt: 1,
        updatedAt: 1,
      }],
      approvals: [],
      fleet: [],
      previews: [],
    });
    state = applySessionDetail(state, {
      cursor: 99,
      session: state.sessions[0]!,
      messages: [{
        id: 'm1',
        sessionId: 's1',
        turnId: 't1',
        role: 'assistant',
        content: 'loaded',
        deliveryState: 'sent',
        createdAt: 2,
        updatedAt: 2,
      }],
      queued: [],
      checkpoints: [],
    });
    expect(state.cursor).toBe(42);
    expect(state.messagesBySession['s1']?.[0]?.content).toBe('loaded');

    // 2. Fake WebSocket harness for gap->snapshot cache clear, partial delta overlap dedup, chunk error, and reconnect hysteresis
    type WsListener = (ev: { data?: string }) => void;
    const sockets: FakeSocket[] = [];
    class FakeSocket {
      readyState = 0; // CONNECTING
      sent: string[] = [];
      closed = false;
      private listeners = new Map<string, WsListener[]>();
      constructor(_url: string, _protocols?: string | string[]) {
        sockets.push(this);
      }
      addEventListener(type: string, fn: WsListener): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      send(data: string): void {
        this.sent.push(data);
      }
      close(): void {
        this.closed = true;
        this.readyState = 3;
        this.emit('close', {});
      }
      emit(type: string, ev: { data?: string }): void {
        if (type === 'open') this.readyState = 1;
        if (type === 'close') this.readyState = 3;
        for (const fn of this.listeners.get(type) ?? []) fn(ev);
      }
    }

    const receivedEvents: Array<{ seq: number; delta?: string }> = [];
    const client = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:1/ws',
      token: 'tok',
      transport: 'auto',
      reconnect: false,
      heartbeatIntervalMs: 0,
      webSocketImpl: FakeSocket as unknown as typeof WebSocket,
    });
    client.subscribeEvents((env) => {
      if (env.event.type === 'turn.delta') {
        receivedEvents.push({ seq: env.seq, delta: env.event.delta });
      }
    });

    const connectP = client.connect();
    const sock = sockets[0]!;
    sock.emit('open', {});
    await connectP;

    // Seed detail cache, then test partial delta overlap dedup
    sock.emit('message', {
      data: JSON.stringify({
        kind: 'snapshot',
        snapshot: {
          cursor: 10,
          permissionMode: 'jev-decides',
          defaultDriver: 'native',
          providerDrivers: {},
          drivers: [],
          projects: [],
          sessions: [{
            id: 's1',
            projectId: 'p1',
            title: 'Gap Test',
            driverId: 'native',
            status: 'running',
            activeTurnId: 't1',
            createdAt: 1,
            updatedAt: 1,
          }],
          approvals: [],
          fleet: [],
          previews: [],
        },
      }),
    });
    sock.emit('message', {
      data: JSON.stringify({
        kind: 'event',
        envelope: {
          seq: 11,
          eventId: 'ts11',
          ts: 11,
          sessionId: 's1',
          event: { type: 'turn.started', sessionId: 's1', turnId: 't1', userMessageId: 'u1', assistantMessageId: 'a1', driverId: 'native' },
        },
      }),
    });
    sock.emit('message', {
      data: JSON.stringify({
        kind: 'event',
        envelope: {
          seq: 0,
          eventId: 'ep1',
          ts: 11,
          sessionId: 's1',
          event: { type: 'turn.delta', sessionId: 's1', turnId: 't1', assistantMessageId: 'a1', delta: 'hello ', offset: 0 },
        },
      }),
    });
    // Durable flush partially overlaps the already-delivered ephemeral prefix ('hello ') + adds 'world'
    sock.emit('message', {
      data: JSON.stringify({
        kind: 'event',
        envelope: {
          seq: 12,
          eventId: 'd12',
          ts: 12,
          sessionId: 's1',
          event: { type: 'turn.delta', sessionId: 's1', turnId: 't1', assistantMessageId: 'a1', delta: 'hello world', offset: 0 },
        },
      }),
    });
    expect(receivedEvents).toEqual([
      { seq: 0, delta: 'hello ' },
      { seq: 12, delta: 'world' },
    ]);
    expect(client.getState().messagesBySession['s1']?.[0]?.content).toBe('hello world');

    // Out-of-order chunk is rejected cleanly without corrupting state
    sock.emit('message', {
      data: JSON.stringify({ type: 'chunk', id: 'bad', index: 2, final: false, data: 'oops' }),
    });
    expect(client.getState().messagesBySession['s1']?.[0]?.content).toBe('hello world');
    client.disconnect();

    // After a gap what is here stays until it is loaded again
    const client2 = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:1/ws',
      token: 'tok',
      transport: 'ws',
      reconnect: false,
      heartbeatIntervalMs: 0,
      webSocketImpl: FakeSocket as unknown as typeof WebSocket,
    });
    const c2p = client2.connect();
    const sock2 = sockets[1]!;
    sock2.emit('open', {});
    await c2p;
    sock2.emit('message', {
      data: JSON.stringify({
        kind: 'snapshot',
        snapshot: {
          cursor: 1,
          permissionMode: 'jev-decides',
          defaultDriver: 'native',
          providerDrivers: {},
          drivers: [],
          projects: [],
          sessions: [{ id: 's1', projectId: 'p1', title: 'S', driverId: 'native', status: 'idle', activeTurnId: null, createdAt: 1, updatedAt: 1 }],
          approvals: [],
          fleet: [],
          previews: [],
        },
      }),
    });
    sock2.emit('message', {
      data: JSON.stringify({
        kind: 'event',
        envelope: {
          seq: 2,
          eventId: 'e2',
          ts: 2,
          sessionId: 's1',
          event: { type: 'turn.started', sessionId: 's1', turnId: 't1', userMessageId: 'u1', assistantMessageId: 'a1', driverId: 'native' },
        },
      }),
    });
    expect(client2.getState().messagesBySession['s1']).toHaveLength(1);
    sock2.emit('message', { data: JSON.stringify({ kind: 'gap', expectedSeq: 3, currentSeq: 60 }) });
    sock2.emit('message', {
      data: JSON.stringify({
        kind: 'snapshot',
        snapshot: {
          cursor: 60,
          permissionMode: 'jev-decides',
          defaultDriver: 'native',
          providerDrivers: {},
          drivers: [],
          projects: [],
          sessions: [{ id: 's1', projectId: 'p1', title: 'S', driverId: 'native', status: 'idle', activeTurnId: null, createdAt: 1, updatedAt: 1 }],
          approvals: [],
          fleet: [],
          previews: [],
        },
      }),
    });
    expect(client2.getState().messagesBySession['s1']).toHaveLength(1);
    expect(client2.getState().behindSessions).toEqual({ s1: true });
    client2.disconnect();

    // 3. SSE transport: non-JSON HTTP RPC error throws clean HTTP error, and disconnect() mid-connectSse does not leave client connected
    let releaseSseFetch!: (res: Response) => void;
    const sseClient = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:1/ws',
      token: 'tok',
      transport: 'sse',
      reconnect: false,
      fetchImpl: (async (input: string | URL | Request): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/api/rpc')) {
          return new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } });
        }
        return new Promise<Response>((resolve) => { releaseSseFetch = resolve; });
      }) as typeof fetch,
    });
    const sseConnectP = sseClient.connect();
    await expect(sseClient.call('shell.snapshot', {})).rejects.toThrow(/502/);
    sseClient.disconnect();
    releaseSseFetch(new Response('', { status: 200 }));
    await expect(sseConnectP).rejects.toThrow(/SSE connection aborted/);
    expect(sseClient.getState().connection).toBe('disconnected');
    await expect(sseClient.call('shell.snapshot', {})).rejects.toThrow('Client is closed');

    // 4. A-R5 #5: loadSessionDetail seeds deliveredDeltaLen/deliveredThinkingLen so live seq=0 tokens are delivered immediately
    let detailSock!: FakeSocket;
    const detailClient = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4878/ws',
      token: 'tok',
      reconnect: false,
      webSocketImpl: class extends FakeSocket {
        constructor(url: string) {
          super(url);
          detailSock = this;
        }
      } as unknown as typeof WebSocket,
    });
    const detailConnectP = detailClient.connect();
    detailSock.emit('open', {});
    detailSock.emit('message', {
      data: JSON.stringify({
        kind: 'snapshot',
        snapshot: {
          cursor: 10,
          permissionMode: 'jev-decides',
          defaultDriver: 'native',
          providerDrivers: {},
          drivers: [],
          projects: [],
          sessions: [{ id: 's_mid', projectId: 'p1', title: 'Mid', driverId: 'native', status: 'running', activeTurnId: 't_mid', createdAt: 1, updatedAt: 1 }],
          approvals: [],
          fleet: [],
          previews: [],
        },
      }),
    });
    await detailConnectP;
    const detailP = detailClient.loadSessionDetail('s_mid');
    const detailReqFrame = detailSock.sent.map((s) => JSON.parse(s) as { kind?: string; requestId?: string; method?: string }).find((f) => f.kind === 'rpc.request' && f.method === 'session.detail');
    expect(detailReqFrame?.requestId).toBeDefined();
    detailSock.emit('message', {
      data: JSON.stringify({
        kind: 'rpc.response',
        requestId: detailReqFrame!.requestId,
        ok: true,
        result: {
          session: { id: 's_mid', projectId: 'p1', title: 'Mid', driverId: 'native', status: 'running', activeTurnId: 't_mid', createdAt: 1, updatedAt: 1 },
          messages: [
            {
              id: 'a_mid',
              sessionId: 's_mid',
              turnId: 't_mid',
              role: 'assistant',
              content: '01234567890123456789',
              thinking: 'plan:',
              deliveryState: 'streaming',
              createdAt: 1,
              updatedAt: 2,
            },
          ],
          approvals: [],
          checkpoints: [],
        },
      }),
    });
    await detailP;
    const receivedDeltas: string[] = [];
    const receivedThinking: string[] = [];
    detailClient.subscribeEvents((env) => {
      if (env.event.type === 'turn.delta') receivedDeltas.push(env.event.delta);
      if (env.event.type === 'turn.thinking_delta') receivedThinking.push(env.event.delta);
    });
    detailSock.emit('message', {
      data: JSON.stringify({
        kind: 'event',
        envelope: {
          seq: 0,
          eventId: 'ev_live_delta',
          ts: 3,
          sessionId: 's_mid',
          event: { type: 'turn.delta', sessionId: 's_mid', turnId: 't_mid', assistantMessageId: 'a_mid', offset: 20, delta: 'next' },
        },
      }),
    });
    detailSock.emit('message', {
      data: JSON.stringify({
        kind: 'event',
        envelope: {
          seq: 0,
          eventId: 'ev_live_think',
          ts: 4,
          sessionId: 's_mid',
          event: { type: 'turn.thinking_delta', sessionId: 's_mid', turnId: 't_mid', assistantMessageId: 'a_mid', offset: 5, delta: 'step' },
        },
      }),
    });
    expect(receivedDeltas).toEqual(['next']);
    expect(receivedThinking).toEqual(['step']);

    // 5. A-R6 #5: Stale in-flight session.detail does NOT regress longer live-streamed content/thinking, and clears stale thinking on non-streaming messages
    const staleDetailP = detailClient.loadSessionDetail('s_mid');
    const staleReq = detailSock.sent
      .map((s) => JSON.parse(s) as { kind?: string; requestId?: string; method?: string })
      .filter((f) => f.kind === 'rpc.request' && f.method === 'session.detail')
      .at(-1);
    detailSock.emit('message', {
      data: JSON.stringify({
        kind: 'rpc.response',
        requestId: staleReq!.requestId,
        ok: true,
        result: {
          session: { id: 's_mid', projectId: 'p1', title: 'Mid', driverId: 'native', status: 'running', activeTurnId: 't_mid', createdAt: 1, updatedAt: 2 },
          messages: [
            {
              id: 'a_mid',
              sessionId: 's_mid',
              turnId: 't_mid',
              role: 'assistant',
              content: '01234567890123456789',
              thinking: 'plan:',
              deliveryState: 'streaming',
              createdAt: 1,
              updatedAt: 2,
            },
          ],
          approvals: [],
          checkpoints: [],
        },
      }),
    });
    await staleDetailP;
    expect(detailClient.getState().messagesBySession['s_mid']?.[0]?.content).toBe('01234567890123456789next');
    expect(detailClient.getState().thinkingByMessage['a_mid']).toBe('plan:step');
    // Subsequent seq=0 token at offset 24 still merges cleanly
    detailSock.emit('message', {
      data: JSON.stringify({
        kind: 'event',
        envelope: {
          seq: 0,
          eventId: 'ev_live_delta_2',
          ts: 5,
          sessionId: 's_mid',
          event: { type: 'turn.delta', sessionId: 's_mid', turnId: 't_mid', assistantMessageId: 'a_mid', offset: 24, delta: '!' },
        },
      }),
    });
    expect(detailClient.getState().messagesBySession['s_mid']?.[0]?.content).toBe('01234567890123456789next!');
    detailClient.disconnect();

    // 6. G-R4 #6 & #8: Browser-mode /api/browser-session + cross-origin /api/ws-ticket + credentials:'include' + logout(), plus sync new WebSocket throw handling
    const origWindow = (globalThis as Record<string, unknown>)['window'];
    const fetchCalls: Array<{ readonly url: string; readonly method: string; readonly credentials: unknown; readonly auth: string | null }> = [];
    let browserWsProtocols: string | string[] | undefined;
    let browserSock!: FakeSocket;
    (globalThis as Record<string, unknown>)['window'] = { location: { origin: 'http://127.0.0.1:5173' } };
    try {
      const browserClient = new GoodVibesClient({
        wsUrl: 'ws://127.0.0.1:4878/ws',
        httpBaseUrl: 'http://127.0.0.1:4878',
        token: 'owner-tok',
        transport: 'ws',
        reconnect: false,
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
          const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const hdrs = new Headers(init?.headers);
          fetchCalls.push({ url: u, method: init?.method ?? 'GET', credentials: init?.credentials, auth: hdrs.get('authorization') });
          if (u.endsWith('/api/browser-session')) return Response.json({ ok: true });
          if (u.endsWith('/api/ws-ticket')) return Response.json({ ok: true, ticket: 'tk_abc_123' });
          return new Response('', { status: 200 });
        }) as unknown as typeof fetch,
        webSocketImpl: class extends FakeSocket {
          constructor(url: string, protocols?: string | string[]) {
            super(url);
            browserWsProtocols = protocols;
            browserSock = this;
          }
        } as unknown as typeof WebSocket,
      });
      const bConnectP = browserClient.connect();
      // Wait microtasks for prepareBrowserWsProtocols() -> attachSocket()
      for (let i = 0; i < 6 && !browserSock; i += 1) await Promise.resolve();
      expect(browserWsProtocols).toEqual(['goodvibes-v4', 'gv-ticket.tk_abc_123']);
      expect(fetchCalls.some((c) => c.url.endsWith('/api/ws-ticket') && c.auth === 'Bearer owner-tok')).toBe(true);
      browserSock.emit('open', {});
      await bConnectP;
      expect(browserClient.logout()?.token).toBe('owner-tok');
      expect(browserClient.getState().connection).toBe('disconnected');

      // Same-origin browser mode exchanges token via POST /api/browser-session with credentials:'include'
      (globalThis as Record<string, unknown>)['window'] = { location: { origin: 'http://127.0.0.1:4878' } };
      let sameOriginSock!: FakeSocket;
      const sameOriginClient = new GoodVibesClient({
        wsUrl: 'ws://127.0.0.1:4878/ws',
        httpBaseUrl: 'http://127.0.0.1:4878',
        token: 'owner-tok',
        transport: 'ws',
        reconnect: false,
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
          const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const hdrs = new Headers(init?.headers);
          fetchCalls.push({ url: u, method: init?.method ?? 'GET', credentials: init?.credentials, auth: hdrs.get('authorization') });
          return Response.json({ ok: true });
        }) as unknown as typeof fetch,
        webSocketImpl: class extends FakeSocket {
          constructor(url: string) {
            super(url);
            sameOriginSock = this;
          }
        } as unknown as typeof WebSocket,
      });
      const soP = sameOriginClient.connect();
      for (let i = 0; i < 6 && !sameOriginSock; i += 1) await Promise.resolve();
      expect(fetchCalls.some((c) => c.url.endsWith('/api/browser-session') && c.credentials === 'include')).toBe(true);
      sameOriginSock.emit('open', {});
      await soP;
      sameOriginClient.disconnect();

      // Synchronous new WebSocket throw inside browser async .then() cleanly rejects connect() instead of hanging
      const throwingClient = new GoodVibesClient({
        wsUrl: 'ws://127.0.0.1:4878/ws',
        httpBaseUrl: 'http://127.0.0.1:4878',
        token: 'owner-tok',
        transport: 'ws',
        reconnect: false,
        fetchImpl: (async (input: string | URL | Request): Promise<Response> => {
          const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (u.endsWith('/api/ws-ticket')) return Response.json({ ok: true, ticket: 'tk_throw' });
          return Response.json({ ok: true });
        }) as unknown as typeof fetch,
        webSocketImpl: class {
          constructor() {
            throw new DOMException('mixed content', 'SecurityError');
          }
        } as unknown as typeof WebSocket,
      });
      await expect(throwingClient.connect()).rejects.toThrow("This browser doesn't let this page connect to that address");
      expect(throwingClient.getState().connection).toBe('disconnected');

      // A-R7 #1: transport:'auto' + sync new WebSocket throw sets activeTransport='sse' so client.call() works over /api/rpc,
      // while omitted transport defaults to 'ws' and fails fast without touching /api/events
      let sseEventsCalled = 0;
      const autoFallbackClient = new GoodVibesClient({
        wsUrl: 'ws://127.0.0.1:4878/ws',
        httpBaseUrl: 'http://127.0.0.1:4878',
        token: 'owner-tok',
        transport: 'auto',
        reconnect: false,
        fetchImpl: (async (input: string | URL | Request): Promise<Response> => {
          const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (u.endsWith('/api/rpc')) return Response.json({ ok: true, result: { pong: true } });
          if (u.includes('/api/events')) {
            sseEventsCalled += 1;
            const stream = new ReadableStream<Uint8Array>({
              start(ctrl) {
                ctrl.enqueue(new TextEncoder().encode(': connected\n\n'));
              },
            });
            return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
          }
          return Response.json({ ok: true });
        }) as unknown as typeof fetch,
        webSocketImpl: class {
          constructor() {
            throw new Error('SecurityError: mixed content');
          }
        } as unknown as typeof WebSocket,
      });
      await autoFallbackClient.connect();
      expect(autoFallbackClient.getActiveTransport()).toBe('sse');
      expect(sseEventsCalled).toBe(1);
      const rpcRes = await autoFallbackClient.call<{ pong: boolean }>('daemon.ping', {});
      expect(rpcRes.pong).toBe(true);
      autoFallbackClient.disconnect();

      let omittedTransportSseCalls = 0;
      const defaultWsClient = new GoodVibesClient({
        wsUrl: 'ws://127.0.0.1:4878/ws',
        httpBaseUrl: 'http://127.0.0.1:4878',
        token: 'owner-tok',
        reconnect: false,
        fetchImpl: (async (input: string | URL | Request): Promise<Response> => {
          const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (u.includes('/api/events')) omittedTransportSseCalls += 1;
          return Response.json({ ok: true });
        }) as unknown as typeof fetch,
        webSocketImpl: class {
          constructor() {
            throw new Error('SecurityError: default ws fail');
          }
        } as unknown as typeof WebSocket,
      });
      await expect(defaultWsClient.connect()).rejects.toThrow("GoodVibes can't be reached at the moment");
      expect(omittedTransportSseCalls).toBe(0);

      // G-R5 #4: malformed wsUrl in browser mode rejects connect() cleanly (no hang/unhandled rejection) and logout() still disconnects
      const malformedClient = new GoodVibesClient({
        wsUrl: 'not-a-url',
        token: 'owner-tok',
        transport: 'ws',
        reconnect: false,
      });
      await expect(malformedClient.connect()).rejects.toThrow();
      malformedClient.logout();
      expect(malformedClient.getState().connection).toBe('disconnected');

      // A-R8 #2 & #1: stale session.detail (detail.cursor < state.cursor) never regresses settled message/session back to streaming/running,
      // and late turn.delta never mutates a settled message
      let st = createInitialClientState();
      st = applyEnvelope(st, {
        seq: 48,
        eventId: 'e48',
        ts: 48,
        sessionId: 's_stale',
        event: {
          type: 'session.updated',
          session: { id: 's_stale', projectId: 'p1', title: 'S', driverId: 'native', status: 'running', activeTurnId: 't1', createdAt: 1, updatedAt: 48 },
        },
      });
      st = applyEnvelope(st, {
        seq: 49,
        eventId: 'e49',
        ts: 49,
        sessionId: 's_stale',
        event: { type: 'turn.started', sessionId: 's_stale', turnId: 't1', userMessageId: 'u1', assistantMessageId: 'a1', driverId: 'native' },
      });
      st = applyEnvelope(st, {
        seq: 50,
        eventId: 'e50',
        ts: 50,
        sessionId: 's_stale',
        event: { type: 'turn.completed', sessionId: 's_stale', turnId: 't1', assistantMessageId: 'a1', content: 'partial full answer' },
      });
      // Late turn.delta against settled message a1 must NOT reopen deliveryState or mutate content
      st = applyEnvelope(st, {
        seq: 0,
        eventId: 'e_late_delta',
        ts: 51,
        sessionId: 's_stale',
        event: { type: 'turn.delta', sessionId: 's_stale', turnId: 't1', assistantMessageId: 'a1', delta: ' LATE', offset: 0 },
      });
      expect(st.messagesBySession['s_stale']?.find((m) => m.id === 'a1')?.deliveryState).toBe('sent');
      expect(st.messagesBySession['s_stale']?.find((m) => m.id === 'a1')?.content).toBe('partial full answer');
      // Stale session.detail at cursor 48 must NOT regress a1 or session status
      st = applySessionDetail(st, {
        cursor: 48,
        session: { id: 's_stale', projectId: 'p1', title: 'S', driverId: 'native', status: 'running', activeTurnId: 't1', createdAt: 1, updatedAt: 48 },
        messages: [
          { id: 'a1', sessionId: 's_stale', turnId: 't1', role: 'assistant', content: 'partial', deliveryState: 'streaming', createdAt: 49, updatedAt: 49 },
        ],
        queued: [],
        checkpoints: [],
      });
      expect(st.sessions.find((s) => s.id === 's_stale')?.status).toBe('idle');
      expect(st.messagesBySession['s_stale']?.find((m) => m.id === 'a1')?.deliveryState).toBe('sent');
      expect(st.messagesBySession['s_stale']?.find((m) => m.id === 'a1')?.content).toBe('partial full answer');
    } finally {
      if (origWindow === undefined) {
        delete (globalThis as Record<string, unknown>)['window'];
      } else {
        (globalThis as Record<string, unknown>)['window'] = origWindow;
      }
    }
  });

  test('session.rewound truncates/clears messages & thinking, blocks stale session.detail resurrection, and converges on reconnect replay', async () => {
    const sess1 = {
      id: 's1',
      projectId: 'p1',
      title: 'Rewind Target',
      driverId: 'native' as const,
      status: 'idle' as const,
      activeTurnId: null,
      createdAt: 1,
      updatedAt: 10,
    };
    const sess2 = {
      id: 's2',
      projectId: 'p1',
      title: 'Untouched Session',
      driverId: 'native' as const,
      status: 'idle' as const,
      activeTurnId: null,
      createdAt: 1,
      updatedAt: 10,
    };
    const initialMsgs = [
      { id: 'u1', sessionId: 's1', turnId: 't1', role: 'user' as const, content: 'First', deliveryState: 'sent' as const, createdAt: 1, updatedAt: 1 },
      { id: 'a1', sessionId: 's1', turnId: 't1', role: 'assistant' as const, content: 'Reply 1', thinking: 'think-1', deliveryState: 'sent' as const, createdAt: 2, updatedAt: 2 },
      { id: 'u2', sessionId: 's1', turnId: 't2', role: 'user' as const, content: 'Second', deliveryState: 'sent' as const, createdAt: 3, updatedAt: 3 },
      { id: 'a2', sessionId: 's1', turnId: 't2', role: 'assistant' as const, content: 'Reply 2', thinking: 'think-2', deliveryState: 'sent' as const, createdAt: 4, updatedAt: 4 },
    ];
    const otherMsg = {
      id: 'other_a',
      sessionId: 's2',
      turnId: 't_other',
      role: 'assistant' as const,
      content: 'Other',
      thinking: 'keep-other',
      deliveryState: 'sent' as const,
      createdAt: 5,
      updatedAt: 5,
    };

    let state = createInitialClientState();
    state = applyShellSnapshot(state, {
      cursor: 10,
      permissionMode: 'jev-decides',
      defaultDriver: 'native',
      providerDrivers: {},
      drivers: [],
      projects: [],
      sessions: [sess1, sess2],
      approvals: [],
      fleet: [],
      previews: [],
    });
    state = applySessionDetail(state, {
      cursor: 10,
      session: sess1,
      messages: initialMsgs,
      queued: [],
      checkpoints: [],
    });
    state = applySessionDetail(state, {
      cursor: 10,
      session: sess2,
      messages: [otherMsg],
      queued: [],
      checkpoints: [],
    });
    expect(state.messagesBySession['s1']?.map((m) => m.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
    expect(state.thinkingByMessage['a1']).toBe('think-1');
    expect(state.thinkingByMessage['a2']).toBe('think-2');
    expect(state.thinkingByMessage['other_a']).toBe('keep-other');

    // 1. upToMessageId rewind truncates trailing messages and removes dropped thinking IDs
    state = applyEnvelope(state, {
      seq: 11,
      eventId: 'rw11',
      ts: 11,
      sessionId: 's1',
      event: { type: 'session.rewound', sessionId: 's1', upToMessageId: 'a1', removedCount: 2 },
    });
    expect(state.cursor).toBe(11);
    expect(state.messagesBySession['s1']?.map((m) => m.id)).toEqual(['u1', 'a1']);
    expect(state.thinkingByMessage['a1']).toBe('think-1');
    expect(state.thinkingByMessage['a2']).toBeUndefined();
    expect(state.thinkingByMessage['other_a']).toBe('keep-other');

    // Stale in-flight session.detail taken at cursor 10 (before rewind at 11) must NOT resurrect u2/a2 or a2 thinking
    state = applySessionDetail(state, {
      cursor: 10,
      session: sess1,
      messages: initialMsgs,
      queued: [],
      checkpoints: [],
    });
    expect(state.messagesBySession['s1']?.map((m) => m.id)).toEqual(['u1', 'a1']);
    expect(state.thinkingByMessage['a2']).toBeUndefined();

    // New message added after rewind survives a late stale session.detail from cursor 10
    state = applyEnvelope(state, {
      seq: 12,
      eventId: 'msg12',
      ts: 12,
      sessionId: 's1',
      event: {
        type: 'message.upserted',
        message: { id: 'u3', sessionId: 's1', turnId: 't3', role: 'user', content: 'After rewind', deliveryState: 'sent', createdAt: 12, updatedAt: 12 },
      },
    });
    state = applySessionDetail(state, {
      cursor: 10,
      session: sess1,
      messages: initialMsgs,
      queued: [],
      checkpoints: [],
    });
    expect(state.messagesBySession['s1']?.map((m) => m.id)).toEqual(['u1', 'a1', 'u3']);
    expect(state.thinkingByMessage['a2']).toBeUndefined();

    // 2. clearAll: true removes all messages in session and clears all their thinking entries
    state = applyEnvelope(state, {
      seq: 13,
      eventId: 'rw13',
      ts: 13,
      sessionId: 's1',
      event: { type: 'session.rewound', sessionId: 's1', clearAll: true, removedCount: 3 },
    });
    expect(state.cursor).toBe(13);
    expect(state.messagesBySession['s1']).toEqual([]);
    expect(state.thinkingByMessage['a1']).toBeUndefined();
    expect(state.thinkingByMessage['other_a']).toBe('keep-other');

    // Stale session.detail taken at cursor 12 (before clearAll at 13) must NOT resurrect any cleared message
    state = applySessionDetail(state, {
      cursor: 12,
      session: sess1,
      messages: initialMsgs.slice(0, 2),
      queued: [],
      checkpoints: [],
    });
    expect(state.messagesBySession['s1']).toEqual([]);
    expect(state.thinkingByMessage['a1']).toBeUndefined();

    // 3. Multi-client / reconnect replay over GoodVibesClient converges automatically
    type WsListener = (ev: { data?: string }) => void;
    const sockets: FakeReconnectWs[] = [];
    class FakeReconnectWs {
      readyState = 0;
      sent: string[] = [];
      private listeners = new Map<string, WsListener[]>();
      constructor(_url: string) {
        sockets.push(this);
      }
      addEventListener(type: string, fn: WsListener): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      send(data: string): void {
        this.sent.push(data);
      }
      close(): void {
        this.readyState = 3;
        this.emit('close', {});
      }
      emit(type: string, ev: { data?: string }): void {
        if (type === 'open') this.readyState = 1;
        if (type === 'close') this.readyState = 3;
        for (const fn of this.listeners.get(type) ?? []) fn(ev);
      }
    }

    const clientB = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4878/ws',
      token: 'tok',
      transport: 'ws',
      reconnect: false,
      heartbeatIntervalMs: 0,
      webSocketImpl: FakeReconnectWs as unknown as typeof WebSocket,
    });
    const rewoundEvents: number[] = [];
    clientB.subscribeEvents((env) => {
      if (env.event.type === 'session.rewound') rewoundEvents.push(env.seq);
    });

    const p1 = clientB.connect();
    const sock1 = sockets[0]!;
    sock1.emit('open', {});
    await p1;
    sock1.emit('message', {
      data: JSON.stringify({
        kind: 'snapshot',
        snapshot: {
          cursor: 10,
          permissionMode: 'jev-decides',
          defaultDriver: 'native',
          providerDrivers: {},
          drivers: [],
          projects: [],
          sessions: [sess1],
          approvals: [],
          fleet: [],
          previews: [],
        },
      }),
    });
    const detailP = clientB.loadSessionDetail('s1');
    const detailReq = sock1.sent
      .map((raw) => JSON.parse(raw) as { kind?: string; requestId?: string; method?: string })
      .find((f) => f.kind === 'rpc.request' && f.method === 'session.detail');
    sock1.emit('message', {
      data: JSON.stringify({
        kind: 'rpc.response',
        requestId: detailReq!.requestId,
        ok: true,
        result: { cursor: 10, session: sess1, messages: initialMsgs, queued: [], checkpoints: [] },
      }),
    });
    await detailP;
    expect(clientB.getState().messagesBySession['s1']?.map((m) => m.id)).toEqual(['u1', 'a1', 'u2', 'a2']);

    // Simulate Client B disconnecting and reconnecting with sinceSeq=10 to replay missed session.rewound
    clientB.disconnect();
    const p2 = clientB.connect();
    const sock2 = sockets[1]!;
    sock2.emit('open', {});
    await p2;
    const subFrame = JSON.parse(sock2.sent[0]!) as { kind: string; sinceSeq: number };
    expect(subFrame.kind).toBe('subscribe');
    expect(subFrame.sinceSeq).toBe(10);

    // Server replays seq=11 session.rewound (and a duplicate seq=11 which must be deduplicated)
    const replayFrame = JSON.stringify({
      kind: 'event',
      envelope: {
        seq: 11,
        eventId: 'rw_replay_11',
        ts: 11,
        sessionId: 's1',
        event: { type: 'session.rewound', sessionId: 's1', upToMessageId: 'a1', removedCount: 2 },
      },
    });
    sock2.emit('message', { data: replayFrame });
    sock2.emit('message', { data: replayFrame });
    expect(clientB.getState().cursor).toBe(11);
    expect(clientB.getState().messagesBySession['s1']?.map((m) => m.id)).toEqual(['u1', 'a1']);
    expect(clientB.getState().thinkingByMessage['a1']).toBe('think-1');
    expect(clientB.getState().thinkingByMessage['a2']).toBeUndefined();
    expect(rewoundEvents).toEqual([11]);
    clientB.disconnect();
  });

  test('events older than a loaded conversation change nothing in it, and newer ones do', () => {
    const session = {
      id: 's1',
      projectId: 'p1',
      title: 'Loaded',
      driverId: 'native' as const,
      status: 'running' as const,
      activeTurnId: 't1',
      createdAt: 1,
      updatedAt: 1,
    };
    let state = applySessionDetail(createInitialClientState(), {
      cursor: 5,
      session,
      messages: [
        { id: 'u1', sessionId: 's1', turnId: 't1', role: 'user', content: 'Question', deliveryState: 'sent', createdAt: 1, updatedAt: 1 },
        { id: 'a1', sessionId: 's1', turnId: 't1', role: 'assistant', content: 'A reply that is loaded', deliveryState: 'streaming', createdAt: 2, updatedAt: 5 },
      ],
      queued: [],
      checkpoints: [],
    });
    const loaded = state.messagesBySession['s1'];
    state = applyEnvelope(state, {
      seq: 3,
      eventId: 'e3',
      ts: 3,
      sessionId: 's1',
      event: { type: 'turn.started', sessionId: 's1', turnId: 't1', userMessageId: 'u1', assistantMessageId: 'a1', driverId: 'native' },
    });
    state = applyEnvelope(state, {
      seq: 4,
      eventId: 'e4',
      ts: 4,
      sessionId: 's1',
      event: { type: 'session.rewound', sessionId: 's1', clearAll: true, removedCount: 2 },
    });
    expect(state.cursor).toBe(4);
    expect(state.messagesBySession['s1']).toEqual(loaded ?? []);

    state = applyEnvelope(state, {
      seq: 6,
      eventId: 'e6',
      ts: 6,
      sessionId: 's1',
      event: { type: 'turn.completed', sessionId: 's1', turnId: 't1', assistantMessageId: 'a1', content: 'A reply that is loaded, and its end' },
    });
    expect(state.messagesBySession['s1']?.map((m) => m.content)).toEqual(['Question', 'A reply that is loaded, and its end']);
  });

  test('late turn.thinking_delta ignored for settled/deleted sessions and applyShellSnapshot(..., false) prunes deleted-session thinking', () => {
    const s1 = {
      id: 's1',
      projectId: 'p1',
      title: 'Session 1',
      driverId: 'native' as const,
      status: 'running' as const,
      activeTurnId: 't1',
      createdAt: 1,
      updatedAt: 1,
    };
    const s2 = {
      id: 's2',
      projectId: 'p1',
      title: 'Session 2',
      driverId: 'native' as const,
      status: 'running' as const,
      activeTurnId: 't2',
      createdAt: 1,
      updatedAt: 1,
    };
    let state = createInitialClientState();
    state = applyShellSnapshot(state, {
      cursor: 1,
      permissionMode: 'jev-decides',
      defaultDriver: 'native',
      providerDrivers: {},
      drivers: [],
      projects: [],
      sessions: [s1, s2],
      approvals: [],
      fleet: [],
      previews: [],
    });
    state = applyEnvelope(state, {
      seq: 2,
      eventId: 'ts1',
      ts: 2,
      sessionId: 's1',
      event: { type: 'turn.started', sessionId: 's1', turnId: 't1', userMessageId: 'u1', assistantMessageId: 'a1', driverId: 'native' },
    });
    state = applyEnvelope(state, {
      seq: 3,
      eventId: 'ts2',
      ts: 3,
      sessionId: 's2',
      event: { type: 'turn.started', sessionId: 's2', turnId: 't2', userMessageId: 'u2', assistantMessageId: 'a2', driverId: 'native' },
    });
    state = applyEnvelope(state, {
      seq: 4,
      eventId: 'th1',
      ts: 4,
      sessionId: 's1',
      event: { type: 'turn.thinking_delta', sessionId: 's1', turnId: 't1', assistantMessageId: 'a1', delta: 'plan-s1' },
    });
    state = applyEnvelope(state, {
      seq: 5,
      eventId: 'th2',
      ts: 5,
      sessionId: 's2',
      event: { type: 'turn.thinking_delta', sessionId: 's2', turnId: 't2', assistantMessageId: 'a2', delta: 'plan-s2' },
    });
    expect(state.thinkingByMessage['a1']).toBe('plan-s1');
    expect(state.thinkingByMessage['a2']).toBe('plan-s2');

    // Settle a1 -> late turn.thinking_delta (ephemeral & durable) must be ignored
    state = applyEnvelope(state, {
      seq: 6,
      eventId: 'tc1',
      ts: 6,
      sessionId: 's1',
      event: { type: 'turn.completed', sessionId: 's1', turnId: 't1', assistantMessageId: 'a1', content: 'Done' },
    });
    state = applyEnvelope(state, {
      seq: 0,
      eventId: 'th1_late_ephem',
      ts: 7,
      sessionId: 's1',
      event: { type: 'turn.thinking_delta', sessionId: 's1', turnId: 't1', assistantMessageId: 'a1', delta: ' STALE' },
    });
    state = applyEnvelope(state, {
      seq: 7,
      eventId: 'th1_late_durable',
      ts: 7,
      sessionId: 's1',
      event: { type: 'turn.thinking_delta', sessionId: 's1', turnId: 't1', assistantMessageId: 'a1', delta: ' MORE_STALE' },
    });
    expect(state.thinkingByMessage['a1']).toBe('plan-s1');

    // applyShellSnapshot(..., false) dropping s2 must prune s2's thinking while preserving s1's thinking
    const pruned = applyShellSnapshot(
      state,
      {
        cursor: 8,
        permissionMode: 'jev-decides',
        defaultDriver: 'native',
        providerDrivers: {},
        drivers: [],
        projects: [],
        sessions: [s1],
        approvals: [],
        fleet: [],
        previews: [],
      },
      false,
    );
    expect(pruned.thinkingByMessage['a1']).toBe('plan-s1');
    expect(pruned.thinkingByMessage['a2']).toBeUndefined();
    expect(pruned.messagesBySession['s2']).toBeUndefined();

    // Late turn.thinking_delta & turn.delta & turn.usage for deleted session s2 must be ignored
    let afterLate = applyEnvelope(pruned, {
      seq: 0,
      eventId: 'th2_deleted',
      ts: 9,
      sessionId: 's2',
      event: { type: 'turn.thinking_delta', sessionId: 's2', turnId: 't2', assistantMessageId: 'a2', delta: 'zombie' },
    });
    afterLate = applyEnvelope(afterLate, {
      seq: 0,
      eventId: 'td2_deleted',
      ts: 9,
      sessionId: 's2',
      event: { type: 'turn.delta', sessionId: 's2', turnId: 't2', assistantMessageId: 'a2', delta: 'zombie' },
    });
    afterLate = applyEnvelope(afterLate, {
      seq: 9,
      eventId: 'tu2_deleted',
      ts: 9,
      sessionId: 's2',
      event: { type: 'turn.usage', sessionId: 's2', turnId: 't2', usage: { inputTokens: 1, outputTokens: 1 } },
    });
    expect(afterLate.thinkingByMessage['a2']).toBeUndefined();
    expect(afterLate.messagesBySession['s2']).toBeUndefined();
    expect(afterLate.lastUsageBySession['s2']).toBeUndefined();

    // Even when the last remaining session s1 is deleted (sessions becomes empty), late turn.thinking_delta is ignored
    afterLate = applyEnvelope(afterLate, {
      seq: 10,
      eventId: 'del_s1',
      ts: 10,
      sessionId: 's1',
      event: { type: 'session.deleted', sessionId: 's1' },
    });
    expect(afterLate.sessions).toEqual([]);
    expect(afterLate.thinkingByMessage['a1']).toBeUndefined();
    afterLate = applyEnvelope(afterLate, {
      seq: 0,
      eventId: 'th1_after_all_deleted',
      ts: 11,
      sessionId: 's1',
      event: { type: 'turn.thinking_delta', sessionId: 's1', turnId: 't1', assistantMessageId: 'a1', delta: 'ghost' },
    });
    expect(afterLate.thinkingByMessage['a1']).toBeUndefined();
  });

  test('SSE 401 failure, auto WS->SSE 503 fallback, and stale WS error listener guard', async () => {
    // 1. Direct SSE 401 transitions to disconnected, records lastError, aborts the failed stream, and clears sseAbort
    let capturedSseSignal: AbortSignal | undefined;
    let sseAbortEventCount = 0;
    const sse401Client = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4878/ws',
      token: 'bad-tok',
      transport: 'sse',
      reconnect: false,
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        capturedSseSignal = init?.signal ?? undefined;
        capturedSseSignal?.addEventListener('abort', () => { sseAbortEventCount += 1; });
        return new Response('Unauthorized', { status: 401 });
      }) as typeof fetch,
    });
    await expect(sse401Client.connect()).rejects.toBeInstanceOf(SignInRefusedError);
    expect(sse401Client.getState().connection).toBe('disconnected');
    expect(sse401Client.getState().lastError).toBeInstanceOf(SignInRefusedError);
    expect(capturedSseSignal).toBeInstanceOf(AbortSignal);
    // Non-OK SSE response aborts its own AbortController immediately and clears sseAbort
    expect(capturedSseSignal?.aborted).toBe(true);
    expect(sseAbortEventCount).toBe(1);
    sse401Client.disconnect();
    expect(sseAbortEventCount).toBe(1);

    // 2. Auto WS close -> SSE 503 fallback transitions to disconnected with lastError before rejecting connect()
    type WsListener = (ev: { data?: string }) => void;
    const autoSockets: FakeWs[] = [];
    class FakeWs {
      readyState = 0;
      private listeners = new Map<string, WsListener[]>();
      constructor(_url: string) {
        autoSockets.push(this);
      }
      addEventListener(type: string, fn: WsListener): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      send(_data: string): void {}
      close(): void {
        this.readyState = 3;
        this.emit('close', {});
      }
      emit(type: string, ev: { data?: string }): void {
        if (type === 'open') this.readyState = 1;
        if (type === 'close') this.readyState = 3;
        for (const fn of this.listeners.get(type) ?? []) fn(ev);
      }
    }

    const autoClient = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4878/ws',
      token: 'tok',
      transport: 'auto',
      reconnect: false,
      heartbeatIntervalMs: 0,
      webSocketImpl: FakeWs as unknown as typeof WebSocket,
      fetchImpl: (async (): Promise<Response> => new Response('Service Unavailable', { status: 503 })) as unknown as typeof fetch,
    });
    const autoP = autoClient.connect();
    // Simulate WS failing/closing before open -> triggers auto SSE fallback -> SSE returns 503
    autoSockets[0]!.emit('close', {});
    await expect(autoP).rejects.toThrow('GoodVibes can\'t be reached at the moment');
    expect(autoClient.getState().connection).toBe('disconnected');
    expect(autoClient.getState().lastError?.message).toBe('GoodVibes can\'t be reached at the moment');

    // 3. Stale WS 'error' listener is ignored after socket replacement or disconnect
    const staleSockets: FakeWs[] = [];
    class TrackedFakeWs extends FakeWs {
      constructor(url: string) {
        super(url);
        staleSockets.push(this);
      }
    }
    const wsClient = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4878/ws',
      token: 'tok',
      transport: 'ws',
      reconnect: false,
      heartbeatIntervalMs: 0,
      webSocketImpl: TrackedFakeWs as unknown as typeof WebSocket,
    });
    const p1 = wsClient.connect();
    const firstSock = staleSockets[0]!;
    firstSock.emit('open', {});
    await p1;
    expect(wsClient.getState().connection).toBe('connected');
    expect(wsClient.getState().lastError).toBeUndefined();

    // Replace active socket with a new connection; stale socket emits error
    const p2 = wsClient.connect();
    const secondSock = staleSockets[1]!;
    secondSock.emit('open', {});
    await p2;
    firstSock.emit('error', {});
    expect(wsClient.getState().connection).toBe('connected');
    expect(wsClient.getState().lastError).toBeUndefined();

    // Disconnect active socket; subsequent stale error on secondSock must also be ignored
    wsClient.disconnect();
    secondSock.emit('error', {});
    expect(wsClient.getState().connection).toBe('disconnected');
    expect(wsClient.getState().lastError).toBeUndefined();
  });

  test('logout() stops transport immediately, wipes all projected state, answers what is to be ended in the service, and blocks post-logout detail hydration', async () => {
    type WsListener = (ev: { data?: string }) => void;
    let activeSock!: FakeLogoutWs;
    class FakeLogoutWs {
      readyState = 0;
      sent: string[] = [];
      closed = false;
      private listeners = new Map<string, WsListener[]>();
      constructor(_url: string) {
        activeSock = this;
      }
      addEventListener(type: string, fn: WsListener): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      send(data: string): void {
        this.sent.push(data);
      }
      close(): void {
        this.closed = true;
        this.readyState = 3;
        this.emit('close', {});
      }
      emit(type: string, ev: { data?: string }): void {
        if (type === 'open') this.readyState = 1;
        if (type === 'close') this.readyState = 3;
        for (const fn of this.listeners.get(type) ?? []) fn(ev);
      }
    }

    const client = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4878/ws',
      httpBaseUrl: 'http://127.0.0.1:4878',
      token: 'secret-session-tok',
      transport: 'ws',
      reconnect: true,
      heartbeatIntervalMs: 0,
      webSocketImpl: FakeLogoutWs as unknown as typeof WebSocket,
      fetchImpl: (async (_input: string | URL | Request, _init?: RequestInit): Promise<Response> => Response.json({ ok: true })) as typeof fetch,
    });

    const connectP = client.connect();
    activeSock.emit('open', {});
    await connectP;

    // Populate ALL projected state fields
    activeSock.emit('message', {
      data: JSON.stringify({
        kind: 'snapshot',
        snapshot: {
          cursor: 20,
          permissionMode: 'full-auto',
          autonomyLevel: 'high',
          defaultDriver: 'claude-code',
          providerDrivers: { anthropic: 'claude-code' },
          drivers: [{ id: 'native', label: 'Native', available: true, configured: true, supportsPty: true, supportsTools: true }],
          projects: [{ id: 'p1', name: 'PrivateRepo', path: '/tmp/private', createdAt: 1, updatedAt: 1 }],
          sessions: [{ id: 's1', projectId: 'p1', title: 'Secret Chat', driverId: 'native', status: 'running', activeTurnId: 't1', createdAt: 1, updatedAt: 20 }],
          approvals: [{ id: 'ap1', sessionId: 's1', turnId: 't1', toolName: 'bash', reason: 'run cmd', status: 'pending', createdAt: 20 }],
          fleet: [{ id: 'f1', sessionId: 's1', label: 'worker-1', role: 'coder', driverId: 'native', status: 'running', createdAt: 20, updatedAt: 20 }],
          previews: [{ id: 'pv1', title: 'App', url: 'http://127.0.0.1:3000', port: 3000, status: 'running', updatedAt: 20 }],
        },
      }),
    });
    activeSock.emit('message', {
      data: JSON.stringify({
        kind: 'event',
        envelope: {
          seq: 21,
          eventId: 'e21',
          ts: 21,
          sessionId: 's1',
          event: { type: 'turn.started', sessionId: 's1', turnId: 't1', userMessageId: 'u1', assistantMessageId: 'a1', driverId: 'native' },
        },
      }),
    });
    activeSock.emit('message', {
      data: JSON.stringify({
        kind: 'event',
        envelope: {
          seq: 22,
          eventId: 'e22',
          ts: 22,
          sessionId: 's1',
          event: { type: 'turn.thinking_delta', sessionId: 's1', turnId: 't1', assistantMessageId: 'a1', delta: 'secret thought' },
        },
      }),
    });
    activeSock.emit('message', {
      data: JSON.stringify({
        kind: 'event',
        envelope: {
          seq: 23,
          eventId: 'e23',
          ts: 23,
          sessionId: 's1',
          event: { type: 'queue.enqueued', item: { id: 'q1', sessionId: 's1', content: 'queued secret', position: 0, createdAt: 23 } },
        },
      }),
    });
    activeSock.emit('message', {
      data: JSON.stringify({
        kind: 'event',
        envelope: {
          seq: 24,
          eventId: 'e24',
          ts: 24,
          sessionId: 's1',
          event: { type: 'checkpoint.created', checkpoint: { id: 'cp1', sessionId: 's1', label: 'before edit', createdAt: 24 } },
        },
      }),
    });
    activeSock.emit('message', {
      data: JSON.stringify({
        kind: 'event',
        envelope: {
          seq: 25,
          eventId: 'e25',
          ts: 25,
          sessionId: 's1',
          event: { type: 'turn.usage', sessionId: 's1', turnId: 't1', usage: { inputTokens: 100, outputTokens: 50 } },
        },
      }),
    });
    activeSock.emit('message', {
      data: JSON.stringify({
        kind: 'event',
        envelope: {
          seq: 26,
          eventId: 'e26',
          ts: 26,
          sessionId: 's1',
          event: { type: 'pty.output', ptyId: 'pty1', chunk: 'terminal secret\n' },
        },
      }),
    });
    activeSock.emit('message', {
      data: JSON.stringify({ kind: 'error', code: 'E_WARN', message: 'prior error' }),
    });

    const preLogout = client.getState();
    expect(preLogout.cursor).toBe(26);
    expect(preLogout.sessions).toHaveLength(1);
    expect(preLogout.messagesBySession['s1']).toHaveLength(1);
    expect(preLogout.thinkingByMessage['a1']).toBe('secret thought');
    expect(preLogout.queuedBySession['s1']).toHaveLength(1);
    expect(preLogout.checkpointsBySession['s1']).toHaveLength(1);
    expect(preLogout.projects).toHaveLength(1);
    expect(preLogout.approvals).toHaveLength(1);
    expect(preLogout.fleet).toHaveLength(1);
    expect(preLogout.previews).toHaveLength(1);
    expect(preLogout.ptyOutputById['pty1']).toBeUndefined();
    expect(client.getPtyBufferedOutput('pty1')).toBe('terminal secret\n');
    expect(preLogout.lastUsageBySession['s1']?.inputTokens).toBe(100);
    expect(preLogout.lastUsageBySession['s1']?.outputTokens).toBe(50);
    // Such a message says nothing about the connection
    expect(preLogout.lastError).toBeUndefined();

    // Start an in-flight RPC before calling logout()
    const pendingRpc = client.call('daemon.ping', {});

    // The transport is stopped and the state wiped at once, whether the service can be reached or not
    expect(client.logout()).toMatchObject({ base: 'http://127.0.0.1:4878', token: 'secret-session-tok' });
    expect(activeSock.closed).toBe(true);
    expect(client.getState()).toEqual(createInitialClientState());
    expect(client.getPtyBufferedOutput('pty1')).toBe('');
    await expect(pendingRpc).rejects.toThrow(/Client logged out/);

    // Late incoming WS frames on the torn-down socket must NOT mutate wiped state
    activeSock.emit('message', {
      data: JSON.stringify({
        kind: 'event',
        envelope: {
          seq: 27,
          eventId: 'e27',
          ts: 27,
          sessionId: 's1',
          event: { type: 'pty.output', ptyId: 'pty1', chunk: 'leaked after logout' },
        },
      }),
    });
    expect(client.getState()).toEqual(createInitialClientState());
    expect(client.getPtyBufferedOutput('pty1')).toBe('');

    // SSE transport: logout() aborts SSE immediately and blocks an in-flight loadSessionDetail from re-hydrating state
    let sseStreamSignal: AbortSignal | undefined;
    let resolveRpcDetail!: (res: Response) => void;
    const sseClient = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4878/ws',
      httpBaseUrl: 'http://127.0.0.1:4878',
      token: 'sse-tok',
      transport: 'sse',
      reconnect: false,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/api/events')) {
          sseStreamSignal = init?.signal ?? undefined;
          const stream = new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(new TextEncoder().encode(': open\n\n'));
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        if (url.endsWith('/api/rpc')) {
          return new Promise<Response>((resolve) => {
            resolveRpcDetail = resolve;
          });
        }
        return Response.json({ ok: true });
      }) as typeof fetch,
    });
    await sseClient.connect();
    expect(sseClient.getState().connection).toBe('connected');
    const inFlightDetail = sseClient.loadSessionDetail('s_sse');
    sseClient.logout();
    expect(sseStreamSignal?.aborted).toBe(true);
    expect(sseClient.getState()).toEqual(createInitialClientState());
    // Resolve in-flight session.detail AFTER logout -> must NOT re-hydrate state!
    resolveRpcDetail(
      Response.json({
        ok: true,
        result: {
          cursor: 5,
          session: { id: 's_sse', projectId: 'p1', title: 'Leaked', driverId: 'native', status: 'idle', activeTurnId: null, createdAt: 1, updatedAt: 5 },
          messages: [{ id: 'm_leak', sessionId: 's_sse', turnId: 't1', role: 'user', content: 'secret', deliveryState: 'sent', createdAt: 1, updatedAt: 1 }],
          queued: [],
          checkpoints: [],
        },
      }),
    );
    await inFlightDetail;
    expect(sseClient.getState()).toEqual(createInitialClientState());
  });

  test('Micro #5: superseded connect() rejects prior openReject & pendingRpc promptly while newer connect() resolves', async () => {
    type WsListener = (ev: { data?: string }) => void;
    const sockets: FakeReconnectSocket[] = [];
    class FakeReconnectSocket {
      readyState = 0;
      sent: string[] = [];
      closed = false;
      private readonly listeners = new Map<string, WsListener[]>();
      constructor(_url: string) {
        sockets.push(this);
      }
      addEventListener(type: string, fn: WsListener): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      send(data: string): void {
        this.sent.push(data);
      }
      close(): void {
        this.closed = true;
        this.readyState = 3;
        this.emit('close', {});
      }
      emit(type: string, ev: { data?: string }): void {
        if (type === 'open') this.readyState = 1;
        if (type === 'close') this.readyState = 3;
        for (const fn of this.listeners.get(type) ?? []) fn(ev);
      }
    }

    const client = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4878/ws',
      token: 'tok',
      transport: 'ws',
      reconnect: false,
      heartbeatIntervalMs: 0,
      webSocketImpl: FakeReconnectSocket as unknown as typeof WebSocket,
    });

    // Overlapping connect() calls: p1 rejects promptly, p2 resolves when its socket opens
    const p1 = client.connect();
    const p2 = client.connect();
    await expect(p1).rejects.toThrow(/Superseded by a new connect\(\) call/);
    expect(sockets).toHaveLength(2);
    expect(sockets[0]!.closed).toBe(true);
    sockets[1]!.emit('open', {});
    await expect(p2).resolves.toBeUndefined();

    // Calling connect() while an RPC is in-flight rejects pendingRpc promptly
    const pendingRpc = client.call('daemon.ping', {});
    const p3 = client.connect();
    await expect(pendingRpc).rejects.toThrow(/WebSocket reconnecting/);
    expect(sockets).toHaveLength(3);
    sockets[2]!.emit('open', {});
    await expect(p3).resolves.toBeUndefined();
    client.disconnect();
  });

  test('Closure R2 #4: stale session.detail after session.deleted does not resurrect session or leak deliveredDeltaLen', async () => {
    const sess = {
      id: 's_del',
      projectId: 'p1',
      title: 'Deleted Target',
      driverId: 'native' as const,
      status: 'running' as const,
      activeTurnId: 't1',
      createdAt: 1,
      updatedAt: 10,
    };
    const streamingMsg = {
      id: 'a_del',
      sessionId: 's_del',
      turnId: 't1',
      role: 'assistant' as const,
      content: 'partial streaming reply',
      thinking: 'partial thought',
      deliveryState: 'streaming' as const,
      createdAt: 2,
      updatedAt: 10,
    };

    // 1. Pure reducer: session.deleted at seq 11 blocks stale session.detail at cursor 10
    let st = createInitialClientState();
    st = applyShellSnapshot(st, {
      cursor: 10,
      permissionMode: 'jev-decides',
      defaultDriver: 'native',
      providerDrivers: {},
      drivers: [],
      projects: [],
      sessions: [sess],
      approvals: [],
      fleet: [],
      previews: [],
    });
    st = applyEnvelope(st, {
      seq: 11,
      eventId: 'e_del_11',
      ts: 11,
      sessionId: 's_del',
      event: { type: 'session.deleted', sessionId: 's_del' },
    });
    expect(st.sessions.find((s) => s.id === 's_del')).toBeUndefined();
    expect(st.deletedAtCursorBySession?.['s_del']).toBe(11);

    const afterStale = applySessionDetail(st, {
      cursor: 10,
      session: sess,
      messages: [streamingMsg],
      queued: [],
      checkpoints: [],
    });
    expect(afterStale).toBe(st);
    expect(afterStale.sessions.find((s) => s.id === 's_del')).toBeUndefined();
    expect(afterStale.messagesBySession['s_del']).toBeUndefined();

    // 2. applyShellSnapshot omitting a session records tombstone and blocks stale detail; re-creation clears it
    let st2 = createInitialClientState();
    st2 = applyShellSnapshot(st2, {
      cursor: 10,
      permissionMode: 'jev-decides',
      defaultDriver: 'native',
      providerDrivers: {},
      drivers: [],
      projects: [],
      sessions: [sess],
      approvals: [],
      fleet: [],
      previews: [],
    });
    st2 = applyShellSnapshot(st2, {
      cursor: 15,
      permissionMode: 'jev-decides',
      defaultDriver: 'native',
      providerDrivers: {},
      drivers: [],
      projects: [],
      sessions: [],
      approvals: [],
      fleet: [],
      previews: [],
    });
    expect(st2.deletedAtCursorBySession?.['s_del']).toBe(15);
    expect(applySessionDetail(st2, { cursor: 10, session: sess, messages: [streamingMsg], queued: [], checkpoints: [] })).toBe(st2);

    // Re-creating the session clears the tombstone so a subsequent detail succeeds
    const recreated = applyEnvelope(st2, {
      seq: 16,
      eventId: 'e_create_16',
      ts: 16,
      sessionId: 's_del',
      event: { type: 'session.created', session: { ...sess, updatedAt: 16 } },
    });
    expect(recreated.deletedAtCursorBySession?.['s_del']).toBeUndefined();
    const afterRecreateDetail = applySessionDetail(recreated, {
      cursor: 16,
      session: { ...sess, updatedAt: 16 },
      messages: [streamingMsg],
      queued: [],
      checkpoints: [],
    });
    expect(afterRecreateDetail.sessions.find((s) => s.id === 's_del')).toBeDefined();
    expect(afterRecreateDetail.messagesBySession['s_del']).toHaveLength(1);

    // 3. GoodVibesClient.loadSessionDetail: stale RPC resolving AFTER session.deleted does not resurrect or leak deliveredDeltaLen
    type WsListener = (ev: { data?: string }) => void;
    let activeSocket!: FakeDelSocket;
    class FakeDelSocket {
      readyState = 1;
      sent: string[] = [];
      private readonly listeners = new Map<string, WsListener[]>();
      constructor(_url: string) {
        activeSocket = this;
        queueMicrotask(() => this.emit('open', {}));
      }
      addEventListener(type: string, fn: WsListener): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      send(data: string): void {
        this.sent.push(data);
      }
      close(): void {
        this.readyState = 3;
      }
      emit(type: string, ev: { data?: string }): void {
        for (const fn of this.listeners.get(type) ?? []) fn(ev);
      }
    }

    const client = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4878/ws',
      token: 'tok',
      transport: 'ws',
      reconnect: false,
      heartbeatIntervalMs: 0,
      webSocketImpl: FakeDelSocket as unknown as typeof WebSocket,
    });
    await client.connect();

    // Seed initial snapshot at cursor 10 containing s_del
    activeSocket.emit('message', {
      data: JSON.stringify({
        kind: 'snapshot',
        snapshot: {
          cursor: 10,
          permissionMode: 'jev-decides',
          defaultDriver: 'native',
          providerDrivers: {},
          drivers: [],
          projects: [],
          sessions: [sess],
          approvals: [],
          fleet: [],
          previews: [],
        },
      }),
    });

    // Start in-flight loadSessionDetail for s_del
    const detailPromise = client.loadSessionDetail('s_del');
    const rpcReq = JSON.parse(activeSocket.sent.at(-1)!) as { requestId: string };

    // Before detail resolves, session.deleted arrives at seq 11
    activeSocket.emit('message', {
      data: JSON.stringify({
        kind: 'event',
        envelope: {
          seq: 11,
          eventId: 'e_ws_del_11',
          ts: 11,
          sessionId: 's_del',
          event: { type: 'session.deleted', sessionId: 's_del' },
        },
      }),
    });
    expect(client.getState().sessions.find((s) => s.id === 's_del')).toBeUndefined();

    // Now stale session.detail (cursor 10) resolves with a streaming message
    activeSocket.emit('message', {
      data: JSON.stringify({
        kind: 'rpc.response',
        requestId: rpcReq.requestId,
        ok: true,
        result: {
          cursor: 10,
          session: sess,
          messages: [streamingMsg],
          queued: [],
          checkpoints: [],
        },
      }),
    });
    await detailPromise;

    // Deleted session MUST NOT be resurrected
    expect(client.getState().sessions.find((s) => s.id === 's_del')).toBeUndefined();
    expect(client.getState().messagesBySession['s_del']).toBeUndefined();

    // Verify deliveredDeltaLen / deliveredThinkingLen were NOT seeded for the dropped streaming message
    const internalMaps = client as unknown as {
      deliveredDeltaLen: Map<string, number>;
      deliveredThinkingLen: Map<string, number>;
    };
    expect(internalMaps.deliveredDeltaLen.has('a_del')).toBe(false);
    expect(internalMaps.deliveredThinkingLen.has('a_del')).toBe(false);
    client.disconnect();
  });

  test('stale applySessionDetail preserves live streaming tools and newer non-streaming messages', () => {
    const sess = {
      id: 's_r12',
      projectId: 'p1',
      title: 'R12 Stale Detail',
      driverId: 'native' as const,
      status: 'running' as const,
      activeTurnId: 't1',
      createdAt: 1,
      updatedAt: 100,
    };
    let state = createInitialClientState();
    state = applyShellSnapshot(state, {
      cursor: 10,
      permissionMode: 'jev-decides',
      defaultDriver: 'native',
      providerDrivers: {},
      drivers: [],
      projects: [],
      sessions: [sess],
      approvals: [],
      fleet: [],
      previews: [],
    });

    // Seed an existing settled message m_done (updatedAt: 200) and a live streaming turn a_stream
    state = applySessionDetail(state, {
      cursor: 10,
      session: sess,
      messages: [
        {
          id: 'm_done',
          sessionId: 's_r12',
          turnId: 't0',
          role: 'assistant',
          content: 'Settled newer reply',
          thinking: 'Settled newer thought',
          deliveryState: 'sent',
          createdAt: 10,
          updatedAt: 200,
        },
      ],
      queued: [],
      checkpoints: [],
    });
    state = applyEnvelope(state, {
      seq: 11,
      eventId: 'e11',
      ts: 11,
      sessionId: 's_r12',
      event: { type: 'turn.started', sessionId: 's_r12', turnId: 't1', userMessageId: 'u1', assistantMessageId: 'a_stream', driverId: 'native' },
    });
    state = applyEnvelope(state, {
      seq: 12,
      eventId: 'e12',
      ts: 12,
      sessionId: 's_r12',
      event: {
        type: 'turn.tool_call',
        sessionId: 's_r12',
        turnId: 't1',
        tool: { callId: 'c1', toolName: 'read_file', label: 'Read file', status: 'running', startedAt: 12 },
      },
    });
    state = applyEnvelope(state, {
      seq: 13,
      eventId: 'e13',
      ts: 13,
      sessionId: 's_r12',
      event: {
        type: 'turn.tool_result',
        sessionId: 's_r12',
        turnId: 't1',
        callId: 'c1',
        status: 'done',
        detail: 'read ok',
        finishedAt: 13,
      },
    });
    state = applyEnvelope(state, {
      seq: 14,
      eventId: 'e14',
      ts: 14,
      sessionId: 's_r12',
      event: {
        type: 'turn.tool_call',
        sessionId: 's_r12',
        turnId: 't1',
        tool: { callId: 'c2', toolName: 'exec', label: 'Exec', status: 'running', startedAt: 14 },
      },
    });
    expect(state.cursor).toBe(14);

    // Stale snapshot (cursor 11 < 14) arrives with older m_done (updatedAt: 100, missing thinking)
    // and older a_stream (with c0 only + c1 still 'running', missing c2)
    state = applySessionDetail(state, {
      cursor: 11,
      session: sess,
      messages: [
        {
          id: 'm_done',
          sessionId: 's_r12',
          turnId: 't0',
          role: 'assistant',
          content: 'Stale older reply',
          deliveryState: 'sent',
          createdAt: 10,
          updatedAt: 100,
        },
        {
          id: 'a_stream',
          sessionId: 's_r12',
          turnId: 't1',
          role: 'assistant',
          content: '',
          deliveryState: 'streaming',
          tools: [
            { callId: 'c0', toolName: 'list_files', label: 'List files', status: 'done', startedAt: 10, finishedAt: 11 },
            { callId: 'c1', toolName: 'read_file', label: 'Read file', status: 'running', startedAt: 12 },
          ],
          createdAt: 11,
          updatedAt: 11,
        },
      ],
      queued: [],
      checkpoints: [],
    });

    // 1. Streaming message merged tools by callId, preferring existing live entries (c1 done, c2 preserved, c0 retained)
    const streamMsg = state.messagesBySession['s_r12']?.find((m) => m.id === 'a_stream');
    expect(streamMsg?.tools?.map((t) => `${t.callId}:${t.status}`)).toEqual(['c0:done', 'c1:done', 'c2:running']);
    expect(streamMsg?.tools?.find((t) => t.callId === 'c1')?.detail).toBe('read ok');

    // 2. Non-streaming message with existing.updatedAt >= m.updatedAt preserved (including thinkingByMessage)
    const doneMsg = state.messagesBySession['s_r12']?.find((m) => m.id === 'm_done');
    expect(doneMsg?.content).toBe('Settled newer reply');
    expect(doneMsg?.updatedAt).toBe(200);
    expect(state.thinkingByMessage['m_done']).toBe('Settled newer thought');

    // Non-vacuous control: fresh authoritative snapshot (cursor 15 >= 14) DOES update m_done and clear thinking
    state = applySessionDetail(state, {
      cursor: 15,
      session: sess,
      messages: [
        {
          id: 'm_done',
          sessionId: 's_r12',
          turnId: 't0',
          role: 'assistant',
          content: 'Authoritative updated reply',
          deliveryState: 'sent',
          createdAt: 10,
          updatedAt: 150,
        },
      ],
      queued: [],
      checkpoints: [],
    });
    expect(state.messagesBySession['s_r12']?.find((m) => m.id === 'm_done')?.content).toBe('Authoritative updated reply');
    expect(state.thinkingByMessage['m_done']).toBeUndefined();
  });

  test('WS message listener guards non-object/throwing frames and call() rejects after disconnect()', async () => {
    class LocalFakeSocket {
      static readonly OPEN = 1;
      readyState = 1;
      readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
      constructor(readonly url: string) {}
      addEventListener(type: string, cb: (ev: unknown) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(cb);
        this.listeners.set(type, list);
      }
      send(_data: string): void {}
      close(): void { this.readyState = 3; }
      emit(type: string, ev: unknown): void {
        for (const cb of this.listeners.get(type) ?? []) cb(ev);
      }
    }
    let sock!: LocalFakeSocket;
    const client = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4879/ws',
      token: 'tok',
      reconnect: false,
      webSocketImpl: class extends LocalFakeSocket {
        constructor(url: string) {
          super(url);
          sock = this;
        }
      } as unknown as typeof WebSocket,
    });
    const connectP = client.connect();
    sock.emit('open', {});
    await connectP;

    // Primitive JSON payloads & malformed frames must NOT throw uncaught from WS message listener
    expect(() => sock.emit('message', { data: 'null' })).not.toThrow();
    expect(() => sock.emit('message', { data: '123' })).not.toThrow();
    expect(() => sock.emit('message', { data: '"hello"' })).not.toThrow();
    expect(() => sock.emit('message', { data: 'true' })).not.toThrow();
    // Malformed delta/snapshot frame with unexpected field types that would throw inside handleFrame
    expect(() => sock.emit('message', { data: JSON.stringify({ kind: 'snapshot', snapshot: null }) })).not.toThrow();
    expect(() => sock.emit('message', { data: JSON.stringify({ kind: 'delta', seq: 1, event: null }) })).not.toThrow();

    // After disconnect(), call() fails fast with 'Client is closed' (WS transport)
    client.disconnect();
    await expect(client.call('shell.snapshot', {})).rejects.toThrow('Client is closed');
  });
});

describe('what an app keeps of chats', () => {
  test('goes only when the service it was written for says that the chat is gone', async () => {
    const saidBy = (serviceId: string) => async <T>() => ({ serviceId, deleted: ['gone', 'copied'], unknown: ['never heard of'] }) as T;
    const call = saidBy('here');
    const service = { getState: () => ({ ...createInitialClientState(), serviceId: 'here' }), call };
    const kept = [
      { sessionId: 'gone', service: 'here' },
      { sessionId: 'only not loaded', service: 'here' },
      { sessionId: 'copied', service: 'the other computer' },
      { sessionId: 'gone' },
      { sessionId: 'never heard of', service: 'here' },
      { sessionId: 'never heard of' },
    ];
    expect(await keptOfDeleted(service, kept, true)).toEqual([kept[0]!, kept[4]!]);
    expect(await keptOfDeleted(service, kept, false)).toEqual([kept[0]!, kept[3]!, kept[4]!]);
    // Another service answers at the same address
    expect(await keptOfDeleted({ ...service, call: saidBy('the other computer') }, kept, false)).toEqual([]);
    // One up to 4.4.0 doesn't say who it is
    expect(await keptOfDeleted({ getState: createInitialClientState, call }, kept, false)).toEqual([]);
  });
});
