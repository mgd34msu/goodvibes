import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  ClusterGroupRuntime,
  ClusterKeyring,
  FakeClusterClock,
  MemoryClusterMesh,
  createEphemeralClusterSecretStore,
  encodeConfigSnapshotChunks,
  generateNodeKeyBundle,
  sealReplicatedSecretForMembers,
  type ClusterEnvelope,
  type ClusterTransport,
  type KeyEpochEntry,
} from './index.ts';

function openMemDb(): Database {
  const db = new Database(':memory:');
  db.exec('PRAGMA journal_mode = WAL;');
  return db;
}

describe('Milestone K Worker K-E burn-down (mod-cluster: MJ-CL-1..MJ-CL-3)', () => {
  test('[MJ-CL-1] flushHeldEdits stages deletions via persistStagedState before mutating this.heldEdits, re-checks epoch/sync/revocation, and isolates non-fatal flush errors on join/snapshot', async () => {
    const clock = new FakeClusterClock(1_767_100_000_000);

    // 1. Persisting held-edit deletion fails -> in-memory heldEdits MUST NOT be mutated,
    //    AND joinFromAdmissionBundle MUST still return { ok: true } cleanly!
    {
      const dbA = openMemDb();
      const dbB = openMemDb();
      const storeA = createEphemeralClusterSecretStore();
      const storeB = createEphemeralClusterSecretStore();
      const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', clock, secretStore: storeA });
      const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', clock, secretStore: storeB });
      try {
        const group = await nodeA.createGroup({ name: 'cluster-mj-cl-1' });
        const keysB = generateNodeKeyBundle();
        const admit = await nodeA.admitMember({
          candidateNodeId: 'node-b',
          candidateLabel: 'Node B',
          candidateVersion: '4.0.0',
          candidatePublicKeys: {
            identityPublicPem: keysB.identityPublicPem,
            agreementPublicPem: keysB.agreementPublicPem,
          },
          joinKey: group.joinKey,
        });
        expect(admit.ok).toBe(true);
        if (!admit.ok) throw new Error(admit.reason);

        // Queue a pre-sync held edit on Node B
        nodeB.setReplicatedConfig('automation.heldBeforeJoin', 'hello-held');
        expect(nodeB.getStatus().heldConfigEditCount).toBe(1);

        // Install a SQLite trigger that aborts DELETE on mod_cluster_config_held to simulate persistence failure
        dbB.exec(`
          CREATE TRIGGER fail_held_delete BEFORE DELETE ON mod_cluster_config_held
          BEGIN
            SELECT RAISE(ABORT, 'simulated held-edit delete failure');
          END;
        `);

        const joined = nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admit.bundle });
        // Join succeeds despite non-fatal flush failure, config edit was applied, AND heldEdits stayed intact!
        expect(joined.ok).toBe(true);
        expect(nodeB.getStatus().inGroup).toBe(true);
        expect(nodeB.getConfigReplica().entries['automation.heldBeforeJoin']?.value).toBe('hello-held');
        expect(nodeB.getStatus().heldConfigEditCount).toBe(1);

        // Drop the trigger -> subsequent snapshot completion flushes heldEdits cleanly
        dbB.exec('DROP TRIGGER fail_held_delete;');
        const mesh = new MemoryClusterMesh();
        nodeA.attachTransport(mesh.attach('node-a'));
        nodeB.attachTransport(mesh.attach('node-b'));
        expect(nodeA.sendConfigSnapshot('node-b')).toBeGreaterThan(0);
        expect(nodeB.getStatus().heldConfigEditCount).toBe(0);
      } finally {
        await nodeA.dispose();
        await nodeB.dispose();
        dbA.close();
        dbB.close();
      }
    }

    // 2. Non-fatal flush error during snapshot completion does NOT mark snapshot as rejected
    {
      const dbA = openMemDb();
      const dbB = openMemDb();
      const storeA = createEphemeralClusterSecretStore();
      const storeB = createEphemeralClusterSecretStore();
      const mesh = new MemoryClusterMesh();
      const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', clock, secretStore: storeA, transport: mesh.attach('node-a') });
      const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', clock, secretStore: storeB });
      try {
        const group = await nodeA.createGroup({ name: 'cluster-snap-flush' });
        const keysB = generateNodeKeyBundle();
        const admit = await nodeA.admitMember({
          candidateNodeId: 'node-b',
          candidateLabel: 'Node B',
          candidateVersion: '4.0.0',
          candidatePublicKeys: {
            identityPublicPem: keysB.identityPublicPem,
            agreementPublicPem: keysB.agreementPublicPem,
          },
          joinKey: group.joinKey,
        });
        if (!admit.ok) throw new Error(admit.reason);

        // Put nodeB into group with synced=false & 1 held edit by setting meta + held edit before restart
        const joined = nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admit.bundle });
        expect(joined.ok).toBe(true);
        await nodeB.dispose();

        // Mark synced='false' and add a held edit directly via a fresh runtime before attaching transport
        dbB.query("UPDATE mod_cluster_meta SET value_json = 'false' WHERE key = 'synced'").run();
        const nodeB2 = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', clock, secretStore: storeB });
        try {
          expect(nodeB2.getStatus().synced).toBe(false);
          nodeB2.setReplicatedConfig('automation.heldBeforeSnap', 'snap-held');
          expect(nodeB2.getStatus().heldConfigEditCount).toBe(1);

          dbB.exec(`
            CREATE TRIGGER fail_held_delete_snap BEFORE DELETE ON mod_cluster_config_held
            BEGIN
              SELECT RAISE(ABORT, 'simulated snap flush failure');
            END;
          `);

          nodeB2.attachTransport(mesh.attach('node-b'));
          const rejBefore = nodeB2.getTelemetry().rejectedFrames;
          nodeA.setReplicatedConfig('automation.fromA', 'from-a');
          expect(nodeA.sendConfigSnapshot('node-b')).toBeGreaterThan(0);

          // Snapshot succeeded without incrementing rejectedFrames, synced flipped to true, heldEdits unmutated on failed delete
          expect(nodeB2.getTelemetry().rejectedFrames).toBe(rejBefore);
          expect(nodeB2.getStatus().synced).toBe(true);
          expect(nodeB2.getConfigReplica().entries['automation.fromA']?.value).toBe('from-a');
          expect(nodeB2.getStatus().heldConfigEditCount).toBe(1);
        } finally {
          await nodeB2.dispose();
        }
      } finally {
        await nodeA.dispose();
        dbA.close();
        dbB.close();
      }
    }

    // 3. Re-entrant leaveGroup() triggered during flushHeldEdits broadcast aborts loop and does NOT write stale held edits back
    {
      const dbA = openMemDb();
      const dbB = openMemDb();
      const storeA = createEphemeralClusterSecretStore();
      const storeB = createEphemeralClusterSecretStore();
      const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', clock, secretStore: storeA });
      const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', clock, secretStore: storeB });
      let leavePromise: Promise<void> | null = null;
      const reentrantTransport: ClusterTransport = {
        send: (_peer, raw) => {
          if (raw.includes('encryptedPayload') && leavePromise === null) {
            leavePromise = nodeB.leaveGroup();
          }
        },
        onMessage: () => () => {},
        close: () => {},
      };
      try {
        const group = await nodeA.createGroup({ name: 'cluster-reentrant-flush' });
        const keysB = generateNodeKeyBundle();
        const admit = await nodeA.admitMember({
          candidateNodeId: 'node-b',
          candidateLabel: 'Node B',
          candidateVersion: '4.0.0',
          candidatePublicKeys: {
            identityPublicPem: keysB.identityPublicPem,
            agreementPublicPem: keysB.agreementPublicPem,
          },
          joinKey: group.joinKey,
        });
        if (!admit.ok) throw new Error(admit.reason);

        nodeB.setReplicatedConfig('automation.firstHeld', '1');
        nodeB.setReplicatedConfig('automation.secondHeld', '2');
        nodeB.attachTransport(reentrantTransport);

        const joined = nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admit.bundle });
        expect(joined.ok).toBe(true);
        if (leavePromise) await leavePromise;

        // After leaveGroup(), nodeB is out of group and held edits table is empty (not resurrected by stale stagedHeld)
        expect(nodeB.getStatus().inGroup).toBe(false);
        expect(nodeB.getStatus().heldConfigEditCount).toBe(0);
        const rows = dbB.query<{ path: string }, []>('SELECT path FROM mod_cluster_config_held').all();
        expect(rows.length).toBe(0);
      } finally {
        await nodeA.dispose();
        await nodeB.dispose();
        dbA.close();
        dbB.close();
      }
    }
  });

  test('[MJ-CL-2] parsePersistedGroupMaterial rejects unexpected properties on root/nodeKeys/keyEpochs and untrimmed groupName/joinKeyFingerprint/joinVerifier', async () => {
    const clock = new FakeClusterClock(1_767_110_000_000);
    const db = openMemDb();
    const store = createEphemeralClusterSecretStore();
    const node = new ClusterGroupRuntime({ db, nodeId: 'node-a', clock, secretStore: store });
    try {
      await node.createGroup({ name: 'strict-vault-group' });
      const validRaw = store.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY);
      expect(validRaw).not.toBeNull();
      const base = JSON.parse(validRaw!) as Record<string, unknown>;
      await node.dispose();

      const invalidVariants: Array<Record<string, unknown>> = [
        // Unexpected root property
        { ...base, extraRoot: true },
        // Unexpected nodeKeys property
        { ...base, nodeKeys: { ...(base.nodeKeys as Record<string, unknown>), extraKey: 'x' } },
        // Unexpected keyEpoch property
        {
          ...base,
          keyEpochs: (base.keyEpochs as Array<Record<string, unknown>>).map((e) => ({ ...e, extraEpoch: 1 })),
        },
        // Untrimmed groupName
        { ...base, groupName: ` ${String(base.groupName)} ` },
        // Untrimmed joinKeyFingerprint
        { ...base, joinKeyFingerprint: `${String(base.joinKeyFingerprint)} ` },
        // Untrimmed joinVerifier
        { ...base, joinVerifier: ` ${String(base.joinVerifier)}` },
      ];

      for (const variant of invalidVariants) {
        const testStore = createEphemeralClusterSecretStore();
        testStore.set(CLUSTER_GROUP_MATERIAL_SECRET_KEY, JSON.stringify(variant));
        const restored = new ClusterGroupRuntime({ db, nodeId: 'node-a', clock, secretStore: testStore });
        expect(restored.getStatus().inGroup).toBe(false);
        await restored.dispose();
      }

      // Baseline unmodified vault material still restores cleanly
      const goodStore = createEphemeralClusterSecretStore();
      goodStore.set(CLUSTER_GROUP_MATERIAL_SECRET_KEY, validRaw!);
      const goodRestored = new ClusterGroupRuntime({ db, nodeId: 'node-a', clock, secretStore: goodStore });
      expect(goodRestored.getStatus().inGroup).toBe(true);
      await goodRestored.dispose();
    } finally {
      db.close();
    }
  });

  test('[MJ-CL-3] handleIncomingRaw validates built-in payloads before acceptedFrames/envelopeListeners and counts valid authority.signed frames in acceptedFrames', async () => {
    const clock = new FakeClusterClock(1_767_120_000_000);
    const dbA = openMemDb();
    const dbB = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();
    const mesh = new MemoryClusterMesh();
    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', clock, secretStore: storeA, transport: mesh.attach('node-a') });
    let deliverToB: ((fromPeerId: string, raw: string) => void) | null = null;
    const rawTransportB: ClusterTransport = {
      send: () => {},
      onMessage: (h) => {
        deliverToB = h;
        return () => { deliverToB = null; };
      },
      close: () => {},
    };
    const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', clock, secretStore: storeB });
    try {
      const group = await nodeA.createGroup({ name: 'cluster-mj-cl-3' });
      const keysB = generateNodeKeyBundle();
      const admit = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'Node B',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: group.joinKey,
      });
      if (!admit.ok) throw new Error(admit.reason);
      const joined = nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admit.bundle });
      expect(joined.ok).toBe(true);
      nodeB.attachTransport(rawTransportB);
      expect(deliverToB).not.toBeNull();

      // Build a raw ClusterKeyring matching Node A's active epoch to seal crafted invalid built-in frames
      const matA = JSON.parse(storeA.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as {
        readonly groupId: string;
        readonly keyEpochs: readonly KeyEpochEntry[];
      };
      const senderKeyring = new ClusterKeyring(matA.keyEpochs);
      const sealFromA = (kind: string, payload: unknown): string =>
        JSON.stringify(senderKeyring.seal({
          groupId: matA.groupId,
          senderId: 'node-a',
          kind,
          payload,
          nowMs: clock.now(),
        }));

      const seenEnvelopes: ClusterEnvelope[] = [];
      nodeB.onEnvelope((env) => { seenEnvelopes.push(env); });

      const accStart = nodeB.getTelemetry().acceptedFrames;
      const rejStart = nodeB.getTelemetry().rejectedFrames;

      // 1. Invalid built-in 'election' (spoofed nodeId) -> rejected BEFORE acceptedFrames & listeners
      deliverToB!('node-a', sealFromA('election', {
        type: 'heartbeat',
        surface: { kind: 'role', name: 'payments' },
        nodeId: 'spoofed-node',
        term: 1,
        fencingToken: 1,
        ts: clock.now(),
      }));
      expect(nodeB.getTelemetry().acceptedFrames).toBe(accStart);
      expect(nodeB.getTelemetry().rejectedFrames).toBe(rejStart + 1);
      expect(seenEnvelopes.length).toBe(0);

      // 2. Invalid built-in 'config.delta' (malformed entries) -> rejected BEFORE acceptedFrames & listeners
      deliverToB!('node-a', sealFromA('config.delta', { entries: 'not-an-object' }));
      expect(nodeB.getTelemetry().acceptedFrames).toBe(accStart);
      expect(nodeB.getTelemetry().rejectedFrames).toBe(rejStart + 2);
      expect(seenEnvelopes.length).toBe(0);

      // 3. Invalid built-in 'config.snapshot.chunk' (future epoch > currentGen) -> rejected BEFORE acceptedFrames & listeners
      const futureChunks = encodeConfigSnapshotChunks({
        transferId: 'snap-future',
        senderId: 'node-a',
        snapshot: { entries: {} },
        epoch: 99,
      });
      deliverToB!('node-a', sealFromA('config.snapshot.chunk', futureChunks[0]!));
      expect(nodeB.getTelemetry().acceptedFrames).toBe(accStart);
      expect(nodeB.getTelemetry().rejectedFrames).toBe(rejStart + 3);
      expect(seenEnvelopes.length).toBe(0);

      // 4. Invalid built-in 'config.secret' (spoofed origin) -> rejected BEFORE acceptedFrames & listeners
      const secretBundle = sealReplicatedSecretForMembers({
        secretKey: 'OPENROUTER_API_KEY',
        value: 'val-1',
        revision: 1,
        origin: 'spoofed-node',
        members: [{ nodeId: 'node-b', agreementPublicPem: keysB.agreementPublicPem }],
      });
      deliverToB!('node-a', sealFromA('config.secret', secretBundle));
      expect(nodeB.getTelemetry().acceptedFrames).toBe(accStart);
      expect(nodeB.getTelemetry().rejectedFrames).toBe(rejStart + 4);
      expect(seenEnvelopes.length).toBe(0);

      // 5. Valid built-in 'config.delta' -> increments acceptedFrames AND fires envelopeListeners
      deliverToB!('node-a', sealFromA('config.delta', {
        entries: {
          'automation.good': {
            path: 'automation.good',
            revision: 1,
            origin: 'node-a',
            deleted: false,
            value: 'ok',
            updatedAt: clock.now(),
          },
        },
      }));
      expect(nodeB.getTelemetry().acceptedFrames).toBe(accStart + 1);
      expect(seenEnvelopes.length).toBe(1);
      expect(nodeB.getConfigReplica().entries['automation.good']?.value).toBe('ok');

      // 6. Valid 'authority.signed' wire frame increments acceptedFrames when applySignedAuthorityDelta returns { ok: true }
      const rotated = await nodeA.rotateKeys({ revokePrevious: false });
      const accBeforeAuth = nodeB.getTelemetry().acceptedFrames;
      deliverToB!('node-a', JSON.stringify({ kind: 'authority.signed', delta: rotated.authorityDelta }));
      expect(nodeB.getTelemetry().acceptedFrames).toBe(accBeforeAuth + 1);
      expect(nodeB.getStatus().keyGeneration).toBe(rotated.keyGeneration);
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    }
  });
});
