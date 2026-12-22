import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { EventEnvelope, ModuleContext, RpcMethodRegistration } from '@goodvibes/contracts';
import {
  authorityDigest,
  authorityEntryKey,
  buildSignedAuthorityDelta,
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  ClusterGroupRuntime,
  createClusterModule,
  createEphemeralClusterSecretStore,
  FakeClusterClock,
  generateNodeKeyBundle,
  generateSymmetricGroupKey,
  isEffectivelyRevoked,
  isLogicalMemberActive,
  isLogicalMemberRevoked,
  isValidAuthorityEntry,
  issueAuthorityEntry,
  keyCommitment,
  MAX_KEY_EPOCH_JUMP,
  MemoryClusterMesh,
  type AuthorityDocument,
  type AuthorityEntry,
  type ClusterSecretStore,
} from './index.ts';

function openMemDb(): Database {
  return new Database(':memory:');
}

function digestAgreementPem(pem: string): string {
  return createHash('sha256').update(pem, 'utf8').digest('base64url');
}

interface PersistedMaterialShape {
  groupId: string;
  groupName: string;
  joinKeyFingerprint: string;
  joinVerifier: string;
  nodeKeys: {
    identityPublicPem: string;
    identityPrivatePem: string;
    agreementPublicPem: string;
    agreementPrivatePem: string;
  };
  keyEpochs: Array<{
    gen: number;
    keyBase64Url: string;
    createdAt: number;
    rotatedOutAt?: number | undefined;
    revoked?: boolean | undefined;
  }>;
}

function readPersistedMaterial(store: ClusterSecretStore): PersistedMaterialShape {
  const raw = store.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY);
  if (!raw) throw new Error('Missing persisted group material');
  return JSON.parse(raw) as PersistedMaterialShape;
}

function readAuthorityRows(db: Database): Array<{ readonly entry_key: string; readonly entry_json: string }> {
  return db
    .query<{ entry_key: string; entry_json: string }, []>(
      'SELECT entry_key, entry_json FROM mod_cluster_authority ORDER BY entry_key ASC',
    )
    .all();
}

describe('authority member smuggling defense', () => {
  describe('Un-evictable backdoor member smuggling (*@suffix, leading @, untrimmed whitespace, prototype/non-string state.nodeId)', () => {
    test('isValidAuthorityEntry rejects smuggled active & revoked member entries while preserving literal @ and rejoined slots', () => {
      const keys = generateNodeKeyBundle();
      const baseKeys = {
        identityPublicPem: keys.identityPublicPem,
        agreementPublicPem: keys.agreementPublicPem,
      };
      const revokedMeta = { revokedBy: 'node-host', reason: 'test', at: 1_700_000_000_000 };

      const badCases: Array<{
        readonly name: string;
        readonly id: string;
        readonly state: Record<string, unknown>;
      }> = [
        { name: 'id "*@ghost" without state.nodeId', id: '*@ghost', state: { ...baseKeys } },
        { name: 'id "*@ghost" with matching state.nodeId', id: '*@ghost', state: { nodeId: '*@ghost', ...baseKeys } },
        { name: 'id "*@" empty suffix', id: '*@', state: { ...baseKeys } },
        { name: 'id " alice " padded', id: ' alice ', state: { nodeId: 'alice', ...baseKeys } },
        { name: 'id "alice " trailing space', id: 'alice ', state: { ...baseKeys } },
        { name: 'id " alice" leading space', id: ' alice', state: { ...baseKeys } },
        { name: 'id "\\talice\\n" control whitespace', id: '\talice\n', state: { ...baseKeys } },
        { name: 'id " * " padded wildcard', id: ' * ', state: { ...baseKeys } },
        { name: 'id "@leading" leading @', id: '@leading', state: { ...baseKeys } },
        { name: 'id "@" lone @', id: '@', state: { ...baseKeys } },
        { name: 'id "alice @fp1" untrimmed prefix before @', id: 'alice @fp1', state: { ...baseKeys } },
        { name: 'id "* @fp1" wildcard prefix with space before @', id: '* @fp1', state: { ...baseKeys } },
        { name: 'id "__proto__@fp1" prototype logical prefix', id: '__proto__@fp1', state: { ...baseKeys } },
        { name: 'id "constructor@fp1" prototype logical prefix', id: 'constructor@fp1', state: { ...baseKeys } },
        { name: 'id "prototype@fp1" prototype logical prefix', id: 'prototype@fp1', state: { ...baseKeys } },
        { name: 'state.nodeId "*@ghost"', id: 'alice', state: { nodeId: '*@ghost', ...baseKeys } },
        { name: 'state.nodeId " alice "', id: 'alice', state: { nodeId: ' alice ', ...baseKeys } },
        { name: 'state.nodeId "@leading"', id: 'alice', state: { nodeId: '@leading', ...baseKeys } },
        { name: 'state.nodeId "*"', id: 'alice', state: { nodeId: '*', ...baseKeys } },
        { name: 'state.nodeId empty string', id: 'alice', state: { nodeId: '', ...baseKeys } },
        { name: 'state.nodeId "__proto__"', id: 'alice', state: { nodeId: '__proto__', ...baseKeys } },
        { name: 'state.nodeId "constructor"', id: 'alice', state: { nodeId: 'constructor', ...baseKeys } },
        { name: 'state.nodeId "prototype"', id: 'alice', state: { nodeId: 'prototype', ...baseKeys } },
        { name: 'state.nodeId non-string number', id: 'alice', state: { nodeId: 123, ...baseKeys } },
        { name: 'state.nodeId null', id: 'alice', state: { nodeId: null, ...baseKeys } },
        { name: 'literal @ in state.nodeId alice@laptop', id: 'alice@laptop', state: { nodeId: 'alice@laptop', ...baseKeys } },
        { name: 'multiple @ in id and state.nodeId alice@a@b', id: 'alice@a@b', state: { nodeId: 'alice@a@b', ...baseKeys } },
        { name: 'trailing @ in id and state.nodeId alice@', id: 'alice@', state: { nodeId: 'alice@', ...baseKeys } },
        { name: 'rejoined slot with mismatched state.nodeId', id: 'alice@fp1', state: { nodeId: 'bob', ...baseKeys } },
      ];

      for (const tc of badCases) {
        // Active variant
        expect(
          isValidAuthorityEntry({
            kind: 'member',
            id: tc.id,
            revision: 1,
            origin: 'node-host',
            state: tc.state,
          }),
          `expected active member rejection for: ${tc.name}`,
        ).toBe(false);

        // Revoked variant
        expect(
          isValidAuthorityEntry({
            kind: 'member',
            id: tc.id,
            revision: 1,
            origin: 'node-host',
            state: tc.state,
            revoked: revokedMeta,
          }),
          `expected revoked member rejection for: ${tc.name}`,
        ).toBe(false);
      }

      // Valid entries MUST remain accepted (active and revoked):
      const validCases: Array<{
        readonly name: string;
        readonly id: string;
        readonly state: Record<string, unknown>;
      }> = [
        { name: 'plain logical member alice', id: 'alice', state: { nodeId: 'alice', ...baseKeys } },
        { name: 'rejoined slot alice@fp1', id: 'alice@fp1', state: { nodeId: 'alice', ...baseKeys } },
        { name: 'slot with asterisk suffix a@*', id: 'a@*', state: { ...baseKeys } },
      ];
      for (const tc of validCases) {
        expect(
          isValidAuthorityEntry({
            kind: 'member',
            id: tc.id,
            revision: 1,
            origin: 'node-host',
            state: tc.state,
          }),
          `expected active member acceptance for: ${tc.name}`,
        ).toBe(true);
        expect(
          isValidAuthorityEntry({
            kind: 'member',
            id: tc.id,
            revision: 2,
            origin: 'node-host',
            state: tc.state,
            revoked: revokedMeta,
          }),
          `expected revoked member acceptance for: ${tc.name}`,
        ).toBe(true);
      }
    });

    test('applySignedAuthorityDelta rejects smuggled backdoor member deltas while every accepted member format is evictable by forgetMember', async () => {
      const clock = new FakeClusterClock(1_774_000_000_000);
      const dbHost = openMemDb();
      const dbMal = openMemDb();
      const storeHost = createEphemeralClusterSecretStore();
      const storeMal = createEphemeralClusterSecretStore();

      const host = new ClusterGroupRuntime({ db: dbHost, nodeId: 'host', clock, secretStore: storeHost });
      const mal = new ClusterGroupRuntime({ db: dbMal, nodeId: 'mal', clock, secretStore: storeMal });

      try {
        const created = await host.createGroup({ name: 'member-smuggle-guard' });
        const keysMal = generateNodeKeyBundle();
        const admitMal = await host.admitMember({
          candidateNodeId: 'mal',
          candidateLabel: 'Mal',
          candidateVersion: '4.2.6',
          candidatePublicKeys: {
            identityPublicPem: keysMal.identityPublicPem,
            agreementPublicPem: keysMal.agreementPublicPem,
          },
          joinKey: created.joinKey,
        });
        expect(admitMal.ok).toBe(true);
        if (!admitMal.ok) throw new Error(admitMal.reason);
        expect(mal.joinFromAdmissionBundle({ nodeKeys: keysMal, bundle: admitMal.bundle }).ok).toBe(true);

        const ghostKeys = generateNodeKeyBundle();
        const ghostPub = {
          identityPublicPem: ghostKeys.identityPublicPem,
          agreementPublicPem: ghostKeys.agreementPublicPem,
        };

        const smuggledEntries: AuthorityEntry[] = [
          { kind: 'member', id: '*@ghost', revision: 1, origin: 'mal', state: { nodeId: '*@ghost', ...ghostPub } },
          {
            kind: 'member',
            id: '*@ghost',
            revision: 1,
            origin: 'mal',
            state: {},
            revoked: { revokedBy: 'mal', reason: 'tombstone', at: clock.now() },
          },
          { kind: 'member', id: ' alice ', revision: 1, origin: 'mal', state: { nodeId: 'alice', ...ghostPub } },
          {
            kind: 'member',
            id: ' alice ',
            revision: 1,
            origin: 'mal',
            state: {},
            revoked: { revokedBy: 'mal', reason: 'tombstone', at: clock.now() },
          },
          { kind: 'member', id: 'ghost-a', revision: 1, origin: 'mal', state: { nodeId: '*@ghost', ...ghostPub } },
          { kind: 'member', id: 'ghost-b', revision: 1, origin: 'mal', state: { nodeId: ' alice ', ...ghostPub } },
          { kind: 'member', id: '@leading', revision: 1, origin: 'mal', state: { ...ghostPub } },
          {
            kind: 'member',
            id: '@leading',
            revision: 1,
            origin: 'mal',
            state: {},
            revoked: { revokedBy: 'mal', reason: 'tombstone', at: clock.now() },
          },
        ];

        const digestBefore = authorityDigest(host.getAuthorityDocument()!);
        const rowsBefore = readAuthorityRows(dbHost);

        for (const badEntry of smuggledEntries) {
          const delta = buildSignedAuthorityDelta({
            groupId: created.groupId,
            senderNodeId: 'mal',
            senderIdentityPrivatePem: keysMal.identityPrivatePem,
            entries: [badEntry],
          });
          const res = host.applySignedAuthorityDelta(delta);
          expect(res.ok, `expected rejection for smuggled entry id="${badEntry.id}"`).toBe(false);
          expect(res.reason).toMatch(/Malformed entry/i);
        }
        expect(authorityDigest(host.getAuthorityDocument()!)).toBe(digestBefore);
        expect(readAuthorityRows(dbHost)).toEqual(rowsBefore);

        // Symmetry check: forgetMember and cluster.group.forget reject "@leading"
        expect(host.forgetMember('@leading').ok).toBe(false);
        expect(host.forgetMember('@leading').reason).toBe('Invalid targetNodeId');

        const rpcDb = openMemDb();
        const rpcs = new Map<string, RpcMethodRegistration>();
        const mod = createClusterModule(rpcDb, {
          nodeId: 'rpc-check',
          clock,
          secretStore: createEphemeralClusterSecretStore(),
        });
        const ctx: ModuleContext = {
          registerTool: () => undefined,
          registerRpc: (reg) => {
            rpcs.set(reg.method, reg as RpcMethodRegistration);
          },
          publishEvent: () => ({ seq: 1, ts: clock.now(), event: { type: 'settings.updated' } }) as unknown as EventEnvelope,
        };
        await mod.setup(ctx);
        const forgetRpc = rpcs.get('cluster.group.forget')!;
        expect(forgetRpc.inputSchema.safeParse({ targetNodeId: '@leading' }).success).toBe(false);
        expect(forgetRpc.inputSchema.safeParse({ targetNodeId: 'alice@laptop' }).success).toBe(true);
        await mod.dispose?.();
        rpcDb.close();

        // Symmetry proof: valid member formats (alice@laptop, alice@fp1, a@*, alice2@fp1 with state.nodeId: bob)
        // accepted via signed delta MUST ALL be cleanly evictable by forgetMember()!
        const acceptedTargets: Array<{
          readonly entry: AuthorityEntry;
          readonly evictTarget: string;
        }> = [
          {
            entry: {
              kind: 'member',
              id: 'alice@fp1',
              revision: 1,
              origin: 'mal',
              state: { nodeId: 'alice', ...ghostPub },
            },
            evictTarget: 'alice',
          },
          {
            entry: {
              kind: 'member',
              id: 'a@*',
              revision: 1,
              origin: 'mal',
              state: { ...ghostPub },
            },
            evictTarget: 'a',
          },
          {
            entry: {
              kind: 'member',
              id: 'carol@fp1',
              revision: 1,
              origin: 'mal',
              state: { nodeId: 'carol', ...ghostPub },
            },
            evictTarget: 'carol',
          },
        ];

        for (const item of acceptedTargets) {
          const validDelta = buildSignedAuthorityDelta({
            groupId: created.groupId,
            senderNodeId: 'mal',
            senderIdentityPrivatePem: keysMal.identityPrivatePem,
            entries: [item.entry],
          });
          const applied = host.applySignedAuthorityDelta(validDelta);
          expect(applied.ok, `expected valid member entry "${item.entry.id}" to apply`).toBe(true);
          expect(isLogicalMemberActive(host.getAuthorityDocument()!, item.evictTarget)).toBe(true);

          const evicted = host.forgetMember(item.evictTarget, 'symmetry-eviction');
          expect(evicted.ok, `expected forgetMember("${item.evictTarget}") to succeed`).toBe(true);
          expect(isLogicalMemberRevoked(host.getAuthorityDocument()!, item.evictTarget)).toBe(true);
          expect(isEffectivelyRevoked(host.getAuthorityDocument()!, 'member', item.entry.id)).toBe(true);
        }
      } finally {
        await host.dispose();
        await mal.dispose();
        dbHost.close();
        dbMal.close();
      }
    });
  });

  describe('Wire-injected key-epoch jump / MAX_SAFE_INTEGER / unsealed future epoch DoS protection', () => {
    test('applySignedAuthorityDelta rejects unsealed key-epoch:MAX_SAFE_INTEGER (active & revoked) and unsealed future key-epoch:5 without mutating authority, leaving forgetMember & rotateKeys healthy', async () => {
      const clock = new FakeClusterClock(1_774_100_000_000);
      const dbHost = openMemDb();
      const dbMal = openMemDb();
      const storeHost = createEphemeralClusterSecretStore();
      const storeMal = createEphemeralClusterSecretStore();

      const host = new ClusterGroupRuntime({ db: dbHost, nodeId: 'host', clock, secretStore: storeHost });
      const mal = new ClusterGroupRuntime({ db: dbMal, nodeId: 'mal', clock, secretStore: storeMal });

      try {
        const created = await host.createGroup({ name: 'epoch-dos-guard' });
        const keysMal = generateNodeKeyBundle();
        const admitMal = await host.admitMember({
          candidateNodeId: 'mal',
          candidateLabel: 'Mal',
          candidateVersion: '4.2.6',
          candidatePublicKeys: {
            identityPublicPem: keysMal.identityPublicPem,
            agreementPublicPem: keysMal.agreementPublicPem,
          },
          joinKey: created.joinKey,
        });
        expect(admitMal.ok).toBe(true);
        if (!admitMal.ok) throw new Error(admitMal.reason);
        expect(mal.joinFromAdmissionBundle({ nodeKeys: keysMal, bundle: admitMal.bundle }).ok).toBe(true);

        const matHost = readPersistedMaterial(storeHost);
        const gen1Epoch = matHost.keyEpochs.find((e) => e.gen === 1)!;
        const maxId = String(Number.MAX_SAFE_INTEGER);
        const digestBefore = authorityDigest(host.getAuthorityDocument()!);
        const rowsBefore = readAuthorityRows(dbHost);

        // 1. Unsealed active key-epoch:MAX_SAFE_INTEGER
        const activeMaxDelta = buildSignedAuthorityDelta({
          groupId: created.groupId,
          senderNodeId: 'mal',
          senderIdentityPrivatePem: keysMal.identityPrivatePem,
          entries: [
            {
              kind: 'key-epoch',
              id: maxId,
              revision: 1,
              origin: 'mal',
              state: {
                gen: Number.MAX_SAFE_INTEGER,
                createdAt: clock.now(),
                keyCommitment: keyCommitment(created.groupId, Number.MAX_SAFE_INTEGER, generateSymmetricGroupKey()),
                recipientNodeIds: ['host', 'mal'],
                recipientAgreementKeyDigests: {
                  host: digestAgreementPem(matHost.nodeKeys.agreementPublicPem),
                  mal: digestAgreementPem(keysMal.agreementPublicPem),
                },
                knownRevokedMemberIds: [],
              },
            },
          ],
        });
        const resActiveMax = host.applySignedAuthorityDelta(activeMaxDelta);
        expect(resActiveMax.ok).toBe(false);
        expect(resActiveMax.reason).toMatch(/unsealed future key-epoch|safe bound/i);

        // 2. Unsealed revoked key-epoch:MAX_SAFE_INTEGER
        const revokedMaxDelta = buildSignedAuthorityDelta({
          groupId: created.groupId,
          senderNodeId: 'mal',
          senderIdentityPrivatePem: keysMal.identityPrivatePem,
          entries: [
            {
              kind: 'key-epoch',
              id: maxId,
              revision: 1,
              origin: 'mal',
              state: {},
              revoked: { revokedBy: 'mal', reason: 'brick-attempt', at: clock.now() },
            },
          ],
        });
        const resRevokedMax = host.applySignedAuthorityDelta(revokedMaxDelta);
        expect(resRevokedMax.ok).toBe(false);
        expect(resRevokedMax.reason).toMatch(/unsealed future key-epoch|safe bound/i);

        // 3. Unsealed future key-epoch:5 (without sealedKeyEpochs for gen 5)
        const unsealedFuture5Delta = buildSignedAuthorityDelta({
          groupId: created.groupId,
          senderNodeId: 'mal',
          senderIdentityPrivatePem: keysMal.identityPrivatePem,
          entries: [
            {
              kind: 'key-epoch',
              id: '5',
              revision: 1,
              origin: 'mal',
              state: {
                gen: 5,
                createdAt: clock.now(),
                keyCommitment: keyCommitment(created.groupId, 5, generateSymmetricGroupKey()),
                recipientNodeIds: ['host', 'mal'],
                recipientAgreementKeyDigests: {
                  host: digestAgreementPem(matHost.nodeKeys.agreementPublicPem),
                  mal: digestAgreementPem(keysMal.agreementPublicPem),
                },
                knownRevokedMemberIds: [],
              },
            },
          ],
        });
        const resFuture5 = host.applySignedAuthorityDelta(unsealedFuture5Delta);
        expect(resFuture5.ok).toBe(false);
        expect(resFuture5.reason).toMatch(/unsealed future key-epoch/i);

        // 4. Unsealed future key-epoch:5 while sealedKeyEpochs only seals gen 1 (mismatched gen!)
        const mismatchedSealedFuture5 = buildSignedAuthorityDelta({
          groupId: created.groupId,
          senderNodeId: 'mal',
          senderIdentityPrivatePem: keysMal.identityPrivatePem,
          entries: [
            {
              kind: 'key-epoch',
              id: '5',
              revision: 1,
              origin: 'mal',
              state: {},
              revoked: { revokedBy: 'mal', reason: 'phantom-future', at: clock.now() },
            },
          ],
          currentKeyEpoch: { gen: 1, keyBase64Url: gen1Epoch.keyBase64Url },
          activeMembers: [{ nodeId: 'host', agreementPublicPem: matHost.nodeKeys.agreementPublicPem }],
        });
        const resMismatched5 = host.applySignedAuthorityDelta(mismatchedSealedFuture5);
        expect(resMismatched5.ok).toBe(false);
        expect(resMismatched5.reason).toMatch(/unsealed future key-epoch/i);

        // Host authority & SQLite MUST be 100% untouched after all 4 injection attempts!
        expect(authorityDigest(host.getAuthorityDocument()!)).toBe(digestBefore);
        expect(readAuthorityRows(dbHost)).toEqual(rowsBefore);
        expect(host.getAuthorityDocument()!.entries[authorityEntryKey('key-epoch', maxId)]).toBeUndefined();
        expect(host.getAuthorityDocument()!.entries[authorityEntryKey('key-epoch', '5')]).toBeUndefined();

        // forgetMember('mal') and rotateKeys() MUST still work cleanly!
        const evicted = host.forgetMember('mal', 'attempted-epoch-dos');
        expect(evicted.ok).toBe(true);
        expect(evicted.keyGeneration).toBe(2);
        expect(host.isMemberRevoked('mal')).toBe(true);

        const rotated = await host.rotateKeys({ revokePrevious: true });
        expect(rotated.keyGeneration).toBe(3);
      } finally {
        await host.dispose();
        await mal.dispose();
        dbHost.close();
        dbMal.close();
      }
    });

    test('applySignedAuthorityDelta rejects sealed jumps > MAX_KEY_EPOCH_JUMP or to MAX_SAFE_INTEGER, accepts valid <= MAX_KEY_EPOCH_JUMP, and still honors selfRevoked', async () => {
      const clock = new FakeClusterClock(1_774_200_000_000);
      const mesh = new MemoryClusterMesh();
      const dbHost = openMemDb();
      const dbMal = openMemDb();
      const storeHost = createEphemeralClusterSecretStore();
      const storeMal = createEphemeralClusterSecretStore();

      const host = new ClusterGroupRuntime({
        db: dbHost,
        nodeId: 'host',
        clock,
        secretStore: storeHost,
        transport: mesh.attach('host'),
      });
      const mal = new ClusterGroupRuntime({
        db: dbMal,
        nodeId: 'mal',
        clock,
        secretStore: storeMal,
        transport: mesh.attach('mal'),
      });

      try {
        const created = await host.createGroup({ name: 'sealed-jump-guard' });
        const keysMal = generateNodeKeyBundle();
        const admitMal = await host.admitMember({
          candidateNodeId: 'mal',
          candidateLabel: 'Mal',
          candidateVersion: '4.2.6',
          candidatePublicKeys: {
            identityPublicPem: keysMal.identityPublicPem,
            agreementPublicPem: keysMal.agreementPublicPem,
          },
          joinKey: created.joinKey,
        });
        expect(admitMal.ok).toBe(true);
        if (!admitMal.ok) throw new Error(admitMal.reason);
        expect(mal.joinFromAdmissionBundle({ nodeKeys: keysMal, bundle: admitMal.bundle }).ok).toBe(true);

        const matHost = readPersistedMaterial(storeHost);
        const buildSealedJumpDelta = (targetGen: number, extraEntries: AuthorityEntry[] = []) => {
          const nextKey = generateSymmetricGroupKey();
          const epochEntry: AuthorityEntry = {
            kind: 'key-epoch',
            id: String(targetGen),
            revision: 1,
            origin: 'mal',
            state: {
              gen: targetGen,
              createdAt: clock.now(),
              keyCommitment: keyCommitment(created.groupId, targetGen, nextKey),
              recipientNodeIds: ['host', 'mal'],
              recipientAgreementKeyDigests: {
                host: digestAgreementPem(matHost.nodeKeys.agreementPublicPem),
                mal: digestAgreementPem(keysMal.agreementPublicPem),
              },
              knownRevokedMemberIds: [],
            },
          };
          return buildSignedAuthorityDelta({
            groupId: created.groupId,
            senderNodeId: 'mal',
            senderIdentityPrivatePem: keysMal.identityPrivatePem,
            entries: [epochEntry, ...extraEntries],
            currentKeyEpoch: { gen: targetGen, keyBase64Url: nextKey },
            activeMembers: [
              { nodeId: 'host', agreementPublicPem: matHost.nodeKeys.agreementPublicPem },
              { nodeId: 'mal', agreementPublicPem: keysMal.agreementPublicPem },
            ],
          });
        };

        const digestBefore = authorityDigest(host.getAuthorityDocument()!);

        // 1. Sealed jump by MAX_KEY_EPOCH_JUMP + 1 (1 -> 1026) and 1 -> 2000 MUST be rejected!
        const overBoundRes1 = host.applySignedAuthorityDelta(buildSealedJumpDelta(1 + MAX_KEY_EPOCH_JUMP + 1));
        expect(overBoundRes1.ok).toBe(false);
        expect(overBoundRes1.reason).toBe('Authority delta key-epoch jump exceeds safe bound');

        const overBoundRes2 = host.applySignedAuthorityDelta(buildSealedJumpDelta(2000));
        expect(overBoundRes2.ok).toBe(false);
        expect(overBoundRes2.reason).toBe('Authority delta key-epoch jump exceeds safe bound');

        // 2. Sealed jump to Number.MAX_SAFE_INTEGER MUST be rejected!
        const maxSafeRes = host.applySignedAuthorityDelta(buildSealedJumpDelta(Number.MAX_SAFE_INTEGER));
        expect(maxSafeRes.ok).toBe(false);
        expect(maxSafeRes.reason).toBe('Authority delta key-epoch jump exceeds safe bound');

        expect(authorityDigest(host.getAuthorityDocument()!)).toBe(digestBefore);
        expect(host.getStatus().keyGeneration).toBe(1);

        // 3. Positive control: valid sealed jump at exact boundary (1 -> 1 + MAX_KEY_EPOCH_JUMP = 1025)
        //    which ALSO revokes alreadyKnown key-epoch:1 succeeds cleanly!
        const existingEpoch1 = host.getAuthorityDocument()!.entries[authorityEntryKey('key-epoch', '1')]!;
        const revokedEpoch1: AuthorityEntry = {
          ...existingEpoch1,
          revision: existingEpoch1.revision + 1,
          origin: 'mal',
          revoked: { revokedBy: 'mal', reason: 'rotated', at: clock.now() },
        };
        const boundaryRes = host.applySignedAuthorityDelta(
          buildSealedJumpDelta(1 + MAX_KEY_EPOCH_JUMP, [revokedEpoch1]),
        );
        expect(boundaryRes.ok).toBe(true);
        expect(host.getStatus().keyGeneration).toBe(1 + MAX_KEY_EPOCH_JUMP);
        expect(host.isAuthorityRevoked('key-epoch', '1')).toBe(true);

        // 4. Self-revocation MUST STILL SUCCEED even when the evicting delta carries a huge epoch jump (> MAX_KEY_EPOCH_JUMP)!
        const hostMemberEntry = host.getAuthorityDocument()!.entries[authorityEntryKey('member', 'host')]!;
        const selfEvictDelta = buildSignedAuthorityDelta({
          groupId: created.groupId,
          senderNodeId: 'mal',
          senderIdentityPrivatePem: keysMal.identityPrivatePem,
          entries: [
            {
              ...hostMemberEntry,
              revision: hostMemberEntry.revision + 1,
              origin: 'mal',
              revoked: { revokedBy: 'mal', reason: 'evict-host', at: clock.now() },
            },
            {
              kind: 'key-epoch',
              id: String(Number.MAX_SAFE_INTEGER),
              revision: 1,
              origin: 'mal',
              state: {},
              revoked: { revokedBy: 'mal', reason: 'huge-jump', at: clock.now() },
            },
          ],
        });
        const selfEvictRes = host.applySignedAuthorityDelta(selfEvictDelta);
        expect(selfEvictRes.ok).toBe(true);
        expect(host.isMemberRevoked('host')).toBe(true);
        expect(readPersistedMaterial(storeHost).keyEpochs.every((e) => e.revoked === true)).toBe(true);
        expect(() => host.sendEnvelope('ping', { shouldFail: true })).toThrow(/no active symmetric group key/i);
      } finally {
        await host.dispose();
        await mal.dispose();
        dbHost.close();
        dbMal.close();
      }

      // 5. Even a +1 sealed jump from MAX_SAFE_INTEGER - 1 to MAX_SAFE_INTEGER MUST be rejected!
      const dbNearMax = openMemDb();
      const storeNearMax = createEphemeralClusterSecretStore();
      const nearMaxInit = new ClusterGroupRuntime({
        db: dbNearMax,
        nodeId: 'host',
        clock,
        secretStore: storeNearMax,
      });
      let nearMaxHost: ClusterGroupRuntime | null = null;
      try {
        const created = await nearMaxInit.createGroup({ name: 'near-max-guard' });
        const keysMal = generateNodeKeyBundle();
        const admitMal = await nearMaxInit.admitMember({
          candidateNodeId: 'mal',
          candidateLabel: 'Mal',
          candidateVersion: '4.2.6',
          candidatePublicKeys: {
            identityPublicPem: keysMal.identityPublicPem,
            agreementPublicPem: keysMal.agreementPublicPem,
          },
          joinKey: created.joinKey,
        });
        expect(admitMal.ok).toBe(true);
        const nearMaxGen = Number.MAX_SAFE_INTEGER - 1;
        const nearMaxKey = generateSymmetricGroupKey();
        const mat = readPersistedMaterial(storeNearMax);
        const baseDoc = nearMaxInit.getAuthorityDocument()!;
        const docAtNearMax = issueAuthorityEntry(
          {
            groupId: baseDoc.groupId,
            entries: Object.fromEntries(
              Object.entries(baseDoc.entries).filter(([k]) => !k.startsWith('key-epoch:')),
            ),
          },
          {
            kind: 'key-epoch',
            id: String(nearMaxGen),
            origin: 'host',
            state: {
              gen: nearMaxGen,
              createdAt: clock.now(),
              keyCommitment: keyCommitment(created.groupId, nearMaxGen, nearMaxKey),
              recipientNodeIds: ['host', 'mal'],
              recipientAgreementKeyDigests: {
                host: digestAgreementPem(mat.nodeKeys.agreementPublicPem),
                mal: digestAgreementPem(keysMal.agreementPublicPem),
              },
              knownRevokedMemberIds: [],
            },
          },
        );
        await nearMaxInit.dispose();

        storeNearMax.set(
          CLUSTER_GROUP_MATERIAL_SECRET_KEY,
          JSON.stringify({
            ...mat,
            keyEpochs: [{ gen: nearMaxGen, keyBase64Url: nearMaxKey, createdAt: clock.now() }],
          }),
          'daemon-needed',
        );
        dbNearMax.exec('DELETE FROM mod_cluster_authority');
        const ins = dbNearMax.query('INSERT INTO mod_cluster_authority (entry_key, entry_json) VALUES (?, ?)');
        for (const [k, v] of Object.entries(docAtNearMax.entries)) {
          ins.run(k, JSON.stringify(v));
        }

        nearMaxHost = new ClusterGroupRuntime({
          db: dbNearMax,
          nodeId: 'host',
          clock,
          secretStore: storeNearMax,
        });
        expect(nearMaxHost.getStatus().keyGeneration).toBe(nearMaxGen);

        const maxKey = generateSymmetricGroupKey();
        const jumpToMaxDelta = buildSignedAuthorityDelta({
          groupId: created.groupId,
          senderNodeId: 'mal',
          senderIdentityPrivatePem: keysMal.identityPrivatePem,
          entries: [
            {
              kind: 'key-epoch',
              id: String(Number.MAX_SAFE_INTEGER),
              revision: 1,
              origin: 'mal',
              state: {
                gen: Number.MAX_SAFE_INTEGER,
                createdAt: clock.now(),
                keyCommitment: keyCommitment(created.groupId, Number.MAX_SAFE_INTEGER, maxKey),
                recipientNodeIds: ['host', 'mal'],
                recipientAgreementKeyDigests: {
                  host: digestAgreementPem(mat.nodeKeys.agreementPublicPem),
                  mal: digestAgreementPem(keysMal.agreementPublicPem),
                },
                knownRevokedMemberIds: [],
              },
            },
          ],
          currentKeyEpoch: { gen: Number.MAX_SAFE_INTEGER, keyBase64Url: maxKey },
          activeMembers: [
            { nodeId: 'host', agreementPublicPem: mat.nodeKeys.agreementPublicPem },
            { nodeId: 'mal', agreementPublicPem: keysMal.agreementPublicPem },
          ],
        });
        const res = nearMaxHost.applySignedAuthorityDelta(jumpToMaxDelta);
        expect(res.ok).toBe(false);
        expect(res.reason).toBe('Authority delta key-epoch jump exceeds safe bound');
        expect(nearMaxHost.getStatus().keyGeneration).toBe(nearMaxGen);
      } finally {
        await nearMaxInit.dispose();
        if (nearMaxHost) await nearMaxHost.dispose();
        dbNearMax.close();
      }
    });

    test('joinFromAdmissionBundle rejects bundles containing key-epoch > unsealedKeyEpoch.gen or key-epoch >= MAX_SAFE_INTEGER', async () => {
      const clock = new FakeClusterClock(1_774_300_000_000);
      const dbHost = openMemDb();
      const storeHost = createEphemeralClusterSecretStore();
      const host = new ClusterGroupRuntime({ db: dbHost, nodeId: 'host', clock, secretStore: storeHost });

      try {
        const created = await host.createGroup({ name: 'admission-epoch-guard' });
        const matHost = readPersistedMaterial(storeHost);
        const activeEpoch = matHost.keyEpochs[matHost.keyEpochs.length - 1]!;
        const keysJoiner = generateNodeKeyBundle();

        const buildTamperedBundle = (opts: {
          readonly mutateDoc: (doc: AuthorityDocument) => AuthorityDocument;
          readonly sealedGen?: number | undefined;
          readonly sealedKey?: string | undefined;
        }) => {
          const baseDoc = issueAuthorityEntry(host.getAuthorityDocument()!, {
            kind: 'member',
            id: 'joiner',
            origin: 'host',
            state: {
              nodeId: 'joiner',
              identityPublicPem: keysJoiner.identityPublicPem,
              agreementPublicPem: keysJoiner.agreementPublicPem,
            },
          });
          const tamperedDoc = opts.mutateDoc(baseDoc);
          const delta = buildSignedAuthorityDelta({
            groupId: created.groupId,
            senderNodeId: 'host',
            senderIdentityPrivatePem: matHost.nodeKeys.identityPrivatePem,
            entries: Object.values(tamperedDoc.entries),
            currentKeyEpoch: {
              gen: opts.sealedGen ?? activeEpoch.gen,
              keyBase64Url: opts.sealedKey ?? activeEpoch.keyBase64Url,
              joinVerifier: matHost.joinVerifier,
            },
            activeMembers: [
              { nodeId: 'host', agreementPublicPem: matHost.nodeKeys.agreementPublicPem },
              { nodeId: 'joiner', agreementPublicPem: keysJoiner.agreementPublicPem },
            ],
          });
          return {
            groupId: created.groupId,
            groupName: matHost.groupName,
            joinVerifier: matHost.joinVerifier,
            joinKeyFingerprint: matHost.joinKeyFingerprint,
            authorityDelta: delta,
            senderPublicKeys: {
              identityPublicPem: matHost.nodeKeys.identityPublicPem,
              agreementPublicPem: matHost.nodeKeys.agreementPublicPem,
            },
            configSnapshot: { entries: {} },
          };
        };

        const cases: Array<{
          readonly name: string;
          readonly bundle: ReturnType<typeof buildTamperedBundle>;
        }> = [
          {
            name: 'active key-epoch:5 above unsealedKeyEpoch.gen=1',
            bundle: buildTamperedBundle({
              mutateDoc: (doc) =>
                issueAuthorityEntry(doc, {
                  kind: 'key-epoch',
                  id: '5',
                  origin: 'host',
                  state: {
                    gen: 5,
                    createdAt: clock.now(),
                    keyCommitment: keyCommitment(created.groupId, 5, generateSymmetricGroupKey()),
                    recipientNodeIds: ['host', 'joiner'],
                    recipientAgreementKeyDigests: {
                      host: digestAgreementPem(matHost.nodeKeys.agreementPublicPem),
                      joiner: digestAgreementPem(keysJoiner.agreementPublicPem),
                    },
                    knownRevokedMemberIds: [],
                  },
                }),
            }),
          },
          {
            name: 'revoked key-epoch:5 above unsealedKeyEpoch.gen=1',
            bundle: buildTamperedBundle({
              mutateDoc: (doc) => ({
                ...doc,
                entries: {
                  ...doc.entries,
                  [authorityEntryKey('key-epoch', '5')]: {
                    kind: 'key-epoch',
                    id: '5',
                    revision: 1,
                    origin: 'host',
                    state: {},
                    revoked: { revokedBy: 'host', reason: 'phantom', at: clock.now() },
                  },
                },
              }),
            }),
          },
          {
            name: 'revoked key-epoch:MAX_SAFE_INTEGER alongside gen=1',
            bundle: buildTamperedBundle({
              mutateDoc: (doc) => ({
                ...doc,
                entries: {
                  ...doc.entries,
                  [authorityEntryKey('key-epoch', String(Number.MAX_SAFE_INTEGER))]: {
                    kind: 'key-epoch',
                    id: String(Number.MAX_SAFE_INTEGER),
                    revision: 1,
                    origin: 'host',
                    state: {},
                    revoked: { revokedBy: 'host', reason: 'brick', at: clock.now() },
                  },
                },
              }),
            }),
          },
          {
            name: 'sealed unsealedKeyEpoch.gen === MAX_SAFE_INTEGER with valid commitment',
            bundle: (() => {
              const maxKey = generateSymmetricGroupKey();
              return buildTamperedBundle({
                sealedGen: Number.MAX_SAFE_INTEGER,
                sealedKey: maxKey,
                mutateDoc: (doc) =>
                  issueAuthorityEntry(doc, {
                    kind: 'key-epoch',
                    id: String(Number.MAX_SAFE_INTEGER),
                    origin: 'host',
                    state: {
                      gen: Number.MAX_SAFE_INTEGER,
                      createdAt: clock.now(),
                      keyCommitment: keyCommitment(created.groupId, Number.MAX_SAFE_INTEGER, maxKey),
                      recipientNodeIds: ['host', 'joiner'],
                      recipientAgreementKeyDigests: {
                        host: digestAgreementPem(matHost.nodeKeys.agreementPublicPem),
                        joiner: digestAgreementPem(keysJoiner.agreementPublicPem),
                      },
                      knownRevokedMemberIds: [],
                    },
                  }),
              });
            })(),
          },
        ];

        for (const tc of cases) {
          const dbJoiner = openMemDb();
          const storeJoiner = createEphemeralClusterSecretStore();
          const joiner = new ClusterGroupRuntime({
            db: dbJoiner,
            nodeId: 'joiner',
            clock,
            secretStore: storeJoiner,
          });
          try {
            const res = joiner.joinFromAdmissionBundle({ nodeKeys: keysJoiner, bundle: tc.bundle });
            expect(res.ok, `expected joinFromAdmissionBundle rejection for: ${tc.name}`).toBe(false);
            if (!res.ok) {
              expect(res.reason).toMatch(/key-epoch|safe bound|out-of-bounds/i);
            }
            expect(joiner.getStatus().inGroup).toBe(false);
          } finally {
            await joiner.dispose();
            dbJoiner.close();
          }
        }
      } finally {
        await host.dispose();
        dbHost.close();
      }
    });
  });
});
