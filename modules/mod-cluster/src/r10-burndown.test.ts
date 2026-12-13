import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  authorityDigest,
  authorityEntryKey,
  buildSignedAuthorityDelta,
  classifyConfigPath,
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  ClusterGroupRuntime,
  ClusterService,
  collectEntryParentKeys,
  compactAuthority,
  createClusterModule,
  createEphemeralClusterSecretStore,
  deriveJoinVerifier,
  detectAuthorityRollbacks,
  FakeClusterClock,
  filterConfigForReplication,
  generateNodeKeyBundle,
  isEffectivelyRevoked,
  isLogicalMemberActive,
  isValidAuthorityEntry,
  issueAuthorityEntry,
  MAX_ENVELOPE_BYTES,
  MAX_WIRE_FRAME_BYTES,
  MemoryClusterMesh,
  mergeAuthorityDocuments,
  mergeAuthorityEntry,
  providerSurface,
  revokeAuthorityEntry,
  selectAuthoritativeMemberSlot,
  verifyAndApplyAuthorityDelta,
  WsMeshTransport,
  type AuthorityDocument,
  type AuthorityEntry,
  type ClusterConsumerGate,
} from './index.ts';

function waitForCondition(
  predicate: () => boolean,
  onTick?: () => void,
  maxTicks = 200,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let ticks = 0;
    const check = (): void => {
      onTick?.();
      if (predicate()) {
        resolve();
        return;
      }
      ticks += 1;
      if (ticks >= maxTicks) {
        reject(new Error('Condition was not met within expected event-loop turns'));
        return;
      }
      setImmediate(check);
    };
    setImmediate(check);
  });
}

describe('mod-cluster Milestone J R10 Burn-Down regression suite', () => {
  test('[P1-1] Authority CRDT grow-only parentKeys union guarantees commutativity, 3-way associativity, no lower-rev rollback, compaction safety, Zod wire preservation, and single-delta rollback detection', async () => {
    const keysAlice = generateNodeKeyBundle();
    const keysBob = generateNodeKeyBundle();
    const keysCarol = generateNodeKeyBundle();
    const groupId = 'grp_r10_p1_1';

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
      kind: 'member',
      id: 'carol',
      origin: 'alice',
      state: {
        nodeId: 'carol',
        identityPublicPem: keysCarol.identityPublicPem,
        agreementPublicPem: keysCarol.agreementPublicPem,
      },
    });

    // 1. Lower revision with competing parentKey MUST NOT roll back higher revision or state
    const entryRev1Alice: AuthorityEntry = {
      kind: 'device-token',
      id: 'tok-1',
      revision: 1,
      origin: 'alice',
      parentKey: 'member:alice',
      state: { label: 'v1-alice' },
    };
    const entryRev5Bob: AuthorityEntry = {
      kind: 'device-token',
      id: 'tok-1',
      revision: 5,
      origin: 'bob',
      parentKey: 'member:bob',
      state: { label: 'v5-bob' },
    };
    const entryRev9Carol: AuthorityEntry = {
      kind: 'device-token',
      id: 'tok-1',
      revision: 9,
      origin: 'carol',
      parentKey: 'member:carol',
      state: { label: 'v9-carol' },
    };

    const mergedAB = mergeAuthorityEntry(entryRev1Alice, entryRev5Bob);
    const mergedBA = mergeAuthorityEntry(entryRev5Bob, entryRev1Alice);
    expect(mergedAB).toEqual(mergedBA);
    // Higher revision & state preserved (NO rollback to rev 1!)
    expect(mergedAB.revision).toBe(5);
    expect(mergedAB.origin).toBe('bob');
    expect(mergedAB.state).toEqual({ label: 'v5-bob' });
    // Grow-only union preserves BOTH parents sorted deterministically
    expect(mergedAB.parentKey).toBe('member:alice');
    expect(mergedAB.parentKeys).toEqual(['member:alice', 'member:bob']);
    expect(collectEntryParentKeys(mergedAB)).toEqual(['member:alice', 'member:bob']);
    // Idempotence
    expect(mergeAuthorityEntry(mergedAB, mergedAB)).toEqual(mergedAB);

    // 2. 3-way associativity across ALL 6 merge permutations, with middle parent (`member:bob`) revoked!
    const docA: AuthorityDocument = {
      groupId,
      entries: {
        'member:alice': base.entries['member:alice']!,
        'device-token:tok-1': entryRev1Alice,
      },
    };
    const docB: AuthorityDocument = {
      groupId,
      entries: {
        'member:bob': revokeAuthorityEntry(base, {
          kind: 'member',
          id: 'bob',
          origin: 'alice',
          reason: 'compromised',
          at: 1000,
        }).entries['member:bob']!,
        'device-token:tok-1': entryRev5Bob,
      },
    };
    const docC: AuthorityDocument = {
      groupId,
      entries: {
        'member:carol': base.entries['member:carol']!,
        'device-token:tok-1': entryRev9Carol,
      },
    };

    const leftAssoc = mergeAuthorityDocuments(mergeAuthorityDocuments(docA, docB), docC);
    const rightAssoc = mergeAuthorityDocuments(docA, mergeAuthorityDocuments(docB, docC));
    const permCAB = mergeAuthorityDocuments(mergeAuthorityDocuments(docC, docA), docB);
    const permCBA = mergeAuthorityDocuments(mergeAuthorityDocuments(docC, docB), docA);
    const permBAC = mergeAuthorityDocuments(mergeAuthorityDocuments(docB, docA), docC);
    const permACB = mergeAuthorityDocuments(mergeAuthorityDocuments(docA, docC), docB);

    const expectedDigest = authorityDigest(leftAssoc);
    expect(authorityDigest(rightAssoc)).toBe(expectedDigest);
    expect(authorityDigest(permCAB)).toBe(expectedDigest);
    expect(authorityDigest(permCBA)).toBe(expectedDigest);
    expect(authorityDigest(permBAC)).toBe(expectedDigest);
    expect(authorityDigest(permACB)).toBe(expectedDigest);

    // Merged entry keeps highest revision (9) AND cascade-revokes via non-primary parent `member:bob`!
    const finalTok = leftAssoc.entries['device-token:tok-1']!;
    expect(finalTok.revision).toBe(9);
    expect(finalTok.state).toEqual({ label: 'v9-carol' });
    expect(finalTok.parentKey).toBe('member:alice');
    expect(finalTok.parentKeys).toEqual(['member:alice', 'member:bob', 'member:carol']);
    expect(isEffectivelyRevoked(leftAssoc, 'device-token', 'tok-1')).toBe(true);

    // 3. issueAuthorityEntry rejects re-issuing under any revoked parent in parentKeys, preserves parentKeys on active update
    expect(() =>
      issueAuthorityEntry(leftAssoc, {
        kind: 'device-token',
        id: 'tok-1',
        origin: 'carol',
        state: { label: 'resurrect' },
      }),
    ).toThrow(/terminally revoked/i);

    const activeMultiParentDoc = mergeAuthorityDocuments(
      { groupId, entries: { ...base.entries, 'device-token:tok-1': entryRev1Alice } },
      { groupId, entries: { 'device-token:tok-1': entryRev5Bob } },
    );
    const updatedActive = issueAuthorityEntry(activeMultiParentDoc, {
      kind: 'device-token',
      id: 'tok-1',
      origin: 'bob',
      state: { label: 'v6-bob' },
    });
    expect(updatedActive.entries['device-token:tok-1']?.revision).toBe(6);
    expect(updatedActive.entries['device-token:tok-1']?.parentKey).toBe('member:alice');
    expect(updatedActive.entries['device-token:tok-1']?.parentKeys).toEqual(['member:alice', 'member:bob']);
    expect(() =>
      issueAuthorityEntry(activeMultiParentDoc, {
        kind: 'device-token',
        id: 'tok-1',
        origin: 'bob',
        parentKey: 'member:carol',
        state: { label: 'illegal-reparent' },
      }),
    ).toThrow(/parentKey is immutable/i);

    // 4. compactAuthority preserves ALL revoked ancestors referenced via `parentKeys` (even secondary non-member parent!)
    let compactDoc: AuthorityDocument = { groupId, entries: { ...base.entries } };
    compactDoc = issueAuthorityEntry(compactDoc, {
      kind: 'device-token',
      id: 'parent-a',
      origin: 'alice',
      state: { label: 'a' },
    });
    compactDoc = issueAuthorityEntry(compactDoc, {
      kind: 'device-token',
      id: 'parent-b',
      origin: 'bob',
      state: { label: 'b' },
    });
    compactDoc = revokeAuthorityEntry(compactDoc, {
      kind: 'device-token',
      id: 'parent-b',
      origin: 'bob',
      reason: 'expired',
      at: 100,
    });
    const childWithTwoParents: AuthorityEntry = {
      kind: 'push-endpoint',
      id: 'push-multi',
      revision: 2,
      origin: 'alice',
      parentKey: 'device-token:parent-a',
      parentKeys: ['device-token:parent-a', 'device-token:parent-b'],
      state: { topic: 'alerts' },
    };
    compactDoc = {
      groupId,
      entries: {
        ...compactDoc.entries,
        'push-endpoint:push-multi': childWithTwoParents,
      },
    };
    const compacted = compactAuthority(compactDoc, 1000, 999_999);
    expect(compacted.entries['device-token:parent-b']).toBeDefined();
    expect(isEffectivelyRevoked(compacted, 'push-endpoint', 'push-multi')).toBe(true);

    // 5. isValidAuthorityEntry validation for parentKeys
    expect(isValidAuthorityEntry(childWithTwoParents)).toBe(true);
    expect(isValidAuthorityEntry({ ...childWithTwoParents, parentKeys: 'not-an-array' })).toBe(false);
    expect(isValidAuthorityEntry({ ...childWithTwoParents, parentKeys: ['member:alice', ''] })).toBe(false);

    // 6. detectAuthorityRollbacks: single delta containing BOTH `member:alice` revoked AND `device-token:tok-1`
    //    re-parented to `member:bob` at rev 99 MUST flag 'resurrection'; pre-revocation parentKey mutation/drop flags 'parent-mutation'
    const localActive: AuthorityDocument = {
      groupId,
      entries: {
        ...base.entries,
        'device-token:tok-1': entryRev1Alice,
      },
    };
    const aliceTombstone = revokeAuthorityEntry(localActive, {
      kind: 'member',
      id: 'alice',
      origin: 'bob',
      reason: 'evicted',
      at: 5000,
    }).entries['member:alice']!;
    const reparentedRev99: AuthorityEntry = {
      kind: 'device-token',
      id: 'tok-1',
      revision: 99,
      origin: 'bob',
      parentKey: 'member:bob',
      state: { label: 'escaped' },
    };
    const droppedParentRev99: AuthorityEntry = {
      kind: 'device-token',
      id: 'tok-1',
      revision: 99,
      origin: 'bob',
      state: { label: 'detached' },
    };

    const singleDeltaViolations = detectAuthorityRollbacks(localActive, [aliceTombstone, reparentedRev99]);
    expect(singleDeltaViolations).toEqual([
      {
        key: 'device-token:tok-1',
        localRevision: 1,
        incomingRevision: 99,
        reason: 'resurrection',
      },
    ]);

    const preRevocationMutation = detectAuthorityRollbacks(localActive, [reparentedRev99]);
    expect(preRevocationMutation).toEqual([
      {
        key: 'device-token:tok-1',
        localRevision: 1,
        incomingRevision: 99,
        reason: 'parent-mutation',
      },
    ]);

    const preRevocationDrop = detectAuthorityRollbacks(localActive, [droppedParentRev99]);
    expect(preRevocationDrop).toEqual([
      {
        key: 'device-token:tok-1',
        localRevision: 1,
        incomingRevision: 99,
        reason: 'parent-mutation',
      },
    ]);

    // 7. Zod `AuthorityEntrySchema` in `index.ts` preserves `parentKeys` over `cluster.group.join` RPC
    const dbHost = new Database(':memory:');
    const dbJoiner = new Database(':memory:');
    const storeHost = createEphemeralClusterSecretStore();
    const storeJoiner = createEphemeralClusterSecretStore();
    const clock = new FakeClusterClock(1_769_000_000_000);
    const joinerSvcBox: { current: ClusterService | null } = { current: null };
    const host = new ClusterGroupRuntime({ db: dbHost, nodeId: 'host', secretStore: storeHost, clock });
    try {
      const created = await host.createGroup({ name: 'ParentKeys RPC Group' });
      const joinerKeys = generateNodeKeyBundle();
      const admitted = await host.admitMember({
        candidateNodeId: 'joiner',
        candidateLabel: 'Joiner',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: joinerKeys.identityPublicPem,
          agreementPublicPem: joinerKeys.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitted.ok).toBe(true);
      if (!admitted.ok) throw new Error('expected admission');

      // Attach a multi-parent authority entry into a freshly signed admission delta from host
      const hostDoc = host.getAuthorityDocument()!;
      const multiParentEntry: AuthorityEntry = {
        kind: 'device-token',
        id: 'rpc-tok-1',
        revision: 2,
        origin: 'host',
        parentKey: 'member:host',
        parentKeys: ['member:host', 'member:joiner'],
        state: { label: 'multi-parent' },
      };
      const hostMaterialRaw = storeHost.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!;
      const hostMaterial = JSON.parse(hostMaterialRaw) as {
        nodeKeys: { identityPrivatePem: string };
        keyEpochs: Array<{ gen: number; keyBase64Url: string }>;
        joinVerifier: string;
      };
      const deltaWithMultiParent = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'host',
        senderIdentityPrivatePem: hostMaterial.nodeKeys.identityPrivatePem,
        entries: [...Object.values(hostDoc.entries), multiParentEntry],
        currentKeyEpoch: {
          gen: hostMaterial.keyEpochs[0]!.gen,
          keyBase64Url: hostMaterial.keyEpochs[0]!.keyBase64Url,
          joinVerifier: hostMaterial.joinVerifier,
        },
        activeMembers: [
          { nodeId: 'host', agreementPublicPem: admitted.bundle.senderPublicKeys.agreementPublicPem },
          { nodeId: 'joiner', agreementPublicPem: joinerKeys.agreementPublicPem },
        ],
      });

      const mod = createClusterModule(dbJoiner, {
        nodeId: 'joiner',
        secretStore: storeJoiner,
        clock,
        onServiceReady: (s) => {
          joinerSvcBox.current = s;
        },
      });
      const rpcs = new Map<
        string,
        {
          inputSchema: { parse(v: unknown): unknown };
          handler: (p: unknown) => Promise<unknown>;
        }
      >();
      mod.setup({
        registerRpc(def: {
          method: string;
          inputSchema: { parse(v: unknown): unknown };
          handler: (p: unknown) => Promise<unknown>;
        }) {
          rpcs.set(def.method, def);
        },
      } as never);
      const joinRpc = rpcs.get('cluster.group.join')!;
      const parsedInput = joinRpc.inputSchema.parse({
        nodeKeys: joinerKeys,
        bundle: {
          ...admitted.bundle,
          authorityDelta: deltaWithMultiParent,
        },
      });
      const joinRes = (await joinRpc.handler(parsedInput)) as { ok: boolean };
      expect(joinRes.ok).toBe(true);
      const joinedEntry = joinerSvcBox.current!.group.getAuthorityDocument()?.entries['device-token:rpc-tok-1'];
      expect(joinedEntry?.parentKey).toBe('member:host');
      expect(joinedEntry?.parentKeys).toEqual(['member:host', 'member:joiner']);
    } finally {
      await host.dispose();
      await joinerSvcBox.current?.dispose();
      dbHost.close();
      dbJoiner.close();
    }
  });

  test('[P1-2] Concurrent leaveGroup(), createGroup(), and waitUntilSettled() fully await in-flight activeElectionStop', async () => {
    const clock = new FakeClusterClock(1_769_100_000_000);
    const db = new Database(':memory:');
    const store = createEphemeralClusterSecretStore();
    const runtime = new ClusterGroupRuntime({ db, nodeId: 'node-stop', secretStore: store, clock });

    const stopControl: {
      blockStops: boolean;
      entered: (() => void) | null;
      release: (() => void) | null;
    } = { blockStops: true, entered: null, release: null };
    let stopCompleted = false;
    let startCalls = 0;
    let startCalledWhileStopPending = false;

    const slowGate: ClusterConsumerGate = {
      id: 'r10-slow-stop-gate',
      surface: providerSurface('custom', 'r10-slow-stop'),
      start: async () => {
        startCalls += 1;
        if (!stopCompleted && stopControl.release !== null) {
          startCalledWhileStopPending = true;
        }
      },
      stop: () => {
        if (!stopControl.blockStops) return Promise.resolve();
        return new Promise<void>((resolve) => {
          stopCompleted = false;
          stopControl.entered?.();
          stopControl.release = () => {
            stopCompleted = true;
            resolve();
          };
        });
      },
    };

    try {
      runtime.registerGate(slowGate);
      await runtime.createGroup({ name: 'Group One' });
      clock.advance(10_000);
      await runtime.waitUntilSettled();
      expect(startCalls).toBe(1);

      // 1. First leaveGroup() starts stopping the election (now election === null, activeElectionStop !== null)
      const stopEntered1 = new Promise<void>((resolve) => {
        stopControl.entered = resolve;
      });
      const leave1 = runtime.leaveGroup();
      await stopEntered1;

      // Second concurrent leaveGroup() MUST NOT clear group material/SQLite before activeElectionStop settles!
      let leave2Resolved = false;
      const leave2 = runtime.leaveGroup().then(() => {
        leave2Resolved = true;
      });
      // Also test waitUntilSettled() awaits activeElectionStop
      let settledResolved = false;
      const settledPromise = runtime.waitUntilSettled().then(() => {
        settledResolved = true;
      });

      // Flush several microtask/setImmediate turns while stop is still held
      await new Promise<void>((r) => setImmediate(r));
      await new Promise<void>((r) => setImmediate(r));
      expect(leave2Resolved).toBe(false);
      expect(settledResolved).toBe(false);
      expect(runtime.getStatus().inGroup).toBe(true);
      expect(store.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)).not.toBeNull();

      // Release slowGate.stop() -> both leave promises and waitUntilSettled() complete cleanly
      stopControl.release!();
      stopControl.release = null;
      await Promise.all([leave1, leave2, settledPromise]);
      expect(leave2Resolved).toBe(true);
      expect(settledResolved).toBe(true);
      expect(runtime.getStatus().inGroup).toBe(false);
      expect(store.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)).toBeNull();

      // 2. Concurrent createGroup() while activeElectionStop is in flight MUST await stop BEFORE committing & initElection()
      await runtime.createGroup({ name: 'Group Two' });
      clock.advance(10_000);
      await runtime.waitUntilSettled();
      expect(startCalls).toBe(2);

      const stopEntered2 = new Promise<void>((resolve) => {
        stopControl.entered = resolve;
      });
      const leaveBeforeCreate = runtime.leaveGroup();
      await stopEntered2;

      let createResolved = false;
      const createWhileStopping = runtime.createGroup({ name: 'Group Three' }).then((res) => {
        createResolved = true;
        return res;
      });

      // Perform two sequential scrypt derivations so createGroup's single deriveJoinVerifier completes
      // and createGroup is guaranteed to be parked on `while (this.activeElectionStop)`!
      await deriveJoinVerifier('probe-1', 'grp_probe_1');
      await deriveJoinVerifier('probe-2', 'grp_probe_2');
      await new Promise<void>((r) => setImmediate(r));
      expect(createResolved).toBe(false);
      expect(runtime.getStatus().groupName).toBe('Group Two');

      // Now release old election stop -> leaveBeforeCreate sees bumped epoch and exits; createGroup commits Group Three!
      stopControl.release!();
      stopControl.release = null;
      const [_, createdThree] = await Promise.all([leaveBeforeCreate, createWhileStopping]);
      expect(createdThree.name).toBe('Group Three');
      expect(runtime.getStatus().inGroup).toBe(true);
      expect(runtime.getStatus().groupName).toBe('Group Three');
      expect(startCalledWhileStopPending).toBe(false);

      clock.advance(10_000);
      await runtime.waitUntilSettled();
      expect(startCalls).toBe(3);
    } finally {
      stopControl.blockStops = false;
      stopControl.release?.();
      await runtime.dispose();
      db.close();
    }
  });

  test('[P2-1] Oversized 30 KiB held config edit during joinFromAdmissionBundle falls back to chunked snapshot, preserves follow-up edits, initializes elections, and replicateSecret validates size before persisting revision', async () => {
    const clock = new FakeClusterClock(1_769_200_000_000);
    const mesh = new MemoryClusterMesh();
    const dbHost = new Database(':memory:');
    const dbJoiner = new Database(':memory:');
    const storeHost = createEphemeralClusterSecretStore();
    const storeJoiner = createEphemeralClusterSecretStore();

    const host = new ClusterGroupRuntime({
      db: dbHost,
      nodeId: 'host',
      secretStore: storeHost,
      clock,
      transport: mesh.attach('host'),
    });
    const joiner = new ClusterGroupRuntime({
      db: dbJoiner,
      nodeId: 'joiner',
      secretStore: storeJoiner,
      clock,
      transport: mesh.attach('joiner'),
    });

    try {
      const created = await host.createGroup({ name: 'Oversized Held Group' });
      const joinerKeys = generateNodeKeyBundle();
      const admitted = await host.admitMember({
        candidateNodeId: 'joiner',
        candidateLabel: 'Joiner',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: joinerKeys.identityPublicPem,
          agreementPublicPem: joinerKeys.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitted.ok).toBe(true);
      if (!admitted.ok) throw new Error('expected admission');

      // Queue an oversized 30 KiB edit (exceeds MAX_ENVELOPE_BYTES once encrypted) PLUS a second edit before sync!
      const largePayload = 'A'.repeat(30 * 1024);
      joiner.setReplicatedConfig('automation.largeRules', largePayload);
      joiner.setReplicatedConfig('automation.followUp', 'preserved-value');
      expect(joiner.getStatus().heldConfigEditCount).toBe(2);

      // Join from admission bundle -> MUST NOT throw, MUST initElection(), MUST flush BOTH edits via chunked snapshot!
      const joined = joiner.joinFromAdmissionBundle({
        nodeKeys: joinerKeys,
        bundle: admitted.bundle,
      });
      expect(joined.ok).toBe(true);
      expect(joiner.getStatus().heldConfigEditCount).toBe(0);
      // Elections MUST be initialized (non-empty)
      expect(joiner.getStatus().elections.length).toBeGreaterThan(0);

      // Both edits present on joiner AND replicated to host via chunked snapshot fallback
      expect(joiner.getConfigReplica().entries['automation.largeRules']?.value).toBe(largePayload);
      expect(joiner.getConfigReplica().entries['automation.followUp']?.value).toBe('preserved-value');
      expect(host.getConfigReplica().entries['automation.largeRules']?.value).toBe(largePayload);
      expect(host.getConfigReplica().entries['automation.followUp']?.value).toBe('preserved-value');

      // Also test live setReplicatedConfig with oversized 35 KiB value after sync falls back to chunked snapshot
      const liveLarge = 'B'.repeat(35 * 1024);
      host.setReplicatedConfig('memory.bigDoc', liveLarge);
      expect(joiner.getConfigReplica().entries['memory.bigDoc']?.value).toBe(liveLarge);

      // replicateSecret with oversized secret value (> MAX_ENVELOPE_BYTES) MUST throw BEFORE persisting secretRevisions
      const hugeSecret = 'X'.repeat(MAX_ENVELOPE_BYTES + 4096);
      expect(() => host.replicateSecret('provider.oversized.val', hugeSecret)).toThrow(/exceeds maximum size/i);
      const revRow = dbHost
        .query<{ revision: number }, [string]>(
          'SELECT revision FROM mod_cluster_secret_revisions WHERE secret_key = ?',
        )
        .get('provider.oversized.val');
      expect(revRow).toBeNull();

      // Inverse check: normal-sized secret succeeds and persists revision
      host.replicateSecret('provider.normal.val', 'small-placeholder-value');
      const okRevRow = dbHost
        .query<{ revision: number }, [string]>(
          'SELECT revision FROM mod_cluster_secret_revisions WHERE secret_key = ?',
        )
        .get('provider.normal.val');
      expect(okRevRow).not.toBeNull();
      expect(storeJoiner.get('provider.normal.val')).toBe('small-placeholder-value');
    } finally {
      await host.dispose();
      await joiner.dispose();
      dbHost.close();
      dbJoiner.close();
    }
  });

  test('[P2-2] Post-dispose synchronous mutators on ClusterGroupRuntime and post-await ClusterService.connectMeshPeer fail closed', async () => {
    const clock = new FakeClusterClock(1_769_300_000_000);
    const db = new Database(':memory:');
    const store = createEphemeralClusterSecretStore();
    const runtime = new ClusterGroupRuntime({ db, nodeId: 'disposed-node', secretStore: store, clock });

    const dbSvc = new Database(':memory:');
    const dbPeer = new Database(':memory:');
    const storeSvc = createEphemeralClusterSecretStore();
    const storePeer = createEphemeralClusterSecretStore();
    const latches: {
      blockStops: boolean;
      releaseGateStop: (() => void) | null;
    } = { blockStops: true, releaseGateStop: null };
    let svc: ClusterService | null = null;
    let peerSvc: ClusterService | null = null;

    try {
      await runtime.createGroup({ name: 'To Dispose' });
      const dummyDelta = buildSignedAuthorityDelta({
        groupId: runtime.getStatus().groupId!,
        senderNodeId: 'peer-x',
        senderIdentityPrivatePem: generateNodeKeyBundle().identityPrivatePem,
        entries: [],
      });

      await runtime.dispose();

      // Every synchronous mutator MUST reject/fail closed after dispose()
      const forgetRes = runtime.forgetMember('peer-x');
      expect(forgetRes.ok).toBe(false);
      expect(forgetRes.keyGeneration).toBe(0);
      expect(forgetRes.reason).toMatch(/disposed/i);

      const applyRes = runtime.applySignedAuthorityDelta(dummyDelta);
      expect(applyRes.ok).toBe(false);
      expect(applyRes.reason).toMatch(/disposed/i);

      expect(() => runtime.renameGroup('After Dispose')).toThrow(/disposed/i);
      expect(() =>
        runtime.mutateAuthority({ action: 'issue', kind: 'job', id: 'j1', state: { ok: true } }),
      ).toThrow(/disposed/i);
      expect(() => runtime.setReplicatedConfig('automation.enabled', true)).toThrow(/disposed/i);
      expect(() => runtime.replicateSecret('provider.after.dispose', 'val')).toThrow(/disposed/i);
      expect(() => runtime.sendConfigSnapshot()).toThrow(/disposed/i);
      expect(() => runtime.sendEnvelope('ping', { ok: true })).toThrow(/disposed/i);
      expect(() =>
        runtime.registerGate({
          id: 'late-gate',
          surface: providerSurface('custom', 'late'),
          start: async () => {},
          stop: async () => {},
        }),
      ).toThrow(/disposed/i);

      // ClusterService.connectMeshPeer post-await disposed check:
      // Suspend dispose() on a slow election gate so wsMesh stays open while connectPeer resolves,
      // then verify connectMeshPeer disconnects the peer and throws 'ClusterService is disposed'!
      peerSvc = new ClusterService(dbPeer, { nodeId: 'peer-listen', secretStore: storePeer, clock });
      const listenInfo = peerSvc.listenMesh({ host: '127.0.0.1', port: 0 });

      svc = new ClusterService(dbSvc, {
        nodeId: 'svc-disposing',
        secretStore: storeSvc,
        clock,
      });
      let stopGateEnteredResolve: (() => void) | null = null;
      const stopGateEntered = new Promise<void>((resolve) => {
        stopGateEnteredResolve = resolve;
      });
      svc.group.registerGate({
        id: 'svc-slow-stop',
        surface: providerSurface('custom', 'svc-slow-stop'),
        start: async () => {},
        stop: () => {
          if (!latches.blockStops) return Promise.resolve();
          return new Promise<void>((resolve) => {
            stopGateEnteredResolve?.();
            latches.releaseGateStop = resolve;
          });
        },
      });
      await svc.group.createGroup({ name: 'Svc Race Group' });
      clock.advance(10_000);
      await svc.group.waitUntilSettled();

      // Start connectMeshPeer (awaits async loopback WS open), then immediately call dispose()
      // which sets svc.disposed = true and pauses inside slowGate.stop() BEFORE stopMesh() closes wsMesh!
      const connectPromise = svc.connectMeshPeer({
        peerId: 'peer-listen',
        url: listenInfo.url,
      });
      const disposePromise = svc.dispose();
      await stopGateEntered;

      await expect(connectPromise).rejects.toThrow(/ClusterService is disposed/i);
      expect(svc.getMeshStatus().connectedPeers).toEqual([]);

      latches.releaseGateStop!();
      latches.releaseGateStop = null;
      await disposePromise;
    } finally {
      latches.blockStops = false;
      latches.releaseGateStop?.();
      await runtime.dispose();
      await svc?.dispose();
      await peerSvc?.dispose();
      db.close();
      dbSvc.close();
      dbPeer.close();
    }
  });

  test('[P2-3] Multi-slot member predicate uses single canonical selectAuthoritativeMemberSlot across all 5 surfaces', async () => {
    const keysHost = generateNodeKeyBundle();
    const keysBobOld = generateNodeKeyBundle();
    const keysBobNew = generateNodeKeyBundle();
    const groupId = 'grp_r10_p2_3';

    // Simulate partition with TWO concurrent active slots for logical member `bob`:
    // - `member:bob` (rev 1, updatedAt 1000, keysBobOld) — LOSING slot
    // - `member:bob@fp2` (rev 2, updatedAt 2000, keysBobNew) — AUTHORITATIVE WINNING slot
    const doc: AuthorityDocument = {
      groupId,
      entries: {
        'member:host': {
          kind: 'member',
          id: 'host',
          revision: 1,
          origin: 'host',
          state: {
            nodeId: 'host',
            label: 'Host',
            version: '4.0.0',
            identityPublicPem: keysHost.identityPublicPem,
            agreementPublicPem: keysHost.agreementPublicPem,
            updatedAt: 1000,
          },
        },
        'member:bob': {
          kind: 'member',
          id: 'bob',
          revision: 1,
          origin: 'host',
          state: {
            nodeId: 'bob',
            label: 'Bob Old',
            version: '4.0.0',
            identityPublicPem: keysBobOld.identityPublicPem,
            agreementPublicPem: keysBobOld.agreementPublicPem,
            updatedAt: 1000,
          },
        },
        'member:bob@fp2': {
          kind: 'member',
          id: 'bob@fp2',
          revision: 2,
          origin: 'host',
          state: {
            nodeId: 'bob',
            label: 'Bob New',
            version: '4.0.0',
            identityPublicPem: keysBobNew.identityPublicPem,
            agreementPublicPem: keysBobNew.agreementPublicPem,
            updatedAt: 2000,
          },
        },
      },
    };

    // 1. selectAuthoritativeMemberSlot picks `bob@fp2` deterministically
    expect(selectAuthoritativeMemberSlot(doc, 'bob')?.id).toBe('bob@fp2');

    // 2. isLogicalMemberActive agrees strictly with winning slot (`keysBobNew` true, `keysBobOld` false!)
    expect(
      isLogicalMemberActive(doc, 'bob', {
        identityPublicPem: keysBobNew.identityPublicPem,
        agreementPublicPem: keysBobNew.agreementPublicPem,
      }),
    ).toBe(true);
    expect(
      isLogicalMemberActive(doc, 'bob', {
        identityPublicPem: keysBobOld.identityPublicPem,
        agreementPublicPem: keysBobOld.agreementPublicPem,
      }),
    ).toBe(false);

    // 3. verifyAndApplyAuthorityDelta sender check accepts `keysBobNew` and REJECTS losing `keysBobOld`!
    const deltaFromOldBob = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: 'bob',
      senderIdentityPrivatePem: keysBobOld.identityPrivatePem,
      entries: [
        {
          kind: 'job',
          id: 'from-old-bob',
          revision: 1,
          origin: 'bob',
          state: { ok: false },
        },
      ],
    });
    const oldSenderRes = verifyAndApplyAuthorityDelta({
      doc,
      delta: deltaFromOldBob,
      senderKeys: {
        identityPublicPem: keysBobOld.identityPublicPem,
        agreementPublicPem: keysBobOld.agreementPublicPem,
      },
      localNodeId: 'host',
      localAgreementPrivatePem: keysHost.agreementPrivatePem,
    });
    expect(oldSenderRes.ok).toBe(false);
    expect(oldSenderRes.reason).toMatch(/authoritative active member slot/i);

    const deltaFromNewBob = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: 'bob',
      senderIdentityPrivatePem: keysBobNew.identityPrivatePem,
      entries: [
        {
          kind: 'job',
          id: 'from-new-bob',
          revision: 1,
          origin: 'bob',
          state: { ok: true },
        },
      ],
    });
    const newSenderRes = verifyAndApplyAuthorityDelta({
      doc,
      delta: deltaFromNewBob,
      senderKeys: {
        identityPublicPem: keysBobNew.identityPublicPem,
        agreementPublicPem: keysBobNew.agreementPublicPem,
      },
      localNodeId: 'host',
      localAgreementPrivatePem: keysHost.agreementPrivatePem,
    });
    expect(newSenderRes.ok).toBe(true);
    expect(newSenderRes.doc.entries['job:from-new-bob']).toBeDefined();

    // 4. verifyAndApplyAuthorityDelta local agreement check: stale local bob holding `keysBobOld`
    //    MUST NOT unseal sensitive entries or key epochs when `bob@fp2` (`keysBobNew`) is authoritative!
    const hostSensitiveDelta = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: 'host',
      senderIdentityPrivatePem: keysHost.identityPrivatePem,
      entries: [
        {
          kind: 'device-token',
          id: 'secret-tok',
          revision: 1,
          origin: 'host',
          state: { scope: 'admin' },
        },
      ],
      currentKeyEpoch: {
        gen: 2,
        keyBase64Url: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      },
      activeMembers: [
        { nodeId: 'host', agreementPublicPem: keysHost.agreementPublicPem },
        // Even if sealed to old key, superseded local slot MUST NOT unseal!
        { nodeId: 'bob', agreementPublicPem: keysBobOld.agreementPublicPem },
      ],
    });
    const staleLocalRes = verifyAndApplyAuthorityDelta({
      doc,
      delta: hostSensitiveDelta,
      senderKeys: {
        identityPublicPem: keysHost.identityPublicPem,
        agreementPublicPem: keysHost.agreementPublicPem,
      },
      localNodeId: 'bob',
      localAgreementPrivatePem: keysBobOld.agreementPrivatePem,
    });
    expect(staleLocalRes.ok).toBe(true);
    expect(staleLocalRes.doc.entries['device-token:secret-tok']).toBeUndefined();
    expect(staleLocalRes.unsealedKeyEpoch).toBeUndefined();

    // 5. Runtime integration: listMembers() & self-revocation agree on `bob@fp2` when concurrent unrevoked slot arrives
    const clock = new FakeClusterClock(1_769_400_000_000);
    const dbHost = new Database(':memory:');
    const dbBob = new Database(':memory:');
    const storeHost = createEphemeralClusterSecretStore();
    const storeBob = createEphemeralClusterSecretStore();
    const hostRt = new ClusterGroupRuntime({ db: dbHost, nodeId: 'host', secretStore: storeHost, clock });
    const bobRt = new ClusterGroupRuntime({ db: dbBob, nodeId: 'bob', secretStore: storeBob, clock });
    try {
      const created = await hostRt.createGroup({ name: 'Multi-Slot Group' });
      const admitted = await hostRt.admitMember({
        candidateNodeId: 'bob',
        candidateLabel: 'Bob Old',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysBobOld.identityPublicPem,
          agreementPublicPem: keysBobOld.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitted.ok).toBe(true);
      if (!admitted.ok) throw new Error('expected admission');
      expect(bobRt.joinFromAdmissionBundle({ nodeKeys: keysBobOld, bundle: admitted.bundle }).ok).toBe(true);
      expect(bobRt.isMemberRevoked('bob')).toBe(false);

      // Deliver a higher-priority unrevoked slot `member:bob@fp2` (simulating partition before old slot tombstone arrives)
      const hostMaterial = JSON.parse(storeHost.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as {
        nodeKeys: { identityPrivatePem: string };
      };
      const competingSlotDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'host',
        senderIdentityPrivatePem: hostMaterial.nodeKeys.identityPrivatePem,
        entries: [
          {
            kind: 'member',
            id: 'bob@fp2',
            revision: 5,
            origin: 'host',
            state: {
              nodeId: 'bob',
              label: 'Bob New',
              version: '4.0.0',
              identityPublicPem: keysBobNew.identityPublicPem,
              agreementPublicPem: keysBobNew.agreementPublicPem,
              updatedAt: clock.now() + 5000,
            },
          },
        ],
      });
      const appliedOnBob = bobRt.applySignedAuthorityDelta(competingSlotDelta);
      expect(appliedOnBob.ok).toBe(true);
      // Old Bob MUST immediately recognize itself as superseded/revoked and listMembers() reports Bob New!
      expect(bobRt.isMemberRevoked('bob')).toBe(true);
      expect(bobRt.listMembers().find((m) => m.nodeId === 'bob')?.identityPublicPem).toBe(
        keysBobNew.identityPublicPem,
      );
    } finally {
      await hostRt.dispose();
      await bobRt.dispose();
      dbHost.close();
      dbBob.close();
    }
  });

  test('[P2-4] v3 parity: classifyConfigPath blocks machine-local voice.local.*, ownerProfile.path, profile.path, hostedSessions.maxSessions, and node-local domains while preserving sibling replicated paths', async () => {
    const blockedPaths = [
      'voice.local.whisperModel',
      'voice.local.inputDevice',
      'ownerProfile.path',
      'ownerProfile.path.override',
      'profile.path',
      'hostedSessions.maxSessions',
      'httpListener.host',
      'web.baseUrl',
      'secureAddress.hostname',
      'relay.endpoint',
      'cloudflare.tunnelId',
      'push.endpoint',
      'judgment.localThreshold',
      'service.autoStart',
    ];
    for (const p of blockedPaths) {
      const cls = classifyConfigPath(p);
      expect(cls.replicate).toBe(false);
    }

    // Inverse/symmetry check: legitimate sibling paths under `voice.`, `ownerProfile.`, and `daemon.timezone` still replicate!
    const allowedPaths = [
      ['voice.provider', 'voice.'],
      ['voice.tts.speed', 'voice.'],
      ['ownerProfile.displayName', 'ownerProfile.'],
      ['daemon.timezone', 'daemon.'],
    ] as const;
    for (const [p, expectedDomain] of allowedPaths) {
      const cls = classifyConfigPath(p);
      expect(cls).toEqual({ replicate: true, domain: expectedDomain });
    }

    // filterConfigForReplication strips all blocked paths and retains allowed siblings
    const filtered = filterConfigForReplication({
      'voice.local.whisperModel': '/var/models/whisper.bin',
      'voice.provider': 'openai',
      'ownerProfile.path': '/home/alice/profile.md',
      'ownerProfile.displayName': 'Alice',
      'profile.path': '/home/alice/alt.md',
      'hostedSessions.maxSessions': 8,
    });
    expect(Object.keys(filtered.allowed).sort()).toEqual(['ownerProfile.displayName', 'voice.provider']);
    expect(filtered.stripped.map((s) => s.path).sort()).toEqual([
      'hostedSessions.maxSessions',
      'ownerProfile.path',
      'profile.path',
      'voice.local.whisperModel',
    ]);

    // ClusterGroupRuntime.setReplicatedConfig also refuses machine-local paths fail-closed
    const db = new Database(':memory:');
    const runtime = new ClusterGroupRuntime({ db, nodeId: 'cfg-node', clock: new FakeClusterClock(1_769_500_000_000) });
    try {
      expect(() => runtime.setReplicatedConfig('voice.local.model', 'tiny')).toThrow(/never replicates/i);
      expect(() => runtime.setReplicatedConfig('ownerProfile.path', '/tmp/p')).toThrow(/never replicates/i);
      expect(() => runtime.setReplicatedConfig('profile.path', '/tmp/p')).toThrow(/never replicates/i);
      expect(() => runtime.setReplicatedConfig('hostedSessions.maxSessions', 4)).toThrow(/never replicates/i);
    } finally {
      await runtime.dispose();
      db.close();
    }
  });

  test('[P3-1] WsMeshTransport drops oversized inbound frame auth/socket state and stops forwarding when authListeners revoke peer', async () => {
    const serverTransport = new WsMeshTransport();
    const clientSockets: WebSocket[] = [];
    try {
      const info = serverTransport.listen({ host: '127.0.0.1', port: 0, localNodeId: 'server-node' });

      // Part A: authListeners revoking a peer when decision.consumed === false MUST prevent forwarding to listeners
      const forwardedFrames: Array<{ from: string; raw: string }> = [];
      const authFired: { peerId: string | null } = { peerId: null };
      serverTransport.setInboundAuthenticator((attempt) => {
        if (attempt.raw === 'auth-and-payload') {
          return { authenticated: true, peerId: 'peer-revoked-in-hook', consumed: false };
        }
        return { authenticated: true, peerId: 'peer-oversized', consumed: true };
      });
      serverTransport.onMessage((from, raw) => {
        forwardedFrames.push({ from, raw });
      });
      const offAuth = serverTransport.onPeerAuthenticated((peerId) => {
        if (peerId === 'peer-revoked-in-hook') {
          authFired.peerId = peerId;
          serverTransport.revokePeerAuth(peerId);
        }
      });

      const ws1 = new WebSocket(`${info.url}?peerId=peer-revoked-in-hook`);
      clientSockets.push(ws1);
      let ws1Closed = false;
      const ws1Challenge = new Promise<void>((resolve) => {
        ws1.addEventListener('message', () => resolve(), { once: true });
      });
      ws1.addEventListener('close', () => {
        ws1Closed = true;
      });
      await ws1Challenge;
      ws1.send('auth-and-payload');
      await waitForCondition(() => ws1Closed && authFired.peerId === 'peer-revoked-in-hook');

      expect(authFired.peerId).toBe('peer-revoked-in-hook');
      expect(forwardedFrames).toEqual([]);
      expect(serverTransport.authenticatedInboundCount()).toBe(0);
      expect(serverTransport.inboundConnectionCount()).toBe(0);
      offAuth();

      // Part B: authenticated inbound peer sending oversized frame (> MAX_WIRE_FRAME_BYTES) loses auth & socket state immediately
      const ws2 = new WebSocket(`${info.url}?peerId=peer-oversized`);
      clientSockets.push(ws2);
      let ws2Closed = false;
      const ws2Challenge = new Promise<void>((resolve) => {
        ws2.addEventListener('message', () => resolve(), { once: true });
      });
      ws2.addEventListener('close', () => {
        ws2Closed = true;
      });
      await ws2Challenge;
      ws2.send('authenticate-me');
      await waitForCondition(() => serverTransport.authenticatedInboundCount() === 1);

      ws2.send('Z'.repeat(MAX_WIRE_FRAME_BYTES + 256));
      await waitForCondition(() => ws2Closed && serverTransport.inboundConnectionCount() === 0);

      expect(serverTransport.authenticatedInboundCount()).toBe(0);
      expect(serverTransport.authenticatedPeerIds()).toEqual([]);
      expect(serverTransport.inboundConnectionCount()).toBe(0);
      expect(forwardedFrames).toEqual([]);
    } finally {
      for (const ws of clientSockets) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      serverTransport.dispose();
    }
  });
});
