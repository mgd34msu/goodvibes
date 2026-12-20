import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  buildSignedAuthorityDelta,
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  ClusterGroupRuntime,
  ClusterKeyring,
  createEphemeralClusterSecretStore,
  ElectionNode,
  FakeClusterClock,
  generateGroupId,
  generateNodeKeyBundle,
  generateSymmetricGroupKey,
  isLogicalMemberActive,
  isValidSymmetricGroupKey,
  MemoryClusterMesh,
  providerSurface,
  type ClusterConsumerGate,
  type ClusterTransport,
  type ElectionMessage,
  type NodePublicKeys,
  type SignedAuthorityDelta,
} from './index.ts';

function openMemDb(): Database {
  return new Database(':memory:');
}

function makeGate(id: string, surfaceName: string): {
  readonly gate: ClusterConsumerGate;
  readonly events: string[];
} {
  const events: string[] = [];
  const gate: ClusterConsumerGate = {
    id,
    surface: providerSurface('custom', surfaceName),
    async start() {
      events.push('start');
    },
    async stop() {
      events.push('stop');
    },
  };
  return { gate, events };
}

interface ThreeNodeFixture {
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
  dispose(): Promise<void>;
}

async function setupThreeNodeCluster(
  clock: FakeClusterClock,
  names: readonly [string, string, string],
): Promise<ThreeNodeFixture> {
  const [idA, idB, idC] = names;
  const mesh = new MemoryClusterMesh();
  const dbA = openMemDb();
  const dbB = openMemDb();
  const dbC = openMemDb();
  const storeA = createEphemeralClusterSecretStore();
  const storeB = createEphemeralClusterSecretStore();
  const storeC = createEphemeralClusterSecretStore();

  const nodeA = new ClusterGroupRuntime({
    db: dbA,
    nodeId: idA,
    label: idA,
    clock,
    secretStore: storeA,
    transport: mesh.attach(idA),
  });
  const nodeB = new ClusterGroupRuntime({
    db: dbB,
    nodeId: idB,
    label: idB,
    clock,
    secretStore: storeB,
    transport: mesh.attach(idB),
  });
  const nodeC = new ClusterGroupRuntime({
    db: dbC,
    nodeId: idC,
    label: idC,
    clock,
    secretStore: storeC,
    transport: mesh.attach(idC),
  });

  const created = await nodeA.createGroup({ name: 'r13-cluster' });
  const keysB = generateNodeKeyBundle();
  const admitB = await nodeA.admitMember({
    joinKey: created.joinKey,
    candidateNodeId: idB,
    candidateLabel: idB,
    candidateVersion: '4.0.0',
    candidatePublicKeys: {
      identityPublicPem: keysB.identityPublicPem,
      agreementPublicPem: keysB.agreementPublicPem,
    },
  });
  expect(admitB.ok).toBe(true);
  if (!admitB.ok) throw new Error(admitB.reason);
  expect(nodeB.joinFromAdmissionBundle({ bundle: admitB.bundle, nodeKeys: keysB }).ok).toBe(true);

  const keysC = generateNodeKeyBundle();
  const admitC = await nodeA.admitMember({
    joinKey: created.joinKey,
    candidateNodeId: idC,
    candidateLabel: idC,
    candidateVersion: '4.0.0',
    candidatePublicKeys: {
      identityPublicPem: keysC.identityPublicPem,
      agreementPublicPem: keysC.agreementPublicPem,
    },
  });
  expect(admitC.ok).toBe(true);
  if (!admitC.ok) throw new Error(admitC.reason);
  expect(nodeC.joinFromAdmissionBundle({ bundle: admitC.bundle, nodeKeys: keysC }).ok).toBe(true);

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
    async dispose() {
      await nodeA.dispose();
      await nodeB.dispose();
      await nodeC.dispose();
      dbA.close();
      dbB.close();
      dbC.close();
    },
  };
}

function readPersistedKeyEpochs(store: ReturnType<typeof createEphemeralClusterSecretStore>): Array<{
  readonly gen: number;
  readonly keyBase64Url: string;
  readonly createdAt: number;
  readonly rotatedOutAt?: number | undefined;
  readonly revoked?: boolean | undefined;
}> {
  const raw = store.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY);
  if (!raw) throw new Error('Missing persisted group material');
  const parsed = JSON.parse(raw) as {
    keyEpochs: Array<{
      gen: number;
      keyBase64Url: string;
      createdAt: number;
      rotatedOutAt?: number | undefined;
      revoked?: boolean | undefined;
    }>;
  };
  return parsed.keyEpochs;
}

describe('security & convergence regressions', () => {
  test('handleIncomingRaw enforces strict fail-closed sender binding (rejects empty fromPeerId and inbound_<hex> placeholder)', async () => {
    const clock = new FakeClusterClock(1_765_000_000_000);
    const dbA = openMemDb();
    const dbB = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();

    let deliverToA: ((fromPeerId: string, raw: string) => void) | null = null;
    const transportA: ClusterTransport = {
      send() {},
      onMessage(handler) {
        deliverToA = handler;
        return () => {
          deliverToA = null;
        };
      },
      close() {},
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
    });

    try {
      const created = await nodeA.createGroup({ name: 'strict-sender-binding' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'node-b',
        candidateLabel: 'node-b',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
      });
      expect(admitB.ok).toBe(true);
      if (!admitB.ok) throw new Error(admitB.reason);
      expect(nodeB.joinFromAdmissionBundle({ bundle: admitB.bundle, nodeKeys: keysB }).ok).toBe(true);
      expect(deliverToA).not.toBeNull();

      const bKeyring = new ClusterKeyring(readPersistedKeyEpochs(storeB));
      const makeEnvelopeFromB = (path: string, value: string, seq: number): string =>
        JSON.stringify(
          bKeyring.seal({
            groupId: created.groupId,
            senderId: 'node-b',
            kind: 'config.delta',
            payload: {
              entries: {
                [path]: {
                  path,
                  revision: 1,
                  origin: 'node-b',
                  deleted: false,
                  value,
                  updatedAt: clock.now(),
                },
              },
            },
            nowMs: clock.now(),
            seq,
          }),
        );

      // 1. Empty fromPeerId MUST be rejected fail-closed before touching replay state
      const rejBeforeEmpty = nodeA.getTelemetry().rejectedFrames;
      deliverToA!('', makeEnvelopeFromB('automation.emptyPeer', 'blocked', 10));
      expect(nodeA.getTelemetry().rejectedFrames).toBe(rejBeforeEmpty + 1);
      expect(nodeA.getTelemetry().lastRejectionReason).toMatch(/empty transport peer/i);
      expect(nodeA.getConfigReplica().entries['automation.emptyPeer']).toBeUndefined();

      // 2. Whitespace-only fromPeerId MUST also be rejected fail-closed
      const rejBeforeSpace = nodeA.getTelemetry().rejectedFrames;
      deliverToA!('   ', makeEnvelopeFromB('automation.spacePeer', 'blocked', 11));
      expect(nodeA.getTelemetry().rejectedFrames).toBe(rejBeforeSpace + 1);
      expect(nodeA.getConfigReplica().entries['automation.spacePeer']).toBeUndefined();

      // 3. Previously exempted `inbound_<8-hex>` placeholder MUST be rejected (strict sender binding)
      const rejBeforePlaceholder = nodeA.getTelemetry().rejectedFrames;
      deliverToA!('inbound_deadbeef', makeEnvelopeFromB('automation.placeholderPeer', 'blocked', 12));
      expect(nodeA.getTelemetry().rejectedFrames).toBe(rejBeforePlaceholder + 1);
      expect(nodeA.getTelemetry().lastRejectionReason).toMatch(/does not match transport peer/i);
      expect(nodeA.getConfigReplica().entries['automation.placeholderPeer']).toBeUndefined();

      // 4. Legitimate authenticated peer `node-b` delivering seq=12 MUST succeed
      //    (proving the rejected placeholder frame did NOT poison `node-b`'s replay window!)
      const accBefore = nodeA.getTelemetry().acceptedFrames;
      deliverToA!('node-b', makeEnvelopeFromB('automation.legitPeer', 'allowed', 12));
      expect(nodeA.getTelemetry().acceptedFrames).toBe(accBefore + 1);
      expect(nodeA.getConfigReplica().entries['automation.legitPeer']?.value).toBe('allowed');
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('strict vault validation, 32-byte keyring enforcement, superseded rotatedOutAt backfill, safe verify MAC errors, and fail-closed isMemberRevoked', async () => {
    const clock = new FakeClusterClock(1_765_001_000_000);
    const validKey1 = generateSymmetricGroupKey();
    const validKey2 = generateSymmetricGroupKey();
    expect(isValidSymmetricGroupKey(validKey1)).toBe(true);
    expect(isValidSymmetricGroupKey('short-key')).toBe(false);
    expect(isValidSymmetricGroupKey('A'.repeat(44))).toBe(false);
    expect(isValidSymmetricGroupKey('')).toBe(false);

    // 1. ClusterKeyring rejects non-32-byte keys on bootstrap AND installKey
    expect(
      () => new ClusterKeyring([{ gen: 1, keyBase64Url: 'not-32-bytes', createdAt: 1_000 }]),
    ).toThrow(/32-byte/i);
    const ring = new ClusterKeyring([{ gen: 1, keyBase64Url: validKey1, createdAt: 1_000 }], {
      graceWindowMs: 5_000,
    });
    expect(() => ring.installKey(2, 'still-too-short', 2_000)).toThrow(/32-byte/i);

    // 2. bootstrapPersistedEpochs backfills missing `rotatedOutAt` on superseded generations (`gen < currentGen`)
    const restoredRing = new ClusterKeyring(
      [
        { gen: 1, keyBase64Url: validKey1, createdAt: 1_000 }, // missing rotatedOutAt!
        { gen: 2, keyBase64Url: validKey2, createdAt: 2_000 },
      ],
      { graceWindowMs: 5_000 },
    );
    const restoredGen1 = restoredRing.listKeys().find((k) => k.gen === 1)!;
    expect(restoredGen1.rotatedOutAt).toBe(2_000);
    expect(restoredRing.acceptedGenerations(6_000)).toEqual([1, 2]);
    // After graceWindowMs (2000 + 5000 = 7000), superseded gen 1 MUST expire cleanly!
    expect(restoredRing.acceptedGenerations(7_001)).toEqual([2]);

    const senderGen1 = new ClusterKeyring([{ gen: 1, keyBase64Url: validKey1, createdAt: 1_000 }]);
    const envGen1Late = senderGen1.seal({
      groupId: generateGroupId(),
      senderId: 'node-b',
      kind: 'ping',
      payload: { ok: true },
      nowMs: 7_500,
    });
    const lateVerify = restoredRing.verify(envGen1Late, envGen1Late.groupId, 7_500);
    expect(lateVerify.ok).toBe(false);
    if (!lateVerify.ok) {
      expect(lateVerify.reason).toMatch(/grace window expired/i);
    }

    // 3. ClusterKeyring.verify catches computeEnvelopeMac errors cleanly instead of throwing
    const badRing = new ClusterKeyring([{ gen: 1, keyBase64Url: validKey1, createdAt: 1_000 }]);
    const keysMap = (badRing as unknown as { keys: Map<number, { gen: number; keyBase64Url: string; createdAt: number }> }).keys;
    keysMap.set(1, { gen: 1, keyBase64Url: 'corrupt-short-key', createdAt: 1_000 });
    const envToBadRing = senderGen1.seal({
      groupId: generateGroupId(),
      senderId: 'node-b',
      kind: 'ping',
      payload: { ok: true },
      nowMs: 1_500,
    });
    const safeMacResult = badRing.verify(envToBadRing, envToBadRing.groupId, 1_500);
    expect(safeMacResult.ok).toBe(false);
    if (!safeMacResult.ok) {
      expect(safeMacResult.reason).toMatch(/HMAC/i);
    }

    // 4. Corrupt persisted vault blobs fail closed to `inGroup: false` without throwing or partial startup
    const validBundle = generateNodeKeyBundle();
    const otherBundle = generateNodeKeyBundle();
    const baseValidMaterial = {
      groupId: generateGroupId(),
      groupName: 'vault-check',
      joinKeyFingerprint: '0123456789abcdef',
      joinVerifier: 'verifier-token-value',
      nodeKeys: validBundle,
      keyEpochs: [{ gen: 1, keyBase64Url: validKey1, createdAt: clock.now() }],
    };

    const corruptPayloads: readonly unknown[] = [
      { ...baseValidMaterial, groupId: 'not-a-valid-group-id' },
      { ...baseValidMaterial, groupName: '   ' },
      { ...baseValidMaterial, joinVerifier: '' },
      { ...baseValidMaterial, nodeKeys: { ...validBundle, identityPrivatePem: otherBundle.identityPrivatePem } },
      { ...baseValidMaterial, nodeKeys: { ...validBundle, agreementPublicPem: otherBundle.agreementPublicPem } },
      { ...baseValidMaterial, nodeKeys: {} },
      { ...baseValidMaterial, keyEpochs: [] },
      { ...baseValidMaterial, keyEpochs: [{ gen: 1, keyBase64Url: 'short', createdAt: clock.now() }] },
      { ...baseValidMaterial, keyEpochs: [{ gen: 0, keyBase64Url: validKey1, createdAt: clock.now() }] },
      { ...baseValidMaterial, keyEpochs: [{ gen: 1, keyBase64Url: validKey1, createdAt: 'bad-ts' }] },
    ];

    for (const bad of corruptPayloads) {
      const db = openMemDb();
      const store = createEphemeralClusterSecretStore();
      store.set(CLUSTER_GROUP_MATERIAL_SECRET_KEY, JSON.stringify(bad), 'daemon-needed');
      const rt = new ClusterGroupRuntime({ db, nodeId: 'node-a', clock, secretStore: store });
      try {
        expect(rt.getStatus().inGroup).toBe(false);
        expect(rt.getStatus().groupId).toBeNull();
        expect(rt.getStatus().keyGeneration).toBe(0);
        expect(rt.getAuthorityDocument()).toBeNull();
      } finally {
        await rt.dispose();
        db.close();
      }
    }

    // 5. isLogicalMemberActive & ClusterGroupRuntime.isMemberRevoked fail closed on missing/undefined local PEMs
    const dbGood = openMemDb();
    const storeGood = createEphemeralClusterSecretStore();
    const rtGood = new ClusterGroupRuntime({ db: dbGood, nodeId: 'node-a', clock, secretStore: storeGood });
    try {
      await rtGood.createGroup({ name: 'revoked-fail-closed' });
      const doc = rtGood.getAuthorityDocument()!;
      expect(
        isLogicalMemberActive(
          doc,
          'node-a',
          {
            identityPublicPem: undefined,
            agreementPublicPem: undefined,
          } as unknown as Partial<NodePublicKeys>,
        ),
      ).toBe(false);
      expect(
        isLogicalMemberActive(doc, 'node-a', {
          identityPublicPem: '',
          agreementPublicPem: '',
        }),
      ).toBe(false);
      expect(rtGood.isMemberRevoked('node-a')).toBe(false);

      // Simulate corrupted in-memory local PEMs -> isMemberRevoked MUST fail closed (`true`)
      const rtInternals = rtGood as unknown as {
        material: { nodeKeys: { identityPublicPem?: string | undefined; agreementPublicPem?: string | undefined } } | null;
      };
      const savedMaterial = rtInternals.material;
      rtInternals.material = {
        ...savedMaterial!,
        nodeKeys: { identityPublicPem: undefined, agreementPublicPem: undefined },
      };
      expect(rtGood.isMemberRevoked('node-a')).toBe(true);

      // Simulate null material while authority exists -> isMemberRevoked MUST fail closed (`true`)
      rtInternals.material = null;
      expect(rtGood.isMemberRevoked('node-a')).toBe(true);

      rtInternals.material = savedMaterial;
    } finally {
      await rtGood.dispose();
      dbGood.close();
    }
  });

  test('concurrent key rotation + member eviction where evictor wins same-gen CRDT tie-break converges cleanly at gen 2 with zero ping-pong and zero leak to evicted member', async () => {
    const clock = new FakeClusterClock(1_765_002_000_000);
    // 'carol' > 'alice', so Carol's gen-2 key-epoch (post-eviction, excluding Bob) wins CRDT merge!
    const fx = await setupThreeNodeCluster(clock, ['alice', 'bob', 'carol']);
    try {
      // Partition alice <-> carol (and bob) so concurrent gen-2 mutations do not cross immediately
      fx.mesh.setPartition('alice', 'carol', true);
      fx.mesh.setPartition('alice', 'bob', true);
      fx.mesh.setPartition('carol', 'bob', true);

      // Concurrently: alice rotates keys (gen 2, K_A, still includes bob), carol evicts bob (gen 2, K_C, excludes bob)
      const rotAlice = await fx.nodeA.rotateKeys();
      const evictCarol = fx.nodeC.forgetMember('bob', 'compromised');
      expect(rotAlice.keyGeneration).toBe(2);
      expect(evictCarol.ok).toBe(true);
      expect(evictCarol.keyGeneration).toBe(2);

      // Record Bob's stolen keys: gen 1 AND K_A (if Bob received Alice's pre-eviction gen-2 rotation)
      const aliceKey2BeforeHeal = readPersistedKeyEpochs(fx.storeA).find((e) => e.gen === 2)!;
      const carolKey2BeforeHeal = readPersistedKeyEpochs(fx.storeC).find((e) => e.gen === 2)!;
      expect(aliceKey2BeforeHeal.keyBase64Url).not.toBe(carolKey2BeforeHeal.keyBase64Url);

      // Partition heals between surviving peers alice & carol; deliver Carol's delta to Alice
      fx.mesh.setPartition('alice', 'carol', false);
      const applyAtAlice = fx.nodeA.applySignedAuthorityDelta(evictCarol.authorityDelta!);
      expect(applyAtAlice.ok).toBe(true);

      // Both surviving nodes MUST converge at gen 2 on Carol's post-eviction key K_C (ZERO ping-pong!)
      expect(fx.nodeA.getStatus().keyGeneration).toBe(2);
      expect(fx.nodeC.getStatus().keyGeneration).toBe(2);
      expect(fx.nodeA.isMemberRevoked('bob')).toBe(true);
      expect(fx.nodeC.isMemberRevoked('bob')).toBe(true);
      const aliceKey2After = readPersistedKeyEpochs(fx.storeA).find((e) => e.gen === 2)!;
      const carolKey2After = readPersistedKeyEpochs(fx.storeC).find((e) => e.gen === 2)!;
      expect(aliceKey2After.keyBase64Url).toBe(carolKey2BeforeHeal.keyBase64Url);
      expect(carolKey2After.keyBase64Url).toBe(carolKey2BeforeHeal.keyBase64Url);

      // Also verify re-delivering Alice's stale losing delta to Carol does NOT cause rotation or divergence
      fx.nodeC.applySignedAuthorityDelta(rotAlice.authorityDelta);
      expect(fx.nodeA.getStatus().keyGeneration).toBe(2);
      expect(fx.nodeC.getStatus().keyGeneration).toBe(2);

      // Prove post-eviction traffic flows Alice -> Carol AND is unreadable by Bob (with K_1 or K_A)!
      const capturedWire: string[] = [];
      const tap = fx.mesh.attach('tap-case-a');
      const unsub = tap.onMessage((from, raw) => {
        if (from === 'alice') capturedWire.push(raw);
      });
      try {
        fx.nodeA.setReplicatedConfig('automation.postEvictA', 'carol-only-payload');
      } finally {
        unsub();
        tap.close();
      }
      expect(fx.nodeC.getConfigReplica().entries['automation.postEvictA']?.value).toBe('carol-only-payload');
      expect(capturedWire.length).toBeGreaterThan(0);

      const bobRingWithLeakedKA = new ClusterKeyring([
        { gen: 1, keyBase64Url: readPersistedKeyEpochs(fx.storeB)[0]!.keyBase64Url, createdAt: clock.now() },
        { gen: 2, keyBase64Url: aliceKey2BeforeHeal.keyBase64Url, createdAt: clock.now() },
      ]);
      for (const raw of capturedWire) {
        expect(bobRingWithLeakedKA.verify(raw, fx.groupId, clock.now()).ok).toBe(false);
      }
    } finally {
      await fx.dispose();
    }
  });

  test('concurrent key rotation + member eviction where pre-eviction rotator wins same-gen CRDT tie-break forces safe gen-3 rekey with zero ping-pong and zero leak to evicted member', async () => {
    const clock = new FakeClusterClock(1_765_003_000_000);
    // 'z-alice' > 'carol', so z-alice's pre-eviction gen-2 key-epoch (K_A, exposed to Bob!) wins CRDT tie-break at gen 2!
    const fx = await setupThreeNodeCluster(clock, ['z-alice', 'bob', 'carol']);
    try {
      // Partition z-alice <-> carol so both rotate to gen 2 concurrently; bob can still see z-alice's pre-eviction rotation!
      fx.mesh.setPartition('z-alice', 'carol', true);
      fx.mesh.setPartition('carol', 'bob', true);

      const rotZAlice = await fx.nodeA.rotateKeys();
      const evictCarol = fx.nodeC.forgetMember('bob', 'compromised');
      expect(rotZAlice.keyGeneration).toBe(2);
      expect(evictCarol.ok).toBe(true);
      expect(evictCarol.keyGeneration).toBe(2);

      // Evicted Bob actually received z-alice's gen-2 key K_A before learning of eviction!
      expect(fx.nodeB.getStatus().keyGeneration).toBe(2);
      const bobStolenKey2 = readPersistedKeyEpochs(fx.storeB).find((e) => e.gen === 2)!;
      expect(bobStolenKey2).toBeDefined();

      // Deliver BOTH deltas while STILL partitioned (worst-case simultaneous race: BOTH surviving nodes rotate to gen 3!)
      const zAliceRes = fx.nodeA.applySignedAuthorityDelta(evictCarol.authorityDelta!);
      const carolRes = fx.nodeC.applySignedAuthorityDelta(rotZAlice.authorityDelta);
      expect(zAliceRes.ok).toBe(true);
      expect(carolRes.ok).toBe(true);

      // BOTH surviving nodes MUST refuse to stay on Bob-exposed gen 2 and advance to gen 3 (revoking key-epoch:2!)
      expect(fx.nodeA.getStatus().keyGeneration).toBe(3);
      expect(fx.nodeC.getStatus().keyGeneration).toBe(3);
      expect(fx.nodeA.isAuthorityRevoked('key-epoch', '2')).toBe(true);
      expect(fx.nodeC.isAuthorityRevoked('key-epoch', '2')).toBe(true);

      // Now partition heals between z-alice and carol: exchange their concurrent gen-3 deltas
      fx.mesh.setPartition('z-alice', 'carol', false);
      const docA3 = fx.nodeA.getAuthorityDocument()!;
      const docC3 = fx.nodeC.getAuthorityDocument()!;
      const matA = JSON.parse(fx.storeA.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as {
        nodeKeys: { identityPrivatePem: string };
        keyEpochs: Array<{ gen: number; keyBase64Url: string }>;
      };
      const matC = JSON.parse(fx.storeC.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as {
        nodeKeys: { identityPrivatePem: string };
        keyEpochs: Array<{ gen: number; keyBase64Url: string }>;
      };
      const keyA3 = matA.keyEpochs.find((e) => e.gen === 3)!;
      const keyC3 = matC.keyEpochs.find((e) => e.gen === 3)!;
      const activeMembersA = fx.nodeA
        .listMembers()
        .filter((m) => !m.revoked)
        .map((m) => ({ nodeId: m.nodeId, agreementPublicPem: m.agreementPublicPem }));
      const deltaA3: SignedAuthorityDelta = buildSignedAuthorityDelta({
        groupId: fx.groupId,
        senderNodeId: 'z-alice',
        senderIdentityPrivatePem: matA.nodeKeys.identityPrivatePem,
        entries: Object.values(docA3.entries),
        currentKeyEpoch: { gen: 3, keyBase64Url: keyA3.keyBase64Url },
        activeMembers: activeMembersA,
      });
      const deltaC3: SignedAuthorityDelta = buildSignedAuthorityDelta({
        groupId: fx.groupId,
        senderNodeId: 'carol',
        senderIdentityPrivatePem: matC.nodeKeys.identityPrivatePem,
        entries: Object.values(docC3.entries),
        currentKeyEpoch: { gen: 3, keyBase64Url: keyC3.keyBase64Url },
        activeMembers: activeMembersA,
      });

      expect(fx.nodeC.applySignedAuthorityDelta(deltaA3).ok).toBe(true);
      fx.nodeA.applySignedAuthorityDelta(deltaC3);

      // Both nodes MUST converge cleanly at gen 3 on the exact same key (K_A3) with ZERO ping-pong!
      expect(fx.nodeA.getStatus().keyGeneration).toBe(3);
      expect(fx.nodeC.getStatus().keyGeneration).toBe(3);
      const finalKeyA3 = readPersistedKeyEpochs(fx.storeA).find((e) => e.gen === 3)!;
      const finalKeyC3 = readPersistedKeyEpochs(fx.storeC).find((e) => e.gen === 3)!;
      expect(finalKeyA3.keyBase64Url).toBe(keyA3.keyBase64Url);
      expect(finalKeyC3.keyBase64Url).toBe(keyA3.keyBase64Url);
      expect(fx.nodeA.getStatus().authorityDigest).toBe(fx.nodeC.getStatus().authorityDigest);

      // Post-eviction config traffic works both directions AND cannot be decrypted by evicted Bob's K_1 or K_A (gen 2)!
      const capturedWire: string[] = [];
      const tap = fx.mesh.attach('tap-case-b');
      const unsub = tap.onMessage((from, raw) => {
        if (from === 'z-alice' || from === 'carol') capturedWire.push(raw);
      });
      try {
        fx.nodeA.setReplicatedConfig('automation.fromZAlice', 'gen3-secret');
        fx.nodeC.setReplicatedConfig('automation.fromCarol', 'gen3-reply');
      } finally {
        unsub();
        tap.close();
      }
      expect(fx.nodeC.getConfigReplica().entries['automation.fromZAlice']?.value).toBe('gen3-secret');
      expect(fx.nodeA.getConfigReplica().entries['automation.fromCarol']?.value).toBe('gen3-reply');
      expect(capturedWire.length).toBeGreaterThanOrEqual(2);

      const bobStolenRing = new ClusterKeyring([
        { gen: 1, keyBase64Url: readPersistedKeyEpochs(fx.storeB).find((e) => e.gen === 1)!.keyBase64Url, createdAt: clock.now() },
        { gen: 2, keyBase64Url: bobStolenKey2.keyBase64Url, createdAt: clock.now() },
      ]);
      for (const raw of capturedWire) {
        expect(bobStolenRing.verify(raw, fx.groupId, clock.now()).ok).toBe(false);
      }

      // Bob attempting to inject a frame encrypted with stolen gen-2 K_A MUST be rejected by z-alice & carol!
      const rejBeforeZAlice = fx.nodeA.getTelemetry().rejectedFrames;
      const forgedByBob = bobStolenRing.seal({
        groupId: fx.groupId,
        senderId: 'bob',
        kind: 'config.delta',
        payload: {
          entries: {
            'automation.hijacked': {
              path: 'automation.hijacked',
              revision: 99,
              origin: 'bob',
              deleted: false,
              value: true,
              updatedAt: clock.now(),
            },
          },
        },
        nowMs: clock.now(),
      });
      const bobTx = fx.mesh.attach('bob-inject');
      bobTx.send('z-alice', JSON.stringify(forgedByBob));
      bobTx.close();
      expect(fx.nodeA.getTelemetry().rejectedFrames).toBeGreaterThan(rejBeforeZAlice);
      expect(fx.nodeA.getConfigReplica().entries['automation.hijacked']).toBeUndefined();
    } finally {
      await fx.dispose();
    }
  });

  test('surviving split-brain leader bumps fencingToken past higher AND equal remote tokens, fences out deposed peer, avoids tick storms, and guards MAX_SAFE_INTEGER overflow', async () => {
    const clock = new FakeClusterClock(1_765_004_000_000);
    const mesh = new MemoryClusterMesh();
    const txA = mesh.attach('node-a');
    const txB = mesh.attach('node-b');
    const timing = { heartbeatIntervalMs: 1_000, contestWindowMs: 2_000, peerTimeoutMs: 6_000 };

    const gA = makeGate('g-a', 'role:payments');
    const gB = makeGate('g-b', 'role:payments');

    const eA = new ElectionNode({
      nodeId: 'node-a',
      version: '4.0.0',
      clock,
      timing,
      send: (msg) => txA.send('*', JSON.stringify(msg)),
    });
    const eB = new ElectionNode({
      nodeId: 'node-b',
      version: '4.0.0',
      clock,
      timing,
      send: (msg) => txB.send('*', JSON.stringify(msg)),
    });
    txA.onMessage((_from, raw) => eA.handleMessage(JSON.parse(raw) as ElectionMessage));
    txB.onMessage((_from, raw) => eB.handleMessage(JSON.parse(raw) as ElectionMessage));

    const surfaceId = eA.registerGate(gA.gate);
    eB.registerGate(gB.gate);

    try {
      // Partition node-a and node-b so BOTH become 'holding' independently (split-brain!)
      mesh.setPartition('node-a', 'node-b', true);
      eA.start();
      eB.start();
      clock.advance(2_500);
      await eA.waitUntilSettled();
      await eB.waitUntilSettled();

      expect(eA.holdsSurface(surfaceId)).toBe(true);
      expect(eB.holdsSurface(surfaceId)).toBe(true);
      expect(eA.fencingTokenOf(surfaceId)).toBe(1);
      expect(eB.fencingTokenOf(surfaceId)).toBe(1);

      // Scenario 1: Equal fencing token (1 vs 1) on partition heal -> winner bumps to 2 and fences out deposed peer's token 1
      mesh.setPartition('node-a', 'node-b', false);
      clock.advance(1_000);
      await eA.waitUntilSettled();
      await eB.waitUntilSettled();

      const winnerAfterEq = eA.holdsSurface(surfaceId) ? eA : eB;
      const loserAfterEq = winnerAfterEq === eA ? eB : eA;
      expect(winnerAfterEq.holdsSurface(surfaceId)).toBe(true);
      expect(loserAfterEq.holdsSurface(surfaceId)).toBe(false);
      expect(winnerAfterEq.fencingTokenOf(surfaceId)).toBe(2);
      expect(winnerAfterEq.validateFencingToken(surfaceId, 2)).toBe(true);
      expect(loserAfterEq.validateFencingToken(surfaceId, 2)).toBe(true);
      expect(winnerAfterEq.validateFencingToken(surfaceId, 1)).toBe(false);
      expect(loserAfterEq.validateFencingToken(surfaceId, 1)).toBe(false);

      // Advance several heartbeat intervals: fencingToken MUST remain stable at 2 (no bump storm!)
      clock.advance(5_000);
      await eA.waitUntilSettled();
      await eB.waitUntilSettled();
      expect(winnerAfterEq.fencingTokenOf(surfaceId)).toBe(2);

      // Scenario 2: Loser re-enters split-brain with a STRICTLY HIGHER fencing token (e.g., 7 > 2)
      const winnerId = winnerAfterEq === eA ? 'node-a' : 'node-b';
      const loserId = loserAfterEq === eA ? 'node-a' : 'node-b';
      winnerAfterEq.handleMessage({
        type: 'announce',
        nodeId: loserId,
        version: '4.0.0',
        surfaceId,
        holdings: 1,
        state: 'holding',
        fencingToken: 7,
      });
      await winnerAfterEq.waitUntilSettled();
      await loserAfterEq.waitUntilSettled();

      // Surviving winner MUST bump to 8 (> 7) and immediately announce it so BOTH nodes validate 8 and reject 7!
      expect(winnerAfterEq.holdsSurface(surfaceId)).toBe(true);
      expect(winnerAfterEq.holderOf(surfaceId)).toBe(winnerId);
      expect(winnerAfterEq.fencingTokenOf(surfaceId)).toBe(8);
      expect(winnerAfterEq.validateFencingToken(surfaceId, 8)).toBe(true);
      expect(loserAfterEq.validateFencingToken(surfaceId, 8)).toBe(true);
      expect(winnerAfterEq.validateFencingToken(surfaceId, 7)).toBe(false);
      expect(loserAfterEq.validateFencingToken(surfaceId, 7)).toBe(false);

      // Stable across further ticks (stays at 8)
      clock.advance(4_000);
      await eA.waitUntilSettled();
      await eB.waitUntilSettled();
      expect(winnerAfterEq.fencingTokenOf(surfaceId)).toBe(8);

      // Scenario 3: MAX_SAFE_INTEGER overflow guard (no unsafe float wrap, no announce storm)
      const sentOverflow: ElectionMessage[] = [];
      const overflowClock = new FakeClusterClock(1_765_005_000_000);
      const overflowGate = makeGate('g-ovf', 'role:automation');
      const ovfNode = new ElectionNode({
        nodeId: 'node-a',
        version: '4.0.0',
        clock: overflowClock,
        timing,
        send: (msg) => sentOverflow.push(msg),
      });
      const ovfSurface = ovfNode.registerGate(overflowGate.gate);
      try {
        ovfNode.start();
        overflowClock.advance(2_500);
        await ovfNode.waitUntilSettled();
        expect(ovfNode.holdsSurface(ovfSurface)).toBe(true);

        // Unbounded MAX_SAFE_INTEGER or excessive fencingToken jump MUST be rejected rather than saturating fencing!
        const tokenBeforeAttack = ovfNode.fencingTokenOf(ovfSurface);
        ovfNode.handleMessage({
          type: 'announce',
          nodeId: 'node-z',
          version: '4.0.0',
          surfaceId: ovfSurface,
          holdings: 1,
          state: 'holding',
          fencingToken: Number.MAX_SAFE_INTEGER,
        });
        expect(Number.isSafeInteger(ovfNode.fencingTokenOf(ovfSurface))).toBe(true);
        expect(ovfNode.fencingTokenOf(ovfSurface)).toBe(tokenBeforeAttack);
        expect(ovfNode.validateFencingToken(ovfSurface, Number.MAX_SAFE_INTEGER)).toBe(false);
        expect(ovfNode.validateFencingToken(ovfSurface, Number.MAX_SAFE_INTEGER + 1)).toBe(false);
      } finally {
        await ovfNode.stop();
      }
    } finally {
      await eA.stop();
      await eB.stop();
      txA.close();
      txB.close();
    }
  });
});
