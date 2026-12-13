import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  authorityEntryKey,
  buildSignedAuthorityDelta,
  canonicalJson,
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  ClusterGroupRuntime,
  createEphemeralClusterSecretStore,
  FakeClusterClock,
  generateNodeKeyBundle,
  isEffectivelyRevoked,
  issueAuthorityEntry,
  revokeAuthorityEntry,
  verifyAndApplyAuthorityDelta,
  WsMeshTransport,
  type AuthorityDocument,
  type AuthorityEntry,
  type ClusterTransport,
} from './index.ts';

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

function waitForCondition(mesh: WsMeshTransport, predicate: () => boolean): Promise<void> {
  if (predicate()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const offMsg = mesh.onMessage(() => {
      if (predicate()) {
        offMsg();
        resolve();
      }
    });
  });
}

describe('mod-cluster Milestone J R8 Burn-Down regression suite', () => {
  test('[P1-1a] Concurrent rotateKeys({ rotateJoinKey: true }) + forgetMember preserves revocation and excludes forgotten member from sealed new epoch', async () => {
    const clock = new FakeClusterClock(1_767_000_000_000);
    const dbA = new Database(':memory:');
    const storeA = createEphemeralClusterSecretStore();
    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', secretStore: storeA, clock });

    try {
      const created = await nodeA.createGroup({ name: 'R8 Rotate Forget Race' });
      const keysB = generateNodeKeyBundle();
      const keysC = generateNodeKeyBundle();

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

      const admitC = await nodeA.admitMember({
        candidateNodeId: 'node-c',
        candidateLabel: 'Node C',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysC.identityPublicPem,
          agreementPublicPem: keysC.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitC.ok).toBe(true);

      // Start async rotateKeys (suspends across scrypt deriveJoinVerifier) and concurrently forget node-b
      const rotatePromise = nodeA.rotateKeys({ rotateJoinKey: true });
      const forgetResult = nodeA.forgetMember('node-b', 'compromised-mid-rotation');
      expect(forgetResult.ok).toBe(true);
      expect(forgetResult.keyGeneration).toBe(2);

      const rotated = await rotatePromise;
      // Must advance to generation 3 (not clobber gen 2) and preserve node-b revocation
      expect(rotated.keyGeneration).toBe(3);
      expect(rotated.newJoinKey).toBeDefined();
      expect(nodeA.isMemberRevoked('node-b')).toBe(true);
      expect(nodeA.listMembers().find((m) => m.nodeId === 'node-b')?.revoked).toBe(true);
      expect(nodeA.listMembers().find((m) => m.nodeId === 'node-c')?.revoked).toBe(false);

      // Sealed new key epoch MUST NOT include forgotten node-b, and MUST include active node-a and node-c
      expect(rotated.authorityDelta.sealedKeyEpochs?.['node-b']).toBeUndefined();
      expect(rotated.authorityDelta.sealedKeyEpochs?.['node-a']).toBeDefined();
      expect(rotated.authorityDelta.sealedKeyEpochs?.['node-c']).toBeDefined();

      // Authority delta entries must retain node-b's revocation tombstone
      const deltaB = rotated.authorityDelta.entries.find((e) => e.kind === 'member' && e.id === 'node-b');
      expect(deltaB?.revoked).toBeDefined();
    } finally {
      await nodeA.dispose();
      dbA.close();
    }
  });

  test('[P1-1b] Concurrent rotateKeys({ rotateJoinKey: true }) + leaveGroup rejects rotation without resurrecting left group', async () => {
    const clock = new FakeClusterClock(1_767_000_010_000);
    const dbA = new Database(':memory:');
    const storeA = createEphemeralClusterSecretStore();
    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', secretStore: storeA, clock });

    try {
      await nodeA.createGroup({ name: 'R8 Rotate Leave Race' });
      const rotatePromise = nodeA.rotateKeys({ rotateJoinKey: true });
      const leavePromise = nodeA.leaveGroup();

      await leavePromise;
      await expect(rotatePromise).rejects.toThrow(/changed or was left/i);

      expect(nodeA.getStatus().inGroup).toBe(false);
      expect(nodeA.getAuthorityDocument()).toBeNull();
      expect(storeA.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)).toBeNull();
      expect(clock.pendingTimers()).toBe(0);
    } finally {
      await nodeA.dispose();
      dbA.close();
    }
  });

  test('[P1-1c] Concurrent createGroup() + dispose() rejects cleanly without leaking election timers, and disposed runtime rejects subsequent ops', async () => {
    const clock = new FakeClusterClock(1_767_000_020_000);
    const dbA = new Database(':memory:');
    const storeA = createEphemeralClusterSecretStore();
    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', secretStore: storeA, clock });

    try {
      const createPromise = nodeA.createGroup({ name: 'R8 Create Dispose Race' });
      const disposePromise = nodeA.dispose();

      await disposePromise;
      await expect(createPromise).rejects.toThrow(/disposed/i);

      expect(nodeA.getStatus().inGroup).toBe(false);
      expect(nodeA.getStatus().elections.length).toBe(0);
      expect(clock.pendingTimers()).toBe(0);

      // Post-dispose calls fail closed
      await expect(nodeA.createGroup({ name: 'After Dispose' })).rejects.toThrow(/disposed/i);
      await expect(nodeA.rotateKeys()).rejects.toThrow(/disposed/i);
      const keysX = generateNodeKeyBundle();
      const admitAfterDispose = await nodeA.admitMember({
        candidateNodeId: 'node-x',
        candidateLabel: 'X',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysX.identityPublicPem,
          agreementPublicPem: keysX.agreementPublicPem,
        },
        joinKey: 'not-valid',
      });
      expect(admitAfterDispose.ok).toBe(false);
      if (!admitAfterDispose.ok) {
        expect(admitAfterDispose.code).toBe('NOT_IN_GROUP');
      }
    } finally {
      await nodeA.dispose();
      dbA.close();
    }
  });

  test('[P1-2] Concurrent admitMember rate-limit accounting, concurrent leaveGroup (no TypeError), and concurrent join-verifier desync fail-closed', async () => {
    const clock = new FakeClusterClock(1_767_000_030_000);
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();
    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', secretStore: storeA, clock });
    const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', secretStore: storeB, clock });

    try {
      const created = await nodeA.createGroup({ name: 'R8 Admit TOCTOU' });
      const keysCand = generateNodeKeyBundle();
      const candidatePublicKeys = {
        identityPublicPem: keysCand.identityPublicPem,
        agreementPublicPem: keysCand.agreementPublicPem,
      };

      // 1. 10 concurrent admitMember calls with wrong join key -> rate limit triggers INSIDE the batch
      //    AND all 5 failures are accounted so subsequent call is also RATE_LIMITED (not reset to 1 failure)
      const batch = await Promise.all(
        Array.from({ length: 10 }, () =>
          nodeA.admitMember({
            candidateNodeId: 'node-brute',
            candidateLabel: 'Brute',
            candidateVersion: '4.0.0',
            candidatePublicKeys,
            joinKey: 'wrong-join-key-for-rate-limit-test',
          }),
        ),
      );
      const badKeyCount = batch.filter((r) => !r.ok && r.code === 'BAD_JOIN_KEY').length;
      const rateLimitedCount = batch.filter((r) => !r.ok && r.code === 'RATE_LIMITED').length;
      expect(badKeyCount).toBe(5);
      expect(rateLimitedCount).toBe(5);

      const followUp = await nodeA.admitMember({
        candidateNodeId: 'node-brute',
        candidateLabel: 'Brute',
        candidateVersion: '4.0.0',
        candidatePublicKeys,
        joinKey: created.joinKey,
      });
      expect(followUp.ok).toBe(false);
      if (!followUp.ok) {
        expect(followUp.code).toBe('RATE_LIMITED');
      }

      // 2. Concurrent join-key fingerprint desync during admitMember -> JOIN_VERIFIER_DESYNCED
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
      if (!admitB.ok) throw new Error(admitB.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      const docB = nodeB.getAuthorityDocument()!;
      const updatedGroupDoc = issueAuthorityEntry(docB, {
        kind: 'group',
        id: created.groupId,
        origin: 'node-b',
        state: { name: 'R8 Admit TOCTOU', joinKeyFingerprint: 'deadbeef00112233' },
      });
      // Signed delta updates group.joinKeyFingerprint WITHOUT sealing a matching joinVerifier -> desyncs nodeA
      const desyncDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-b',
        senderIdentityPrivatePem: keysB.identityPrivatePem,
        entries: Object.values(updatedGroupDoc.entries),
      });

      const admitDesyncPromise = nodeA.admitMember({
        candidateNodeId: 'node-desync-cand',
        candidateLabel: 'Cand',
        candidateVersion: '4.0.0',
        candidatePublicKeys,
        joinKey: created.joinKey,
      });
      const appliedDesync = nodeA.applySignedAuthorityDelta(desyncDelta);
      expect(appliedDesync.ok).toBe(true);

      const desyncRes = await admitDesyncPromise;
      expect(desyncRes.ok).toBe(false);
      if (!desyncRes.ok) {
        expect(desyncRes.code).toBe('JOIN_VERIFIER_DESYNCED');
      }

      // 3. Re-create clean group and test concurrent admitMember + leaveGroup() -> NOT_IN_GROUP without TypeError
      const created2 = await nodeA.createGroup({ name: 'R8 Admit Leave Race' });
      const admitLeavePromise = nodeA.admitMember({
        candidateNodeId: 'node-race',
        candidateLabel: 'Race',
        candidateVersion: '4.0.0',
        candidatePublicKeys,
        joinKey: created2.joinKey,
      });
      const leavePromise = nodeA.leaveGroup();
      await leavePromise;

      const leaveRaceRes = await admitLeavePromise;
      expect(leaveRaceRes.ok).toBe(false);
      if (!leaveRaceRes.ok) {
        expect(leaveRaceRes.code).toBe('NOT_IN_GROUP');
      }
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('[P2-1] Cascade-revoked member is reported revoked, excluded from sealed keys/secrets, triggers revokePeerAuth, and re-admission picks fresh slot', async () => {
    const clock = new FakeClusterClock(1_767_000_040_000);
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();

    const revokedPeersOnA: string[] = [];
    const transportA: ClusterTransport = {
      send: () => {},
      onMessage: () => () => {},
      close: () => {},
      revokePeerAuth: (peerId: string) => {
        revokedPeersOnA.push(peerId);
      },
    };

    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', secretStore: storeA, clock, transport: transportA });
    const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', secretStore: storeB, clock });

    try {
      const created = await nodeA.createGroup({ name: 'R8 Cascade Revocation' });
      const keysB = generateNodeKeyBundle();
      const keysC = generateNodeKeyBundle();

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
      if (!admitB.ok) throw new Error(admitB.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      // Node B adds a sponsor `device-token:sponsor` and `member:node-c` with `parentKey: 'device-token:sponsor'`
      let docWithCascade: AuthorityDocument = nodeB.getAuthorityDocument()!;
      docWithCascade = issueAuthorityEntry(docWithCascade, {
        kind: 'device-token',
        id: 'sponsor',
        origin: 'node-b',
        state: { label: 'Sponsor token' },
      });
      docWithCascade = issueAuthorityEntry(docWithCascade, {
        kind: 'member',
        id: 'node-c',
        origin: 'node-b',
        parentKey: authorityEntryKey('device-token', 'sponsor'),
        state: {
          nodeId: 'node-c',
          label: 'Node C',
          version: '4.0.0',
          identityPublicPem: keysC.identityPublicPem,
          agreementPublicPem: keysC.agreementPublicPem,
          updatedAt: clock.now(),
        },
      });
      const addCascadeDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-b',
        senderIdentityPrivatePem: keysB.identityPrivatePem,
        entries: Object.values(docWithCascade.entries),
        activeMembers: [
          { nodeId: 'node-a', agreementPublicPem: nodeA.listMembers().find((m) => m.nodeId === 'node-a')!.agreementPublicPem },
          { nodeId: 'node-b', agreementPublicPem: keysB.agreementPublicPem },
          { nodeId: 'node-c', agreementPublicPem: keysC.agreementPublicPem },
        ],
      });
      expect(nodeA.applySignedAuthorityDelta(addCascadeDelta).ok).toBe(true);
      expect(nodeA.listMembers().find((m) => m.nodeId === 'node-c')?.revoked).toBe(false);
      expect(isEffectivelyRevoked(nodeA.getAuthorityDocument()!, 'member', 'node-c')).toBe(false);

      // Now Node B revokes `device-token:sponsor` (cascade-revoking `member:node-c`)
      const docSponsorRevoked = revokeAuthorityEntry(docWithCascade, {
        kind: 'device-token',
        id: 'sponsor',
        origin: 'node-b',
        reason: 'sponsor-revoked',
        at: clock.now(),
      });
      const revokeSponsorDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-b',
        senderIdentityPrivatePem: keysB.identityPrivatePem,
        entries: Object.values(docSponsorRevoked.entries),
        activeMembers: [
          { nodeId: 'node-a', agreementPublicPem: nodeA.listMembers().find((m) => m.nodeId === 'node-a')!.agreementPublicPem },
          { nodeId: 'node-b', agreementPublicPem: keysB.agreementPublicPem },
        ],
      });

      // Verify `verifyAndApplyAuthorityDelta` directly detects cascade-revoked `node-c` in `newlyRevokedMembers`
      const aPersistedRaw = storeA.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!;
      const aMaterial = JSON.parse(aPersistedRaw) as { readonly nodeKeys: { readonly agreementPrivatePem: string } };
      const directVerify = verifyAndApplyAuthorityDelta({
        doc: nodeA.getAuthorityDocument()!,
        delta: revokeSponsorDelta,
        senderKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        localNodeId: 'node-a',
        localAgreementPrivatePem: aMaterial.nodeKeys.agreementPrivatePem,
      });
      expect(directVerify.ok).toBe(true);
      expect(directVerify.newlyRevokedMembers).toContain('node-c');

      // Apply to nodeA: must trigger revokePeerAuth('node-c')
      expect(nodeA.applySignedAuthorityDelta(revokeSponsorDelta).ok).toBe(true);
      expect(revokedPeersOnA).toContain('node-c');

      // listMembers() MUST report node-c as revoked: true
      expect(nodeA.listMembers().find((m) => m.nodeId === 'node-c')?.revoked).toBe(true);
      expect(nodeA.isMemberRevoked('node-c')).toBe(true);

      // rotateKeys() MUST NOT seal new symmetric key epoch to cascade-revoked node-c
      const rotated = await nodeA.rotateKeys();
      expect(rotated.authorityDelta.sealedKeyEpochs?.['node-c']).toBeUndefined();
      expect(rotated.authorityDelta.sealedKeyEpochs?.['node-a']).toBeDefined();
      expect(rotated.authorityDelta.sealedKeyEpochs?.['node-b']).toBeDefined();

      // replicateSecret() MUST NOT seal secret to cascade-revoked node-c
      const secretBundle = nodeA.replicateSecret('provider.shared_config_val', 'placeholder-non-secret-value-alpha');
      expect(secretBundle.sealedByMember['node-c']).toBeUndefined();
      expect(secretBundle.sealedByMember['node-a']).toBeDefined();
      expect(secretBundle.sealedByMember['node-b']).toBeDefined();

      // Re-admitting node-c MUST allocate a fresh slot (`node-c@<fp>`) rather than reusing the cascade-revoked `node-c` slot
      const keysC2 = generateNodeKeyBundle();
      const readmitC = await nodeA.admitMember({
        candidateNodeId: 'node-c',
        candidateLabel: 'Node C Re-Admitted',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysC2.identityPublicPem,
          agreementPublicPem: keysC2.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(readmitC.ok).toBe(true);
      // Now node-c has an active unrevoked slot AND compareMemberSlotPriority picks the active slot over the cascade-revoked slot
      const memberCView = nodeA.listMembers().find((m) => m.nodeId === 'node-c');
      expect(memberCView?.revoked).toBe(false);
      expect(memberCView?.identityPublicPem).toBe(keysC2.identityPublicPem);
      expect(nodeA.isMemberRevoked('node-c')).toBe(false);
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('[P2-2] joinFromAdmissionBundle with 5 pre-sync held config edits over connected WsMeshTransport sends mesh.auth BEFORE config.delta without 1008 disconnect', async () => {
    const clock = new FakeClusterClock(1_767_000_050_000);
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();

    const meshA = new WsMeshTransport(undefined, undefined, { nowFn: () => clock.now() });
    const meshB = new WsMeshTransport(undefined, undefined, { nowFn: () => clock.now() });
    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', secretStore: storeA, clock, transport: meshA });
    const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', secretStore: storeB, clock, transport: meshB });

    try {
      const infoA = meshA.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-a' });
      const created = await nodeA.createGroup({ name: 'R8 Held Edits Auth Order' });

      // Connect B -> A BEFORE B joins the group, and wait until B receives mesh.challenge from A
      let challengeReceivedOnB = false;
      const offChallenge = meshB.onMessage((_from, raw) => {
        try {
          const parsed = JSON.parse(raw) as { kind?: unknown };
          if (parsed.kind === 'mesh.challenge') challengeReceivedOnB = true;
        } catch {
          // ignore
        }
      });
      const waitChallenge = waitForCondition(meshB, () => challengeReceivedOnB);
      await meshB.connectPeer({ peerId: 'node-a', url: infoA.url }, { localNodeId: 'node-b' });
      await waitChallenge;
      offChallenge();

      // Queue 5 pre-sync held config edits on B (5 == MAX_AUTH_FAILURES_PER_CONN, so flushing before mesh.auth triggers 1008!)
      const heldPaths = [
        'automation.item1',
        'automation.item2',
        'automation.item3',
        'automation.item4',
        'automation.item5',
      ] as const;
      for (let i = 0; i < heldPaths.length; i += 1) {
        nodeB.setReplicatedConfig(heldPaths[i]!, `value-${i + 1}`);
      }
      expect(nodeB.getStatus().heldConfigEditCount).toBe(5);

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
      if (!admitB.ok) throw new Error(admitB.reason);

      // Prepare event-driven waiters on A BEFORE calling joinFromAdmissionBundle on B
      const aAuthedB = waitForPeerAuthenticated(meshA, 'node-b');
      const allFiveReceivedOnA = waitForCondition(meshA, () => {
        const entries = nodeA.getConfigReplica().entries;
        return heldPaths.every((p) => entries[p] !== undefined);
      });

      const joined = nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle });
      expect(joined).toEqual({ ok: true, keyGeneration: 1 });

      await aAuthedB;
      await allFiveReceivedOnA;

      // Peer MUST remain authenticated (no 1008 disconnect) and have zero rejected frames
      expect(meshA.authenticatedPeerIds()).toContain('node-b');
      expect(nodeA.getTelemetry().rejectedFrames).toBe(0);
      expect(nodeB.getStatus().heldConfigEditCount).toBe(0);
      for (let i = 0; i < heldPaths.length; i += 1) {
        expect(nodeA.getConfigReplica().entries[heldPaths[i]!]?.value).toBe(`value-${i + 1}`);
      }
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      meshA.close();
      meshB.close();
      dbA.close();
      dbB.close();
    }
  });

  test('[P3-1] canonicalJson honors .toJSON() (Date/custom), matches JSON.stringify for function/symbol/undefined, and Ed25519 signing/verification succeeds with Date authority entries', () => {
    const sample = {
      expiresAt: new Date('2026-01-01T00:00:00.000Z'),
      fn: () => 1,
      sym: Symbol('x'),
      arr: [() => 1, Symbol('y'), undefined, 2],
    };
    const canonical = canonicalJson(sample);
    expect(canonical).toBe('{"arr":[null,null,null,2],"expiresAt":"2026-01-01T00:00:00.000Z"}');
    expect(JSON.parse(canonical)).toEqual(JSON.parse(JSON.stringify(sample)));

    // Top-level non-JSON values return valid JSON 'null'
    expect(canonicalJson(undefined)).toBe('null');
    expect(canonicalJson(() => 1)).toBe('null');
    expect(canonicalJson(Symbol('top'))).toBe('null');

    // Custom toJSON: unsorted keys sorted, undefined omitted in object and null in array, self-returning toJSON terminates
    const customObj = {
      nested: {
        toJSON() {
          return { z: 1, a: 2, d: new Date('2026-02-03T04:05:06.000Z') };
        },
      },
      dropped: {
        toJSON() {
          return undefined;
        },
      },
      arr: [
        {
          toJSON() {
            return undefined;
          },
        },
      ],
      selfRef: {
        b: 2,
        a: 1,
        toJSON() {
          return this;
        },
      },
    };
    const customCanonical = canonicalJson(customObj);
    expect(customCanonical).toBe(
      '{"arr":[null],"nested":{"a":2,"d":"2026-02-03T04:05:06.000Z","z":1},"selfRef":{"a":1,"b":2}}',
    );
    expect(JSON.parse(customCanonical)).toEqual(JSON.parse(JSON.stringify(customObj)));

    // Circular structure throws TypeError
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => canonicalJson(circular)).toThrow(TypeError);

    // Ed25519 signing & verification of an authority entry containing a Date value survives JSON round-trip!
    const senderKeys = generateNodeKeyBundle();
    const receiverKeys = generateNodeKeyBundle();
    const groupId = 'grp_r8_date_verify';
    const baseDoc: AuthorityDocument = {
      groupId,
      entries: {
        [authorityEntryKey('member', 'node-a')]: {
          kind: 'member',
          id: 'node-a',
          revision: 1,
          origin: 'node-a',
          state: {
            nodeId: 'node-a',
            identityPublicPem: senderKeys.identityPublicPem,
            agreementPublicPem: senderKeys.agreementPublicPem,
          },
        },
        [authorityEntryKey('member', 'node-b')]: {
          kind: 'member',
          id: 'node-b',
          revision: 1,
          origin: 'node-a',
          state: {
            nodeId: 'node-b',
            identityPublicPem: receiverKeys.identityPublicPem,
            agreementPublicPem: receiverKeys.agreementPublicPem,
          },
        },
      },
    };
    const dateEntry: AuthorityEntry = {
      kind: 'group',
      id: groupId,
      revision: 1,
      origin: 'node-a',
      state: {
        name: 'Date Test Group',
        expiresAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    };
    const signedDelta = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: 'node-a',
      senderIdentityPrivatePem: senderKeys.identityPrivatePem,
      entries: [dateEntry],
    });
    // Simulate wire transport JSON serialization/deserialization (converts Date -> ISO string)
    const wireRoundTripped = JSON.parse(JSON.stringify(signedDelta)) as typeof signedDelta;
    const verified = verifyAndApplyAuthorityDelta({
      doc: baseDoc,
      delta: wireRoundTripped,
      senderKeys: {
        identityPublicPem: senderKeys.identityPublicPem,
        agreementPublicPem: senderKeys.agreementPublicPem,
      },
      localNodeId: 'node-b',
      localAgreementPrivatePem: receiverKeys.agreementPrivatePem,
    });
    expect(verified.ok).toBe(true);
    expect(verified.doc.entries[authorityEntryKey('group', groupId)]?.state.expiresAt).toBe(
      '2026-01-01T00:00:00.000Z',
    );
  });
});
