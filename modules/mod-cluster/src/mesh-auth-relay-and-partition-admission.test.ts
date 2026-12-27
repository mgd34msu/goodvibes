import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import {
  authorityEntryKey,
  canonicalJson,
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  ClusterGroupRuntime,
  createEphemeralClusterSecretStore,
  FakeClusterClock,
  generateNodeKeyBundle,
  isEffectivelyRevoked,
  MemoryClusterMesh,
  signWithIdentity,
  WsMeshTransport,
  type ClusterEnvelope,
  type ClusterTransport,
  type SignedAuthorityDelta,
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

function readPersistedMaterial(
  store: ReturnType<typeof createEphemeralClusterSecretStore>,
): PersistedMaterialShape {
  const raw = store.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY);
  if (!raw) throw new Error('Missing persisted group material');
  return JSON.parse(raw) as PersistedMaterialShape;
}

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

function waitForSocketOpen(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('WebSocket error before open')), { once: true });
  });
}

function waitForSocketMessage(ws: WebSocket): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    ws.addEventListener(
      'message',
      (ev) => {
        resolve(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString('utf8'));
      },
      { once: true },
    );
    ws.addEventListener('error', () => reject(new Error('WebSocket error before message')), { once: true });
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

describe('security & convergence regressions', () => {
  test('cross-peer mesh.auth challenge relay and targetNodeId-less legacy frames are rejected fail-closed while genuine peer auth succeeds', async () => {
    const clock = new FakeClusterClock(1_766_100_000_000);
    const dbA = openMemDb();
    const dbB = openMemDb();
    const dbC = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();
    const storeC = createEphemeralClusterSecretStore();

    const meshA = new WsMeshTransport(undefined, undefined, { nowFn: () => clock.now() });
    const meshC = new WsMeshTransport(undefined, undefined, { nowFn: () => clock.now() });

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      clock,
      secretStore: storeA,
      transport: meshA,
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      clock,
      secretStore: storeB,
    });
    const nodeC = new ClusterGroupRuntime({
      db: dbC,
      nodeId: 'node-c',
      clock,
      secretStore: storeC,
      transport: meshC,
    });

    let mitmServer: ReturnType<typeof Bun.serve> | null = null;
    const socketsToClose: WebSocket[] = [];

    try {
      const created = await nodeA.createGroup({ name: 'r15-auth-binding' });
      const keysB = generateNodeKeyBundle();
      const keysC = generateNodeKeyBundle();

      const admitB = await nodeA.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'node-b',
        candidateLabel: 'node-b',
        candidateVersion: '4.1.0',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
      });
      expect(admitB.ok).toBe(true);
      if (!admitB.ok) throw new Error(admitB.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      const admitC = await nodeA.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'node-c',
        candidateLabel: 'node-c',
        candidateVersion: '4.1.0',
        candidatePublicKeys: {
          identityPublicPem: keysC.identityPublicPem,
          agreementPublicPem: keysC.agreementPublicPem,
        },
      });
      expect(admitC.ok).toBe(true);
      if (!admitC.ok) throw new Error(admitC.reason);
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);

      const infoC = meshC.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-c' });

      // Step 1: Compromised active peer node-b opens an inbound WS to node-c claiming peerId=node-a
      //         and captures node-c's real mesh.challenge.
      const relayWsToC = new WebSocket(`${infoC.url}?peerId=node-a`);
      socketsToClose.push(relayWsToC);
      const challengeFromCP = waitForSocketMessage(relayWsToC);
      await waitForSocketOpen(relayWsToC);
      const challengeFromC = JSON.parse(await challengeFromCP) as { kind: string; challenge: string };
      expect(challengeFromC.kind).toBe('mesh.challenge');
      expect(typeof challengeFromC.challenge).toBe('string');

      // Step 2: Compromised node-b runs a WS server that forwards node-c's challenge to node-a
      //         when node-a connects outbound to node-b, and harvests node-a's real Ed25519-signed mesh.auth.
      let resolveHarvestedAuth: ((raw: string) => void) | null = null;
      const harvestedAuthP = new Promise<string>((resolve) => {
        resolveHarvestedAuth = resolve;
      });
      mitmServer = Bun.serve<undefined>({
        hostname: '127.0.0.1',
        port: 0,
        fetch(req, server) {
          if (server.upgrade(req, { data: undefined })) return undefined;
          return new Response('upgrade required', { status: 426 });
        },
        websocket: {
          open(ws) {
            ws.send(JSON.stringify({ kind: 'mesh.challenge', challenge: challengeFromC.challenge }));
          },
          message(_ws, msg) {
            const raw = typeof msg === 'string' ? msg : Buffer.from(msg).toString('utf8');
            try {
              const parsed = JSON.parse(raw) as { kind?: unknown };
              if (parsed.kind === 'mesh.auth' && resolveHarvestedAuth) {
                const cb = resolveHarvestedAuth;
                resolveHarvestedAuth = null;
                cb(raw);
              }
            } catch {
              // ignore non-JSON
            }
          },
        },
      });

      const mitmUrl = `ws://127.0.0.1:${mitmServer.port}`;
      // connectPeer waits for mutual Ed25519 auth (mesh.auth.ok) which mitmServer never sends;
      // harvest node-a's outbound mesh.auth, verify mitmServer is never considered authenticated, then disconnect cleanly.
      const mitmConnectP = meshA.connectPeer({ peerId: 'node-b', url: mitmUrl }, { localNodeId: 'node-a' });
      const harvestedAuthRaw = await harvestedAuthP;
      expect(meshA.connectedPeerIds()).not.toContain('node-b');
      meshA.disconnectPeer('node-b');
      await expect(mitmConnectP).rejects.toThrow('ended by a newer one');
      const harvestedAuth = JSON.parse(harvestedAuthRaw) as Record<string, unknown>;
      expect(harvestedAuth.kind).toBe('mesh.auth');
      expect(harvestedAuth.nodeId).toBe('node-a');
      expect(harvestedAuth.targetNodeId).toBe('node-b');
      expect(harvestedAuth.challenge).toBe(challengeFromC.challenge);
      expect(typeof harvestedAuth.signature).toBe('string');

      // Step 3A: Compromised node-b replays node-a's genuine mesh.auth (bound to targetNodeId='node-b')
      //          verbatim to node-c -> MUST be rejected fail-closed with 1008 after auth failure budget!
      const rejectedBeforeRelay = nodeC.getTelemetry().rejectedFrames;
      const relayClosedP = waitForSocketClose(relayWsToC);
      for (let i = 0; i < 5; i += 1) {
        relayWsToC.send(harvestedAuthRaw);
      }
      const relayClose = await relayClosedP;
      expect(relayClose.code).toBe(1008);
      expect(meshC.authenticatedPeerIds()).not.toContain('node-a');
      expect(nodeC.getTelemetry().rejectedFrames).toBeGreaterThanOrEqual(rejectedBeforeRelay + 5);
      expect(nodeC.getTelemetry().lastRejectionReason).toMatch(/targetNodeId mismatch/i);

      // Step 3B: Tampering targetNodeId from 'node-b' -> 'node-c' without re-signing MUST fail signature verification.
      const tamperWsToC = new WebSocket(`${infoC.url}?peerId=node-a`);
      socketsToClose.push(tamperWsToC);
      const challengeForTamperP = waitForSocketMessage(tamperWsToC);
      await waitForSocketOpen(tamperWsToC);
      const challengeForTamper = JSON.parse(await challengeForTamperP) as { kind: string; challenge: string };
      expect(challengeForTamper.kind).toBe('mesh.challenge');

      const matA = readPersistedMaterial(storeA);
      const signedForB = {
        kind: 'mesh.auth',
        groupId: created.groupId,
        nodeId: 'node-a',
        targetNodeId: 'node-b',
        challenge: challengeForTamper.challenge,
        ts: clock.now(),
      };
      const sigForB = signWithIdentity(matA.nodeKeys.identityPrivatePem, canonicalJson(signedForB));
      const tamperedFrame = JSON.stringify({
        ...signedForB,
        targetNodeId: 'node-c',
        signature: sigForB,
      });
      const tamperClosedP = waitForSocketClose(tamperWsToC);
      for (let i = 0; i < 5; i += 1) {
        tamperWsToC.send(tamperedFrame);
      }
      const tamperClose = await tamperClosedP;
      expect(tamperClose.code).toBe(1008);
      expect(meshC.authenticatedPeerIds()).not.toContain('node-a');
      expect(nodeC.getTelemetry().lastRejectionReason).toMatch(/Invalid Ed25519 signature/i);

      // Step 3C: Legacy mesh.auth omitting targetNodeId (even validly signed with node-a's real key!)
      //          MUST be rejected fail-closed with zero backward-compat fallback.
      const legacyWsToC = new WebSocket(`${infoC.url}?peerId=node-a`);
      socketsToClose.push(legacyWsToC);
      const challengeForLegacyP = waitForSocketMessage(legacyWsToC);
      await waitForSocketOpen(legacyWsToC);
      const challengeForLegacy = JSON.parse(await challengeForLegacyP) as { kind: string; challenge: string };
      expect(challengeForLegacy.kind).toBe('mesh.challenge');

      const legacyUnsigned = {
        kind: 'mesh.auth',
        groupId: created.groupId,
        nodeId: 'node-a',
        challenge: challengeForLegacy.challenge,
        ts: clock.now(),
      };
      const legacyFrame = JSON.stringify({
        ...legacyUnsigned,
        signature: signWithIdentity(matA.nodeKeys.identityPrivatePem, canonicalJson(legacyUnsigned)),
      });
      const legacyClosedP = waitForSocketClose(legacyWsToC);
      for (let i = 0; i < 5; i += 1) {
        legacyWsToC.send(legacyFrame);
      }
      const legacyClose = await legacyClosedP;
      expect(legacyClose.code).toBe(1008);
      expect(meshC.authenticatedPeerIds()).not.toContain('node-a');
      expect(nodeC.getTelemetry().lastRejectionReason).toMatch(/targetNodeId mismatch/i);

      // Step 4: Positive control — genuine node-a -> node-c connection authenticates cleanly
      //         and delivers an encrypted application envelope.
      const authDone = waitForPeerAuthenticated(meshC, 'node-a');
      await meshA.connectPeer({ peerId: 'node-c', url: infoC.url }, { localNodeId: 'node-a' });
      await authDone;
      expect(meshC.authenticatedPeerIds()).toContain('node-a');

      const envP = waitForEnvelope(nodeC, (env) => env.kind === 'r15.probe');
      nodeA.sendEnvelope('r15.probe', { ok: true }, 'node-c');
      const received = await envP;
      expect(received.senderId).toBe('node-a');
      expect(received.payload).toEqual({ ok: true });
    } finally {
      for (const ws of socketsToClose) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      mitmServer?.stop(true);
      await nodeA.dispose();
      await nodeB.dispose();
      await nodeC.dispose();
      meshA.dispose();
      meshC.dispose();
      dbA.close();
      dbB.close();
      dbC.close();
    }
  });

  test('concurrent partitioned admitMember(node-b, B1 vs B2) at gen=1 rotates to gen=2 on heal with zero ping-pong and locks superseded B1 out', async () => {
    const clock = new FakeClusterClock(1_766_200_000_000);
    const mesh = new MemoryClusterMesh();
    const dbA = openMemDb();
    const dbC = openMemDb();
    const dbB1 = openMemDb();
    const dbB2 = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeC = createEphemeralClusterSecretStore();
    const storeB1 = createEphemeralClusterSecretStore();
    const storeB2 = createEphemeralClusterSecretStore();

    // Wrap mesh transports to observe authority.signed broadcasts and verify zero rotation ping-pong
    let authorityDeltaBroadcasts = 0;
    const capturedSignedDeltasBySender = new Map<string, SignedAuthorityDelta[]>();
    const wrapTransport = (nodeId: string, base: ClusterTransport): ClusterTransport => ({
      send(peerId, raw) {
        try {
          const parsed = JSON.parse(raw) as { kind?: unknown; delta?: SignedAuthorityDelta };
          if (parsed.kind === 'authority.signed' && parsed.delta) {
            authorityDeltaBroadcasts += 1;
            const list = capturedSignedDeltasBySender.get(nodeId) ?? [];
            list.push(parsed.delta);
            capturedSignedDeltasBySender.set(nodeId, list);
          }
        } catch {
          // ignore
        }
        base.send(peerId, raw);
      },
      onMessage(handler) {
        return base.onMessage(handler);
      },
      close() {
        base.close();
      },
    });

    // Isolated transport for superseded nodeB(B1) so we can send raw frames from B1 and deliver deltas to B1
    const deliverToB1: { fn: ((fromPeerId: string, raw: string) => void) | null } = { fn: null };
    const sentByB1: Array<{ readonly peerId: string; readonly raw: string }> = [];
    const transportB1: ClusterTransport = {
      send(peerId, raw) {
        sentByB1.push({ peerId, raw });
      },
      onMessage(handler) {
        deliverToB1.fn = handler;
        return () => {
          deliverToB1.fn = null;
        };
      },
      close() {
        deliverToB1.fn = null;
      },
    };

    const transportA = wrapTransport('node-a', mesh.attach('node-a'));
    const transportC = wrapTransport('node-c', mesh.attach('node-c'));
    const transportB2 = wrapTransport('node-b', mesh.attach('node-b'));

    const deliverDirectToA: { fn: ((fromPeerId: string, raw: string) => void) | null } = { fn: null };
    const deliverDirectToC: { fn: ((fromPeerId: string, raw: string) => void) | null } = { fn: null };
    const deliverDirectToB2: { fn: ((fromPeerId: string, raw: string) => void) | null } = { fn: null };
    const spyWrap = (
      base: ClusterTransport,
      box: { fn: ((fromPeerId: string, raw: string) => void) | null },
    ): ClusterTransport => ({
      send(peerId, raw) {
        base.send(peerId, raw);
      },
      onMessage(handler) {
        box.fn = handler;
        const off = base.onMessage(handler);
        return () => {
          box.fn = null;
          off();
        };
      },
      close() {
        box.fn = null;
        base.close();
      },
    });

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      version: '4.1.0',
      clock,
      secretStore: storeA,
      transport: spyWrap(transportA, deliverDirectToA),
    });
    const nodeC = new ClusterGroupRuntime({
      db: dbC,
      nodeId: 'node-c',
      version: '4.1.0',
      clock,
      secretStore: storeC,
      transport: spyWrap(transportC, deliverDirectToC),
    });
    const nodeB1 = new ClusterGroupRuntime({
      db: dbB1,
      nodeId: 'node-b',
      label: 'node-b-1',
      version: '4.1.0',
      clock,
      secretStore: storeB1,
      transport: transportB1,
    });
    const nodeB2 = new ClusterGroupRuntime({
      db: dbB2,
      nodeId: 'node-b',
      label: 'node-b-2',
      version: '4.1.0',
      clock,
      secretStore: storeB2,
      transport: spyWrap(transportB2, deliverDirectToB2),
    });

    try {
      // 1. node-a creates group (gen=1) and admits node-c (still gen=1; key-epoch:1 only pins node-a).
      const created = await nodeA.createGroup({ name: 'r15-keypair-supersede' });
      const keysC = generateNodeKeyBundle();
      const admitC = await nodeA.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'node-c',
        candidateLabel: 'node-c',
        candidateVersion: '4.1.0',
        candidatePublicKeys: {
          identityPublicPem: keysC.identityPublicPem,
          agreementPublicPem: keysC.agreementPublicPem,
        },
      });
      expect(admitC.ok).toBe(true);
      if (!admitC.ok) throw new Error(admitC.reason);
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);
      expect(nodeA.getStatus().keyGeneration).toBe(1);
      expect(nodeC.getStatus().keyGeneration).toBe(1);

      const epoch1Before = nodeA.getAuthorityDocument()?.entries[authorityEntryKey('key-epoch', '1')];
      expect(epoch1Before).toBeDefined();
      expect(epoch1Before?.state.recipientNodeIds).toEqual(['node-a']);

      // 2. Partition node-a <-> node-c (and isolate node-b on C's side from node-a during the partition).
      mesh.setPartition('node-a', 'node-c', true);
      mesh.setPartition('node-a', 'node-b', true);

      // Advance clock once; both partitioned nodes concurrently admit 'node-b' at the SAME timestamp
      // with distinct keypairs B1 (on node-a) and B2 (on node-c). Tie-break 'node-c' > 'node-a' will
      // supersede B1 -> B2 on the same slot 'member:node-b' with ZERO tombstones.
      clock.advance(1_000);
      const keysB1 = generateNodeKeyBundle();
      const keysB2 = generateNodeKeyBundle();

      const admitB1 = await nodeA.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'node-b',
        candidateLabel: 'node-b-1',
        candidateVersion: '4.1.0',
        candidatePublicKeys: {
          identityPublicPem: keysB1.identityPublicPem,
          agreementPublicPem: keysB1.agreementPublicPem,
        },
      });
      expect(admitB1.ok).toBe(true);
      if (!admitB1.ok) throw new Error(admitB1.reason);
      expect(nodeB1.joinFromAdmissionBundle({ nodeKeys: keysB1, bundle: admitB1.bundle }).ok).toBe(true);

      const admitB2 = await nodeC.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'node-b',
        candidateLabel: 'node-b-2',
        candidateVersion: '4.1.0',
        candidatePublicKeys: {
          identityPublicPem: keysB2.identityPublicPem,
          agreementPublicPem: keysB2.agreementPublicPem,
        },
      });
      expect(admitB2.ok).toBe(true);
      if (!admitB2.ok) throw new Error(admitB2.reason);
      expect(nodeB2.joinFromAdmissionBundle({ nodeKeys: keysB2, bundle: admitB2.bundle }).ok).toBe(true);

      // Verify pre-heal invariants: all 4 runtimes are on gen=1, zero revoked member entries,
      // and superseded B1 genuinely holds the active gen=1 symmetric key.
      expect(nodeA.getStatus().keyGeneration).toBe(1);
      expect(nodeC.getStatus().keyGeneration).toBe(1);
      expect(nodeB1.getStatus().keyGeneration).toBe(1);
      expect(nodeB2.getStatus().keyGeneration).toBe(1);

      const preHealEnvelopesAtA: ClusterEnvelope[] = [];
      const offA = nodeA.onEnvelope((env) => preHealEnvelopesAtA.push(env));
      const b1Gen1Env = nodeB1.sendEnvelope('r15.b1.preheal', { from: 'B1' }, 'node-a');
      expect(b1Gen1Env.gen).toBe(1);
      deliverDirectToA.fn?.('node-b', JSON.stringify(b1Gen1Env));
      expect(preHealEnvelopesAtA.some((e) => e.kind === 'r15.b1.preheal')).toBe(true);

      // 3. Heal partition between {node-a, node-c, node-b(B2)} and deliver node-c's gen=1 admission delta to node-a!
      mesh.setPartition('node-a', 'node-c', false);
      mesh.setPartition('node-a', 'node-b', false);

      const broadcastsBeforeHeal = authorityDeltaBroadcasts;
      clock.advance(1_000);
      deliverDirectToA.fn?.('node-c', JSON.stringify({ kind: 'authority.signed', delta: admitB2.bundle.authorityDelta }));

      // node-a observed B1 -> B2 keypair supersession on 'member:node-b' with zero tombstones,
      // MUST rotate immediately to gen=2 (revoking gen=1), and broadcast gen=2 to {node-c, node-b(B2)}.
      expect(nodeA.getStatus().keyGeneration).toBe(2);
      expect(nodeC.getStatus().keyGeneration).toBe(2);
      expect(nodeB2.getStatus().keyGeneration).toBe(2);

      // Verify ZERO rotation ping-pong: only node-a's single gen=2 delta was broadcast during heal!
      expect(authorityDeltaBroadcasts - broadcastsBeforeHeal).toBe(1);

      // Verify key-epoch:1 is revoked and key-epoch:2 pins {node-a, node-b(B2), node-c} across all active nodes.
      const expectedB2Digest = digestAgreementPem(keysB2.agreementPublicPem);
      for (const rt of [nodeA, nodeC, nodeB2]) {
        const doc = rt.getAuthorityDocument();
        expect(doc).not.toBeNull();
        if (!doc) throw new Error('Missing authority doc');
        expect(isEffectivelyRevoked(doc, 'key-epoch', '1')).toBe(true);
        expect(isEffectivelyRevoked(doc, 'key-epoch', '2')).toBe(false);
        expect(isEffectivelyRevoked(doc, 'member', 'node-b')).toBe(false);
        const memberB = doc.entries[authorityEntryKey('member', 'node-b')];
        expect(memberB?.revoked).toBeUndefined();
        expect(memberB?.state.agreementPublicPem).toBe(keysB2.agreementPublicPem);
        const epoch2 = doc.entries[authorityEntryKey('key-epoch', '2')];
        expect(epoch2?.state.recipientNodeIds).toEqual(['node-a', 'node-b', 'node-c']);
        const digests = epoch2?.state.recipientAgreementKeyDigests as Record<string, string>;
        expect(digests['node-b']).toBe(expectedB2Digest);
      }

      // Re-delivering node-a's gen=2 delta to node-c and node-b(B2) must be completely idempotent (zero re-rotation!).
      const deltasFromA = capturedSignedDeltasBySender.get('node-a') ?? [];
      const gen2DeltaFromA = deltasFromA[deltasFromA.length - 1];
      expect(gen2DeltaFromA).toBeDefined();
      if (!gen2DeltaFromA) throw new Error('Expected gen=2 delta from node-a');
      const broadcastsAfterConverge = authorityDeltaBroadcasts;
      deliverDirectToC.fn?.('node-a', JSON.stringify({ kind: 'authority.signed', delta: gen2DeltaFromA }));
      deliverDirectToB2.fn?.('node-a', JSON.stringify({ kind: 'authority.signed', delta: gen2DeltaFromA }));
      expect(nodeA.getStatus().keyGeneration).toBe(2);
      expect(nodeC.getStatus().keyGeneration).toBe(2);
      expect(nodeB2.getStatus().keyGeneration).toBe(2);
      expect(authorityDeltaBroadcasts).toBe(broadcastsAfterConverge);

      // 4. Superseded keypair B1 is completely LOCKED OUT of gen=2:
      //    4a. Any gen=1 envelope sealed by B1 is rejected by node-a, node-c, and node-b(B2).
      const b1ForgedAfterHeal = nodeB1.sendEnvelope('r15.b1.postheal', { from: 'B1-stale' }, '*');
      expect(b1ForgedAfterHeal.gen).toBe(1);

      const postHealEnvelopesC: ClusterEnvelope[] = [];
      const offC = nodeC.onEnvelope((env) => postHealEnvelopesC.push(env));
      const postHealEnvelopesB2: ClusterEnvelope[] = [];
      const offB2 = nodeB2.onEnvelope((env) => postHealEnvelopesB2.push(env));

      const rejA = nodeA.getTelemetry().rejectedFrames;
      const rejC = nodeC.getTelemetry().rejectedFrames;
      const rejB2 = nodeB2.getTelemetry().rejectedFrames;

      deliverDirectToA.fn?.('node-b', JSON.stringify(b1ForgedAfterHeal));
      deliverDirectToC.fn?.('node-b', JSON.stringify(b1ForgedAfterHeal));
      deliverDirectToB2.fn?.('node-b', JSON.stringify(b1ForgedAfterHeal));

      expect(preHealEnvelopesAtA.some((e) => e.kind === 'r15.b1.postheal')).toBe(false);
      expect(postHealEnvelopesC.some((e) => e.kind === 'r15.b1.postheal')).toBe(false);
      expect(postHealEnvelopesB2.some((e) => e.kind === 'r15.b1.postheal')).toBe(false);
      expect(nodeA.getTelemetry().rejectedFrames).toBeGreaterThan(rejA);
      expect(nodeC.getTelemetry().rejectedFrames).toBeGreaterThan(rejC);
      expect(nodeB2.getTelemetry().rejectedFrames).toBeGreaterThan(rejB2);

      //    4b. Even if B1 intercepts node-a's gen=2 authority.signed delta, B1 cannot unseal gen=2
      //        and is self-revoked when applying the winning B2 member record.
      deliverToB1.fn?.('node-a', JSON.stringify({ kind: 'authority.signed', delta: gen2DeltaFromA }));
      expect(nodeB1.isMemberRevoked('node-b')).toBe(true);
      expect(nodeB1.getStatus().keyGeneration).toBe(1);
      expect(readPersistedMaterial(storeB1).keyEpochs.every((e) => e.revoked === true)).toBe(true);
      expect(() => nodeB1.sendEnvelope('r15.b1.afterrevoked', { nope: true })).toThrow(
        /revoked|no active symmetric group key/i,
      );

      //    4c. Active gen=2 members {node-a, node-c, node-b(B2)} exchange gen=2 envelopes cleanly!
      const envFromB2 = nodeB2.sendEnvelope('r15.b2.gen2', { ok: 'B2-active' }, '*');
      expect(envFromB2.gen).toBe(2);
      expect(preHealEnvelopesAtA.some((e) => e.kind === 'r15.b2.gen2')).toBe(true);
      expect(postHealEnvelopesC.some((e) => e.kind === 'r15.b2.gen2')).toBe(true);

      offA();
      offC();
      offB2();
    } finally {
      await nodeA.dispose();
      await nodeC.dispose();
      await nodeB1.dispose();
      await nodeB2.dispose();
      dbA.close();
      dbC.close();
      dbB1.close();
      dbB2.close();
    }
  });

  test('same-generation key-epoch tie-break refuses replaceCurrentGeneration when rotatedActivePeerIds is missing from recipientAgreementKeyDigests', async () => {
    const clock = new FakeClusterClock(1_766_300_000_000);
    const mesh = new MemoryClusterMesh();
    const dbA = openMemDb();
    const dbC = openMemDb();
    const dbB1 = openMemDb();
    const dbB2 = openMemDb();
    const storeA = createEphemeralClusterSecretStore();
    const storeC = createEphemeralClusterSecretStore();
    const storeB1 = createEphemeralClusterSecretStore();
    const storeB2 = createEphemeralClusterSecretStore();

    const deliverDirectToA: { fn: ((fromPeerId: string, raw: string) => void) | null } = { fn: null };
    const transportA = mesh.attach('node-a');
    const spyA: ClusterTransport = {
      send: (peerId, raw) => transportA.send(peerId, raw),
      onMessage: (handler) => {
        deliverDirectToA.fn = handler;
        const off = transportA.onMessage(handler);
        return () => {
          deliverDirectToA.fn = null;
          off();
        };
      },
      close: () => {
        deliverDirectToA.fn = null;
        transportA.close();
      },
    };

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      clock,
      secretStore: storeA,
      transport: spyA,
    });
    const nodeC = new ClusterGroupRuntime({
      db: dbC,
      nodeId: 'node-c',
      clock,
      secretStore: storeC,
      transport: mesh.attach('node-c'),
    });
    const nodeB1 = new ClusterGroupRuntime({
      db: dbB1,
      nodeId: 'node-b',
      clock,
      secretStore: storeB1,
    });
    const nodeB2 = new ClusterGroupRuntime({
      db: dbB2,
      nodeId: 'node-b',
      clock,
      secretStore: storeB2,
      transport: mesh.attach('node-b'),
    });

    try {
      const created = await nodeA.createGroup({ name: 'r15-same-gen-tiebreak' });
      const keysC = generateNodeKeyBundle();
      const admitC = await nodeA.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'node-c',
        candidateLabel: 'node-c',
        candidateVersion: '4.1.0',
        candidatePublicKeys: {
          identityPublicPem: keysC.identityPublicPem,
          agreementPublicPem: keysC.agreementPublicPem,
        },
      });
      expect(admitC.ok).toBe(true);
      if (!admitC.ok) throw new Error(admitC.reason);
      expect(nodeC.joinFromAdmissionBundle({ nodeKeys: keysC, bundle: admitC.bundle }).ok).toBe(true);

      // Partition node-a and node-c
      mesh.setPartition('node-a', 'node-c', true);
      mesh.setPartition('node-a', 'node-b', true);

      // Both nodes independently rotate to gen=2 BEFORE admitting node-b (so neither key-epoch:2 pins node-b),
      // with node-c's key-epoch:2 timestamp strictly newer so node-c's key-epoch:2 wins the same-gen tie-break!
      clock.advance(1_000);
      expect((await nodeA.rotateKeys()).keyGeneration).toBe(2);
      clock.advance(1_000);
      expect((await nodeC.rotateKeys()).keyGeneration).toBe(2);

      // Both nodes admit node-b during gen=2 with distinct keypairs (B2 newer so B2 wins member:node-b).
      const keysB1 = generateNodeKeyBundle();
      const keysB2 = generateNodeKeyBundle();
      clock.advance(1_000);
      const admitB1 = await nodeA.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'node-b',
        candidateLabel: 'node-b-1',
        candidateVersion: '4.1.0',
        candidatePublicKeys: {
          identityPublicPem: keysB1.identityPublicPem,
          agreementPublicPem: keysB1.agreementPublicPem,
        },
      });
      expect(admitB1.ok).toBe(true);
      if (!admitB1.ok) throw new Error(admitB1.reason);
      expect(nodeB1.joinFromAdmissionBundle({ nodeKeys: keysB1, bundle: admitB1.bundle }).ok).toBe(true);

      clock.advance(1_000);
      const admitB2 = await nodeC.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'node-b',
        candidateLabel: 'node-b-2',
        candidateVersion: '4.1.0',
        candidatePublicKeys: {
          identityPublicPem: keysB2.identityPublicPem,
          agreementPublicPem: keysB2.agreementPublicPem,
        },
      });
      expect(admitB2.ok).toBe(true);
      if (!admitB2.ok) throw new Error(admitB2.reason);
      expect(nodeB2.joinFromAdmissionBundle({ nodeKeys: keysB2, bundle: admitB2.bundle }).ok).toBe(true);

      expect(nodeA.getStatus().keyGeneration).toBe(2);
      expect(nodeC.getStatus().keyGeneration).toBe(2);
      expect(nodeB2.getStatus().keyGeneration).toBe(2);

      // Heal partition and deliver node-c's delta to node-a:
      // node-c's key-epoch:2 wins (localCurrentCommitmentOk === false) AND B1 -> B2 (rotatedActivePeerIds = ['node-b']).
      // Because node-c's key-epoch:2 does NOT pin node-b in recipientAgreementKeyDigests, node-a MUST refuse
      // replaceCurrentGeneration and rotate cleanly to gen=3 pinning {node-a, node-b(B2), node-c}!
      mesh.setPartition('node-a', 'node-c', false);
      mesh.setPartition('node-a', 'node-b', false);
      clock.advance(1_000);
      deliverDirectToA.fn?.('node-c', JSON.stringify({ kind: 'authority.signed', delta: admitB2.bundle.authorityDelta }));

      expect(nodeA.getStatus().keyGeneration).toBe(3);
      expect(nodeC.getStatus().keyGeneration).toBe(3);
      expect(nodeB2.getStatus().keyGeneration).toBe(3);

      const expectedB2Digest = digestAgreementPem(keysB2.agreementPublicPem);
      for (const rt of [nodeA, nodeC, nodeB2]) {
        const doc = rt.getAuthorityDocument();
        expect(doc).not.toBeNull();
        if (!doc) throw new Error('Missing authority doc');
        expect(isEffectivelyRevoked(doc, 'key-epoch', '2')).toBe(true);
        const epoch3 = doc.entries[authorityEntryKey('key-epoch', '3')];
        expect(epoch3?.state.recipientNodeIds).toEqual(['node-a', 'node-b', 'node-c']);
        const digests = epoch3?.state.recipientAgreementKeyDigests as Record<string, string>;
        expect(digests['node-b']).toBe(expectedB2Digest);
      }
    } finally {
      await nodeA.dispose();
      await nodeC.dispose();
      await nodeB1.dispose();
      await nodeB2.dispose();
      dbA.close();
      dbC.close();
      dbB1.close();
      dbB2.close();
    }
  });
});
