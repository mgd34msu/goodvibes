import { describe, expect, test } from 'bun:test';
import { applyShellSnapshot, createInitialClientState } from './state-reducer.ts';
import { GoodVibesClient } from './client.ts';
import type { ShellSnapshot } from '@goodvibes/contracts';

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

describe('resyncEpoch monotonic tracking across snapshot resyncs after a gap', () => {
  test('applyShellSnapshot increments resyncEpoch only when clearDetailCaches is true', () => {
    let state = createInitialClientState();
    expect(state.resyncEpoch).toBe(0);

    // Normal shell snapshot preserves resyncEpoch
    state = applyShellSnapshot(state, makeSnapshot(10), false);
    expect(state.resyncEpoch).toBe(0);

    // Seed cached messages in state
    state = {
      ...state,
      messagesBySession: {
        'sess-1': [
          {
            id: 'm-1',
            sessionId: 'sess-1',
            role: 'user',
            content: 'hello',
            deliveryState: 'sent',
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      },
    };

    // The snapshot after a gap clears cached messages and increments resyncEpoch so WebUI reloads session detail
    state = applyShellSnapshot(state, makeSnapshot(20), true);
    expect(state.messagesBySession['sess-1']).toBeUndefined();
    expect(state.resyncEpoch).toBe(1);

    // Subsequent normal snapshot keeps epoch at 1
    state = applyShellSnapshot(state, makeSnapshot(21), false);
    expect(state.resyncEpoch).toBe(1);

    // Another gap increments epoch to 2
    state = applyShellSnapshot(state, makeSnapshot(30), true);
    expect(state.resyncEpoch).toBe(2);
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
