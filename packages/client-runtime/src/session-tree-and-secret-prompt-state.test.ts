import { describe, expect, test } from 'bun:test';
import type {
  CheckpointRecord,
  EventEnvelope,
  OneUseSecretPromptRecord,
  SessionDetailSnapshot,
  SessionRecord,
  ShellSnapshot,
} from '@goodvibes/contracts';
import {
  applyEnvelope,
  applySessionDetail,
  applySessionEvent,
  applyShellSnapshot,
  createInitialClientState,
} from './state-reducer.ts';

function makeSession(overrides?: Partial<SessionRecord>): SessionRecord {
  return {
    id: 'sess_p6_1',
    title: 'Multi-Repo Durable Session',
    driverId: 'native',
    projectId: 'proj_a',
    workspaceRoots: [
      {
        path: '/repo/a',
        projectId: 'proj_a',
        role: 'primary',
        attachedAt: 1000,
      },
      {
        path: '/repo/b',
        projectId: 'proj_b',
        role: 'attached',
        branchName: 'feat/sync',
        readOnly: true,
        attachedAt: 1010,
      },
    ],
    activeLeafId: 'msg_leaf_2',
    status: 'running',
    activeTurnId: 'turn_1',
    createdAt: 1000,
    updatedAt: 1010,
    ...overrides,
  };
}

function makePrompt(overrides?: Partial<OneUseSecretPromptRecord>): OneUseSecretPromptRecord {
  return {
    id: 'sp_1',
    sessionId: 'sess_p6_1',
    turnId: 'turn_1',
    label: 'Deploy Token',
    description: 'Needed once for staging verification',
    allowedToolName: 'http_fetch',
    allowedHost: 'staging.example.test',
    status: 'pending',
    expiresAt: 9_000_000,
    createdAt: 2000,
    ...overrides,
  };
}

describe('Client-runtime session tree, durable turns, and secret prompt state reducer', () => {
  test('tracks turn.suspended, signal.delivered, and turn.resumed transitions cleanly', () => {
    let state = createInitialClientState();
    state = applySessionEvent(state, { type: 'session.created', session: makeSession() }, false, 1, 1000);
    expect(state.sessions[0]?.status).toBe('running');

    const suspendedEnv: EventEnvelope = {
      seq: 2,
      eventId: 'ev_2',
      ts: 2000,
      sessionId: 'sess_p6_1',
      event: {
        type: 'turn.suspended',
        sessionId: 'sess_p6_1',
        turnId: 'turn_1',
        suspensionId: 'susp_1',
        reason: 'Waiting for deploy approval signal',
        signalName: 'deploy_approved',
        wakeAt: 3000,
        at: 2000,
      },
    };
    state = applyEnvelope(state, suspendedEnv);
    expect(state.cursor).toBe(2);
    expect(state.sessions[0]?.status).toBe('suspended');
    expect(state.suspendedBySession?.['sess_p6_1']).toEqual({
      suspensionId: 'susp_1',
      reason: 'Waiting for deploy approval signal',
      signalName: 'deploy_approved',
      wakeAt: 3000,
      suspendedAt: 2000,
    });

    const signalEnv: EventEnvelope = {
      seq: 3,
      eventId: 'ev_3',
      ts: 2500,
      sessionId: 'sess_p6_1',
      event: {
        type: 'signal.delivered',
        sessionId: 'sess_p6_1',
        signalId: 'sig_1',
        signalName: 'deploy_approved',
        idempotencyKey: 'idem_1',
        at: 2500,
      },
    };
    state = applyEnvelope(state, signalEnv);
    expect(state.cursor).toBe(3);
    expect(state.lastSignalBySession?.['sess_p6_1']).toEqual({
      signalId: 'sig_1',
      signalName: 'deploy_approved',
      idempotencyKey: 'idem_1',
      at: 2500,
    });

    const resumedEnv: EventEnvelope = {
      seq: 4,
      eventId: 'ev_4',
      ts: 2600,
      sessionId: 'sess_p6_1',
      event: {
        type: 'turn.resumed',
        sessionId: 'sess_p6_1',
        turnId: 'turn_1',
        suspensionId: 'susp_1',
        resumedBy: 'signal',
        signalName: 'deploy_approved',
        at: 2600,
      },
    };
    state = applyEnvelope(state, resumedEnv);
    expect(state.cursor).toBe(4);
    expect(state.sessions[0]?.status).toBe('running');
    expect(state.suspendedBySession).toBeUndefined();
  });

  test('tracks secret_prompt.requested and secret_prompt.resolved without storing raw secrets', () => {
    let state = createInitialClientState();
    state = applySessionEvent(state, { type: 'session.created', session: makeSession() }, false, 1, 1000);

    const promptWithExtraField = Object.assign(makePrompt(), {
      rawSecret: 'must-never-be-copied',
      value: 'also-never-copied',
    });
    state = applySessionEvent(
      state,
      { type: 'secret_prompt.requested', prompt: promptWithExtraField },
      false,
      2,
      2000,
    );

    expect(state.pendingSecretPrompts).toHaveLength(1);
    const stored = state.pendingSecretPrompts[0]!;
    expect(stored.id).toBe('sp_1');
    expect(stored.label).toBe('Deploy Token');
    expect(stored.allowedToolName).toBe('http_fetch');
    expect(stored.allowedHost).toBe('staging.example.test');
    expect('rawSecret' in stored).toBe(false);
    expect('value' in stored).toBe(false);

    // Resolving removes it from pendingSecretPrompts
    state = applySessionEvent(
      state,
      {
        type: 'secret_prompt.resolved',
        promptId: 'sp_1',
        sessionId: 'sess_p6_1',
        status: 'submitted',
        resolvedAt: 2500,
      },
      false,
      3,
      2500,
    );
    expect(state.pendingSecretPrompts).toHaveLength(0);
  });

  test('session.deleted removes pending secret prompts and suspension state for that session', () => {
    let state = createInitialClientState();
    state = applySessionEvent(state, { type: 'session.created', session: makeSession({ id: 'sess_a' }) }, false, 1, 1000);
    state = applySessionEvent(state, { type: 'session.created', session: makeSession({ id: 'sess_b' }) }, false, 2, 1000);
    state = applySessionEvent(state, {
      type: 'turn.suspended',
      sessionId: 'sess_a',
      suspensionId: 'susp_a',
      reason: 'sleep',
    }, false, 3, 1100);
    state = applySessionEvent(state, {
      type: 'secret_prompt.requested',
      prompt: makePrompt({ id: 'sp_a', sessionId: 'sess_a' }),
    }, false, 4, 1200);
    state = applySessionEvent(state, {
      type: 'secret_prompt.requested',
      prompt: makePrompt({ id: 'sp_b', sessionId: 'sess_b' }),
    }, false, 5, 1300);

    state = applySessionEvent(state, { type: 'session.deleted', sessionId: 'sess_a' }, false, 6, 1400);
    expect(state.pendingSecretPrompts.map((p) => p.id)).toEqual(['sp_b']);
    expect(state.suspendedBySession?.['sess_a']).toBeUndefined();
  });

  test('preserves multi-repo workspaceRoots, activeLeafId, and checkpoint groupId/repoPath/projectId', () => {
    const sess = makeSession();
    const cpA: CheckpointRecord = {
      id: 'cp_a',
      sessionId: sess.id,
      turnId: 'turn_1',
      groupId: 'grp_1',
      repoPath: '/repo/a',
      projectId: 'proj_a',
      refName: 'refs/goodvibes/checkpoints/sess_p6_1/cp_a',
      commitSha: '1111111111111111111111111111111111111111',
      label: 'Turn 1 (repo A)',
      createdAt: 1500,
    };
    const cpB: CheckpointRecord = {
      id: 'cp_b',
      sessionId: sess.id,
      turnId: 'turn_1',
      groupId: 'grp_1',
      repoPath: '/repo/b',
      projectId: 'proj_b',
      refName: 'refs/goodvibes/checkpoints/sess_p6_1/cp_b',
      commitSha: '2222222222222222222222222222222222222222',
      label: 'Turn 1 (repo B)',
      createdAt: 1501,
    };

    const snap: ShellSnapshot = {
      cursor: 10,
      permissionMode: 'jev-decides',
      autonomyLevel: 'medium',
      defaultDriver: 'native',
      providerDrivers: {},
      drivers: [],
      projects: [],
      sessions: [sess],
      approvals: [],
      fleet: [],
      previews: [],
    };
    let state = applyShellSnapshot(createInitialClientState(), snap);
    expect(state.sessions[0]?.workspaceRoots).toHaveLength(2);
    expect(state.sessions[0]?.workspaceRoots?.[1]?.readOnly).toBe(true);
    expect(state.sessions[0]?.activeLeafId).toBe('msg_leaf_2');

    const detail: SessionDetailSnapshot = {
      cursor: 12,
      session: { ...sess, activeLeafId: 'msg_leaf_3' },
      messages: [],
      queued: [],
      checkpoints: [cpA],
    };
    state = applySessionDetail(state, detail);
    expect(state.sessions[0]?.activeLeafId).toBe('msg_leaf_3');
    expect(state.checkpointsBySession[sess.id]?.[0]?.groupId).toBe('grp_1');
    expect(state.checkpointsBySession[sess.id]?.[0]?.repoPath).toBe('/repo/a');
    expect(state.checkpointsBySession[sess.id]?.[0]?.projectId).toBe('proj_a');

    state = applySessionEvent(state, { type: 'checkpoint.created', checkpoint: cpB }, false, 13, 1501);
    const cps = state.checkpointsBySession[sess.id] ?? [];
    expect(cps).toHaveLength(2);
    expect(cps[0]?.groupId).toBe('grp_1');
    expect(cps[0]?.repoPath).toBe('/repo/b');
    expect(cps[0]?.projectId).toBe('proj_b');
  });
});
