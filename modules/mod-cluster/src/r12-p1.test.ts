import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  buildSignedAuthorityDelta,
  ClusterGroupRuntime,
  createEphemeralClusterSecretStore,
  FakeClusterClock,
  generateNodeKeyBundle,
  MemoryClusterMesh,
  type ClusterConsumerGate,
  type SignedAuthorityDelta,
} from './index.ts';

function readPaths(db: Database, table: 'mod_cluster_config_held' | 'mod_cluster_config_replica'): string[] {
  return db
    .query<{ path: string }, []>(`SELECT path FROM ${table} ORDER BY path`)
    .all()
    .map((r) => r.path);
}

function readAuthorityKeys(db: Database): string[] {
  return db
    .query<{ entry_key: string }, []>('SELECT entry_key FROM mod_cluster_authority ORDER BY entry_key')
    .all()
    .map((r) => r.entry_key);
}

describe('Milestone J R12 P1 regressions', () => {
  test('[P1-1] applySignedAuthorityDelta accepts CRDT authority revocations from lagged peers at gen <= currentGen while preserving new-epoch commitment verification', async () => {
    const clock = new FakeClusterClock(1_700_000_000_000);
    const mesh = new MemoryClusterMesh();
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const dbC = new Database(':memory:');

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      label: 'Node A',
      clock,
      secretStore: createEphemeralClusterSecretStore(),
      transport: mesh.attach('node-a'),
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      label: 'Node B',
      clock,
      secretStore: createEphemeralClusterSecretStore(),
      transport: mesh.attach('node-b'),
    });
    const nodeC = new ClusterGroupRuntime({
      db: dbC,
      nodeId: 'node-c',
      label: 'Node C',
      clock,
      secretStore: createEphemeralClusterSecretStore(),
      transport: mesh.attach('node-c'),
    });

    try {
      const created = await nodeA.createGroup({ name: 'R12 Lagged Peer Group' });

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
      if (!admitB.ok) throw new Error('expected admitB');
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      const keysC = generateNodeKeyBundle();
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
      if (!admitC.ok) throw new Error('expected admitC');
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);

      // Issue a device-token that all 3 nodes receive at generation 1
      nodeA.mutateAuthority({
        action: 'issue',
        kind: 'device-token',
        id: 'tok-compromised',
        state: { label: 'Laptop Token', scope: 'device' },
      });
      expect(nodeB.getAuthorityDocument()?.entries['device-token:tok-compromised']).toBeDefined();
      expect(nodeC.getAuthorityDocument()?.entries['device-token:tok-compromised']).toBeDefined();
      expect(nodeA.getStatus().keyGeneration).toBe(1);
      expect(nodeB.getStatus().keyGeneration).toBe(1);

      // Partition node-b from node-a and node-c
      mesh.setPartition('node-a', 'node-b', true);
      mesh.setPartition('node-c', 'node-b', true);

      // node-a rotates symmetric key to gen = 2 with revokePrevious: true (revoking key-epoch:1)
      const rotated = await nodeA.rotateKeys({ revokePrevious: true });
      expect(rotated.keyGeneration).toBe(2);
      expect(nodeA.getStatus().keyGeneration).toBe(2);
      expect(nodeA.isAuthorityRevoked('key-epoch', '1')).toBe(true);
      expect(nodeC.getStatus().keyGeneration).toBe(2);
      // Lagged node-b is still on gen = 1
      expect(nodeB.getStatus().keyGeneration).toBe(1);

      // Capture the identity-class signed authority delta broadcast by lagged node-b when it revokes tok-compromised
      let capturedDeltaB: SignedAuthorityDelta | null = null;
      const tapTransport = mesh.attach('tap-observer');
      const unsubTap = tapTransport.onMessage((fromPeerId, raw) => {
        if (fromPeerId !== 'node-b') return;
        const parsed = JSON.parse(raw) as { kind?: unknown; delta?: SignedAuthorityDelta };
        if (parsed.kind === 'authority.signed' && parsed.delta) {
          capturedDeltaB = parsed.delta;
        }
      });
      try {
        nodeB.mutateAuthority({
          action: 'revoke',
          kind: 'device-token',
          id: 'tok-compromised',
          reason: 'compromised-device',
        });
      } finally {
        unsubTap();
        tapTransport.close();
      }

      expect(capturedDeltaB).not.toBeNull();
      // Delivering lagged node-b's delta (carrying superseded/revoked gen = 1) directly to node-a MUST succeed!
      const applied = nodeA.applySignedAuthorityDelta(capturedDeltaB!);
      expect(applied).toEqual({ ok: true });
      expect(nodeA.isAuthorityRevoked('device-token', 'tok-compromised')).toBe(true);
      expect(nodeA.getStatus().keyGeneration).toBe(2);
      expect(nodeA.isAuthorityRevoked('key-epoch', '1')).toBe(true);

      // Security invariant: a candidate NEW epoch (gen = 3 > currentGen = 2) with missing/tampered keyCommitment MUST still be rejected!
      const docB = nodeB.getAuthorityDocument()!;
      const activeMemberA = nodeA.listMembers().find((m) => m.nodeId === 'node-a' && !m.revoked)!;
      const forgedFutureEpochDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-b',
        senderIdentityPrivatePem: keysB.identityPrivatePem,
        entries: Object.values(docB.entries),
        currentKeyEpoch: {
          gen: 3,
          keyBase64Url: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        },
        activeMembers: [{ nodeId: 'node-a', agreementPublicPem: activeMemberA.agreementPublicPem }],
      });
      const rejectedFuture = nodeA.applySignedAuthorityDelta(forgedFutureEpochDelta);
      expect(rejectedFuture.ok).toBe(false);
      expect(rejectedFuture.reason).toContain('key-epoch');
      expect(nodeA.getStatus().keyGeneration).toBe(2);
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      await nodeC.dispose();
      dbA.close();
      dbB.close();
      dbC.close();
    }
  });

  test('[P1-2] direct joinFromAdmissionBundle defers new ElectionNode.start() until slow draining gate.stop() completes and never overlaps gate instances', async () => {
    const clock = new FakeClusterClock(1_700_000_000_000);
    const dbHost = new Database(':memory:');
    const dbNode = new Database(':memory:');

    const host = new ClusterGroupRuntime({
      db: dbHost,
      nodeId: 'host-group-2',
      label: 'Host Group 2',
      clock,
      secretStore: createEphemeralClusterSecretStore(),
    });
    const node = new ClusterGroupRuntime({
      db: dbNode,
      nodeId: 'switching-node',
      label: 'Switching Node',
      clock,
      secretStore: createEphemeralClusterSecretStore(),
    });

    let activeCount = 0;
    let maxConcurrentActive = 0;
    let startCalls = 0;
    let stopCalls = 0;
    let stopEnteredResolve: (() => void) | null = null;
    let releaseStop: (() => void) | null = null;

    const slowGate: ClusterConsumerGate = {
      id: 'slow-drain-surface',
      surface: { kind: 'telegram', discriminator: 'r12-slow-drain' },
      start: async () => {
        startCalls += 1;
        activeCount += 1;
        if (activeCount > maxConcurrentActive) {
          maxConcurrentActive = activeCount;
        }
      },
      stop: () =>
        new Promise<void>((resolve) => {
          stopCalls += 1;
          stopEnteredResolve?.();
          releaseStop = () => {
            activeCount -= 1;
            resolve();
          };
        }),
    };

    try {
      // Prepare Group 2 admission bundle on host
      const group2 = await host.createGroup({ name: 'Group 2 Target' });
      const nodeKeysForGroup2 = generateNodeKeyBundle();
      const admission = await host.admitMember({
        candidateNodeId: 'switching-node',
        candidateLabel: 'Switching Node',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: nodeKeysForGroup2.identityPublicPem,
          agreementPublicPem: nodeKeysForGroup2.agreementPublicPem,
        },
        joinKey: group2.joinKey,
      });
      expect(admission.ok).toBe(true);
      if (!admission.ok) throw new Error('expected Group 2 admission');

      // Start node in Group 1 with slowGate and let it win election
      node.registerGate(slowGate);
      await node.createGroup({ name: 'Group 1 Initial' });
      clock.advance(10_000);
      await node.waitUntilSettled();

      expect(startCalls).toBe(1);
      expect(activeCount).toBe(1);
      expect(maxConcurrentActive).toBe(1);
      expect(node.getStatus().elections.find((e) => e.gateId === 'slow-drain-surface')?.state).toBe('holding');

      // Direct joinFromAdmissionBundle while still holding slowGate -> triggers slowGate.stop()
      const stopEntered = new Promise<void>((resolve) => {
        stopEnteredResolve = resolve;
      });
      const joined = node.joinFromAdmissionBundle({
        nodeKeys: nodeKeysForGroup2,
        bundle: admission.bundle,
      });
      expect(joined.ok).toBe(true);
      await stopEntered;
      expect(stopCalls).toBe(1);
      expect(activeCount).toBe(1);

      // Even if wall/monotonic time advances past multiple election contest windows while gate.stop() is draining,
      // the new ElectionNode MUST NOT start or call gate.start()!
      clock.advance(20_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(startCalls).toBe(1);
      expect(activeCount).toBe(1);
      expect(maxConcurrentActive).toBe(1);

      // waitUntilSettled() must remain pending until gate.stop() finishes and deferred start completes
      let settled = false;
      const settlePromise = node.waitUntilSettled().then(() => {
        settled = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(startCalls).toBe(1);

      // Release slowGate.stop() -> deferred node.start() runs cleanly with zero overlap
      releaseStop!();
      releaseStop = null;
      await settlePromise;
      expect(settled).toBe(true);
      expect(activeCount).toBe(0);
      expect(maxConcurrentActive).toBe(1);

      // Advance clock past contest window so the new ElectionNode wins slowGate cleanly in Group 2
      clock.advance(10_000);
      await node.waitUntilSettled();

      expect(startCalls).toBe(2);
      expect(activeCount).toBe(1);
      expect(maxConcurrentActive).toBe(1);
      expect(node.getStatus().groupId).toBe(group2.groupId);
      expect(node.getStatus().elections.find((e) => e.gateId === 'slow-drain-surface')?.state).toBe('holding');

      // Cleanly drain slowGate.stop() during dispose()
      const disposeStopEntered = new Promise<void>((resolve) => {
        stopEnteredResolve = resolve;
      });
      const disposePromise = node.dispose();
      await disposeStopEntered;
      releaseStop!();
      releaseStop = null;
      await disposePromise;
      expect(activeCount).toBe(0);
      expect(maxConcurrentActive).toBe(1);
    } finally {
      if (releaseStop) {
        const fn = releaseStop as () => void;
        releaseStop = null;
        fn();
      }
      await host.dispose();
      await node.dispose();
      dbHost.close();
      dbNode.close();
    }
  });

  test('[P1-3] restorePersistedState and flushHeldEdits scrub disallowed voice.local and malformed JSON without bricking startup or joinFromAdmissionBundle', async () => {
    const clock = new FakeClusterClock(1_700_000_000_000);
    const mesh = new MemoryClusterMesh();
    const dbHost = new Database(':memory:');
    const dbJoiner = new Database(':memory:');
    const dbSynced = new Database(':memory:');
    const joinerSecrets = createEphemeralClusterSecretStore();
    const syncedSecrets = createEphemeralClusterSecretStore();

    const host = new ClusterGroupRuntime({
      db: dbHost,
      nodeId: 'host',
      label: 'Host',
      clock,
      secretStore: createEphemeralClusterSecretStore(),
      transport: mesh.attach('host'),
    });

    let joinerSeed: ClusterGroupRuntime | null = null;
    let joinerRestarted: ClusterGroupRuntime | null = null;
    let syncedNode1: ClusterGroupRuntime | null = null;
    let syncedNode2: ClusterGroupRuntime | null = null;

    try {
      const created = await host.createGroup({ name: 'R12 Recovery Group' });

      // Part A: Pre-join node DB pre-seeded with disallowed 'voice.local', malformed JSON, raw secret, and valid 'surfaces.telegram.mode'
      joinerSeed = new ClusterGroupRuntime({
        db: dbJoiner,
        nodeId: 'joiner',
        label: 'Joiner',
        clock,
        secretStore: joinerSecrets,
      });
      await joinerSeed.dispose();
      joinerSeed = null;

      dbJoiner
        .query('INSERT INTO mod_cluster_config_held (path, edit_json) VALUES (?, ?)')
        .run('voice.local', JSON.stringify({ path: 'voice.local', deleted: false, value: { model: 'local-whisper' }, queuedAt: 100 }));
      dbJoiner
        .query('INSERT INTO mod_cluster_config_held (path, edit_json) VALUES (?, ?)')
        .run('surfaces.corrupt', '{not-valid-json');
      dbJoiner
        .query('INSERT INTO mod_cluster_config_held (path, edit_json) VALUES (?, ?)')
        .run('surfaces.telegram.token', JSON.stringify({ path: 'surfaces.telegram.token', deleted: false, value: 'plaintext-not-a-pointer', queuedAt: 101 }));
      dbJoiner
        .query('INSERT INTO mod_cluster_config_held (path, edit_json) VALUES (?, ?)')
        .run('surfaces.telegram.mode', JSON.stringify({ path: 'surfaces.telegram.mode', deleted: false, value: 'webhook', queuedAt: 102 }));

      dbJoiner
        .query('INSERT INTO mod_cluster_config_replica (path, entry_json) VALUES (?, ?)')
        .run('voice.local', JSON.stringify({ path: 'voice.local', revision: 1, origin: 'corrupt-origin', deleted: false, value: { model: 'local-whisper' }, updatedAt: 100 }));
      dbJoiner
        .query('INSERT INTO mod_cluster_config_replica (path, entry_json) VALUES (?, ?)')
        .run('surfaces.corrupt_replica', '{broken-json');

      dbJoiner
        .query('INSERT INTO mod_cluster_authority (entry_key, entry_json) VALUES (?, ?)')
        .run('device-token:broken', '{broken-authority-json');
      dbJoiner
        .query('INSERT INTO mod_cluster_authority (entry_key, entry_json) VALUES (?, ?)')
        .run(
          'device-token:key-mismatch',
          JSON.stringify({ kind: 'device-token', id: 'actual-id', revision: 1, origin: 'host', state: {} }),
        );

      // Construction MUST succeed cleanly and scrub disallowed/corrupt rows from all 3 tables
      joinerRestarted = new ClusterGroupRuntime({
        db: dbJoiner,
        nodeId: 'joiner',
        label: 'Joiner',
        clock,
        secretStore: joinerSecrets,
        transport: mesh.attach('joiner'),
      });
      expect(readPaths(dbJoiner, 'mod_cluster_config_held')).toEqual(['surfaces.telegram.mode']);
      expect(readPaths(dbJoiner, 'mod_cluster_config_replica')).toEqual([]);
      expect(readAuthorityKeys(dbJoiner)).toEqual([]);
      expect(joinerRestarted.getStatus().heldConfigEditCount).toBe(1);

      // Even if a disallowed entry were injected into in-memory heldEdits before flush, flushHeldEdits() drops it and still flushes valid edits
      (
        joinerRestarted as unknown as {
          heldEdits: Map<string, { path: string; deleted: boolean; value?: unknown; queuedAt: number }>;
        }
      ).heldEdits.set('voice.local', {
        path: 'voice.local',
        deleted: false,
        value: { model: 'runtime-injected' },
        queuedAt: 103,
      });

      const joinerKeys = generateNodeKeyBundle();
      const admit = await host.admitMember({
        candidateNodeId: 'joiner',
        candidateLabel: 'Joiner',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: joinerKeys.identityPublicPem,
          agreementPublicPem: joinerKeys.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admit.ok).toBe(true);
      if (!admit.ok) throw new Error('expected admission');

      const joined = joinerRestarted.joinFromAdmissionBundle({
        nodeKeys: joinerKeys,
        bundle: admit.bundle,
      });
      expect(joined.ok).toBe(true);
      expect(joinerRestarted.getStatus().heldConfigEditCount).toBe(0);
      expect(readPaths(dbJoiner, 'mod_cluster_config_held')).toEqual([]);
      expect(joinerRestarted.getConfigReplica().entries['surfaces.telegram.mode']?.value).toBe('webhook');
      expect(joinerRestarted.getConfigReplica().entries['voice.local']).toBeUndefined();
      expect(host.getConfigReplica().entries['surfaces.telegram.mode']?.value).toBe('webhook');

      // Part B: Already-in-group synced node restarted with disallowed 'voice.local' + malformed JSON in all 3 tables + valid held edit
      syncedNode1 = new ClusterGroupRuntime({
        db: dbSynced,
        nodeId: 'synced-node',
        label: 'Synced Node',
        clock,
        secretStore: syncedSecrets,
      });
      await syncedNode1.createGroup({ name: 'Synced Recovery Group' });
      syncedNode1.setReplicatedConfig('surfaces.slack.mode', 'socket');
      await syncedNode1.dispose();
      syncedNode1 = null;

      dbSynced
        .query('INSERT INTO mod_cluster_config_held (path, edit_json) VALUES (?, ?)')
        .run('voice.local', JSON.stringify({ path: 'voice.local', deleted: false, value: { model: 'disallowed' }, queuedAt: 200 }));
      dbSynced
        .query('INSERT INTO mod_cluster_config_held (path, edit_json) VALUES (?, ?)')
        .run('surfaces.malformed_held', '{{bad');
      dbSynced
        .query('INSERT INTO mod_cluster_config_held (path, edit_json) VALUES (?, ?)')
        .run('surfaces.telegram.mode', JSON.stringify({ path: 'surfaces.telegram.mode', deleted: false, value: 'polling', queuedAt: 201 }));

      dbSynced
        .query('INSERT INTO mod_cluster_config_replica (path, entry_json) VALUES (?, ?)')
        .run('voice.local', JSON.stringify({ path: 'voice.local', revision: 1, origin: 'synced-node', deleted: false, value: { model: 'disallowed' }, updatedAt: 200 }));
      dbSynced
        .query('INSERT INTO mod_cluster_config_replica (path, entry_json) VALUES (?, ?)')
        .run('surfaces.bad_json', 'not-json');
      dbSynced
        .query('INSERT INTO mod_cluster_config_replica (path, entry_json) VALUES (?, ?)')
        .run('surfaces.bad_shape', JSON.stringify({ path: 'surfaces.bad_shape', revision: -5, origin: '', deleted: false, updatedAt: 200 }));

      dbSynced
        .query('INSERT INTO mod_cluster_authority (entry_key, entry_json) VALUES (?, ?)')
        .run('device-token:corrupt', 'not-json');
      dbSynced
        .query('INSERT INTO mod_cluster_authority (entry_key, entry_json) VALUES (?, ?)')
        .run(
          'device-token:mismatched',
          JSON.stringify({ kind: 'device-token', id: 'different', revision: 1, origin: 'synced-node', state: {} }),
        );

      syncedNode2 = new ClusterGroupRuntime({
        db: dbSynced,
        nodeId: 'synced-node',
        label: 'Synced Node',
        clock,
        secretStore: syncedSecrets,
      });
      expect(syncedNode2.getStatus().inGroup).toBe(true);
      expect(syncedNode2.getStatus().synced).toBe(true);
      expect(syncedNode2.getStatus().heldConfigEditCount).toBe(0);
      expect(readPaths(dbSynced, 'mod_cluster_config_held')).toEqual([]);
      expect(readPaths(dbSynced, 'mod_cluster_config_replica')).toEqual([
        'surfaces.slack.mode',
        'surfaces.telegram.mode',
      ]);
      expect(syncedNode2.getConfigReplica().entries['surfaces.slack.mode']?.value).toBe('socket');
      expect(syncedNode2.getConfigReplica().entries['surfaces.telegram.mode']?.value).toBe('polling');
      expect(syncedNode2.getConfigReplica().entries['voice.local']).toBeUndefined();
      expect(readAuthorityKeys(dbSynced)).not.toContain('device-token:corrupt');
      expect(readAuthorityKeys(dbSynced)).not.toContain('device-token:mismatched');
    } finally {
      if (joinerSeed) await joinerSeed.dispose();
      if (joinerRestarted) await joinerRestarted.dispose();
      if (syncedNode1) await syncedNode1.dispose();
      if (syncedNode2) await syncedNode2.dispose();
      await host.dispose();
      dbHost.close();
      dbJoiner.close();
      dbSynced.close();
    }
  });
});
