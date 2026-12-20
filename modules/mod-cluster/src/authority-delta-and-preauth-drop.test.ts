import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext, RpcMethodRegistration } from '@goodvibes/contracts';
import { encryptGroupPayload } from './group-crypto.ts';
import {
  AUTHORITY_KEY_EPOCH_CONTEXT,
  AUTHORITY_SEAL_CONTEXT,
  authorityEntryKey,
  canonicalJson,
  classifyConfigPath,
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  ClusterGroupRuntime,
  ClusterKeyring,
  ConfigSnapshotTransfers,
  createClusterModule,
  createEphemeralClusterSecretStore,
  ElectionNode,
  encodeConfigSnapshotChunks,
  FakeClusterClock,
  generateNodeKeyBundle,
  generateSymmetricGroupKey,
  isReplicableConfigSecretKey,
  logicalMemberNodeId,
  MemoryClusterMesh,
  sealForMember,
  signWithIdentity,
  surfaceIdFor,
  telegramSurface,
  verifyAndApplyAuthorityDelta,
  WsMeshTransport,
  type AuthorityDocument,
  type AuthorityEntry,
  type AuthorityKind,
  type ClusterConsumerGate,
  type ClusterEnvelope,
  type ConfigSnapshotChunk,
  type ElectionMessage,
  type SignedAuthorityDelta,
} from './index.ts';

function waitForEnvelope(
  node: ClusterGroupRuntime,
  predicate: (env: ClusterEnvelope) => boolean,
): Promise<ClusterEnvelope> {
  return new Promise<ClusterEnvelope>((resolve) => {
    const off = node.onEnvelope((env) => {
      if (predicate(env)) {
        off();
        resolve(env);
      }
    });
  });
}

function waitForPeerAuthenticated(transport: WsMeshTransport, peerId: string): Promise<void> {
  if (transport.connectedPeerIds().includes(peerId)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const off = transport.onPeerAuthenticated((authedPeerId) => {
      if (authedPeerId === peerId) {
        off();
        resolve();
      }
    });
  });
}

function waitForCondition(transport: WsMeshTransport, check: () => boolean): Promise<void> {
  if (check()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const off = transport.onMessage(() => {
      queueMicrotask(() => {
        if (check()) {
          off();
          resolve();
        }
      });
    });
  });
}

function createRpcHarness(
  db: Database,
  options: {
    readonly nodeId: string;
    readonly label: string;
    readonly clock: FakeClusterClock;
  },
): {
  readonly invoke: (method: string, rawParams?: unknown) => Promise<unknown>;
  readonly getRegistration: (method: string) => RpcMethodRegistration | undefined;
  readonly dispose: () => Promise<void>;
} {
  const rpcs = new Map<string, RpcMethodRegistration>();
  const mod = createClusterModule(db, {
    nodeId: options.nodeId,
    label: options.label,
    clock: options.clock,
  });
  const ctx: ModuleContext = {
    registerRpc: (reg) => {
      rpcs.set(reg.method, reg as RpcMethodRegistration);
    },
    publishEvent: () => ({ seq: 1, ts: options.clock.now(), event: { type: 'settings.updated' } }) as unknown as EventEnvelope,
  };
  void mod.setup(ctx);
  return {
    invoke: async (method: string, rawParams?: unknown): Promise<unknown> => {
      const reg = rpcs.get(method);
      if (!reg) throw new Error(`RPC method not registered: ${method}`);
      const parsed = reg.inputSchema ? reg.inputSchema.parse(rawParams) : rawParams;
      return reg.handler(parsed);
    },
    getRegistration: (method: string) => rpcs.get(method),
    dispose: async () => {
      await mod.dispose?.();
    },
  };
}

async function setupThreeNodeMemoryCluster(clock: FakeClusterClock): Promise<{
  readonly mesh: MemoryClusterMesh;
  readonly dbA: Database;
  readonly dbB: Database;
  readonly dbC: Database;
  readonly storeA: ReturnType<typeof createEphemeralClusterSecretStore>;
  readonly storeB: ReturnType<typeof createEphemeralClusterSecretStore>;
  readonly storeC: ReturnType<typeof createEphemeralClusterSecretStore>;
  readonly nodeA: ClusterGroupRuntime;
  readonly nodeB: ClusterGroupRuntime;
  readonly nodeC: ClusterGroupRuntime;
  readonly groupId: string;
  readonly joinKey: string;
  readonly keysB: ReturnType<typeof generateNodeKeyBundle>;
  readonly keysC: ReturnType<typeof generateNodeKeyBundle>;
  readonly cleanup: () => Promise<void>;
}> {
  const mesh = new MemoryClusterMesh();
  const dbA = new Database(':memory:');
  const dbB = new Database(':memory:');
  const dbC = new Database(':memory:');
  const storeA = createEphemeralClusterSecretStore();
  const storeB = createEphemeralClusterSecretStore();
  const storeC = createEphemeralClusterSecretStore();
  const txA = mesh.attach('node-a');
  const txB = mesh.attach('node-b');
  const txC = mesh.attach('node-c');

  const nodeA = new ClusterGroupRuntime({
    db: dbA,
    nodeId: 'node-a',
    label: 'Alpha',
    version: '4.0.0',
    secretStore: storeA,
    clock,
    transport: txA,
    graceWindowMs: 60_000,
  });
  const nodeB = new ClusterGroupRuntime({
    db: dbB,
    nodeId: 'node-b',
    label: 'Beta',
    version: '4.0.0',
    secretStore: storeB,
    clock,
    transport: txB,
    graceWindowMs: 60_000,
  });
  const nodeC = new ClusterGroupRuntime({
    db: dbC,
    nodeId: 'node-c',
    label: 'Gamma',
    version: '4.0.0',
    secretStore: storeC,
    clock,
    transport: txC,
    graceWindowMs: 60_000,
  });

  const created = await nodeA.createGroup({ name: 'R3 Cluster' });
  const keysB = generateNodeKeyBundle();
  const keysC = generateNodeKeyBundle();

  const admitB = await nodeA.admitMember({
    candidateNodeId: 'node-b',
    candidateLabel: 'Beta',
    candidateVersion: '4.0.0',
    candidatePublicKeys: {
      identityPublicPem: keysB.identityPublicPem,
      agreementPublicPem: keysB.agreementPublicPem,
    },
    joinKey: created.joinKey,
  });
  if (!admitB.ok) throw new Error(`admitB failed: ${admitB.reason}`);
  const joinB = nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle });
  if (!joinB.ok) throw new Error(`joinB failed: ${joinB.reason}`);

  const admitC = await nodeA.admitMember({
    candidateNodeId: 'node-c',
    candidateLabel: 'Gamma',
    candidateVersion: '4.0.0',
    candidatePublicKeys: {
      identityPublicPem: keysC.identityPublicPem,
      agreementPublicPem: keysC.agreementPublicPem,
    },
    joinKey: created.joinKey,
  });
  if (!admitC.ok) throw new Error(`admitC failed: ${admitC.reason}`);
  const joinC = nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle });
  if (!joinC.ok) throw new Error(`joinC failed: ${joinC.reason}`);

  return {
    mesh,
    dbA,
    dbB,
    dbC,
    storeA,
    storeB,
    storeC,
    nodeA,
    nodeB,
    nodeC,
    groupId: created.groupId,
    joinKey: created.joinKey,
    keysB,
    keysC,
    cleanup: async () => {
      await nodeA.dispose();
      await nodeB.dispose();
      await nodeC.dispose();
      txA.close();
      txB.close();
      txC.close();
      dbA.close();
      dbB.close();
      dbC.close();
    },
  };
}

describe('mod-cluster regression suite', () => {
  test('SignedAuthorityDeltaSchema preserves sealedEntries across cluster.authority.mutate -> cluster.group.admit -> cluster.group.join RPC flow', async () => {
    const clock = new FakeClusterClock(1_762_000_000_000);
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const rpcA = createRpcHarness(dbA, { nodeId: 'rpc-node-a', label: 'Node A', clock });
    const rpcB = createRpcHarness(dbB, { nodeId: 'rpc-node-b', label: 'Node B', clock });
    try {
      const created = (await rpcA.invoke('cluster.group.create', { name: 'RPC Sealed Group' })) as {
        groupId: string;
        joinKey: string;
      };

      // Issue sensitive authority entries (job + device-token) via RPC BEFORE admitting Node B
      await rpcA.invoke('cluster.authority.mutate', {
        action: 'issue',
        kind: 'job',
        id: 'nightly-sync',
        state: { schedule: '0 3 * * *', runner: 'rpc-node-a' },
      });
      await rpcA.invoke('cluster.authority.mutate', {
        action: 'issue',
        kind: 'device-token',
        id: 'phone-1',
        state: { deviceName: 'Operator Phone', active: true },
      });

      const keysB = generateNodeKeyBundle();
      const admitRes = (await rpcA.invoke('cluster.group.admit', {
        candidateNodeId: 'rpc-node-b',
        candidateLabel: 'Node B',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: created.joinKey,
      })) as {
        ok: true;
        bundle: {
          groupId: string;
          groupName: string;
          joinVerifier: string;
          joinKeyFingerprint: string;
          authorityDelta: SignedAuthorityDelta;
          senderPublicKeys: { identityPublicPem: string; agreementPublicPem: string };
          configSnapshot: { entries: Record<string, unknown> };
        };
      };
      expect(admitRes.ok).toBe(true);
      expect(admitRes.bundle.authorityDelta.sealedEntries?.['rpc-node-b']).toBeDefined();

      // Join Node B via RPC (Zod parses SignedAuthorityDeltaSchema — MUST NOT strip sealedEntries!)
      const joinRes = (await rpcB.invoke('cluster.group.join', {
        nodeKeys: keysB,
        bundle: admitRes.bundle,
      })) as { ok: boolean; keyGeneration?: number; reason?: string };
      expect(joinRes.ok).toBe(true);
      expect(joinRes.keyGeneration).toBe(1);

      // Node B unsealed and merged BOTH sensitive entries cleanly
      const authStatusB = (await rpcB.invoke('cluster.authority.status', {})) as {
        document: AuthorityDocument | null;
      };
      expect(authStatusB.document?.entries[authorityEntryKey('job', 'nightly-sync')]?.state.schedule).toBe('0 3 * * *');
      expect(authStatusB.document?.entries[authorityEntryKey('device-token', 'phone-1')]?.state.deviceName).toBe(
        'Operator Phone',
      );
    } finally {
      await rpcA.dispose();
      await rpcB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('WsMeshTransport drops & closes unauthenticated pre-auth traffic, closes outbound+inbound sockets on eviction, blocks mesh.challenge poisoning, and revokes @ nodeIds', async () => {
    const clock = new FakeClusterClock(1_762_100_000_000);
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const dbC = new Database(':memory:');
    const meshA = new WsMeshTransport();
    const meshB = new WsMeshTransport();
    const meshC = new WsMeshTransport();
    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      label: 'A',
      version: '4.0.0',
      clock,
      transport: meshA,
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      label: 'B',
      version: '4.0.0',
      clock,
      transport: meshB,
    });
    const nodeCId = 'node-c';
    const nodeC = new ClusterGroupRuntime({
      db: dbC,
      nodeId: nodeCId,
      label: 'Alice Laptop',
      version: '4.0.0',
      clock,
      transport: meshC,
    });

    let rogueWs: WebSocket | null = null;
    try {
      const infoA = meshA.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-a' });
      const infoB = meshB.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-b' });
      const infoC = meshC.listen({ host: '127.0.0.1', port: 0, localNodeId: nodeCId });

      // Connect A -> C (outbound from A to C!), B -> A, C -> B
      await meshA.connectPeer({ peerId: nodeCId, url: infoC.url }, { localNodeId: 'node-a' });
      await meshB.connectPeer({ peerId: 'node-a', url: infoA.url }, { localNodeId: 'node-b' });
      await meshC.connectPeer({ peerId: 'node-b', url: infoB.url }, { localNodeId: nodeCId });

      const created = await nodeA.createGroup({ name: 'Mesh Auth Hardened' });
      const keysB = generateNodeKeyBundle();
      const keysC = generateNodeKeyBundle();

      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysB.identityPublicPem, agreementPublicPem: keysB.agreementPublicPem },
        joinKey: created.joinKey,
      });
      if (!admitB.ok) throw new Error(`admitB failed: ${admitB.reason}`);
      const bAuthedAtA = waitForPeerAuthenticated(meshA, 'node-b');
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);
      await bAuthedAtA;

      const admitC = await nodeA.admitMember({
        candidateNodeId: nodeCId,
        candidateLabel: 'Alice Laptop',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysC.identityPublicPem, agreementPublicPem: keysC.agreementPublicPem },
        joinKey: created.joinKey,
      });
      if (!admitC.ok) throw new Error(`admitC failed: ${admitC.reason}`);
      const cAuthedAtB = waitForPeerAuthenticated(meshB, nodeCId);
      const aAuthedAtC = waitForPeerAuthenticated(meshC, 'node-a');
      const cAuthedAtA = waitForPeerAuthenticated(meshA, nodeCId);
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);
      await Promise.all([cAuthedAtB, aAuthedAtC, cAuthedAtA]);

      expect(meshA.connectedPeerIds()).toContain(nodeCId);
      expect(meshB.authenticatedPeerIds()).toContain(nodeCId);

      // 1. Unauthenticated inbound socket CANNOT inject frames (e.g. mesh.challenge) to listeners,
      //    and repeated invalid pre-auth traffic closes the socket and frees the slot!
      const listenerSawRogue: string[] = [];
      const stopWatchA = meshA.onMessage((from, raw) => {
        if (raw.includes('ROGUE_INJECT')) listenerSawRogue.push(`${from}:${raw}`);
      });

      rogueWs = new WebSocket(`${infoA.url}?peerId=node-b`);
      const rogueClosed = new Promise<number>((resolve) => {
        rogueWs!.addEventListener('close', (ev) => resolve(ev.code));
      });
      await new Promise<void>((resolve, reject) => {
        rogueWs!.addEventListener('message', (ev) => {
          if (typeof ev.data === 'string' && ev.data.includes('mesh.challenge')) resolve();
        });
        rogueWs!.addEventListener('error', () => reject(new Error('rogue ws error')));
      });

      // Send 5 invalid pre-auth frames (including poisoned mesh.challenge!) -> none reach listeners, 5th closes socket
      for (let i = 0; i < 5; i += 1) {
        rogueWs.send(
          JSON.stringify({
            kind: 'mesh.challenge',
            challenge: `ROGUE_INJECT_CHALLENGE_${i}`,
          }),
        );
      }
      const closeCode = await rogueClosed;
      stopWatchA();
      expect(closeCode).toBe(1008);
      expect(listenerSawRogue).toEqual([]);
      // Only legitimate node-b remains in meshA's inboundSockets
      expect(meshA.inboundConnectionCount()).toBe(1);

      // 2. Evicting `node-c` (and proving logicalMemberNodeId always strips the reserved `@` slot suffix
      //    so neither rejoined `@`-suffixed slots nor spoofed `state.nodeId` with `@` can bypass revocation):
      //    - Node A closes & deletes its OUTBOUND socket to `node-c` (no post-eviction outbound leak!)
      //    - Node B resolves logicalId via `logicalMemberNodeId` and closes & deletes `node-c`'s INBOUND socket!
      expect(
        logicalMemberNodeId({
          kind: 'member',
          id: 'alice@laptop',
          revision: 1,
          origin: 'node-a',
          state: { nodeId: 'alice@laptop' },
        }),
      ).toBe('alice');
      expect(
        logicalMemberNodeId({
          kind: 'member',
          id: 'node-c@fp2',
          revision: 2,
          origin: 'node-a',
          state: { nodeId: 'node-c' },
        }),
      ).toBe('node-c');
      const framesReceivedAtCAfterEvict: string[] = [];
      const stopWatchC = meshC.onMessage((_from, raw) => {
        if (raw.includes('POST_EVICT_SECRET') || raw.includes('encryptedPayload')) {
          framesReceivedAtCAfterEvict.push(raw);
        }
      });

      const bSawRevocation = waitForCondition(meshB, () => nodeB.isMemberRevoked(nodeCId));
      const evict = nodeA.forgetMember(nodeCId, 'device-lost');
      expect(evict.ok).toBe(true);
      await bSawRevocation;

      // Node A purged its outbound socket to `alice@laptop`
      expect(meshA.connectedPeerIds()).not.toContain(nodeCId);
      expect(meshA.outboundConnectionCount()).toBe(0);

      // Node B resolved `alice@laptop` cleanly (despite `@`) and closed & purged its inbound socket!
      expect(meshB.authenticatedPeerIds()).not.toContain(nodeCId);
      expect(meshB.connectedPeerIds()).not.toContain(nodeCId);
      expect(meshB.inboundConnectionCount()).toBe(0);

      // Broadcast a post-eviction frame on Node A -> Node B receives it, evicted Node C receives ZERO!
      const bGotPostEvict = waitForEnvelope(nodeB, (e) => e.kind === 'custom.post_evict_probe');
      nodeA.sendEnvelope('custom.post_evict_probe', { marker: 'POST_EVICT_SECRET' });
      await bGotPostEvict;
      stopWatchC();
      expect(framesReceivedAtCAfterEvict).toEqual([]);
    } finally {
      rogueWs?.close();
      await nodeA.dispose();
      await nodeB.dispose();
      await nodeC.dispose();
      meshA.dispose();
      meshB.dispose();
      meshC.dispose();
      dbA.close();
      dbB.close();
      dbC.close();
    }
  });

  test('verifyAndApplyAuthorityDelta fails closed when sealedEntries[localNodeId] or sealedKeyEpochs[localNodeId] is corrupted or malformed', () => {
    const keysA = generateNodeKeyBundle();
    const keysB = generateNodeKeyBundle();
    const keysOther = generateNodeKeyBundle();
    const groupId = 'g0123456789abcdef';

    const baseDoc: AuthorityDocument = {
      groupId,
      entries: {
        'member:node-a': {
          kind: 'member',
          id: 'node-a',
          revision: 1,
          origin: 'node-a',
          state: {
            nodeId: 'node-a',
            identityPublicPem: keysA.identityPublicPem,
            agreementPublicPem: keysA.agreementPublicPem,
          },
        },
      },
    };
    const publicGroupEntry: AuthorityEntry = {
      kind: 'group',
      id: groupId,
      revision: 1,
      origin: 'node-a',
      state: { name: 'Renamed' },
    };
    const sensitiveJob: AuthorityEntry = {
      kind: 'job',
      id: 'job-1',
      revision: 1,
      origin: 'node-a',
      state: { cmd: 'sync' },
    };

    const signDelta = (unsigned: Omit<SignedAuthorityDelta, 'signature'>): SignedAuthorityDelta => ({
      ...unsigned,
      signature: signWithIdentity(keysA.identityPrivatePem, canonicalJson(unsigned)),
    });

    // 1. sealedEntries[node-b] encrypted for WRONG recipient key -> MUST fail closed (NOT silently apply public entries!)
    const wrongKeyDek = generateSymmetricGroupKey();
    const badSealedEntriesDelta = signDelta({
      groupId,
      senderNodeId: 'node-a',
      entries: [publicGroupEntry],
      sealedEntries: {
        'node-b': sealForMember(
          keysOther.agreementPublicPem,
          wrongKeyDek,
          AUTHORITY_SEAL_CONTEXT,
          `${groupId}:node-a`,
        ),
      },
      sealedEntriesCiphertext: encryptGroupPayload({
        groupKeyBase64Url: wrongKeyDek,
        groupId,
        gen: 1,
        plaintext: JSON.stringify([sensitiveJob]),
        aad: `${AUTHORITY_SEAL_CONTEXT}:${groupId}:node-a`,
      }),
    });
    const res1 = verifyAndApplyAuthorityDelta({
      doc: baseDoc,
      delta: badSealedEntriesDelta,
      senderKeys: { identityPublicPem: keysA.identityPublicPem, agreementPublicPem: keysA.agreementPublicPem },
      localNodeId: 'node-b',
      localAgreementPrivatePem: keysB.agreementPrivatePem,
    });
    expect(res1.ok).toBe(false);
    expect(res1.reason).toMatch(/unseal sensitive authority entries/i);
    expect(res1.doc).toBe(baseDoc); // original doc unchanged!

    // 2. sealedKeyEpochs[node-b] malformed envelope shape -> MUST fail closed
    const malformedEpochEnvDelta = signDelta({
      groupId,
      senderNodeId: 'node-a',
      entries: [publicGroupEntry],
      sealedKeyEpochs: {
        'node-b': { version: 1, context: '' } as unknown as NonNullable<SignedAuthorityDelta['sealedKeyEpochs']>[string],
      },
    });
    const res2 = verifyAndApplyAuthorityDelta({
      doc: baseDoc,
      delta: malformedEpochEnvDelta,
      senderKeys: { identityPublicPem: keysA.identityPublicPem, agreementPublicPem: keysA.agreementPublicPem },
      localNodeId: 'node-b',
      localAgreementPrivatePem: keysB.agreementPrivatePem,
    });
    expect(res2.ok).toBe(false);
    expect(res2.reason).toMatch(/Malformed sealedKeyEpochs/i);
    expect(res2.doc).toBe(baseDoc);

    // 3. sealedKeyEpochs[node-b] encrypted for WRONG recipient key -> MUST fail closed
    const badKeyEpochDecryptDelta = signDelta({
      groupId,
      senderNodeId: 'node-a',
      entries: [publicGroupEntry],
      sealedKeyEpochs: {
        'node-b': sealForMember(
          keysOther.agreementPublicPem,
          JSON.stringify({ gen: 2, keyBase64Url: generateSymmetricGroupKey() }),
          AUTHORITY_KEY_EPOCH_CONTEXT,
          `${groupId}:node-a`,
        ),
      },
    });
    const res3 = verifyAndApplyAuthorityDelta({
      doc: baseDoc,
      delta: badKeyEpochDecryptDelta,
      senderKeys: { identityPublicPem: keysA.identityPublicPem, agreementPublicPem: keysA.agreementPublicPem },
      localNodeId: 'node-b',
      localAgreementPrivatePem: keysB.agreementPrivatePem,
    });
    expect(res3.ok).toBe(false);
    expect(res3.reason).toMatch(/Failed to unseal key epoch/i);
    expect(res3.doc).toBe(baseDoc);

    // 4. sealedKeyEpochs[node-b] decrypts to malformed payload (invalid gen) -> MUST fail closed
    const badEpochPayloadDelta = signDelta({
      groupId,
      senderNodeId: 'node-a',
      entries: [publicGroupEntry],
      sealedKeyEpochs: {
        'node-b': sealForMember(
          keysB.agreementPublicPem,
          JSON.stringify({ gen: 0, keyBase64Url: '' }),
          AUTHORITY_KEY_EPOCH_CONTEXT,
          `${groupId}:node-a`,
        ),
      },
    });
    const res4 = verifyAndApplyAuthorityDelta({
      doc: baseDoc,
      delta: badEpochPayloadDelta,
      senderKeys: { identityPublicPem: keysA.identityPublicPem, agreementPublicPem: keysA.agreementPublicPem },
      localNodeId: 'node-b',
      localAgreementPrivatePem: keysB.agreementPrivatePem,
    });
    expect(res4.ok).toBe(false);
    expect(res4.reason).toMatch(/Invalid gen or keyBase64Url/i);
    expect(res4.doc).toBe(baseDoc);
  });

  test('ClusterGroupRuntime.handleIncomingRaw rejects symmetric envelopes from fabricated non-member senderIds', async () => {
    const clock = new FakeClusterClock(1_762_200_000_000);
    const ctx = await setupThreeNodeMemoryCluster(clock);
    try {
      const matA = JSON.parse(ctx.storeA.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as {
        keyEpochs: Array<{ gen: number; keyBase64Url: string; createdAt: number }>;
      };
      const forgedRing = new ClusterKeyring(matA.keyEpochs);
      const fabricatedEnv = forgedRing.seal({
        groupId: ctx.groupId,
        senderId: 'phantom-non-member',
        kind: 'config.delta',
        payload: {
          entries: {
            'automation.spoofed': {
              path: 'automation.spoofed',
              revision: 1,
              origin: 'phantom-non-member',
              deleted: false,
              value: true,
              updatedAt: clock.now(),
            },
          },
        },
        nowMs: clock.now(),
      });

      const receivedAtB: ClusterEnvelope[] = [];
      const off = ctx.nodeB.onEnvelope((e) => receivedAtB.push(e));
      const rejBefore = ctx.nodeB.getTelemetry().rejectedFrames;

      const spoofTx = ctx.mesh.attach('phantom-non-member');
      try {
        spoofTx.send('node-b', JSON.stringify(fabricatedEnv));
      } finally {
        spoofTx.close();
        off();
      }

      expect(ctx.nodeB.isMemberRevoked('phantom-non-member')).toBe(false);
      expect(ctx.nodeB.getTelemetry().rejectedFrames).toBeGreaterThan(rejBefore);
      expect(ctx.nodeB.getTelemetry().lastRejectionReason).toMatch(/unknown or revoked/i);
      expect(receivedAtB).toEqual([]);
      expect(ctx.nodeB.getConfigReplica().entries['automation.spoofed']).toBeUndefined();
    } finally {
      await ctx.cleanup();
    }
  });

  test('ConfigSnapshotTransfers rejects array entries without poisoning minAcceptedEpoch & runtime rejects chunk.epoch > currentGen', async () => {
    const clock = new FakeClusterClock(1_762_300_000_000);
    const receiver = new ConfigSnapshotTransfers(() => clock.now());

    // 1. Array entries `{ "entries": [] }` at high epoch MUST be rejected BEFORE updating minAcceptedEpoch
    const arrayEntriesBuf = Buffer.from(JSON.stringify({ entries: [] }), 'utf8');
    const arrayChunk: ConfigSnapshotChunk = {
      transferId: 'poison-array-entries',
      senderId: 'node-a',
      epoch: 999,
      index: 0,
      totalChunks: 1,
      sha256: createHash('sha256').update(arrayEntriesBuf).digest('hex'),
      dataBase64: arrayEntriesBuf.toString('base64'),
    };
    const arrayRes = receiver.receiveChunk(arrayChunk);
    expect(arrayRes.status).toBe('rejected');
    expect(receiver.getMinAcceptedEpoch()).toBe(0);

    // Also test root-level array `[]`
    const rootArrayBuf = Buffer.from('[]', 'utf8');
    const rootArrayRes = receiver.receiveChunk({
      transferId: 'poison-root-array',
      senderId: 'node-a',
      epoch: 999,
      index: 0,
      totalChunks: 1,
      sha256: createHash('sha256').update(rootArrayBuf).digest('hex'),
      dataBase64: rootArrayBuf.toString('base64'),
    });
    expect(rootArrayRes.status).toBe('rejected');
    expect(receiver.getMinAcceptedEpoch()).toBe(0);

    // Valid snapshot at epoch 1 still succeeds because minAcceptedEpoch was NOT poisoned
    const validChunks = encodeConfigSnapshotChunks({
      transferId: 'valid-snap-1',
      senderId: 'node-a',
      epoch: 1,
      snapshot: {
        entries: {
          'automation.enabled': {
            path: 'automation.enabled',
            revision: 1,
            origin: 'node-a',
            deleted: false,
            value: true,
            updatedAt: clock.now(),
          },
        },
      },
    });
    const validRes = receiver.receiveChunk(validChunks[0]!);
    expect(validRes.status).toBe('complete');
    expect(receiver.getMinAcceptedEpoch()).toBe(1);

    // 2. Wire-level ClusterGroupRuntime rejects config.snapshot.chunk whose epoch > keyring.getCurrentGeneration()
    const ctx = await setupThreeNodeMemoryCluster(clock);
    try {
      expect(ctx.nodeB.getStatus().keyGeneration).toBe(1);
      const futureChunks = encodeConfigSnapshotChunks({
        transferId: 'future-epoch-poison',
        senderId: 'node-a',
        epoch: 500,
        snapshot: { entries: {} },
      });
      const rejBefore = ctx.nodeB.getTelemetry().rejectedFrames;
      ctx.nodeA.sendEnvelope('config.snapshot.chunk', futureChunks[0]!, 'node-b');
      expect(ctx.nodeB.getTelemetry().rejectedFrames).toBeGreaterThan(rejBefore);
      expect(ctx.nodeB.getTelemetry().lastRejectionReason).toMatch(/future epoch/i);

      // Legitimate snapshot at current generation (1) still succeeds cleanly!
      ctx.nodeA.setReplicatedConfig('automation.afterFutureReject', 'ok');
      const sentCount = ctx.nodeA.sendConfigSnapshot('node-b', 1);
      expect(sentCount).toBeGreaterThanOrEqual(1);
      expect(ctx.nodeB.getConfigReplica().entries['automation.afterFutureReject']?.value).toBe('ok');
    } finally {
      await ctx.cleanup();
    }
  });

  test('ElectionNode yieldCooldownMs / tryReserveYield damps rebalance yields to at most one per cooldown window', async () => {
    const clock = new FakeClusterClock(1_762_400_000_000);
    const mesh = new MemoryClusterMesh();
    const txA = mesh.attach('node-a');
    const txB = mesh.attach('node-b');

    const surfaces = [
      telegramSurface('1001:ignored'),
      telegramSurface('1002:ignored'),
      telegramSurface('1003:ignored'),
      telegramSurface('1004:ignored'),
    ];
    const surfaceIds = surfaces.map((s) => surfaceIdFor(s));

    const yieldsFromA: ElectionMessage[] = [];
    const eA = new ElectionNode({
      nodeId: 'node-a',
      version: '4.0.0',
      clock,
      send: (m) => {
        if (m.type === 'yield' && m.reason === 'rebalance') yieldsFromA.push(m);
        txA.send('*', JSON.stringify(m));
      },
      timing: { heartbeatIntervalMs: 1_000, peerTimeoutMs: 6_000, contestWindowMs: 2_000, yieldCooldownMs: 5_000 },
    });
    const eB = new ElectionNode({
      nodeId: 'node-b',
      version: '4.0.0',
      clock,
      send: (m) => txB.send('*', JSON.stringify(m)),
      timing: { heartbeatIntervalMs: 1_000, peerTimeoutMs: 6_000, contestWindowMs: 2_000, yieldCooldownMs: 5_000 },
    });

    try {
      txA.onMessage((_from, raw) => eA.handleMessage(JSON.parse(raw) as ElectionMessage));
      txB.onMessage((_from, raw) => eB.handleMessage(JSON.parse(raw) as ElectionMessage));

      for (let i = 0; i < surfaces.length; i += 1) {
        const s = surfaces[i]!;
        const gateA: ClusterConsumerGate = { id: `a-${i}`, surface: s, start: async () => {}, stop: async () => {} };
        eA.registerGate(gateA);
      }

      // Node A starts alone and wins ALL 4 surfaces
      eA.start();
      clock.advance(4_000);
      await eA.waitUntilSettled();
      expect(eA.localHoldingsCount()).toBe(4);
      expect(yieldsFromA.length).toBe(0);

      // Node B joins with 0 holdings (imbalance gap = 4 >= 2)
      for (let i = 0; i < surfaces.length; i += 1) {
        const s = surfaces[i]!;
        const gateB: ClusterConsumerGate = { id: `b-${i}`, surface: s, start: async () => {}, stop: async () => {} };
        eB.registerGate(gateB);
      }
      eB.start();
      await Promise.all([eA.waitUntilSettled(), eB.waitUntilSettled()]);

      // Immediately after Node B announces on all 4 surfaces, Node A yields AT MOST ONE surface (NO cascade!)
      expect(yieldsFromA.length).toBe(1);
      expect(eA.localHoldingsCount()).toBe(3);

      // Advance 3s (still < 5s yieldCooldownMs): Node B takes the 1 yielded surface (now 3 vs 1),
      // Node A MUST NOT yield a second surface yet while inside cooldown!
      clock.advance(3_000);
      await Promise.all([eA.waitUntilSettled(), eB.waitUntilSettled()]);
      expect(yieldsFromA.length).toBe(1);
      expect(eA.localHoldingsCount()).toBe(3);
      expect(eB.localHoldingsCount()).toBe(1);

      // Advance another 3s (total 6s >= 5s yieldCooldownMs): cooldown expired, gap 3-1=2 >= 2 -> yields 1 more surface!
      clock.advance(3_000);
      await Promise.all([eA.waitUntilSettled(), eB.waitUntilSettled()]);
      expect(yieldsFromA.length).toBe(2);

      // Allow Node B to win the second yielded surface -> settles cleanly at 2 vs 2 with ZERO further yields!
      clock.advance(4_000);
      await Promise.all([eA.waitUntilSettled(), eB.waitUntilSettled()]);
      expect(eA.localHoldingsCount()).toBe(2);
      expect(eB.localHoldingsCount()).toBe(2);
      expect(yieldsFromA.length).toBe(2);
      // Every surface has strictly one holder
      for (const sid of surfaceIds) {
        expect(eA.holdsSurface(sid) !== eB.holdsSurface(sid)).toBe(true);
      }
    } finally {
      await Promise.all([eA.stop(), eB.stop()]);
      txA.close();
      txB.close();
    }
  });

  test('DISALLOWED_REPLICATED_SECRET_PREFIXES blocks cloudflare_ / op_ / otel_ and classifyConfigPath allowlists exact daemon.timezone', async () => {
    for (const blocked of [
      'CLOUDFLARE_API_TOKEN',
      'cloudflare_ai_gateway_token',
      'OP_SERVICE_ACCOUNT_TOKEN',
      'op_vault_key',
      'OTEL_EXPORTER_OTLP_AUTH_HEADER',
      'otel_collector_token',
    ]) {
      expect(isReplicableConfigSecretKey(blocked)).toBe(false);
    }

    expect(classifyConfigPath('daemon.timezone')).toEqual({ replicate: true, domain: 'daemon.' });
    expect(classifyConfigPath('daemon.port').replicate).toBe(false);
    expect(classifyConfigPath('daemon.pidFile').replicate).toBe(false);
    expect(classifyConfigPath('daemon.timezone.extra').replicate).toBe(false);

    const clock = new FakeClusterClock(1_762_500_000_000);
    const ctx = await setupThreeNodeMemoryCluster(clock);
    try {
      expect(() => ctx.nodeA.replicateSecret('CLOUDFLARE_API_TOKEN', 'synthetic-cf-val')).toThrow(/not permitted/i);
      expect(() => ctx.nodeA.replicateSecret('OP_SERVICE_ACCOUNT_TOKEN', 'synthetic-op-val')).toThrow(/not permitted/i);
      expect(() => ctx.nodeA.replicateSecret('OTEL_EXPORTER_OTLP_AUTH_HEADER', 'synthetic-otel-val')).toThrow(
        /not permitted/i,
      );

      // daemon.timezone replicates across cluster peers
      ctx.nodeA.setReplicatedConfig('daemon.timezone', 'America/New_York');
      expect(ctx.nodeB.getConfigReplica().entries['daemon.timezone']?.value).toBe('America/New_York');
      expect(() => ctx.nodeA.setReplicatedConfig('daemon.pidFile', '/tmp/gv.pid')).toThrow(/Machine-local/i);
    } finally {
      await ctx.cleanup();
    }
  });

  test('mutateAuthority and cluster.authority.mutate RPC reject lifecycle kinds and invalid/prototype/overlong entry IDs', async () => {
    const clock = new FakeClusterClock(1_762_600_000_000);
    const ctx = await setupThreeNodeMemoryCluster(clock);
    const dbRpc = new Database(':memory:');
    const rpc = createRpcHarness(dbRpc, { nodeId: 'rpc-auth-node', label: 'RPC Auth', clock });
    try {
      const digestBefore = ctx.nodeA.getAuthorityHead()!.digest;
      const digestBeforeB = ctx.nodeB.getAuthorityHead()!.digest;

      // Direct mutateAuthority rejects lifecycle kinds (member, key-epoch, group) for both issue & revoke
      for (const lifecycleKind of ['member', 'key-epoch', 'group'] as const satisfies readonly AuthorityKind[]) {
        expect(() =>
          ctx.nodeA.mutateAuthority({
            action: 'issue',
            kind: lifecycleKind,
            id: 'forged-id',
            state: { forged: true },
          }),
        ).toThrow(/lifecycle-managed/i);
        expect(() =>
          ctx.nodeA.mutateAuthority({
            action: 'revoke',
            kind: lifecycleKind,
            id: 'node-b',
            reason: 'bypass',
          }),
        ).toThrow(/lifecycle-managed/i);
      }

      // Direct mutateAuthority rejects prototype keys, empty/whitespace IDs, and overlong IDs (> 256)
      for (const badId of ['constructor', '__proto__', 'prototype', '', '   ', 'x'.repeat(257)]) {
        expect(() =>
          ctx.nodeA.mutateAuthority({
            action: 'issue',
            kind: 'job',
            id: badId,
            state: { bad: true },
          }),
        ).toThrow();
      }

      // Neither Node A nor Node B authority state changed!
      expect(ctx.nodeA.getAuthorityHead()!.digest).toBe(digestBefore);
      expect(ctx.nodeB.getAuthorityHead()!.digest).toBe(digestBeforeB);

      // RPC Zod schema also rejects lifecycle kinds, prototype keys, and overlong IDs
      await rpc.invoke('cluster.group.create', { name: 'Mutate Guard Group' });
      const reg = rpc.getRegistration('cluster.authority.mutate');
      expect(reg?.inputSchema).toBeDefined();
      expect(
        reg!.inputSchema!.safeParse({ action: 'issue', kind: 'member', id: 'm1', state: {} }).success,
      ).toBe(false);
      expect(
        reg!.inputSchema!.safeParse({ action: 'issue', kind: 'key-epoch', id: '99', state: {} }).success,
      ).toBe(false);
      expect(
        reg!.inputSchema!.safeParse({ action: 'issue', kind: 'group', id: 'g1', state: {} }).success,
      ).toBe(false);
      expect(
        reg!.inputSchema!.safeParse({ action: 'issue', kind: 'job', id: 'constructor', state: {} }).success,
      ).toBe(false);
      expect(
        reg!.inputSchema!.safeParse({ action: 'issue', kind: 'job', id: 'a'.repeat(257), state: {} }).success,
      ).toBe(false);
      expect(
        reg!.inputSchema!.safeParse({ action: 'issue', kind: 'job', id: 'valid-job-1', state: { ok: true } }).success,
      ).toBe(true);
    } finally {
      await rpc.dispose();
      dbRpc.close();
      await ctx.cleanup();
    }
  });

  test('broadcastEnvelope returns null cleanly when currentKey is revoked (no unhandled seal throw on evicted node)', async () => {
    const clock = new FakeClusterClock(1_762_700_000_000);
    const ctx = await setupThreeNodeMemoryCluster(clock);
    try {
      // Evict nodeC -> nodeC receives self-revocation and revokes all its keyring epochs
      expect(ctx.nodeA.forgetMember('node-c', 'evicted').ok).toBe(true);
      await ctx.nodeC.waitUntilSettled();
      expect(ctx.nodeC.isMemberRevoked('node-c')).toBe(true);

      // Evicted node fails closed with explicit revocation error (never an unhandled keyring seal error)
      expect(() => ctx.nodeC.setReplicatedConfig('automation.afterEvict', 'local')).toThrow(/revoked from the cluster group/i);
      expect(() => ctx.nodeC.sendConfigSnapshot('*')).toThrow(/revoked from the cluster group/i);

      // Explicit sendEnvelope still throws its clear error
      expect(() => ctx.nodeC.sendEnvelope('custom.ping', { hi: true })).toThrow(/no active symmetric group key/i);

      // Sibling check: evicted node with revoked key cannot admit new members
      const freshKeys = generateNodeKeyBundle();
      const admitFromEvicted = await ctx.nodeC.admitMember({
        candidateNodeId: 'node-d',
        candidateLabel: 'D',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: freshKeys.identityPublicPem,
          agreementPublicPem: freshKeys.agreementPublicPem,
        },
        joinKey: ctx.joinKey,
      });
      expect(admitFromEvicted.ok).toBe(false);
    } finally {
      await ctx.cleanup();
    }
  });

  test('ElectionNode.stop() includes fencingToken on shutdown yield & canonicalJson maps undefined array elements to null', async () => {
    // 1. ElectionNode.stop() emits fencingToken on shutdown yield
    const clock = new FakeClusterClock(1_762_800_000_000);
    const sent: ElectionMessage[] = [];
    const surface = telegramSurface('9001:ignored');
    const surfaceId = surfaceIdFor(surface);
    const node = new ElectionNode({
      nodeId: 'shutdown-node',
      version: '4.0.0',
      clock,
      send: (m) => sent.push(m),
      timing: { heartbeatIntervalMs: 1_000, peerTimeoutMs: 5_000, contestWindowMs: 2_000 },
    });
    try {
      node.registerGate({ id: 'g-1', surface, start: async () => {}, stop: async () => {} });
      node.start();
      clock.advance(4_000);
      await node.waitUntilSettled();
      expect(node.holdsSurface(surfaceId)).toBe(true);
      const activeToken = node.fencingTokenOf(surfaceId);
      expect(activeToken).toBeGreaterThanOrEqual(1);

      await node.stop();
      const shutdownYield = sent.find((m) => m.type === 'yield' && m.reason === 'shutdown');
      expect(shutdownYield).toBeDefined();
      expect(shutdownYield?.fencingToken).toBe(activeToken);
    } finally {
      await node.stop();
    }

    // 2. canonicalJson maps undefined (and sparse) array elements to null, matching JSON.stringify
    const withUndefined = [1, undefined, 'x'];
    expect(canonicalJson(withUndefined)).toBe('[1,null,"x"]');
    expect(canonicalJson(withUndefined)).toBe(JSON.stringify(withUndefined));
    expect(JSON.parse(canonicalJson(withUndefined))).toEqual([1, null, 'x']);

    // Sparse array hole
    const sparse = new Array<number | undefined>(3);
    sparse[0] = 10;
    sparse[2] = 30;
    expect(canonicalJson(sparse)).toBe('[10,null,30]');
    expect(canonicalJson(sparse)).toBe(JSON.stringify(sparse));

    // Nested object inside array: object omits undefined keys, array maps undefined elements to null
    expect(canonicalJson([{ z: 1, a: undefined, m: [undefined, 2] }, undefined])).toBe(
      '[{"m":[null,2],"z":1},null]',
    );
  });
});
