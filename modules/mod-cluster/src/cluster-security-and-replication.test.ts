import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext, RpcMethodRegistration } from '@goodvibes/contracts';
import {
  AUTHORITY_KINDS,
  authorityDigest,
  authorityHead,
  breakVectorTie,
  buildSignedAuthorityDelta,
  classifyConfigPath,
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  ClusterGroupRuntime,
  ClusterHoldingsLedger,
  ClusterKeyring,
  compareLamport,
  compareNodeRank,
  compareSpreadRank,
  compareStableRank,
  compareVectorClocks,
  compareVersions,
  computeNodeRankScore,
  ConfigSnapshotTransfers,
  createClusterModule,
  createEphemeralClusterSecretStore,
  decryptGroupPayload,
  detectAuthorityRollbacks,
  ElectionNode,
  encodeConfigSnapshotChunks,
  encryptGroupPayload,
  FakeClusterClock,
  filterConfigForReplication,
  generateGroupId,
  generateNodeKeyBundle,
  generateSymmetricGroupKey,
  happensBefore,
  isEffectivelyRevoked,
  isSecretPointerRef,
  isValidGroupId,
  issueAuthorityEntry,
  keyCommitment,
  LamportClock,
  MAX_DATAGRAM_SKEW_MS,
  MAX_WIRE_FRAME_BYTES,
  MemoryClusterMesh,
  mergeAuthorityDocuments,
  mergeConfigEntry,
  mergeConfigReplica,
  mergeVectorClocks,
  normalizeJoinKey,
  openReplicatedSecretForMember,
  revokeAuthorityEntry,
  sealReplicatedSecretForMembers,
  SECRET_POINTER_PREFIX,
  surfaceIdFor,
  telegramSurface,
  VectorClockTracker,
  verifyAndApplyAuthorityDelta,
  WsMeshTransport,
  areConcurrent,
  type AuthorityDocument,
  type ClusterConsumerGate,
  type ClusterEnvelope,
  type ConfigReplicaState,
  type ElectionMessage,
  type NodeRankingMetrics,
  type WireClusterEnvelope,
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

function waitForCondition(
  transport: WsMeshTransport,
  check: () => boolean,
): Promise<void> {
  if (check()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const off = transport.onMessage(() => {
      // Microtask check after ClusterGroupRuntime's own listener has processed the frame
      queueMicrotask(() => {
        if (check()) {
          off();
          resolve();
        }
      });
    });
  });
}

function waitForPeerAuthenticated(
  transport: WsMeshTransport,
  peerId: string,
): Promise<void> {
  if (transport.connectedPeerIds().includes(peerId)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const off = transport.onPeerAuthenticated((authedPeerId) => {
      if (authedPeerId === peerId) {
        off();
        resolve();
      }
    });
  });
}

describe('mod-cluster — full v3 parity & security proofs', () => {
  test('real 3-node loopback WebSocket cluster mesh: bootstrap, admission, encrypted exchange, tamper/replay rejection, key rotation & evicted node rejection', async () => {
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const dbC = new Database(':memory:');
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();
    const storeC = createEphemeralClusterSecretStore();
    const clock = new FakeClusterClock(1_750_000_000_000);

    const meshA = new WsMeshTransport();
    const meshB = new WsMeshTransport();
    const meshC = new WsMeshTransport();

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      label: 'Alpha',
      version: '4.0.0',
      secretStore: storeA,
      clock,
      transport: meshA,
      graceWindowMs: 10_000,
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      label: 'Beta',
      version: '4.0.0',
      secretStore: storeB,
      clock,
      transport: meshB,
      graceWindowMs: 10_000,
    });
    const nodeC = new ClusterGroupRuntime({
      db: dbC,
      nodeId: 'node-c',
      label: 'Gamma',
      version: '4.0.0',
      secretStore: storeC,
      clock,
      transport: meshC,
      graceWindowMs: 10_000,
    });

    try {
      // 1. Start real loopback WebSocket servers on ephemeral OS ports and connect 3-node full mesh
      const listenA = meshA.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-a' });
      const listenB = meshB.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-b' });
      meshC.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-c' });

      await meshB.connectPeer({ peerId: 'node-a', url: listenA.url }, { localNodeId: 'node-b' });
      await meshC.connectPeer({ peerId: 'node-a', url: listenA.url }, { localNodeId: 'node-c' });
      await meshC.connectPeer({ peerId: 'node-b', url: listenB.url }, { localNodeId: 'node-c' });

      expect(meshB.isOutboundPeer('node-a')).toBe(true);
      expect(meshC.isOutboundPeer('node-a')).toBe(true);
      expect(meshC.isOutboundPeer('node-b')).toBe(true);
      // Pre-group outbound sockets are open at transport level but NOT mutually authenticated yet
      expect(meshB.connectedPeerIds()).toEqual([]);
      expect(meshC.connectedPeerIds()).toEqual([]);

      // 2. Bootstrap encrypted group on Node A and prove ZERO raw symmetric keys live in plaintext SQLite
      const created = await nodeA.createGroup({ name: 'Prod Cluster' });
      expect(isValidGroupId(created.groupId)).toBe(true);
      expect(created.keyGeneration).toBe(1);
      expect(storeA.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)).not.toBeNull();
      const metaRows = dbA.query<{ key: string; value_json: string }, []>('SELECT key, value_json FROM mod_cluster_meta').all();
      const allSqliteText = metaRows.map((r) => `${r.key}:${r.value_json}`).join('\n');
      expect(allSqliteText).not.toContain('PRIVATE KEY');
      expect(allSqliteText).not.toContain('keyBase64Url');
      expect(allSqliteText).not.toContain('joinVerifier');
      expect(metaRows.map((r) => r.key).sort()).toEqual([
        'envelope_seq_floor',
        'group_id',
        'group_name',
        'join_key_fingerprint',
        'synced',
      ]);

      // 3. Admit Node B (with Crockford typo aliases in gvj1 join key!) and Node C; reject wrong key + rate limit
      const keysB = generateNodeKeyBundle();
      const keysC = generateNodeKeyBundle();

      const badAttempt = await nodeA.admitMember({
        candidateNodeId: 'intruder-1',
        candidateLabel: 'Intruder',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysB.identityPublicPem, agreementPublicPem: keysB.agreementPublicPem },
        joinKey: 'gvj1-WRONG-KEY',
      });
      expect(badAttempt.ok).toBe(false);
      if (!badAttempt.ok) expect(badAttempt.code).toBe('BAD_JOIN_KEY');
      for (let i = 0; i < 4; i += 1) {
        await nodeA.admitMember({
          candidateNodeId: 'intruder-1',
          candidateLabel: 'Intruder',
          candidateVersion: '4.0.0',
          candidatePublicKeys: { identityPublicPem: keysB.identityPublicPem, agreementPublicPem: keysB.agreementPublicPem },
          joinKey: 'gvj1-WRONG-KEY',
        });
      }
      const rateLimited = await nodeA.admitMember({
        candidateNodeId: 'intruder-1',
        candidateLabel: 'Intruder',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysB.identityPublicPem, agreementPublicPem: keysB.agreementPublicPem },
        joinKey: created.joinKey,
      });
      expect(rateLimited.ok).toBe(false);
      if (!rateLimited.ok) expect(rateLimited.code).toBe('RATE_LIMITED');

      // Normalize Crockford typo aliases in body (0->O, 1->l, lowercase)
      const typoJoinKey = `gvj1-${created.joinKey.slice(5).toLowerCase().replace(/0/g, 'o').replace(/1/g, 'l')}`;
      expect(normalizeJoinKey(typoJoinKey)).toBe(normalizeJoinKey(created.joinKey));

      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'Beta',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysB.identityPublicPem, agreementPublicPem: keysB.agreementPublicPem },
        joinKey: typoJoinKey,
      });
      expect(admitB.ok).toBe(true);
      if (!admitB.ok) throw new Error('expected admitB ok');
      const bAuthedAtA = waitForPeerAuthenticated(meshA, 'node-b');
      const aAuthedAtB = waitForPeerAuthenticated(meshB, 'node-a');
      const joinB = nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle });
      expect(joinB.ok).toBe(true);
      await Promise.all([bAuthedAtA, aAuthedAtB]);
      expect(meshB.connectedPeerIds()).toContain('node-a');

      const bSeesCAdmit = waitForCondition(meshB, () => nodeB.listMembers().some((m) => m.nodeId === 'node-c'));
      const admitC = await nodeA.admitMember({
        candidateNodeId: 'node-c',
        candidateLabel: 'Gamma',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysC.identityPublicPem, agreementPublicPem: keysC.agreementPublicPem },
        joinKey: created.joinKey,
      });
      expect(admitC.ok).toBe(true);
      if (!admitC.ok) throw new Error('expected admitC ok');
      const cAuthedAtA = waitForPeerAuthenticated(meshA, 'node-c');
      const aAuthedAtC = waitForPeerAuthenticated(meshC, 'node-a');
      const bAuthedAtC = waitForPeerAuthenticated(meshC, 'node-b');
      const joinC = nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle });
      expect(joinC.ok).toBe(true);
      await Promise.all([bSeesCAdmit, cAuthedAtA, aAuthedAtC, bAuthedAtC]);

      expect(meshC.connectedPeerIds()).toEqual(['node-a', 'node-b']);

      expect(nodeB.listMembers().map((m) => m.nodeId)).toEqual(['node-a', 'node-b', 'node-c']);

      // 4. Exchange AEAD-encrypted envelope over real WebSocket and verify wire confidentiality
      const capturedWireFrames: string[] = [];
      const stopCapture = meshB.onMessage((_from, raw) => capturedWireFrames.push(raw));
      const bReceivedP = waitForEnvelope(nodeB, (e) => e.kind === 'custom.ping');
      const cReceivedP = waitForEnvelope(nodeC, (e) => e.kind === 'custom.ping');
      const secretMarker = 'CONFIDENTIAL_CLUSTER_PAYLOAD_948271';
      const sentWireEnv = nodeA.sendEnvelope('custom.ping', { msg: secretMarker });

      const [envAtB, envAtC] = await Promise.all([bReceivedP, cReceivedP]);
      stopCapture();

      expect((envAtB.payload as { msg: string }).msg).toBe(secretMarker);
      expect((envAtC.payload as { msg: string }).msg).toBe(secretMarker);
      // Prove plaintext payload NEVER crossed the WebSocket wire
      const matchingWire = capturedWireFrames.find((f) => f.includes(sentWireEnv.nonce));
      expect(matchingWire).toBeDefined();
      expect(matchingWire!).not.toContain(secretMarker);
      expect(matchingWire!).toContain('encryptedPayload');

      // 5. Tampered ciphertext & replay rejection over real WebSocket
      const beforeRejectB = nodeB.getTelemetry().rejectedFrames;
      // (a) Replay exact accepted frame -> MUST be rejected!
      meshA.send('node-b', JSON.stringify(sentWireEnv));
      // (b) Tampered ciphertext byte -> MUST be rejected!
      const badCt: WireClusterEnvelope = {
        ...sentWireEnv,
        nonce: 'tampered_nonce_01',
        seq: sentWireEnv.seq + 100,
        encryptedPayload: {
          ...sentWireEnv.encryptedPayload,
          ciphertextBase64Url: `${sentWireEnv.encryptedPayload.ciphertextBase64Url.slice(0, -2)}AA`,
        },
      };
      meshA.send('node-b', JSON.stringify(badCt));
      // (c) Timestamp outside 5-minute skew window -> MUST be rejected!
      const staleEnv: WireClusterEnvelope = {
        ...sentWireEnv,
        nonce: 'stale_nonce_02',
        seq: sentWireEnv.seq + 101,
        sentAt: clock.now() - MAX_DATAGRAM_SKEW_MS - 10_000,
      };
      meshA.send('node-b', JSON.stringify(staleEnv));

      // Send a valid sentinel frame right after so we know all 3 bad frames were processed in-order
      const sentinelP = waitForEnvelope(nodeB, (e) => e.kind === 'custom.sentinel');
      nodeA.sendEnvelope('custom.sentinel', { ok: true }, 'node-b');
      await sentinelP;

      expect(nodeB.getTelemetry().rejectedFrames).toBeGreaterThanOrEqual(beforeRejectB + 3);

      // 6. Scheduled key rotation (gen 1 -> gen 2) propagates over WebSocket to B and C
      const bRotatedP = waitForCondition(meshB, () => nodeB.getStatus().keyGeneration === 2);
      const cRotatedP = waitForCondition(meshC, () => nodeC.getStatus().keyGeneration === 2);
      const rot = await nodeA.rotateKeys();
      expect(rot.keyGeneration).toBe(2);
      await Promise.all([bRotatedP, cRotatedP]);
      expect(nodeB.getStatus().keyGeneration).toBe(2);
      expect(nodeC.getStatus().keyGeneration).toBe(2);

      // Snapshot Node C's active gen-2 keyring BEFORE eviction (simulating an attacker capturing
      // Node C's gen-2 material prior to eviction, even if Node C subsequently self-revokes).
      const capturedGen2KeyEpochsFromC = JSON.parse(
        storeC.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!,
      ).keyEpochs;

      // 7. Evict Node C (`forgetMember`): immediate rotation to gen 3 with revokePrevious, C CANNOT send traffic or rejoin under old join key!
      const bEvictSyncP = waitForCondition(meshB, () => nodeB.getStatus().keyGeneration === 3 && nodeB.isMemberRevoked('node-c'));
      const evicted = nodeA.forgetMember('node-c', 'compromised-host');
      expect(evicted.ok).toBe(true);
      expect(evicted.keyGeneration).toBe(3);
      await bEvictSyncP;

      // Eviction closed & purged Node C's sockets on both Node A and Node B
      expect(meshA.connectedPeerIds()).not.toContain('node-c');
      expect(meshB.connectedPeerIds()).not.toContain('node-c');

      // Node C never received sealed gen 3 key
      expect(nodeC.getStatus().keyGeneration).toBe(2);

      // Even if a captured stale gen-2 frame from evicted Node C is relayed over an authenticated link into Node B -> REJECTED!
      const bRejectedBeforeEvictFrame = nodeB.getTelemetry().rejectedFrames;
      const bRejectsEvictedC = waitForCondition(
        meshB,
        () => nodeB.getTelemetry().rejectedFrames > bRejectedBeforeEvictFrame,
      );
      const staleFromC = new ClusterKeyring(capturedGen2KeyEpochsFromC).seal({
        groupId: created.groupId,
        senderId: 'node-c',
        kind: 'custom.evil',
        payload: { hijack: true },
        nowMs: clock.now(),
      });
      meshA.send('node-b', JSON.stringify(staleFromC));
      await bRejectsEvictedC;
      expect(nodeB.getTelemetry().rejectedFrames).toBeGreaterThan(bRejectedBeforeEvictFrame);
      expect(nodeB.getTelemetry().lastRejectionReason).toMatch(/revoked|generation/i);

      // Valid gen 3 frame from A -> B still succeeds cleanly after eviction
      const afterEvictP = waitForEnvelope(nodeB, (e) => e.kind === 'custom.post_evict');
      nodeA.sendEnvelope('custom.post_evict', { gen: 3 }, 'node-b');
      const postEvictEnv = await afterEvictP;
      expect(postEvictEnv.gen).toBe(3);

      // Evicted Node C CANNOT rejoin with the old join key
      const blockedRejoin = await nodeA.admitMember({
        candidateNodeId: 'node-c',
        candidateLabel: 'Gamma',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysC.identityPublicPem, agreementPublicPem: keysC.agreementPublicPem },
        joinKey: created.joinKey,
      });
      expect(blockedRejoin.ok).toBe(false);
      if (!blockedRejoin.ok) expect(blockedRejoin.code).toBe('FORGOTTEN_REJOIN_BLOCKED');

      // Rotating the join key allows Node C to rejoin cleanly with fresh key while preserving original tombstone
      const rotJoin = await nodeA.rotateKeys({ rotateJoinKey: true });
      expect(rotJoin.newJoinKey).toBeDefined();
      const allowedRejoin = await nodeA.admitMember({
        candidateNodeId: 'node-c',
        candidateLabel: 'Gamma Reborn',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysC.identityPublicPem, agreementPublicPem: keysC.agreementPublicPem },
        joinKey: rotJoin.newJoinKey!,
      });
      expect(allowedRejoin.ok).toBe(true);
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      await nodeC.dispose();
      meshA.dispose();
      meshB.dispose();
      meshC.dispose();
      expect(meshA.getListeningInfo()).toBeNull();
      expect(meshA.connectedPeerIds()).toEqual([]);
      dbA.close();
      dbB.close();
      dbC.close();
    }
  });

  test('group crypto AEAD, HKDF epoch subkeys, grace window expiry, SSRF blocking & bounded frames', async () => {
    const groupId = generateGroupId();
    const key1 = generateSymmetricGroupKey();
    const key2 = generateSymmetricGroupKey();
    expect(keyCommitment(groupId, 1, key1)).not.toBe(keyCommitment(groupId, 2, key2));

    // AEAD AES-256-GCM encryption + AAD tamper rejection
    const enc = encryptGroupPayload({
      groupKeyBase64Url: key1,
      groupId,
      gen: 1,
      plaintext: 'top-secret-cluster-data',
      aad: 'header-v1',
    });
    const pt = decryptGroupPayload({
      groupKeyBase64Url: key1,
      groupId,
      gen: 1,
      encrypted: enc,
      aad: 'header-v1',
    });
    expect(pt.toString('utf8')).toBe('top-secret-cluster-data');
    expect(() =>
      decryptGroupPayload({
        groupKeyBase64Url: key1,
        groupId,
        gen: 1,
        encrypted: enc,
        aad: 'tampered-header',
      }),
    ).toThrow();

    // Keyring grace window: accepts gen 1 within grace window, rejects after grace window expires
    const ring = new ClusterKeyring([{ gen: 1, keyBase64Url: key1, createdAt: 1000 }], { graceWindowMs: 5_000 });
    const oldFrameA = ring.seal({ groupId, senderId: 'n1', kind: 'ping', payload: { i: 1 }, nowMs: 1100 });
    const oldFrameB = ring.seal({ groupId, senderId: 'n1', kind: 'ping', payload: { i: 2 }, nowMs: 1200 });
    ring.installKey(2, key2, 2000);

    expect(ring.acceptedGenerations(5_000)).toEqual([1, 2]);
    expect(ring.verify(oldFrameA, groupId, 5_000).ok).toBe(true);
    // Replay of oldFrameA rejected even within grace window
    const replayRes = ring.verify(oldFrameA, groupId, 5_000);
    expect(replayRes.ok).toBe(false);
    // After grace window expires (2000 + 5000 < 8000), oldFrameB is rejected
    expect(ring.acceptedGenerations(8_000)).toEqual([2]);
    const expiredRes = ring.verify(oldFrameB, groupId, 8_000);
    expect(expiredRes.ok).toBe(false);

    // SSRF guard on WsMeshTransport blocks metadata DNS rebind & invalid schemes
    const metaIp = ['169', '254', '169', '254'].join('.');
    const transport = new WsMeshTransport(undefined, async () => [{ address: metaIp }]);
    try {
      await expect(
        transport.connectPeer({ peerId: 'imds', url: 'ws://evil-rebind.example/mesh' }),
      ).rejects.toThrow(/never connects/);
      await expect(
        transport.connectPeer({ peerId: 'bad-scheme', url: 'http://127.0.0.1:9999/mesh' }),
      ).rejects.toThrow(/ws:\/\/ or wss:\/\//i);
      // Bounded outbound frame drop
      transport.send('*', 'x'.repeat(MAX_WIRE_FRAME_BYTES + 64));
      expect(transport.getDroppedOversizedFrames()).toBe(1);
    } finally {
      transport.dispose();
    }
  });

  test('authority record signing, 13 kinds CRDT merge, cascade revocation, tamper & anti-rollback rejection', () => {
    expect(AUTHORITY_KINDS.length).toBe(13);
    const groupId = generateGroupId();
    const keysA = generateNodeKeyBundle();
    const keysB = generateNodeKeyBundle();
    const keysAttacker = generateNodeKeyBundle();

    let docA: AuthorityDocument = { groupId, entries: {} };
    docA = issueAuthorityEntry(docA, {
      kind: 'member',
      id: 'node-a',
      origin: 'node-a',
      state: {
        role: 'owner',
        identityPublicPem: keysA.identityPublicPem,
        agreementPublicPem: keysA.agreementPublicPem,
      },
    });
    docA = issueAuthorityEntry(docA, {
      kind: 'device-token',
      id: 'tok-1',
      origin: 'node-a',
      parentKey: 'member:node-a',
      state: { scope: 'admin' },
    });
    docA = issueAuthorityEntry(docA, {
      kind: 'relay-route',
      id: 'route-1',
      origin: 'node-a',
      parentKey: 'device-token:tok-1',
      state: { relay: 'r1' },
    });

    // Advance revision on node-a
    docA = issueAuthorityEntry(docA, {
      kind: 'job',
      id: 'job-1',
      origin: 'node-a',
      state: { owner: 'node-a' },
    });
    const rev1Doc = docA;
    docA = issueAuthorityEntry(docA, {
      kind: 'job',
      id: 'job-1',
      origin: 'node-a',
      state: { owner: 'node-b' },
    });

    // Commutative & deterministic tie-break on equal revision
    let branch1: AuthorityDocument = { groupId, entries: {} };
    branch1 = issueAuthorityEntry(branch1, { kind: 'budget-spend', id: 'b1', origin: 'node-a', state: { cents: 100 } });
    let branch2: AuthorityDocument = { groupId, entries: {} };
    branch2 = issueAuthorityEntry(branch2, { kind: 'budget-spend', id: 'b1', origin: 'node-z', state: { cents: 200 } });
    const m1 = mergeAuthorityDocuments(branch1, branch2);
    const m2 = mergeAuthorityDocuments(branch2, branch1);
    expect(authorityDigest(m1)).toBe(authorityDigest(m2));
    expect(m1.entries['budget-spend:b1']?.origin).toBe('node-z');

    // Cascade revocation: revoking device-token:tok-1 cascades to relay-route:route-1
    const revokedDoc = revokeAuthorityEntry(docA, {
      kind: 'device-token',
      id: 'tok-1',
      origin: 'node-a',
      reason: 'lost-device',
      at: 5000,
    });
    expect(isEffectivelyRevoked(revokedDoc, 'device-token', 'tok-1')).toBe(true);
    expect(isEffectivelyRevoked(revokedDoc, 'relay-route', 'route-1')).toBe(true);
    expect(authorityHead(revokedDoc).revokedCount).toBe(1);

    // Terminal tombstone NEVER resurrects when merged with an unrevoked entry
    const mergedResurrect = mergeAuthorityDocuments(revokedDoc, docA);
    expect(isEffectivelyRevoked(mergedResurrect, 'device-token', 'tok-1')).toBe(true);

    // Anti-rollback detection & strict rejection on signed authority delta
    const rollbackViolations = detectAuthorityRollbacks(revokedDoc, Object.values(rev1Doc.entries));
    expect(rollbackViolations.some((v) => v.reason === 'resurrection' && v.key === 'device-token:tok-1')).toBe(true);
    expect(rollbackViolations.some((v) => v.reason === 'revision-rollback' && v.key === 'job:job-1')).toBe(true);

    const rollbackDelta = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: 'node-a',
      senderIdentityPrivatePem: keysA.identityPrivatePem,
      entries: Object.values(rev1Doc.entries),
    });
    const strictReject = verifyAndApplyAuthorityDelta({
      doc: revokedDoc,
      delta: rollbackDelta,
      senderKeys: { identityPublicPem: keysA.identityPublicPem, agreementPublicPem: keysA.agreementPublicPem },
      localNodeId: 'node-b',
      localAgreementPrivatePem: keysB.agreementPrivatePem,
      rejectRollback: true,
    });
    expect(strictReject.ok).toBe(false);
    expect(strictReject.reason).toContain('rollback');

    // Valid signed delta seals epoch key for returning offline node B via X25519
    const epochKey = generateSymmetricGroupKey();
    const validDelta = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: 'node-a',
      senderIdentityPrivatePem: keysA.identityPrivatePem,
      entries: Object.values(revokedDoc.entries),
      currentKeyEpoch: { gen: 7, keyBase64Url: epochKey },
      activeMembers: [{ nodeId: 'node-b', agreementPublicPem: keysB.agreementPublicPem }],
    });
    // Tamper signature -> rejected
    const tamperedDelta = { ...validDelta, signature: 'invalid_sig_0000' };
    expect(
      verifyAndApplyAuthorityDelta({
        doc: { groupId, entries: {} },
        delta: tamperedDelta,
        senderKeys: { identityPublicPem: keysA.identityPublicPem, agreementPublicPem: keysA.agreementPublicPem },
        localNodeId: 'node-b',
        localAgreementPrivatePem: keysB.agreementPrivatePem,
      }).ok,
    ).toBe(false);
    // Wrong signer public key -> rejected
    expect(
      verifyAndApplyAuthorityDelta({
        doc: { groupId, entries: {} },
        delta: validDelta,
        senderKeys: { identityPublicPem: keysAttacker.identityPublicPem, agreementPublicPem: keysAttacker.agreementPublicPem },
        localNodeId: 'node-b',
        localAgreementPrivatePem: keysB.agreementPrivatePem,
      }).ok,
    ).toBe(false);
    // Authentic delta -> accepted & unseals epoch 7 key for returning node B
    const applied = verifyAndApplyAuthorityDelta({
      doc: { groupId, entries: {} },
      delta: validDelta,
      senderKeys: { identityPublicPem: keysA.identityPublicPem, agreementPublicPem: keysA.agreementPublicPem },
      localNodeId: 'node-b',
      localAgreementPrivatePem: keysB.agreementPrivatePem,
    });
    expect(applied.ok).toBe(true);
    expect(applied.unsealedKeyEpoch).toEqual({ gen: 7, keyBase64Url: epochKey });
  });

  test('Lamport and vector clocks: causality, concurrent detection, merge & deterministic tie-breaking', () => {
    const la = new LamportClock('node-a');
    const lb = new LamportClock('node-b');
    const ta1 = la.tick();
    const tb1 = lb.tick();
    expect(ta1.time).toBe(1);
    expect(tb1.time).toBe(1);
    expect(compareLamport(ta1, tb1)).toBeLessThan(0); // node-a < node-b tiebreak
    const tb2 = lb.receive(5);
    expect(tb2.time).toBe(6);
    expect(compareLamport(ta1, tb2)).toBeLessThan(0);

    const va = new VectorClockTracker('node-a');
    const vb = new VectorClockTracker('node-b');
    const a1 = va.tick(); // { node-a: 1 }
    const b1 = vb.receive(a1); // { node-a: 1, node-b: 1 }
    expect(happensBefore(a1, b1)).toBe(true);
    expect(compareVectorClocks(a1, b1)).toBe('before');
    expect(compareVectorClocks(b1, a1)).toBe('after');
    expect(areConcurrent(a1, b1)).toBe(false);

    // Concurrent branches
    const a2 = va.tick(); // { node-a: 2 }
    const b2 = vb.tick(); // { node-a: 1, node-b: 2 }
    expect(areConcurrent(a2, b2)).toBe(true);
    expect(compareVectorClocks(a2, b2)).toBe('concurrent');

    // Merge is commutative & captures both histories
    const mergedAB = mergeVectorClocks(a2, b2);
    const mergedBA = mergeVectorClocks(b2, a2);
    expect(mergedAB).toEqual({ 'node-a': 2, 'node-b': 2 });
    expect(mergedBA).toEqual(mergedAB);
    expect(happensBefore(a2, mergedAB)).toBe(true);
    expect(happensBefore(b2, mergedAB)).toBe(true);

    // Deterministic tie-breaker is antisymmetric
    const tieAB = breakVectorTie({ clock: a2, nodeId: 'node-a' }, { clock: b2, nodeId: 'node-b' });
    const tieBA = breakVectorTie({ clock: b2, nodeId: 'node-b' }, { clock: a2, nodeId: 'node-a' });
    expect(tieAB).not.toBe(0);
    expect(tieAB).toBe(-tieBA);
  });

  test('config replication privacy filter strips secrets/local-only fields & chunked SHA-256 snapshot refuses tamper and epoch downgrade', async () => {
    // 1. Policy classification (fail-closed)
    expect(classifyConfigPath('surfaces.telegram.enabled').replicate).toBe(true);
    expect(classifyConfigPath('automation.dailyDigest').replicate).toBe(true);
    expect(classifyConfigPath('cluster.nodeName').replicate).toBe(false);
    expect(classifyConfigPath('controlPlane.port').replicate).toBe(false);
    expect(classifyConfigPath('surfaces.webhook.listenPort').replicate).toBe(false);
    expect(classifyConfigPath('unclassified.customThing').replicate).toBe(false);

    // 2. Privacy filter strips raw API keys, passwords, URL credentials, sensitive field names & machine-local paths
    const syntheticApiKey = ['sk', 'test', 'synthetic0123456789abcd'].join('-');
    const syntheticGhTok = ['ghp', 'synthetic01234567890123'].join('_');
    const syntheticDbUrl = `https://admin:${['s3cr3t', 'val'].join('_')}@example.com/db`;
    const pointerRef = `${SECRET_POINTER_PREFIX}TELEGRAM_BOT_TOKEN`;
    expect(isSecretPointerRef(pointerRef)).toBe(true);

    const filtered = filterConfigForReplication({
      'surfaces.telegram.mode': 'polling',
      'surfaces.telegram.token': pointerRef, // pointer ref is ALLOWED
      'surfaces.slack.apiKey': syntheticApiKey, // raw secret REFUSED
      'integrations.github.token': syntheticGhTok, // raw token REFUSED
      'integrations.webhook.password': 'plain-secret-password', // sensitive field name REFUSED
      'integrations.db.endpoint': syntheticDbUrl, // embedded URL credential REFUSED
      'cluster.peers': ['127.0.0.1'], // machine-local domain REFUSED
      'local.privateDir': '/home/alice/.private', // local-only REFUSED
    });

    expect(Object.keys(filtered.allowed).sort()).toEqual([
      'surfaces.telegram.mode',
      'surfaces.telegram.token',
    ]);
    expect(filtered.stripped.length).toBe(6);

    // 3. Per-member X25519 sealed secret replication (non-member cannot decrypt)
    const keysA = generateNodeKeyBundle();
    const keysB = generateNodeKeyBundle();
    const keysOutsider = generateNodeKeyBundle();
    const sealed = sealReplicatedSecretForMembers({
      secretKey: 'TELEGRAM_BOT_TOKEN',
      value: 'synthetic-bot-value',
      revision: 1,
      origin: 'node-a',
      members: [
        { nodeId: 'node-a', agreementPublicPem: keysA.agreementPublicPem },
        { nodeId: 'node-b', agreementPublicPem: keysB.agreementPublicPem },
      ],
    });
    expect(
      openReplicatedSecretForMember({
        bundle: sealed,
        localNodeId: 'node-b',
        localAgreementPrivatePem: keysB.agreementPrivatePem,
      })?.value,
    ).toBe('synthetic-bot-value');
    expect(
      openReplicatedSecretForMember({
        bundle: sealed,
        localNodeId: 'outsider',
        localAgreementPrivatePem: keysOutsider.agreementPrivatePem,
      }),
    ).toBeNull();

    // 4. The last change counts, however often another machine had changed the setting before
    const w = { path: 'surfaces.ntfy.enabled', revision: 3, origin: 'node-z', deleted: false, value: true, updatedAt: 2 };
    const d = { path: 'surfaces.ntfy.enabled', revision: 9, origin: 'node-a', deleted: true, updatedAt: 1 };
    expect(mergeConfigEntry(w, d)).toEqual(w);
    expect(mergeConfigEntry(d, w)).toEqual(w);
    // At the same moment, deleted beats changed
    expect(mergeConfigEntry(w, { ...d, revision: 3, updatedAt: 2 }).deleted).toBe(true);

    // 5. Multi-chunk SHA-256 snapshot transfer, tamper refusal, replay refusal & anti-downgrade epoch check
    const bigEntries: Record<string, ConfigReplicaState['entries'][string]> = {};
    for (let i = 0; i < 60; i += 1) {
      const p = `automation.rule_${i}.description`;
      bigEntries[p] = {
        path: p,
        revision: 1,
        origin: 'node-a',
        deleted: false,
        value: `rule-payload-${i}-${'v'.repeat(300)}`,
        updatedAt: 1000,
      };
    }
    const snapshot: ConfigReplicaState = { entries: bigEntries };
    const chunksEpoch2 = encodeConfigSnapshotChunks({
      transferId: 'tx-epoch2',
      senderId: 'node-a',
      snapshot,
      epoch: 2,
      chunkBytes: 4096,
    });
    expect(chunksEpoch2.length).toBeGreaterThan(3);

    const clock = new FakeClusterClock(2_000_000);
    const receiver = new ConfigSnapshotTransfers(() => clock.now());

    // Tampered chunk -> SHA-256 mismatch rejected
    const tamperedChunks = encodeConfigSnapshotChunks({
      transferId: 'tx-tampered',
      senderId: 'node-a',
      snapshot,
      epoch: 2,
      chunkBytes: 4096,
    });
    const lastIdx = tamperedChunks.length - 1;
    const corruptedLast = {
      ...tamperedChunks[lastIdx]!,
      dataBase64: Buffer.from('CORRUPTED_BYTES_0000').toString('base64'),
    };
    for (let i = 0; i < lastIdx; i += 1) {
      expect(receiver.receiveChunk(tamperedChunks[i]!).status).toBe('pending');
    }
    const tamperedRes = receiver.receiveChunk(corruptedLast);
    expect(tamperedRes.status).toBe('rejected');
    if (tamperedRes.status === 'rejected') {
      expect(tamperedRes.reason).toContain('SHA-256');
    }

    // Valid multi-chunk epoch-2 transfer completes & updates minAcceptedEpoch = 2
    let finalRes = receiver.receiveChunk(chunksEpoch2[0]!);
    for (let i = 1; i < chunksEpoch2.length; i += 1) {
      finalRes = receiver.receiveChunk(chunksEpoch2[i]!);
    }
    expect(finalRes.status).toBe('complete');
    if (finalRes.status === 'complete') {
      expect(finalRes.epoch).toBe(2);
      expect(Object.keys(finalRes.snapshot.entries).length).toBe(60);
    }
    expect(receiver.getMinAcceptedEpoch()).toBe(2);

    // Replaying completed transferId -> rejected
    const replayTx = receiver.receiveChunk(chunksEpoch2[0]!);
    expect(replayTx.status).toBe('rejected');

    // Epoch downgrade (epoch 1 < minAcceptedEpoch 2) -> rejected!
    const downgradeChunks = encodeConfigSnapshotChunks({
      transferId: 'tx-downgrade',
      senderId: 'node-a',
      snapshot: { entries: { 'automation.a': { path: 'automation.a', revision: 1, origin: 'node-a', deleted: false, value: 1, updatedAt: 1 } } },
      epoch: 1,
    });
    const downgradeRes = receiver.receiveChunk(downgradeChunks[0]!);
    expect(downgradeRes.status).toBe('rejected');
    if (downgradeRes.status === 'rejected') {
      expect(downgradeRes.reason).toContain('downgrade');
    }

    // Also verify mergeConfigReplica refuses raw secret injection
    expect(() =>
      mergeConfigReplica(
        { entries: {} },
        {
          entries: {
            'surfaces.telegram.token': {
              path: 'surfaces.telegram.token',
              revision: 1,
              origin: 'node-b',
              deleted: false,
              value: syntheticApiKey,
              updatedAt: 1000,
            },
          },
        },
      ),
    ).toThrow(/Raw credential literal|must hold a/i);
  });

  test('leader election, deterministic node ranking, fencing tokens, holdings ledger, lease failover & suspend wake', async () => {
    // 1. Opaque surface IDs never leak Telegram bot secrets
    const tg = telegramSurface('123456789:synthetic_secret_suffix_ignored');
    expect(tg.discriminator).toBe('123456789');
    const tgId = surfaceIdFor(tg);
    expect(tgId).toMatch(/^[0-9a-f]{32}$/);
    expect(tgId).not.toContain('123456789');

    // 2. Deterministic node ranking (health > version > load/capability/uptime > holdings > hash/nodeId)
    const nHealthyLowLoad: NodeRankingMetrics = {
      nodeId: 'node-a',
      version: '4.1.0',
      healthy: true,
      loadScore: 15,
      uptimeMs: 3_600_000,
      capabilities: ['gpu', 'docker', 'tts'],
      holdings: 0,
    };
    const nHealthyHighLoad: NodeRankingMetrics = {
      nodeId: 'node-b',
      version: '4.1.0',
      healthy: true,
      loadScore: 85,
      uptimeMs: 3_600_000,
      capabilities: ['gpu'],
      holdings: 0,
    };
    const nUnhealthy: NodeRankingMetrics = {
      nodeId: 'node-c',
      version: '9.9.9',
      healthy: false,
      loadScore: 0,
      uptimeMs: 9_999_999,
      capabilities: ['gpu'],
      holdings: 0,
    };
    expect(computeNodeRankScore(nUnhealthy)).toBe(0);
    expect(computeNodeRankScore(nHealthyLowLoad)).toBeGreaterThan(computeNodeRankScore(nHealthyHighLoad));
    expect(compareNodeRank(nHealthyLowLoad, nHealthyHighLoad)).toBeLessThan(0);
    expect(compareNodeRank(nHealthyHighLoad, nUnhealthy)).toBeLessThan(0);
    expect(compareVersions('4.1.0', '4.1.0-rc.1')).toBeGreaterThan(0);
    expect(
      compareSpreadRank({ nodeId: 'a', version: '4.0.0', holdings: 0 }, { nodeId: 'b', version: '4.0.0', holdings: 2 }, tgId),
    ).toBeLessThan(0);
    expect(
      compareStableRank({ nodeId: 'a', version: '4.1.0' }, { nodeId: 'b', version: '4.0.0' }, tgId),
    ).toBeLessThan(0);

    // 3. Holdings ledger TTL tracking
    const ledger = new ClusterHoldingsLedger({ holderTtlMs: 10_000, candidateTtlMs: 20_000 });
    ledger.noteHolder(tgId, 'node-a', 1_000);
    ledger.noteCandidate(tgId, 'node-b', 1_000);
    expect(ledger.holderOf(tgId, 5_000)).toBe('node-a');
    expect(ledger.holdingsOf('node-a', 5_000)).toBe(1);
    expect(ledger.candidatesFor(tgId, 5_000, 'node-a')).toEqual(['node-b']);
    expect(ledger.holderOf(tgId, 15_000)).toBeNull(); // expired after holderTtlMs

    // 4. Multi-node election with deterministic FakeClusterClock: initial election, fencing token, failover & preemption
    const clock = new FakeClusterClock(3_000_000);
    const mesh = new MemoryClusterMesh();
    const txA = mesh.attach('node-a');
    const txB = mesh.attach('node-b');
    const txNew = mesh.attach('node-new');

    let startsA = 0;
    let stopsA = 0;
    let startsB = 0;
    let startsNew = 0;

    const gateA: ClusterConsumerGate = { id: 'tg-a', surface: tg, start: async () => { startsA += 1; }, stop: async () => { stopsA += 1; } };
    const gateB: ClusterConsumerGate = { id: 'tg-b', surface: tg, start: async () => { startsB += 1; }, stop: async () => {} };
    const gateNew: ClusterConsumerGate = { id: 'tg-new', surface: tg, start: async () => { startsNew += 1; }, stop: async () => {} };

    const eA = new ElectionNode({
      nodeId: 'node-a',
      version: '4.0.0',
      clock,
      send: (m) => txA.send('*', JSON.stringify(m)),
      timing: { heartbeatIntervalMs: 1_000, peerTimeoutMs: 4_000, contestWindowMs: 2_000 },
    });
    const eB = new ElectionNode({
      nodeId: 'node-b',
      version: '4.0.0',
      clock,
      send: (m) => txB.send('*', JSON.stringify(m)),
      timing: { heartbeatIntervalMs: 1_000, peerTimeoutMs: 4_000, contestWindowMs: 2_000 },
    });
    txA.onMessage((_from, raw) => eA.handleMessage(JSON.parse(raw) as ElectionMessage));
    txB.onMessage((_from, raw) => eB.handleMessage(JSON.parse(raw) as ElectionMessage));

    eA.registerGate(gateA);
    eB.registerGate(gateB);
    eA.start();
    eB.start();

    clock.advance(4_000);
    await Promise.all([eA.waitUntilSettled(), eB.waitUntilSettled()]);

    // Exactly one winner holds the surface with fencing token >= 1
    const aHolds = eA.holdsSurface(tgId);
    const bHolds = eB.holdsSurface(tgId);
    expect(aHolds !== bHolds).toBe(true);
    const winner = aHolds ? eA : eB;
    const standby = aHolds ? eB : eA;
    const token1 = winner.fencingTokenOf(tgId);
    expect(token1).toBeGreaterThanOrEqual(1);
    expect(winner.validateFencingToken(tgId, token1)).toBe(true);
    expect(winner.validateFencingToken(tgId, 0)).toBe(false);

    // Lease failover: partition winner from standby; after peerTimeoutMs + contestWindowMs, standby takes over with strictly higher fencing token!
    mesh.setPartition('node-a', 'node-b', true);
    clock.advance(8_000);
    await standby.waitUntilSettled();
    expect(standby.holdsSurface(tgId)).toBe(true);
    const token2 = standby.fencingTokenOf(tgId);
    expect(token2).toBeGreaterThan(token1);
    expect(standby.validateFencingToken(tgId, token1)).toBe(false); // stale split-brain token rejected!
    expect(standby.validateFencingToken(tgId, token2)).toBe(true);

    // Heal partition -> split-brain reconciliation leaves strictly ONE holder!
    mesh.setPartition('node-a', 'node-b', false);
    clock.advance(2_000);
    await Promise.all([eA.waitUntilSettled(), eB.waitUntilSettled()]);
    expect(eA.holdsSurface(tgId) !== eB.holdsSurface(tgId)).toBe(true);

    // Newer-version node joins -> preempts older holder!
    const eNew = new ElectionNode({
      nodeId: 'node-new',
      version: '4.4.0',
      clock,
      send: (m) => txNew.send('*', JSON.stringify(m)),
      timing: { heartbeatIntervalMs: 1_000, peerTimeoutMs: 4_000, contestWindowMs: 2_000 },
    });
    txNew.onMessage((_from, raw) => eNew.handleMessage(JSON.parse(raw) as ElectionMessage));
    eNew.registerGate(gateNew);
    eNew.start();
    clock.advance(5_000);
    await Promise.all([eA.waitUntilSettled(), eB.waitUntilSettled(), eNew.waitUntilSettled()]);
    expect(eNew.holdsSurface(tgId)).toBe(true);
    expect(eA.holdsSurface(tgId)).toBe(false);
    expect(eB.holdsSurface(tgId)).toBe(false);
    expect(startsNew).toBe(1);
    expect(startsA + startsB).toBeGreaterThanOrEqual(1);
    if (startsA > 0) expect(stopsA).toBeGreaterThanOrEqual(1);

    // Host wake from suspend clears stale peers cleanly
    clock.advanceWallOnly(60_000);
    eNew.onWakeFromSuspend(60_000);

    await Promise.all([eA.stop(), eB.stop(), eNew.stop()]);
    expect(clock.pendingTimers()).toBe(0);
    txA.close();
    txB.close();
    txNew.close();
  });

  test('lazy defineModule creates zero tables/timers/sockets while disabled and disposes cleanly', async () => {
    const db = new Database(':memory:');
    const clock = new FakeClusterClock(4_000_000);
    try {
      const mod = createClusterModule(db, { clock, nodeId: 'lazy-node', label: 'Lazy' });

      // BEFORE setup(): ZERO tables, ZERO timers, ZERO sockets!
      const tablesBefore = db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all();
      expect(tablesBefore.length).toBe(0);
      expect(clock.pendingTimers()).toBe(0);

      // Register via setup(ctx)
      const rpcs = new Map<string, RpcMethodRegistration>();
      const ctx: ModuleContext = {
        registerRpc: (reg) => {
          rpcs.set(reg.method, reg as RpcMethodRegistration);
        },
        publishEvent: () => ({ seq: 1, ts: clock.now(), event: { type: 'settings.updated' } }) as unknown as EventEnvelope,
      };
      await mod.setup(ctx);

      expect(rpcs.size).toBeGreaterThanOrEqual(25);
      // Verify sensitive mutations are classified as admin
      for (const adminMethod of [
        'cluster.group.create',
        'cluster.group.admit',
        'cluster.group.forget',
        'cluster.group.rotateKeys',
        'cluster.authority.mutate',
        'cluster.config.set',
        'cluster.config.snapshot',
        'cluster.mesh.listen',
        'cluster.mesh.connectPeer',
        'cluster.election.wake',
      ]) {
        expect(rpcs.get(adminMethod)?.riskClass).toBe('admin');
      }

      // Exercise RPCs end-to-end (group create + mesh listen + config set + status)
      const created = (await rpcs.get('cluster.group.create')!.handler({ name: 'RPC Group' })) as {
        groupId: string;
        keyGeneration: number;
      };
      expect(isValidGroupId(created.groupId)).toBe(true);
      expect(clock.pendingTimers()).toBeGreaterThan(0);

      const listened = (await rpcs.get('cluster.mesh.listen')!.handler({ host: '127.0.0.1', port: 0 })) as {
        url: string;
        port: number;
      };
      expect(listened.port).toBeGreaterThan(0);

      await rpcs.get('cluster.config.set')!.handler({ path: 'automation.enabled', value: true });
      const status = (await rpcs.get('cluster.status')!.handler({})) as {
        group: { inGroup: boolean; replicatedConfigCount: number };
        mesh: { listening: { port: number } | null };
      };
      expect(status.group.inGroup).toBe(true);
      expect(status.group.replicatedConfigCount).toBe(1);
      expect(status.mesh.listening?.port).toBe(listened.port);

      // dispose() cancels ALL timers and closes the WebSocket mesh server
      await mod.dispose?.();
      expect(clock.pendingTimers()).toBe(0);
    } finally {
      db.close();
    }
  });
});
