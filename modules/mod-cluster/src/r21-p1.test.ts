import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import type { EventEnvelope, ModuleContext, RpcMethodRegistration } from '@goodvibes/contracts';
import {
  AdmissionBundleSchema,
  assertValidConfigReplicaEntry,
  AuthorityEntrySchema,
  buildSignedAuthorityDelta,
  ClusterGroupRuntime,
  ClusterKeyring,
  ConfigReplicaEntrySchema,
  ConfigReplicaStateSchema,
  ConfigSnapshotTransfers,
  createClusterModule,
  createEphemeralClusterSecretStore,
  encodeConfigSnapshotChunks,
  FakeClusterClock,
  generateNodeKeyBundle,
  isValidAuthorityEntry,
  isValidConfigSnapshotChunk,
  isValidElectionMessage,
  isWrappedKeyEnvelope,
  MemoryClusterMesh,
  mergeConfigEntry,
  mergeConfigReplica,
  normalizeConfigReplicaEntry,
  openReplicatedSecretForMember,
  parseValidConfigReplicaEntry,
  parseValidHeldConfigEdit,
  sealForMember,
  sealReplicatedSecretForMembers,
  SignedAuthorityDeltaSchema,
  signWithIdentity,
  surfaceIdFor,
  verifyAndApplyAuthorityDelta,
  canonicalJson,
  CONFIG_SECRET_SEAL_CONTEXT,
  type AuthorityDocument,
  type AuthorityEntry,
  type ConfigReplicaEntry,
  type ConfigReplicaState,
  type ConfigSnapshotChunk,
  type SealedConfigSecretBundle,
  type SignedAuthorityDelta,
  type WireClusterEnvelope,
} from './index.ts';

const SYNTHETIC_SK_TOKEN = ['sk', 'live', 'r21SyntheticToken0123456789'].join('-');
const SYNTHETIC_PEM_BLOCK = [
  ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' '),
  'r21-synthetic-private-key-body',
  ['-----END', 'RSA', 'PRIVATE', 'KEY-----'].join(' '),
].join('\n');

function openMemDb(): Database {
  return new Database(':memory:');
}

function makeRawSnapshotChunk(params: {
  readonly transferId: string;
  readonly senderId: string;
  readonly epoch: number;
  readonly payloadObj: unknown;
}): ConfigSnapshotChunk {
  const raw = Buffer.from(JSON.stringify(params.payloadObj), 'utf8');
  return {
    transferId: params.transferId,
    senderId: params.senderId,
    epoch: params.epoch,
    index: 0,
    totalChunks: 1,
    sha256: createHash('sha256').update(raw).digest('hex'),
    dataBase64: raw.toString('base64'),
  };
}

function registerModuleRpcs(
  db: Database,
  clock: FakeClusterClock,
): {
  readonly rpcs: Map<string, RpcMethodRegistration>;
  readonly dispose: () => Promise<void>;
} {
  const rpcs = new Map<string, RpcMethodRegistration>();
  const mod = createClusterModule(db, {
    nodeId: 'rpc-node-a',
    clock,
    secretStore: createEphemeralClusterSecretStore(),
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
  };
}

describe('Milestone J R21 P1 — Fail-closed config replica & sibling strict normalization', () => {
  test('[P1-1] deleted: true tombstones carrying value are rejected across all entry/replica/snapshot/runtime/join/schema surfaces', async () => {
    const clock = new FakeClusterClock(1_766_100_000_000);

    const validTombstone: ConfigReplicaEntry = {
      path: 'automation.dailyDigest',
      revision: 2,
      origin: 'node-b',
      deleted: true,
      updatedAt: clock.now(),
    };
    const tombstoneWithSecret = {
      ...validTombstone,
      value: SYNTHETIC_SK_TOKEN,
    } as unknown as ConfigReplicaEntry;
    const tombstoneWithHarmlessValue = {
      ...validTombstone,
      value: 'harmless-value',
    } as unknown as ConfigReplicaEntry;
    const tombstoneWithNull = {
      ...validTombstone,
      value: null,
    } as unknown as ConfigReplicaEntry;

    // 1. Direct validator, normalizer, and CRDT merge functions
    expect(() => assertValidConfigReplicaEntry(validTombstone.path, validTombstone)).not.toThrow();
    expect(normalizeConfigReplicaEntry(validTombstone)).toEqual(validTombstone);
    expect('value' in normalizeConfigReplicaEntry(validTombstone)).toBe(false);

    for (const bad of [tombstoneWithSecret, tombstoneWithHarmlessValue, tombstoneWithNull]) {
      expect(() => assertValidConfigReplicaEntry(validTombstone.path, bad)).toThrow(
        /Deleted config replica entry must not carry a value/i,
      );
      expect(() => normalizeConfigReplicaEntry(bad)).toThrow(
        /Deleted config replica entry must not carry a value/i,
      );
      expect(() => mergeConfigEntry(validTombstone, bad)).toThrow(
        /Deleted config replica entry must not carry a value/i,
      );
      expect(() =>
        mergeConfigReplica({ entries: {} }, { entries: { [validTombstone.path]: bad } }),
      ).toThrow(/Deleted config replica entry must not carry a value/i);
      expect(() =>
        mergeConfigReplica({ entries: { [validTombstone.path]: bad } }, { entries: {} }),
      ).toThrow(/Deleted config replica entry must not carry a value/i);
      expect(() =>
        encodeConfigSnapshotChunks({
          transferId: 't-bad',
          senderId: 'node-b',
          snapshot: { entries: { [validTombstone.path]: bad } },
          epoch: 1,
        }),
      ).toThrow(/Deleted config replica entry must not carry a value/i);
    }

    // 2. ConfigSnapshotTransfers.receiveChunk rejects tombstones carrying value without advancing minAcceptedEpoch
    const receiver = new ConfigSnapshotTransfers(() => clock.now(), 1);
    const badChunk = makeRawSnapshotChunk({
      transferId: 'snap-bad-tombstone',
      senderId: 'node-b',
      epoch: 5,
      payloadObj: { entries: { [validTombstone.path]: tombstoneWithSecret } },
    });
    const badChunkRes = receiver.receiveChunk(badChunk);
    expect(badChunkRes.status).toBe('rejected');
    if (badChunkRes.status === 'rejected') {
      expect(badChunkRes.reason).toMatch(/Deleted config replica entry must not carry a value/i);
    }
    expect(receiver.getMinAcceptedEpoch()).toBe(1);

    // Positive control: clean tombstone snapshot succeeds
    const goodChunks = encodeConfigSnapshotChunks({
      transferId: 'snap-good-tombstone',
      senderId: 'node-b',
      snapshot: { entries: { [validTombstone.path]: validTombstone } },
      epoch: 2,
    });
    const goodChunkRes = receiver.receiveChunk(goodChunks[0]!);
    expect(goodChunkRes.status).toBe('complete');
    if (goodChunkRes.status === 'complete') {
      expect(goodChunkRes.snapshot.entries[validTombstone.path]).toEqual(validTombstone);
      expect('value' in goodChunkRes.snapshot.entries[validTombstone.path]!).toBe(false);
    }
    expect(receiver.getMinAcceptedEpoch()).toBe(2);

    // 3. Zod schemas (ConfigReplicaEntrySchema, ConfigReplicaStateSchema, cluster.config.set RPC)
    expect(ConfigReplicaEntrySchema.safeParse(validTombstone).success).toBe(true);
    expect(ConfigReplicaEntrySchema.safeParse(tombstoneWithSecret).success).toBe(false);
    expect(ConfigReplicaEntrySchema.safeParse(tombstoneWithHarmlessValue).success).toBe(false);
    expect(ConfigReplicaEntrySchema.safeParse(tombstoneWithNull).success).toBe(false);
    expect(
      ConfigReplicaStateSchema.safeParse({ entries: { [validTombstone.path]: tombstoneWithSecret } }).success,
    ).toBe(false);

    // 4. ClusterGroupRuntime live mesh (config.delta, config.snapshot.chunk, setReplicatedConfig, joinFromAdmissionBundle)
    const mesh = new MemoryClusterMesh();
    const dbA = openMemDb();
    const dbB = openMemDb();
    const dbJoin = openMemDb();
    const dbRpc = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();
    const storeJoin = createEphemeralClusterSecretStore();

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
    const nodeJoin = new ClusterGroupRuntime({
      db: dbJoin,
      nodeId: 'node-join',
      clock,
      secretStore: storeJoin,
    });
    const rpcMod = registerModuleRpcs(dbRpc, clock);

    try {
      const configSetSchema = rpcMod.rpcs.get('cluster.config.set')!.inputSchema!;
      expect(configSetSchema.safeParse({ path: 'automation.dailyDigest', deleted: true }).success).toBe(true);
      expect(
        configSetSchema.safeParse({ path: 'automation.dailyDigest', deleted: true, value: SYNTHETIC_SK_TOKEN }).success,
      ).toBe(false);
      expect(
        configSetSchema.safeParse({ path: 'automation.dailyDigest', deleted: true, value: 'x' }).success,
      ).toBe(false);

      const created = await nodeA.createGroup({ name: 'R21 Tombstone Group' });
      const keysB = generateNodeKeyBundle();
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

      // Direct local setReplicatedConfig refuses deleted: true with non-undefined value
      expect(() => nodeA.setReplicatedConfig('automation.localDel', SYNTHETIC_SK_TOKEN, true)).toThrow(
        /Deleted config replica entry must not carry a value/i,
      );

      // Wire config.delta carrying deleted: true + secret value from node-b -> node-a MUST reject
      const rejectedBeforeDelta = nodeA.getTelemetry().rejectedFrames;
      nodeB.sendEnvelope('config.delta', {
        entries: {
          'automation.smuggledDelta': {
            path: 'automation.smuggledDelta',
            revision: 1,
            origin: 'node-b',
            deleted: true,
            value: SYNTHETIC_SK_TOKEN,
            updatedAt: clock.now(),
          },
        },
      });
      expect(nodeA.getTelemetry().rejectedFrames).toBe(rejectedBeforeDelta + 1);
      expect(nodeA.getTelemetry().lastRejectionReason).toMatch(/Deleted config replica entry must not carry a value/i);
      expect(nodeA.getConfigReplica().entries['automation.smuggledDelta']).toBeUndefined();

      // Wire config.snapshot.chunk carrying deleted: true + secret value from node-b -> node-a MUST reject
      const rejectedBeforeSnap = nodeA.getTelemetry().rejectedFrames;
      const forgedSnapChunk = makeRawSnapshotChunk({
        transferId: 'wire-bad-tombstone',
        senderId: 'node-b',
        epoch: 1,
        payloadObj: {
          entries: {
            'automation.smuggledSnap': {
              path: 'automation.smuggledSnap',
              revision: 1,
              origin: 'node-b',
              deleted: true,
              value: SYNTHETIC_SK_TOKEN,
              updatedAt: clock.now(),
            },
          },
        },
      });
      nodeB.sendEnvelope('config.snapshot.chunk', forgedSnapChunk);
      expect(nodeA.getTelemetry().rejectedFrames).toBe(rejectedBeforeSnap + 1);
      expect(nodeA.getTelemetry().lastRejectionReason).toMatch(/Deleted config replica entry must not carry a value/i);
      expect(nodeA.getConfigReplica().entries['automation.smuggledSnap']).toBeUndefined();

      // Verify neither SQLite nor getConfigReplica contains the secret
      const rows = dbA
        .query<{ path: string; entry_json: string }, []>('SELECT path, entry_json FROM mod_cluster_config_replica')
        .all();
      expect(rows).toEqual([]);

      // joinFromAdmissionBundle rejects tainted configSnapshot containing deleted: true + value
      const keysJoin = generateNodeKeyBundle();
      const admitJoin = await nodeA.admitMember({
        candidateNodeId: 'node-join',
        candidateLabel: 'Node Join',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysJoin.identityPublicPem,
          agreementPublicPem: keysJoin.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitJoin.ok).toBe(true);
      if (!admitJoin.ok) throw new Error(admitJoin.reason);

      const taintedBundle = {
        ...admitJoin.bundle,
        configSnapshot: {
          entries: {
            'automation.joinSmuggled': {
              path: 'automation.joinSmuggled',
              revision: 1,
              origin: 'node-a',
              deleted: true,
              value: SYNTHETIC_SK_TOKEN,
              updatedAt: clock.now(),
            } as unknown as ConfigReplicaEntry,
          },
        },
      };
      const joinBad = nodeJoin.joinFromAdmissionBundle({ nodeKeys: keysJoin, bundle: taintedBundle });
      expect(joinBad.ok).toBe(false);
      if (!joinBad.ok) {
        expect(joinBad.reason).toMatch(/Deleted config replica entry must not carry a value/i);
      }
      expect(nodeJoin.getStatus().inGroup).toBe(false);
      expect(AdmissionBundleSchema.safeParse(taintedBundle).success).toBe(false);

      // Clean tombstone via config.delta works end-to-end
      nodeB.setReplicatedConfig('automation.cleanDelete', undefined, true);
      expect(nodeA.getConfigReplica().entries['automation.cleanDelete']?.deleted).toBe(true);
      expect('value' in nodeA.getConfigReplica().entries['automation.cleanDelete']!).toBe(false);
    } finally {
      await rpcMod.dispose();
      await nodeA.dispose();
      await nodeB.dispose();
      await nodeJoin.dispose();
      dbRpc.close();
      dbJoin.close();
      dbB.close();
      dbA.close();
    }
  });

  test('[P1-1] unknown extra own properties on ConfigReplicaEntry (active or deleted) and outer ConfigReplicaState are rejected everywhere', async () => {
    const clock = new FakeClusterClock(1_766_200_000_000);
    const activeWithExtra = {
      path: 'automation.activeKey',
      revision: 1,
      origin: 'node-b',
      deleted: false,
      value: 'ok',
      updatedAt: clock.now(),
      extra: SYNTHETIC_PEM_BLOCK,
    } as unknown as ConfigReplicaEntry;
    const deletedWithExtra = {
      path: 'automation.deletedKey',
      revision: 1,
      origin: 'node-b',
      deleted: true,
      updatedAt: clock.now(),
      extra: SYNTHETIC_PEM_BLOCK,
    } as unknown as ConfigReplicaEntry;
    const outerStateWithExtra = {
      entries: {
        'automation.clean': {
          path: 'automation.clean',
          revision: 1,
          origin: 'node-b',
          deleted: false,
          value: 'ok',
          updatedAt: clock.now(),
        },
      },
      extra: SYNTHETIC_PEM_BLOCK,
    } as unknown as ConfigReplicaState;

    // 1. Direct helpers reject extra properties on active, deleted, and outer state
    for (const bad of [activeWithExtra, deletedWithExtra]) {
      expect(() => assertValidConfigReplicaEntry(bad.path, bad)).toThrow(/Unexpected property "extra"/i);
      expect(() => normalizeConfigReplicaEntry(bad)).toThrow(/Unexpected property "extra"/i);
      expect(() => mergeConfigReplica({ entries: {} }, { entries: { [bad.path]: bad } })).toThrow(
        /Unexpected property "extra"/i,
      );
      expect(() => mergeConfigReplica({ entries: { [bad.path]: bad } }, { entries: {} })).toThrow(
        /Unexpected property "extra"/i,
      );
      expect(() =>
        encodeConfigSnapshotChunks({
          transferId: 'extra-entry',
          senderId: 'node-b',
          snapshot: { entries: { [bad.path]: bad } },
          epoch: 1,
        }),
      ).toThrow(/Unexpected property "extra"/i);
      expect(ConfigReplicaEntrySchema.safeParse(bad).success).toBe(false);
    }

    expect(() => mergeConfigReplica({ entries: {} }, outerStateWithExtra)).toThrow(/Unexpected property "extra"/i);
    expect(() => mergeConfigReplica(outerStateWithExtra, { entries: {} })).toThrow(/Unexpected property "extra"/i);
    expect(() =>
      encodeConfigSnapshotChunks({
        transferId: 'extra-state',
        senderId: 'node-b',
        snapshot: outerStateWithExtra,
        epoch: 1,
      }),
    ).toThrow(/Unexpected property "extra"/i);
    expect(ConfigReplicaStateSchema.safeParse(outerStateWithExtra).success).toBe(false);

    // 2. ConfigSnapshotTransfers rejects extra properties on entry, outer state, and chunk envelope itself
    const receiver = new ConfigSnapshotTransfers(() => clock.now(), 1);
    for (const [id, payloadObj] of [
      ['snap-extra-active', { entries: { [activeWithExtra.path]: activeWithExtra } }],
      ['snap-extra-deleted', { entries: { [deletedWithExtra.path]: deletedWithExtra } }],
      ['snap-extra-outer', outerStateWithExtra],
    ] as const) {
      const chunk = makeRawSnapshotChunk({ transferId: id, senderId: 'node-b', epoch: 4, payloadObj });
      const res = receiver.receiveChunk(chunk);
      expect(res.status).toBe('rejected');
      if (res.status === 'rejected') {
        expect(res.reason).toMatch(/Unexpected property "extra"/i);
      }
      expect(receiver.getMinAcceptedEpoch()).toBe(1);
    }

    const chunkWithExtra = {
      ...makeRawSnapshotChunk({
        transferId: 'snap-extra-chunk',
        senderId: 'node-b',
        epoch: 2,
        payloadObj: { entries: {} },
      }),
      extra: SYNTHETIC_PEM_BLOCK,
    } as unknown as ConfigSnapshotChunk;
    expect(isValidConfigSnapshotChunk(chunkWithExtra)).toBe(false);
    expect(receiver.receiveChunk(chunkWithExtra).status).toBe('rejected');

    // 3. End-to-end ClusterGroupRuntime + RPC cluster.config.get + re-broadcast proof
    const mesh = new MemoryClusterMesh();
    const dbA = openMemDb();
    const dbB = openMemDb();
    const dbC = openMemDb();
    const dbJoin = openMemDb();
    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      clock,
      secretStore: createEphemeralClusterSecretStore(),
      transport: mesh.attach('node-a'),
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      clock,
      secretStore: createEphemeralClusterSecretStore(),
      transport: mesh.attach('node-b'),
    });
    const nodeC = new ClusterGroupRuntime({
      db: dbC,
      nodeId: 'node-c',
      clock,
      secretStore: createEphemeralClusterSecretStore(),
      transport: mesh.attach('node-c'),
    });
    const nodeJoin = new ClusterGroupRuntime({
      db: dbJoin,
      nodeId: 'node-join',
      clock,
      secretStore: createEphemeralClusterSecretStore(),
    });

    try {
      const created = await nodeA.createGroup({ name: 'R21 Extra Props Group' });
      for (const [id, runtime] of [
        ['node-b', nodeB],
        ['node-c', nodeC],
      ] as const) {
        const keys = generateNodeKeyBundle();
        const admit = await nodeA.admitMember({
          candidateNodeId: id,
          candidateLabel: id,
          candidateVersion: '4.0.0',
          candidatePublicKeys: {
            identityPublicPem: keys.identityPublicPem,
            agreementPublicPem: keys.agreementPublicPem,
          },
          joinKey: created.joinKey,
        });
        expect(admit.ok).toBe(true);
        if (!admit.ok) throw new Error(admit.reason);
        expect(runtime.joinFromAdmissionBundle({ nodeKeys: keys, bundle: admit.bundle }).ok).toBe(true);
      }

      // Send tainted active entry, tainted deleted entry, and tainted outer state over config.delta & config.snapshot.chunk
      nodeB.sendEnvelope('config.delta', { entries: { [activeWithExtra.path]: activeWithExtra } }, 'node-a');
      nodeB.sendEnvelope('config.delta', { entries: { [deletedWithExtra.path]: deletedWithExtra } }, 'node-a');
      nodeB.sendEnvelope('config.delta', outerStateWithExtra, 'node-a');
      nodeB.sendEnvelope(
        'config.snapshot.chunk',
        makeRawSnapshotChunk({
          transferId: 'wire-extra-active',
          senderId: 'node-b',
          epoch: 1,
          payloadObj: { entries: { [activeWithExtra.path]: activeWithExtra } },
        }),
        'node-a',
      );
      nodeB.sendEnvelope(
        'config.snapshot.chunk',
        makeRawSnapshotChunk({
          transferId: 'wire-extra-outer',
          senderId: 'node-b',
          epoch: 1,
          payloadObj: outerStateWithExtra,
        }),
        'node-a',
      );

      // Nothing persisted in nodeA SQLite, nothing in getConfigReplica, and re-broadcast snapshot to nodeC stays clean
      expect(nodeA.getConfigReplica().entries).toEqual({});
      const rowsA = dbA
        .query<{ path: string; entry_json: string }, []>('SELECT path, entry_json FROM mod_cluster_config_replica')
        .all();
      expect(rowsA).toEqual([]);

      const sentChunks = nodeA.sendConfigSnapshot('node-c');
      expect(sentChunks).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(nodeC.getConfigReplica())).not.toContain('r21-synthetic-private-key-body');
      expect(nodeC.getConfigReplica().entries).toEqual({});

      // joinFromAdmissionBundle rejects outer ConfigReplicaState extra property & entry extra property
      const keysJoin = generateNodeKeyBundle();
      const admitJoin = await nodeA.admitMember({
        candidateNodeId: 'node-join',
        candidateLabel: 'node-join',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysJoin.identityPublicPem,
          agreementPublicPem: keysJoin.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitJoin.ok).toBe(true);
      if (!admitJoin.ok) throw new Error(admitJoin.reason);

      const badOuterJoin = nodeJoin.joinFromAdmissionBundle({
        nodeKeys: keysJoin,
        bundle: { ...admitJoin.bundle, configSnapshot: outerStateWithExtra },
      });
      expect(badOuterJoin.ok).toBe(false);
      const badEntryJoin = nodeJoin.joinFromAdmissionBundle({
        nodeKeys: keysJoin,
        bundle: { ...admitJoin.bundle, configSnapshot: { entries: { [activeWithExtra.path]: activeWithExtra } } },
      });
      expect(badEntryJoin.ok).toBe(false);
      expect(nodeJoin.getStatus().inGroup).toBe(false);
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      await nodeC.dispose();
      await nodeJoin.dispose();
      dbJoin.close();
      dbC.close();
      dbB.close();
      dbA.close();
    }
  });

  test('[P1-1] tainted SQLite rows in mod_cluster_config_replica and mod_cluster_config_held are rejected by parsers and scrubbed on restart', async () => {
    const clock = new FakeClusterClock(1_766_300_000_000);
    const now = clock.now();

    // 1. Direct parser checks
    expect(
      parseValidConfigReplicaEntry(
        'automation.tombstoneSecret',
        JSON.stringify({
          path: 'automation.tombstoneSecret',
          revision: 1,
          origin: 'node-a',
          deleted: true,
          value: SYNTHETIC_SK_TOKEN,
          updatedAt: now,
        }),
      ),
    ).toBeNull();
    expect(
      parseValidConfigReplicaEntry(
        'automation.tombstoneNull',
        JSON.stringify({
          path: 'automation.tombstoneNull',
          revision: 1,
          origin: 'node-a',
          deleted: true,
          value: null,
          updatedAt: now,
        }),
      ),
    ).toBeNull();
    expect(
      parseValidConfigReplicaEntry(
        'automation.extraActive',
        JSON.stringify({
          path: 'automation.extraActive',
          revision: 1,
          origin: 'node-a',
          deleted: false,
          value: 'ok',
          updatedAt: now,
          extra: SYNTHETIC_PEM_BLOCK,
        }),
      ),
    ).toBeNull();
    expect(
      parseValidConfigReplicaEntry(
        'automation.extraDeleted',
        JSON.stringify({
          path: 'automation.extraDeleted',
          revision: 1,
          origin: 'node-a',
          deleted: true,
          updatedAt: now,
          extra: SYNTHETIC_PEM_BLOCK,
        }),
      ),
    ).toBeNull();
    expect(
      parseValidHeldConfigEdit(
        'automation.heldDeletedWithVal',
        JSON.stringify({
          path: 'automation.heldDeletedWithVal',
          deleted: true,
          value: SYNTHETIC_SK_TOKEN,
          queuedAt: now,
        }),
      ),
    ).toBeNull();
    expect(
      parseValidHeldConfigEdit(
        'automation.heldExtra',
        JSON.stringify({
          path: 'automation.heldExtra',
          deleted: false,
          value: 'ok',
          queuedAt: now,
          extra: SYNTHETIC_PEM_BLOCK,
        }),
      ),
    ).toBeNull();

    // Positive controls
    const parsedClean = parseValidConfigReplicaEntry(
      'automation.cleanTombstone',
      JSON.stringify({
        path: 'automation.cleanTombstone',
        revision: 3,
        origin: 'node-a',
        deleted: true,
        updatedAt: now,
      }),
    );
    expect(parsedClean).toEqual({
      path: 'automation.cleanTombstone',
      revision: 3,
      origin: 'node-a',
      deleted: true,
      updatedAt: now,
    });

    // 2. Restart scrubbing inside an active group (material !== null)
    const db = openMemDb();
    const store = createEphemeralClusterSecretStore();
    const runtime1 = new ClusterGroupRuntime({ db, nodeId: 'node-a', clock, secretStore: store });
    try {
      await runtime1.createGroup({ name: 'R21 Restart Scrub Group' });
      runtime1.setReplicatedConfig('automation.keepMe', 'safe-value');
    } finally {
      await runtime1.dispose();
    }

    const insertReplica = db.query('INSERT INTO mod_cluster_config_replica (path, entry_json) VALUES (?, ?)');
    insertReplica.run(
      'automation.taintedDelSecret',
      JSON.stringify({
        path: 'automation.taintedDelSecret',
        revision: 2,
        origin: 'node-b',
        deleted: true,
        value: SYNTHETIC_SK_TOKEN,
        updatedAt: now,
      }),
    );
    insertReplica.run(
      'automation.taintedDelPlain',
      JSON.stringify({
        path: 'automation.taintedDelPlain',
        revision: 2,
        origin: 'node-b',
        deleted: true,
        value: 'non-secret',
        updatedAt: now,
      }),
    );
    insertReplica.run(
      'automation.taintedExtraActive',
      JSON.stringify({
        path: 'automation.taintedExtraActive',
        revision: 2,
        origin: 'node-b',
        deleted: false,
        value: 'ok',
        updatedAt: now,
        extra: SYNTHETIC_PEM_BLOCK,
      }),
    );
    insertReplica.run(
      'automation.taintedExtraDeleted',
      JSON.stringify({
        path: 'automation.taintedExtraDeleted',
        revision: 2,
        origin: 'node-b',
        deleted: true,
        updatedAt: now,
        extra: SYNTHETIC_PEM_BLOCK,
      }),
    );

    const insertHeld = db.query('INSERT INTO mod_cluster_config_held (path, edit_json) VALUES (?, ?)');
    insertHeld.run(
      'automation.taintedHeldDel',
      JSON.stringify({
        path: 'automation.taintedHeldDel',
        deleted: true,
        value: SYNTHETIC_SK_TOKEN,
        queuedAt: now,
      }),
    );
    insertHeld.run(
      'automation.taintedHeldExtra',
      JSON.stringify({
        path: 'automation.taintedHeldExtra',
        deleted: false,
        value: 'ok',
        queuedAt: now,
        extra: SYNTHETIC_PEM_BLOCK,
      }),
    );

    // Also inject a tainted authority row with an extra top-level property
    db.query('INSERT INTO mod_cluster_authority (entry_key, entry_json) VALUES (?, ?)').run(
      'job:tainted-job',
      JSON.stringify({
        kind: 'job',
        id: 'tainted-job',
        revision: 1,
        origin: 'node-a',
        state: { ok: true },
        extra: SYNTHETIC_PEM_BLOCK,
      }),
    );

    const runtime2 = new ClusterGroupRuntime({ db, nodeId: 'node-a', clock, secretStore: store });
    try {
      expect(Object.keys(runtime2.getConfigReplica().entries)).toEqual(['automation.keepMe']);
      expect(runtime2.getConfigReplica().entries['automation.keepMe']?.value).toBe('safe-value');

      const replicaRows = db
        .query<{ path: string; entry_json: string }, []>('SELECT path, entry_json FROM mod_cluster_config_replica')
        .all();
      expect(replicaRows.map((r) => r.path)).toEqual(['automation.keepMe']);
      expect(JSON.stringify(replicaRows)).not.toContain(SYNTHETIC_SK_TOKEN);
      expect(JSON.stringify(replicaRows)).not.toContain('r21-synthetic-private-key-body');

      const heldRows = db
        .query<{ path: string; edit_json: string }, []>('SELECT path, edit_json FROM mod_cluster_config_held')
        .all();
      expect(heldRows).toEqual([]);

      const authRow = db
        .query<{ entry_key: string }, [string]>('SELECT entry_key FROM mod_cluster_authority WHERE entry_key = ?')
        .get('job:tainted-job');
      expect(authRow).toBeNull();
    } finally {
      await runtime2.dispose();
      db.close();
    }

    // 3. Restart scrubbing when NOT in a group (material === null) also deletes tainted config rows
    const orphanDb = openMemDb();
    const initOrphan = new ClusterGroupRuntime({ db: orphanDb, nodeId: 'orphan', clock });
    await initOrphan.dispose();
    orphanDb
      .query('INSERT INTO mod_cluster_config_replica (path, entry_json) VALUES (?, ?)')
      .run(
        'automation.orphanTainted',
        JSON.stringify({
          path: 'automation.orphanTainted',
          revision: 1,
          origin: 'orphan',
          deleted: true,
          value: SYNTHETIC_SK_TOKEN,
          updatedAt: now,
        }),
      );
    const restartedOrphan = new ClusterGroupRuntime({ db: orphanDb, nodeId: 'orphan', clock });
    try {
      const remaining = orphanDb
        .query<{ path: string }, []>('SELECT path FROM mod_cluster_config_replica')
        .all();
      expect(remaining).toEqual([]);
    } finally {
      await restartedOrphan.dispose();
      orphanDb.close();
    }
  });

  test('[Class-of-Bug Sweep] sibling authority, secret bundle, election, wire envelope, and strict RPC schemas reject unknown extra fields', async () => {
    const clock = new FakeClusterClock(1_766_400_000_000);
    const keysA = generateNodeKeyBundle();
    const keysB = generateNodeKeyBundle();

    // 1. isValidAuthorityEntry rejects extra top-level keys & extra revoked keys
    const validJob: AuthorityEntry = {
      kind: 'job',
      id: 'job-1',
      revision: 1,
      origin: 'node-a',
      state: { status: 'running' },
    };
    const validRevokedJob: AuthorityEntry = {
      ...validJob,
      revoked: { revokedBy: 'node-a', reason: 'done', at: clock.now() },
    };
    expect(isValidAuthorityEntry(validJob)).toBe(true);
    expect(isValidAuthorityEntry(validRevokedJob)).toBe(true);
    expect(isValidAuthorityEntry({ ...validJob, extra: 'smuggled' })).toBe(false);
    expect(
      isValidAuthorityEntry({
        ...validJob,
        revoked: { revokedBy: 'node-a', reason: 'done', at: clock.now(), extra: 'smuggled' },
      }),
    ).toBe(false);
    expect(AuthorityEntrySchema.safeParse({ ...validJob, extra: 'smuggled' }).success).toBe(false);
    expect(
      AuthorityEntrySchema.safeParse({
        ...validJob,
        revoked: { revokedBy: 'node-a', reason: 'done', at: clock.now(), extra: 'smuggled' },
      }).success,
    ).toBe(false);

    // 2. verifyAndApplyAuthorityDelta & SignedAuthorityDeltaSchema reject unknown top-level keys & extra WrappedKeyEnvelope keys
    const baseDelta = buildSignedAuthorityDelta({
      groupId: 'g0123456789abcdef',
      senderNodeId: 'node-a',
      senderIdentityPrivatePem: keysA.identityPrivatePem,
      entries: [validJob],
    });
    const { signature: _origSig, ...unsignedBase } = baseDelta;
    const tamperedUnsigned = { ...unsignedBase, extra: 'smuggled-delta-prop' };
    const tamperedDelta = {
      ...tamperedUnsigned,
      signature: signWithIdentity(keysA.identityPrivatePem, canonicalJson(tamperedUnsigned)),
    } as unknown as SignedAuthorityDelta;

    const emptyDoc: AuthorityDocument = { groupId: 'g0123456789abcdef', entries: {} };
    const verifyRes = verifyAndApplyAuthorityDelta({
      doc: emptyDoc,
      delta: tamperedDelta,
      senderKeys: {
        identityPublicPem: keysA.identityPublicPem,
        agreementPublicPem: keysA.agreementPublicPem,
      },
      localNodeId: 'node-b',
      localAgreementPrivatePem: keysB.agreementPrivatePem,
    });
    expect(verifyRes.ok).toBe(false);
    expect(verifyRes.reason).toMatch(/Unexpected property "extra"/i);
    expect(SignedAuthorityDeltaSchema.safeParse(tamperedDelta).success).toBe(false);

    // 3. WrappedKeyEnvelope & SealedConfigSecretBundle / SealedConfigSecretPayload reject extra properties
    const validBundle = sealReplicatedSecretForMembers({
      secretKey: 'OPENAI_CUSTOM_SYNTHETIC',
      value: 'synthetic-secret-value',
      revision: 1,
      origin: 'node-a',
      members: [{ nodeId: 'node-b', agreementPublicPem: keysB.agreementPublicPem }],
    });
    expect(isWrappedKeyEnvelope(validBundle.sealedByMember['node-b'])).toBe(true);
    expect(isWrappedKeyEnvelope({ ...validBundle.sealedByMember['node-b'], extra: 'bad' })).toBe(false);

    expect(() =>
      openReplicatedSecretForMember({
        bundle: { ...validBundle, extra: 'smuggled' } as unknown as SealedConfigSecretBundle,
        localNodeId: 'node-b',
        localAgreementPrivatePem: keysB.agreementPrivatePem,
      }),
    ).toThrow(/Unexpected property "extra"/i);

    const forgedInnerSealed = sealForMember(
      keysB.agreementPublicPem,
      JSON.stringify({
        secretKey: 'OPENAI_CUSTOM_SYNTHETIC',
        value: 'synthetic-secret-value',
        revision: 1,
        origin: 'node-a',
        extra: 'smuggled-inner',
      }),
      CONFIG_SECRET_SEAL_CONTEXT,
    );
    expect(() =>
      openReplicatedSecretForMember({
        bundle: {
          secretKey: 'OPENAI_CUSTOM_SYNTHETIC',
          revision: 1,
          origin: 'node-a',
          sealedByMember: { 'node-b': forgedInnerSealed },
        },
        localNodeId: 'node-b',
        localAgreementPrivatePem: keysB.agreementPrivatePem,
      }),
    ).toThrow(/Unexpected property "extra"/i);

    // 4. ElectionMessage rejects extra properties on both announce and yield
    const sid = surfaceIdFor({ kind: 'custom', discriminator: 'r21-test' });
    expect(
      isValidElectionMessage({
        type: 'announce',
        nodeId: 'node-a',
        version: '4.0.0',
        surfaceId: sid,
        holdings: 0,
        state: 'contesting',
        extra: 'smuggled',
      }),
    ).toBe(false);
    expect(
      isValidElectionMessage({
        type: 'yield',
        nodeId: 'node-a',
        version: '4.0.0',
        surfaceId: sid,
        reason: 'shutdown',
        extra: 'smuggled',
      }),
    ).toBe(false);

    // 5. ClusterKeyring.verify rejects unauthenticated extra properties on WireClusterEnvelope
    const keyring = new ClusterKeyring([
      { gen: 1, keyBase64Url: Buffer.alloc(32, 7).toString('base64url'), createdAt: clock.now() },
    ]);
    const validWire = keyring.seal({
      groupId: 'g0123456789abcdef',
      senderId: 'node-a',
      kind: 'ping',
      payload: { ok: true },
      nowMs: clock.now(),
    });
    const wireWithExtra = { ...validWire, extra: 'unauthenticated-smuggle' } as unknown as WireClusterEnvelope;
    const verifiedExtra = keyring.verify(wireWithExtra, 'g0123456789abcdef', clock.now());
    expect(verifiedExtra.ok).toBe(false);
    if (!verifiedExtra.ok) {
      expect(verifiedExtra.reason).toMatch(/Unexpected property "extra"/i);
    }

    // 6. Strict RPC input schemas reject unknown extra properties
    const dbRpc = openMemDb();
    const rpcMod = registerModuleRpcs(dbRpc, clock);
    try {
      const cfgGet = (await rpcMod.rpcs.get('cluster.config.get')!.handler({})) as ConfigReplicaState;
      expect(cfgGet).toEqual({ entries: {} });
      expect(
        rpcMod.rpcs.get('cluster.config.set')!.inputSchema!.safeParse({
          path: 'automation.ok',
          value: true,
          extra: 'smuggled',
        }).success,
      ).toBe(false);
      expect(
        rpcMod.rpcs.get('cluster.group.create')!.inputSchema!.safeParse({
          name: 'Strict Group',
          extra: 'smuggled',
        }).success,
      ).toBe(false);
      expect(
        rpcMod.rpcs.get('cluster.authority.mutate')!.inputSchema!.safeParse({
          action: 'issue',
          kind: 'job',
          id: 'j1',
          state: {},
          extra: 'smuggled',
        }).success,
      ).toBe(false);
    } finally {
      await rpcMod.dispose();
      dbRpc.close();
    }
  });
});
