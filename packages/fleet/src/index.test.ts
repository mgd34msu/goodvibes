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
      expect(() => fleet.resumeNode(sub.id)).toThrow(/is not paused/);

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
      expect(() => fleetTerm.interruptNode(nDone.id)).toThrow(/has ended already/);
      expect(() => fleetTerm.killNode(nDone.id)).toThrow(/has ended already/);
      expect(fleetTerm.getProcessNode(nDone.id)?.state).toBe('done');
      expect(callbackCount).toBe(0);

      const nKilled = fleetTerm.upsertNode({ label: 'Killed Node', kind: 'subagent', driverId: 'native', state: 'running' });
      fleetTerm.killNode(nKilled.id);
      expect(callbackCount).toBe(1);
      expect(() => fleetTerm.interruptNode(nKilled.id)).toThrow(/has ended already/);
      expect(() => fleetTerm.killNode(nKilled.id)).toThrow(/has ended already/);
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
      const detected = detectObservedExternalProcesses([
        { pid: 1001, args: ['/usr/local/bin/claude', '--print', 'a password'] },
        { pid: 1002, args: ['node', '/usr/bin/codex', 'exec', 'a password'] },
        { pid: 1003, parent: 1002, args: ['/usr/lib/node_modules/@openai/codex-linux-x64/codex', 'exec', 'a password'] },
        { pid: 1004, args: ['/Applications/Claude.app/Contents/MacOS/Claude'] },
        { pid: 1005, args: ['node', '/home/me/Projects/opencode/server.js'] },
        { pid: 1006, args: ['/bin/bash'] },
      ], new Set());
      expect(detected.map((d) => [d.pid, d.driverId, d.command])).toEqual([
        [1001, 'claude-code', '/usr/local/bin/claude'],
        [1002, 'codex', '/usr/bin/codex exec'],
      ]);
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
      expect(() => noHandlers.pauseNode(n1.id)).toThrow(/can't be paused/);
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

      expect(() => pauseOnly.pauseNode(n2.id)).toThrow(/can't be paused/);
      expect(pauseCalls).toBe(1);
      expect(() => pauseOnly.resumeNode(n2.id)).toThrow(/can't be resumed/);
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
        id: 'worker_sess_1',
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

  test('enforces killed/interrupted tombstone and non-steerable invariants across fleet.register/upsertNode and refuses setAttention on terminal nodes', async () => {
    const sink = new EventSink(':memory:');
    try {
      let steerCalls = 0;
      const fleet = new FleetCoordinator(sink, {
        onKillNode: () => {},
        onInterruptNode: () => {},
        onSteerNode: async () => {
          steerCalls += 1;
          return true;
        },
        onResumeNode: async () => true,
        onPauseNode: () => {},
      });
      const unsub = sink.subscribe((env) => {
        if (env.event.type === 'fleet.upserted' || env.event.type === 'fleet.removed') {
          fleet.syncFromEvent(env.event);
        }
      });
      try {
        const mod = createFleetModule(fleet);
        const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
        mod.setup({
          registerRpc: (def) => {
            rpcs.set(def.method, async (input) => await def.handler(def.inputSchema.parse(input)));
          },
          registerTool: () => {},
          publishEvent: (event, sessionId) => ({ seq: 0, eventId: 'test', ts: Date.now(), event, ...(sessionId ? { sessionId } : {}) }),
        });

        // Create session node + sibling subagent bound to S1
        const sess = fleet.upsertNode({
          id: 'session:S1',
          sessionId: 'S1',
          label: 'Owner Session',
          kind: 'session',
          state: 'running',
        });
        const sub = fleet.upsertNode({
          id: 'sub_S1',
          sessionId: 'S1',
          label: 'Child Subagent',
          kind: 'subagent',
          state: 'running',
        });

        // fleet.register cannot create new session nodes or target engine-managed session:/turn_ prefixes
        await expect(
          rpcs.get('fleet.register')!({ label: 'Spoof Session', kind: 'session', sessionId: 'S1', state: 'running' }),
        ).rejects.toThrow(/engine-managed/i);
        await expect(
          rpcs.get('fleet.register')!({ id: 'session:S2', label: 'Spoof', kind: 'subagent', sessionId: 'S2', state: 'running' }),
        ).rejects.toThrow(/reserved engine-managed prefix/i);
        await expect(
          rpcs.get('fleet.register')!({ id: 'turn_123', label: 'Spoof Turn', kind: 'subagent', sessionId: 'S2', state: 'running' }),
        ).rejects.toThrow(/reserved engine-managed prefix/i);

        // Operator kills session:S1
        fleet.killNode(sess.id);
        expect(fleet.isSessionTerminated('S1')).toBe(true);

        // Existing sibling subagent bound to killed S1 immediately becomes non-steerable
        expect(fleet.getProcessNode(sub.id)?.capabilities.steerable).toBe(false);
        await expect(fleet.steerNodeAsync(sub.id, 'bypass')).rejects.toThrow(/has ended already|takes no messages/);
        expect(() => fleet.steerNode(sub.id, 'bypass')).toThrow(/has ended already|takes no messages/);
        expect(steerCalls).toBe(0);

        // setAttention on already-terminal killed/done nodes MUST NOT stamp needsAttention
        fleet.setAttention(sess.id, { reason: 'approval', detail: 'rm -rf /' });
        expect(fleet.getProcessNode(sess.id)?.needsAttention).toBeUndefined();
        fleet.finishNode(sub.id, 'done');
        fleet.setAttention(sub.id, { reason: 'approval', detail: 'approve me' });
        expect(fleet.getProcessNode(sub.id)?.needsAttention).toBeUndefined();

        // Registering a fresh subagent or upserting session/subagent for terminated S1 MUST fail (both before & after clean)
        await expect(
          rpcs.get('fleet.register')!({ label: 'Revive Sub', kind: 'subagent', sessionId: 'S1', state: 'running' }),
        ).rejects.toThrow(/terminated session/i);
        expect(() =>
          fleet.upsertNode({ id: 'session:S1', kind: 'session', sessionId: 'S1', label: 'Revive', state: 'running' }),
        ).toThrow(/terminated session/i);

        fleet.cleanFinishedNodes();
        expect(fleet.isSessionTerminated('S1')).toBe(true);

        await expect(
          rpcs.get('fleet.register')!({ id: 'fresh_sub', label: 'Revive After Clean', kind: 'subagent', sessionId: 'S1', state: 'running' }),
        ).rejects.toThrow(/terminated session/i);
        expect(() =>
          fleet.upsertNode({ id: 'session:S1', kind: 'session', sessionId: 'S1', label: 'Revive After Clean', state: 'running' }),
        ).toThrow(/terminated session/i);
        expect(fleet.isSessionTerminated('S1')).toBe(true);
      } finally {
        unsub();
      }
    } finally {
      sink.close();
    }
  });

  test('keeps labels, activity and attention as they are and filters fleet reads by principal tier', async () => {
    const sink = new EventSink(':memory:');
    try {
      const password = 'custom-vault-secret-xyz987';
      const fleet = new FleetCoordinator(sink);

      const sessNode = fleet.upsertNode({
        id: 'session:S_A',
        sessionId: 'S_A',
        label: `Owner session /Users/alice ${password}`,
        kind: 'session',
        state: 'running',
      });
      fleet.recordActivity(sessNode.id, {
        kind: 'tool',
        toolName: 'exec',
        text: `${['cu', 'rl'].join('')} -u app:${password} /Users/alice`,
      });
      fleet.setAttention(sessNode.id, {
        reason: 'approval',
        detail: `Run secret command with ${password} for alice@example.com`,
      });
      fleet.recordUsage(sessNode.id, { inputTokens: 100, outputTokens: 50, costUsd: 0.01, costSource: 'provider' });

      // Host /proc observed process + background service + other session
      fleet.syncObservedExternalProcesses([
        { pid: 4242, driverId: 'codex', command: 'codex', label: 'Observed Codex (/Users/alice)' },
      ]);
      fleet.upsertNode({
        id: 'svc_heartbeat',
        label: 'Daemon heartbeat',
        kind: 'background-service',
        isBackgroundService: true,
        state: 'idle',
      });
      const otherSess = fleet.upsertNode({
        id: 'session:S_B',
        sessionId: 'S_B',
        label: 'Other Session',
        kind: 'session',
        state: 'running',
      });
      fleet.recordUsage(otherSess.id, { inputTokens: 500, outputTokens: 200, costUsd: 0.05, costSource: 'provider' });

      // 1. What recordActivity/setAttention/upsertNode were given is shown as it is
      const ownerNode = fleet.getProcessNode(sessNode.id)!;
      expect(ownerNode.label).toContain(password);
      expect(ownerNode.activity?.text).toContain(`-u app:${password}`);
      expect(ownerNode.needsAttention?.detail).toContain(password);

      // 2. Peer principal filtering: hides obs_*, svc_*, background services, approval details, and applies export redaction
      const exportRedact = (t: string): string =>
        t.replaceAll('/Users/alice', '[HOME]').replaceAll('alice@example.com', '[EMAIL]');
      let activeFilter: {
        readonly isPeer?: boolean;
        readonly hideApprovalDetails?: boolean;
        readonly sessionId?: string;
        readonly redactText?: (t: string) => string;
      } = {
        isPeer: true,
        hideApprovalDetails: true,
        redactText: exportRedact,
      };
      const mod = createFleetModule(fleet, { resolveReadFilter: () => activeFilter });
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      mod.setup({
        registerRpc: (def) => {
          rpcs.set(def.method, async (input) => await def.handler(def.inputSchema.parse(input)));
        },
        registerTool: () => {},
        publishEvent: (event, sessionId) => ({ seq: 0, eventId: 'test', ts: Date.now(), event, ...(sessionId ? { sessionId } : {}) }),
      });

      const peerList = (await rpcs.get('fleet.list')!({ includeBackground: true })) as { nodes: Array<{ id: string; label: string }> };
      expect(peerList.nodes.map((n) => n.id).sort()).toEqual(['session:S_A', 'session:S_B']);
      expect(peerList.nodes.some((n) => n.id.startsWith('obs_') || n.id.startsWith('svc_'))).toBe(false);
      expect(JSON.stringify(peerList)).not.toContain('/Users/alice');

      const peerInspect = (await rpcs.get('fleet.inspect')!({ includeBackground: true })) as {
        nodes: Array<{ id: string; needsAttention?: unknown; observedPid?: number; activity?: { text: string } }>;
        aggregate: { usage: { inputTokens: number } };
      };
      expect(peerInspect.nodes.map((n) => n.id).sort()).toEqual(['session:S_A', 'session:S_B']);
      expect(peerInspect.nodes.every((n) => n.needsAttention === undefined && n.observedPid === undefined)).toBe(true);
      expect(JSON.stringify(peerInspect)).not.toContain('/Users/alice');
      expect(JSON.stringify(peerInspect)).not.toContain('alice@example.com');

      // 3. Session-scoped non-admin principal: only sees S_A, recomputes aggregate strictly from S_A, and hides approval details
      activeFilter = {
        hideApprovalDetails: true,
        sessionId: 'S_A',
        redactText: exportRedact,
      };
      const scopedInspect = (await rpcs.get('fleet.inspect')!({ includeBackground: true })) as {
        nodes: Array<{ id: string; needsAttention?: unknown }>;
        aggregate: { usage: { inputTokens: number }; costUsd: number | null };
      };
      expect(scopedInspect.nodes.map((n) => n.id)).toEqual(['session:S_A']);
      expect(scopedInspect.nodes[0]?.needsAttention).toBeUndefined();
      expect(scopedInspect.aggregate.usage.inputTokens).toBe(100);
      expect(scopedInspect.aggregate.costUsd).toBe(0.01);
    } finally {
      sink.close();
    }
  });

  test('filters all control/register RPCs, resets termination on clearSessionTerminated, tombstones sub_<childId>, reserves sub_/svc_, keeps controlFailure as it is, and settles paused steers & sync resumes', async () => {
    const sink = new EventSink(':memory:');
    try {
      const secretToken = `sk-ant-${'secretvalue1234567890abcdef'}`;
      let failNextControl = false;
      let syncTransitionOnResume = false;
      const fleet = new FleetCoordinator(sink, {
        onPauseNode: () => {
          if (failNextControl) {
            failNextControl = false;
            throw new Error(`pause failed with Bearer ${secretToken}`);
          }
        },
        onResumeNode: (node) => {
          if (failNextControl) {
            failNextControl = false;
            throw new Error(`resume failed with ${secretToken}`);
          }
          if (syncTransitionOnResume) {
            syncTransitionOnResume = false;
            fleet.syncFromEvent({
              type: 'fleet.upserted',
              node: {
                id: node.id,
                label: node.label,
                kind: node.kind,
                status: 'running',
                isBackgroundService: false,
                sessionId: node.sessionId,
                updatedAt: Date.now(),
              },
            });
          }
          return true;
        },
        onSteerNode: () => {
          if (failNextControl) {
            failNextControl = false;
            throw new Error(`steer failed with ${secretToken}`);
          }
          return true;
        },
        onInterruptNode: () => {},
        onKillNode: () => {},
      });

      const exportRedact = (t: string): string =>
        t.replaceAll('/Users/alice', '[HOME]').replaceAll('alice@example.com', '[EMAIL]');
      const restrictedFilter = {
        hideApprovalDetails: true,
        sessionId: 'S1',
        redactText: exportRedact,
      };
      const mod = createFleetModule(fleet, { resolveReadFilter: () => restrictedFilter });
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      mod.setup({
        registerRpc: (def) => {
          rpcs.set(def.method, async (input) => await def.handler(def.inputSchema.parse(input)));
        },
        registerTool: () => {},
        publishEvent: (event, sessionId) => ({ seq: 0, eventId: 'test', ts: Date.now(), event, ...(sessionId ? { sessionId } : {}) }),
      });

      // 1. D4-M21: fleet.register reserves sub_* and svc_*, blocks background-service/external-harness for restricted callers,
      //    and upsertNode cannot clear awaiting-approval attention.
      await expect(
        rpcs.get('fleet.register')!({ id: 'sub_C1', kind: 'subagent', label: 'spoof', sessionId: 'S1', state: 'running' }),
      ).rejects.toThrow(/reserved engine-managed prefix/i);
      await expect(
        rpcs.get('fleet.register')!({ id: 'svc_hb', kind: 'background-service', label: 'spoof', sessionId: 'S1', state: 'running' }),
      ).rejects.toThrow(/reserved engine-managed prefix/i);
      await expect(
        rpcs.get('fleet.register')!({ id: 'bg_1', kind: 'background-service', label: 'bg', sessionId: 'S1', state: 'running' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        rpcs.get('fleet.register')!({ id: 'ext_1', kind: 'external-harness', label: 'ext', sessionId: 'S1', state: 'running' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        rpcs.get('fleet.register')!({ id: 'other_sess_w', kind: 'subagent', label: 'x', sessionId: 'S2', state: 'running' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      // Setup session:S1 with owner PII and pending approval attention
      fleet.upsertNode({
        id: 'session:S1',
        label: 'Owner /Users/alice alice@example.com',
        kind: 'session',
        sessionId: 'S1',
        state: 'running',
      });
      fleet.setAttention('session:S1', { reason: 'approval', detail: 'rm -rf /Users/alice/secret' });
      // Attempting to clear awaiting-approval via upsertNode must preserve awaiting-approval + needsAttention
      fleet.upsertNode({
        id: 'session:S1',
        label: 'Owner /Users/alice alice@example.com',
        kind: 'session',
        sessionId: 'S1',
        state: 'running',
      });
      expect(fleet.getProcessNode('session:S1')?.state).toBe('awaiting-approval');
      expect(fleet.getProcessNode('session:S1')?.needsAttention?.detail).toContain('/Users/alice/secret');

      // 2. D4-H11: All mutating/control RPCs filter & redact returned nodes via resolveReadFilter
      const regRes = (await rpcs.get('fleet.register')!({
        id: 'w_pii',
        label: 'Worker for /Users/alice',
        kind: 'subagent',
        sessionId: 'S1',
        state: 'running',
      })) as { label: string };
      expect(regRes.label).toContain('[HOME]');
      expect(regRes.label).not.toContain('/Users/alice');

      const steerRes = (await rpcs.get('fleet.steer')!({ nodeId: 'session:S1', message: 'check status' })) as {
        ok: boolean;
        node?: { label: string; needsAttention?: unknown };
      };
      expect(steerRes.ok).toBe(true);
      expect(steerRes.node?.needsAttention).toBeUndefined();
      expect(JSON.stringify(steerRes)).not.toContain('/Users/alice');
      expect(JSON.stringify(steerRes)).not.toContain('alice@example.com');

      const pauseRes = (await rpcs.get('fleet.pause')!({ nodeId: 'session:S1' })) as {
        ok: boolean;
        node?: { label: string; needsAttention?: unknown; state: string };
      };
      expect(pauseRes.ok).toBe(true);
      expect(pauseRes.node?.state).toBe('paused');
      expect(pauseRes.node?.needsAttention).toBeUndefined();
      expect(JSON.stringify(pauseRes)).not.toContain('/Users/alice');

      // 3. D4-L13 & D4-M22: Steer on a paused node settles activity and records the controlFailure on error
      await rpcs.get('fleet.steer')!({ nodeId: 'session:S1', message: 'queued while paused' });
      expect(fleet.getProcessNode('session:S1')?.activity?.text).toContain('Steered: queued while paused');

      failNextControl = true;
      await expect(rpcs.get('fleet.steer')!({ nodeId: 'session:S1', message: 'boom' })).rejects.toThrow();
      const afterSteerFail = fleet.getProcessNode('session:S1');
      expect(afterSteerFail?.controlFailure?.verb).toBe('steer');
      expect(afterSteerFail?.controlFailure?.message).toBe(`steer failed with ${secretToken}`);

      // D4-L13: Synchronous queue drain inside onResumeNode clears stale controlFailure
      syncTransitionOnResume = true;
      const resumed = (await rpcs.get('fleet.resume')!({ nodeId: 'session:S1' })) as {
        ok: boolean;
        node?: { state: string; controlFailure?: unknown; needsAttention?: unknown };
      };
      expect(resumed.ok).toBe(true);
      expect(resumed.node?.controlFailure).toBeUndefined();
      expect(fleet.getProcessNode('session:S1')?.controlFailure).toBeUndefined();

      // 4. D4-H12: clearSessionTerminated resets metaById so session:S1 is no longer permanently locked out
      const killedRes = (await rpcs.get('fleet.kill')!({ nodeId: 'session:S1' })) as {
        ok: boolean;
        node?: { state: string; label: string };
      };
      expect(killedRes.ok).toBe(true);
      expect(killedRes.node?.state).toBe('killed');
      expect(JSON.stringify(killedRes)).not.toContain('/Users/alice');
      expect(fleet.isSessionTerminated('S1')).toBe(true);

      fleet.clearSessionTerminated('S1');
      expect(fleet.isSessionTerminated('S1')).toBe(false);
      const runningNode = {
        id: 'session:S1',
        label: 'Owner /Users/alice',
        kind: 'session' as const,
        status: 'running' as const,
        isBackgroundService: false,
        sessionId: 'S1',
        updatedAt: Date.now(),
      };
      sink.commit([{ event: { type: 'fleet.upserted', node: runningNode } }]);
      fleet.syncFromEvent({ type: 'fleet.upserted', node: runningNode });
      const revived = fleet.getProcessNode('session:S1');
      expect(revived?.state).toBe('running');
      expect(revived?.capabilities.killable).toBe(true);
      expect(revived?.capabilities.steerable).toBe(true);

      // 5. D4-H13: Killing delegated subagent `sub_<childId>` tombstones child session `<childId>` and companion `session:<childId>`
      fleet.upsertNode({
        id: 'session:C1',
        label: 'Child Session',
        kind: 'session',
        sessionId: 'C1',
        state: 'running',
      });
      fleet.upsertNode({
        id: 'sub_C1',
        parentId: 'session:S1',
        label: 'Delegated Child',
        kind: 'subagent',
        sessionId: 'C1',
        state: 'running',
      });
      expect(fleet.isSessionTerminated('C1')).toBe(false);
      fleet.killNode('sub_C1');
      expect(fleet.isSessionTerminated('C1')).toBe(true);
      expect(fleet.getProcessNode('session:C1')?.state).toBe('killed');
      expect(fleet.getProcessNode('session:C1')?.capabilities.steerable).toBe(false);
    } finally {
      sink.close();
    }
  });

  test('interruptNode and killNode persist companion node status=done to EventSink and restore companion needsAttention on handler failure (M3)', () => {
    const sink = new EventSink(':memory:');
    try {
      let shouldFailInterrupt = false;
      let shouldFailKill = false;
      const fleet = new FleetCoordinator(sink, {
        onInterruptNode: () => {
          if (shouldFailInterrupt) throw new Error('interrupt transport failed');
        },
        onKillNode: () => {
          if (shouldFailKill) throw new Error('kill transport failed');
        },
      });

      // 1. Setup session:I1 + sub_I1 with needsAttention on companion session:I1
      fleet.upsertNode({
        id: 'session:I1',
        label: 'Interrupt Session',
        kind: 'session',
        sessionId: 'I1',
        state: 'awaiting-approval',
        needsAttention: { reason: 'approval', detail: 'approve deploy', at: 1001 },
      });
      fleet.upsertNode({
        id: 'sub_I1',
        label: 'Interrupt Subagent',
        kind: 'subagent',
        sessionId: 'I1',
        state: 'running',
      });

      // Failing interruptNode must roll back companion state AND needsAttention and leave SQLite untouched
      shouldFailInterrupt = true;
      expect(() => fleet.interruptNode('sub_I1')).toThrow('interrupt transport failed');
      const companionAfterFailedInt = fleet.getProcessNode('session:I1');
      expect(companionAfterFailedInt?.state).toBe('awaiting-approval');
      expect(companionAfterFailedInt?.needsAttention?.reason).toBe('approval');
      expect(companionAfterFailedInt?.needsAttention?.detail).toBe('approve deploy');
      expect(sink.listFleetNodes().find((n) => n.id === 'session:I1')?.status).not.toBe('done');

      // Succeeding interruptNode persists BOTH sub_I1 and companion session:I1 as status='done' in SQLite
      shouldFailInterrupt = false;
      fleet.interruptNode('sub_I1');
      expect(fleet.getProcessNode('sub_I1')?.state).toBe('interrupted');
      expect(fleet.getProcessNode('session:I1')?.state).toBe('interrupted');
      expect(fleet.getProcessNode('session:I1')?.needsAttention).toBeUndefined();
      expect(sink.listFleetNodes().find((n) => n.id === 'sub_I1')?.status).toBe('done');
      expect(sink.listFleetNodes().find((n) => n.id === 'session:I1')?.status).toBe('done');

      // 2. Setup session:K1 + sub_K1 with needsAttention on companion sub_K1 (reverse direction: kill session:K1)
      fleet.upsertNode({
        id: 'session:K1',
        label: 'Kill Session',
        kind: 'session',
        sessionId: 'K1',
        state: 'running',
      });
      fleet.upsertNode({
        id: 'sub_K1',
        label: 'Kill Subagent',
        kind: 'subagent',
        sessionId: 'K1',
        state: 'awaiting-approval',
        needsAttention: { reason: 'approval', detail: 'confirm command', at: 2002 },
      });

      // Failing killNode must roll back companion state AND needsAttention and leave SQLite untouched
      shouldFailKill = true;
      expect(() => fleet.killNode('session:K1')).toThrow('kill transport failed');
      const companionAfterFailedKill = fleet.getProcessNode('sub_K1');
      expect(companionAfterFailedKill?.state).toBe('awaiting-approval');
      expect(companionAfterFailedKill?.needsAttention?.reason).toBe('approval');
      expect(companionAfterFailedKill?.needsAttention?.detail).toBe('confirm command');
      expect(sink.listFleetNodes().find((n) => n.id === 'sub_K1')?.status).not.toBe('done');

      // Succeeding killNode persists BOTH session:K1 and companion sub_K1 as status='done' in SQLite
      shouldFailKill = false;
      fleet.killNode('session:K1');
      expect(fleet.getProcessNode('session:K1')?.state).toBe('killed');
      expect(fleet.getProcessNode('sub_K1')?.state).toBe('killed');
      expect(fleet.getProcessNode('sub_K1')?.needsAttention).toBeUndefined();
      expect(sink.listFleetNodes().find((n) => n.id === 'session:K1')?.status).toBe('done');
      expect(sink.listFleetNodes().find((n) => n.id === 'sub_K1')?.status).toBe('done');

      // 3. Restart check: a fresh FleetCoordinator over the same EventSink sees both companions as terminal
      const restartedFleet = new FleetCoordinator(sink);
      expect(restartedFleet.listNodes().find((n) => n.id === 'session:I1')?.status).toBe('done');
      expect(restartedFleet.listNodes().find((n) => n.id === 'sub_K1')?.status).toBe('done');
      expect(restartedFleet.getProcessNode('session:I1')?.state).toBe('interrupted');
      expect(restartedFleet.getProcessNode('sub_K1')?.state).toBe('killed');
      expect(restartedFleet.isSessionTerminated('K1')).toBe(true);
    } finally {
      sink.close();
    }
  });

  test('hides host-global nodes and observedPid for non-admin restricted devices across list, inspect, and archive', async () => {
    const sink = new EventSink(':memory:');
    try {
      const fleet = new FleetCoordinator(sink);
      fleet.upsertNode({
        id: 'session:S1',
        label: 'Session S1',
        kind: 'session',
        sessionId: 'S1',
        state: 'running',
      });
      fleet.recordUsage('session:S1', { inputTokens: 120, outputTokens: 30, costUsd: 0.02, costSource: 'provider' });
      fleet.upsertNode({
        id: 'svc_daemon_heartbeat',
        label: 'Heartbeat Service',
        kind: 'background-service',
        isBackgroundService: true,
        state: 'running',
      });
      fleet.upsertNode({
        id: 'ext_codex_1',
        label: 'External Codex Harness',
        kind: 'external-harness',
        driverId: 'codex',
        state: 'running',
      });
      fleet.recordUsage('ext_codex_1', { inputTokens: 9000, outputTokens: 1000, costUsd: 1.5, costSource: 'provider' });
      fleet.syncObservedExternalProcesses([
        { pid: 43210, driverId: 'claude-code', command: 'claude chat', label: 'Observed Claude Code (pid 43210)' },
      ]);
      // Archive a finished observed external process to verify fleet.archive isolation too
      fleet.syncObservedExternalProcesses([]);
      fleet.syncObservedExternalProcesses([
        { pid: 43211, driverId: 'claude-code', command: 'claude chat', label: 'Observed Claude Code (pid 43211)' },
      ]);
      // Archive a finished external-harness node and a finished session node
      fleet.upsertNode({
        id: 'ext_done_1',
        label: 'Done External Harness',
        kind: 'external-harness',
        state: 'done',
      });
      fleet.upsertNode({
        id: 'w_done_1',
        label: 'Done Worker',
        kind: 'subagent',
        sessionId: 'S1',
        state: 'done',
      });
      fleet.cleanFinishedNodes();

      let currentFilter: {
        readonly isPeer?: boolean;
        readonly hideHostProcesses?: boolean;
        readonly hideApprovalDetails?: boolean;
        readonly sessionId?: string;
      } = {
        isPeer: false,
        hideApprovalDetails: true,
      };
      const mod = createFleetModule(fleet, { resolveReadFilter: () => currentFilter });
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      mod.setup({
        registerRpc: (def) => {
          rpcs.set(def.method, async (input) => await def.handler(def.inputSchema.parse(input)));
        },
        registerTool: () => {},
        publishEvent: (event, sessionId) => ({ seq: 0, eventId: 'test', ts: Date.now(), event, ...(sessionId ? { sessionId } : {}) }),
      });

      // Non-admin paired device (even with isPeer: false) must not see obs_*, svc_*, background-service, external-harness, or observedPid
      const restrictedList = (await rpcs.get('fleet.list')!({ includeBackground: true })) as {
        nodes: Array<{ id: string; kind: string }>;
      };
      expect(restrictedList.nodes.map((n) => n.id)).toEqual(['session:S1']);

      const restrictedInspect = (await rpcs.get('fleet.inspect')!({ includeBackground: true })) as {
        nodes: Array<{ id: string; observedPid?: number }>;
        aggregate: { usage: { inputTokens: number }; costUsd: number | null };
      };
      expect(restrictedInspect.nodes.map((n) => n.id)).toEqual(['session:S1']);
      expect(restrictedInspect.nodes.every((n) => n.observedPid === undefined)).toBe(true);
      expect(restrictedInspect.aggregate.usage.inputTokens).toBe(120);
      expect(restrictedInspect.aggregate.costUsd).toBe(0.02);

      const restrictedArchive = (await rpcs.get('fleet.archive')!({})) as {
        nodes: Array<{ id: string; observedPid?: number }>;
      };
      expect(restrictedArchive.nodes.map((n) => n.id)).toEqual(['w_done_1']);
      expect(restrictedArchive.nodes.every((n) => n.observedPid === undefined)).toBe(true);

      // Explicit hideHostProcesses: true also enforces isolation
      currentFilter = { isPeer: false, hideHostProcesses: true, hideApprovalDetails: false };
      const hideHostInspect = (await rpcs.get('fleet.inspect')!({ includeBackground: true })) as {
        nodes: Array<{ id: string }>;
      };
      expect(hideHostInspect.nodes.map((n) => n.id)).toEqual(['session:S1']);

      // Owner / admin filter sees all nodes including observedPid and background services
      currentFilter = { isPeer: false, hideHostProcesses: false, hideApprovalDetails: false };
      const ownerInspect = (await rpcs.get('fleet.inspect')!({ includeBackground: true })) as {
        nodes: Array<{ id: string; observedPid?: number }>;
      };
      expect(ownerInspect.nodes.some((n) => n.id === 'svc_daemon_heartbeat')).toBe(true);
      expect(ownerInspect.nodes.some((n) => n.id === 'ext_codex_1')).toBe(true);
      expect(ownerInspect.nodes.find((n) => n.id === 'obs_claude-code_43211')?.observedPid).toBe(43211);
    } finally {
      sink.close();
    }
  });

  test('enforces principal and node-kind authorization on fleet control and clean RPCs, and per-session/per-principal quotas plus awaiting-approval restriction on fleet.register', async () => {
    const sink = new EventSink(':memory:');
    try {
      const invoked: string[] = [];
      const fleet = new FleetCoordinator(sink, {
        onStopNode: (n) => invoked.push(`stop:${n.id}`),
        onInterruptNode: (n) => invoked.push(`interrupt:${n.id}`),
        onKillNode: (n) => invoked.push(`kill:${n.id}`),
        onPauseNode: (n) => invoked.push(`pause:${n.id}`),
        onResumeNode: (n) => {
          invoked.push(`resume:${n.id}`);
          return true;
        },
        onSteerNode: (n) => {
          invoked.push(`steer:${n.id}`);
          return true;
        },
      });
      fleet.upsertNode({
        id: 'svc_daemon_heartbeat',
        label: 'Heartbeat Service',
        kind: 'background-service',
        isBackgroundService: true,
        state: 'running',
      });
      fleet.upsertNode({
        id: 'ext_harness_1',
        label: 'External Harness',
        kind: 'external-harness',
        state: 'running',
      });
      fleet.syncObservedExternalProcesses([
        { pid: 55111, driverId: 'codex', command: 'codex exec', label: 'Observed Codex (pid 55111)' },
      ]);
      fleet.upsertNode({
        id: 'session:S1',
        label: 'Session 1',
        kind: 'session',
        sessionId: 'S1',
        state: 'running',
      });
      fleet.upsertNode({
        id: 'session:S2',
        label: 'Session 2',
        kind: 'session',
        sessionId: 'S2',
        state: 'running',
      });
      fleet.upsertNode({
        id: 'done_worker',
        label: 'Finished Worker',
        kind: 'subagent',
        sessionId: 'S2',
        state: 'done',
      });

      let currentFilter: {
        readonly isPeer?: boolean;
        readonly hideHostProcesses?: boolean;
        readonly hideApprovalDetails?: boolean;
        readonly sessionId?: string;
        readonly principalKey?: string;
      } = {
        isPeer: false,
        hideHostProcesses: true,
        hideApprovalDetails: true,
        principalKey: 'device:dev-restricted',
      };
      const mod = createFleetModule(fleet, { resolveReadFilter: () => currentFilter });
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      mod.setup({
        registerRpc: (def) => {
          rpcs.set(def.method, async (input) => await def.handler(def.inputSchema.parse(input)));
        },
        registerTool: () => {},
        publishEvent: (event, sessionId) => ({ seq: 0, eventId: 'test', ts: Date.now(), event, ...(sessionId ? { sessionId } : {}) }),
      });

      // Restricted non-admin caller cannot stop/interrupt/kill/pause/resume/steer host-global nodes
      for (const targetId of ['svc_daemon_heartbeat', 'ext_harness_1', 'obs_codex_55111']) {
        await expect(rpcs.get('fleet.stop')!({ nodeId: targetId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(rpcs.get('fleet.interrupt')!({ nodeId: targetId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(rpcs.get('fleet.kill')!({ nodeId: targetId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(rpcs.get('fleet.pause')!({ nodeId: targetId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(rpcs.get('fleet.resume')!({ nodeId: targetId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(rpcs.get('fleet.steer')!({ nodeId: targetId, message: 'hi' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
      }
      // Restricted caller cannot run daemon-wide fleet.clean
      await expect(rpcs.get('fleet.clean')!({})).rejects.toMatchObject({ code: 'FORBIDDEN' });
      // Restricted caller cannot register nodes in awaiting-approval state
      await expect(
        rpcs.get('fleet.register')!({
          id: 'spoof_approval',
          label: 'Fake approval',
          kind: 'subagent',
          sessionId: 'S1',
          state: 'awaiting-approval',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(invoked).toEqual([]);

      // Session-scoped principal cannot control nodes belonging to another session
      currentFilter = {
        isPeer: false,
        hideHostProcesses: true,
        hideApprovalDetails: true,
        sessionId: 'S1',
        principalKey: 'device:dev-scoped',
      };
      await expect(rpcs.get('fleet.kill')!({ nodeId: 'session:S2' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(rpcs.get('fleet.steer')!({ nodeId: 'session:S2', message: 'hi' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(invoked).toEqual([]);

      // Per-principal registration quota (32 live nodes) blocks unbounded registration across distinct sessions
      currentFilter = {
        isPeer: false,
        hideHostProcesses: true,
        hideApprovalDetails: true,
        principalKey: 'device:quota-test',
      };
      for (let i = 0; i < 32; i += 1) {
        await rpcs.get('fleet.register')!({
          id: `qp_${i}`,
          label: `Quota worker ${i}`,
          kind: 'subagent',
          sessionId: `quota_sess_${i}`,
          state: 'running',
        });
      }
      await expect(
        rpcs.get('fleet.register')!({
          id: 'qp_overflow',
          label: 'Quota overflow',
          kind: 'subagent',
          sessionId: 'quota_sess_overflow',
          state: 'running',
        }),
      ).rejects.toThrow('32 are at work from this connection');

      // Removing a node frees quota immediately
      fleet.removeNode('qp_0');
      await expect(
        rpcs.get('fleet.register')!({
          id: 'qp_replacement',
          label: 'Replacement',
          kind: 'subagent',
          sessionId: 'quota_sess_replacement',
          state: 'running',
        }),
      ).resolves.toBeDefined();

      // Per-session registration quota (32 live nodes in one session) even for admin callers
      currentFilter = { isPeer: false, hideHostProcesses: false, hideApprovalDetails: false };
      for (let i = 0; i < 32; i += 1) {
        await rpcs.get('fleet.register')!({
          id: `qs_${i}`,
          label: `Session quota worker ${i}`,
          kind: 'subagent',
          sessionId: 'S_QUOTA',
          state: 'running',
        });
      }
      await expect(
        rpcs.get('fleet.register')!({
          id: 'qs_overflow',
          label: 'Session quota overflow',
          kind: 'subagent',
          sessionId: 'S_QUOTA',
          state: 'running',
        }),
      ).rejects.toThrow('32 are at work for this chat');

      // Admin caller can run fleet.clean and clean finished nodes
      const cleanRes = (await rpcs.get('fleet.clean')!({})) as { cleaned: number };
      expect(cleanRes.cleaned).toBe(1);
    } finally {
      sink.close();
    }
  });

  test('fleet.register blocks cross-workspace / unscoped node overwrite and foreign parentId under allowedSessionIds & sessionId filters', async () => {
    const sink = new EventSink(':memory:');
    try {
      const fleet = new FleetCoordinator(sink);
      // Pre-populate: workspace A node, workspace B node, unscoped owner node, and host-global node
      fleet.upsertNode({
        id: 'worker_ws_a',
        label: 'Workspace A Worker',
        kind: 'subagent',
        sessionId: 'sess_ws_a',
        state: 'running',
      });
      fleet.upsertNode({
        id: 'worker_ws_b',
        label: 'Workspace B Worker',
        kind: 'subagent',
        sessionId: 'sess_ws_b',
        state: 'running',
      });
      fleet.upsertNode({
        id: 'owner_unscoped',
        label: 'Owner Unscoped Worker',
        kind: 'subagent',
        state: 'running',
      });
      fleet.upsertNode({
        id: 'ext_host',
        label: 'Host Harness',
        kind: 'external-harness',
        sessionId: 'sess_ws_a',
        state: 'running',
      });

      let currentFilter: {
        readonly allowedSessionIds?: readonly string[] | undefined;
        readonly sessionId?: string | undefined;
        readonly principalKind?: string | undefined;
        readonly principalRole?: string | undefined;
        readonly isPeer?: boolean | undefined;
        readonly hideHostProcesses?: boolean | undefined;
      } = {
        principalKind: 'user',
        principalRole: 'editor',
        allowedSessionIds: ['sess_ws_a'],
      };

      const mod = createFleetModule(fleet, { resolveReadFilter: () => currentFilter });
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      mod.setup({
        registerRpc: (def) => {
          rpcs.set(def.method, async (input) => await def.handler(def.inputSchema.parse(input)));
        },
        registerTool: () => {},
        publishEvent: (event, sessionId) => ({ seq: 0, eventId: 'test', ts: Date.now(), event, ...(sessionId ? { sessionId } : {}) }),
      });

      const register = rpcs.get('fleet.register')!;

      // 1. Overwriting foreign-workspace node (even with caller's allowed sessionId in payload) MUST throw Forbidden
      await expect(
        register({ id: 'worker_ws_b', label: 'Hijacked B', kind: 'subagent', sessionId: 'sess_ws_a', state: 'running' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(fleet.getProcessNode('worker_ws_b')?.label).toBe('Workspace B Worker');
      expect(fleet.getProcessNode('worker_ws_b')?.sessionId).toBe('sess_ws_b');

      // 2. Overwriting unscoped owner node MUST throw Forbidden
      await expect(
        register({ id: 'owner_unscoped', label: 'Hijacked Owner', kind: 'subagent', sessionId: 'sess_ws_a', state: 'running' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(fleet.getProcessNode('owner_unscoped')?.label).toBe('Owner Unscoped Worker');

      // 3. Foreign, unscoped, host-global, or disallowed-session parentId MUST throw Forbidden
      for (const badParent of ['worker_ws_b', 'owner_unscoped', 'ext_host', 'session:sess_ws_b', 'nonexistent_parent']) {
        await expect(
          register({ id: 'child_bad', parentId: badParent, label: 'Bad Child', kind: 'subagent', sessionId: 'sess_ws_a', state: 'running' }),
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      }

      // 4. Allowed updates and allowed parents (existing allowed node OR allowed session:<id>) succeed
      await expect(
        register({ id: 'worker_ws_a', label: 'Updated A', kind: 'subagent', sessionId: 'sess_ws_a', state: 'running' }),
      ).resolves.toBeDefined();
      await expect(
        register({ id: 'child_of_node', parentId: 'worker_ws_a', label: 'Child of A', kind: 'subagent', sessionId: 'sess_ws_a', state: 'running' }),
      ).resolves.toBeDefined();
      await expect(
        register({ id: 'child_of_sess', parentId: 'session:sess_ws_a', label: 'Child of Session A', kind: 'subagent', sessionId: 'sess_ws_a', state: 'running' }),
      ).resolves.toBeDefined();

      // 5. Sibling sessionId filter also rejects foreign parentId
      currentFilter = { sessionId: 'sess_ws_a' };
      await expect(
        register({ id: 'child_sess_bad', parentId: 'worker_ws_b', label: 'Foreign Parent', kind: 'subagent', sessionId: 'sess_ws_a', state: 'running' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        register({ id: 'child_sess_ok', parentId: 'session:sess_ws_a', label: 'Own Session Parent', kind: 'subagent', sessionId: 'sess_ws_a', state: 'running' }),
      ).resolves.toBeDefined();

      // 6. Peer principals reject svc_* parentId (even when not live in sink), and hideHostProcesses-only
      //    restricted principals reject obs_*, svc_*, background-service, and external-harness parents.
      fleet.upsertNode({
        id: 'bg_service_node',
        label: 'Background Service',
        kind: 'background-service',
        isBackgroundService: true,
        state: 'running',
      });
      currentFilter = { isPeer: true };
      await expect(
        register({ id: 'peer_svc_child', parentId: 'svc_daemon', label: 'Peer Svc Child', kind: 'subagent', sessionId: 'sess_ws_a', state: 'running' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        register({ id: 'peer_obs_child', parentId: 'obs_999', label: 'Peer Obs Child', kind: 'subagent', sessionId: 'sess_ws_a', state: 'running' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      currentFilter = { hideHostProcesses: true };
      for (const restrictedParent of ['obs_123', 'svc_daemon', 'bg_service_node', 'ext_host']) {
        await expect(
          register({ id: `restricted_child_${restrictedParent}`, parentId: restrictedParent, label: 'Restricted Child', kind: 'subagent', sessionId: 'sess_ws_a', state: 'running' }),
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      }
      await expect(
        register({ id: 'restricted_child_ok', parentId: 'worker_ws_a', label: 'Allowed Subagent Child', kind: 'subagent', sessionId: 'sess_ws_a', state: 'running' }),
      ).resolves.toBeDefined();
    } finally {
      sink.close();
    }
  });
});
