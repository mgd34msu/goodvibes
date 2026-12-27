import { describe, expect, test } from 'bun:test';
import { EventSink } from '@goodvibes/kernel';
import {
  assertPrincipalCanControlNode,
  filterFleetNodesForPrincipal,
  filterFleetProcessNodesForPrincipal,
  FleetCoordinator,
  type FleetControlVerb,
  type FleetProcessNode,
} from './index.ts';

describe('FleetCoordinator remote proxy & guest/non-owner principal isolation', () => {
  test('transparently forwards interrupt, kill, pause, resume, and steer to onRemoteControl when hostNodeId is set', async () => {
    const sink = new EventSink(':memory:');
    try {
      const forwarded: Array<{
        readonly nodeId: string;
        readonly hostNodeId?: string | undefined;
        readonly remoteSessionId?: string | undefined;
        readonly fencingToken?: number | undefined;
        readonly verb: FleetControlVerb;
        readonly text?: string | undefined;
      }> = [];
      let localCalls = 0;

      const fleet = new FleetCoordinator(sink, {
        onInterruptNode: () => { localCalls += 1; },
        onKillNode: () => { localCalls += 1; },
        onPauseNode: () => { localCalls += 1; },
        onResumeNode: () => { localCalls += 1; return true; },
        onSteerNode: () => { localCalls += 1; return true; },
        onRemoteControl: async (node, verb, payload) => {
          forwarded.push({
            nodeId: node.id,
            hostNodeId: node.hostNodeId,
            remoteSessionId: node.remoteSessionId,
            fencingToken: node.fencingToken,
            verb,
            text: payload?.text,
          });
          return true;
        },
      });

      const remoteA = fleet.upsertNode({
        id: 'remote_a',
        label: 'Cluster Worker A',
        kind: 'session',
        driverId: 'native',
        sessionId: 'sess_a',
        hostNodeId: 'node-gpu-1',
        remoteSessionId: 'remote_sess_a',
        fencingToken: 12,
        status: 'running',
      });
      const projectedA = fleet.getProcessNode(remoteA.id);
      expect(projectedA?.hostNodeId).toBe('node-gpu-1');
      expect(projectedA?.remoteSessionId).toBe('remote_sess_a');
      expect(projectedA?.fencingToken).toBe(12);
      expect(projectedA?.capabilities).toEqual({
        interruptible: true,
        killable: true,
        pausable: true,
        resumable: false,
        steerable: true,
      });

      // Steer
      const steered = await fleet.steerNodeAsync(remoteA.id, 'Focus on failing tests');
      expect(steered?.activity?.text).toContain('Focus on failing tests');

      // Pause
      const paused = await fleet.pauseNodeAsync(remoteA.id);
      expect(paused?.state).toBe('paused');
      expect(paused?.capabilities.resumable).toBe(true);

      // Resume
      const resumed = await fleet.resumeNodeAsync(remoteA.id);
      expect(resumed?.state).toBe('running');

      // Interrupt
      const interrupted = await fleet.interruptNodeAsync(remoteA.id);
      expect(interrupted?.state).toBe('interrupted');
      expect(interrupted?.status).toBe('done');

      // Kill on a second remote node
      const remoteB = fleet.upsertNode({
        id: 'remote_b',
        label: 'Cluster Worker B',
        kind: 'subagent',
        driverId: 'codex',
        sessionId: 'sess_b',
        hostNodeId: 'node-gpu-2',
        remoteSessionId: 'remote_sess_b',
        fencingToken: 3,
        status: 'running',
      });
      const killed = await fleet.killNodeAsync(remoteB.id);
      expect(killed?.state).toBe('killed');
      expect(killed?.status).toBe('done');

      expect(localCalls).toBe(0);
      expect(forwarded).toEqual([
        { nodeId: 'remote_a', hostNodeId: 'node-gpu-1', remoteSessionId: 'remote_sess_a', fencingToken: 12, verb: 'steer', text: 'Focus on failing tests' },
        { nodeId: 'remote_a', hostNodeId: 'node-gpu-1', remoteSessionId: 'remote_sess_a', fencingToken: 12, verb: 'pause', text: undefined },
        { nodeId: 'remote_a', hostNodeId: 'node-gpu-1', remoteSessionId: 'remote_sess_a', fencingToken: 12, verb: 'resume', text: undefined },
        { nodeId: 'remote_a', hostNodeId: 'node-gpu-1', remoteSessionId: 'remote_sess_a', fencingToken: 12, verb: 'interrupt', text: undefined },
        { nodeId: 'remote_b', hostNodeId: 'node-gpu-2', remoteSessionId: 'remote_sess_b', fencingToken: 3, verb: 'kill', text: undefined },
      ]);
    } finally {
      sink.close();
    }
  });

  test('rolls back state and records controlFailure when onRemoteControl returns false or throws, and fails closed when unwired', async () => {
    const sink = new EventSink(':memory:');
    try {
      let mode: 'deny' | 'throw' = 'deny';
      const fleet = new FleetCoordinator(sink, {
        onRemoteControl: async () => {
          if (mode === 'throw') throw new Error('cluster peer timeout');
          return false;
        },
      });
      const node = fleet.upsertNode({
        id: 'remote_deny',
        label: 'Remote Denied',
        kind: 'session',
        sessionId: 'sess_deny',
        hostNodeId: 'node-2',
        fencingToken: 5,
        status: 'running',
      });

      // Stale fencing token update rejected
      expect(() =>
        fleet.upsertNode({
          id: 'remote_deny',
          label: 'Remote Denied',
          kind: 'session',
          fencingToken: 4,
        }),
      ).toThrow(/Stale fencingToken/);

      // Denied pause rolls back to running
      const deniedPause = await fleet.pauseNodeAsync(node.id);
      expect(deniedPause).toBeUndefined();
      expect(fleet.getProcessNode(node.id)?.state).toBe('running');
      expect(fleet.getProcessNode(node.id)?.controlFailure?.verb).toBe('pause');

      // Denied interrupt rolls back to running
      const deniedInterrupt = await fleet.interruptNodeAsync(node.id);
      expect(deniedInterrupt).toBeUndefined();
      expect(fleet.getProcessNode(node.id)?.state).toBe('running');
      expect(fleet.getProcessNode(node.id)?.controlFailure?.verb).toBe('interrupt');

      // Thrown kill rolls back and rethrows
      mode = 'throw';
      await expect(fleet.killNodeAsync(node.id)).rejects.toThrow('cluster peer timeout');
      expect(fleet.getProcessNode(node.id)?.state).toBe('running');
      expect(fleet.getProcessNode(node.id)?.controlFailure?.verb).toBe('kill');

      // Unwired coordinator fails closed on remote nodes
      const unwired = new FleetCoordinator(sink);
      const unwiredRemote = unwired.upsertNode({
        id: 'remote_unwired',
        label: 'Unwired Remote',
        kind: 'session',
        sessionId: 'sess_unwired',
        hostNodeId: 'node-3',
        fencingToken: 1,
        status: 'running',
      });
      const unwiredProc = unwired.getProcessNode(unwiredRemote.id);
      expect(unwiredProc?.capabilities).toEqual({
        interruptible: false,
        killable: false,
        pausable: false,
        resumable: false,
        steerable: false,
      });
      await expect(unwired.interruptNodeAsync(unwiredRemote.id)).rejects.toThrow(/onRemoteControl/);
    } finally {
      sink.close();
    }
  });

  test('filterFleetProcessNodesForPrincipal and filterFleetNodesForPrincipal fail closed for guest and non-owner user roles', () => {
    const sink = new EventSink(':memory:');
    try {
      const fleet = new FleetCoordinator(sink);
      fleet.upsertNode({
        id: 'svc_daemon',
        label: 'Host Daemon Service',
        kind: 'background-service',
        isBackgroundService: true,
        status: 'running',
      });
      fleet.upsertNode({
        id: 'harness_host',
        label: 'Owner External Harness',
        kind: 'external-harness',
        observedPid: 4242,
        status: 'running',
      });
      fleet.upsertNode({
        id: 'owner_private',
        label: 'Owner Private Session',
        kind: 'session',
        sessionId: 'sess_owner_private',
        state: 'awaiting-approval',
        needsAttention: { reason: 'approval', detail: 'rm -rf secret', at: 1000 },
        hostNodeId: 'node-primary',
        remoteSessionId: 'rs_1',
        fencingToken: 9,
        status: 'waiting',
      });
      fleet.upsertNode({
        id: 'shared_room',
        label: 'Shared Room Session',
        kind: 'session',
        sessionId: 'sess_shared_room',
        state: 'awaiting-approval',
        needsAttention: { reason: 'approval', detail: 'owner approval detail', at: 1000 },
        hostNodeId: 'node-worker-3',
        remoteSessionId: 'rs_shared',
        fencingToken: 4,
        status: 'waiting',
      });

      const allProcessNodes: FleetProcessNode[] = fleet.listProcessNodes(true);
      const allRawNodes = fleet.listNodes(true);

      // 1. Unscoped guest -> fail-closed empty list (never leaks host or owner nodes)
      for (const guestFilter of [
        { principalRole: 'guest' as const },
        { principalKind: 'guest' as const },
        { principalRole: 'view' as const },
        { principalRole: 'comment' as const },
        { principalRole: 'participate' as const },
        { principalKey: 'guest:anon_1' },
      ]) {
        expect(filterFleetProcessNodesForPrincipal(allProcessNodes, guestFilter)).toEqual([]);
        expect(filterFleetNodesForPrincipal(allRawNodes, guestFilter)).toEqual([]);
      }

      // 2. Unscoped non-owner user -> fail-closed empty list (never leaks host or owner nodes)
      for (const userFilter of [
        { principalRole: 'user' as const },
        { principalKind: 'user' as const },
        { principalKind: 'user' as const, principalRole: 'admin' as const },
        { principalRole: 'viewer' as const },
        { principalRole: 'participant' as const },
        { principalRole: 'editor' as const },
        { principalKey: 'user:alice' },
      ]) {
        expect(filterFleetProcessNodesForPrincipal(allProcessNodes, userFilter)).toEqual([]);
        expect(filterFleetNodesForPrincipal(allRawNodes, userFilter)).toEqual([]);
      }

      // 3. Explicitly session-scoped guest/user sees ONLY the allowed session, with approval details & cluster topology stripped
      const scopedGuest = filterFleetProcessNodesForPrincipal(allProcessNodes, {
        principalKind: 'guest',
        principalRole: 'participate',
        allowedSessionIds: ['sess_shared_room'],
      });
      expect(scopedGuest.map((n) => n.id)).toEqual(['shared_room']);
      expect(scopedGuest[0]?.needsAttention).toBeUndefined();
      expect(scopedGuest[0]?.hostNodeId).toBeUndefined();
      expect(scopedGuest[0]?.remoteSessionId).toBeUndefined();
      expect(scopedGuest[0]?.fencingToken).toBeUndefined();

      const scopedUserRaw = filterFleetNodesForPrincipal(allRawNodes, {
        principalKind: 'user',
        principalRole: 'editor',
        allowedSessionIds: new Set(['sess_shared_room']),
      });
      expect(scopedUserRaw.map((n) => n.id)).toEqual(['shared_room']);
      expect(scopedUserRaw[0]?.hostNodeId).toBeUndefined();

      // 4. Control-plane authorization blocks guests unconditionally and blocks non-owner users outside allowed sessions
      const sharedNode = fleet.getProcessNode('shared_room');
      const privateNode = fleet.getProcessNode('owner_private');
      expect(() =>
        assertPrincipalCanControlNode('shared_room', sharedNode, {
          principalKind: 'guest',
          allowedSessionIds: ['sess_shared_room'],
        }),
      ).toThrow('may only');
      expect(() =>
        assertPrincipalCanControlNode('owner_private', privateNode, {
          principalKind: 'user',
          principalRole: 'editor',
          allowedSessionIds: ['sess_shared_room'],
        }),
      ).toThrow('may only use its own projects');
      expect(() =>
        assertPrincipalCanControlNode('shared_room', sharedNode, {
          principalKind: 'user',
          principalRole: 'editor',
          allowedSessionIds: ['sess_shared_room'],
        }),
      ).not.toThrow();
    } finally {
      sink.close();
    }
  });
});
