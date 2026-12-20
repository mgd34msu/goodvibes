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

  test('outbox prunes completed rows on markOutboxDone and deletes all rows (including running/done) on session.deleted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-kernel-outbox-prune-'));
    try {
      const sink = new EventSink(join(dir, 'kernel.db'));
      const engine = new SessionEngine(sink, new PolicyGate());
      const proj = engine.upsertProject({ name: 'OutboxPrune', path: dir });
      const sessDone = engine.createSession({ projectId: proj.id, title: 'Completed Turn' });
      const sessDel = engine.createSession({ projectId: proj.id, title: 'Deleted Running Turn' });

      // Completed turn outbox row must be pruned on markOutboxDone (no lingering prompt/attachments)
      let doneResolve!: () => void;
      const donePromise = new Promise<void>((r) => { doneResolve = r; });
      let runningStartedResolve!: () => void;
      const runningStarted = new Promise<void>((r) => { runningStartedResolve = r; });
      let unblockRunning!: () => void;
      const runningBlock = new Promise<void>((r) => { unblockRunning = r; });

      engine.setTurnExecutor(async (ctx) => {
        if (ctx.session.id === sessDone.id) {
          engine.settleTurnCompleted(ctx.session.id, ctx.turnId, ctx.assistantMessageId, 'done-reply');
          doneResolve();
          return;
        }
        runningStartedResolve();
        await runningBlock;
      });

      engine.sendMessage(sessDone.id, 'secret-completed-prompt-data');
      await donePromise;
      await Promise.resolve();
      await Promise.resolve();
      const doneRows = sink.db.query<{ id: number; payload_json: string }, [string]>(
        'SELECT id, payload_json FROM outbox WHERE session_id = ?',
      ).all(sessDone.id);
      expect(doneRows).toHaveLength(0);

      // In-flight running + legacy done outbox rows for a deleted session must be removed immediately
      engine.sendMessage(sessDel.id, 'secret-inflight-prompt-data');
      await runningStarted;
      sink.db.query(
        "INSERT INTO outbox (event_seq, kind, payload_json, session_id, replay_class, status, attempts, next_attempt_at, max_attempts, created_at) VALUES (0, 'run_turn', ?, ?, 'process_bound', 'done', 1, 0, 3, ?)",
      ).run(JSON.stringify({ sessionId: sessDel.id, prompt: 'legacy-done-prompt' }), sessDel.id, Date.now());

      engine.deleteSession(sessDel.id);
      unblockRunning();
      await Promise.resolve();
      await Promise.resolve();

      const remainingForDeleted = sink.db.query<{ id: number; status: string }, [string]>(
        'SELECT id, status FROM outbox WHERE session_id = ?',
      ).all(sessDel.id);
      expect(remainingForDeleted).toHaveLength(0);

      engine.dispose();
      sink.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('SessionEngine enforces closed-session immutability in runEffectRow after onPreTurn, updateSession, and editQueuedMessage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-kernel-closed-guards-'));
    try {
      const sink = new EventSink(join(dir, 'kernel.db'));
      const engine = new SessionEngine(sink, new PolicyGate());
      const proj = engine.upsertProject({ name: 'ClosedGuards', path: dir });
      const sess = engine.createSession({ projectId: proj.id, title: 'Close During PreTurn' });

      let preTurnEnteredResolve!: () => void;
      const preTurnEntered = new Promise<void>((r) => { preTurnEnteredResolve = r; });
      let resolvePreTurn!: (v: { allow: boolean }) => void;
      const preTurnGate = new Promise<{ allow: boolean }>((r) => { resolvePreTurn = r; });
      let executorCalls = 0;

      engine.setLifecycleHooks({
        onPreTurn: async () => {
          preTurnEnteredResolve();
          return await preTurnGate;
        },
      });
      engine.setTurnExecutor(async () => {
        executorCalls += 1;
      });

      engine.sendMessage(sess.id, 'turn before close');
      await preTurnEntered;

      // Enqueue a follow-up while running so we can also test editQueuedMessage guards
      const queued = engine.sendMessage(sess.id, 'queued follow-up');
      expect(queued.queued).toBe(true);
      expect(() => engine.editQueuedMessage(sess.id, queued.messageId, '   ')).toThrow(/cannot be empty/i);
      expect(engine.editQueuedMessage(sess.id, queued.messageId, 'updated follow-up')).toBe(true);

      // Directly close the session at the EventSink layer while onPreTurn is awaiting
      const cur = sink.getSession(sess.id)!;
      sink.commit([
        {
          sessionId: sess.id,
          event: { type: 'session.updated', session: { ...cur, status: 'closed', updatedAt: Date.now() } },
        },
      ]);

      // Resolving onPreTurn({ allow: true }) must NOT run turnExecutor or re-open session
      resolvePreTurn({ allow: true });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(executorCalls).toBe(0);
      expect(sink.getSession(sess.id)?.status).toBe('closed');

      // Kernel boundary rejects updateSession and editQueuedMessage on closed sessions
      expect(() => engine.updateSession(sess.id, { title: 'Mutated Closed' })).toThrow(/closed/i);
      expect(() => engine.editQueuedMessage(sess.id, queued.messageId, 'still blocked')).toThrow(/closed/i);

      engine.dispose();
      sink.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('outbox diagnostic listings redact dynamic vault secretValues and pre/post tool hooks receive authoritative riskClass', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-kernel-hooks-redact-'));
    try {
      const sink = new EventSink(join(dir, 'kernel.db'));
      const engine = new SessionEngine(sink, new PolicyGate());
      const customVaultSecret = ['custom', 'vault', 'opaque', 'needle', '98765'].join('_');
      engine.setSecretValuesProvider(() => [customVaultSecret]);

      // 1. Dynamic vault secret redaction in dead_letter and unknown outbox rows
      const dlqId = sink.enqueueOutboxEffect({
        kind: 'custom.dlq',
        payload: { body: `contains ${customVaultSecret} inside payload` },
      });
      sink.deadLetterOutbox(dlqId, `failed with ${customVaultSecret}`, Date.now());

      const unkId = Number(
        sink.db.query(
          "INSERT INTO outbox (event_seq, kind, payload_json, session_id, replay_class, status, attempts, next_attempt_at, max_attempts, last_error, created_at) VALUES (0, 'custom.unk', ?, NULL, 'process_bound', 'unknown', 1, 0, 3, ?, ?)",
        ).run(
          JSON.stringify({ token: customVaultSecret }),
          `crash holding ${customVaultSecret}`,
          Date.now(),
        ).lastInsertRowid,
      );
      expect(unkId).toBeGreaterThan(0);

      const dlqRows = engine.listDeadLetterOutbox(10);
      expect(dlqRows).toHaveLength(1);
      expect(JSON.stringify(dlqRows[0])).not.toContain(customVaultSecret);

      const unkRows = engine.listUnknownOutboxRows(10);
      expect(unkRows).toHaveLength(1);
      expect(JSON.stringify(unkRows[0])).not.toContain(customVaultSecret);

      // 2. Authoritative/escalated riskClass passed to both onPreTool and onPostTool hooks
      const proj = engine.upsertProject({ name: 'HookRiskClass', path: dir });
      const sess = engine.createSession({ projectId: proj.id, title: 'Harness Escalation' });
      const preRisks: Array<{ toolName: string; riskClass?: string | undefined }> = [];
      const postRisks: Array<{ toolName: string; riskClass?: string | undefined }> = [];
      engine.setLifecycleHooks({
        onPreTool: async (hctx) => {
          preRisks.push({ toolName: hctx.toolName, riskClass: hctx.riskClass });
          return { allow: false, decision: 'deny', reason: 'checked riskClass' };
        },
        onPostTool: async (hctx) => {
          postRisks.push({ toolName: hctx.toolName, riskClass: hctx.riskClass });
        },
      });

      // External harness tool without rawCommand (e.g. MCP elicitation with riskClass: 'admin')
      await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 'turn-1',
        callId: 'call-admin-1',
        workspaceRoot: dir,
        toolName: 'mcp:srv:elicitation',
        riskClass: 'admin',
        summary: 'MCP elicitation prompt',
      });
      engine.emitToolCall(sess.id, 'turn-1', {
        callId: 'call-admin-1',
        toolName: 'mcp:srv:elicitation',
        label: 'MCP elicitation',
        status: 'running',
        startedAt: Date.now(),
      });
      await engine.emitToolResultWithHooks(sess.id, 'turn-1', 'call-admin-1', 'done', 'ok');

      expect(preRisks).toEqual([{ toolName: 'mcp:srv:elicitation', riskClass: 'admin' }]);
      expect(postRisks).toEqual([{ toolName: 'mcp:srv:elicitation', riskClass: 'admin' }]);

      engine.dispose();
      sink.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
