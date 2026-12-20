import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import {
  authorityEntryKey,
  buildSignedAuthorityDelta,
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  ClusterGroupRuntime,
  ClusterKeyring,
  computeRevokedMembersDigest,
  createEphemeralClusterSecretStore,
  deriveEpochSubkey,
  FakeClusterClock,
  generateNodeKeyBundle,
  generateSymmetricGroupKey,
  isEffectivelyRevoked,
  isLogicalMemberActive,
  isValidSymmetricGroupKey,
  keyCommitment,
  MemoryClusterMesh,
  selectAuthoritativeMemberSlot,
  verifyAndApplyAuthorityDelta,
  type AuthorityEntry,
  type ClusterTransport,
  type SignedAuthorityDelta,
} from './index.ts';

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function openMemDb(): Database {
  return new Database(':memory:');
}

/**
 * Produce a 43-character non-canonical base64url string whose decoded bytes are
 * byte-for-byte identical to `canonicalKey` (32 bytes), by flipping an unused trailing
 * padding bit in the 43rd character.
 */
function makeNonCanonicalTrailingBitKey(canonicalKey: string): string {
  expect(isValidSymmetricGroupKey(canonicalKey)).toBe(true);
  const lastChar = canonicalKey[canonicalKey.length - 1]!;
  const idx = BASE64URL_ALPHABET.indexOf(lastChar);
  expect(idx).toBeGreaterThanOrEqual(0);
  // Flip the lowest unused padding bit (bit 0 of the 6-bit sextet; 32 bytes = 256 bits, 43*6 = 258 bits)
  const mutatedChar = BASE64URL_ALPHABET[idx ^ 1]!;
  const mutated = canonicalKey.slice(0, -1) + mutatedChar;
  expect(mutated).not.toBe(canonicalKey);
  expect(Buffer.from(mutated, 'base64url').length).toBe(32);
  expect(Buffer.from(mutated, 'base64url').equals(Buffer.from(canonicalKey, 'base64url'))).toBe(true);
  expect(isValidSymmetricGroupKey(mutated)).toBe(false);
  return mutated;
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

describe('security & convergence regressions', () => {
  test('non-canonical 32-byte keyBase64Url (padded and trailing-bit-mutated) is rejected cleanly with zero partial state mutation', async () => {
    const clock = new FakeClusterClock(1_766_000_000_000);
    const canonicalKey = generateSymmetricGroupKey();
    const paddedKey = `${canonicalKey}=`;
    const trailingBitKey = makeNonCanonicalTrailingBitKey(canonicalKey);

    expect(Buffer.from(paddedKey, 'base64url').length).toBe(32);
    expect(Buffer.from(paddedKey, 'base64url').equals(Buffer.from(canonicalKey, 'base64url'))).toBe(true);
    expect(isValidSymmetricGroupKey(paddedKey)).toBe(false);

    // 1. deriveEpochSubkey and keyCommitment enforce canonical base64url 32-byte keys symmetrically
    const probeGroupId = 'g0123456789abcdef';
    expect(() => deriveEpochSubkey(paddedKey, probeGroupId, 1, 'commitment')).toThrow(/canonical 32-byte/i);
    expect(() => deriveEpochSubkey(trailingBitKey, probeGroupId, 1, 'aead')).toThrow(/canonical 32-byte/i);
    expect(() => keyCommitment(probeGroupId, 1, paddedKey)).toThrow(/canonical 32-byte/i);
    expect(() => keyCommitment(probeGroupId, 1, trailingBitKey)).toThrow(/canonical 32-byte/i);

    const dbA = openMemDb();
    const dbB = openMemDb();
    const dbExisting = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();
    const storeExisting = createEphemeralClusterSecretStore();

    let deliverToB: ((fromPeerId: string, raw: string) => void) | null = null;
    const transportB: ClusterTransport = {
      send() {},
      onMessage(handler) {
        deliverToB = handler;
        return () => {
          deliverToB = null;
        };
      },
      close() {},
    };

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      clock,
      secretStore: storeA,
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      clock,
      secretStore: storeB,
      transport: transportB,
    });
    const nodeExisting = new ClusterGroupRuntime({
      db: dbExisting,
      nodeId: 'node-existing',
      clock,
      secretStore: storeExisting,
    });

    try {
      const created = await nodeA.createGroup({ name: 'canonical-key-group' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'node-b',
        candidateLabel: 'node-b',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
      });
      expect(admitB.ok).toBe(true);
      if (!admitB.ok) throw new Error(admitB.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      const matA = readPersistedMaterial(storeA);
      const activeMembersA = nodeA
        .listMembers()
        .filter((m) => !m.revoked)
        .map((m) => ({ nodeId: m.nodeId, agreementPublicPem: m.agreementPublicPem }));

      // Build gen-2 deltas whose key-epoch:2 commitment is valid for `canonicalKey`,
      // but whose sealedKeyEpochs carries `paddedKey` or `trailingBitKey`!
      const validCommitment2 = keyCommitment(created.groupId, 2, canonicalKey);
      const baseDocA = nodeA.getAuthorityDocument()!;
      const epoch2Entry: AuthorityEntry = {
        kind: 'key-epoch',
        id: '2',
        revision: 1,
        origin: 'node-a',
        state: {
          gen: 2,
          createdAt: clock.now(),
          keyCommitment: validCommitment2,
          recipientNodeIds: ['node-a', 'node-b'],
          recipientAgreementKeyDigests: {
            'node-a': digestAgreementPem(matA.nodeKeys.agreementPublicPem),
            'node-b': digestAgreementPem(keysB.agreementPublicPem),
          },
          knownRevokedMemberIds: [],
        },
      };
      const entriesWithEpoch2: AuthorityEntry[] = [...Object.values(baseDocA.entries), epoch2Entry];

      for (const badKey of [paddedKey, trailingBitKey]) {
        const badDelta = buildSignedAuthorityDelta({
          groupId: created.groupId,
          senderNodeId: 'node-a',
          senderIdentityPrivatePem: matA.nodeKeys.identityPrivatePem,
          entries: entriesWithEpoch2,
          currentKeyEpoch: {
            gen: 2,
            keyBase64Url: badKey,
            joinVerifier: matA.joinVerifier,
          },
          activeMembers: activeMembersA,
        });

        // 2. verifyAndApplyAuthorityDelta MUST reject non-canonical keyBase64Url without mutating doc
        const docBefore = nodeB.getAuthorityDocument()!;
        const directRes = verifyAndApplyAuthorityDelta({
          doc: docBefore,
          delta: badDelta,
          senderKeys: {
            identityPublicPem: matA.nodeKeys.identityPublicPem,
            agreementPublicPem: matA.nodeKeys.agreementPublicPem,
          },
          localNodeId: 'node-b',
          localAgreementPrivatePem: keysB.agreementPrivatePem,
        });
        expect(directRes.ok).toBe(false);
        expect(directRes.doc).toBe(docBefore);
        expect(directRes.reason).toMatch(/keyBase64Url/i);

        // 3. applySignedAuthorityDelta MUST reject cleanly with ZERO state mutation on nodeB
        const digestBefore = nodeB.getStatus().authorityDigest;
        const genBefore = nodeB.getStatus().keyGeneration;
        const rejBefore = nodeB.getTelemetry().rejectedFrames;
        const applied = nodeB.applySignedAuthorityDelta(badDelta);
        expect(applied.ok).toBe(false);
        expect(nodeB.getStatus().authorityDigest).toBe(digestBefore);
        expect(nodeB.getStatus().keyGeneration).toBe(genBefore);
        expect(nodeB.getAuthorityDocument()!.entries[authorityEntryKey('key-epoch', '2')]).toBeUndefined();
        expect(nodeB.getTelemetry().rejectedFrames).toBe(rejBefore + 1);

        // 4. Wire delivery via handleIncomingRaw MUST never throw and MUST increment rejectedFrames
        expect(deliverToB).not.toBeNull();
        const rejBeforeWire = nodeB.getTelemetry().rejectedFrames;
        expect(() =>
          deliverToB!('node-a', JSON.stringify({ kind: 'authority.signed', delta: badDelta })),
        ).not.toThrow();
        expect(nodeB.getTelemetry().rejectedFrames).toBe(rejBeforeWire + 1);
        expect(nodeB.getStatus().authorityDigest).toBe(digestBefore);
        expect(nodeB.getStatus().keyGeneration).toBe(genBefore);
      }

      // 5. joinFromAdmissionBundle with a non-canonical keyBase64Url on a node ALREADY in an existing group
      //    MUST fail cleanly with ZERO partial mutation to its existing group, config, or election state!
      const existingCreated = await nodeExisting.createGroup({ name: 'keep-me-intact' });
      nodeExisting.setReplicatedConfig('automation.keep', 'still-here');
      clock.advance(10_000);
      await nodeExisting.waitUntilSettled();
      const existingDigestBefore = nodeExisting.getStatus().authorityDigest;
      const existingRolesBefore = nodeExisting.roles.holds('payments');
      expect(existingRolesBefore).toBe(true);

      const keysExistingNew = generateNodeKeyBundle();
      const admitExisting = await nodeA.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'node-existing',
        candidateLabel: 'node-existing',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysExistingNew.identityPublicPem,
          agreementPublicPem: keysExistingNew.agreementPublicPem,
        },
      });
      expect(admitExisting.ok).toBe(true);
      if (!admitExisting.ok) throw new Error(admitExisting.reason);

      const currentEpoch1Key = matA.keyEpochs.find((e) => e.gen === 1)!.keyBase64Url;
      const badEpoch1Key = makeNonCanonicalTrailingBitKey(currentEpoch1Key);
      const badAdmissionDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-a',
        senderIdentityPrivatePem: matA.nodeKeys.identityPrivatePem,
        entries: Object.values(nodeA.getAuthorityDocument()!.entries),
        currentKeyEpoch: {
          gen: 1,
          keyBase64Url: badEpoch1Key,
          joinVerifier: matA.joinVerifier,
        },
        activeMembers: nodeA
          .listMembers()
          .filter((m) => !m.revoked)
          .map((m) => ({ nodeId: m.nodeId, agreementPublicPem: m.agreementPublicPem })),
      });

      const joinRes = nodeExisting.joinFromAdmissionBundle({
        nodeKeys: keysExistingNew,
        bundle: {
          ...admitExisting.bundle,
          authorityDelta: badAdmissionDelta,
        },
      });
      expect(joinRes.ok).toBe(false);
      // Verify ZERO partial state mutation on nodeExisting!
      expect(nodeExisting.getStatus().groupId).toBe(existingCreated.groupId);
      expect(nodeExisting.getStatus().groupName).toBe('keep-me-intact');
      expect(nodeExisting.getStatus().authorityDigest).toBe(existingDigestBefore);
      expect(nodeExisting.getStatus().keyGeneration).toBe(1);
      expect(nodeExisting.getConfigReplica().entries['automation.keep']?.value).toBe('still-here');
      expect(nodeExisting.roles.holds('payments')).toBe(true);
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      await nodeExisting.dispose();
      dbA.close();
      dbB.close();
      dbExisting.close();
    }
  });

  test('locally-revoked currentGen receiving a valid same-gen delta does NOT throw in replaceCurrentGeneration and forward-rekeys cleanly to prevGen + 1', async () => {
    const clock = new FakeClusterClock(1_766_001_000_000);
    const mesh = new MemoryClusterMesh();
    const dbA = openMemDb();
    const dbB = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      clock,
      secretStore: storeA,
      transport: mesh.attach('node-a'),
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      clock,
      secretStore: storeB,
      transport: mesh.attach('node-b'),
    });
    let nodeBRevoked: ClusterGroupRuntime | null = null;

    try {
      const created = await nodeA.createGroup({ name: 'revoked-current-gen' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'node-b',
        candidateLabel: 'node-b',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
      });
      expect(admitB.ok).toBe(true);
      if (!admitB.ok) throw new Error(admitB.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      // Advance both nodes to gen 2
      const rot2 = await nodeA.rotateKeys();
      expect(rot2.keyGeneration).toBe(2);
      expect(nodeB.getStatus().keyGeneration).toBe(2);

      // Simulate local fail-closed revocation of currentGen=2 on nodeB (while key-epoch:2 is NOT revoked in authority)
      await nodeB.dispose();
      const matB = readPersistedMaterial(storeB);
      const revokedMatB: PersistedMaterialShape = {
        ...matB,
        keyEpochs: matB.keyEpochs.map((e) => (e.gen === 2 ? { ...e, revoked: true } : e)),
      };
      storeB.set(CLUSTER_GROUP_MATERIAL_SECRET_KEY, JSON.stringify(revokedMatB), 'daemon-needed');

      nodeBRevoked = new ClusterGroupRuntime({
        db: dbB,
        nodeId: 'node-b',
        clock,
        secretStore: storeB,
        transport: mesh.attach('node-b'),
      });
      expect(nodeBRevoked.getStatus().keyGeneration).toBe(2);
      expect(readPersistedMaterial(storeB).keyEpochs.find((e) => e.gen === 2)?.revoked).toBe(true);
      expect(nodeBRevoked.isAuthorityRevoked('key-epoch', '2')).toBe(false);

      // Disconnect mesh briefly so we can invoke applySignedAuthorityDelta directly and verify no throw
      mesh.setPartition('node-a', 'node-b', true);
      nodeA.renameGroup('renamed-at-gen-2');
      const matA = readPersistedMaterial(storeA);
      const keyA2 = matA.keyEpochs.find((e) => e.gen === 2)!;
      const sameGenDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-a',
        senderIdentityPrivatePem: matA.nodeKeys.identityPrivatePem,
        entries: Object.values(nodeA.getAuthorityDocument()!.entries),
        currentKeyEpoch: {
          gen: 2,
          keyBase64Url: keyA2.keyBase64Url,
          joinVerifier: matA.joinVerifier,
        },
        activeMembers: nodeA
          .listMembers()
          .filter((m) => !m.revoked)
          .map((m) => ({ nodeId: m.nodeId, agreementPublicPem: m.agreementPublicPem })),
      });

      // Heal partition so nodeBRevoked's automatic forward-rekey delta reaches nodeA too!
      mesh.setPartition('node-a', 'node-b', false);
      let applyResult: { readonly ok: boolean; readonly reason?: string | undefined } | undefined;
      expect(() => {
        applyResult = nodeBRevoked!.applySignedAuthorityDelta(sameGenDelta);
      }).not.toThrow();
      expect(applyResult?.ok).toBe(true);

      // nodeBRevoked MUST have automatically forward-rekeyed from revoked gen 2 -> active gen 3,
      // revoking key-epoch:2 in authority, and nodeA MUST converge to gen 3 cleanly!
      expect(nodeBRevoked.getStatus().keyGeneration).toBe(3);
      expect(nodeBRevoked.isAuthorityRevoked('key-epoch', '2')).toBe(true);
      expect(readPersistedMaterial(storeB).keyEpochs.find((e) => e.gen === 3)?.revoked).toBeUndefined();
      expect(nodeA.getStatus().keyGeneration).toBe(3);
      expect(nodeA.isAuthorityRevoked('key-epoch', '2')).toBe(true);
      expect(nodeA.getStatus().authorityDigest).toBe(nodeBRevoked.getStatus().authorityDigest);

      // Post-rekey encrypted config traffic works in both directions!
      nodeA.setReplicatedConfig('automation.afterGen3', 'from-a');
      nodeBRevoked.setReplicatedConfig('automation.replyGen3', 'from-b');
      expect(nodeBRevoked.getConfigReplica().entries['automation.afterGen3']?.value).toBe('from-a');
      expect(nodeA.getConfigReplica().entries['automation.replyGen3']?.value).toBe('from-b');

      // Unit symmetry check on ClusterKeyring.replaceCurrentGeneration:
      // identical key preserves senderReplay protection; distinct key clears gen replay entries.
      const k1 = generateSymmetricGroupKey();
      const k2 = generateSymmetricGroupKey();
      const senderRing = new ClusterKeyring([{ gen: 1, keyBase64Url: k1, createdAt: 1_000 }]);
      const receiverRing = new ClusterKeyring([{ gen: 1, keyBase64Url: k1, createdAt: 1_000 }]);
      const wireFrame = JSON.stringify(
        senderRing.seal({
          groupId: created.groupId,
          senderId: 'node-a',
          kind: 'ping',
          payload: { n: 1 },
          nowMs: 2_000,
          seq: 1,
        }),
      );
      expect(receiverRing.verify(wireFrame, created.groupId, 2_000).ok).toBe(true);
      // Replacing with the SAME key MUST NOT wipe senderReplay
      receiverRing.replaceCurrentGeneration(1, k1, 2_500);
      expect(receiverRing.verify(wireFrame, created.groupId, 2_500).ok).toBe(false);
      // Replacing with a DIFFERENT key clears gen-1 replay entries so traffic under k2 succeeds at seq=1
      receiverRing.replaceCurrentGeneration(1, k2, 3_000);
      const senderRing2 = new ClusterKeyring([{ gen: 1, keyBase64Url: k2, createdAt: 3_000 }]);
      const wireFrame2 = JSON.stringify(
        senderRing2.seal({
          groupId: created.groupId,
          senderId: 'node-a',
          kind: 'ping',
          payload: { n: 2 },
          nowMs: 3_100,
          seq: 1,
        }),
      );
      expect(receiverRing.verify(wireFrame2, created.groupId, 3_100).ok).toBe(true);
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      await nodeBRevoked?.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('concurrent keypair-rotation re-admission + same-gen rotateKeys() where stale-keypair epoch wins CRDT tie-break forces safe gen-3 rekey with zero ping-pong and locks out compromised keypair', async () => {
    const clock = new FakeClusterClock(1_766_002_000_000);
    const mesh = new MemoryClusterMesh();
    const dbA = openMemDb();
    const dbB1 = openMemDb();
    const dbB2 = openMemDb();
    const dbC = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeB1 = createEphemeralClusterSecretStore();
    const storeB2 = createEphemeralClusterSecretStore();
    const storeC = createEphemeralClusterSecretStore();

    // 'z-alice' > 'carol', so z-alice's stale-keypair gen-2 epoch (K_A) WINS same-gen CRDT tie-break!
    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'z-alice',
      label: 'z-alice',
      clock,
      secretStore: storeA,
      transport: mesh.attach('z-alice'),
    });
    const nodeB1 = new ClusterGroupRuntime({
      db: dbB1,
      nodeId: 'bob',
      label: 'bob-old',
      clock,
      secretStore: storeB1,
      transport: mesh.attach('bob'),
    });
    const nodeC = new ClusterGroupRuntime({
      db: dbC,
      nodeId: 'carol',
      label: 'carol',
      clock,
      secretStore: storeC,
      transport: mesh.attach('carol'),
    });
    let nodeB2: ClusterGroupRuntime | null = null;

    try {
      const created = await nodeA.createGroup({ name: 'keypair-readmit-race' });

      // Verify key-epoch:1 records recipientAgreementKeyDigests on creation
      const epoch1State = nodeA.getAuthorityDocument()!.entries[authorityEntryKey('key-epoch', '1')]?.state;
      expect(epoch1State?.recipientAgreementKeyDigests).toBeDefined();

      const keysB1 = generateNodeKeyBundle();
      const admitB1 = await nodeA.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'bob',
        candidateLabel: 'bob-v1',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysB1.identityPublicPem,
          agreementPublicPem: keysB1.agreementPublicPem,
        },
      });
      expect(admitB1.ok).toBe(true);
      if (!admitB1.ok) throw new Error(admitB1.reason);
      expect(nodeB1.joinFromAdmissionBundle({ nodeKeys: keysB1, bundle: admitB1.bundle }).ok).toBe(true);

      const keysC = generateNodeKeyBundle();
      const admitC = await nodeA.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'carol',
        candidateLabel: 'carol',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysC.identityPublicPem,
          agreementPublicPem: keysC.agreementPublicPem,
        },
      });
      expect(admitC.ok).toBe(true);
      if (!admitC.ok) throw new Error(admitC.reason);
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);

      // Partition z-alice <-> carol and carol <-> bob (old bob still talks to z-alice!)
      mesh.setPartition('z-alice', 'carol', true);
      mesh.setPartition('carol', 'bob', true);

      // 1. Concurrently:
      //    - z-alice rotates keys to gen 2 (K_A, sealed for compromised bob keysB1!)
      //    - carol re-admits bob with fresh keypair keysB2 (keypairChanged = true, SAME join key!) -> gen 2 (K_C)
      const rotZAlice = await nodeA.rotateKeys();
      expect(rotZAlice.keyGeneration).toBe(2);
      // Compromised bob (keysB1) actually received z-alice's gen-2 key K_A!
      expect(nodeB1.getStatus().keyGeneration).toBe(2);
      const bobStolenKey1 = readPersistedMaterial(storeB1).keyEpochs.find((e) => e.gen === 1)!;
      const bobStolenKey2 = readPersistedMaterial(storeB1).keyEpochs.find((e) => e.gen === 2)!;
      expect(bobStolenKey2).toBeDefined();

      const keysB2 = generateNodeKeyBundle();
      const readmitB2 = await nodeC.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'bob',
        candidateLabel: 'bob-v2',
        candidateVersion: '4.0.1',
        candidatePublicKeys: {
          identityPublicPem: keysB2.identityPublicPem,
          agreementPublicPem: keysB2.agreementPublicPem,
        },
      });
      expect(readmitB2.ok).toBe(true);
      if (!readmitB2.ok) throw new Error(readmitB2.reason);
      expect(nodeC.getStatus().keyGeneration).toBe(2);

      // Verify carol revoked the superseded `member:bob` slot (reason 'superseded-by-readmission', NO removedUnder)
      // AND allocated a fresh active `member:bob@<fp>` slot for keysB2 AND recorded recipientAgreementKeyDigests!
      const docC2 = nodeC.getAuthorityDocument()!;
      const oldBobSlot = docC2.entries[authorityEntryKey('member', 'bob')];
      expect(oldBobSlot?.revoked?.reason).toBe('superseded-by-readmission');
      expect(oldBobSlot?.revoked?.removedUnder).toBeUndefined();
      const activeBobSlot = selectAuthoritativeMemberSlot(docC2, 'bob');
      expect(activeBobSlot).not.toBeNull();
      expect(activeBobSlot!.id.startsWith('bob@')).toBe(true);
      expect(activeBobSlot!.state.agreementPublicPem).toBe(keysB2.agreementPublicPem);
      expect(isLogicalMemberActive(docC2, 'bob', {
        identityPublicPem: keysB2.identityPublicPem,
        agreementPublicPem: keysB2.agreementPublicPem,
      })).toBe(true);
      expect(isLogicalMemberActive(docC2, 'bob', {
        identityPublicPem: keysB1.identityPublicPem,
        agreementPublicPem: keysB1.agreementPublicPem,
      })).toBe(false);

      const epoch2CState = docC2.entries[authorityEntryKey('key-epoch', '2')]!.state;
      const digestsC2 = epoch2CState.recipientAgreementKeyDigests as Record<string, string>;
      expect(digestsC2.bob).toBe(digestAgreementPem(keysB2.agreementPublicPem));
      expect(epoch2CState.knownRevokedMembersDigest).toBe(computeRevokedMembersDigest(['bob']));
      expect(epoch2CState.knownRevokedMemberIds).toBeUndefined();

      // 2. Deliver BOTH gen-2 deltas while still partitioned (worst-case simultaneous race:
      //    z-alice's stale-keypair key-epoch:2 WINS CRDT tie-break on BOTH nodes!)
      const zAliceRes = nodeA.applySignedAuthorityDelta(readmitB2.bundle.authorityDelta);
      const carolRes = nodeC.applySignedAuthorityDelta(rotZAlice.authorityDelta);
      expect(zAliceRes.ok).toBe(true);
      expect(carolRes.ok).toBe(true);

      // BOTH z-alice and carol MUST detect that winning gen-2 epoch was sealed for compromised keysB1,
      // refuse to keep K_A, revoke key-epoch:2, and forward-rekey to gen 3!
      expect(nodeA.getStatus().keyGeneration).toBe(3);
      expect(nodeC.getStatus().keyGeneration).toBe(3);
      expect(nodeA.isAuthorityRevoked('key-epoch', '2')).toBe(true);
      expect(nodeC.isAuthorityRevoked('key-epoch', '2')).toBe(true);

      // Swap bob's live mesh endpoint from compromised nodeB1 to legitimate re-admitted nodeB2
      await nodeB1.dispose();
      nodeB2 = new ClusterGroupRuntime({
        db: dbB2,
        nodeId: 'bob',
        label: 'bob-v2',
        clock,
        secretStore: storeB2,
        transport: mesh.attach('bob'),
      });
      expect(nodeB2.joinFromAdmissionBundle({ nodeKeys: keysB2, bundle: readmitB2.bundle }).ok).toBe(true);
      expect(nodeB2.getStatus().keyGeneration).toBe(2);

      // 3. Heal partition and exchange concurrent gen-3 deltas across z-alice, carol, and bob (keysB2)
      mesh.setPartition('z-alice', 'carol', false);
      mesh.setPartition('carol', 'bob', false);
      const matA3 = readPersistedMaterial(storeA);
      const matC3 = readPersistedMaterial(storeC);
      const keyA3 = matA3.keyEpochs.find((e) => e.gen === 3)!;
      const keyC3 = matC3.keyEpochs.find((e) => e.gen === 3)!;
      const activeMembersFinal = nodeA
        .listMembers()
        .filter((m) => !m.revoked)
        .map((m) => ({ nodeId: m.nodeId, agreementPublicPem: m.agreementPublicPem }));

      const deltaA3: SignedAuthorityDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'z-alice',
        senderIdentityPrivatePem: matA3.nodeKeys.identityPrivatePem,
        entries: Object.values(nodeA.getAuthorityDocument()!.entries),
        currentKeyEpoch: { gen: 3, keyBase64Url: keyA3.keyBase64Url },
        activeMembers: activeMembersFinal,
      });
      const deltaC3: SignedAuthorityDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'carol',
        senderIdentityPrivatePem: matC3.nodeKeys.identityPrivatePem,
        entries: Object.values(nodeC.getAuthorityDocument()!.entries),
        currentKeyEpoch: { gen: 3, keyBase64Url: keyC3.keyBase64Url },
        activeMembers: activeMembersFinal,
      });

      expect(nodeC.applySignedAuthorityDelta(deltaA3).ok).toBe(true);
      // nodeA already holds the winning gen-3 authority & key (K_A3), so deltaC3's losing keyC3
      // is cleanly rejected on commitment check without mutating nodeA
      expect(nodeA.applySignedAuthorityDelta(deltaC3).ok).toBe(false);
      expect(nodeB2.applySignedAuthorityDelta(deltaA3).ok).toBe(true);

      // All 3 legitimate nodes MUST converge cleanly at gen 3 on K_A3 with ZERO ping-pong!
      expect(nodeA.getStatus().keyGeneration).toBe(3);
      expect(nodeC.getStatus().keyGeneration).toBe(3);
      expect(nodeB2.getStatus().keyGeneration).toBe(3);
      expect(readPersistedMaterial(storeA).keyEpochs.find((e) => e.gen === 3)!.keyBase64Url).toBe(keyA3.keyBase64Url);
      expect(readPersistedMaterial(storeC).keyEpochs.find((e) => e.gen === 3)!.keyBase64Url).toBe(keyA3.keyBase64Url);
      expect(readPersistedMaterial(storeB2).keyEpochs.find((e) => e.gen === 3)!.keyBase64Url).toBe(keyA3.keyBase64Url);
      expect(nodeA.getStatus().authorityDigest).toBe(nodeC.getStatus().authorityDigest);
      expect(nodeB2.getStatus().authorityDigest).toBe(nodeA.getStatus().authorityDigest);

      // Re-delivering deltaA3 to carol & bob2 MUST stay at gen 3 (zero ping-pong)
      expect(nodeC.applySignedAuthorityDelta(deltaA3).ok).toBe(true);
      expect(nodeB2.applySignedAuthorityDelta(deltaA3).ok).toBe(true);
      expect(nodeC.getStatus().keyGeneration).toBe(3);
      expect(nodeB2.getStatus().keyGeneration).toBe(3);

      // 4. Post-convergence traffic succeeds among z-alice, carol, and bob (keysB2),
      //    AND compromised bob (keysB1) holding K_1 + stolen K_A (gen 2) CANNOT decrypt ANY frame!
      const capturedWire: string[] = [];
      const tap = mesh.attach('tap-r14-p1-3');
      const unsub = tap.onMessage((from, raw) => {
        if (from === 'z-alice' || from === 'carol' || from === 'bob') {
          capturedWire.push(raw);
        }
      });
      try {
        nodeA.setReplicatedConfig('automation.fromZAlice', 'gen3-a');
        nodeC.setReplicatedConfig('automation.fromCarol', 'gen3-c');
        nodeB2.setReplicatedConfig('automation.fromBob2', 'gen3-b2');
      } finally {
        unsub();
        tap.close();
      }

      expect(nodeC.getConfigReplica().entries['automation.fromZAlice']?.value).toBe('gen3-a');
      expect(nodeB2.getConfigReplica().entries['automation.fromZAlice']?.value).toBe('gen3-a');
      expect(nodeA.getConfigReplica().entries['automation.fromBob2']?.value).toBe('gen3-b2');
      expect(nodeC.getConfigReplica().entries['automation.fromBob2']?.value).toBe('gen3-b2');
      expect(capturedWire.length).toBeGreaterThanOrEqual(3);

      const compromisedBobRing = new ClusterKeyring([
        { gen: 1, keyBase64Url: bobStolenKey1.keyBase64Url, createdAt: clock.now() },
        { gen: 2, keyBase64Url: bobStolenKey2.keyBase64Url, createdAt: clock.now() },
      ]);
      for (const raw of capturedWire) {
        expect(compromisedBobRing.verify(raw, created.groupId, clock.now()).ok).toBe(false);
      }

      // Compromised bob (keysB1) attempting to inject a frame encrypted with stolen gen-2 K_A MUST be rejected!
      const rejBeforeA = nodeA.getTelemetry().rejectedFrames;
      const forgedByCompromisedBob = compromisedBobRing.seal({
        groupId: created.groupId,
        senderId: 'bob',
        kind: 'config.delta',
        payload: {
          entries: {
            'automation.compromisedWrite': {
              path: 'automation.compromisedWrite',
              revision: 99,
              origin: 'bob',
              deleted: false,
              value: 'pwned',
              updatedAt: clock.now(),
            },
          },
        },
        nowMs: clock.now(),
      });
      const attackerTx = mesh.attach('compromised-bob-inject');
      attackerTx.send('z-alice', JSON.stringify(forgedByCompromisedBob));
      attackerTx.close();
      expect(nodeA.getTelemetry().rejectedFrames).toBeGreaterThan(rejBeforeA);
      expect(nodeA.getConfigReplica().entries['automation.compromisedWrite']).toBeUndefined();

      // 5. Also verify fail-closed detection when an older/crafted winning key-epoch entry omits
      //    recipientAgreementKeyDigests while a keypair change occurs without epoch advance:
      //    simulate a legacy key-epoch:4 (without recipientAgreementKeyDigests) colliding with a member keypair change.
      const docBeforeLegacy = nodeA.getAuthorityDocument()!;
      const legacyKey4 = generateSymmetricGroupKey();
      const legacyEpoch4: AuthorityEntry = {
        kind: 'key-epoch',
        id: '4',
        revision: 1,
        origin: 'z-alice',
        state: {
          gen: 4,
          createdAt: clock.now(),
          keyCommitment: keyCommitment(created.groupId, 4, legacyKey4),
          recipientNodeIds: ['bob', 'carol', 'z-alice'],
          knownRevokedMemberIds: ['bob'],
          // Deliberately OMIT `recipientAgreementKeyDigests`!
        },
      };
      // Rotate bob's keypair in-place (simulating an older peer that didn't emit a revoked slot) in the same delta
      const keysB3 = generateNodeKeyBundle();
      const activeBobAtGen3 = selectAuthoritativeMemberSlot(docBeforeLegacy, 'bob')!;
      const rotatedBobInPlace: AuthorityEntry = {
        kind: 'member',
        id: activeBobAtGen3.id,
        revision: activeBobAtGen3.revision + 1,
        origin: 'z-alice',
        state: {
          ...activeBobAtGen3.state,
          identityPublicPem: keysB3.identityPublicPem,
          agreementPublicPem: keysB3.agreementPublicPem,
          updatedAt: clock.now(),
        },
      };
      const legacyEntries: AuthorityEntry[] = [
        ...Object.values(docBeforeLegacy.entries).filter((e) => !(e.kind === 'member' && e.id === activeBobAtGen3.id)),
        rotatedBobInPlace,
        legacyEpoch4,
      ];
      // First advance carol to gen 4 locally, then deliver z-alice's winning gen-4 delta lacking digests
      mesh.setPartition('z-alice', 'carol', true);
      mesh.setPartition('carol', 'bob', true);
      const carolRot4 = await nodeC.rotateKeys();
      expect(carolRot4.keyGeneration).toBe(4);

      const legacyDeltaFromZAlice = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'z-alice',
        senderIdentityPrivatePem: matA3.nodeKeys.identityPrivatePem,
        entries: legacyEntries,
        currentKeyEpoch: { gen: 4, keyBase64Url: legacyKey4 },
        activeMembers: [
          { nodeId: 'z-alice', agreementPublicPem: matA3.nodeKeys.agreementPublicPem },
          { nodeId: 'carol', agreementPublicPem: keysC.agreementPublicPem },
          { nodeId: 'bob', agreementPublicPem: keysB3.agreementPublicPem },
        ],
      });
      const legacyAppliedOnCarol = nodeC.applySignedAuthorityDelta(legacyDeltaFromZAlice);
      expect(legacyAppliedOnCarol.ok).toBe(true);
      // Carol MUST fail-closed on missing recipientAgreementKeyDigests + observed keypair rotation
      // and advance to gen 5 (revoking key-epoch:4)!
      expect(nodeC.getStatus().keyGeneration).toBe(5);
      expect(nodeC.isAuthorityRevoked('key-epoch', '4')).toBe(true);
      const epoch5State = nodeC.getAuthorityDocument()!.entries[authorityEntryKey('key-epoch', '5')]!.state;
      expect(isEffectivelyRevoked(nodeC.getAuthorityDocument()!, 'key-epoch', '4')).toBe(true);
      const digests5 = epoch5State.recipientAgreementKeyDigests as Record<string, string>;
      expect(digests5.bob).toBe(digestAgreementPem(keysB3.agreementPublicPem));
    } finally {
      await nodeA.dispose();
      await nodeB1.dispose();
      await nodeB2?.dispose();
      await nodeC.dispose();
      dbA.close();
      dbB1.close();
      dbB2.close();
      dbC.close();
    }
  });
});
