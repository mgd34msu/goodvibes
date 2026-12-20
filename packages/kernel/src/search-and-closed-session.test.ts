import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PolicyGate } from '@goodvibes/policy';
import { buildFts5MatchQuery, EventSink } from './event-sink.ts';
import { SessionEngine } from './session-engine.ts';

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('FTS5 surrogate safety and closed-session lifecycle invariants', () => {
  test('unpaired UTF-16 surrogates in search queries never disable FTS5 or drop FTS5 triggers', () => {
    expect(buildFts5MatchQuery('a\uD800')).toBe('"a"*');
    expect(buildFts5MatchQuery('\uD800')).toBeNull();
    expect(buildFts5MatchQuery('\uDFFF')).toBeNull();
    expect(buildFts5MatchQuery('hello\uD800world')).toBe('"helloworld"*');
    // Valid surrogate pairs (emoji) are preserved cleanly
    expect(buildFts5MatchQuery('🚀 launch')).toBe('"launch"*');

    const dir = createTempDir('gv-kernel-fts5-surrogate-');
    try {
      const sink = new EventSink(join(dir, 'events.db'));
      const engine = new SessionEngine(sink, new PolicyGate());
      const proj = engine.upsertProject({ name: 'fts-proj', path: dir });
      const sess = engine.createSession({ projectId: proj.id, title: 'Search Session' });
      const now = Date.now();
      sink.commit([
        {
          sessionId: sess.id,
          event: {
            type: 'message.upserted',
            message: {
              id: 'm-1',
              sessionId: sess.id,
              role: 'assistant',
              content: 'alpha bravo charlie rocket launchpad',
              deliveryState: 'sent',
              createdAt: now,
              updatedAt: now,
            },
          },
        },
      ]);

      expect(sink.getDiagnostics().fts5Enabled).toBe(true);
      const countFtsTriggers = (): number =>
        sink.db.query<{ cnt: number }, []>(
          "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_messages_fts_%'",
        ).get()?.cnt ?? 0;
      expect(countFtsTriggers()).toBe(4);

      // Queries containing unpaired UTF-16 surrogates must not throw, disable FTS5, or drop triggers
      for (const hostileQuery of ['a\uD800', '\uD800', '\uDFFF', 'alpha\uD800', '\uDC00bravo', 'a\uD800b']) {
        const res = sink.searchSessionsAndMessages(hostileQuery);
        expect(Array.isArray(res.messages)).toBe(true);
        expect(sink.getDiagnostics().fts5Enabled).toBe(true);
        expect(countFtsTriggers()).toBe(4);
      }

      // Subsequent normal FTS5 search and newly inserted messages continue syncing through FTS5
      sink.commit([
        {
          sessionId: sess.id,
          event: {
            type: 'message.upserted',
            message: {
              id: 'm-2',
              sessionId: sess.id,
              role: 'assistant',
              content: 'nebula telescope calibration',
              deliveryState: 'sent',
              createdAt: now + 1,
              updatedAt: now + 1,
            },
          },
        },
      ]);
      const normalRes = sink.searchSessionsAndMessages('nebula');
      expect(normalRes.messages.map((m) => m.message.id)).toEqual(['m-2']);
      expect(sink.getDiagnostics().fts5Enabled).toBe(true);
      expect(countFtsTriggers()).toBe(4);

      // Actual structural virtual-table absence still fails open cleanly
      sink.db.exec('DROP TABLE messages_fts');
      const fallbackRes = sink.searchSessionsAndMessages('telescope');
      expect(fallbackRes.messages.map((m) => m.message.id)).toEqual(['m-2']);
      expect(sink.getDiagnostics().fts5Enabled).toBe(false);
      expect(countFtsTriggers()).toBe(0);

      engine.dispose();
      sink.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('closed sessions are never reopened by approval or turn projections and gateToolAction fails closed', async () => {
    const dir = createTempDir('gv-kernel-closed-sess-');
    try {
      const sink = new EventSink(join(dir, 'events.db'));
      const policy = new PolicyGate();
      const engine = new SessionEngine(sink, policy);
      engine.setPermissionMode('ask');
      const proj = engine.upsertProject({ name: 'closed-proj', path: dir });
      const sess = engine.createSession({ projectId: proj.id, title: 'Handed Off Session' });

      const closeSession = (sessionId: string): void => {
        const current = sink.getSession(sessionId)!;
        sink.commit([
          {
            sessionId,
            event: {
              type: 'session.updated',
              session: { ...current, status: 'closed', updatedAt: Date.now() },
            },
          },
        ]);
      };

      // 1. Direct EventSink approval & turn projections on a closed session never flip status away from 'closed'
      closeSession(sess.id);
      expect(sink.getSession(sess.id)?.status).toBe('closed');
      const now = Date.now();
      sink.commit([
        {
          sessionId: sess.id,
          event: {
            type: 'approval.requested',
            approval: {
              id: 'appr-direct-1',
              sessionId: sess.id,
              turnId: 't-1',
              callId: 'c-1',
              toolName: 'exec',
              riskClass: 'exec',
              summary: 'late approval request',
              status: 'pending',
              createdAt: now,
            },
          },
        },
      ]);
      expect(sink.getSession(sess.id)?.status).toBe('closed');

      sink.commit([
        {
          sessionId: sess.id,
          event: {
            type: 'approval.resolved',
            approval: {
              id: 'appr-direct-1',
              sessionId: sess.id,
              turnId: 't-1',
              callId: 'c-1',
              toolName: 'exec',
              riskClass: 'exec',
              summary: 'late approval request',
              status: 'denied',
              decisionReason: 'aborted',
              createdAt: now,
              resolvedAt: now + 1,
            },
          },
        },
      ]);
      expect(sink.getSession(sess.id)?.status).toBe('closed');

      sink.commit([
        {
          sessionId: sess.id,
          event: {
            type: 'turn.started',
            sessionId: sess.id,
            turnId: 't-late',
            userMessageId: 'u-late',
            assistantMessageId: 'a-late',
            driverId: 'native',
          },
        },
      ]);
      expect(sink.getSession(sess.id)?.status).toBe('closed');

      // 2. SessionEngine.gateToolAction fails closed immediately on a closed session without emitting approval.requested
      let approvalRequestedOnClosed = 0;
      const unsubClosed = sink.subscribe((env) => {
        if (env.event.type === 'approval.requested' && env.sessionId === sess.id) {
          approvalRequestedOnClosed += 1;
        }
      });
      const closedGateRes = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't-closed',
        callId: 'c-closed',
        workspaceRoot: dir,
        toolName: 'write',
        riskClass: 'write',
        summary: 'Attempt write on closed session',
      });
      unsubClosed();
      expect(closedGateRes.allowed).toBe(false);
      expect(closedGateRes.reason).toBe('Session is closed');
      expect(approvalRequestedOnClosed).toBe(0);
      expect(sink.getSession(sess.id)?.status).toBe('closed');

      // 3. Closing a session during an in-flight pre-tool hook fails closed before prompting
      const sessHook = engine.createSession({ projectId: proj.id, title: 'Mid-Hook Close' });
      engine.setLifecycleHooks({
        onPreTool: async () => {
          closeSession(sessHook.id);
          return { allow: true };
        },
      });
      const midHookRes = await engine.gateToolAction({
        sessionId: sessHook.id,
        turnId: 't-hook',
        callId: 'c-hook',
        workspaceRoot: dir,
        toolName: 'write',
        riskClass: 'write',
        summary: 'Closed during pre-tool hook',
      });
      engine.setLifecycleHooks(undefined);
      expect(midHookRes.allowed).toBe(false);
      expect(midHookRes.reason).toBe('Session is closed');
      expect(sink.getSession(sessHook.id)?.status).toBe('closed');

      // 4. Closing a session while an approval is pending: resolveApproval(true, always) denies, remembers nothing, and leaves session closed
      const sessPending = engine.createSession({ projectId: proj.id, title: 'Pending Close' });
      let pendingApprovalId: string | undefined;
      const unsubPending = sink.subscribe((env) => {
        if (env.event.type === 'approval.requested' && env.sessionId === sessPending.id) {
          pendingApprovalId = env.event.approval.id;
        }
      });
      const gatePromise = engine.gateToolAction({
        sessionId: sessPending.id,
        turnId: 't-pend',
        callId: 'c-pend',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'Run echo ok',
        command: 'echo ok',
      });
      // Wait one microtask turn for policy.evaluate() to emit approval.requested
      await Promise.resolve();
      await Promise.resolve();
      unsubPending();
      expect(pendingApprovalId).toBeDefined();

      closeSession(sessPending.id);
      expect(sink.getSession(sessPending.id)?.status).toBe('closed');

      const resolvedRecord = engine.resolveApproval(pendingApprovalId!, true, { scope: 'always' });
      expect(resolvedRecord?.status).toBe('denied');
      expect(sink.getSession(sessPending.id)?.status).toBe('closed');

      const pendingGateRes = await gatePromise;
      expect(pendingGateRes.allowed).toBe(false);
      expect(pendingGateRes.reason).toBe('Session is closed');
      expect(sink.getSession(sessPending.id)?.status).toBe('closed');

      // 5. Aborting a pending approval on a closed session also leaves session 'closed'
      const sessAbort = engine.createSession({ projectId: proj.id, title: 'Abort Close' });
      const abortCtrl = new AbortController();
      let abortApprovalSeen = false;
      const unsubAbort = sink.subscribe((env) => {
        if (env.event.type === 'approval.requested' && env.sessionId === sessAbort.id) {
          abortApprovalSeen = true;
        }
      });
      const abortGatePromise = engine.gateToolAction({
        sessionId: sessAbort.id,
        turnId: 't-abort',
        callId: 'c-abort',
        workspaceRoot: dir,
        toolName: 'write',
        riskClass: 'write',
        summary: 'Aborted on closed session',
        signal: abortCtrl.signal,
      });
      await Promise.resolve();
      await Promise.resolve();
      unsubAbort();
      expect(abortApprovalSeen).toBe(true);

      closeSession(sessAbort.id);
      abortCtrl.abort();
      const abortGateRes = await abortGatePromise;
      expect(abortGateRes.allowed).toBe(false);
      expect(abortGateRes.reason).toBe('Session is closed');
      expect(sink.getSession(sessAbort.id)?.status).toBe('closed');

      engine.dispose();
      sink.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
