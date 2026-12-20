import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext, RpcMethodRegistration } from '@goodvibes/contracts';
import {
  ClusterGroupRuntime,
  createClusterModule,
  createEphemeralClusterSecretStore,
  FakeClusterClock,
  generateNodeKeyBundle,
  MAX_INBOUND_SOCKETS,
  MAX_UNAUTHENTICATED_INBOUND_PER_IP,
  WsMeshTransport,
} from './index.ts';

function waitForPeerAuthenticated(transport: WsMeshTransport, peerId: string): Promise<void> {
  if (transport.authenticatedPeerIds().includes(peerId)) return Promise.resolve();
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

function waitForSocketClose(ws: WebSocket): Promise<{ readonly code: number; readonly reason: string }> {
  if (ws.readyState === WebSocket.CLOSED) {
    return Promise.resolve({ code: 1005, reason: '' });
  }
  return new Promise((resolve) => {
    ws.addEventListener(
      'close',
      (ev) => {
        resolve({ code: ev.code, reason: ev.reason });
      },
      { once: true },
    );
  });
}

function waitForSocketOpen(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('WebSocket failed to open')), { once: true });
    ws.addEventListener('close', (ev) => reject(new Error(`WebSocket closed before opening (${ev.code})`)), {
      once: true,
    });
  });
}

describe('mod-cluster regression suite', () => {
  test('leaveGroup + createGroup revokes all WsMeshTransport peers, blocks cross-group authority leaks, and resets ConfigSnapshotTransfers epoch', async () => {
    const clock = new FakeClusterClock(1_764_000_000_000);
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const dbC = new Database(':memory:');
    const meshA = new WsMeshTransport();
    const meshB = new WsMeshTransport();
    const meshC = new WsMeshTransport();
    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      label: 'Alpha',
      version: '4.0.0',
      secretStore: createEphemeralClusterSecretStore(),
      clock,
      transport: meshA,
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      label: 'Beta',
      version: '4.0.0',
      secretStore: createEphemeralClusterSecretStore(),
      clock,
      transport: meshB,
    });
    const nodeC = new ClusterGroupRuntime({
      db: dbC,
      nodeId: 'node-c',
      label: 'Gamma',
      version: '4.0.0',
      secretStore: createEphemeralClusterSecretStore(),
      clock,
      transport: meshC,
    });

    try {
      const infoA = meshA.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-a' });
      const group1 = await nodeA.createGroup({ name: 'Group 1' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'Beta',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: group1.joinKey,
      });
      if (!admitB.ok) throw new Error(`admitB failed: ${admitB.reason}`);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      const bAuthedAtA = waitForPeerAuthenticated(meshA, 'node-b');
      await meshB.connectPeer({ peerId: 'node-a', url: infoA.url }, { localNodeId: 'node-b' });
      await bAuthedAtA;
      expect(meshA.authenticatedPeerIds()).toEqual(['node-b']);

      // Advance Group 1 to key generation 5 and send an epoch=5 config snapshot from Node B -> Node A
      for (let gen = 2; gen <= 5; gen += 1) {
        const bGenP = waitForCondition(meshB, () => nodeB.getStatus().keyGeneration === gen);
        const rot = await nodeA.rotateKeys();
        expect(rot.keyGeneration).toBe(gen);
        await bGenP;
      }
      expect(nodeA.getStatus().keyGeneration).toBe(5);
      expect(nodeB.getStatus().keyGeneration).toBe(5);

      // Wait for an epoch=5 snapshot from Node B -> Node A (set on Node B, verify epoch=5 accepted & epoch=1 rejected in Group 1!)
      nodeB.setReplicatedConfig('ownerProfile.theme', 'group1-epoch5');
      const aGotEpoch5Snap = waitForCondition(
        meshA,
        () => nodeA.getConfigReplica().entries['ownerProfile.theme']?.value === 'group1-epoch5',
      );
      await aGotEpoch5Snap;
      const aAcceptedBeforeSnap5 = nodeA.getTelemetry().acceptedFrames;
      const aAcceptedSnap5 = waitForCondition(
        meshA,
        () => nodeA.getTelemetry().acceptedFrames > aAcceptedBeforeSnap5,
      );
      expect(nodeB.sendConfigSnapshot('node-a', 5)).toBeGreaterThan(0);
      await aAcceptedSnap5;
      // Prove Node A's ConfigSnapshotTransfers now has minAcceptedEpoch === 5 by sending an epoch=1 snapshot in Group 1 -> MUST be rejected!
      const aRejectedDowngrade = waitForCondition(
        meshA,
        () => (nodeA.getTelemetry().lastRejectionReason ?? '').includes('Snapshot epoch downgrade rejected'),
      );
      expect(nodeB.sendConfigSnapshot('node-a', 1)).toBeGreaterThan(0);
      await aRejectedDowngrade;

      // Also trip admission rate-limit failures for node-c in Group 1 so we prove admissionFailures resets
      const keysC = generateNodeKeyBundle();
      for (let i = 0; i < 5; i += 1) {
        const bad = await nodeA.admitMember({
          candidateNodeId: 'node-c',
          candidateLabel: 'Gamma',
          candidateVersion: '4.0.0',
          candidatePublicKeys: {
            identityPublicPem: keysC.identityPublicPem,
            agreementPublicPem: keysC.agreementPublicPem,
          },
          joinKey: 'gvj1-WRONG-KEY-GROUP1',
        });
        expect(bad.ok).toBe(false);
      }
      const rateLimitedInG1 = await nodeA.admitMember({
        candidateNodeId: 'node-c',
        candidateLabel: 'Gamma',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysC.identityPublicPem,
          agreementPublicPem: keysC.agreementPublicPem,
        },
        joinKey: group1.joinKey,
      });
      expect(rateLimitedInG1.ok).toBe(false);
      if (!rateLimitedInG1.ok) expect(rateLimitedInG1.code).toBe('RATE_LIMITED');

      // Track ALL frames received by Node B after leaveGroup
      const framesReceivedByBAfterLeave: string[] = [];
      const stopWatchB = meshB.onMessage((_from, raw) => {
        framesReceivedByBAfterLeave.push(raw);
      });

      // Node A leaves Group 1 -> all peers revoked & closed, server remains listening!
      await nodeA.leaveGroup();
      expect(meshA.inboundConnectionCount()).toBe(0);
      expect(meshA.authenticatedPeerIds()).toEqual([]);
      expect(meshA.outboundConnectionCount()).toBe(0);
      expect(meshA.getListeningInfo()?.url).toBe(infoA.url);

      // Node A creates Group 2 and admits Node C (rate-limit cache was cleared!)
      const group2 = await nodeA.createGroup({ name: 'Group 2' });
      expect(group2.groupId).not.toBe(group1.groupId);
      expect(group2.keyGeneration).toBe(1);

      const admitC = await nodeA.admitMember({
        candidateNodeId: 'node-c',
        candidateLabel: 'Gamma',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysC.identityPublicPem,
          agreementPublicPem: keysC.agreementPublicPem,
        },
        joinKey: group2.joinKey,
      });
      expect(admitC.ok).toBe(true);
      if (!admitC.ok) throw new Error(`admitC failed: ${admitC.reason}`);

      // Trigger an additional signed authority delta in Group 2 (rename) to prove zero cross-group leakage
      nodeA.renameGroup('Group 2 Renamed');

      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);
      // Set config on Node C BEFORE connecting meshC -> meshA so Node A does NOT receive config.delta;
      // the ONLY way Node A can learn 'group2-epoch1' is via the epoch=1 config snapshot!
      nodeC.setReplicatedConfig('ownerProfile.theme', 'group2-epoch1');
      const cAuthedAtA = waitForPeerAuthenticated(meshA, 'node-c');
      await meshC.connectPeer({ peerId: 'node-a', url: infoA.url }, { localNodeId: 'node-c' });
      await cAuthedAtA;
      expect(nodeA.getConfigReplica().entries['ownerProfile.theme']).toBeUndefined();

      // Node C sends a Group 2 epoch=1 config snapshot -> Node A MUST accept it (epoch tracker was reset from 5 -> 0!)
      const aGotGroup2Snap = waitForCondition(
        meshA,
        () => nodeA.getConfigReplica().entries['ownerProfile.theme']?.value === 'group2-epoch1',
      );
      expect(nodeC.sendConfigSnapshot('node-a', 1)).toBeGreaterThan(0);
      await aGotGroup2Snap;
      expect(nodeA.getConfigReplica().entries['ownerProfile.theme']?.value).toBe('group2-epoch1');

      stopWatchB();
      // Node B received ZERO Group 2 authority.signed or any Group 2 frames
      expect(framesReceivedByBAfterLeave.filter((f) => f.includes('authority.signed') || f.includes(group2.groupId))).toEqual(
        [],
      );
      expect(framesReceivedByBAfterLeave).toEqual([]);
    } finally {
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

  test('direct createGroup, direct joinFromAdmissionBundle, and self-eviction revoke all peers & reset snapshotTransfers', async () => {
    const clock = new FakeClusterClock(1_764_100_000_000);
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const dbC = new Database(':memory:');
    const meshA = new WsMeshTransport();
    const meshB = new WsMeshTransport();
    const meshC = new WsMeshTransport();
    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      label: 'Alpha',
      version: '4.0.0',
      secretStore: createEphemeralClusterSecretStore(),
      clock,
      transport: meshA,
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      label: 'Beta',
      version: '4.0.0',
      secretStore: createEphemeralClusterSecretStore(),
      clock,
      transport: meshB,
    });
    const nodeC = new ClusterGroupRuntime({
      db: dbC,
      nodeId: 'node-c',
      label: 'Gamma',
      version: '4.0.0',
      secretStore: createEphemeralClusterSecretStore(),
      clock,
      transport: meshC,
    });

    try {
      const infoA = meshA.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-a' });
      const infoB = meshB.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-b' });
      const infoC = meshC.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-c' });

      // 1. Direct createGroup() while in Group 1 (without calling leaveGroup() first)
      const g1 = await nodeA.createGroup({ name: 'Direct G1' });
      const keysB1 = generateNodeKeyBundle();
      const admitB1 = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'Beta',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysB1.identityPublicPem, agreementPublicPem: keysB1.agreementPublicPem },
        joinKey: g1.joinKey,
      });
      if (!admitB1.ok) throw new Error(admitB1.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB1, bundle: admitB1.bundle }).ok).toBe(true);

      const bAuthedG1 = waitForPeerAuthenticated(meshA, 'node-b');
      const bGotG1AuthSync = new Promise<void>((resolve) => {
        const off = meshB.onMessage((_from, raw) => {
          if (raw.includes('authority.signed') && raw.includes(g1.groupId)) {
            off();
            resolve();
          }
        });
      });
      await meshB.connectPeer({ peerId: 'node-a', url: infoA.url }, { localNodeId: 'node-b' });
      await Promise.all([bAuthedG1, bGotG1AuthSync]);
      expect(meshA.authenticatedPeerIds()).toEqual(['node-b']);

      const bLeakedDirectCreate: string[] = [];
      const stopWatchB1 = meshB.onMessage((_from, raw) => bLeakedDirectCreate.push(raw));
      const g2 = await nodeA.createGroup({ name: 'Direct G2' });
      expect(meshA.inboundConnectionCount()).toBe(0);
      expect(meshA.authenticatedPeerIds()).toEqual([]);
      nodeA.renameGroup('Direct G2 Broadcast');
      stopWatchB1();
      expect(bLeakedDirectCreate.filter((f) => f.includes('authority.signed') || f.includes(g2.groupId))).toEqual([]);

      // 2. Direct joinFromAdmissionBundle() while in Group 2 (with epoch=3 snapshot accepted in Group 2!)
      const keysB2 = generateNodeKeyBundle();
      const admitB2 = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'Beta',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysB2.identityPublicPem, agreementPublicPem: keysB2.agreementPublicPem },
        joinKey: g2.joinKey,
      });
      if (!admitB2.ok) throw new Error(admitB2.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB2, bundle: admitB2.bundle }).ok).toBe(true);
      const bAuthedG2 = waitForPeerAuthenticated(meshA, 'node-b');
      await meshB.connectPeer({ peerId: 'node-a', url: infoA.url }, { localNodeId: 'node-b' });
      await bAuthedG2;

      for (let gen = 2; gen <= 3; gen += 1) {
        const bGenP = waitForCondition(meshB, () => nodeB.getStatus().keyGeneration === gen);
        await nodeA.rotateKeys();
        await bGenP;
      }
      nodeB.setReplicatedConfig('ownerProfile.theme', 'g2-epoch3');
      const aGotG2Delta = waitForCondition(meshA, () => nodeA.getConfigReplica().entries['ownerProfile.theme']?.value === 'g2-epoch3');
      await aGotG2Delta;
      const aAcceptedBeforeG2Snap3 = nodeA.getTelemetry().acceptedFrames;
      const aAcceptedG2Snap3 = waitForCondition(
        meshA,
        () => nodeA.getTelemetry().acceptedFrames > aAcceptedBeforeG2Snap3,
      );
      expect(nodeB.sendConfigSnapshot('node-a', 3)).toBeGreaterThan(0);
      await aAcceptedG2Snap3;
      // Confirm minAcceptedEpoch advanced to 3 in Group 2 by proving epoch=1 snapshot is rejected before transition
      const aRejG2Downgrade = waitForCondition(
        meshA,
        () => (nodeA.getTelemetry().lastRejectionReason ?? '').includes('Snapshot epoch downgrade rejected'),
      );
      expect(nodeB.sendConfigSnapshot('node-a', 1)).toBeGreaterThan(0);
      await aRejG2Downgrade;

      // Node C creates Group 3 and admits Node A
      const g3 = await nodeC.createGroup({ name: 'Group 3' });
      const keysA3 = generateNodeKeyBundle();
      const admitA3 = await nodeC.admitMember({
        candidateNodeId: 'node-a',
        candidateLabel: 'Alpha',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysA3.identityPublicPem, agreementPublicPem: keysA3.agreementPublicPem },
        joinKey: g3.joinKey,
      });
      if (!admitA3.ok) throw new Error(admitA3.reason);

      // Invalid admission bundle MUST NOT tear down Node A's active Group 2 peers
      const badJoin = nodeA.joinFromAdmissionBundle({
        nodeKeys: keysA3,
        bundle: { ...admitA3.bundle, groupId: 'invalid-group-id' },
      });
      expect(badJoin.ok).toBe(false);
      expect(meshA.authenticatedPeerIds()).toEqual(['node-b']);

      // Valid direct joinFromAdmissionBundle MUST revoke Group 2 peers and reset snapshotTransfers
      const bLeakedDirectJoin: string[] = [];
      const stopWatchB2 = meshB.onMessage((_from, raw) => bLeakedDirectJoin.push(raw));
      const joinA3 = nodeA.joinFromAdmissionBundle({ nodeKeys: keysA3, bundle: admitA3.bundle });
      expect(joinA3.ok).toBe(true);
      expect(meshA.inboundConnectionCount()).toBe(0);
      expect(meshA.authenticatedPeerIds()).toEqual([]);
      stopWatchB2();
      expect(bLeakedDirectJoin.filter((f) => f.includes(g3.groupId) || f.includes('authority.signed'))).toEqual([]);

      // Connect Node A -> Node C in Group 3 and prove Node A accepts epoch=1 snapshot (set BEFORE connect so delta isn't sent)!
      nodeC.setReplicatedConfig('ownerProfile.theme', 'g3-epoch1');
      const aAuthedAtC = waitForPeerAuthenticated(meshC, 'node-a');
      await meshA.connectPeer({ peerId: 'node-c', url: infoC.url }, { localNodeId: 'node-a' });
      await aAuthedAtC;
      expect(nodeA.getConfigReplica().entries['ownerProfile.theme']).toBeUndefined();
      const aGotG3Snap = waitForCondition(meshA, () => nodeA.getConfigReplica().entries['ownerProfile.theme']?.value === 'g3-epoch1');
      expect(nodeC.sendConfigSnapshot('node-a', 1)).toBeGreaterThan(0);
      await aGotG3Snap;
      expect(nodeA.getConfigReplica().entries['ownerProfile.theme']?.value).toBe('g3-epoch1');

      // 3. Self-eviction (`selfRevoked` inside applySignedAuthorityDelta):
      //    Node C also admits Node B to Group 3; Node B connects outbound to C and accepts inbound from A.
      //    When Node C evicts Node A, Node A receives the signed delta, triggers selfRevoked -> revokes ALL sockets (outbound C + inbound if any)!
      const keysB3 = generateNodeKeyBundle();
      const admitB3 = await nodeC.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'Beta',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysB3.identityPublicPem, agreementPublicPem: keysB3.agreementPublicPem },
        joinKey: g3.joinKey,
      });
      if (!admitB3.ok) throw new Error(admitB3.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB3, bundle: admitB3.bundle }).ok).toBe(true);

      const aSawB = waitForCondition(meshA, () => nodeA.listMembers().some((m) => m.nodeId === 'node-b'));
      await aSawB;
      const bAuthedAtA3 = waitForPeerAuthenticated(meshA, 'node-b');
      await meshB.connectPeer({ peerId: 'node-a', url: infoA.url }, { localNodeId: 'node-b' });
      await bAuthedAtA3;
      const aAuthedAtB3 = waitForPeerAuthenticated(meshB, 'node-a');
      await meshA.connectPeer({ peerId: 'node-b', url: infoB.url }, { localNodeId: 'node-a' });
      await aAuthedAtB3;
      expect(meshA.outboundConnectionCount()).toBe(2); // node-c + node-b
      expect(meshA.authenticatedPeerIds()).toEqual(['node-b']);

      // Node C evicts Node A -> Node A receives authority.signed and self-evicts!
      const evictA = nodeC.forgetMember('node-a', 'retired-node');
      expect(evictA.ok).toBe(true);
      const selfRevokeDeadline = performance.now() + 5_000;
      while (!nodeA.isMemberRevoked('node-a') && performance.now() < selfRevokeDeadline) {
        await new Promise<void>((resolveTick) => setImmediate(resolveTick));
      }
      expect(nodeA.isMemberRevoked('node-a')).toBe(true);

      expect(meshA.outboundConnectionCount()).toBe(0);
      expect(meshA.inboundConnectionCount()).toBe(0);
      expect(meshA.authenticatedPeerIds()).toEqual([]);
      expect(meshA.getListeningInfo()?.url).toBe(infoA.url);
    } finally {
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

  test('WsMeshTransport prunes stale unauthenticated silent sockets on preAuthTimeoutMs and closes excess mesh.hello spam with 1008', async () => {
    let fakeNow = 1_764_200_000_000;
    const clock = new FakeClusterClock(fakeNow);
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const meshA = new WsMeshTransport(undefined, undefined, {
      preAuthTimeoutMs: 10_000,
      nowFn: () => fakeNow,
    });
    const meshB = new WsMeshTransport();
    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      label: 'Alpha',
      version: '4.0.0',
      secretStore: createEphemeralClusterSecretStore(),
      clock,
      transport: meshA,
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      label: 'Beta',
      version: '4.0.0',
      secretStore: createEphemeralClusterSecretStore(),
      clock,
      transport: meshB,
    });

    const silentSockets: WebSocket[] = [];
    let overflowWs: WebSocket | null = null;
    let spamWs: WebSocket | null = null;

    try {
      const infoA = meshA.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-a' });
      const created = await nodeA.createGroup({ name: 'PreAuth DoS Hardened' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'Beta',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysB.identityPublicPem, agreementPublicPem: keysB.agreementPublicPem },
        joinKey: created.joinKey,
      });
      if (!admitB.ok) throw new Error(admitB.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      // 1. Browser Origin header MUST be rejected (403 Forbidden) before WebSocket upgrade
      const originResp = await fetch(infoA.url.replace(/^ws:/, 'http:'), {
        headers: { origin: 'https://evil.example' },
      });
      expect(originResp.status).toBe(403);

      // Fill per-IP unauthenticated cap (strictly below MAX_INBOUND_SOCKETS) with silent connections
      expect(MAX_UNAUTHENTICATED_INBOUND_PER_IP).toBeLessThan(MAX_INBOUND_SOCKETS);
      const closePromises: Array<Promise<{ readonly code: number; readonly reason: string }>> = [];
      for (let i = 0; i < MAX_UNAUTHENTICATED_INBOUND_PER_IP; i += 1) {
        const ws = new WebSocket(`${infoA.url}?peerId=silent_${i}`);
        silentSockets.push(ws);
        closePromises.push(waitForSocketClose(ws));
      }
      await Promise.all(silentSockets.map((ws) => waitForSocketOpen(ws)));
      expect(meshA.inboundConnectionCount()).toBe(MAX_UNAUTHENTICATED_INBOUND_PER_IP);

      // Before preAuthTimeoutMs elapses, an excess unauthenticated connection from the same IP is refused (429)
      overflowWs = new WebSocket(`${infoA.url}?peerId=overflow`);
      await expect(waitForSocketOpen(overflowWs)).rejects.toThrow();

      // Advance deterministic nowFn past preAuthTimeoutMs (ZERO sleep!)
      fakeNow += 10_000;

      // Legitimate peer Node B connects -> triggers pruneStaleUnauthenticatedSockets() BEFORE MAX_INBOUND_SOCKETS check!
      const bAuthedAtA = waitForPeerAuthenticated(meshA, 'node-b');
      await meshB.connectPeer({ peerId: 'node-a', url: infoA.url }, { localNodeId: 'node-b' });
      await bAuthedAtA;

      const silentClosures = await Promise.all(closePromises);
      expect(silentClosures.every((c) => c.code === 1008 && c.reason === 'auth-timeout')).toBe(true);
      expect(meshA.authenticatedPeerIds()).toEqual(['node-b']);
      expect(meshA.inboundConnectionCount()).toBe(1);

      // Authenticated sockets MUST NOT be pruned even far past preAuthTimeoutMs
      fakeNow += 60_000;
      expect(meshA.pruneStaleUnauthenticatedSockets()).toBe(0);
      expect(meshA.authenticatedInboundCount()).toBe(1);

      // 2. Excess unauthenticated `mesh.hello` frames past MAX_HELLO_REPLIES_PER_CONN increment authFailures & close 1008
      spamWs = new WebSocket(`${infoA.url}?peerId=hello_spammer`);
      const spamClosedP = waitForSocketClose(spamWs);
      let challengeCount = 0;
      const firstChallengeP = new Promise<void>((resolve, reject) => {
        spamWs!.addEventListener('message', (ev) => {
          if (typeof ev.data === 'string' && ev.data.includes('mesh.challenge')) {
            challengeCount += 1;
            if (challengeCount === 1) resolve();
          }
        });
        spamWs!.addEventListener('error', () => reject(new Error('spam ws error')), { once: true });
      });
      await firstChallengeP;

      // Send 5 allowed mesh.hello frames + 5 excess mesh.hello frames (hitting MAX_AUTH_FAILURES_PER_CONN = 5)
      for (let i = 0; i < 10; i += 1) {
        if (spamWs.readyState === WebSocket.OPEN) {
          spamWs.send(JSON.stringify({ kind: 'mesh.hello' }));
        }
      }
      const spamClose = await spamClosedP;
      expect(spamClose.code).toBe(1008);
      // Initial challenge on open + at most 5 replies = 6 total challenges
      expect(challengeCount).toBeLessThanOrEqual(6);
      // Only legitimate node-b remains in inboundSockets
      expect(meshA.inboundConnectionCount()).toBe(1);
    } finally {
      for (const ws of silentSockets) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      try {
        overflowWs?.close();
      } catch {
        // ignore
      }
      try {
        spamWs?.close();
      } catch {
        // ignore
      }
      await nodeA.dispose();
      await nodeB.dispose();
      meshA.dispose();
      meshB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('admitMember and cluster.group.admit reject self-overwrite, @ slot collisions, prototype keys, empty and >128 char IDs without mutating authority', async () => {
    const clock = new FakeClusterClock(1_764_300_000_000);
    const db = new Database(':memory:');
    const runtime = new ClusterGroupRuntime({
      db,
      nodeId: 'node-a',
      label: 'Alpha',
      version: '4.0.0',
      secretStore: createEphemeralClusterSecretStore(),
      clock,
    });

    const rpcDb = new Database(':memory:');
    const rpcs = new Map<string, RpcMethodRegistration>();
    const mod = createClusterModule(rpcDb, { nodeId: 'node-a', clock });
    const ctx: ModuleContext = {
      registerRpc: (reg) => {
        rpcs.set(reg.method, reg as RpcMethodRegistration);
      },
      publishEvent: () => ({ seq: 1, ts: clock.now(), event: { type: 'settings.updated' } }) as unknown as EventEnvelope,
    };
    void mod.setup(ctx);

    try {
      const created = await runtime.createGroup({ name: 'Admit Hardening' });
      const initialDigest = runtime.getStatus().authorityDigest;
      const initialSelfMember = runtime.listMembers().find((m) => m.nodeId === 'node-a');
      expect(initialSelfMember).toBeDefined();

      const attackerKeys = generateNodeKeyBundle();
      const invalidIds = [
        '',
        '   ',
        'node-a',
        '  node-a  ',
        'node-b@fp2',
        '@leading',
        'trailing@',
        'constructor',
        '__proto__',
        'prototype',
        'x'.repeat(129),
      ];

      for (const badId of invalidIds) {
        const res = await runtime.admitMember({
          candidateNodeId: badId,
          candidateLabel: 'Attacker',
          candidateVersion: '4.0.0',
          candidatePublicKeys: {
            identityPublicPem: attackerKeys.identityPublicPem,
            agreementPublicPem: attackerKeys.agreementPublicPem,
          },
          joinKey: created.joinKey,
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.code).toBe('INVALID_CANDIDATE_ID');
        }
      }

      // Authority record and local node's own public keys are completely untouched
      expect(runtime.getStatus().authorityDigest).toBe(initialDigest);
      const afterSelfMember = runtime.listMembers().find((m) => m.nodeId === 'node-a');
      expect(afterSelfMember?.identityPublicPem).toBe(initialSelfMember?.identityPublicPem);
      expect(runtime.listMembers().map((m) => m.nodeId)).toEqual(['node-a']);

      // Sibling check: forgetMember also rejects empty, prototype keys, and whitespace-padded self ID
      for (const badForgetId of ['', '   ', '__proto__', 'constructor', '  node-a  ']) {
        const forgetRes = runtime.forgetMember(badForgetId);
        expect(forgetRes.ok).toBe(false);
      }
      expect(runtime.getStatus().authorityDigest).toBe(initialDigest);

      // Boundary checks: exact 128-char ID and trimmed ID succeed
      const maxLenId = 'm'.repeat(128);
      const okMaxLen = await runtime.admitMember({
        candidateNodeId: maxLenId,
        candidateLabel: 'MaxLen',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: attackerKeys.identityPublicPem,
          agreementPublicPem: attackerKeys.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(okMaxLen.ok).toBe(true);

      const okTrimmed = await runtime.admitMember({
        candidateNodeId: '  node-trimmed  ',
        candidateLabel: 'Trimmed',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: attackerKeys.identityPublicPem,
          agreementPublicPem: attackerKeys.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(okTrimmed.ok).toBe(true);
      expect(runtime.listMembers().map((m) => m.nodeId)).toContain('node-trimmed');
      expect(runtime.listMembers().map((m) => m.nodeId)).toContain(maxLenId);

      // Verify cluster.group.admit Zod schema enforces consistent bounds
      const admitRpc = rpcs.get('cluster.group.admit');
      expect(admitRpc?.inputSchema).toBeDefined();
      const admitSchema = admitRpc!.inputSchema!;
      const basePayload = {
        candidateLabel: 'Peer',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: attackerKeys.identityPublicPem,
          agreementPublicPem: attackerKeys.agreementPublicPem,
        },
        joinKey: created.joinKey,
      };
      for (const badSchemaId of ['', '   ', 'node-b@fp2', 'constructor', '__proto__', 'prototype', 'y'.repeat(129)]) {
        expect(admitSchema.safeParse({ ...basePayload, candidateNodeId: badSchemaId }).success).toBe(false);
      }
      expect(admitSchema.safeParse({ ...basePayload, candidateNodeId: 'node-valid' }).success).toBe(true);
      expect(admitSchema.safeParse({ ...basePayload, candidateNodeId: 'z'.repeat(128) }).success).toBe(true);
    } finally {
      await mod.dispose?.();
      await runtime.dispose();
      rpcDb.close();
      db.close();
    }
  });

  test('pruneStaleUnauthenticatedSockets preserves CONNECTING (readyState 0) outbound sockets until timeout while evicting CLOSING/CLOSED (2/3) and expired sockets', async () => {
    let nowMs = 1_764_400_000_000;
    const preAuthTimeoutMs = 5_000;

    class ControlledOutboundSocket {
      readyState: number;
      closedCount = 0;
      private readonly listeners = new Map<string, Set<(ev: { readonly data?: unknown }) => void>>();

      constructor(initialReadyState: number) {
        this.readyState = initialReadyState;
      }

      addEventListener(type: string, listener: (ev: { readonly data?: unknown }) => void): void {
        let set = this.listeners.get(type);
        if (!set) {
          set = new Set();
          this.listeners.set(type, set);
        }
        set.add(listener);
      }

      send(_data: string): void {
        // no-op
      }

      close(): void {
        this.closedCount += 1;
        this.readyState = 3;
      }

      emit(type: string, data?: unknown): void {
        if (type === 'open') this.readyState = 1;
        if (type === 'close') this.readyState = 3;
        for (const fn of [...(this.listeners.get(type) ?? [])]) {
          fn(data !== undefined ? { data } : {});
        }
      }
    }

    const createdSockets: ControlledOutboundSocket[] = [];
    const transport = new WsMeshTransport(
      () => {
        const ws = new ControlledOutboundSocket(0);
        createdSockets.push(ws);
        return ws;
      },
      undefined,
      {
        preAuthTimeoutMs,
        nowFn: () => nowMs,
      },
    );
    transport.setOutboundAuthenticator(({ expectedPeerId, raw }) => {
      if (raw === JSON.stringify({ kind: 'mesh.auth.ok', peerId: expectedPeerId })) {
        return { authenticated: true, peerId: expectedPeerId, consumed: true };
      }
      return { authenticated: false, consumed: true };
    });
    transport.setCanAuthenticateOutboundPeer(() => true);

    try {
      // 1. Healthy CONNECTING (readyState === 0) socket MUST NOT be evicted when prune ticks mid-handshake
      const connect1 = transport.connectPeer(
        { peerId: 'peer-connecting', url: 'ws://127.0.0.1:19999/mesh' },
        { localNodeId: 'node-local', waitForOpenMs: 30_000 },
      );
      await Promise.resolve();
      expect(createdSockets).toHaveLength(1);
      const ws1 = createdSockets[0]!;
      expect(ws1.readyState).toBe(0);
      expect(transport.outboundConnectionCount()).toBe(1);

      // Prune tick mid-handshake (before preAuthTimeoutMs elapses): socket stays alive!
      nowMs += preAuthTimeoutMs - 1;
      expect(transport.pruneStaleUnauthenticatedSockets()).toBe(0);
      expect(transport.outboundConnectionCount()).toBe(1);
      expect(ws1.closedCount).toBe(0);

      // Handshake completes and mutual auth succeeds cleanly
      ws1.emit('open');
      await Promise.resolve();
      ws1.emit('message', JSON.stringify({ kind: 'mesh.auth.ok', peerId: 'peer-connecting' }));
      await connect1;
      expect(transport.isOutboundPeerAuthenticated('peer-connecting')).toBe(true);

      // 2. Stalled CONNECTING (readyState === 0) socket IS evicted once preAuthTimeoutMs elapses
      const connect2 = transport.connectPeer(
        { peerId: 'peer-stalled', url: 'ws://127.0.0.1:19998/mesh' },
        { localNodeId: 'node-local', waitForOpenMs: 30_000 },
      );
      await Promise.resolve();
      expect(createdSockets).toHaveLength(2);
      const ws2 = createdSockets[1]!;
      expect(ws2.readyState).toBe(0);

      nowMs += preAuthTimeoutMs;
      expect(transport.pruneStaleUnauthenticatedSockets()).toBe(1);
      expect(ws2.closedCount).toBeGreaterThanOrEqual(1);
      // Emitting close lets connectPeer settle after eviction
      ws2.emit('close');
      await expect(connect2).rejects.toThrow();

      // 3. CLOSING (readyState === 2) and CLOSED (readyState === 3) unauthenticated sockets ARE evicted immediately
      for (const [peerId, deadState] of [
        ['peer-closing', 2],
        ['peer-closed', 3],
      ] as const) {
        const connectDead = transport.connectPeer(
          { peerId, url: 'ws://127.0.0.1:19997/mesh' },
          { localNodeId: 'node-local', waitForOpenMs: 30_000 },
        );
        await Promise.resolve();
        const wsDead = createdSockets[createdSockets.length - 1]!;
        expect(wsDead.readyState).toBe(0);
        // Transition to CLOSING (2) or CLOSED (3) without advancing time past preAuthTimeoutMs
        wsDead.readyState = deadState;
        expect(transport.pruneStaleUnauthenticatedSockets()).toBe(1);
        expect(wsDead.closedCount).toBeGreaterThanOrEqual(1);
        wsDead.emit('close');
        await expect(connectDead).rejects.toThrow();
      }
    } finally {
      transport.dispose();
    }
  });
});
