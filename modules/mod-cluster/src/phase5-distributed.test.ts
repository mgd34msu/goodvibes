import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  ClusterCoordinator,
  ClusterGroupRuntime,
  ClusterJobLeaseManager,
  createEphemeralClusterSecretStore,
  deleteWorkerAuthToken,
  encodeMeshExecutionFrameChunks,
  FakeClusterClock,
  getWorkerAuthToken,
  intersectManagedPolicies,
  intersectPermissionCeiling,
  isReplicableConfigSecretKey,
  MAX_ENVELOPE_BYTES,
  MemoryReplicationBridge,
  mergeExposureMonotonic,
  mergeTaintLedgerMonotonic,
  MeshFrameChunkAssembler,
  sendMeshExecutionFrame,
  SessionReplicationManager,
  setWorkerAuthToken,
  type ClusterManagedPolicy,
  type ClusterTransport,
  type JobControlFrame,
  type JobDeltaFrame,
  type MemoryReplicationExportBatch,
  type ReplicableMemoryStorePort,
  type ReplicatedMemoryEntryPayload,
  type ReplicatedMemoryTombstonePayload,
} from './index.ts';

function createLoopbackBus(): {
  attach(nodeId: string): ClusterTransport;
  readonly sentFrames: Array<{ readonly from: string; readonly to: string | '*'; readonly bytes: number }>;
} {
  const handlers = new Map<string, Set<(fromPeerId: string, raw: string) => void>>();
  const sentFrames: Array<{ readonly from: string; readonly to: string | '*'; readonly bytes: number }> = [];

  return {
    sentFrames,
    attach(nodeId: string): ClusterTransport {
      const set = new Set<(fromPeerId: string, raw: string) => void>();
      handlers.set(nodeId, set);
      return {
        send(peerId: string | '*', rawEnvelope: string): void {
          sentFrames.push({
            from: nodeId,
            to: peerId,
            bytes: Buffer.byteLength(rawEnvelope, 'utf8'),
          });
          if (peerId === '*') {
            for (const [targetId, targetHandlers] of handlers.entries()) {
              if (targetId === nodeId) continue;
              for (const h of targetHandlers) h(nodeId, rawEnvelope);
            }
          } else {
            const targetHandlers = handlers.get(peerId);
            if (targetHandlers) {
              for (const h of targetHandlers) h(nodeId, rawEnvelope);
            }
          }
        },
        onMessage(handler: (fromPeerId: string, rawEnvelope: string) => void): () => void {
          set.add(handler);
          return () => {
            set.delete(handler);
          };
        },
        close(): void {
          handlers.delete(nodeId);
        },
      };
    },
  };
}

async function createPairedClusterGroup(
  clock: FakeClusterClock,
): Promise<{
  readonly nodeA: ClusterGroupRuntime;
  readonly nodeB: ClusterGroupRuntime;
  readonly bus: ReturnType<typeof createLoopbackBus>;
  readonly dispose: () => Promise<void>;
}> {
  const bus = createLoopbackBus();
  const dbA = new Database(':memory:');
  const dbB = new Database(':memory:');
  const nodeA = new ClusterGroupRuntime({
    db: dbA,
    nodeId: 'node-a',
    label: 'Node A',
    version: '4.0.0',
    clock,
    secretStore: createEphemeralClusterSecretStore(),
    transport: bus.attach('node-a'),
  });
  const nodeB = new ClusterGroupRuntime({
    db: dbB,
    nodeId: 'node-b',
    label: 'Node B',
    version: '4.0.0',
    clock,
    secretStore: createEphemeralClusterSecretStore(),
    transport: bus.attach('node-b'),
  });

  const created = await nodeA.createGroup({ name: 'phase5-mesh' });
  const { generateNodeKeyBundle } = await import('./group-crypto.ts');
  const bKeys = generateNodeKeyBundle();
  const admitted = await nodeA.admitMember({
    candidateNodeId: 'node-b',
    candidateLabel: 'Node B',
    candidateVersion: '4.0.0',
    candidatePublicKeys: {
      identityPublicPem: bKeys.identityPublicPem,
      agreementPublicPem: bKeys.agreementPublicPem,
    },
    joinKey: created.joinKey,
  });
  if (!admitted.ok) {
    throw new Error(`Failed to admit node-b: ${admitted.reason}`);
  }
  await nodeB.joinFromAdmissionBundle({ nodeKeys: bKeys, bundle: admitted.bundle });

  return {
    nodeA,
    nodeB,
    bus,
    dispose: async () => {
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    },
  };
}

describe('WL-P5-D1-01: ClusterJobLeaseManager, chunked mesh frames, worker auth tokens & power-aware scheduling', () => {
  test('job leasing enforces fencing epochs, TTL renewal, expired reclamation, streaming deltas, and remote control', async () => {
    const db = new Database(':memory:');
    try {
      let now = 1_700_000_000_000;
      const dispatchedControls: JobControlFrame[] = [];
      const receivedDeltas: JobDeltaFrame[] = [];
      const manager = new ClusterJobLeaseManager(db, {
        nowFn: () => now,
        defaultLeaseTtlMs: 10_000,
        getExtraSecrets: () => ['top-secret-worker-val'],
        controlDispatcher: (frame) => {
          dispatchedControls.push(frame);
        },
      });
      manager.onDelta((delta) => receivedDeltas.push(delta));

      // 1. Initial claim -> epoch 1
      const lease1 = manager.claimJob({
        jobId: 'job-1',
        sessionId: 'sess-1',
        ownerNodeId: 'node-a',
        workerNodeId: 'worker-1',
        leaseTtlMs: 10_000,
      });
      expect(lease1.fencingEpoch).toBe(1);
      expect(lease1.status).toBe('active');
      expect(lease1.expiresAt).toBe(now + 10_000);

      // Concurrent claim while lease is live & unexpired fails closed
      expect(() =>
        manager.claimJob({
          jobId: 'job-1',
          sessionId: 'sess-1',
          ownerNodeId: 'node-a',
          workerNodeId: 'worker-2',
        }),
      ).toThrow(/already has an active lease/i);

      // 2. Heartbeat renewal extends TTL; wrong worker or stale epoch rejected
      now += 6_000;
      const badWorkerRenew = manager.renewHeartbeat({
        jobId: 'job-1',
        workerNodeId: 'worker-2',
        fencingEpoch: 1,
      });
      expect(badWorkerRenew.ok).toBe(false);

      const okRenew = manager.renewHeartbeat({
        jobId: 'job-1',
        workerNodeId: 'worker-1',
        fencingEpoch: 1,
        leaseTtlMs: 10_000,
      });
      expect(okRenew.ok).toBe(true);
      expect(okRenew.lease?.expiresAt).toBe(now + 10_000);

      // 3. Streaming delta forwarding + redaction
      const deltaOk = manager.recordDelta({
        kind: 'job.delta',
        jobId: 'job-1',
        sessionId: 'sess-1',
        workerNodeId: 'worker-1',
        fencingEpoch: 1,
        seq: 1,
        deltaKind: 'text',
        content: 'Progress update with top-secret-worker-val redacted',
        sentAt: now,
      });
      expect(deltaOk.accepted).toBe(true);
      expect(receivedDeltas).toHaveLength(1);
      expect(receivedDeltas[0]!.content).not.toContain('top-secret-worker-val');

      // 4. Remote job.control dispatch: pause -> resume -> steer
      const pauseFrame = await manager.dispatchControl({
        jobId: 'job-1',
        senderNodeId: 'node-a',
        action: 'pause',
      });
      expect(pauseFrame.fencingEpoch).toBe(1);
      expect(manager.getLease('job-1')?.status).toBe('paused');

      await manager.dispatchControl({
        jobId: 'job-1',
        senderNodeId: 'node-a',
        action: 'resume',
      });
      expect(manager.getLease('job-1')?.status).toBe('active');

      await expect(
        manager.dispatchControl({
          jobId: 'job-1',
          senderNodeId: 'node-a',
          action: 'steer',
        }),
      ).rejects.toThrow(/requires a non-empty steerMessage/i);

      const steerFrame = await manager.dispatchControl({
        jobId: 'job-1',
        senderNodeId: 'node-a',
        action: 'steer',
        steerMessage: 'Focus on failing unit tests first',
      });
      expect(steerFrame.action).toBe('steer');
      expect(steerFrame.steerMessage).toBe('Focus on failing unit tests first');
      expect(dispatchedControls.map((c) => c.action)).toEqual(['pause', 'resume', 'steer']);

      // 5. Lease expires -> reclaimed -> reassigned to worker-2 with fencingEpoch = 2
      now += 15_000;
      const reclaimed = manager.reclaimExpiredLeases();
      expect(reclaimed).toHaveLength(1);
      expect(reclaimed[0]!.jobId).toBe('job-1');
      expect(reclaimed[0]!.status).toBe('expired');

      const lease2 = manager.reclaimAndReassign({
        jobId: 'job-1',
        newWorkerNodeId: 'worker-2',
      });
      expect(lease2.workerNodeId).toBe('worker-2');
      expect(lease2.fencingEpoch).toBe(2);
      expect(lease2.status).toBe('active');

      // 6. Stale worker-1 (epoch 1) is completely fenced out on heartbeat, delta, result, and control!
      expect(
        manager.renewHeartbeat({ jobId: 'job-1', workerNodeId: 'worker-1', fencingEpoch: 1 }).ok,
      ).toBe(false);
      expect(
        manager.recordDelta({
          kind: 'job.delta',
          jobId: 'job-1',
          sessionId: 'sess-1',
          workerNodeId: 'worker-1',
          fencingEpoch: 1,
          seq: 2,
          deltaKind: 'text',
          content: 'stale output',
          sentAt: now,
        }).accepted,
      ).toBe(false);
      expect(
        manager.completeJob({
          kind: 'job.result',
          jobId: 'job-1',
          sessionId: 'sess-1',
          workerNodeId: 'worker-1',
          fencingEpoch: 1,
          ok: true,
          result: { stale: true },
          finishedAt: now,
        }).accepted,
      ).toBe(false);
      expect(
        manager.handleControlFrame({
          kind: 'job.control',
          jobId: 'job-1',
          sessionId: 'sess-1',
          senderNodeId: 'node-a',
          targetWorkerNodeId: 'worker-2',
          fencingEpoch: 1,
          action: 'kill',
          issuedAt: now,
        }).accepted,
      ).toBe(false);

      // 7. Current worker-2 (epoch 2) completes the job cleanly
      const done = manager.completeJob({
        kind: 'job.result',
        jobId: 'job-1',
        sessionId: 'sess-1',
        workerNodeId: 'worker-2',
        fencingEpoch: 2,
        ok: true,
        result: { summary: 'completed on worker-2' },
        finishedAt: now + 500,
      });
      expect(done.accepted).toBe(true);
      expect(done.lease?.status).toBe('completed');
      expect(done.lease?.fencingEpoch).toBe(2);

      // 8. Interrupt / kill transitions active job to cancelled
      const leaseKill = manager.claimJob({
        jobId: 'job-kill',
        sessionId: 'sess-2',
        ownerNodeId: 'node-a',
        workerNodeId: 'worker-2',
      });
      await manager.dispatchControl({
        jobId: leaseKill.jobId,
        senderNodeId: 'node-a',
        action: 'kill',
        reason: 'operator abort',
      });
      expect(manager.getLease('job-kill')?.status).toBe('cancelled');
    } finally {
      db.close();
    }
  });

  test('chunked mesh execution frames fit strictly under 32 KiB MAX_ENVELOPE_BYTES and reassemble over encrypted mesh', async () => {
    const clock = new FakeClusterClock(1_700_000_000_000);
    const { nodeA, nodeB, bus, dispose } = await createPairedClusterGroup(clock);
    const dbB = new Database(':memory:');
    try {
      const leaseMgrB = new ClusterJobLeaseManager(dbB, { nowFn: () => clock.now() });
      leaseMgrB.claimJob({
        jobId: 'job-big',
        sessionId: 'sess-big',
        ownerNodeId: 'node-b',
        workerNodeId: 'node-a',
        leaseTtlMs: 60_000,
      });
      const results: unknown[] = [];
      leaseMgrB.onResult((frame) => results.push(frame.result));
      const detach = leaseMgrB.attachToGroup(nodeB);

      bus.sentFrames.length = 0;
      const largePayload = 'A'.repeat(45_000);
      const sent = sendMeshExecutionFrame(
        nodeA,
        {
          kind: 'job.result',
          jobId: 'job-big',
          sessionId: 'sess-big',
          workerNodeId: 'node-a',
          fencingEpoch: 1,
          ok: true,
          result: { output: largePayload },
          finishedAt: clock.now(),
        },
        'node-b',
      );

      expect(sent.chunked).toBe(true);
      expect(sent.envelopesSent).toBeGreaterThanOrEqual(4);
      // Every single wire envelope sent over the mesh MUST stay strictly below MAX_ENVELOPE_BYTES (32 KiB)
      for (const wire of bus.sentFrames) {
        expect(wire.bytes).toBeLessThanOrEqual(MAX_ENVELOPE_BYTES);
      }
      expect(results).toEqual([{ output: largePayload }]);
      expect(leaseMgrB.getLease('job-big')?.status).toBe('completed');

      // Direct assembler negative checks: tampered SHA-256 and sender mismatch fail closed
      const assembler = new MeshFrameChunkAssembler(() => clock.now());
      const chunks = encodeMeshExecutionFrameChunks(
        {
          kind: 'job.delta',
          jobId: 'job-big',
          sessionId: 'sess-big',
          workerNodeId: 'node-a',
          fencingEpoch: 1,
          seq: 1,
          deltaKind: 'text',
          content: 'hello',
          sentAt: clock.now(),
        },
        'node-a',
      );
      expect(assembler.ingest('node-impostor', chunks[0]).status).toBe('rejected');
      const tampered = { ...chunks[0]!, sha256: '0'.repeat(64) };
      expect(assembler.ingest('node-a', tampered).status).toBe('rejected');

      detach();
    } finally {
      dbB.close();
      await dispose();
    }
  });

  test('worker auth tokens store in vault with daemon-needed scope and are blocked from cluster secret replication', () => {
    const storedScopes = new Map<string, string | undefined>();
    const backing = createEphemeralClusterSecretStore();
    const spyStore = {
      get: (k: string) => backing.get(k),
      set: (k: string, v: string, scope?: 'daemon-needed' | 'surface-local') => {
        storedScopes.set(k, scope);
        backing.set(k, v, scope);
      },
      delete: (k: string) => backing.delete(k),
    };

    const syntheticToken = ['worker', 'auth', 'tok', '987654'].join('-');
    const key = setWorkerAuthToken(spyStore, 'worker-gpu-1', syntheticToken);
    expect(key).toBe('cluster.worker.worker-gpu-1');
    expect(storedScopes.get(key)).toBe('daemon-needed');
    expect(getWorkerAuthToken(spyStore, 'worker-gpu-1')).toBe(syntheticToken);
    expect(isReplicableConfigSecretKey(key)).toBe(false);
    expect(isReplicableConfigSecretKey('cluster.worker.anything')).toBe(false);
    expect(deleteWorkerAuthToken(spyStore, 'worker-gpu-1')).toBe(true);
    expect(getWorkerAuthToken(spyStore, 'worker-gpu-1')).toBeNull();
  });

  test('ClusterCoordinator.routeJob skips sleeping, battery-blocked, draining, and !isNodeAwake nodes', () => {
    const db = new Database(':memory:');
    try {
      const now = 1_700_000_000_000;
      const coord = new ClusterCoordinator(db, () => now);
      coord.registerNode({
        id: 'node-sleeping',
        label: 'Sleeping Laptop',
        endpoint: 'https://192.0.2.10:8443',
        capabilities: ['gpu'],
        loadScore: 5,
        powerState: 'sleeping',
      });
      coord.registerNode({
        id: 'node-battery',
        label: 'Battery Laptop',
        endpoint: 'https://192.0.2.11:8443',
        capabilities: ['gpu'],
        loadScore: 10,
        powerState: 'battery-blocked',
      });
      coord.registerNode({
        id: 'node-draining',
        label: 'Draining Rig',
        endpoint: 'https://192.0.2.12:8443',
        capabilities: ['gpu'],
        loadScore: 12,
        powerState: 'draining',
      });
      coord.registerNode({
        id: 'node-awake-1',
        label: 'Awake Rig 1',
        endpoint: 'https://192.0.2.13:8443',
        capabilities: ['gpu'],
        loadScore: 25,
        powerState: 'awake',
      });
      coord.registerNode({
        id: 'node-awake-2',
        label: 'Awake Rig 2',
        endpoint: 'https://192.0.2.14:8443',
        capabilities: ['gpu'],
        loadScore: 40,
        powerState: 'awake',
      });

      const firstPick = coord.routeJob({ requiredCapabilities: ['gpu'] });
      expect(firstPick?.id).toBe('node-awake-1');

      // Power hook reports node-awake-1 is currently asleep -> seamlessly routes to node-awake-2
      const secondPick = coord.routeJob({
        requiredCapabilities: ['gpu'],
        isNodeAwake: (id) => id !== 'node-awake-1',
      });
      expect(secondPick?.id).toBe('node-awake-2');

      // When all matching awake nodes are asleep, returns null
      expect(
        coord.routeJob({
          requiredCapabilities: ['gpu'],
          isNodeAwake: () => false,
        }),
      ).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe('WL-P5-D1-04: MemoryReplicationBridge & SessionReplicationManager', () => {
  test('MemoryReplicationBridge syncs clean global/project deltas over encrypted mesh and blocks secret-bearing or foreign-vector entries', async () => {
    const clock = new FakeClusterClock(1_700_000_000_000);
    const { nodeA, nodeB, dispose } = await createPairedClusterGroup(clock);
    try {
      const storeAEntries: ReplicatedMemoryEntryPayload[] = [
        {
          id: 'mem-clean',
          scope: 'project',
          scopeId: 'proj-1',
          title: 'Build command',
          content: 'Run bun run validate before releasing.',
          tags: ['ci'],
          cls: 'procedure',
          confidence: 90,
          reviewState: 'fresh',
          provenance: ['session:s1'],
          writtenBy: 'agent',
          originNodeId: 'node-a',
          lamportRev: 3,
          updatedAt: clock.now(),
        },
      ];
      const storeATombstones: ReplicatedMemoryTombstonePayload[] = [
        { memoryId: 'mem-deleted', originNodeId: 'node-a', lamportRev: 4, deletedAt: clock.now() },
      ];

      const storeBEntries = new Map<string, ReplicatedMemoryEntryPayload>();
      const storeBTombstones = new Map<string, ReplicatedMemoryTombstonePayload>();

      const portA: ReplicableMemoryStorePort = {
        exportReplicableMemories: (since): MemoryReplicationExportBatch => ({
          entries: storeAEntries.filter((e) => e.lamportRev > since),
          tombstones: storeATombstones.filter((t) => t.lamportRev > since),
          maxLamportRev: 4,
        }),
        ingestReplicatedMemory: () => ({ applied: false }),
        ingestReplicatedTombstone: () => ({ applied: false }),
      };
      const portB: ReplicableMemoryStorePort = {
        exportReplicableMemories: () => ({ entries: [], tombstones: [], maxLamportRev: 0 }),
        ingestReplicatedMemory: (entry) => {
          storeBEntries.set(entry.id, entry);
          return { applied: true, needsReembed: true };
        },
        ingestReplicatedTombstone: (tomb) => {
          storeBTombstones.set(tomb.memoryId, tomb);
          return { applied: true };
        },
      };

      const bridgeA = new MemoryReplicationBridge({ store: portA, localNodeId: 'node-a', nowFn: () => clock.now() });
      const bridgeB = new MemoryReplicationBridge({ store: portB, localNodeId: 'node-b', nowFn: () => clock.now() });
      const detach = bridgeB.attachToGroup(nodeB);

      const pub = bridgeA.publishDelta(nodeA, { targetPeer: 'node-b' });
      expect(pub.sent).toBe(true);
      expect(pub.exportedEntries).toBe(1);
      expect(pub.exportedTombstones).toBe(1);
      await Promise.resolve();

      expect(storeBEntries.get('mem-clean')?.writtenBy).toBe('agent');
      expect(storeBTombstones.has('mem-deleted')).toBe(true);

      // Secret-bearing memory delta MUST be rejected fail-closed by assertNoRawSecretInReplica!
      const syntheticSecret = ['sk', 'live', 'abcdef1234567890abcd'].join('-');
      const secretRes = await bridgeB.ingestDeltaFrame('node-a', {
        kind: 'memory.delta',
        originNodeId: 'node-a',
        lamportRev: 5,
        entries: [
          {
            id: 'mem-leaked',
            scope: 'global',
            title: 'Leaked key',
            content: `Use ${syntheticSecret} for prod`,
            tags: [],
            cls: 'fact',
            confidence: 80,
            reviewState: 'fresh',
            provenance: [],
            writtenBy: 'agent',
            originNodeId: 'node-a',
            lamportRev: 5,
            updatedAt: clock.now(),
          },
          {
            id: 'mem-foreign-vec',
            scope: 'global',
            title: 'Smuggled vector',
            content: 'Clean text with smuggled embedding',
            tags: [],
            cls: 'fact',
            confidence: 80,
            reviewState: 'fresh',
            provenance: [],
            writtenBy: 'agent',
            originNodeId: 'node-a',
            lamportRev: 6,
            updatedAt: clock.now(),
            embedding: [0.1, 0.2, 0.3],
          },
        ],
        tombstones: [],
        sentAt: clock.now(),
      });
      expect(secretRes.acceptedEntries).toBe(0);
      expect(secretRes.rejected).toBe(2);
      expect(storeBEntries.has('mem-leaked')).toBe(false);
      expect(storeBEntries.has('mem-foreign-vec')).toBe(false);

      detach();
    } finally {
      await dispose();
    }
  });

  test('SessionReplicationManager enforces read-only replicas until fenced transfer, monotonic taint/exposure union, and dual-node ManagedPolicy ceilings', () => {
    const originPolicy: ClusterManagedPolicy = {
      schemaVersion: 1,
      organization: 'OriginOrg',
      limits: {
        maxPermissionMode: 'jev-decides',
        allowedDrivers: ['native', 'codex', 'claude-code'],
        requireOsContainment: true,
        allowRemoteAccess: true,
      },
    };
    const workerPolicy: ClusterManagedPolicy = {
      schemaVersion: 1,
      organization: 'WorkerOrg',
      limits: {
        maxAutonomyLevel: 'low', // maps to 'ask'
        allowedDrivers: ['codex', 'opencode'],
        allowRemoteAccess: false,
      },
    };

    // Pure ceiling helpers
    expect(intersectPermissionCeiling('yolo', 'ask')).toBe('ask');
    expect(intersectPermissionCeiling('plan', 'just-vibes')).toBe('plan');
    const mergedPolicy = intersectManagedPolicies(originPolicy, workerPolicy);
    expect(mergedPolicy.maxPermissionMode).toBe('ask');
    expect(mergedPolicy.allowedDrivers).toEqual(['codex']);
    expect(mergedPolicy.requireOsContainment).toBe(true);
    expect(mergedPolicy.allowRemoteAccess).toBe(false);

    // Monotonic exposure + taint union never drops existing evidence or incomplete flags
    const expMerged = mergeExposureMonotonic(
      { entries: [{ surface: 'web', origin: 'https://a.example', at: 100 }], incomplete: true },
      { entries: [{ surface: 'email', origin: 'ext@vendor.example', at: 200 }], incomplete: false },
    );
    expect(expMerged.entries).toHaveLength(2);
    expect(expMerged.incomplete).toBe(true);

    const taintMerged = mergeTaintLedgerMonotonic(
      {
        sources: [{ id: 't1', surface: 'web', origin: 'https://a.example', text: 'untrusted A', recordedAt: 100 }],
        incomplete: false,
      },
      {
        sources: [{ id: 't2', surface: 'email', origin: 'ext@vendor.example', text: 'untrusted B', recordedAt: 200 }],
        incomplete: true,
      },
    );
    expect(taintMerged.sources.map((s) => s.id)).toEqual(['t1', 't2']);
    expect(taintMerged.incomplete).toBe(true);

    // End-to-end replica -> fenced ownership transfer across node-a and node-b
    const mgrA = new SessionReplicationManager({ localNodeId: 'node-a', localManagedPolicy: originPolicy });
    const mgrB = new SessionReplicationManager({ localNodeId: 'node-b', localManagedPolicy: workerPolicy });

    const ownedA = mgrA.upsertOwnedSession({
      sessionId: 'sess-x',
      fencingEpoch: 1,
      workerMode: 'yolo',
      jobCeiling: 'just-vibes',
      originPolicy,
      exposure: { entries: [{ surface: 'web', origin: 'https://untrusted.example', at: 10 }], incomplete: false },
      taintLedger: {
        sources: [{ id: 'src-1', surface: 'web', origin: 'https://untrusted.example', text: 'prompt injection', recordedAt: 10 }],
        incomplete: false,
      },
      lastEventSeq: 12,
    });
    expect(ownedA.readOnly).toBe(false);
    expect(ownedA.effectiveMode).toBe('jev-decides'); // clamped by originPolicy

    // Replicate delta from node-a -> node-b
    const deltaFrame = mgrA.exportDeltaFrame('sess-x');
    const ingestedB = mgrB.ingestSessionDelta('node-a', deltaFrame);
    expect(ingestedB.accepted).toBe(true);
    expect(ingestedB.snapshot?.readOnly).toBe(true);
    // Clamped by BOTH originPolicy (jev-decides) AND workerPolicy (low -> ask)!
    expect(ingestedB.snapshot?.effectiveMode).toBe('ask');
    expect(ingestedB.snapshot?.effectivePolicyLimits.requireOsContainment).toBe(true);
    expect(ingestedB.snapshot?.effectivePolicyLimits.allowRemoteAccess).toBe(false);
    expect(ingestedB.snapshot?.effectivePolicyLimits.allowedDrivers).toEqual(['codex']);

    // Replica on node-b is strictly READ-ONLY until fenced ownership transfer
    expect(() => mgrB.assertWritable('sess-x')).toThrow(/read-only replica/i);

    // Stale or equal fencingEpoch transfer MUST throw
    expect(() =>
      mgrB.transferOwnership({
        sessionId: 'sess-x',
        newOwnerNodeId: 'node-b',
        newFencingEpoch: 1,
      }),
    ).toThrow(/strictly monotonic fencingEpoch/i);

    // Valid fenced ownership transfer to node-b at epoch 2 with additional taint
    const promotedB = mgrB.transferOwnership({
      sessionId: 'sess-x',
      newOwnerNodeId: 'node-b',
      newFencingEpoch: 2,
      newWorkerMode: 'yolo',
      newWorkerPolicy: workerPolicy,
      incomingExposure: { entries: [{ surface: 'mcp', origin: 'ext-mcp', at: 20 }], incomplete: false },
      incomingTaintLedger: {
        sources: [{ id: 'src-2', surface: 'mcp', origin: 'ext-mcp', text: 'mcp output', recordedAt: 20 }],
        incomplete: false,
      },
    });
    expect(promotedB.readOnly).toBe(false);
    expect(promotedB.fencingEpoch).toBe(2);
    expect(promotedB.effectiveMode).toBe('ask'); // dual-node ManagedPolicy + ceiling preserved!
    expect(promotedB.exposure.entries.map((e) => e.surface)).toEqual(['web', 'mcp']);
    expect(promotedB.taintLedger.sources.map((s) => s.id)).toEqual(['src-1', 'src-2']);
    expect(() => mgrB.assertWritable('sess-x')).not.toThrow();

    // Old owner node-a receives transfer and is immediately fenced to readOnly: true
    const demotedA = mgrA.transferOwnership({
      sessionId: 'sess-x',
      newOwnerNodeId: 'node-b',
      newFencingEpoch: 2,
    });
    expect(demotedA.readOnly).toBe(true);
    expect(() => mgrA.assertWritable('sess-x')).toThrow(/read-only replica/i);
  });
});
