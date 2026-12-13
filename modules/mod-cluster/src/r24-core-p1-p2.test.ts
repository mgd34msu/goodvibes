import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext, RpcMethodRegistration } from '@goodvibes/contracts';
import {
  AuthorityEntrySchema,
  ClusterCoordinator,
  ClusterKeyring,
  ClusterService,
  ConfigReplicaEntrySchema,
  ConfigSnapshotTransfers,
  ElectionNode,
  FakeClusterClock,
  SignedAuthorityDeltaSchema,
  assertNoRawSecretInReplica,
  assertValidConfigReplicaEntry,
  breakVectorTie,
  buildSignedAuthorityDelta,
  classifyConfigPath,
  compareVersions,
  computeNodeRankScore,
  createClusterModule,
  detectAuthorityRollbacks,
  encodeConfigSnapshotChunks,
  generateGroupId,
  generateNodeKeyBundle,
  generateSymmetricGroupKey,
  isSecretPointerRef,
  isValidAuthorityEntry,
  isValidConfigSnapshotChunk,
  isValidEd25519KeyPair,
  isValidEd25519PublicPem,
  isValidElectionMessage,
  isValidX25519KeyPair,
  isValidX25519PublicPem,
  issueAuthorityEntry,
  mergeConfigEntry,
  mergeConfigReplica,
  mergeVectorClocks,
  openReplicatedSecretForMember,
  revokeAuthorityEntry,
  sealReplicatedSecretForMembers,
  signWithIdentity,
  surfaceIdFor,
  verifyAndApplyAuthorityDelta,
  verifyWithIdentity,
  type AuthorityDocument,
  type AuthorityEntry,
  type ClusterConsumerGate,
  type ConfigReplicaEntry,
  type ConfigReplicaState,
  type ElectionMessage,
  type WrappedKeyEnvelope,
} from './index.ts';

function buildModuleRpcs(
  db: Database,
  options?: Parameters<typeof createClusterModule>[1],
): {
  readonly mod: ReturnType<typeof createClusterModule>;
  readonly rpcs: Map<string, RpcMethodRegistration>;
} {
  const rpcs = new Map<string, RpcMethodRegistration>();
  const mod = createClusterModule(db, options);
  const ctx: ModuleContext = {
    registerRpc: (reg) => {
      rpcs.set(reg.method, reg as RpcMethodRegistration);
    },
    publishEvent: () => ({ seq: 1, ts: 1_765_000_000_000, event: { type: 'settings.updated' } }) as unknown as EventEnvelope,
  };
  void mod.setup(ctx);
  return { mod, rpcs };
}

describe('mod-cluster R24 Auditor 2B core P1/P2/P3 regression suite', () => {
  test('[P1-1] config-replication refuses bare PKCS#8 PEM headers and algorithm-qualified PEM headers', () => {
    const barePkcs8Header = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
    const rsaHeader = ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' ');
    const ecHeader = ['-----BEGIN', 'EC', 'PRIVATE KEY-----'].join(' ');
    const opensshHeader = ['-----BEGIN', 'OPENSSH', 'PRIVATE KEY-----'].join(' ');
    const publicHeader = ['-----BEGIN', 'PUBLIC KEY-----'].join(' ');

    expect(() => assertNoRawSecretInReplica('integrations.custom.cert', barePkcs8Header)).toThrow(
      /Raw credential literal refused/,
    );
    expect(() => assertNoRawSecretInReplica('integrations.custom.cert', rsaHeader)).toThrow(
      /Raw credential literal refused/,
    );
    expect(() => assertNoRawSecretInReplica('integrations.custom.cert', ecHeader)).toThrow(
      /Raw credential literal refused/,
    );
    expect(() => assertNoRawSecretInReplica('integrations.custom.cert', opensshHeader)).toThrow(
      /Raw credential literal refused/,
    );
    // Public keys are not private keys
    expect(() => assertNoRawSecretInReplica('integrations.custom.cert', publicHeader)).not.toThrow();
  });

  test('[P1-2] buildSignedAuthorityDelta with activeMembers: [] strips sensitive kinds from plaintext entries and emits no sealed maps', () => {
    const groupId = generateGroupId();
    const keysA = generateNodeKeyBundle();
    let doc: AuthorityDocument = { groupId, entries: {} };
    doc = issueAuthorityEntry(doc, {
      kind: 'group',
      id: groupId,
      origin: 'node-a',
      state: { name: 'Alpha' },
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
      kind: 'device-token',
      id: 'tok-secret-1',
      origin: 'node-a',
      state: { tokenHash: 'sensitive-hash' },
    });
    doc = issueAuthorityEntry(doc, {
      kind: 'passkey',
      id: 'pk-1',
      origin: 'node-a',
      state: { credentialId: 'cred-1' },
    });

    const delta = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: 'node-a',
      senderIdentityPrivatePem: keysA.identityPrivatePem,
      entries: Object.values(doc.entries),
      currentKeyEpoch: { gen: 1, keyBase64Url: generateSymmetricGroupKey() },
      activeMembers: [],
    });

    expect(delta.entries.map((e) => e.kind).sort()).toEqual(['group', 'member']);
    expect(delta.entries.some((e) => e.kind === 'device-token' || e.kind === 'passkey')).toBe(false);
    expect(delta.sealedEntries).toBeUndefined();
    expect(delta.sealedKeyEpochs).toBeUndefined();

    // Signature still verifies cleanly
    const applied = verifyAndApplyAuthorityDelta({
      doc: { groupId, entries: {} },
      delta,
      senderKeys: {
        identityPublicPem: keysA.identityPublicPem,
        agreementPublicPem: keysA.agreementPublicPem,
      },
      localNodeId: 'node-a',
      localAgreementPrivatePem: keysA.agreementPrivatePem,
    });
    expect(applied.ok).toBe(true);
    expect(Object.keys(applied.doc.entries).sort()).toEqual([`group:${groupId}`, 'member:node-a']);
  });

  test('[P1-3] config-replication rejects prototype-pollution segments, untrimmed paths, empty segments, and local.entries prototype keys', () => {
    const badPaths = [
      '__proto__',
      'constructor',
      'prototype',
      'CONSTRUCTOR',
      'surfaces.__proto__.polluted',
      'surfaces.Constructor.x',
      'surfaces.prototype.y',
      'surfaces. .a',
      'surfaces.\t.a',
      'surfaces. a.b',
      'surfaces.a .b',
      ' surfaces.a',
      'surfaces.a ',
      '.surfaces.a',
      'surfaces.a.',
      'surfaces..a',
      '',
      '   ',
    ];

    for (const p of badPaths) {
      expect(classifyConfigPath(p).replicate).toBe(false);
      expect(() =>
        assertValidConfigReplicaEntry(p, {
          path: p,
          revision: 1,
          origin: 'node-a',
          deleted: false,
          value: 'x',
          updatedAt: 1000,
        }),
      ).toThrow();
    }

    // Valid path passes both
    expect(classifyConfigPath('surfaces.telegram.enabled').replicate).toBe(true);
    expect(() =>
      assertValidConfigReplicaEntry('surfaces.telegram.enabled', {
        path: 'surfaces.telegram.enabled',
        revision: 1,
        origin: 'node-a',
        deleted: false,
        value: true,
        updatedAt: 1000,
      }),
    ).not.toThrow();

    // Prototype key in local.entries via JSON.parse must throw in mergeConfigReplica
    const poisonedLocal = JSON.parse(
      '{"entries":{"__proto__":{"path":"__proto__","revision":1,"origin":"node-a","deleted":false,"value":"bad","updatedAt":100}}}',
    ) as ConfigReplicaState;
    expect(() => mergeConfigReplica(poisonedLocal, { entries: {} })).toThrow(/Invalid local config replica path/);

    const poisonedLocalNested: ConfigReplicaState = {
      entries: {
        'surfaces.__proto__.x': {
          path: 'surfaces.__proto__.x',
          revision: 1,
          origin: 'node-a',
          deleted: false,
          value: 'bad',
          updatedAt: 100,
        },
      },
    };
    expect(() => mergeConfigReplica(poisonedLocalNested, { entries: {} })).toThrow(/Invalid local config replica path/);
  });

  test('[P1-4] ClusterCoordinator.dispatchJob enforces DNS SSRF fail-closed even with custom fetchImpl and wires dnsLookupFn', async () => {
    const db = new Database(':memory:');
    try {
      const coord = new ClusterCoordinator(db, () => 1_765_000_000_000);
      coord.registerNode({
        id: 'worker-dns-rebind',
        label: 'DNS Rebind Target',
        endpoint: 'https://worker.example.test',
        capabilities: ['gpu'],
        loadScore: 5,
      });

      let fetchCalled = false;
      const customFetch = (async () => {
        fetchCalled = true;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as unknown as typeof fetch;

      // Without dnsLookupFn override, unresolved/private DNS MUST fail closed even with custom fetchImpl!
      await expect(
        coord.dispatchJob({
          method: 'job.run',
          requiredCapabilities: ['gpu'],
          bearerToken: 'tok-test',
          fetchImpl: customFetch,
          dnsLookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
        }),
      ).rejects.toThrow();
      expect(fetchCalled).toBe(false);

      // Empty DNS result must also fail closed (no allowUnresolvedDns bypass!)
      await expect(
        coord.dispatchJob({
          method: 'job.run',
          requiredCapabilities: ['gpu'],
          bearerToken: 'tok-test',
          fetchImpl: customFetch,
          dnsLookupFn: async () => [],
        }),
      ).rejects.toThrow();
      expect(fetchCalled).toBe(false);

      // Explicit public IP dnsLookupFn via ClusterServiceOptions wires into ClusterCoordinator cleanly
      const svcDb = new Database(':memory:');
      const svc = new ClusterService(svcDb, {
        dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      });
      try {
        svc.coordinator.registerNode({
          id: 'worker-public',
          label: 'Public Worker',
          endpoint: 'https://worker.example.test',
          capabilities: ['gpu'],
          loadScore: 1,
        });
        const dispatched = await svc.coordinator.dispatchJob({
          method: 'job.run',
          params: { id: 1 },
          requiredCapabilities: ['gpu'],
          bearerToken: 'tok-test',
          fetchImpl: customFetch,
        });
        expect(fetchCalled).toBe(true);
        expect(dispatched.node.id).toBe('worker-public');
        expect(dispatched.result).toEqual({ ok: true });
      } finally {
        await svc.dispose();
        svcDb.close();
      }
    } finally {
      db.close();
    }
  });

  test('[P2-1 & P3-5] strict single-block canonical PEM validators and canonical 64-byte base64url verifyWithIdentity', () => {
    const keys = generateNodeKeyBundle();
    // Standard single trailing newline from generateNodeKeyBundle() and trimmed variant both pass
    expect(isValidEd25519PublicPem(keys.identityPublicPem)).toBe(true);
    expect(isValidEd25519PublicPem(keys.identityPublicPem.trim())).toBe(true);
    expect(isValidX25519PublicPem(keys.agreementPublicPem)).toBe(true);
    expect(isValidX25519PublicPem(keys.agreementPublicPem.trim())).toBe(true);
    expect(isValidEd25519KeyPair(keys.identityPublicPem, keys.identityPrivatePem)).toBe(true);
    expect(isValidEd25519KeyPair(keys.identityPublicPem.trim(), keys.identityPrivatePem.trim())).toBe(true);
    expect(isValidX25519KeyPair(keys.agreementPublicPem, keys.agreementPrivatePem)).toBe(true);
    expect(isValidX25519KeyPair(keys.agreementPublicPem.trim(), keys.agreementPrivatePem.trim())).toBe(true);

    // Reject untrimmed whitespace, extra trailing newlines, multi-block PEMs, and trailing garbage
    expect(isValidEd25519PublicPem(` ${keys.identityPublicPem}`)).toBe(false);
    expect(isValidEd25519PublicPem(`\n${keys.identityPublicPem}`)).toBe(false);
    expect(isValidEd25519PublicPem(`${keys.identityPublicPem} `)).toBe(false);
    expect(isValidEd25519PublicPem(`${keys.identityPublicPem}\n`)).toBe(false);
    expect(isValidEd25519PublicPem(`${keys.identityPublicPem}${keys.identityPublicPem}`)).toBe(false);
    expect(isValidEd25519PublicPem(`${keys.identityPublicPem}trailing-garbage`)).toBe(false);

    expect(isValidX25519PublicPem(` ${keys.agreementPublicPem}`)).toBe(false);
    expect(isValidX25519PublicPem(`${keys.agreementPublicPem}\n`)).toBe(false);
    expect(isValidX25519PublicPem(`${keys.agreementPublicPem}${keys.agreementPublicPem}`)).toBe(false);

    expect(isValidEd25519KeyPair(keys.identityPublicPem, ` ${keys.identityPrivatePem}`)).toBe(false);
    expect(isValidEd25519KeyPair(keys.identityPublicPem, `${keys.identityPrivatePem}\n`)).toBe(false);
    expect(isValidEd25519KeyPair(keys.identityPublicPem, `${keys.identityPrivatePem}${keys.identityPrivatePem}`)).toBe(false);
    expect(isValidX25519KeyPair(keys.agreementPublicPem, `${keys.agreementPrivatePem}garbage`)).toBe(false);

    // verifyWithIdentity rejects non-Ed25519/untrimmed PEMs and non-canonical base64url signatures
    const payload = 'canonical-signing-check';
    const validSig = signWithIdentity(keys.identityPrivatePem, payload);
    expect(validSig.length).toBe(86);
    expect(verifyWithIdentity(keys.identityPublicPem, payload, validSig)).toBe(true);
    expect(verifyWithIdentity(` ${keys.identityPublicPem}`, payload, validSig)).toBe(false);
    expect(verifyWithIdentity(keys.agreementPublicPem, payload, validSig)).toBe(false);
    expect(verifyWithIdentity(keys.identityPrivatePem, payload, validSig)).toBe(false);
    // Non-canonical padding/whitespace/length variants rejected
    expect(verifyWithIdentity(keys.identityPublicPem, payload, `${validSig}==`)).toBe(false);
    expect(verifyWithIdentity(keys.identityPublicPem, payload, ` ${validSig}`)).toBe(false);
    // Mutate unused bottom 4 bits of the 86th base64url character (still decodes to same 64 bytes, but non-canonical!)
    const b64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const lastIdx = b64Alphabet.indexOf(validSig[85]!);
    const malleableLastChar = b64Alphabet[lastIdx ^ 1]!;
    const malleableSig = `${validSig.slice(0, 85)}${malleableLastChar}`;
    expect(Buffer.from(malleableSig, 'base64url').equals(Buffer.from(validSig, 'base64url'))).toBe(true);
    expect(verifyWithIdentity(keys.identityPublicPem, payload, malleableSig)).toBe(false);
  });

  test('[P2-2, P2-3 & P3-1] ClusterKeyring guards NaN/Infinity options, strict sender/kind/nonce/sentAt/nowMs, and seal() validation', () => {
    const groupId = generateGroupId();
    const key1 = generateSymmetricGroupKey();
    const key2 = generateSymmetricGroupKey();
    const now = 1_765_000_000_000;

    // NaN / Infinity constructor options safely fall back to defaults instead of disabling grace/replay
    const ring = new ClusterKeyring(undefined, {
      graceWindowMs: Number.NaN,
      maxReplayEntries: Number.POSITIVE_INFINITY,
    });
    ring.installKey(1, key1, now);
    ring.installKey(2, key2, now + 1000);
    // Within default 60s grace window, gen 1 is accepted; after 60s, gen 1 is expired (not NaN-bypassed!)
    expect(ring.acceptedGenerations(now + 1000)).toEqual([1, 2]);
    expect(ring.acceptedGenerations(now + 62_000)).toEqual([2]);
    expect(ring.acceptedGenerations(Number.NaN)).toEqual([]);

    // seal() validates finite nowMs, truncates fractional nowMs, and validates explicit seq
    expect(() =>
      ring.seal({ groupId, senderId: 'node-a', kind: 'ping', payload: {}, nowMs: Number.NaN }),
    ).toThrow(/Invalid cluster envelope timestamp/);
    expect(() =>
      ring.seal({ groupId, senderId: 'node-a', kind: 'ping', payload: {}, nowMs: Number.POSITIVE_INFINITY }),
    ).toThrow(/Invalid cluster envelope timestamp/);
    expect(() =>
      ring.seal({ groupId, senderId: 'node-a', kind: 'ping', payload: {}, nowMs: now, seq: 0 }),
    ).toThrow(/Invalid cluster envelope sequence/);
    expect(() =>
      ring.seal({ groupId, senderId: 'node-a', kind: 'ping', payload: {}, nowMs: now, seq: 1.5 }),
    ).toThrow(/Invalid cluster envelope sequence/);
    expect(() =>
      ring.seal({ groupId, senderId: 'node-a', kind: 'ping', payload: {}, nowMs: now, seq: Number.MAX_SAFE_INTEGER + 2 }),
    ).toThrow(/Invalid cluster envelope sequence/);

    const fractionalEnv = ring.seal({
      groupId,
      senderId: 'node-a',
      kind: 'ping',
      payload: { ok: true },
      nowMs: now + 1234.9,
      seq: 1,
    });
    expect(fractionalEnv.sentAt).toBe(now + 1234);
    expect(Number.isSafeInteger(fractionalEnv.sentAt)).toBe(true);
    expect(ring.verify(fractionalEnv, groupId, now + 1234).ok).toBe(true);

    // verify() rejects non-finite nowMs
    const freshEnv = ring.seal({ groupId, senderId: 'node-a', kind: 'ping', payload: {}, nowMs: now + 2000, seq: 2 });
    expect(ring.verify(freshEnv, groupId, Number.NaN).ok).toBe(false);
    expect(ring.verify(freshEnv, groupId, Number.POSITIVE_INFINITY).ok).toBe(false);

    // verify() rejects fractional sentAt, invalid senderIds, untrimmed/whitespace kind & nonce
    const badSenderIds = ['a'.repeat(257), ' node-a', 'node-a ', '*', '*@fp', '@fp', '__proto__', 'constructor', 'prototype'];
    for (const senderId of badSenderIds) {
      const env = ring.seal({ groupId, senderId, kind: 'ping', payload: {}, nowMs: now + 2000, seq: 10 });
      expect(ring.verify(env, groupId, now + 2000).ok).toBe(false);
    }
    const untrimmedKind = ring.seal({ groupId, senderId: 'node-a', kind: ' ping ', payload: {}, nowMs: now + 2000, seq: 11 });
    expect(ring.verify(untrimmedKind, groupId, now + 2000).ok).toBe(false);
    const whitespaceKind = ring.seal({ groupId, senderId: 'node-a', kind: '   ', payload: {}, nowMs: now + 2000, seq: 12 });
    expect(ring.verify(whitespaceKind, groupId, now + 2000).ok).toBe(false);
    const untrimmedNonce = ring.seal({
      groupId,
      senderId: 'node-a',
      kind: 'ping',
      payload: {},
      nowMs: now + 2000,
      seq: 13,
      nonce: ' abcd ',
    });
    expect(ring.verify(untrimmedNonce, groupId, now + 2000).ok).toBe(false);
    const whitespaceNonce = ring.seal({
      groupId,
      senderId: 'node-a',
      kind: 'ping',
      payload: {},
      nowMs: now + 2000,
      seq: 14,
      nonce: '        ',
    });
    expect(ring.verify(whitespaceNonce, groupId, now + 2000).ok).toBe(false);
    const fractionalSentAtEnv = { ...freshEnv, sentAt: freshEnv.sentAt + 0.5 };
    expect(ring.verify(fractionalSentAtEnv, groupId, now + 2000).ok).toBe(false);
  });

  test('[P2-4, P2-9 & P3-4] election validator, hyphenated semver, NaN holdings, post-stop tick guards, and safeSend error isolation', async () => {
    // Hyphenated prereleases compare accurately
    expect(compareVersions('4.0.0-alpha-2', '4.0.0-alpha-1')).toBeGreaterThan(0);
    expect(compareVersions('4.0.0-rc.1-hotfix.2', '4.0.0-rc.1-hotfix.1')).toBeGreaterThan(0);
    expect(compareVersions('4.0.0', '4.0.0-alpha-2')).toBeGreaterThan(0);

    // Non-finite holdings never poison computeNodeRankScore to NaN
    const scoreNan = computeNodeRankScore({
      nodeId: 'n1',
      version: '4.0.0',
      holdings: Number.NaN,
      healthy: true,
      loadScore: 10,
      uptimeMs: 60_000,
    });
    expect(Number.isFinite(scoreNan)).toBe(true);
    expect(scoreNan).toBeGreaterThan(0);
    const scoreInf = computeNodeRankScore({
      nodeId: 'n1',
      version: '4.0.0',
      holdings: Number.POSITIVE_INFINITY,
      healthy: true,
      loadScore: 10,
      uptimeMs: 60_000,
    });
    expect(scoreInf).toBe(1);

    // isValidElectionMessage rejects untrimmed/wildcard/prototype nodeId & untrimmed/empty version
    const validSid = surfaceIdFor({ kind: 'custom', discriminator: 'test-surf' });
    const baseMsg: ElectionMessage = {
      type: 'announce',
      nodeId: 'node-a',
      version: '4.0.0',
      surfaceId: validSid,
      holdings: 0,
      state: 'standby',
      fencingToken: 1,
    };
    expect(isValidElectionMessage(baseMsg)).toBe(true);
    for (const badId of ['', '   ', ' node-a', 'node-a ', '*', '*@fp', '@fp', '__proto__', 'constructor', 'prototype']) {
      expect(isValidElectionMessage({ ...baseMsg, nodeId: badId })).toBe(false);
    }
    for (const badVer of ['', '   ', ' 4.0.0', '4.0.0 ']) {
      expect(isValidElectionMessage({ ...baseMsg, version: badVer })).toBe(false);
    }

    // safeSend isolates transport errors AND stopping during a tick stops subsequent surfaces from announcing
    const clock = new FakeClusterClock(1_765_000_000_000);
    let sendCalls = 0;
    let shouldThrow = true;
    const node = new ElectionNode({
      nodeId: 'node-a',
      version: '4.0.0',
      clock,
      send: () => {
        sendCalls += 1;
        if (shouldThrow) throw new Error('simulated transport failure');
      },
    });
    const gate1: ClusterConsumerGate = {
      id: 'g1',
      surface: { kind: 'custom', discriminator: 'surf-1' },
      start: async () => {},
      stop: async () => {},
    };
    const gate2: ClusterConsumerGate = {
      id: 'g2',
      surface: { kind: 'custom', discriminator: 'surf-2' },
      start: async () => {},
      stop: async () => {},
    };
    node.registerGate(gate1);
    node.registerGate(gate2);
    expect(() => node.start()).not.toThrow();
    // Both surfaces were ticked despite transport throwing on the first send
    expect(sendCalls).toBe(2);

    // Advance past contest window -> both surfaces promote to holding despite throwing send
    clock.advance(5_000);
    await node.waitUntilSettled();
    expect(node.localHoldingsCount()).toBe(2);

    // Stopping during send callback halts remaining surface ticks
    shouldThrow = false;
    const clock2 = new FakeClusterClock(1_765_000_000_000);
    let announcedSurfaces: string[] = [];
    const node2 = new ElectionNode({
      nodeId: 'node-b',
      version: '4.0.0',
      clock: clock2,
      send: (msg) => {
        announcedSurfaces.push(msg.surfaceId);
        if (msg.type === 'announce' && announcedSurfaces.length === 1) {
          void node2.stop();
        }
      },
    });
    node2.registerGate(gate1);
    node2.registerGate(gate2);
    node2.start();
    // Second surface must NOT announce after node2.stop() ran synchronously during first surface's send
    expect(announcedSurfaces.length).toBe(1);
    await node.stop();
    await node2.stop();
  });

  test('[P2-5 & P3-6(1)] authority-record actor/id/parentKey validation, unconditional sender PEM check, CRDT revocation dominance, and removedUnder preservation', () => {
    const groupId = generateGroupId();
    const keysA = generateNodeKeyBundle();

    // Strict actor/id/parentKey checks in isValidAuthorityEntry
    const validEntry: AuthorityEntry = {
      kind: 'device-token',
      id: 'tok-1',
      revision: 1,
      origin: 'node-a',
      parentKey: 'member:node-a',
      state: { active: true },
    };
    expect(isValidAuthorityEntry(validEntry)).toBe(true);
    for (const badActor of ['', ' ', ' node-a', 'node-a ', '*', '*@fp', '@fp', '__proto__', 'constructor', 'prototype']) {
      expect(isValidAuthorityEntry({ ...validEntry, origin: badActor })).toBe(false);
      expect(
        isValidAuthorityEntry({
          ...validEntry,
          revoked: { revokedBy: badActor, reason: 'r', at: 100 },
        }),
      ).toBe(false);
    }
    expect(isValidAuthorityEntry({ ...validEntry, id: ' tok-1' })).toBe(false);
    expect(isValidAuthorityEntry({ ...validEntry, id: '   ' })).toBe(false);
    expect(isValidAuthorityEntry({ ...validEntry, parentKey: ' member:node-a' })).toBe(false);
    expect(isValidAuthorityEntry({ ...validEntry, parentKey: '   ' })).toBe(false);
    expect(isValidAuthorityEntry({ ...validEntry, parentKeys: ['member:node-a', ' '] })).toBe(false);

    // Unconditional sender Ed25519 PEM check & senderNodeId validation in verifyAndApplyAuthorityDelta
    const delta = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: 'node-a',
      senderIdentityPrivatePem: keysA.identityPrivatePem,
      entries: [validEntry],
    });
    // Even when sender has no slot in doc yet, non-Ed25519 / untrimmed senderKeys.identityPublicPem is rejected
    const badPemRes = verifyAndApplyAuthorityDelta({
      doc: { groupId, entries: {} },
      delta,
      senderKeys: {
        identityPublicPem: ` ${keysA.identityPublicPem}`,
        agreementPublicPem: keysA.agreementPublicPem,
      },
      localNodeId: 'node-b',
      localAgreementPrivatePem: generateNodeKeyBundle().agreementPrivatePem,
    });
    expect(badPemRes.ok).toBe(false);
    expect(badPemRes.reason).toContain('Invalid sender Ed25519');

    const badSenderDelta = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: '*@spoof',
      senderIdentityPrivatePem: keysA.identityPrivatePem,
      entries: [validEntry],
    });
    const badSenderRes = verifyAndApplyAuthorityDelta({
      doc: { groupId, entries: {} },
      delta: badSenderDelta,
      senderKeys: {
        identityPublicPem: keysA.identityPublicPem,
        agreementPublicPem: keysA.agreementPublicPem,
      },
      localNodeId: 'node-b',
      localAgreementPrivatePem: generateNodeKeyBundle().agreementPrivatePem,
    });
    expect(badSenderRes.ok).toBe(false);

    // detectAuthorityRollbacks excludes valid CRDT revocation dominance (incoming revoked at lower rev vs local active)
    let docRev5: AuthorityDocument = { groupId, entries: {} };
    for (let i = 0; i < 5; i += 1) {
      docRev5 = issueAuthorityEntry(docRev5, {
        kind: 'device-token',
        id: 'tok-1',
        origin: 'node-a',
        state: { step: i },
      });
    }
    const lowerRevTombstone: AuthorityEntry = {
      kind: 'device-token',
      id: 'tok-1',
      revision: 2,
      origin: 'node-b',
      state: {},
      revoked: { revokedBy: 'node-b', reason: 'compromised', at: 200 },
    };
    expect(detectAuthorityRollbacks(docRev5, [lowerRevTombstone])).toEqual([]);
    // Active at lower rev is STILL flagged as revision-rollback
    const lowerRevActive: AuthorityEntry = {
      kind: 'device-token',
      id: 'tok-1',
      revision: 2,
      origin: 'node-b',
      state: { step: 0 },
    };
    expect(detectAuthorityRollbacks(docRev5, [lowerRevActive]).map((v) => v.reason)).toEqual(['revision-rollback']);

    // revokeAuthorityEntry preserves existing removedUnder when omitted
    const rev1 = revokeAuthorityEntry(docRev5, {
      kind: 'device-token',
      id: 'tok-1',
      origin: 'node-a',
      reason: 'first-revoke',
      removedUnder: 'fp-join-v1',
      at: 1000,
    });
    const rev2 = revokeAuthorityEntry(rev1, {
      kind: 'device-token',
      id: 'tok-1',
      origin: 'node-b',
      reason: 'second-revoke',
      at: 2000,
    });
    expect(rev2.entries['device-token:tok-1']?.revoked?.removedUnder).toBe('fp-join-v1');
  });

  test('[P2-6, P2-7, P3-3 & P3-6(2)] config-replication privacy, deterministic merge tiebreak, origin validation, secret envelope null throw, snapshot tuple keys & pointer validation', () => {
    // CamelCase suffixes, numeric values under sensitive segments, and raw secret literals in object keys
    expect(() =>
      assertNoRawSecretInReplica('integrations.tg', { botToken: 'raw-bot-secret' }),
    ).toThrow(/Sensitive config field/);
    expect(() =>
      assertNoRawSecretInReplica('integrations.oauth', { clientApiKey: 'raw-key' }),
    ).toThrow(/Sensitive config field/);
    expect(() =>
      assertNoRawSecretInReplica('payments.card', { cvv: 123 }),
    ).toThrow(/raw numeric value/);
    expect(() =>
      assertNoRawSecretInReplica('integrations.tg', { pinToken: 987654 }),
    ).toThrow(/raw numeric value/);
    const fakeSkKey = ['sk', 'live', '1234567890abcdef'].join('-');
    expect(() =>
      assertNoRawSecretInReplica('integrations.custom', { [fakeSkKey]: 'enabled' }),
    ).toThrow(/Raw credential literal refused in replicated config key/);

    // isSecretPointerRef rejects leading/trailing '.', '..', and prototype keys
    expect(isSecretPointerRef('goodvibes://secrets/goodvibes/OPENAI_API_KEY')).toBe(true);
    expect(isSecretPointerRef('goodvibes://secrets/goodvibes/.leading')).toBe(false);
    expect(isSecretPointerRef('goodvibes://secrets/goodvibes/trailing.')).toBe(false);
    expect(isSecretPointerRef('goodvibes://secrets/goodvibes/a..b')).toBe(false);
    expect(isSecretPointerRef('goodvibes://secrets/goodvibes/__proto__')).toBe(false);
    expect(isSecretPointerRef('goodvibes://secrets/goodvibes/a.constructor.b')).toBe(false);
    expect(isSecretPointerRef('goodvibes://secrets/goodvibes/Prototype')).toBe(false);

    // mergeConfigEntry deterministically tie-breaks equal (revision, deleted, origin) regardless of order
    const entryA: ConfigReplicaEntry = {
      path: 'surfaces.slack.mode',
      revision: 3,
      origin: 'node-a',
      deleted: false,
      value: { alpha: 1 },
      updatedAt: 100,
    };
    const entryB: ConfigReplicaEntry = {
      path: 'surfaces.slack.mode',
      revision: 3,
      origin: 'node-a',
      deleted: false,
      value: { zebra: 2 },
      updatedAt: 200,
    };
    expect(mergeConfigEntry(entryA, entryB)).toEqual(entryB);
    expect(mergeConfigEntry(entryB, entryA)).toEqual(entryB);

    // assertValidConfigReplicaEntry enforces strict origin
    for (const badOrigin of ['', ' ', ' node-a', 'node-a ', '*', '*@fp', '@fp', '__proto__', 'constructor', 'prototype']) {
      expect(() =>
        assertValidConfigReplicaEntry('surfaces.slack.mode', { ...entryA, origin: badOrigin }),
      ).toThrow(/Invalid config replica origin/);
    }

    // openReplicatedSecretForMember throws on explicit falsy/null own property instead of returning null
    const keysA = generateNodeKeyBundle();
    const bundle = sealReplicatedSecretForMembers({
      secretKey: 'OPENAI_API_KEY',
      value: 'test-secret-value',
      revision: 1,
      origin: 'node-a',
      members: [{ nodeId: 'node-a', agreementPublicPem: keysA.agreementPublicPem }],
    });
    const poisonedBundle = {
      ...bundle,
      sealedByMember: {
        ...bundle.sealedByMember,
        'node-b': null as unknown as WrappedKeyEnvelope,
      },
    };
    expect(() =>
      openReplicatedSecretForMember({
        bundle: poisonedBundle,
        localNodeId: 'node-b',
        localAgreementPrivatePem: keysA.agreementPrivatePem,
      }),
    ).toThrow(/Malformed wrapped key envelope/);

    // ConfigSnapshotTransfers tuple keys prevent senderId:transferId colon collisions + initialEpoch / encode guards
    const transfersNaN = new ConfigSnapshotTransfers(() => 1000, Number.NaN);
    expect(transfersNaN.getMinAcceptedEpoch()).toBe(0);
    const transfersInf = new ConfigSnapshotTransfers(() => 1000, Number.POSITIVE_INFINITY);
    expect(transfersInf.getMinAcceptedEpoch()).toBe(0);
    const transfersUnsafe = new ConfigSnapshotTransfers(() => 1000, Number.MAX_SAFE_INTEGER + 10);
    expect(transfersUnsafe.getMinAcceptedEpoch()).toBe(0);

    const snapState: ConfigReplicaState = {
      entries: {
        'surfaces.slack.mode': entryA,
      },
    };
    expect(() =>
      encodeConfigSnapshotChunks({
        transferId: 't1',
        senderId: 'node-a',
        snapshot: snapState,
        epoch: Number.MAX_SAFE_INTEGER + 2,
      }),
    ).toThrow(/Invalid snapshot epoch/);
    expect(() =>
      encodeConfigSnapshotChunks({
        transferId: 't1',
        senderId: 'node-a',
        snapshot: snapState,
        chunkBytes: Number.NaN,
      }),
    ).toThrow(/Invalid snapshot chunkBytes/);
    expect(() =>
      encodeConfigSnapshotChunks({
        transferId: 't1',
        senderId: '*@bad',
        snapshot: snapState,
      }),
    ).toThrow(/Invalid snapshot senderId/);
    // Large snapshot with tiny chunkBytes exceeds SNAPSHOT_MAX_CHUNKS and fails at encode time
    const bigSnap: ConfigReplicaState = {
      entries: {
        'surfaces.slack.blob': {
          path: 'surfaces.slack.blob',
          revision: 1,
          origin: 'node-a',
          deleted: false,
          value: 'x'.repeat(200_000),
          updatedAt: 100,
        },
      },
    };
    expect(() =>
      encodeConfigSnapshotChunks({
        transferId: 't-big',
        senderId: 'node-a',
        snapshot: bigSnap,
        chunkBytes: 256,
      }),
    ).toThrow(/maximum chunk count/);

    // Colon collision test: ("a:b", "c") vs ("a", "b:c") must NOT collide!
    const transfers = new ConfigSnapshotTransfers(() => 10_000, 1);
    const chunks1 = encodeConfigSnapshotChunks({ transferId: 'c', senderId: 'a:b', snapshot: snapState, epoch: 2 });
    const chunks2 = encodeConfigSnapshotChunks({ transferId: 'b:c', senderId: 'a', snapshot: snapState, epoch: 2 });
    expect(transfers.receiveChunk(chunks1[0]!).status).toBe('complete');
    // If key collided via `${senderId}:${transferId}`, chunks2 would be rejected as already retired!
    expect(transfers.receiveChunk(chunks2[0]!).status).toBe('complete');
    // Invalid senderId rejected in chunk validator & receiveChunk
    expect(isValidConfigSnapshotChunk({ ...chunks1[0]!, senderId: '*' })).toBe(false);
    expect(transfers.receiveChunk({ ...chunks1[0]!, senderId: '__proto__' }).status).toBe('rejected');
  });

  test('[P2-8] vector clock clamps unsafe numbers to MAX_SAFE_INTEGER and uses BigInt sums in breakVectorTie', () => {
    const merged = mergeVectorClocks({ a: 1e30, b: 2 }, { b: 1e25 });
    expect(merged.a).toBe(Number.MAX_SAFE_INTEGER);
    expect(merged.b).toBe(Number.MAX_SAFE_INTEGER);

    // Concurrent clocks where float64 addition loses precision:
    // clockA sum = MAX_SAFE_INTEGER + 2 (1 + 1), clockB sum = MAX_SAFE_INTEGER + 1
    // In float64, (MAX_SAFE_INTEGER + 1) + 1 === MAX_SAFE_INTEGER + 1 (both round to 9007199254740992)!
    const clockA = { a: Number.MAX_SAFE_INTEGER, b: 1, d: 1 };
    const clockB = { a: Number.MAX_SAFE_INTEGER, c: 1 };
    expect(breakVectorTie({ clock: clockA, nodeId: 'a' }, { clock: clockB, nodeId: 'z' })).toBe(1);
    expect(breakVectorTie({ clock: clockB, nodeId: 'z' }, { clock: clockA, nodeId: 'a' })).toBe(-1);
  });

  test('[P2-10, P2-11, P2-12, P3-2 & P3-6(3)] coordinator safe JSON/SQL routing, ClusterService lifecycle, getService error cleanup, and tightened schemas', async () => {
    const db = new Database(':memory:');
    try {
      let now = 1_765_000_000_000;
      const coord = new ClusterCoordinator(db, () => now);

      // Insert 220 stale rows with load_score = 0 and corrupt capabilities_json on one
      const staleTs = now - 300_000;
      const insert = db.query(
        'INSERT INTO mod_cluster_nodes (id, label, endpoint, capabilities_json, load_score, draining, last_heartbeat_at, created_at) VALUES (?, ?, ?, ?, 0, 0, ?, ?)',
      );
      for (let i = 0; i < 220; i += 1) {
        insert.run(
          `stale-${String(i).padStart(3, '0')}`,
          `Stale ${i}`,
          `https://stale-${i}.example.test`,
          i === 0 ? '{corrupt-json' : '["gpu"]',
          staleTs,
          staleTs,
        );
      }
      // Register 1 healthy online worker with higher loadScore = 50
      const online = coord.registerNode({
        id: 'online-worker',
        label: 'Online Worker',
        endpoint: 'https://online.example.test',
        capabilities: ['gpu'],
        loadScore: 50,
      });

      // listNodes survives corrupt capabilities_json cleanly
      const listed = coord.listNodes(60_000, 10);
      expect(listed[0]?.capabilities).toEqual([]);

      // routeJob queries WHERE draining = 0 AND last_heartbeat_at >= ? in SQL so >200 stale rows cannot hide online worker!
      const routed = coord.routeJob({ requiredCapabilities: ['gpu'], staleAfterMs: 60_000 });
      expect(routed?.id).toBe(online.id);
    } finally {
      db.close();
    }

    // createClusterModule.getService(): throwing onServiceReady nulls service + disposes created instance cleanly
    const modDb1 = new Database(':memory:');
    try {
      let readyCount = 0;
      const { mod, rpcs } = buildModuleRpcs(modDb1, {
        onServiceReady: () => {
          readyCount += 1;
        },
      });
      expect(readyCount).toBe(1);
      await mod.dispose?.();
      await expect(rpcs.get('cluster.status')!.handler({})).rejects.toThrow(/disposed/);
    } finally {
      modDb1.close();
    }

    const modDb2 = new Database(':memory:');
    try {
      let failOnce = true;
      const seenServices: Array<ClusterService | null> = [];
      const mod = createClusterModule(modDb2, {
        onServiceReady: (svc) => {
          seenServices.push(svc);
          if (failOnce && svc !== null) {
            failOnce = false;
            throw new Error('ready-hook-boom');
          }
        },
      });
      const rpcs = new Map<string, RpcMethodRegistration>();
      const ctx: ModuleContext = {
        registerRpc: (reg) => rpcs.set(reg.method, reg as RpcMethodRegistration),
        publishEvent: () => ({ seq: 1, ts: 1, event: { type: 'settings.updated' } }) as unknown as EventEnvelope,
      };
      expect(() => mod.setup(ctx)).toThrow('ready-hook-boom');
      // After throwing, service was nulled so a subsequent setup/call can cleanly re-initialize
      expect(seenServices.length).toBe(1);
      // Calling dispose after failed setup does not crash
      await mod.dispose?.();
    } finally {
      modDb2.close();
    }

    // onServiceReady calling mod.dispose() synchronously causes getService() to throw disposed
    const modDb3 = new Database(':memory:');
    try {
      let modRef: ReturnType<typeof createClusterModule> | null = null;
      modRef = createClusterModule(modDb3, {
        onServiceReady: (svc) => {
          if (svc) void modRef?.dispose?.();
        },
      });
      const ctx: ModuleContext = {
        registerRpc: () => {},
        publishEvent: () => ({ seq: 1, ts: 1, event: { type: 'settings.updated' } }) as unknown as EventEnvelope,
      };
      expect(() => modRef!.setup(ctx)).toThrow(/disposed/);
      await modRef.dispose?.();
    } finally {
      modDb3.close();
    }

    // ClusterService stopMesh() always disposes mesh even if detachTransport throws, and connectMeshPeer checks wsMesh !== mesh
    const svcDb = new Database(':memory:');
    const svc = new ClusterService(svcDb);
    try {
      svc.listenMesh({ host: '127.0.0.1', port: 0 });
      expect(svc.getMeshStatus().listening).not.toBeNull();
      const origDetach = svc.group.detachTransport.bind(svc.group);
      (svc.group as unknown as { detachTransport: () => void }).detachTransport = () => {
        origDetach();
        throw new Error('detach-boom');
      };
      expect(() => svc.stopMesh()).toThrow('detach-boom');
      // Mesh was still cleared & disposed in finally!
      expect(svc.getMeshStatus().listening).toBeNull();
      (svc.group as unknown as { detachTransport: () => void }).detachTransport = origDetach;
    } finally {
      await svc.dispose();
      svcDb.close();
    }

    // Tightened schemas: AuthorityEntrySchema, SignedAuthorityDeltaSchema, ConfigReplicaEntrySchema, RPC inputSchemas
    expect(
      AuthorityEntrySchema.safeParse({
        kind: 'device-token',
        id: ' untrimmed ',
        revision: 1,
        origin: 'node-a',
        state: {},
      }).success,
    ).toBe(false);
    expect(
      AuthorityEntrySchema.safeParse({
        kind: 'device-token',
        id: 'tok-1',
        revision: 1,
        origin: '*@bad',
        state: {},
      }).success,
    ).toBe(false);
    expect(
      SignedAuthorityDeltaSchema.safeParse({
        groupId: generateGroupId(),
        senderNodeId: '__proto__',
        entries: [],
        signature: 'sig',
      }).success,
    ).toBe(false);
    expect(
      ConfigReplicaEntrySchema.safeParse({
        path: 'surfaces.__proto__.polluted',
        revision: 1,
        origin: 'node-a',
        deleted: false,
        value: 'x',
        updatedAt: 100,
      }).success,
    ).toBe(false);
    expect(
      ConfigReplicaEntrySchema.safeParse({
        path: 'surfaces.slack.mode',
        revision: 1,
        origin: '*',
        deleted: false,
        value: 'x',
        updatedAt: 100,
      }).success,
    ).toBe(false);

    const rpcDb = new Database(':memory:');
    const { mod, rpcs } = buildModuleRpcs(rpcDb);
    try {
      // cluster.group.forget rejects prototype prefix before '@'
      const forgetSchema = rpcs.get('cluster.group.forget')!.inputSchema!;
      expect(forgetSchema.safeParse({ targetNodeId: '__proto__@fp1' }).success).toBe(false);
      expect(forgetSchema.safeParse({ targetNodeId: 'Constructor@fp1' }).success).toBe(false);
      expect(forgetSchema.safeParse({ targetNodeId: 'node-b@' }).success).toBe(false);
      expect(forgetSchema.safeParse({ targetNodeId: 'node-b@fp1' }).success).toBe(true);

      // cluster.config.snapshot validates targetPeer and epoch <= MAX_SAFE_INTEGER
      const snapSchema = rpcs.get('cluster.config.snapshot')!.inputSchema!;
      expect(snapSchema.safeParse({ targetPeer: '*', epoch: 1 }).success).toBe(true);
      expect(snapSchema.safeParse({ targetPeer: 'node-b', epoch: Number.MAX_SAFE_INTEGER }).success).toBe(true);
      expect(snapSchema.safeParse({ targetPeer: '__proto__' }).success).toBe(false);
      expect(snapSchema.safeParse({ targetPeer: '   ' }).success).toBe(false);
      expect(snapSchema.safeParse({ epoch: Number.MAX_SAFE_INTEGER + 10 }).success).toBe(false);

      // Whitespace-only IDs rejected on heartbeat, setDraining, removeNode, dispatch
      expect(rpcs.get('cluster.heartbeat')!.inputSchema!.safeParse({ id: '   ' }).success).toBe(false);
      expect(rpcs.get('cluster.setDraining')!.inputSchema!.safeParse({ id: '   ', draining: true }).success).toBe(false);
      expect(rpcs.get('cluster.removeNode')!.inputSchema!.safeParse({ id: '   ' }).success).toBe(false);
      expect(
        rpcs.get('cluster.dispatch')!.inputSchema!.safeParse({ method: '   ', bearerToken: 'tok' }).success,
      ).toBe(false);
      expect(
        rpcs.get('cluster.dispatch')!.inputSchema!.safeParse({ method: 'job.run', bearerToken: '   ' }).success,
      ).toBe(false);
    } finally {
      await mod.dispose?.();
      rpcDb.close();
    }
  });
});
