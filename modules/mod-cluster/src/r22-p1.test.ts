import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { EventEnvelope, ModuleContext, RpcMethodRegistration } from '@goodvibes/contracts';
import {
  authorityEntryKey,
  CandidateNodeIdSchema,
  ClusterGroupRuntime,
  createClusterModule,
  createEphemeralClusterSecretStore,
  FakeClusterClock,
  generateNodeKeyBundle,
  generateSymmetricGroupKey,
  isEffectivelyRevoked,
  isLogicalMemberRevoked,
  isValidAuthorityEntry,
  issueAuthorityEntry,
  keyCommitment,
  MemoryClusterMesh,
  mergeConfigEntry,
  revokeAuthorityEntry,
  verifyAndApplyAuthorityDelta,
  WsMeshTransport,
  type AuthorityDocument,
  type AuthorityEntry,
  type ClusterService,
  type ConfigReplicaEntry,
} from './index.ts';

function openMemDb(): Database {
  return new Database(':memory:');
}

function registerModuleRpcs(
  db: Database,
  clock: FakeClusterClock,
  extraOptions?: {
    readonly onServiceReady?: ((service: ClusterService | null) => void) | undefined;
  },
): {
  readonly rpcs: Map<string, RpcMethodRegistration>;
  readonly dispose: () => Promise<void>;
  readonly mod: ReturnType<typeof createClusterModule>;
} {
  const rpcs = new Map<string, RpcMethodRegistration>();
  const mod = createClusterModule(db, {
    nodeId: 'rpc-node-a',
    clock,
    secretStore: createEphemeralClusterSecretStore(),
    ...(extraOptions?.onServiceReady ? { onServiceReady: extraOptions.onServiceReady } : {}),
  });
  const ctx: ModuleContext = {
    registerTool: () => undefined,
    registerRpc: (reg) => {
      rpcs.set(reg.method, reg as RpcMethodRegistration);
    },
    publishEvent: () => ({ seq: 1, ts: clock.now(), event: { type: 'settings.updated' } }) as unknown as EventEnvelope,
  };
  void mod.setup(ctx);
  return {
    rpcs,
    dispose: async () => {
      await mod.dispose?.();
    },
    mod,
  };
}

describe('Milestone J R22 P1 regressions', () => {
  describe('[2A P1-1] stageSymmetricKeyRotation allocates nextGen strictly above sparse higher key-epoch entries', () => {
    test('forgetMember and rotateKeys allocate nextGen = 6 above sparse key-epoch:5, tombstone both gen 1 and gen 5, and peer at gen 5 installs gen 6 cleanly', async () => {
      const clock = new FakeClusterClock(1_700_000_000_000);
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
      const nodeC = new ClusterGroupRuntime({
        db: dbC,
        nodeId: 'node-c',
        clock,
        secretStore: storeC,
        transport: mesh.attach('node-c'),
      });

      const created = await nodeA.createGroup({ name: 'sparse-epoch-group' });
      const keysB = generateNodeKeyBundle();
      const keysC = generateNodeKeyBundle();

      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'Node B',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitB.ok).toBe(true);
      if (!admitB.ok) throw new Error(admitB.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      const admitC = await nodeA.admitMember({
        candidateNodeId: 'node-c',
        candidateLabel: 'Node C',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysC.identityPublicPem,
          agreementPublicPem: keysC.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitC.ok).toBe(true);
      if (!admitC.ok) throw new Error(admitC.reason);
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);

      expect(nodeA.getStatus().keyGeneration).toBe(1);
      expect(nodeB.getStatus().keyGeneration).toBe(1);
      expect(nodeC.getStatus().keyGeneration).toBe(1);

      // Partition node-a while node-b rotates to gen=5 (creating key-epoch:2..5 on node-b)
      mesh.setPartition('node-a', 'node-b', true);
      mesh.setPartition('node-a', 'node-c', true);
      for (let expectedGen = 2; expectedGen <= 5; expectedGen += 1) {
        const rot = await nodeB.rotateKeys({ revokePrevious: false });
        expect(rot.keyGeneration).toBe(expectedGen);
      }
      expect(nodeB.getStatus().keyGeneration).toBe(5);
      expect(nodeA.getStatus().keyGeneration).toBe(1);

      // Inject ONLY sparse key-epoch:5 into node-a's persisted authority while node-a's local keyring remains at gen=1
      const epoch5FromB = nodeB.getAuthorityDocument()!.entries[authorityEntryKey('key-epoch', '5')]!;
      expect(epoch5FromB).toBeDefined();
      await nodeA.dispose();
      dbA.query('INSERT OR REPLACE INTO mod_cluster_authority (entry_key, entry_json) VALUES (?, ?)').run(
        authorityEntryKey('key-epoch', '5'),
        JSON.stringify(epoch5FromB),
      );

      const nodeARestarted = new ClusterGroupRuntime({
        db: dbA,
        nodeId: 'node-a',
        clock,
        secretStore: storeA,
        transport: mesh.attach('node-a'),
      });
      expect(nodeARestarted.getStatus().keyGeneration).toBe(1);
      expect(nodeARestarted.getAuthorityDocument()!.entries[authorityEntryKey('key-epoch', '5')]).toBeDefined();
      expect(nodeARestarted.getAuthorityDocument()!.entries[authorityEntryKey('key-epoch', '2')]).toBeUndefined();

      // Heal partition between node-a and node-b, then evict node-c from node-a
      mesh.setPartition('node-a', 'node-b', false);
      const evicted = nodeARestarted.forgetMember('node-c', 'evict-over-sparse-epoch');
      expect(evicted.ok).toBe(true);
      expect(evicted.keyGeneration).toBe(6);

      const authA = nodeARestarted.getAuthorityDocument()!;
      expect(isEffectivelyRevoked(authA, 'key-epoch', '1')).toBe(true);
      expect(isEffectivelyRevoked(authA, 'key-epoch', '5')).toBe(true);
      expect(isEffectivelyRevoked(authA, 'key-epoch', '6')).toBe(false);
      expect(isLogicalMemberRevoked(authA, 'node-c')).toBe(true);

      // Peer node-b (previously at gen=5) MUST cleanly install gen=6 and revoke node-c
      expect(nodeB.getStatus().keyGeneration).toBe(6);
      const authB = nodeB.getAuthorityDocument()!;
      expect(isEffectivelyRevoked(authB, 'key-epoch', '1')).toBe(true);
      expect(isEffectivelyRevoked(authB, 'key-epoch', '5')).toBe(true);
      expect(isEffectivelyRevoked(authB, 'key-epoch', '6')).toBe(false);
      expect(isLogicalMemberRevoked(authB, 'node-c')).toBe(true);

      // Also verify rotateKeys({ revokePrevious: true }) jumps above a sparse higher epoch (e.g. gen 10 -> gen 11)
      await nodeARestarted.dispose();
      const sparseEpoch10: AuthorityEntry = {
        kind: 'key-epoch',
        id: '10',
        revision: 1,
        origin: 'node-b',
        state: {
          gen: 10,
          createdAt: clock.now(),
          keyCommitment: keyCommitment(created.groupId, 10, generateSymmetricGroupKey()),
          recipientNodeIds: ['node-a', 'node-b'],
          recipientAgreementKeyDigests: {},
          knownRevokedMemberIds: ['node-c'],
        },
      };
      dbA.query('INSERT OR REPLACE INTO mod_cluster_authority (entry_key, entry_json) VALUES (?, ?)').run(
        authorityEntryKey('key-epoch', '10'),
        JSON.stringify(sparseEpoch10),
      );
      const nodeARestarted2 = new ClusterGroupRuntime({
        db: dbA,
        nodeId: 'node-a',
        clock,
        secretStore: storeA,
        transport: mesh.attach('node-a'),
      });
      const rotated = await nodeARestarted2.rotateKeys({ revokePrevious: true });
      expect(rotated.keyGeneration).toBe(11);
      const authA2 = nodeARestarted2.getAuthorityDocument()!;
      expect(isEffectivelyRevoked(authA2, 'key-epoch', '6')).toBe(true);
      expect(isEffectivelyRevoked(authA2, 'key-epoch', '10')).toBe(true);
      expect(isEffectivelyRevoked(authA2, 'key-epoch', '11')).toBe(false);
      expect(nodeB.getStatus().keyGeneration).toBe(11);

      await nodeARestarted2.dispose();
      await nodeB.dispose();
      await nodeC.dispose();
      dbA.close();
      dbB.close();
      dbC.close();
    });

    test('stageSymmetricKeyRotation throws explicit safe-integer exhaustion error when authority contains key-epoch at MAX_SAFE_INTEGER', async () => {
      const clock = new FakeClusterClock(1_700_000_000_000);
      const db = openMemDb();
      const store = createEphemeralClusterSecretStore();

      const node = new ClusterGroupRuntime({
        db,
        nodeId: 'node-max',
        clock,
        secretStore: store,
      });
      const created = await node.createGroup({ name: 'max-epoch-group' });
      await node.dispose();

      const maxEpochId = String(Number.MAX_SAFE_INTEGER);
      const maxEpochEntry: AuthorityEntry = {
        kind: 'key-epoch',
        id: maxEpochId,
        revision: 1,
        origin: 'node-max',
        state: {
          gen: Number.MAX_SAFE_INTEGER,
          createdAt: clock.now(),
          keyCommitment: keyCommitment(created.groupId, Number.MAX_SAFE_INTEGER, generateSymmetricGroupKey()),
          recipientNodeIds: ['node-max'],
          recipientAgreementKeyDigests: {},
          knownRevokedMemberIds: [],
        },
      };
      expect(isValidAuthorityEntry(maxEpochEntry)).toBe(true);
      db.query('INSERT OR REPLACE INTO mod_cluster_authority (entry_key, entry_json) VALUES (?, ?)').run(
        authorityEntryKey('key-epoch', maxEpochId),
        JSON.stringify(maxEpochEntry),
      );

      const restarted = new ClusterGroupRuntime({
        db,
        nodeId: 'node-max',
        clock,
        secretStore: store,
      });
      await expect(restarted.rotateKeys({ revokePrevious: true })).rejects.toThrow(
        'Exhausted safe key-epoch generation space',
      );
      await restarted.dispose();
      db.close();
    });
  });

  describe('[2B P1-1] MAX_SAFE_INTEGER revision handling in authority records and config/secret replication', () => {
    test('compromised active member at revision MAX_SAFE_INTEGER is cleanly evicted by forgetMember and accepted by all peers', async () => {
      const clock = new FakeClusterClock(1_700_000_000_000);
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
      const nodeC = new ClusterGroupRuntime({
        db: dbC,
        nodeId: 'node-c',
        clock,
        secretStore: storeC,
        transport: mesh.attach('node-c'),
      });

      const created = await nodeA.createGroup({ name: 'max-rev-group' });
      const keysB = generateNodeKeyBundle();
      const keysC = generateNodeKeyBundle();

      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'Node B',
        candidateVersion: '4.0.0',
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
        candidateLabel: 'Node C',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysC.identityPublicPem,
          agreementPublicPem: keysC.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      if (!admitC.ok) throw new Error(admitC.reason);
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);

      const nodeAKeys = admitB.bundle.senderPublicKeys;
      const memberCKey = authorityEntryKey('member', 'node-c');
      const existingMemberC = nodeA.getAuthorityDocument()!.entries[memberCKey]!;
      const maxRevMemberC: AuthorityEntry = {
        ...existingMemberC,
        revision: Number.MAX_SAFE_INTEGER,
      };
      expect(isValidAuthorityEntry(maxRevMemberC)).toBe(true);

      await nodeA.dispose();
      await nodeB.dispose();
      dbA.query('INSERT OR REPLACE INTO mod_cluster_authority (entry_key, entry_json) VALUES (?, ?)').run(
        memberCKey,
        JSON.stringify(maxRevMemberC),
      );
      dbB.query('INSERT OR REPLACE INTO mod_cluster_authority (entry_key, entry_json) VALUES (?, ?)').run(
        memberCKey,
        JSON.stringify(maxRevMemberC),
      );

      const nodeA2 = new ClusterGroupRuntime({
        db: dbA,
        nodeId: 'node-a',
        clock,
        secretStore: storeA,
        transport: mesh.attach('node-a'),
      });
      const nodeB2 = new ClusterGroupRuntime({
        db: dbB,
        nodeId: 'node-b',
        clock,
        secretStore: storeB,
        transport: mesh.attach('node-b'),
      });
      const peerBDocBefore = nodeB2.getAuthorityDocument()!;
      expect(peerBDocBefore.entries[memberCKey]?.revision).toBe(Number.MAX_SAFE_INTEGER);
      expect(peerBDocBefore.entries[memberCKey]?.revoked).toBeUndefined();

      const evicted = nodeA2.forgetMember('node-c', 'compromised-at-max-revision');
      expect(evicted.ok).toBe(true);
      expect(evicted.keyGeneration).toBe(2);
      expect(evicted.authorityDelta).toBeDefined();

      const tombstone = nodeA2.getAuthorityDocument()!.entries[memberCKey]!;
      expect(tombstone.revision).toBe(Number.MAX_SAFE_INTEGER);
      expect(Number.isSafeInteger(tombstone.revision)).toBe(true);
      expect(tombstone.revoked?.reason).toBe('compromised-at-max-revision');

      // Direct verification via verifyAndApplyAuthorityDelta with rejectRollback: true MUST succeed
      const verified = verifyAndApplyAuthorityDelta({
        doc: peerBDocBefore,
        delta: evicted.authorityDelta!,
        senderKeys: nodeAKeys,
        localNodeId: 'node-b',
        localAgreementPrivatePem: keysB.agreementPrivatePem,
        rejectRollback: true,
      });
      expect(verified.ok).toBe(true);
      expect(verified.newlyRevokedMembers).toContain('node-c');
      expect(isLogicalMemberRevoked(verified.doc, 'node-c')).toBe(true);
      expect(verified.unsealedKeyEpoch?.gen).toBe(2);

      // Live peer nodeB2 over mesh MUST have applied the eviction and rotated to gen=2
      expect(nodeB2.getStatus().keyGeneration).toBe(2);
      expect(isLogicalMemberRevoked(nodeB2.getAuthorityDocument()!, 'node-c')).toBe(true);

      await nodeA2.dispose();
      await nodeB2.dispose();
      await nodeC.dispose();
      dbA.close();
      dbB.close();
      dbC.close();
    });

    test('issueAuthorityEntry throws at MAX_SAFE_INTEGER while revokeAuthorityEntry clamps cleanly', () => {
      const keys = generateNodeKeyBundle();
      const doc: AuthorityDocument = {
        groupId: 'g1234567890abcdef',
        entries: {
          'member:node-x': {
            kind: 'member',
            id: 'node-x',
            revision: Number.MAX_SAFE_INTEGER,
            origin: 'node-a',
            state: {
              nodeId: 'node-x',
              identityPublicPem: keys.identityPublicPem,
              agreementPublicPem: keys.agreementPublicPem,
            },
          },
          'device-token:tok-1': {
            kind: 'device-token',
            id: 'tok-1',
            revision: Number.MAX_SAFE_INTEGER,
            origin: 'node-a',
            state: { label: 'maxed' },
          },
        },
      };

      expect(() =>
        issueAuthorityEntry(doc, {
          kind: 'device-token',
          id: 'tok-1',
          origin: 'node-a',
          state: { label: 'overflow' },
        }),
      ).toThrow('Authority entry revision space exhausted');

      const revoked = revokeAuthorityEntry(doc, {
        kind: 'member',
        id: 'node-x',
        origin: 'node-a',
        reason: 'clamped-eviction',
        at: 1_700_000_000_000,
      });
      const entry = revoked.entries['member:node-x']!;
      expect(entry.revision).toBe(Number.MAX_SAFE_INTEGER);
      expect(Number.isSafeInteger(entry.revision)).toBe(true);
      expect(entry.revoked?.reason).toBe('clamped-eviction');
      expect(isValidAuthorityEntry(entry)).toBe(true);
    });

    test('setReplicatedConfig and replicateSecret guard against MAX_SAFE_INTEGER overflow cleanly', async () => {
      const clock = new FakeClusterClock(1_700_000_000_000);
      const db = openMemDb();
      const store = createEphemeralClusterSecretStore();

      const node = new ClusterGroupRuntime({
        db,
        nodeId: 'node-cfg',
        clock,
        secretStore: store,
      });
      await node.createGroup({ name: 'cfg-max-rev' });
      await node.dispose();

      const maxConfigEntry: ConfigReplicaEntry = {
        path: 'surfaces.telegram.enabled',
        revision: Number.MAX_SAFE_INTEGER,
        origin: 'node-cfg',
        deleted: false,
        value: true,
        updatedAt: clock.now(),
      };
      db.query('INSERT OR REPLACE INTO mod_cluster_config_replica (path, entry_json) VALUES (?, ?)').run(
        maxConfigEntry.path,
        JSON.stringify(maxConfigEntry),
      );
      db.query('INSERT OR REPLACE INTO mod_cluster_secret_revisions (secret_key, revision) VALUES (?, ?)').run(
        'openai.api_key',
        Number.MAX_SAFE_INTEGER,
      );

      const restarted = new ClusterGroupRuntime({
        db,
        nodeId: 'node-cfg',
        clock,
        secretStore: store,
      });

      // Non-delete config write at MAX_SAFE_INTEGER must throw explicitly (never emit 9007199254740992)
      expect(() => restarted.setReplicatedConfig('surfaces.telegram.enabled', false, false)).toThrow(
        'Config replica revision space exhausted',
      );

      // Delete at MAX_SAFE_INTEGER clamps to MAX_SAFE_INTEGER and strictly beats active write under mergeConfigEntry
      const deletedEntry = restarted.setReplicatedConfig('surfaces.telegram.enabled', undefined, true) as ConfigReplicaEntry;
      expect(deletedEntry.deleted).toBe(true);
      expect(deletedEntry.revision).toBe(Number.MAX_SAFE_INTEGER);
      expect(Number.isSafeInteger(deletedEntry.revision)).toBe(true);
      expect(mergeConfigEntry(maxConfigEntry, deletedEntry).deleted).toBe(true);

      // Secret replication at MAX_SAFE_INTEGER must throw explicitly
      expect(() => restarted.replicateSecret('openai.api_key', 'synthetic-value')).toThrow(
        'Replicated secret revision space exhausted',
      );

      await restarted.dispose();
      db.close();
    });
  });

  describe('[2B P1-2] Reserved broadcast wildcard "*" rejected as member/peer ID across all surfaces', () => {
    test('rejects "*" across CandidateNodeIdSchema, RPC schemas, WsMeshTransport, ClusterGroupRuntime, and isValidAuthorityEntry', async () => {
      const clock = new FakeClusterClock(1_700_000_000_000);
      const db = openMemDb();
      const { rpcs, dispose } = registerModuleRpcs(db, clock);
      const keys = generateNodeKeyBundle();

      // 1. CandidateNodeIdSchema
      expect(CandidateNodeIdSchema.safeParse('*').success).toBe(false);
      expect(CandidateNodeIdSchema.safeParse('  *  ').success).toBe(false);
      expect(CandidateNodeIdSchema.safeParse('peer-ok').success).toBe(true);

      // 2. cluster.group.admit RPC schema
      const admitRpc = rpcs.get('cluster.group.admit')!;
      expect(
        admitRpc.inputSchema.safeParse({
          candidateNodeId: '*',
          candidateLabel: 'Wildcard',
          candidateVersion: '4.0.0',
          candidatePublicKeys: {
            identityPublicPem: keys.identityPublicPem,
            agreementPublicPem: keys.agreementPublicPem,
          },
          joinKey: 'synthetic-join-key',
        }).success,
      ).toBe(false);

      // 3. cluster.group.forget RPC schema
      const forgetRpc = rpcs.get('cluster.group.forget')!;
      expect(forgetRpc.inputSchema.safeParse({ targetNodeId: '*' }).success).toBe(false);
      expect(forgetRpc.inputSchema.safeParse({ targetNodeId: ' * ' }).success).toBe(false);
      expect(forgetRpc.inputSchema.safeParse({ targetNodeId: '*@fp123' }).success).toBe(false);
      expect(forgetRpc.inputSchema.safeParse({ targetNodeId: 'node-valid' }).success).toBe(true);

      // 4. cluster.mesh.connectPeer & cluster.mesh.disconnectPeer RPC schemas
      const connectPeerRpc = rpcs.get('cluster.mesh.connectPeer')!;
      const disconnectPeerRpc = rpcs.get('cluster.mesh.disconnectPeer')!;
      for (const badPeerId of ['*', ' * ', '   ', 'peer@fp', '__proto__', 'constructor', 'prototype', 'a'.repeat(257)]) {
        expect(
          connectPeerRpc.inputSchema.safeParse({ peerId: badPeerId, url: 'ws://127.0.0.1:9999/mesh' }).success,
        ).toBe(false);
        expect(disconnectPeerRpc.inputSchema.safeParse({ peerId: badPeerId }).success).toBe(false);
      }
      expect(
        connectPeerRpc.inputSchema.safeParse({ peerId: 'peer-b', url: 'ws://127.0.0.1:9999/mesh' }).success,
      ).toBe(true);
      expect(disconnectPeerRpc.inputSchema.safeParse({ peerId: 'peer-b' }).success).toBe(true);

      await dispose();
      db.close();

      // 5. WsMeshTransport.connectPeer
      const transport = new WsMeshTransport();
      await expect(transport.connectPeer({ peerId: '*', url: 'ws://127.0.0.1:9999/mesh' })).rejects.toThrow(
        'reserved wildcard "*"',
      );
      await expect(transport.connectPeer({ peerId: '   ', url: 'ws://127.0.0.1:9999/mesh' })).rejects.toThrow(
        'cannot be empty',
      );
      await expect(transport.connectPeer({ peerId: 'peer@fp', url: 'ws://127.0.0.1:9999/mesh' })).rejects.toThrow(
        'reserved "@" delimiter',
      );
      await expect(transport.connectPeer({ peerId: '__proto__', url: 'ws://127.0.0.1:9999/mesh' })).rejects.toThrow(
        'reserved prototype key',
      );
      transport.dispose();

      // 6. ClusterGroupRuntime loadLocalIdentity, admitMember, and forgetMember
      const badDb1 = openMemDb();
      expect(
        () =>
          new ClusterGroupRuntime({
            db: badDb1,
            nodeId: '*',
            clock,
            secretStore: createEphemeralClusterSecretStore(),
          }),
      ).toThrow('reserved wildcard "*"');
      expect(
        () =>
          new ClusterGroupRuntime({
            db: badDb1,
            nodeId: '   ',
            clock,
            secretStore: createEphemeralClusterSecretStore(),
          }),
      ).toThrow('cannot be empty');
      badDb1.close();

      const runtimeDb = openMemDb();
      const runtime = new ClusterGroupRuntime({
        db: runtimeDb,
        nodeId: 'node-host',
        clock,
        secretStore: createEphemeralClusterSecretStore(),
      });
      const created = await runtime.createGroup({ name: 'wildcard-check' });
      const admitRes = await runtime.admitMember({
        candidateNodeId: '*',
        candidateLabel: 'Wildcard',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keys.identityPublicPem,
          agreementPublicPem: keys.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitRes.ok).toBe(false);
      if (!admitRes.ok) {
        expect(admitRes.code).toBe('INVALID_CANDIDATE_ID');
      }

      const forgetRes = runtime.forgetMember('*');
      expect(forgetRes.ok).toBe(false);
      expect(forgetRes.reason).toBe('Invalid targetNodeId');

      const forgetSlotRes = runtime.forgetMember('*@deadbeef');
      expect(forgetSlotRes.ok).toBe(false);
      expect(forgetSlotRes.reason).toBe('Invalid targetNodeId');

      await runtime.dispose();
      runtimeDb.close();

      // 7. isValidAuthorityEntry for member:* (both active and revoked) and member:*@fp
      expect(
        isValidAuthorityEntry({
          kind: 'member',
          id: '*',
          revision: 1,
          origin: 'node-host',
          state: {
            nodeId: '*',
            identityPublicPem: keys.identityPublicPem,
            agreementPublicPem: keys.agreementPublicPem,
          },
        }),
      ).toBe(false);
      expect(
        isValidAuthorityEntry({
          kind: 'member',
          id: '*',
          revision: 1,
          origin: 'node-host',
          state: {},
          revoked: { revokedBy: 'node-host', reason: 'test', at: 1_700_000_000_000 },
        }),
      ).toBe(false);
      expect(
        isValidAuthorityEntry({
          kind: 'member',
          id: '*@fp123',
          revision: 1,
          origin: 'node-host',
          state: {
            nodeId: '*',
            identityPublicPem: keys.identityPublicPem,
            agreementPublicPem: keys.agreementPublicPem,
          },
        }),
      ).toBe(false);
      expect(
        isValidAuthorityEntry({
          kind: 'member',
          id: 'node-valid',
          revision: 1,
          origin: 'node-host',
          state: {
            nodeId: 'node-valid',
            identityPublicPem: keys.identityPublicPem,
            agreementPublicPem: keys.agreementPublicPem,
          },
        }),
      ).toBe(true);
    });
  });

  describe('[2B P1-3] createClusterModule dispose guards, shared disposePromise, and callback error isolation', () => {
    test('prevents post-dispose getService resurrection and coalesces concurrent dispose() calls on one shared promise', async () => {
      const clock = new FakeClusterClock(1_700_000_000_000);
      const db = openMemDb();
      const readyEvents: Array<ClusterService | null> = [];
      let capturedService: ClusterService | null = null;
      const { rpcs, mod } = registerModuleRpcs(db, clock, {
        onServiceReady: (svc) => {
          readyEvents.push(svc);
          if (svc) capturedService = svc;
        },
      });

      expect(readyEvents.length).toBe(1);
      expect(capturedService).not.toBeNull();

      let serviceDisposeCalls = 0;
      const origDispose = capturedService!.dispose.bind(capturedService!);
      let releaseDispose!: () => void;
      const disposeGate = new Promise<void>((resolve) => {
        releaseDispose = resolve;
      });
      capturedService!.dispose = async () => {
        serviceDisposeCalls += 1;
        await disposeGate;
        await origDispose();
      };

      const p1 = mod.dispose!();
      const p2 = mod.dispose!();
      expect(p1).toBe(p2);

      // Post-dispose RPC call while dispose is in flight MUST throw instead of resurrecting ClusterService
      const statusRpc = rpcs.get('cluster.status')!;
      await expect(Promise.resolve(statusRpc.handler({}))).rejects.toThrow('Cluster module is disposed');

      releaseDispose();
      await Promise.all([p1, p2]);

      // Post-dispose RPC call after completion MUST still throw and MUST NOT resurrect service
      await expect(Promise.resolve(statusRpc.handler({}))).rejects.toThrow('Cluster module is disposed');
      expect(serviceDisposeCalls).toBe(1);
      expect(readyEvents.length).toBe(2);
      expect(readyEvents[1]).toBeNull();

      db.close();
    });

    test('still disposes underlying ClusterService when options.onServiceReady(null) throws', async () => {
      const clock = new FakeClusterClock(1_700_000_000_000);
      const db = openMemDb();
      let capturedService: ClusterService | null = null;
      const { rpcs, mod } = registerModuleRpcs(db, clock, {
        onServiceReady: (svc) => {
          if (svc) {
            capturedService = svc;
            return;
          }
          throw new Error('onServiceReady teardown failure');
        },
      });

      expect(capturedService).not.toBeNull();
      let underlyingDisposed = false;
      const origDispose = capturedService!.dispose.bind(capturedService!);
      capturedService!.dispose = async () => {
        await origDispose();
        underlyingDisposed = true;
      };

      await expect(mod.dispose!()).rejects.toThrow('onServiceReady teardown failure');
      expect(underlyingDisposed).toBe(true);

      // Service remains disposed and cannot be resurrected
      const statusRpc = rpcs.get('cluster.status')!;
      await expect(Promise.resolve(statusRpc.handler({}))).rejects.toThrow('Cluster module is disposed');

      db.close();
    });
  });
});
