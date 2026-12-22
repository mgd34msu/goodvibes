import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  canonicalJson,
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  ClusterGroupRuntime,
  createEphemeralClusterSecretStore,
  ElectionNode,
  FakeClusterClock,
  generateNodeKeyBundle,
  MAX_CATCHUP_FENCING_TOKEN,
  MAX_WIRE_FRAME_BYTES,
  MemoryClusterMesh,
  signWithIdentity,
  surfaceIdFor,
  telegramSurface,
  WsMeshTransport,
  type ClusterTransport,
  type ElectionMessage,
  type InboundAuthAttempt,
  type InboundAuthDecision,
  type SignedAuthorityDelta,
  type WsLikeSocket,
} from './index.ts';

function openMemDb(): Database {
  return new Database(':memory:');
}

class FakeOutboundWs implements WsLikeSocket {
  readyState = 1;
  bufferedAmount = 0;
  readonly sent: string[] = [];
  closed = false;
  throwOnSend = false;
  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();

  send(data: string): void {
    if (this.throwOnSend) {
      throw new Error('simulated outbound send failure');
    }
    this.sent.push(data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close', {});
  }

  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (ev: { data?: unknown }) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener as (ev: unknown) => void);
  }

  emit(type: string, ev: unknown): void {
    for (const cb of [...(this.listeners.get(type) ?? [])]) {
      cb(ev);
    }
  }
}

describe('Cluster fencing monotonicity, outbound pre-auth caps, peer disconnect symmetry, and recovery', () => {
  test('ElectionNode accepts bounded remote fencing token advances above MAX_CATCHUP_FENCING_TOKEN and fences split-brain peers', async () => {
    const clock = new FakeClusterClock(1_770_000_000_000);
    const surface = telegramSurface('bot-high-fence');
    const sid = surfaceIdFor(surface);
    const sentA: ElectionMessage[] = [];
    const sentC: ElectionMessage[] = [];

    const nodeA = new ElectionNode({
      nodeId: 'node-a',
      version: '4.1.0',
      clock,
      send: (msg) => sentA.push(msg),
    });
    const nodeC = new ElectionNode({
      nodeId: 'node-c',
      version: '4.0.0',
      clock,
      send: (msg) => sentC.push(msg),
    });

    try {
      nodeA.registerGate({ id: 'g-a', surface, start: async () => {}, stop: async () => {} });
      nodeC.registerGate({ id: 'g-c', surface, start: async () => {}, stop: async () => {} });

      // Both nodes catch up to MAX_CATCHUP_FENCING_TOKEN
      nodeA.syncFencingToken(sid, MAX_CATCHUP_FENCING_TOKEN);
      nodeC.syncFencingToken(sid, MAX_CATCHUP_FENCING_TOKEN);

      // Node A wins and mints MAX_CATCHUP_FENCING_TOKEN + 1
      nodeA.start();
      clock.advance(10_000);
      await nodeA.waitUntilSettled();
      expect(nodeA.holdsSurface(sid)).toBe(true);
      const tokenA = nodeA.fencingTokenOf(sid);
      expect(tokenA).toBe(MAX_CATCHUP_FENCING_TOKEN + 1);

      // Node C receives A's holding announce at MAX_CATCHUP_FENCING_TOKEN + 1 and advances highestSeen
      nodeC.start();
      nodeC.handleMessage({
        type: 'announce',
        nodeId: 'node-a',
        version: '4.1.0',
        surfaceId: sid,
        holdings: 1,
        state: 'holding',
        fencingToken: tokenA,
      });
      expect(nodeC.getFencingTokens()[sid]).toBe(tokenA);

      // Node A yields with tokenA -> Node C takes over and MUST mint tokenA + 1 (strictly monotonic, no duplicate!)
      nodeC.handleMessage({
        type: 'yield',
        nodeId: 'node-a',
        version: '4.1.0',
        surfaceId: sid,
        reason: 'rebalance',
        fencingToken: tokenA,
      });
      clock.advance(10_000);
      await nodeC.waitUntilSettled();
      expect(nodeC.holdsSurface(sid)).toBe(true);
      expect(nodeC.fencingTokenOf(sid)).toBe(tokenA + 1);

      // Split-brain fencing check above MAX_CATCHUP_FENCING_TOKEN:
      // Surviving leader A (holding tokenA) observes deposed peer announcing the same tokenA -> A MUST bump & fence tokenA!
      nodeA.handleMessage({
        type: 'announce',
        nodeId: 'node-z',
        version: '4.0.0',
        surfaceId: sid,
        holdings: 1,
        state: 'holding',
        fencingToken: tokenA,
      });
      await nodeA.waitUntilSettled();
      expect(nodeA.fencingTokenOf(sid)).toBeGreaterThan(tokenA);
      expect(nodeA.validateFencingToken(sid, tokenA)).toBe(false);
    } finally {
      await nodeA.stop();
      await nodeC.stop();
    }
  });

  test('WsMeshTransport caps pre-auth outbound authority.signed frames and enforces preAuthTimeoutMs', async () => {
    let now = 10_000;
    const sockets: FakeOutboundWs[] = [];
    const transport = new WsMeshTransport(
      () => {
        const ws = new FakeOutboundWs();
        sockets.push(ws);
        return ws;
      },
      async () => [{ address: '127.0.0.1', family: 4 }],
      {
        nowFn: () => now,
        preAuthTimeoutMs: 5_000,
      },
    );
    transport.setOutboundAuthenticator(() => ({ authenticated: false, consumed: true }));
    const received: string[] = [];
    transport.onMessage((_peer, raw) => received.push(raw));

    try {
      // 1. Cap at 2 pre-auth authority.signed notices; 3rd evicts and closes the socket
      await transport.connectPeer({ peerId: 'peer-b', url: 'ws://127.0.0.1:4991' }, { localNodeId: 'node-a', waitForOpenMs: 500 });
      const ws1 = sockets[0]!;
      const notice = JSON.stringify({ kind: 'authority.signed', delta: {} });
      ws1.emit('message', { data: notice });
      ws1.emit('message', { data: notice });
      expect(ws1.closed).toBe(false);
      expect(received).toHaveLength(2);

      ws1.emit('message', { data: notice });
      expect(ws1.closed).toBe(true);
      expect(received).toHaveLength(2);

      // 2. Pre-auth timeout arms on first authority.signed and evicts once preAuthTimeoutMs elapses
      await transport.connectPeer({ peerId: 'peer-c', url: 'ws://127.0.0.1:4992' }, { localNodeId: 'node-a', waitForOpenMs: 500 });
      const ws2 = sockets[1]!;
      ws2.emit('message', { data: notice });
      expect(ws2.closed).toBe(false);
      now += 5_000;
      ws2.emit('message', { data: notice });
      expect(ws2.closed).toBe(true);
    } finally {
      await transport.close();
    }
  });

  test('WsMeshTransport maintains symmetric notifyPeerDisconnected across outbound/inbound teardown and does not emit auth after flush eviction', async () => {
    const outboundSockets: FakeOutboundWs[] = [];
    const transport = new WsMeshTransport(
      () => {
        const ws = new FakeOutboundWs();
        outboundSockets.push(ws);
        return ws;
      },
      async () => [{ address: '127.0.0.1', family: 4 }],
    );
    const authedPeers: string[] = [];
    const disconnectedPeers: string[] = [];
    const liveAtDisconnect: boolean[] = [];

    transport.setOutboundAuthenticator(({ expectedPeerId, raw }) => {
      const parsed = JSON.parse(raw) as { kind?: string };
      return parsed.kind === 'mesh.auth.ok'
        ? { authenticated: true, peerId: expectedPeerId, consumed: true }
        : { authenticated: false, consumed: true };
    });
    transport.setInboundAuthenticator(({ claimedPeerId, raw }) => {
      const parsed = JSON.parse(raw) as { kind?: string };
      return parsed.kind === 'mesh.auth'
        ? { authenticated: true, peerId: claimedPeerId, consumed: true }
        : { authenticated: false, consumed: true };
    });
    transport.onPeerAuthenticated((peerId) => authedPeers.push(peerId));
    transport.onPeerDisconnected((peerId) => {
      disconnectedPeers.push(peerId);
      // Verify inside listener whether any authenticated connection remains for peerId
      const hasLive = (transport as unknown as { hasAuthenticatedConnectionForPeer(p: string): boolean })
        .hasAuthenticatedConnectionForPeer(peerId);
      liveAtDisconnect.push(hasLive);
    });

    try {
      const listening = transport.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-a' });
      const port = listening.port;

      // Open real authenticated inbound WebSocket from peer-b to node-a
      const inboundClient = new WebSocket(`ws://127.0.0.1:${port}/mesh?peerId=peer-b`);
      const inboundOpened = new Promise<void>((resolve, reject) => {
        inboundClient.addEventListener('open', () => resolve(), { once: true });
        inboundClient.addEventListener('error', () => reject(new Error('inbound ws error')), { once: true });
      });
      await inboundOpened;
      const inboundAuthed = new Promise<void>((resolve) => {
        const off = transport.onPeerAuthenticated((p) => {
          if (p === 'peer-b') { off(); resolve(); }
        });
      });
      inboundClient.send(JSON.stringify({ kind: 'mesh.auth' }));
      await inboundAuthed;
      expect(disconnectedPeers).toEqual([]);

      // 1. Failed unauthenticated outbound dial to peer-b MUST NOT fire notifyPeerDisconnected while inbound is live
      await transport.connectPeer({ peerId: 'peer-b', url: 'ws://127.0.0.1:4993' }, { localNodeId: 'node-a', waitForOpenMs: 500 });
      const out1 = outboundSockets[0]!;
      out1.close();
      expect(disconnectedPeers).toEqual([]);

      // 2. Authenticated outbound close MUST NOT fire notifyPeerDisconnected while authenticated inbound is STILL live
      await transport.connectPeer({ peerId: 'peer-b', url: 'ws://127.0.0.1:4993' }, { localNodeId: 'node-a', waitForOpenMs: 500 });
      const out2 = outboundSockets[1]!;
      out2.emit('message', { data: JSON.stringify({ kind: 'mesh.auth.ok' }) });
      out2.close();
      expect(disconnectedPeers).toEqual([]);

      // 3. disconnectPeer('peer-b') with BOTH outbound & inbound live detaches BOTH before firing notifyPeerDisconnected ONCE
      await transport.connectPeer({ peerId: 'peer-b', url: 'ws://127.0.0.1:4993' }, { localNodeId: 'node-a', waitForOpenMs: 500 });
      const out3 = outboundSockets[2]!;
      out3.emit('message', { data: JSON.stringify({ kind: 'mesh.auth.ok' }) });
      transport.disconnectPeer('peer-b');
      expect(disconnectedPeers).toEqual(['peer-b']);
      expect(liveAtDisconnect).toEqual([false]);
      inboundClient.close();

      // 4. Inbound oversized frame (invalid UTF-8 expanding past MAX_WIRE_FRAME_BYTES) MUST fire notifyPeerDisconnected
      const inboundClient2 = new WebSocket(`ws://127.0.0.1:${port}/mesh?peerId=peer-c`);
      await new Promise<void>((resolve, reject) => {
        inboundClient2.addEventListener('open', () => resolve(), { once: true });
        inboundClient2.addEventListener('error', () => reject(new Error('inbound ws2 error')), { once: true });
      });
      const inboundCAuthed = new Promise<void>((resolve) => {
        const off = transport.onPeerAuthenticated((p) => {
          if (p === 'peer-c') { off(); resolve(); }
        });
      });
      inboundClient2.send(JSON.stringify({ kind: 'mesh.auth' }));
      await inboundCAuthed;

      const peerCDisconnected = new Promise<void>((resolve) => {
        const off = transport.onPeerDisconnected((p) => {
          if (p === 'peer-c') { off(); resolve(); }
        });
      });
      // 60 KiB of 0xff bytes is < 128 KiB raw binary, but expands to 180 KiB of U+FFFD (3 bytes each) > MAX_WIRE_FRAME_BYTES!
      const expandingInvalidUtf8 = new Uint8Array(60 * 1024);
      expandingInvalidUtf8.fill(0xff);
      inboundClient2.send(expandingInvalidUtf8);
      await peerCDisconnected;
      expect(disconnectedPeers).toContain('peer-c');
      inboundClient2.close();

      // 5. L-4: Outbound flushOutboundPending eviction on mesh.auth.ok MUST NOT emit notifyPeerAuthenticated!
      const authCountBefore = authedPeers.filter((p) => p === 'peer-d').length;
      await transport.connectPeer({ peerId: 'peer-d', url: 'ws://127.0.0.1:4994' }, { localNodeId: 'node-a', waitForOpenMs: 500 });
      const outD = outboundSockets[outboundSockets.length - 1]!;
      // Enqueue a pending frame while pre-auth, then make ws.send throw during flushOutboundPending
      transport.send('peer-d', JSON.stringify({ kind: 'data', payload: 'hello' }));
      outD.throwOnSend = true;
      outD.emit('message', { data: JSON.stringify({ kind: 'mesh.auth.ok' }) });
      expect(outD.closed).toBe(true);
      expect(authedPeers.filter((p) => p === 'peer-d').length).toBe(authCountBefore);
    } finally {
      await transport.close();
    }
  });

  test('forgetMember() still invokes revokePeerAuth and election refresh when post-commit broadcastSignedAuthorityDelta throws', async () => {
    const dbA = openMemDb();
    const dbB = openMemDb();
    const clock = new FakeClusterClock(1_770_000_000_000);
    let throwOnAuthorityBroadcast = false;
    const revokedPeers: string[] = [];

    const transportA: ClusterTransport = {
      send: (_peerId, raw) => {
        if (throwOnAuthorityBroadcast && raw.includes('authority.signed')) {
          throw new Error('simulated transport broadcast failure');
        }
      },
      onMessage: () => () => {},
      revokePeerAuth: (peerId) => {
        revokedPeers.push(peerId);
      },
      close: () => {},
    };

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      label: 'Node A',
      version: '4.0.0',
      clock,
      secretStore: createEphemeralClusterSecretStore(),
      transport: transportA,
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      label: 'Node B',
      version: '4.0.0',
      clock,
      secretStore: createEphemeralClusterSecretStore(),
    });

    try {
      const created = await nodeA.createGroup({ name: 'resilient-evict' });
      const keysB = generateNodeKeyBundle();
      const admitted = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'Node B',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitted.ok).toBe(true);
      if (!admitted.ok) throw new Error(admitted.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitted.bundle }).ok).toBe(true);

      // Verify election exists on A and then force broadcast failure during forgetMember
      throwOnAuthorityBroadcast = true;
      expect(() => nodeA.forgetMember('node-b')).toThrow(/simulated transport broadcast failure/i);

      // Even though broadcast threw post-commit, node-b MUST be durably revoked AND revokePeerAuth MUST have run!
      expect(nodeA.isMemberRevoked('node-b')).toBe(true);
      expect(revokedPeers).toContain('node-b');
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('quarantine recovery calls syncLocalMemberVersionIfNeeded() before starting ElectionNode', async () => {
    const dbA = openMemDb();
    const dbB = openMemDb();
    const secretStoreB = createEphemeralClusterSecretStore();
    const clock = new FakeClusterClock(1_770_000_000_000);
    const mesh = new MemoryClusterMesh();

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      label: 'Node A',
      version: '4.0.0',
      clock,
      secretStore: createEphemeralClusterSecretStore(),
      transport: mesh.attach('node-a'),
    });
    const nodeB1 = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      label: 'Node B',
      version: '4.0.0',
      clock,
      secretStore: secretStoreB,
      transport: mesh.attach('node-b'),
    });

    let nodeB2: ClusterGroupRuntime | null = null;
    try {
      const created = await nodeA.createGroup({ name: 'quarantine-upgrade' });
      const keysB = generateNodeKeyBundle();
      const admitted = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'Node B',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitted.ok).toBe(true);
      if (!admitted.ok) throw new Error(admitted.reason);
      expect(nodeB1.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitted.bundle }).ok).toBe(true);

      // Node A rotates keys while node B is partitioned; simulate Node B having persisted a revoked gen-1 keyring
      // (quarantined state across restart, e.g. revoked key-epoch without sealed gen-2 yet).
      mesh.setPartition('node-a', 'node-b', true);
      const rotated = await nodeA.rotateKeys({ revokePrevious: true });
      await nodeB1.dispose();
      const rawMatB = secretStoreB.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY);
      expect(rawMatB).toBeDefined();
      const parsedMatB = JSON.parse(rawMatB!) as {
        keyEpochs: Array<{ gen: number; keyBase64: string; revoked?: boolean }>;
      };
      for (const k of parsedMatB.keyEpochs) {
        k.revoked = true;
      }
      secretStoreB.set(CLUSTER_GROUP_MATERIAL_SECRET_KEY, JSON.stringify(parsedMatB));

      // Restart Node B with upgraded software version 4.2.4 while still quarantined
      nodeB2 = new ClusterGroupRuntime({
        db: dbB,
        nodeId: 'node-b',
        label: 'Node B',
        version: '4.2.4',
        clock,
        secretStore: secretStoreB,
        transport: mesh.attach('node-b'),
      });
      // Still quarantined -> attested version in authority is still 4.0.0 and no active election
      expect(nodeB2.listMembers().find((m) => m.nodeId === 'node-b')?.version).toBe('4.0.0');
      expect((nodeB2 as unknown as { election: unknown }).election).toBeNull();

      // Now clear quarantine by delivering A's full rotation delta (with key-epoch:2 sealed for B)
      const applied = nodeB2.applySignedAuthorityDelta(rotated.authorityDelta);
      expect(applied.ok).toBe(true);

      // Node B MUST have updated its attested member version to 4.2.4 BEFORE starting its ElectionNode!
      expect(nodeB2.listMembers().find((m) => m.nodeId === 'node-b')?.version).toBe('4.2.4');
      const electionInstance = (
        nodeB2 as unknown as { election: { opts?: { version?: string } } | null }
      ).election;
      expect(electionInstance).not.toBeNull();
      expect(electionInstance?.opts?.version).toBe('4.2.4');
    } finally {
      await nodeA.dispose();
      if (nodeB2) await nodeB2.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('tryBuildRevokedMemberRejectionNotice serializes only the proving revoked slot and stays within MAX_WIRE_FRAME_BYTES', async () => {
    const dbA = openMemDb();
    const clock = new FakeClusterClock(1_770_000_000_000);
    let capturedInboundAuth: ((attempt: InboundAuthAttempt) => InboundAuthDecision) | null = null;
    const captureTransport: ClusterTransport = {
      send: () => {},
      onMessage: () => () => {},
      setInboundAuthenticator: (fn) => {
        capturedInboundAuth = fn;
      },
      close: () => {},
    };

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      label: 'Node A',
      version: '4.0.0',
      clock,
      secretStore: createEphemeralClusterSecretStore(),
      transport: captureTransport,
    });

    const dbs: Database[] = [dbA];
    const runtimes: ClusterGroupRuntime[] = [nodeA];
    try {
      const created = await nodeA.createGroup({ name: 'slot-rotation-notice' });
      let currentJoinKey = created.joinKey;
      let targetPrivatePem = '';

      // Create 4 distinct historical revoked slots for logical peer 'node-b'
      for (let i = 0; i < 4; i += 1) {
        const keysPeer = generateNodeKeyBundle();
        const admitted = await nodeA.admitMember({
          candidateNodeId: 'node-b',
          candidateLabel: `Node B Slot ${i}`,
          candidateVersion: '4.0.0',
          candidatePublicKeys: {
            identityPublicPem: keysPeer.identityPublicPem,
            agreementPublicPem: keysPeer.agreementPublicPem,
          },
          joinKey: currentJoinKey,
        });
        expect(admitted.ok).toBe(true);
        if (i === 1) {
          targetPrivatePem = keysPeer.identityPrivatePem;
        }
        clock.advance(1_000);
        const forgotten = nodeA.forgetMember('node-b');
        expect(forgotten.ok).toBe(true);
        const rot = await nodeA.rotateKeys({ rotateJoinKey: true });
        currentJoinKey = rot.newJoinKey!;
        clock.advance(1_000);
      }

      expect(capturedInboundAuth).not.toBeNull();
      const challenge = 'chal_test_revoked_slot_1';
      const ts = clock.now();
      const unsigned = {
        kind: 'mesh.auth',
        groupId: created.groupId,
        nodeId: 'node-b',
        targetNodeId: 'node-a',
        challenge,
        ts,
      };
      const signature = signWithIdentity(targetPrivatePem, canonicalJson(unsigned));
      const decision = capturedInboundAuth!({
        connId: 'conn-1',
        claimedPeerId: 'node-b',
        challenge,
        raw: JSON.stringify({ ...unsigned, signature }),
      });

      expect(decision.authenticated).toBe(false);
      expect(decision.closeAfterNotice).toBe(true);
      expect(typeof decision.rejectionNoticeRaw).toBe('string');
      expect(Buffer.byteLength(decision.rejectionNoticeRaw!, 'utf8')).toBeLessThanOrEqual(MAX_WIRE_FRAME_BYTES);

      const parsed = JSON.parse(decision.rejectionNoticeRaw!) as {
        readonly kind: string;
        readonly delta: SignedAuthorityDelta;
      };
      expect(parsed.kind).toBe('authority.signed');
      // MUST contain ONLY the 1 revoked slot that verified senderSignature (not all 4 historical slots!)
      expect(parsed.delta.entries).toHaveLength(1);
      expect(parsed.delta.entries[0]?.state.label).toBe('Node B Slot 1');
    } finally {
      for (const r of runtimes) await r.dispose();
      for (const db of dbs) db.close();
    }
  });
});
