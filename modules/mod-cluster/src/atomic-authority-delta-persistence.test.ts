import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import {
  authorityDigest,
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  CLUSTER_ROLE_NAMES,
  ClusterGroupRuntime,
  ClusterKeyring,
  createEphemeralClusterSecretStore,
  FakeClusterClock,
  generateNodeKeyBundle,
  generateSymmetricGroupKey,
  isEffectivelyRevoked,
  issueAuthorityEntry,
  keyCommitment,
  type AuthorityEntry,
  type ClusterEnvelope,
  type ClusterSecretStore,
  type ClusterTransport,
  type SignedAuthorityDelta,
} from './index.ts';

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

function readAuthorityRows(db: Database): Array<{ readonly entry_key: string; readonly entry_json: string }> {
  return db
    .query<{ entry_key: string; entry_json: string }, []>(
      'SELECT entry_key, entry_json FROM mod_cluster_authority ORDER BY entry_key ASC',
    )
    .all();
}

function digestAgreementPem(pem: string): string {
  return createHash('sha256').update(pem, 'utf8').digest('base64url');
}

function createCountingFailingSecretStore(
  inner: ClusterSecretStore,
  opts: {
    readonly shouldFailSet?: () => boolean;
    readonly shouldFailDelete?: () => boolean;
  } = {},
): {
  readonly store: ClusterSecretStore;
  readonly getSetCalls: () => number;
  readonly resetCounts: () => void;
} {
  let setCalls = 0;
  const store: ClusterSecretStore = {
    get: (key) => inner.get(key),
    set: (key, value, scope) => {
      setCalls += 1;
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
  return {
    store,
    getSetCalls: () => setCalls,
    resetCounts: () => {
      setCalls = 0;
    },
  };
}

function createCaptureTransport(): {
  readonly transport: ClusterTransport;
  readonly sentDeltas: SignedAuthorityDelta[];
  readonly revokedPeers: string[];
  readonly deliver: (fromPeerId: string, raw: string) => void;
  readonly clearCaptured: () => void;
} {
  const sentDeltas: SignedAuthorityDelta[] = [];
  const revokedPeers: string[] = [];
  let listener: ((fromPeerId: string, raw: string) => void) | null = null;
  const transport: ClusterTransport = {
    send: (_to, raw) => {
      try {
        const parsed = JSON.parse(raw) as { kind?: unknown; delta?: unknown };
        if (parsed.kind === 'authority.signed' && parsed.delta && typeof parsed.delta === 'object') {
          sentDeltas.push(parsed.delta as SignedAuthorityDelta);
        }
      } catch {
        // ignore non-JSON frames
      }
    },
    onMessage: (cb) => {
      listener = cb;
      return () => {
        listener = null;
      };
    },
    close: () => {},
    revokePeerAuth: (peerId) => {
      revokedPeers.push(peerId);
    },
  };
  return {
    transport,
    sentDeltas,
    revokedPeers,
    deliver: (fromPeerId, raw) => {
      listener?.(fromPeerId, raw);
    },
    clearCaptured: () => {
      sentDeltas.length = 0;
      revokedPeers.length = 0;
    },
  };
}

function installAuthorityWriteCounter(db: Database): {
  readonly getWriteCount: () => number;
  readonly reset: () => void;
} {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _test_authority_writes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      marker INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS _test_authority_tx_guard (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      seen_in_tx INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO _test_authority_tx_guard (id, seen_in_tx) VALUES (1, 0);
  `);
  // writeAuthorityEntriesInTx always runs `DELETE FROM mod_cluster_authority` once per transaction.
  // Because SQLite fires FOR EACH ROW triggers, count the first row deleted per rewrite using a
  // BEFORE DELETE statement-like latch reset on INSERT.
  db.exec(`
    CREATE TRIGGER _count_authority_rewrite_del
    BEFORE DELETE ON mod_cluster_authority
    WHEN (SELECT seen_in_tx FROM _test_authority_tx_guard WHERE id = 1) = 0
    BEGIN
      UPDATE _test_authority_tx_guard SET seen_in_tx = 1 WHERE id = 1;
      INSERT INTO _test_authority_writes (marker) VALUES (1);
    END;
    CREATE TRIGGER _count_authority_rewrite_ins
    AFTER INSERT ON mod_cluster_authority
    BEGIN
      UPDATE _test_authority_tx_guard SET seen_in_tx = 0 WHERE id = 1;
    END;
  `);
  return {
    getWriteCount: () =>
      db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM _test_authority_writes').get()?.c ?? 0,
    reset: () => {
      db.exec('DELETE FROM _test_authority_writes; UPDATE _test_authority_tx_guard SET seen_in_tx = 0 WHERE id = 1;');
    },
  };
}

describe('single atomic persistence in applySignedAuthorityDelta', () => {
  test('concurrent same-slot keypair conflict under vault failure leaves SQLite unadvanced in BOTH directions and rotates cleanly to gen 2 after restart & retry', async () => {
    const clock = new FakeClusterClock(1_773_000_000_000);
    const dbAlice = openMemDb();
    const dbCharlie = openMemDb();
    const dbBob1 = openMemDb();
    const dbBob2 = openMemDb();

    const innerAlice = createEphemeralClusterSecretStore();
    const innerCharlie = createEphemeralClusterSecretStore();
    const storeBob1 = createEphemeralClusterSecretStore();
    const storeBob2 = createEphemeralClusterSecretStore();

    let failVaultAlice = false;
    let failVaultCharlie = false;
    const vaultAlice = createCountingFailingSecretStore(innerAlice, { shouldFailSet: () => failVaultAlice });
    const vaultCharlie = createCountingFailingSecretStore(innerCharlie, { shouldFailSet: () => failVaultCharlie });

    const txAlice = createCaptureTransport();
    const txCharlie = createCaptureTransport();
    const txBob1 = createCaptureTransport();
    const txBob2 = createCaptureTransport();

    const alice = new ClusterGroupRuntime({
      db: dbAlice,
      nodeId: 'alice',
      clock,
      secretStore: vaultAlice.store,
      transport: txAlice.transport,
    });
    const charlie = new ClusterGroupRuntime({
      db: dbCharlie,
      nodeId: 'charlie',
      label: 'Charlie',
      clock,
      secretStore: vaultCharlie.store,
      transport: txCharlie.transport,
    });
    const bob1 = new ClusterGroupRuntime({
      db: dbBob1,
      nodeId: 'bob',
      label: 'Bob-K1',
      clock,
      secretStore: storeBob1,
      transport: txBob1.transport,
    });
    const bob2 = new ClusterGroupRuntime({
      db: dbBob2,
      nodeId: 'bob',
      label: 'Bob-K2',
      clock,
      secretStore: storeBob2,
      transport: txBob2.transport,
    });

    let aliceRestarted: ClusterGroupRuntime | null = null;
    let charlieRestarted: ClusterGroupRuntime | null = null;

    try {
      const created = await alice.createGroup({ name: 'R20-P1-Conflict' });
      const keysCharlie = generateNodeKeyBundle();
      const admitCharlie = await alice.admitMember({
        candidateNodeId: 'charlie',
        candidateLabel: 'Charlie',
        candidateVersion: GOODVIBES_VERSION,
        candidatePublicKeys: {
          identityPublicPem: keysCharlie.identityPublicPem,
          agreementPublicPem: keysCharlie.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitCharlie.ok).toBe(true);
      if (!admitCharlie.ok) throw new Error(admitCharlie.reason);
      expect(charlie.joinFromAdmissionBundle({ nodeKeys: keysCharlie, bundle: admitCharlie.bundle }).ok).toBe(true);

      // Acquire singleton roles on both alice and charlie so we can assert fail-closed ElectionNode stop
      clock.advance(15_000);
      await alice.waitUntilSettled();
      await charlie.waitUntilSettled();
      for (const role of CLUSTER_ROLE_NAMES) {
        expect(alice.roles.holds(role)).toBe(true);
        expect(charlie.roles.holds(role)).toBe(true);
      }

      // Concurrent same-slot admissions of "bob" with DIFFERENT keypairs (bobK1 on alice, bobK2 on charlie).
      // Neither peer rotates yet because bob is a brand-new member on both sides (both stay at gen 1 with K1!).
      const bobK1 = generateNodeKeyBundle();
      const bobK2 = generateNodeKeyBundle();
      clock.advance(100);
      const admitBob1 = await alice.admitMember({
        candidateNodeId: 'bob',
        candidateLabel: 'Bob-K1',
        candidateVersion: GOODVIBES_VERSION,
        candidatePublicKeys: {
          identityPublicPem: bobK1.identityPublicPem,
          agreementPublicPem: bobK1.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      const admitBob2 = await charlie.admitMember({
        candidateNodeId: 'bob',
        candidateLabel: 'Bob-K2',
        candidateVersion: GOODVIBES_VERSION,
        candidatePublicKeys: {
          identityPublicPem: bobK2.identityPublicPem,
          agreementPublicPem: bobK2.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitBob1.ok).toBe(true);
      expect(admitBob2.ok).toBe(true);
      if (!admitBob1.ok || !admitBob2.ok) throw new Error('Admission failed');

      expect(bob1.joinFromAdmissionBundle({ nodeKeys: bobK1, bundle: admitBob1.bundle }).ok).toBe(true);
      expect(bob2.joinFromAdmissionBundle({ nodeKeys: bobK2, bundle: admitBob2.bundle }).ok).toBe(true);
      expect(alice.getStatus().keyGeneration).toBe(1);
      expect(charlie.getStatus().keyGeneration).toBe(1);

      const aliceDelta = admitBob1.bundle.authorityDelta;
      const charlieDelta = admitBob2.bundle.authorityDelta;
      const gen1Epoch = readPersistedMaterial(innerAlice).keyEpochs.find((e) => e.gen === 1)!;

      // =========================================================================
      // Direction A: alice (CRDT loser for member:bob) receives charlieDelta while vault throws
      // =========================================================================
      const aliceDigestBefore = authorityDigest(alice.getAuthorityDocument()!);
      const aliceSqlRowsBefore = readAuthorityRows(dbAlice);
      const aliceVaultBefore = innerAlice.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY);
      txAlice.clearCaptured();

      failVaultAlice = true;
      const aliceFailRes = alice.applySignedAuthorityDelta(charlieDelta);
      expect(aliceFailRes.ok).toBe(false);
      expect(aliceFailRes.reason).toMatch(/Simulated secret store set failure/i);

      // SQLite mod_cluster_authority MUST NOT have advanced (previousActivePeerKeys preserved on disk!)
      expect(readAuthorityRows(dbAlice)).toEqual(aliceSqlRowsBefore);
      expect(authorityDigest(alice.getAuthorityDocument()!)).toBe(aliceDigestBefore);
      expect(alice.listMembers().find((m) => m.nodeId === 'bob')?.identityPublicPem).toBe(bobK1.identityPublicPem);
      expect(innerAlice.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)).toBe(aliceVaultBefore);

      // Fail-closed quarantine MUST have revoked peer auth, revoked keyring, and stopped ElectionNode
      expect(txAlice.revokedPeers).toContain('bob');
      expect(txAlice.sentDeltas.length).toBe(0);
      expect(() => alice.sendEnvelope('ping', { quarantined: true })).toThrow(/no active symmetric group key/i);
      expect(alice.getStatus().elections).toEqual([]);
      for (const role of CLUSTER_ROLE_NAMES) {
        expect(alice.roles.holds(role)).toBe(false);
      }

      // Recover vault & RESTART alice against the same SQLite + vault
      failVaultAlice = false;
      await alice.dispose();

      const txAliceRestarted = createCaptureTransport();
      aliceRestarted = new ClusterGroupRuntime({
        db: dbAlice,
        nodeId: 'alice',
        clock,
        secretStore: vaultAlice.store,
        transport: txAliceRestarted.transport,
      });

      // Restarted alice MUST still hold pre-merge bobK1 (proving SQLite did not resurrect exposed gen 1 with bobK2)
      expect(aliceRestarted.listMembers().find((m) => m.nodeId === 'bob')?.identityPublicPem).toBe(bobK1.identityPublicPem);
      expect(aliceRestarted.getStatus().keyGeneration).toBe(1);

      // Retry charlieDelta -> MUST detect bobK1 -> bobK2 conflict and rotate atomically to gen 2!
      const aliceRetryRes = aliceRestarted.applySignedAuthorityDelta(charlieDelta);
      expect(aliceRetryRes.ok).toBe(true);
      expect(aliceRestarted.getStatus().keyGeneration).toBe(2);
      expect(aliceRestarted.isAuthorityRevoked('key-epoch', '1')).toBe(true);
      expect(aliceRestarted.isAuthorityRevoked('key-epoch', '2')).toBe(false);
      expect(aliceRestarted.listMembers().find((m) => m.nodeId === 'bob')?.identityPublicPem).toBe(bobK2.identityPublicPem);
      expect(txAliceRestarted.sentDeltas.length).toBe(1);

      // Verify bobK1 (superseded keypair holding K1) is permanently locked out!
      const aliceReceived: ClusterEnvelope[] = [];
      aliceRestarted.onEnvelope((env) => aliceReceived.push(env));
      const bob1Ring = new ClusterKeyring([gen1Epoch]);
      txAliceRestarted.deliver(
        'bob',
        JSON.stringify(
          bob1Ring.seal({
            groupId: created.groupId,
            senderId: 'bob',
            kind: 'ping',
            payload: { fromSuperseded: true },
            nowMs: clock.now(),
          }),
        ),
      );
      expect(aliceReceived.length).toBe(0);

      // bobK1 cannot decrypt gen 2 from forcedRotationDelta; bobK2 CAN!
      const aliceGen2Delta = txAliceRestarted.sentDeltas[0]!;
      expect(bob1.applySignedAuthorityDelta(aliceGen2Delta).ok).toBe(true);
      expect(bob1.isMemberRevoked('bob')).toBe(true);
      expect(() => bob1.sendEnvelope('ping', { lockedOut: true })).toThrow(/no active symmetric group key/i);

      expect(bob2.applySignedAuthorityDelta(aliceGen2Delta).ok).toBe(true);
      expect(bob2.getStatus().keyGeneration).toBe(2);
      expect(bob2.isAuthorityRevoked('key-epoch', '1')).toBe(true);

      // =========================================================================
      // Direction B: charlie (CRDT winner for member:bob) receives aliceDelta while vault throws
      // =========================================================================
      const charlieDigestBefore = authorityDigest(charlie.getAuthorityDocument()!);
      const charlieSqlRowsBefore = readAuthorityRows(dbCharlie);
      const charlieVaultBefore = innerCharlie.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY);
      txCharlie.clearCaptured();

      failVaultCharlie = true;
      const charlieFailRes = charlie.applySignedAuthorityDelta(aliceDelta);
      expect(charlieFailRes.ok).toBe(false);
      expect(charlieFailRes.reason).toMatch(/Simulated secret store set failure/i);

      // SQLite mod_cluster_authority MUST NOT have advanced
      expect(readAuthorityRows(dbCharlie)).toEqual(charlieSqlRowsBefore);
      expect(authorityDigest(charlie.getAuthorityDocument()!)).toBe(charlieDigestBefore);
      expect(innerCharlie.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)).toBe(charlieVaultBefore);
      expect(txCharlie.sentDeltas.length).toBe(0);

      // Fail-closed quarantine MUST have revoked keyring and stopped ElectionNode
      expect(() => charlie.sendEnvelope('ping', { quarantined: true })).toThrow(/no active symmetric group key/i);
      expect(charlie.getStatus().elections).toEqual([]);
      for (const role of CLUSTER_ROLE_NAMES) {
        expect(charlie.roles.holds(role)).toBe(false);
      }

      // Recover vault & RESTART charlie against the same SQLite + vault
      failVaultCharlie = false;
      await charlie.dispose();

      const txCharlieRestarted = createCaptureTransport();
      charlieRestarted = new ClusterGroupRuntime({
        db: dbCharlie,
        nodeId: 'charlie',
        clock,
        secretStore: vaultCharlie.store,
        transport: txCharlieRestarted.transport,
      });

      expect(charlieRestarted.getStatus().keyGeneration).toBe(1);
      expect(charlieRestarted.isAuthorityRevoked('key-epoch', '1')).toBe(false);

      // Retry aliceDelta -> MUST detect conflictingIncomingPeerIds ('bob') and rotate atomically to gen 2!
      const charlieRetryRes = charlieRestarted.applySignedAuthorityDelta(aliceDelta);
      expect(charlieRetryRes.ok).toBe(true);
      expect(charlieRestarted.getStatus().keyGeneration).toBe(2);
      expect(charlieRestarted.isAuthorityRevoked('key-epoch', '1')).toBe(true);
      expect(charlieRestarted.isAuthorityRevoked('key-epoch', '2')).toBe(false);
      expect(txCharlieRestarted.sentDeltas.length).toBe(1);

      // Superseded bobK1 frame on K1 is rejected by charlieRestarted
      const charlieReceived: ClusterEnvelope[] = [];
      charlieRestarted.onEnvelope((env) => charlieReceived.push(env));
      txCharlieRestarted.deliver(
        'bob',
        JSON.stringify(
          bob1Ring.seal({
            groupId: created.groupId,
            senderId: 'bob',
            kind: 'ping',
            payload: { fromSuperseded: true },
            nowMs: clock.now(),
          }),
        ),
      );
      expect(charlieReceived.length).toBe(0);
    } finally {
      await alice.dispose();
      await charlie.dispose();
      await bob1.dispose();
      await bob2.dispose();
      if (aliceRestarted) await aliceRestarted.dispose();
      if (charlieRestarted) await charlieRestarted.dispose();
      dbAlice.close();
      dbCharlie.close();
      dbBob1.close();
      dbBob2.close();
    }
  });

  test('generation exhaustion in stageSymmetricKeyRotation fails closed without advancing SQLite authority, revokes keyring, and stops ElectionNode', async () => {
    const clock = new FakeClusterClock(1_773_100_000_000);
    const dbAlice = openMemDb();
    const dbCharlie = openMemDb();
    const storeAlice = createEphemeralClusterSecretStore();
    const storeCharlie = createEphemeralClusterSecretStore();

    const aliceInit = new ClusterGroupRuntime({
      db: dbAlice,
      nodeId: 'alice',
      clock,
      secretStore: storeAlice,
    });
    const charlieInit = new ClusterGroupRuntime({
      db: dbCharlie,
      nodeId: 'charlie',
      clock,
      secretStore: storeCharlie,
    });

    let aliceMax: ClusterGroupRuntime | null = null;
    let charlieMax: ClusterGroupRuntime | null = null;

    try {
      const created = await aliceInit.createGroup({ name: 'R20-Gen-Exhaust' });
      const keysCharlie = generateNodeKeyBundle();
      const admitCharlie = await aliceInit.admitMember({
        candidateNodeId: 'charlie',
        candidateLabel: 'Charlie',
        candidateVersion: GOODVIBES_VERSION,
        candidatePublicKeys: {
          identityPublicPem: keysCharlie.identityPublicPem,
          agreementPublicPem: keysCharlie.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitCharlie.ok).toBe(true);
      if (!admitCharlie.ok) throw new Error(admitCharlie.reason);
      expect(charlieInit.joinFromAdmissionBundle({ nodeKeys: keysCharlie, bundle: admitCharlie.bundle }).ok).toBe(true);

      // Re-seed both nodes at gen = Number.MAX_SAFE_INTEGER with valid matching key-epoch authority entry
      const maxGen = Number.MAX_SAFE_INTEGER;
      const maxKey = generateSymmetricGroupKey();
      const now = clock.now();
      const matAlice = readPersistedMaterial(storeAlice);
      const matCharlie = readPersistedMaterial(storeCharlie);

      const baseDoc = aliceInit.getAuthorityDocument()!;
      const docAtMax = issueAuthorityEntry(
        {
          groupId: baseDoc.groupId,
          entries: Object.fromEntries(
            Object.entries(baseDoc.entries).filter(([k]) => !k.startsWith('key-epoch:')),
          ),
        },
        {
          kind: 'key-epoch',
          id: String(maxGen),
          origin: 'alice',
          state: {
            gen: maxGen,
            createdAt: now,
            keyCommitment: keyCommitment(created.groupId, maxGen, maxKey),
            recipientNodeIds: ['alice', 'charlie'],
            recipientAgreementKeyDigests: {
              alice: digestAgreementPem(matAlice.nodeKeys.agreementPublicPem),
              charlie: digestAgreementPem(matCharlie.nodeKeys.agreementPublicPem),
            },
            knownRevokedMemberIds: [],
          },
        },
      );

      await aliceInit.dispose();
      await charlieInit.dispose();

      const writeMaxState = (db: Database, store: ClusterSecretStore, mat: PersistedMaterialShape): void => {
        const updatedMat: PersistedMaterialShape = {
          ...mat,
          keyEpochs: [{ gen: maxGen, keyBase64Url: maxKey, createdAt: now }],
        };
        store.set(CLUSTER_GROUP_MATERIAL_SECRET_KEY, JSON.stringify(updatedMat), 'daemon-needed');
        db.exec('DELETE FROM mod_cluster_authority');
        const ins = db.query('INSERT INTO mod_cluster_authority (entry_key, entry_json) VALUES (?, ?)');
        for (const [k, v] of Object.entries(docAtMax.entries)) {
          ins.run(k, JSON.stringify(v));
        }
      };

      writeMaxState(dbAlice, storeAlice, matAlice);
      writeMaxState(dbCharlie, storeCharlie, matCharlie);

      const txAliceMax = createCaptureTransport();
      const txCharlieMax = createCaptureTransport();
      aliceMax = new ClusterGroupRuntime({
        db: dbAlice,
        nodeId: 'alice',
        clock,
        secretStore: storeAlice,
        transport: txAliceMax.transport,
      });
      charlieMax = new ClusterGroupRuntime({
        db: dbCharlie,
        nodeId: 'charlie',
        clock,
        secretStore: storeCharlie,
        transport: txCharlieMax.transport,
      });

      expect(aliceMax.getStatus().keyGeneration).toBe(maxGen);
      expect(charlieMax.getStatus().keyGeneration).toBe(maxGen);

      // Acquire singleton roles on aliceMax before triggering exhaustion
      await aliceMax.waitUntilSettled();
      clock.advance(15_000);
      await aliceMax.waitUntilSettled();
      for (const role of CLUSTER_ROLE_NAMES) {
        expect(aliceMax.roles.holds(role)).toBe(true);
      }

      // Concurrent same-slot admission of bob with bobK1 vs bobK2 at gen = MAX_SAFE_INTEGER
      const bobK1 = generateNodeKeyBundle();
      const bobK2 = generateNodeKeyBundle();
      clock.advance(100);
      const admitBob1 = await aliceMax.admitMember({
        candidateNodeId: 'bob',
        candidateLabel: 'Bob-K1',
        candidateVersion: GOODVIBES_VERSION,
        candidatePublicKeys: {
          identityPublicPem: bobK1.identityPublicPem,
          agreementPublicPem: bobK1.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      const admitBob2 = await charlieMax.admitMember({
        candidateNodeId: 'bob',
        candidateLabel: 'Bob-K2',
        candidateVersion: GOODVIBES_VERSION,
        candidatePublicKeys: {
          identityPublicPem: bobK2.identityPublicPem,
          agreementPublicPem: bobK2.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitBob1.ok).toBe(true);
      expect(admitBob2.ok).toBe(true);
      if (!admitBob1.ok || !admitBob2.ok) throw new Error('Admission failed');

      const sqlBefore = readAuthorityRows(dbAlice);
      const digestBefore = authorityDigest(aliceMax.getAuthorityDocument()!);
      txAliceMax.clearCaptured();

      // Applying charlieMax's conflicting delta MUST trigger stageSymmetricKeyRotation -> throw exhaustion!
      const exhaustRes = aliceMax.applySignedAuthorityDelta(admitBob2.bundle.authorityDelta);
      expect(exhaustRes.ok).toBe(false);
      expect(exhaustRes.reason).toMatch(/Exhausted safe key-epoch generation space/i);

      // SQLite authority AND in-memory authority MUST NOT advance!
      expect(readAuthorityRows(dbAlice)).toEqual(sqlBefore);
      expect(authorityDigest(aliceMax.getAuthorityDocument()!)).toBe(digestBefore);
      expect(aliceMax.listMembers().find((m) => m.nodeId === 'bob')?.identityPublicPem).toBe(bobK1.identityPublicPem);
      expect(txAliceMax.sentDeltas.length).toBe(0);

      // Fail-closed quarantine MUST revoke peer auth, revoke all keyring generations, and stop ElectionNode!
      expect(txAliceMax.revokedPeers).toContain('bob');
      expect(() => aliceMax!.sendEnvelope('ping', { exhausted: true })).toThrow(/no active symmetric group key/i);
      expect(aliceMax.getStatus().elections).toEqual([]);
      for (const role of CLUSTER_ROLE_NAMES) {
        expect(aliceMax.roles.holds(role)).toBe(false);
      }

      // Persisted vault material also reflects revoked keyring fail-closed
      const persistedAfter = readPersistedMaterial(storeAlice);
      expect(persistedAfter.keyEpochs.every((e) => e.revoked === true)).toBe(true);
    } finally {
      await aliceInit.dispose();
      await charlieInit.dispose();
      if (aliceMax) await aliceMax.dispose();
      if (charlieMax) await charlieMax.dispose();
      dbAlice.close();
      dbCharlie.close();
    }
  });

  test('mandatory post-conflict AND post-revocation rotations execute in ONE atomic persistStagedState call and converge with zero ping-pong', async () => {
    const clock = new FakeClusterClock(1_773_200_000_000);

    // --- Subcase A: Post-conflict rotation (single vault write + single SQLite authority write) ---
    {
      const dbAlice = openMemDb();
      const dbCharlie = openMemDb();
      const dbBob2 = openMemDb();
      const innerAlice = createEphemeralClusterSecretStore();
      const vaultAlice = createCountingFailingSecretStore(innerAlice);
      const storeCharlie = createEphemeralClusterSecretStore();
      const storeBob2 = createEphemeralClusterSecretStore();

      const txAlice = createCaptureTransport();
      const txCharlie = createCaptureTransport();
      const txBob2 = createCaptureTransport();

      const alice = new ClusterGroupRuntime({
        db: dbAlice,
        nodeId: 'alice',
        clock,
        secretStore: vaultAlice.store,
        transport: txAlice.transport,
      });
      const charlie = new ClusterGroupRuntime({
        db: dbCharlie,
        nodeId: 'charlie',
        label: 'Charlie',
        clock,
        secretStore: storeCharlie,
        transport: txCharlie.transport,
      });
      const bob2 = new ClusterGroupRuntime({
        db: dbBob2,
        nodeId: 'bob',
        label: 'Bob-K2',
        clock,
        secretStore: storeBob2,
        transport: txBob2.transport,
      });

      try {
        const created = await alice.createGroup({ name: 'R20-SingleTx-Conflict' });
        const keysCharlie = generateNodeKeyBundle();
        const admitCharlie = await alice.admitMember({
          candidateNodeId: 'charlie',
          candidateLabel: 'Charlie',
          candidateVersion: GOODVIBES_VERSION,
          candidatePublicKeys: {
            identityPublicPem: keysCharlie.identityPublicPem,
            agreementPublicPem: keysCharlie.agreementPublicPem,
          },
          joinKey: created.joinKey,
        });
        expect(admitCharlie.ok).toBe(true);
        if (!admitCharlie.ok) throw new Error(admitCharlie.reason);
        expect(charlie.joinFromAdmissionBundle({ nodeKeys: keysCharlie, bundle: admitCharlie.bundle }).ok).toBe(true);

        const bobK1 = generateNodeKeyBundle();
        const bobK2 = generateNodeKeyBundle();
        clock.advance(100);
        const admitBob1 = await alice.admitMember({
          candidateNodeId: 'bob',
          candidateLabel: 'Bob-K1',
          candidateVersion: GOODVIBES_VERSION,
          candidatePublicKeys: {
            identityPublicPem: bobK1.identityPublicPem,
            agreementPublicPem: bobK1.agreementPublicPem,
          },
          joinKey: created.joinKey,
        });
        const admitBob2 = await charlie.admitMember({
          candidateNodeId: 'bob',
          candidateLabel: 'Bob-K2',
          candidateVersion: GOODVIBES_VERSION,
          candidatePublicKeys: {
            identityPublicPem: bobK2.identityPublicPem,
            agreementPublicPem: bobK2.agreementPublicPem,
          },
          joinKey: created.joinKey,
        });
        expect(admitBob1.ok && admitBob2.ok).toBe(true);
        if (!admitBob1.ok || !admitBob2.ok) throw new Error('Admission failed');
        expect(bob2.joinFromAdmissionBundle({ nodeKeys: bobK2, bundle: admitBob2.bundle }).ok).toBe(true);

        const authWriteCounter = installAuthorityWriteCounter(dbAlice);
        vaultAlice.resetCounts();
        authWriteCounter.reset();
        txAlice.clearCaptured();
        txCharlie.clearCaptured();
        txBob2.clearCaptured();

        // Applying charlie's conflicting delta MUST perform EXACTLY ONE vault set + ONE SQLite authority write!
        const res = alice.applySignedAuthorityDelta(admitBob2.bundle.authorityDelta);
        expect(res.ok).toBe(true);
        expect(vaultAlice.getSetCalls()).toBe(1);
        expect(authWriteCounter.getWriteCount()).toBe(1);

        // Both vault and SQLite reflect gen 2 + tombstoned key-epoch:1 + bobK2 atomically
        expect(alice.getStatus().keyGeneration).toBe(2);
        expect(alice.isAuthorityRevoked('key-epoch', '1')).toBe(true);
        expect(readPersistedMaterial(innerAlice).keyEpochs.find((e) => e.gen === 1)?.revoked).toBe(true);
        expect(readPersistedMaterial(innerAlice).keyEpochs.find((e) => e.gen === 2)?.revoked).toBeUndefined();
        const sqlEpoch1 = dbAlice
          .query<{ entry_json: string }, []>(
            "SELECT entry_json FROM mod_cluster_authority WHERE entry_key = 'key-epoch:1'",
          )
          .get();
        expect((JSON.parse(sqlEpoch1!.entry_json) as AuthorityEntry).revoked).toBeDefined();
        expect(
          dbAlice
            .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM mod_cluster_authority WHERE entry_key = 'key-epoch:2'")
            .get()?.c,
        ).toBe(1);

        // Exactly ONE forcedRotationDelta broadcast; charlie & bob2 converge to gen 2 with ZERO ping-pong!
        expect(txAlice.sentDeltas.length).toBe(1);
        const forcedDelta = txAlice.sentDeltas[0]!;

        expect(charlie.applySignedAuthorityDelta(forcedDelta).ok).toBe(true);
        expect(bob2.applySignedAuthorityDelta(forcedDelta).ok).toBe(true);
        expect(charlie.getStatus().keyGeneration).toBe(2);
        expect(bob2.getStatus().keyGeneration).toBe(2);
        expect(charlie.isAuthorityRevoked('key-epoch', '1')).toBe(true);
        expect(bob2.isAuthorityRevoked('key-epoch', '1')).toBe(true);
        expect(authorityDigest(alice.getAuthorityDocument()!)).toBe(authorityDigest(charlie.getAuthorityDocument()!));
        expect(authorityDigest(alice.getAuthorityDocument()!)).toBe(authorityDigest(bob2.getAuthorityDocument()!));
        // Zero ping-pong: neither charlie nor bob2 triggered a follow-up forced rotation!
        expect(txCharlie.sentDeltas.length).toBe(0);
        expect(txBob2.sentDeltas.length).toBe(0);
      } finally {
        await alice.dispose();
        await charlie.dispose();
        await bob2.dispose();
        dbAlice.close();
        dbCharlie.close();
        dbBob2.close();
      }
    }

    // --- Subcase B: Concurrent post-revocation winning-epoch exposure (single vault write + single SQLite write) ---
    {
      const dbZAlice = openMemDb();
      const dbCarol = openMemDb();
      const dbBob = openMemDb();
      const innerZAlice = createEphemeralClusterSecretStore();
      const vaultZAlice = createCountingFailingSecretStore(innerZAlice);
      const storeCarol = createEphemeralClusterSecretStore();
      const storeBob = createEphemeralClusterSecretStore();

      const txZAlice = createCaptureTransport();
      const txCarol = createCaptureTransport();

      const zAlice = new ClusterGroupRuntime({
        db: dbZAlice,
        nodeId: 'z-alice',
        clock,
        secretStore: vaultZAlice.store,
        transport: txZAlice.transport,
      });
      const carol = new ClusterGroupRuntime({
        db: dbCarol,
        nodeId: 'carol',
        clock,
        secretStore: storeCarol,
        transport: txCarol.transport,
      });
      const bob = new ClusterGroupRuntime({
        db: dbBob,
        nodeId: 'bob',
        clock,
        secretStore: storeBob,
      });

      try {
        const created = await zAlice.createGroup({ name: 'R20-SingleTx-Revoke' });
        const keysCarol = generateNodeKeyBundle();
        const keysBob = generateNodeKeyBundle();
        const admitCarol = await zAlice.admitMember({
          candidateNodeId: 'carol',
          candidateLabel: 'Carol',
          candidateVersion: GOODVIBES_VERSION,
          candidatePublicKeys: {
            identityPublicPem: keysCarol.identityPublicPem,
            agreementPublicPem: keysCarol.agreementPublicPem,
          },
          joinKey: created.joinKey,
        });
        expect(admitCarol.ok).toBe(true);
        if (!admitCarol.ok) throw new Error(admitCarol.reason);
        expect(carol.joinFromAdmissionBundle({ nodeKeys: keysCarol, bundle: admitCarol.bundle }).ok).toBe(true);

        const admitBob = await zAlice.admitMember({
          candidateNodeId: 'bob',
          candidateLabel: 'Bob',
          candidateVersion: GOODVIBES_VERSION,
          candidatePublicKeys: {
            identityPublicPem: keysBob.identityPublicPem,
            agreementPublicPem: keysBob.agreementPublicPem,
          },
          joinKey: created.joinKey,
        });
        expect(admitBob.ok).toBe(true);
        if (!admitBob.ok) throw new Error(admitBob.reason);
        expect(bob.joinFromAdmissionBundle({ nodeKeys: keysBob, bundle: admitBob.bundle }).ok).toBe(true);
        expect(carol.applySignedAuthorityDelta(admitBob.bundle.authorityDelta).ok).toBe(true);

        // Concurrent gen-2 operations:
        // - z-alice rotates to gen 2 (still exposing gen 2 to bob!), and 'z-alice' > 'carol' wins gen-2 tie-break!
        // - carol concurrently forgets bob and rotates to gen 2 (excluding bob).
        clock.advance(100);
        const rotZAlice = await zAlice.rotateKeys({ revokePrevious: true });
        const forgetBob = carol.forgetMember('bob', 'concurrent-eviction');
        expect(rotZAlice.keyGeneration).toBe(2);
        expect(forgetBob.ok).toBe(true);
        expect(forgetBob.keyGeneration).toBe(2);

        const authWriteCounter = installAuthorityWriteCounter(dbZAlice);
        vaultZAlice.resetCounts();
        authWriteCounter.reset();
        txZAlice.clearCaptured();
        txCarol.clearCaptured();

        // z-alice applies carol's eviction delta: z-alice's exposed key-epoch:2 wins tie-break, so z-alice MUST
        // immediately stage gen 3 (tombstoning key-epoch:2) and commit in ONE atomic persistStagedState call!
        const appliedOnZAlice = zAlice.applySignedAuthorityDelta(forgetBob.authorityDelta!);
        expect(appliedOnZAlice.ok).toBe(true);
        expect(vaultZAlice.getSetCalls()).toBe(1);
        expect(authWriteCounter.getWriteCount()).toBe(1);

        expect(zAlice.getStatus().keyGeneration).toBe(3);
        expect(isEffectivelyRevoked(zAlice.getAuthorityDocument()!, 'member', 'bob')).toBe(true);
        expect(zAlice.isAuthorityRevoked('key-epoch', '2')).toBe(true);
        expect(zAlice.isAuthorityRevoked('key-epoch', '3')).toBe(false);
        expect(txZAlice.sentDeltas.length).toBe(1);

        // carol applies z-alice's gen-3 forcedRotationDelta -> converges cleanly to gen 3 with ZERO ping-pong!
        const forcedGen3 = txZAlice.sentDeltas[0]!;
        expect(carol.applySignedAuthorityDelta(forcedGen3).ok).toBe(true);
        expect(carol.getStatus().keyGeneration).toBe(3);
        expect(carol.isAuthorityRevoked('key-epoch', '2')).toBe(true);
        expect(authorityDigest(zAlice.getAuthorityDocument()!)).toBe(authorityDigest(carol.getAuthorityDocument()!));
        expect(txCarol.sentDeltas.length).toBe(0);
      } finally {
        await zAlice.dispose();
        await carol.dispose();
        await bob.dispose();
        dbZAlice.close();
        dbCarol.close();
        dbBob.close();
      }
    }
  });
});
