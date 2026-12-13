import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import {
  AUTHORITY_SEAL_CONTEXT,
  authorityEntryKey,
  buildSignedAuthorityDelta,
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  ClusterGroupRuntime,
  ClusterKeyring,
  CONFIG_SECRET_SEAL_CONTEXT,
  ConfigSnapshotTransfers,
  createEphemeralClusterSecretStore,
  ElectionNode,
  FakeClusterClock,
  generateNodeKeyBundle,
  generateSymmetricGroupKey,
  isReplicableConfigSecretKey,
  isValidConfigSnapshotChunk,
  isValidElectionMessage,
  MemoryClusterMesh,
  sealForMember,
  SNAPSHOT_MAX_PENDING_PER_SENDER,
  SNAPSHOT_MAX_PENDING_TRANSFERS,
  surfaceIdFor,
  telegramSurface,
  WsMeshTransport,
  type ClusterConsumerGate,
  type ClusterEnvelope,
  type ConfigSnapshotChunk,
  type ElectionMessage,
  type SignedAuthorityDelta,
  type WsLikeSocket,
} from './index.ts';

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
  readonly keysB: ReturnType<typeof generateNodeKeyBundle>;
  readonly keysC: ReturnType<typeof generateNodeKeyBundle>;
  readonly admitCDelta: SignedAuthorityDelta;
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

  const created = await nodeA.createGroup({ name: 'R2 Cluster' });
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
    keysB,
    keysC,
    admitCDelta: admitC.bundle.authorityDelta,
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

describe('mod-cluster Milestone J R2 Burn-Down regression suite', () => {
  test('[P0-1] ClusterKeyring.installKey blocks downgrades/un-revocation & replayed authority.signed delta cannot revive evicted key epoch', async () => {
    // 1. Direct ClusterKeyring invariants
    const k1 = generateSymmetricGroupKey();
    const k2 = generateSymmetricGroupKey();
    const k3 = generateSymmetricGroupKey();
    const ring = new ClusterKeyring([{ gen: 1, keyBase64Url: k1, createdAt: 1000 }], { graceWindowMs: 10_000 });
    ring.installKey(2, k2, 2000, { revokePrevious: true });
    expect(ring.getCurrentGeneration()).toBe(2);
    expect(ring.listKeys().find((k) => k.gen === 1)?.revoked).toBe(true);
    expect(ring.listKeys().find((k) => k.gen === 1)?.rotatedOutAt).toBe(2000);

    // Reinstalling revoked gen 1 or equal gen 2 MUST throw and NEVER clear revoked / rotatedOutAt
    expect(() => ring.installKey(1, k1, 3000)).toThrow(/revoked|Cannot install/i);
    expect(() => ring.installKey(2, k2, 3000)).toThrow(/Cannot install/i);
    expect(ring.listKeys().find((k) => k.gen === 1)?.revoked).toBe(true);
    expect(ring.listKeys().find((k) => k.gen === 1)?.rotatedOutAt).toBe(2000);

    // Startup bootstrap preserves revoked & rotatedOutAt flags from persisted epochs
    const restored = new ClusterKeyring(ring.listKeys(), { graceWindowMs: 10_000 });
    expect(restored.getCurrentGeneration()).toBe(2);
    expect(restored.listKeys().find((k) => k.gen === 1)?.revoked).toBe(true);
    expect(restored.listKeys().find((k) => k.gen === 1)?.rotatedOutAt).toBe(2000);
    expect(() => restored.installKey(1, k1, 4000)).toThrow(/revoked|Cannot install/i);
    restored.installKey(3, k3, 5000);
    expect(restored.getCurrentGeneration()).toBe(3);

    // 2. End-to-end evicted member replay exploit blocked on BOTH nodeA (self-replay) and nodeB (revoked key-epoch)
    const clock = new FakeClusterClock(1_761_000_000_000);
    const ctx = await setupThreeNodeMemoryCluster(clock);
    try {
      const capturedGen1Delta = ctx.admitCDelta;
      const matCBefore = JSON.parse(ctx.storeC.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as {
        keyEpochs: Array<{ gen: number; keyBase64Url: string; createdAt: number }>;
      };
      const stolenGen1Key = matCBefore.keyEpochs.find((e) => e.gen === 1)!;
      expect(stolenGen1Key).toBeDefined();

      // Evict nodeC -> rotates to gen 2 with revokePrevious: true AND revokes key-epoch:1 in AuthorityDocument
      const evict = ctx.nodeA.forgetMember('node-c', 'compromised');
      expect(evict.ok).toBe(true);
      expect(evict.keyGeneration).toBe(2);
      expect(ctx.nodeA.isAuthorityRevoked('key-epoch', '1')).toBe(true);
      expect(ctx.nodeB.isAuthorityRevoked('key-epoch', '1')).toBe(true);
      expect(ctx.nodeB.getStatus().keyGeneration).toBe(2);

      // Evicted nodeC replays captured gen-1 delta to nodeA (self-replay) and nodeB
      const replayAtA = ctx.nodeA.applySignedAuthorityDelta(capturedGen1Delta);
      expect(replayAtA.ok).toBe(false);
      expect(replayAtA.reason).toMatch(/self-replayed/i);

      const replayAtB = ctx.nodeB.applySignedAuthorityDelta(capturedGen1Delta);
      expect(replayAtB.ok).toBe(false);
      expect(replayAtB.reason).toMatch(/revoked|key-epoch/i);

      // Evicted nodeC crafts a forged gen-1 envelope spoofing active member `node-b` using shared K1
      const forgedKeyring = new ClusterKeyring([stolenGen1Key]);
      const forgedDelta = forgedKeyring.seal({
        groupId: ctx.groupId,
        senderId: 'node-b',
        kind: 'config.delta',
        payload: {
          entries: {
            'automation.hijacked': {
              path: 'automation.hijacked',
              revision: 99,
              origin: 'node-b',
              deleted: false,
              value: true,
              updatedAt: clock.now(),
            },
          },
        },
        nowMs: clock.now(),
      });

      const rejBeforeA = ctx.nodeA.getTelemetry().rejectedFrames;
      const attackerTx = ctx.mesh.attach('node-c-replay');
      attackerTx.send('node-a', JSON.stringify(forgedDelta));
      attackerTx.close();

      expect(ctx.nodeA.getTelemetry().rejectedFrames).toBeGreaterThan(rejBeforeA);
      expect(ctx.nodeA.getTelemetry().lastRejectionReason).toMatch(/revoked/i);
      expect(ctx.nodeA.getConfigReplica().entries['automation.hijacked']).toBeUndefined();

      // Sibling check: non-eviction rotateKeys({ revokePrevious: true }) also revokes prior key-epoch in authority + peer keyring
      const rotRevoke = await ctx.nodeA.rotateKeys({ revokePrevious: true });
      expect(rotRevoke.keyGeneration).toBe(3);
      expect(ctx.nodeA.isAuthorityRevoked('key-epoch', '2')).toBe(true);
      expect(ctx.nodeB.isAuthorityRevoked('key-epoch', '2')).toBe(true);
      const matB = JSON.parse(ctx.storeB.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as {
        keyEpochs: Array<{ gen: number; revoked?: boolean }>;
      };
      expect(matB.keyEpochs.find((e) => e.gen === 2)?.revoked).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  });

  test('[P0-2] Join-key rotation seals & syncs joinVerifier to active peers; old join key rejected on peers; admitMember fails closed on desync', async () => {
    const clock = new FakeClusterClock(1_761_100_000_000);
    const ctx = await setupThreeNodeMemoryCluster(clock);
    try {
      // Evict nodeC, then rotate join key on nodeA
      expect(ctx.nodeA.forgetMember('node-c', 'evicted').ok).toBe(true);
      const rotated = await ctx.nodeA.rotateKeys({ rotateJoinKey: true });
      expect(rotated.newJoinKey).toBeDefined();
      expect(rotated.newJoinKey).not.toBe(ctx.joinKey);

      // Verify BOTH joinKeyFingerprint AND joinVerifier synced atomically to peer nodeB
      const matA = JSON.parse(ctx.storeA.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as {
        joinKeyFingerprint: string;
        joinVerifier: string;
      };
      const matB = JSON.parse(ctx.storeB.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as {
        joinKeyFingerprint: string;
        joinVerifier: string;
      };
      const matC = JSON.parse(ctx.storeC.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as {
        joinKeyFingerprint: string;
        joinVerifier: string;
      };
      expect(matB.joinKeyFingerprint).toBe(matA.joinKeyFingerprint);
      expect(matB.joinVerifier).toBe(matA.joinVerifier);
      // Evicted nodeC did NOT receive the rotated joinVerifier
      expect(matC.joinVerifier).not.toBe(matA.joinVerifier);
      expect(rotated.authorityDelta.sealedKeyEpochs?.['node-c']).toBeUndefined();

      // Evicted nodeC attempts to rejoin via peer nodeB using the OLD join key -> MUST BE REJECTED!
      const freshKeys = generateNodeKeyBundle();
      const staleAttemptOnB = await ctx.nodeB.admitMember({
        candidateNodeId: 'node-c',
        candidateLabel: 'Gamma Stale',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: freshKeys.identityPublicPem,
          agreementPublicPem: freshKeys.agreementPublicPem,
        },
        joinKey: ctx.joinKey,
      });
      expect(staleAttemptOnB.ok).toBe(false);
      if (!staleAttemptOnB.ok) expect(staleAttemptOnB.code).toBe('BAD_JOIN_KEY');

      // Rejoining via peer nodeB with the NEW rotated join key succeeds!
      const validAttemptOnB = await ctx.nodeB.admitMember({
        candidateNodeId: 'node-c',
        candidateLabel: 'Gamma Fresh',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: freshKeys.identityPublicPem,
          agreementPublicPem: freshKeys.agreementPublicPem,
        },
        joinKey: rotated.newJoinKey!,
      });
      expect(validAttemptOnB.ok).toBe(true);

      // Simulate a peer seeing a newer joinKeyFingerprint WITHOUT a matching sealed joinVerifier:
      // nodeB MUST NOT overwrite joinVerifier with a mismatched verifier and MUST fail closed in admitMember!
      const keysAFromStore = JSON.parse(ctx.storeA.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as {
        nodeKeys: { identityPrivatePem: string };
      };
      const currentDocA = ctx.nodeA.getAuthorityDocument()!;
      const groupEntryA = currentDocA.entries[authorityEntryKey('group', ctx.groupId)]!;
      const futureFp = createHash('sha256').update('future-verifier-not-delivered-yet').digest('hex').slice(0, 16);
      const desyncedGroupEntry = {
        ...groupEntryA,
        revision: groupEntryA.revision + 1,
        origin: 'node-a',
        state: { ...groupEntryA.state, joinKeyFingerprint: futureFp },
      };
      const fpOnlyDelta = buildSignedAuthorityDelta({
        groupId: ctx.groupId,
        senderNodeId: 'node-a',
        senderIdentityPrivatePem: keysAFromStore.nodeKeys.identityPrivatePem,
        entries: [desyncedGroupEntry],
        currentKeyEpoch: {
          gen: ctx.nodeA.getStatus().keyGeneration,
          keyBase64Url: (
            JSON.parse(ctx.storeA.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as {
              keyEpochs: Array<{ gen: number; keyBase64Url: string }>;
            }
          ).keyEpochs.find((e) => e.gen === ctx.nodeA.getStatus().keyGeneration)!.keyBase64Url,
          joinVerifier: 'wrong-verifier-does-not-match-futureFp',
        },
        activeMembers: [{ nodeId: 'node-b', agreementPublicPem: ctx.keysB.agreementPublicPem }],
      });
      expect(ctx.nodeB.applySignedAuthorityDelta(fpOnlyDelta).ok).toBe(true);

      // Mismatched verifier was NOT persisted into nodeB's vault, and admitMember fails closed!
      const matBDesynced = JSON.parse(ctx.storeB.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as {
        joinKeyFingerprint: string;
        joinVerifier: string;
      };
      expect(matBDesynced.joinKeyFingerprint).toBe(futureFp);
      expect(matBDesynced.joinVerifier).not.toBe('wrong-verifier-does-not-match-futureFp');

      const failClosedAdmit = await ctx.nodeB.admitMember({
        candidateNodeId: 'node-d',
        candidateLabel: 'Delta',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: freshKeys.identityPublicPem,
          agreementPublicPem: freshKeys.agreementPublicPem,
        },
        joinKey: rotated.newJoinKey!,
      });
      expect(failClosedAdmit.ok).toBe(false);
      if (!failClosedAdmit.ok) expect(failClosedAdmit.code).toBe('JOIN_VERIFIER_DESYNCED');

      // Sibling check: joinFromAdmissionBundle rejects mismatched joinVerifier vs joinKeyFingerprint
      if (validAttemptOnB.ok) {
        const dbD = new Database(':memory:');
        const nodeD = new ClusterGroupRuntime({ db: dbD, nodeId: 'node-d', clock });
        try {
          const badBundleRes = nodeD.joinFromAdmissionBundle({
            nodeKeys: freshKeys,
            bundle: {
              ...validAttemptOnB.bundle,
              joinVerifier: 'tampered-verifier-value',
            },
          });
          expect(badBundleRes.ok).toBe(false);
        } finally {
          await nodeD.dispose();
          dbD.close();
        }
      }
    } finally {
      await ctx.cleanup();
    }
  });

  test('[P2-1] Malformed config.snapshot.chunk & election payloads rejected cleanly, negative holdings cannot force yield, and pending map is bounded', async () => {
    const clock = new FakeClusterClock(1_761_200_000_000);
    const ctx = await setupThreeNodeMemoryCluster(clock);
    try {
      // 1. Direct validator & bounded pending map checks on ConfigSnapshotTransfers
      const receiver = new ConfigSnapshotTransfers(() => clock.now());
      const validSha = createHash('sha256').update('x').digest('hex');

      expect(isValidConfigSnapshotChunk({
        transferId: 't1',
        senderId: 'node-a',
        epoch: 1,
        index: 0,
        totalChunks: 1,
        sha256: validSha,
        dataBase64: Buffer.from('{"entries":{}}', 'utf8').toString('base64'),
      })).toBe(true);

      // Non-string dataBase64 / empty 0-byte chunk / bad sha256 / bad index rejected cleanly without throwing
      const badChunks: unknown[] = [
        null,
        { transferId: 't1', senderId: 'node-a', epoch: 1, index: 0, totalChunks: 1, sha256: validSha, dataBase64: 12345 },
        { transferId: 't2', senderId: 'node-a', epoch: 1, index: 0, totalChunks: 2, sha256: validSha, dataBase64: '' },
        { transferId: 't3', senderId: 'node-a', epoch: 1, index: 0, totalChunks: 1, sha256: 'not-a-sha256', dataBase64: 'YWJj' },
        { transferId: 't4', senderId: 'node-a', epoch: 1, index: 0, totalChunks: 1, sha256: validSha, dataBase64: '!!!bad-b64!!!' },
        { transferId: '', senderId: 'node-a', epoch: 1, index: 0, totalChunks: 1, sha256: validSha, dataBase64: 'YWJj' },
        { transferId: 't5', senderId: 'node-a', epoch: 1, index: -1, totalChunks: 1, sha256: validSha, dataBase64: 'YWJj' },
      ];
      for (const bad of badChunks) {
        expect(isValidConfigSnapshotChunk(bad)).toBe(false);
        const res = receiver.receiveChunk(bad as ConfigSnapshotChunk);
        expect(res.status).toBe('rejected');
      }
      expect(receiver.pendingCount()).toBe(0);

      // Per-sender pending transfer flood capped at SNAPSHOT_MAX_PENDING_PER_SENDER
      const oneByteB64 = Buffer.from('{', 'utf8').toString('base64');
      for (let i = 0; i < SNAPSHOT_MAX_PENDING_PER_SENDER + 20; i += 1) {
        const res = receiver.receiveChunk({
          transferId: `sender-flood-${i}`,
          senderId: 'noisy-peer',
          epoch: 1,
          index: 0,
          totalChunks: 2,
          sha256: validSha,
          dataBase64: oneByteB64,
        });
        if (i < SNAPSHOT_MAX_PENDING_PER_SENDER) {
          expect(res.status).toBe('pending');
        } else {
          expect(res.status).toBe('rejected');
        }
      }
      expect(receiver.pendingCount()).toBe(SNAPSHOT_MAX_PENDING_PER_SENDER);

      // Multi-sender global pending transfer flood capped at SNAPSHOT_MAX_PENDING_TRANSFERS
      for (let s = 0; s < SNAPSHOT_MAX_PENDING_TRANSFERS + 20; s += 1) {
        receiver.receiveChunk({
          transferId: `global-tx-${s}`,
          senderId: `peer-${s}`,
          epoch: 1,
          index: 0,
          totalChunks: 2,
          sha256: validSha,
          dataBase64: oneByteB64,
        });
      }
      expect(receiver.pendingCount()).toBeLessThanOrEqual(SNAPSHOT_MAX_PENDING_TRANSFERS);

      // 2. Wire-level malformed config.snapshot.chunk & election frames rejected cleanly without throwing
      const rejBeforeB = ctx.nodeB.getTelemetry().rejectedFrames;
      expect(() =>
        ctx.nodeA.sendEnvelope('config.snapshot.chunk', {
          transferId: 'bad-wire-1',
          senderId: 'node-a',
          epoch: 1,
          index: 0,
          totalChunks: 1,
          sha256: validSha,
          dataBase64: 99999,
        }),
      ).not.toThrow();
      expect(() =>
        ctx.nodeA.sendEnvelope('election', {
          type: 'announce',
          nodeId: 'node-a',
          version: 42, // non-string version would have crashed parseVersion!
          surfaceId: surfaceIdFor(telegramSurface('111:ignored')),
          holdings: 0,
          state: 'standby',
        }),
      ).not.toThrow();
      expect(() =>
        ctx.nodeA.sendEnvelope('election', {
          type: 'announce',
          nodeId: 'node-a',
          version: '4.0.0',
          surfaceId: surfaceIdFor(telegramSurface('111:ignored')),
          holdings: -100, // negative holdings spoofing
          state: 'standby',
        }),
      ).not.toThrow();
      expect(ctx.nodeB.getTelemetry().rejectedFrames).toBeGreaterThanOrEqual(rejBeforeB + 3);

      // 3. Direct ElectionNode negative-holdings & malformed payload defense (leader MUST NOT yield!)
      const eClock = new FakeClusterClock(1_761_300_000_000);
      const sent: ElectionMessage[] = [];
      const surface = telegramSurface('222333:ignored');
      const surfaceId = surfaceIdFor(surface);
      const gate: ClusterConsumerGate = {
        id: 'leader-gate',
        surface,
        start: async () => {},
        stop: async () => {},
      };
      const leader = new ElectionNode({
        nodeId: 'leader-a',
        version: '4.0.0',
        clock: eClock,
        send: (m) => sent.push(m),
        timing: { heartbeatIntervalMs: 1_000, peerTimeoutMs: 5_000, contestWindowMs: 2_000 },
      });
      try {
        leader.registerGate(gate);
        leader.start();
        eClock.advance(3_000);
        await leader.waitUntilSettled();
        expect(leader.holdsSurface(surfaceId)).toBe(true);

        const malformedElections: unknown[] = [
          { type: 'announce', nodeId: 'peer-evil', version: '4.0.0', surfaceId, holdings: -100, state: 'standby' },
          { type: 'announce', nodeId: 'peer-evil', version: '4.0.0', surfaceId, holdings: Number.NaN, state: 'standby' },
          { type: 'announce', nodeId: 'peer-evil', version: '4.0.0', surfaceId, holdings: Number.POSITIVE_INFINITY, state: 'standby' },
          { type: 'announce', nodeId: 'peer-evil', version: '4.0.0', surfaceId, holdings: 1.5, state: 'standby' },
          { type: 'announce', nodeId: 'peer-evil', version: 400, surfaceId, holdings: 0, state: 'standby' },
          { type: 'announce', nodeId: 'peer-evil', version: '4.0.0', surfaceId: 'not-hex', holdings: 0, state: 'standby' },
          { type: 'announce', nodeId: 'peer-evil', version: '4.0.0', surfaceId, holdings: 0, state: 'bogus' },
          { type: 'yield', nodeId: 'peer-evil', version: '4.0.0', surfaceId, reason: 'bogus' },
        ];
        for (const badMsg of malformedElections) {
          expect(isValidElectionMessage(badMsg)).toBe(false);
          expect(() => leader.handleMessage(badMsg as ElectionMessage)).not.toThrow();
        }
        await leader.waitUntilSettled();
        // Leader still holds the surface and sent ZERO yield messages!
        expect(leader.holdsSurface(surfaceId)).toBe(true);
        expect(sent.some((m) => m.type === 'yield')).toBe(false);
      } finally {
        await leader.stop();
      }
    } finally {
      await ctx.cleanup();
    }
  });

  test('[P2-2] Unauthenticated WsMeshTransport sockets receive ZERO authority.signed broadcasts, sensitive entries are X25519-sealed, and throwing ws.send never aborts broadcast loop', async () => {
    // 1. Throwing ws.send on one peer does NOT abort delivery to healthy peers
    const healthyReceived: string[] = [];
    let brokenClosed = false;
    const brokenSocket: WsLikeSocket = {
      readyState: 1,
      send: () => {
        throw new Error('EPIPE simulated broken pipe');
      },
      close: () => {
        brokenClosed = true;
      },
      addEventListener: () => {},
    };
    const healthySocket: WsLikeSocket = {
      readyState: 1,
      send: (data) => {
        healthyReceived.push(data);
      },
      close: () => {},
      addEventListener: () => {},
    };
    const faultTransport = new WsMeshTransport((url) =>
      url.includes('broken') ? brokenSocket : healthySocket,
    );
    try {
      await faultTransport.connectPeer({ peerId: 'peer-broken', url: 'ws://127.0.0.1:9001/broken' });
      await faultTransport.connectPeer({ peerId: 'peer-healthy', url: 'ws://127.0.0.1:9002/healthy' });
      expect(faultTransport.outboundConnectionCount()).toBe(2);

      expect(() => faultTransport.send('*', '{"kind":"test","seq":1}')).not.toThrow();
      expect(brokenClosed).toBe(true);
      expect(faultTransport.outboundConnectionCount()).toBe(1);
      expect(healthyReceived).toEqual(['{"kind":"test","seq":1}']);
    } finally {
      faultTransport.dispose();
    }

    // 2. Real loopback WebSocket mesh: unauthenticated inbound socket receives ZERO authority.signed / group frames,
    //    and sensitive authority entries are X25519-sealed under AUTHORITY_SEAL_CONTEXT
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const clock = new FakeClusterClock(1_761_400_000_000);
    const meshA = new WsMeshTransport();
    const meshB = new WsMeshTransport();
    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', label: 'A', version: '4.0.0', clock, transport: meshA });
    const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', label: 'B', version: '4.0.0', clock, transport: meshB });
    let eavesdropWs: WebSocket | null = null;
    try {
      const infoA = meshA.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-a' });
      await meshB.connectPeer({ peerId: 'node-a', url: infoA.url }, { localNodeId: 'node-b' });

      const created = await nodeA.createGroup({ name: 'Sealed Authority Cluster' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      if (!admitB.ok) throw new Error(`admitB failed: ${admitB.reason}`);

      const bAuthed = waitForPeerAuthenticated(meshA, 'node-b');
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);
      await bAuthed;

      // Unauthenticated attacker connects claiming `?peerId=node-b`
      const eavesdropFrames: string[] = [];
      eavesdropWs = new WebSocket(`${infoA.url}?peerId=node-b`);
      const challengeReceived = new Promise<void>((resolve, reject) => {
        eavesdropWs!.addEventListener('message', (ev) => {
          const text = typeof ev.data === 'string' ? ev.data : '';
          eavesdropFrames.push(text);
          if (text.includes('mesh.challenge')) resolve();
        });
        eavesdropWs!.addEventListener('error', () => reject(new Error('eavesdrop ws error')));
      });
      await challengeReceived;

      // Attacker sends forged mesh.auth with wrong signature -> MUST stay unauthenticated
      eavesdropWs.send(
        JSON.stringify({
          kind: 'mesh.auth',
          groupId: created.groupId,
          nodeId: 'node-b',
          targetNodeId: 'node-a',
          challenge: 'wrong-challenge-value',
          ts: clock.now(),
          signature: 'forged_sig',
        }),
      );

      // Capture raw authority.signed frames arriving at legitimate authenticated peer nodeB
      const wireAuthorityFramesAtB: string[] = [];
      const stopCaptureB = meshB.onMessage((_from, raw) => {
        if (raw.includes('"authority.signed"')) wireAuthorityFramesAtB.push(raw);
      });

      const sensitiveMarker = 'SENSITIVE_PUSH_ENDPOINT_SECRET_88219';
      const bGotPushEndpoint = waitForCondition(
        meshB,
        () => nodeB.getAuthorityDocument()?.entries[authorityEntryKey('push-endpoint', 'pe-1')] !== undefined,
      );
      nodeA.mutateAuthority({
        action: 'issue',
        kind: 'push-endpoint',
        id: 'pe-1',
        state: { endpointUrl: `https://push.example.test/${sensitiveMarker}` },
      });
      await bGotPushEndpoint;

      // Also broadcast an encrypted envelope and wait for B to receive it (ensures any leaked frames would have arrived)
      const pingAtB = waitForEnvelope(nodeB, (e) => e.kind === 'custom.probe');
      nodeA.sendEnvelope('custom.probe', { secret: 'GROUP_ONLY_PROBE' });
      await pingAtB;
      stopCaptureB();

      // Legitimate peer B decrypted and merged the sensitive push-endpoint entry!
      const syncedEntry = nodeB.getAuthorityDocument()?.entries[authorityEntryKey('push-endpoint', 'pe-1')];
      expect(syncedEntry?.state.endpointUrl).toBe(`https://push.example.test/${sensitiveMarker}`);

      // Raw authority.signed wire frame at B has ZERO plaintext sensitive entries and uses AUTHORITY_SEAL_CONTEXT
      expect(wireAuthorityFramesAtB.length).toBeGreaterThanOrEqual(1);
      const latestAuthWire = wireAuthorityFramesAtB[wireAuthorityFramesAtB.length - 1]!;
      expect(latestAuthWire).not.toContain(sensitiveMarker);
      expect(latestAuthWire).not.toContain('pe-1');
      const parsedWire = JSON.parse(latestAuthWire) as { delta: SignedAuthorityDelta };
      expect(parsedWire.delta.entries.every((e) => e.kind === 'group' || e.kind === 'member' || e.kind === 'key-epoch')).toBe(true);
      expect(parsedWire.delta.sealedEntries?.['node-b']?.context).toBe(AUTHORITY_SEAL_CONTEXT);

      // Unauthenticated eavesdropper received ZERO authority.signed frames and ZERO group envelopes!
      expect(meshA.authenticatedInboundCount()).toBe(1);
      expect(meshA.authenticatedPeerIds()).toEqual(['node-b']);
      expect(eavesdropFrames.some((f) => f.includes('authority.signed'))).toBe(false);
      expect(eavesdropFrames.some((f) => f.includes('encryptedPayload'))).toBe(false);
      expect(eavesdropFrames.some((f) => f.includes(sensitiveMarker))).toBe(false);
      expect(eavesdropFrames.every((f) => f.includes('mesh.challenge'))).toBe(true);
    } finally {
      eavesdropWs?.close();
      await nodeA.dispose();
      await nodeB.dispose();
      meshA.dispose();
      meshB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('[Sibling P1-4] push.* secret keys (including push.vapid.keypair) are disallowed from cluster secret replication', async () => {
    expect(isReplicableConfigSecretKey('push.vapid.keypair')).toBe(false);
    expect(isReplicableConfigSecretKey('PUSH.VAPID.KEYPAIR')).toBe(false);
    expect(isReplicableConfigSecretKey('push.fcm.key')).toBe(false);

    const clock = new FakeClusterClock(1_761_500_000_000);
    const ctx = await setupThreeNodeMemoryCluster(clock);
    try {
      ctx.storeB.set('push.vapid.keypair', 'local-node-b-vapid-keypair');
      expect(() => ctx.nodeA.replicateSecret('push.vapid.keypair', 'attacker-vapid-keypair')).toThrow(
        /not permitted/i,
      );

      // Forged raw config.secret envelope targeting push.vapid.keypair MUST be rejected on nodeB
      const rejBefore = ctx.nodeB.getTelemetry().rejectedFrames;
      ctx.nodeA.sendEnvelope(
        'config.secret',
        {
          secretKey: 'push.vapid.keypair',
          revision: 999,
          origin: 'node-a',
          sealedByMember: {
            'node-b': sealForMember(
              ctx.keysB.agreementPublicPem,
              JSON.stringify({
                secretKey: 'push.vapid.keypair',
                value: 'overwritten-vapid',
                revision: 999,
                origin: 'node-a',
              }),
              CONFIG_SECRET_SEAL_CONTEXT,
            ),
          },
        },
        'node-b',
      );
      expect(ctx.nodeB.getTelemetry().rejectedFrames).toBeGreaterThan(rejBefore);
      expect(ctx.storeB.get('push.vapid.keypair')).toBe('local-node-b-vapid-keypair');
    } finally {
      await ctx.cleanup();
    }
  });
});
