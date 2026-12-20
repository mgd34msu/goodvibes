import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, SessionDetailSnapshot, ShellSnapshot, WsClientFrame, WsServerFrame } from '@goodvibes/contracts';
import {
  applyEnvelope,
  applyShellSnapshot,
  createInitialClientState,
  GoodVibesClient,
  type ClientRuntimeState,
} from './index.ts';

function makeBaseSnapshot(cursor = 1): ShellSnapshot {
  return {
    cursor,
    permissionMode: 'jev-decides',
    autonomyLevel: 'medium',
    defaultDriver: 'native',
    providerDrivers: {},
    drivers: [],
    projects: [{ id: 'p1', name: 'proj', path: '/tmp/proj', createdAt: 1, updatedAt: 1 }],
    sessions: [
      {
        id: 's1',
        projectId: 'p1',
        title: 'Session 1',
        driverId: 'native',
        status: 'idle',
        activeTurnId: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    approvals: [],
    fleet: [],
    previews: [],
  };
}

class MockSocket extends EventTarget implements WebSocket {
  static readonly CONNECTING = 0 as const;
  static readonly OPEN = 1 as const;
  static readonly CLOSING = 2 as const;
  static readonly CLOSED = 3 as const;

  readonly CONNECTING = 0 as const;
  readonly OPEN = 1 as const;
  readonly CLOSING = 2 as const;
  readonly CLOSED = 3 as const;

  binaryType: BinaryType = 'blob';
  bufferedAmount = 0;
  extensions = '';
  protocol = '';
  readyState: 0 | 1 | 2 | 3 = 0;
  readonly url: string;
  onclose: ((this: WebSocket, ev: CloseEvent) => unknown) | null = null;
  onerror: ((this: WebSocket, ev: Event) => unknown) | null = null;
  onmessage: ((this: WebSocket, ev: MessageEvent) => unknown) | null = null;
  onopen: ((this: WebSocket, ev: Event) => unknown) | null = null;

  readonly sent: string[] = [];

  constructor(url: string | URL, _protocols?: string | string[]) {
    super();
    this.url = typeof url === 'string' ? url : url.toString();
    MockSocket.latest = this;
  }

  static latest: MockSocket | null = null;

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    if (typeof data === 'string') {
      this.sent.push(data);
    }
  }

  close(_code?: number, _reason?: string): void {
    this.readyState = 3;
    const ev = new CloseEvent('close');
    this.onclose?.call(this, ev);
    this.dispatchEvent(ev);
  }

  triggerOpen(): void {
    this.readyState = 1;
    const ev = new Event('open');
    this.onopen?.call(this, ev);
    this.dispatchEvent(ev);
  }

  triggerServerFrame(frame: WsServerFrame): void {
    const ev = new MessageEvent('message', { data: JSON.stringify(frame) });
    this.onmessage?.call(this, ev);
    this.dispatchEvent(ev);
  }
}

describe('WL-P1-G5-02: Decoupled pty.output & stateFlushMode', () => {
  test('100 pty.output frames trigger 0 subscribeState notifications while subscribeEvents and getPtyBufferedOutput() receive all output', async () => {
    MockSocket.latest = null;
    const client = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4878/ws',
      transport: 'ws',
      reconnect: false,
      heartbeatIntervalMs: 0,
      webSocketImpl: MockSocket,
    });

    const connectP = client.connect();
    const sock = MockSocket.latest!;
    expect(sock).not.toBeNull();
    sock.triggerOpen();
    await connectP;

    sock.triggerServerFrame({ kind: 'snapshot', snapshot: makeBaseSnapshot(10) });

    let stateNotifications = 0;
    const unsubState = client.subscribeState(() => {
      stateNotifications += 1;
    });
    const receivedEvents: EventEnvelope[] = [];
    const unsubEvents = client.subscribeEvents((env) => {
      receivedEvents.push(env);
    });

    let expectedOutput = '';
    for (let i = 0; i < 100; i += 1) {
      const chunk = `line-${i}\n`;
      expectedOutput += chunk;
      sock.triggerServerFrame({
        kind: 'event',
        envelope: {
          seq: 11 + i,
          eventId: `pty_ev_${i}`,
          ts: 1000 + i,
          sessionId: 's1',
          event: { type: 'pty.output', ptyId: 'pty_1', chunk },
        },
      });
    }

    expect(stateNotifications).toBe(0);
    expect(receivedEvents.length).toBe(100);
    expect(client.getPtyBufferedOutput('pty_1')).toBe(expectedOutput);
    expect(client.getState().ptyOutputById).toEqual({});
    expect(client.getState().cursor).toBe(110);

    // Ring buffer caps output at 64 KiB and pty.exited clears it with 0 state notifications
    const largeChunk = 'X'.repeat(70 * 1024);
    sock.triggerServerFrame({
      kind: 'event',
      envelope: {
        seq: 111,
        eventId: 'pty_large',
        ts: 2000,
        sessionId: 's1',
        event: { type: 'pty.output', ptyId: 'pty_1', chunk: largeChunk },
      },
    });
    expect(stateNotifications).toBe(0);
    expect(client.getPtyBufferedOutput('pty_1').length).toBe(64 * 1024);

    sock.triggerServerFrame({
      kind: 'event',
      envelope: {
        seq: 112,
        eventId: 'pty_exit',
        ts: 2001,
        sessionId: 's1',
        event: { type: 'pty.exited', ptyId: 'pty_1', exitCode: 0 },
      },
    });
    expect(stateNotifications).toBe(0);
    expect(client.getPtyBufferedOutput('pty_1')).toBe('');
    expect(receivedEvents.length).toBe(102);

    unsubState();
    unsubEvents();
    client.dispose();
  });

  test('trackPtyOutputInState opt-in preserves legacy state.ptyOutputById projection', async () => {
    MockSocket.latest = null;
    const client = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4878/ws',
      transport: 'ws',
      reconnect: false,
      heartbeatIntervalMs: 0,
      trackPtyOutputInState: true,
      webSocketImpl: MockSocket,
    });

    const connectP = client.connect();
    const sock = MockSocket.latest!;
    sock.triggerOpen();
    await connectP;
    sock.triggerServerFrame({ kind: 'snapshot', snapshot: makeBaseSnapshot(1) });

    let stateNotifications = 0;
    client.subscribeState(() => { stateNotifications += 1; });

    sock.triggerServerFrame({
      kind: 'event',
      envelope: {
        seq: 2,
        eventId: 'pty_optin_1',
        ts: 100,
        event: { type: 'pty.output', ptyId: 'pty_legacy', chunk: 'hello legacy\n' },
      },
    });

    expect(stateNotifications).toBe(1);
    expect(client.getState().ptyOutputById['pty_legacy']).toBe('hello legacy\n');
    expect(client.getPtyBufferedOutput('pty_legacy')).toBe('hello legacy\n');
    client.dispose();
  });

  test('stateFlushMode: microtask coalesces 20 rapid WS frames into 1 subscribeState notification while keeping subscribeEvents immediate', async () => {
    MockSocket.latest = null;
    const client = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4878/ws',
      transport: 'ws',
      reconnect: false,
      heartbeatIntervalMs: 0,
      stateFlushMode: 'microtask',
      webSocketImpl: MockSocket,
    });

    const connectP = client.connect();
    const sock = MockSocket.latest!;
    sock.triggerOpen();
    await connectP;

    sock.triggerServerFrame({ kind: 'snapshot', snapshot: makeBaseSnapshot(1) });
    sock.triggerServerFrame({
      kind: 'event',
      envelope: {
        seq: 2,
        eventId: 'ev_start',
        ts: 10,
        sessionId: 's1',
        event: {
          type: 'turn.started',
          sessionId: 's1',
          turnId: 't1',
          userMessageId: 'u1',
          assistantMessageId: 'a1',
          driverId: 'native',
        },
      },
    });
    // Flush initial snapshot + turn.started microtask before starting burst measurement
    await Promise.resolve();

    const notifiedStates: ClientRuntimeState[] = [];
    const receivedEvents: EventEnvelope[] = [];
    client.subscribeState((s) => { notifiedStates.push(s); });
    client.subscribeEvents((e) => { receivedEvents.push(e); });

    let expectedContent = '';
    for (let i = 0; i < 20; i += 1) {
      const chunk = `w${i} `;
      const offset = expectedContent.length;
      expectedContent += chunk;
      sock.triggerServerFrame({
        kind: 'event',
        envelope: {
          seq: 0,
          eventId: `live_${i}`,
          ts: 100 + i,
          sessionId: 's1',
          event: {
            type: 'turn.delta',
            sessionId: 's1',
            turnId: 't1',
            assistantMessageId: 'a1',
            delta: chunk,
            offset,
          },
        },
      });
    }

    // Events fired synchronously and getState() already reflects all 20 frames,
    // while subscribeState has NOT fired yet before the microtask boundary.
    expect(receivedEvents.length).toBe(20);
    expect(notifiedStates.length).toBe(0);
    expect(client.getState().messagesBySession['s1']?.find((m) => m.id === 'a1')?.content).toBe(expectedContent);

    // After microtask flush, subscribeState fired ONCE with the latest coalesced state.
    await Promise.resolve();
    expect(notifiedStates.length).toBe(1);
    expect(notifiedStates[0]?.messagesBySession['s1']?.find((m) => m.id === 'a1')?.content).toBe(expectedContent);

    client.dispose();
  });
});

describe('WL-P1-G5-01 / BR1: turn.delta_ack reducer & lag recovery', () => {
  test('advances cursor cleanly when caught up and flags needsResync when lagging on text or thinking ack', () => {
    let state = applyShellSnapshot(createInitialClientState(), makeBaseSnapshot(5));
    state = applyEnvelope(state, {
      seq: 6,
      eventId: 'e6',
      ts: 6,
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
      seq: 0,
      eventId: 'live1',
      ts: 7,
      sessionId: 's1',
      event: {
        type: 'turn.delta',
        sessionId: 's1',
        turnId: 't1',
        assistantMessageId: 'a1',
        delta: 'Hello world',
        offset: 0,
      },
    });
    state = applyEnvelope(state, {
      seq: 0,
      eventId: 'live_think1',
      ts: 8,
      sessionId: 's1',
      event: {
        type: 'turn.thinking_delta',
        sessionId: 's1',
        turnId: 't1',
        assistantMessageId: 'a1',
        delta: 'plan',
        offset: 0,
      },
    });

    // Caught-up text ack advances cursor monotonically without flagging resync or duplicating text
    state = applyEnvelope(state, {
      seq: 7,
      eventId: 'ack1',
      ts: 9,
      sessionId: 's1',
      event: {
        type: 'turn.delta_ack',
        sessionId: 's1',
        turnId: 't1',
        assistantMessageId: 'a1',
        deltaKind: 'text',
        offset: 0,
        length: 11,
      },
    });
    expect(state.cursor).toBe(7);
    expect(state.needsResync).toBeUndefined();
    expect(state.messagesBySession['s1']?.find((m) => m.id === 'a1')?.content).toBe('Hello world');

    // Caught-up thinking ack advances cursor monotonically without flagging resync
    state = applyEnvelope(state, {
      seq: 8,
      eventId: 'ack2',
      ts: 10,
      sessionId: 's1',
      event: {
        type: 'turn.delta_ack',
        sessionId: 's1',
        turnId: 't1',
        assistantMessageId: 'a1',
        deltaKind: 'thinking',
        offset: 0,
        length: 4,
      },
    });
    expect(state.cursor).toBe(8);
    expect(state.needsResync).toBeUndefined();
    expect(state.thinkingByMessage['a1']).toBe('plan');

    // Lagging text ack (client missed live delta [11, 25)) advances cursor AND flags needsResync
    state = applyEnvelope(state, {
      seq: 9,
      eventId: 'ack3',
      ts: 11,
      sessionId: 's1',
      event: {
        type: 'turn.delta_ack',
        sessionId: 's1',
        turnId: 't1',
        assistantMessageId: 'a1',
        deltaKind: 'text',
        offset: 11,
        length: 14,
      },
    });
    expect(state.cursor).toBe(9);
    expect(state.needsResync).toBe(true);
    expect(state.resyncSessionIds).toEqual(['s1']);
  });

  test('GoodVibesClient automatically triggers session.detail recovery when turn.delta_ack detects missed live delta', async () => {
    MockSocket.latest = null;
    const client = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4878/ws',
      transport: 'ws',
      reconnect: false,
      heartbeatIntervalMs: 0,
      webSocketImpl: MockSocket,
    });

    const connectP = client.connect();
    const sock = MockSocket.latest!;
    sock.triggerOpen();
    await connectP;

    sock.triggerServerFrame({ kind: 'snapshot', snapshot: makeBaseSnapshot(5) });
    sock.triggerServerFrame({
      kind: 'event',
      envelope: {
        seq: 6,
        eventId: 'e6',
        ts: 6,
        sessionId: 's1',
        event: {
          type: 'turn.started',
          sessionId: 's1',
          turnId: 't1',
          userMessageId: 'u1',
          assistantMessageId: 'a1',
          driverId: 'native',
        },
      },
    });

    // Clear initial subscribe frame so we can inspect outbound RPCs cleanly
    sock.sent.length = 0;

    // Deliver a turn.delta_ack when the client missed the live delta (content is still '')
    sock.triggerServerFrame({
      kind: 'event',
      envelope: {
        seq: 7,
        eventId: 'ack_lag',
        ts: 7,
        sessionId: 's1',
        event: {
          type: 'turn.delta_ack',
          sessionId: 's1',
          turnId: 't1',
          assistantMessageId: 'a1',
          deltaKind: 'text',
          offset: 0,
          length: 18,
        },
      },
    });

    expect(client.getState().cursor).toBe(7);
    expect(client.getState().needsResync).toBe(true);
    expect(sock.sent.length).toBe(1);

    const req = JSON.parse(sock.sent[0]!) as Extract<WsClientFrame, { kind: 'rpc.request' }>;
    expect(req.kind).toBe('rpc.request');
    expect(req.method).toBe('session.detail');

    const recoveredDetail: SessionDetailSnapshot = {
      cursor: 7,
      session: {
        id: 's1',
        projectId: 'p1',
        title: 'Session 1',
        driverId: 'native',
        status: 'running',
        activeTurnId: 't1',
        createdAt: 1,
        updatedAt: 7,
      },
      messages: [
        {
          id: 'a1',
          sessionId: 's1',
          turnId: 't1',
          role: 'assistant',
          content: 'recovered streaming',
          driverId: 'native',
          deliveryState: 'streaming',
          tools: [],
          createdAt: 6,
          updatedAt: 7,
        },
      ],
      queued: [],
      checkpoints: [],
    };
    const resyncCleared = new Promise<void>((resolve) => {
      const unsub = client.subscribeState((s) => {
        if (s.needsResync === undefined) {
          unsub();
          resolve();
        }
      });
    });

    sock.triggerServerFrame({
      kind: 'rpc.response',
      requestId: req.requestId,
      ok: true,
      result: recoveredDetail,
    });
    await resyncCleared;

    expect(client.getState().needsResync).toBeUndefined();
    expect(client.getState().messagesBySession['s1']?.find((m) => m.id === 'a1')?.content).toBe('recovered streaming');

    // Subsequent live delta appends cleanly at offset 19 without duplicating or dropping text
    sock.triggerServerFrame({
      kind: 'event',
      envelope: {
        seq: 0,
        eventId: 'live_after_resync',
        ts: 8,
        sessionId: 's1',
        event: {
          type: 'turn.delta',
          sessionId: 's1',
          turnId: 't1',
          assistantMessageId: 'a1',
          delta: ' tail!',
          offset: 19,
        },
      },
    });
    expect(client.getState().messagesBySession['s1']?.find((m) => m.id === 'a1')?.content).toBe('recovered streaming tail!');

    client.dispose();
  });
});
