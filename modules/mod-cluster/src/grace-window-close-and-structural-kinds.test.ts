import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { encryptGroupPayload } from './group-crypto.ts';
import {
  AUTHORITY_SEAL_CONTEXT,
  authorityEntryKey,
  buildSignedAuthorityDelta,
  canonicalJson,
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  ClusterGroupRuntime,
  ClusterKeyring,
  createEphemeralClusterSecretStore,
  FakeClusterClock,
  generateNodeKeyBundle,
  generateSymmetricGroupKey,
  isEffectivelyRevoked,
  issueAuthorityEntry,
  keyCommitment,
  MemoryClusterMesh,
  revokeAuthorityEntry,
  sealForMember,
  signWithIdentity,
  verifyAndApplyAuthorityDelta,
  type AuthorityDocument,
  type AuthorityEntry,
  type ClusterEnvelope,
  type ClusterSecretStore,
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

function readPersistedMaterial(store: ClusterSecretStore): PersistedMaterialShape {
  const raw = store.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY);
  if (!raw) throw new Error('Missing persisted group material');
  return JSON.parse(raw) as PersistedMaterialShape;
}

function createFailingSecretStore(inner: ClusterSecretStore, shouldFailSet: () => boolean): ClusterSecretStore {
  return {
    get: (key) => inner.get(key),
    set: (key, value, scope) => {
      if (shouldFailSet()) {
        throw new Error('Simulated secret store write failure');
      }
      inner.set(key, value, scope);
    },
    delete: (key) => inner.delete(key),
  };
}

describe('+ fixes', () => {
  test('conflictingIncomingPeerIds closes local grace-window epochs, rotates to tombstone prior epochs cluster-wide, and is strictly idempotent on replay', async () => {
    const clock = new FakeClusterClock(1_770_000_000_000);
    const mesh = new MemoryClusterMesh();
    const dbA = openMemDb();
    const dbC = openMemDb();
    const dbD = openMemDb();
    const dbB1 = openMemDb();
    const dbB2 = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeC = createEphemeralClusterSecretStore();
    const storeD = createEphemeralClusterSecretStore();
    const storeB1 = createEphemeralClusterSecretStore();
    const storeB2 = createEphemeralClusterSecretStore();

    let partitionActive = false;
    let cBroadcastCount = 0;
    let dBroadcastCount = 0;
    const deliverDirectToC: { fn: ((fromPeerId: string, raw: string) => void) | null } = { fn: null };
    const deliverDirectToD: { fn: ((fromPeerId: string, raw: string) => void) | null } = { fn: null };

    const rawA = mesh.attach('node-a');
    const rawC = mesh.attach('node-c');
    const rawD = mesh.attach('node-d');
    const rawB2 = mesh.attach('node-b');

    const wrapPartitioned = (
      nodeId: string,
      inner: ClusterTransport,
      onBroadcast?: () => void,
      directSink?: { fn: ((fromPeerId: string, raw: string) => void) | null },
    ): ClusterTransport => ({
      send: (peerId, raw) => {
        if (onBroadcast) {
          try {
            const parsed = JSON.parse(raw) as { kind?: unknown };
            if (parsed.kind === 'authority.signed') onBroadcast();
          } catch {
            // ignore
          }
        }
        if (partitionActive) {
          if (nodeId === 'node-a') return;
          if (peerId === 'node-a') return;
          if (peerId === '*') {
            // Deliver only to non-partitioned peers C, D, B
            for (const target of ['node-c', 'node-d', 'node-b']) {
              if (target !== nodeId) inner.send(target, raw);
            }
            return;
          }
        }
        inner.send(peerId, raw);
      },
      onMessage: (handler) => {
        if (directSink) directSink.fn = handler;
        const off = inner.onMessage((from, raw) => {
          if (partitionActive && ((nodeId === 'node-a') !== (from === 'node-a'))) return;
          handler(from, raw);
        });
        return () => {
          if (directSink) directSink.fn = null;
          off();
        };
      },
      close: () => {
        if (directSink) directSink.fn = null;
        inner.close();
      },
    });

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      clock,
      secretStore: storeA,
      transport: wrapPartitioned('node-a', rawA),
    });
    const nodeC = new ClusterGroupRuntime({
      db: dbC,
      nodeId: 'node-c',
      clock,
      secretStore: storeC,
      transport: wrapPartitioned('node-c', rawC, () => {
        cBroadcastCount += 1;
      }, deliverDirectToC),
    });
    const nodeD = new ClusterGroupRuntime({
      db: dbD,
      nodeId: 'node-d',
      clock,
      secretStore: storeD,
      transport: wrapPartitioned('node-d', rawD, () => {
        dBroadcastCount += 1;
      }, deliverDirectToD),
    });
    const nodeB1 = new ClusterGroupRuntime({
      db: dbB1,
      nodeId: 'node-b',
      clock,
      secretStore: storeB1,
    });
    const nodeB2 = new ClusterGroupRuntime({
      db: dbB2,
      nodeId: 'node-b',
      clock,
      secretStore: storeB2,
      transport: wrapPartitioned('node-b', rawB2),
    });

    const receivedByC: ClusterEnvelope[] = [];
    const receivedByD: ClusterEnvelope[] = [];
    nodeC.onEnvelope((env) => receivedByC.push(env));
    nodeD.onEnvelope((env) => receivedByD.push(env));

    try {
      const created = await nodeA.createGroup({ name: 'R17-P1-1' });
      const keysC = generateNodeKeyBundle();
      const keysD = generateNodeKeyBundle();
      const admitC = await nodeA.admitMember({
        candidateNodeId: 'node-c',
        candidateLabel: 'C',
        candidateVersion: '4.2.3',
        candidatePublicKeys: { identityPublicPem: keysC.identityPublicPem, agreementPublicPem: keysC.agreementPublicPem },
        joinKey: created.joinKey,
      });
      expect(admitC.ok).toBe(true);
      if (!admitC.ok) throw new Error('admitC failed');
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);

      const admitD = await nodeA.admitMember({
        candidateNodeId: 'node-d',
        candidateLabel: 'D',
        candidateVersion: '4.2.3',
        candidatePublicKeys: { identityPublicPem: keysD.identityPublicPem, agreementPublicPem: keysD.agreementPublicPem },
        joinKey: created.joinKey,
      });
      expect(admitD.ok).toBe(true);
      if (!admitD.ok) throw new Error('admitD failed');
      expect(nodeD.joinFromAdmissionBundle({ nodeKeys: keysD, bundle: admitD.bundle }).ok).toBe(true);

      // Partition node-a from {node-c, node-d}
      partitionActive = true;

      // node-a admits losing node-b1 at gen=1 (exposing gen=1 symmetric key to keysB1!)
      const keysB1 = generateNodeKeyBundle();
      const admitB1 = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B-Losing',
        candidateVersion: '4.2.3',
        candidatePublicKeys: { identityPublicPem: keysB1.identityPublicPem, agreementPublicPem: keysB1.agreementPublicPem },
        joinKey: created.joinKey,
      });
      expect(admitB1.ok).toBe(true);
      if (!admitB1.ok) throw new Error('admitB1 failed');
      expect(nodeB1.joinFromAdmissionBundle({ nodeKeys: keysB1, bundle: admitB1.bundle }).ok).toBe(true);
      const conflictingDeltaFromA = admitB1.bundle.authorityDelta;

      // node-c admits winning node-b2 ('node-c' > 'node-a' lexicographically) AND rotates to gen=2
      // with revokePrevious: false so gen=1 stays open in grace window and unrevoked in authority!
      const keysB2 = generateNodeKeyBundle();
      const admitB2 = await nodeC.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B-Winning',
        candidateVersion: '4.2.3',
        candidatePublicKeys: { identityPublicPem: keysB2.identityPublicPem, agreementPublicPem: keysB2.agreementPublicPem },
        joinKey: created.joinKey,
      });
      expect(admitB2.ok).toBe(true);
      if (!admitB2.ok) throw new Error('admitB2 failed');
      expect(nodeB2.joinFromAdmissionBundle({ nodeKeys: keysB2, bundle: admitB2.bundle }).ok).toBe(true);

      const rot2 = await nodeC.rotateKeys({ revokePrevious: false });
      expect(rot2.keyGeneration).toBe(2);
      expect(nodeC.getStatus().keyGeneration).toBe(2);
      expect(nodeD.getStatus().keyGeneration).toBe(2);
      // Precondition: gen=1 is still unrevoked on both C and D before conflicting delta arrives
      expect(isEffectivelyRevoked(nodeC.getAuthorityDocument()!, 'key-epoch', '1')).toBe(false);
      expect(isEffectivelyRevoked(nodeD.getAuthorityDocument()!, 'key-epoch', '1')).toBe(false);
      expect(readPersistedMaterial(storeC).keyEpochs.find((e) => e.gen === 1)?.revoked).toBeUndefined();
      expect(readPersistedMaterial(storeD).keyEpochs.find((e) => e.gen === 1)?.revoked).toBeUndefined();

      // Partition heals: deliver node-a's conflicting delta (with gen=1 sealed to keysB1) to node-c
      partitionActive = false;
      const applied = nodeC.applySignedAuthorityDelta(conflictingDeltaFromA);
      expect(applied.ok).toBe(true);

      // node-c MUST have rotated to gen=3 AND tombstoned BOTH key-epoch:1 and key-epoch:2 cluster-wide!
      expect(nodeC.getStatus().keyGeneration).toBe(3);
      expect(nodeD.getStatus().keyGeneration).toBe(3);
      expect(nodeB2.getStatus().keyGeneration).toBe(3);
      expect(isEffectivelyRevoked(nodeC.getAuthorityDocument()!, 'key-epoch', '1')).toBe(true);
      expect(isEffectivelyRevoked(nodeC.getAuthorityDocument()!, 'key-epoch', '2')).toBe(true);
      expect(isEffectivelyRevoked(nodeD.getAuthorityDocument()!, 'key-epoch', '1')).toBe(true);
      expect(isEffectivelyRevoked(nodeD.getAuthorityDocument()!, 'key-epoch', '2')).toBe(true);
      expect(readPersistedMaterial(storeC).keyEpochs.find((e) => e.gen === 1)?.revoked).toBe(true);
      expect(readPersistedMaterial(storeD).keyEpochs.find((e) => e.gen === 1)?.revoked).toBe(true);

      // Superseded B1 forging a gen=1 grace-window frame MUST be rejected by BOTH node-c AND node-d!
      const b1Gen1Ring = new ClusterKeyring(readPersistedMaterial(storeB1).keyEpochs);
      const forgedGen1Frame = JSON.stringify(
        b1Gen1Ring.seal({
          groupId: created.groupId,
          senderId: 'node-b',
          kind: 'ping',
          payload: { attacker: true },
          nowMs: clock.now(),
        }),
      );
      const countCBefore = receivedByC.length;
      const countDBefore = receivedByD.length;
      deliverDirectToC.fn?.('node-b', forgedGen1Frame);
      deliverDirectToD.fn?.('node-b', forgedGen1Frame);
      expect(receivedByC.length).toBe(countCBefore);
      expect(receivedByD.length).toBe(countDBefore);

      // Winning B2 at gen=3 communicates normally with C and D
      nodeB2.sendEnvelope('ping', { legit: true });
      expect(receivedByC.some((e) => e.senderId === 'node-b' && e.gen === 3)).toBe(true);
      expect(receivedByD.some((e) => e.senderId === 'node-b' && e.gen === 3)).toBe(true);

      // Strict replay idempotency:
      // 1) Direct replay of conflictingDeltaFromA (whose sealed gen=1 is now tombstoned) is cleanly rejected with zero re-rotation.
      const cBroadcastsBeforeReplay = cBroadcastCount;
      const dBroadcastsBeforeReplay = dBroadcastCount;
      expect(nodeC.applySignedAuthorityDelta(conflictingDeltaFromA).ok).toBe(false);
      expect(nodeD.applySignedAuthorityDelta(conflictingDeltaFromA).ok).toBe(false);
      expect(nodeC.getStatus().keyGeneration).toBe(3);
      expect(nodeD.getStatus().keyGeneration).toBe(3);
      expect(cBroadcastCount).toBe(cBroadcastsBeforeReplay);
      expect(dBroadcastCount).toBe(dBroadcastsBeforeReplay);

      // 2) Even a fresh delta from node-a carrying the SAME conflicting member:node-b (keysB1) plus a new job entry
      //    (so authorityChanged === true and the exposure check runs in full) MUST NOT re-rotate!
      const matA = readPersistedMaterial(storeA);
      const staleWithNewJob = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-a',
        senderIdentityPrivatePem: matA.nodeKeys.identityPrivatePem,
        entries: [
          ...conflictingDeltaFromA.entries,
          {
            kind: 'job',
            id: 'after-conflict-noop',
            revision: 1,
            origin: 'node-a',
            state: { ok: true },
          },
        ],
      });
      expect(nodeC.applySignedAuthorityDelta(staleWithNewJob).ok).toBe(true);
      expect(nodeD.applySignedAuthorityDelta(staleWithNewJob).ok).toBe(true);
      expect(nodeC.getStatus().keyGeneration).toBe(3);
      expect(nodeD.getStatus().keyGeneration).toBe(3);
      expect(cBroadcastCount).toBe(cBroadcastsBeforeReplay);
      expect(dBroadcastCount).toBe(dBroadcastsBeforeReplay);
    } finally {
      await nodeA.dispose();
      await nodeC.dispose();
      await nodeD.dispose();
      await nodeB1.dispose();
      await nodeB2.dispose();
      dbA.close();
      dbC.close();
      dbD.close();
      dbB1.close();
      dbB2.close();
    }
  });

  test('verifyAndApplyAuthorityDelta and runtime reject structural authority kinds (member, key-epoch, group) inside sealedEntries', async () => {
    const clock = new FakeClusterClock(1_770_100_000_000);
    const keysA = generateNodeKeyBundle();
    const keysB = generateNodeKeyBundle();
    const groupId = 'g_r17_p1_2_test01';

    let baseDoc: AuthorityDocument = { groupId, entries: {} };
    baseDoc = issueAuthorityEntry(baseDoc, {
      kind: 'member',
      id: 'node-a',
      origin: 'node-a',
      state: {
        nodeId: 'node-a',
        identityPublicPem: keysA.identityPublicPem,
        agreementPublicPem: keysA.agreementPublicPem,
      },
    });
    baseDoc = issueAuthorityEntry(baseDoc, {
      kind: 'member',
      id: 'node-b',
      origin: 'node-a',
      state: {
        nodeId: 'node-b',
        identityPublicPem: keysB.identityPublicPem,
        agreementPublicPem: keysB.agreementPublicPem,
      },
    });

    const signRawDelta = (sealedList: readonly AuthorityEntry[]): SignedAuthorityDelta => {
      const dek = generateSymmetricGroupKey();
      const unsigned = {
        groupId,
        senderNodeId: 'node-a',
        entries: [] as AuthorityEntry[],
        sealedEntries: {
          'node-b': sealForMember(
            keysB.agreementPublicPem,
            dek,
            AUTHORITY_SEAL_CONTEXT,
            `${groupId}:node-a`,
          ),
        },
        sealedEntriesCiphertext: encryptGroupPayload({
          groupKeyBase64Url: dek,
          groupId,
          gen: 1,
          plaintext: JSON.stringify(sealedList),
          aad: `${AUTHORITY_SEAL_CONTEXT}:${groupId}:node-a`,
        }),
      };
      return {
        ...unsigned,
        signature: signWithIdentity(keysA.identityPrivatePem, canonicalJson(unsigned)),
      };
    };

    const structuralCases: AuthorityEntry[] = [
      {
        kind: 'member',
        id: 'node-rogue',
        revision: 1,
        origin: 'node-a',
        state: {
          nodeId: 'node-rogue',
          identityPublicPem: keysA.identityPublicPem,
          agreementPublicPem: keysA.agreementPublicPem,
        },
      },
      {
        kind: 'key-epoch',
        id: '9',
        revision: 1,
        origin: 'node-a',
        state: { gen: 9, createdAt: clock.now(), keyCommitment: 'abc' },
      },
      {
        kind: 'group',
        id: groupId,
        revision: 2,
        origin: 'node-a',
        state: { name: 'Smuggled Rename' },
      },
    ];

    for (const smuggled of structuralCases) {
      const delta = signRawDelta([smuggled]);
      const res = verifyAndApplyAuthorityDelta({
        doc: baseDoc,
        delta,
        senderKeys: { identityPublicPem: keysA.identityPublicPem, agreementPublicPem: keysA.agreementPublicPem },
        localNodeId: 'node-b',
        localAgreementPrivatePem: keysB.agreementPrivatePem,
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('Structural authority entry kind is not allowed in sealedEntries');
      expect(res.doc).toBe(baseDoc);
    }

    // Positive control: sensitive entry kind (`job`) inside sealedEntries succeeds
    const validSensitiveDelta = signRawDelta([
      {
        kind: 'job',
        id: 'job-ok',
        revision: 1,
        origin: 'node-a',
        state: { cmd: 'run' },
      },
    ]);
    const validRes = verifyAndApplyAuthorityDelta({
      doc: baseDoc,
      delta: validSensitiveDelta,
      senderKeys: { identityPublicPem: keysA.identityPublicPem, agreementPublicPem: keysA.agreementPublicPem },
      localNodeId: 'node-b',
      localAgreementPrivatePem: keysB.agreementPrivatePem,
    });
    expect(validRes.ok).toBe(true);
    expect(validRes.doc.entries['job:job-ok']).toBeDefined();

    // Runtime integration: ClusterGroupRuntime.applySignedAuthorityDelta rejects smuggled structural entry cleanly
    const dbA = openMemDb();
    const dbB = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();
    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', clock, secretStore: storeA });
    const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', clock, secretStore: storeB });
    try {
      const created = await nodeA.createGroup({ name: 'R17-P1-2-Runtime' });
      const keysBrt = generateNodeKeyBundle();
      const admit = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.2.3',
        candidatePublicKeys: { identityPublicPem: keysBrt.identityPublicPem, agreementPublicPem: keysBrt.agreementPublicPem },
        joinKey: created.joinKey,
      });
      expect(admit.ok).toBe(true);
      if (!admit.ok) throw new Error('admit failed');
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysBrt, bundle: admit.bundle }).ok).toBe(true);

      const matA = readPersistedMaterial(storeA);
      const smuggledDek = generateSymmetricGroupKey();
      const smuggledMemberUnsigned = {
        groupId: created.groupId,
        senderNodeId: 'node-a',
        entries: [] as AuthorityEntry[],
        sealedEntries: {
          'node-b': sealForMember(
            keysBrt.agreementPublicPem,
            smuggledDek,
            AUTHORITY_SEAL_CONTEXT,
            `${created.groupId}:node-a`,
          ),
        },
        sealedEntriesCiphertext: encryptGroupPayload({
          groupKeyBase64Url: smuggledDek,
          groupId: created.groupId,
          gen: 1,
          plaintext: JSON.stringify([
            {
              kind: 'member',
              id: 'node-hidden',
              revision: 1,
              origin: 'node-a',
              state: {
                nodeId: 'node-hidden',
                identityPublicPem: keysA.identityPublicPem,
                agreementPublicPem: keysA.agreementPublicPem,
              },
            },
          ]),
          aad: `${AUTHORITY_SEAL_CONTEXT}:${created.groupId}:node-a`,
        }),
      };
      const smuggledDelta: SignedAuthorityDelta = {
        ...smuggledMemberUnsigned,
        signature: signWithIdentity(matA.nodeKeys.identityPrivatePem, canonicalJson(smuggledMemberUnsigned)),
      };
      const digestBefore = nodeB.getStatus().authorityDigest;
      const rejBefore = nodeB.getTelemetry().rejectedFrames;
      const applied = nodeB.applySignedAuthorityDelta(smuggledDelta);
      expect(applied.ok).toBe(false);
      expect(applied.reason).toBe('Structural authority entry kind is not allowed in sealedEntries');
      expect(nodeB.getStatus().authorityDigest).toBe(digestBefore);
      expect(nodeB.getTelemetry().rejectedFrames).toBe(rejBefore + 1);
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('verifyAndApplyAuthorityDelta strictly enforces non-empty matching identityPublicPem AND agreementPublicPem on authoritative sender slot', () => {
    const keysA = generateNodeKeyBundle();
    const keysB = generateNodeKeyBundle();
    const keysOther = generateNodeKeyBundle();
    const groupId = 'g_r17_p2_1_test01';

    const delta = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: 'node-a',
      senderIdentityPrivatePem: keysA.identityPrivatePem,
      entries: [
        {
          kind: 'job',
          id: 'job-1',
          revision: 1,
          origin: 'node-a',
          state: { ok: true },
        },
      ],
    });

    // 1. Authoritative slot missing agreementPublicPem -> REJECTED
    const docMissingAgree: AuthorityDocument = {
      groupId,
      entries: {
        'member:node-a': {
          kind: 'member',
          id: 'node-a',
          revision: 1,
          origin: 'node-a',
          state: { nodeId: 'node-a', identityPublicPem: keysA.identityPublicPem },
        },
      },
    };
    expect(
      verifyAndApplyAuthorityDelta({
        doc: docMissingAgree,
        delta,
        senderKeys: { identityPublicPem: keysA.identityPublicPem, agreementPublicPem: keysA.agreementPublicPem },
        localNodeId: 'node-b',
        localAgreementPrivatePem: keysB.agreementPrivatePem,
      }).ok,
    ).toBe(false);

    // 2. Authoritative slot missing identityPublicPem -> REJECTED
    const docMissingId: AuthorityDocument = {
      groupId,
      entries: {
        'member:node-a': {
          kind: 'member',
          id: 'node-a',
          revision: 1,
          origin: 'node-a',
          state: { nodeId: 'node-a', agreementPublicPem: keysA.agreementPublicPem },
        },
      },
    };
    expect(
      verifyAndApplyAuthorityDelta({
        doc: docMissingId,
        delta,
        senderKeys: { identityPublicPem: keysA.identityPublicPem, agreementPublicPem: keysA.agreementPublicPem },
        localNodeId: 'node-b',
        localAgreementPrivatePem: keysB.agreementPrivatePem,
      }).ok,
    ).toBe(false);

    // 3. Authoritative slot has both PEMs, caller omits agreementPublicPem ('') -> REJECTED (no fail-open leniency!)
    const docFull: AuthorityDocument = {
      groupId,
      entries: {
        'member:node-a': {
          kind: 'member',
          id: 'node-a',
          revision: 1,
          origin: 'node-a',
          state: {
            nodeId: 'node-a',
            identityPublicPem: keysA.identityPublicPem,
            agreementPublicPem: keysA.agreementPublicPem,
          },
        },
      },
    };
    expect(
      verifyAndApplyAuthorityDelta({
        doc: docFull,
        delta,
        senderKeys: { identityPublicPem: keysA.identityPublicPem, agreementPublicPem: '' },
        localNodeId: 'node-b',
        localAgreementPrivatePem: keysB.agreementPrivatePem,
      }).ok,
    ).toBe(false);

    // 4. Mismatched agreementPublicPem -> REJECTED
    expect(
      verifyAndApplyAuthorityDelta({
        doc: docFull,
        delta,
        senderKeys: { identityPublicPem: keysA.identityPublicPem, agreementPublicPem: keysOther.agreementPublicPem },
        localNodeId: 'node-b',
        localAgreementPrivatePem: keysB.agreementPrivatePem,
      }).ok,
    ).toBe(false);

    // 5. Both PEMs present, non-empty, and matching -> ACCEPTED
    const okRes = verifyAndApplyAuthorityDelta({
      doc: docFull,
      delta,
      senderKeys: { identityPublicPem: keysA.identityPublicPem, agreementPublicPem: keysA.agreementPublicPem },
      localNodeId: 'node-b',
      localAgreementPrivatePem: keysB.agreementPrivatePem,
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.doc.entries['job:job-1']).toBeDefined();
  });

  test('CRDT-winning local node detects conflicting concurrent admission of its OWN nodeId, rotates to lock out losing keypair, and does not re-rotate on replay', async () => {
    const clock = new FakeClusterClock(1_770_200_000_000);
    const dbA = openMemDb();
    const dbC = openMemDb();
    const dbB1 = openMemDb();
    const dbB2 = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeC = createEphemeralClusterSecretStore();
    const storeB1 = createEphemeralClusterSecretStore();
    const storeB2 = createEphemeralClusterSecretStore();

    let b2AuthorityBroadcasts = 0;
    const deliverDirectToB2: { fn: ((fromPeerId: string, raw: string) => void) | null } = { fn: null };
    const spyB2Transport: ClusterTransport = {
      send: (_peerId, raw) => {
        try {
          const parsed = JSON.parse(raw) as { kind?: unknown };
          if (parsed.kind === 'authority.signed') b2AuthorityBroadcasts += 1;
        } catch {
          // ignore
        }
      },
      onMessage: (handler) => {
        deliverDirectToB2.fn = handler;
        return () => {
          deliverDirectToB2.fn = null;
        };
      },
      close: () => {
        deliverDirectToB2.fn = null;
      },
    };

    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', clock, secretStore: storeA });
    const nodeC = new ClusterGroupRuntime({ db: dbC, nodeId: 'node-c', clock, secretStore: storeC });
    const nodeB1 = new ClusterGroupRuntime({ db: dbB1, nodeId: 'node-b', clock, secretStore: storeB1 });
    const nodeB2 = new ClusterGroupRuntime({
      db: dbB2,
      nodeId: 'node-b',
      clock,
      secretStore: storeB2,
      transport: spyB2Transport,
    });

    const receivedByB2: ClusterEnvelope[] = [];
    nodeB2.onEnvelope((env) => receivedByB2.push(env));

    try {
      const created = await nodeA.createGroup({ name: 'R17-P1-3' });
      const keysC = generateNodeKeyBundle();
      const admitC = await nodeA.admitMember({
        candidateNodeId: 'node-c',
        candidateLabel: 'C',
        candidateVersion: '4.2.3',
        candidatePublicKeys: { identityPublicPem: keysC.identityPublicPem, agreementPublicPem: keysC.agreementPublicPem },
        joinKey: created.joinKey,
      });
      expect(admitC.ok).toBe(true);
      if (!admitC.ok) throw new Error('admitC failed');
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);

      // Concurrent partitioned admission of `node-b`:
      // node-a admits losing keysB1 (origin 'node-a'); node-c admits winning keysB2 (origin 'node-c' > 'node-a').
      const keysB1 = generateNodeKeyBundle();
      const keysB2 = generateNodeKeyBundle();
      const admitB1 = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B1',
        candidateVersion: '4.2.3',
        candidatePublicKeys: { identityPublicPem: keysB1.identityPublicPem, agreementPublicPem: keysB1.agreementPublicPem },
        joinKey: created.joinKey,
      });
      expect(admitB1.ok).toBe(true);
      if (!admitB1.ok) throw new Error('admitB1 failed');
      expect(nodeB1.joinFromAdmissionBundle({ nodeKeys: keysB1, bundle: admitB1.bundle }).ok).toBe(true);

      const admitB2 = await nodeC.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B2',
        candidateVersion: '4.2.3',
        candidatePublicKeys: { identityPublicPem: keysB2.identityPublicPem, agreementPublicPem: keysB2.agreementPublicPem },
        joinKey: created.joinKey,
      });
      expect(admitB2.ok).toBe(true);
      if (!admitB2.ok) throw new Error('admitB2 failed');
      expect(nodeB2.joinFromAdmissionBundle({ nodeKeys: keysB2, bundle: admitB2.bundle }).ok).toBe(true);
      expect(nodeB2.getStatus().keyGeneration).toBe(1);

      // Deliver a signed authority delta from node-a carrying the conflicting member:node-b (keysB1)
      // directly to winning local node-b (nodeB2)! (No sealedKeyEpochs encrypted to losing keysB1 so
      // verifyAndApplyAuthorityDelta merges the structural entries and reaches conflictingIncomingPeerIds.)
      // Because `logicalId === this.nodeId` is NO LONGER skipped, nodeB2 MUST detect the conflict
      // on its own `node-b` logicalId and immediately rotate from gen=1 to gen=2 with revokePrevious: true!
      const matA = readPersistedMaterial(storeA);
      const conflictingEntriesDeltaFromA = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-a',
        senderIdentityPrivatePem: matA.nodeKeys.identityPrivatePem,
        entries: Object.values(nodeA.getAuthorityDocument()!.entries),
      });
      const applied = nodeB2.applySignedAuthorityDelta(conflictingEntriesDeltaFromA);
      expect(applied.ok).toBe(true);
      expect(nodeB2.getStatus().keyGeneration).toBe(2);
      expect(isEffectivelyRevoked(nodeB2.getAuthorityDocument()!, 'key-epoch', '1')).toBe(true);

      const epoch2 = nodeB2.getAuthorityDocument()!.entries[authorityEntryKey('key-epoch', '2')]!;
      const digests = epoch2.state.recipientAgreementKeyDigests as Record<string, string>;
      expect(digests['node-b']).toBe(digestAgreementPem(keysB2.agreementPublicPem));

      // Gen=1 frames from losing B1 (or anyone on gen=1) are rejected by nodeB2
      const b1Ring = new ClusterKeyring(readPersistedMaterial(storeB1).keyEpochs);
      const staleGen1 = JSON.stringify(
        b1Ring.seal({
          groupId: created.groupId,
          senderId: 'node-a',
          kind: 'ping',
          payload: { stale: true },
          nowMs: clock.now(),
        }),
      );
      deliverDirectToB2.fn?.('node-a', staleGen1);
      expect(receivedByB2.length).toBe(0);

      // Replay of the conflicting delta (and a fresh delta with a new job entry) to nodeB2 MUST be strictly idempotent (zero re-rotation!)
      const broadcastsBeforeReplay = b2AuthorityBroadcasts;
      expect(nodeB2.applySignedAuthorityDelta(conflictingEntriesDeltaFromA).ok).toBe(true);
      const replayWithNewJob = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-a',
        senderIdentityPrivatePem: matA.nodeKeys.identityPrivatePem,
        entries: [
          ...conflictingEntriesDeltaFromA.entries,
          { kind: 'job', id: 'p1-3-replay-noop', revision: 1, origin: 'node-a', state: { ok: true } },
        ],
      });
      expect(nodeB2.applySignedAuthorityDelta(replayWithNewJob).ok).toBe(true);
      expect(nodeB2.getStatus().keyGeneration).toBe(2);
      expect(b2AuthorityBroadcasts).toBe(broadcastsBeforeReplay);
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

  test('restorePersistedState enforces verifyKeyEpochCommitment and isKeyEpochExposedToRevokedMember on restored active and grace-window epochs', async () => {
    const clock = new FakeClusterClock(1_770_300_000_000);

    // Subcase A: invalid/exposed grace-window epoch (< currentGen) is revoked on restore while valid active currentGen stays active
    {
      const db = openMemDb();
      const store = createEphemeralClusterSecretStore();
      const node = new ClusterGroupRuntime({ db, nodeId: 'node-a', clock, secretStore: store });
      await node.createGroup({ name: 'R17-P1-4-Grace' });
      const rot = await node.rotateKeys({ revokePrevious: false });
      expect(rot.keyGeneration).toBe(2);
      await node.dispose();

      // Tamper key-epoch:1 in SQLite to corrupt its keyCommitment while keeping key-epoch:2 intact
      const row = db
        .query<{ entry_json: string }, [string]>('SELECT entry_json FROM mod_cluster_authority WHERE entry_key = ?')
        .get('key-epoch:1');
      expect(row).not.toBeNull();
      const parsed = JSON.parse(row!.entry_json) as AuthorityEntry;
      const tampered: AuthorityEntry = {
        ...parsed,
        state: { ...parsed.state, keyCommitment: 'corrupted_commitment_0000' },
      };
      db.query('UPDATE mod_cluster_authority SET entry_json = ? WHERE entry_key = ?').run(
        JSON.stringify(tampered),
        'key-epoch:1',
      );

      const noopTransport: ClusterTransport = {
        send: () => {},
        onMessage: () => () => {},
        close: () => {},
      };
      const restored = new ClusterGroupRuntime({ db, nodeId: 'node-a', clock, secretStore: store, transport: noopTransport });
      try {
        const persisted = readPersistedMaterial(store);
        expect(persisted.keyEpochs.find((e) => e.gen === 1)?.revoked).toBe(true);
        expect(persisted.keyEpochs.find((e) => e.gen === 2)?.revoked).toBeUndefined();
        expect(restored.getStatus().keyGeneration).toBe(2);
        // Active gen=2 can still seal envelopes
        expect(() => restored.sendEnvelope('ping', { ok: true })).not.toThrow();
      } finally {
        await restored.dispose();
        db.close();
      }
    }

    // Subcase B: invalid keyCommitment on active currentGen fails closed -> revokes ALL generations (both currentGen and grace window)
    {
      const db = openMemDb();
      const store = createEphemeralClusterSecretStore();
      const node = new ClusterGroupRuntime({ db, nodeId: 'node-a', clock, secretStore: store });
      await node.createGroup({ name: 'R17-P1-4-ActiveBadCommit' });
      await node.rotateKeys({ revokePrevious: false });
      await node.dispose();

      const row = db
        .query<{ entry_json: string }, [string]>('SELECT entry_json FROM mod_cluster_authority WHERE entry_key = ?')
        .get('key-epoch:2');
      const parsed = JSON.parse(row!.entry_json) as AuthorityEntry;
      const tampered: AuthorityEntry = {
        ...parsed,
        state: { ...parsed.state, keyCommitment: 'wrong_commitment_value' },
      };
      db.query('UPDATE mod_cluster_authority SET entry_json = ? WHERE entry_key = ?').run(
        JSON.stringify(tampered),
        'key-epoch:2',
      );

      const noopTransport: ClusterTransport = {
        send: () => {},
        onMessage: () => () => {},
        close: () => {},
      };
      const restored = new ClusterGroupRuntime({ db, nodeId: 'node-a', clock, secretStore: store, transport: noopTransport });
      try {
        const persisted = readPersistedMaterial(store);
        expect(persisted.keyEpochs.every((e) => e.revoked === true)).toBe(true);
        expect(() => restored.sendEnvelope('ping', { ok: false })).toThrow(/no active symmetric group key/i);
      } finally {
        await restored.dispose();
        db.close();
      }
    }

    // Subcase C: exposed active currentGen (missing knownRevokedMemberIds / exposed metadata) fails closed even if vault write throws
    {
      const db = openMemDb();
      const innerStore = createEphemeralClusterSecretStore();
      const node = new ClusterGroupRuntime({ db, nodeId: 'node-a', clock, secretStore: innerStore });
      await node.createGroup({ name: 'R17-P1-4-ActiveExposed' });
      await node.rotateKeys({ revokePrevious: false });
      await node.dispose();

      // Strip recipientNodeIds from key-epoch:2 -> fails isKeyEpochExposedToRevokedMember
      const row = db
        .query<{ entry_json: string }, [string]>('SELECT entry_json FROM mod_cluster_authority WHERE entry_key = ?')
        .get('key-epoch:2');
      const parsed = JSON.parse(row!.entry_json) as AuthorityEntry;
      const { recipientNodeIds: _dropped, ...restState } = parsed.state;
      const tampered: AuthorityEntry = { ...parsed, state: restState };
      db.query('UPDATE mod_cluster_authority SET entry_json = ? WHERE entry_key = ?').run(
        JSON.stringify(tampered),
        'key-epoch:2',
      );

      // Even if secretStore.set throws during fail-closed persistMaterial(), restore MUST NOT crash and MUST revoke in memory!
      const noopTransport: ClusterTransport = {
        send: () => {},
        onMessage: () => () => {},
        close: () => {},
      };
      const failingStore = createFailingSecretStore(innerStore, () => true);
      const restored = new ClusterGroupRuntime({ db, nodeId: 'node-a', clock, secretStore: failingStore, transport: noopTransport });
      try {
        expect(() => restored.sendEnvelope('ping', { ok: false })).toThrow(/no active symmetric group key/i);
      } finally {
        await restored.dispose();
        db.close();
      }
    }
  });

  test('rotateSymmetricKeyInternal stages before commit (rolls back vault on SQLite failure) and applySignedAuthorityDelta catch revokes ALL epochs including grace window', async () => {
    const clock = new FakeClusterClock(1_770_400_000_000);

    // Subcase A: rotateKeys() fails on vault write -> zero mutation to keyring, material, authority, or SQLite
    {
      const db = openMemDb();
      const innerStore = createEphemeralClusterSecretStore();
      let failVault = false;
      const store = createFailingSecretStore(innerStore, () => failVault);
      const node = new ClusterGroupRuntime({ db, nodeId: 'node-a', clock, secretStore: store });
      try {
        await node.createGroup({ name: 'R17-P1-5-VaultFail' });
        const digestBefore = node.getStatus().authorityDigest;
        const rawBefore = innerStore.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!;

        failVault = true;
        await expect(node.rotateKeys({ revokePrevious: true })).rejects.toThrow(/Simulated secret store write failure/);
        failVault = false;

        expect(node.getStatus().keyGeneration).toBe(1);
        expect(node.getStatus().authorityDigest).toBe(digestBefore);
        expect(innerStore.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)).toBe(rawBefore);
        expect(
          db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_cluster_authority WHERE entry_key = "key-epoch:2"').get()!.c,
        ).toBe(0);
      } finally {
        await node.dispose();
        db.close();
      }
    }

    // Subcase B: rotateKeys() succeeds on vault write, fails on SQLite write -> vault rolled back cleanly & zero in-memory mutation
    {
      const db = openMemDb();
      const store = createEphemeralClusterSecretStore();
      const node = new ClusterGroupRuntime({ db, nodeId: 'node-a', clock, secretStore: store });
      try {
        await node.createGroup({ name: 'R17-P1-5-SqliteFail' });
        const digestBefore = node.getStatus().authorityDigest;
        const rawBefore = store.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!;

        // Force SQLite failure on authority table insert
        db.exec(`
          CREATE TRIGGER fail_authority_insert
          BEFORE INSERT ON mod_cluster_authority
          WHEN NEW.entry_key = 'key-epoch:2'
          BEGIN
            SELECT RAISE(ABORT, 'simulated-sqlite-disk-full');
          END;
        `);

        await expect(node.rotateKeys({ revokePrevious: true })).rejects.toThrow(/simulated-sqlite-disk-full/);
        db.exec('DROP TRIGGER fail_authority_insert');

        // Vault MUST have been rolled back to rawBefore (gen=1 only), and in-memory state MUST be untouched!
        expect(store.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)).toBe(rawBefore);
        expect(node.getStatus().keyGeneration).toBe(1);
        expect(node.getStatus().authorityDigest).toBe(digestBefore);
        expect(node.getAuthorityDocument()!.entries['key-epoch:2']).toBeUndefined();
      } finally {
        await node.dispose();
        db.close();
      }
    }

    // Subcase C: applySignedAuthorityDelta fail-closed catch revokes BOTH active currentGen AND unrevoked grace-window epoch
    {
      const dbA = openMemDb();
      const dbB = openMemDb();
      const dbC = openMemDb();
      const storeA = createEphemeralClusterSecretStore();
      const innerStoreB = createEphemeralClusterSecretStore();
      const storeC = createEphemeralClusterSecretStore();
      let failVaultB = false;
      const storeB = createFailingSecretStore(innerStoreB, () => failVaultB);

      const deliverDirectToB: { fn: ((fromPeerId: string, raw: string) => void) | null } = { fn: null };
      const spyB: ClusterTransport = {
        send: () => {},
        onMessage: (handler) => {
          deliverDirectToB.fn = handler;
          return () => {
            deliverDirectToB.fn = null;
          };
        },
        close: () => {
          deliverDirectToB.fn = null;
        },
      };

      const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', clock, secretStore: storeA });
      const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', clock, secretStore: storeB, transport: spyB });
      const nodeC = new ClusterGroupRuntime({ db: dbC, nodeId: 'node-c', clock, secretStore: storeC });
      const receivedByB: ClusterEnvelope[] = [];
      nodeB.onEnvelope((env) => receivedByB.push(env));

      try {
        const created = await nodeA.createGroup({ name: 'R17-P1-5-CatchRevokeAll' });
        const keysB = generateNodeKeyBundle();
        const keysC = generateNodeKeyBundle();

        const admitB = await nodeA.admitMember({
          candidateNodeId: 'node-b',
          candidateLabel: 'B',
          candidateVersion: '4.2.3',
          candidatePublicKeys: { identityPublicPem: keysB.identityPublicPem, agreementPublicPem: keysB.agreementPublicPem },
          joinKey: created.joinKey,
        });
        expect(admitB.ok).toBe(true);
        if (!admitB.ok) throw new Error('admitB failed');
        expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

        const admitC = await nodeA.admitMember({
          candidateNodeId: 'node-c',
          candidateLabel: 'C',
          candidateVersion: '4.2.3',
          candidatePublicKeys: { identityPublicPem: keysC.identityPublicPem, agreementPublicPem: keysC.agreementPublicPem },
          joinKey: created.joinKey,
        });
        expect(admitC.ok).toBe(true);
        if (!admitC.ok) throw new Error('admitC failed');
        expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);
        expect(nodeB.applySignedAuthorityDelta(admitC.bundle.authorityDelta).ok).toBe(true);

        // Rotate to gen=2 with revokePrevious: false so node-b holds BOTH gen=1 (grace window) AND gen=2 (active)
        const rot2 = await nodeA.rotateKeys({ revokePrevious: false });
        expect(nodeB.applySignedAuthorityDelta(rot2.authorityDelta).ok).toBe(true);
        expect(nodeB.getStatus().keyGeneration).toBe(2);
        const epochsBefore = readPersistedMaterial(innerStoreB).keyEpochs;
        expect(epochsBefore.find((e) => e.gen === 1)?.revoked).toBeUndefined();
        expect(epochsBefore.find((e) => e.gen === 2)?.revoked).toBeUndefined();

        // Build a valid signed delta from node-a that revokes node-c WITHOUT rotating key-epoch:2
        // (so node-b will detect currentEpochExposed and attempt auto-rotation via rotateSymmetricKeyInternal)
        const matA = readPersistedMaterial(storeA);
        const docWithRevokedC = revokeAuthorityEntry(nodeA.getAuthorityDocument()!, {
          kind: 'member',
          id: 'node-c',
          origin: 'node-a',
          reason: 'compromised',
          at: clock.now(),
        });
        const revokeCWithoutRotateDelta = buildSignedAuthorityDelta({
          groupId: created.groupId,
          senderNodeId: 'node-a',
          senderIdentityPrivatePem: matA.nodeKeys.identityPrivatePem,
          entries: Object.values(docWithRevokedC.entries),
        });

        // Break vault on node-b BEFORE applying the delta so staged vault persistence throws!
        // Under R19 P1-3, vault failure MUST NOT silently return { ok: true }: it returns { ok: false }
        // while still failing closed (revoking all generations including grace window).
        failVaultB = true;
        const applied = nodeB.applySignedAuthorityDelta(revokeCWithoutRotateDelta);
        expect(applied.ok).toBe(false);

        // Node-b MUST NOT have phantom gen=3 in memory, and MUST have revoked BOTH gen=2 AND gen=1!
        expect(nodeB.getStatus().keyGeneration).toBe(2);
        expect(() => nodeB.sendEnvelope('ping', { afterFail: true })).toThrow(/no active symmetric group key/i);

        // Symmetric frames sealed with EITHER gen=1 (grace window) OR gen=2 MUST be rejected by node-b!
        const aRingGen1 = new ClusterKeyring([epochsBefore.find((e) => e.gen === 1)!]);
        const aRingGen2 = new ClusterKeyring([epochsBefore.find((e) => e.gen === 2)!]);
        deliverDirectToB.fn?.(
          'node-a',
          JSON.stringify(
            aRingGen1.seal({
              groupId: created.groupId,
              senderId: 'node-a',
              kind: 'ping',
              payload: { gen: 1 },
              nowMs: clock.now(),
            }),
          ),
        );
        deliverDirectToB.fn?.(
          'node-a',
          JSON.stringify(
            aRingGen2.seal({
              groupId: created.groupId,
              senderId: 'node-a',
              kind: 'ping',
              payload: { gen: 2 },
              nowMs: clock.now(),
            }),
          ),
        );
        expect(receivedByB.length).toBe(0);
      } finally {
        failVaultB = false;
        await nodeA.dispose();
        await nodeB.dispose();
        await nodeC.dispose();
        dbA.close();
        dbB.close();
        dbC.close();
      }
    }

    // Subcase D: ClusterKeyring.revokeAllGenerations handles Number.MAX_SAFE_INTEGER cleanly without overflow
    {
      const k1 = generateSymmetricGroupKey();
      const k2 = generateSymmetricGroupKey();
      const maxRing = new ClusterKeyring([
        { gen: Number.MAX_SAFE_INTEGER - 1, keyBase64Url: k1, createdAt: 1000 },
        { gen: Number.MAX_SAFE_INTEGER, keyBase64Url: k2, createdAt: 2000 },
      ]);
      expect(maxRing.revokeAllGenerations()).toBe(true);
      expect(maxRing.listKeys().every((e) => e.revoked === true)).toBe(true);
      expect(maxRing.acceptedGenerations(2500)).toEqual([]);
      expect(maxRing.revokeAllGenerations()).toBe(false);
    }
  });

  test('joinFromAdmissionBundle rejects key epochs missing required audience/revocation metadata or exposed to revoked members', async () => {
    const clock = new FakeClusterClock(1_770_500_000_000);
    const dbA = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', clock, secretStore: storeA });

    try {
      const created = await nodeA.createGroup({ name: 'R17-P1-6' });
      const matA = readPersistedMaterial(storeA);
      const keysB = generateNodeKeyBundle();
      const keysRevoked = generateNodeKeyBundle();

      const buildTamperedBundle = (mutateEpochState: (baseDoc: AuthorityDocument) => AuthorityDocument) => {
        let doc = nodeA.getAuthorityDocument()!;
        doc = issueAuthorityEntry(doc, {
          kind: 'member',
          id: 'node-b',
          origin: 'node-a',
          state: {
            nodeId: 'node-b',
            label: 'B',
            version: '4.2.3',
            identityPublicPem: keysB.identityPublicPem,
            agreementPublicPem: keysB.agreementPublicPem,
            updatedAt: clock.now(),
          },
        });
        doc = mutateEpochState(doc);
        const activeEpoch = matA.keyEpochs[matA.keyEpochs.length - 1]!;
        const delta = buildSignedAuthorityDelta({
          groupId: created.groupId,
          senderNodeId: 'node-a',
          senderIdentityPrivatePem: matA.nodeKeys.identityPrivatePem,
          entries: Object.values(doc.entries),
          currentKeyEpoch: {
            gen: activeEpoch.gen,
            keyBase64Url: activeEpoch.keyBase64Url,
            joinVerifier: matA.joinVerifier,
          },
          activeMembers: [
            { nodeId: 'node-a', agreementPublicPem: matA.nodeKeys.agreementPublicPem },
            { nodeId: 'node-b', agreementPublicPem: keysB.agreementPublicPem },
          ],
        });
        return {
          groupId: created.groupId,
          groupName: 'R17-P1-6',
          joinVerifier: matA.joinVerifier,
          joinKeyFingerprint: matA.joinKeyFingerprint,
          authorityDelta: delta,
          senderPublicKeys: {
            identityPublicPem: matA.nodeKeys.identityPublicPem,
            agreementPublicPem: matA.nodeKeys.agreementPublicPem,
          },
          configSnapshot: { entries: {} },
        };
      };

      const activeEpoch = matA.keyEpochs[matA.keyEpochs.length - 1]!;
      const validCommit = keyCommitment(created.groupId, activeEpoch.gen, activeEpoch.keyBase64Url);

      const cases: Array<{ readonly name: string; readonly mutate: (d: AuthorityDocument) => AuthorityDocument }> = [
        {
          name: 'missing audience & knownRevokedMemberIds metadata',
          mutate: (d) =>
            issueAuthorityEntry(d, {
              kind: 'key-epoch',
              id: '1',
              origin: 'node-a',
              state: { gen: 1, createdAt: clock.now(), keyCommitment: validCommit },
            }),
        },
        {
          name: 'recipientNodeIds still includes a revoked member',
          mutate: (d) => {
            let next = issueAuthorityEntry(d, {
              kind: 'member',
              id: 'node-evicted',
              origin: 'node-a',
              state: {
                nodeId: 'node-evicted',
                identityPublicPem: keysRevoked.identityPublicPem,
                agreementPublicPem: keysRevoked.agreementPublicPem,
              },
            });
            next = revokeAuthorityEntry(next, {
              kind: 'member',
              id: 'node-evicted',
              origin: 'node-a',
              reason: 'evicted',
              at: clock.now(),
            });
            return issueAuthorityEntry(next, {
              kind: 'key-epoch',
              id: '1',
              origin: 'node-a',
              state: {
                gen: 1,
                createdAt: clock.now(),
                keyCommitment: validCommit,
                recipientNodeIds: ['node-a', 'node-evicted'],
                recipientAgreementKeyDigests: {
                  'node-a': digestAgreementPem(matA.nodeKeys.agreementPublicPem),
                },
                knownRevokedMemberIds: ['node-evicted'],
              },
            });
          },
        },
        {
          name: 'knownRevokedMemberIds omits a revoked member slot',
          mutate: (d) => {
            let next = issueAuthorityEntry(d, {
              kind: 'member',
              id: 'node-evicted',
              origin: 'node-a',
              state: {
                nodeId: 'node-evicted',
                identityPublicPem: keysRevoked.identityPublicPem,
                agreementPublicPem: keysRevoked.agreementPublicPem,
              },
            });
            next = revokeAuthorityEntry(next, {
              kind: 'member',
              id: 'node-evicted',
              origin: 'node-a',
              reason: 'evicted',
              at: clock.now(),
            });
            return issueAuthorityEntry(next, {
              kind: 'key-epoch',
              id: '1',
              origin: 'node-a',
              state: {
                gen: 1,
                createdAt: clock.now(),
                keyCommitment: validCommit,
                recipientNodeIds: ['node-a'],
                recipientAgreementKeyDigests: {
                  'node-a': digestAgreementPem(matA.nodeKeys.agreementPublicPem),
                },
                knownRevokedMemberIds: [],
              },
            });
          },
        },
        {
          name: 'stale recipientAgreementKeyDigests digest for active member',
          mutate: (d) =>
            issueAuthorityEntry(d, {
              kind: 'key-epoch',
              id: '1',
              origin: 'node-a',
              state: {
                gen: 1,
                createdAt: clock.now(),
                keyCommitment: validCommit,
                recipientNodeIds: ['node-a'],
                recipientAgreementKeyDigests: {
                  'node-a': digestAgreementPem(keysRevoked.agreementPublicPem),
                },
                knownRevokedMemberIds: [],
              },
            }),
        },
      ];

      for (const tc of cases) {
        const dbB = openMemDb();
        const storeB = createEphemeralClusterSecretStore();
        const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', clock, secretStore: storeB });
        try {
          const bundle = buildTamperedBundle(tc.mutate);
          const res = nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle });
          expect(res.ok, `expected rejection for case: ${tc.name}`).toBe(false);
          if (!res.ok) {
            expect(res.reason).toMatch(/missing required audience\/revocation metadata or is exposed to a revoked member/i);
          }
          expect(nodeB.getStatus().inGroup).toBe(false);
        } finally {
          await nodeB.dispose();
          dbB.close();
        }
      }
    } finally {
      await nodeA.dispose();
      dbA.close();
    }
  });
});
