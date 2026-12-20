import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  base64UrlDecode,
  completeRelayHandshake,
  createRemoteAccessModule,
  expandEffectiveScopeSet,
  generateRelayIdentity,
  initiateRelayHandshake,
  NativeContinuationStore,
  RelayDaemonRegistration,
  RelayServer,
  RelayTunnelClient,
  RemoteAccessService,
  signRelayRegisterProof,
  type RelaySocket,
} from './index.ts';
import { encodeTunnelMessage } from './relay-tunnel.ts';

function createMemorySocketPair(remoteAddress = '198.51.100.10', opts?: {
  readonly getLeftBuffered?: (() => number) | undefined;
  readonly getRightBuffered?: (() => number) | undefined;
}): {
  readonly left: RelaySocket & { triggerDrain(): void };
  readonly right: RelaySocket & { triggerDrain(): void };
  readonly leftTexts: string[];
  readonly rightTexts: string[];
} {
  const leftTextCbs = new Set<(d: string) => void>();
  const leftBinCbs = new Set<(d: Uint8Array) => void>();
  const leftCloseCbs = new Set<(c?: number, r?: string) => void>();
  const leftDrainCbs = new Set<() => void>();
  const rightTextCbs = new Set<(d: string) => void>();
  const rightBinCbs = new Set<(d: Uint8Array) => void>();
  const rightCloseCbs = new Set<(c?: number, r?: string) => void>();
  const rightDrainCbs = new Set<() => void>();
  const leftTexts: string[] = [];
  const rightTexts: string[] = [];
  let closed = false;

  const closeBoth = (code?: number, reason?: string): void => {
    if (closed) return;
    closed = true;
    for (const cb of [...leftCloseCbs]) cb(code, reason);
    for (const cb of [...rightCloseCbs]) cb(code, reason);
  };

  const left: RelaySocket & { triggerDrain(): void } = {
    remoteAddress,
    ...(opts?.getLeftBuffered ? { getBufferedAmount: opts.getLeftBuffered } : {}),
    sendText(data: string): void {
      if (closed) return;
      rightTexts.push(data);
      for (const cb of [...rightTextCbs]) cb(data);
    },
    sendBinary(data: Uint8Array): void {
      if (closed) return;
      const copy = new Uint8Array(data);
      for (const cb of [...rightBinCbs]) cb(copy);
    },
    close: closeBoth,
    onText(cb) { leftTextCbs.add(cb); },
    onBinary(cb) { leftBinCbs.add(cb); },
    onClose(cb) { leftCloseCbs.add(cb); },
    onDrain(cb) { leftDrainCbs.add(cb); },
    triggerDrain() { for (const cb of [...leftDrainCbs]) cb(); },
  };

  const right: RelaySocket & { triggerDrain(): void } = {
    remoteAddress,
    ...(opts?.getRightBuffered ? { getBufferedAmount: opts.getRightBuffered } : {}),
    sendText(data: string): void {
      if (closed) return;
      leftTexts.push(data);
      for (const cb of [...leftTextCbs]) cb(data);
    },
    sendBinary(data: Uint8Array): void {
      if (closed) return;
      const copy = new Uint8Array(data);
      for (const cb of [...leftBinCbs]) cb(copy);
    },
    close: closeBoth,
    onText(cb) { rightTextCbs.add(cb); },
    onBinary(cb) { rightBinCbs.add(cb); },
    onClose(cb) { rightCloseCbs.add(cb); },
    onDrain(cb) { rightDrainCbs.add(cb); },
    triggerDrain() { for (const cb of [...rightDrainCbs]) cb(); },
  };

  return { left, right, leftTexts, rightTexts };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('Wildcard scope narrowing and relay pipe/registration hardening', () => {
  test('wildcard "*" scope only grants session:read and session:write — never admin/exec/network/terminal:operate', async () => {
    expect([...expandEffectiveScopeSet(['*'])].sort()).toEqual(['*', 'session:read', 'session:write']);

    const db = new Database(':memory:');
    const svc = new RemoteAccessService(db);
    const offer = svc.createPairingCode({ scopes: ['*'], ttlMs: 60_000 });
    const { device } = svc.redeemPairingCode({
      code: offer.code,
      deviceName: 'Star Device',
      principalId: 'user_star',
    });

    const contStore = new NativeContinuationStore(db);

    // Parent device with ['*'] MUST NOT mint elevated scopes via continuation tokens
    for (const elevated of ['admin', 'exec', 'network', 'terminal:operate', 'custom:root']) {
      expect(() =>
        contStore.mint({
          deviceId: device.id,
          principalId: device.principalId,
          targetSurface: 'desktop',
          scopes: [elevated],
          isOwnerCaller: false,
          callerScopes: ['*'],
        }),
      ).toThrow(/exceed parent device scopes/i);
    }

    // Session-level scopes ARE permitted for a ['*'] parent device
    const readCont = contStore.mint({
      deviceId: device.id,
      principalId: device.principalId,
      targetSurface: 'desktop',
      scopes: ['session:read'],
      isOwnerCaller: false,
      callerScopes: ['*'],
    });
    expect(readCont.record.scopes).toEqual(['session:read']);

    // Default (omitted scopes) with ['*'] parent and narrowed callerScopes ['session:read'] intersects cleanly
    const narrowedCont = contStore.mint({
      deviceId: device.id,
      principalId: device.principalId,
      targetSurface: 'desktop',
      isOwnerCaller: false,
      callerScopes: ['session:read'],
    });
    expect(narrowedCont.record.scopes).toEqual(['session:read']);

    // RPC layer: resolvePairingScopesForCaller also blocks ['*'] caller from minting admin/exec pairing codes
    const rpcs = new Map<string, { handler: (p: unknown) => Promise<unknown> }>();
    const mod = createRemoteAccessModule(
      db,
      undefined,
      undefined,
      undefined,
      () => ({
        kind: 'device',
        deviceId: device.id,
        principalId: device.principalId,
        scopes: ['*'],
      }),
    );
    await mod.setup({
      registerRpc: (def: { readonly method: string; readonly handler: (p: unknown) => Promise<unknown> }) => {
        rpcs.set(def.method, { handler: def.handler });
      },
      registerTool: () => {},
      registerCommand: () => {},
      registerProvider: () => {},
      registerHook: () => {},
      registerEvent: () => {},
      onConfigChange: () => () => {},
      getConfig: () => undefined,
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    } as unknown as Parameters<typeof mod.setup>[0]);

    await expect(
      rpcs.get('remote.createPairingCode')!.handler({ scopes: ['admin'] }),
    ).rejects.toThrow(/exceed caller scopes/i);

    await expect(
      rpcs.get('pairing.continuation.mint')!.handler({
        deviceId: device.id,
        principalId: device.principalId,
        targetSurface: 'desktop',
        scopes: ['admin', 'exec', 'network', 'terminal:operate'],
      }),
    ).rejects.toThrow(/exceed parent device scopes/i);

    const okOffer = await rpcs.get('remote.createPairingCode')!.handler({ scopes: ['session:read', 'session:write'] });
    expect((okOffer as { readonly scopes: readonly string[] }).scopes).toEqual(['session:read', 'session:write']);

    await mod.dispose?.();
    svc.dispose();
    db.close();
  });

  test('oversized stream-data frame delivers terminal stream-close error instead of dropping on self-aborted signal', async () => {
    const { identity } = await generateRelayIdentity();
    const srv = new RelayServer({ maxMessageBytes: 256 * 1024 });

    const daemonPair = createMemorySocketPair('198.51.100.1', {
      getLeftBuffered: () => 0,
    });
    srv.attach(daemonPair.right);

    const reg = new RelayDaemonRegistration({
      identity,
      dispatchLocalRequest: async () => ({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        stream: (async function* () {
          // 25 MiB raw bytes encodes to > 33 MiB base64url JSON -> exceeds 32 MiB DEFAULT_MAX_TUNNEL_MESSAGE_BYTES
          yield new Uint8Array(25 * 1024 * 1024);
        })(),
      }),
    });
    reg.connectSocket(daemonPair.left);
    await reg.waitUntilState('registered');

    const clientPair = createMemorySocketPair('198.51.100.2');
    srv.attach(clientPair.right);
    const client = new RelayTunnelClient(clientPair.left, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.publicKeyBase64Url,
    });
    await client.connect();

    let streamClosedReason: string | undefined;
    await new Promise<void>((resolve, reject) => {
      const done = client.request({
        method: 'GET',
        path: '/api/events',
        headers: {},
        stream: {
          onData: () => {},
          onClose: (err) => {
            streamClosedReason = err;
            resolve();
          },
        },
      });
      done.catch((err) => {
        if (!streamClosedReason) {
          streamClosedReason = err instanceof Error ? err.message : String(err);
        }
        resolve();
      });
      // Safety net so test fails quickly if stream-close is dropped
      setTimeout(() => reject(new Error('stream-close frame was dropped (client hung)')), 3000).unref?.();
    });

    expect(streamClosedReason).toBeDefined();
    expect(streamClosedReason).toContain('exceeds maximum message size');

    client.close();
    reg.stop();
  });

  test('unauthenticated invalid-relay-code burst does not exhaust global activeInFlightRequests capacity', async () => {
    const { identity } = await generateRelayIdentity();
    const srv = new RelayServer();

    let daemonBuffered = 0;
    const daemonPair = createMemorySocketPair('198.51.100.11', {
      getLeftBuffered: () => daemonBuffered,
    });
    srv.attach(daemonPair.right);

    let localDispatchCalls = 0;
    const reg = new RelayDaemonRegistration({
      identity,
      maxInFlightRequests: 1,
      verifyRelayCode: (code) => code === 'valid-code-123',
      dispatchLocalRequest: async (req) => {
        localDispatchCalls += 1;
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({ ok: true, path: req.path })),
        };
      },
    });
    reg.connectSocket(daemonPair.left);
    await reg.waitUntilState('registered');

    // Open an unauthenticated attacker pipe and complete Noise-NK handshake manually
    const attackerPair = createMemorySocketPair('198.51.100.20');
    srv.attach(attackerPair.right);
    const attackerConnected = new Promise<void>((resolve) => {
      attackerPair.left.onText((raw) => {
        if (raw.includes('"connected"')) resolve();
      });
    });
    attackerPair.left.sendText(JSON.stringify({ type: 'connect', version: 1, rid: identity.rendezvousId }));
    await attackerConnected;

    const hs = await initiateRelayHandshake(identity.rendezvousId, base64UrlDecode(identity.publicKeyBase64Url));
    const msg2Promise = new Promise<Uint8Array>((resolve) => {
      attackerPair.left.onBinary((b) => resolve(b));
    });
    attackerPair.left.sendBinary(hs.message1);
    const msg2 = await msg2Promise;
    const attackerChannel = await completeRelayHandshake(hs, msg2);

    // Backpressure the daemon's outbound socket so the 401 send stays pending in sendTunnelResponse
    daemonBuffered = 10 * 1024 * 1024;
    for (let i = 0; i < 6; i += 1) {
      const sealedReq = await attackerChannel.seal(encodeTunnelMessage({
        kind: 'request',
        id: `bad-${i}`,
        method: 'GET',
        path: '/api/ping',
        headers: { 'x-goodvibes-relay-code': 'invalid-code' },
      }));
      attackerPair.left.sendBinary(sealedReq);
    }
    await flushMicrotasks(12);

    // Release backpressure for legitimate authenticated client; global in-flight slot (cap=1) MUST be free!
    daemonBuffered = 0;
    daemonPair.left.triggerDrain();

    const legitPair = createMemorySocketPair('198.51.100.21');
    srv.attach(legitPair.right);
    const legitClient = new RelayTunnelClient(legitPair.left, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.publicKeyBase64Url,
      relayCode: 'valid-code-123',
    });
    await legitClient.connect();

    const res = await legitClient.request({ method: 'GET', path: '/api/legit', headers: {} });
    expect(res.status).toBe(200);
    expect(localDispatchCalls).toBe(1);

    legitClient.close();
    attackerChannel.close();
    reg.stop();
  });

  test('RelayServer enforces maxDaemonsPerIp when replacing an existing rid from a different IP', async () => {
    const { identity: id1 } = await generateRelayIdentity();
    const { identity: id2 } = await generateRelayIdentity();
    const srv = new RelayServer({ maxDaemonsPerIp: 1, maxDaemons: 10 });

    const registerFromIp = async (
      identity: Awaited<ReturnType<typeof generateRelayIdentity>>['identity'],
      ip: string,
    ): Promise<{ readonly pair: ReturnType<typeof createMemorySocketPair>; readonly texts: string[] }> => {
      const pair = createMemorySocketPair(ip);
      const texts: string[] = [];
      let resolveChallenge!: (nonce: string) => void;
      const challengePromise = new Promise<string>((res) => { resolveChallenge = res; });
      let resolveResult!: () => void;
      const resultPromise = new Promise<void>((res) => { resolveResult = res; });
      pair.left.onText((raw) => {
        texts.push(raw);
        const parsed = JSON.parse(raw) as { type?: string; nonce?: string };
        if (parsed.type === 'challenge' && parsed.nonce) {
          resolveChallenge(parsed.nonce);
        } else if (parsed.type === 'registered' || parsed.type === 'error') {
          resolveResult();
        }
      });
      srv.attach(pair.right);
      pair.left.sendText(JSON.stringify({
        type: 'register',
        version: 1,
        rid: identity.rendezvousId,
        pub: identity.publicKeyBase64Url,
      }));
      const nonce = await challengePromise;
      const sig = await signRelayRegisterProof(identity, nonce);
      pair.left.sendText(JSON.stringify({
        type: 'prove',
        rid: identity.rendezvousId,
        nonce,
        sig,
      }));
      await resultPromise;
      return { pair, texts };
    };

    // IP A registers id1, IP B registers id2 (both at cap 1)
    const regA1 = await registerFromIp(id1, '198.51.100.1');
    expect(regA1.texts.some((t) => t.includes('"registered"'))).toBe(true);
    const regB2 = await registerFromIp(id2, '198.51.100.2');
    expect(regB2.texts.some((t) => t.includes('"registered"'))).toBe(true);

    // IP B tries to replace id1 (originally on IP A) -> MUST be rejected with rate-limited!
    const crossIpReplace = await registerFromIp(id1, '198.51.100.2');
    expect(crossIpReplace.texts.some((t) => t.includes('"rate-limited"'))).toBe(true);
    expect(crossIpReplace.texts.some((t) => t.includes('"registered"'))).toBe(false);

    // Same IP A replacing id1 IS still allowed even while IP A is at maxDaemonsPerIp = 1
    const sameIpReplace = await registerFromIp(id1, '198.51.100.1');
    expect(sameIpReplace.texts.some((t) => t.includes('"registered"'))).toBe(true);
  });

  test('closePipesPresenting({ includeUnpresented: false }) preserves brand-new pipes before their first HTTP request', async () => {
    const { identity } = await generateRelayIdentity();
    const srv = new RelayServer();
    const daemonPair = createMemorySocketPair('198.51.100.30');
    srv.attach(daemonPair.right);

    const reg = new RelayDaemonRegistration({
      identity,
      verifyRelayCode: (code) => code === 'code-live' || code === 'code-revoked',
      dispatchLocalRequest: async () => ({
        status: 200,
        headers: { 'content-type': 'text/plain' },
        body: new TextEncoder().encode('ok'),
      }),
    });
    reg.connectSocket(daemonPair.left);
    await reg.waitUntilState('registered');

    // Pipe 1: brand-new connected pipe that has NOT sent its first HTTP request yet (0 presented codes)
    const freshPair = createMemorySocketPair('198.51.100.31');
    srv.attach(freshPair.right);
    const freshClient = new RelayTunnelClient(freshPair.left, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.publicKeyBase64Url,
      relayCode: 'code-live',
    });
    await freshClient.connect();

    // Pipe 2: pipe that HAS presented 'code-revoked'
    const revokedPair = createMemorySocketPair('198.51.100.32');
    srv.attach(revokedPair.right);
    const revokedClient = new RelayTunnelClient(revokedPair.left, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.publicKeyBase64Url,
      relayCode: 'code-revoked',
    });
    await revokedClient.connect();
    expect((await revokedClient.request({ method: 'GET', path: '/api/ping', headers: {} })).status).toBe(200);

    // Routine revocation sweep with includeUnpresented: false closes ONLY the revoked pipe, NOT the fresh pipe!
    const closedRoutine = reg.closePipesPresenting(
      (code) => !code || code === 'code-revoked',
      'pairing-expired',
      { includeUnpresented: false },
    );
    expect(closedRoutine).toBe(1);
    expect(reg.getStatus().activePipes).toBe(1);

    // Fresh pipe can now send its first request and succeed!
    const freshRes = await freshClient.request({ method: 'GET', path: '/api/hello', headers: {} });
    expect(freshRes.status).toBe(200);

    // Unconditional sweep (default includeUnpresented: true) closes pipes with no presented codes too
    const freshPair2 = createMemorySocketPair('198.51.100.33');
    srv.attach(freshPair2.right);
    const freshClient2 = new RelayTunnelClient(freshPair2.left, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.publicKeyBase64Url,
      relayCode: 'code-live',
    });
    await freshClient2.connect();
    expect(reg.getStatus().activePipes).toBe(2);

    const closedAllUnpresented = reg.closePipesPresenting((code) => !code, 'module-disabled');
    expect(closedAllUnpresented).toBe(1);
    expect(reg.getStatus().activePipes).toBe(1);

    freshClient.close();
    freshClient2.close();
    revokedClient.close();
    reg.stop();
  });
});
