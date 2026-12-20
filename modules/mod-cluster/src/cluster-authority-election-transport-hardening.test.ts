import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import {
  AdmissionBundleSchema,
  authorityEntryKey,
  buildSignedAuthorityDelta,
  canonicalJson,
  ClusterGroupRuntime,
  ClusterKeyring,
  computeActiveAudienceDigest,
  computeRevokedMembersDigest,
  createEphemeralClusterSecretStore,
  FakeClusterClock,
  generateNodeKeyBundle,
  generateSymmetricGroupKey,
  isEffectivelyRevoked,
  isValidAuthorityEntry,
  isValidElectionMessage,
  issueAuthorityEntry,
  logicalMemberNodeId,
  MAX_AUTHORITY_ENTRY_STATE_BYTES,
  MAX_CATCHUP_FENCING_TOKEN,
  MAX_DATAGRAM_SKEW_MS,
  MAX_FENCING_TOKEN,
  MAX_FENCING_TOKEN_JUMP,
  MAX_PEER_WRITE_BUFFER_BYTES,
  MAX_WIRE_FRAME_BYTES,
  MemoryClusterMesh,
  mergeConfigReplica,
  providerSurface,
  SignedAuthorityDeltaSchema,
  signWithIdentity,
  surfaceIdFor,
  telegramSurface,
  verifyAndApplyAuthorityDelta,
  WsMeshTransport,
  ElectionNode,
  type AuthorityDocument,
  type AuthorityEntry,
  type ClusterConsumerGate,
  type ClusterTransport,
  type WsLikeSocket,
} from './index.ts';

function openMemDb(): Database {
  return new Database(':memory:');
}

function makeFakeWs(): {
  readonly socket: WsLikeSocket;
  bufferedAmount: number;
  closed: boolean;
  readonly sent: string[];
  emitOpen(): void;
  emitMessage(data: string): void;
  emitClose(): void;
} {
  const listeners = new Map<string, Set<(ev: { readonly data?: unknown }) => void>>();
  const sent: string[] = [];
  let readyState = 1;
  let buffered = 0;
  let isClosed = false;
  const socket: WsLikeSocket = {
    get readyState(): number {
      return readyState;
    },
    get bufferedAmount(): number {
      return buffered;
    },
    send(data: string): void {
      sent.push(data);
      buffered += Buffer.byteLength(data, 'utf8');
    },
    close(): void {
      readyState = 3;
      isClosed = true;
      for (const fn of [...(listeners.get('close') ?? [])]) fn({});
    },
    addEventListener(type: string, listener: (ev: { readonly data?: unknown }) => void): void {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
  };
  return {
    socket,
    get bufferedAmount(): number {
      return buffered;
    },
    set bufferedAmount(v: number) {
      buffered = v;
    },
    get closed(): boolean {
      return isClosed;
    },
    set closed(v: boolean) {
      isClosed = v;
    },
    sent,
    emitOpen(): void {
      readyState = 1;
      for (const fn of [...(listeners.get('open') ?? [])]) fn({});
    },
    emitMessage(data: string): void {
      for (const fn of [...(listeners.get('message') ?? [])]) fn({ data });
    },
    emitClose(): void {
      readyState = 3;
      isClosed = true;
      for (const fn of [...(listeners.get('close') ?? [])]) fn({});
    },
  };
}

describe('cluster authority, election, and transport security hardening', () => {
  test('F-01: forbids @ in logical member state.nodeId, multiple/trailing @ slots, and actor IDs across authority/envelope/config/election', async () => {
    const clock = new FakeClusterClock(1_776_000_000_000);
    const dbA = openMemDb();
    const dbM = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeM = createEphemeralClusterSecretStore();
    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', clock, secretStore: storeA });
    const nodeM = new ClusterGroupRuntime({ db: dbM, nodeId: 'node-m', clock, secretStore: storeM });

    try {
      const created = await nodeA.createGroup({ name: 'F01 Group' });
      const keysM = generateNodeKeyBundle();
      const keysAlice = generateNodeKeyBundle();
      const keysBackdoor = generateNodeKeyBundle();

      const admitM = await nodeA.admitMember({
        candidateNodeId: 'node-m',
        candidateLabel: 'M',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysM.identityPublicPem,
          agreementPublicPem: keysM.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitM.ok).toBe(true);
      if (!admitM.ok) throw new Error(admitM.reason);
      expect(nodeM.joinFromAdmissionBundle({ nodeKeys: keysM, bundle: admitM.bundle }).ok).toBe(true);

      const admitAlice = await nodeA.admitMember({
        candidateNodeId: 'alice',
        candidateLabel: 'Alice',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysAlice.identityPublicPem,
          agreementPublicPem: keysAlice.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitAlice.ok).toBe(true);

      // Variant A (globally un-evictable multiple-@ and trailing-@) and Variant B (coexisting alice@backdoor)
      const smuggledEntries: AuthorityEntry[] = [
        {
          kind: 'member',
          id: 'alice@a@b',
          revision: 1,
          origin: 'node-m',
          state: {
            nodeId: 'alice@a@b',
            identityPublicPem: keysBackdoor.identityPublicPem,
            agreementPublicPem: keysBackdoor.agreementPublicPem,
          },
        },
        {
          kind: 'member',
          id: 'alice@',
          revision: 1,
          origin: 'node-m',
          state: {
            nodeId: 'alice@',
            identityPublicPem: keysBackdoor.identityPublicPem,
            agreementPublicPem: keysBackdoor.agreementPublicPem,
          },
        },
        {
          kind: 'member',
          id: 'alice@backdoor',
          revision: 1,
          origin: 'node-m',
          state: {
            nodeId: 'alice@backdoor',
            identityPublicPem: keysBackdoor.identityPublicPem,
            agreementPublicPem: keysBackdoor.agreementPublicPem,
          },
        },
        {
          kind: 'member',
          id: 'alice@fp99',
          revision: 1,
          origin: 'node-m',
          state: {
            nodeId: 'bob',
            identityPublicPem: keysBackdoor.identityPublicPem,
            agreementPublicPem: keysBackdoor.agreementPublicPem,
          },
        },
      ];

      for (const entry of smuggledEntries) {
        expect(isValidAuthorityEntry(entry)).toBe(false);
        const delta = buildSignedAuthorityDelta({
          groupId: created.groupId,
          senderNodeId: 'node-m',
          senderIdentityPrivatePem: keysM.identityPrivatePem,
          entries: [entry],
          issuedAt: clock.now(),
        });
        expect(SignedAuthorityDeltaSchema.safeParse(delta).success).toBe(false);
        const res = nodeA.applySignedAuthorityDelta(delta);
        expect(res.ok).toBe(false);
      }

      // logicalMemberNodeId never returns an ID containing '@' even on a corrupted object
      expect(
        logicalMemberNodeId({
          kind: 'member',
          id: 'alice@a@b',
          revision: 1,
          origin: 'node-m',
          state: { nodeId: 'alice@a@b' },
        }),
      ).toBe('alice');

      // Sibling validators all reject '@' in actor IDs
      expect(
        isValidAuthorityEntry({
          kind: 'job',
          id: 'job-1',
          revision: 1,
          origin: 'alice@bad',
          state: { ok: true },
        }),
      ).toBe(false);
      expect(
        isValidElectionMessage({
          type: 'announce',
          nodeId: 'alice@bad',
          version: '4.0.0',
          surfaceId: surfaceIdFor(telegramSurface('bot-1')),
          holdings: 0,
          state: 'standby',
          fencingToken: 0,
        }),
      ).toBe(false);
      expect(() =>
        mergeConfigReplica(
          { entries: {} },
          {
            entries: {
              'automation.test': {
                path: 'automation.test',
                revision: 1,
                origin: 'alice@bad',
                deleted: false,
                value: 'x',
                updatedAt: clock.now(),
              },
            },
          },
        ),
      ).toThrow();
      const keyring = new ClusterKeyring([
        { gen: 1, keyBase64Url: generateSymmetricGroupKey(), createdAt: clock.now() },
      ]);
      const forgedEnv = keyring.seal({
        groupId: created.groupId,
        senderId: 'alice@bad',
        kind: 'ping',
        payload: {},
        nowMs: clock.now(),
      });
      expect(keyring.verify(JSON.stringify(forgedEnv), created.groupId, clock.now()).ok).toBe(false);

      // Legitimate rejoined slot alice@fp2 with state.nodeId === 'alice' is accepted and cleanly evicted
      const validSlotDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-m',
        senderIdentityPrivatePem: keysM.identityPrivatePem,
        entries: [
          {
            kind: 'member',
            id: 'alice@fp2',
            revision: 1,
            origin: 'node-m',
            state: {
              nodeId: 'alice',
              identityPublicPem: keysAlice.identityPublicPem,
              agreementPublicPem: keysAlice.agreementPublicPem,
            },
          },
        ],
        issuedAt: clock.now(),
      });
      expect(nodeA.applySignedAuthorityDelta(validSlotDelta).ok).toBe(true);
      const evicted = nodeA.forgetMember('alice@fp2', 'evict-all-slots');
      expect(evicted.ok).toBe(true);
      expect(nodeA.isMemberRevoked('alice')).toBe(true);
      expect(isEffectivelyRevoked(nodeA.getAuthorityDocument()!, 'member', 'alice')).toBe(true);
      expect(isEffectivelyRevoked(nodeA.getAuthorityDocument()!, 'member', 'alice@fp2')).toBe(true);
    } finally {
      await nodeA.dispose();
      await nodeM.dispose();
      dbA.close();
      dbM.close();
    }
  });

  test('F-02: O(1) knownRevokedMembersDigest and keyless tombstone cap prevent 1-frame quarantine DoS and 16 KiB cluster bricking', async () => {
    const clock = new FakeClusterClock(1_776_100_000_000);
    const dbA = openMemDb();
    const dbM = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeM = createEphemeralClusterSecretStore();
    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', clock, secretStore: storeA });
    const nodeM = new ClusterGroupRuntime({ db: dbM, nodeId: 'node-m', clock, secretStore: storeM });

    try {
      const created = await nodeA.createGroup({ name: 'F02 Group' });
      const keysM = generateNodeKeyBundle();
      const admitM = await nodeA.admitMember({
        candidateNodeId: 'node-m',
        candidateLabel: 'M',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysM.identityPublicPem,
          agreementPublicPem: keysM.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      if (!admitM.ok) throw new Error(admitM.reason);
      expect(nodeM.joinFromAdmissionBundle({ nodeKeys: keysM, bundle: admitM.bundle }).ok).toBe(true);

      // 1. 1-frame flood of 65 synthetic 250-char keyless revoked member entries MUST be rejected before mutation/quarantine
      const floodEntries: AuthorityEntry[] = [];
      for (let i = 0; i < 65; i += 1) {
        const longId = `flood_${String(i).padStart(3, '0')}_${'x'.repeat(235)}`;
        floodEntries.push({
          kind: 'member',
          id: longId,
          revision: 1,
          origin: 'node-m',
          state: {},
          revoked: { revokedBy: 'node-m', reason: 'spam', at: clock.now() },
        });
      }
      const floodDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-m',
        senderIdentityPrivatePem: keysM.identityPrivatePem,
        entries: floodEntries,
        issuedAt: clock.now(),
      });
      const floodRes = nodeA.applySignedAuthorityDelta(floodDelta);
      expect(floodRes.ok).toBe(false);
      expect(floodRes.reason).toMatch(/MAX_NEW_KEYLESS_REVOKED_MEMBERS_PER_DELTA/i);
      // Honest node A is NOT quarantined and still has active elections & key generation 1
      expect(nodeA.getStatus().keyGeneration).toBe(1);
      expect(nodeA.getStatus().elections.length).toBeGreaterThan(0);

      // 2. Organic accumulation of 80 real-keyed long-ID revoked members (>20 KiB if stored as a raw array!)
      //    MUST rotate cleanly using fixed-size knownRevokedMembersDigest and NEVER brick forgetMember/rotateKeys
      const realRevokedIds: string[] = [];
      const sampleKeys = generateNodeKeyBundle();
      for (let batch = 0; batch < 4; batch += 1) {
        const batchEntries: AuthorityEntry[] = [];
        for (let i = 0; i < 20; i += 1) {
          const idx = batch * 20 + i;
          const longId = `former_${String(idx).padStart(3, '0')}_${'a'.repeat(235)}`;
          realRevokedIds.push(longId);
          batchEntries.push({
            kind: 'member',
            id: longId,
            revision: 2,
            origin: 'node-m',
            state: {
              nodeId: longId,
              identityPublicPem: sampleKeys.identityPublicPem,
              agreementPublicPem: sampleKeys.agreementPublicPem,
            },
            revoked: { revokedBy: 'node-m', reason: 'retired', at: clock.now() },
          });
        }
        const delta = buildSignedAuthorityDelta({
          groupId: created.groupId,
          senderNodeId: 'node-m',
          senderIdentityPrivatePem: keysM.identityPrivatePem,
          entries: batchEntries,
          issuedAt: clock.now(),
        });
        const applied = nodeA.applySignedAuthorityDelta(delta);
        expect(applied.ok).toBe(true);
      }

      // Verify raw array would have exceeded 16 KiB, yet key-epoch entry is tiny and valid!
      expect(Buffer.byteLength(JSON.stringify(realRevokedIds), 'utf8')).toBeGreaterThan(
        MAX_AUTHORITY_ENTRY_STATE_BYTES,
      );
      const currentGen = nodeA.getStatus().keyGeneration;
      const epochEntry = nodeA.getAuthorityDocument()!.entries[authorityEntryKey('key-epoch', String(currentGen))]!;
      expect(epochEntry).toBeDefined();
      expect(epochEntry.state.knownRevokedMemberIds).toBeUndefined();
      expect(epochEntry.state.knownRevokedMembersDigest).toBe(computeRevokedMembersDigest(realRevokedIds));
      expect(Buffer.byteLength(JSON.stringify(epochEntry.state), 'utf8')).toBeLessThan(2048);

      // Evicting node-m AND rotating keys MUST succeed cleanly without 16 KiB failure!
      const evictM = nodeA.forgetMember('node-m', 'cleanup');
      expect(evictM.ok).toBe(true);
      expect(nodeA.isMemberRevoked('node-m')).toBe(true);
      const rotated = await nodeA.rotateKeys({ revokePrevious: true });
      expect(rotated.keyGeneration).toBe(evictM.keyGeneration + 1);
      const finalEpoch = nodeA.getAuthorityDocument()!.entries[authorityEntryKey('key-epoch', String(rotated.keyGeneration))]!;
      expect(finalEpoch.state.knownRevokedMembersDigest).toBe(
        computeRevokedMembersDigest([...realRevokedIds, 'node-m']),
      );
      expect(finalEpoch.state.recipientAudienceDigest).toBe(
        computeActiveAudienceDigest(
          nodeA
            .listMembers()
            .filter((m) => !m.revoked)
            .map((m) => ({ nodeId: m.nodeId, agreementPublicPem: m.agreementPublicPem })),
        ),
      );
    } finally {
      await nodeA.dispose();
      await nodeM.dispose();
      dbA.close();
      dbM.close();
    }
  });

  test('F-03: rejects duplicate-key entries in a single SignedAuthorityDelta (public or sealed) preventing parentKeys overflow and tombstone erasure on restart', async () => {
    const clock = new FakeClusterClock(1_776_200_000_000);
    const dbA = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', clock, secretStore: storeA });

    try {
      const created = await nodeA.createGroup({ name: 'F03 Group' });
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
      if (!admitB.ok) throw new Error(admitB.reason);

      // Issue and revoke a device-token tombstone on node-a
      nodeA.mutateAuthority({
        action: 'issue',
        kind: 'device-token',
        id: 'tok1',
        state: { label: 'Primary Phone' },
      });
      nodeA.mutateAuthority({
        action: 'revoke',
        kind: 'device-token',
        id: 'tok1',
        reason: 'lost',
      });
      const existingTombstone = nodeA.getAuthorityDocument()!.entries['device-token:tok1']!;
      expect(existingTombstone.revoked).toBeDefined();

      // Attack 1: Two duplicate entries in delta.entries each with 8 disjoint parentKeys (would merge to 16!)
      const parents1 = Array.from({ length: 8 }, (_, i) => `member:p${i + 1}`);
      const parents2 = Array.from({ length: 8 }, (_, i) => `member:p${i + 9}`);
      const dupPublicDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-b',
        senderIdentityPrivatePem: keysB.identityPrivatePem,
        entries: [
          { ...existingTombstone, parentKey: parents1[0], parentKeys: parents1 },
          { ...existingTombstone, parentKey: parents2[0], parentKeys: parents2 },
        ],
        issuedAt: clock.now(),
      });
      expect(SignedAuthorityDeltaSchema.safeParse(dupPublicDelta).success).toBe(false);
      const pubRes = nodeA.applySignedAuthorityDelta(dupPublicDelta);
      expect(pubRes.ok).toBe(false);
      expect(pubRes.reason).toMatch(/Duplicate authority entry key/i);

      // Attack 2: Two duplicate entries inside sealedEntries
      const memberA = nodeA.listMembers().find((m) => m.nodeId === 'node-a')!;
      const dupSealedDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-b',
        senderIdentityPrivatePem: keysB.identityPrivatePem,
        entries: [
          { ...existingTombstone, parentKey: parents1[0], parentKeys: parents1 },
          { ...existingTombstone, parentKey: parents2[0], parentKeys: parents2 },
        ],
        activeMembers: [{ nodeId: 'node-a', agreementPublicPem: memberA.agreementPublicPem }],
        issuedAt: clock.now(),
      });
      const sealedRes = nodeA.applySignedAuthorityDelta(dupSealedDelta);
      expect(sealedRes.ok).toBe(false);
      expect(sealedRes.reason).toMatch(/Duplicate authority entry key/i);

      // Attack 3: Duplicate brand-new key trying lower-revision parent injection in same delta
      const dupNewKeyDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-b',
        senderIdentityPrivatePem: keysB.identityPrivatePem,
        entries: [
          {
            kind: 'device-token',
            id: 'tok-fresh',
            revision: 1,
            origin: 'node-b',
            parentKey: 'job:kill',
            state: { v: 1 },
          },
          {
            kind: 'device-token',
            id: 'tok-fresh',
            revision: 2,
            origin: 'node-b',
            state: { v: 2 },
          },
        ],
        issuedAt: clock.now(),
      });
      expect(nodeA.applySignedAuthorityDelta(dupNewKeyDelta).ok).toBe(false);

      // Restart from SQLite: revocation tombstone for device-token:tok1 MUST remain intact!
      await nodeA.dispose();
      const restarted = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', clock, secretStore: storeA });
      try {
        expect(restarted.isAuthorityRevoked('device-token', 'tok1')).toBe(true);
        expect(restarted.getAuthorityDocument()!.entries['device-token:tok1']?.parentKeys).toBeUndefined();
      } finally {
        await restarted.dispose();
      }
    } finally {
      await nodeA.dispose();
      dbA.close();
    }
  });

  test('F-04: prevents 1-frame fencing token saturation, gates catch-up to uninitialized standbys, and fences on token exhaustion instead of reusing MAX_FENCING_TOKEN', async () => {
    const clock = new FakeClusterClock(1_776_300_000_000);
    const surface = telegramSurface('bot-f04');
    const sid = surfaceIdFor(surface);
    const persistedTokens: number[] = [];

    const holder = new ElectionNode({
      nodeId: 'node-a',
      version: '4.0.0',
      clock,
      send: () => {},
      onFencingTokenAdvance: (_s, tok) => persistedTokens.push(tok),
    });
    const freshJoiner = new ElectionNode({
      nodeId: 'node-joiner',
      version: '4.0.0',
      clock,
      send: () => {},
    });
    const exhausted = new ElectionNode({
      nodeId: 'node-exhausted',
      version: '4.0.0',
      clock,
      send: () => {},
      initialFencingTokens: { [sid]: MAX_FENCING_TOKEN },
    });

    try {
      holder.registerGate({ id: 'g-a', surface, start: async () => {}, stop: async () => {} });
      freshJoiner.registerGate({ id: 'g-j', surface, start: async () => {}, stop: async () => {} });
      let exhaustedGateStarts = 0;
      exhausted.registerGate({
        id: 'g-ex',
        surface,
        start: async () => {
          exhaustedGateStarts += 1;
        },
        stop: async () => {},
      });

      holder.start();
      clock.advance(10_000);
      await holder.waitUntilSettled();
      expect(holder.holdsSurface(sid)).toBe(true);
      expect(holder.fencingTokenOf(sid)).toBe(1);
      const advancesBeforeAttack = persistedTokens.length;

      // 1-frame attack from older version peer at MAX_FENCING_TOKEN -> rejected!
      holder.handleMessage({
        type: 'announce',
        nodeId: 'node-b',
        version: '1.0.0',
        surfaceId: sid,
        holdings: 0,
        state: 'holding',
        fencingToken: MAX_FENCING_TOKEN,
      });
      // 1-frame attack from older version peer exceeding MAX_FENCING_TOKEN_JUMP -> rejected!
      holder.handleMessage({
        type: 'announce',
        nodeId: 'node-b',
        version: '1.0.0',
        surfaceId: sid,
        holdings: 0,
        state: 'holding',
        fencingToken: 1 + MAX_FENCING_TOKEN_JUMP + 1,
      });
      // 1-frame attack from same version peer exceeding MAX_FENCING_TOKEN_JUMP -> rejected!
      holder.handleMessage({
        type: 'announce',
        nodeId: 'node-c',
        version: '4.0.0',
        surfaceId: sid,
        holdings: 0,
        state: 'holding',
        fencingToken: 1 + MAX_FENCING_TOKEN_JUMP + 1,
      });

      expect(holder.fencingTokenOf(sid)).toBe(1);
      expect(holder.getFencingTokens()[sid]).toBe(1);
      expect(persistedTokens.length).toBe(advancesBeforeAttack);

      // Legitimate split-brain heal against an older-version leader within jump bounds MUST advance fencing token
      holder.handleMessage({
        type: 'announce',
        nodeId: 'node-b',
        version: '1.0.0',
        surfaceId: sid,
        holdings: 0,
        state: 'holding',
        fencingToken: 5,
      });
      expect(holder.holdsSurface(sid)).toBe(true);
      expect(holder.fencingTokenOf(sid)).toBe(6);
      expect(holder.validateFencingToken(sid, 6)).toBe(true);
      expect(holder.validateFencingToken(sid, 5)).toBe(false);

      // Fresh uninitialized standby legitimately catches up to 50_000 (<= MAX_CATCHUP_FENCING_TOKEN)
      freshJoiner.start();
      freshJoiner.handleMessage({
        type: 'announce',
        nodeId: 'node-a',
        version: '4.0.0',
        surfaceId: sid,
        holdings: 1,
        state: 'holding',
        fencingToken: 50_000,
      });
      expect(freshJoiner.getFencingTokens()[sid]).toBe(50_000);
      // Once initialized (50_000 > 0), a huge jump is rejected!
      freshJoiner.handleMessage({
        type: 'announce',
        nodeId: 'node-a',
        version: '4.0.0',
        surfaceId: sid,
        holdings: 1,
        state: 'holding',
        fencingToken: 900_000,
      });
      expect(freshJoiner.getFencingTokens()[sid]).toBe(50_000);

      // Exhausted surface at MAX_FENCING_TOKEN MUST fail closed ('fenced') and NEVER reuse MAX_FENCING_TOKEN
      exhausted.start();
      clock.advance(10_000);
      await exhausted.waitUntilSettled();
      expect(exhausted.holdsSurface(sid)).toBe(false);
      expect(exhaustedGateStarts).toBe(0);
      const snap = exhausted.snapshot().find((s) => s.surfaceId === sid);
      expect(snap?.state).toBe('fenced');
      expect(snap?.drainFailure).toMatch(/exhausted/i);
      expect(AdmissionBundleSchema.shape.fencingTokens.safeParse({ [sid]: MAX_CATCHUP_FENCING_TOKEN }).success).toBe(true);
      expect(AdmissionBundleSchema.shape.fencingTokens.safeParse({ [sid]: MAX_FENCING_TOKEN }).success).toBe(false);
    } finally {
      await holder.stop();
      await freshJoiner.stop();
      await exhausted.stop();
    }
  });

  test('F-05: authority.signed.chunk binds senderNodeId to fromPeerId, enforces signed issuedAt freshness, and retains retired transfers across skew window', async () => {
    const clock = new FakeClusterClock(1_776_400_000_000);
    const dbA = openMemDb();
    const dbB = openMemDb();
    const dbC = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();
    const storeC = createEphemeralClusterSecretStore();
    const mesh = new MemoryClusterMesh();
    const txA = mesh.attach('node-a');
    const txB = mesh.attach('node-b');
    const txC = mesh.attach('node-c');

    const capturedChunksFromA: string[] = [];
    const spyTxB: ClusterTransport = {
      send: (peerId, raw) => txB.send(peerId, raw),
      onMessage: (cb) =>
        txB.onMessage((from, raw) => {
          if (from === 'node-a' && raw.includes('"authority.signed.chunk"')) {
            capturedChunksFromA.push(raw);
          }
          cb(from, raw);
        }),
      close: () => txB.close(),
    };

    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', clock, secretStore: storeA, transport: txA });
    const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', clock, secretStore: storeB, transport: spyTxB });
    const nodeC = new ClusterGroupRuntime({ db: dbC, nodeId: 'node-c', clock, secretStore: storeC, transport: txC });

    try {
      const created = await nodeA.createGroup({ name: 'F05 Group' });
      const keysB = generateNodeKeyBundle();
      const keysC = generateNodeKeyBundle();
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
      if (!admitB.ok) throw new Error(admitB.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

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
      if (!admitC.ok) throw new Error(admitC.reason);
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);

      // Grow authority document above MAX_WIRE_FRAME_BYTES (128 KiB) so broadcasts use authority.signed.chunk
      const largePayload = 'Z'.repeat(12 * 1024);
      for (let i = 0; i < 12; i += 1) {
        nodeA.mutateAuthority({
          action: 'issue',
          kind: 'job',
          id: `bulk-${i}`,
          state: { blob: largePayload },
        });
      }
      expect(capturedChunksFromA.length).toBeGreaterThan(0);

      // Extract a real signed chunk 0 from A (verifying it carries signed `issuedAt`)
      const realChunk0 = JSON.parse(capturedChunksFromA[capturedChunksFromA.length - 1]!) as Record<string, unknown>;
      expect(typeof realChunk0.issuedAt).toBe('number');
      expect(realChunk0.senderNodeId).toBe('node-a');

      // 1. Cross-sender replay attack: C replays A's chunk 0 frames over C's transport link (fromPeerId = 'node-c')
      const chunk0Frames = capturedChunksFromA.filter((raw) => (JSON.parse(raw) as { index: number }).index === 0);
      expect(chunk0Frames.length).toBeGreaterThanOrEqual(1);
      for (const raw of chunk0Frames.slice(0, 6)) {
        txC.send('node-b', raw);
      }
      expect(nodeB.getTelemetry().lastRejectionReason).toMatch(/does not match transport peer/i);

      // 2. Retired transfer replay after AUTHORITY_CHUNK_TTL_MS (60s) but within 2 * MAX_DATAGRAM_SKEW_MS MUST still be rejected
      clock.advance(75_000);
      const beforeReplayRejects = nodeB.getTelemetry().rejectedFrames;
      txA.send('node-b', JSON.stringify(realChunk0));
      expect(nodeB.getTelemetry().rejectedFrames).toBeGreaterThan(beforeReplayRejects);
      expect(nodeB.getTelemetry().lastRejectionReason).toMatch(/Replayed or retired/i);

      // 3. Stale timestamped chunk outside MAX_DATAGRAM_SKEW_MS MUST be rejected
      clock.advance(MAX_DATAGRAM_SKEW_MS + 10_000);
      const beforeSkewRejects = nodeB.getTelemetry().rejectedFrames;
      txA.send('node-b', JSON.stringify(realChunk0));
      expect(nodeB.getTelemetry().rejectedFrames).toBeGreaterThan(beforeSkewRejects);
      expect(nodeB.getTelemetry().lastRejectionReason).toMatch(/clock skew/i);

      // 4. A's real chunked eviction of C MUST succeed cleanly on B (slots were never starved by C!)
      const evictC = nodeA.forgetMember('node-c', 'evict-chunk-attacker');
      expect(evictC.ok).toBe(true);
      expect(nodeB.isMemberRevoked('node-c')).toBe(true);
      expect(Buffer.byteLength(JSON.stringify({ kind: 'authority.signed', delta: evictC.authorityDelta }), 'utf8')).toBeGreaterThan(
        MAX_WIRE_FRAME_BYTES,
      );
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      await nodeC.dispose();
      dbA.close();
      dbB.close();
      dbC.close();
    }
  });

  test('F-10: forbids parentKey and parentKeys on lifecycle member entries on initial insertion', () => {
    const keysA = generateNodeKeyBundle();
    const keysB = generateNodeKeyBundle();
    const groupId = 'grp_f10';
    let doc: AuthorityDocument = { groupId, entries: {} };
    doc = issueAuthorityEntry(doc, {
      kind: 'group',
      id: groupId,
      origin: 'node-a',
      state: { name: 'F10' },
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
      kind: 'job',
      id: 'killswitch',
      origin: 'node-a',
      state: { active: true },
    });

    // issueAuthorityEntry throws for member with parentKey
    expect(() =>
      issueAuthorityEntry(doc, {
        kind: 'member',
        id: 'node-b',
        origin: 'node-a',
        parentKey: 'job:killswitch',
        state: {
          nodeId: 'node-b',
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
      }),
    ).toThrow(/cannot have a parentKey/i);

    // isValidAuthorityEntry rejects member with parentKey or parentKeys (active and revoked)
    const memberWithParent: AuthorityEntry = {
      kind: 'member',
      id: 'node-b',
      revision: 1,
      origin: 'node-a',
      parentKey: 'job:killswitch',
      state: {
        nodeId: 'node-b',
        identityPublicPem: keysB.identityPublicPem,
        agreementPublicPem: keysB.agreementPublicPem,
      },
    };
    expect(isValidAuthorityEntry(memberWithParent)).toBe(false);
    expect(isValidAuthorityEntry({ ...memberWithParent, parentKey: undefined, parentKeys: ['job:killswitch'] })).toBe(false);
    expect(isValidAuthorityEntry({ ...memberWithParent, parentKey: undefined, parentKeys: [] })).toBe(false);
    expect(
      isValidAuthorityEntry({
        ...memberWithParent,
        revoked: { revokedBy: 'node-a', reason: 'r', at: 100 },
      }),
    ).toBe(false);

    // verifyAndApplyAuthorityDelta rejects initial insertion of member carrying parentKey
    const delta = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: 'node-a',
      senderIdentityPrivatePem: keysA.identityPrivatePem,
      entries: [memberWithParent],
    });
    const res = verifyAndApplyAuthorityDelta({
      doc,
      delta,
      senderKeys: {
        identityPublicPem: keysA.identityPublicPem,
        agreementPublicPem: keysA.agreementPublicPem,
      },
      localNodeId: 'node-a',
      localAgreementPrivatePem: keysA.agreementPrivatePem,
    });
    expect(res.ok).toBe(false);
  });

  test('F-11: active leaveGroup() and createGroup() transitions gate all local group mutations and outbound peer sync', async () => {
    const clock = new FakeClusterClock(1_776_500_000_000);
    const db = openMemDb();
    const store = createEphemeralClusterSecretStore();
    const sentFrames: string[] = [];
    const peerAuthRef: { cb: ((peerId: string) => void) | null } = { cb: null };
    const transport: ClusterTransport = {
      send: (_peerId, raw) => sentFrames.push(raw),
      onMessage: () => () => {},
      onPeerAuthenticated: (cb) => {
        peerAuthRef.cb = cb;
        return () => {
          peerAuthRef.cb = null;
        };
      },
      close: () => {},
    };

    const rt = new ClusterGroupRuntime({ db, nodeId: 'node-a', clock, secretStore: store, transport });
    const stopCtrl: { entered: (() => void) | null; release: (() => void) | null } = {
      entered: null,
      release: null,
    };
    const slowGate: ClusterConsumerGate = {
      id: 'f11-slow-gate',
      surface: providerSurface('custom', 'f11-slow'),
      start: async () => {},
      stop: () =>
        new Promise<void>((resolve) => {
          stopCtrl.entered?.();
          stopCtrl.release = resolve;
        }),
    };

    try {
      rt.registerGate(slowGate);
      const created = await rt.createGroup({ name: 'F11 Initial' });
      const keysB = generateNodeKeyBundle();
      const admitB = await rt.admitMember({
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

      clock.advance(10_000);
      await rt.waitUntilSettled();
      expect(rt.getStatus().elections.find((e) => e.gateId === 'f11-slow-gate')?.state).toBe('holding');

      const entered = new Promise<void>((resolve) => {
        stopCtrl.entered = resolve;
      });
      const leavePromise = rt.leaveGroup();
      await entered;

      const framesBeforeTransitionOps = sentFrames.length;
      const keysC = generateNodeKeyBundle();

      // Every local mutator & outbound sync MUST be rejected while leaveGroup awaits activeElectionStop
      const admitDuringLeave = await rt.admitMember({
        candidateNodeId: 'node-c',
        candidateLabel: 'C',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysC.identityPublicPem,
          agreementPublicPem: keysC.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitDuringLeave.ok).toBe(false);
      if (!admitDuringLeave.ok) {
        expect(admitDuringLeave.reason).toMatch(/transition is in flight/i);
      }

      const forgetDuringLeave = rt.forgetMember('node-b');
      expect(forgetDuringLeave.ok).toBe(false);
      expect(forgetDuringLeave.reason).toMatch(/transition is in flight/i);

      await expect(rt.rotateKeys({ rotateJoinKey: true })).rejects.toThrow(/transition is in flight/i);
      expect(() => rt.renameGroup('Should Fail')).toThrow(/transition is in flight/i);
      expect(() =>
        rt.mutateAuthority({ action: 'issue', kind: 'job', id: 'j1', state: { x: 1 } }),
      ).toThrow(/transition is in flight/i);
      expect(() => rt.sendEnvelope('ping', { x: 1 })).toThrow(/transition is in flight/i);
      expect(() => rt.setReplicatedConfig('automation.blocked', 'v')).toThrow(/transition is in flight/i);
      expect(() => rt.replicateSecret('provider.key', 'placeholder-val')).toThrow(/transition is in flight/i);
      expect(() => rt.sendConfigSnapshot('node-b')).toThrow(/transition is in flight/i);

      // handlePeerAuthenticated MUST NOT send authority delta or config snapshot during transition
      const framesBeforePeerAuth = sentFrames.length;
      peerAuthRef.cb?.('node-b');
      expect(sentFrames.length).toBe(framesBeforePeerAuth);

      // Only election shutdown yield frames (never authority/config/secret/app frames) may be emitted while stopping
      const framesDuringTransition = sentFrames.slice(framesBeforeTransitionOps);
      for (const raw of framesDuringTransition) {
        const parsed = JSON.parse(raw) as { kind?: unknown };
        expect(parsed.kind).toBe('election');
      }

      stopCtrl.release?.();
      stopCtrl.release = null;
      await leavePromise;
      expect(rt.getStatus().inGroup).toBe(false);
    } finally {
      stopCtrl.release?.();
      await rt.dispose();
      db.close();
    }
  });

  test('F-12: WsMeshTransport bounds outbound write buffers and evicts stalled peers cleanly', async () => {
    const fakeWs = makeFakeWs();
    const transport = new WsMeshTransport(() => fakeWs.socket);
    const disconnected: string[] = [];
    transport.onPeerDisconnected((peerId) => disconnected.push(peerId));

    try {
      await transport.connectPeer({ peerId: 'stalled-peer', url: 'ws://127.0.0.1:9999/mesh' });
      expect(transport.outboundConnectionCount()).toBe(1);

      // Simulate a stalled peer whose socket buffer is already nearly full (at MAX_PEER_WRITE_BUFFER_BYTES)
      fakeWs.bufferedAmount = MAX_PEER_WRITE_BUFFER_BYTES;
      transport.send('stalled-peer', JSON.stringify({ kind: 'test.frame', data: 'overflow-trigger' }));

      // Stalled peer MUST be evicted & closed immediately instead of buffering unboundedly
      expect(fakeWs.closed).toBe(true);
      expect(transport.outboundConnectionCount()).toBe(0);
      expect(disconnected).toContain('stalled-peer');
      expect(fakeWs.sent.length).toBe(0);
    } finally {
      transport.close();
    }
  });

  test('F-20: pre-group verifyInboundPeerAuth disconnects non-mesh.auth garbage frames after MAX_AUTH_FAILURES_PER_CONN while deferring genuine mesh.auth', async () => {
    const clock = new FakeClusterClock(1_776_600_000_000);
    const db = openMemDb();
    const store = createEphemeralClusterSecretStore();
    const mesh = new WsMeshTransport(undefined, undefined, { nowFn: () => clock.now() });
    // Pre-group runtime: NOT in any group yet
    const rt = new ClusterGroupRuntime({ db, nodeId: 'node-prejoin', clock, secretStore: store, transport: mesh });

    try {
      const info = mesh.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-prejoin' });

      // 1. Garbage client sending 5 non-mesh.auth frames MUST be closed with code 1008
      const garbageClosed = await new Promise<{ readonly code: number }>((resolve, reject) => {
        const ws = new WebSocket(`${info.url}?peerId=garbage-client`);
        let gotChallenge = false;
        ws.addEventListener('message', () => {
          if (gotChallenge) return;
          gotChallenge = true;
          ws.send('not-valid-json');
          ws.send(JSON.stringify({ kind: 'garbage.frame', payload: 'x' }));
          ws.send(JSON.stringify({ kind: 'mesh.auth', extraBadField: true }));
          ws.send(JSON.stringify({ arbitrary: 123 }));
          ws.send('another-bad-frame');
        });
        ws.addEventListener('close', (ev) => resolve({ code: ev.code }));
        ws.addEventListener('error', () => reject(new Error('unexpected ws error')));
      });
      expect(garbageClosed.code).toBe(1008);

      // 2. Legitimate peer sending genuine pre-join mesh.auth frames (>5) MUST NOT be disconnected (deferClose: true)
      const keysPeer = generateNodeKeyBundle();
      const genuineStayedOpen = await new Promise<boolean>((resolve, reject) => {
        const ws = new WebSocket(`${info.url}?peerId=legit-peer`);
        let closedEarly = false;
        let challengeReceived = false;
        ws.addEventListener('close', () => {
          closedEarly = true;
        });
        ws.addEventListener('error', () => reject(new Error('unexpected ws error')));
        ws.addEventListener('message', (ev) => {
          if (challengeReceived) return;
          const msg = JSON.parse(String(ev.data)) as { kind?: string; challenge?: string };
          if (msg.kind !== 'mesh.challenge' || typeof msg.challenge !== 'string') return;
          challengeReceived = true;
          const unsigned = {
            kind: 'mesh.auth',
            groupId: 'grp_pending',
            nodeId: 'legit-peer',
            targetNodeId: 'node-prejoin',
            challenge: msg.challenge,
            clientChallenge: createHash('sha256').update('c1').digest('base64url').slice(0, 22),
            ts: clock.now(),
          };
          const sig = signWithIdentity(keysPeer.identityPrivatePem, canonicalJson(unsigned));
          const authFrame = JSON.stringify({ ...unsigned, signature: sig });
          for (let i = 0; i < 6; i += 1) {
            ws.send(authFrame);
          }
          // Send a valid mesh.hello afterwards to observe server is still open and replies with mesh.challenge
          ws.send(JSON.stringify({ kind: 'mesh.hello' }));
          const onSecondChallenge = (ev2: MessageEvent) => {
            const msg2 = JSON.parse(String(ev2.data)) as { kind?: string };
            if (msg2.kind === 'mesh.challenge') {
              ws.removeEventListener('message', onSecondChallenge);
              const open = !closedEarly && ws.readyState === WebSocket.OPEN;
              ws.close();
              resolve(open);
            }
          };
          ws.addEventListener('message', onSecondChallenge);
        });
      });
      expect(genuineStayedOpen).toBe(true);
    } finally {
      await rt.dispose();
      mesh.close();
      db.close();
    }
  });
});
