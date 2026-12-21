import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  AuthorityEntrySchema,
  authorityEntryKey,
  buildSignedAuthorityDelta,
  CLUSTER_ROLE_NAMES,
  ClusterGroupRuntime,
  clusterRoleSurface,
  compareStableRank,
  createEphemeralClusterSecretStore,
  DEFAULT_AUTHORITY_COMPACTION_RETENTION_MS,
  ElectionNode,
  FakeClusterClock,
  generateNodeKeyBundle,
  issueAuthorityEntry,
  MAX_AUTHORITY_CLOCK_SKEW_MS,
  MAX_AUTHORITY_ENTRY_STATE_BYTES,
  MAX_FENCING_TOKEN,
  MAX_FENCING_TOKEN_JUMP,
  MemoryClusterMesh,
  mergeAuthorityEntry,
  providerSurface,
  surfaceIdFor,
  telegramSurface,
  verifyAndApplyAuthorityDelta,
  WsMeshTransport,
  type AuthorityDocument,
  type AuthorityEntry,
  type ClusterConsumerGate,
  type ElectionMessage,
} from './index.ts';

function openMemDb(): Database {
  return new Database(':memory:');
}

function waitForPeerAuthenticated(transport: WsMeshTransport, targetPeerId: string): Promise<void> {
  return new Promise<void>((resolve) => {
    const off = transport.onPeerAuthenticated((peerId) => {
      if (peerId === targetPeerId) {
        off();
        resolve();
      }
    });
  });
}

describe('cluster rolling upgrades, split-brain fencing, compact key-epoch admission, and compaction horizon', () => {
  test('rolling software upgrade self-publishes member version and converges singleton roles without dual-master split-brain', async () => {
    const clock = new FakeClusterClock(1_777_000_000_000);
    const mesh = new MemoryClusterMesh();
    const dbA = openMemDb();
    const dbB = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();

    const customSurface = providerSurface('custom', 'rolling-upgrade-role');
    const customSid = surfaceIdFor(customSurface);
    let customStartsA = 0;
    let customStartsB = 0;
    const makeCustomGate = (onStart: () => void): ClusterConsumerGate => ({
      id: 'custom-rolling-role',
      surface: customSurface,
      start: async () => {
        onStart();
      },
      stop: async () => {},
    });

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      version: '4.0.0',
      clock,
      secretStore: storeA,
      transport: mesh.attach('node-a'),
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      version: '4.0.0',
      clock,
      secretStore: storeB,
      transport: mesh.attach('node-b'),
    });
    let nodeBUpgraded: ClusterGroupRuntime | null = null;

    try {
      nodeA.registerGate(makeCustomGate(() => {
        customStartsA += 1;
      }));
      nodeB.registerGate(makeCustomGate(() => {
        customStartsB += 1;
      }));

      const created = await nodeA.createGroup({ name: 'Rolling Upgrade Group' });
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

      // Settle initial v4.0.0 elections
      clock.advance(15_000);
      await nodeA.waitUntilSettled();
      await nodeB.waitUntilSettled();

      // Shut down node-b and restart it upgraded to 4.1.0 with the same SQLite DB & vault store
      await nodeB.dispose();
      nodeBUpgraded = new ClusterGroupRuntime({
        db: dbB,
        nodeId: 'node-b',
        version: '4.1.0',
        clock,
        secretStore: storeB,
        transport: mesh.attach('node-b'),
      });
      nodeBUpgraded.registerGate(makeCustomGate(() => {
        customStartsB += 1;
      }));

      // Self-signed member version update must persist on B and propagate to A
      expect(nodeBUpgraded.listMembers().find((m) => m.nodeId === 'node-b')?.version).toBe('4.1.0');
      expect(nodeA.listMembers().find((m) => m.nodeId === 'node-b')?.version).toBe('4.1.0');

      // Advance election heartbeats + contest window: 4.1.0 must cleanly preempt 4.0.0 across ALL roles
      clock.advance(5_000);
      await nodeA.waitUntilSettled();
      await nodeBUpgraded.waitUntilSettled();
      clock.advance(5_000);
      await nodeA.waitUntilSettled();
      await nodeBUpgraded.waitUntilSettled();
      clock.advance(5_000);
      await nodeA.waitUntilSettled();
      await nodeBUpgraded.waitUntilSettled();

      for (const role of CLUSTER_ROLE_NAMES) {
        expect(nodeBUpgraded.getStatus().roles[role].held).toBe(true);
        expect(nodeA.getStatus().roles[role].held).toBe(false);
        expect(nodeA.getStatus().roles[role].holder).toBe('node-b');
      }
      expect(
        nodeBUpgraded.getStatus().elections.find((e) => e.surfaceId === customSid)?.state,
      ).toBe('holding');
      expect(
        nodeA.getStatus().elections.find((e) => e.surfaceId === customSid)?.state,
      ).toBe('standby');
      expect(customStartsA + customStartsB).toBeGreaterThan(0);

      // Anti-spoofing + clamping invariant: unattested spoofed 9.9.9 from node-a (attested 4.0.0)
      // MUST NOT preempt node-b (4.1.0), and MUST remain visible (not dropped) as clamped 4.0.0.
      nodeA.sendEnvelope(
        'election',
        {
          type: 'announce',
          nodeId: 'node-a',
          version: '9.9.9',
          surfaceId: customSid,
          holdings: 0,
          state: 'contesting',
          fencingToken: 0,
        } satisfies ElectionMessage,
        'node-b',
      );
      await nodeBUpgraded.waitUntilSettled();
      const bCustomSnap = nodeBUpgraded.getStatus().elections.find((e) => e.surfaceId === customSid);
      expect(bCustomSnap?.state).toBe('holding');
      expect(bCustomSnap?.peerCount).toBe(1);
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      if (nodeBUpgraded) await nodeBUpgraded.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('clamped resolvePeerVersion keeps stale-metadata holders visible in standby without dual-master and joinFromAdmissionBundle syncs stale candidateVersion', async () => {
    const clock = new FakeClusterClock(1_777_050_000_000);
    const mesh = new MemoryClusterMesh();
    const dbA = openMemDb();
    const dbB = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      version: '4.0.0',
      clock,
      secretStore: storeA,
      transport: mesh.attach('node-a'),
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      version: '4.2.1',
      clock,
      secretStore: storeB,
      transport: mesh.attach('node-b'),
    });

    try {
      const created = await nodeA.createGroup({ name: 'Stale Candidate Version Group' });
      const keysB = generateNodeKeyBundle();
      // Admit node-b with stale candidateVersion '4.0.0' while node-b is actually running '4.2.1'
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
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
      // node-b must immediately self-publish 4.2.1 and propagate it to node-a
      expect(nodeB.listMembers().find((m) => m.nodeId === 'node-b')?.version).toBe('4.2.1');
      expect(nodeA.listMembers().find((m) => m.nodeId === 'node-b')?.version).toBe('4.2.1');

      // Also test clamping directly when a peer announces a higher unattested version while holding:
      // receiver in standby must NOT drop the announce and promote to dual-master.
      const dbC = openMemDb();
      const storeC = createEphemeralClusterSecretStore();
      const nodeC = new ClusterGroupRuntime({
        db: dbC,
        nodeId: 'node-c',
        version: '4.0.0',
        clock,
        secretStore: storeC,
      });
      try {
        const keysC = generateNodeKeyBundle();
        const admitC = await nodeA.admitMember({
          candidateNodeId: 'node-c',
          candidateLabel: 'C',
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

        // Attach C to a separate isolated mesh with ONLY A (where A sends unattested 4.9.0 holding announce)
        const isolatedMesh = new MemoryClusterMesh();
        const txA2 = isolatedMesh.attach('node-a');
        const txC = isolatedMesh.attach('node-c');
        nodeC.attachTransport(txC);
        const paymentsSid = surfaceIdFor(clusterRoleSurface('payments'));
        const ring = nodeA.getStatus();
        expect(ring.inGroup).toBe(true);

        // Temporarily attach A to send an unattested 4.9.0 holding announce to C
        nodeA.attachTransport(txA2);
        nodeA.sendEnvelope(
          'election',
          {
            type: 'announce',
            nodeId: 'node-a',
            version: '4.9.0',
            surfaceId: paymentsSid,
            holdings: 1,
            state: 'holding',
            fencingToken: 1,
          } satisfies ElectionMessage,
          'node-c',
        );
        clock.advance(4_000);
        await nodeC.waitUntilSettled();
        expect(nodeC.getStatus().roles.payments.held).toBe(false);
        expect(nodeC.getStatus().roles.payments.holder).toBe('node-a');
      } finally {
        await nodeC.dispose();
        dbC.close();
      }
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('split-brain heal against an older-version leader advances surviving leader fencing token above deposed token (both 5 vs 1 and 1 vs 1)', async () => {
    const clock = new FakeClusterClock(1_777_100_000_000);
    const surface = telegramSurface('bot-split-older');
    const sid = surfaceIdFor(surface);
    const sentA: ElectionMessage[] = [];
    const sentB: ElectionMessage[] = [];
    const persistedA: number[] = [];

    const nodeA = new ElectionNode({
      nodeId: 'node-a',
      version: '4.1.0',
      clock,
      send: (msg) => sentA.push(msg),
      onFencingTokenAdvance: (_s, tok) => persistedA.push(tok),
    });
    const nodeB = new ElectionNode({
      nodeId: 'node-b',
      version: '4.0.0',
      clock,
      initialFencingTokens: { [sid]: 4 },
      send: (msg) => sentB.push(msg),
    });
    const nodeC = new ElectionNode({
      nodeId: 'node-c',
      version: '4.0.0',
      clock,
      initialFencingTokens: { [sid]: 5 },
      send: () => {},
    });

    try {
      nodeA.registerGate({ id: 'g-a', surface, start: async () => {}, stop: async () => {} });
      nodeB.registerGate({ id: 'g-b', surface, start: async () => {}, stop: async () => {} });
      nodeC.registerGate({ id: 'g-c', surface, start: async () => {}, stop: async () => {} });

      // Partitioned: B (4.0.0) acquires S at fencingToken = 5; A (4.1.0) acquires S at fencingToken = 1
      nodeA.start();
      nodeB.start();
      clock.advance(10_000);
      await nodeA.waitUntilSettled();
      await nodeB.waitUntilSettled();
      expect(nodeA.holdsSurface(sid)).toBe(true);
      expect(nodeA.fencingTokenOf(sid)).toBe(1);
      expect(nodeB.holdsSurface(sid)).toBe(true);
      expect(nodeB.fencingTokenOf(sid)).toBe(5);

      // Partition heals: B sends announce(holding, 4.0.0, fencingToken: 5) to A
      sentA.length = 0;
      nodeA.handleMessage({
        type: 'announce',
        nodeId: 'node-b',
        version: '4.0.0',
        surfaceId: sid,
        holdings: 1,
        state: 'holding',
        fencingToken: 5,
      });
      await nodeA.waitUntilSettled();

      // Surviving newer-version leader A MUST bump strictly above 5 to 6 and broadcast it!
      expect(nodeA.holdsSurface(sid)).toBe(true);
      expect(nodeA.fencingTokenOf(sid)).toBe(6);
      expect(persistedA).toContain(6);
      const bumpedAnnounce = sentA.find((m) => m.type === 'announce' && m.fencingToken === 6);
      expect(bumpedAnnounce).toBeDefined();

      // Deliver A's bumped announce to B and C: B yields split-brain, both B and C accept 6 and fence 5
      nodeC.start();
      nodeB.handleMessage(bumpedAnnounce!);
      nodeC.handleMessage(bumpedAnnounce!);
      await nodeB.waitUntilSettled();
      await nodeC.waitUntilSettled();

      expect(nodeB.holdsSurface(sid)).toBe(false);
      expect(nodeB.validateFencingToken(sid, 6)).toBe(true);
      expect(nodeB.validateFencingToken(sid, 5)).toBe(false);
      expect(nodeC.validateFencingToken(sid, 6)).toBe(true);
      expect(nodeC.validateFencingToken(sid, 5)).toBe(false);
      expect(nodeA.validateFencingToken(sid, 5)).toBe(false);

      // Case 2: Equal-token split-brain (1 == 1) against older-version leader must bump to 2 to fence in-flight writes
      const eqSurface = telegramSurface('bot-split-eq');
      const eqSid = surfaceIdFor(eqSurface);
      const eqA = new ElectionNode({ nodeId: 'eq-a', version: '4.1.0', clock, send: () => {} });
      try {
        eqA.registerGate({ id: 'eq-g', surface: eqSurface, start: async () => {}, stop: async () => {} });
        eqA.start();
        clock.advance(10_000);
        await eqA.waitUntilSettled();
        expect(eqA.holdsSurface(eqSid)).toBe(true);
        expect(eqA.fencingTokenOf(eqSid)).toBe(1);

        eqA.handleMessage({
          type: 'announce',
          nodeId: 'eq-b',
          version: '4.0.0',
          surfaceId: eqSid,
          holdings: 1,
          state: 'holding',
          fencingToken: 1,
        });
        await eqA.waitUntilSettled();
        expect(eqA.holdsSurface(eqSid)).toBe(true);
        expect(eqA.fencingTokenOf(eqSid)).toBe(2);
        expect(eqA.validateFencingToken(eqSid, 1)).toBe(false);
        expect(eqA.validateFencingToken(eqSid, 2)).toBe(true);
      } finally {
        await eqA.stop();
      }
    } finally {
      await nodeA.stop();
      await nodeB.stop();
      await nodeC.stop();
    }
  });

  test('reconnecting peer > 1024 fencing tokens behind stays in standby, catches up cleanly, and preserves jump bounds afterwards', async () => {
    const clock = new FakeClusterClock(1_777_200_000_000);
    const surface = telegramSurface('bot-catchup-1026');
    const sid = surfaceIdFor(surface);
    const persistedA: number[] = [];

    // Node A previously participated and persisted highestSeenFencingToken = 1, then went offline while B reached 1026
    const nodeA = new ElectionNode({
      nodeId: 'node-a',
      version: '4.0.0',
      clock,
      initialFencingTokens: { [sid]: 1 },
      onFencingTokenAdvance: (_s, tok) => persistedA.push(tok),
      send: () => {},
    });

    try {
      nodeA.registerGate({ id: 'g-a', surface, start: async () => {}, stop: async () => {} });
      nodeA.start();

      // Receive B's holding heartbeat at fencingToken = 1026 (> 1 + MAX_FENCING_TOKEN_JUMP)
      nodeA.handleMessage({
        type: 'announce',
        nodeId: 'node-b',
        version: '4.0.0',
        surfaceId: sid,
        holdings: 1,
        state: 'holding',
        fencingToken: 1 + MAX_FENCING_TOKEN_JUMP + 1,
      });

      // Advance past contestWindowMs: A MUST stay in standby (zero dual-master!) and catch up baseline to 1026
      clock.advance(4_000);
      await nodeA.waitUntilSettled();
      expect(nodeA.holdsSurface(sid)).toBe(false);
      expect(nodeA.holderOf(sid)).toBe('node-b');
      expect(nodeA.getFencingTokens()[sid]).toBe(1026);
      expect(persistedA).toContain(1026);

      // Once caught up (hasObservedRemoteToken === true), a subsequent > 1024 jump MUST NOT advance fencing token,
      // YET MUST still keep the peer visible in tracker.peers so no split-brain occurs!
      nodeA.handleMessage({
        type: 'announce',
        nodeId: 'node-b',
        version: '4.0.0',
        surfaceId: sid,
        holdings: 1,
        state: 'holding',
        fencingToken: 1026 + MAX_FENCING_TOKEN_JUMP + 500,
      });
      clock.advance(4_000);
      await nodeA.waitUntilSettled();
      expect(nodeA.getFencingTokens()[sid]).toBe(1026);
      expect(nodeA.holdsSurface(sid)).toBe(false);
      expect(nodeA.holderOf(sid)).toBe('node-b');

      // When B cleanly yields, A promotes to holding with monotonic fencingToken = 1027 (> 1026)
      nodeA.handleMessage({
        type: 'yield',
        nodeId: 'node-b',
        version: '4.0.0',
        surfaceId: sid,
        reason: 'shutdown',
        fencingToken: 1026,
      });
      clock.advance(10_000);
      await nodeA.waitUntilSettled();
      expect(nodeA.holdsSurface(sid)).toBe(true);
      expect(nodeA.fencingTokenOf(sid)).toBe(1027);

      // Partitioned active holder receiving a > 1024 token announce from a higher-ranked holder MUST still resign (no early-return split-brain!)
      const higherPeerId =
        compareStableRank(
          { nodeId: 'peer-win', version: '4.1.0' },
          { nodeId: 'node-a', version: '4.0.0' },
          sid,
        ) < 0
          ? 'peer-win'
          : 'peer-win';
      nodeA.handleMessage({
        type: 'announce',
        nodeId: higherPeerId,
        version: '4.1.0',
        surfaceId: sid,
        holdings: 1,
        state: 'holding',
        fencingToken: MAX_FENCING_TOKEN,
      });
      await nodeA.waitUntilSettled();
      expect(nodeA.holdsSurface(sid)).toBe(false);
      // Token ceiling was NOT saturated despite resigning to higher-ranked holder
      expect(nodeA.getFencingTokens()[sid]).toBe(1027);
    } finally {
      await nodeA.stop();
    }
  });

  test('handlePeerAuthenticated synchronizes fencing-token baselines over WsMeshTransport without allowing active-holder saturation', async () => {
    const clock = new FakeClusterClock(1_777_250_000_000);
    const dbA = openMemDb();
    const dbB = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();
    const meshA = new WsMeshTransport(undefined, undefined, { nowFn: () => clock.now() });
    const meshB = new WsMeshTransport(undefined, undefined, { nowFn: () => clock.now() });

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      version: '4.0.0',
      clock,
      secretStore: storeA,
      transport: meshA,
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      version: '4.0.0',
      clock,
      secretStore: storeB,
      transport: meshB,
    });

    try {
      const paymentsSid = surfaceIdFor(clusterRoleSurface('payments'));
      const created = await nodeA.createGroup({ name: 'Fencing Sync WS Group' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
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

      // Seed persisted fencing token 2500 on A (and restart A so its ElectionNode loads 2500)
      // while B has persisted token 1.
      dbA
        .query(
          'INSERT INTO mod_cluster_fencing_tokens (surface_id, highest_token) VALUES (?, ?) ON CONFLICT(surface_id) DO UPDATE SET highest_token = excluded.highest_token',
        )
        .run(paymentsSid, 2500);
      dbB
        .query(
          'INSERT INTO mod_cluster_fencing_tokens (surface_id, highest_token) VALUES (?, ?) ON CONFLICT(surface_id) DO UPDATE SET highest_token = excluded.highest_token',
        )
        .run(paymentsSid, 1);

      await nodeA.dispose();
      await nodeB.dispose();

      const meshA2 = new WsMeshTransport(undefined, undefined, { nowFn: () => clock.now() });
      const meshB2 = new WsMeshTransport(undefined, undefined, { nowFn: () => clock.now() });
      const nodeA2 = new ClusterGroupRuntime({
        db: dbA,
        nodeId: 'node-a',
        version: '4.0.0',
        clock,
        secretStore: storeA,
        transport: meshA2,
      });
      const nodeB2 = new ClusterGroupRuntime({
        db: dbB,
        nodeId: 'node-b',
        version: '4.0.0',
        clock,
        secretStore: storeB,
        transport: meshB2,
      });
      try {
        const listenA = meshA2.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-a' });
        const bAuthedAtA = waitForPeerAuthenticated(meshA2, 'node-b');
        const aAuthedAtB = waitForPeerAuthenticated(meshB2, 'node-a');
        await meshB2.connectPeer({ peerId: 'node-a', url: listenA.url }, { localNodeId: 'node-b' });
        await Promise.all([bAuthedAtA, aAuthedAtB]);

        // Wait for the election.fencing.sync message to arrive on B over loopback WS
        const syncDelivered = await new Promise<boolean>((resolve) => {
          const check = (): boolean => {
            const snap = nodeB2.getStatus().elections.find((e) => e.surfaceId === paymentsSid);
            return (snap?.fencingToken ?? 0) >= 2500;
          };
          if (check()) {
            resolve(true);
            return;
          }
          const off = nodeB2.onEnvelope((env) => {
            if (env.kind === 'election.fencing.sync') {
              off();
              queueMicrotask(() => resolve(check()));
            }
          });
        });
        expect(syncDelivered).toBe(true);
        const bSnap = nodeB2.getStatus().elections.find((e) => e.surfaceId === paymentsSid);
        expect(bSnap?.fencingToken).toBeGreaterThanOrEqual(2500);
      } finally {
        await nodeA2.dispose();
        await nodeB2.dispose();
        meshA2.close();
        meshB2.close();
      }
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      meshA.close();
      meshB.close();
      dbA.close();
      dbB.close();
    }
  });

  test('compact key-epoch mode admits new member cleanly, joinFromAdmissionBundle succeeds, and admitting node restarts healthy', async () => {
    const clock = new FakeClusterClock(1_777_300_000_000);
    const mesh = new MemoryClusterMesh();
    const dbA = openMemDb();
    const dbB = openMemDb();
    const dbNew = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();
    const storeNew = createEphemeralClusterSecretStore();

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      version: '4.0.0',
      clock,
      secretStore: storeA,
      transport: mesh.attach('node-a'),
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      version: '4.0.0',
      clock,
      secretStore: storeB,
      transport: mesh.attach('node-b'),
    });
    const nodeNew = new ClusterGroupRuntime({
      db: dbNew,
      nodeId: 'node-new',
      version: '4.0.0',
      clock,
      secretStore: storeNew,
      transport: mesh.attach('node-new'),
    });
    let restartedA: ClusterGroupRuntime | null = null;

    try {
      const created = await nodeA.createGroup({ name: 'Compact Epoch Group' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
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

      // Seed enough active members via signed delta so fullEpochState exceeds MAX_AUTHORITY_ENTRY_STATE_BYTES - 1024 (15,360 bytes)
      // Each member contributes ~120 chars in recipientNodeIds + ~170 chars in recipientAgreementKeyDigests -> ~70 members > 16 KiB
      const sampleKeys = generateNodeKeyBundle();
      const bulkMembers: AuthorityEntry[] = [];
      for (let i = 0; i < 65; i += 1) {
        const memberId = `fleet_member_${String(i).padStart(3, '0')}_${'m'.repeat(110)}`;
        bulkMembers.push({
          kind: 'member',
          id: memberId,
          revision: 1,
          origin: 'node-b',
          state: {
            nodeId: memberId,
            label: `Fleet ${i}`,
            version: '4.0.0',
            identityPublicPem: sampleKeys.identityPublicPem,
            agreementPublicPem: sampleKeys.agreementPublicPem,
          },
        });
      }
      const bulkDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-b',
        senderIdentityPrivatePem: keysB.identityPrivatePem,
        entries: bulkMembers,
        issuedAt: clock.now(),
      });
      expect(nodeA.applySignedAuthorityDelta(bulkDelta).ok).toBe(true);

      // Rotate keys on A: must enter COMPACT key-epoch mode (omitting recipientNodeIds & recipientAgreementKeyDigests)
      const rotated = await nodeA.rotateKeys({ revokePrevious: true });
      const compactGen = rotated.keyGeneration;
      const compactEpochEntry =
        nodeA.getAuthorityDocument()!.entries[authorityEntryKey('key-epoch', String(compactGen))]!;
      expect(compactEpochEntry).toBeDefined();
      expect(compactEpochEntry.state.recipientNodeIds).toBeUndefined();
      expect(compactEpochEntry.state.recipientAgreementKeyDigests).toBeUndefined();
      expect(typeof compactEpochEntry.state.recipientAudienceDigest).toBe('string');
      expect(Buffer.byteLength(JSON.stringify(compactEpochEntry.state), 'utf8')).toBeLessThan(
        MAX_AUTHORITY_ENTRY_STATE_BYTES - 1024,
      );
      expect(nodeB.getStatus().keyGeneration).toBe(compactGen);

      // Admit a brand-new member while in compact key-epoch mode
      const keysNew = generateNodeKeyBundle();
      const admitNew = await nodeA.admitMember({
        candidateNodeId: 'node-new',
        candidateLabel: 'New Member',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysNew.identityPublicPem,
          agreementPublicPem: keysNew.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitNew.ok).toBe(true);
      if (!admitNew.ok) throw new Error(admitNew.reason);

      // Must have rotated cleanly to compactGen + 1 with updated recipientAudienceDigest
      const postAdmitGen = compactGen + 1;
      expect(nodeA.getStatus().keyGeneration).toBe(postAdmitGen);
      // Existing peer B converges cleanly to postAdmitGen with zero rotation storm!
      expect(nodeB.getStatus().keyGeneration).toBe(postAdmitGen);

      // New member joinFromAdmissionBundle MUST succeed!
      const joinRes = nodeNew.joinFromAdmissionBundle({
        nodeKeys: keysNew,
        bundle: admitNew.bundle,
      });
      expect(joinRes.ok).toBe(true);
      if (!joinRes.ok) throw new Error(joinRes.reason);
      expect(joinRes.keyGeneration).toBe(postAdmitGen);

      // Restarting the admitting node from persisted SQLite + vault MUST restore cleanly (NOT brick/quarantine!)
      await nodeA.dispose();
      restartedA = new ClusterGroupRuntime({
        db: dbA,
        nodeId: 'node-a',
        version: '4.0.0',
        clock,
        secretStore: storeA,
        transport: mesh.attach('node-a'),
      });
      expect(restartedA.getStatus().inGroup).toBe(true);
      expect(restartedA.getStatus().keyGeneration).toBe(postAdmitGen);
      expect(restartedA.getStatus().elections.length).toBeGreaterThan(0);

      // Replicated config continues working across all 3 nodes under the new compact epoch
      restartedA.setReplicatedConfig('automation.compactAdmitOk', 'yes');
      expect(nodeNew.getConfigReplica().entries['automation.compactAdmitOk']?.value).toBe('yes');
      expect(nodeB.getConfigReplica().entries['automation.compactAdmitOk']?.value).toBe('yes');
    } finally {
      await nodeA.dispose();
      if (restartedA) await restartedA.dispose();
      await nodeB.dispose();
      await nodeNew.dispose();
      dbA.close();
      dbB.close();
      dbNew.close();
    }
  });

  test('authority compaction horizon checks entry createdAt age, blocking >7d offline tombstone resurrection while preserving active & new entries', async () => {
    const t0 = 1_777_400_000_000;
    const clock = new FakeClusterClock(t0);
    const mesh = new MemoryClusterMesh();
    const dbA = openMemDb();
    const dbB = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      version: '4.0.0',
      clock,
      secretStore: storeA,
      transport: mesh.attach('node-a'),
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      version: '4.0.0',
      clock,
      secretStore: storeB,
      transport: mesh.attach('node-b'),
    });

    try {
      const created = await nodeA.createGroup({ name: 'Compaction Horizon Group' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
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

      // Day 0: Issue compactable entries (all 3 kinds) + one long-lived active entry + one non-compactable entry
      nodeA.mutateAuthority({
        action: 'issue',
        kind: 'budget-spend',
        id: '2026-q1',
        state: { cents: 1000 },
      });
      nodeA.mutateAuthority({
        action: 'issue',
        kind: 'occasion-state',
        id: 'occ-1',
        state: { status: 'pending' },
      });
      nodeA.mutateAuthority({
        action: 'issue',
        kind: 'job',
        id: 'job-old',
        state: { status: 'queued' },
      });
      nodeA.mutateAuthority({
        action: 'issue',
        kind: 'budget-spend',
        id: 'still-open',
        state: { cents: 250 },
      });
      expect(nodeB.getAuthorityDocument()!.entries['budget-spend:2026-q1']?.createdAt).toBe(t0);
      expect(nodeB.getAuthorityDocument()!.entries['occasion-state:occ-1']?.createdAt).toBe(t0);
      expect(nodeB.getAuthorityDocument()!.entries['job:job-old']?.createdAt).toBe(t0);

      // Partition B offline for 8 days
      mesh.setPartition('node-a', 'node-b', true);
      clock.advance(1_000);

      // Node A revokes the 3 compactable entries on Day 0 + 1s
      nodeA.mutateAuthority({ action: 'revoke', kind: 'budget-spend', id: '2026-q1', reason: 'settled' });
      nodeA.mutateAuthority({ action: 'revoke', kind: 'occasion-state', id: 'occ-1', reason: 'done' });
      nodeA.mutateAuthority({ action: 'revoke', kind: 'job', id: 'job-old', reason: 'completed' });

      // Advance 8 days (> DEFAULT_AUTHORITY_COMPACTION_RETENTION_MS = 7d) and trigger compaction on A
      clock.advanceWallOnly(DEFAULT_AUTHORITY_COMPACTION_RETENTION_MS + 24 * 60 * 60 * 1000);
      nodeA.mutateAuthority({
        action: 'issue',
        kind: 'job',
        id: 'day8-trigger',
        state: { fresh: true },
      });
      expect(nodeA.getAuthorityDocument()!.entries['budget-spend:2026-q1']).toBeUndefined();
      expect(nodeA.getAuthorityDocument()!.entries['occasion-state:occ-1']).toBeUndefined();
      expect(nodeA.getAuthorityDocument()!.entries['job:job-old']).toBeUndefined();

      // While offline on Day 8 + 30s, B mutates the stale entry (createdAt MUST remain immutable at t0!),
      // updates the long-lived active entry, issues a new post-horizon job, and issues a non-compactable device-token.
      clock.advance(30_000);
      nodeB.mutateAuthority({
        action: 'issue',
        kind: 'budget-spend',
        id: '2026-q1',
        state: { cents: 2000 },
      });
      expect(nodeB.getAuthorityDocument()!.entries['budget-spend:2026-q1']?.createdAt).toBe(t0);
      nodeB.mutateAuthority({
        action: 'issue',
        kind: 'budget-spend',
        id: 'still-open',
        state: { cents: 500 },
      });
      nodeB.mutateAuthority({
        action: 'issue',
        kind: 'job',
        id: 'day8-from-b',
        state: { from: 'b' },
      });
      nodeB.mutateAuthority({
        action: 'issue',
        kind: 'device-token',
        id: 'dt-offline',
        state: { label: 'Offline Phone' },
      });

      // Day 8 + 1m: Heal partition and send a freshly signed full delta from B (issuedAt = now > horizon) to A
      clock.advance(30_000);
      mesh.setPartition('node-a', 'node-b', false);
      const memberA = nodeA.listMembers().find((m) => m.nodeId === 'node-a')!;
      const reconnectDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-b',
        senderIdentityPrivatePem: keysB.identityPrivatePem,
        entries: Object.values(nodeB.getAuthorityDocument()!.entries),
        activeMembers: [{ nodeId: 'node-a', agreementPublicPem: memberA.agreementPublicPem }],
        issuedAt: clock.now(),
      });
      const applied = nodeA.applySignedAuthorityDelta(reconnectDelta);
      expect(applied.ok).toBe(true);

      // Compacted tombstones MUST NOT be resurrected on A!
      const docA = nodeA.getAuthorityDocument()!;
      expect(docA.entries['budget-spend:2026-q1']).toBeUndefined();
      expect(docA.entries['occasion-state:occ-1']).toBeUndefined();
      expect(docA.entries['job:job-old']).toBeUndefined();

      // Long-lived active entry, post-horizon new entry, and non-compactable entry MUST all merge cleanly!
      expect(docA.entries['budget-spend:still-open']?.state.cents).toBe(500);
      expect(docA.entries['job:day8-from-b']?.state.from).toBe('b');
      expect(docA.entries['device-token:dt-offline']?.state.label).toBe('Offline Phone');
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('authority entry createdAt enforces schema bounds, future skew rejection, earliest-wins CRDT merge, and legacy unstamped compaction protection', () => {
    const keysA = generateNodeKeyBundle();
    const keysB = generateNodeKeyBundle();
    const groupId = 'grp_created_at_invariants';
    const nowMs = 1_777_500_000_000;
    const horizon = nowMs - 60_000;

    let doc: AuthorityDocument = { groupId, entries: {} };
    doc = issueAuthorityEntry(doc, {
      kind: 'member',
      id: 'node-a',
      origin: 'node-a',
      state: {
        nodeId: 'node-a',
        identityPublicPem: keysA.identityPublicPem,
        agreementPublicPem: keysA.agreementPublicPem,
      },
    });
    doc = issueAuthorityEntry(doc, {
      kind: 'member',
      id: 'node-b',
      origin: 'node-a',
      state: {
        nodeId: 'node-b',
        identityPublicPem: keysB.identityPublicPem,
        agreementPublicPem: keysB.agreementPublicPem,
      },
    });

    // 1. Schema validation for createdAt
    expect(
      AuthorityEntrySchema.safeParse({
        kind: 'job',
        id: 'j1',
        revision: 1,
        origin: 'node-a',
        createdAt: nowMs,
        state: {},
      }).success,
    ).toBe(true);
    expect(
      AuthorityEntrySchema.safeParse({
        kind: 'job',
        id: 'j1',
        revision: 1,
        origin: 'node-a',
        createdAt: -1,
        state: {},
      }).success,
    ).toBe(false);

    // 2. Earliest-wins commutative/associative merge of createdAt prevents pushing createdAt forward
    const eEarly: AuthorityEntry = {
      kind: 'job',
      id: 'j-merge',
      revision: 1,
      origin: 'node-a',
      createdAt: 1000,
      state: { v: 1 },
    };
    const eLater: AuthorityEntry = {
      kind: 'job',
      id: 'j-merge',
      revision: 2,
      origin: 'node-b',
      createdAt: 9999,
      state: { v: 2 },
    };
    const mergedAB = mergeAuthorityEntry(eEarly, eLater);
    const mergedBA = mergeAuthorityEntry(eLater, eEarly);
    expect(mergedAB.createdAt).toBe(1000);
    expect(mergedBA.createdAt).toBe(1000);
    expect(mergedAB).toEqual(mergedBA);

    // 3. Legacy unstamped compactable entry (createdAt === undefined) is skipped when localCompactionHorizonMs > 0
    const legacyDelta = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: 'node-b',
      senderIdentityPrivatePem: keysB.identityPrivatePem,
      entries: [
        {
          kind: 'budget-spend',
          id: 'legacy-unstamped',
          revision: 1,
          origin: 'node-b',
          state: { cents: 50 },
        },
      ],
      issuedAt: nowMs,
    });
    const legacyRes = verifyAndApplyAuthorityDelta({
      doc,
      delta: legacyDelta,
      senderKeys: {
        identityPublicPem: keysB.identityPublicPem,
        agreementPublicPem: keysB.agreementPublicPem,
      },
      localNodeId: 'node-a',
      localAgreementPrivatePem: keysA.agreementPrivatePem,
      localCompactionHorizonMs: horizon,
      nowMs,
    });
    expect(legacyRes.ok).toBe(true);
    expect(legacyRes.doc.entries['budget-spend:legacy-unstamped']).toBeUndefined();
    expect(legacyRes.skippedCompactedKeys).toContain('budget-spend:legacy-unstamped');

    // 4. Future-skewed createdAt > nowMs + MAX_AUTHORITY_CLOCK_SKEW_MS is rejected fail-closed
    const futureCreatedDelta = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: 'node-b',
      senderIdentityPrivatePem: keysB.identityPrivatePem,
      entries: [
        {
          kind: 'job',
          id: 'future-job',
          revision: 1,
          origin: 'node-b',
          createdAt: nowMs + MAX_AUTHORITY_CLOCK_SKEW_MS + 10_000,
          state: {},
        },
      ],
      issuedAt: nowMs,
    });
    const futureRes = verifyAndApplyAuthorityDelta({
      doc,
      delta: futureCreatedDelta,
      senderKeys: {
        identityPublicPem: keysB.identityPublicPem,
        agreementPublicPem: keysB.agreementPublicPem,
      },
      localNodeId: 'node-a',
      localAgreementPrivatePem: keysA.agreementPrivatePem,
      localCompactionHorizonMs: horizon,
      nowMs,
    });
    expect(futureRes.ok).toBe(false);
    expect(futureRes.reason).toMatch(/future clock skew/i);
  });

  test('rolling upgrade over real loopback WsMeshTransport propagates upgraded member version on peer auth and yields cleanly', async () => {
    const clock = new FakeClusterClock(1_777_600_000_000);
    const dbA = openMemDb();
    const dbB = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();
    const meshA = new WsMeshTransport(undefined, undefined, { nowFn: () => clock.now() });
    const meshB = new WsMeshTransport(undefined, undefined, { nowFn: () => clock.now() });

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      version: '4.0.0',
      clock,
      secretStore: storeA,
      transport: meshA,
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      version: '4.0.0',
      clock,
      secretStore: storeB,
      transport: meshB,
    });

    try {
      const created = await nodeA.createGroup({ name: 'WS Rolling Upgrade' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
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

      // Restart node-b upgraded to 4.1.0 and connect over real loopback WsMeshTransport
      await nodeB.dispose();
      meshB.close();

      const meshB2 = new WsMeshTransport(undefined, undefined, { nowFn: () => clock.now() });
      const nodeB2 = new ClusterGroupRuntime({
        db: dbB,
        nodeId: 'node-b',
        version: '4.1.0',
        clock,
        secretStore: storeB,
        transport: meshB2,
      });
      try {
        const listenA = meshA.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-a' });
        const bAuthedAtA = waitForPeerAuthenticated(meshA, 'node-b');
        const aAuthedAtB = waitForPeerAuthenticated(meshB2, 'node-a');
        await meshB2.connectPeer({ peerId: 'node-a', url: listenA.url }, { localNodeId: 'node-b' });
        await Promise.all([bAuthedAtA, aAuthedAtB]);

        // Wait until A applies B's authority delta carrying version 4.1.0
        const versionSynced = await new Promise<boolean>((resolve) => {
          if (nodeA.listMembers().find((m) => m.nodeId === 'node-b')?.version === '4.1.0') {
            resolve(true);
            return;
          }
          const off = meshA.onMessage((from, raw) => {
            if (from === 'node-b' && raw.includes('authority.signed')) {
              queueMicrotask(() => {
                if (nodeA.listMembers().find((m) => m.nodeId === 'node-b')?.version === '4.1.0') {
                  off();
                  resolve(true);
                }
              });
            }
          });
        });
        expect(versionSynced).toBe(true);
        expect(nodeA.listMembers().find((m) => m.nodeId === 'node-b')?.version).toBe('4.1.0');
      } finally {
        await nodeB2.dispose();
        meshB2.close();
      }
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      meshA.close();
      meshB.close();
      dbA.close();
      dbB.close();
    }
  });
});
