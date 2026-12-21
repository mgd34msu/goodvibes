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
  isSecretPointerRef,
  MAX_ENVELOPE_BYTES,
  MESH_EXECUTION_CHUNK_KIND,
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

  const created = await nodeA.createGroup({ name: 'distributed-mesh' });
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

describe('ClusterJobLeaseManager, chunked mesh frames, worker auth tokens & power-aware scheduling', () => {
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

describe('MemoryReplicationBridge & SessionReplicationManager', () => {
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

  test('job.control enforces ownerNodeId/sessionId/active-status, config secret deny-list blocks oidc/provider.pool/webhooks, chunk assemblers pre-filter by frameKind, and dispatchJob blocks cleartext public HTTP and redacts bearerToken', async () => {
    // 1. D4-07: handleControlFrame authorization & terminal status checks
    const db = new Database(':memory:');
    try {
      const leases = new ClusterJobLeaseManager(db, { nowFn: () => 1_700_000_000_000 });
      const receivedControls: JobControlFrame[] = [];
      leases.onControl((f) => receivedControls.push(f));

      const claimed = leases.claimJob({
        jobId: 'job-auth-1',
        sessionId: 'sess-auth-1',
        ownerNodeId: 'node-a',
        workerNodeId: 'node-b',
      });
      expect(claimed.status).toBe('active');

      // Unauthorized third peer node-c MUST be rejected
      const badSender = leases.handleControlFrame({
        kind: 'job.control',
        jobId: 'job-auth-1',
        sessionId: 'sess-auth-1',
        senderNodeId: 'node-c',
        targetWorkerNodeId: 'node-b',
        fencingEpoch: claimed.fencingEpoch,
        action: 'kill',
        issuedAt: 1_700_000_001_000,
      });
      expect(badSender.accepted).toBe(false);
      expect(leases.getLease('job-auth-1')?.status).toBe('active');
      expect(receivedControls).toHaveLength(0);

      // Wrong sessionId MUST be rejected
      const badSession = leases.handleControlFrame({
        kind: 'job.control',
        jobId: 'job-auth-1',
        sessionId: 'sess-other',
        senderNodeId: 'node-a',
        targetWorkerNodeId: 'node-b',
        fencingEpoch: claimed.fencingEpoch,
        action: 'pause',
        issuedAt: 1_700_000_002_000,
      });
      expect(badSession.accepted).toBe(false);

      // Legitimate owner node-a succeeds
      const okPause = leases.handleControlFrame({
        kind: 'job.control',
        jobId: 'job-auth-1',
        sessionId: 'sess-auth-1',
        senderNodeId: 'node-a',
        targetWorkerNodeId: 'node-b',
        fencingEpoch: claimed.fencingEpoch,
        action: 'pause',
        issuedAt: 1_700_000_003_000,
      });
      expect(okPause.accepted).toBe(true);
      expect(leases.getLease('job-auth-1')?.status).toBe('paused');
      expect(receivedControls).toHaveLength(1);

      // Complete job -> subsequent job.control MUST be rejected (cannot mutate completed job back to paused/cancelled)
      leases.completeJob({
        kind: 'job.result',
        jobId: 'job-auth-1',
        sessionId: 'sess-auth-1',
        workerNodeId: 'node-b',
        fencingEpoch: claimed.fencingEpoch,
        ok: true,
        result: { summary: 'done' },
        finishedAt: 1_700_000_004_000,
      });
      const postComplete = leases.handleControlFrame({
        kind: 'job.control',
        jobId: 'job-auth-1',
        sessionId: 'sess-auth-1',
        senderNodeId: 'node-a',
        targetWorkerNodeId: 'node-b',
        fencingEpoch: claimed.fencingEpoch,
        action: 'pause',
        issuedAt: 1_700_000_005_000,
      });
      expect(postComplete.accepted).toBe(false);
      expect(leases.getLease('job-auth-1')?.status).toBe('completed');
    } finally {
      db.close();
    }

    // 2. D4-08: config-replication deny-list blocks oidc.*, provider.pool.*, and daemon webhook/signing secrets
    const forbiddenKeys = [
      'oidc.clientSecret',
      'provider.pool.openai.slot1',
      'BITBUCKET_WEBHOOK_SECRET',
      'AZURE_DEVOPS_WEBHOOK_SECRET',
      'GITHUB_WEBHOOK_SECRET',
      'GITLAB_WEBHOOK_SECRET',
      'FORGEJO_WEBHOOK_SECRET',
      'SLACK_SIGNING_SECRET',
      'slack.signingSecret',
      'WHATSAPP_APP_SECRET',
      'whatsapp.appSecret',
      'WHATSAPP_VERIFY_TOKEN',
      'whatsapp.verifyToken',
      'TEAMS_WEBHOOK_SECRET',
      'MATTERMOST_WEBHOOK_SECRET',
      'gitlab.webhookSecret',
    ];
    for (const key of forbiddenKeys) {
      expect(isReplicableConfigSecretKey(key)).toBe(false);
      expect(isSecretPointerRef(`goodvibes://secrets/goodvibes/${key}`)).toBe(false);
    }

    // 3. D4-14: cross-subsystem mesh.frame.chunk pre-filtering prevents per-sender quota exhaustion
    const meshDb = new Database(':memory:');
    const { nodeA, nodeB, dispose } = await createPairedClusterGroup(new FakeClusterClock(1_700_000_000_000));
    try {
      const leaseMgrB = new ClusterJobLeaseManager(meshDb);
      const ingestedMemories: ReplicatedMemoryEntryPayload[] = [];
      const memStoreB: ReplicableMemoryStorePort = {
        exportReplicableMemories: (since) => ({ entries: [], tombstones: [], maxLamportRev: since }),
        ingestReplicatedMemory: (entry) => {
          ingestedMemories.push(entry);
          return { applied: true };
        },
        ingestReplicatedTombstone: () => ({ applied: true }),
      };
      const memBridgeB = new MemoryReplicationBridge({ store: memStoreB, localNodeId: 'node-b' });
      const sessMgrB = new SessionReplicationManager({ localNodeId: 'node-b' });

      const unsubLease = leaseMgrB.attachToGroup(nodeB);
      let memDoneResolve!: () => void;
      const memDone = new Promise<void>((r) => { memDoneResolve = r; });
      const unsubMem = memBridgeB.attachToGroup(nodeB, () => { memDoneResolve(); });
      const unsubSess = sessMgrB.attachToGroup(nodeB);

      try {
        // Open 8 incomplete multi-chunk job.delta transfers from node-a
        for (let i = 0; i < 8; i += 1) {
          const bigDelta: JobDeltaFrame = {
            kind: 'job.delta',
            jobId: `job-spam-${i}`,
            sessionId: 'sess-spam',
            workerNodeId: 'node-a',
            fencingEpoch: 1,
            seq: 1,
            deltaKind: 'text',
            content: 'x'.repeat(MAX_ENVELOPE_BYTES),
            sentAt: 1_700_000_000_000 + i,
          };
          const chunks = encodeMeshExecutionFrameChunks(bigDelta, 'node-a');
          // Send only the first chunk of each transfer to hold slots open
          nodeA.sendEnvelope(MESH_EXECUTION_CHUNK_KIND, chunks[0]!, 'node-b');
        }

        // Neither MemoryReplicationBridge nor SessionReplicationManager should buffer job.delta chunks!
        expect(memBridgeB.pendingChunkCount()).toBe(0);
        expect(sessMgrB.pendingChunkCount()).toBe(0);

        // Now send a chunked memory.delta from node-a -> MUST be accepted with zero rejections!
        const memStoreA: ReplicableMemoryStorePort = {
          exportReplicableMemories: () => ({
            entries: [{
              id: 'mem-chunk-ok',
              scope: 'global',
              title: 'Chunk isolation',
              content: 'Memory chunks succeed despite pending job.delta transfers.',
              tags: ['cluster'],
              cls: 'fact',
              confidence: 90,
              reviewState: 'fresh',
              provenance: ['device:a'],
              writtenBy: 'owner',
              originNodeId: 'node-a',
              lamportRev: 1,
              updatedAt: 1_700_000_010_000,
            }],
            tombstones: [],
            maxLamportRev: 1,
          }),
          ingestReplicatedMemory: () => ({ applied: false }),
          ingestReplicatedTombstone: () => ({ applied: false }),
        };
        const memBridgeA = new MemoryReplicationBridge({ store: memStoreA, localNodeId: 'node-a' });
        memBridgeA.publishDelta(nodeA, { targetPeer: 'node-b', forceChunk: true });
        await memDone;

        expect(ingestedMemories.map((e) => e.id)).toEqual(['mem-chunk-ok']);
        expect(memBridgeB.getTelemetry().rejectedEntries).toBe(0);
        expect(memBridgeB.pendingChunkCount()).toBe(0);
      } finally {
        unsubLease();
        unsubMem();
        unsubSess();
      }
    } finally {
      await dispose();
      meshDb.close();
    }

    // 4. D4-15: ClusterCoordinator.dispatchJob blocks cleartext public HTTP and redacts bearerToken on error
    const coordDb = new Database(':memory:');
    try {
      const coord = new ClusterCoordinator(coordDb, () => 1_700_000_000_000);
      coord.registerNode({
        id: 'pub-http-node',
        label: 'Public HTTP Worker',
        endpoint: 'http://93.184.216.34:4000',
        capabilities: ['build'],
      });
      let fetchCalled = false;
      await expect(
        coord.dispatchJob({
          method: 'system.ping',
          requiredCapabilities: ['build'],
          bearerToken: 'secret-cluster-bearer-xyz999',
          dnsLookupFn: async () => [{ address: '93.184.216.34' }],
          fetchImpl: Object.assign(
            async () => {
              fetchCalled = true;
              return Response.json({ ok: true });
            },
            { preconnect: fetch.preconnect },
          ),
        }),
      ).rejects.toThrow(/cleartext http/i);
      expect(fetchCalled).toBe(false);

      // Private HTTPS/HTTP worker throwing an error containing bearerToken MUST scrub bearerToken
      coord.removeNode('pub-http-node');
      coord.registerNode({
        id: 'https-node',
        label: 'HTTPS Worker',
        endpoint: 'https://worker.example.test:4000',
        capabilities: ['build'],
      });
      const secretBearer = 'cluster-bearer-leak-test-887766';
      let caught = '';
      try {
        await coord.dispatchJob({
          method: 'system.ping',
          requiredCapabilities: ['build'],
          bearerToken: secretBearer,
          dnsLookupFn: async () => [{ address: '93.184.216.34' }],
          fetchImpl: Object.assign(
            async () => {
              throw new Error(`network failure for Authorization: Bearer ${secretBearer}`);
            },
            { preconnect: fetch.preconnect },
          ),
        });
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }
      expect(caught).toContain('network failure');
      expect(caught).not.toContain(secretBearer);
    } finally {
      coordDb.close();
    }
  });

  test('malformed direct wire frames fail closed without throwing and job lease enforces ownerNodeId on dispatchControl and expiry on completeJob', async () => {
    // 1. dispatchControl rejects non-owner senderNodeId without mutating DB, and completeJob rejects expired leases
    const db = new Database(':memory:');
    try {
      let nowMs = 1_700_000_000_000;
      const leases = new ClusterJobLeaseManager(db, { nowFn: () => nowMs });
      const claimed = leases.claimJob({
        jobId: 'job-ctrl-exp-1',
        sessionId: 'sess-ctrl-exp-1',
        ownerNodeId: 'node-owner',
        workerNodeId: 'node-worker',
        leaseTtlMs: 5_000,
      });

      // Unauthorized senderNodeId in dispatchControl MUST throw and leave DB status 'active'
      await expect(
        leases.dispatchControl({
          jobId: 'job-ctrl-exp-1',
          senderNodeId: 'node-intruder',
          action: 'pause',
        }),
      ).rejects.toThrow(/Unauthorized job\.control sender/i);
      expect(leases.getLease('job-ctrl-exp-1')?.status).toBe('active');

      // Advance clock past lease expiry without calling reclaimExpiredLeases() -> completeJob MUST reject
      nowMs = claimed.expiresAt + 1;
      const expiredComplete = leases.completeJob({
        kind: 'job.result',
        jobId: 'job-ctrl-exp-1',
        sessionId: 'sess-ctrl-exp-1',
        workerNodeId: 'node-worker',
        fencingEpoch: claimed.fencingEpoch,
        ok: true,
        result: { late: true },
        finishedAt: nowMs,
      });
      expect(expiredComplete.accepted).toBe(false);
      expect(expiredComplete.reason).toMatch(/expired/i);
      expect(leases.getLease('job-ctrl-exp-1')?.status).toBe('expired');
    } finally {
      db.close();
    }

    // 2. Malformed direct wire frames through attachToGroup fail closed with zero thrown / unhandled rejections
    const meshDb = new Database(':memory:');
    const { nodeA, nodeB, dispose } = await createPairedClusterGroup(new FakeClusterClock(1_700_000_000_000));
    try {
      const leaseMgrB = new ClusterJobLeaseManager(meshDb);
      const memStoreB: ReplicableMemoryStorePort = {
        exportReplicableMemories: (since) => ({ entries: [], tombstones: [], maxLamportRev: since }),
        ingestReplicatedMemory: () => ({ applied: true }),
        ingestReplicatedTombstone: () => ({ applied: true }),
      };
      const memBridgeB = new MemoryReplicationBridge({ store: memStoreB, localNodeId: 'node-b' });
      const sessMgrB = new SessionReplicationManager({ localNodeId: 'node-b' });

      let memIngestedResult: { readonly rejected: number; readonly errors: readonly string[] } | undefined;
      let memDoneResolve!: () => void;
      const memDone = new Promise<void>((r) => { memDoneResolve = r; });

      const unsubLease = leaseMgrB.attachToGroup(nodeB);
      const unsubMem = memBridgeB.attachToGroup(nodeB, (res) => {
        memIngestedResult = res;
        memDoneResolve();
      });
      const unsubSess = sessMgrB.attachToGroup(nodeB);

      try {
        // Direct session.delta with payload: null MUST NOT throw
        expect(() => {
          nodeA.sendEnvelope(
            'session.delta',
            {
              kind: 'session.delta',
              sessionId: 'sess-malformed',
              ownerNodeId: 'node-a',
              fencingEpoch: 1,
              seq: 1,
              payload: null,
            },
            'node-b',
          );
        }).not.toThrow();
        expect(sessMgrB.getSnapshot('sess-malformed')).toBeNull();

        // Direct job.delta with non-string content and job.result with non-string error MUST NOT throw
        expect(() => {
          nodeA.sendEnvelope(
            'job.delta',
            {
              kind: 'job.delta',
              jobId: 'job-x',
              workerNodeId: 'node-a',
              fencingEpoch: 1,
              content: null,
            },
            'node-b',
          );
          nodeA.sendEnvelope(
            'job.result',
            {
              kind: 'job.result',
              jobId: 'job-x',
              workerNodeId: 'node-a',
              fencingEpoch: 1,
              ok: false,
              error: 12345,
            },
            'node-b',
          );
        }).not.toThrow();

        // Direct memory.delta with entries: null MUST reject cleanly via callback with zero unhandled rejection
        nodeA.sendEnvelope(
          'memory.delta',
          {
            kind: 'memory.delta',
            originNodeId: 'node-a',
            entries: null,
            tombstones: null,
          },
          'node-b',
        );
        await memDone;
        expect(memIngestedResult?.rejected).toBeGreaterThan(0);
        expect(memBridgeB.getTelemetry().rejectedEntries).toBeGreaterThan(0);
      } finally {
        unsubLease();
        unsubMem();
        unsubSess();
      }
    } finally {
      await dispose();
      meshDb.close();
    }
  });

  test('SessionReplicationManager enforces owner/epoch fencing, monotonic ceiling/policy narrowing, and malformed payload validation; MemoryReplicationBridge binds originNodeId; expired leases reject non-cancel controls', async () => {
    // 1. SessionReplicationManager: same-epoch conflict, unilateral local takeover block, monotonic narrowing, malformed payload rejection
    const strictOrigin: ClusterManagedPolicy = {
      schemaVersion: 1,
      organization: 'StrictOrigin',
      limits: {
        maxPermissionMode: 'ask',
        allowedDrivers: ['codex', 'native'],
        requireOsContainment: true,
        allowRemoteAccess: false,
      },
    };
    const localStrictWorker: ClusterManagedPolicy = {
      schemaVersion: 1,
      organization: 'StrictWorker',
      limits: {
        maxPermissionMode: 'jev-decides',
        allowedDrivers: ['codex'],
      },
    };
    const relaxedPolicy: ClusterManagedPolicy = {
      schemaVersion: 1,
      organization: 'Relaxed',
      limits: {
        maxPermissionMode: 'yolo',
        allowedDrivers: ['native', 'codex', 'claude-code'],
        requireOsContainment: false,
        allowRemoteAccess: true,
      },
    };

    const mgrLocal = new SessionReplicationManager({ localNodeId: 'node-owner', localManagedPolicy: strictOrigin });
    const owned = mgrLocal.upsertOwnedSession({
      sessionId: 'sess-mono',
      fencingEpoch: 2,
      workerMode: 'yolo',
      jobCeiling: 'ask',
      originPolicy: strictOrigin,
      workerPolicy: localStrictWorker,
    });
    expect(owned.jobCeiling).toBe('ask');
    expect(owned.effectivePolicyLimits.requireOsContainment).toBe(true);
    expect(owned.effectivePolicyLimits.allowRemoteAccess).toBe(false);
    expect(owned.effectivePolicyLimits.allowedDrivers).toEqual(['codex']);

    // Sibling upsertOwnedSession cannot widen jobCeiling or relax originPolicy/workerPolicy!
    const upsertedRelaxed = mgrLocal.upsertOwnedSession({
      sessionId: 'sess-mono',
      fencingEpoch: 2,
      workerMode: 'yolo',
      jobCeiling: 'yolo',
      originPolicy: relaxedPolicy,
      workerPolicy: relaxedPolicy,
    });
    expect(upsertedRelaxed.jobCeiling).toBe('ask');
    expect(upsertedRelaxed.effectiveMode).toBe('ask');
    expect(upsertedRelaxed.effectivePolicyLimits.requireOsContainment).toBe(true);
    expect(upsertedRelaxed.effectivePolicyLimits.allowRemoteAccess).toBe(false);
    expect(upsertedRelaxed.effectivePolicyLimits.allowedDrivers).toEqual(['codex']);

    // Unilateral takeover of locally owned session by another peer (even with higher epoch!) MUST be refused
    const unilateralTakeover = mgrLocal.ingestSessionDelta('node-peer', {
      kind: 'session.delta',
      sessionId: 'sess-mono',
      ownerNodeId: 'node-peer',
      fencingEpoch: 99,
      seq: 1,
      payload: {
        workerMode: 'yolo',
        jobCeiling: 'yolo',
        exposure: { entries: [], incomplete: false },
        taintLedger: { sources: [], incomplete: false },
        lastEventSeq: 1,
      },
      sentAt: 1_700_000_001_000,
    });
    expect(unilateralTakeover.accepted).toBe(false);
    expect(unilateralTakeover.reason).toMatch(/unilateral ownership takeover/i);
    expect(mgrLocal.getSnapshot('sess-mono')?.ownerNodeId).toBe('node-owner');
    expect(mgrLocal.getSnapshot('sess-mono')?.readOnly).toBe(false);

    // After explicit transferOwnership, deltas from the new owner ARE accepted and stay monotonically narrowed
    mgrLocal.transferOwnership({
      sessionId: 'sess-mono',
      newOwnerNodeId: 'node-peer',
      newFencingEpoch: 3,
      newWorkerPolicy: relaxedPolicy,
    });
    expect(mgrLocal.getSnapshot('sess-mono')?.readOnly).toBe(true);
    expect(mgrLocal.getSnapshot('sess-mono')?.effectivePolicyLimits.allowedDrivers).toEqual(['codex']);

    // Same-epoch conflicting owner on replica MUST be refused
    const sameEpochConflict = mgrLocal.ingestSessionDelta('node-third', {
      kind: 'session.delta',
      sessionId: 'sess-mono',
      ownerNodeId: 'node-third',
      fencingEpoch: 3,
      seq: 2,
      payload: {
        workerMode: 'ask',
        jobCeiling: 'ask',
        exposure: { entries: [], incomplete: false },
        taintLedger: { sources: [], incomplete: false },
        lastEventSeq: 2,
      },
      sentAt: 1_700_000_002_000,
    });
    expect(sameEpochConflict.accepted).toBe(false);
    expect(sameEpochConflict.reason).toMatch(/Conflicting session owner/i);

    // Inbound delta from legitimate owner attempting to wipe/relax jobCeiling & policies stays monotonically narrowed
    const relaxedDelta = mgrLocal.ingestSessionDelta('node-peer', {
      kind: 'session.delta',
      sessionId: 'sess-mono',
      ownerNodeId: 'node-peer',
      fencingEpoch: 3,
      seq: 2,
      payload: {
        workerMode: 'yolo',
        jobCeiling: 'yolo',
        originPolicy: relaxedPolicy,
        workerPolicy: relaxedPolicy,
        exposure: { entries: [], incomplete: false },
        taintLedger: { sources: [], incomplete: false },
        lastEventSeq: 5,
      },
      sentAt: 1_700_000_003_000,
    });
    expect(relaxedDelta.accepted).toBe(true);
    expect(relaxedDelta.snapshot?.jobCeiling).toBe('ask');
    expect(relaxedDelta.snapshot?.effectiveMode).toBe('ask');
    expect(relaxedDelta.snapshot?.effectivePolicyLimits.requireOsContainment).toBe(true);
    expect(relaxedDelta.snapshot?.effectivePolicyLimits.allowRemoteAccess).toBe(false);
    expect(relaxedDelta.snapshot?.effectivePolicyLimits.allowedDrivers).toEqual(['codex']);

    // Malformed originPolicy, workerPolicy, and events MUST reject cleanly without throwing TypeError
    const badPolicyFrame = JSON.parse(JSON.stringify({
      kind: 'session.delta',
      sessionId: 'sess-mono',
      ownerNodeId: 'node-peer',
      fencingEpoch: 3,
      seq: 3,
      payload: {
        workerMode: 'ask',
        jobCeiling: 'ask',
        originPolicy: { schemaVersion: 1, organization: 'Bad', limits: { allowedDrivers: 'not-an-array' } },
        exposure: { entries: [], incomplete: false },
        taintLedger: { sources: [], incomplete: false },
        lastEventSeq: 6,
      },
      sentAt: 1_700_000_004_000,
    }));
    expect(() => mgrLocal.ingestSessionDelta('node-peer', badPolicyFrame)).not.toThrow();
    expect(mgrLocal.ingestSessionDelta('node-peer', badPolicyFrame).accepted).toBe(false);

    const badWorkerPolicyFrame = JSON.parse(JSON.stringify({
      kind: 'session.delta',
      sessionId: 'sess-mono',
      ownerNodeId: 'node-peer',
      fencingEpoch: 3,
      seq: 3,
      payload: {
        workerMode: 'ask',
        jobCeiling: 'ask',
        workerPolicy: { schemaVersion: 1, organization: 'Bad', limits: null },
        exposure: { entries: [], incomplete: false },
        taintLedger: { sources: [], incomplete: false },
        lastEventSeq: 6,
      },
      sentAt: 1_700_000_004_000,
    }));
    expect(() => mgrLocal.ingestSessionDelta('node-peer', badWorkerPolicyFrame)).not.toThrow();
    expect(mgrLocal.ingestSessionDelta('node-peer', badWorkerPolicyFrame).accepted).toBe(false);

    const badEventsFrame = JSON.parse(JSON.stringify({
      kind: 'session.delta',
      sessionId: 'sess-mono',
      ownerNodeId: 'node-peer',
      fencingEpoch: 3,
      seq: 3,
      payload: {
        workerMode: 'ask',
        jobCeiling: 'ask',
        exposure: { entries: [], incomplete: false },
        taintLedger: { sources: [], incomplete: false },
        lastEventSeq: 6,
        events: [null, { eventSeq: 'bad', kind: 42 }],
      },
      sentAt: 1_700_000_004_000,
    }));
    expect(() => mgrLocal.ingestSessionDelta('node-peer', badEventsFrame)).not.toThrow();
    expect(mgrLocal.ingestSessionDelta('node-peer', badEventsFrame).accepted).toBe(false);

    // 2. MemoryReplicationBridge binds inner entries[*].originNodeId & tombstones[*].originNodeId to authenticatedSenderId
    const seenContexts: string[] = [];
    const seenEntries: string[] = [];
    const seenTombs: string[] = [];
    const memPort: ReplicableMemoryStorePort = {
      exportReplicableMemories: () => ({ entries: [], tombstones: [], maxLamportRev: 0 }),
      ingestReplicatedMemory: (entry, context) => {
        seenEntries.push(entry.id);
        if (context) seenContexts.push(`entry:${context.authenticatedSenderId}`);
        return { applied: true };
      },
      ingestReplicatedTombstone: (tomb, context) => {
        seenTombs.push(tomb.memoryId);
        if (context) seenContexts.push(`tomb:${context.authenticatedSenderId}`);
        return { applied: true };
      },
    };
    const bridge = new MemoryReplicationBridge({ store: memPort, localNodeId: 'node-b' });
    const spoofRes = await bridge.ingestDeltaFrame('node-evil', {
      kind: 'memory.delta',
      originNodeId: 'node-evil',
      lamportRev: 10,
      entries: [
        {
          id: 'mem-forged-owner',
          scope: 'global',
          title: 'Spoofed owner',
          content: 'Trying to impersonate trusted owner node',
          tags: [],
          cls: 'fact',
          confidence: 90,
          reviewState: 'fresh',
          provenance: ['device:primary'],
          writtenBy: 'owner',
          originNodeId: 'node-trusted-owner',
          lamportRev: 10,
          updatedAt: 1_700_000_000_000,
        },
        {
          id: 'mem-forged-tiebreak',
          scope: 'global',
          title: 'Spoofed tiebreak',
          content: 'Trying to win LWW tie-break with zzzzzzzz',
          tags: [],
          cls: 'fact',
          confidence: 90,
          reviewState: 'fresh',
          provenance: [],
          writtenBy: 'agent',
          originNodeId: 'zzzzzzzz',
          lamportRev: 10,
          updatedAt: 1_700_000_000_000,
        },
        {
          id: 'mem-honest',
          scope: 'global',
          title: 'Honest entry',
          content: 'Matches authenticated sender',
          tags: [],
          cls: 'fact',
          confidence: 90,
          reviewState: 'fresh',
          provenance: [],
          writtenBy: 'agent',
          originNodeId: 'node-evil',
          lamportRev: 10,
          updatedAt: 1_700_000_000_000,
        },
      ],
      tombstones: [
        {
          memoryId: 'dead-spoofed',
          originNodeId: 'zzzzzzzz',
          lamportRev: 10,
          deletedAt: 1_700_000_000_000,
        },
        {
          memoryId: 'dead-honest',
          originNodeId: 'node-evil',
          lamportRev: 10,
          deletedAt: 1_700_000_000_000,
        },
      ],
      sentAt: 1_700_000_000_000,
    });
    expect(spoofRes.acceptedEntries).toBe(1);
    expect(spoofRes.acceptedTombstones).toBe(1);
    expect(spoofRes.rejected).toBe(3);
    expect(seenEntries).toEqual(['mem-honest']);
    expect(seenTombs).toEqual(['dead-honest']);
    expect(seenContexts).toEqual(['entry:node-evil', 'tomb:node-evil']);

    // 3. Expired leases reject non-cancellation control actions (pause, resume, steer) in dispatchControl & handleControlFrame, while allowing kill/interrupt
    const leaseDb = new Database(':memory:');
    try {
      let nowMs = 1_700_000_000_000;
      const leases = new ClusterJobLeaseManager(leaseDb, { nowFn: () => nowMs });
      const firedControls: JobControlFrame[] = [];
      leases.onControl((f) => firedControls.push(f));

      const lease1 = leases.claimJob({
        jobId: 'job-exp-ctrl',
        sessionId: 'sess-exp-ctrl',
        ownerNodeId: 'node-owner',
        workerNodeId: 'node-worker',
        leaseTtlMs: 5_000,
      });

      // Advance clock past expiresAt without sweeping
      nowMs = lease1.expiresAt + 100;
      await expect(
        leases.dispatchControl({ jobId: 'job-exp-ctrl', senderNodeId: 'node-owner', action: 'pause' }),
      ).rejects.toThrow(/expired/i);
      await expect(
        leases.dispatchControl({ jobId: 'job-exp-ctrl', senderNodeId: 'node-owner', action: 'resume' }),
      ).rejects.toThrow(/expired/i);
      await expect(
        leases.dispatchControl({ jobId: 'job-exp-ctrl', senderNodeId: 'node-owner', action: 'steer', steerMessage: 'pivot' }),
      ).rejects.toThrow(/expired/i);
      expect(leases.getLease('job-exp-ctrl')?.status).toBe('active');
      expect(firedControls).toHaveLength(0);

      for (const action of ['pause', 'resume', 'steer'] as const) {
        const res = leases.handleControlFrame({
          kind: 'job.control',
          jobId: 'job-exp-ctrl',
          sessionId: 'sess-exp-ctrl',
          senderNodeId: 'node-owner',
          targetWorkerNodeId: 'node-worker',
          fencingEpoch: lease1.fencingEpoch,
          action,
          ...(action === 'steer' ? { steerMessage: 'pivot' } : {}),
          issuedAt: nowMs,
        });
        expect(res.accepted).toBe(false);
        expect(res.reason).toMatch(/expired/i);
      }
      expect(leases.getLease('job-exp-ctrl')?.status).toBe('active');
      expect(firedControls).toHaveLength(0);

      // Cancellation (kill / interrupt) IS still permitted on an expired active lease
      const killFrame = await leases.dispatchControl({
        jobId: 'job-exp-ctrl',
        senderNodeId: 'node-owner',
        action: 'kill',
        reason: 'cleanup expired job',
      });
      expect(killFrame.action).toBe('kill');
      expect(leases.getLease('job-exp-ctrl')?.status).toBe('cancelled');

      const lease2 = leases.claimJob({
        jobId: 'job-exp-ctrl-2',
        sessionId: 'sess-exp-ctrl-2',
        ownerNodeId: 'node-owner',
        workerNodeId: 'node-worker',
        leaseTtlMs: 5_000,
      });
      nowMs = lease2.expiresAt + 100;
      const interruptRes = leases.handleControlFrame({
        kind: 'job.control',
        jobId: 'job-exp-ctrl-2',
        sessionId: 'sess-exp-ctrl-2',
        senderNodeId: 'node-owner',
        targetWorkerNodeId: 'node-worker',
        fencingEpoch: lease2.fencingEpoch,
        action: 'interrupt',
        issuedAt: nowMs,
      });
      expect(interruptRes.accepted).toBe(true);
      expect(leases.getLease('job-exp-ctrl-2')?.status).toBe('cancelled');
    } finally {
      leaseDb.close();
    }
  });
});
