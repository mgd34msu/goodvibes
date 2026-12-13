import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  authorityEntryKey,
  canonicalJson,
  ClusterGroupRuntime,
  ClusterService,
  compactAuthority,
  createClusterModule,
  createEphemeralClusterSecretStore,
  DEFAULT_PRE_AUTH_TIMEOUT_MS,
  ElectionNode,
  FakeClusterClock,
  generateNodeKeyBundle,
  isEffectivelyRevoked,
  isLogicalMemberActive,
  issueAuthorityEntry,
  isValidEd25519KeyPair,
  isValidX25519KeyPair,
  revokeAuthorityEntry,
  signWithIdentity,
  telegramSurface,
  WsMeshTransport,
  type AuthorityDocument,
  type ClusterConsumerGate,
  type ClusterEnvelope,
  type ElectionMessage,
  type WsLikeSocket,
} from './index.ts';
import type { EventEnvelope, ModuleContext, RpcMethodRegistration } from '@goodvibes/contracts';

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

function waitForEnvelope(
  runtime: ClusterGroupRuntime,
  predicate: (env: ClusterEnvelope) => boolean,
): Promise<ClusterEnvelope> {
  return new Promise<ClusterEnvelope>((resolve) => {
    const off = runtime.onEnvelope((env) => {
      if (predicate(env)) {
        off();
        resolve(env);
      }
    });
  });
}

function waitForSocketClose(ws: WebSocket): Promise<{ readonly code: number; readonly reason: string }> {
  if (ws.readyState === WebSocket.CLOSED) {
    return Promise.resolve({ code: 1000, reason: '' });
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

function waitForSocketMessage(ws: WebSocket): Promise<string> {
  return new Promise((resolve) => {
    ws.addEventListener(
      'message',
      (ev) => {
        resolve(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString('utf8'));
      },
      { once: true },
    );
  });
}

function waitForSocketOpen(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('WebSocket error before open')), { once: true });
  });
}

function flushMicrotasks(turns = 6): Promise<void> {
  let chain = Promise.resolve();
  for (let i = 0; i < turns; i += 1) {
    chain = chain.then(() => Promise.resolve());
  }
  return chain;
}

describe('mod-cluster Milestone J R7 Burn-Down regression suite', () => {
  test('[P1-1] Re-admitting an active member with a new keypair revokes live WS auth, rotates symmetric key, self-revokes old node (live & restart), and forgetMember revokes logical peerId from slot ID', async () => {
    const clock = new FakeClusterClock(1_766_000_000_000);
    const dbA = new Database(':memory:');
    const dbB1 = new Database(':memory:');
    const dbB2 = new Database(':memory:');
    const dbC = new Database(':memory:');
    const storeA = createEphemeralClusterSecretStore();
    const storeB1 = createEphemeralClusterSecretStore();
    const storeB2 = createEphemeralClusterSecretStore();
    const storeC = createEphemeralClusterSecretStore();

    const meshA = new WsMeshTransport(undefined, undefined, { nowFn: () => clock.now() });
    const meshB1 = new WsMeshTransport(undefined, undefined, { nowFn: () => clock.now() });
    const meshB2 = new WsMeshTransport(undefined, undefined, { nowFn: () => clock.now() });
    const meshC = new WsMeshTransport(undefined, undefined, { nowFn: () => clock.now() });

    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', secretStore: storeA, clock, transport: meshA });
    const nodeB1 = new ClusterGroupRuntime({ db: dbB1, nodeId: 'node-b', secretStore: storeB1, clock, transport: meshB1 });
    const nodeB2 = new ClusterGroupRuntime({ db: dbB2, nodeId: 'node-b', secretStore: storeB2, clock, transport: meshB2 });
    const nodeC = new ClusterGroupRuntime({ db: dbC, nodeId: 'node-c', secretStore: storeC, clock, transport: meshC });
    let nodeB1Restarted: ClusterGroupRuntime | null = null;

    try {
      const infoA = meshA.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-a' });
      const infoC = meshC.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-c' });
      const created = await nodeA.createGroup({ name: 'R7 Keypair Readmit' });

      const keysB1 = generateNodeKeyBundle();
      const admitB1 = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B1',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysB1.identityPublicPem,
          agreementPublicPem: keysB1.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      if (!admitB1.ok) throw new Error(admitB1.reason);
      expect(nodeB1.joinFromAdmissionBundle({ nodeKeys: keysB1, bundle: admitB1.bundle })).toEqual({
        ok: true,
        keyGeneration: 1,
      });

      // Connect B1 -> A first so B1 receives C's admission delta over WS, then connect C -> A and B1 -> C
      const aAuthB1 = waitForPeerAuthenticated(meshA, 'node-b');
      await meshB1.connectPeer({ peerId: 'node-a', url: infoA.url }, { localNodeId: 'node-b' });
      await aAuthB1;

      const b1KnowsCP = waitForCondition(meshB1, () =>
        nodeB1.listMembers().some((m) => m.nodeId === 'node-c' && !m.revoked),
      );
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
      if (!admitC.ok) throw new Error(admitC.reason);
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle })).toEqual({
        ok: true,
        keyGeneration: 1,
      });
      await b1KnowsCP;

      const aAuthC = waitForPeerAuthenticated(meshA, 'node-c');
      const cAuthB1 = waitForPeerAuthenticated(meshC, 'node-b');
      await meshC.connectPeer({ peerId: 'node-a', url: infoA.url }, { localNodeId: 'node-c' });
      await meshB1.connectPeer({ peerId: 'node-c', url: infoC.url }, { localNodeId: 'node-b' });
      await Promise.all([aAuthC, cAuthB1]);

      expect(meshA.authenticatedPeerIds()).toEqual(['node-b', 'node-c']);
      expect(meshC.authenticatedPeerIds()).toEqual(['node-b']);

      // Idempotent re-admission with the SAME keypair must NOT rotate symmetric key or drop WS auth
      const sameKeyAdmit = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B1-renamed',
        candidateVersion: '4.0.1',
        candidatePublicKeys: {
          identityPublicPem: keysB1.identityPublicPem,
          agreementPublicPem: keysB1.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(sameKeyAdmit.ok).toBe(true);
      expect(nodeA.getStatus().keyGeneration).toBe(1);
      expect(meshA.authenticatedPeerIds()).toContain('node-b');

      // Now re-admit active node-b with a BRAND NEW keypair (keysB2)!
      const cRotatedP = waitForCondition(meshC, () => nodeC.getStatus().keyGeneration === 2);

      const keysB2 = generateNodeKeyBundle();
      const admitB2 = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B2',
        candidateVersion: '4.0.2',
        candidatePublicKeys: {
          identityPublicPem: keysB2.identityPublicPem,
          agreementPublicPem: keysB2.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      if (!admitB2.ok) throw new Error(admitB2.reason);

      // 1. nodeA immediately rotated symmetric key (1 -> 2, revoking epoch 1) and revoked B1's live WS auth!
      expect(nodeA.getStatus().keyGeneration).toBe(2);
      expect(meshA.authenticatedPeerIds()).not.toContain('node-b');
      expect(isEffectivelyRevoked(nodeA.getAuthorityDocument()!, 'key-epoch', '1')).toBe(true);

      // 2. Peer C received the delta, rotated to epoch 2 (revoking epoch 1), AND revoked B1's live WS auth!
      await cRotatedP;
      expect(meshC.authenticatedPeerIds()).not.toContain('node-b');
      expect(isEffectivelyRevoked(nodeC.getAuthorityDocument()!, 'key-epoch', '1')).toBe(true);

      // 3. Old B1 receiving the signed authority delta detects local keypair supersession and self-revokes!
      if (!nodeB1.isMemberRevoked('node-b')) {
        const appliedOnB1 = nodeB1.applySignedAuthorityDelta(admitB2.bundle.authorityDelta);
        expect(appliedOnB1.ok).toBe(true);
      }
      expect(nodeB1.isMemberRevoked('node-b')).toBe(true);
      expect(isLogicalMemberActive(nodeB1.getAuthorityDocument()!, 'node-b', {
        identityPublicPem: keysB1.identityPublicPem,
        agreementPublicPem: keysB1.agreementPublicPem,
      })).toBe(false);
      expect(nodeB1.roles.holds('payments')).toBe(false);
      expect(() => nodeB1.sendEnvelope('ping', { from: 'stale-b1' })).toThrow();

      // 4. Restarting old B1 from persisted DB + secretStore ALSO recognizes local-key supersession!
      nodeB1Restarted = new ClusterGroupRuntime({
        db: dbB1,
        nodeId: 'node-b',
        secretStore: storeB1,
        clock,
      });
      expect(nodeB1Restarted.isMemberRevoked('node-b')).toBe(true);
      expect(nodeB1Restarted.roles.holds('payments')).toBe(false);

      // 5. New B2 joins using the admission bundle and gets epoch 2, authenticates over WS, and sends gen-2 envelopes!
      expect(nodeB2.joinFromAdmissionBundle({ nodeKeys: keysB2, bundle: admitB2.bundle })).toEqual({
        ok: true,
        keyGeneration: 2,
      });
      const aAuthB2 = waitForPeerAuthenticated(meshA, 'node-b');
      await meshB2.connectPeer({ peerId: 'node-a', url: infoA.url }, { localNodeId: 'node-b' });
      await aAuthB2;
      expect(meshA.authenticatedPeerIds()).toContain('node-b');

      const envOnA = waitForEnvelope(nodeA, (e) => e.kind === 'r7.hello' && e.senderId === 'node-b');
      nodeB2.sendEnvelope('r7.hello', { ok: true }, 'node-a');
      const received = await envOnA;
      expect(received.gen).toBe(2);

      // 6. forgetMember called with a rejoined slot ID (`node-b@<fp>`) MUST revoke live WS auth for logical `node-b`!
      expect(nodeA.forgetMember('node-b', 'first-forget').ok).toBe(true);
      expect(meshA.authenticatedPeerIds()).not.toContain('node-b');
      const rot = await nodeA.rotateKeys({ rotateJoinKey: true });
      const keysB3 = generateNodeKeyBundle();
      const rejoinAdmit = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B3',
        candidateVersion: '4.0.3',
        candidatePublicKeys: {
          identityPublicPem: keysB3.identityPublicPem,
          agreementPublicPem: keysB3.agreementPublicPem,
        },
        joinKey: rot.newJoinKey!,
      });
      if (!rejoinAdmit.ok) throw new Error(rejoinAdmit.reason);
      expect(nodeB2.joinFromAdmissionBundle({ nodeKeys: keysB3, bundle: rejoinAdmit.bundle }).ok).toBe(true);
      const aAuthB3 = waitForPeerAuthenticated(meshA, 'node-b');
      await meshB2.connectPeer({ peerId: 'node-a', url: infoA.url }, { localNodeId: 'node-b' });
      await aAuthB3;
      expect(meshA.authenticatedPeerIds()).toContain('node-b');

      const rejoinedSlot = Object.values(nodeA.getAuthorityDocument()!.entries).find(
        (e) => e.kind === 'member' && !e.revoked && e.id.startsWith('node-b@'),
      );
      expect(rejoinedSlot).toBeDefined();
      const forgetBySlot = nodeA.forgetMember(rejoinedSlot!.id, 'forget-by-slot-id');
      expect(forgetBySlot.ok).toBe(true);
      expect(meshA.authenticatedPeerIds()).not.toContain('node-b');
      expect(nodeA.isMemberRevoked('node-b')).toBe(true);

      // Self-forget via own slot ID is also refused
      expect(nodeA.forgetMember('node-a@anything', 'self-slot').ok).toBe(false);
    } finally {
      await nodeB1Restarted?.dispose();
      await nodeA.dispose();
      await nodeB1.dispose();
      await nodeB2.dispose();
      await nodeC.dispose();
      meshA.dispose();
      meshB1.dispose();
      meshB2.dispose();
      meshC.dispose();
      dbA.close();
      dbB1.close();
      dbB2.close();
      dbC.close();
    }
  });

  test('[P2-1] isValidEd25519KeyPair/isValidX25519KeyPair, joinFromAdmissionBundle fail-closed validation, and NodeKeyBundleSchema refinements', async () => {
    const keys1 = generateNodeKeyBundle();
    const keys2 = generateNodeKeyBundle();

    // Direct helper proofs
    expect(isValidEd25519KeyPair(keys1.identityPublicPem, keys1.identityPrivatePem)).toBe(true);
    expect(isValidX25519KeyPair(keys1.agreementPublicPem, keys1.agreementPrivatePem)).toBe(true);
    // Mismatched public/private pairs
    expect(isValidEd25519KeyPair(keys1.identityPublicPem, keys2.identityPrivatePem)).toBe(false);
    expect(isValidX25519KeyPair(keys1.agreementPublicPem, keys2.agreementPrivatePem)).toBe(false);
    // Swapped algorithm types
    expect(isValidEd25519KeyPair(keys1.identityPublicPem, keys1.agreementPrivatePem)).toBe(false);
    expect(isValidX25519KeyPair(keys1.agreementPublicPem, keys1.identityPrivatePem)).toBe(false);
    // Public key passed as private key / malformed PEM
    expect(isValidEd25519KeyPair(keys1.identityPublicPem, keys1.identityPublicPem)).toBe(false);
    expect(isValidX25519KeyPair(keys1.agreementPublicPem, keys1.agreementPublicPem)).toBe(false);
    expect(isValidEd25519KeyPair(keys1.identityPublicPem, 'not-a-private-key')).toBe(false);
    expect(isValidX25519KeyPair(keys1.agreementPublicPem, 'not-a-private-key')).toBe(false);

    const clock = new FakeClusterClock(1_766_100_000_000);
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const dbRpc = new Database(':memory:');
    const storeB = createEphemeralClusterSecretStore();
    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', secretStore: createEphemeralClusterSecretStore(), clock });
    const nodeB = new ClusterGroupRuntime({ db: dbB, nodeId: 'node-b', secretStore: storeB, clock });
    const mod = createClusterModule(dbRpc, { nodeId: 'node-rpc', clock });

    try {
      const created = await nodeA.createGroup({ name: 'Keypair Validation Group' });
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keys1.identityPublicPem,
          agreementPublicPem: keys1.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      if (!admitB.ok) throw new Error(admitB.reason);

      // Mismatched Ed25519 private key must fail BEFORE any mutation or persistence
      const badEdJoin = nodeB.joinFromAdmissionBundle({
        nodeKeys: {
          ...keys1,
          identityPrivatePem: keys2.identityPrivatePem,
        },
        bundle: admitB.bundle,
      });
      expect(badEdJoin.ok).toBe(false);
      expect(nodeB.getStatus().inGroup).toBe(false);
      expect(storeB.get('GOODVIBES_CLUSTER_GROUP_MATERIAL')).toBeNull();

      // Mismatched X25519 private key must fail BEFORE any mutation or persistence
      const badXJoin = nodeB.joinFromAdmissionBundle({
        nodeKeys: {
          ...keys1,
          agreementPrivatePem: keys2.agreementPrivatePem,
        },
        bundle: admitB.bundle,
      });
      expect(badXJoin.ok).toBe(false);
      expect(nodeB.getStatus().inGroup).toBe(false);
      expect(storeB.get('GOODVIBES_CLUSTER_GROUP_MATERIAL')).toBeNull();

      // RPC NodeKeyBundleSchema must reject mismatched Ed25519 and X25519 keypairs
      const rpcs = new Map<string, RpcMethodRegistration>();
      const ctx: ModuleContext = {
        registerRpc: (def) => {
          rpcs.set(def.method, def as RpcMethodRegistration);
        },
        publishEvent: () => ({ seq: 1, ts: clock.now(), event: { type: 'settings.updated' } }) as unknown as EventEnvelope,
      };
      await mod.setup(ctx);
      const joinRpc = rpcs.get('cluster.group.join');
      expect(joinRpc).toBeDefined();

      expect(
        joinRpc!.inputSchema.safeParse({
          nodeKeys: { ...keys1, identityPrivatePem: keys2.identityPrivatePem },
          bundle: admitB.bundle,
        }).success,
      ).toBe(false);
      expect(
        joinRpc!.inputSchema.safeParse({
          nodeKeys: { ...keys1, agreementPrivatePem: keys2.agreementPrivatePem },
          bundle: admitB.bundle,
        }).success,
      ).toBe(false);
      expect(
        joinRpc!.inputSchema.safeParse({
          nodeKeys: keys1,
          bundle: admitB.bundle,
        }).success,
      ).toBe(true);
    } finally {
      await mod.dispose?.();
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
      dbRpc.close();
    }
  });

  test('[P2-2] WsMeshTransport drops unicode-escaped mesh.challenge frames arriving on authenticated inbound sockets', async () => {
    const clock = new FakeClusterClock(1_766_200_000_000);
    const mesh = new WsMeshTransport(undefined, undefined, { nowFn: () => clock.now() });
    const receivedFrames: Array<{ readonly from: string; readonly raw: string }> = [];
    const peerKeys = generateNodeKeyBundle();
    let clientWs: WebSocket | null = null;

    try {
      mesh.setInboundAuthenticator((attempt) => {
        const frame = JSON.parse(attempt.raw) as Record<string, unknown>;
        if (frame.kind !== 'mesh.auth') return { authenticated: false, consumed: false };
        const unsigned = {
          kind: 'mesh.auth',
          groupId: frame.groupId,
          nodeId: frame.nodeId,
          targetNodeId: frame.targetNodeId,
          challenge: frame.challenge,
          ts: frame.ts,
        };
        const sigOk =
          frame.targetNodeId === 'node-a' &&
          frame.challenge === attempt.challenge &&
          typeof frame.signature === 'string' &&
          canonicalJson(unsigned).length > 0;
        return sigOk
          ? { authenticated: true, peerId: String(frame.nodeId), consumed: true }
          : { authenticated: false, consumed: true };
      });
      mesh.onMessage((from, raw) => {
        receivedFrames.push({ from, raw });
      });

      const info = mesh.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-a' });
      clientWs = new WebSocket(`${info.url}?peerId=peer-b`);
      const challengeMsgP = waitForSocketMessage(clientWs);
      await waitForSocketOpen(clientWs);
      const challengeObj = JSON.parse(await challengeMsgP) as { kind: string; challenge: string };
      expect(challengeObj.kind).toBe('mesh.challenge');

      const authDone = waitForPeerAuthenticated(mesh, 'peer-b');
      const unsignedAuth = {
        kind: 'mesh.auth',
        groupId: 'g0123456789abcdef',
        nodeId: 'peer-b',
        targetNodeId: 'node-a',
        challenge: challengeObj.challenge,
        ts: clock.now(),
      };
      clientWs.send(
        JSON.stringify({
          ...unsignedAuth,
          signature: signWithIdentity(peerKeys.identityPrivatePem, canonicalJson(unsignedAuth)),
        }),
      );
      await authDone;

      // Send a unicode-escaped `mesh.challenge` frame (`\u0063` instead of `c`) followed by a sentinel frame
      const escapedChallenge = '{"kind":"mesh.\\u0063hallenge","challenge":"forged-challenge-9999"}';
      expect(escapedChallenge.includes('mesh.challenge')).toBe(false);
      const sentinelP = waitForCondition(mesh, () => receivedFrames.some((f) => f.raw === '{"kind":"sentinel"}'));
      clientWs.send(escapedChallenge);
      clientWs.send('{"kind":"sentinel"}');
      await sentinelP;

      expect(receivedFrames).toEqual([{ from: 'peer-b', raw: '{"kind":"sentinel"}' }]);
    } finally {
      if (clientWs && clientWs.readyState <= WebSocket.OPEN) {
        clientWs.close();
      }
      mesh.dispose();
    }
  });

  test('[P2-3] ElectionNode.stop() awaits in-flight transitionChain even when state is standby and starting is false', async () => {
    const clock = new FakeClusterClock(1_766_300_000_000);
    const outbound: ElectionMessage[] = [];
    const election = new ElectionNode({
      nodeId: 'node-a',
      version: '4.0.0',
      clock,
      send: (msg) => outbound.push(msg),
    });

    const gateCtrl: {
      resolveStart: (() => void) | null;
      resolveCompensatingStop: (() => void) | null;
    } = {
      resolveStart: null,
      resolveCompensatingStop: null,
    };
    let startEntered = false;
    let stopEntered = false;
    let stopFinished = false;

    const gate: ClusterConsumerGate = {
      id: 'gate-tg',
      surface: telegramSurface('123456:token-not-used'),
      start: () => {
        startEntered = true;
        return new Promise<void>((resolve) => {
          gateCtrl.resolveStart = resolve;
        });
      },
      stop: () => {
        stopEntered = true;
        return new Promise<void>((resolve) => {
          gateCtrl.resolveCompensatingStop = () => {
            stopFinished = true;
            resolve();
          };
        });
      },
    };

    try {
      const surfaceId = election.registerGate(gate);
      election.start();
      // Advance past heartbeatIntervalMs (5000ms > contestWindowMs 3000ms) so gate.start() begins asynchronously
      clock.advance(5_000);
      await flushMicrotasks();
      expect(startEntered).toBe(true);

      // Inject a higher-version peer announce while gate.start() is still in-flight:
      // enqueueTransition(tracker, 'standby') sets state = 'standby' AND starting = false synchronously,
      // while gate.start() + compensating gate.stop() are still running in tracker.transitionChain!
      election.handleMessage({
        type: 'announce',
        nodeId: 'node-b',
        version: '5.0.0',
        surfaceId,
        holdings: 0,
        state: 'holding',
        fencingToken: 1,
      });
      expect(election.snapshot()[0]?.state).toBe('standby');

      // Now call election.stop(): it MUST wait for both gate.start() AND the compensating gate.stop()!
      let electionStopResolved = false;
      const stopP = election.stop().then(() => {
        electionStopResolved = true;
      });
      await flushMicrotasks();
      expect(electionStopResolved).toBe(false);

      // Resolve gate.start() -> triggers compensating gate.stop(), stopP must STILL wait!
      gateCtrl.resolveStart!();
      await flushMicrotasks();
      expect(stopEntered).toBe(true);
      expect(stopFinished).toBe(false);
      expect(electionStopResolved).toBe(false);

      // Resolve compensating gate.stop() -> now election.stop() resolves cleanly!
      gateCtrl.resolveCompensatingStop!();
      await stopP;
      expect(stopFinished).toBe(true);
      expect(electionStopResolved).toBe(true);
    } finally {
      gateCtrl.resolveStart?.();
      gateCtrl.resolveCompensatingStop?.();
      await election.stop();
    }
  });

  test('[P2-4] compactAuthority preserves key-epoch tombstones and transitive parentKey ancestors (with cycle guard) & isEffectivelyRevoked guards own properties', () => {
    let doc: AuthorityDocument = { groupId: 'g0123456789abcdef', entries: {} };
    // Epoch tombstone
    doc = issueAuthorityEntry(doc, {
      kind: 'key-epoch',
      id: '1',
      origin: 'node-a',
      state: { gen: 1, keyCommitment: 'commit-1' },
    });
    doc = revokeAuthorityEntry(doc, {
      kind: 'key-epoch',
      id: '1',
      origin: 'node-a',
      reason: 'key-epoch-revoked',
      at: 1_000,
    });

    // Multi-hop cascade: grandparent (revoked) <- parent (revoked) <- child (active)
    doc = issueAuthorityEntry(doc, {
      kind: 'device-token',
      id: 'gp-1',
      origin: 'node-a',
      state: { scope: 'root' },
    });
    doc = issueAuthorityEntry(doc, {
      kind: 'relay-route',
      id: 'p-1',
      origin: 'node-a',
      parentKey: authorityEntryKey('device-token', 'gp-1'),
      state: { target: 'r1' },
    });
    doc = issueAuthorityEntry(doc, {
      kind: 'push-endpoint',
      id: 'c-1',
      origin: 'node-a',
      parentKey: authorityEntryKey('relay-route', 'p-1'),
      state: { url: 'https://example.test/push' },
    });
    doc = revokeAuthorityEntry(doc, {
      kind: 'device-token',
      id: 'gp-1',
      origin: 'node-a',
      reason: 'compromised',
      at: 1_000,
    });
    doc = revokeAuthorityEntry(doc, {
      kind: 'relay-route',
      id: 'p-1',
      origin: 'node-a',
      reason: 'parent-revoked',
      at: 1_000,
    });

    // Unreferenced old revoked entry (should still be compacted)
    doc = issueAuthorityEntry(doc, {
      kind: 'job',
      id: 'orphan-job',
      origin: 'node-a',
      state: {},
    });
    doc = revokeAuthorityEntry(doc, {
      kind: 'job',
      id: 'orphan-job',
      origin: 'node-a',
      reason: 'expired',
      at: 1_000,
    });

    // Cyclic parentKey entries (must not infinite-loop)
    doc = {
      groupId: doc.groupId,
      entries: {
        ...doc.entries,
        'job:cycle-a': {
          kind: 'job',
          id: 'cycle-a',
          revision: 1,
          origin: 'node-a',
          parentKey: 'job:cycle-b',
          state: {},
        },
        'job:cycle-b': {
          kind: 'job',
          id: 'cycle-b',
          revision: 2,
          origin: 'node-a',
          parentKey: 'job:cycle-a',
          state: {},
          revoked: { revokedBy: 'node-a', reason: 'cycle', at: 1_000 },
        },
        // Prototype parentKey lookup guard
        'job:proto-parent': {
          kind: 'job',
          id: 'proto-parent',
          revision: 1,
          origin: 'node-a',
          parentKey: 'toString',
          state: {},
        },
      },
    };

    const compacted = compactAuthority(doc, 500, 10_000);

    // key-epoch tombstone preserved
    expect(compacted.entries['key-epoch:1']?.revoked).toBeDefined();
    // Transitive revoked ancestors preserved so child remains effectively revoked
    expect(compacted.entries['device-token:gp-1']?.revoked).toBeDefined();
    expect(compacted.entries['relay-route:p-1']?.revoked).toBeDefined();
    expect(isEffectivelyRevoked(compacted, 'push-endpoint', 'c-1')).toBe(true);
    // Cyclic revoked ancestor referenced by active cycle-a preserved without hanging
    expect(compacted.entries['job:cycle-b']?.revoked).toBeDefined();
    expect(isEffectivelyRevoked(compacted, 'job', 'cycle-a')).toBe(true);
    // Unreferenced old revoked entry compacted
    expect(compacted.entries['job:orphan-job']).toBeUndefined();
    // Prototype property in parentKey handled cleanly by isEffectivelyRevoked
    expect(isEffectivelyRevoked(compacted, 'job', 'proto-parent')).toBe(false);
  });

  test('[P2-5] WsMeshTransport outbound socket drops messages from superseded sockets and guards throwing existing.close()', async () => {
    interface FakeWs extends WsLikeSocket {
      emit(type: string, ev?: { readonly data?: unknown }): void;
      closeCalled: boolean;
    }

    const createdSockets: FakeWs[] = [];
    const makeFakeSocket = (throwOnClose: boolean): FakeWs => {
      const handlers = new Map<string, Set<(ev: { readonly data?: unknown }) => void>>();
      const sock: FakeWs = {
        readyState: 1,
        closeCalled: false,
        send: () => {},
        close: () => {
          sock.closeCalled = true;
          if (throwOnClose) throw new Error('simulated close failure');
        },
        addEventListener: (type, listener) => {
          const set = handlers.get(type) ?? new Set();
          set.add(listener);
          handlers.set(type, set);
        },
        emit: (type, ev = {}) => {
          for (const fn of handlers.get(type) ?? []) fn(ev);
        },
      };
      createdSockets.push(sock);
      return sock;
    };

    const transport = new WsMeshTransport(
      () => makeFakeSocket(createdSockets.length === 0),
      async () => [{ address: '127.0.0.1', family: 4 }],
    );
    const received: Array<{ readonly peerId: string; readonly raw: string }> = [];
    transport.onMessage((peerId, raw) => received.push({ peerId, raw }));

    try {
      await transport.connectPeer({ peerId: 'peer-1', url: 'ws://127.0.0.1:9999/mesh' });
      const ws1 = createdSockets[0]!;

      // Reconnecting peer-1 must survive ws1.close() throwing and replace it with ws2
      await transport.connectPeer({ peerId: 'peer-1', url: 'ws://127.0.0.1:9999/mesh' });
      const ws2 = createdSockets[1]!;
      expect(ws1.closeCalled).toBe(true);

      // Late message arriving on superseded ws1 MUST be ignored
      ws1.emit('message', { data: '{"kind":"stale-from-ws1"}' });
      // Message arriving on active ws2 MUST be delivered
      ws2.emit('message', { data: '{"kind":"fresh-from-ws2"}' });

      // After disconnectPeer, late messages on ws2 MUST also be ignored
      transport.disconnectPeer('peer-1');
      ws2.emit('message', { data: '{"kind":"stale-after-disconnect"}' });

      expect(received).toEqual([{ peerId: 'peer-1', raw: '{"kind":"fresh-from-ws2"}' }]);
    } finally {
      transport.dispose();
    }
  });

  test('[P3-1] ClusterGroupRuntime.loadLocalIdentity rejects "@" in requested and persisted nodeId', () => {
    const dbReq = new Database(':memory:');
    const dbPersisted = new Database(':memory:');
    try {
      expect(
        () => new ClusterGroupRuntime({ db: dbReq, nodeId: 'bad@node' }),
      ).toThrow(/reserved "@" delimiter/);

      dbPersisted.exec(`
        CREATE TABLE mod_cluster_identity (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          node_id TEXT NOT NULL,
          label TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
      `);
      dbPersisted
        .query('INSERT INTO mod_cluster_identity (singleton, node_id, label, created_at) VALUES (1, ?, ?, ?)')
        .run('persisted@bad', 'Bad', Date.now());

      expect(() => new ClusterGroupRuntime({ db: dbPersisted })).toThrow(/Persisted cluster nodeId/);
    } finally {
      dbReq.close();
      dbPersisted.close();
    }
  });

  test('[P3-2] WsMeshTransport.pruneStaleUnauthenticatedSockets handles backward clock jumps and ClusterService forwards clock', async () => {
    let nowMs = 50_000;
    const mesh = new WsMeshTransport(undefined, undefined, {
      preAuthTimeoutMs: 10_000,
      nowFn: () => nowMs,
    });
    const fakeClock = new FakeClusterClock(1_766_400_000_000);
    const dbSvc = new Database(':memory:');
    const svc = new ClusterService(dbSvc, { nodeId: 'svc-node', clock: fakeClock });
    let wsBackward: WebSocket | null = null;
    let wsSvc1: WebSocket | null = null;
    let wsSvc2: WebSocket | null = null;

    try {
      // 1. Direct backward clock jump test on WsMeshTransport
      const info = mesh.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-a' });
      wsBackward = new WebSocket(`${info.url}?peerId=unauth-back`);
      const challengeP = waitForSocketMessage(wsBackward);
      await waitForSocketOpen(wsBackward);
      await challengeP;
      expect(mesh.inboundConnectionCount()).toBe(1);

      const closeBackwardP = waitForSocketClose(wsBackward);
      // Step clock BACKWARD (now < connectedAt)
      nowMs = 45_000;
      expect(mesh.pruneStaleUnauthenticatedSockets()).toBe(1);
      const closedInfo = await closeBackwardP;
      expect(closedInfo.code).toBe(1008);
      expect(mesh.inboundConnectionCount()).toBe(0);

      // 2. ClusterService.ensureWsMesh forwards options.clock so FakeClusterClock drives pre-auth expiry
      const svcInfo = svc.listenMesh({ host: '127.0.0.1', port: 0 });
      wsSvc1 = new WebSocket(`${svcInfo.url}?peerId=stale-unauth`);
      const svcChallengeP = waitForSocketMessage(wsSvc1);
      await waitForSocketOpen(wsSvc1);
      await svcChallengeP;

      const wsSvc1CloseP = waitForSocketClose(wsSvc1);
      fakeClock.advance(DEFAULT_PRE_AUTH_TIMEOUT_MS + 1_000);
      // Opening a second connection triggers server fetch() -> pruneStaleUnauthenticatedSockets() using forwarded FakeClusterClock!
      wsSvc2 = new WebSocket(`${svcInfo.url}?peerId=trigger-prune`);
      const svc2ChallengeP = waitForSocketMessage(wsSvc2);
      await waitForSocketOpen(wsSvc2);
      await svc2ChallengeP;

      const svc1Closed = await wsSvc1CloseP;
      expect(svc1Closed.code).toBe(1008);
    } finally {
      if (wsBackward && wsBackward.readyState <= WebSocket.OPEN) wsBackward.close();
      if (wsSvc1 && wsSvc1.readyState <= WebSocket.OPEN) wsSvc1.close();
      if (wsSvc2 && wsSvc2.readyState <= WebSocket.OPEN) wsSvc2.close();
      mesh.dispose();
      await svc.dispose();
      dbSvc.close();
    }
  });

  test('[P3-3] persistAuthority, persistConfigReplica, and persistHeldEdits execute atomically inside SQLite transactions', async () => {
    const clock = new FakeClusterClock(1_766_500_000_000);
    const dbA = new Database(':memory:');
    const dbUnsynced = new Database(':memory:');
    const nodeA = new ClusterGroupRuntime({ db: dbA, nodeId: 'node-a', secretStore: createEphemeralClusterSecretStore(), clock });
    const nodeUnsynced = new ClusterGroupRuntime({
      db: dbUnsynced,
      nodeId: 'node-unsynced',
      secretStore: createEphemeralClusterSecretStore(),
      clock,
    });

    try {
      await nodeA.createGroup({ name: 'Tx Atomic Group' });
      const initialAuthCount = dbA
        .query<{ cnt: number }, []>('SELECT COUNT(*) AS cnt FROM mod_cluster_authority')
        .get()!.cnt;
      expect(initialAuthCount).toBeGreaterThanOrEqual(3);

      // Inject mid-loop failure on mod_cluster_authority insert -> DELETE must roll back!
      dbA.exec(`
        CREATE TRIGGER fail_authority_boom
        BEFORE INSERT ON mod_cluster_authority
        WHEN NEW.entry_key = 'job:boom'
        BEGIN
          SELECT RAISE(ABORT, 'inject-authority-failure');
        END;
      `);
      expect(() =>
        nodeA.mutateAuthority({ action: 'issue', kind: 'job', id: 'boom', state: { x: 1 } }),
      ).toThrow(/inject-authority-failure/);
      const afterFailedAuthCount = dbA
        .query<{ cnt: number }, []>('SELECT COUNT(*) AS cnt FROM mod_cluster_authority')
        .get()!.cnt;
      expect(afterFailedAuthCount).toBe(initialAuthCount);

      // Inject mid-loop failure on mod_cluster_config_replica insert -> DELETE must roll back!
      nodeA.setReplicatedConfig('automation.ok', 'persisted-value');
      dbA.exec(`
        CREATE TRIGGER fail_config_boom
        BEFORE INSERT ON mod_cluster_config_replica
        WHEN NEW.path = 'automation.boom'
        BEGIN
          SELECT RAISE(ABORT, 'inject-config-failure');
        END;
      `);
      expect(() => nodeA.setReplicatedConfig('automation.boom', 'bad')).toThrow(/inject-config-failure/);
      const configRows = dbA
        .query<{ path: string }, []>('SELECT path FROM mod_cluster_config_replica')
        .all();
      expect(configRows.map((r) => r.path)).toEqual(['automation.ok']);

      // Inject mid-loop failure on mod_cluster_config_held insert -> DELETE must roll back!
      nodeUnsynced.setReplicatedConfig('automation.held1', 'queued-value');
      dbUnsynced.exec(`
        CREATE TRIGGER fail_held_boom
        BEFORE INSERT ON mod_cluster_config_held
        WHEN NEW.path = 'automation.held_boom'
        BEGIN
          SELECT RAISE(ABORT, 'inject-held-failure');
        END;
      `);
      expect(() => nodeUnsynced.setReplicatedConfig('automation.held_boom', 'bad')).toThrow(/inject-held-failure/);
      const heldRows = dbUnsynced
        .query<{ path: string }, []>('SELECT path FROM mod_cluster_config_held')
        .all();
      expect(heldRows.map((r) => r.path)).toEqual(['automation.held1']);
    } finally {
      await nodeA.dispose();
      await nodeUnsynced.dispose();
      dbA.close();
      dbUnsynced.close();
    }
  });
});
