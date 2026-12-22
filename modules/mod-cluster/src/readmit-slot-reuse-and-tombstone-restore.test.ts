import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  authorityEntryKey,
  buildSignedAuthorityDelta,
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  CLUSTER_ROLE_NAMES,
  ClusterGroupRuntime,
  ClusterKeyring,
  createEphemeralClusterSecretStore,
  FakeClusterClock,
  generateNodeKeyBundle,
  isEffectivelyRevoked,
  revokeAuthorityEntry,
  selectAuthoritativeMemberSlot,
  type ClusterEnvelope,
  type ClusterSecretStore,
  type ClusterTransport,
} from './index.ts';
import { computeRevokedMembersDigest } from './mesh-framing.ts';

function openMemDb(): Database {
  return new Database(':memory:');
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

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 16; i += 1) {
    await Promise.resolve();
  }
}

function createNoopTransport(): ClusterTransport {
  return {
    send: () => {},
    onMessage: () => () => {},
    close: () => {},
  };
}

describe('readmit slot reuse and tombstone restore', () => {
  test('admitMember with same keypair after forget + join-key rotations reuses authoritative active slot without spurious tombstones or restart quarantine', async () => {
    const clock = new FakeClusterClock(1_771_000_000_000);
    const dbA = openMemDb();
    const dbB = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();

    const revokedAuthPeers: string[] = [];
    const spyTransportA: ClusterTransport = {
      send: () => {},
      onMessage: () => () => {},
      close: () => {},
      revokePeerAuth: (peerId) => {
        revokedAuthPeers.push(peerId);
      },
    };

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      clock,
      secretStore: storeA,
      transport: spyTransportA,
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      clock,
      secretStore: storeB,
    });
    let restartedA: ClusterGroupRuntime | null = null;

    try {
      // 1. Create group (fp1) and admit node-b -> primary slot `member:node-b`
      const created = await nodeA.createGroup({ name: 'R18-P1-1a' });
      const keysB = generateNodeKeyBundle();

      const admit1 = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.2.2',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admit1.ok).toBe(true);
      if (!admit1.ok) throw new Error('admit1 failed');
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admit1.bundle }).ok).toBe(true);

      // 2. Forget node-b under fp1, rotate join key to fp2, re-admit node-b -> slot `member:node-b@fp2`
      const forgot = nodeA.forgetMember('node-b', 'operator-test');
      expect(forgot.ok).toBe(true);

      const rot2 = await nodeA.rotateKeys({ rotateJoinKey: true });
      const fp2 = readPersistedMaterial(storeA).joinKeyFingerprint;
      const joinKey2 = rot2.newJoinKey!;

      clock.advance(100);
      const admit2 = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.2.2',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: joinKey2,
      });
      expect(admit2.ok).toBe(true);
      if (!admit2.ok) throw new Error('admit2 failed');
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admit2.bundle }).ok).toBe(true);

      const slot2Id = `node-b@${fp2}`;
      expect(nodeA.getAuthorityDocument()!.entries[authorityEntryKey('member', slot2Id)]).toBeDefined();
      expect(isEffectivelyRevoked(nodeA.getAuthorityDocument()!, 'member', slot2Id)).toBe(false);

      // 3. Rotate join key to fp3, then re-admit node-b with the SAME keypair (`keypairChanged === false`)
      const rot3 = await nodeA.rotateKeys({ rotateJoinKey: true });
      const fp3 = readPersistedMaterial(storeA).joinKeyFingerprint;
      const joinKey3 = rot3.newJoinKey!;
      expect(fp3).not.toBe(fp2);

      const genBeforeReAdmit = nodeA.getStatus().keyGeneration;
      revokedAuthPeers.length = 0;

      clock.advance(100);
      const admit3 = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B-refreshed',
        candidateVersion: '4.2.2',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: joinKey3,
      });
      expect(admit3.ok).toBe(true);
      if (!admit3.ok) throw new Error('admit3 failed');

      // Authoritative active slot `member:node-b@fp2` MUST be reused with zero spurious tombstones!
      const docAfter = nodeA.getAuthorityDocument()!;
      expect(selectAuthoritativeMemberSlot(docAfter, 'node-b')?.id).toBe(slot2Id);
      expect(isEffectivelyRevoked(docAfter, 'member', slot2Id)).toBe(false);
      expect(docAfter.entries[authorityEntryKey('member', `node-b@${fp3}`)]).toBeUndefined();
      expect(nodeA.getStatus().keyGeneration).toBe(genBeforeReAdmit);
      expect(revokedAuthPeers).not.toContain('node-b');

      // joinFromAdmissionBundle MUST succeed (knownRevokedMemberIds still matches all revoked slots)
      const join3 = nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admit3.bundle });
      expect(join3.ok).toBe(true);

      // Restarting Node A from persisted SQLite + secret store MUST keep an active unrevoked keyring
      await nodeA.dispose();
      restartedA = new ClusterGroupRuntime({
        db: dbA,
        nodeId: 'node-a',
        clock,
        secretStore: storeA,
        transport: createNoopTransport(),
      });
      expect(restartedA.getStatus().keyGeneration).toBe(genBeforeReAdmit);
      expect(restartedA.getStatus().elections.length).toBeGreaterThan(0);
      expect(() => restartedA!.sendEnvelope('ping', { restarted: true })).not.toThrow();
      const persistedAfterRestart = readPersistedMaterial(storeA);
      const currentEpochAfterRestart = persistedAfterRestart.keyEpochs.find((e) => e.gen === genBeforeReAdmit);
      expect(currentEpochAfterRestart).toBeDefined();
      expect(currentEpochAfterRestart?.revoked).toBeUndefined();
    } finally {
      await restartedA?.dispose();
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('when a healed partition leaves two active same-keypair slots for node-b, admitMember tombstones redundant slot AND rotates key-epoch so knownRevokedMemberIds covers it', async () => {
    const clock = new FakeClusterClock(1_771_100_000_000);
    const dbA = openMemDb();
    const dbC = openMemDb();
    const dbB = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeC = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();

    const revokedAuthPeers: string[] = [];
    const spyTransportA: ClusterTransport = {
      send: () => {},
      onMessage: () => () => {},
      close: () => {},
      revokePeerAuth: (peerId) => {
        revokedAuthPeers.push(peerId);
      },
    };

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      clock,
      secretStore: storeA,
      transport: spyTransportA,
    });
    const nodeC = new ClusterGroupRuntime({
      db: dbC,
      nodeId: 'node-c',
      clock,
      secretStore: storeC,
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      clock,
      secretStore: storeB,
    });
    let restartedA: ClusterGroupRuntime | null = null;

    try {
      const created = await nodeA.createGroup({ name: 'R18-P1-1b' });
      const keysC = generateNodeKeyBundle();
      const keysB = generateNodeKeyBundle();

      const admitC = await nodeA.admitMember({
        candidateNodeId: 'node-c',
        candidateLabel: 'C',
        candidateVersion: '4.2.2',
        candidatePublicKeys: {
          identityPublicPem: keysC.identityPublicPem,
          agreementPublicPem: keysC.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitC.ok).toBe(true);
      if (!admitC.ok) throw new Error('admitC failed');
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);

      // Admit node-b on node-a (slot `member:node-b`), then forget under fp1, rotate to fp2, re-admit on node-a (`member:node-b@fp2`)
      const admitB1 = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.2.2',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitB1.ok).toBe(true);
      if (!admitB1.ok) throw new Error('admitB1 failed');
      expect(nodeC.applySignedAuthorityDelta(admitB1.bundle.authorityDelta).ok).toBe(true);

      const forgotB = nodeA.forgetMember('node-b', 'test-forget');
      expect(forgotB.ok).toBe(true);
      expect(nodeC.applySignedAuthorityDelta(forgotB.authorityDelta!).ok).toBe(true);

      const rot2 = await nodeA.rotateKeys({ rotateJoinKey: true });
      const fp2 = readPersistedMaterial(storeA).joinKeyFingerprint;
      const joinKey2 = rot2.newJoinKey!;
      expect(nodeC.applySignedAuthorityDelta(rot2.authorityDelta).ok).toBe(true);

      // Partition node-a and node-c: node-a re-admits node-b under fp2 (`member:node-b@fp2`),
      // while node-c independently rotates to fp3 and re-admits node-b with the SAME keypair (`member:node-b@fp3`).
      clock.advance(100);
      const admitA_fp2 = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B-from-A',
        candidateVersion: '4.2.2',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: joinKey2,
      });
      expect(admitA_fp2.ok).toBe(true);
      if (!admitA_fp2.ok) throw new Error('admitA_fp2 failed');

      clock.advance(100);
      const rotC3 = await nodeC.rotateKeys({ rotateJoinKey: true });
      const fp3 = readPersistedMaterial(storeC).joinKeyFingerprint;
      const joinKey3 = rotC3.newJoinKey!;
      expect(fp3).not.toBe(fp2);

      // Ensure node-c builds a second active same-keypair slot `member:node-b@fp3` while partitioned from node-a
      clock.advance(100);
      const admitC_fp3 = await nodeC.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B-from-C',
        candidateVersion: '4.2.2',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: joinKey3,
      });
      expect(admitC_fp3.ok).toBe(true);
      if (!admitC_fp3.ok) throw new Error('admitC_fp3 failed');

      // Heal partition: node-a merges node-c's delta containing the second active same-keypair slot
      // (`member:node-b@fp3` alongside `member:node-b@fp2`). Hardened partition-heal immediately detects
      // the duplicate active member slots, tombstones the losing slot, rotates key-epoch, and records
      // knownRevokedMembersDigest covering both 'node-b' and the superseded slot!
      const genBeforeHeal = nodeA.getStatus().keyGeneration;
      expect(nodeA.applySignedAuthorityDelta(admitC_fp3.bundle.authorityDelta).ok).toBe(true);
      const docHealed = nodeA.getAuthorityDocument()!;
      const slotFp2 = `node-b@${fp2}`;
      const slotFp3 = `node-b@${fp3}`;
      expect(docHealed.entries[authorityEntryKey('member', slotFp2)]).toBeDefined();
      expect(docHealed.entries[authorityEntryKey('member', slotFp3)]).toBeDefined();

      const expectedWinner = selectAuthoritativeMemberSlot(docHealed, 'node-b')!.id;
      expect([slotFp2, slotFp3]).toContain(expectedWinner);
      const expectedLoser = expectedWinner === slotFp2 ? slotFp3 : slotFp2;
      expect(isEffectivelyRevoked(docHealed, 'member', expectedWinner)).toBe(false);
      expect(isEffectivelyRevoked(docHealed, 'member', expectedLoser)).toBe(true);

      const genAfterHeal = nodeA.getStatus().keyGeneration;
      expect(genAfterHeal).toBeGreaterThan(genBeforeHeal);
      const healedEpochEntry = docHealed.entries[authorityEntryKey('key-epoch', String(genAfterHeal))]!;
      expect(healedEpochEntry.state.knownRevokedMembersDigest).toBe(
        computeRevokedMembersDigest(['node-b', expectedLoser]),
      );

      revokedAuthPeers.length = 0;

      // Re-admit node-b with the SAME keypair (`keypairChanged === false`) on node-a: reuses winning slot cleanly
      clock.advance(100);
      const admitDedup = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B-dedup',
        candidateVersion: '4.2.2',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: joinKey3,
      });
      expect(admitDedup.ok).toBe(true);
      if (!admitDedup.ok) throw new Error('admitDedup failed');

      // Winning slot stays active, loser remains tombstoned, and knownRevokedMembersDigest covers both!
      const docAfter = nodeA.getAuthorityDocument()!;
      expect(selectAuthoritativeMemberSlot(docAfter, 'node-b')?.id).toBe(expectedWinner);
      expect(isEffectivelyRevoked(docAfter, 'member', expectedWinner)).toBe(false);
      expect(isEffectivelyRevoked(docAfter, 'member', expectedLoser)).toBe(true);

      const genAfterReAdmit = nodeA.getStatus().keyGeneration;
      expect(genAfterReAdmit).toBe(genAfterHeal);
      const newEpochEntry = docAfter.entries[authorityEntryKey('key-epoch', String(genAfterReAdmit))]!;
      expect(newEpochEntry.state.knownRevokedMembersDigest).toBe(
        computeRevokedMembersDigest(['node-b', expectedLoser]),
      );

      // Healthy same-keypair peer connections MUST NOT be dropped when keypairChanged === false
      expect(revokedAuthPeers).not.toContain('node-b');

      // joinFromAdmissionBundle MUST succeed!
      const joinAfterDedup = nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitDedup.bundle });
      expect(joinAfterDedup.ok).toBe(true);

      // Restarting Node A MUST succeed with active unrevoked keyring and running elections!
      await nodeA.dispose();
      restartedA = new ClusterGroupRuntime({
        db: dbA,
        nodeId: 'node-a',
        clock,
        secretStore: storeA,
        transport: createNoopTransport(),
      });
      expect(restartedA.getStatus().keyGeneration).toBe(genAfterReAdmit);
      expect(restartedA.getStatus().elections.length).toBeGreaterThan(0);
      expect(() => restartedA!.sendEnvelope('ping', { afterDedupRestart: true })).not.toThrow();
    } finally {
      await restartedA?.dispose();
      await nodeA.dispose();
      await nodeC.dispose();
      await nodeB.dispose();
      dbA.close();
      dbC.close();
      dbB.close();
    }
  });

  test('restorePersistedState with gen=1 unrevoked in grace window and gen=2 tombstoned revokes gen=1 too, does NOT start ElectionNode, and rejects gen=1 envelopes', async () => {
    const clock = new FakeClusterClock(1_771_200_000_000);
    const db = openMemDb();
    const store = createEphemeralClusterSecretStore();

    const node = new ClusterGroupRuntime({ db, nodeId: 'node-a', clock, secretStore: store });
    let restored: ClusterGroupRuntime | null = null;

    try {
      const created = await node.createGroup({ name: 'R18-P1-2a' });
      // Rotate to gen=2 with revokePrevious: false so BOTH gen=1 (grace window) and gen=2 (current) are unrevoked
      await node.rotateKeys({ revokePrevious: false });
      expect(node.getStatus().keyGeneration).toBe(2);

      const matBefore = readPersistedMaterial(store);
      const gen1Epoch = matBefore.keyEpochs.find((e) => e.gen === 1)!;
      const gen2Epoch = matBefore.keyEpochs.find((e) => e.gen === 2)!;
      expect(gen1Epoch.revoked).toBeUndefined();
      expect(gen2Epoch.revoked).toBeUndefined();

      // Tombstone key-epoch:2 in persisted SQLite authority (leaving key-epoch:1 unrevoked)
      const docWithTombstonedGen2 = revokeAuthorityEntry(node.getAuthorityDocument()!, {
        kind: 'key-epoch',
        id: '2',
        origin: 'node-a',
        reason: 'epoch-compromised',
        at: clock.now(),
      });
      await node.dispose();

      const key2 = authorityEntryKey('key-epoch', '2');
      db.query('INSERT OR REPLACE INTO mod_cluster_authority (entry_key, entry_json) VALUES (?, ?)').run(
        key2,
        JSON.stringify(docWithTombstonedGen2.entries[key2]),
      );

      const deliverDirect: { fn: ((fromPeerId: string, raw: string) => void) | null } = { fn: null };
      const spyTransport: ClusterTransport = {
        send: () => {},
        onMessage: (handler) => {
          deliverDirect.fn = handler;
          return () => {
            deliverDirect.fn = null;
          };
        },
        close: () => {
          deliverDirect.fn = null;
        },
      };

      restored = new ClusterGroupRuntime({
        db,
        nodeId: 'node-a',
        clock,
        secretStore: store,
        transport: spyTransport,
      });

      const received: ClusterEnvelope[] = [];
      restored.onEnvelope((env) => received.push(env));

      // BOTH gen=1 and gen=2 MUST be revoked fail-closed (`acceptedGenerations() === []`)
      const matAfter = readPersistedMaterial(store);
      const restoredRing = new ClusterKeyring(matAfter.keyEpochs);
      expect(restoredRing.acceptedGenerations(clock.now())).toEqual([]);
      expect(matAfter.keyEpochs.every((e) => e.revoked === true)).toBe(true);
      expect(() => restored!.sendEnvelope('ping', { blocked: true })).toThrow(/no active symmetric group key/i);

      // ElectionNode MUST NOT start and MUST hold 0 roles even after advancing past contest/lease windows
      expect(restored.getStatus().elections).toEqual([]);
      clock.advance(25_000);
      await flushMicrotasks();
      expect(restored.getStatus().elections).toEqual([]);
      for (const role of CLUSTER_ROLE_NAMES) {
        expect(restored.roles.holds(role)).toBe(false);
        expect(restored.getStatus().roles[role].held).toBe(false);
      }

      // Envelopes sealed under gen=1 (formerly in grace window) MUST be rejected!
      const senderGen1Ring = new ClusterKeyring([gen1Epoch]);
      deliverDirect.fn?.(
        'node-peer',
        JSON.stringify(
          senderGen1Ring.seal({
            groupId: created.groupId,
            senderId: 'node-peer',
            kind: 'ping',
            payload: { staleGen1: true },
            nowMs: clock.now(),
          }),
        ),
      );
      expect(received.length).toBe(0);
    } finally {
      await restored?.dispose();
      await node.dispose();
      db.close();
    }

    // Variant 2: gen=2 is persisted `revoked: true` in vault while gen=1 is unrevoked and authority has no tombstone
    const db2 = openMemDb();
    const store2 = createEphemeralClusterSecretStore();
    const node2 = new ClusterGroupRuntime({ db: db2, nodeId: 'node-a', clock, secretStore: store2 });
    let restored2: ClusterGroupRuntime | null = null;
    try {
      await node2.createGroup({ name: 'R18-P1-2a-PersistedRevoked' });
      await node2.rotateKeys({ revokePrevious: false });
      await node2.dispose();

      const mat2 = readPersistedMaterial(store2);
      const patched: PersistedMaterialShape = {
        ...mat2,
        keyEpochs: mat2.keyEpochs.map((e) => (e.gen === 2 ? { ...e, revoked: true } : e)),
      };
      store2.set(CLUSTER_GROUP_MATERIAL_SECRET_KEY, JSON.stringify(patched), 'daemon-needed');

      restored2 = new ClusterGroupRuntime({
        db: db2,
        nodeId: 'node-a',
        clock,
        secretStore: store2,
        transport: createNoopTransport(),
      });
      const mat2After = readPersistedMaterial(store2);
      expect(new ClusterKeyring(mat2After.keyEpochs).acceptedGenerations(clock.now())).toEqual([]);
      expect(mat2After.keyEpochs.every((e) => e.revoked === true)).toBe(true);
      expect(restored2.getStatus().elections).toEqual([]);
      expect(() => restored2!.sendEnvelope('ping', { persistedRevoked: true })).toThrow(/no active symmetric group key/i);
    } finally {
      await restored2?.dispose();
      await node2.dispose();
      db2.close();
    }
  });

  test('restorePersistedState with exposed/invalid currentGen revokes all generations and does NOT start ElectionNode', async () => {
    const clock = new FakeClusterClock(1_771_300_000_000);
    const db = openMemDb();
    const store = createEphemeralClusterSecretStore();

    const node = new ClusterGroupRuntime({ db, nodeId: 'node-a', clock, secretStore: store });
    let restored: ClusterGroupRuntime | null = null;

    try {
      const created = await node.createGroup({ name: 'R18-P1-2b' });
      const keysB = generateNodeKeyBundle();

      const admitB = await node.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.2.2',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitB.ok).toBe(true);

      // Rotate to gen=2 while node-b is still active (so gen=2 is sealed for node-b; gen=1 remains in grace window)
      await node.rotateKeys({ revokePrevious: false });
      expect(node.getStatus().keyGeneration).toBe(2);

      // Now mark member:node-b revoked in persisted SQLite authority WITHOUT rotating gen=2 -> gen=2 is exposed!
      const docWithRevokedB = revokeAuthorityEntry(node.getAuthorityDocument()!, {
        kind: 'member',
        id: 'node-b',
        origin: 'node-a',
        reason: 'compromised',
        at: clock.now(),
      });
      await node.dispose();

      const keyB = authorityEntryKey('member', 'node-b');
      db.query('INSERT OR REPLACE INTO mod_cluster_authority (entry_key, entry_json) VALUES (?, ?)').run(
        keyB,
        JSON.stringify(docWithRevokedB.entries[keyB]),
      );

      restored = new ClusterGroupRuntime({
        db,
        nodeId: 'node-a',
        clock,
        secretStore: store,
        transport: createNoopTransport(),
      });

      // All generations revoked fail-closed
      const matAfter = readPersistedMaterial(store);
      expect(new ClusterKeyring(matAfter.keyEpochs).acceptedGenerations(clock.now())).toEqual([]);
      expect(matAfter.keyEpochs.every((e) => e.revoked === true)).toBe(true);
      expect(() => restored!.sendEnvelope('ping', { exposed: true })).toThrow(/no active symmetric group key/i);

      // ElectionNode MUST NOT start -> zero split-brain promotion even after advancing clock
      expect(restored.getStatus().elections).toEqual([]);
      clock.advance(25_000);
      await flushMicrotasks();
      expect(restored.getStatus().elections).toEqual([]);
      for (const role of CLUSTER_ROLE_NAMES) {
        expect(restored.roles.holds(role)).toBe(false);
        expect(restored.getStatus().roles[role].held).toBe(false);
      }
    } finally {
      await restored?.dispose();
      await node.dispose();
      db.close();
    }
  });

  test('live node holding singleton roles stops ElectionNode and drops held roles on applySignedAuthorityDelta catch, then automatically rejoins elections when a fresh valid higher-gen delta arrives', async () => {
    const clock = new FakeClusterClock(1_771_400_000_000);
    const dbA = openMemDb();
    const dbB = openMemDb();
    const dbC = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const innerStoreB = createEphemeralClusterSecretStore();
    const storeC = createEphemeralClusterSecretStore();

    let failVaultB = false;
    const storeB = createFailingSecretStore(innerStoreB, () => failVaultB);

    const deliverDirectToB: { fn: ((fromPeerId: string, raw: string) => void) | null } = { fn: null };
    const spyTransportB: ClusterTransport = {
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
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      clock,
      secretStore: storeB,
      transport: spyTransportB,
    });
    const nodeC = new ClusterGroupRuntime({ db: dbC, nodeId: 'node-c', clock, secretStore: storeC });

    try {
      const created = await nodeA.createGroup({ name: 'R18-P1-2c' });
      const keysB = generateNodeKeyBundle();
      const keysC = generateNodeKeyBundle();

      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.2.2',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitB.ok).toBe(true);
      if (!admitB.ok) throw new Error('admitB failed');
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      const admitC = await nodeA.admitMember({
        candidateNodeId: 'node-c',
        candidateLabel: 'C',
        candidateVersion: '4.2.2',
        candidatePublicKeys: {
          identityPublicPem: keysC.identityPublicPem,
          agreementPublicPem: keysC.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitC.ok).toBe(true);
      if (!admitC.ok) throw new Error('admitC failed');
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);
      expect(nodeB.applySignedAuthorityDelta(admitC.bundle.authorityDelta).ok).toBe(true);

      // Rotate to gen=2 with revokePrevious: false so node-b holds gen=1 (grace window) and gen=2 (current)
      const rot2 = await nodeA.rotateKeys({ revokePrevious: false });
      expect(nodeB.applySignedAuthorityDelta(rot2.authorityDelta).ok).toBe(true);
      expect(nodeB.getStatus().keyGeneration).toBe(2);

      // Advance clock so live node-b promotes to 'holding' singleton roles
      const roleEvents: Array<{ role: string; held: boolean }> = [];
      for (const role of CLUSTER_ROLE_NAMES) {
        nodeB.roles.onRoleChange(role, (held) => roleEvents.push({ role, held }));
      }
      clock.advance(20_000);
      await flushMicrotasks();
      expect(nodeB.getStatus().elections.length).toBeGreaterThan(0);
      expect(nodeB.getStatus().elections.some((e) => e.state === 'holding')).toBe(true);
      for (const role of CLUSTER_ROLE_NAMES) {
        expect(nodeB.roles.holds(role)).toBe(true);
      }

      // Build signed delta revoking node-c WITHOUT rotating key-epoch:2, so node-b attempts auto-rotation
      // while its vault is failing -> enters applySignedAuthorityDelta catch block!
      const matA = readPersistedMaterial(storeA);
      const docWithRevokedC = revokeAuthorityEntry(nodeA.getAuthorityDocument()!, {
        kind: 'member',
        id: 'node-c',
        origin: 'node-a',
        reason: 'compromised',
        at: clock.now(),
      });
      const revokeCWithoutRotate = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-a',
        senderIdentityPrivatePem: matA.nodeKeys.identityPrivatePem,
        entries: Object.values(docWithRevokedC.entries),
      });

      const receivedByB: ClusterEnvelope[] = [];
      nodeB.onEnvelope((env) => receivedByB.push(env));
      const epochsBeforeFail = readPersistedMaterial(innerStoreB).keyEpochs;

      roleEvents.length = 0;
      failVaultB = true;
      const appliedFail = nodeB.applySignedAuthorityDelta(revokeCWithoutRotate);
      // Regression and security verification tests
      // while still failing closed (stopping ElectionNode, dropping roles, and revoking all key generations).
      expect(appliedFail.ok).toBe(false);

      // IMMEDIATELY after catch: ElectionNode MUST be stopped, all singleton roles dropped, and all keys revoked!
      expect(nodeB.getStatus().elections).toEqual([]);
      for (const role of CLUSTER_ROLE_NAMES) {
        expect(nodeB.roles.holds(role)).toBe(false);
        expect(nodeB.getStatus().roles[role].held).toBe(false);
        expect(roleEvents.some((ev) => ev.role === role && ev.held === false)).toBe(true);
      }
      expect(() => nodeB.sendEnvelope('ping', { quarantined: true })).toThrow(/no active symmetric group key/i);

      // Advancing clock while quarantined MUST NOT re-promote any singleton role
      clock.advance(25_000);
      await flushMicrotasks();
      expect(nodeB.getStatus().elections).toEqual([]);
      for (const role of CLUSTER_ROLE_NAMES) {
        expect(nodeB.roles.holds(role)).toBe(false);
      }

      // gen=1 (grace window) and gen=2 envelopes MUST be rejected while quarantined
      for (const gen of [1, 2]) {
        const ring = new ClusterKeyring([epochsBeforeFail.find((e) => e.gen === gen)!]);
        deliverDirectToB.fn?.(
          'node-a',
          JSON.stringify(
            ring.seal({
              groupId: created.groupId,
              senderId: 'node-a',
              kind: 'ping',
              payload: { gen },
              nowMs: clock.now(),
            }),
          ),
        );
      }
      expect(receivedByB.length).toBe(0);

      // Now restore node-b's secret store and deliver a subsequent valid higher-gen (gen=3) delta from node-a
      // (node-a properly forgets node-c, rotating to gen=3 sealed for node-a and node-b).
      failVaultB = false;
      const forgotC = nodeA.forgetMember('node-c', 'compromised');
      expect(forgotC.ok).toBe(true);
      expect(forgotC.keyGeneration).toBe(3);

      const appliedRecovery = nodeB.applySignedAuthorityDelta(forgotC.authorityDelta!);
      expect(appliedRecovery.ok).toBe(true);

      // Node-b MUST now have active unrevoked gen=3 AND automatically restarted ElectionNode!
      expect(nodeB.getStatus().keyGeneration).toBe(3);
      expect(() => nodeB.sendEnvelope('ping', { recovered: true })).not.toThrow();
      expect(nodeB.getStatus().elections.length).toBeGreaterThan(0);

      // Let any deferred election start settle, then advance clock so recovered node-b holds singleton roles again
      await flushMicrotasks();
      clock.advance(20_000);
      await flushMicrotasks();
      expect(nodeB.getStatus().elections.some((e) => e.state === 'holding')).toBe(true);
      for (const role of CLUSTER_ROLE_NAMES) {
        expect(nodeB.roles.holds(role)).toBe(true);
      }
    } finally {
      failVaultB = false;
      await nodeA.dispose();
      await nodeB.dispose();
      await nodeC.dispose();
      dbA.close();
      dbB.close();
      dbC.close();
    }
  });
});
