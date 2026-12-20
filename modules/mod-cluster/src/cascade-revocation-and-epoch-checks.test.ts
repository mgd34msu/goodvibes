import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  authorityDigest,
  authorityEntryKey,
  buildSignedAuthorityDelta,
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  ClusterGroupRuntime,
  clusterRoleSurface,
  ClusterService,
  createEphemeralClusterSecretStore,
  detectAuthorityRollbacks,
  FakeClusterClock,
  generateNodeKeyBundle,
  isEffectivelyRevoked,
  issueAuthorityEntry,
  isValidAuthorityEntry,
  MemoryClusterMesh,
  mergeAuthorityDocuments,
  providerSurface,
  revokeAuthorityEntry,
  verifyAndApplyAuthorityDelta,
  WsMeshTransport,
  type AuthorityDocument,
  type AuthorityEntry,
  type ClusterConsumerGate,
  type ClusterSecretStore,
  type ClusterTransport,
  type KeyEpochEntry,
  type WsLikeSocket,
} from './index.ts';

interface ControllableFakeSocket {
  readyState: number;
  closeCount: number;
  readonly sent: string[];
  send(data: string): void;
  close(): void;
  addEventListener(event: 'open' | 'message' | 'close' | 'error', listener: (ev: { readonly data?: unknown }) => void): void;
  emitOpen(): void;
  emitClose(): void;
}

function createControllableFakeSocket(): ControllableFakeSocket {
  const listeners: Record<'open' | 'message' | 'close' | 'error', Array<(ev: { readonly data?: unknown }) => void>> = {
    open: [],
    message: [],
    close: [],
    error: [],
  };
  const sock: ControllableFakeSocket = {
    readyState: 0,
    closeCount: 0,
    sent: [],
    send(data: string) {
      sock.sent.push(data);
    },
    close() {
      sock.closeCount += 1;
      sock.readyState = 3;
    },
    addEventListener(event, listener) {
      listeners[event].push(listener);
    },
    emitOpen() {
      sock.readyState = 1;
      for (const fn of [...listeners.open]) fn({});
    },
    emitClose() {
      sock.readyState = 3;
      for (const fn of [...listeners.close]) fn({});
    },
  };
  return sock;
}

describe('mod-cluster regression suite', () => {
  test('Cascade-revoked authority entries cannot be resurrected locally, via rollback detection, or via CRDT merge re-parenting', () => {
    const keysAlice = generateNodeKeyBundle();
    const keysBob = generateNodeKeyBundle();
    const groupId = 'grp_r9_p1_1';

    let base: AuthorityDocument = { groupId, entries: {} };
    base = issueAuthorityEntry(base, {
      kind: 'member',
      id: 'alice',
      origin: 'alice',
      state: {
        nodeId: 'alice',
        identityPublicPem: keysAlice.identityPublicPem,
        agreementPublicPem: keysAlice.agreementPublicPem,
      },
    });
    base = issueAuthorityEntry(base, {
      kind: 'member',
      id: 'bob',
      origin: 'alice',
      state: {
        nodeId: 'bob',
        identityPublicPem: keysBob.identityPublicPem,
        agreementPublicPem: keysBob.agreementPublicPem,
      },
    });
    base = issueAuthorityEntry(base, {
      kind: 'device-token',
      id: 'tok-1',
      origin: 'alice',
      parentKey: authorityEntryKey('member', 'alice'),
      state: { label: 'laptop' },
    });
    base = issueAuthorityEntry(base, {
      kind: 'push-endpoint',
      id: 'push-1',
      origin: 'alice',
      parentKey: authorityEntryKey('device-token', 'tok-1'),
      state: { topic: 'alerts' },
    });

    // Active entry parentKey immutability: changing parentKey throws; omitting/undefined preserves it
    expect(() =>
      issueAuthorityEntry(base, {
        kind: 'device-token',
        id: 'tok-1',
        origin: 'bob',
        parentKey: authorityEntryKey('member', 'bob'),
        state: { label: 'reparented' },
      }),
    ).toThrow(/parentKey is immutable/i);

    const updatedPreservingParent = issueAuthorityEntry(base, {
      kind: 'device-token',
      id: 'tok-1',
      origin: 'alice',
      parentKey: undefined,
      state: { label: 'laptop-v2' },
    });
    expect(updatedPreservingParent.entries['device-token:tok-1']?.parentKey).toBe('member:alice');

    // Revoke alice -> tok-1 and push-1 are now cascade-revoked
    const revokedDoc = revokeAuthorityEntry(base, {
      kind: 'member',
      id: 'alice',
      origin: 'bob',
      reason: 'compromised',
      at: 1000,
    });
    expect(isEffectivelyRevoked(revokedDoc, 'device-token', 'tok-1')).toBe(true);
    expect(isEffectivelyRevoked(revokedDoc, 'push-endpoint', 'push-1')).toBe(true);

    // Local re-issuance of direct child or grandchild under revoked ancestor MUST throw
    expect(() =>
      issueAuthorityEntry(revokedDoc, {
        kind: 'device-token',
        id: 'tok-1',
        origin: 'bob',
        parentKey: authorityEntryKey('member', 'bob'),
        state: { label: 'resurrected' },
      }),
    ).toThrow(/terminally revoked/i);
    expect(() =>
      issueAuthorityEntry(revokedDoc, {
        kind: 'push-endpoint',
        id: 'push-1',
        origin: 'bob',
        state: { topic: 'resurrected' },
      }),
    ).toThrow(/terminally revoked/i);

    // Issuing a BRAND-NEW child pointing to a directly or transitively revoked ancestor MUST throw
    expect(() =>
      issueAuthorityEntry(revokedDoc, {
        kind: 'device-token',
        id: 'tok-new',
        origin: 'bob',
        parentKey: authorityEntryKey('member', 'alice'),
        state: { label: 'under-revoked-member' },
      }),
    ).toThrow(/revoked parent/i);
    expect(() =>
      issueAuthorityEntry(revokedDoc, {
        kind: 'relay-route',
        id: 'route-new',
        origin: 'bob',
        parentKey: authorityEntryKey('device-token', 'tok-1'),
        state: { hop: 'x' },
      }),
    ).toThrow(/revoked parent/i);

    // Remote re-parenting attack at higher revision (both direct child and 2-hop grandchild, plus dropped parentKey)
    const maliciousReparentedTok: AuthorityEntry = {
      kind: 'device-token',
      id: 'tok-1',
      revision: 99,
      origin: 'bob',
      parentKey: authorityEntryKey('member', 'bob'),
      state: { label: 'hijacked' },
    };
    const maliciousDroppedParentTok: AuthorityEntry = {
      kind: 'device-token',
      id: 'tok-1',
      revision: 100,
      origin: 'bob',
      state: { label: 'detached' },
    };
    const maliciousReparentedPush: AuthorityEntry = {
      kind: 'push-endpoint',
      id: 'push-1',
      revision: 99,
      origin: 'bob',
      parentKey: authorityEntryKey('member', 'bob'),
      state: { topic: 'hijacked' },
    };

    // detectAuthorityRollbacks MUST classify both re-parenting and dropping parentKey on cascade-revoked child as 'resurrection'
    const violations1 = detectAuthorityRollbacks(revokedDoc, [maliciousReparentedTok, maliciousReparentedPush]);
    expect(violations1.map((v) => `${v.key}:${v.reason}`).sort()).toEqual([
      'device-token:tok-1:resurrection',
      'push-endpoint:push-1:resurrection',
    ]);
    const violations2 = detectAuthorityRollbacks(revokedDoc, [maliciousDroppedParentTok]);
    expect(violations2).toEqual([
      {
        key: 'device-token:tok-1',
        localRevision: 1,
        incomingRevision: 100,
        reason: 'resurrection',
      },
    ]);

    // Commutative mergeAuthorityDocuments: both directions MUST retain cascade-revoked entries & match digests
    const remoteDoc: AuthorityDocument = {
      groupId,
      entries: {
        'device-token:tok-1': maliciousReparentedTok,
        'push-endpoint:push-1': maliciousReparentedPush,
      },
    };
    const mergedAB = mergeAuthorityDocuments(revokedDoc, remoteDoc);
    const mergedBA = mergeAuthorityDocuments(remoteDoc, revokedDoc);
    expect(isEffectivelyRevoked(mergedAB, 'device-token', 'tok-1')).toBe(true);
    expect(isEffectivelyRevoked(mergedAB, 'push-endpoint', 'push-1')).toBe(true);
    expect(mergedAB.entries['device-token:tok-1']?.parentKey).toBe('member:alice');
    expect(mergedAB.entries['push-endpoint:push-1']?.parentKey).toBe('device-token:tok-1');
    expect(authorityDigest(mergedAB)).toBe(authorityDigest(mergedBA));

    // 3-way associativity: tombstone (a), original child (b), re-parented higher-rev child (c)
    const docOnlyTombstone: AuthorityDocument = {
      groupId,
      entries: { 'member:alice': revokedDoc.entries['member:alice']! },
    };
    const docOriginalChild: AuthorityDocument = {
      groupId,
      entries: { 'device-token:tok-1': base.entries['device-token:tok-1']! },
    };
    const docReparentedChild: AuthorityDocument = {
      groupId,
      entries: { 'device-token:tok-1': maliciousReparentedTok },
    };
    const leftAssoc = mergeAuthorityDocuments(
      mergeAuthorityDocuments(docOnlyTombstone, docOriginalChild),
      docReparentedChild,
    );
    const rightAssoc = mergeAuthorityDocuments(
      docOnlyTombstone,
      mergeAuthorityDocuments(docOriginalChild, docReparentedChild),
    );
    expect(isEffectivelyRevoked(leftAssoc, 'device-token', 'tok-1')).toBe(true);
    expect(isEffectivelyRevoked(rightAssoc, 'device-token', 'tok-1')).toBe(true);
    expect(authorityDigest(leftAssoc)).toBe(authorityDigest(rightAssoc));

    // verifyAndApplyAuthorityDelta: rejects on rejectRollback:true AND stays revoked even on default CRDT apply
    const signedAttack = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: 'bob',
      senderIdentityPrivatePem: keysBob.identityPrivatePem,
      entries: [maliciousReparentedTok],
    });
    const rejectedRollback = verifyAndApplyAuthorityDelta({
      doc: revokedDoc,
      delta: signedAttack,
      senderKeys: {
        identityPublicPem: keysBob.identityPublicPem,
        agreementPublicPem: keysBob.agreementPublicPem,
      },
      localNodeId: 'bob',
      localAgreementPrivatePem: keysBob.agreementPrivatePem,
      rejectRollback: true,
    });
    expect(rejectedRollback.ok).toBe(false);
    expect(rejectedRollback.reason).toMatch(/resurrection/i);

    const crdtApplied = verifyAndApplyAuthorityDelta({
      doc: revokedDoc,
      delta: signedAttack,
      senderKeys: {
        identityPublicPem: keysBob.identityPublicPem,
        agreementPublicPem: keysBob.agreementPublicPem,
      },
      localNodeId: 'bob',
      localAgreementPrivatePem: keysBob.agreementPrivatePem,
    });
    expect(crdtApplied.ok).toBe(true);
    expect(isEffectivelyRevoked(crdtApplied.doc, 'device-token', 'tok-1')).toBe(true);
    expect(crdtApplied.doc.entries['device-token:tok-1']?.parentKey).toBe('member:alice');
  });

  test('leaveGroup() and createGroup() re-check groupSessionEpoch and disposed across await boundaries', async () => {
    const clock = new FakeClusterClock(1_768_000_000_000);
    const dbHost = new Database(':memory:');
    const dbNode = new Database(':memory:');
    const storeHost = createEphemeralClusterSecretStore();
    const storeNode = createEphemeralClusterSecretStore();
    const host = new ClusterGroupRuntime({ db: dbHost, nodeId: 'host', secretStore: storeHost, clock });
    const node = new ClusterGroupRuntime({ db: dbNode, nodeId: 'node-race', secretStore: storeNode, clock });
    const releaseHolder: { fn: (() => void) | null } = { fn: null };
    const releasePendingStop = (): void => {
      const fn = releaseHolder.fn;
      releaseHolder.fn = null;
      fn?.();
    };

    try {
      const hostGroup = await host.createGroup({ name: 'Replacement Group' });
      const nodeKeysForHost = generateNodeKeyBundle();
      const admission = await host.admitMember({
        candidateNodeId: 'node-race',
        candidateLabel: 'Node Race',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: nodeKeysForHost.identityPublicPem,
          agreementPublicPem: nodeKeysForHost.agreementPublicPem,
        },
        joinKey: hostGroup.joinKey,
      });
      expect(admission.ok).toBe(true);
      if (!admission.ok) throw new Error('expected admission ok');

      // Deferred stop gate so leaveGroup() and createGroup() suspend inside previousElection.stop()
      let stopStarted: (() => void) | null = null;
      const slowGate: ClusterConsumerGate = {
        id: 'slow-stop-gate',
        surface: providerSurface('custom', 'r9-slow-stop'),
        start: async () => {},
        stop: () =>
          new Promise<void>((resolve) => {
            stopStarted?.();
            releaseHolder.fn = resolve;
          }),
      };
      node.registerGate(slowGate);

      await node.createGroup({ name: 'Initial Group' });
      // Advance clock past contestWindow so node holds slowGate and stop() will invoke slowGate.stop()
      clock.advance(10_000);
      await node.waitUntilSettled();
      expect(node.getStatus().elections.find((e) => e.gateId === 'slow-stop-gate')?.state).toBe('holding');

      // 1. leaveGroup() suspended at currentElection.stop() while joinFromAdmissionBundle() joins Replacement Group
      const stopEntered1 = new Promise<void>((resolve) => {
        stopStarted = resolve;
      });
      const leavePromise = node.leaveGroup();
      await stopEntered1;

      const joinedDuringLeave = node.joinFromAdmissionBundle({
        nodeKeys: nodeKeysForHost,
        bundle: admission.bundle,
      });
      expect(joinedDuringLeave.ok).toBe(true);
      expect(node.getStatus().groupId).toBe(hostGroup.groupId);

      // Now let the old election's stop() complete -> leaveGroup() MUST return early without wiping Replacement Group
      releasePendingStop();
      await leavePromise;

      expect(node.getStatus().inGroup).toBe(true);
      expect(node.getStatus().groupId).toBe(hostGroup.groupId);
      expect(node.getStatus().groupName).toBe('Replacement Group');
      expect(storeNode.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)).toBeDefined();

      // 2. createGroup() suspended at deriveJoinVerifier while leaveGroup() runs -> createGroup MUST reject
      const createRace1 = node.createGroup({ name: 'Stale Group After Leave' });
      // Advance nothing; synchronously call leaveGroup() which bumps groupSessionEpoch while deriveJoinVerifier is pending
      const fastLeave = node.leaveGroup();
      await fastLeave;
      await expect(createRace1).rejects.toThrow(/changed during group creation/i);
      expect(node.getStatus().inGroup).toBe(false);

      // 3. createGroup() suspended at previousElection.stop(): concurrent joinFromAdmissionBundle() is blocked
      //    fail-closed while transition is in flight, whereas leaveGroup() supersedes createGroup() so createRace2 rejects.
      await node.createGroup({ name: 'Group Before Second Race' });
      clock.advance(10_000);
      await node.waitUntilSettled();
      expect(node.getStatus().elections.find((e) => e.gateId === 'slow-stop-gate')?.state).toBe('holding');

      const stopEntered2 = new Promise<void>((resolve) => {
        stopStarted = resolve;
      });
      const createRace2 = node.createGroup({ name: 'Stale Group After Stop' });
      await stopEntered2;

      const joinedDuringCreateStop = node.joinFromAdmissionBundle({
        nodeKeys: nodeKeysForHost,
        bundle: admission.bundle,
      });
      expect(joinedDuringCreateStop.ok).toBe(false);
      if (!joinedDuringCreateStop.ok) {
        expect(joinedDuringCreateStop.reason).toMatch(/transition is in flight/i);
      }

      const leaveDuringCreateStop = node.leaveGroup();
      releasePendingStop();
      await expect(createRace2).rejects.toThrow(/changed during group creation/i);
      await leaveDuringCreateStop;
      expect(node.getStatus().inGroup).toBe(false);
    } finally {
      releasePendingStop();
      await host.dispose();
      await node.dispose();
      dbHost.close();
      dbNode.close();
    }
  });

  test('key-epoch validation blocks non-canonical IDs & state.gen mismatch; rotateKeys/forgetMember skip pre-tombstoned epochs', async () => {
    // 1. Strict isValidAuthorityEntry validation for key-epoch (both active & revoked)
    expect(
      isValidAuthorityEntry({
        kind: 'key-epoch',
        id: '0',
        revision: 1,
        origin: 'a',
        state: { gen: 0 },
      }),
    ).toBe(false);
    expect(
      isValidAuthorityEntry({
        kind: 'key-epoch',
        id: '01',
        revision: 1,
        origin: 'a',
        state: { gen: 1 },
      }),
    ).toBe(false);
    expect(
      isValidAuthorityEntry({
        kind: 'key-epoch',
        id: 'epoch-2',
        revision: 1,
        origin: 'a',
        state: {},
      }),
    ).toBe(false);
    expect(
      isValidAuthorityEntry({
        kind: 'key-epoch',
        id: '9007199254740993',
        revision: 1,
        origin: 'a',
        state: {},
      }),
    ).toBe(false);
    expect(
      isValidAuthorityEntry({
        kind: 'key-epoch',
        id: '1',
        revision: 1,
        origin: 'a',
        state: { gen: 999 },
      }),
    ).toBe(false);
    expect(
      isValidAuthorityEntry({
        kind: 'key-epoch',
        id: '1',
        revision: 2,
        origin: 'a',
        state: { gen: 999 },
        revoked: { revokedBy: 'a', reason: 'test', at: 100 },
      }),
    ).toBe(false);
    expect(
      isValidAuthorityEntry({
        kind: 'key-epoch',
        id: '2',
        revision: 1,
        origin: 'a',
        state: { gen: 2 },
      }),
    ).toBe(true);
    expect(
      isValidAuthorityEntry({
        kind: 'key-epoch',
        id: '2',
        revision: 1,
        origin: 'a',
        state: {},
        revoked: { revokedBy: 'a', reason: 'tombstoned', at: 100 },
      }),
    ).toBe(true);

    // 2. Compromised peer injects tombstoned key-epoch:2 & key-epoch:3 -> wire delta rejected fail-closed,
    //    AND persisted pre-tombstoned key-epoch:2 & key-epoch:3 are cleanly skipped by forgetMember & rotateKeys
    const clock = new FakeClusterClock(1_768_000_100_000);
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const storeA = createEphemeralClusterSecretStore();
    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', clock, secretStore: storeA });
    const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', clock });
    let nodeARestarted: ClusterGroupRuntime | null = null;

    try {
      const created = await nodeA.createGroup({ name: 'DoS Proof Group' });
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
      if (!admitB.ok) throw new Error('expected admit ok');
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      // Compromised node-b signs a delta containing unsealed future tombstoned key-epoch:2 and key-epoch:3:
      // R23 defense-in-depth rejects unsealed future key-epoch injection at the wire boundary.
      const poisonEntries: AuthorityEntry[] = [
        {
          kind: 'key-epoch',
          id: '2',
          revision: 1,
          origin: 'node-b',
          state: {},
          revoked: { revokedBy: 'node-b', reason: 'dos-attempt', at: clock.now() },
        },
        {
          kind: 'key-epoch',
          id: '3',
          revision: 1,
          origin: 'node-b',
          state: {},
          revoked: { revokedBy: 'node-b', reason: 'dos-attempt', at: clock.now() },
        },
      ];
      const poisonDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-b',
        senderIdentityPrivatePem: keysB.identityPrivatePem,
        entries: poisonEntries,
      });
      const poisonRes = nodeA.applySignedAuthorityDelta(poisonDelta);
      expect(poisonRes.ok).toBe(false);
      expect(poisonRes.reason).toMatch(/unsealed future key-epoch/i);

      // Malicious delta trying to spoof state.gen !== id MUST be rejected
      const spoofedGenDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-b',
        senderIdentityPrivatePem: keysB.identityPrivatePem,
        entries: [
          {
            kind: 'key-epoch',
            id: '1',
            revision: 5,
            origin: 'node-b',
            state: { gen: 999 },
          },
        ],
      });
      const spoofRes = nodeA.applySignedAuthorityDelta(spoofedGenDelta);
      expect(spoofRes.ok).toBe(false);
      expect(spoofRes.reason).toMatch(/Malformed entry/i);

      // Even if pre-tombstoned key-epoch:2 & key-epoch:3 already exist in persisted authority,
      // honest nodeA forgets compromised node-b: MUST skip tombstoned 2 & 3 and issue generation 4!
      await nodeA.dispose();
      for (const entry of poisonEntries) {
        dbA.query('INSERT OR REPLACE INTO mod_cluster_authority (entry_key, entry_json) VALUES (?, ?)').run(
          authorityEntryKey('key-epoch', entry.id),
          JSON.stringify(entry),
        );
      }
      nodeARestarted = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', clock, secretStore: storeA });

      const evicted = nodeARestarted.forgetMember('node-b', 'evict-poisoner');
      expect(evicted.ok).toBe(true);
      expect(evicted.keyGeneration).toBe(4);
      expect(nodeARestarted.isMemberRevoked('node-b')).toBe(true);
      expect(nodeARestarted.isAuthorityRevoked('key-epoch', '1')).toBe(true);
      expect(nodeARestarted.isAuthorityRevoked('key-epoch', '4')).toBe(false);

      // Next rotateKeys skips any pre-existing epoch as well and cleanly allocates generation 5
      const rotated = await nodeARestarted.rotateKeys({ revokePrevious: true });
      expect(rotated.keyGeneration).toBe(5);
      expect(nodeARestarted.isAuthorityRevoked('key-epoch', '4')).toBe(true);
    } finally {
      await nodeA.dispose();
      if (nodeARestarted) await nodeARestarted.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('Concurrent dispose() awaits in-flight election stop before detaching transport & blocks post-dispose socket resurrection', async () => {
    const clock = new FakeClusterClock(1_768_000_200_000);
    const db = new Database(':memory:');
    const sentFrames: string[] = [];
    let unsubscribed = false;

    const recordingTransport: ClusterTransport = {
      send(_peerId, rawEnvelope) {
        sentFrames.push(rawEnvelope);
      },
      onMessage() {
        return () => {
          unsubscribed = true;
        };
      },
      close() {},
    };

    const rt = new ClusterGroupRuntime({ db, nodeId: 'node-dispose', clock, transport: recordingTransport });
    const dbSvc = new Database(':memory:');
    const svc = new ClusterService(dbSvc, { nodeId: 'svc-dispose', clock });

    try {
      let stopStarted: (() => void) | null = null;
      let releaseStop: (() => void) | null = null;
      rt.registerGate({
        id: 'drain-gate',
        surface: providerSurface('custom', 'r9-drain-gate'),
        start: async () => {},
        stop: () =>
          new Promise<void>((resolve) => {
            stopStarted?.();
            releaseStop = resolve;
          }),
      });

      await rt.createGroup({ name: 'Dispose Race Group' });
      clock.advance(10_000);
      await rt.waitUntilSettled();
      expect(rt.getStatus().elections.find((e) => e.gateId === 'drain-gate')?.state).toBe('holding');

      const stopEntered = new Promise<void>((resolve) => {
        stopStarted = resolve;
      });
      const leavePromise = rt.leaveGroup();
      await stopEntered;

      // Now call dispose() twice concurrently while leaveGroup()'s election stop is still in-flight
      const framesBeforeDispose = sentFrames.length;
      let dispose1Resolved = false;
      let dispose2Resolved = false;
      const dispose1 = rt.dispose().then(() => {
        dispose1Resolved = true;
      });
      const dispose2 = rt.dispose().then(() => {
        dispose2Resolved = true;
      });
      expect(unsubscribed).toBe(true);

      // Flush microtasks: neither dispose() promise may resolve until slow gate stop finishes
      await Promise.resolve();
      await Promise.resolve();
      expect(dispose1Resolved).toBe(false);
      expect(dispose2Resolved).toBe(false);

      // Release slow gate stop: shutdown yield frame MUST be sent while transport is still attached!
      releaseStop!();
      releaseStop = null;
      await Promise.all([leavePromise, dispose1, dispose2]);
      expect(dispose1Resolved).toBe(true);
      expect(dispose2Resolved).toBe(true);
      expect(sentFrames.length).toBeGreaterThan(framesBeforeDispose);

      // Post-dispose attachTransport MUST throw
      expect(() => rt.attachTransport(recordingTransport)).toThrow(/disposed/i);

      // ClusterService memoized dispose + post-dispose listenMesh/connectMeshPeer refusal
      await Promise.all([svc.dispose(), svc.dispose()]);
      expect(() => svc.listenMesh({ host: '127.0.0.1', port: 0 })).toThrow(/disposed/i);
      await expect(
        svc.connectMeshPeer({ peerId: 'peer-z', url: 'ws://127.0.0.1:9999/mesh' }),
      ).rejects.toThrow(/disposed/i);
      expect(svc.getMeshStatus().listening).toBeNull();
    } finally {
      await rt.dispose();
      await svc.dispose();
      db.close();
      dbSvc.close();
    }
  });

  test('Evicted local node revokes persisted keyring epochs on restart & rejects symmetric envelopes in handleIncomingRaw()', async () => {
    const clock = new FakeClusterClock(1_768_000_300_000);
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();
    const mesh = new MemoryClusterMesh();

    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', secretStore: storeA, clock, transport: mesh.attach('node-a') });
    let nodeB: ClusterGroupRuntime | null = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      secretStore: storeB,
      clock,
      transport: mesh.attach('node-b'),
    });
    let restartedB: ClusterGroupRuntime | null = null;

    try {
      const created = await nodeA.createGroup({ name: 'Evicted Restart Group' });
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
      if (!admitB.ok) throw new Error('expected admit ok');
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      // Snapshot unrevoked gen-1 material before eviction to simulate crash between persistAuthority() and persistMaterial()
      const staleUnrevokedMaterialRaw = storeB.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!;
      expect(staleUnrevokedMaterialRaw).toBeDefined();

      // Seal a valid gen-1 config envelope from node-a BEFORE forgetting node-b
      const validGen1Envelope = nodeA.sendEnvelope('config.delta', {
        entries: {
          'models.default': {
            path: 'models.default',
            revision: 1,
            origin: 'node-a',
            deleted: false,
            value: 'should-not-apply-after-eviction',
            updatedAt: clock.now(),
          },
        },
      });

      // Forget node-b (broadcasts signed eviction delta to node-b)
      const forgetRes = nodeA.forgetMember('node-b', 'evicted');
      expect(forgetRes.ok).toBe(true);
      expect(nodeB.isMemberRevoked('node-b')).toBe(true);

      await nodeB.dispose();
      nodeB = null;

      // Simulate stale unrevoked keyEpochs left in secretStore while SQLite authority already has member:node-b revoked
      storeB.set(CLUSTER_GROUP_MATERIAL_SECRET_KEY, staleUnrevokedMaterialRaw, 'daemon-needed');

      // Restart node-b from SQLite + stale secretStore
      const deliveredEnvelopes: unknown[] = [];
      let rawHandler: ((fromPeerId: string, raw: string) => void) | null = null;
      const directTransport: ClusterTransport = {
        send() {},
        onMessage(handler) {
          rawHandler = handler;
          return () => {
            rawHandler = null;
          };
        },
        close() {},
      };
      restartedB = new ClusterGroupRuntime({
        db: dbB,
        nodeId: 'node-b',
        secretStore: storeB,
        clock,
        transport: directTransport,
      });
      restartedB.onEnvelope((env) => deliveredEnvelopes.push(env));

      // On restart, revoked local node MUST have revoked all persisted keyEpochs in secretStore and released roles
      expect(restartedB.isMemberRevoked('node-b')).toBe(true);
      const persistedAfterRestart = JSON.parse(
        storeB.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!,
      ) as { readonly keyEpochs: readonly KeyEpochEntry[] };
      expect(persistedAfterRestart.keyEpochs.length).toBeGreaterThan(0);
      expect(persistedAfterRestart.keyEpochs.every((epoch) => epoch.revoked === true)).toBe(true);
      expect(() => restartedB!.sendEnvelope('custom.ping', { ok: true })).toThrow();
      expect(restartedB.roles.holds('payments')).toBe(false);

      // Even if a symmetric envelope arrives directly in handleIncomingRaw, it MUST be rejected BEFORE verification
      const beforeTelemetry = restartedB.getTelemetry();
      rawHandler!('node-a', JSON.stringify(validGen1Envelope));
      const afterTelemetry = restartedB.getTelemetry();
      expect(afterTelemetry.rejectedFrames).toBe(beforeTelemetry.rejectedFrames + 1);
      expect(afterTelemetry.acceptedFrames).toBe(beforeTelemetry.acceptedFrames);
      expect(afterTelemetry.lastRejectionReason).toMatch(/revoked from the cluster group/i);
      expect(deliveredEnvelopes).toHaveLength(0);
      expect(restartedB.getConfigReplica().entries['models.default']).toBeUndefined();
    } finally {
      await nodeA.dispose();
      if (nodeB) await nodeB.dispose();
      if (restartedB) await restartedB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('config.secret handler calls secretStore.set() BEFORE persistSecretRevision() so transient store failures allow retry', async () => {
    const clock = new FakeClusterClock(1_768_000_400_000);
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const storeA = createEphemeralClusterSecretStore();

    const backingB = new Map<string, string>();
    let failOnceForKey: string | null = 'provider.demo.apiKey';
    const flakyStoreB: ClusterSecretStore = {
      get: (key) => backingB.get(key) ?? null,
      set: (key, value) => {
        if (failOnceForKey === key) {
          failOnceForKey = null;
          throw new Error('Simulated transient secret store write failure');
        }
        backingB.set(key, value);
      },
      delete: (key) => backingB.delete(key),
    };

    const capturedFrames: string[] = [];
    let deliverToB: ((fromPeerId: string, raw: string) => void) | null = null;
    const transportA: ClusterTransport = {
      send(_peerId, raw) {
        capturedFrames.push(raw);
        deliverToB?.('node-a', raw);
      },
      onMessage() {
        return () => {};
      },
      close() {},
    };
    const transportB: ClusterTransport = {
      send() {},
      onMessage(handler) {
        deliverToB = handler;
        return () => {
          deliverToB = null;
        };
      },
      close() {},
    };

    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', secretStore: storeA, clock, transport: transportA });
    const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', secretStore: flakyStoreB, clock, transport: transportB });

    try {
      const created = await nodeA.createGroup({ name: 'Secret Store Order Group' });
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
      if (!admitB.ok) throw new Error('expected admit ok');
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      // Replicate a secret; first delivery fails inside flakyStoreB.set()
      capturedFrames.length = 0;
      const bundle = nodeA.replicateSecret('provider.demo.apiKey', 'placeholder-demo-secret-v1');
      expect(capturedFrames.length).toBe(1);
      expect(flakyStoreB.get('provider.demo.apiKey')).toBeNull();
      expect(nodeB.getTelemetry().lastRejectionReason).toMatch(/transient secret store write failure/i);

      // Revision MUST NOT have been persisted into SQLite when secretStore.set() failed
      const persistedRowAfterFailure = dbB
        .query<{ revision: number }, [string]>('SELECT revision FROM mod_cluster_secret_revisions WHERE secret_key = ?')
        .get('provider.demo.apiKey');
      expect(persistedRowAfterFailure).toBeNull();

      // Re-deliver the same bundle revision (fresh wire envelope to avoid replay-nonce dedup) -> MUST succeed now!
      const retryEnv = nodeA.sendEnvelope('config.secret', bundle);
      expect(retryEnv.kind).toBe('config.secret');
      expect(flakyStoreB.get('provider.demo.apiKey')).toBe('placeholder-demo-secret-v1');

      const persistedRowAfterRetry = dbB
        .query<{ revision: number }, [string]>('SELECT revision FROM mod_cluster_secret_revisions WHERE secret_key = ?')
        .get('provider.demo.apiKey');
      expect(persistedRowAfterRetry?.revision).toBe(bundle.revision);

      // A third delivery at the same revision is now rejected as a downgrade
      const beforeReject = nodeB.getTelemetry().rejectedFrames;
      nodeA.sendEnvelope('config.secret', bundle);
      expect(nodeB.getTelemetry().rejectedFrames).toBe(beforeReject + 1);
      expect(nodeB.getTelemetry().lastRejectionReason).toMatch(/downgrade rejected/i);
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('ClusterGroupRuntime.registerGate() rejects built-in & duplicate surfaces before mutating extraGates', async () => {
    const clock = new FakeClusterClock(1_768_000_500_000);
    const db = new Database(':memory:');
    const rt = new ClusterGroupRuntime({ db, nodeId: 'node-gates', clock });

    try {
      const customSurface = providerSurface('custom', 'r9-unique-gate');
      const gate1: ClusterConsumerGate = {
        id: 'custom-1',
        surface: customSurface,
        start: async () => {},
        stop: async () => {},
      };

      // Pre-group: built-in role surface collision MUST throw and NOT pollute extraGates
      expect(() =>
        rt.registerGate({
          id: 'dup-payments',
          surface: clusterRoleSurface('payments'),
          start: async () => {},
          stop: async () => {},
        }),
      ).toThrow(/Duplicate cluster gate/i);

      // Pre-group: register custom gate once, duplicate second time MUST throw
      const sid = rt.registerGate(gate1);
      expect(sid).toHaveLength(32);
      expect(() =>
        rt.registerGate({
          id: 'custom-1-dup',
          surface: customSurface,
          start: async () => {},
          stop: async () => {},
        }),
      ).toThrow(/Duplicate cluster gate/i);

      // Creating a group initializes election with extraGates -> MUST succeed cleanly (no poisoned duplicates!)
      await rt.createGroup({ name: 'Gate Group 1' });
      expect(rt.getStatus().elections.some((e) => e.gateId === 'custom-1')).toBe(true);

      // Active-group: duplicate built-in and duplicate extra gate MUST throw without poisoning extraGates
      expect(() =>
        rt.registerGate({
          id: 'dup-checkin',
          surface: clusterRoleSurface('checkin'),
          start: async () => {},
          stop: async () => {},
        }),
      ).toThrow(/Duplicate cluster gate/i);
      expect(() =>
        rt.registerGate({
          id: 'custom-1-dup-active',
          surface: customSurface,
          start: async () => {},
          stop: async () => {},
        }),
      ).toThrow(/Duplicate cluster gate/i);

      // Re-initializing election in a new group MUST still succeed cleanly
      await rt.createGroup({ name: 'Gate Group 2' });
      expect(rt.getStatus().elections.some((e) => e.gateId === 'custom-1')).toBe(true);
    } finally {
      await rt.dispose();
      db.close();
    }
  });

  test('WsMeshTransport.connectPeer() open handler rejects and closes superseded or disconnected sockets', async () => {
    const createdSockets: ControllableFakeSocket[] = [];
    const mesh = new WsMeshTransport(
      () => {
        const sock = createControllableFakeSocket();
        createdSockets.push(sock);
        return sock as WsLikeSocket;
      },
      async () => [{ address: '127.0.0.1', family: 4 }],
    );

    try {
      // 1. Concurrent connectPeer supersedes ws1 with ws2; stale ws1 open event MUST close ws1 & reject p1 without affecting ws2
      const p1 = mesh.connectPeer({ peerId: 'peer-x', url: 'ws://127.0.0.1:19991/mesh' });
      await Promise.resolve();
      expect(createdSockets).toHaveLength(1);
      const ws1 = createdSockets[0]!;

      const p2 = mesh.connectPeer({ peerId: 'peer-x', url: 'ws://127.0.0.1:19991/mesh' });
      await Promise.resolve();
      expect(createdSockets).toHaveLength(2);
      const ws2 = createdSockets[1]!;

      // Stale ws1 fires 'open' after ws2 took ownership
      ws1.emitOpen();
      await expect(p1).rejects.toThrow(/superseded or disconnected/i);
      expect(ws1.closeCount).toBeGreaterThanOrEqual(2);
      expect(ws1.readyState).toBe(3);

      // Active ws2 fires 'open' -> p2 resolves and peer-x is connected
      ws2.emitOpen();
      await p2;
      expect(mesh.connectedPeerIds()).toContain('peer-x');

      // 2. disconnectPeer() before open fires -> stale open MUST close socket and reject p3
      const p3 = mesh.connectPeer({ peerId: 'peer-y', url: 'ws://127.0.0.1:19992/mesh' });
      await Promise.resolve();
      expect(createdSockets).toHaveLength(3);
      const ws3 = createdSockets[2]!;

      mesh.disconnectPeer('peer-y');
      ws3.emitOpen();
      await expect(p3).rejects.toThrow(/superseded or disconnected/i);
      expect(ws3.readyState).toBe(3);
      expect(mesh.connectedPeerIds()).not.toContain('peer-y');
    } finally {
      mesh.dispose();
    }
  });
});
