import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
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
  MAX_ENVELOPE_BYTES,
  MemoryClusterMesh,
  providerSurface,
  sealReplicatedSecretForMembers,
  WsMeshTransport,
  type ClusterConsumerGate,
  type ClusterRoleName,
  type ClusterSecretStore,
  type ClusterTransport,
  type WsLikeSocket,
} from './index.ts';

function openMemDb(): Database {
  return new Database(':memory:');
}

function createFailSwitchSecretStore(base: ClusterSecretStore = createEphemeralClusterSecretStore()): {
  readonly store: ClusterSecretStore;
  setFailOnSet(fail: boolean): void;
} {
  let failOnSet = false;
  return {
    setFailOnSet(fail: boolean): void {
      failOnSet = fail;
    },
    store: {
      get: (key) => base.get(key),
      set: (key, value, scope) => {
        if (failOnSet) {
          throw new Error('Injected vault persistence failure');
        }
        base.set(key, value, scope);
      },
      delete: (key) => base.delete(key),
    },
  };
}

async function createTwoNodeCluster(clock: FakeClusterClock): Promise<{
  readonly mesh: MemoryClusterMesh;
  readonly dbA: Database;
  readonly dbB: Database;
  readonly storeA: ClusterSecretStore;
  readonly storeBControl: ReturnType<typeof createFailSwitchSecretStore>;
  readonly nodeA: ClusterGroupRuntime;
  readonly nodeB: ClusterGroupRuntime;
  readonly groupId: string;
  readonly joinKey: string;
  cleanup(): Promise<void>;
}> {
  const mesh = new MemoryClusterMesh();
  const dbA = openMemDb();
  const dbB = openMemDb();
  const storeA = createEphemeralClusterSecretStore();
  const storeBControl = createFailSwitchSecretStore();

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
    secretStore: storeBControl.store,
    transport: mesh.attach('node-b'),
  });

  const created = await nodeA.createGroup({ name: 'r24-cluster' });
  const keysB = generateNodeKeyBundle();
  const admitted = await nodeA.admitMember({
    candidateNodeId: 'node-b',
    candidateLabel: 'Node B',
    candidateVersion: '4.0.0',
    candidatePublicKeys: {
      identityPublicPem: keysB.identityPublicPem,
      agreementPublicPem: keysB.agreementPublicPem,
    },
    joinKey: created.joinKey,
  });
  if (!admitted.ok) {
    throw new Error(`Unexpected admit failure: ${admitted.reason}`);
  }
  const joined = nodeB.joinFromAdmissionBundle({
    nodeKeys: keysB,
    bundle: admitted.bundle,
  });
  if (!joined.ok) {
    throw new Error(`Unexpected join failure: ${joined.reason}`);
  }

  return {
    mesh,
    dbA,
    dbB,
    storeA,
    storeBControl,
    nodeA,
    nodeB,
    groupId: created.groupId,
    joinKey: created.joinKey,
    async cleanup(): Promise<void> {
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    },
  };
}

class FakeWsSocket implements WsLikeSocket {
  readyState: number;
  readonly sent: string[] = [];
  closeCalls = 0;
  private readonly handlers = new Map<string, Array<(ev: { readonly data?: unknown }) => void>>();

  constructor(initialReadyState = 0) {
    this.readyState = initialReadyState;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closeCalls += 1;
    this.readyState = 3;
  }

  addEventListener(type: string, listener: (ev: { readonly data?: unknown }) => void): void {
    const list = this.handlers.get(type) ?? [];
    list.push(listener);
    this.handlers.set(type, list);
  }

  emit(type: string, ev: { readonly data?: unknown } = {}): void {
    if (type === 'open') this.readyState = 1;
    if (type === 'close') this.readyState = 3;
    for (const fn of [...(this.handlers.get(type) ?? [])]) {
      fn(ev);
    }
  }
}

function waitForSocketOpen(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('WebSocket open failed')), { once: true });
  });
}

function waitForSocketMessage(ws: WebSocket): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    ws.addEventListener(
      'message',
      (ev) => {
        if (typeof ev.data === 'string') resolve(ev.data);
        else reject(new Error('Non-string WebSocket frame'));
      },
      { once: true },
    );
    ws.addEventListener('close', () => reject(new Error('Socket closed before message')), { once: true });
  });
}

function waitForSocketClose(ws: WebSocket): Promise<{ readonly code: number; readonly reason: string }> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve({ code: 1000, reason: '' });
  return new Promise((resolve) => {
    ws.addEventListener(
      'close',
      (ev) => resolve({ code: ev.code, reason: ev.reason }),
      { once: true },
    );
  });
}

describe('R24 Auditor 2A mesh-transport regressions (P1-1, P2-1..P2-6, P3 cleanup)', () => {
  describe('[P1-1] Fail-closed quarantine on non-eviction key-epoch revocation persistence failure', () => {
    test('vault persistence failure during non-eviction rotateKeys({ revokePrevious: true }) quarantines receiver fail-closed and recovers once storage returns', async () => {
      const clock = new FakeClusterClock(1_767_000_000_000);
      const fx = await createTwoNodeCluster(clock);
      try {
        // Capture node-a's gen-1 symmetric keyring BEFORE rotation so we can prove revoked gen-1 traffic is rejected
        const matA1 = JSON.parse(fx.storeA.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as {
          keyEpochs: Array<{ gen: number; keyBase64Url: string; createdAt: number }>;
        };
        const gen1Keyring = new ClusterKeyring(matA1.keyEpochs);

        // Let node-b win at least one role by partitioning it briefly? Simpler: partition node-a & node-b so node-b holds roles locally
        fx.mesh.setPartition('node-a', 'node-b', true);
        clock.advance(20_000);
        await fx.nodeB.waitUntilSettled();
        expect(fx.nodeB.roles.holds('payments')).toBe(true);

        const roleLossEvents: ClusterRoleName[] = [];
        for (const role of CLUSTER_ROLE_NAMES) {
          fx.nodeB.roles.onRoleChange(role, (held) => {
            if (!held) roleLossEvents.push(role);
          });
        }

        // Unpartition, fail node-b's vault persistence, and rotate keys on node-a with revokePrevious: true (NO member eviction!)
        fx.mesh.setPartition('node-a', 'node-b', false);
        const authDigestBefore = fx.nodeB.getStatus().authorityDigest;
        fx.storeBControl.setFailOnSet(true);

        const rotated = await fx.nodeA.rotateKeys({ revokePrevious: true });
        expect(rotated.keyGeneration).toBe(2);

        // Node B MUST have quarantined fail-closed:
        // 1. Authority was NOT advanced (so retry can succeed once storage recovers)
        expect(fx.nodeB.getStatus().authorityDigest).toBe(authDigestBefore);
        // 2. All held roles were released
        for (const role of CLUSTER_ROLE_NAMES) {
          expect(fx.nodeB.roles.holds(role)).toBe(false);
        }
        expect(roleLossEvents.length).toBeGreaterThanOrEqual(4);
        // 3. Local keyring is quarantined (cannot seal/send envelopes or replicate secrets or send snapshots)
        expect(() => fx.nodeB.sendEnvelope('ping', { ok: true })).toThrow(
          'ClusterKeyring has no active symmetric group key',
        );
        expect(() => fx.nodeB.replicateSecret('ANTHROPIC_API_KEY', 'sk-test-123')).toThrow(
          'ClusterKeyring has no active symmetric group key',
        );
        expect(fx.nodeB.sendConfigSnapshot()).toBe(0);

        // 4. Revoked gen-1 traffic MUST be rejected by quarantined node-b
        const rejBefore = fx.nodeB.getTelemetry().rejectedFrames;
        const staleEnv = gen1Keyring.seal({
          groupId: fx.groupId,
          senderId: 'node-a',
          kind: 'config.delta',
          payload: {
            entries: {
              'automation.staleGen1': {
                path: 'automation.staleGen1',
                revision: 1,
                origin: 'node-a',
                deleted: false,
                value: 'must-not-apply',
                updatedAt: clock.now(),
              },
            },
          },
          nowMs: clock.now(),
        });
        const rawA = fx.mesh.attach('node-a');
        rawA.send('node-b', JSON.stringify(staleEnv));
        expect(fx.nodeB.getTelemetry().rejectedFrames).toBeGreaterThan(rejBefore);
        expect(fx.nodeB.getConfigReplica().entries['automation.staleGen1']).toBeUndefined();

        // 5. Once vault storage recovers and the signed authority delta is re-applied, node-b cleanly advances to gen 2!
        fx.storeBControl.setFailOnSet(false);
        const retry = fx.nodeB.applySignedAuthorityDelta(rotated.authorityDelta);
        expect(retry.ok).toBe(true);
        expect(fx.nodeB.getStatus().keyGeneration).toBe(2);
        expect(() => fx.nodeB.sendEnvelope('ping', { recovered: true })).not.toThrow();
      } finally {
        await fx.cleanup();
      }
    });

    test('Step 2b grace-window epoch revocation persistence failure quarantines receiver fail-closed', async () => {
      const clock = new FakeClusterClock(1_767_010_000_000);
      const fx = await createTwoNodeCluster(clock);
      try {
        // Rotate gen 1 -> gen 2 WITHOUT revokePrevious so node-b keeps gen 1 as an active grace-window epoch!
        const rot2 = await fx.nodeA.rotateKeys({ revokePrevious: false });
        expect(rot2.keyGeneration).toBe(2);
        expect(fx.nodeB.getStatus().keyGeneration).toBe(2);

        // Craft a signed delta from node-a that corrupts key-epoch:1's keyCommitment (without explicitly revoking key-epoch:1)
        // so Step 2b revokes grace-window gen 1!
        const authA = fx.nodeA.getAuthorityDocument()!;
        const epoch1 = authA.entries[authorityEntryKey('key-epoch', '1')]!;
        const matA = JSON.parse(fx.storeA.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as {
          nodeKeys: { identityPrivatePem: string };
          keyEpochs: Array<{ gen: number; keyBase64Url: string }>;
        };
        const mutatedEpoch1 = {
          ...epoch1,
          revision: epoch1.revision + 1,
          state: {
            ...epoch1.state,
            keyCommitment: 'tampered-commitment-triggering-step-2b',
          },
        };
        const delta = buildSignedAuthorityDelta({
          groupId: fx.groupId,
          senderNodeId: 'node-a',
          senderIdentityPrivatePem: matA.nodeKeys.identityPrivatePem,
          entries: [mutatedEpoch1],
        });

        fx.storeBControl.setFailOnSet(true);
        const applied = fx.nodeB.applySignedAuthorityDelta(delta);
        expect(applied.ok).toBe(false);
        // Must quarantine fail-closed because Step 2b revoked unrevoked grace-window epoch 1!
        expect(() => fx.nodeB.sendEnvelope('ping', { ok: true })).toThrow(
          'ClusterKeyring has no active symmetric group key',
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  describe('[P2-1] Reentrant onEnvelope listener guard in handleIncomingRaw()', () => {
    test('listener calling leaveGroup(), dispose(), joinFromAdmissionBundle(), or forgetMember() aborts switch(env.kind)', async () => {
      const clock = new FakeClusterClock(1_767_020_000_000);

      // Case 1: listener calls forgetMember(env.senderId) -> config.delta from forgotten sender MUST NOT apply
      {
        const fx = await createTwoNodeCluster(clock);
        try {
          let secondListenerCalls = 0;
          fx.nodeB.onEnvelope((env) => {
            if (env.kind === 'config.delta') {
              fx.nodeB.forgetMember(env.senderId);
            }
          });
          fx.nodeB.onEnvelope(() => {
            secondListenerCalls += 1;
          });

          fx.nodeA.setReplicatedConfig('automation.afterForget', 'should-not-apply');
          expect(fx.nodeB.getConfigReplica().entries['automation.afterForget']).toBeUndefined();
          expect(secondListenerCalls).toBe(1);
        } finally {
          await fx.cleanup();
        }
      }

      // Case 2: listener calls leaveGroup() -> breaks listener loop and skips switch(env.kind)
      {
        const fx = await createTwoNodeCluster(clock);
        try {
          let secondListenerCalls = 0;
          let leavePromise: Promise<void> | null = null;
          fx.nodeB.onEnvelope((env) => {
            if (env.kind === 'config.delta') {
              leavePromise = fx.nodeB.leaveGroup();
            }
          });
          fx.nodeB.onEnvelope(() => {
            secondListenerCalls += 1;
          });

          fx.nodeA.setReplicatedConfig('automation.afterLeave', 'should-not-apply');
          if (leavePromise) await leavePromise;
          expect(secondListenerCalls).toBe(0);
          expect(fx.nodeB.getConfigReplica().entries['automation.afterLeave']).toBeUndefined();
        } finally {
          await fx.cleanup();
        }
      }

      // Case 3: listener calls dispose() -> breaks listener loop and skips switch(env.kind)
      {
        const fx = await createTwoNodeCluster(clock);
        try {
          let secondListenerCalls = 0;
          let disposePromise: Promise<void> | null = null;
          fx.nodeB.onEnvelope((env) => {
            if (env.kind === 'config.delta') {
              disposePromise = fx.nodeB.dispose();
            }
          });
          fx.nodeB.onEnvelope(() => {
            secondListenerCalls += 1;
          });

          fx.nodeA.setReplicatedConfig('automation.afterDispose', 'should-not-apply');
          if (disposePromise) await disposePromise;
          expect(secondListenerCalls).toBe(0);
          expect(fx.nodeB.getConfigReplica().entries['automation.afterDispose']).toBeUndefined();
        } finally {
          await fx.cleanup();
        }
      }

      // Case 4: listener switches node-b into a DIFFERENT group via joinFromAdmissionBundle() -> group 1 delta MUST NOT pollute group 2!
      {
        const fx = await createTwoNodeCluster(clock);
        const dbC = openMemDb();
        const storeC = createEphemeralClusterSecretStore();
        const nodeC = new ClusterGroupRuntime({ db: dbC, nodeId: 'node-c', clock, secretStore: storeC });
        try {
          const group2 = await nodeC.createGroup({ name: 'group-two' });
          const keysB2 = generateNodeKeyBundle();
          const admitB2 = await nodeC.admitMember({
            candidateNodeId: 'node-b',
            candidateLabel: 'Node B2',
            candidateVersion: '4.0.0',
            candidatePublicKeys: {
              identityPublicPem: keysB2.identityPublicPem,
              agreementPublicPem: keysB2.agreementPublicPem,
            },
            joinKey: group2.joinKey,
          });
          if (!admitB2.ok) throw new Error(admitB2.reason);

          let secondListenerCalls = 0;
          fx.nodeB.onEnvelope((env) => {
            if (env.kind === 'config.delta') {
              const joined = fx.nodeB.joinFromAdmissionBundle({ nodeKeys: keysB2, bundle: admitB2.bundle });
              expect(joined.ok).toBe(true);
            }
          });
          fx.nodeB.onEnvelope(() => {
            secondListenerCalls += 1;
          });

          fx.nodeA.setReplicatedConfig('automation.crossGroupLeak', 'must-not-leak');
          expect(secondListenerCalls).toBe(0);
          expect(fx.nodeB.getStatus().groupId).toBe(group2.groupId);
          expect(fx.nodeB.getConfigReplica().entries['automation.crossGroupLeak']).toBeUndefined();
        } finally {
          await nodeC.dispose();
          dbC.close();
          await fx.cleanup();
        }
      }
    });
  });

  describe('[P2-2] replicateSecret() active-key check + seal-before-persist-before-send', () => {
    test('rejects when keyring is quarantined (even with no transport), enforces MAX_ENVELOPE_BYTES before DB write, and does not send if SQLite fails', async () => {
      const clock = new FakeClusterClock(1_767_030_000_000);

      // 1. Oversized secret fails during keyring.seal() BEFORE persisting revision or sending
      {
        const db = openMemDb();
        const sent: string[] = [];
        const transport: ClusterTransport = {
          send: (_peer, raw) => sent.push(raw),
          onMessage: () => () => {},
          close: () => {},
        };
        const runtime = new ClusterGroupRuntime({
          db,
          nodeId: 'node-a',
          clock,
          secretStore: createEphemeralClusterSecretStore(),
          transport,
        });
        try {
          await runtime.createGroup({ name: 'secret-order' });
          sent.length = 0;
          const hugeSecret = 'x'.repeat(MAX_ENVELOPE_BYTES + 1024);
          expect(() => runtime.replicateSecret('ANTHROPIC_API_KEY', hugeSecret)).toThrow();
          expect(sent.length).toBe(0);
          const rows = db.query('SELECT * FROM mod_cluster_secret_revisions').all();
          expect(rows.length).toBe(0);

          // 2. SQLite persistence failure throws BEFORE transport.send()
          db.exec(`
            CREATE TRIGGER block_secret_rev_write
            BEFORE INSERT ON mod_cluster_secret_revisions
            BEGIN
              SELECT RAISE(ABORT, 'disk full');
            END;
          `);
          expect(() => runtime.replicateSecret('ANTHROPIC_API_KEY', 'sk-normal-val')).toThrow('disk full');
          expect(sent.length).toBe(0);

          // Drop trigger -> normal replicate succeeds and sends 1 envelope
          db.exec('DROP TRIGGER block_secret_rev_write;');
          const bundle = runtime.replicateSecret('ANTHROPIC_API_KEY', 'sk-normal-val');
          expect(bundle.secretKey).toBe('ANTHROPIC_API_KEY');
          expect(sent.length).toBe(1);
          const persisted = db
            .query<{ revision: number }, [string]>(
              'SELECT revision FROM mod_cluster_secret_revisions WHERE secret_key = ?',
            )
            .get('ANTHROPIC_API_KEY');
          expect(persisted?.revision).toBe(bundle.revision);
        } finally {
          await runtime.dispose();
          db.close();
        }
      }

      // 3. Quarantined node WITHOUT transport MUST still throw 'ClusterKeyring has no active symmetric group key'
      {
        const fx = await createTwoNodeCluster(clock);
        try {
          fx.storeBControl.setFailOnSet(true);
          await fx.nodeA.rotateKeys({ revokePrevious: true });
          fx.nodeB.detachTransport();
          expect(() => fx.nodeB.replicateSecret('OPENAI_API_KEY', 'sk-no-transport')).toThrow(
            'ClusterKeyring has no active symmetric group key',
          );
          const rows = fx.dbB.query('SELECT * FROM mod_cluster_secret_revisions').all();
          expect(rows.length).toBe(0);
        } finally {
          await fx.cleanup();
        }
      }
    });
  });

  describe('[P2-3] Announce onRoleChange(false) on group switch in joinFromAdmissionBundle() & initElection()', () => {
    test('joinFromAdmissionBundle() announces onRoleChange(false) for every previously held role before starting new group election', async () => {
      const clock = new FakeClusterClock(1_767_040_000_000);
      const dbA = openMemDb();
      const dbB = openMemDb();
      const nodeA = new ClusterGroupRuntime({
        db: dbA,
        nodeId: 'node-a',
        clock,
        secretStore: createEphemeralClusterSecretStore(),
      });
      const nodeB = new ClusterGroupRuntime({
        db: dbB,
        nodeId: 'node-b',
        clock,
        secretStore: createEphemeralClusterSecretStore(),
      });
      try {
        // Node B creates Group 1 and wins all 4 roles
        await nodeB.createGroup({ name: 'group-1' });
        clock.advance(20_000);
        await nodeB.waitUntilSettled();
        for (const role of CLUSTER_ROLE_NAMES) {
          expect(nodeB.roles.holds(role)).toBe(true);
        }

        // Node A creates Group 2 and admits Node B
        const g2 = await nodeA.createGroup({ name: 'group-2' });
        const keysB2 = generateNodeKeyBundle();
        const admit = await nodeA.admitMember({
          candidateNodeId: 'node-b',
          candidateLabel: 'Node B',
          candidateVersion: '4.0.0',
          candidatePublicKeys: {
            identityPublicPem: keysB2.identityPublicPem,
            agreementPublicPem: keysB2.agreementPublicPem,
          },
          joinKey: g2.joinKey,
        });
        if (!admit.ok) throw new Error(admit.reason);

        const roleEvents: Array<{ readonly role: ClusterRoleName; readonly held: boolean; readonly queryHolds: boolean }> = [];
        for (const role of CLUSTER_ROLE_NAMES) {
          nodeB.roles.onRoleChange(role, (held) => {
            roleEvents.push({ role, held, queryHolds: nodeB.roles.holds(role) });
          });
        }

        const joined = nodeB.joinFromAdmissionBundle({ nodeKeys: keysB2, bundle: admit.bundle });
        expect(joined.ok).toBe(true);

        // Every previously held role MUST have received exactly one `false` announcement with `holds() === false`
        const lossAnnouncements = roleEvents.filter((e) => !e.held);
        expect(lossAnnouncements.map((e) => e.role).sort()).toEqual([...CLUSTER_ROLE_NAMES].sort());
        for (const ev of lossAnnouncements) {
          expect(ev.queryHolds).toBe(false);
        }

        // Wait for deferred Group 2 election start, then advance clock to win roles -> should announce `true`
        await nodeB.waitUntilSettled();
        clock.advance(20_000);
        await nodeB.waitUntilSettled();
        const gainAnnouncements = roleEvents.filter((e) => e.held);
        expect(gainAnnouncements.map((e) => e.role).sort()).toEqual([...CLUSTER_ROLE_NAMES].sort());
      } finally {
        await nodeA.dispose();
        await nodeB.dispose();
        dbA.close();
        dbB.close();
      }
    });

    test('initElection() replacing an active election announces onRoleChange(false) for every previously held role', async () => {
      const clock = new FakeClusterClock(1_767_045_000_000);
      const db = openMemDb();
      const node = new ClusterGroupRuntime({
        db,
        nodeId: 'node-solo',
        clock,
        secretStore: createEphemeralClusterSecretStore(),
      });
      try {
        await node.createGroup({ name: 'reinit-roles' });
        clock.advance(20_000);
        await node.waitUntilSettled();
        for (const role of CLUSTER_ROLE_NAMES) {
          expect(node.roles.holds(role)).toBe(true);
        }

        const losses: ClusterRoleName[] = [];
        for (const role of CLUSTER_ROLE_NAMES) {
          node.roles.onRoleChange(role, (held) => {
            if (!held) losses.push(role);
          });
        }

        // Trigger internal initElection() directly to verify direct re-initialization path
        (node as unknown as { initElection: () => void }).initElection();
        expect(losses.sort()).toEqual([...CLUSTER_ROLE_NAMES].sort());
        await node.waitUntilSettled();
      } finally {
        await node.dispose();
        db.close();
      }
    });
  });

  describe('[P2-4] WsMeshTransport validation, IPv6, readyState 2/3, waitForOpenMs, preAuthTimeoutMs, DNS race', () => {
    test('listen() and connectPeer() enforce strict validateMeshNodeId, port bounds, and IPv6 formatting', async () => {
      const mesh = new WsMeshTransport();
      try {
        // Invalid listen ports
        for (const badPort of [-1, 65536, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
          expect(() => mesh.listen({ host: '127.0.0.1', port: badPort })).toThrow('Invalid cluster mesh listen port');
        }

        // Invalid listen localNodeId (including empty string, untrimmed, >128, *, @, prototype, non-string)
        const badNodeIds: unknown[] = [
          '',
          '   ',
          ' node-a',
          'node-a ',
          '\tnode-a',
          'a'.repeat(129),
          '*',
          '*@fp',
          'node@fp',
          '__proto__',
          'constructor',
          123,
          null,
        ];
        for (const badId of badNodeIds) {
          expect(() =>
            mesh.listen({ host: '127.0.0.1', port: 0, localNodeId: badId as string }),
          ).toThrow();
          await expect(
            mesh.connectPeer({ peerId: badId as string, url: 'ws://127.0.0.1:9999/mesh' }),
          ).rejects.toThrow();
          await expect(
            mesh.connectPeer(
              { peerId: 'valid-peer', url: 'ws://127.0.0.1:9999/mesh' },
              { localNodeId: badId as string },
            ),
          ).rejects.toThrow();
        }
      } finally {
        mesh.dispose();
      }

      // IPv6 host listen URL must not double-bracket
      const v6Mesh = new WsMeshTransport();
      try {
        let bound = false;
        try {
          const info = v6Mesh.listen({ host: '::1', port: 0, localNodeId: 'v6-node' });
          bound = true;
          expect(info.url).toBe(`ws://[::1]:${info.port}/mesh`);
          expect(info.url.includes('[[')).toBe(false);
        } catch {
          // If host environment lacks IPv6 loopback, skip bind assertion gracefully
          expect(bound).toBe(false);
        }
      } finally {
        v6Mesh.dispose();
      }
    });

    test('connectPeer() fails fast on readyState 2/3, clamps NaN/Infinity waitForOpenMs, and preAuthTimeoutMs rejects fractional < 1', async () => {
      // 1. readyState === 2 (CLOSING) and readyState === 3 (CLOSED) fail fast immediately
      for (const badState of [2, 3]) {
        const created: FakeWsSocket[] = [];
        const mesh = new WsMeshTransport(() => {
          const sock = new FakeWsSocket(badState);
          created.push(sock);
          return sock;
        });
        try {
          await expect(
            mesh.connectPeer({ peerId: 'dead-peer', url: 'ws://127.0.0.1:19999/mesh' }, { waitForOpenMs: 60_000 }),
          ).rejects.toThrow('WebSocket closed before opening');
          expect(created.length).toBe(1);
          expect(created[0]!.closeCalls).toBe(1);
          expect(mesh.outboundConnectionCount()).toBe(0);
        } finally {
          mesh.dispose();
        }
      }

      // 2. NaN / Infinity waitForOpenMs do NOT trigger immediate 0ms/1ms timeout
      for (const badWait of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 3_000_000_000]) {
        const sockets: FakeWsSocket[] = [];
        const mesh = new WsMeshTransport(() => {
          const sock = new FakeWsSocket(0);
          sockets.push(sock);
          return sock;
        });
        try {
          const connectP = mesh.connectPeer(
            { peerId: 'clamp-peer', url: 'ws://127.0.0.1:19998/mesh' },
            { waitForOpenMs: badWait },
          );
          await Promise.resolve();
          await Promise.resolve();
          expect(sockets.length).toBe(1);
          sockets[0]!.emit('open');
          await connectP;
          expect(mesh.outboundConnectionCount()).toBe(1);
        } finally {
          mesh.dispose();
        }
      }

      // 3. preAuthTimeoutMs in (0, 1) must fall back to DEFAULT_PRE_AUTH_TIMEOUT_MS (NOT floor to 0!)
      const clock = new FakeClusterClock(1_767_050_000_000);
      const fracMesh = new WsMeshTransport(undefined, undefined, {
        preAuthTimeoutMs: 0.5,
        nowFn: () => clock.now(),
      });
      let client: WebSocket | null = null;
      try {
        const info = fracMesh.listen({ host: '127.0.0.1', port: 0, localNodeId: 'frac-host' });
        client = new WebSocket(`${info.url}?peerId=slow-auth`);
        const challengeP = waitForSocketMessage(client);
        await waitForSocketOpen(client);
        await challengeP;
        // At now === connectedAt (0ms elapsed), socket MUST NOT be pruned (would have been pruned if floored to 0!)
        expect(fracMesh.pruneStaleUnauthenticatedSockets(clock.now())).toBe(0);
        expect(fracMesh.inboundConnectionCount()).toBe(1);
        // After 14_999ms still alive; at 15_000ms pruned!
        clock.advance(14_999);
        expect(fracMesh.pruneStaleUnauthenticatedSockets(clock.now())).toBe(0);
        clock.advance(1);
        expect(fracMesh.pruneStaleUnauthenticatedSockets(clock.now())).toBe(1);
      } finally {
        client?.close();
        fracMesh.dispose();
      }
    });

    test('connectPeer() aborts stale in-flight DNS lookups across revokeAllPeers(), revokePeerAuth(), disconnectPeer(), and newer connectPeer()', async () => {
      type Resolver = (addresses: ReadonlyArray<{ readonly address: string }>) => void;
      const pendingLookups: Resolver[] = [];
      let wsFactoryCalls = 0;
      const createdSockets: FakeWsSocket[] = [];
      const mesh = new WsMeshTransport(
        () => {
          wsFactoryCalls += 1;
          const sock = new FakeWsSocket(1);
          createdSockets.push(sock);
          return sock;
        },
        async () =>
          new Promise<ReadonlyArray<{ readonly address: string }>>((resolve) => {
            pendingLookups.push(resolve);
          }),
      );

      try {
        // 1. revokeAllPeers() while DNS in flight
        const p1 = mesh.connectPeer({ peerId: 'peer-1', url: 'ws://peer1.local:9001/mesh' });
        await Promise.resolve();
        expect(pendingLookups.length).toBe(1);
        mesh.revokeAllPeers();
        pendingLookups.shift()!([{ address: '127.0.0.1' }]);
        await expect(p1).rejects.toThrow('superseded or disconnected');
        expect(wsFactoryCalls).toBe(0);

        // 2. revokePeerAuth(peerId) while DNS in flight
        const p2 = mesh.connectPeer({ peerId: 'peer-2', url: 'ws://peer2.local:9002/mesh' });
        await Promise.resolve();
        expect(pendingLookups.length).toBe(1);
        mesh.revokePeerAuth('peer-2');
        pendingLookups.shift()!([{ address: '127.0.0.1' }]);
        await expect(p2).rejects.toThrow('superseded or disconnected');
        expect(wsFactoryCalls).toBe(0);

        // 3. disconnectPeer(peerId) while DNS in flight
        const p3 = mesh.connectPeer({ peerId: 'peer-3', url: 'ws://peer3.local:9003/mesh' });
        await Promise.resolve();
        expect(pendingLookups.length).toBe(1);
        mesh.disconnectPeer('peer-3');
        pendingLookups.shift()!([{ address: '127.0.0.1' }]);
        await expect(p3).rejects.toThrow('superseded or disconnected');
        expect(wsFactoryCalls).toBe(0);

        // 4. Newer connectPeer(samePeerId) supersedes older in-flight DNS; older MUST NOT clobber newer socket!
        const pOld = mesh.connectPeer({ peerId: 'peer-4', url: 'ws://peer4-old.local:9004/mesh' });
        await Promise.resolve();
        const pNew = mesh.connectPeer({ peerId: 'peer-4', url: 'ws://peer4-new.local:9005/mesh' });
        await Promise.resolve();
        expect(pendingLookups.length).toBe(2);

        // Resolve newer first -> connects cleanly
        const resolveOld = pendingLookups.shift()!;
        const resolveNew = pendingLookups.shift()!;
        resolveNew([{ address: '127.0.0.1' }]);
        await pNew;
        expect(wsFactoryCalls).toBe(1);
        expect(mesh.isOutboundPeer('peer-4')).toBe(true);

        // Resolve older second -> rejects and NEVER touches wsFactory or newer socket!
        resolveOld([{ address: '127.0.0.1' }]);
        await expect(pOld).rejects.toThrow('superseded or disconnected');
        expect(wsFactoryCalls).toBe(1);
        expect(createdSockets[0]!.closeCalls).toBe(0);
        expect(mesh.isOutboundPeer('peer-4')).toBe(true);
      } finally {
        mesh.dispose();
      }
    });
  });

  describe('[P2-5] Strict own-property allowlists, untrimmed fromPeerId, and config.secret origin check', () => {
    test('rejects extra own properties on authority.signed, mesh.challenge, and mesh.hello, untrimmed/invalid fromPeerId, and spoofed config.secret origin before decryption', async () => {
      const clock = new FakeClusterClock(1_767_060_000_000);
      const fx = await createTwoNodeCluster(clock);
      try {
        const rawA = fx.mesh.attach('node-a');
        const matA = JSON.parse(fx.storeA.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as {
          nodeKeys: { identityPrivatePem: string };
          keyEpochs: Array<{ gen: number; keyBase64Url: string; createdAt: number }>;
        };
        const keyringA = new ClusterKeyring(matA.keyEpochs);

        // 1. authority.signed with extra property (including __proto__ via JSON.parse) MUST be rejected
        const delta = buildSignedAuthorityDelta({
          groupId: fx.groupId,
          senderNodeId: 'node-a',
          senderIdentityPrivatePem: matA.nodeKeys.identityPrivatePem,
          entries: Object.values(fx.nodeA.getAuthorityDocument()!.entries),
        });
        const rej0 = fx.nodeB.getTelemetry().rejectedFrames;
        rawA.send('node-b', JSON.stringify({ kind: 'authority.signed', delta, smuggled: true }));
        expect(fx.nodeB.getTelemetry().rejectedFrames).toBe(rej0 + 1);
        expect(fx.nodeB.getTelemetry().lastRejectionReason).toContain('Unexpected property "smuggled"');

        rawA.send('node-b', `{"kind":"authority.signed","delta":${JSON.stringify(delta)},"__proto__":{}}`);
        expect(fx.nodeB.getTelemetry().rejectedFrames).toBe(rej0 + 2);
        expect(fx.nodeB.getTelemetry().lastRejectionReason).toContain('Unexpected property "__proto__"');

        // 2. mesh.challenge with extra property MUST be rejected (and NOT trigger mesh.auth)
        const authFramesSentByB: string[] = [];
        const offTapA = rawA.onMessage((_from, raw) => {
          if (raw.includes('mesh.auth')) authFramesSentByB.push(raw);
        });
        rawA.send('node-b', JSON.stringify({ kind: 'mesh.challenge', challenge: 'valid-challenge-1234', extra: 1 }));
        expect(fx.nodeB.getTelemetry().rejectedFrames).toBe(rej0 + 3);
        expect(fx.nodeB.getTelemetry().lastRejectionReason).toContain('Unexpected property "extra"');
        expect(authFramesSentByB.length).toBe(0);

        // 3. mesh.hello with extra property MUST increment rejectedFrames in handleIncomingRaw
        rawA.send('node-b', JSON.stringify({ kind: 'mesh.hello', injected: 'x' }));
        expect(fx.nodeB.getTelemetry().rejectedFrames).toBe(rej0 + 4);
        expect(fx.nodeB.getTelemetry().lastRejectionReason).toContain('Unexpected property "injected"');

        // 4. Untrimmed / reserved / prototype fromPeerId rejected on BOTH mesh.challenge and symmetric envelopes
        for (const badPeerId of [' node-a', 'node-a ', ' node-a ', '*', 'node-a@fp', '__proto__']) {
          const spoofTx = fx.mesh.attach(badPeerId);
          const beforeChallenge = fx.nodeB.getTelemetry().rejectedFrames;
          spoofTx.send('node-b', JSON.stringify({ kind: 'mesh.challenge', challenge: 'valid-challenge-5678' }));
          expect(fx.nodeB.getTelemetry().rejectedFrames).toBe(beforeChallenge + 1);
          expect(authFramesSentByB.length).toBe(0);

          const validEnvFromA = keyringA.seal({
            groupId: fx.groupId,
            senderId: 'node-a',
            kind: 'config.delta',
            payload: {
              entries: {
                'automation.untrimmedPeer': {
                  path: 'automation.untrimmedPeer',
                  revision: 1,
                  origin: 'node-a',
                  deleted: false,
                  value: 'blocked',
                  updatedAt: clock.now(),
                },
              },
            },
            nowMs: clock.now(),
          });
          const beforeEnv = fx.nodeB.getTelemetry().rejectedFrames;
          spoofTx.send('node-b', JSON.stringify(validEnvFromA));
          expect(fx.nodeB.getTelemetry().rejectedFrames).toBe(beforeEnv + 1);
          expect(fx.nodeB.getConfigReplica().entries['automation.untrimmedPeer']).toBeUndefined();
          spoofTx.close();
        }
        offTapA();

        // 5. config.secret with bundle.origin !== env.senderId rejected BEFORE openReplicatedSecretForMember
        //    (even when sealedByMember has NO entry for node-b!)
        const spoofedSecretBundle = sealReplicatedSecretForMembers({
          secretKey: 'ANTHROPIC_API_KEY',
          value: 'sk-spoof',
          revision: 99,
          origin: 'impersonated-node-c',
          members: [], // no recipient entry for node-b -> previously silently broke with 0 rejectedFrames!
        });
        const spoofedSecretEnv = keyringA.seal({
          groupId: fx.groupId,
          senderId: 'node-a',
          kind: 'config.secret',
          payload: spoofedSecretBundle,
          nowMs: clock.now(),
        });
        const beforeSecret = fx.nodeB.getTelemetry().rejectedFrames;
        rawA.send('node-b', JSON.stringify(spoofedSecretEnv));
        expect(fx.nodeB.getTelemetry().rejectedFrames).toBe(beforeSecret + 1);
        expect(fx.nodeB.getTelemetry().lastRejectionReason).toContain('spoofed origin');
      } finally {
        await fx.cleanup();
      }
    });

    test('WsMeshTransport.listen() rejects mesh.hello with extra properties pre-auth without replying and closes after 5 failures', async () => {
      const mesh = new WsMeshTransport();
      let client: WebSocket | null = null;
      try {
        mesh.setInboundAuthenticator(() => ({ authenticated: false, consumed: true }));
        const info = mesh.listen({ host: '127.0.0.1', port: 0, localNodeId: 'hello-host' });
        client = new WebSocket(`${info.url}?peerId=bad-hello`);
        const initialChallengeP = waitForSocketMessage(client);
        await waitForSocketOpen(client);
        const initialChallenge = JSON.parse(await initialChallengeP) as { kind: string };
        expect(initialChallenge.kind).toBe('mesh.challenge');

        const extraReplies: string[] = [];
        client.addEventListener('message', (ev) => {
          if (typeof ev.data === 'string') extraReplies.push(ev.data);
        });
        const closedP = waitForSocketClose(client);
        for (let i = 0; i < 5; i += 1) {
          client.send(JSON.stringify({ kind: 'mesh.hello', extra: i }));
        }
        const closeEv = await closedP;
        expect(closeEv.code).toBe(1008);
        expect(extraReplies).toEqual([]);
      } finally {
        client?.close();
        mesh.dispose();
      }
    });
  });

  describe('[P2-6] Listener error isolation & outbound per-iteration liveness in WsMeshTransport & MemoryClusterMesh', () => {
    test('WsMeshTransport.listen() isolates throwing inboundAuthenticator (fail-closed) and throwing listeners', async () => {
      // 1. Throwing inboundAuthenticator fails closed and closes after 5 failures
      {
        const mesh = new WsMeshTransport();
        let client: WebSocket | null = null;
        try {
          const delivered: string[] = [];
          mesh.setInboundAuthenticator(() => {
            throw new Error('authenticator crashed');
          });
          mesh.onMessage((_from, raw) => delivered.push(raw));
          const info = mesh.listen({ host: '127.0.0.1', port: 0, localNodeId: 'auth-crash-host' });
          client = new WebSocket(`${info.url}?peerId=probe`);
          const challengeP = waitForSocketMessage(client);
          await waitForSocketOpen(client);
          await challengeP;

          const closedP = waitForSocketClose(client);
          for (let i = 0; i < 5; i += 1) {
            client.send(JSON.stringify({ kind: 'mesh.auth', attempt: i }));
          }
          const closeEv = await closedP;
          expect(closeEv.code).toBe(1008);
          expect(delivered).toEqual([]);
          expect(mesh.authenticatedInboundCount()).toBe(0);
        } finally {
          client?.close();
          mesh.dispose();
        }
      }

      // 2. Throwing inbound message listener #1 does NOT prevent listener #2 from receiving frame
      {
        const mesh = new WsMeshTransport();
        let client: WebSocket | null = null;
        try {
          const receivedBySecond: Array<{ from: string; raw: string }> = [];
          let resolveSecond!: () => void;
          const secondDone = new Promise<void>((r) => {
            resolveSecond = r;
          });
          mesh.onMessage(() => {
            throw new Error('listener 1 blew up');
          });
          mesh.onMessage((from, raw) => {
            receivedBySecond.push({ from, raw });
            resolveSecond();
          });
          const info = mesh.listen({ host: '127.0.0.1', port: 0, localNodeId: 'iso-host' });
          client = new WebSocket(`${info.url}?peerId=sender-1`);
          const challengeP = waitForSocketMessage(client);
          await waitForSocketOpen(client);
          await challengeP;
          client.send('{"kind":"hello-inbound"}');
          await secondDone;
          expect(receivedBySecond).toEqual([{ from: 'sender-1', raw: '{"kind":"hello-inbound"}' }]);
        } finally {
          client?.close();
          mesh.dispose();
        }
      }
    });

    test('WsMeshTransport.connectPeer() isolates throwing listeners and re-checks liveness per listener iteration', async () => {
      const sockets: FakeWsSocket[] = [];
      const mesh = new WsMeshTransport(() => {
        const sock = new FakeWsSocket(1);
        sockets.push(sock);
        return sock;
      });
      try {
        await mesh.connectPeer({ peerId: 'peer-out', url: 'ws://127.0.0.1:19991/mesh' });
        const received: string[] = [];
        const off1 = mesh.onMessage(() => {
          throw new Error('outbound listener 1 crashed');
        });
        mesh.onMessage((_from, raw) => {
          received.push(raw);
        });
        sockets[0]!.emit('message', { data: '{"msg":"first"}' });
        expect(received).toEqual(['{"msg":"first"}']);
        off1();

        // Listener disconnecting peer MUST stop subsequent listeners from seeing the message
        const afterDisconnect: string[] = [];
        mesh.onMessage(() => {
          mesh.disconnectPeer('peer-out');
        });
        mesh.onMessage((_from, raw) => {
          afterDisconnect.push(raw);
        });
        sockets[0]!.emit('message', { data: '{"msg":"second"}' });
        expect(afterDisconnect).toEqual([]);
      } finally {
        mesh.dispose();
      }
    });

    test('MemoryClusterMesh.attach() enforces closed state, snapshots listeners, and isolates throwing listeners', () => {
      const mesh = new MemoryClusterMesh();
      const txA = mesh.attach('node-a');
      const txB = mesh.attach('node-b');
      const txC = mesh.attach('node-c');

      const receivedB: string[] = [];
      const receivedC: string[] = [];
      txB.onMessage(() => {
        throw new Error('B listener 1 exploded');
      });
      txB.onMessage((_from, raw) => receivedB.push(raw));
      txC.onMessage((_from, raw) => receivedC.push(raw));

      txA.send('*', 'frame-1');
      expect(receivedB).toEqual(['frame-1']);
      expect(receivedC).toEqual(['frame-1']);

      // Closing txA prevents subsequent sends AND onMessage registration
      txA.close();
      txA.send('*', 'frame-after-close');
      txA.send('node-b', 'targeted-after-close');
      expect(receivedB).toEqual(['frame-1']);
      expect(receivedC).toEqual(['frame-1']);

      const lateMessages: string[] = [];
      txA.onMessage((_from, raw) => lateMessages.push(raw));
      txB.send('node-a', 'cannot-deliver-to-closed');
      expect(lateMessages).toEqual([]);

      // Target listener closing target transport aborts delivery to subsequent target listeners
      const txD = mesh.attach('node-d');
      const secondOnD: string[] = [];
      txD.onMessage(() => {
        txD.close();
      });
      txD.onMessage((_from, raw) => secondOnD.push(raw));
      txB.send('node-d', 'close-mid-delivery');
      expect(secondOnD).toEqual([]);

      txB.close();
      txC.close();
    });
  });

  describe('[Cleanup / Hygiene] Constructor rollback, dispose() isolation, admitMember(), forgetMember(), sendConfigSnapshot(), leaveGroup() coalescing', () => {
    test('constructor failure cleans up restored election timers and does not leak', async () => {
      const clock = new FakeClusterClock(1_767_070_000_000);
      const db = openMemDb();
      const store = createEphemeralClusterSecretStore();
      const original = new ClusterGroupRuntime({ db, nodeId: 'node-ctor', clock, secretStore: store });
      await original.createGroup({ name: 'persisted-group' });
      await original.dispose();
      expect(clock.pendingTimers()).toBe(0);

      const brokenTransport: ClusterTransport = {
        send: () => {},
        setInboundAuthenticator: () => {},
        onMessage: () => {
          throw new Error('transport attach failed');
        },
        close: () => {},
      };
      expect(
        () =>
          new ClusterGroupRuntime({
            db,
            nodeId: 'node-ctor',
            clock,
            secretStore: store,
            transport: brokenTransport,
          }),
      ).toThrow('transport attach failed');
      // Restored ElectionNode timer MUST have been disposed synchronously during constructor catch!
      expect(clock.pendingTimers()).toBe(0);
      db.close();
    });

    test('dispose() isolates throwing setInboundAuthenticator(null) and unsubscribe() so ElectionNode.stop() always runs', async () => {
      const clock = new FakeClusterClock(1_767_075_000_000);
      const db = openMemDb();
      let gateStopped = false;
      const transport: ClusterTransport = {
        send: () => {},
        setInboundAuthenticator: (auth) => {
          if (auth === null) throw new Error('auth clear boom');
        },
        onMessage: () => () => {
          throw new Error('unsubscribe boom');
        },
        close: () => {},
      };
      const runtime = new ClusterGroupRuntime({
        db,
        nodeId: 'node-disp',
        clock,
        secretStore: createEphemeralClusterSecretStore(),
        transport,
      });
      const gate: ClusterConsumerGate = {
        id: 'custom-dispose-gate',
        surface: providerSurface('custom', 'dispose-test'),
        start: async () => {},
        stop: async () => {
          gateStopped = true;
        },
      };
      runtime.registerGate(gate);
      await runtime.createGroup({ name: 'disp-group' });
      clock.advance(20_000);
      await runtime.waitUntilSettled();
      expect(clock.pendingTimers()).toBeGreaterThan(0);

      await runtime.dispose();
      expect(gateStopped).toBe(true);
      expect(clock.pendingTimers()).toBe(0);
      db.close();
    });

    test('admitMember() rejects non-string joinKey as BAD_JOIN_KEY and bounds admissionFailures to 1024 entries with expiry pruning', async () => {
      const clock = new FakeClusterClock(1_767_080_000_000);
      const db = openMemDb();
      const runtime = new ClusterGroupRuntime({
        db,
        nodeId: 'host-admit',
        clock,
        secretStore: createEphemeralClusterSecretStore(),
      });
      try {
        await runtime.createGroup({ name: 'admit-bounds' });
        const keys = generateNodeKeyBundle();

        // Non-string joinKey MUST return BAD_JOIN_KEY without throwing
        for (const badKey of [null, undefined, 12345, { key: 'x' }]) {
          const res = await runtime.admitMember({
            candidateNodeId: 'cand-nonstring',
            candidateLabel: 'Cand',
            candidateVersion: '4.0.0',
            candidatePublicKeys: {
              identityPublicPem: keys.identityPublicPem,
              agreementPublicPem: keys.agreementPublicPem,
            },
            joinKey: badKey as unknown as string,
          });
          expect(res.ok).toBe(false);
          if (!res.ok) expect(res.code).toBe('BAD_JOIN_KEY');
        }

        // Seed 1024 entries in admissionFailures directly to test FIFO eviction & expiry pruning without running 1025 scrypt calls
        const internalMap = (runtime as unknown as { admissionFailures: Map<string, number[]> }).admissionFailures;
        const t0 = clock.now();
        for (let i = 0; i < 1024; i += 1) {
          internalMap.set(`stale-${i}`, [t0]);
        }
        expect(internalMap.size).toBe(1024);

        // Within window: 1025th distinct failure evicts oldest ('stale-0') FIFO and caps size at 1024
        const bad1 = await runtime.admitMember({
          candidateNodeId: 'fresh-1025',
          candidateLabel: 'Fresh',
          candidateVersion: '4.0.0',
          candidatePublicKeys: {
            identityPublicPem: keys.identityPublicPem,
            agreementPublicPem: keys.agreementPublicPem,
          },
          joinKey: 'wrong-key-1',
        });
        expect(bad1.ok).toBe(false);
        expect(internalMap.size).toBe(1024);
        expect(internalMap.has('stale-0')).toBe(false);
        expect(internalMap.has('fresh-1025')).toBe(true);

        // Advance clock past ADMISSION_WINDOW_MS (60_000ms) -> expired entries are pruned!
        clock.advance(65_000);
        const bad2 = await runtime.admitMember({
          candidateNodeId: 'after-expiry',
          candidateLabel: 'After Expiry',
          candidateVersion: '4.0.0',
          candidatePublicKeys: {
            identityPublicPem: keys.identityPublicPem,
            agreementPublicPem: keys.agreementPublicPem,
          },
          joinKey: 'wrong-key-2',
        });
        expect(bad2.ok).toBe(false);
        expect(internalMap.size).toBe(1);
        expect(internalMap.has('after-expiry')).toBe(true);
      } finally {
        await runtime.dispose();
        db.close();
      }
    });

    test('forgetMember() rejects trailing @, whitespace-padded @ segments, multiple @, and prototype logical prefix', async () => {
      const clock = new FakeClusterClock(1_767_085_000_000);
      const db = openMemDb();
      const runtime = new ClusterGroupRuntime({
        db,
        nodeId: 'host-forget',
        clock,
        secretStore: createEphemeralClusterSecretStore(),
      });
      try {
        await runtime.createGroup({ name: 'forget-validation' });
        for (const badTarget of [
          'node-b@',
          'node-b @fp1',
          'node-b@ fp1',
          'node-b@fp1@extra',
          '__proto__@fp1',
          'constructor@fp1',
          '@fp1',
          '*@fp1',
        ]) {
          const res = runtime.forgetMember(badTarget);
          expect(res.ok).toBe(false);
          expect(res.reason).toBe('Invalid targetNodeId');
        }
      } finally {
        await runtime.dispose();
        db.close();
      }
    });

    test('sendConfigSnapshot() returns 0 when no transport is attached or keyring is quarantined', async () => {
      const clock = new FakeClusterClock(1_767_090_000_000);
      const db = openMemDb();
      const runtime = new ClusterGroupRuntime({
        db,
        nodeId: 'node-snap',
        clock,
        secretStore: createEphemeralClusterSecretStore(),
      });
      try {
        await runtime.createGroup({ name: 'snap-zero' });
        runtime.setReplicatedConfig('automation.k', 'v');
        // No transport attached -> MUST return 0!
        expect(runtime.sendConfigSnapshot()).toBe(0);

        const sent: string[] = [];
        runtime.attachTransport({
          send: (_peer, raw) => sent.push(raw),
          onMessage: () => () => {},
          close: () => {},
        });
        sent.length = 0;
        const count = runtime.sendConfigSnapshot();
        expect(count).toBeGreaterThanOrEqual(1);
        expect(sent.length).toBe(count);
      } finally {
        await runtime.dispose();
        db.close();
      }
    });

    test('concurrent leaveGroup() calls coalesce onto one pendingLeavePromise and concurrent createGroup() rejects while create transition is in flight', async () => {
      const clock = new FakeClusterClock(1_767_095_000_000);
      const db = openMemDb();
      const store = createEphemeralClusterSecretStore();
      const runtime = new ClusterGroupRuntime({
        db,
        nodeId: 'node-leave',
        clock,
        secretStore: store,
      });
      try {
        let releaseGateStop: (() => void) | null = null;
        let onStopEntered: (() => void) | null = null;
        let blockStops = true;
        const slowGate: ClusterConsumerGate = {
          id: 'slow-drain-gate',
          surface: providerSurface('custom', 'slow-drain'),
          start: async () => {},
          stop: () => {
            if (!blockStops) return Promise.resolve();
            return new Promise<void>((resolve) => {
              onStopEntered?.();
              releaseGateStop = resolve;
            });
          },
        };
        runtime.registerGate(slowGate);
        await runtime.createGroup({ name: 'leave-coalesce' });
        clock.advance(20_000);
        await runtime.waitUntilSettled();

        const leaveStopEntered = new Promise<void>((resolve) => {
          onStopEntered = resolve;
        });
        let p1Settled = false;
        let p2Settled = false;
        const p1 = runtime.leaveGroup().then(() => {
          p1Settled = true;
        });
        const p2 = runtime.leaveGroup().then(() => {
          p2Settled = true;
        });

        await leaveStopEntered;
        await Promise.resolve();
        // Neither concurrent caller may settle prematurely before drain + state wipe finishes!
        expect(p1Settled).toBe(false);
        expect(p2Settled).toBe(false);

        // Release gate drain -> BOTH concurrent leaveGroup() calls complete and state is wiped
        releaseGateStop!();
        releaseGateStop = null;
        await Promise.all([p1, p2]);
        expect(p1Settled).toBe(true);
        expect(p2Settled).toBe(true);
        expect(runtime.getStatus().inGroup).toBe(false);
        expect(store.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)).toBeNull();

        // After leave finishes, createGroup() succeeds cleanly and holds the gate again
        const created = await runtime.createGroup({ name: 'post-leave-fresh' });
        expect(created.name).toBe('post-leave-fresh');
        expect(runtime.getStatus().inGroup).toBe(true);
        clock.advance(20_000);
        await runtime.waitUntilSettled();

        // Now start a second createGroup() that pauses inside slowGate.stop() -> a racing third createGroup()
        // MUST reject immediately with 'Cluster group transition is already in flight'!
        const createStopEntered = new Promise<void>((resolve) => {
          onStopEntered = resolve;
        });
        const create2 = runtime.createGroup({ name: 'group-two' });
        await createStopEntered;
        await expect(runtime.createGroup({ name: 'racing-create-three' })).rejects.toThrow(
          'Cluster group transition is already in flight',
        );
        releaseGateStop!();
        releaseGateStop = null;
        const res2 = await create2;
        expect(res2.name).toBe('group-two');
        blockStops = false;
      } finally {
        await runtime.dispose();
        db.close();
      }
    });
  });
});
