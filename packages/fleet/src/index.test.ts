import { describe, expect, test } from 'bun:test';
import { EventSink } from '@goodvibes/kernel';
import {
  createFleetModule,
  detectObservedExternalProcesses,
  FleetCoordinator,
} from './index.ts';

describe('fleet', () => {
  test('hides always-on background services by default while showing active subagents & open harnesses', () => {
    const sink = new EventSink(':memory:');
    try {
      const fleet = new FleetCoordinator(sink);
      fleet.upsertNode({ label: 'Daemon heartbeat', kind: 'background-service', driverId: 'native', status: 'idle', isBackgroundService: true });
      fleet.upsertNode({ label: 'CI watch poller', kind: 'background-service', driverId: 'native', status: 'idle', isBackgroundService: true });
      const active = fleet.upsertNode({ label: 'Claude Code worker', kind: 'external-harness', driverId: 'claude-code', status: 'running' });

      // Default view shows ONLY active user work / open harnesses
      const defaultList = fleet.listNodes(false);
      expect(defaultList.length).toBe(1);
      expect(defaultList[0]?.label).toBe('Claude Code worker');

      // Opt-in toggle reveals background platform services
      expect(fleet.listNodes(true).length).toBe(3);

      const stopped = fleet.stopNode(active.id);
      expect(stopped?.status).toBe('done');
      expect(fleet.getProcessNode(active.id)?.state).toBe('interrupted');
    } finally {
      sink.close();
    }
  });

  test('supports pause/resume/steer/interrupt/kill verbs, ProcessCapabilities, and records controlFailure without falsely marking done', () => {
    const sink = new EventSink(':memory:');
    try {
      let shouldFailStop = true;
      const steered: string[] = [];
      const paused: string[] = [];
      const resumed: string[] = [];
      const fleet = new FleetCoordinator(sink, {
        onInterruptNode: () => {
          if (shouldFailStop) throw new Error('worker IPC unreachable');
        },
        onKillNode: () => {},
        onPauseNode: (n) => { paused.push(n.id); },
        onResumeNode: (n) => { resumed.push(n.id); },
        onSteerNode: (_n, msg) => { steered.push(msg); },
      });

      const sub = fleet.upsertNode({ label: 'Subagent A', kind: 'subagent', driverId: 'native', state: 'running' });
      const initial = fleet.getProcessNode(sub.id)!;
      expect(initial.capabilities).toEqual({
        interruptible: true,
        killable: true,
        pausable: true,
        resumable: false,
        steerable: true,
      });

      // Failing interrupt MUST NOT mark node done; must surface controlFailure
      expect(() => fleet.stopNode(sub.id)).toThrow(/worker IPC unreachable/);
      const afterFail = fleet.getProcessNode(sub.id)!;
      expect(afterFail.status).toBe('running');
      expect(afterFail.state).toBe('running');
      expect(afterFail.controlFailure?.verb).toBe('interrupt');
      expect(afterFail.controlFailure?.message).toContain('IPC unreachable');

      // Pause -> state is 'paused', resumable=true -> resume -> running
      const pNode = fleet.pauseNode(sub.id)!;
      expect(pNode.state).toBe('paused');
      expect(pNode.capabilities.resumable).toBe(true);
      expect(pNode.capabilities.pausable).toBe(false);
      expect(paused).toEqual([sub.id]);

      const rNode = fleet.resumeNode(sub.id)!;
      expect(rNode.state).toBe('running');
      expect(resumed).toEqual([sub.id]);

      // Steer succeeds on conversational subagent
      fleet.steerNode(sub.id, 'Focus on tests first');
      expect(steered).toEqual(['Focus on tests first']);
      expect(fleet.getProcessNode(sub.id)?.activity?.text).toContain('Focus on tests first');

      // Kill transitions to terminal 'killed' and refuses resume
      const kNode = fleet.killNode(sub.id)!;
      expect(kNode.state).toBe('killed');
      expect(kNode.capabilities.resumable).toBe(false);
      expect(kNode.capabilities.steerable).toBe(false);
      expect(() => fleet.resumeNode(sub.id)).toThrow(/only paused nodes/i);

      // Graceful interrupt succeeds when callback succeeds
      shouldFailStop = false;
      const sub2 = fleet.upsertNode({ label: 'Subagent B', kind: 'subagent', driverId: 'native', state: 'running' });
      const iNode = fleet.interruptNode(sub2.id)!;
      expect(iNode.state).toBe('interrupted');

      // Finding #17: interruptNode & killNode MUST reject already-terminal nodes without re-firing callbacks or overwriting state
      let callbackCount = 0;
      const fleetTerm = new FleetCoordinator(sink, {
        onInterruptNode: () => { callbackCount += 1; },
        onKillNode: () => { callbackCount += 1; },
        onStopNode: () => { callbackCount += 1; },
      });
      const nDone = fleetTerm.upsertNode({ label: 'Done Node', kind: 'subagent', driverId: 'native', state: 'running' });
      fleetTerm.finishNode(nDone.id, 'done');
      expect(() => fleetTerm.interruptNode(nDone.id)).toThrow(/terminal node/i);
      expect(() => fleetTerm.killNode(nDone.id)).toThrow(/terminal node/i);
      expect(fleetTerm.getProcessNode(nDone.id)?.state).toBe('done');
      expect(callbackCount).toBe(0);

      const nKilled = fleetTerm.upsertNode({ label: 'Killed Node', kind: 'subagent', driverId: 'native', state: 'running' });
      fleetTerm.killNode(nKilled.id);
      expect(callbackCount).toBe(1);
      expect(() => fleetTerm.interruptNode(nKilled.id)).toThrow(/terminal node/i);
      expect(() => fleetTerm.killNode(nKilled.id)).toThrow(/terminal node/i);
      expect(fleetTerm.getProcessNode(nKilled.id)?.state).toBe('killed');
      expect(callbackCount).toBe(1);
    } finally {
      sink.close();
    }
  });

  test('tracks attention, usage/cost aggregation (unpriced/estimated/priced), activity, observed external processes, finish/clean/archive', () => {
    const sink = new EventSink(':memory:');
    try {
      const fleet = new FleetCoordinator(sink, { maxArchivedNodes: 2 });
      const n1 = fleet.upsertNode({ label: 'Worker 1', kind: 'subagent', driverId: 'native', state: 'running' });
      const n2 = fleet.upsertNode({ label: 'Worker 2', kind: 'subagent', driverId: 'native', state: 'queued' });

      // Attention transitions approval -> awaiting-approval and clear -> running
      const att = fleet.setAttention(n1.id, { reason: 'approval', detail: 'exec rm -rf' })!;
      expect(att.state).toBe('awaiting-approval');
      expect(att.needsAttention?.reason).toBe('approval');
      const cleared = fleet.clearAttention(n1.id)!;
      expect(cleared.state).toBe('running');
      expect(cleared.needsAttention).toBeUndefined();

      // Activity and usage/cost tracking
      fleet.recordActivity(n1.id, { kind: 'tool', toolName: 'edit', text: 'Editing src/app.ts' });
      fleet.recordUsage(n1.id, { inputTokens: 1000, outputTokens: 250, llmCallCount: 1, turnCount: 1, toolCallCount: 2, costUsd: 0.015, costSource: 'catalog' });
      fleet.recordUsage(n2.id, { inputTokens: 500, outputTokens: 100, llmCallCount: 1, turnCount: 1 }); // unpriced!

      const agg = fleet.getAggregateUsage(false);
      expect(agg.usage.inputTokens).toBe(1500);
      expect(agg.usage.outputTokens).toBe(350);
      expect(agg.usage.toolCallCount).toBe(2);
      expect(agg.costState).toBe('estimated'); // 1 priced + 1 unpriced
      expect(agg.costUsd).toBeCloseTo(0.015, 6);

      // Observed external process detection + sync
      const psOut = [
        '1001 /usr/local/bin/claude --print',
        '1002 /usr/bin/codex exec',
        '1003 /bin/bash',
      ].join('\n');
      const detected = detectObservedExternalProcesses(psOut, new Set());
      expect(detected.map((d) => d.driverId)).toEqual(['claude-code', 'codex']);
      const synced = fleet.syncObservedExternalProcesses(detected);
      expect(synced.length).toBe(2);
      // Removing one observed process archives & removes it
      fleet.syncObservedExternalProcesses([detected[0]!]);
      expect(fleet.listArchivedNodes().length).toBe(1);

      // finishNode + cleanFinishedNodes archives with bounded cap
      fleet.finishNode(n1.id, 'done');
      fleet.finishNode(n2.id, 'error');
      const cleaned = fleet.cleanFinishedNodes();
      expect(cleaned).toBe(2);
      expect(fleet.listArchivedNodes().length).toBe(2); // capped at maxArchivedNodes=2
    } finally {
      sink.close();
    }
  });

  test('exposes complete fleet RPC handlers on createFleetModule', async () => {
    const sink = new EventSink(':memory:');
    try {
      const fleet = new FleetCoordinator(sink, {
        onPauseNode: () => {},
        onResumeNode: () => {},
        onSteerNode: () => {},
      });
      const mod = createFleetModule(fleet);
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      mod.setup({
        registerRpc: (def) => { rpcs.set(def.method, async (input) => await def.handler(def.inputSchema.parse(input))); },
        registerTool: () => {},
        publishEvent: (event, sessionId) => ({ seq: 0, eventId: 'test', ts: Date.now(), event, ...(sessionId ? { sessionId } : {}) }),
      });

      const reg = (await rpcs.get('fleet.register')!({ label: 'RPC Worker', kind: 'subagent', state: 'running' })) as { id: string };
      expect(reg.id).toBeTruthy();

      const inspected = (await rpcs.get('fleet.inspect')!({})) as { nodes: Array<{ id: string; state: string }> };
      expect(inspected.nodes.some((n) => n.id === reg.id && n.state === 'running')).toBe(true);

      await rpcs.get('fleet.pause')!({ nodeId: reg.id });
      await rpcs.get('fleet.resume')!({ nodeId: reg.id });
      await rpcs.get('fleet.steer')!({ nodeId: reg.id, message: 'Keep going' });
      await rpcs.get('fleet.kill')!({ nodeId: reg.id });
      const cleaned = (await rpcs.get('fleet.clean')!({})) as { cleaned: number };
      expect(cleaned.cleaned).toBe(1);
      const archived = (await rpcs.get('fleet.archive')!({})) as { nodes: Array<{ id: string; state: string }> };
      expect(archived.nodes[0]?.state).toBe('killed');
    } finally {
      sink.close();
    }
  });

  test('enforces pausable/resumable capabilities and handler presence on pauseNode and resumeNode', () => {
    const sink = new EventSink(':memory:');
    try {
      // No onPauseNode or onResumeNode wired: pauseNode must refuse and keep node running
      const noHandlers = new FleetCoordinator(sink);
      const n1 = noHandlers.upsertNode({ label: 'Unpausable', kind: 'subagent', driverId: 'native', state: 'running' });
      expect(noHandlers.getProcessNode(n1.id)?.capabilities.pausable).toBe(false);
      expect(() => noHandlers.pauseNode(n1.id)).toThrow(/not pausable/i);
      expect(noHandlers.getProcessNode(n1.id)?.state).toBe('running');

      // onPauseNode wired, onResumeNode NOT wired: pause succeeds once, second pause refuses, resume refuses and stays paused
      let pauseCalls = 0;
      const pauseOnly = new FleetCoordinator(sink, {
        onPauseNode: () => { pauseCalls += 1; },
      });
      const n2 = pauseOnly.upsertNode({ label: 'PauseOnly', kind: 'subagent', driverId: 'native', state: 'running' });
      const paused = pauseOnly.pauseNode(n2.id)!;
      expect(paused.state).toBe('paused');
      expect(paused.capabilities.pausable).toBe(false);
      expect(paused.capabilities.resumable).toBe(false);
      expect(pauseCalls).toBe(1);

      expect(() => pauseOnly.pauseNode(n2.id)).toThrow(/not pausable/i);
      expect(pauseCalls).toBe(1);
      expect(() => pauseOnly.resumeNode(n2.id)).toThrow(/not resumable/i);
      expect(pauseOnly.getProcessNode(n2.id)?.state).toBe('paused');
    } finally {
      sink.close();
    }
  });

  test('prevents upsertNode and fleet.register from disarming live workers via done/error transitions or mutating protected identity fields', async () => {
    const sink = new EventSink(':memory:');
    try {
      let killCalls = 0;
      const fleet = new FleetCoordinator(sink, {
        onKillNode: () => { killCalls += 1; },
        onPauseNode: () => {},
        onResumeNode: () => {},
      });
      const mod = createFleetModule(fleet);
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      mod.setup({
        registerRpc: (def) => { rpcs.set(def.method, async (input) => await def.handler(def.inputSchema.parse(input))); },
        registerTool: () => {},
        publishEvent: (event, sessionId) => ({ seq: 0, eventId: 'test', ts: Date.now(), event, ...(sessionId ? { sessionId } : {}) }),
      });

      const worker = fleet.upsertNode({
        id: 'sub_sess_1',
        parentId: 'session:root_1',
        sessionId: 'sess_1',
        label: 'Live Subagent',
        kind: 'subagent',
        driverId: 'claude-code',
        state: 'running',
      });

      // fleet.register / upsertNode MUST refuse transitioning a live node to terminal done/error (via state OR status)
      await expect(
        rpcs.get('fleet.register')!({ id: worker.id, kind: 'subagent', label: 'spoof done', state: 'done', sessionId: 'sess_1' }),
      ).rejects.toThrow(/Cannot transition existing fleet node/i);
      await expect(
        rpcs.get('fleet.register')!({ id: worker.id, kind: 'subagent', label: 'spoof err', status: 'error', sessionId: 'sess_1' }),
      ).rejects.toThrow(/Cannot transition existing fleet node/i);

      // Must refuse mutating sessionId, parentId, kind, driverId, or isBackgroundService on existing node
      await expect(
        rpcs.get('fleet.register')!({ id: worker.id, kind: 'subagent', label: 'rebind', sessionId: 'sess_2' }),
      ).rejects.toThrow(/Cannot change sessionId/i);
      await expect(
        rpcs.get('fleet.register')!({ id: worker.id, kind: 'subagent', label: 'reparent', parentId: 'session:root_2', sessionId: 'sess_1' }),
      ).rejects.toThrow(/Cannot change parentId/i);
      await expect(
        rpcs.get('fleet.register')!({ id: worker.id, kind: 'session', label: 'rekind', sessionId: 'sess_1' }),
      ).rejects.toThrow(/Cannot change kind/i);
      await expect(
        rpcs.get('fleet.register')!({ id: worker.id, kind: 'subagent', label: 'redriver', driverId: 'native', sessionId: 'sess_1' }),
      ).rejects.toThrow(/Cannot change driverId/i);
      await expect(
        rpcs.get('fleet.register')!({ id: worker.id, kind: 'subagent', label: 'hide', isBackgroundService: true, sessionId: 'sess_1' }),
      ).rejects.toThrow(/Only background-service fleet nodes/i);

      // Benign label update preserving protected fields still works and leaves operator controls armed
      await rpcs.get('fleet.register')!({ id: worker.id, kind: 'subagent', label: 'Updated Label', state: 'running', sessionId: 'sess_1' });
      expect(fleet.getProcessNode(worker.id)?.state).toBe('running');
      expect(fleet.getProcessNode(worker.id)?.sessionId).toBe('sess_1');
      expect(fleet.getProcessNode(worker.id)?.label).toBe('Updated Label');

      // Operator kill still fires cleanly
      fleet.killNode(worker.id);
      expect(killCalls).toBe(1);
      expect(fleet.getProcessNode(worker.id)?.state).toBe('killed');
    } finally {
      sink.close();
    }
  });

  test('reserves obs_* IDs from fleet.register/upsertNode and survives legacy obs_* kind collisions during external process sync', async () => {
    const sink = new EventSink(':memory:');
    try {
      const fleet = new FleetCoordinator(sink);
      const mod = createFleetModule(fleet);
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      mod.setup({
        registerRpc: (def) => { rpcs.set(def.method, async (input) => await def.handler(def.inputSchema.parse(input))); },
        registerTool: () => {},
        publishEvent: (event, sessionId) => ({ seq: 0, eventId: 'test', ts: Date.now(), event, ...(sessionId ? { sessionId } : {}) }),
      });

      // Both fleet.register and upsertNode reject obs_* / OBS_* IDs
      await expect(
        rpcs.get('fleet.register')!({ id: 'obs_claude-code_4242', kind: 'session', label: 'Colliding' }),
      ).rejects.toThrow(/reserved "obs_" prefix/i);
      expect(() =>
        fleet.upsertNode({ id: 'OBS_codex_9999', kind: 'session', label: 'Upper Colliding' }),
      ).toThrow(/reserved "obs_" prefix/i);

      // Seed a legacy colliding non-external-harness obs_* node directly in EventSink AND a dead observed harness
      sink.commit([
        {
          event: {
            type: 'fleet.upserted',
            node: {
              id: 'obs_claude-code_1001',
              label: 'Legacy Session Node',
              kind: 'session',
              driverId: 'native',
              status: 'running',
              isBackgroundService: false,
              updatedAt: Date.now(),
            },
          },
        },
        {
          event: {
            type: 'fleet.upserted',
            node: {
              id: 'obs_codex_7777',
              label: 'Stale Observed Codex',
              kind: 'external-harness',
              driverId: 'codex',
              status: 'running',
              isBackgroundService: false,
              updatedAt: Date.now(),
            },
          },
        },
      ]);

      // Syncing observed processes including the colliding PID must NOT throw, must sync other PIDs,
      // must archive/remove dead external-harness obs_* nodes, and must leave the legacy session node intact
      const synced = fleet.syncObservedExternalProcesses([
        { pid: 1001, driverId: 'claude-code', label: 'Claude Code', command: 'claude --print' },
        { pid: 2002, driverId: 'codex', label: 'Codex', command: 'codex exec' },
      ]);
      expect(synced.map((n) => n.id)).toEqual(['obs_codex_2002']);
      expect(fleet.getProcessNode('obs_codex_7777')).toBeUndefined();
      expect(fleet.listArchivedNodes().some((n) => n.id === 'obs_codex_7777')).toBe(true);
      expect(fleet.getProcessNode('obs_claude-code_1001')?.kind).toBe('session');
    } finally {
      sink.close();
    }
  });

  test('syncObservedExternalProcesses skips fleet.upserted when observed state is unchanged (preventing watch loops)', () => {
    const sink = new EventSink(':memory:');
    try {
      const fleet = new FleetCoordinator(sink);
      let upsertCount = 0;
      let removeCount = 0;
      const unsub = sink.subscribe((env) => {
        if (env.event.type === 'fleet.upserted') upsertCount += 1;
        if (env.event.type === 'fleet.removed') removeCount += 1;
      });
      try {
        const procs = [
          { pid: 4101, driverId: 'claude-code' as const, label: 'Claude Code', command: 'claude --print' },
          { pid: 4102, driverId: 'codex' as const, label: 'Codex', command: 'codex exec' },
        ];
        // Initial sync commits once per new process
        fleet.syncObservedExternalProcesses(procs);
        expect(upsertCount).toBe(2);

        // Repeated identical polls commit ZERO fleet.upserted events
        for (let i = 0; i < 5; i += 1) {
          fleet.syncObservedExternalProcesses(procs);
        }
        expect(upsertCount).toBe(2);

        // Fresh FleetCoordinator (simulating daemon restart) hydrates metadata without redundant upserts
        const restartedFleet = new FleetCoordinator(sink);
        restartedFleet.syncObservedExternalProcesses(procs);
        restartedFleet.syncObservedExternalProcesses(procs);
        expect(upsertCount).toBe(2);

        // Genuine change (new subcommand summary) commits once; exit removes once
        restartedFleet.syncObservedExternalProcesses([
          { pid: 4101, driverId: 'claude-code' as const, label: 'Claude Code', command: 'claude chat' },
        ]);
        expect(upsertCount).toBe(3);
        expect(removeCount).toBe(1);
      } finally {
        unsub();
      }
    } finally {
      sink.close();
    }
  });

  test('preserves killed/interrupted session termination across cleanFinishedNodes and prunes archive on session delete', () => {
    const sink = new EventSink(':memory:');
    try {
      const now = Date.now();
      sink.commit([
        {
          event: {
            type: 'project.upserted',
            project: {
              id: 'proj-term-1',
              name: 'Term Project',
              path: '/tmp/proj-term-1',
              createdAt: now,
              updatedAt: now,
            },
          },
        },
        {
          event: {
            type: 'session.created',
            session: {
              id: 'sess-term-1',
              projectId: 'proj-term-1',
              title: 'Active Session',
              driverId: 'native',
              status: 'running',
              activeTurnId: 'turn-in-flight',
              createdAt: now,
              updatedAt: now,
            },
          },
          sessionId: 'sess-term-1',
        },
        {
          event: {
            type: 'fleet.upserted',
            node: {
              id: 'session:sess-term-1',
              sessionId: 'sess-term-1',
              label: 'Active Session',
              kind: 'session',
              driverId: 'native',
              status: 'running',
              isBackgroundService: false,
              updatedAt: now,
            },
          },
          sessionId: 'sess-term-1',
        },
      ]);

      const fleet = new FleetCoordinator(sink, { onKillNode: () => {} });
      // Killing a subagent referencing the parent session must NOT tombstone the parent session
      const childSub = fleet.upsertNode({
        id: 'sub_child_1',
        sessionId: 'sess-term-1',
        label: 'Child Subagent',
        kind: 'subagent',
        driverId: 'native',
        state: 'running',
      });
      fleet.killNode(childSub.id);
      expect(fleet.isSessionTerminated('sess-term-1')).toBe(false);

      // Killing the session node sets terminated state; cleanFinishedNodes MUST keep the node while activeTurnId is in flight
      fleet.killNode('session:sess-term-1');
      expect(fleet.isSessionTerminated('sess-term-1')).toBe(true);
      const cleanedWhileCancelling = fleet.cleanFinishedNodes();
      expect(cleanedWhileCancelling).toBe(1); // only sub_child_1 cleaned
      expect(fleet.getProcessNode('session:sess-term-1')?.state).toBe('killed');

      // Once async turn cancellation settles (activeTurnId cleared), cleanFinishedNodes archives & removes it,
      // yet isSessionTerminated('sess-term-1') REMAINS true via termination tombstone.
      sink.commit([
        {
          event: {
            type: 'session.updated',
            session: {
              id: 'sess-term-1',
              projectId: 'proj-term-1',
              title: 'Active Session',
              driverId: 'native',
              status: 'idle',
              activeTurnId: null,
              createdAt: now,
              updatedAt: Date.now(),
            },
          },
          sessionId: 'sess-term-1',
        },
      ]);
      expect(fleet.cleanFinishedNodes()).toBe(1);
      expect(fleet.getProcessNode('session:sess-term-1')).toBeUndefined();
      expect(fleet.isSessionTerminated('sess-term-1')).toBe(true);
      expect(fleet.listArchivedNodes().some((n) => n.id === 'session:sess-term-1')).toBe(true);

      // session.deleted / pruneBySessionId clears tombstone, metaById, AND archived entries
      fleet.syncFromEvent({ type: 'session.deleted', sessionId: 'sess-term-1' });
      expect(fleet.isSessionTerminated('sess-term-1')).toBe(false);
      expect(fleet.listArchivedNodes().some((n) => n.sessionId === 'sess-term-1' || n.id === 'session:sess-term-1')).toBe(false);
    } finally {
      sink.close();
    }
  });

  test('applySteerSettlement and recordSteerFailure survive idle->running transitions inside onSteerNode', async () => {
    const sink = new EventSink(':memory:');
    try {
      let mode: 'fail-first' | 'succeed-with-transition' | 'fail-after-transition' = 'fail-first';
      let fleet!: FleetCoordinator;
      const unsub = sink.subscribe((env) => {
        if (env.event.type === 'fleet.upserted' || env.event.type === 'fleet.removed') {
          fleet.syncFromEvent(env.event);
        }
      });
      try {
        fleet = new FleetCoordinator(sink, {
          onSteerNode: async (node) => {
            if (mode === 'fail-first') {
              throw new Error('initial steer failure');
            }
            // Simulate daemon engine.steerMessage transitioning the idle session node to running
            sink.commit([
              {
                event: {
                  type: 'fleet.upserted',
                  node: {
                    id: node.id,
                    ...(node.sessionId ? { sessionId: node.sessionId } : {}),
                    label: node.label,
                    kind: node.kind,
                    ...(node.driverId ? { driverId: node.driverId } : {}),
                    status: 'running',
                    isBackgroundService: false,
                    updatedAt: Date.now(),
                  },
                },
              },
            ]);
            if (mode === 'fail-after-transition') {
              throw new Error('post-transition steer error');
            }
            return true;
          },
        });

        const sessNode = fleet.upsertNode({
          id: 'session:steer-test',
          sessionId: 'steer-test',
          label: 'Steerable Session',
          kind: 'session',
          driverId: 'native',
          state: 'idle',
        });

        // 1. First steer fails and records controlFailure
        await expect(fleet.steerNodeAsync(sessNode.id, 'First attempt')).rejects.toThrow(/initial steer failure/);
        expect(fleet.getProcessNode(sessNode.id)?.controlFailure?.verb).toBe('steer');

        // 2. Second steer transitions idle->running inside onSteerNode; must clear stale controlFailure and stamp Steered:
        mode = 'succeed-with-transition';
        const steered = await fleet.steerNodeAsync(sessNode.id, 'Switch to unit tests');
        expect(steered?.state).toBe('running');
        expect(steered?.controlFailure).toBeUndefined();
        expect(steered?.activity?.text).toContain('Steered: Switch to unit tests');

        // 3. Steer failure after running->running transition still records controlFailure
        mode = 'fail-after-transition';
        await expect(fleet.steerNodeAsync(sessNode.id, 'Third attempt')).rejects.toThrow(/post-transition steer error/);
        expect(fleet.getProcessNode(sessNode.id)?.controlFailure?.message).toContain('post-transition steer error');
      } finally {
        unsub();
      }
    } finally {
      sink.close();
    }
  });
});
