import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventSink, SessionEngine } from './index.ts';

const tempDirs: string[] = [];

function makeTempDb(name = 'durable.db'): string {
  const dir = mkdtempSync(join(tmpdir(), 'gv-durable-kernel-'));
  tempDirs.push(dir);
  return join(dir, name);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createBaseSession(sink: EventSink, sessionId = 'sess_1', projectId = 'proj_1'): void {
  const now = 1_700_000_000_000;
  sink.commit([
    {
      event: {
        type: 'project.upserted',
        project: { id: projectId, name: 'Main Repo', path: '/repos/main', createdAt: now, updatedAt: now },
      },
    },
    {
      sessionId,
      event: {
        type: 'session.created',
        session: {
          id: sessionId,
          projectId,
          title: 'Durable Session',
          driverId: 'native',
          status: 'idle',
          activeTurnId: null,
          createdAt: now,
          updatedAt: now,
        },
      },
    },
  ]);
}

describe('Kernel: multi-repo workspaces, checkpoints, durable suspensions/signals, codemode journal, trees & ACP CRUD', () => {
  test('multi-repo session workspaces and grouped checkpoints persist across queries', () => {
    const sink = new EventSink(':memory:');
    try {
      createBaseSession(sink, 'sess_multi');

      const primary = sink.attachSessionWorkspace('sess_multi', {
        path: '/repos/main',
        projectId: 'proj_1',
        role: 'primary',
      });
      const attached = sink.attachSessionWorkspace('sess_multi', {
        path: '/repos/shared-lib',
        projectId: 'proj_2',
        role: 'attached',
        readOnly: true,
      });
      expect(primary.role).toBe('primary');
      expect(attached.readOnly).toBe(true);

      const roots = sink.listSessionWorkspaces('sess_multi');
      expect(roots).toHaveLength(2);
      expect(roots[0]?.path).toBe('/repos/main');
      expect(roots[1]?.path).toBe('/repos/shared-lib');
      expect(sink.getSession('sess_multi')?.workspaceRoots).toHaveLength(2);

      expect(sink.detachSessionWorkspace('sess_multi', '/repos/shared-lib')).toBe(true);
      expect(sink.detachSessionWorkspace('sess_multi', '/repos/nonexistent')).toBe(false);
      expect(sink.listSessionWorkspaces('sess_multi')).toHaveLength(1);

      sink.recordCheckpoint({
        id: 'cp_a',
        sessionId: 'sess_multi',
        turnId: 'turn_1',
        groupId: 'grp_turn_1',
        repoPath: '/repos/main',
        projectId: 'proj_1',
        refName: 'refs/goodvibes/checkpoints/sess_multi/cp_a',
        commitSha: 'a'.repeat(40),
        label: 'Turn 1 main',
        createdAt: 1000,
      });
      sink.recordCheckpoint({
        id: 'cp_b',
        sessionId: 'sess_multi',
        turnId: 'turn_1',
        groupId: 'grp_turn_1',
        repoPath: '/repos/shared-lib',
        projectId: 'proj_2',
        refName: 'refs/goodvibes/checkpoints/sess_multi/cp_b',
        commitSha: 'b'.repeat(40),
        label: 'Turn 1 shared-lib',
        createdAt: 1001,
      });
      const grouped = sink.listCheckpointsByGroup('sess_multi', 'grp_turn_1');
      expect(grouped).toHaveLength(2);
      expect(grouped[0]?.repoPath).toBe('/repos/main');
      expect(grouped[1]?.projectId).toBe('proj_2');
    } finally {
      sink.close();
    }
  });

  test('durable turn suspension and idempotent turn signals survive restart', () => {
    const dbPath = makeTempDb('durable.db');
    const sink1 = new EventSink(dbPath);
    let suspId = '';
    try {
      createBaseSession(sink1, 'sess_dur');
      const susp = sink1.suspendTurn({
        sessionId: 'sess_dur',
        turnId: 'turn_1',
        reason: 'sleepUntil',
        wakeAt: 2_000,
        signalName: 'approval_ready',
        payload: { step: 2 },
        createdAt: 1_000,
      });
      suspId = susp.id;
      expect(sink1.getSession('sess_dur')?.status).toBe('suspended');
      expect(sink1.getActiveSuspension('sess_dur')?.id).toBe(suspId);
      expect(sink1.listDueSuspensions(1_500)).toHaveLength(0);
      expect(sink1.listDueSuspensions(2_000).map((s) => s.id)).toEqual([suspId]);

      const firstSig = sink1.recordTurnSignal({
        sessionId: 'sess_dur',
        signalName: 'approval_ready',
        idempotencyKey: 'idem-sig-1',
        payload: { approved: true },
        createdAt: 1_500,
      });
      expect(firstSig.deduplicated).toBe(false);

      // Re-sending with same (session_id, idempotency_key) is strictly idempotent
      const dupSig = sink1.recordTurnSignal({
        sessionId: 'sess_dur',
        signalName: 'approval_ready',
        idempotencyKey: 'idem-sig-1',
        payload: { approved: false },
        createdAt: 1_600,
      });
      expect(dupSig.deduplicated).toBe(true);
      expect(dupSig.signal.id).toBe(firstSig.signal.id);
    } finally {
      sink1.close();
    }

    // Reopen DB (simulating daemon restart) and resume
    const sink2 = new EventSink(dbPath);
    try {
      expect(sink2.getActiveSuspension('sess_dur')?.id).toBe(suspId);
      const repeat = { sessionId: 'sess_dur', signalName: 'approval_ready', idempotencyKey: 'idem-sig-1', payload: {} };
      const { signal } = sink2.recordTurnSignal(repeat);
      expect(signal.deliveredAt).toBeUndefined();
      expect(sink2.markTurnSignalDelivered(signal.id, 2_100)).toBe(true);
      expect(sink2.markTurnSignalDelivered(signal.id, 2_200)).toBe(false);
      expect(sink2.recordTurnSignal(repeat).signal.deliveredAt).toBe(2_100);

      const resumed = sink2.resumeSuspension(suspId, { resumedAt: 2_200, resumedBy: 'signal', signalName: 'approval_ready' });
      expect(resumed?.status).toBe('resumed');
      expect(sink2.getActiveSuspension('sess_dur')).toBeUndefined();
      expect(sink2.getSession('sess_dur')?.status).toBe('idle');
      // Resuming an already resumed suspension is a safe no-op
      expect(sink2.resumeSuspension(suspId)).toBeUndefined();
    } finally {
      sink2.close();
    }
  });

  test('codemode journal keeps a result as it was, so a resumed script gets the same text', () => {
    const secretVal = 'super_secret_runtime_credential_998877';
    const sink = new EventSink(':memory:', {
      secretValuesProvider: () => [secretVal],
    });
    try {
      createBaseSession(sink, 'sess_cm');
      const run = sink.createCodemodeRun({
        sessionId: 'sess_cm',
        turnId: 'turn_1',
        scriptHash: 'hash_script_1',
      });
      const entry = sink.appendCodemodeJournalEntry({
        runId: run.id,
        seq: 0,
        toolName: 'http_fetch',
        argsHash: 'args_0',
        resultJson: JSON.stringify({ output: `token=${secretVal}` }),
        exposureFlagsJson: JSON.stringify(['web']),
        taintEntriesJson: JSON.stringify([{ source: 'web' }]),
      });
      expect(entry.resultJson).toContain(secretVal);

      const loaded = sink.listCodemodeJournalEntries(run.id);
      expect(loaded).toHaveLength(1);
      expect(loaded[0]?.resultJson).toBe(entry.resultJson);

      const done = sink.completeCodemodeRun(run.id, 'completed', 5_000);
      expect(done?.status).toBe('completed');
      expect(done?.completedAt).toBe(5_000);
    } finally {
      sink.close();
    }
  });

  test('non-linear message trees, branch switching with exposure preservation, summaries & legacy linear fallback', () => {
    const sink = new EventSink(':memory:');
    try {
      // 1. Legacy linear session (active_leaf_id IS NULL) keeps 100% linear ordering
      createBaseSession(sink, 'sess_legacy');
      sink.commit([
        {
          sessionId: 'sess_legacy',
          event: {
            type: 'message.upserted',
            message: { id: 'l1', sessionId: 'sess_legacy', role: 'user', content: 'first', deliveryState: 'sent', createdAt: 10, updatedAt: 10 },
          },
        },
        {
          sessionId: 'sess_legacy',
          event: {
            type: 'message.upserted',
            message: { id: 'l2', sessionId: 'sess_legacy', role: 'assistant', content: 'second', deliveryState: 'sent', createdAt: 20, updatedAt: 20 },
          },
        },
      ]);
      expect(sink.getSession('sess_legacy')?.activeLeafId).toBeUndefined();
      expect(sink.listMessages('sess_legacy').map((m) => m.id)).toEqual(['l1', 'l2']);

      // 2. Non-linear branching tree
      createBaseSession(sink, 'sess_tree');
      sink.saveExposure('sess_tree', { surface: 'web', origin: 'https://untrusted.example', at: 100 });

      sink.appendMessage({ id: 'm1', sessionId: 'sess_tree', role: 'user', content: 'root prompt', deliveryState: 'sent', createdAt: 100, updatedAt: 100 });
      sink.appendMessage({ id: 'm2a', sessionId: 'sess_tree', parentId: 'm1', branchId: 'branch_a', role: 'assistant', content: 'answer A', deliveryState: 'sent', createdAt: 110, updatedAt: 110 });
      sink.appendMessage({ id: 'm3a', sessionId: 'sess_tree', parentId: 'm2a', branchId: 'branch_a', role: 'user', content: 'followup A', deliveryState: 'sent', createdAt: 120, updatedAt: 120 });

      // Branch B off m1
      sink.appendMessage({ id: 'm2b', sessionId: 'sess_tree', parentId: 'm1', branchId: 'branch_b', role: 'assistant', content: 'answer B', deliveryState: 'sent', createdAt: 130, updatedAt: 130 });
      expect(sink.listMessages('sess_tree').map((m) => m.id)).toEqual(['m1', 'm2b']);

      // Emit a live streaming delta on an active streaming turn, then switch branch to m3a!
      sink.commit([
        {
          sessionId: 'sess_tree',
          event: { type: 'turn.started', sessionId: 'sess_tree', turnId: 't_abort', userMessageId: 'm1', assistantMessageId: 'm_stream', driverId: 'native' },
        },
        {
          sessionId: 'sess_tree',
          event: { type: 'turn.delta', sessionId: 'sess_tree', turnId: 't_abort', assistantMessageId: 'm_stream', delta: 'half an answer' },
        },
      ]);

      const switched = sink.switchSessionBranch('sess_tree', 'm3a');
      expect(switched.previousLeafId).toBe('m_stream');
      expect(switched.activeLeafId).toBe('m3a');
      expect(sink.listMessages('sess_tree').map((m) => m.id)).toEqual(['m1', 'm2a', 'm3a']);

      // Monotonic exposure was preserved!
      expect(sink.listExposures().some((e) => e.sessionId === 'sess_tree' && e.origin === 'https://untrusted.example')).toBe(true);

      const summary = sink.saveBranchSummary({
        sessionId: 'sess_tree',
        branchId: 'branch_b',
        leafMessageId: 'm2b',
        summary: 'Explored branch B',
      });
      expect(summary.summary).toBe('Explored branch B');
      expect(sink.listBranchSummaries('sess_tree')).toHaveLength(1);

      const tree = sink.getSessionTree('sess_tree');
      expect(tree.activeLeafId).toBe('m3a');
      expect([...tree.branches].sort()).toEqual(['branch_a', 'branch_b']);
      expect(tree.leaves).toContain('m3a');
      expect(tree.leaves).toContain('m2b');
    } finally {
      sink.close();
    }
  });

  test('acp_agents CRUD and cascade delete of all session-scoped tables in deleteSession & project.deleted', () => {
    const sink = new EventSink(':memory:');
    try {
      // ACP agents CRUD
      const agent = sink.upsertAcpAgent({
        id: 'acp_goose',
        name: 'Goose',
        command: 'goose',
        args: ['acp'],
        sourceUrl: 'https://example.com/goose.json',
        sha256: 'a'.repeat(64),
        enabled: true,
      });
      expect(agent.id).toBe('acp_goose');
      expect(sink.getAcpAgent('acp_goose')?.command).toBe('goose');
      expect(sink.listAcpAgents(true)).toHaveLength(1);
      sink.upsertAcpAgent({ ...agent, enabled: false });
      expect(sink.listAcpAgents(true)).toHaveLength(0);
      expect(sink.listAcpAgents(false)).toHaveLength(1);
      expect(sink.removeAcpAgent('acp_goose')).toBe(true);
      expect(sink.getAcpAgent('acp_goose')).toBeUndefined();

      // Cascade delete across all 6 new session-scoped tables
      createBaseSession(sink, 'sess_del');
      sink.attachSessionWorkspace('sess_del', { path: '/repos/a', role: 'primary' });
      sink.suspendTurn({ sessionId: 'sess_del', reason: 'wait', wakeAt: 99_999 });
      sink.recordTurnSignal({ sessionId: 'sess_del', signalName: 'go', idempotencyKey: 'k1', payload: { ok: 1 } });
      const run = sink.createCodemodeRun({ sessionId: 'sess_del', scriptHash: 'h1' });
      sink.appendCodemodeJournalEntry({ runId: run.id, seq: 0, toolName: 'read_file', argsHash: 'a0', resultJson: '{}' });
      sink.appendMessage({ id: 'md1', sessionId: 'sess_del', role: 'user', content: 'hi', deliveryState: 'sent' });
      sink.saveBranchSummary({ sessionId: 'sess_del', branchId: 'b1', leafMessageId: 'md1', summary: 'sum' });

      sink.deleteSession('sess_del');

      const countRows = (table: string, col = 'session_id', val = 'sess_del'): number =>
        sink.db.query<{ c: number }, [string]>(`SELECT COUNT(*) AS c FROM ${table} WHERE ${col} = ?`).get(val)?.c ?? -1;

      expect(countRows('session_workspaces')).toBe(0);
      expect(countRows('turn_suspensions')).toBe(0);
      expect(countRows('turn_signals')).toBe(0);
      expect(countRows('codemode_runs')).toBe(0);
      expect(countRows('codemode_journal', 'run_id', run.id)).toBe(0);
      expect(countRows('branch_summaries')).toBe(0);
    } finally {
      sink.close();
    }
  });

  test('non-linear tree turns preserve streamed content, cancelTurn settles off-branch streams, forkSession remaps parentIds, and rewind preserves sibling branches', async () => {
    const secretVal = 'branched_turn_secret_value_778899';
    const sink = new EventSink(':memory:', { secretValuesProvider: () => [secretVal] });
    const engine = new SessionEngine(sink);
    let turnId = '';
    engine.setTurnExecutor(async (ctx) => {
      turnId = ctx.turnId;
      engine.emitToolCall(ctx.session.id, ctx.turnId, { callId: 'call_1', toolName: 'exec', label: 'Running env', status: 'running', startedAt: 1 });
      await engine.emitToolResultWithHooks(ctx.session.id, ctx.turnId, 'call_1', 'done', 'exit 0', undefined, { kind: 'text', text: `first\nkey=${secretVal}\nlast` });
      engine.emitDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, `Reply to ${ctx.prompt}`);
    });
    try {
      const proj = engine.upsertProject({ name: 'TreeProj', path: '/tmp/tree-proj' });
      const sess = engine.createSession({ projectId: proj.id, title: 'Tree Turns' });

      // Build branched tree: m1 -> m2a (branch_a) and m1 -> m2b (branch_b)
      sink.appendMessage({ id: 'm1', sessionId: sess.id, role: 'user', content: 'root', deliveryState: 'sent', createdAt: 100, updatedAt: 100 });
      sink.appendMessage({ id: 'm2a', sessionId: sess.id, parentId: 'm1', branchId: 'branch_a', role: 'assistant', content: 'ans A', deliveryState: 'sent', createdAt: 110, updatedAt: 110 });
      sink.appendMessage({ id: 'm2b', sessionId: sess.id, parentId: 'm1', branchId: 'branch_b', role: 'assistant', content: 'ans B', deliveryState: 'sent', createdAt: 120, updatedAt: 120 });
      sink.switchSessionBranch(sess.id, 'm2a');

      // Send live turn on branch_a: auto-settle MUST preserve full streamed content & advance activeLeafId
      const sent = engine.sendMessage(sess.id, 'follow-up on A');
      expect(sent.queued).toBe(false);
      await engine.drainOutbox();

      const updatedSess = sink.getSession(sess.id)!;
      expect(updatedSess.status).toBe('idle');
      expect(updatedSess.activeLeafId).toBeDefined();
      expect(updatedSess.activeLeafId).not.toBe('m2a');

      const visible = sink.listMessages(sess.id);
      expect(visible.map((m) => m.content)).toEqual(['root', 'ans A', 'follow-up on A', 'Reply to follow-up on A']);
      const asstMsg = visible[visible.length - 1]!;
      expect(asstMsg.id).toBe(updatedSess.activeLeafId!);
      expect(asstMsg.branchId).toBe('branch_a');
      expect(asstMsg.parentId).toBe(sent.messageId);

      // Fork branched session: copied messages MUST have valid internal parentId links and forked activeLeafId
      const forked = await engine.forkSession(sess.id);
      expect(forked.activeLeafId).toBeDefined();
      const forkedMsgs = sink.listMessages(forked.id);
      expect(forkedMsgs).toHaveLength(4);
      const forkedIds = new Set(forkedMsgs.map((m) => m.id));
      for (let i = 1; i < forkedMsgs.length; i += 1) {
        expect(forkedMsgs[i]!.parentId).toBe(forkedMsgs[i - 1]!.id);
        expect(forkedIds.has(forkedMsgs[i]!.parentId!)).toBe(true);
      }
      expect(forked.activeLeafId).toBe(forkedMsgs[forkedMsgs.length - 1]!.id);

      // What a call gave back is kept whole, and goes with a copy of the session
      const kept = sink.getToolOutputs(sess.id, turnId, ['call_1']);
      expect(kept[0]?.text).toBe(`first\nkey=${secretVal}\nlast`);
      expect(asstMsg.tools?.[0]?.output).toMatchObject({ kind: 'text', lines: 3 });
      const forkedTurnId = forkedMsgs.at(-1)!.turnId!;
      expect(sink.getToolOutputs(forked.id, forkedTurnId, ['call_1'])).toEqual(kept);

      // Rewind branch_a back to m2a: MUST update activeLeafId, prune branch_a summary for deleted leaf, and preserve sibling branch_b!
      sink.saveBranchSummary({ sessionId: sess.id, branchId: 'branch_a', leafMessageId: asstMsg.id, summary: 'deleted leaf summary' });
      sink.saveBranchSummary({ sessionId: sess.id, branchId: 'branch_b', leafMessageId: 'm2b', summary: 'sibling summary' });
      const removed = sink.rewindSessionMessages(sess.id, 'm2a');
      expect(removed).toBe(2);
      expect(sink.getToolOutputs(sess.id, turnId, ['call_1'])).toEqual([]);
      expect(sink.getSession(sess.id)?.activeLeafId).toBe('m2a');
      expect(sink.getMessage('m2b')?.content).toBe('ans B');
      expect(sink.listBranchSummaries(sess.id).map((s) => s.leafMessageId)).toEqual(['m2b']);

      // Simulate off-branch orphan streaming turn, then cancelTurn & deleteSession
      sink.commit([
        {
          sessionId: sess.id,
          event: { type: 'turn.started', sessionId: sess.id, turnId: 't_orphan', userMessageId: 'm2b', assistantMessageId: 'm_orphan_stream', driverId: 'native', branchId: 'branch_b' },
        },
      ]);
      // Switch active_leaf_id back to m2a so m_orphan_stream is OFF the active branch!
      sink.db.query('UPDATE sessions SET active_leaf_id = ? WHERE id = ?').run('m2a', sess.id);
      engine.emitDelta(sess.id, 't_orphan', 'm_orphan_stream', 'part1 ');
      engine.emitDelta(sess.id, 't_orphan', 'm_orphan_stream', 'part2');

      expect(engine.cancelTurn(sess.id)).toBe(true);
      const settledOrphan = sink.getMessage('m_orphan_stream');
      expect(settledOrphan?.deliveryState).toBe('cancelled');
      expect(settledOrphan?.content).toBe('part1 part2');

      // Delete parent session: child forked session's parentSessionId is unlinked and overrides deleted
      sink.setSetting(`session.overrides.${sess.id}`, { model: 'gpt-test' });
      sink.deleteSession(sess.id);
      expect(sink.hasSetting(`session.overrides.${sess.id}`)).toBe(false);
      expect(sink.getSession(forked.id)?.parentSessionId).toBeUndefined();

      // project.deleted cascades sessions and unlinks checkpoints/workspaces
      sink.commit([{ event: { type: 'project.deleted', projectId: proj.id } }]);
      expect(sink.getSession(forked.id)).toBeUndefined();
    } finally {
      engine.dispose();
      sink.close();
    }
  });

  test('cluster fields (hostNodeId/remoteSessionId/fencingToken/originNodeId/leaseFencingToken), lastUsage, and search projections persist across sync & WAL worker', async () => {
    const dbPath = makeTempDb('cluster-search.db');
    const now = 1_750_000_000_000;
    const sink1 = new EventSink(dbPath, { platform: 'linux', filesystemType: 'ext4' });
    try {
      sink1.commit([
        { event: { type: 'project.upserted', project: { id: 'p_cl', name: 'Cluster', path: '/repos/cluster', createdAt: now, updatedAt: now } } },
        {
          sessionId: 'sess_cl',
          event: {
            type: 'session.created',
            session: {
              id: 'sess_cl',
              projectId: 'p_cl',
              title: 'Distributed Cluster Session',
              driverId: 'native',
              originNodeId: 'node-west-1',
              leaseFencingToken: 17,
              lastUsage: { inputTokens: 120, outputTokens: 45, model: 'claude-test' },
              workspaceRoots: [{ path: '/repos/cluster', projectId: 'p_cl', role: 'primary', attachedAt: now }],
              status: 'idle',
              activeTurnId: null,
              createdAt: now,
              updatedAt: now,
            },
          },
        },
        {
          sessionId: 'sess_cl',
          event: {
            type: 'fleet.upserted',
            node: {
              id: 'fleet_remote_1',
              sessionId: 'sess_cl',
              kind: 'subagent',
              driverId: 'native',
              label: 'Remote Worker',
              status: 'running',
              isBackgroundService: false,
              hostNodeId: 'node-east-2',
              remoteSessionId: 'remote_sess_99',
              fencingToken: 42,
              updatedAt: now,
            },
          },
        },
      ]);
      sink1.appendMessage({ id: 'cm1', sessionId: 'sess_cl', role: 'user', content: 'cluster root keyword', deliveryState: 'sent', createdAt: now + 1, updatedAt: now + 1 });
      sink1.appendMessage({ id: 'cm2', sessionId: 'sess_cl', parentId: 'cm1', branchId: 'br_cl', role: 'assistant', content: 'cluster branch reply keyword', deliveryState: 'sent', createdAt: now + 2, updatedAt: now + 2 });
    } finally {
      await sink1.closeAsync();
    }

    const sink2 = new EventSink(dbPath, { platform: 'linux', filesystemType: 'ext4' });
    try {
      const syncSnap = sink2.getShellSnapshot();
      const asyncSnap = await sink2.getShellSnapshotAsync();
      for (const snap of [syncSnap, asyncSnap]) {
        const s = snap.sessions.find((x) => x.id === 'sess_cl');
        expect(s?.originNodeId).toBe('node-west-1');
        expect(s?.leaseFencingToken).toBe(17);
        expect(s?.lastUsage?.inputTokens).toBe(120);
        expect(s?.activeLeafId).toBe('cm2');
        expect(s?.workspaceRoots).toHaveLength(1);

        const f = snap.fleet.find((x) => x.id === 'fleet_remote_1');
        expect(f?.hostNodeId).toBe('node-east-2');
        expect(f?.remoteSessionId).toBe('remote_sess_99');
        expect(f?.fencingToken).toBe(42);
      }

      const syncSearch = sink2.searchSessionsAndMessages('cluster');
      const asyncSearch = await sink2.searchSessionsAndMessagesAsync('cluster');
      for (const res of [syncSearch, asyncSearch]) {
        const hitSess = res.sessions.find((s) => s.id === 'sess_cl');
        expect(hitSess?.workspaceRoots).toHaveLength(1);
        expect(hitSess?.activeLeafId).toBe('cm2');
        expect(hitSess?.originNodeId).toBe('node-west-1');

        const hitMsg = res.messages.find((m) => m.message.id === 'cm2')?.message;
        expect(hitMsg?.parentId).toBe('cm1');
        expect(hitMsg?.branchId).toBe('br_cl');
      }

      // session.updated can explicitly clear activeLeafId back to undefined
      const cur = sink2.getSession('sess_cl')!;
      const { activeLeafId: _drop, ...withoutLeaf } = cur;
      sink2.commit([{ sessionId: 'sess_cl', event: { type: 'session.updated', session: { ...withoutLeaf, updatedAt: now + 10 } } }]);
      expect(sink2.getSession('sess_cl')?.activeLeafId).toBeUndefined();
    } finally {
      await sink2.closeAsync();
    }
  });

  test('durable suspension lifecycle (superseding duplicate suspensions, suspended sendMessage/steerMessage, crash recovery) and codemode sessionId scoping', async () => {
    const sink = new EventSink(':memory:');
    const engine = new SessionEngine(sink);
    engine.setTurnExecutor(async (ctx) => {
      engine.emitDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, `Executed: ${ctx.prompt}`);
    });
    try {
      const proj = engine.upsertProject({ name: 'Dur', path: '/tmp/dur' });
      const s1 = engine.createSession({ projectId: proj.id, title: 'Suspended Lifecycle' });
      const s2 = engine.createSession({ projectId: proj.id, title: 'Other Session' });

      // Double suspendTurn supersedes the first suspension so at most 1 row is active
      const first = sink.suspendTurn({ sessionId: s1.id, reason: 'wait1', wakeAt: 10_000, createdAt: 100 });
      const second = sink.suspendTurn({ sessionId: s1.id, reason: 'wait2', wakeAt: 20_000, createdAt: 200 });
      expect(sink.getActiveSuspension(s1.id)?.id).toBe(second.id);
      expect(sink.listDueSuspensions(30_000).map((s) => s.id)).toEqual([second.id]);
      const firstStatus = sink.db.query<{ status: string }, [string]>('SELECT status FROM turn_suspensions WHERE id = ?').get(first.id)?.status;
      expect(firstStatus).toBe('cancelled');

      // sendMessage on a suspended session MUST enqueue instead of starting an overlapping turn
      const queuedRes = engine.sendMessage(s1.id, 'queued while suspended');
      expect(queuedRes.queued).toBe(true);
      expect(sink.getSession(s1.id)?.status).toBe('suspended');

      // steerMessage on a suspended session cancels suspension and runs steered message immediately
      const steerRes = engine.steerMessage(s1.id, 'urgent steer');
      expect(steerRes.steered).toBe(true);
      await engine.drainOutbox();
      expect(sink.getActiveSuspension(s1.id)).toBeUndefined();
      const contents = sink.listMessages(s1.id).map((m) => m.content);
      expect(contents).toContain('Executed: urgent steer');

      // Crash recovery clears stale active_turn_id on suspended sessions so resumeSuspension transitions cleanly to idle
      const third = sink.suspendTurn({ sessionId: s1.id, reason: 'crash_wait', wakeAt: 50_000 });
      sink.db.query("UPDATE sessions SET active_turn_id = 'stale_turn_99' WHERE id = ?").run(s1.id);
      sink.recoverInterruptedWork();
      expect(sink.getSession(s1.id)?.activeTurnId).toBeNull();
      sink.resumeSuspension(third.id, { resumedBy: 'timer' });
      expect(sink.getSession(s1.id)?.status).toBe('idle');

      // Codemode sessionId scoping (rejects cross-session append & complete)
      const run = sink.createCodemodeRun({ sessionId: s1.id, scriptHash: 'h_scope' });
      expect(() =>
        sink.appendCodemodeJournalEntry({
          runId: run.id,
          sessionId: s2.id,
          seq: 0,
          toolName: 'read_file',
          argsHash: 'a0',
          resultJson: '{}',
        }),
      ).toThrow(/does not belong to session/);
      expect(() => sink.completeCodemodeRun(run.id, 'completed', Date.now(), s2.id)).toThrow(/does not belong to session/);

      // Matching sessionId succeeds
      const entry = sink.appendCodemodeJournalEntry({
        runId: run.id,
        sessionId: s1.id,
        seq: 0,
        toolName: 'read_file',
        argsHash: 'a0',
        resultJson: '{"ok":true}',
      });
      expect(entry.seq).toBe(0);
      expect(sink.completeCodemodeRun(run.id, 'completed', 9_999, s1.id)?.status).toBe('completed');
    } finally {
      engine.dispose();
      sink.close();
    }
  });

  test('linear multi-turn parentId chaining and legacy tree prefix preservation never drop prior assistant messages', async () => {
    const sink = new EventSink(':memory:');
    const engine = new SessionEngine(sink);
    engine.setTurnExecutor(async (ctx) => {
      engine.emitDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, `Reply: ${ctx.prompt}`);
    });
    try {
      const proj = engine.upsertProject({ name: 'LinearTree', path: '/tmp/linear-tree' });
      const sess = engine.createSession({ projectId: proj.id, title: 'Multi-Turn Linear' });

      // Turn 1 + Turn 2 on a fresh linear session MUST chain user2.parentId -> asst1.id
      engine.sendMessage(sess.id, 'first prompt');
      await engine.drainOutbox();
      engine.sendMessage(sess.id, 'second prompt');
      await engine.drainOutbox();

      const linearMsgs = sink.listMessages(sess.id);
      expect(linearMsgs).toHaveLength(4);
      const [u1, a1, u2, a2] = linearMsgs as [typeof linearMsgs[0], typeof linearMsgs[0], typeof linearMsgs[0], typeof linearMsgs[0]];
      expect(a1.parentId).toBe(u1.id);
      expect(u2.parentId).toBe(a1.id);
      expect(a2.parentId).toBe(u2.id);

      // Switch to a1, run Turn 3 on an alternate branch, then switch back to a2: all 4 messages remain visible
      sink.switchSessionBranch(sess.id, a1.id);
      engine.sendMessage(sess.id, 'alt branch prompt');
      await engine.drainOutbox();
      expect(sink.listMessages(sess.id).map((m) => m.content)).toEqual([
        'first prompt',
        'Reply: first prompt',
        'alt branch prompt',
        'Reply: alt branch prompt',
      ]);

      sink.switchSessionBranch(sess.id, a2.id);
      expect(sink.listMessages(sess.id).map((m) => m.id)).toEqual([u1.id, a1.id, u2.id, a2.id]);
      expect(sink.getSessionDetail(sess.id)?.messages.map((m) => m.id)).toEqual([u1.id, a1.id, u2.id, a2.id]);

      const forked = await engine.forkSession(sess.id);
      const forkedMsgs = sink.listMessages(forked.id);
      expect(forkedMsgs.map((m) => m.content)).toEqual([
        'first prompt',
        'Reply: first prompt',
        'second prompt',
        'Reply: second prompt',
      ]);
      for (let i = 1; i < forkedMsgs.length; i += 1) {
        expect(forkedMsgs[i]!.parentId).toBe(forkedMsgs[i - 1]!.id);
      }

      // Legacy DB compatibility: prior unbranched user2 has parent_id = NULL while asst1 has parent_id = u1
      const leg = engine.createSession({ projectId: proj.id, title: 'Legacy Prefix' });
      sink.commit([
        { sessionId: leg.id, event: { type: 'message.upserted', message: { id: 'lu1', sessionId: leg.id, role: 'user', content: 'q1', deliveryState: 'sent', createdAt: 10, updatedAt: 10 } } },
        { sessionId: leg.id, event: { type: 'message.upserted', message: { id: 'la1', sessionId: leg.id, parentId: 'lu1', role: 'assistant', content: 'a1', deliveryState: 'sent', createdAt: 20, updatedAt: 20 } } },
        { sessionId: leg.id, event: { type: 'message.upserted', message: { id: 'lb1', sessionId: leg.id, parentId: 'lu1', branchId: 'side', role: 'assistant', content: 'side', deliveryState: 'sent', createdAt: 25, updatedAt: 25 } } },
        { sessionId: leg.id, event: { type: 'message.upserted', message: { id: 'lu2', sessionId: leg.id, role: 'user', content: 'q2', deliveryState: 'sent', createdAt: 30, updatedAt: 30 } } },
        { sessionId: leg.id, event: { type: 'message.upserted', message: { id: 'la2', sessionId: leg.id, parentId: 'lu2', role: 'assistant', content: 'a2', deliveryState: 'sent', createdAt: 40, updatedAt: 40 } } },
      ]);
      sink.switchSessionBranch(leg.id, 'la2');
      // Must preserve la1 via prefixIds while still excluding branched sibling lb1!
      expect(sink.listMessages(leg.id).map((m) => m.id)).toEqual(['lu1', 'la1', 'lu2', 'la2']);
      expect(sink.getSessionDetail(leg.id)?.messages.map((m) => m.id)).toEqual(['lu1', 'la1', 'lu2', 'la2']);
      const forkedLeg = await engine.forkSession(leg.id);
      const forkedLegMsgs = sink.listMessages(forkedLeg.id);
      expect(forkedLegMsgs.map((m) => m.content)).toEqual(['q1', 'a1', 'q2', 'a2']);
      for (let i = 1; i < forkedLegMsgs.length; i += 1) {
        expect(forkedLegMsgs[i]!.parentId).toBe(forkedLegMsgs[i - 1]!.id);
      }

      // Sibling appendMessage on a linear session chains onto the latest message when parentId is omitted
      const linAppend = engine.createSession({ projectId: proj.id, title: 'Linear Append' });
      sink.commit([
        { sessionId: linAppend.id, event: { type: 'message.upserted', message: { id: 'au1', sessionId: linAppend.id, role: 'user', content: 'hi', deliveryState: 'sent', createdAt: 1, updatedAt: 1 } } },
        { sessionId: linAppend.id, event: { type: 'message.upserted', message: { id: 'aa1', sessionId: linAppend.id, parentId: 'au1', role: 'assistant', content: 'yo', deliveryState: 'sent', createdAt: 2, updatedAt: 2 } } },
      ]);
      const appended = sink.appendMessage({ id: 'au2', sessionId: linAppend.id, role: 'user', content: 'next', deliveryState: 'sent', createdAt: 3, updatedAt: 3 });
      expect(appended.parentId).toBe('aa1');
      expect(sink.listMessages(linAppend.id).map((m) => m.id)).toEqual(['au1', 'aa1', 'au2']);
    } finally {
      engine.dispose();
      sink.close();
    }
  });

  test('a chat that is taken back loses only what it showed: every other branch and every other beginning stays whole', async () => {
    const sink = new EventSink(':memory:');
    const engine = new SessionEngine(sink);
    engine.setTurnExecutor(async (ctx) => { engine.emitDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, `Reply to ${ctx.prompt}`); });
    const shown = (sessionId: string): string[] => sink.listMessages(sessionId).map(({ content }) => content);
    const send = async (sessionId: string, text: string, options?: Parameters<SessionEngine['sendMessage']>[2]): Promise<string> => {
      const { messageId } = engine.sendMessage(sessionId, text, options);
      await engine.drainOutbox();
      return messageId;
    };
    try {
      const project = engine.upsertProject({ name: 'Undo', path: '/tmp/undo' });
      const { id } = engine.createSession({ projectId: project.id, title: 'Undo' });
      await send(id, 'one');
      const firstReply = sink.lastMessage(id)!.id;
      await send(id, 'two');
      const ofTwo = sink.lastMessage(id)!.id;
      await send(id, 'other two', { beginsBranch: { after: firstReply } });
      const ofOther = sink.lastMessage(id)!.id;

      // Two branches begin at the first reply. The one that is shown goes, the other stays.
      expect(engine.takeBackTo(id, firstReply)).toBe(2);
      expect(shown(id)).toEqual(['one', 'Reply to one']);
      expect(sink.getMessage(ofOther)).toBeUndefined();
      sink.switchSessionBranch(id, ofTwo);
      expect(shown(id)).toEqual(['one', 'Reply to one', 'two', 'Reply to two']);

      // What another branch goes through stays with it, and the chat still goes back.
      await send(id, 'three');
      const ofThree = sink.lastMessage(id)!.id;
      await send(id, 'other three', { beginsBranch: { after: ofTwo } });
      expect(engine.takeBackTo(id, firstReply)).toBe(2);
      expect(shown(id)).toEqual(['one', 'Reply to one']);
      sink.switchSessionBranch(id, ofThree);
      expect(shown(id)).toHaveLength(6);

      // A second beginning of the chat is taken back to before its first message. The chat shows nothing then, not the other one.
      await send(id, 'begin again', { beginsBranch: {} });
      expect(shown(id)).toEqual(['begin again', 'Reply to begin again']);
      expect(engine.takeBackTo(id, null)).toBe(2);
      expect(shown(id)).toEqual([]);
      expect(sink.lastMessage(id)).toBeUndefined();
      await send(id, 'begin anew');
      expect(shown(id)).toEqual(['begin anew', 'Reply to begin anew']);
      await send(id, 'instead of it', { after: null });
      expect(shown(id)).toEqual(['instead of it', 'Reply to instead of it']);
      sink.switchSessionBranch(id, ofThree);
      expect(shown(id)).toHaveLength(6);

      // Without other beginnings nothing is left.
      const { id: plain } = engine.createSession({ projectId: project.id, title: 'Plain' });
      await send(plain, 'only');
      expect(engine.takeBackTo(plain, null)).toBe(2);
      expect(sink.getSession(plain)?.activeLeafId).toBeUndefined();
    } finally {
      engine.dispose();
      sink.close();
    }
  });

  test('suspended and closed session guards hold across suspendTurn, resumeSuspension, approval.resolved, outbox requeue, cancelTurn, and switchSessionBranch', () => {
    const sink = new EventSink(':memory:');
    const engine = new SessionEngine(sink);
    try {
      const proj = engine.upsertProject({ name: 'Guards', path: '/tmp/guards' });
      const closedSess = engine.createSession({ projectId: proj.id, title: 'Closed' });
      const suspSess = engine.createSession({ projectId: proj.id, title: 'Suspended' });
      sink.appendMessage({ id: 'cm1', sessionId: closedSess.id, role: 'user', content: 'c1', deliveryState: 'sent' });
      sink.appendMessage({ id: 'sm1', sessionId: suspSess.id, role: 'user', content: 's1', deliveryState: 'sent' });
      sink.appendMessage({ id: 'sm2', sessionId: suspSess.id, parentId: 'sm1', role: 'assistant', content: 's2', deliveryState: 'sent' });

      // Close closedSess
      sink.commit([{
        sessionId: closedSess.id,
        event: { type: 'session.updated', session: { ...sink.getSession(closedSess.id)!, status: 'closed', activeTurnId: null, updatedAt: Date.now() } },
      }]);

      // 1. suspendTurn & switchSessionBranch & rewindSessionMessages reject closed sessions
      expect(() => sink.suspendTurn({ sessionId: closedSess.id, reason: 'nope', wakeAt: 99_999 })).toThrow(/closed/i);
      expect(sink.getActiveSuspension(closedSess.id)).toBeUndefined();
      expect(() => sink.switchSessionBranch(closedSess.id, 'cm1')).toThrow(/closed/i);
      expect(() => sink.rewindSessionMessages(closedSess.id, 'cm1')).toThrow(/closed/i);

      // Force a stale activeTurnId on closedSess; cancelTurn MUST still return false and leave it closed
      sink.db.query("UPDATE sessions SET active_turn_id = 'stale_closed_turn' WHERE id = ?").run(closedSess.id);
      expect(engine.cancelTurn(closedSess.id)).toBe(false);
      expect(sink.getSession(closedSess.id)?.status).toBe('closed');

      // 2. Suspend suspSess, then verify approval.requested / approval.resolved do NOT clobber 'suspended'
      const susp = sink.suspendTurn({ sessionId: suspSess.id, reason: 'wait_signal', signalName: 'ready' });
      expect(sink.getSession(suspSess.id)?.status).toBe('suspended');
      const now = Date.now();
      sink.commit([
        {
          sessionId: suspSess.id,
          event: {
            type: 'approval.requested',
            approval: { id: 'appr_s1', sessionId: suspSess.id, turnId: 't_s', callId: 'c_s', toolName: 'exec', riskClass: 'exec', summary: 'late req', status: 'pending', createdAt: now },
          },
        },
        {
          sessionId: suspSess.id,
          event: {
            type: 'approval.resolved',
            approval: { id: 'appr_s1', sessionId: suspSess.id, turnId: 't_s', callId: 'c_s', toolName: 'exec', riskClass: 'exec', summary: 'late req', status: 'denied', decisionReason: 'stale', createdAt: now, resolvedAt: now + 1 },
          },
        },
      ]);
      expect(sink.getSession(suspSess.id)?.status).toBe('suspended');

      // 3. requeueDeadLetterOutbox & resolveUnknownOutboxRow('requeue') MUST refuse suspended sessions
      const dlId = sink.enqueueOutboxEffect({
        kind: 'run_turn',
        sessionId: suspSess.id,
        payload: { sessionId: suspSess.id, turnId: 't_dl', userMessageId: 'sm1', assistantMessageId: 'sm2', prompt: 'retry' },
      });
      sink.deadLetterOutbox(dlId, 'boom');
      expect(sink.requeueDeadLetterOutbox(dlId)).toBe(false);
      expect(sink.getSession(suspSess.id)?.status).toBe('suspended');

      // 4. switchSessionBranch & rewindSessionMessages reject suspended sessions
      expect(() => sink.switchSessionBranch(suspSess.id, 'sm1')).toThrow(/waits for something/);
      expect(() => sink.rewindSessionMessages(suspSess.id, 'sm1')).toThrow(/waits for something/);

      // 5. Closing a suspended session prevents resumeSuspension from resuming it
      const closingSess = engine.createSession({ projectId: proj.id, title: 'CloseWhileSuspended' });
      const closingSusp = sink.suspendTurn({ sessionId: closingSess.id, reason: 'wait', wakeAt: 100 });
      sink.commit([{
        sessionId: closingSess.id,
        event: { type: 'session.updated', session: { ...sink.getSession(closingSess.id)!, status: 'closed', activeTurnId: null, updatedAt: Date.now() } },
      }]);
      expect(sink.resumeSuspension(closingSusp.id, { resumedBy: 'timer' })).toBeUndefined();
      expect(sink.getSession(closingSess.id)?.status).toBe('closed');

      // 6. cancelTurn on suspended session with a stale activeTurnId & streaming message settles cleanly to idle
      sink.db.query("UPDATE sessions SET active_turn_id = 't_stale_susp' WHERE id = ?").run(suspSess.id);
      sink.db.query(
        "INSERT INTO messages (id, session_id, turn_id, role, content, delivery_state, created_at, updated_at) VALUES ('sm_stream', ?, 't_stale_susp', 'assistant', 'partial', 'streaming', ?, ?)",
      ).run(suspSess.id, now, now);
      expect(engine.cancelTurn(suspSess.id)).toBe(true);
      expect(sink.getSession(suspSess.id)?.status).toBe('idle');
      expect(sink.getActiveSuspension(suspSess.id)).toBeUndefined();
      expect(sink.getMessage('sm_stream')?.deliveryState).toBe('cancelled');
      expect(susp.id).toBeTruthy();
    } finally {
      engine.dispose();
      sink.close();
    }
  });

  test('closed sessions reject attachSessionWorkspace, detachSessionWorkspace, saveBranchSummary, createCodemodeRun, and appendCodemodeJournalEntry while allowing close with existing workspaces', () => {
    const sink = new EventSink(':memory:');
    try {
      createBaseSession(sink, 'sess_closed_guards');
      sink.appendMessage({
        id: 'cg_m1',
        sessionId: 'sess_closed_guards',
        role: 'user',
        content: 'hello',
        deliveryState: 'sent',
      });
      sink.attachSessionWorkspace('sess_closed_guards', {
        path: '/repos/main',
        projectId: 'proj_1',
        role: 'primary',
      });
      const existingRun = sink.createCodemodeRun({
        sessionId: 'sess_closed_guards',
        scriptHash: 'hash_before_close',
      });

      // Closing a session that already has workspaceRoots MUST succeed cleanly
      const current = sink.getSession('sess_closed_guards')!;
      expect(current.workspaceRoots).toHaveLength(1);
      sink.commit([{
        sessionId: current.id,
        event: {
          type: 'session.updated',
          session: { ...current, status: 'closed', activeTurnId: null, updatedAt: Date.now() },
        },
      }]);
      expect(sink.getSession('sess_closed_guards')?.status).toBe('closed');

      expect(() =>
        sink.attachSessionWorkspace('sess_closed_guards', {
          path: '/repos/extra',
          role: 'attached',
        }),
      ).toThrow(/closed/i);

      expect(() =>
        sink.detachSessionWorkspace('sess_closed_guards', '/repos/main'),
      ).toThrow(/closed/i);

      expect(() =>
        sink.saveBranchSummary({
          sessionId: 'sess_closed_guards',
          branchId: 'br_1',
          leafMessageId: 'cg_m1',
          summary: 'should reject',
        }),
      ).toThrow(/closed/i);

      expect(() =>
        sink.createCodemodeRun({
          sessionId: 'sess_closed_guards',
          scriptHash: 'hash_after_close',
        }),
      ).toThrow(/closed/i);

      expect(() =>
        sink.appendCodemodeJournalEntry({
          runId: existingRun.id,
          sessionId: 'sess_closed_guards',
          seq: 0,
          toolName: 'read_file',
          argsHash: 'a0',
          resultJson: '{}',
        }),
      ).toThrow(/closed/i);
    } finally {
      sink.close();
    }
  });

  test('end-to-end durable suspension via real turns settles streaming messages, denies pending approvals, updates fleet_nodes, and unblocks runEventRetentionPass on both cancelTurn and resumeSuspension', async () => {
    const sink = new EventSink(':memory:', {
      retentionPolicy: { maxAgeDays: 1, archiveEnabled: false },
    });
    const engine = new SessionEngine(sink);
    engine.setPermissionMode('ask');

    try {
      const proj = engine.upsertProject({ name: 'DurableE2E', path: '/tmp/durable-e2e' });

      // ---------------------------------------------------------------------
      // Case 1: Real turn emits deltas, requests approval, suspends while in-flight, then cancelTurn()
      // ---------------------------------------------------------------------
      const sessInFlight = engine.createSession({ projectId: proj.id, title: 'InFlight Suspend Cancel' });
      let pendingGatePromise: Promise<{ readonly allowed: boolean; readonly reason: string }> | undefined;
      let releaseTurnReady!: () => void;
      const turnReady = new Promise<void>((resolve) => { releaseTurnReady = resolve; });
      const cardShown = Promise.withResolvers<void>();
      const unsubCard = sink.subscribe((env) => {
        if (env.event.type === 'approval.requested' && env.sessionId === sessInFlight.id) cardShown.resolve();
      });

      engine.setTurnExecutor(async (ctx) => {
        engine.emitDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, 'aurora_inflight_prefix ');
        engine.emitDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, 'aurora_inflight_suffix');
        pendingGatePromise = engine.gateToolAction({
          sessionId: ctx.session.id,
          turnId: ctx.turnId,
          callId: 'call_inflight_1',
          workspaceRoot: '/tmp/durable-e2e',
          toolName: 'exec',
          riskClass: 'exec',
          summary: 'Run risky command',
          command: 'echo hi',
          signal: ctx.signal,
        });
        // Suspend the turn cleanly while the card is open (NO raw SQL)
        await Promise.race([cardShown.promise, pendingGatePromise]);
        unsubCard();
        sink.suspendTurn({
          sessionId: ctx.session.id,
          turnId: ctx.turnId,
          reason: 'wait_signal',
          signalName: 'inflight_go',
        });
        releaseTurnReady();
        await pendingGatePromise;
      });

      engine.sendMessage(sessInFlight.id, 'start inflight');
      await turnReady;
      expect(sink.getSession(sessInFlight.id)?.status).toBe('suspended');
      expect(sink.getSession(sessInFlight.id)?.activeTurnId).toBeNull();
      expect(sink.listApprovals(true).filter((a) => a.sessionId === sessInFlight.id)).toHaveLength(1);

      expect(engine.cancelTurn(sessInFlight.id)).toBe(true);
      const gateResult = await pendingGatePromise!;
      expect(gateResult.allowed).toBe(false);
      await engine.drainOutbox();

      expect(sink.getSession(sessInFlight.id)?.status).toBe('idle');
      expect(sink.getActiveSuspension(sessInFlight.id)).toBeUndefined();
      expect(sink.listStreamingMessages(sessInFlight.id)).toHaveLength(0);
      expect(sink.listApprovals(true).filter((a) => a.sessionId === sessInFlight.id)).toHaveLength(0);
      expect(sink.listFleetNodes().find((n) => n.id === `session:${sessInFlight.id}`)?.status).toBe('idle');
      const inFlightAsst = sink.listMessages(sessInFlight.id).find((m) => m.role === 'assistant');
      expect(inFlightAsst).toBeDefined();
      expect(inFlightAsst?.deliveryState).not.toBe('streaming');
      expect(inFlightAsst?.content).toContain('aurora_inflight_prefix aurora_inflight_suffix');

      // ---------------------------------------------------------------------
      // Case 2: Real turn emits deltas, suspends, returns, has pending approval, then cancelTurn()
      // ---------------------------------------------------------------------
      const sessPostCancel = engine.createSession({ projectId: proj.id, title: 'PostReturn Suspend Cancel' });
      let suspendedTurnId = '';
      engine.setTurnExecutor(async (ctx) => {
        suspendedTurnId = ctx.turnId;
        engine.emitDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, 'borealis_prefix ');
        engine.emitDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, 'borealis_suffix');
        sink.commit([{
          sessionId: ctx.session.id,
          event: {
            type: 'approval.requested',
            approval: {
              id: 'appr_post_susp_1',
              sessionId: ctx.session.id,
              turnId: ctx.turnId,
              callId: 'call_post_1',
              toolName: 'exec',
              riskClass: 'exec',
              summary: 'Pending before suspend',
              status: 'pending',
              createdAt: Date.now(),
            },
          },
        }]);
        sink.suspendTurn({
          sessionId: ctx.session.id,
          turnId: ctx.turnId,
          reason: 'wait_signal',
          signalName: 'post_go',
        });
      });

      engine.sendMessage(sessPostCancel.id, 'start post-return cancel');
      // Wait for detached outbox effect to finish cleanly via event-driven completion check
      for (let i = 0; i < 20 && sink.getSession(sessPostCancel.id)?.status !== 'suspended'; i += 1) {
        await Promise.resolve();
      }
      await engine.drainOutbox();

      expect(suspendedTurnId).toBeTruthy();
      expect(sink.getSession(sessPostCancel.id)?.status).toBe('suspended');
      expect(sink.getSession(sessPostCancel.id)?.activeTurnId).toBeNull();
      expect(sink.listStreamingMessages(sessPostCancel.id)).toHaveLength(0);
      expect(sink.listFleetNodes().find((n) => n.id === `session:${sessPostCancel.id}`)?.status).toBe('waiting');

      expect(engine.cancelTurn(sessPostCancel.id)).toBe(true);
      expect(sink.getSession(sessPostCancel.id)?.status).toBe('idle');
      expect(sink.getActiveSuspension(sessPostCancel.id)).toBeUndefined();
      expect(sink.listStreamingMessages(sessPostCancel.id)).toHaveLength(0);
      expect(sink.listApprovals(true).filter((a) => a.sessionId === sessPostCancel.id)).toHaveLength(0);
      expect(sink.getApproval('appr_post_susp_1')?.status).toBe('denied');
      expect(sink.listFleetNodes().find((n) => n.id === `session:${sessPostCancel.id}`)?.status).toBe('idle');
      const postCancelAsst = sink.listMessages(sessPostCancel.id).find((m) => m.role === 'assistant');
      expect(postCancelAsst?.deliveryState).not.toBe('streaming');
      expect(postCancelAsst?.content).toContain('borealis_prefix borealis_suffix');

      // ---------------------------------------------------------------------
      // Case 3: Real turn emits FTS keyword, suspends, returns, then resumeSuspension()
      // ---------------------------------------------------------------------
      const sessResume = engine.createSession({ projectId: proj.id, title: 'Suspend Resume E2E' });
      let resumeSuspId = '';
      engine.setTurnExecutor(async (ctx) => {
        engine.emitDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, 'celestial_resume_token ');
        engine.emitDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, 'nebula_tail');
        const s = sink.suspendTurn({
          sessionId: ctx.session.id,
          turnId: ctx.turnId,
          reason: 'sleepUntil',
          wakeAt: 10_000,
        });
        resumeSuspId = s.id;
      });

      engine.sendMessage(sessResume.id, 'start resume flow');
      for (let i = 0; i < 20 && !resumeSuspId; i += 1) {
        await Promise.resolve();
      }
      await engine.drainOutbox();

      expect(resumeSuspId).toBeTruthy();
      expect(sink.getSession(sessResume.id)?.status).toBe('suspended');
      expect(sink.listStreamingMessages(sessResume.id)).toHaveLength(0);

      const resumed = sink.resumeSuspension(resumeSuspId, { resumedBy: 'timer' });
      expect(resumed?.status).toBe('resumed');
      expect(sink.getSession(sessResume.id)?.status).toBe('idle');
      expect(sink.listStreamingMessages(sessResume.id)).toHaveLength(0);
      expect(sink.listFleetNodes().find((n) => n.id === `session:${sessResume.id}`)?.status).toBe('idle');

      const resumeAsst = sink.listMessages(sessResume.id).find((m) => m.role === 'assistant');
      expect(resumeAsst?.deliveryState).toBe('sent');
      expect(resumeAsst?.content).toContain('celestial_resume_token nebula_tail');

      // FTS5 index MUST contain the settled assistant message (not missing due to stuck 'streaming'!)
      const ftsHits = sink.db
        .query<{ message_id: string }, [string]>('SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?')
        .all('celestial_resume_token');
      expect(ftsHits.map((r) => r.message_id)).toEqual([resumeAsst!.id]);

      // Zero streaming rows across the entire DB -> runEventRetentionPass MUST be unblocked!
      const totalStreaming = sink.db
        .query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM messages WHERE delivery_state = 'streaming'")
        .get()?.cnt ?? -1;
      expect(totalStreaming).toBe(0);

      const retention = await sink.runEventRetentionPass({ nowMs: Date.now() + 2 * 24 * 60 * 60 * 1000 });
      expect(retention.skippedActiveTurnCount).toBe(0);
      expect(retention.prunedCount).toBeGreaterThan(0);
    } finally {
      engine.dispose();
      sink.close();
    }
  });
});
