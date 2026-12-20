import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import type { EventEnvelope, ModuleContext, RpcMethodRegistration } from '@goodvibes/contracts';
import {
  authorityDigest,
  buildSignedAuthorityDelta,
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  CLUSTER_ROLE_NAMES,
  ClusterGroupRuntime,
  ClusterKeyring,
  createClusterModule,
  createEphemeralClusterSecretStore,
  FakeClusterClock,
  generateNodeKeyBundle,
  issueAuthorityEntry,
  providerSurface,
  type ClusterConsumerGate,
  type ClusterEnvelope,
  type ClusterSecretStore,
  type ClusterTransport,
} from './index.ts';

function openMemDb(): Database {
  return new Database(':memory:');
}

function fingerprintJoinKey(verifier: string): string {
  return createHash('sha256').update(verifier).digest('hex').slice(0, 16);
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

function createFailingSecretStore(
  inner: ClusterSecretStore,
  opts: {
    readonly shouldFailSet?: () => boolean;
    readonly shouldFailDelete?: () => boolean;
  },
): ClusterSecretStore {
  return {
    get: (key) => inner.get(key),
    set: (key, value, scope) => {
      if (opts.shouldFailSet?.()) {
        throw new Error('Simulated secret store set failure');
      }
      inner.set(key, value, scope);
    },
    delete: (key) => {
      if (opts.shouldFailDelete?.()) {
        throw new Error('Simulated secret store delete failure');
      }
      return inner.delete(key);
    },
  };
}

function installAbortTrigger(db: Database, table: string, triggerName: string): void {
  db.exec(`
    CREATE TRIGGER ${triggerName}
    BEFORE INSERT ON ${table}
    BEGIN
      SELECT RAISE(ABORT, 'simulated sqlite write failure');
    END;
  `);
}

function dropTrigger(db: Database, triggerName: string): void {
  db.exec(`DROP TRIGGER IF EXISTS ${triggerName};`);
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

describe('+ /fixes', () => {
  test('SQLite failure during applySignedAuthorityDelta rolls back normal delta cleanly (allowing retry) AND executes full fail-closed teardown on selfRevoked', async () => {
    const clock = new FakeClusterClock(1_772_000_000_000);
    const dbA = openMemDb();
    const dbB = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const innerStoreB = createEphemeralClusterSecretStore();
    let failVaultB = false;
    const storeB = createFailingSecretStore(innerStoreB, { shouldFailSet: () => failVaultB });

    let revokeAllPeersCount = 0;
    const deliverToB: { fn: ((from: string, raw: string) => void) | null } = { fn: null };
    const transportB: ClusterTransport = {
      send: () => {},
      onMessage: (cb) => {
        deliverToB.fn = cb;
        return () => {
          deliverToB.fn = null;
        };
      },
      close: () => {},
      revokeAllPeers: () => {
        revokeAllPeersCount += 1;
      },
    };

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      clock,
      secretStore: storeA,
      transport: createNoopTransport(),
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      clock,
      secretStore: storeB,
      transport: transportB,
    });

    try {
      const created = await nodeA.createGroup({ name: 'R19-P1-1' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.2.0',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitB.ok).toBe(true);
      if (!admitB.ok) throw new Error(admitB.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      // Let node-b acquire all singleton roles
      clock.advance(15_000);
      await nodeB.waitUntilSettled();
      for (const role of CLUSTER_ROLE_NAMES) {
        expect(nodeB.roles.holds(role)).toBe(true);
      }

      // --- Subcase A: Routine rotation delta fails on SQLite -> vault rolled back, authority/keyring/material UNMUTATED, retry succeeds ---
      const digestBefore = authorityDigest(nodeB.getAuthorityDocument()!);
      const rawVaultBefore = innerStoreB.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY);
      expect(nodeB.getStatus().keyGeneration).toBe(1);

      clock.advance(100);
      const rot2 = await nodeA.rotateKeys({ revokePrevious: false });
      expect(rot2.keyGeneration).toBe(2);

      installAbortTrigger(dbB, 'mod_cluster_authority', 'fail_auth_insert_p1_1');
      const failedRot = nodeB.applySignedAuthorityDelta(rot2.authorityDelta);
      expect(failedRot.ok).toBe(false);
      expect(failedRot.reason).toMatch(/simulated sqlite write failure/i);

      // In-memory AND vault state MUST be rolled back identically to pre-delta state!
      expect(authorityDigest(nodeB.getAuthorityDocument()!)).toBe(digestBefore);
      expect(nodeB.getStatus().keyGeneration).toBe(1);
      expect(innerStoreB.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)).toBe(rawVaultBefore);
      expect(
        dbB.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM mod_cluster_authority WHERE entry_key = 'key-epoch:2'").get()?.c,
      ).toBe(0);

      // Recover SQLite -> retrying the EXACT same delta succeeds cleanly!
      dropTrigger(dbB, 'fail_auth_insert_p1_1');
      const retriedRot = nodeB.applySignedAuthorityDelta(rot2.authorityDelta);
      expect(retriedRot.ok).toBe(true);
      expect(nodeB.getStatus().keyGeneration).toBe(2);
      expect(readPersistedMaterial(innerStoreB).keyEpochs.some((e) => e.gen === 2 && !e.revoked)).toBe(true);

      // --- Subcase B: selfRevoked delta when BOTH SQLite and vault throw -> MUST STILL fail closed! ---
      const roleEvents: Array<{ role: string; held: boolean }> = [];
      for (const role of CLUSTER_ROLE_NAMES) {
        nodeB.roles.onRoleChange(role, (held) => roleEvents.push({ role, held }));
      }
      const receivedByB: ClusterEnvelope[] = [];
      nodeB.onEnvelope((env) => receivedByB.push(env));
      const gen2EpochBeforeEvict = readPersistedMaterial(innerStoreB).keyEpochs.find((e) => e.gen === 2)!;

      clock.advance(100);
      const forgotB = nodeA.forgetMember('node-b', 'evicted-under-storage-fault');
      expect(forgotB.ok).toBe(true);

      // Break BOTH SQLite and vault on node-b
      installAbortTrigger(dbB, 'mod_cluster_authority', 'fail_auth_self_revoke');
      failVaultB = true;
      revokeAllPeersCount = 0;

      const appliedSelfRevoke = nodeB.applySignedAuthorityDelta(forgotB.authorityDelta!);
      expect(appliedSelfRevoke.ok).toBe(true);

      // Full fail-closed teardown MUST have run despite vault + SQLite throwing:
      expect(nodeB.isMemberRevoked('node-b')).toBe(true);
      expect(revokeAllPeersCount).toBeGreaterThanOrEqual(1);
      expect(nodeB.getStatus().elections).toEqual([]);
      for (const role of CLUSTER_ROLE_NAMES) {
        expect(nodeB.roles.holds(role)).toBe(false);
        expect(nodeB.getStatus().roles[role].held).toBe(false);
        expect(roleEvents.some((ev) => ev.role === role && ev.held === false)).toBe(true);
      }
      expect(() => nodeB.sendEnvelope('ping', { evicted: true })).toThrow(/no active symmetric group key/i);

      // Symmetric frames sealed with prior gen=2 MUST be rejected
      const gen2Ring = new ClusterKeyring([gen2EpochBeforeEvict]);
      deliverToB.fn?.(
        'node-a',
        JSON.stringify(
          gen2Ring.seal({
            groupId: created.groupId,
            senderId: 'node-a',
            kind: 'ping',
            payload: { stale: true },
            nowMs: clock.now(),
          }),
        ),
      );
      expect(receivedByB.length).toBe(0);
    } finally {
      failVaultB = false;
      dropTrigger(dbB, 'fail_auth_insert_p1_1');
      dropTrigger(dbB, 'fail_auth_self_revoke');
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('Partitioned gen=2 conflict + gen=3 heal revokes losing gen=2 in grace window inside applySignedAuthorityDelta (matching restorePersistedState)', async () => {
    const clock = new FakeClusterClock(1_772_100_000_000);
    const dbA = openMemDb();
    const dbB = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();

    const deliverToA: { fn: ((from: string, raw: string) => void) | null } = { fn: null };
    const transportA: ClusterTransport = {
      send: () => {},
      onMessage: (cb) => {
        deliverToA.fn = cb;
        return () => {
          deliverToA.fn = null;
        };
      },
      close: () => {},
    };

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      clock,
      secretStore: storeA,
      transport: transportA,
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      clock,
      secretStore: storeB,
      transport: createNoopTransport(),
    });
    let restartedA: ClusterGroupRuntime | null = null;

    try {
      const created = await nodeA.createGroup({ name: 'R19-P1-2' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.2.0',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitB.ok).toBe(true);
      if (!admitB.ok) throw new Error(admitB.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      // Partition! Both node-a and node-b rotate independently to gen=2 (revokePrevious: false).
      // Because both key-epoch:2 entries have rev=1, CRDT LWW breaks ties lexicographically by origin:
      // 'node-b' > 'node-a', so node-b's key-epoch:2 wins!
      clock.advance(50);
      const rotA2 = await nodeA.rotateKeys({ revokePrevious: false });
      const rotB2 = await nodeB.rotateKeys({ revokePrevious: false });
      expect(rotA2.keyGeneration).toBe(2);
      expect(rotB2.keyGeneration).toBe(2);

      const losingGen2EpochA = readPersistedMaterial(storeA).keyEpochs.find((e) => e.gen === 2)!;
      const winningGen2EpochB = readPersistedMaterial(storeB).keyEpochs.find((e) => e.gen === 2)!;
      expect(losingGen2EpochA.keyBase64Url).not.toBe(winningGen2EpochB.keyBase64Url);

      // Node-b rotates again to gen=3 WITHOUT revoking previous (so key-epoch:2 is NOT tombstoned in authority!)
      clock.advance(50);
      const rotB3 = await nodeB.rotateKeys({ revokePrevious: false });
      expect(rotB3.keyGeneration).toBe(3);
      const winningGen3EpochB = readPersistedMaterial(storeB).keyEpochs.find((e) => e.gen === 3)!;

      // Partition heals: node-a receives node-b's gen=3 delta directly!
      const applied = nodeA.applySignedAuthorityDelta(rotB3.authorityDelta);
      expect(applied.ok).toBe(true);
      expect(nodeA.getStatus().keyGeneration).toBe(3);

      // Node-a's losing gen=2 MUST be immediately revoked in stagedKeyring & persisted vault!
      const epochsAfterHealA = readPersistedMaterial(storeA).keyEpochs;
      expect(epochsAfterHealA.find((e) => e.gen === 2)?.revoked).toBe(true);
      expect(epochsAfterHealA.find((e) => e.gen === 3)?.revoked).toBeUndefined();

      // Frames sealed with losing gen=2 key MUST be rejected immediately; valid gen=3 frames MUST be accepted!
      const receivedByA: ClusterEnvelope[] = [];
      nodeA.onEnvelope((env) => receivedByA.push(env));

      const losingRing = new ClusterKeyring([losingGen2EpochA]);
      deliverToA.fn?.(
        'node-b',
        JSON.stringify(
          losingRing.seal({
            groupId: created.groupId,
            senderId: 'node-b',
            kind: 'ping',
            payload: { staleGen2: true },
            nowMs: clock.now(),
          }),
        ),
      );
      expect(receivedByA.length).toBe(0);

      const validGen3Ring = new ClusterKeyring([winningGen3EpochB]);
      deliverToA.fn?.(
        'node-b',
        JSON.stringify(
          validGen3Ring.seal({
            groupId: created.groupId,
            senderId: 'node-b',
            kind: 'ping',
            payload: { validGen3: true },
            nowMs: clock.now(),
          }),
        ),
      );
      expect(receivedByA.length).toBe(1);
      expect(receivedByA[0]!.payload).toEqual({ validGen3: true });

      // Restarting node-a from persisted DB + vault produces identical parity (gen=2 revoked, gen=3 active)
      await nodeA.dispose();
      restartedA = new ClusterGroupRuntime({
        db: dbA,
        nodeId: 'node-a',
        clock,
        secretStore: storeA,
        transport: createNoopTransport(),
      });
      expect(restartedA.getStatus().keyGeneration).toBe(3);
      expect(readPersistedMaterial(storeA).keyEpochs.find((e) => e.gen === 2)?.revoked).toBe(true);
      expect(() => restartedA!.sendEnvelope('ping', { afterRestart: true })).not.toThrow();
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      await restartedA?.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('Vault throw during applySignedAuthorityDelta routine rotation returns { ok: false } and rolls back cleanly; on mandatory revocation fails closed without advancing authority', async () => {
    const clock = new FakeClusterClock(1_772_200_000_000);
    const dbA = openMemDb();
    const dbB = openMemDb();
    const dbC = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const innerStoreB = createEphemeralClusterSecretStore();
    const storeC = createEphemeralClusterSecretStore();

    let failVaultB = false;
    const storeB = createFailingSecretStore(innerStoreB, { shouldFailSet: () => failVaultB });
    const revokedPeerAuthsB: string[] = [];
    const transportB: ClusterTransport = {
      send: () => {},
      onMessage: () => () => {},
      close: () => {},
      revokePeerAuth: (peerId) => revokedPeerAuthsB.push(peerId),
    };

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      clock,
      secretStore: storeA,
      transport: createNoopTransport(),
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      clock,
      secretStore: storeB,
      transport: transportB,
    });
    const nodeC = new ClusterGroupRuntime({
      db: dbC,
      nodeId: 'node-c',
      clock,
      secretStore: storeC,
      transport: createNoopTransport(),
    });

    try {
      const created = await nodeA.createGroup({ name: 'R19-P1-3' });
      const keysB = generateNodeKeyBundle();
      const keysC = generateNodeKeyBundle();

      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.2.0',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      if (!admitB.ok) throw new Error(admitB.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      const admitC = await nodeA.admitMember({
        candidateNodeId: 'node-c',
        candidateLabel: 'C',
        candidateVersion: '4.2.0',
        candidatePublicKeys: {
          identityPublicPem: keysC.identityPublicPem,
          agreementPublicPem: keysC.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      if (!admitC.ok) throw new Error(admitC.reason);
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);
      expect(nodeB.applySignedAuthorityDelta(admitC.bundle.authorityDelta).ok).toBe(true);

      // --- Subcase A: Routine valid rotation with failing vault MUST return { ok: false } and roll back cleanly ---
      const digestBeforeRot = authorityDigest(nodeB.getAuthorityDocument()!);
      const rawVaultBeforeRot = innerStoreB.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY);
      const rot2 = await nodeA.rotateKeys({ revokePrevious: false });
      expect(rot2.keyGeneration).toBe(2);

      failVaultB = true;
      const failedRoutine = nodeB.applySignedAuthorityDelta(rot2.authorityDelta);
      expect(failedRoutine.ok).toBe(false);
      expect(failedRoutine.reason).toMatch(/simulated secret store set failure/i);

      // No silent mutation of authority, keyring, material, or SQLite!
      expect(authorityDigest(nodeB.getAuthorityDocument()!)).toBe(digestBeforeRot);
      expect(nodeB.getStatus().keyGeneration).toBe(1);
      expect(innerStoreB.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)).toBe(rawVaultBeforeRot);
      expect(
        dbB.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM mod_cluster_authority WHERE entry_key = 'key-epoch:2'").get()?.c,
      ).toBe(0);

      // Recover vault -> retry succeeds cleanly!
      failVaultB = false;
      expect(nodeB.applySignedAuthorityDelta(rot2.authorityDelta).ok).toBe(true);
      expect(nodeB.getStatus().keyGeneration).toBe(2);

      // Let node-b acquire roles before testing mandatory revocation under vault fault
      clock.advance(15_000);
      await nodeB.waitUntilSettled();
      expect(nodeB.roles.holds('payments')).toBe(true);

      // --- Subcase B: Mandatory revocation (forget node-c -> gen=3) with failing vault -> fail closed AND return { ok: false } ---
      const digestBeforeRevoke = authorityDigest(nodeB.getAuthorityDocument()!);
      const forgotC = nodeA.forgetMember('node-c', 'compromised');
      expect(forgotC.ok).toBe(true);

      revokedPeerAuthsB.length = 0;
      failVaultB = true;
      const failedRevoke = nodeB.applySignedAuthorityDelta(forgotC.authorityDelta!);
      expect(failedRevoke.ok).toBe(false);

      // Mandatory revocation fail-closed checks:
      // 1. Peer auth revoked for node-c
      expect(revokedPeerAuthsB).toContain('node-c');
      // 2. Local keyring quarantined (all generations revoked) and ElectionNode stopped + roles released
      expect(() => nodeB.sendEnvelope('ping', { quarantined: true })).toThrow(/no active symmetric group key/i);
      expect(nodeB.getStatus().elections).toEqual([]);
      for (const role of CLUSTER_ROLE_NAMES) {
        expect(nodeB.roles.holds(role)).toBe(false);
      }
      // 3. Authority NOT silently mutated ahead of SQLite so retry still sees revocation
      expect(authorityDigest(nodeB.getAuthorityDocument()!)).toBe(digestBeforeRevoke);

      // Recover vault -> retry succeeds and restores active gen=3 + restarts ElectionNode!
      failVaultB = false;
      const recovered = nodeB.applySignedAuthorityDelta(forgotC.authorityDelta!);
      expect(recovered.ok).toBe(true);
      expect(nodeB.getStatus().keyGeneration).toBe(3);
      expect(nodeB.isMemberRevoked('node-c')).toBe(true);
      expect(nodeB.getStatus().elections.length).toBeGreaterThan(0);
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

  test('Inbound authority.signed arriving while leaveGroup() awaits activeElectionStop does NOT resurrect a zombie ElectionNode', async () => {
    const clock = new FakeClusterClock(1_772_300_000_000);
    const dbA = openMemDb();
    const dbB = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();

    const deliverToA: { fn: ((from: string, raw: string) => void) | null } = { fn: null };
    const transportA: ClusterTransport = {
      send: () => {},
      onMessage: (cb) => {
        deliverToA.fn = cb;
        return () => {
          deliverToA.fn = null;
        };
      },
      close: () => {},
    };

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      clock,
      secretStore: storeA,
      transport: transportA,
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      clock,
      secretStore: storeB,
      transport: createNoopTransport(),
    });

    const stopControl: {
      block: boolean;
      entered: (() => void) | null;
      release: (() => void) | null;
    } = { block: true, entered: null, release: null };
    let gateStarts = 0;

    const slowGate: ClusterConsumerGate = {
      id: 'r19-p1-4-slow-gate',
      surface: providerSurface('custom', 'r19-p1-4-slow'),
      start: async () => {
        gateStarts += 1;
      },
      stop: () => {
        if (!stopControl.block) return Promise.resolve();
        return new Promise<void>((resolve) => {
          stopControl.entered?.();
          stopControl.release = () => resolve();
        });
      },
    };

    try {
      nodeA.registerGate(slowGate);
      const created = await nodeA.createGroup({ name: 'R19-P1-4' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.2.0',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      if (!admitB.ok) throw new Error(admitB.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      // Let node-a elect and start slowGate
      clock.advance(15_000);
      await nodeA.waitUntilSettled();
      expect(gateStarts).toBe(1);
      expect(nodeA.roles.holds('payments')).toBe(true);

      // Prepare an inbound routine authority.signed delta from node-b
      clock.advance(50);
      const rotB = await nodeB.rotateKeys({ revokePrevious: false });

      // Start leaveGroup() -> suspends at await this.activeElectionStop while slowGate.stop() is pending!
      const enteredStop = new Promise<void>((resolve) => {
        stopControl.entered = resolve;
      });
      const leavePromise = nodeA.leaveGroup();
      await enteredStop;

      // Deliver inbound authority.signed via transport WHILE leaveGroup() is suspended!
      deliverToA.fn?.('node-b', JSON.stringify({ kind: 'authority.signed', delta: rotB.authorityDelta }));
      await flushMicrotasks();

      // MUST NOT have constructed a zombie ElectionNode while leaving!
      expect(nodeA.getStatus().elections).toEqual([]);

      // Release slowGate.stop() and complete leaveGroup()
      stopControl.release!();
      stopControl.release = null;
      await leavePromise;

      // Advance clock well past election timers to prove zero zombie ElectionNode exists
      clock.advance(30_000);
      await nodeA.waitUntilSettled();
      await flushMicrotasks();

      const statusAfterLeave = nodeA.getStatus();
      expect(statusAfterLeave.inGroup).toBe(false);
      expect(statusAfterLeave.elections).toEqual([]);
      for (const role of CLUSTER_ROLE_NAMES) {
        expect(nodeA.roles.holder(role)).toBeNull();
        expect(statusAfterLeave.roles[role].holder).toBeNull();
      }
      expect(gateStarts).toBe(1);
    } finally {
      stopControl.block = false;
      stopControl.release?.();
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('Quarantined node with revoked keyring automatically restarts ElectionNode and regains singleton roles via rotateKeys() AND via forgetMember()', async () => {
    // --- Subcase A: Recovery via rotateKeys({ revokePrevious: true }) ---
    {
      const clock = new FakeClusterClock(1_772_400_000_000);
      const db = openMemDb();
      const store = createEphemeralClusterSecretStore();
      const initial = new ClusterGroupRuntime({
        db,
        nodeId: 'node-a',
        clock,
        secretStore: store,
        transport: createNoopTransport(),
      });
      let quarantined: ClusterGroupRuntime | null = null;
      try {
        await initial.createGroup({ name: 'R19-P1-5-Rotate' });
        await initial.dispose();

        // Corrupt the persisted key-epoch:1 commitment so restorePersistedState quarantines node-a
        // (revokes all generations and does NOT start ElectionNode, while node-a remains an active member)
        const row = db
          .query<{ entry_json: string }, []>("SELECT entry_json FROM mod_cluster_authority WHERE entry_key = 'key-epoch:1'")
          .get()!;
        const entry = JSON.parse(row.entry_json) as { state: Record<string, unknown> };
        entry.state.keyCommitment = 'tampered-commitment-value';
        db.query("UPDATE mod_cluster_authority SET entry_json = ? WHERE entry_key = 'key-epoch:1'").run(
          JSON.stringify(entry),
        );

        quarantined = new ClusterGroupRuntime({
          db,
          nodeId: 'node-a',
          clock,
          secretStore: store,
          transport: createNoopTransport(),
        });
        expect(quarantined.isMemberRevoked('node-a')).toBe(false);
        expect(quarantined.getStatus().elections).toEqual([]);
        expect(() => quarantined!.sendEnvelope('ping', { quarantined: true })).toThrow(/no active symmetric group key/i);

        // Recover via rotateKeys({ revokePrevious: true })!
        const rot = await quarantined.rotateKeys({ revokePrevious: true });
        expect(rot.keyGeneration).toBe(2);
        expect(() => quarantined!.sendEnvelope('ping', { recovered: true })).not.toThrow();
        expect(quarantined.getStatus().elections.length).toBeGreaterThan(0);

        clock.advance(20_000);
        await quarantined.waitUntilSettled();
        expect(quarantined.getStatus().elections.some((e) => e.state === 'holding')).toBe(true);
        for (const role of CLUSTER_ROLE_NAMES) {
          expect(quarantined.roles.holds(role)).toBe(true);
        }
      } finally {
        await initial.dispose();
        await quarantined?.dispose();
        db.close();
      }
    }

    // --- Subcase B: Recovery via forgetMember() ---
    {
      const clock = new FakeClusterClock(1_772_450_000_000);
      const dbA = openMemDb();
      const storeA = createEphemeralClusterSecretStore();
      const initialA = new ClusterGroupRuntime({
        db: dbA,
        nodeId: 'node-a',
        clock,
        secretStore: storeA,
        transport: createNoopTransport(),
      });
      let quarantinedA: ClusterGroupRuntime | null = null;
      try {
        const created = await initialA.createGroup({ name: 'R19-P1-5-Forget' });
        const keysB = generateNodeKeyBundle();
        const admitB = await initialA.admitMember({
          candidateNodeId: 'node-b',
          candidateLabel: 'B',
          candidateVersion: '4.2.0',
          candidatePublicKeys: {
            identityPublicPem: keysB.identityPublicPem,
            agreementPublicPem: keysB.agreementPublicPem,
          },
          joinKey: created.joinKey,
        });
        if (!admitB.ok) throw new Error(admitB.reason);
        await initialA.dispose();

        // Corrupt persisted key-epoch:1 commitment -> node-a restarts quarantined (all keys revoked, elections === [])
        const row = dbA
          .query<{ entry_json: string }, []>("SELECT entry_json FROM mod_cluster_authority WHERE entry_key = 'key-epoch:1'")
          .get()!;
        const entry = JSON.parse(row.entry_json) as { state: Record<string, unknown> };
        entry.state.keyCommitment = 'tampered-commitment-value';
        dbA.query("UPDATE mod_cluster_authority SET entry_json = ? WHERE entry_key = 'key-epoch:1'").run(
          JSON.stringify(entry),
        );

        quarantinedA = new ClusterGroupRuntime({
          db: dbA,
          nodeId: 'node-a',
          clock,
          secretStore: storeA,
          transport: createNoopTransport(),
        });
        expect(quarantinedA.getStatus().elections).toEqual([]);
        expect(() => quarantinedA!.sendEnvelope('ping', { quarantined: true })).toThrow(/no active symmetric group key/i);

        // Recover via forgetMember('node-b')!
        const forgot = quarantinedA.forgetMember('node-b', 'recover-via-eviction');
        expect(forgot.ok).toBe(true);
        expect(forgot.keyGeneration).toBe(2);
        expect(() => quarantinedA!.sendEnvelope('ping', { recovered: true })).not.toThrow();
        expect(quarantinedA.getStatus().elections.length).toBeGreaterThan(0);

        clock.advance(20_000);
        await quarantinedA.waitUntilSettled();
        expect(quarantinedA.getStatus().elections.some((e) => e.state === 'holding')).toBe(true);
        for (const role of CLUSTER_ROLE_NAMES) {
          expect(quarantinedA.roles.holds(role)).toBe(true);
        }
      } finally {
        await initialA.dispose();
        await quarantinedA?.dispose();
        dbA.close();
      }
    }
  });

  test('joinFromAdmissionBundle and cluster.group.join enforce strict groupName + joinVerifier validation bound to signed group entry and survive restart cleanly', async () => {
    const clock = new FakeClusterClock(1_772_500_000_000);
    const dbA = openMemDb();
    const dbB = openMemDb();
    const dbRpc = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      clock,
      secretStore: storeA,
      transport: createNoopTransport(),
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      clock,
      secretStore: storeB,
      transport: createNoopTransport(),
    });
    const mod = createClusterModule(dbRpc, { nodeId: 'node-rpc', clock });
    let restartedB: ClusterGroupRuntime | null = null;

    try {
      const created = await nodeA.createGroup({ name: 'Cluster Alpha' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.2.0',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      if (!admitB.ok) throw new Error(admitB.reason);

      // 1. Direct joinFromAdmissionBundle rejects whitespace-only groupName
      const wsName = nodeB.joinFromAdmissionBundle({
        nodeKeys: keysB,
        bundle: { ...admitB.bundle, groupName: '   ' },
      });
      expect(wsName.ok).toBe(false);
      expect(nodeB.getStatus().inGroup).toBe(false);

      // 2. Direct joinFromAdmissionBundle rejects whitespace-only joinVerifier (even with matching fingerprint)
      const wsVerifier = '   ';
      const wsVerifierRes = nodeB.joinFromAdmissionBundle({
        nodeKeys: keysB,
        bundle: {
          ...admitB.bundle,
          joinVerifier: wsVerifier,
          joinKeyFingerprint: fingerprintJoinKey(wsVerifier),
        },
      });
      expect(wsVerifierRes.ok).toBe(false);
      expect(nodeB.getStatus().inGroup).toBe(false);

      // 3. Direct joinFromAdmissionBundle rejects spoofed bundle.groupName !== signedGroupEntry.state.name
      const spoofedName = nodeB.joinFromAdmissionBundle({
        nodeKeys: keysB,
        bundle: { ...admitB.bundle, groupName: 'Evil Spoofed Group' },
      });
      expect(spoofedName.ok).toBe(false);
      expect(nodeB.getStatus().inGroup).toBe(false);

      // 4. Direct joinFromAdmissionBundle rejects signed group entry with whitespace-only state.name
      const matA = readPersistedMaterial(storeA);
      const docBlankGroupName = issueAuthorityEntry(nodeA.getAuthorityDocument()!, {
        kind: 'group',
        id: created.groupId,
        origin: 'node-a',
        state: { name: '   ', joinKeyFingerprint: matA.joinKeyFingerprint },
      });
      const blankGroupDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-a',
        senderIdentityPrivatePem: matA.nodeKeys.identityPrivatePem,
        entries: Object.values(docBlankGroupName.entries),
        currentKeyEpoch: {
          gen: 1,
          keyBase64Url: matA.keyEpochs[0]!.keyBase64Url,
          joinVerifier: matA.joinVerifier,
        },
        activeMembers: [
          { nodeId: 'node-a', agreementPublicPem: matA.nodeKeys.agreementPublicPem },
          { nodeId: 'node-b', agreementPublicPem: keysB.agreementPublicPem },
        ],
      });
      const blankSignedNameRes = nodeB.joinFromAdmissionBundle({
        nodeKeys: keysB,
        bundle: { ...admitB.bundle, authorityDelta: blankGroupDelta },
      });
      expect(blankSignedNameRes.ok).toBe(false);
      expect(nodeB.getStatus().inGroup).toBe(false);

      // 5. RPC cluster.group.join inputSchema rejects whitespace-only groupName, joinVerifier, and joinKeyFingerprint
      const rpcs = new Map<string, RpcMethodRegistration>();
      const ctx: ModuleContext = {
        registerRpc: (def) => {
          rpcs.set(def.method, def as RpcMethodRegistration);
        },
        publishEvent: () => ({ seq: 1, ts: clock.now(), event: { type: 'settings.updated' } }) as unknown as EventEnvelope,
      };
      await mod.setup(ctx);
      const joinRpc = rpcs.get('cluster.group.join');
      expect(joinRpc).toBeDefined();

      expect(
        joinRpc!.inputSchema.safeParse({
          nodeKeys: keysB,
          bundle: { ...admitB.bundle, groupName: '   ' },
        }).success,
      ).toBe(false);
      expect(
        joinRpc!.inputSchema.safeParse({
          nodeKeys: keysB,
          bundle: { ...admitB.bundle, joinVerifier: '  \t ' },
        }).success,
      ).toBe(false);
      expect(
        joinRpc!.inputSchema.safeParse({
          nodeKeys: keysB,
          bundle: { ...admitB.bundle, joinKeyFingerprint: '   ' },
        }).success,
      ).toBe(false);

      // 6. Valid padded bundle.groupName matching signed group name succeeds, persists trimmed name, and survives restart!
      const validJoin = nodeB.joinFromAdmissionBundle({
        nodeKeys: keysB,
        bundle: { ...admitB.bundle, groupName: '  Cluster Alpha  ' },
      });
      expect(validJoin.ok).toBe(true);
      expect(nodeB.getStatus().groupName).toBe('Cluster Alpha');
      expect(readPersistedMaterial(storeB).groupName).toBe('Cluster Alpha');

      await nodeB.dispose();
      restartedB = new ClusterGroupRuntime({
        db: dbB,
        nodeId: 'node-b',
        clock,
        secretStore: storeB,
        transport: createNoopTransport(),
      });
      expect(restartedB.getStatus().inGroup).toBe(true);
      expect(restartedB.getStatus().groupName).toBe('Cluster Alpha');
    } finally {
      await mod.dispose?.();
      await nodeA.dispose();
      await nodeB.dispose();
      await restartedB?.dispose();
      dbA.close();
      dbB.close();
      dbRpc.close();
    }
  });

  test('Staged persistence rollback across renameGroup/createGroup/leaveGroup/mutators AND deferredStart throwing transport produces zero unhandled rejections', async () => {
    // --- Part A: [P2-1] Staged persistence & rollback across renameGroup, createGroup, mutateAuthority, setReplicatedConfig, leaveGroup ---
    {
      const clock = new FakeClusterClock(1_772_600_000_000);
      const db = openMemDb();
      const innerStore = createEphemeralClusterSecretStore();
      let failDelete = false;
      const store = createFailingSecretStore(innerStore, { shouldFailDelete: () => failDelete });

      const runtime = new ClusterGroupRuntime({
        db,
        nodeId: 'node-a',
        clock,
        secretStore: store,
        transport: createNoopTransport(),
      });

      try {
        // 1. createGroup SQLite failure rolls back vault and leaves inGroup === false
        installAbortTrigger(db, 'mod_cluster_authority', 'fail_create_group');
        await expect(runtime.createGroup({ name: 'Should Rollback' })).rejects.toThrow(/simulated sqlite write failure/i);
        expect(runtime.getStatus().inGroup).toBe(false);
        expect(innerStore.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)).toBeNull();
        dropTrigger(db, 'fail_create_group');

        // Succeed createGroup now
        await runtime.createGroup({ name: 'Original Name' });
        expect(runtime.getStatus().groupName).toBe('Original Name');
        const rawVaultOriginal = innerStore.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY);
        const digestOriginal = authorityDigest(runtime.getAuthorityDocument()!);

        // 2. renameGroup SQLite failure rolls back vault AND leaves in-memory groupName & authority unchanged
        installAbortTrigger(db, 'mod_cluster_authority', 'fail_rename_group');
        expect(() => runtime.renameGroup('Failed Rename')).toThrow(/simulated sqlite write failure/i);
        expect(runtime.getStatus().groupName).toBe('Original Name');
        expect(authorityDigest(runtime.getAuthorityDocument()!)).toBe(digestOriginal);
        expect(innerStore.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)).toBe(rawVaultOriginal);
        dropTrigger(db, 'fail_rename_group');

        // 3. mutateAuthority SQLite failure leaves in-memory authority unchanged
        installAbortTrigger(db, 'mod_cluster_authority', 'fail_mutate_authority');
        expect(() =>
          runtime.mutateAuthority({
            action: 'issue',
            kind: 'device-token',
            id: 'tok-1',
            state: { label: 'test' },
          }),
        ).toThrow(/simulated sqlite write failure/i);
        expect(authorityDigest(runtime.getAuthorityDocument()!)).toBe(digestOriginal);
        dropTrigger(db, 'fail_mutate_authority');

        // 4. setReplicatedConfig SQLite failure leaves in-memory configState unchanged
        installAbortTrigger(db, 'mod_cluster_config_replica', 'fail_config_write');
        expect(() => runtime.setReplicatedConfig('daemon.timezone', 'UTC')).toThrow(/simulated sqlite write failure/i);
        expect(runtime.getConfigReplica().entries['daemon.timezone']).toBeUndefined();
        dropTrigger(db, 'fail_config_write');

        // Persist a real config entry so we can verify leaveGroup wipes SQLite even if secretStore.delete throws
        runtime.setReplicatedConfig('daemon.timezone', 'America/New_York');
        expect(
          db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_cluster_config_replica').get()?.c,
        ).toBe(1);

        // 5. leaveGroup clears ALL SQLite tables + in-memory state even when secretStore.delete throws, then rethrows!
        failDelete = true;
        await expect(runtime.leaveGroup()).rejects.toThrow(/simulated secret store delete failure/i);
        expect(runtime.getStatus().inGroup).toBe(false);
        expect(
          db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_cluster_authority').get()?.c,
        ).toBe(0);
        expect(
          db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_cluster_config_replica').get()?.c,
        ).toBe(0);
        const remainingMetaKeys = db
          .query<{ key: string }, []>('SELECT key FROM mod_cluster_meta ORDER BY key')
          .all()
          .map((r) => r.key);
        // All group-scoped metadata keys are cleared; only the monotonic anti-replay sequence floor persists
        expect(remainingMetaKeys).toEqual(['envelope_seq_floor']);
      } finally {
        failDelete = false;
        dropTrigger(db, 'fail_create_group');
        dropTrigger(db, 'fail_rename_group');
        dropTrigger(db, 'fail_mutate_authority');
        dropTrigger(db, 'fail_config_write');
        await runtime.dispose();
        db.close();
      }
    }

    // --- Part B: [P2-3] Throwing transport during deferredStart inside initElection() produces ZERO unhandled rejections ---
    {
      const clock = new FakeClusterClock(1_772_700_000_000);
      const dbHost = openMemDb();
      const dbJoiner = openMemDb();
      const storeHost = createEphemeralClusterSecretStore();
      const storeJoiner = createEphemeralClusterSecretStore();

      let throwOnSend = false;
      const flakyTransport: ClusterTransport = {
        send: () => {
          if (throwOnSend) {
            throw new Error('Simulated transport send failure during deferred election start');
          }
        },
        onMessage: () => () => {},
        close: () => {},
      };

      const host = new ClusterGroupRuntime({
        db: dbHost,
        nodeId: 'node-host',
        clock,
        secretStore: storeHost,
        transport: createNoopTransport(),
      });
      const joiner = new ClusterGroupRuntime({
        db: dbJoiner,
        nodeId: 'node-joiner',
        clock,
        secretStore: storeJoiner,
        transport: flakyTransport,
      });

      const stopControl: {
        block: boolean;
        entered: (() => void) | null;
        release: (() => void) | null;
      } = { block: true, entered: null, release: null };

      const slowGate: ClusterConsumerGate = {
        id: 'r19-p2-3-slow-gate',
        surface: providerSurface('custom', 'r19-p2-3-slow'),
        start: async () => {},
        stop: () => {
          if (!stopControl.block) return Promise.resolve();
          return new Promise<void>((resolve) => {
            stopControl.entered?.();
            stopControl.release = () => resolve();
          });
        },
      };

      const unhandledRejections: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandledRejections.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);

      try {
        joiner.registerGate(slowGate);
        await joiner.createGroup({ name: 'Group Before Join' });
        clock.advance(15_000);
        await joiner.waitUntilSettled();

        const hostGroup = await host.createGroup({ name: 'Host Group' });
        const keysJoiner = generateNodeKeyBundle();
        const admit = await host.admitMember({
          candidateNodeId: 'node-joiner',
          candidateLabel: 'Joiner',
          candidateVersion: '4.2.0',
          candidatePublicKeys: {
            identityPublicPem: keysJoiner.identityPublicPem,
            agreementPublicPem: keysJoiner.agreementPublicPem,
          },
          joinKey: hostGroup.joinKey,
        });
        if (!admit.ok) throw new Error(admit.reason);

        // joinFromAdmissionBundle starts stopping old election (activeElectionStop !== null)
        // and schedules deferredStart in initElection()!
        const enteredStop = new Promise<void>((resolve) => {
          stopControl.entered = resolve;
        });
        const joinRes = joiner.joinFromAdmissionBundle({ nodeKeys: keysJoiner, bundle: admit.bundle });
        expect(joinRes.ok).toBe(true);
        await enteredStop;

        // Arm transport to throw when deferredStart calls node.start() -> broadcastEnvelope('election', ...)
        throwOnSend = true;
        stopControl.release!();
        stopControl.release = null;

        await joiner.waitUntilSettled();
        await flushMicrotasks();
        await new Promise<void>((r) => setImmediate(r));

        expect(unhandledRejections).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
        throwOnSend = false;
        stopControl.block = false;
        stopControl.release?.();
        await host.dispose();
        await joiner.dispose();
        dbHost.close();
        dbJoiner.close();
      }
    }
  });
});
