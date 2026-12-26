import { Database } from 'bun:sqlite';
import { createPublicKey } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import {
  assertNoRawSecretInReplica,
  authorityEntryKey,
  buildSignedAuthorityDelta,
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  CLUSTER_ROLE_NAMES,
  ClusterGroupRuntime,
  ClusterKeyring,
  CONFIG_SECRET_SEAL_CONTEXT,
  ConfigSnapshotTransfers,
  createEphemeralClusterSecretStore,
  ElectionNode,
  encodeConfigSnapshotChunks,
  FakeClusterClock,
  filterConfigForReplication,
  generateGroupId,
  generateNodeKeyBundle,
  generateSymmetricGroupKey,
  isReplicableConfigSecretKey,
  issueAuthorityEntry,
  MAX_ENVELOPE_BYTES,
  MemoryClusterMesh,
  mergeConfigReplica,
  openSealedEnvelope,
  revokeAuthorityEntry,
  sealForMember,
  sealReplicatedSecretForMembers,
  SNAPSHOT_MAX_RETIRED_ENTRIES,
  SNAPSHOT_MAX_RETIRED_PER_SENDER,
  surfaceIdFor,
  telegramSurface,
  verifyAndApplyAuthorityDelta,
  WsMeshTransport,
  type AuthorityDocument,
  type AuthorityEntry,
  type ClusterConsumerGate,
  type ClusterEnvelope,
  type ElectionMessage,
  type SealedConfigSecretBundle,
  type WsLikeSocket,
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

function makeAllZeroX25519PublicPem(): string {
  // SPKI header for X25519 (OID 1.3.101.110) + 32 all-zero public key bytes (RFC 7748 low-order point)
  const der = Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), Buffer.alloc(32, 0)]);
  return createPublicKey({ key: der, format: 'der', type: 'spki' }).export({ type: 'spki', format: 'pem' }).toString();
}

async function setupTwoNodeCluster(clock: FakeClusterClock): Promise<{
  readonly mesh: MemoryClusterMesh;
  readonly dbA: Database;
  readonly dbB: Database;
  readonly storeA: ReturnType<typeof createEphemeralClusterSecretStore>;
  readonly storeB: ReturnType<typeof createEphemeralClusterSecretStore>;
  readonly nodeA: ClusterGroupRuntime;
  readonly nodeB: ClusterGroupRuntime;
  readonly groupId: string;
  readonly joinKey: string;
  readonly keysB: ReturnType<typeof generateNodeKeyBundle>;
  readonly cleanup: () => Promise<void>;
}> {
  const mesh = new MemoryClusterMesh();
  const dbA = new Database(':memory:');
  const dbB = new Database(':memory:');
  const storeA = createEphemeralClusterSecretStore();
  const storeB = createEphemeralClusterSecretStore();
  const txA = mesh.attach('node-a');
  const txB = mesh.attach('node-b');

  const nodeA = new ClusterGroupRuntime({
    db: dbA,
    nodeId: 'node-a',
    label: 'Alpha',
    version: '4.0.0',
    secretStore: storeA,
    clock,
    transport: txA,
  });
  const nodeB = new ClusterGroupRuntime({
    db: dbB,
    nodeId: 'node-b',
    label: 'Beta',
    version: '4.0.0',
    secretStore: storeB,
    clock,
    transport: txB,
  });

  const created = await nodeA.createGroup({ name: 'Test Cluster' });
  const keysB = generateNodeKeyBundle();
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

  return {
    mesh,
    dbA,
    dbB,
    storeA,
    storeB,
    nodeA,
    nodeB,
    groupId: created.groupId,
    joinKey: created.joinKey,
    keysB,
    cleanup: async () => {
      await nodeA.dispose();
      await nodeB.dispose();
      txA.close();
      txB.close();
      dbA.close();
      dbB.close();
    },
  };
}

describe('mod-cluster regression suite', () => {
  test('config.secret blocks privileged vault key overwrites, metadata mismatches & revision downgrades', async () => {
    const clock = new FakeClusterClock(1_760_000_000_000);
    const ctx = await setupTwoNodeCluster(clock);
    try {
      const originalMaterialB = ctx.storeB.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY);
      expect(originalMaterialB).not.toBeNull();
      ctx.storeB.set('GOODVIBES_RELAY_IDENTITY', 'original-relay-jwk');
      ctx.storeB.set('payments.card.c1', 'original-card-secret');
      ctx.storeB.set('HOME_ASSISTANT_TOKEN', 'original-ha-secret');

      // Direct unit check on policy helper
      for (const blockedKey of [
        CLUSTER_GROUP_MATERIAL_SECRET_KEY,
        'goodvibes_cluster_group_material',
        'GOODVIBES_RELAY_IDENTITY',
        'payments.card.c1',
        'email.account.1',
        'calendar.account.1',
        'channels.target.1',
        'hooks.url.1',
        'browser.profile.1',
        'mcp.server.1',
        'remote.identity',
        'cluster.key',
        'cloudflare.tunnel',
        'HOME_ASSISTANT_TOKEN',
        'HOMEASSISTANT_TOKEN',
        'HA_TOKEN',
        '__proto__',
        'constructor',
        'prototype',
        'bad key with spaces',
        '../escape',
        '',
      ]) {
        expect(isReplicableConfigSecretKey(blockedKey)).toBe(false);
        expect(() => ctx.nodeA.replicateSecret(blockedKey, 'evil-val')).toThrow();
      }
      expect(isReplicableConfigSecretKey('TELEGRAM_BOT_TOKEN')).toBe(true);

      // Simulate a compromised peer A crafting raw `config.secret` envelopes bypassing sender-side checks
      const craftAndSendSecret = (bundle: SealedConfigSecretBundle): void => {
        ctx.nodeA.sendEnvelope('config.secret', bundle, 'node-b');
      };

      const sealRawForB = (payload: { secretKey: string; value: string; revision: number; origin: string }) =>
        sealForMember(
          ctx.keysB.agreementPublicPem,
          JSON.stringify(payload),
          CONFIG_SECRET_SEAL_CONTEXT,
          `${payload.origin}:${payload.secretKey}:${payload.revision}`,
        );

      // 1. Attempt overwrite of GOODVIBES_CLUSTER_GROUP_MATERIAL
      const rejBefore = ctx.nodeB.getTelemetry().rejectedFrames;
      craftAndSendSecret({
        secretKey: CLUSTER_GROUP_MATERIAL_SECRET_KEY,
        revision: 100,
        origin: 'node-a',
        sealedByMember: {
          'node-b': sealRawForB({
            secretKey: CLUSTER_GROUP_MATERIAL_SECRET_KEY,
            value: 'HIJACKED_MATERIAL',
            revision: 100,
            origin: 'node-a',
          }),
        },
      });
      expect(ctx.storeB.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)).toBe(originalMaterialB);

      // 2. Attempt overwrite of GOODVIBES_RELAY_IDENTITY
      craftAndSendSecret({
        secretKey: 'GOODVIBES_RELAY_IDENTITY',
        revision: 100,
        origin: 'node-a',
        sealedByMember: {
          'node-b': sealRawForB({
            secretKey: 'GOODVIBES_RELAY_IDENTITY',
            value: 'HIJACKED_RELAY',
            revision: 100,
            origin: 'node-a',
          }),
        },
      });
      expect(ctx.storeB.get('GOODVIBES_RELAY_IDENTITY')).toBe('original-relay-jwk');

      // 3. Attempt overwrite of payments.card.c1
      craftAndSendSecret({
        secretKey: 'payments.card.c1',
        revision: 100,
        origin: 'node-a',
        sealedByMember: {
          'node-b': sealRawForB({
            secretKey: 'payments.card.c1',
            value: 'HIJACKED_CARD',
            revision: 100,
            origin: 'node-a',
          }),
        },
      });
      expect(ctx.storeB.get('payments.card.c1')).toBe('original-card-secret');

      // 4. Mismatched bundle.secretKey vs sealed payload secretKey
      craftAndSendSecret({
        secretKey: 'TELEGRAM_BOT_TOKEN',
        revision: 10,
        origin: 'node-a',
        sealedByMember: {
          'node-b': sealRawForB({
            secretKey: 'OTHER_ALLOWED_KEY',
            value: 'mismatched-val',
            revision: 10,
            origin: 'node-a',
          }),
        },
      });
      expect(ctx.storeB.get('TELEGRAM_BOT_TOKEN')).toBeNull();
      expect(ctx.storeB.get('OTHER_ALLOWED_KEY')).toBeNull();

      // 5. Mismatched origin vs authenticated env.senderId
      craftAndSendSecret({
        secretKey: 'TELEGRAM_BOT_TOKEN',
        revision: 10,
        origin: 'node-spoofed',
        sealedByMember: {
          'node-b': sealRawForB({
            secretKey: 'TELEGRAM_BOT_TOKEN',
            value: 'spoofed-origin-val',
            revision: 10,
            origin: 'node-spoofed',
          }),
        },
      });
      expect(ctx.storeB.get('TELEGRAM_BOT_TOKEN')).toBeNull();
      expect(ctx.nodeB.getTelemetry().rejectedFrames).toBeGreaterThanOrEqual(rejBefore + 5);

      // 6. Legitimate policy-replicable secret succeeds at rev 20, then lower/equal revision downgrades fail closed
      const validRev20 = sealReplicatedSecretForMembers({
        secretKey: 'TELEGRAM_BOT_TOKEN',
        value: 'valid-secret-v20',
        revision: 20,
        origin: 'node-a',
        members: [{ nodeId: 'node-b', agreementPublicPem: ctx.keysB.agreementPublicPem }],
      });
      craftAndSendSecret(validRev20);
      expect(ctx.storeB.get('TELEGRAM_BOT_TOKEN')).toBe('valid-secret-v20');

      const rejBeforeDowngrade = ctx.nodeB.getTelemetry().rejectedFrames;
      const downgradeRev19 = sealReplicatedSecretForMembers({
        secretKey: 'TELEGRAM_BOT_TOKEN',
        value: 'downgraded-secret-v19',
        revision: 19,
        origin: 'node-a',
        members: [{ nodeId: 'node-b', agreementPublicPem: ctx.keysB.agreementPublicPem }],
      });
      craftAndSendSecret(downgradeRev19);
      const replayRev20 = sealReplicatedSecretForMembers({
        secretKey: 'TELEGRAM_BOT_TOKEN',
        value: 'replayed-secret-v20',
        revision: 20,
        origin: 'node-a',
        members: [{ nodeId: 'node-b', agreementPublicPem: ctx.keysB.agreementPublicPem }],
      });
      craftAndSendSecret(replayRev20);
      expect(ctx.storeB.get('TELEGRAM_BOT_TOKEN')).toBe('valid-secret-v20');
      expect(ctx.nodeB.getTelemetry().rejectedFrames).toBe(rejBeforeDowngrade + 2);

      // 7. Persisted revision survives node B restart -> downgrade STILL rejected after reload!
      await ctx.nodeB.dispose();
      const txB2 = ctx.mesh.attach('node-b');
      const nodeBReloaded = new ClusterGroupRuntime({
        db: ctx.dbB,
        nodeId: 'node-b',
        label: 'Beta',
        version: '4.0.0',
        secretStore: ctx.storeB,
        clock,
        transport: txB2,
      });
      try {
        const downgradeAfterRestart = sealReplicatedSecretForMembers({
          secretKey: 'TELEGRAM_BOT_TOKEN',
          value: 'stale-after-restart-v15',
          revision: 15,
          origin: 'node-a',
          members: [{ nodeId: 'node-b', agreementPublicPem: ctx.keysB.agreementPublicPem }],
        });
        craftAndSendSecret(downgradeAfterRestart);
        expect(ctx.storeB.get('TELEGRAM_BOT_TOKEN')).toBe('valid-secret-v20');
        expect(nodeBReloaded.getTelemetry().rejectedFrames).toBeGreaterThanOrEqual(1);
      } finally {
        await nodeBReloaded.dispose();
        txB2.close();
      }
    } finally {
      await ctx.cleanup();
    }
  });

  test('openSealedEnvelope & sealForMember reject truncated 4-byte auth tag, non-12-byte IV & low-order X25519 keys', () => {
    const recipient = generateNodeKeyBundle();
    const ctxLabel = 'test-seal-context';
    const valid = sealForMember(recipient.agreementPublicPem, 'secret-message', ctxLabel);
    expect(openSealedEnvelope(recipient.agreementPrivatePem, valid, ctxLabel).toString('utf8')).toBe('secret-message');

    // 1. 4-byte truncated auth tag MUST fail closed
    const fullTag = Buffer.from(valid.tagBase64Url, 'base64url');
    expect(fullTag.length).toBe(16);
    const truncatedTagEnv = {
      ...valid,
      tagBase64Url: fullTag.subarray(0, 4).toString('base64url'),
    };
    expect(() => openSealedEnvelope(recipient.agreementPrivatePem, truncatedTagEnv, ctxLabel)).toThrow(/IV or authentication tag/i);

    // 2. Non-12-byte IV (8-byte and 16-byte) MUST fail closed
    const shortIvEnv = {
      ...valid,
      ivBase64Url: Buffer.alloc(8, 1).toString('base64url'),
    };
    const longIvEnv = {
      ...valid,
      ivBase64Url: Buffer.alloc(16, 2).toString('base64url'),
    };
    expect(() => openSealedEnvelope(recipient.agreementPrivatePem, shortIvEnv, ctxLabel)).toThrow(/IV or authentication tag/i);
    expect(() => openSealedEnvelope(recipient.agreementPrivatePem, longIvEnv, ctxLabel)).toThrow(/IV or authentication tag/i);

    // 3. Low-order all-zero X25519 public key MUST fail closed in BOTH sealForMember and openSealedEnvelope
    const allZeroPem = makeAllZeroX25519PublicPem();
    expect(() => sealForMember(allZeroPem, 'secret-message', ctxLabel)).toThrow();
    expect(() =>
      openSealedEnvelope(
        recipient.agreementPrivatePem,
        { ...valid, ephemeralPublicPem: allZeroPem },
        ctxLabel,
      ),
    ).toThrow();
  });

  test('rejoined members sync authority deltas, duplicate/malformed entries safe, keyCommitment/group metadata synced, evicted node releases roles & admission bundle strictly validated', async () => {
    const clock = new FakeClusterClock(1_760_100_000_000);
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

    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', label: 'A', version: '4.0.0', secretStore: storeA, clock, transport: txA });
    const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', label: 'B', version: '4.0.0', secretStore: storeB, clock, transport: txB });
    const nodeC = new ClusterGroupRuntime({ db: dbC, nodeId: 'node-c', label: 'C', version: '4.4.0', secretStore: storeC, clock, transport: txC });

    try {
      const created = await nodeA.createGroup({ name: 'Initial Name' });
      const keysB = generateNodeKeyBundle();
      const keysC = generateNodeKeyBundle();

      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysB.identityPublicPem, agreementPublicPem: keysB.agreementPublicPem },
        joinKey: created.joinKey,
      });
      expect(admitB.ok).toBe(true);
      if (!admitB.ok) throw new Error('expected admitB ok');
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      const admitC = await nodeA.admitMember({
        candidateNodeId: 'node-c',
        candidateLabel: 'C',
        candidateVersion: '4.4.0',
        candidatePublicKeys: { identityPublicPem: keysC.identityPublicPem, agreementPublicPem: keysC.agreementPublicPem },
        joinKey: created.joinKey,
      });
      expect(admitC.ok).toBe(true);
      if (!admitC.ok) throw new Error('expected admitC ok');

      // Sub-bug 4: joinFromAdmissionBundle strict validation
      // (a) Invalid groupId rejected
      const badGroupJoin = nodeC.joinFromAdmissionBundle({
        nodeKeys: keysC,
        bundle: { ...admitC.bundle, groupId: 'not-a-valid-group-id' },
      });
      expect(badGroupJoin.ok).toBe(false);

      // (b) Sender public keys mismatch with authority member entry rejected
      const fakeKeys = generateNodeKeyBundle();
      const spoofedSenderDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-a',
        senderIdentityPrivatePem: fakeKeys.identityPrivatePem,
        entries: admitC.bundle.authorityDelta.entries,
        currentKeyEpoch: { gen: 1, keyBase64Url: generateSymmetricGroupKey() },
        activeMembers: [{ nodeId: 'node-c', agreementPublicPem: keysC.agreementPublicPem }],
      });
      const badSenderJoin = nodeC.joinFromAdmissionBundle({
        nodeKeys: keysC,
        bundle: {
          ...admitC.bundle,
          authorityDelta: spoofedSenderDelta,
          senderPublicKeys: { identityPublicPem: fakeKeys.identityPublicPem, agreementPublicPem: fakeKeys.agreementPublicPem },
        },
      });
      expect(badSenderJoin.ok).toBe(false);

      // (c) Local node keys mismatch in authority doc rejected
      const wrongKeysForC = generateNodeKeyBundle();
      const mismatchLocalJoin = nodeC.joinFromAdmissionBundle({
        nodeKeys: wrongKeysForC,
        bundle: admitC.bundle,
      });
      expect(mismatchLocalJoin.ok).toBe(false);

      // (d) Tampered keyCommitment in admission bundle rejected
      const keysAFromStore = JSON.parse(storeA.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!).nodeKeys as {
        identityPrivatePem: string;
      };
      const tamperedEpochEntries = admitC.bundle.authorityDelta.entries.map((e) =>
        e.kind === 'key-epoch' && e.id === '1'
          ? { ...e, state: { ...e.state, keyCommitment: 'forged-commitment-0000' } }
          : e,
      );
      const badCommitDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-a',
        senderIdentityPrivatePem: keysAFromStore.identityPrivatePem,
        entries: tamperedEpochEntries,
        currentKeyEpoch: { gen: 1, keyBase64Url: generateSymmetricGroupKey() },
        activeMembers: [{ nodeId: 'node-c', agreementPublicPem: keysC.agreementPublicPem }],
      });
      const badCommitJoin = nodeC.joinFromAdmissionBundle({
        nodeKeys: keysC,
        bundle: { ...admitC.bundle, authorityDelta: badCommitDelta },
      });
      expect(badCommitJoin.ok).toBe(false);

      // Valid join succeeds for C (C has version 4.4.0 > 4.0.0 so it wins singleton roles)
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);
      clock.advance(20_000);
      await Promise.all([nodeA.waitUntilSettled(), nodeB.waitUntilSettled(), nodeC.waitUntilSettled()]);
      expect(nodeC.roles.holds('payments')).toBe(true);
      expect(nodeC.roles.holds('automation')).toBe(true);

      // Sub-bug 3b: Group metadata (`groupName` + `joinKeyFingerprint`) syncs across peers
      nodeA.renameGroup('Production Cluster v2');
      expect(nodeB.getStatus().groupName).toBe('Production Cluster v2');
      expect(nodeC.getStatus().groupName).toBe('Production Cluster v2');

      // Sub-bug 3a: applySignedAuthorityDelta rejects unsealed key epoch with wrong keyCommitment
      const bogusKey = generateSymmetricGroupKey();
      const badEpochDoc = issueAuthorityEntry(nodeA.getAuthorityDocument()!, {
        kind: 'key-epoch',
        id: '99',
        origin: 'node-a',
        state: { gen: 99, createdAt: clock.now(), keyCommitment: 'wrong-commitment' },
      });
      const bogusEpochDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-a',
        senderIdentityPrivatePem: keysAFromStore.identityPrivatePem,
        entries: Object.values(badEpochDoc.entries),
        currentKeyEpoch: { gen: 99, keyBase64Url: bogusKey },
        activeMembers: [{ nodeId: 'node-b', agreementPublicPem: keysB.agreementPublicPem }],
      });
      const applyBadCommit = nodeB.applySignedAuthorityDelta(bogusEpochDelta);
      expect(applyBadCommit.ok).toBe(false);
      expect(nodeB.getStatus().keyGeneration).toBe(1);

      // Sub-bug 3c: Evicting C (`forgetMember`) causes C to stop election AND release ALL singleton roles!
      const lostRoles: string[] = [];
      for (const role of CLUSTER_ROLE_NAMES) {
        nodeC.roles.onRoleChange(role, (held) => {
          if (!held) lostRoles.push(role);
        });
      }
      const evictC = nodeA.forgetMember('node-c', 'rotated-out');
      expect(evictC.ok).toBe(true);
      await nodeC.waitUntilSettled();
      expect(nodeC.isMemberRevoked('node-c')).toBe(true);
      expect(nodeC.getStatus().elections).toEqual([]);
      for (const role of CLUSTER_ROLE_NAMES) {
        expect(nodeC.roles.holds(role)).toBe(false);
        expect(nodeC.getStatus().roles[role].held).toBe(false);
      }
      expect(lostRoles.length).toBeGreaterThanOrEqual(CLUSTER_ROLE_NAMES.length);

      // Sub-bug 1: Rotate join key (syncs joinKeyFingerprint to B!) and rejoin C -> C can send valid signed authority deltas!
      const rotJoin = await nodeA.rotateKeys({ rotateJoinKey: true });
      expect(rotJoin.newJoinKey).toBeDefined();
      const matA = JSON.parse(storeA.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as { joinKeyFingerprint: string };
      const matB = JSON.parse(storeB.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as { joinKeyFingerprint: string };
      expect(matB.joinKeyFingerprint).toBe(matA.joinKeyFingerprint);

      const keysCRejoined = generateNodeKeyBundle();
      const rejoinAdmit = await nodeA.admitMember({
        candidateNodeId: 'node-c',
        candidateLabel: 'C Rejoined',
        candidateVersion: '4.4.0',
        candidatePublicKeys: {
          identityPublicPem: keysCRejoined.identityPublicPem,
          agreementPublicPem: keysCRejoined.agreementPublicPem,
        },
        joinKey: rotJoin.newJoinKey!,
      });
      expect(rejoinAdmit.ok).toBe(true);
      if (!rejoinAdmit.ok) throw new Error('expected rejoinAdmit ok');
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysCRejoined, bundle: rejoinAdmit.bundle }).ok).toBe(true);

      // Rejoined node C (whose original `member:node-c` slot is STILL tombstoned, active slot is `member:node-c@<fp>`)
      // mutates authority -> node A and node B MUST accept its signed delta!
      nodeC.mutateAuthority({ action: 'issue', kind: 'job', id: 'job-after-rejoin', state: { runner: 'node-c' } });
      expect(nodeA.getAuthorityDocument()?.entries[authorityEntryKey('job', 'job-after-rejoin')]).toBeDefined();
      expect(nodeB.getAuthorityDocument()?.entries[authorityEntryKey('job', 'job-after-rejoin')]).toBeDefined();

      // Sub-bug 2: verifyAndApplyAuthorityDelta rejects malformed entries AND merges duplicate (kind, id) via mergeAuthorityEntry
      const nodeAMember = nodeA.listMembers().find((m) => m.nodeId === 'node-a')!;
      let doc: AuthorityDocument = { groupId: created.groupId, entries: {} };
      doc = issueAuthorityEntry(doc, {
        kind: 'member',
        id: 'node-a',
        origin: 'node-a',
        state: {
          nodeId: 'node-a',
          identityPublicPem: nodeAMember.identityPublicPem,
          agreementPublicPem: nodeAMember.agreementPublicPem,
        },
      });
      const revokedTokenDoc = revokeAuthorityEntry(
        issueAuthorityEntry(doc, { kind: 'device-token', id: 'dt-1', origin: 'node-a', state: { scope: 'rw' } }),
        { kind: 'device-token', id: 'dt-1', origin: 'node-a', reason: 'stolen', at: clock.now() },
      );
      const revokedEntry = revokedTokenDoc.entries['device-token:dt-1']!;
      const resurrectedHigherRev: AuthorityEntry = {
        kind: 'device-token',
        id: 'dt-1',
        revision: revokedEntry.revision + 5,
        origin: 'node-a',
        state: { scope: 'admin' },
      };
      // Put duplicate entries for the same key in a single delta -> MUST be rejected fail-closed!
      const dupDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-a',
        senderIdentityPrivatePem: keysAFromStore.identityPrivatePem,
        entries: [revokedEntry, resurrectedHigherRev],
      });
      const dupRes = verifyAndApplyAuthorityDelta({
        doc,
        delta: dupDelta,
        senderKeys: {
          identityPublicPem: nodeA.listMembers().find((m) => m.nodeId === 'node-a')!.identityPublicPem,
          agreementPublicPem: nodeA.listMembers().find((m) => m.nodeId === 'node-a')!.agreementPublicPem,
        },
        localNodeId: 'node-b',
        localAgreementPrivatePem: keysB.agreementPrivatePem,
      });
      expect(dupRes.ok).toBe(false);
      expect(dupRes.reason).toMatch(/Duplicate authority entry key/i);

      // Malformed entry in delta.entries rejected
      const malformedDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-a',
        senderIdentityPrivatePem: keysAFromStore.identityPrivatePem,
        entries: [{ kind: 'invalid-kind', id: 'x', revision: 1, origin: 'node-a', state: {} } as unknown as AuthorityEntry],
      });
      const malformedRes = verifyAndApplyAuthorityDelta({
        doc,
        delta: malformedDelta,
        senderKeys: {
          identityPublicPem: nodeA.listMembers().find((m) => m.nodeId === 'node-a')!.identityPublicPem,
          agreementPublicPem: nodeA.listMembers().find((m) => m.nodeId === 'node-a')!.agreementPublicPem,
        },
        localNodeId: 'node-b',
        localAgreementPrivatePem: keysB.agreementPrivatePem,
      });
      expect(malformedRes.ok).toBe(false);
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      await nodeC.dispose();
      txA.close();
      txB.close();
      txC.close();
      dbA.close();
      dbB.close();
      dbC.close();
    }
  });

  test('suspend-wake stops holding consumer & yields BEFORE re-contesting, and tickAll() detects wall-vs-monotonic drift automatically', async () => {
    const clock = new FakeClusterClock(1_760_200_000_000);
    const sent: ElectionMessage[] = [];
    const surface = telegramSurface('987654321:ignored');
    const surfaceId = surfaceIdFor(surface);
    let starts = 0;
    let stops = 0;
    const gate: ClusterConsumerGate = {
      id: 'tg-suspend',
      surface,
      start: async () => {
        starts += 1;
      },
      stop: async () => {
        stops += 1;
      },
    };

    const node = new ElectionNode({
      nodeId: 'node-laptop',
      version: '4.0.0',
      clock,
      send: (m) => sent.push(m),
      timing: { heartbeatIntervalMs: 1_000, peerTimeoutMs: 4_000, contestWindowMs: 2_000 },
    });

    try {
      node.registerGate(gate);
      node.start();
      clock.advance(3_000);
      await node.waitUntilSettled();
      expect(node.holdsSurface(surfaceId)).toBe(true);
      expect(starts).toBe(1);
      expect(stops).toBe(0);

      // 1. Explicit onWakeFromSuspend(60_000) while holding -> emits yield, transitions to standby & stops consumer BEFORE re-contesting!
      sent.length = 0;
      clock.advanceWallOnly(60_000);
      node.onWakeFromSuspend(60_000);
      await node.waitUntilSettled();
      expect(node.holdsSurface(surfaceId)).toBe(false);
      expect(node.snapshot()[0]?.state).toBe('standby');
      expect(stops).toBe(1);
      expect(sent.some((m) => m.type === 'yield' && m.surfaceId === surfaceId)).toBe(true);
      expect(sent.some((m) => m.type === 'announce' && m.state === 'holding')).toBe(false);

      // On subsequent ticks (if no peer took over), it cleanly re-contests and acquires with higher fencing token
      clock.advance(4_000);
      await node.waitUntilSettled();
      expect(node.holdsSurface(surfaceId)).toBe(true);
      expect(starts).toBe(2);

      // 2. Automatic wall-vs-monotonic drift detection inside tickAll() (even with mod-power disabled!)
      sent.length = 0;
      clock.advanceWallOnly(60_000);
      clock.advance(1_000); // fires heartbeat tickAll()
      await node.waitUntilSettled();
      expect(node.holdsSurface(surfaceId)).toBe(false);
      expect(node.snapshot()[0]?.state).toBe('standby');
      expect(stops).toBe(2);
      expect(sent.some((m) => m.type === 'yield' && m.surfaceId === surfaceId)).toBe(true);
    } finally {
      await node.stop();
    }
  });

  test('rejects spoofed env.senderId in election and config.snapshot.chunk frames', async () => {
    const clock = new FakeClusterClock(1_760_300_000_000);
    const ctx = await setupTwoNodeCluster(clock);
    try {
      const surfaceId = surfaceIdFor(telegramSurface('111222333:ignored'));
      const rejBefore = ctx.nodeB.getTelemetry().rejectedFrames;

      // 1. Node A sends election message spoofing nodeId = 'node-ghost'
      ctx.nodeA.sendEnvelope(
        'election',
        {
          type: 'announce',
          nodeId: 'node-ghost',
          version: '9.9.9',
          surfaceId,
          holdings: 0,
          state: 'holding',
          fencingToken: 99,
        } satisfies ElectionMessage,
        'node-b',
      );
      expect(ctx.nodeB.getTelemetry().rejectedFrames).toBe(rejBefore + 1);
      expect(ctx.nodeB.getTelemetry().lastRejectionReason).toMatch(/spoofed nodeId/i);

      // 2. Node A sends config.snapshot.chunk spoofing senderId = 'node-ghost'
      const chunks = encodeConfigSnapshotChunks({
        transferId: 'spoof-tx-1',
        senderId: 'node-ghost',
        snapshot: {
          entries: {
            'automation.spoof': {
              path: 'automation.spoof',
              revision: 1,
              origin: 'node-ghost',
              deleted: false,
              value: 'evil',
              updatedAt: clock.now(),
            },
          },
        },
        epoch: 1,
      });
      ctx.nodeA.sendEnvelope('config.snapshot.chunk', chunks[0]!, 'node-b');
      expect(ctx.nodeB.getTelemetry().rejectedFrames).toBe(rejBefore + 2);
      expect(ctx.nodeB.getTelemetry().lastRejectionReason).toMatch(/spoofed senderId/i);
      expect(ctx.nodeB.getConfigReplica().entries['automation.spoof']).toBeUndefined();
    } finally {
      await ctx.cleanup();
    }
  });

  test('enforces MAX_ENVELOPE_BYTES on WS frames, allows immediate peer restart acceptance & blocks post-4096-frame replay', async () => {
    const groupId = generateGroupId();
    const symKey = generateSymmetricGroupKey();
    const baseTime = 1_760_400_000_000;

    // 1. >32 KiB WS frame rejected by ClusterGroupRuntime AND ClusterKeyring.verify
    const clock = new FakeClusterClock(baseTime);
    const ctx = await setupTwoNodeCluster(clock);
    try {
      const rejBefore = ctx.nodeB.getTelemetry().rejectedFrames;
      const oversizedWire = JSON.stringify({
        v: 1,
        groupId: ctx.groupId,
        gen: 1,
        senderId: 'node-a',
        seq: 1,
        sentAt: clock.now(),
        kind: 'custom.big',
        nonce: 'oversized_nonce',
        encryptedPayload: { v: 1, ivBase64Url: 'a', tagBase64Url: 'b', ciphertextBase64Url: 'x'.repeat(MAX_ENVELOPE_BYTES + 1024) },
        mac: 'fake',
      });
      expect(Buffer.byteLength(oversizedWire, 'utf8')).toBeGreaterThan(MAX_ENVELOPE_BYTES);
      ctx.mesh.attach('node-a-raw').send('node-b', oversizedWire);
      expect(ctx.nodeB.getTelemetry().rejectedFrames).toBe(rejBefore + 1);
      expect(ctx.nodeB.getTelemetry().lastRejectionReason).toContain('MAX_ENVELOPE_BYTES');
    } finally {
      await ctx.cleanup();
    }

    // 2. Peer restart accepted immediately (no 10-minute lockout)
    const receiver = new ClusterKeyring([{ gen: 1, keyBase64Url: symKey, createdAt: baseTime }]);
    const senderBeforeRestart = new ClusterKeyring([{ gen: 1, keyBase64Url: symKey, createdAt: baseTime }]);
    const f1 = senderBeforeRestart.seal({ groupId, senderId: 'peer-1', kind: 'ping', payload: { n: 1 }, nowMs: baseTime });
    const f2 = senderBeforeRestart.seal({ groupId, senderId: 'peer-1', kind: 'ping', payload: { n: 2 }, nowMs: baseTime });
    expect(receiver.verify(JSON.stringify(f1), groupId, baseTime).ok).toBe(true);
    expect(receiver.verify(JSON.stringify(f2), groupId, baseTime).ok).toBe(true);

    // Peer restarts 2 seconds later with a brand new ClusterKeyring instance
    const restartTime = baseTime + 2_000;
    const senderAfterRestart = new ClusterKeyring([{ gen: 1, keyBase64Url: symKey, createdAt: baseTime }]);
    const fAfterRestart = senderAfterRestart.seal({
      groupId,
      senderId: 'peer-1',
      kind: 'ping',
      payload: { n: 'restarted' },
      nowMs: restartTime,
    });
    expect(receiver.verify(JSON.stringify(fAfterRestart), groupId, restartTime).ok).toBe(true);
    // Replaying pre-restart frame f1 MUST still be rejected!
    expect(receiver.verify(JSON.stringify(f1), groupId, restartTime).ok).toBe(false);

    // 3. Post-4096-frame replay rejection: sending >4096 frames MUST NOT evict seq floor to reopen replay
    const ring = new ClusterKeyring([{ gen: 1, keyBase64Url: symKey, createdAt: baseTime }], { maxReplayEntries: 4096 });
    const floodSender = new ClusterKeyring([{ gen: 1, keyBase64Url: symKey, createdAt: baseTime }]);
    const firstFrame = floodSender.seal({ groupId, senderId: 'peer-flood', kind: 'tick', payload: { i: 0 }, nowMs: baseTime });
    expect(ring.verify(JSON.stringify(firstFrame), groupId, baseTime).ok).toBe(true);
    for (let i = 1; i <= 4150; i += 1) {
      const nextFrame = floodSender.seal({ groupId, senderId: 'peer-flood', kind: 'tick', payload: { i }, nowMs: baseTime });
      const res = ring.verify(JSON.stringify(nextFrame), groupId, baseTime);
      if (!res.ok) throw new Error(`Expected frame ${i} to verify, got: ${res.reason}`);
    }
    // Replay firstFrame (now >4096 frames behind high-water mark, still inside 5-minute skew window) -> MUST BE REJECTED!
    const replayOld = ring.verify(JSON.stringify(firstFrame), groupId, baseTime);
    expect(replayOld.ok).toBe(false);
  });

  test('WsMeshTransport blocks embedded credentials, cleans up timed-out/disposed sockets & resists ?peerId= hijacking', async () => {
    // 1. Embedded credentials rejected BEFORE DNS lookup
    let dnsCalled = false;
    const credTransport = new WsMeshTransport(undefined, async () => {
      dnsCalled = true;
      return [{ address: '127.0.0.1' }];
    });
    try {
      await expect(
        credTransport.connectPeer({ peerId: 'cred-peer', url: 'ws://user:secretpass@127.0.0.1:9999/mesh' }),
      ).rejects.toThrow(/embedded credentials/i);
      await expect(
        credTransport.connectPeer({ peerId: 'user-only', url: 'ws://admin@127.0.0.1:9999/mesh' }),
      ).rejects.toThrow(/embedded credentials/i);
      expect(dnsCalled).toBe(false);
    } finally {
      credTransport.dispose();
    }

    // 2. Timeout cleans up socket & removes it from outboundSockets
    let closedByTimeout = false;
    const neverOpenSocket: WsLikeSocket = {
      readyState: 0,
      send: () => {},
      close: () => {
        closedByTimeout = true;
      },
      addEventListener: () => {},
    };
    const timeoutTransport = new WsMeshTransport(() => neverOpenSocket);
    try {
      await expect(
        timeoutTransport.connectPeer({ peerId: 'slow-peer', url: 'ws://127.0.0.1:9999/mesh' }, { waitForOpenMs: 100 }),
      ).rejects.toThrow('No GoodVibes answered at 127.0.0.1:9999.');
      expect(closedByTimeout).toBe(true);
      expect(timeoutTransport.outboundConnectionCount()).toBe(0);
    } finally {
      timeoutTransport.dispose();
    }

    // 3. Post-dispose race during async DNS resolution leaks zero sockets
    let resolveDns: ((addrs: Array<{ address: string }>) => void) | null = null;
    let factoryCalled = false;
    const raceTransport = new WsMeshTransport(
      () => {
        factoryCalled = true;
        return neverOpenSocket;
      },
      () =>
        new Promise<Array<{ address: string }>>((resolve) => {
          resolveDns = resolve;
        }),
    );
    const pendingConnect = raceTransport.connectPeer({ peerId: 'race-peer', url: 'ws://peer.local:9999/mesh' });
    raceTransport.dispose();
    resolveDns!([{ address: '127.0.0.1' }]);
    await expect(pendingConnect).rejects.toThrow(/closed/i);
    expect(factoryCalled).toBe(false);
    expect(raceTransport.outboundConnectionCount()).toBe(0);

    // 4. Unauthenticated ?peerId= upgrade MUST NOT evict existing live peer socket
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const clock = new FakeClusterClock(1_760_500_000_000);
    const meshA = new WsMeshTransport();
    const meshB = new WsMeshTransport();
    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', label: 'A', version: '4.0.0', clock, transport: meshA });
    const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', label: 'B', version: '4.0.0', clock, transport: meshB });
    let hijackWs: WebSocket | null = null;
    try {
      const infoA = meshA.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-a' });
      await meshB.connectPeer({ peerId: 'node-a', url: infoA.url }, { localNodeId: 'node-b' });
      const created = await nodeA.createGroup({ name: 'Hijack Proof' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysB.identityPublicPem, agreementPublicPem: keysB.agreementPublicPem },
        joinKey: created.joinKey,
      });
      if (!admitB.ok) throw new Error('admitB failed');
      const bAuthed = new Promise<void>((resolve) => {
        if (meshA.authenticatedPeerIds().includes('node-b')) {
          resolve();
          return;
        }
        const off = meshA.onPeerAuthenticated((peerId) => {
          if (peerId === 'node-b') {
            off();
            resolve();
          }
        });
      });
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);
      await bAuthed;

      // Attacker opens unauthenticated WebSocket claiming `?peerId=node-b`
      hijackWs = new WebSocket(`${infoA.url}?peerId=node-b`);
      await new Promise<void>((resolve, reject) => {
        hijackWs!.addEventListener('open', () => resolve());
        hijackWs!.addEventListener('error', () => reject(new Error('hijack ws failed to open')));
      });

      // Both inbound sockets exist (legit node-b was NOT evicted!) and node-b still receives encrypted traffic
      expect(meshA.inboundConnectionCount()).toBe(2);
      const recvP = waitForEnvelope(nodeB, (e) => e.kind === 'custom.still_alive');
      nodeA.sendEnvelope('custom.still_alive', { ok: true }, 'node-b');
      const received = await recvP;
      expect((received.payload as { ok: boolean }).ok).toBe(true);
    } finally {
      hijackWs?.close();
      await nodeA.dispose();
      await nodeB.dispose();
      meshA.dispose();
      meshB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('privacy guard blocks array sensitive segments & GoodVibes token prefixes, and mergeConfigReplica validates path & revision', () => {
    // 1. Array sensitive field segment bypass (`integrations.smtp.password[0]`) strictly blocked
    expect(() => assertNoRawSecretInReplica('integrations.smtp.password', ['plain-array-password'])).toThrow(/must hold a/i);
    const filtered = filterConfigForReplication({
      'integrations.smtp.password': ['plain-array-password'],
      'integrations.oauth.client_secret': [{ nested: 'raw-secret-in-array-object' }],
      'surfaces.telegram.mode': 'polling',
    });
    expect(Object.keys(filtered.allowed)).toEqual(['surfaces.telegram.mode']);
    expect(filtered.stripped.length).toBe(2);

    // 2. GoodVibes secret prefixes blocked even in non-sensitive fields
    const gvTokens = [
      ['gvdev', 'synthetic123456'].join('_'),
      ['gvrc', 'synthetic123456'].join('_'),
      ['gvcont', 'synthetic123456'].join('_'),
      ['gvj1', 'ABCD', 'EFGH', '1234'].join('-'),
      ['gv', 'synthetic123456'].join('_'),
    ];
    for (const token of gvTokens) {
      expect(() => assertNoRawSecretInReplica('automation.note', token)).toThrow(/Raw credential literal/i);
    }

    // 3. mergeConfigReplica rejects path mismatch and invalid/negative/non-integer revisions
    expect(() =>
      mergeConfigReplica(
        { entries: {} },
        {
          entries: {
            'automation.good': {
              path: 'automation.different',
              revision: 1,
              origin: 'node-a',
              deleted: false,
              value: true,
              updatedAt: 1000,
            },
          },
        },
      ),
    ).toThrow(/path mismatch/i);

    for (const badRev of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        mergeConfigReplica(
          { entries: {} },
          {
            entries: {
              'automation.badrev': {
                path: 'automation.badrev',
                revision: badRev,
                origin: 'node-a',
                deleted: false,
                value: true,
                updatedAt: 1000,
              },
            },
          },
        ),
      ).toThrow(/Invalid config replica revision/i);
    }
  });

  test('ConfigSnapshotTransfers bounds retired transfer map globally and per sender', () => {
    const clock = new FakeClusterClock(1_760_600_000_000);
    const receiver = new ConfigSnapshotTransfers(() => clock.now());

    // Flood single sender with > SNAPSHOT_MAX_RETIRED_PER_SENDER invalid transfers
    for (let i = 0; i < SNAPSHOT_MAX_RETIRED_PER_SENDER + 40; i += 1) {
      const res = receiver.receiveChunk({
        transferId: `flood-single-${i}`,
        senderId: 'sender-noisy',
        epoch: 0, // invalid -> immediately retired
        index: 0,
        totalChunks: 1,
        sha256: 'deadbeef',
        dataBase64: '',
      });
      expect(res.status).toBe('rejected');
    }
    expect(receiver.retiredCount()).toBeLessThanOrEqual(SNAPSHOT_MAX_RETIRED_PER_SENDER);

    // Flood across many senders exceeding global SNAPSHOT_MAX_RETIRED_ENTRIES (1024)
    for (let s = 0; s < 30; s += 1) {
      for (let i = 0; i < SNAPSHOT_MAX_RETIRED_PER_SENDER; i += 1) {
        receiver.receiveChunk({
          transferId: `tx-${s}-${i}`,
          senderId: `sender-${s}`,
          epoch: 0,
          index: 0,
          totalChunks: 1,
          sha256: 'deadbeef',
          dataBase64: '',
        });
      }
    }
    expect(receiver.retiredCount()).toBeLessThanOrEqual(SNAPSHOT_MAX_RETIRED_ENTRIES);
  });

  test('ElectionNode reverts cleanly to standby without announcing holding when gate.start() fails', async () => {
    const clock = new FakeClusterClock(1_760_700_000_000);
    const sent: ElectionMessage[] = [];
    const surface = telegramSurface('555666777:ignored');
    const surfaceId = surfaceIdFor(surface);
    let startAttempts = 0;

    const failingGate: ClusterConsumerGate = {
      id: 'failing-gate',
      surface,
      start: async () => {
        startAttempts += 1;
        throw new Error('simulated consumer start failure');
      },
      stop: async () => {},
    };

    const node = new ElectionNode({
      nodeId: 'node-fail',
      version: '4.0.0',
      clock,
      send: (m) => sent.push(m),
      timing: { heartbeatIntervalMs: 1_000, peerTimeoutMs: 4_000, contestWindowMs: 2_000 },
    });

    try {
      node.registerGate(failingGate);
      node.start();
      clock.advance(4_000);
      await node.waitUntilSettled();

      expect(startAttempts).toBeGreaterThanOrEqual(1);
      expect(node.holdsSurface(surfaceId)).toBe(false);
      expect(node.snapshot()[0]?.state).toBe('standby');
      expect(node.holderOf(surfaceId)).toBeNull();
      expect(sent.some((m) => m.type === 'announce' && m.state === 'holding')).toBe(false);
    } finally {
      await node.stop();
    }
  });
});
