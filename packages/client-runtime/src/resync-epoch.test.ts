import { describe, expect, test } from 'bun:test';
import {
  applyEnvelope, applySessionDetail, applyShellSnapshot, createInitialClientState, renewOlderMessages, type ClientRuntimeState,
} from './state-reducer.ts';
import { applyFirstDetail } from './replies-here.ts';
import { GoodVibesClient } from './client.ts';
import type { EventEnvelope, MessageRecord, ShellSnapshot } from '@goodvibes/contracts';

function makeSnapshot(cursor: number): ShellSnapshot {
  return {
    cursor,
    permissionMode: 'jev-decides',
    autonomyLevel: 'medium',
    defaultDriver: 'native',
    providerDrivers: {},
    drivers: [],
    projects: [],
    sessions: [
      {
        id: 'sess-1',
        projectId: 'proj-1',
        title: 'Main chat',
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

const message = (id: string, content: string, more: Partial<MessageRecord> = {}): MessageRecord => ({
  id, sessionId: 'sess-1', role: 'assistant', content, deliveryState: 'sent', createdAt: Number(id.slice(2)), updatedAt: Number(id.slice(2)), ...more,
});

describe('A gap in the events', () => {
  test('leaves a chat on the screen until it is loaded again, and nothing from before the gap in it afterwards', () => {
    const session = makeSnapshot(0).sessions[0]!;
    const contents = (state: ClientRuntimeState) => state.messagesBySession['sess-1']?.map(({ content }) => content);
    let state = applySessionDetail(applyShellSnapshot(createInitialClientState(), makeSnapshot(10)), {
      session, cursor: 10, queued: [], checkpoints: [], olderMessages: 2,
      messages: [message('m-3', 'three'), message('m-4', 'four'), message('m-5', 'fi', { turnId: 't', deliveryState: 'streaming' })],
    });
    const before = contents(state);

    state = applyShellSnapshot(state, makeSnapshot(20), true);
    expect(contents(state)).toEqual(before);
    expect(state.behindSessions?.['sess-1']).toBe(true);
    expect(state.resyncEpoch).toBe(1);

    // In the gap the reply came to its end, and the message after it was taken back. While it loads, one more comes in.
    const next: EventEnvelope = { seq: 25, eventId: 'e', sessionId: 'sess-1', ts: 7, event: { type: 'message.upserted', message: message('m-7', 'seven') } };
    state = applyEnvelope(state, next);
    const { state: whole } = applyFirstDetail(state, {
      session, cursor: 22, queued: [], checkpoints: [], olderMessages: 3, messages: [message('m-4', 'four'), message('m-5', 'five')],
    }, [next]);
    expect(contents(whole)).toEqual(['three', 'four', 'five', 'seven']);
    expect(whole.behindSessions?.['sess-1']).toBeUndefined();

    // What stands before the loaded part is read once more too
    const renewed = renewOlderMessages(whole, {
      session, cursor: 25, queued: [], checkpoints: [], olderMessages: 1, messages: [message('m-2', 'two'), message('m-3', 'changed')],
    }, 'm-4');
    expect(contents(renewed)).toEqual(['two', 'changed', 'four', 'five', 'seven']);
    expect(renewed.olderMessagesBySession?.['sess-1']).toBe(1);
  });

  test('GoodVibesClient increments resyncEpoch after the service has reported a gap', async () => {
    let subscribeCount = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, srv) {
        if (new URL(req.url).pathname === '/ws') {
          if (srv.upgrade(req)) return undefined;
        }
        return new Response('Not Found', { status: 404 });
      },
      websocket: {
        open() {},
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as { readonly kind?: string };
          if (msg.kind === 'subscribe') {
            subscribeCount += 1;
            ws.send(JSON.stringify({ kind: 'snapshot', snapshot: makeSnapshot(subscribeCount * 100) }));
            if (subscribeCount === 1) {
              ws.send(JSON.stringify({ kind: 'gap', expectedSeq: 101, currentSeq: 1120 }));
              ws.send(JSON.stringify({ kind: 'snapshot', snapshot: makeSnapshot(1120) }));
            }
          }
        },
      },
    });

    const client = new GoodVibesClient({
      wsUrl: `ws://127.0.0.1:${server.port}/ws`,
      reconnect: false,
    });
    try {
      let resolveResynced: (() => void) | null = null;
      const resyncedPromise = new Promise<void>((resolve) => {
        resolveResynced = resolve;
      });
      const unsub = client.subscribeState((st) => {
        if ((st.resyncEpoch ?? 0) >= 1) {
          resolveResynced?.();
        }
      });
      await client.connect();
      await resyncedPromise;
      unsub();
      expect(client.getState().resyncEpoch).toBe(1);
      expect(client.getState().cursor).toBe(1120);
    } finally {
      client.disconnect();
      server.stop(true);
    }
  });
});
