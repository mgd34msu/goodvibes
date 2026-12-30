import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  ClusterGroupRuntime,
  ClusterKeyring,
  createEphemeralClusterSecretStore,
  ElectionNode,
  FakeClusterClock,
  generateNodeKeyBundle,
  isValidElectionMessage,
  MemoryClusterMesh,
  surfaceIdFor,
  telegramSurface,
  WsMeshTransport,
  type ClusterConsumerGate,
  type ClusterEnvelope,
  type ElectionMessage,
  type ElectionState,
} from './index.ts';

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
}

function createDeferred(): Deferred {
  let resolveFn!: () => void;
  let rejectFn!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function waitForEnvelope(
  node: ClusterGroupRuntime,
  predicate: (env: ClusterEnvelope) => boolean,
): Promise<ClusterEnvelope> {
  return new Promise<ClusterEnvelope>((resolve) => {
    const off = node.onEnvelope((env) => {
      if (predicate(env)) {
        off();
        resolve(env);
      }
    });
  });
}

function waitForPeerAuthenticated(transport: WsMeshTransport, peerId: string): Promise<void> {
  if (transport.authenticatedPeerIds().includes(peerId)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const off = transport.onPeerAuthenticated((authedPeerId) => {
      if (authedPeerId === peerId) {
        off();
        resolve();
      }
    });
  });
}

function waitForCondition(transport: WsMeshTransport, check: () => boolean): Promise<void> {
  if (check()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const off = transport.onMessage(() => {
      queueMicrotask(() => {
        if (check()) {
          off();
          resolve();
        }
      });
    });
  });
}

async function setupThreeNodeMemoryCluster(clock: FakeClusterClock): Promise<{
  readonly mesh: MemoryClusterMesh;
  readonly dbA: Database;
  readonly dbB: Database;
  readonly dbC: Database;
  readonly storeA: ReturnType<typeof createEphemeralClusterSecretStore>;
  readonly storeB: ReturnType<typeof createEphemeralClusterSecretStore>;
  readonly storeC: ReturnType<typeof createEphemeralClusterSecretStore>;
  readonly nodeA: ClusterGroupRuntime;
  readonly nodeB: ClusterGroupRuntime;
  readonly nodeC: ClusterGroupRuntime;
  readonly groupId: string;
  readonly joinKey: string;
  readonly cleanup: () => Promise<void>;
}> {
  const mesh = new MemoryClusterMesh();
  const dbA = new Database(':memory:');
  const dbB = new Database(':memory:');
  const dbC = new Database(':memory:');
  const storeA = createEphemeralClusterSecretStore();
  const storeB = createEphemeralClusterSecretStore();
  const storeC = createEphemeralClusterSecretStore();
  const txA = mesh.attach('node-a');
  const txB = mesh.attach('node-b');
  const txC = mesh.attach('node-c');

  const nodeA = new ClusterGroupRuntime({
    db: dbA,
    nodeId: 'node-a',
    label: 'Alpha',
    version: '4.0.0',
    secretStore: storeA,
    clock,
    transport: txA,
    graceWindowMs: 60_000,
  });
  const nodeB = new ClusterGroupRuntime({
    db: dbB,
    nodeId: 'node-b',
    label: 'Beta',
    version: '4.0.0',
    secretStore: storeB,
    clock,
    transport: txB,
    graceWindowMs: 60_000,
  });
  const nodeC = new ClusterGroupRuntime({
    db: dbC,
    nodeId: 'node-c',
    label: 'Gamma',
    version: '4.0.0',
    secretStore: storeC,
    clock,
    transport: txC,
    graceWindowMs: 60_000,
  });

  const created = await nodeA.createGroup({ name: 'R4 Cluster' });
  const keysB = generateNodeKeyBundle();
  const keysC = generateNodeKeyBundle();

  const admitB = await nodeA.admitMember({
    candidateNodeId: 'node-b',
    candidateLabel: 'Beta',
    candidateVersion: '4.0.0',
    candidatePublicKeys: {
      identityPublicPem: keysB.identityPublicPem,
      agreementPublicPem: keysB.agreementPublicPem,
    },
    joinKey: created.joinKey,
  });
  if (!admitB.ok) throw new Error(`admitB failed: ${admitB.reason}`);
  const joinB = nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle });
  if (!joinB.ok) throw new Error(`joinB failed: ${joinB.reason}`);

  const admitC = await nodeA.admitMember({
    candidateNodeId: 'node-c',
    candidateLabel: 'Gamma',
    candidateVersion: '4.0.0',
    candidatePublicKeys: {
      identityPublicPem: keysC.identityPublicPem,
      agreementPublicPem: keysC.agreementPublicPem,
    },
    joinKey: created.joinKey,
  });
  if (!admitC.ok) throw new Error(`admitC failed: ${admitC.reason}`);
  const joinC = nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle });
  if (!joinC.ok) throw new Error(`joinC failed: ${joinC.reason}`);

  return {
    mesh,
    dbA,
    dbB,
    dbC,
    storeA,
    storeB,
    storeC,
    nodeA,
    nodeB,
    nodeC,
    groupId: created.groupId,
    joinKey: created.joinKey,
    cleanup: async () => {
      await nodeA.dispose();
      await nodeB.dispose();
      await nodeC.dispose();
      txA.close();
      txB.close();
      txC.close();
      dbA.close();
      dbB.close();
      dbC.close();
    },
  };
}

describe('mod-cluster regression suite', () => {
  test('ElectionNode delays yield until gate.stop() resolves (resigning -> standby) and enters terminal fenced state on gate.stop() failure across all 5 yield/stop paths', async () => {
    // 0. Wire validator accepts all 5 ElectionState values including resigning and fenced
    const surface = telegramSurface('404040:ignored');
    const surfaceId = surfaceIdFor(surface);
    for (const validState of ['standby', 'contesting', 'holding', 'resigning', 'fenced'] as const satisfies readonly ElectionState[]) {
      expect(
        isValidElectionMessage({
          type: 'announce',
          nodeId: 'node-a',
          version: '4.0.0',
          surfaceId,
          holdings: 0,
          state: validState,
          fencingToken: 1,
        }),
      ).toBe(true);
    }
    expect(
      isValidElectionMessage({
        type: 'announce',
        nodeId: 'node-a',
        version: '4.0.0',
        surfaceId,
        holdings: 0,
        state: 'draining',
      }),
    ).toBe(false);

    // 1. Deferred gate.stop(): yield MUST NOT be emitted until gate.stop() resolves;
    //    state is 'resigning' during drain, 'standby' + yield emitted after resolve!
    {
      const clock = new FakeClusterClock(1_763_000_000_000);
      const sent: ElectionMessage[] = [];
      let stopCalls = 0;
      let deferredStop = createDeferred();
      const gate: ClusterConsumerGate = {
        id: 'deferred-gate',
        surface,
        start: async () => {},
        stop: async () => {
          stopCalls += 1;
          await deferredStop.promise;
        },
      };
      const node = new ElectionNode({
        nodeId: 'node-a',
        version: '4.0.0',
        clock,
        send: (m) => sent.push(m),
        timing: { heartbeatIntervalMs: 1_000, peerTimeoutMs: 5_000, contestWindowMs: 2_000 },
      });
      try {
        node.registerGate(gate);
        node.start();
        clock.advance(4_000);
        await node.waitUntilSettled();
        expect(node.holdsSurface(surfaceId)).toBe(true);
        const token = node.fencingTokenOf(surfaceId);
        expect(token).toBeGreaterThanOrEqual(1);

        // Trigger preemption while gate.stop() is deferred
        sent.length = 0;
        node.handleMessage({
          type: 'announce',
          nodeId: 'node-newer',
          version: '5.0.0',
          surfaceId,
          holdings: 0,
          state: 'contesting',
          fencingToken: 0,
        });

        // Immediately after preemption: state is 'resigning', NOT holding, ZERO yields emitted yet!
        expect(node.snapshot()[0]?.state).toBe('resigning');
        expect(node.holdsSurface(surfaceId)).toBe(false);
        expect(node.localHoldingsCount()).toBe(0);
        expect(sent.filter((m) => m.type === 'yield')).toEqual([]);

        // Duplicate heartbeats & ticks during drain MUST NOT re-enter resignation, double-stop, advertise holding, or emit yield
        node.handleMessage({
          type: 'announce',
          nodeId: 'node-newer',
          version: '5.0.0',
          surfaceId,
          holdings: 0,
          state: 'contesting',
          fencingToken: 0,
        });
        clock.advance(1_000);
        expect(node.snapshot()[0]?.state).toBe('resigning');
        expect(sent.filter((m) => m.type === 'yield')).toEqual([]);
        expect(sent.some((m) => m.type === 'announce' && m.state === 'holding')).toBe(false);

        // Now resolve gate.stop() -> transitions cleanly to 'standby' AND emits yield with fencingToken!
        deferredStop.resolve();
        await node.waitUntilSettled();
        expect(stopCalls).toBe(1);
        expect(node.snapshot()[0]?.state).toBe('standby');
        expect(node.snapshot()[0]?.drainFailure).toBeUndefined();
        const yields = sent.filter((m) => m.type === 'yield');
        expect(yields.length).toBe(1);
        expect(yields[0]).toMatchObject({
          type: 'yield',
          nodeId: 'node-a',
          surfaceId,
          reason: 'preempted',
          fencingToken: token,
        });

        // Verify stop() path also waits for deferred gate.stop() before emitting shutdown yield
        deferredStop = createDeferred();
        // Let node-newer expire and re-acquire
        clock.advance(10_000);
        await node.waitUntilSettled();
        expect(node.holdsSurface(surfaceId)).toBe(true);
        const token2 = node.fencingTokenOf(surfaceId);

        sent.length = 0;
        const stopPromise = node.stop();
        expect(node.snapshot()[0]?.state).toBe('resigning');
        expect(sent.filter((m) => m.type === 'yield')).toEqual([]);

        deferredStop.resolve();
        await stopPromise;
        expect(stopCalls).toBe(2);
        expect(node.snapshot()[0]?.state).toBe('standby');
        const shutdownYields = sent.filter((m) => m.type === 'yield');
        expect(shutdownYields.length).toBe(1);
        expect(shutdownYields[0]).toMatchObject({
          type: 'yield',
          reason: 'shutdown',
          fencingToken: token2,
        });
      } finally {
        deferredStop.resolve();
        await node.stop();
      }
    }

    // 2. Rejecting gate.stop() transitions to terminal 'fenced' with drainFailure, emits ZERO yields,
    //    and refuses to contest or call gate.start() across ALL 5 paths!
    type YieldTriggerPath = 'split-brain' | 'preempted' | 'rebalance' | 'suspend' | 'shutdown';
    const paths: readonly YieldTriggerPath[] = ['split-brain', 'preempted', 'rebalance', 'suspend', 'shutdown'];

    for (const path of paths) {
      const clock = new FakeClusterClock(1_763_100_000_000);
      const sent: ElectionMessage[] = [];
      let startCalls = 0;
      let stopCalls = 0;
      const errMsg = `simulated drain failure on ${path}`;

      const sPrimary = telegramSurface(`7001-${path}:ignored`);
      const sPrimaryId = surfaceIdFor(sPrimary);
      const sExtra = telegramSurface(`7002-${path}:ignored`);

      const primaryGate: ClusterConsumerGate = {
        id: `gate-${path}`,
        surface: sPrimary,
        start: async () => {
          startCalls += 1;
        },
        stop: async () => {
          stopCalls += 1;
          throw new Error(errMsg);
        },
      };

      const node = new ElectionNode({
        nodeId: 'node-z',
        version: '4.0.0',
        clock,
        send: (m) => sent.push(m),
        timing: { heartbeatIntervalMs: 1_000, peerTimeoutMs: 5_000, contestWindowMs: 2_000, yieldCooldownMs: 5_000 },
      });

      try {
        node.registerGate(primaryGate);
        if (path === 'rebalance') {
          // Hold 2 surfaces so imbalance vs idle peer (0 holdings) triggers rebalance on primary surface first
          node.registerGate({
            id: 'gate-extra',
            surface: sExtra,
            start: async () => {},
            stop: async () => {},
          });
        }
        node.start();
        clock.advance(4_000);
        await node.waitUntilSettled();
        expect(node.holdsSurface(sPrimaryId)).toBe(true);
        expect(startCalls).toBe(1);
        expect(stopCalls).toBe(0);

        sent.length = 0;
        if (path === 'split-brain') {
          // Peer with strictly newer version holding same surface wins stable rank -> split-brain resignation
          node.handleMessage({
            type: 'announce',
            nodeId: 'node-winner',
            version: '4.1.0',
            surfaceId: sPrimaryId,
            holdings: 1,
            state: 'holding',
            fencingToken: 1,
          });
          await node.waitUntilSettled();
        } else if (path === 'preempted') {
          node.handleMessage({
            type: 'announce',
            nodeId: 'node-newer',
            version: '4.4.0',
            surfaceId: sPrimaryId,
            holdings: 0,
            state: 'contesting',
            fencingToken: 0,
          });
          await node.waitUntilSettled();
        } else if (path === 'rebalance') {
          // Same-version peer with 0 holdings vs our 2 holdings -> rebalance yield on sPrimary
          node.handleMessage({
            type: 'announce',
            nodeId: 'node-idle',
            version: '4.0.0',
            surfaceId: sPrimaryId,
            holdings: 0,
            state: 'standby',
            fencingToken: 0,
          });
          await node.waitUntilSettled();
        } else if (path === 'suspend') {
          clock.advanceWallOnly(30_000);
          node.onWakeFromSuspend(30_000);
          await node.waitUntilSettled();
        } else {
          await node.stop();
        }

        // Terminal 'fenced' state with drainFailure and ZERO yields for sPrimary!
        const snap = node.snapshot().find((s) => s.surfaceId === sPrimaryId);
        expect(snap?.state).toBe('fenced');
        expect(snap?.drainFailure).toBe(errMsg);
        expect(node.holdsSurface(sPrimaryId)).toBe(false);
        expect(stopCalls).toBe(1);
        expect(sent.filter((m) => m.type === 'yield' && m.surfaceId === sPrimaryId)).toEqual([]);

        // Subsequent heartbeats, yields, suspend-wakes, and ticks MUST NOT un-fence, announce, or call gate.start() again!
        sent.length = 0;
        if (path !== 'shutdown') {
          node.handleMessage({
            type: 'yield',
            nodeId: 'node-winner',
            version: '4.1.0',
            surfaceId: sPrimaryId,
            reason: 'shutdown',
            fencingToken: 1,
          });
          clock.advance(20_000);
          await node.waitUntilSettled();
          clock.advanceWallOnly(30_000);
          node.onWakeFromSuspend(30_000);
          clock.advance(10_000);
          await node.waitUntilSettled();

          expect(node.snapshot().find((s) => s.surfaceId === sPrimaryId)?.state).toBe('fenced');
          expect(node.snapshot().find((s) => s.surfaceId === sPrimaryId)?.drainFailure).toBe(errMsg);
          expect(startCalls).toBe(1);
          expect(sent.filter((m) => m.surfaceId === sPrimaryId)).toEqual([]);
        }

        // Calling stop() on a node with a fenced surface settles cleanly WITHOUT un-fencing or double-stopping!
        await node.stop();
        const postStopSnap = node.snapshot().find((s) => s.surfaceId === sPrimaryId);
        expect(postStopSnap?.state).toBe('fenced');
        expect(postStopSnap?.drainFailure).toBe(errMsg);
        expect(stopCalls).toBe(1);
        expect(startCalls).toBe(1);
        expect(sent.filter((m) => m.type === 'yield' && m.surfaceId === sPrimaryId)).toEqual([]);
      } finally {
        await node.stop();
      }
    }
  });

  test('ClusterGroupRuntime.handleIncomingRaw rejects symmetric envelopes where env.senderId !== fromPeerId BEFORE mutating target replay window, election state, or snapshot quota', async () => {
    const clock = new FakeClusterClock(1_763_200_000_000);
    const ctx = await setupThreeNodeMemoryCluster(clock);
    try {
      // Establish a surface gate on nodeA so we can prove spoofed election frames don't perturb it
      const surface = telegramSurface('888111:ignored');
      const surfaceId = surfaceIdFor(surface);
      ctx.nodeA.registerGate({ id: 'gate-a', surface, start: async () => {}, stop: async () => {} });
      clock.advance(10_000);
      await ctx.nodeA.waitUntilSettled();
      expect(ctx.nodeA.getStatus().elections.find((e) => e.surfaceId === surfaceId)?.state).toBe('holding');

      // Compromised Peer B has the shared symmetric group key
      const matB = JSON.parse(ctx.storeB.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as {
        keyEpochs: Array<{ gen: number; keyBase64Url: string; createdAt: number }>;
      };
      const compromisedBKeyring = new ClusterKeyring(matB.keyEpochs);
      const receivedAtA: ClusterEnvelope[] = [];
      const offA = ctx.nodeA.onEnvelope((env) => receivedAtA.push(env));

      // Attach a direct sender for 'node-b' on the memory mesh (simulating Peer B's authenticated transport channel)
      const spoofFromB = ctx.mesh.attach('node-b');
      try {
        const rej0 = ctx.nodeA.getTelemetry().rejectedFrames;
        const acc0 = ctx.nodeA.getTelemetry().acceptedFrames;

        // 1. Peer B crafts a valid group-key symmetric config.delta impersonating 'node-c'
        //    with a seq far above node-c's real high-water mark (+50_000 > 4096 window) and a known nonce
        //    to try to lock out node-c's replay window!
        const baseSeq = Math.floor(clock.now()) * 1000;
        const poisonedSeq = baseSeq + 50_000;
        const sharedNonce = 'reused-nonce-check-1';
        const forgedConfigDelta = compromisedBKeyring.seal({
          groupId: ctx.groupId,
          senderId: 'node-c',
          kind: 'config.delta',
          payload: {
            entries: {
              'automation.impersonated': {
                path: 'automation.impersonated',
                revision: 1,
                origin: 'node-c',
                deleted: false,
                value: 'evil',
                updatedAt: clock.now(),
              },
            },
          },
          nowMs: clock.now(),
          seq: poisonedSeq,
          nonce: sharedNonce,
        });
        spoofFromB.send('node-a', JSON.stringify(forgedConfigDelta));

        expect(ctx.nodeA.getTelemetry().rejectedFrames).toBe(rej0 + 1);
        expect(ctx.nodeA.getTelemetry().acceptedFrames).toBe(acc0);
        expect(ctx.nodeA.getTelemetry().lastRejectionReason).toMatch(/does not match transport peer/i);
        expect(ctx.nodeA.getConfigReplica().entries['automation.impersonated']).toBeUndefined();

        // 2. Peer B crafts a valid group-key symmetric election announce impersonating 'node-c' at v9.9.9
        //    to try to preempt nodeA!
        const forgedElection = compromisedBKeyring.seal({
          groupId: ctx.groupId,
          senderId: 'node-c',
          kind: 'election',
          payload: {
            type: 'announce',
            nodeId: 'node-c',
            version: '9.9.9',
            surfaceId,
            holdings: 0,
            state: 'holding',
            fencingToken: 999,
          } satisfies ElectionMessage,
          nowMs: clock.now(),
          seq: poisonedSeq + 1,
        });
        spoofFromB.send('node-a', JSON.stringify(forgedElection));
        await ctx.nodeA.waitUntilSettled();

        expect(ctx.nodeA.getTelemetry().rejectedFrames).toBe(rej0 + 2);
        expect(ctx.nodeA.getTelemetry().lastRejectionReason).toMatch(/does not match transport peer/i);
        // Node A MUST still hold the surface and NOT be preempted or fenced!
        expect(ctx.nodeA.getStatus().elections.find((e) => e.surfaceId === surfaceId)?.state).toBe('holding');

        // 3. Peer B floods 10 spoofed multi-chunk snapshot starts impersonating 'node-c'
        //    to try to exhaust 'node-c''s per-sender active snapshot transfer quota!
        for (let i = 0; i < 10; i += 1) {
          const forgedSnap = compromisedBKeyring.seal({
            groupId: ctx.groupId,
            senderId: 'node-c',
            kind: 'config.snapshot.chunk',
            payload: {
              transferId: `spoof-quota-${i}`,
              senderId: 'node-c',
              epoch: 1,
              index: 0,
              totalChunks: 2,
              sha256: '0'.repeat(64),
              dataBase64: Buffer.from('{"entries":{}}').toString('base64'),
            },
            nowMs: clock.now(),
            seq: poisonedSeq + 10 + i,
          });
          spoofFromB.send('node-a', JSON.stringify(forgedSnap));
        }
        expect(ctx.nodeA.getTelemetry().rejectedFrames).toBe(rej0 + 12);
        expect(receivedAtA).toEqual([]);

        // 4. Prove 'node-c''s replay window AND snapshot quota were COMPLETELY UNTOUCHED!
        //    First, legitimate node-c sends a normal replicated config via its real keyring (far below poisonedSeq!) -> ACCEPTED!
        ctx.nodeC.setReplicatedConfig('automation.legitC', 'genuine');
        expect(ctx.nodeA.getConfigReplica().entries['automation.legitC']?.value).toBe('genuine');

        //    Second, prove legitimate node-c snapshot transfer succeeds cleanly (quota was NOT exhausted by Peer B!).
        //    Partition node-c during setReplicatedConfig, also from node-b, which would pass it on, so that
        //    automation.legitSnapshotC arrives ONLY via snapshot transfer!
        ctx.mesh.setPartition('node-a', 'node-c', true);
        ctx.mesh.setPartition('node-b', 'node-c', true);
        ctx.nodeC.setReplicatedConfig('automation.legitSnapshotC', 'snap-ok');
        expect(ctx.nodeA.getConfigReplica().entries['automation.legitSnapshotC']).toBeUndefined();
        ctx.mesh.setPartition('node-a', 'node-c', false);
        ctx.mesh.setPartition('node-b', 'node-c', false);
        const chunksSent = ctx.nodeC.sendConfigSnapshot('node-a', 1);
        expect(chunksSent).toBeGreaterThanOrEqual(1);
        expect(ctx.nodeA.getConfigReplica().entries['automation.legitSnapshotC']?.value).toBe('snap-ok');

        //    Third, prove even the exact nonce Peer B tried to burn (sharedNonce) was NOT recorded in node-c's replay cache!
        const matC = JSON.parse(ctx.storeC.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as {
          keyEpochs: Array<{ gen: number; keyBase64Url: string; createdAt: number }>;
        };
        const legitCKeyring = new ClusterKeyring(matC.keyEpochs);
        const legitFromC = ctx.mesh.attach('node-c');
        try {
          const legitNonceReuse = legitCKeyring.seal({
            groupId: ctx.groupId,
            senderId: 'node-c',
            kind: 'config.delta',
            payload: {
              entries: {
                'automation.legitCNonce': {
                  path: 'automation.legitCNonce',
                  revision: 1,
                  origin: 'node-c',
                  deleted: false,
                  value: 'nonce-untouched',
                  updatedAt: clock.now(),
                },
              },
            },
            nowMs: clock.now(),
            seq: baseSeq + 500, // still far below poisonedSeq (baseSeq + 50_000)!
            nonce: sharedNonce, // exact same nonce Peer B tried to burn!
          });
          legitFromC.send('node-a', JSON.stringify(legitNonceReuse));
        } finally {
          legitFromC.close();
        }
        expect(ctx.nodeA.getConfigReplica().entries['automation.legitCNonce']?.value).toBe('nonce-untouched');
      } finally {
        spoofFromB.close();
        offA();
      }
    } finally {
      await ctx.cleanup();
    }
  });

  test('WsMeshTransport enforces verifiedPeerId === env.senderId on authenticated loopback WebSocket links', async () => {
    const clock = new FakeClusterClock(1_763_250_000_000);
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const dbC = new Database(':memory:');
    const storeB = createEphemeralClusterSecretStore();
    const meshA = new WsMeshTransport();
    const meshB = new WsMeshTransport();
    const meshC = new WsMeshTransport();
    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', label: 'A', version: '4.0.0', clock, transport: meshA });
    const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', label: 'B', version: '4.0.0', clock, secretStore: storeB, transport: meshB });
    const nodeC = new ClusterGroupRuntime({ db: dbC, nodeId: 'node-c', label: 'C', version: '4.0.0', clock, transport: meshC });

    try {
      const infoA = meshA.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-a' });
      const created = await nodeA.createGroup({ name: 'WS Spoof Guard' });

      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysB.identityPublicPem, agreementPublicPem: keysB.agreementPublicPem },
        joinKey: created.joinKey,
      });
      if (!admitB.ok) throw new Error(admitB.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      const keysC = generateNodeKeyBundle();
      const admitC = await nodeA.admitMember({
        candidateNodeId: 'node-c',
        candidateLabel: 'C',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysC.identityPublicPem, agreementPublicPem: keysC.agreementPublicPem },
        joinKey: created.joinKey,
      });
      if (!admitC.ok) throw new Error(admitC.reason);
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);

      const bAuthedAtA = waitForPeerAuthenticated(meshA, 'node-b');
      const cAuthedAtA = waitForPeerAuthenticated(meshA, 'node-c');
      await meshB.connectPeer({ peerId: 'node-a', url: infoA.url }, { localNodeId: 'node-b' });
      await meshC.connectPeer({ peerId: 'node-a', url: infoA.url }, { localNodeId: 'node-c' });
      await Promise.all([bAuthedAtA, cAuthedAtA]);

      // Compromised Peer B sends a valid group-key envelope claiming senderId: 'node-c' over its authenticated WS link!
      const matB = JSON.parse(storeB.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as {
        keyEpochs: Array<{ gen: number; keyBase64Url: string; createdAt: number }>;
      };
      const forgedRing = new ClusterKeyring(matB.keyEpochs);
      const forgedOverWs = forgedRing.seal({
        groupId: created.groupId,
        senderId: 'node-c',
        kind: 'custom.spoof',
        payload: { forged: true },
        nowMs: clock.now(),
        seq: Math.floor(clock.now()) * 1000 + 50_000,
      });

      const rejBefore = nodeA.getTelemetry().rejectedFrames;
      const aRejectedSpoof = waitForCondition(meshA, () => nodeA.getTelemetry().rejectedFrames > rejBefore);
      meshB.send('node-a', JSON.stringify(forgedOverWs));
      await aRejectedSpoof;
      expect(nodeA.getTelemetry().lastRejectionReason).toMatch(/does not match transport peer "node-b"/i);

      // Legitimate Node C can still send envelopes cleanly over its own authenticated WS link (replay window intact!)
      const aGotLegitC = waitForEnvelope(nodeA, (e) => e.kind === 'custom.legit_c' && e.senderId === 'node-c');
      nodeC.sendEnvelope('custom.legit_c', { ok: true }, 'node-a');
      const env = await aGotLegitC;
      expect(env.payload).toEqual({ ok: true });
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      await nodeC.dispose();
      meshA.dispose();
      meshB.dispose();
      meshC.dispose();
      dbA.close();
      dbB.close();
      dbC.close();
    }
  });

  test('WsMeshTransport outbound socket to newly-discovered peer completes Ed25519 auth via mesh.hello after authority.signed delta adds peer', async () => {
    const clock = new FakeClusterClock(1_763_300_000_000);
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const dbC = new Database(':memory:');
    const meshA = new WsMeshTransport();
    const meshB = new WsMeshTransport();
    const meshC = new WsMeshTransport();

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      label: 'Alpha',
      version: '4.0.0',
      clock,
      transport: meshA,
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      label: 'Beta',
      version: '4.0.0',
      clock,
      transport: meshB,
    });
    const nodeC = new ClusterGroupRuntime({
      db: dbC,
      nodeId: 'node-c',
      label: 'Gamma',
      version: '4.0.0',
      clock,
      transport: meshC,
    });

    try {
      const infoC = meshC.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-c' });

      // 1. Node A creates group and admits Node B; Node B joins (Node B knows only A and B)
      const created = await nodeA.createGroup({ name: 'R4 Outbound Auth' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'Beta',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysB.identityPublicPem, agreementPublicPem: keysB.agreementPublicPem },
        joinKey: created.joinKey,
      });
      if (!admitB.ok) throw new Error(admitB.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      // 2. Node A admits Node C and Node C joins (Node C is already in group and knows B,
      //    so Node C will NOT trigger any future rechallengeUnauthenticatedPeers() on its own!)
      //    Crucially, Node B has NOT yet received Node A's authority.signed delta adding Node C!
      const keysC = generateNodeKeyBundle();
      const admitC = await nodeA.admitMember({
        candidateNodeId: 'node-c',
        candidateLabel: 'Gamma',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysC.identityPublicPem, agreementPublicPem: keysC.agreementPublicPem },
        joinKey: created.joinKey,
      });
      if (!admitC.ok) throw new Error(admitC.reason);
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);
      expect(nodeB.listMembers().some((m) => m.nodeId === 'node-c')).toBe(false);

      // 3. Node B dials OUTBOUND to Node C BEFORE receiving Node A's authority.signed delta adding Node C!
      //    Node C immediately sends mesh.challenge on socket open; Node B rejects it because node-c is unknown to B!
      const bRejectedInitialChallenge = waitForCondition(
        meshB,
        () => (nodeB.getTelemetry().lastRejectionReason ?? '').includes('node-c'),
      );
      await meshB.connectPeer({ peerId: 'node-c', url: infoC.url }, { localNodeId: 'node-b' });
      await bRejectedInitialChallenge;

      // Confirm auth has NOT completed yet (pre-fix this state deadlocked forever!)
      expect(meshC.authenticatedPeerIds()).not.toContain('node-b');
      expect(meshC.inboundConnectionCount()).toBe(1);

      // 4. Now Node B applies Node A's signed authority delta adding Node C:
      //    Node B sends mesh.hello -> Node C re-sends mesh.challenge -> Node B sends Ed25519 mesh.auth -> C authenticates B!
      const bAuthedAtC = waitForPeerAuthenticated(meshC, 'node-b');
      const applied = nodeB.applySignedAuthorityDelta(admitC.bundle.authorityDelta);
      expect(applied.ok).toBe(true);
      await bAuthedAtC;
      expect(meshC.authenticatedPeerIds()).toContain('node-b');

      // 5. Bidirectional symmetric envelopes between Node B and Node C now succeed cleanly!
      const cGotFromB = waitForEnvelope(nodeC, (e) => e.kind === 'custom.b_to_c');
      const bGotFromC = waitForEnvelope(nodeB, (e) => e.kind === 'custom.c_to_b');
      nodeB.sendEnvelope('custom.b_to_c', { hello: 'from-b' }, 'node-c');
      nodeC.sendEnvelope('custom.c_to_b', { hello: 'from-c' }, 'node-b');
      const [envAtC, envAtB] = await Promise.all([cGotFromB, bGotFromC]);
      expect(envAtC.senderId).toBe('node-b');
      expect(envAtC.payload).toEqual({ hello: 'from-b' });
      expect(envAtB.senderId).toBe('node-c');
      expect(envAtB.payload).toEqual({ hello: 'from-c' });
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      await nodeC.dispose();
      meshA.dispose();
      meshB.dispose();
      meshC.dispose();
      dbA.close();
      dbB.close();
      dbC.close();
    }
  });
});
