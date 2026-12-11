import { describe, expect, test } from 'bun:test';
import { applyEnvelope, applyShellSnapshot, createInitialClientState } from './index.ts';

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
  });
});
