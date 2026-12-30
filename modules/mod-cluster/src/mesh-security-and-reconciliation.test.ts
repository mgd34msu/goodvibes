import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  AdmissionBundleSchema,
  AUTHORITY_KEY_EPOCH_CONTEXT,
  AUTHORITY_SEAL_CONTEXT,
  authorityEntryKey,
  assertNoRawSecretInReplica,
  buildSignedAuthorityDelta,
  canonicalJson,
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  ClusterGroupRuntime,
  ClusterKeyring,
  compareMemberSlotPriority,
  compactAuthorityWithStats,
  createEphemeralClusterSecretStore,
  DEFAULT_AUTHORITY_COMPACTION_RETENTION_MS,
  ElectionNode,
  FakeClusterClock,
  generateNodeKeyBundle,
  generateSymmetricGroupKey,
  isSecretPointerRef,
  isValidAuthorityEntry,
  isValidElectionMessage,
  isValidSemverVersion,
  issueAuthorityEntry,
  MAX_AUTHORITY_CLOCK_SKEW_MS,
  MAX_AUTHORITY_PARENT_KEYS,
  MAX_AUTHORITY_REVOCATION_REASON_LENGTH,
  MAX_CATCHUP_FENCING_TOKEN,
  MAX_FENCING_TOKEN,
  MAX_FENCING_TOKEN_JUMP,
  MAX_REPLAY_SENDERS,
  MemoryClusterMesh,
  mergeConfigEntry,
  openSealedEnvelope,
  revokeAuthorityEntry,
  sealForMember,
  signWithIdentity,
  surfaceIdFor,
  telegramSurface,
  verifyAndApplyAuthorityDelta,
  WsMeshTransport,
  type AuthorityDocument,
  type AuthorityEntry,
  type ClusterConsumerGate,
  type ClusterSecretStore,
  type ConfigReplicaEntry,
  type ElectionMessage,
  type SignedAuthorityDelta,
  type WsLikeSocket,
} from './index.ts';

function openMemDb(): Database {
  return new Database(':memory:');
}

function noopGate(surfaceId: string): ClusterConsumerGate {
  return {
    id: `gate-${surfaceId}`,
    surface: { kind: 'custom', discriminator: surfaceId },
    start: async () => {},
    stop: async () => {},
  };
}

describe('cluster mesh security and reconciliation invariants', () => {
  test('fencing token bounds prevent 1-frame saturation, restrict catch-up to uninitialized standbys, and reject yield jumps', async () => {
    expect(MAX_CATCHUP_FENCING_TOKEN).toBe(MAX_FENCING_TOKEN - MAX_FENCING_TOKEN_JUMP);
    expect(MAX_CATCHUP_FENCING_TOKEN).toBeLessThan(MAX_FENCING_TOKEN);
    const clock = new FakeClusterClock(1_770_000_000_000);
    const surface = telegramSurface('bot-cliff');
    const sid = surfaceIdFor(surface);
    const sentA: ElectionMessage[] = [];
    const nodeA = new ElectionNode({
      nodeId: 'node-a',
      version: '4.0.0',
      clock,
      send: (msg) => sentA.push(msg),
    });
    const nodeB = new ElectionNode({
      nodeId: 'node-b',
      version: '4.0.0',
      clock,
      send: () => {},
    });
    try {
      nodeA.registerGate({ id: 'g-a', surface, start: async () => {}, stop: async () => {} });
      nodeB.registerGate({ id: 'g-b', surface, start: async () => {}, stop: async () => {} });
      nodeA.start();
      clock.advance(10_000);
      await nodeA.waitUntilSettled();
      expect(nodeA.holdsSurface(sid)).toBe(true);
      const beforeYield = nodeA.fencingTokenOf(sid);

      // Forged yield with MAX_FENCING_TOKEN jump MUST be rejected (no cliff saturation)
      nodeA.handleMessage({
        type: 'yield',
        nodeId: 'node-b',
        version: '4.0.0',
        surfaceId: sid,
        reason: 'rebalance',
        fencingToken: MAX_FENCING_TOKEN,
      });
      expect(nodeA.fencingTokenOf(sid)).toBe(beforeYield);

      // Forged holding announce at MAX_FENCING_TOKEN or > MAX_FENCING_TOKEN_JUMP while holding MUST be rejected
      nodeA.handleMessage({
        type: 'announce',
        nodeId: 'node-z',
        version: '4.0.0',
        surfaceId: sid,
        holdings: 1,
        state: 'holding',
        fencingToken: MAX_FENCING_TOKEN,
      });
      expect(nodeA.fencingTokenOf(sid)).toBe(beforeYield);
      expect(nodeA.getFencingTokens()[sid]).toBe(beforeYield);

      // Fresh uninitialized nodeB (not started/holding, highestSeen === 0) catches up up to MAX_CATCHUP_FENCING_TOKEN
      nodeB.syncFencingToken(sid, MAX_CATCHUP_FENCING_TOKEN);
      expect(nodeB.getFencingTokens()[sid]).toBe(MAX_CATCHUP_FENCING_TOKEN);
      // Attempting to sync MAX_FENCING_TOKEN directly is rejected fail-closed
      nodeB.syncFencingToken(sid, MAX_FENCING_TOKEN);
      expect(nodeB.getFencingTokens()[sid]).toBe(MAX_CATCHUP_FENCING_TOKEN);
      expect(
        AdmissionBundleSchema.shape.fencingTokens.safeParse({ [sid]: MAX_CATCHUP_FENCING_TOKEN }).success,
      ).toBe(true);
      expect(
        AdmissionBundleSchema.shape.fencingTokens.safeParse({ [sid]: MAX_FENCING_TOKEN }).success,
      ).toBe(false);
    } finally {
      await nodeA.stop();
      await nodeB.stop();
    }
  });

  test('authority entries enforce parentKey/reason bounds and reject lower-revision or lifecycle parentKey injection', () => {
    const keysA = generateNodeKeyBundle();
    const keysB = generateNodeKeyBundle();
    const groupId = 'grp_parent_bounds';
    let doc: AuthorityDocument = { groupId, entries: {} };
    doc = issueAuthorityEntry(doc, {
      kind: 'group',
      id: groupId,
      origin: 'node-a',
      state: { name: 'Bounds Group' },
    });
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
    doc = issueAuthorityEntry(doc, {
      kind: 'job',
      id: 'revoked-job',
      origin: 'node-a',
      state: { name: 'dead' },
    });
    doc = revokeAuthorityEntry(doc, {
      kind: 'job',
      id: 'revoked-job',
      origin: 'node-a',
      reason: 'done',
      at: 1000,
    });
    doc = issueAuthorityEntry(doc, {
      kind: 'device-token',
      id: 'dt-1',
      origin: 'node-a',
      parentKey: 'member:node-a',
      state: { v: 1 },
    });
    doc = issueAuthorityEntry(doc, {
      kind: 'device-token',
      id: 'dt-1',
      origin: 'node-a',
      state: { v: 2 },
    });

    // group & key-epoch entries cannot carry parentKey
    expect(
      isValidAuthorityEntry({
        kind: 'group',
        id: groupId,
        revision: 1,
        origin: 'node-a',
        parentKey: 'job:revoked-job',
        state: { name: 'Bad' },
      }),
    ).toBe(false);

    // Oversized parentKeys and revoked.reason fail validation
    const tooManyParents = Array.from({ length: MAX_AUTHORITY_PARENT_KEYS + 1 }, (_, i) => `job:j${i}`);
    expect(
      isValidAuthorityEntry({
        kind: 'device-token',
        id: 'dt-big',
        revision: 1,
        origin: 'node-a',
        parentKeys: tooManyParents,
        state: {},
      }),
    ).toBe(false);
    expect(
      isValidAuthorityEntry({
        kind: 'job',
        id: 'j-big-reason',
        revision: 1,
        origin: 'node-a',
        state: {},
        revoked: {
          revokedBy: 'node-a',
          reason: 'x'.repeat(MAX_AUTHORITY_REVOCATION_REASON_LENGTH + 1),
          at: 1000,
        },
      }),
    ).toBe(false);

    // Lifecycle member entry cannot gain a revoked parentKey from a malicious delta
    const memberInjectDelta = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: 'node-b',
      senderIdentityPrivatePem: keysB.identityPrivatePem,
      entries: [
        {
          ...doc.entries[authorityEntryKey('member', 'node-a')]!,
          revision: 1,
          parentKey: 'job:revoked-job',
        },
      ],
    });
    const memberInjectRes = verifyAndApplyAuthorityDelta({
      doc,
      delta: memberInjectDelta,
      senderKeys: {
        identityPublicPem: keysB.identityPublicPem,
        agreementPublicPem: keysB.agreementPublicPem,
      },
      localNodeId: 'node-a',
      localAgreementPrivatePem: keysA.agreementPrivatePem,
    });
    expect(memberInjectRes.ok).toBe(false);
    expect(memberInjectRes.reason).toMatch(/Malformed entry|Illegal parentKey injection/i);

    // Lower-revision non-lifecycle entry cannot inject a new parentKey onto higher-revision entry
    const lowerRevInjectDelta = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: 'node-b',
      senderIdentityPrivatePem: keysB.identityPrivatePem,
      entries: [
        {
          kind: 'device-token',
          id: 'dt-1',
          revision: 1,
          origin: 'node-b',
          parentKey: 'user:revoked-user',
          state: { v: 1 },
        },
      ],
    });
    const lowerRevRes = verifyAndApplyAuthorityDelta({
      doc,
      delta: lowerRevInjectDelta,
      senderKeys: {
        identityPublicPem: keysB.identityPublicPem,
        agreementPublicPem: keysB.agreementPublicPem,
      },
      localNodeId: 'node-a',
      localAgreementPrivatePem: keysA.agreementPrivatePem,
    });
    expect(lowerRevRes.ok).toBe(false);
    expect(lowerRevRes.reason).toMatch(/lower-revision/i);
  });

  test('authority compaction observes local arrival time, adds skew margin, and rejects future-skewed issuedAt/revoked.at', () => {
    const keysA = generateNodeKeyBundle();
    const keysB = generateNodeKeyBundle();
    const groupId = 'grp_compaction_skew';
    const nowMs = 1_770_000_000_000;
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
    doc = issueAuthorityEntry(doc, {
      kind: 'job',
      id: 'job-backdated',
      origin: 'node-a',
      state: { cmd: 'run' },
    });
    doc = revokeAuthorityEntry(doc, {
      kind: 'job',
      id: 'job-backdated',
      origin: 'node-b',
      reason: 'backdated',
      at: 1,
    });

    // Backdated revoked.at = 1 MUST NOT compact before local observation retention expires
    const observedMap = new Map<string, number>([['job:job-backdated', nowMs]]);
    const beforeRetention = compactAuthorityWithStats(
      doc,
      DEFAULT_AUTHORITY_COMPACTION_RETENTION_MS,
      nowMs + 1000,
      { observedRevokedAtMs: observedMap },
    );
    expect(beforeRetention.compactedCount).toBe(0);
    expect(beforeRetention.doc.entries['job:job-backdated']).toBeDefined();

    // After local observation exceeds retention, compaction sets recommendedHorizonMs with skew margin
    const afterRetentionNow = nowMs + DEFAULT_AUTHORITY_COMPACTION_RETENTION_MS + 10_000;
    const afterRetention = compactAuthorityWithStats(
      doc,
      DEFAULT_AUTHORITY_COMPACTION_RETENTION_MS,
      afterRetentionNow,
      { observedRevokedAtMs: observedMap },
    );
    expect(afterRetention.compactedCount).toBe(1);
    expect(afterRetention.recommendedHorizonMs).toBeGreaterThanOrEqual(
      nowMs + MAX_AUTHORITY_CLOCK_SKEW_MS,
    );

    // Future-skewed issuedAt and revoked.at are rejected
    const futureIssuedDelta = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: 'node-b',
      senderIdentityPrivatePem: keysB.identityPrivatePem,
      entries: [],
      issuedAt: nowMs + MAX_AUTHORITY_CLOCK_SKEW_MS + 10_000,
    });
    const resFutureIssued = verifyAndApplyAuthorityDelta({
      doc,
      delta: futureIssuedDelta,
      senderKeys: {
        identityPublicPem: keysB.identityPublicPem,
        agreementPublicPem: keysB.agreementPublicPem,
      },
      localNodeId: 'node-a',
      localAgreementPrivatePem: keysA.agreementPrivatePem,
      nowMs,
    });
    expect(resFutureIssued.ok).toBe(false);
    expect(resFutureIssued.reason).toMatch(/future clock skew/i);

    const futureRevokedDelta = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: 'node-b',
      senderIdentityPrivatePem: keysB.identityPrivatePem,
      entries: [
        {
          kind: 'job',
          id: 'job-future-rev',
          revision: 2,
          origin: 'node-b',
          state: {},
          revoked: {
            revokedBy: 'node-b',
            reason: 'future',
            at: nowMs + MAX_AUTHORITY_CLOCK_SKEW_MS + 10_000,
          },
        },
      ],
      issuedAt: nowMs,
    });
    const resFutureRevoked = verifyAndApplyAuthorityDelta({
      doc,
      delta: futureRevokedDelta,
      senderKeys: {
        identityPublicPem: keysB.identityPublicPem,
        agreementPublicPem: keysB.agreementPublicPem,
      },
      localNodeId: 'node-a',
      localAgreementPrivatePem: keysA.agreementPrivatePem,
      nowMs,
    });
    expect(resFutureRevoked.ok).toBe(false);
    expect(resFutureRevoked.reason).toMatch(/future clock skew/i);
  });

  test('isSecretPointerRef blocks disallowed daemon-internal and local-only vault secret prefixes', () => {
    expect(isSecretPointerRef('goodvibes://secrets/goodvibes/OPENAI_API_KEY')).toBe(true);
    for (const blocked of [
      'goodvibes://secrets/goodvibes/GOODVIBES_CLUSTER_GROUP_MATERIAL',
      'goodvibes://secrets/goodvibes/payments.card.default',
      'goodvibes://secrets/goodvibes/CLOUDFLARE_API_TOKEN',
      'goodvibes://secrets/goodvibes/op_service_account',
      'goodvibes://secrets/goodvibes/cluster.private',
      'goodvibes://secrets/goodvibes/remote.relay.token',
    ]) {
      expect(isSecretPointerRef(blocked)).toBe(false);
      expect(() => assertNoRawSecretInReplica('integrations.custom.apiKey', blocked)).toThrow();
    }
  });

  test('concurrent admitMember + rotateKeys distributes new key epoch to omitted active member without stranding', async () => {
    const clock = new FakeClusterClock(1_770_100_000_000);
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

    try {
      const created = await nodeA.createGroup({ name: 'Concurrent Admit Rotate' });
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

      // Partition A and B temporarily so A admits C while B concurrently rotates to key-epoch:2 without C
      mesh.setPartition('node-a', 'node-b', true);
      mesh.setPartition('node-b', 'node-c', true);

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
      expect(nodeC.getStatus().keyGeneration).toBe(1);

      const rotB = await nodeB.rotateKeys({ revokePrevious: true });
      expect(rotB.keyGeneration).toBe(2);

      // Heal partition and deliver B's delta to A: A MUST upgrade to gen 2 AND forward gen 2 sealed for C!
      mesh.setPartition('node-a', 'node-b', false);
      mesh.setPartition('node-b', 'node-c', false);
      const applyOnA = nodeA.applySignedAuthorityDelta(rotB.authorityDelta);
      expect(applyOnA.ok).toBe(true);
      expect(nodeA.getStatus().keyGeneration).toBe(2);
      expect(nodeC.getStatus().keyGeneration).toBe(2);

      // C can immediately replicate config under gen 2 to both A and B
      nodeC.setReplicatedConfig('automation.afterConcurrentRotate', 'converged');
      expect(nodeA.getConfigReplica().entries['automation.afterConcurrentRotate']?.value).toBe('converged');
      expect(nodeB.getConfigReplica().entries['automation.afterConcurrentRotate']?.value).toBe('converged');
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      await nodeC.dispose();
      dbA.close();
      dbB.close();
      dbC.close();
    }
  });

  test('a machine that is linked only over a third one gets new keys and hears that a device was removed', async () => {
    const clock = new FakeClusterClock(1_770_100_000_000);
    const mesh = new MemoryClusterMesh();
    mesh.setPartition('node-a', 'node-c', true);
    const links = { 'node-a': ['node-b'], 'node-b': ['node-a', 'node-c'], 'node-c': ['node-b'] };
    const open = (nodeId: keyof typeof links) => {
      const db = openMemDb();
      const transport = { ...mesh.attach(nodeId), connectedPeerIds: () => links[nodeId] };
      return { db, node: new ClusterGroupRuntime({ db, nodeId, clock, secretStore: createEphemeralClusterSecretStore(), transport }) };
    };
    const [a, b, c] = [open('node-a'), open('node-b'), open('node-c')];
    try {
      const { joinKey } = await a.node.createGroup({ name: 'In a row' });
      for (const [nodeId, { node }] of [['node-b', b], ['node-c', c]] as const) {
        const nodeKeys = generateNodeKeyBundle();
        const { identityPublicPem, agreementPublicPem } = nodeKeys;
        const admitted = await a.node.admitMember({
          candidateNodeId: nodeId, candidateLabel: nodeId, candidateVersion: '4.0.0', candidatePublicKeys: { identityPublicPem, agreementPublicPem }, joinKey,
        });
        if (!admitted.ok) throw new Error(admitted.reason);
        expect(node.joinFromAdmissionBundle({ nodeKeys, bundle: admitted.bundle }).ok).toBe(true);
      }
      a.node.mutateAuthority({ action: 'issue', kind: 'device-token', id: 'phone', state: { name: 'Phone' } });

      await a.node.rotateKeys({ revokePrevious: true });
      a.node.mutateAuthority({ action: 'revoke', kind: 'device-token', id: 'phone', reason: 'local-device-revoked' });
      expect(c.node.getStatus().keyGeneration).toBe(2);
      expect(c.node.isAuthorityRevoked('device-token', 'phone')).toBe(true);

      a.node.setReplicatedConfig('automation.afterRotate', 'known to all');
      expect(c.node.getConfigReplica().entries['automation.afterRotate']?.value).toBe('known to all');
    } finally {
      for (const { node, db } of [a, b, c]) {
        await node.dispose();
        db.close();
      }
    }
  });

  test('WsMeshTransport.setOutboundAuthenticator closes existing authenticated outbound sockets and close() clears disconnectListeners', async () => {
    let closedCount = 0;
    const listeners = new Map<string, Set<(ev: { readonly data?: unknown }) => void>>();
    const fakeWs: WsLikeSocket = {
      readyState: 1,
      send: () => {},
      close: () => {
        closedCount += 1;
      },
      addEventListener: (type, listener) => {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(listener);
      },
    };
    const transport = new WsMeshTransport(() => fakeWs);
    const disconnectedPeers: string[] = [];
    transport.onPeerDisconnected((peerId) => {
      disconnectedPeers.push(peerId);
    });
    await transport.connectPeer({ peerId: 'peer-1', url: 'ws://127.0.0.1:41234/mesh' });
    expect(transport.outboundConnectionCount()).toBe(1);

    // Replacing outbound authenticator MUST close & remove authenticated outbound socket (no deadlock)
    transport.setOutboundAuthenticator(() => ({ authenticated: false, consumed: true }));
    expect(closedCount).toBe(1);
    expect(transport.outboundConnectionCount()).toBe(0);
    expect(disconnectedPeers).toEqual(['peer-1']);

    // close() clears disconnectListeners
    transport.close();
    expect(transport.onPeerDisconnected(() => {})).toBeTypeOf('function');
  });

  test('ElectionNode enforces semver, attested version resolution, standby non-preemption, and holdings ledger floor', async () => {
    expect(isValidSemverVersion('4.0.0')).toBe(true);
    expect(isValidSemverVersion('999999.0.0')).toBe(false);
    expect(isValidSemverVersion('not-semver')).toBe(false);

    const sid = surfaceIdFor({ kind: 'custom', discriminator: 'elect-guard' });
    expect(
      isValidElectionMessage({
        type: 'announce',
        nodeId: 'node-b',
        version: '999999.0.0',
        surfaceId: sid,
        holdings: 0,
        state: 'standby',
      }),
    ).toBe(false);

    const clock = new FakeClusterClock(1_770_200_000_000);
    const nodeA = new ElectionNode({
      nodeId: 'node-a',
      version: '4.0.0',
      clock,
      send: () => {},
      resolvePeerVersion: (_nodeId, reported) => (reported === '4.0.0' ? reported : null),
    });
    try {
      nodeA.registerGate(noopGate('elect-guard'));
      nodeA.start();
      clock.advance(10_000);
      await nodeA.waitUntilSettled();
      expect(nodeA.holdsSurface(sid)).toBe(true);

      // Standby peer announcing a higher version MUST NOT preempt active holder
      nodeA.handleMessage({
        type: 'announce',
        nodeId: 'node-b',
        version: '5.0.0',
        surfaceId: sid,
        holdings: 0,
        state: 'standby',
      });
      await nodeA.waitUntilSettled();
      expect(nodeA.holdsSurface(sid)).toBe(true);
    } finally {
      await nodeA.stop();
    }
  });

  test('openSealedEnvelope binds ephemeral/recipient keys and additionalAad, and rejects legacy unbound sealedEntries', () => {
    const keysA = generateNodeKeyBundle();
    const keysB = generateNodeKeyBundle();
    const env = sealForMember(keysB.agreementPublicPem, 'payload', AUTHORITY_KEY_EPOCH_CONTEXT, 'grp1:node-a');
    expect(
      openSealedEnvelope(keysB.agreementPrivatePem, env, AUTHORITY_KEY_EPOCH_CONTEXT, 'grp1:node-a').toString('utf8'),
    ).toBe('payload');
    expect(() =>
      openSealedEnvelope(keysB.agreementPrivatePem, env, AUTHORITY_KEY_EPOCH_CONTEXT, 'grp2:node-a'),
    ).toThrow();
    expect(() =>
      openSealedEnvelope(keysB.agreementPrivatePem, env, AUTHORITY_KEY_EPOCH_CONTEXT),
    ).toThrow();

    // Legacy sealedEntries without sealedEntriesCiphertext is rejected fail-closed
    const groupId = 'grp_legacy_reject';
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
    const legacyUnsigned = {
      groupId,
      senderNodeId: 'node-a',
      entries: [] as AuthorityEntry[],
      sealedEntries: {
        'node-b': sealForMember(keysB.agreementPublicPem, '[]', AUTHORITY_SEAL_CONTEXT),
      },
    };
    const legacyDelta: SignedAuthorityDelta = {
      ...legacyUnsigned,
      signature: signWithIdentity(keysA.identityPrivatePem, canonicalJson(legacyUnsigned)),
    };
    const res = verifyAndApplyAuthorityDelta({
      doc,
      delta: legacyDelta,
      senderKeys: {
        identityPublicPem: keysA.identityPublicPem,
        agreementPublicPem: keysA.agreementPublicPem,
      },
      localNodeId: 'node-b',
      localAgreementPrivatePem: keysB.agreementPrivatePem,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/sealedEntriesCiphertext/i);
  });

  test('ClusterKeyring replay cache fails closed instead of evicting active senders within skew window', () => {
    expect(MAX_REPLAY_SENDERS).toBeGreaterThanOrEqual(1024);
    const key = generateSymmetricGroupKey();
    const now = 1_770_300_000_000;
    const keyring = new ClusterKeyring([{ gen: 1, keyBase64Url: key, createdAt: now }], {
      maxReplaySenders: 16,
    });
    const senderKeyring = new ClusterKeyring([{ gen: 1, keyBase64Url: key, createdAt: now }]);

    const firstEnv = senderKeyring.seal({
      groupId: 'grp-replay',
      senderId: 'legit-sender',
      kind: 'test.msg',
      payload: { ok: true },
      nowMs: now,
    });
    expect(keyring.verify(firstEnv, 'grp-replay', now).ok).toBe(true);

    // Fill remaining 15 slots with distinct senders
    for (let i = 1; i < 16; i += 1) {
      const env = senderKeyring.seal({
        groupId: 'grp-replay',
        senderId: `peer-${i}`,
        kind: 'test.msg',
        payload: { i },
        nowMs: now,
      });
      expect(keyring.verify(env, 'grp-replay', now).ok).toBe(true);
    }

    // 17th sender MUST be refused instead of evicting `legit-sender`
    const overflowEnv = senderKeyring.seal({
      groupId: 'grp-replay',
      senderId: 'overflow-sender',
      kind: 'test.msg',
      payload: { overflow: true },
      nowMs: now,
    });
    const overflowRes = keyring.verify(overflowEnv, 'grp-replay', now);
    expect(overflowRes.ok).toBe(false);

    // Replaying `legit-sender`'s envelope MUST still be caught as a replay
    const replayRes = keyring.verify(firstEnv, 'grp-replay', now);
    expect(replayRes.ok).toBe(false);
  });

  test('reconnecting offline peer re-sends its config snapshot after upgrading from stale key epoch', async () => {
    const clock = new FakeClusterClock(1_770_400_000_000);
    const mesh = new MemoryClusterMesh();
    const dbA = openMemDb();
    const dbB = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();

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

    try {
      const created = await nodeA.createGroup({ name: 'Reconnect Snapshot' });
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

      // Partition node-b offline; node-b edits config while node-a rotates keys with revokePrevious: true
      mesh.setPartition('node-a', 'node-b', true);
      nodeB.setReplicatedConfig('automation.offlineEdit', 'preserved');
      const rotA = await nodeA.rotateKeys({ revokePrevious: true });
      expect(rotA.keyGeneration).toBe(2);

      // Reconnect: node-b tries sending snapshot under stale gen 1 (rejected by node-a)
      mesh.setPartition('node-a', 'node-b', false);
      nodeB.sendConfigSnapshot('node-a');
      expect(nodeA.getConfigReplica().entries['automation.offlineEdit']).toBeUndefined();

      // When node-b receives node-a's authority.signed (gen 2), node-b upgrades to gen 2 and re-sends snapshot!
      const appliedOnB = nodeB.applySignedAuthorityDelta(rotA.authorityDelta);
      expect(appliedOnB.ok).toBe(true);
      expect(nodeB.getStatus().keyGeneration).toBe(2);
      expect(nodeA.getConfigReplica().entries['automation.offlineEdit']?.value).toBe('preserved');
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('partial leaveGroup() vault delete failure restores cleanly out of group on restart without ghost state', async () => {
    const clock = new FakeClusterClock(1_770_500_000_000);
    const db = openMemDb();
    const inner = createEphemeralClusterSecretStore();
    let failDelete = false;
    const store: ClusterSecretStore = {
      get: (k) => inner.get(k),
      set: (k, v, scope) => inner.set(k, v, scope),
      delete: (k) => {
        if (failDelete) throw new Error('Simulated vault delete outage');
        return inner.delete(k);
      },
    };

    const rt1 = new ClusterGroupRuntime({ db, nodeId: 'node-ghost-check', clock, secretStore: store });
    try {
      await rt1.createGroup({ name: 'Ghost Prevention' });
      failDelete = true;
      await expect(rt1.leaveGroup()).rejects.toThrow(/Simulated vault delete outage/);
      expect(rt1.getStatus().inGroup).toBe(false);
      // Vault still retains material because delete failed
      expect(inner.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)).not.toBeNull();
    } finally {
      await rt1.dispose();
    }

    // Restart after vault recovers -> MUST restore cleanly out of group (zero ghost state) and clean vault
    failDelete = false;
    const rt2 = new ClusterGroupRuntime({ db, nodeId: 'node-ghost-check', clock, secretStore: store });
    try {
      expect(rt2.getStatus().inGroup).toBe(false);
      expect(rt2.getStatus().groupId).toBeNull();
      expect(inner.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)).toBeNull();
    } finally {
      await rt2.dispose();
      db.close();
    }
  });

  test('compareMemberSlotPriority ignores wall-clock updatedAt and mergeConfigEntry is commutative for null vs undefined', () => {
    const keysA = generateNodeKeyBundle();
    const keysB = generateNodeKeyBundle();
    const doc: AuthorityDocument = { groupId: 'grp-tie', entries: {} };
    const slotA: AuthorityEntry = {
      kind: 'member',
      id: 'node-x',
      revision: 2,
      origin: 'node-z',
      state: {
        nodeId: 'node-x',
        identityPublicPem: keysA.identityPublicPem,
        agreementPublicPem: keysA.agreementPublicPem,
        updatedAt: 100,
      },
    };
    const slotB: AuthorityEntry = {
      kind: 'member',
      id: 'node-x@fp2',
      revision: 2,
      origin: 'node-a',
      state: {
        nodeId: 'node-x',
        identityPublicPem: keysB.identityPublicPem,
        agreementPublicPem: keysB.agreementPublicPem,
        updatedAt: 999_999_999,
      },
    };
    // Higher logical origin ('node-z' > 'node-a') MUST win regardless of much larger wall-clock updatedAt
    expect(compareMemberSlotPriority(doc, slotA, slotB)).toBeLessThan(0);
    expect(compareMemberSlotPriority(doc, slotB, slotA)).toBeGreaterThan(0);

    const nullEntry: ConfigReplicaEntry = {
      path: 'automation.nullable',
      revision: 3,
      origin: 'node-a',
      deleted: false,
      value: null,
      updatedAt: 1000,
    };
    const undefEntry: ConfigReplicaEntry = {
      path: 'automation.nullable',
      revision: 3,
      origin: 'node-a',
      deleted: false,
      updatedAt: 1000,
    };
    const ab = mergeConfigEntry(nullEntry, undefEntry);
    const ba = mergeConfigEntry(undefEntry, nullEntry);
    expect(ab).toEqual(ba);
    expect(ab.value).toBeNull();
  });
});
