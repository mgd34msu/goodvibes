import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import {
  authorityEntryKey,
  buildSignedAuthorityDelta,
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  ClusterGroupRuntime,
  createEphemeralClusterSecretStore,
  FakeClusterClock,
  generateNodeKeyBundle,
  generateSymmetricGroupKey,
  isEffectivelyRevoked,
  keyCommitment,
  MemoryClusterMesh,
  selectAuthoritativeMemberSlot,
  type AuthorityEntry,
  type ClusterEnvelope,
  type ClusterTransport,
  type SignedAuthorityDelta,
} from './index.ts';

function openMemDb(): Database {
  return new Database(':memory:');
}

function digestAgreementPem(pem: string): string {
  return createHash('sha256').update(pem, 'utf8').digest('base64url');
}

interface PersistedMaterialShape {
  groupId: string;
  groupName: string;
  joinKeyFingerprint: string;
  joinVerifier: string;
  nodeKeys: {
    identityPublicPem: string;
    identityPrivatePem: string;
    agreementPublicPem: string;
    agreementPrivatePem: string;
  };
  keyEpochs: Array<{
    gen: number;
    keyBase64Url: string;
    createdAt: number;
    rotatedOutAt?: number | undefined;
    revoked?: boolean | undefined;
  }>;
}

function readPersistedMaterial(
  store: ReturnType<typeof createEphemeralClusterSecretStore>,
): PersistedMaterialShape {
  const raw = store.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY);
  if (!raw) throw new Error('Missing persisted group material');
  return JSON.parse(raw) as PersistedMaterialShape;
}

describe('admission keypair conflict and epochs', () => {
  test('CRDT-winning peer detects concurrent admission keypair conflict from CRDT-losing delta, rotates to gen=2, locks out superseded keypair, and does not re-rotate on replay', async () => {
    const clock = new FakeClusterClock(1_767_000_000_000);
    const mesh = new MemoryClusterMesh();
    const dbA = openMemDb();
    const dbC = openMemDb();
    const dbB1 = openMemDb();
    const dbB2 = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeC = createEphemeralClusterSecretStore();
    const storeB1 = createEphemeralClusterSecretStore();
    const storeB2 = createEphemeralClusterSecretStore();

    let authorityDeltaBroadcastsFromC = 0;
    const capturedSignedDeltasFromC: SignedAuthorityDelta[] = [];

    const deliverDirectToC: { fn: ((fromPeerId: string, raw: string) => void) | null } = { fn: null };
    const deliverDirectToB2: { fn: ((fromPeerId: string, raw: string) => void) | null } = { fn: null };
    const deliverDirectToB1: { fn: ((fromPeerId: string, raw: string) => void) | null } = { fn: null };

    const transportA = mesh.attach('node-a');
    const transportC = mesh.attach('node-c');
    const transportB2 = mesh.attach('node-b');

    const spyC: ClusterTransport = {
      send: (peerId, raw) => {
        try {
          const parsed = JSON.parse(raw) as { kind?: unknown; delta?: SignedAuthorityDelta };
          if (parsed.kind === 'authority.signed' && parsed.delta) {
            authorityDeltaBroadcastsFromC += 1;
            capturedSignedDeltasFromC.push(parsed.delta);
          }
        } catch {
          // ignore
        }
        transportC.send(peerId, raw);
      },
      onMessage: (handler) => {
        deliverDirectToC.fn = handler;
        const off = transportC.onMessage(handler);
        return () => {
          deliverDirectToC.fn = null;
          off();
        };
      },
      close: () => {
        deliverDirectToC.fn = null;
        transportC.close();
      },
    };

    const spyB2: ClusterTransport = {
      send: (peerId, raw) => transportB2.send(peerId, raw),
      onMessage: (handler) => {
        deliverDirectToB2.fn = handler;
        const off = transportB2.onMessage(handler);
        return () => {
          deliverDirectToB2.fn = null;
          off();
        };
      },
      close: () => {
        deliverDirectToB2.fn = null;
        transportB2.close();
      },
    };

    // Separate passive transport for superseded B1 so it doesn't collide with B2 on MemoryClusterMesh.
    const transportB1: ClusterTransport = {
      send: () => {
        // B1 sends via direct injection in this test
      },
      onMessage: (handler) => {
        deliverDirectToB1.fn = handler;
        return () => {
          deliverDirectToB1.fn = null;
        };
      },
      close: () => {
        deliverDirectToB1.fn = null;
      },
    };

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      version: '4.1.0',
      clock,
      secretStore: storeA,
      transport: transportA,
    });
    const nodeC = new ClusterGroupRuntime({
      db: dbC,
      nodeId: 'node-c',
      version: '4.1.0',
      clock,
      secretStore: storeC,
      transport: spyC,
    });
    const nodeB1 = new ClusterGroupRuntime({
      db: dbB1,
      nodeId: 'node-b',
      label: 'node-b-1',
      version: '4.1.0',
      clock,
      secretStore: storeB1,
      transport: transportB1,
    });
    const nodeB2 = new ClusterGroupRuntime({
      db: dbB2,
      nodeId: 'node-b',
      label: 'node-b-2',
      version: '4.1.0',
      clock,
      secretStore: storeB2,
      transport: spyB2,
    });

    try {
      // 1. node-a creates group at gen=1 and admits node-c (still gen=1; key-epoch:1 only pins node-a).
      const created = await nodeA.createGroup({ name: 'r16-winner-conflict' });
      const keysC = generateNodeKeyBundle();
      const admitC = await nodeA.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'node-c',
        candidateLabel: 'node-c',
        candidateVersion: '4.1.0',
        candidatePublicKeys: {
          identityPublicPem: keysC.identityPublicPem,
          agreementPublicPem: keysC.agreementPublicPem,
        },
      });
      expect(admitC.ok).toBe(true);
      if (!admitC.ok) throw new Error(admitC.reason);
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);
      expect(nodeA.getStatus().keyGeneration).toBe(1);
      expect(nodeC.getStatus().keyGeneration).toBe(1);

      // 2. Partition node-a from node-c and node-b.
      mesh.setPartition('node-a', 'node-c', true);
      mesh.setPartition('node-a', 'node-b', true);

      // Both partitioned peers concurrently admit 'node-b' at gen=1 with conflicting keypairs:
      // node-a admits B1 (CRDT-loser: origin 'node-a'), node-c admits B2 (CRDT-winner: origin 'node-c').
      clock.advance(1_000);
      const keysB1 = generateNodeKeyBundle();
      const keysB2 = generateNodeKeyBundle();

      const admitB1 = await nodeA.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'node-b',
        candidateLabel: 'node-b-1',
        candidateVersion: '4.1.0',
        candidatePublicKeys: {
          identityPublicPem: keysB1.identityPublicPem,
          agreementPublicPem: keysB1.agreementPublicPem,
        },
      });
      expect(admitB1.ok).toBe(true);
      if (!admitB1.ok) throw new Error(admitB1.reason);
      expect(nodeB1.joinFromAdmissionBundle({ nodeKeys: keysB1, bundle: admitB1.bundle }).ok).toBe(true);

      const admitB2 = await nodeC.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'node-b',
        candidateLabel: 'node-b-2',
        candidateVersion: '4.1.0',
        candidatePublicKeys: {
          identityPublicPem: keysB2.identityPublicPem,
          agreementPublicPem: keysB2.agreementPublicPem,
        },
      });
      expect(admitB2.ok).toBe(true);
      if (!admitB2.ok) throw new Error(admitB2.reason);
      expect(nodeB2.joinFromAdmissionBundle({ nodeKeys: keysB2, bundle: admitB2.bundle }).ok).toBe(true);

      // Pre-condition proof: B1 genuinely holds the active gen=1 symmetric key and node-c accepts gen=1 frames from B1.
      const envelopesAtC: ClusterEnvelope[] = [];
      const offC = nodeC.onEnvelope((env) => envelopesAtC.push(env));
      const b1PreConflictEnv = nodeB1.sendEnvelope('r16.b1.preconflict', { from: 'B1' }, 'node-c');
      expect(b1PreConflictEnv.gen).toBe(1);
      deliverDirectToC.fn?.('node-b', JSON.stringify(b1PreConflictEnv));
      expect(envelopesAtC.some((e) => e.kind === 'r16.b1.preconflict')).toBe(true);

      // 3. Deliver ONLY node-a's CRDT-losing delta (B1) unidirectionally to CRDT-winner node-c!
      //    (node-a stays partitioned so ONLY node-c reacts.)
      const broadcastsBeforeConflict = authorityDeltaBroadcastsFromC;
      clock.advance(1_000);
      const applied = nodeC.applySignedAuthorityDelta(admitB1.bundle.authorityDelta);
      expect(applied.ok).toBe(true);

      // CRDT winner on node-c MUST remain B2, AND node-c MUST detect the conflicting incoming keypair B1,
      // rotate immediately to gen=2 (revoking gen=1), and distribute gen=2 to node-b(B2).
      expect(nodeC.getStatus().keyGeneration).toBe(2);
      expect(nodeB2.getStatus().keyGeneration).toBe(2);
      expect(authorityDeltaBroadcastsFromC - broadcastsBeforeConflict).toBe(1);

      const expectedB2Digest = digestAgreementPem(keysB2.agreementPublicPem);
      for (const rt of [nodeC, nodeB2]) {
        const doc = rt.getAuthorityDocument();
        expect(doc).not.toBeNull();
        if (!doc) throw new Error('Missing authority doc');
        expect(isEffectivelyRevoked(doc, 'key-epoch', '1')).toBe(true);
        expect(isEffectivelyRevoked(doc, 'key-epoch', '2')).toBe(false);
        const memberB = selectAuthoritativeMemberSlot(doc, 'node-b');
        expect(memberB?.state.agreementPublicPem).toBe(keysB2.agreementPublicPem);
        expect(memberB?.state.identityPublicPem).toBe(keysB2.identityPublicPem);
        const epoch2 = doc.entries[authorityEntryKey('key-epoch', '2')];
        expect(epoch2?.state.recipientNodeIds).toEqual(['node-a', 'node-b', 'node-c']);
        const digests = epoch2?.state.recipientAgreementKeyDigests as Record<string, string>;
        expect(digests['node-b']).toBe(expectedB2Digest);
      }

      // 4. Replaying node-a's stale gen=1 delta a SECOND time to node-c causes ZERO re-rotation!
      //    4a. Exact replay with revoked gen=1 sealedKeyEpochs is rejected cleanly with zero re-rotation.
      const broadcastsAfterRotation = authorityDeltaBroadcastsFromC;
      const replayedExact = nodeC.applySignedAuthorityDelta(admitB1.bundle.authorityDelta);
      expect(replayedExact.ok).toBe(false);
      expect(replayedExact.reason).toMatch(/revoked key-epoch/i);
      expect(nodeC.getStatus().keyGeneration).toBe(2);
      expect(nodeB2.getStatus().keyGeneration).toBe(2);
      expect(authorityDeltaBroadcastsFromC).toBe(broadcastsAfterRotation);

      //    4b. Even when node-a sends another delta containing the conflicting non-revoked B1 member entry
      //        that passes commitment validation (e.g. without sealedKeyEpochs), node-c already pins B2 in
      //        key-epoch:2 so applySignedAuthorityDelta returns ok: true with ZERO re-rotation!
      const matA = readPersistedMaterial(storeA);
      const losingMemberB1Entry = admitB1.bundle.authorityDelta.entries.find(
        (e) => e.kind === 'member' && e.id === 'node-b',
      );
      expect(losingMemberB1Entry).toBeDefined();
      if (!losingMemberB1Entry) throw new Error('Expected member:node-b entry in admitB1 delta');
      const staleConflictNoEpochDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-a',
        senderIdentityPrivatePem: matA.nodeKeys.identityPrivatePem,
        entries: [losingMemberB1Entry],
      });
      const replayedPostMerge = nodeC.applySignedAuthorityDelta(staleConflictNoEpochDelta);
      expect(replayedPostMerge.ok).toBe(true);
      expect(nodeC.getStatus().keyGeneration).toBe(2);
      expect(nodeB2.getStatus().keyGeneration).toBe(2);
      expect(authorityDeltaBroadcastsFromC).toBe(broadcastsAfterRotation);

      // 5. Superseded B1 is completely LOCKED OUT of gen=2:
      const b1PostConflictEnv = nodeB1.sendEnvelope('r16.b1.postconflict', { from: 'B1-stale' }, '*');
      expect(b1PostConflictEnv.gen).toBe(1);
      const envelopesAtB2: ClusterEnvelope[] = [];
      const offB2 = nodeB2.onEnvelope((env) => envelopesAtB2.push(env));
      const rejCBefore = nodeC.getTelemetry().rejectedFrames;
      const rejB2Before = nodeB2.getTelemetry().rejectedFrames;

      deliverDirectToC.fn?.('node-b', JSON.stringify(b1PostConflictEnv));
      deliverDirectToB2.fn?.('node-b', JSON.stringify(b1PostConflictEnv));

      expect(envelopesAtC.some((e) => e.kind === 'r16.b1.postconflict')).toBe(false);
      expect(envelopesAtB2.some((e) => e.kind === 'r16.b1.postconflict')).toBe(false);
      expect(nodeC.getTelemetry().rejectedFrames).toBeGreaterThan(rejCBefore);
      expect(nodeB2.getTelemetry().rejectedFrames).toBeGreaterThan(rejB2Before);

      // Even if B1 intercepts node-c's gen=2 delta, B1 cannot unseal gen=2 and is self-revoked.
      const gen2DeltaFromC = capturedSignedDeltasFromC[capturedSignedDeltasFromC.length - 1];
      expect(gen2DeltaFromC).toBeDefined();
      if (!gen2DeltaFromC) throw new Error('Expected gen=2 delta from node-c');
      deliverDirectToB1.fn?.('node-c', JSON.stringify({ kind: 'authority.signed', delta: gen2DeltaFromC }));
      expect(nodeB1.isMemberRevoked('node-b')).toBe(true);
      expect(readPersistedMaterial(storeB1).keyEpochs.every((e) => e.revoked === true)).toBe(true);
      expect(() => nodeB1.sendEnvelope('r16.b1.afterevict', { nope: true })).toThrow(
        /revoked|no active symmetric group key/i,
      );

      // Active B2 and node-c exchange gen=2 envelopes cleanly.
      const envFromB2 = nodeB2.sendEnvelope('r16.b2.gen2', { ok: true }, 'node-c');
      expect(envFromB2.gen).toBe(2);
      expect(envelopesAtC.some((e) => e.kind === 'r16.b2.gen2')).toBe(true);

      offC();
      offB2();
    } finally {
      await nodeA.dispose();
      await nodeC.dispose();
      await nodeB1.dispose();
      await nodeB2.dispose();
      dbA.close();
      dbC.close();
      dbB1.close();
      dbB2.close();
    }
  });

  test('conflicting incoming keypair delta sealing the exact active symmetric key triggers forward rekey even when winning keypair is already pinned, with zero re-rotation on replay', async () => {
    const clock = new FakeClusterClock(1_767_100_000_000);
    const mesh = new MemoryClusterMesh();
    const dbA = openMemDb();
    const dbC = openMemDb();
    const dbB2 = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeC = createEphemeralClusterSecretStore();
    const storeB2 = createEphemeralClusterSecretStore();

    let broadcastsFromC = 0;
    const transportC = mesh.attach('node-c');
    const spyC: ClusterTransport = {
      send: (peerId, raw) => {
        try {
          const parsed = JSON.parse(raw) as { kind?: unknown };
          if (parsed.kind === 'authority.signed') broadcastsFromC += 1;
        } catch {
          // ignore
        }
        transportC.send(peerId, raw);
      },
      onMessage: (handler) => transportC.onMessage(handler),
      close: () => transportC.close(),
    };

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      version: '4.1.0',
      clock,
      secretStore: storeA,
      transport: mesh.attach('node-a'),
    });
    const nodeC = new ClusterGroupRuntime({
      db: dbC,
      nodeId: 'node-c',
      version: '4.1.0',
      clock,
      secretStore: storeC,
      transport: spyC,
    });
    const nodeB2 = new ClusterGroupRuntime({
      db: dbB2,
      nodeId: 'node-b',
      version: '4.1.0',
      clock,
      secretStore: storeB2,
      transport: mesh.attach('node-b'),
    });

    try {
      const created = await nodeA.createGroup({ name: 'r16-same-key-exposure' });
      const keysC = generateNodeKeyBundle();
      const admitC = await nodeA.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'node-c',
        candidateLabel: 'node-c',
        candidateVersion: '4.1.0',
        candidatePublicKeys: {
          identityPublicPem: keysC.identityPublicPem,
          agreementPublicPem: keysC.agreementPublicPem,
        },
      });
      expect(admitC.ok).toBe(true);
      if (!admitC.ok) throw new Error(admitC.reason);
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);

      const keysB2 = generateNodeKeyBundle();
      const admitB2 = await nodeC.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'node-b',
        candidateLabel: 'node-b-2',
        candidateVersion: '4.1.0',
        candidatePublicKeys: {
          identityPublicPem: keysB2.identityPublicPem,
          agreementPublicPem: keysB2.agreementPublicPem,
        },
      });
      expect(admitB2.ok).toBe(true);
      if (!admitB2.ok) throw new Error(admitB2.reason);
      expect(nodeB2.joinFromAdmissionBundle({ nodeKeys: keysB2, bundle: admitB2.bundle }).ok).toBe(true);

      // Rotate to gen=2 so key-epoch:2 ALREADY pins {node-a, node-b(B2), node-c}.
      clock.advance(1_000);
      expect((await nodeC.rotateKeys({ revokePrevious: true })).keyGeneration).toBe(2);
      expect(nodeA.getStatus().keyGeneration).toBe(2);
      expect(nodeB2.getStatus().keyGeneration).toBe(2);

      const epoch2Doc = nodeC.getAuthorityDocument()!;
      const digestsAt2 = epoch2Doc.entries[authorityEntryKey('key-epoch', '2')]?.state
        .recipientAgreementKeyDigests as Record<string, string>;
      expect(digestsAt2['node-b']).toBe(digestAgreementPem(keysB2.agreementPublicPem));

      // Construct a CRDT-losing signed delta from node-a with conflicting non-revoked member:node-b (B1)
      // that literally seals the EXACT active gen=2 symmetric key K2!
      const matA = readPersistedMaterial(storeA);
      const activeK2 = matA.keyEpochs.find((e) => e.gen === 2 && !e.revoked);
      expect(activeK2).toBeDefined();
      if (!activeK2) throw new Error('Expected active gen=2 key on node-a');

      const keysB1 = generateNodeKeyBundle();
      const existingMemberB = epoch2Doc.entries[authorityEntryKey('member', 'node-b')]!;
      // Same revision=1 with lexicographically smaller origin 'node-a' < 'node-c' loses CRDT merge to B2.
      const losingMemberB1: AuthorityEntry = {
        kind: 'member',
        id: existingMemberB.id,
        revision: existingMemberB.revision,
        origin: 'node-a',
        state: {
          ...existingMemberB.state,
          identityPublicPem: keysB1.identityPublicPem,
          agreementPublicPem: keysB1.agreementPublicPem,
        },
      };

      const conflictingGen2Delta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-a',
        senderIdentityPrivatePem: matA.nodeKeys.identityPrivatePem,
        entries: [losingMemberB1],
        currentKeyEpoch: { gen: 2, keyBase64Url: activeK2.keyBase64Url },
        activeMembers: [
          { nodeId: 'node-a', agreementPublicPem: matA.nodeKeys.agreementPublicPem },
          { nodeId: 'node-c', agreementPublicPem: keysC.agreementPublicPem },
          { nodeId: 'node-b', agreementPublicPem: keysB1.agreementPublicPem },
        ],
      });

      const broadcastsBefore = broadcastsFromC;
      clock.advance(1_000);
      expect(nodeC.applySignedAuthorityDelta(conflictingGen2Delta).ok).toBe(true);

      // Even though key-epoch:2 already pinned B2, node-c MUST rotate immediately to gen=3 (revoking gen=2)!
      expect(nodeC.getStatus().keyGeneration).toBe(3);
      expect(nodeB2.getStatus().keyGeneration).toBe(3);
      expect(nodeA.getStatus().keyGeneration).toBe(3);
      expect(nodeC.isAuthorityRevoked('key-epoch', '2')).toBe(true);
      expect(broadcastsFromC - broadcastsBefore).toBe(1);

      // Replaying the exact same gen=2 conflicting delta at gen=3 MUST cause ZERO re-rotation!
      const broadcastsAfter = broadcastsFromC;
      const exactReplay = nodeC.applySignedAuthorityDelta(conflictingGen2Delta);
      expect(exactReplay.ok).toBe(false);
      expect(exactReplay.reason).toMatch(/revoked key-epoch/i);
      expect(nodeC.getStatus().keyGeneration).toBe(3);
      expect(broadcastsFromC).toBe(broadcastsAfter);

      // Even if a delta carries a new benign entry alongside losingMemberB1 + stale gen=2 K2
      // (so authorityChanged === true and applySignedAuthorityDelta reaches the post-merge exposure check),
      // res.unsealedKeyEpoch.gen (2) !== currentGenAfterMerge (3) and key-epoch:3 already pins B2 -> ZERO re-rotation!
      const benignTokenEntry: AuthorityEntry = {
        kind: 'device-token',
        id: 'tok-benign-replay',
        revision: 1,
        origin: 'node-a',
        state: { label: 'benign' },
      };
      const conflictingGen2WithNewEntry = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-a',
        senderIdentityPrivatePem: matA.nodeKeys.identityPrivatePem,
        entries: [losingMemberB1, benignTokenEntry],
        currentKeyEpoch: { gen: 2, keyBase64Url: activeK2.keyBase64Url },
        activeMembers: [
          { nodeId: 'node-a', agreementPublicPem: matA.nodeKeys.agreementPublicPem },
          { nodeId: 'node-c', agreementPublicPem: keysC.agreementPublicPem },
          { nodeId: 'node-b', agreementPublicPem: keysB1.agreementPublicPem },
        ],
      });
      expect(nodeC.applySignedAuthorityDelta(conflictingGen2WithNewEntry).ok).toBe(true);
      expect(nodeC.getStatus().keyGeneration).toBe(3);
      expect(broadcastsFromC).toBe(broadcastsAfter);
    } finally {
      await nodeA.dispose();
      await nodeC.dispose();
      await nodeB2.dispose();
      dbA.close();
      dbC.close();
      dbB2.close();
    }
  });

  test('key-epoch entries omitting or malforming knownRevokedMemberIds, recipientAgreementKeyDigests, or recipientNodeIds fail CLOSED even on a newly installed higher epoch', async () => {
    interface MetadataCase {
      readonly name: string;
      readonly mutateState: (state: Record<string, unknown>) => void;
    }

    const malformedCases: readonly MetadataCase[] = [
      {
        name: 'omitted knownRevokedMemberIds',
        mutateState: (s) => {
          delete s.knownRevokedMemberIds;
        },
      },
      {
        name: 'non-array knownRevokedMemberIds (object)',
        mutateState: (s) => {
          s.knownRevokedMemberIds = { bob: true };
        },
      },
      {
        name: 'knownRevokedMemberIds containing non-string element',
        mutateState: (s) => {
          s.knownRevokedMemberIds = ['bob', 42];
        },
      },
      {
        name: 'knownRevokedMemberIds containing empty string element',
        mutateState: (s) => {
          s.knownRevokedMemberIds = ['bob', ''];
        },
      },
      {
        name: 'omitted recipientAgreementKeyDigests',
        mutateState: (s) => {
          delete s.recipientAgreementKeyDigests;
        },
      },
      {
        name: 'non-object recipientAgreementKeyDigests (array)',
        mutateState: (s) => {
          s.recipientAgreementKeyDigests = ['node-a', 'node-c'];
        },
      },
      {
        name: 'omitted recipientNodeIds',
        mutateState: (s) => {
          delete s.recipientNodeIds;
        },
      },
      {
        name: 'non-array recipientNodeIds (string)',
        mutateState: (s) => {
          s.recipientNodeIds = 'node-a,node-c';
        },
      },
      {
        name: 'empty recipientNodeIds array',
        mutateState: (s) => {
          s.recipientNodeIds = [];
        },
      },
      {
        name: 'recipientNodeIds containing non-string element',
        mutateState: (s) => {
          s.recipientNodeIds = ['node-a', 'node-c', 99];
        },
      },
      {
        name: 'recipientNodeIds containing empty string element',
        mutateState: (s) => {
          s.recipientNodeIds = ['node-a', ''];
        },
      },
    ];

    async function runScenario(
      mutateState?: (state: Record<string, unknown>) => void,
    ): Promise<{ readonly genAfter: number; readonly epoch3Revoked: boolean; readonly epoch4Exists: boolean }> {
      const clock = new FakeClusterClock(1_767_200_000_000);
      const mesh = new MemoryClusterMesh();
      const dbA = openMemDb();
      const dbB = openMemDb();
      const dbC = openMemDb();
      const storeA = createEphemeralClusterSecretStore();
      const storeB = createEphemeralClusterSecretStore();
      const storeC = createEphemeralClusterSecretStore();

      const nodeA = new ClusterGroupRuntime({
        db: dbA,
        nodeId: 'node-a',
        version: '4.1.0',
        clock,
        secretStore: storeA,
        transport: mesh.attach('node-a'),
      });
      const nodeB = new ClusterGroupRuntime({
        db: dbB,
        nodeId: 'bob',
        version: '4.1.0',
        clock,
        secretStore: storeB,
        transport: mesh.attach('bob'),
      });
      const nodeC = new ClusterGroupRuntime({
        db: dbC,
        nodeId: 'node-c',
        version: '4.1.0',
        clock,
        secretStore: storeC,
        transport: mesh.attach('node-c'),
      });

      try {
        const created = await nodeA.createGroup({ name: 'r16-fail-closed-metadata' });
        const keysB = generateNodeKeyBundle();
        const keysC = generateNodeKeyBundle();

        const admitB = await nodeA.admitMember({
          joinKey: created.joinKey,
          candidateNodeId: 'bob',
          candidateLabel: 'bob',
          candidateVersion: '4.1.0',
          candidatePublicKeys: {
            identityPublicPem: keysB.identityPublicPem,
            agreementPublicPem: keysB.agreementPublicPem,
          },
        });
        expect(admitB.ok).toBe(true);
        if (!admitB.ok) throw new Error(admitB.reason);
        expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

        const admitC = await nodeA.admitMember({
          joinKey: created.joinKey,
          candidateNodeId: 'node-c',
          candidateLabel: 'node-c',
          candidateVersion: '4.1.0',
          candidatePublicKeys: {
            identityPublicPem: keysC.identityPublicPem,
            agreementPublicPem: keysC.agreementPublicPem,
          },
        });
        expect(admitC.ok).toBe(true);
        if (!admitC.ok) throw new Error(admitC.reason);
        expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);

        // Evict bob so a revoked member slot ('bob') exists in doc at gen=2 across {node-a, node-c}.
        clock.advance(1_000);
        const evict = nodeA.forgetMember('bob', 'removed-for-test');
        expect(evict.ok).toBe(true);
        expect(nodeA.getStatus().keyGeneration).toBe(2);
        expect(nodeC.getStatus().keyGeneration).toBe(2);

        // Partition node-a <-> node-c so we deliver ONLY our crafted gen=3 delta to node-c.
        mesh.setPartition('node-a', 'node-c', true);
        clock.advance(1_000);

        const matA = readPersistedMaterial(storeA);
        const key3 = generateSymmetricGroupKey();
        const state3: Record<string, unknown> = {
          gen: 3,
          createdAt: clock.now(),
          keyCommitment: keyCommitment(created.groupId, 3, key3),
          recipientNodeIds: ['node-a', 'node-c'],
          recipientAgreementKeyDigests: {
            'node-a': digestAgreementPem(matA.nodeKeys.agreementPublicPem),
            'node-c': digestAgreementPem(keysC.agreementPublicPem),
          },
          knownRevokedMemberIds: ['bob'],
        };
        if (mutateState) {
          mutateState(state3);
        }

        const epoch3Entry: AuthorityEntry = {
          kind: 'key-epoch',
          id: '3',
          revision: 1,
          origin: 'node-a',
          state: state3,
        };

        // Note: NO new member revocations in this delta, and gen=3 > prevGen=2 ->
        // installedNewHigherEpoch === true (revocationObservedWithoutEpochAdvance === false)!
        const delta3 = buildSignedAuthorityDelta({
          groupId: created.groupId,
          senderNodeId: 'node-a',
          senderIdentityPrivatePem: matA.nodeKeys.identityPrivatePem,
          entries: [epoch3Entry],
          currentKeyEpoch: { gen: 3, keyBase64Url: key3 },
          activeMembers: [
            { nodeId: 'node-a', agreementPublicPem: matA.nodeKeys.agreementPublicPem },
            { nodeId: 'node-c', agreementPublicPem: keysC.agreementPublicPem },
          ],
        });

        const applied = nodeC.applySignedAuthorityDelta(delta3);
        expect(applied.ok).toBe(true);

        const docAfter = nodeC.getAuthorityDocument()!;
        const epoch4 = docAfter.entries[authorityEntryKey('key-epoch', '4')];
        return {
          genAfter: nodeC.getStatus().keyGeneration,
          epoch3Revoked: isEffectivelyRevoked(docAfter, 'key-epoch', '3'),
          epoch4Exists: epoch4 !== undefined && !isEffectivelyRevoked(docAfter, 'key-epoch', '4'),
        };
      } finally {
        await nodeA.dispose();
        await nodeB.dispose();
        await nodeC.dispose();
        dbA.close();
        dbB.close();
        dbC.close();
      }
    }

    // Positive control: a complete, valid gen=3 key-epoch is accepted cleanly at gen=3 with ZERO forward rekey.
    const validResult = await runScenario();
    expect(validResult.genAfter).toBe(3);
    expect(validResult.epoch3Revoked).toBe(false);
    expect(validResult.epoch4Exists).toBe(false);

    // Every malformed/omitted metadata variant MUST fail CLOSED and immediately forward-rekey to gen=4 (revoking gen=3)!
    for (const c of malformedCases) {
      const res = await runScenario(c.mutateState);
      expect({ case: c.name, ...res }).toEqual({
        case: c.name,
        genAfter: 4,
        epoch3Revoked: true,
        epoch4Exists: true,
      });
    }
  });
});
