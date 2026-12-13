import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  authorityEntryKey,
  breakVectorTie,
  buildSignedAuthorityDelta,
  canonicalJson,
  classifyConfigPath,
  ClusterGroupRuntime,
  ClusterService,
  compareVectorClocks,
  createClusterModule,
  createEphemeralClusterSecretStore,
  ElectionNode,
  FakeClusterClock,
  generateNodeKeyBundle,
  isValidAuthorityEntry,
  isValidEd25519PublicPem,
  isValidX25519PublicPem,
  MemoryClusterMesh,
  mergeConfigReplica,
  mergeVectorClocks,
  signWithIdentity,
  telegramSurface,
  VectorClockTracker,
  WsMeshTransport,
  type ClusterConsumerGate,
  type ClusterEnvelope,
  type ElectionMessage,
} from './index.ts';
import type { EventEnvelope, ModuleContext, RpcMethodRegistration } from '@goodvibes/contracts';

/** Build a valid SPKI X25519 PEM wrapping an arbitrary 32-byte raw u-coordinate (e.g. RFC 7748 low-order point). */
function buildRawX25519SpkiPem(raw32Hex: string): string {
  const spkiPrefix = Buffer.from('302a300506032b656e032100', 'hex');
  const raw = Buffer.from(raw32Hex, 'hex');
  if (raw.length !== 32) throw new Error('Expected 32-byte hex string');
  const der = Buffer.concat([spkiPrefix, raw]);
  return `-----BEGIN PUBLIC KEY-----\n${der.toString('base64')}\n-----END PUBLIC KEY-----\n`;
}

function waitForPeerAuthenticated(mesh: WsMeshTransport, expectedPeerId: string): Promise<void> {
  if (mesh.authenticatedPeerIds().includes(expectedPeerId)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const off = mesh.onPeerAuthenticated((peerId) => {
      if (peerId === expectedPeerId) {
        off();
        resolve();
      }
    });
  });
}

function waitForEnvelope(
  runtime: ClusterGroupRuntime,
  predicate: (env: ClusterEnvelope) => boolean,
): Promise<ClusterEnvelope> {
  return new Promise<ClusterEnvelope>((resolve) => {
    const off = runtime.onEnvelope((env) => {
      if (predicate(env)) {
        off();
        resolve(env);
      }
    });
  });
}

describe('mod-cluster Milestone J R6 Burn-Down regression suite', () => {
  test('[P1-1] isValidEd25519PublicPem/isValidX25519PublicPem, atomic admitMember validation, peer-delta DoS protection & NodePublicKeysSchema', async () => {
    const validKeys = generateNodeKeyBundle();
    const zeroX25519Pem = buildRawX25519SpkiPem('00'.repeat(32));
    const oneX25519Pem = buildRawX25519SpkiPem(`01${'00'.repeat(31)}`);
    const order8X25519Pem = buildRawX25519SpkiPem(
      'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
    );
    const pMinusOneX25519Pem = buildRawX25519SpkiPem(`ec${'ff'.repeat(30)}7f`);

    // Direct validator checks: valid keys pass; wrong curve, private PEM, garbage, and RFC 7748 low-order points fail
    expect(isValidEd25519PublicPem(validKeys.identityPublicPem)).toBe(true);
    expect(isValidX25519PublicPem(validKeys.agreementPublicPem)).toBe(true);
    expect(isValidEd25519PublicPem(validKeys.agreementPublicPem)).toBe(false);
    expect(isValidX25519PublicPem(validKeys.identityPublicPem)).toBe(false);
    expect(isValidEd25519PublicPem(validKeys.identityPrivatePem)).toBe(false);
    expect(isValidX25519PublicPem(validKeys.agreementPrivatePem)).toBe(false);
    expect(isValidEd25519PublicPem('not-a-pem')).toBe(false);
    expect(isValidX25519PublicPem('not-a-pem')).toBe(false);
    expect(isValidX25519PublicPem(zeroX25519Pem)).toBe(false);
    expect(isValidX25519PublicPem(oneX25519Pem)).toBe(false);
    expect(isValidX25519PublicPem(order8X25519Pem)).toBe(false);
    expect(isValidX25519PublicPem(pMinusOneX25519Pem)).toBe(false);

    const clock = new FakeClusterClock(1_765_000_000_000);
    const db = new Database(':memory:');
    const runtime = new ClusterGroupRuntime({
      db,
      nodeId: 'node-a',
      label: 'Alpha',
      version: '4.0.0',
      secretStore: createEphemeralClusterSecretStore(),
      clock,
    });

    const rpcDb = new Database(':memory:');
    const rpcs = new Map<string, RpcMethodRegistration>();
    const mod = createClusterModule(rpcDb, { nodeId: 'node-a', clock });
    const ctx: ModuleContext = {
      registerRpc: (reg) => {
        rpcs.set(reg.method, reg as RpcMethodRegistration);
      },
      publishEvent: () => ({ seq: 1, ts: clock.now(), event: { type: 'settings.updated' } }) as unknown as EventEnvelope,
    };
    void mod.setup(ctx);

    try {
      const created = await runtime.createGroup({ name: 'Key Validation Group' });
      const digestBefore = runtime.getStatus().authorityDigest;

      const badKeyPairs = [
        { identityPublicPem: 'garbage', agreementPublicPem: validKeys.agreementPublicPem },
        { identityPublicPem: validKeys.identityPublicPem, agreementPublicPem: 'garbage' },
        { identityPublicPem: validKeys.agreementPublicPem, agreementPublicPem: validKeys.identityPublicPem },
        { identityPublicPem: validKeys.identityPrivatePem, agreementPublicPem: validKeys.agreementPublicPem },
        { identityPublicPem: validKeys.identityPublicPem, agreementPublicPem: zeroX25519Pem },
        { identityPublicPem: validKeys.identityPublicPem, agreementPublicPem: order8X25519Pem },
      ];

      for (let i = 0; i < badKeyPairs.length; i += 1) {
        const res = await runtime.admitMember({
          candidateNodeId: `bad-candidate-${i}`,
          candidateLabel: 'Bad',
          candidateVersion: '4.0.0',
          candidatePublicKeys: badKeyPairs[i]!,
          joinKey: created.joinKey,
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.code).toBe('INVALID_CANDIDATE_KEYS');
        }
      }

      // Authority and SQLite MUST remain completely untouched after every invalid admission attempt!
      expect(runtime.getStatus().authorityDigest).toBe(digestBefore);
      expect(runtime.listMembers().map((m) => m.nodeId)).toEqual(['node-a']);

      // Subsequent legitimate admission and key rotation succeed without bricking sealing
      const goodKeys = generateNodeKeyBundle();
      const goodAdmit = await runtime.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'Beta',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: goodKeys.identityPublicPem,
          agreementPublicPem: goodKeys.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(goodAdmit.ok).toBe(true);

      // Peer-delta sibling: isValidAuthorityEntry rejects active member entries with low-order/garbage/missing keys
      expect(
        isValidAuthorityEntry({
          kind: 'member',
          id: 'evil',
          revision: 1,
          origin: 'node-b',
          state: {
            nodeId: 'evil',
            identityPublicPem: validKeys.identityPublicPem,
            agreementPublicPem: zeroX25519Pem,
          },
        }),
      ).toBe(false);
      expect(
        isValidAuthorityEntry({
          kind: 'member',
          id: 'evil-missing',
          revision: 1,
          origin: 'node-b',
          state: { nodeId: 'evil-missing' },
        }),
      ).toBe(false);

      // Malicious peer delta attempting to inject an active member with a low-order X25519 key MUST be rejected
      const peerDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-b',
        senderIdentityPrivatePem: goodKeys.identityPrivatePem,
        entries: [
          {
            kind: 'member',
            id: 'node-evil',
            revision: 1,
            origin: 'node-b',
            state: {
              nodeId: 'node-evil',
              identityPublicPem: validKeys.identityPublicPem,
              agreementPublicPem: order8X25519Pem,
            },
          },
        ],
      });
      const applyRes = runtime.applySignedAuthorityDelta(peerDelta);
      expect(applyRes.ok).toBe(false);
      expect(runtime.listMembers().map((m) => m.nodeId)).toEqual(['node-a', 'node-b']);

      // NodePublicKeysSchema in cluster.group.admit rejects garbage/swapped/low-order keys
      const admitSchema = rpcs.get('cluster.group.admit')!.inputSchema!;
      for (const badKeys of badKeyPairs) {
        expect(
          admitSchema.safeParse({
            candidateNodeId: 'node-c',
            candidateLabel: 'C',
            candidateVersion: '4.0.0',
            candidatePublicKeys: badKeys,
            joinKey: created.joinKey,
          }).success,
        ).toBe(false);
      }
      expect(
        admitSchema.safeParse({
          candidateNodeId: 'node-c',
          candidateLabel: 'C',
          candidateVersion: '4.0.0',
          candidatePublicKeys: {
            identityPublicPem: validKeys.identityPublicPem,
            agreementPublicPem: validKeys.agreementPublicPem,
          },
          joinKey: created.joinKey,
        }).success,
      ).toBe(true);

      // Defense-in-depth: even if a corrupt member entry existed in persisted SQLite, rotateKeys still seals cleanly
      db.query('INSERT INTO mod_cluster_authority (entry_key, entry_json) VALUES (?, ?)').run(
        'member:corrupt-node',
        JSON.stringify({
          kind: 'member',
          id: 'corrupt-node',
          revision: 1,
          origin: 'node-a',
          state: { nodeId: 'corrupt-node', identityPublicPem: 'corrupt', agreementPublicPem: zeroX25519Pem },
        }),
      );
      const restarted = new ClusterGroupRuntime({
        db,
        nodeId: 'node-a',
        secretStore: runtime['secretStore'],
        clock,
      });
      try {
        const rotated = await restarted.rotateKeys();
        expect(rotated.keyGeneration).toBe(2);
      } finally {
        await restarted.dispose();
      }
    } finally {
      await mod.dispose?.();
      await runtime.dispose();
      rpcDb.close();
      db.close();
    }
  });

  test('[P1-2] forgetMember, cluster.group.forget, and ClusterGroupRuntime constructor enforce length & prototype-key bounds', async () => {
    const clock = new FakeClusterClock(1_765_100_000_000);
    const db = new Database(':memory:');
    const rpcDb = new Database(':memory:');
    const rpcs = new Map<string, RpcMethodRegistration>();
    const mod = createClusterModule(rpcDb, { nodeId: 'node-a', clock });
    const ctx: ModuleContext = {
      registerRpc: (reg) => {
        rpcs.set(reg.method, reg as RpcMethodRegistration);
      },
      publishEvent: () => ({ seq: 1, ts: clock.now(), event: { type: 'settings.updated' } }) as unknown as EventEnvelope,
    };
    void mod.setup(ctx);

    const runtime = new ClusterGroupRuntime({
      db,
      nodeId: 'node-a',
      secretStore: createEphemeralClusterSecretStore(),
      clock,
    });

    const badCtorDb = new Database(':memory:');
    try {
      // Constructor rejects >128 char nodeId and prototype keys
      expect(() => new ClusterGroupRuntime({ db: badCtorDb, nodeId: 'x'.repeat(129), clock })).toThrow(/maximum length/i);
      expect(() => new ClusterGroupRuntime({ db: badCtorDb, nodeId: '__proto__', clock })).toThrow(/prototype key/i);
      expect(() => new ClusterGroupRuntime({ db: badCtorDb, nodeId: 'constructor', clock })).toThrow(/prototype key/i);
      expect(() => new ClusterGroupRuntime({ db: badCtorDb, nodeId: 'prototype', clock })).toThrow(/prototype key/i);

      await runtime.createGroup({ name: 'Forget Bounds' });
      const digestBefore = runtime.getStatus().authorityDigest;
      const genBefore = runtime.getStatus().keyGeneration;

      // forgetMember rejects >256 char targetNodeId and prototype keys without mutating authority or rotating keys
      for (const badId of ['z'.repeat(257), '__proto__', 'constructor', 'prototype', '', '   ', 'node-a']) {
        const res = runtime.forgetMember(badId);
        expect(res.ok).toBe(false);
      }
      expect(runtime.getStatus().authorityDigest).toBe(digestBefore);
      expect(runtime.getStatus().keyGeneration).toBe(genBefore);

      // cluster.group.forget Zod schema enforces matching bounds
      const forgetSchema = rpcs.get('cluster.group.forget')!.inputSchema!;
      expect(forgetSchema.safeParse({ targetNodeId: 'z'.repeat(257) }).success).toBe(false);
      expect(forgetSchema.safeParse({ targetNodeId: '__proto__' }).success).toBe(false);
      expect(forgetSchema.safeParse({ targetNodeId: 'constructor' }).success).toBe(false);
      expect(forgetSchema.safeParse({ targetNodeId: 'prototype' }).success).toBe(false);
      expect(forgetSchema.safeParse({ targetNodeId: 'z'.repeat(256) }).success).toBe(true);
    } finally {
      await mod.dispose?.();
      await runtime.dispose();
      badCtorDb.close();
      rpcDb.close();
      db.close();
    }
  });

  test('[P1-3] Self-revoked node rejects inbound mesh.auth and all local mutation/replication ops both live AND after restart', async () => {
    const clock = new FakeClusterClock(1_765_200_000_000);
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();
    const meshA = new WsMeshTransport();
    const meshB = new WsMeshTransport();
    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', secretStore: storeA, clock, transport: meshA });
    const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', secretStore: storeB, clock, transport: meshB });

    let meshBRestart: WsMeshTransport | null = null;
    let nodeBRestart: ClusterGroupRuntime | null = null;
    try {
      const infoA = meshA.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-a' });
      const infoB = meshB.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-b' });
      await meshB.connectPeer({ peerId: 'node-a', url: infoA.url }, { localNodeId: 'node-b' });

      const created = await nodeA.createGroup({ name: 'Eviction Lockout' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysB.identityPublicPem, agreementPublicPem: keysB.agreementPublicPem },
        joinKey: created.joinKey,
      });
      if (!admitB.ok) throw new Error(admitB.reason);
      const bAuthed = waitForPeerAuthenticated(meshA, 'node-b');
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);
      await bAuthed;

      // Evict node-b from node-a -> node-b applies self-revocation
      const evictRes = nodeA.forgetMember('node-b', 'revoked-host');
      expect(evictRes.ok).toBe(true);
      if (!evictRes.authorityDelta) throw new Error('expected eviction delta');
      if (!nodeB.isMemberRevoked('node-b')) {
        nodeB.applySignedAuthorityDelta(evictRes.authorityDelta);
      }
      expect(nodeB.isMemberRevoked('node-b')).toBe(true);

      const assertAllRevokedOpsFailClosed = async (target: ClusterGroupRuntime): Promise<void> => {
        const freshKeys = generateNodeKeyBundle();
        const admitAttempt = await target.admitMember({
          candidateNodeId: 'node-c',
          candidateLabel: 'C',
          candidateVersion: '4.0.0',
          candidatePublicKeys: {
            identityPublicPem: freshKeys.identityPublicPem,
            agreementPublicPem: freshKeys.agreementPublicPem,
          },
          joinKey: created.joinKey,
        });
        expect(admitAttempt.ok).toBe(false);
        if (!admitAttempt.ok) {
          expect(admitAttempt.code).toBe('NOT_IN_GROUP');
          expect(admitAttempt.reason).toMatch(/revoked from the cluster group/i);
        }

        const forgetAttempt = target.forgetMember('node-a', 'rogue-evict');
        expect(forgetAttempt.ok).toBe(false);
        expect(forgetAttempt.reason).toMatch(/revoked from the cluster group/i);

        await expect(target.rotateKeys()).rejects.toThrow(/revoked from the cluster group/i);
        expect(() => target.renameGroup('Hijacked')).toThrow(/revoked from the cluster group/i);
        expect(() =>
          target.mutateAuthority({ action: 'issue', kind: 'job', id: 'rogue-job', state: { ok: false } }),
        ).toThrow(/revoked from the cluster group/i);
        expect(() => target.setReplicatedConfig('automation.rogue', true)).toThrow(/revoked from the cluster group/i);
        expect(() => target.sendConfigSnapshot('*')).toThrow(/revoked from the cluster group/i);
        expect(() => target.replicateSecret('APP_TOKEN', 'dummy-placeholder')).toThrow(/revoked from the cluster group/i);
      };

      // 1. Live self-revoked node fails closed on ALL local mutation/replication ops
      await assertAllRevokedOpsFailClosed(nodeB);

      // 2. Live self-revoked node MUST NOT accept inbound mesh.auth from node-a (closes socket with 1008 after auth failures)!
      const rawMatA = JSON.parse(storeA.get('GOODVIBES_CLUSTER_GROUP_MATERIAL')!) as {
        nodeKeys: { identityPrivatePem: string };
      };
      const attemptSignedMeshAuthAndExpectClose = async (targetUrl: string): Promise<number> => {
        const ws = new WebSocket(`${targetUrl}?peerId=node-a`);
        try {
          const closed = new Promise<number>((resolve) => {
            ws.addEventListener('close', (ev) => resolve(ev.code));
          });
          const challenge = await new Promise<string>((resolve, reject) => {
            ws.addEventListener('message', (ev) => {
              if (typeof ev.data !== 'string') return;
              const parsed = JSON.parse(ev.data) as { kind?: string; challenge?: string };
              if (parsed.kind === 'mesh.challenge' && typeof parsed.challenge === 'string') {
                resolve(parsed.challenge);
              }
            });
            ws.addEventListener('error', () => reject(new Error('ws error')));
          });
          const unsigned = {
            kind: 'mesh.auth',
            groupId: created.groupId,
            nodeId: 'node-a',
            targetNodeId: 'node-b',
            challenge,
            ts: clock.now(),
          };
          const authFrame = JSON.stringify({
            ...unsigned,
            signature: signWithIdentity(rawMatA.nodeKeys.identityPrivatePem, canonicalJson(unsigned)),
          });
          for (let i = 0; i < 5; i += 1) {
            ws.send(authFrame);
          }
          return await closed;
        } finally {
          ws.close();
        }
      };

      const liveCloseCode = await attemptSignedMeshAuthAndExpectClose(infoB.url);
      expect(liveCloseCode).toBe(1008);
      expect(nodeB.getTelemetry().lastRejectionReason).toMatch(/revoked from the cluster group/i);
      expect(meshB.authenticatedPeerIds()).not.toContain('node-a');

      // 3. Restart nodeB from persisted SQLite + secretStore -> MUST STILL fail closed on ALL ops AND inbound mesh.auth!
      await nodeB.dispose();
      meshB.dispose();

      meshBRestart = new WsMeshTransport();
      nodeBRestart = new ClusterGroupRuntime({
        db: dbB,
        nodeId: 'node-b',
        secretStore: storeB,
        clock,
        transport: meshBRestart,
      });
      expect(nodeBRestart.isMemberRevoked('node-b')).toBe(true);
      await assertAllRevokedOpsFailClosed(nodeBRestart);

      const infoBRestart = meshBRestart.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-b' });
      const restartCloseCode = await attemptSignedMeshAuthAndExpectClose(infoBRestart.url);
      expect(restartCloseCode).toBe(1008);
      expect(nodeBRestart.getTelemetry().lastRejectionReason).toMatch(/revoked from the cluster group/i);
      expect(meshBRestart.authenticatedPeerIds()).not.toContain('node-a');
    } finally {
      await nodeBRestart?.dispose();
      meshBRestart?.dispose();
      await nodeA.dispose();
      await nodeB.dispose();
      meshA.dispose();
      meshB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('[P1-4] ElectionNode strictly gates newer-version preemption promotion on zero occupyingHolders (slow drain & fenced holder)', async () => {
    // Subtest A: slow gateA.stop() longer than contestWindowMs -> ZERO double-consumption!
    {
      const clock = new FakeClusterClock(1_765_300_000_000);
      const mesh = new MemoryClusterMesh();
      const txA = mesh.attach('node-a');
      const txB = mesh.attach('node-b');
      const surface = telegramSurface('4242:ignored');

      let activeConsumers = 0;
      let maxConcurrentConsumers = 0;
      let startsA = 0;
      let startsB = 0;
      let releaseStopA: (() => void) | null = null;

      const gateA: ClusterConsumerGate = {
        id: 'tg-a',
        surface,
        start: async () => {
          startsA += 1;
          activeConsumers += 1;
          maxConcurrentConsumers = Math.max(maxConcurrentConsumers, activeConsumers);
        },
        stop: async () => {
          await new Promise<void>((resolve) => {
            releaseStopA = () => {
              activeConsumers -= 1;
              resolve();
            };
          });
        },
      };
      const gateB: ClusterConsumerGate = {
        id: 'tg-b',
        surface,
        start: async () => {
          startsB += 1;
          activeConsumers += 1;
          maxConcurrentConsumers = Math.max(maxConcurrentConsumers, activeConsumers);
        },
        stop: async () => {
          activeConsumers -= 1;
        },
      };

      const nodeA = new ElectionNode({
        nodeId: 'node-a',
        version: '4.0.0',
        clock,
        send: (m) => txA.send('*', JSON.stringify(m)),
        timing: { heartbeatIntervalMs: 1_000, peerTimeoutMs: 5_000, contestWindowMs: 2_000 },
      });
      const nodeB = new ElectionNode({
        nodeId: 'node-b',
        version: '4.1.0',
        clock,
        send: (m) => txB.send('*', JSON.stringify(m)),
        timing: { heartbeatIntervalMs: 1_000, peerTimeoutMs: 5_000, contestWindowMs: 2_000 },
      });
      txA.onMessage((_from, raw) => nodeA.handleMessage(JSON.parse(raw) as ElectionMessage));
      txB.onMessage((_from, raw) => nodeB.handleMessage(JSON.parse(raw) as ElectionMessage));

      try {
        const surfaceId = nodeA.registerGate(gateA);
        nodeB.registerGate(gateB);
        nodeA.start();
        clock.advance(3_000);
        await nodeA.waitUntilSettled();
        expect(nodeA.holdsSurface(surfaceId)).toBe(true);
        expect(startsA).toBe(1);

        // Start strictly newer nodeB while gateA.stop() is held open for 8 seconds (> contestWindowMs=2s!)
        nodeB.start();
        for (let i = 0; i < 8; i += 1) {
          clock.advance(1_000);
          await Promise.resolve();
          // nodeA is still draining ('resigning'), so nodeB MUST stay 'contesting' and NEVER start gateB!
          expect(nodeA.snapshot()[0]?.state).toBe('resigning');
          expect(nodeB.snapshot()[0]?.state).toBe('contesting');
          expect(nodeB.holdsSurface(surfaceId)).toBe(false);
          expect(startsB).toBe(0);
          expect(maxConcurrentConsumers).toBe(1);
        }

        // Now complete gateA.stop() -> nodeA emits yield -> nodeB promotes cleanly with zero overlap!
        expect(releaseStopA).not.toBeNull();
        releaseStopA!();
        await nodeA.waitUntilSettled();
        await nodeB.waitUntilSettled();

        expect(nodeA.holdsSurface(surfaceId)).toBe(false);
        expect(nodeB.holdsSurface(surfaceId)).toBe(true);
        expect(startsB).toBe(1);
        expect(activeConsumers).toBe(1);
        expect(maxConcurrentConsumers).toBe(1);
      } finally {
        if (releaseStopA && activeConsumers > 0) {
          (releaseStopA as () => void)();
        }
        await Promise.all([nodeA.stop(), nodeB.stop()]);
        txA.close();
        txB.close();
      }
    }

    // Subtest B: gateA.stop() REJECTS (fencing nodeA) -> nodeB MUST NOT promote while nodeA's resigning lease is still fresh!
    {
      const clock = new FakeClusterClock(1_765_310_000_000);
      const mesh = new MemoryClusterMesh();
      const txA = mesh.attach('node-a');
      const txB = mesh.attach('node-b');
      const surface = telegramSurface('4343:ignored');

      let startsB = 0;
      let rejectStopA: ((err: Error) => void) | null = null;
      let stopAStartedResolve: (() => void) | null = null;
      const stopAStarted = new Promise<void>((resolve) => {
        stopAStartedResolve = resolve;
      });
      const gateA: ClusterConsumerGate = {
        id: 'tg-a',
        surface,
        start: async () => {},
        stop: async () => {
          await new Promise<void>((_resolve, reject) => {
            rejectStopA = reject;
            stopAStartedResolve?.();
          });
        },
      };
      const gateB: ClusterConsumerGate = {
        id: 'tg-b',
        surface,
        start: async () => {
          startsB += 1;
        },
        stop: async () => {},
      };

      const nodeA = new ElectionNode({
        nodeId: 'node-a',
        version: '4.0.0',
        clock,
        send: (m) => txA.send('*', JSON.stringify(m)),
        timing: { heartbeatIntervalMs: 1_000, peerTimeoutMs: 5_000, contestWindowMs: 2_000 },
      });
      const nodeB = new ElectionNode({
        nodeId: 'node-b',
        version: '4.1.0',
        clock,
        send: (m) => txB.send('*', JSON.stringify(m)),
        timing: { heartbeatIntervalMs: 1_000, peerTimeoutMs: 5_000, contestWindowMs: 2_000 },
      });
      txA.onMessage((_from, raw) => nodeA.handleMessage(JSON.parse(raw) as ElectionMessage));
      txB.onMessage((_from, raw) => nodeB.handleMessage(JSON.parse(raw) as ElectionMessage));

      try {
        const surfaceId = nodeA.registerGate(gateA);
        nodeB.registerGate(gateB);
        nodeA.start();
        clock.advance(3_000);
        await nodeA.waitUntilSettled();
        expect(nodeA.holdsSurface(surfaceId)).toBe(true);

        // nodeB preempts -> nodeA enters 'resigning' and announces 'resigning'
        nodeB.start();
        clock.advance(1_000);
        await stopAStarted;
        expect(nodeA.snapshot()[0]?.state).toBe('resigning');
        expect(nodeB.snapshot()[0]?.state).toBe('contesting');

        // gateA.stop() rejects -> nodeA becomes 'fenced' with NO yield emitted
        expect(rejectStopA).not.toBeNull();
        const rejectFn = rejectStopA!;
        rejectStopA = null;
        rejectFn(new Error('consumer wedged'));
        await nodeA.waitUntilSettled();
        expect(nodeA.snapshot()[0]?.state).toBe('fenced');

        // Within peerTimeoutMs (4_000ms < 5_000ms), nodeB still sees nodeA's recent 'resigning' lease -> MUST NOT promote yet!
        clock.advance(4_000);
        await nodeB.waitUntilSettled();
        expect(nodeB.holdsSurface(surfaceId)).toBe(false);
        expect(startsB).toBe(0);

        // Once peerTimeoutMs elapses (> 5_000ms since last 'resigning' heartbeat), nodeA expires and nodeB takes over!
        clock.advance(2_000);
        await nodeB.waitUntilSettled();
        expect(nodeB.holdsSurface(surfaceId)).toBe(true);
        expect(startsB).toBe(1);
      } finally {
        if (rejectStopA) {
          (rejectStopA as (err: Error) => void)(new Error('cleanup'));
        }
        await Promise.all([nodeA.stop(), nodeB.stop()]);
        txA.close();
        txB.close();
      }
    }
  });

  test('[P2-1] admitMember supersedes prior active member:<id>@<fp> slot on re-admission after forget + rejoin + join-key rotation', async () => {
    const clock = new FakeClusterClock(1_765_400_000_000);
    const dbA = new Database(':memory:');
    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      secretStore: createEphemeralClusterSecretStore(),
      clock,
    });
    try {
      const created = await nodeA.createGroup({ name: 'Supersede Slots' });
      const keysB1 = generateNodeKeyBundle();
      const admit1 = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B1',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysB1.identityPublicPem, agreementPublicPem: keysB1.agreementPublicPem },
        joinKey: created.joinKey,
      });
      expect(admit1.ok).toBe(true);

      // Forget node-b under fp1, rotate join key to fp2, rejoin node-b with keysB2 -> creates member:node-b@fp2
      expect(nodeA.forgetMember('node-b', 'lost-laptop').ok).toBe(true);
      const rot2 = await nodeA.rotateKeys({ rotateJoinKey: true });
      const keysB2 = generateNodeKeyBundle();
      const admit2 = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B2',
        candidateVersion: '4.0.1',
        candidatePublicKeys: { identityPublicPem: keysB2.identityPublicPem, agreementPublicPem: keysB2.agreementPublicPem },
        joinKey: rot2.newJoinKey!,
      });
      expect(admit2.ok).toBe(true);

      // Rotate join key again to fp3 (WITHOUT forgetting node-b) and re-admit node-b with keysB3 -> creates member:node-b@fp3
      const rot3 = await nodeA.rotateKeys({ rotateJoinKey: true });
      clock.advance(1_000);
      const keysB3 = generateNodeKeyBundle();
      const admit3 = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B3',
        candidateVersion: '4.0.2',
        candidatePublicKeys: { identityPublicPem: keysB3.identityPublicPem, agreementPublicPem: keysB3.agreementPublicPem },
        joinKey: rot3.newJoinKey!,
      });
      expect(admit3.ok).toBe(true);

      // Strictly ONE active member slot for node-b exists, and it holds keysB3!
      const doc = nodeA.getAuthorityDocument()!;
      const bSlots = Object.values(doc.entries).filter((e) => e.kind === 'member' && (e.id === 'node-b' || e.id.startsWith('node-b@')));
      const activeBSlots = bSlots.filter((e) => !e.revoked);
      expect(activeBSlots.length).toBe(1);
      expect(activeBSlots[0]?.state.identityPublicPem).toBe(keysB3.identityPublicPem);
      expect(activeBSlots[0]?.state.agreementPublicPem).toBe(keysB3.agreementPublicPem);

      // Superseded slot has reason 'superseded-by-readmission' and NO removedUnder
      const superseded = bSlots.find((e) => e.revoked?.reason === 'superseded-by-readmission');
      expect(superseded).toBeDefined();
      expect(superseded?.revoked?.removedUnder).toBeUndefined();

      // Superseded keysB2 MUST be rejected by applySignedAuthorityDelta, while keysB3 succeeds!
      const staleDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-b',
        senderIdentityPrivatePem: keysB2.identityPrivatePem,
        entries: [{ kind: 'job', id: 'stale-job', revision: 1, origin: 'node-b', state: {} }],
      });
      expect(nodeA.applySignedAuthorityDelta(staleDelta).ok).toBe(false);

      const freshDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-b',
        senderIdentityPrivatePem: keysB3.identityPrivatePem,
        entries: [{ kind: 'job', id: 'fresh-job', revision: 1, origin: 'node-b', state: {} }],
      });
      expect(nodeA.applySignedAuthorityDelta(freshDelta).ok).toBe(true);
      expect(nodeA.listMembers().find((m) => m.nodeId === 'node-b')?.identityPublicPem).toBe(keysB3.identityPublicPem);
    } finally {
      await nodeA.dispose();
      dbA.close();
    }
  });

  test('[P2-2] joinFromAdmissionBundle and admitMember fail closed on missing/revoked group entry or mismatched sealed joinVerifier', async () => {
    const clock = new FakeClusterClock(1_765_500_000_000);
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const storeA = createEphemeralClusterSecretStore();
    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', secretStore: storeA, clock });
    const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', secretStore: createEphemeralClusterSecretStore(), clock });
    try {
      const created = await nodeA.createGroup({ name: 'Fail Closed Join' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysB.identityPublicPem, agreementPublicPem: keysB.agreementPublicPem },
        joinKey: created.joinKey,
      });
      if (!admitB.ok) throw new Error(admitB.reason);

      const rawMat = JSON.parse(storeA.get('GOODVIBES_CLUSTER_GROUP_MATERIAL')!) as {
        nodeKeys: { identityPrivatePem: string };
        keyEpochs: Array<{ gen: number; keyBase64Url: string }>;
      };
      const docA = nodeA.getAuthorityDocument()!;

      // 1. Admission bundle missing `group:<groupId>` entry MUST fail closed!
      const noGroupDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-a',
        senderIdentityPrivatePem: rawMat.nodeKeys.identityPrivatePem,
        entries: Object.values(docA.entries).filter((e) => e.kind !== 'group'),
        currentKeyEpoch: {
          gen: rawMat.keyEpochs[0]!.gen,
          keyBase64Url: rawMat.keyEpochs[0]!.keyBase64Url,
          joinVerifier: admitB.bundle.joinVerifier,
        },
        activeMembers: [{ nodeId: 'node-b', agreementPublicPem: keysB.agreementPublicPem }],
      });
      const resNoGroup = nodeB.joinFromAdmissionBundle({
        nodeKeys: keysB,
        bundle: { ...admitB.bundle, authorityDelta: noGroupDelta },
      });
      expect(resNoGroup.ok).toBe(false);

      // 2. Admission bundle where sealed key epoch carries a DIFFERENT joinVerifier than outer bundle MUST fail closed!
      const mismatchedVerifierDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-a',
        senderIdentityPrivatePem: rawMat.nodeKeys.identityPrivatePem,
        entries: Object.values(docA.entries),
        currentKeyEpoch: {
          gen: rawMat.keyEpochs[0]!.gen,
          keyBase64Url: rawMat.keyEpochs[0]!.keyBase64Url,
          joinVerifier: 'different-sealed-join-verifier-value',
        },
        activeMembers: [{ nodeId: 'node-b', agreementPublicPem: keysB.agreementPublicPem }],
      });
      const resMismatchedVerifier = nodeB.joinFromAdmissionBundle({
        nodeKeys: keysB,
        bundle: { ...admitB.bundle, authorityDelta: mismatchedVerifierDelta },
      });
      expect(resMismatchedVerifier.ok).toBe(false);
      if (!resMismatchedVerifier.ok) {
        expect(resMismatchedVerifier.reason).toMatch(/joinVerifier/i);
      }

      // 3. admitMember fails closed with JOIN_VERIFIER_DESYNCED if group:<groupId> entry is missing from authority!
      dbA.query('DELETE FROM mod_cluster_authority WHERE entry_key = ?').run(authorityEntryKey('group', created.groupId));
      const restartedA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', secretStore: storeA, clock });
      try {
        const keysC = generateNodeKeyBundle();
        const desyncRes = await restartedA.admitMember({
          candidateNodeId: 'node-c',
          candidateLabel: 'C',
          candidateVersion: '4.0.0',
          candidatePublicKeys: { identityPublicPem: keysC.identityPublicPem, agreementPublicPem: keysC.agreementPublicPem },
          joinKey: created.joinKey,
        });
        expect(desyncRes.ok).toBe(false);
        if (!desyncRes.ok) {
          expect(desyncRes.code).toBe('JOIN_VERIFIER_DESYNCED');
        }
      } finally {
        await restartedA.dispose();
      }
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('[P2-3] ClusterService.dispose() transmits shutdown yields before closing WS mesh & createGroup awaits/detaches prior election', async () => {
    // Subtest A: ClusterService.dispose() delivers shutdown yield over live WS mesh BEFORE stopping WS sockets!
    const clock = new FakeClusterClock(1_765_600_000_000);
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const svcA = new ClusterService(dbA, { nodeId: 'node-a', version: '4.0.0', clock });
    const svcB = new ClusterService(dbB, { nodeId: 'node-b', version: '4.0.0', clock });

    try {
      const infoA = svcA.listenMesh({ host: '127.0.0.1', port: 0 });
      await svcB.connectMeshPeer({ peerId: 'node-a', url: infoA.url });

      const created = await svcA.group.createGroup({ name: 'Dispose Yield Mesh' });
      // Advance clock so node-a holds its singleton role surfaces
      clock.advance(10_000);
      await svcA.group.waitUntilSettled();
      expect(svcA.group.roles.holds('payments')).toBe(true);

      const keysB = generateNodeKeyBundle();
      const admitB = await svcA.group.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysB.identityPublicPem, agreementPublicPem: keysB.agreementPublicPem },
        joinKey: created.joinKey,
      });
      if (!admitB.ok) throw new Error(admitB.reason);

      const bReadyAtA = waitForEnvelope(svcA.group, (env) => env.kind === 'custom.ready' && env.senderId === 'node-b');
      const bGotShutdownYield = waitForEnvelope(
        svcB.group,
        (env) =>
          env.kind === 'election' &&
          (env.payload as { type?: string; reason?: string })?.type === 'yield' &&
          (env.payload as { type?: string; reason?: string })?.reason === 'shutdown',
      );
      expect(svcB.group.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);
      svcB.group.sendEnvelope('custom.ready', { ready: true });
      await bReadyAtA;
      expect(svcA.getMeshStatus().connectedPeers).toContain('node-b');

      // Disposing svcA MUST send shutdown yield over WS BEFORE closing WS mesh!
      await svcA.dispose();
      const yieldEnv = await bGotShutdownYield;
      expect(yieldEnv.senderId).toBe('node-a');
      expect(svcA.getMeshStatus().listening).toBeNull();
    } finally {
      await svcA.dispose();
      await svcB.dispose();
      dbA.close();
      dbB.close();
    }

    // Subtest B: createGroup awaits stopping old election BEFORE creating new group & detaches stale callbacks
    const clock2 = new FakeClusterClock(1_765_610_000_000);
    const db2 = new Database(':memory:');
    const mesh2 = new MemoryClusterMesh();
    const tx2 = mesh2.attach('node-x');
    const txPeer = mesh2.attach('peer-observer');
    const observedFrames: string[] = [];
    txPeer.onMessage((_from, raw) => observedFrames.push(raw));

    let stopGateResolved = false;
    let releaseOldGateStop: (() => void) | null = null;
    let oldGateStopStartedResolve: (() => void) | null = null;
    const oldGateStopStarted = new Promise<void>((resolve) => {
      oldGateStopStartedResolve = resolve;
    });
    const slowGate: ClusterConsumerGate = {
      id: 'slow-gate',
      surface: telegramSurface('7777:ignored'),
      start: async () => {},
      stop: async () => {
        if (stopGateResolved) return;
        await new Promise<void>((resolve) => {
          releaseOldGateStop = () => {
            stopGateResolved = true;
            resolve();
          };
          oldGateStopStartedResolve?.();
        });
      },
    };

    const rt = new ClusterGroupRuntime({
      db: db2,
      nodeId: 'node-x',
      secretStore: createEphemeralClusterSecretStore(),
      clock: clock2,
      transport: tx2,
    });
    try {
      rt.registerGate(slowGate);
      const g1 = await rt.createGroup({ name: 'Group One' });
      clock2.advance(10_000);
      await rt.waitUntilSettled();

      // Start createGroup('Group Two') while slowGate.stop() is pending -> MUST await old election stop before switching groups!
      const create2Promise = rt.createGroup({ name: 'Group Two' });
      await oldGateStopStarted;
      expect(stopGateResolved).toBe(false);
      expect(rt.getStatus().groupId).toBe(g1.groupId);
      // Release old gate stop -> createGroup finishes switching to Group Two
      expect(releaseOldGateStop).not.toBeNull();
      releaseOldGateStop!();
      const g2 = await create2Promise;
      expect(stopGateResolved).toBe(true);
      expect(g2.groupId).not.toBe(g1.groupId);
      // Group One's shutdown yield MUST have been sealed under g1.groupId, NEVER g2.groupId!
      const parsedFrames = observedFrames
        .map((raw) => {
          try {
            return JSON.parse(raw) as { groupId?: string; kind?: string };
          } catch {
            return null;
          }
        })
        .filter((f): f is { groupId?: string; kind?: string } => f !== null);
      expect(parsedFrames.some((f) => f.groupId === g1.groupId && f.kind === 'election')).toBe(true);
    } finally {
      if (releaseOldGateStop && !stopGateResolved) {
        (releaseOldGateStop as () => void)();
      }
      stopGateResolved = true;
      await rt.dispose();
      tx2.close();
      txPeer.close();
      db2.close();
    }
  });

  test('[P2-4] WsMeshTransport drops frames on disconnected sockets, clears auth in disconnectPeer, and supersedes duplicate authenticated inbound sockets', async () => {
    const clock = new FakeClusterClock(1_765_700_000_000);
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const meshA = new WsMeshTransport();
    const meshB1 = new WsMeshTransport();
    const meshB2 = new WsMeshTransport();
    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', clock, transport: meshA });
    const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', clock, transport: meshB1 });

    try {
      const infoA = meshA.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-a' });
      const created = await nodeA.createGroup({ name: 'Dedup Sockets' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysB.identityPublicPem, agreementPublicPem: keysB.agreementPublicPem },
        joinKey: created.joinKey,
      });
      if (!admitB.ok) throw new Error(admitB.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      // First authenticated connection from node-b via meshB1
      const authed1 = waitForPeerAuthenticated(meshA, 'node-b');
      await meshB1.connectPeer({ peerId: 'node-a', url: infoA.url }, { localNodeId: 'node-b' });
      await authed1;
      expect(meshA.authenticatedInboundCount()).toBe(1);
      expect(meshA.inboundConnectionCount()).toBe(1);

      // Re-attach nodeB to meshB2 and establish a SECOND authenticated connection for the same verified peerId ('node-b')!
      // meshA MUST supersede and close the first socket so inboundConnectionCount stays 1 and broadcast delivers ONCE!
      nodeB.attachTransport(meshB2);
      const authed2 = new Promise<void>((resolve) => {
        const off = meshA.onPeerAuthenticated((peerId) => {
          if (peerId === 'node-b') {
            off();
            resolve();
          }
        });
      });
      await meshB2.connectPeer({ peerId: 'node-a', url: infoA.url }, { localNodeId: 'node-b' });
      await authed2;

      expect(meshA.authenticatedInboundCount()).toBe(1);
      expect(meshA.inboundConnectionCount()).toBe(1);

      // Broadcast from nodeA -> nodeB receives strictly ONE copy
      let receivedCount = 0;
      const gotProbe = new Promise<void>((resolve) => {
        const off = nodeB.onEnvelope((env) => {
          if (env.kind === 'custom.dedup_probe') {
            receivedCount += 1;
            off();
            resolve();
          }
        });
      });
      nodeA.sendEnvelope('custom.dedup_probe', { seq: 1 });
      await gotProbe;
      expect(receivedCount).toBe(1);

      // disconnectPeer clears auth & removes socket so subsequent frames cannot be processed
      meshA.disconnectPeer('node-b');
      expect(meshA.authenticatedInboundCount()).toBe(0);
      expect(meshA.inboundConnectionCount()).toBe(0);
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      meshA.dispose();
      meshB1.dispose();
      meshB2.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('[P3-1] classifyConfigPath and cluster.config.set reject leading/trailing whitespace fail-closed', async () => {
    expect(classifyConfigPath('automation.dailyDigest')).toEqual({ replicate: true, domain: 'automation.' });
    expect(classifyConfigPath(' automation.dailyDigest').replicate).toBe(false);
    expect(classifyConfigPath('automation.dailyDigest ').replicate).toBe(false);
    expect(classifyConfigPath('\tautomation.dailyDigest\n').replicate).toBe(false);
    expect(classifyConfigPath(' daemon.timezone ').replicate).toBe(false);

    const clock = new FakeClusterClock(1_765_800_000_000);
    const db = new Database(':memory:');
    const runtime = new ClusterGroupRuntime({ db, nodeId: 'node-a', clock });
    const rpcDb = new Database(':memory:');
    const rpcs = new Map<string, RpcMethodRegistration>();
    const mod = createClusterModule(rpcDb, { nodeId: 'node-a', clock });
    const ctx: ModuleContext = {
      registerRpc: (reg) => {
        rpcs.set(reg.method, reg as RpcMethodRegistration);
      },
      publishEvent: () => ({ seq: 1, ts: clock.now(), event: { type: 'settings.updated' } }) as unknown as EventEnvelope,
    };
    void mod.setup(ctx);

    try {
      await runtime.createGroup({ name: 'Strict Path Group' });
      expect(() => runtime.setReplicatedConfig(' automation.dailyDigest', true)).toThrow(/Invalid config path syntax/i);
      expect(() => runtime.setReplicatedConfig('automation.dailyDigest ', true)).toThrow(/Invalid config path syntax/i);

      // mergeConfigReplica fails closed on untrimmed/padded phantom paths
      expect(() =>
        mergeConfigReplica(
          { entries: {} },
          {
            entries: {
              ' automation.dailyDigest ': {
                path: ' automation.dailyDigest ',
                revision: 1,
                origin: 'node-b',
                deleted: false,
                value: 'phantom',
                updatedAt: 1,
              },
            },
          },
        ),
      ).toThrow(/Invalid remote config replica path|Invalid config path/i);

      // RPC schema symmetry
      const configSetSchema = rpcs.get('cluster.config.set')!.inputSchema!;
      expect(configSetSchema.safeParse({ path: ' automation.dailyDigest', value: true }).success).toBe(false);
      expect(configSetSchema.safeParse({ path: 'automation.dailyDigest ', value: true }).success).toBe(false);
      expect(configSetSchema.safeParse({ path: 'automation.dailyDigest', value: true }).success).toBe(true);
    } finally {
      await mod.dispose?.();
      await runtime.dispose();
      rpcDb.close();
      db.close();
    }
  });

  test('[P3-2] ClusterService.stopMesh() detaches disposed transport & VectorClock avoids Object.prototype lookups', async () => {
    // 1. stopMesh() detaches WsMeshTransport from ClusterGroupRuntime
    const clock = new FakeClusterClock(1_765_900_000_000);
    const db = new Database(':memory:');
    const svc = new ClusterService(db, { nodeId: 'node-a', clock });
    try {
      await svc.group.createGroup({ name: 'Detach Transport' });
      svc.listenMesh({ host: '127.0.0.1', port: 0 });
      expect(() => svc.group.sendEnvelope('custom.ping', { ok: true })).not.toThrow();

      svc.stopMesh();
      expect(svc.getMeshStatus().listening).toBeNull();
      // Runtime MUST have detached the disposed transport (throws instead of sending on a disposed WsMeshTransport)
      expect(() => svc.group.sendEnvelope('custom.ping', { ok: true })).toThrow(/No cluster mesh transport attached/i);
    } finally {
      await svc.dispose();
      db.close();
    }

    // 2. VectorClock prototype-chain & prototype-key safety
    const clockA = { 'node-a': 1 };
    const clockWithProtoMethod = { 'node-a': 1, toString: 3, valueOf: 2 };
    expect(compareVectorClocks(clockA, clockWithProtoMethod)).toBe('before');
    expect(compareVectorClocks(clockWithProtoMethod, clockA)).toBe('after');

    const merged = mergeVectorClocks(clockA, clockWithProtoMethod);
    expect(merged['node-a']).toBe(1);
    expect(merged['toString']).toBe(3);
    expect(merged['valueOf']).toBe(2);

    // Prototype-pollution keys (__proto__, constructor, prototype) are safely ignored
    const malicious = JSON.parse('{"__proto__": 99, "constructor": 50, "prototype": 10, "node-a": 2}') as Record<string, number>;
    const safeMerged = mergeVectorClocks(clockA, malicious);
    expect(Object.prototype.hasOwnProperty.call(safeMerged, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(safeMerged, 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(safeMerged, 'prototype')).toBe(false);
    expect(safeMerged['node-a']).toBe(2);
    expect(compareVectorClocks({ 'node-a': 2 }, malicious)).toBe('equal');

    // Concurrent tie-break with Object.prototype method names stays antisymmetric & deterministic
    const c1 = { toString: 1, 'node-a': 1 };
    const c2 = { valueOf: 1, 'node-b': 1 };
    const t12 = breakVectorTie({ clock: c1, nodeId: 'node-a' }, { clock: c2, nodeId: 'node-b' });
    const t21 = breakVectorTie({ clock: c2, nodeId: 'node-b' }, { clock: c1, nodeId: 'node-a' });
    expect(t12).not.toBe(0);
    expect(t12).toBe(-t21);

    // VectorClockTracker safe reads & constructor guard
    expect(() => new VectorClockTracker('__proto__')).toThrow(/prototype key/i);
    expect(() => new VectorClockTracker('constructor')).toThrow(/prototype key/i);
    expect(() => new VectorClockTracker('prototype')).toThrow(/prototype key/i);

    const tracker = new VectorClockTracker('node-a');
    expect(tracker.get('toString')).toBe(0);
    expect(tracker.get('valueOf')).toBe(0);
    expect(tracker.get('hasOwnProperty')).toBe(0);
    expect(tracker.get('__proto__')).toBe(0);
    expect(tracker.get('constructor')).toBe(0);
    tracker.receive(clockWithProtoMethod);
    expect(tracker.get('toString')).toBe(3);
    expect(tracker.get('node-a')).toBe(2);
  });
});
