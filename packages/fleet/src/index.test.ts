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
});
