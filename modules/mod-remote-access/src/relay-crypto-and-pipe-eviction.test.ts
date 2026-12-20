import { Database } from 'bun:sqlite';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { encodeDaemonPipeFrame } from './relay-protocol.ts';
import {
  RelayDaemonRegistration,
  RelayIdentityStore,
  RelayReachabilityController,
  RelayServer,
  RelayTunnelClient,
  RemoteAccessService,
  STEP_UP_CHALLENGE_MINT_PATH,
  VAPID_KEYPAIR_SECRET_KEY,
  VapidKeypairUnreadableError,
  base64UrlEncode,
  createMemoryRelaySocketPair,
  createRemoteAccessModule,
  decodeCosePublicKey,
  decodeRelayPairingPayload,
  ed25519Sign,
  ed25519Verify,
  encodeCoseEd25519PublicKey,
  evaluateOriginPosture,
  generateEd25519KeyPair,
  generateRelayIdentity,
  importEd25519PublicKey,
  inspectGuidedHttps,
  isLoopbackHostname,
  isTailnetHostname,
  isValidEd25519Point,
  signRelayRegisterProof,
  wrapDispatchWithStepUp,
  type DaemonLocalResponse,
  type RelayControlFrame,
  type RelaySecretStorePort,
  type RelaySocket,
} from './index.ts';

function createMemorySecretStore(): RelaySecretStorePort & { readonly data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get: (k) => data.get(k),
    set: (k, v) => { data.set(k, v); },
    delete: (k) => data.delete(k),
  };
}

function createDeferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function bigIntToLe32(v: bigint, signBit = false): Uint8Array {
  const out = new Uint8Array(32);
  let cur = v;
  for (let i = 0; i < 32; i += 1) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  if (signBit) out[31] = (out[31]! | 0x80) & 0xff;
  return out;
}

const ED25519_P = (1n << 255n) - 19n;
const ED25519_ORDER8_Y = 55188659117513257062467267217118295137698188065244968500265048394206261417927n;
const ED25519_SPKI_PREFIX = new Uint8Array([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]);

function rawEd25519ToKeyObjectUnchecked(raw32: Uint8Array) {
  const spki = Buffer.concat([Buffer.from(ED25519_SPKI_PREFIX), Buffer.from(raw32)]);
  return createPublicKey({ key: spki, format: 'der', type: 'spki' });
}

describe('mod-remote-access', () => {
  test('relay-crypto Ed25519 primitives and step-up-webauthn reject torsion and non-canonical points', () => {
    const torsionPoints: readonly Uint8Array[] = [
      bigIntToLe32(1n), // order 1 (identity)
      bigIntToLe32(ED25519_P - 1n), // order 2
      bigIntToLe32(0n), // order 4
      bigIntToLe32(0n, true), // order 4 negative sign
      bigIntToLe32(ED25519_ORDER8_Y), // order 8
      bigIntToLe32(ED25519_P - ED25519_ORDER8_Y), // order 8 negation
      bigIntToLe32(ED25519_P), // non-canonical y === p
      bigIntToLe32(ED25519_P + 5n), // non-canonical y > p
    ];

    const validKp = generateEd25519KeyPair();
    expect(isValidEd25519Point(validKp.rawPublicKey)).toBe(true);
    expect(isValidEd25519Point(new Uint8Array(31))).toBe(false);

    const msg = new TextEncoder().encode('goodvibes-r9-ed25519-check');
    const validSig = ed25519Sign(validKp.privateKey, msg);
    expect(ed25519Verify(validKp.publicKey, msg, validSig)).toBe(true);
    expect(ed25519Verify(validKp.publicKey, msg, validSig.subarray(0, 63))).toBe(false);

    for (const pt of torsionPoints) {
      expect(isValidEd25519Point(pt)).toBe(false);
      expect(() => importEd25519PublicKey(pt)).toThrow(/torsion|non-canonical|Invalid/i);

      // Even if a caller bypasses importEd25519PublicKey via node:crypto createPublicKey,
      // ed25519Verify MUST still return false for torsion public keys and torsion R values.
      const uncheckedPub = rawEd25519ToKeyObjectUnchecked(pt);
      expect(ed25519Verify(uncheckedPub, msg, validSig)).toBe(false);

      const forgedTorsionR = new Uint8Array(64);
      forgedTorsionR.set(pt, 0);
      expect(ed25519Verify(validKp.publicKey, msg, forgedTorsionR)).toBe(false);
      expect(ed25519Verify(uncheckedPub, msg, forgedTorsionR)).toBe(false);

      // step-up-webauthn reuses the shared validator
      const cose = encodeCoseEd25519PublicKey(pt);
      const decoded = decodeCosePublicKey(cose);
      expect(decoded.ok).toBe(false);
    }

    // Valid COSE Ed25519 key still decodes cleanly
    const validCose = decodeCosePublicKey(encodeCoseEd25519PublicKey(validKp.rawPublicKey));
    expect(validCose.ok).toBe(true);
  });

  test('RelayDaemonRegistration closePipe delete-first, throwing sendText, stop ordering, and pipe identity guards', async () => {
    const { identity } = await generateRelayIdentity();
    const server = new RelayServer();
    const daemonPair = createMemoryRelaySocketPair('127.0.0.1');

    let failSendPipeClose = false;
    const daemonSock: RelaySocket = {
      remoteAddress: daemonPair.left.remoteAddress,
      sendText: (data) => {
        if (failSendPipeClose && data.includes('"pipe-close"')) {
          throw new Error('simulated dead socket on pipe-close');
        }
        daemonPair.left.sendText(data);
      },
      sendBinary: (data) => daemonPair.left.sendBinary(data),
      close: (c, r) => daemonPair.left.close(c, r),
      onText: (cb) => daemonPair.left.onText(cb),
      onBinary: (cb) => daemonPair.left.onBinary(cb),
      onClose: (cb) => daemonPair.left.onClose(cb),
    };

    const abortedActivePipeCounts: number[] = [];
    const deferredReleases: Array<() => void> = [];
    let streamIteratorEntered = false;
    let hangArrived = 0;
    const bothHangsArrived = createDeferred<void>();
    const streamReqArrived = createDeferred<void>();
    const streamOpenGate = createDeferred<void>();
    const streamAbortSeen = createDeferred<void>();

    const reg = new RelayDaemonRegistration({
      identity,
      verifyRelayCode: (code) => code === 'rc-alpha' || code === 'rc-stream',
      dispatchLocalRequest: async (req) => {
        if (req.path === '/hang') {
          req.signal.addEventListener('abort', () => {
            abortedActivePipeCounts.push(reg.getStatus().activePipes);
          });
          hangArrived += 1;
          if (hangArrived === 2) bothHangsArrived.resolve();
          await new Promise<void>((resolve) => {
            deferredReleases.push(resolve);
            req.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return { status: 200, headers: {}, body: new Uint8Array(0) };
        }
        if (req.path === '/stream-abort') {
          streamReqArrived.resolve();
          await streamOpenGate.promise;
          return {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
            stream: (async function* () {
              streamIteratorEntered = true;
              yield new TextEncoder().encode('chunk-1');
            })(),
          };
        }
        return { status: 200, headers: {}, body: new TextEncoder().encode('ok') };
      },
    });

    server.attach(daemonPair.right);
    reg.connectSocket(daemonSock);
    expect(await reg.waitUntilState('registered')).toBe('registered');

    // Open 2 live client tunnels presenting the same relay code 'rc-alpha'
    const c1Pair = createMemoryRelaySocketPair('127.0.0.1');
    const c2Pair = createMemoryRelaySocketPair('127.0.0.1');
    server.attach(c1Pair.right);
    server.attach(c2Pair.right);

    const c1 = new RelayTunnelClient(c1Pair.left, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.rawPublicKey,
      relayCode: 'rc-alpha',
    });
    const c2 = new RelayTunnelClient(c2Pair.left, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.rawPublicKey,
      relayCode: 'rc-alpha',
    });
    await Promise.all([c1.connect(), c2.connect()]);

    const req1 = c1.request({ method: 'GET', path: '/hang' }).catch(() => null);
    const req2 = c2.request({ method: 'GET', path: '/hang' }).catch(() => null);
    await bothHangsArrived.promise;
    expect(reg.getStatus().activePipes).toBe(2);

    // Force socket.sendText to throw on pipe-close: BOTH pipes must STILL be torn down,
    // and pipes must be deleted BEFORE abort listeners run.
    failSendPipeClose = true;
    const closedCount = reg.closePipesPresenting((code) => code === 'rc-alpha', 'revoked');
    expect(closedCount).toBe(2);
    expect(reg.getStatus().activePipes).toBe(0);
    expect(abortedActivePipeCounts).toEqual([1, 0]);
    c1.close();
    c2.close();
    await Promise.all([req1, req2]);
    failSendPipeClose = false;

    // P3-1: Post-stream-open abort check: abort before stream loop starts -> iterator never entered
    const c3Pair = createMemoryRelaySocketPair('127.0.0.1');
    server.attach(c3Pair.right);
    const c3 = new RelayTunnelClient(c3Pair.left, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.rawPublicKey,
      relayCode: 'rc-stream',
    });
    await c3.connect();
    const pipeId3 = c3.activePipeId!;
    const req3 = c3.request({ id: 'stream-req-1', method: 'GET', path: '/stream-abort' }).catch(() => null);
    await streamReqArrived.promise;
    // Intercept stream-open binary frame to immediately close the pipe before stream iteration starts
    const origSendBin = daemonPair.left.sendBinary;
    let intercepted = false;
    daemonSock.sendBinary = (data) => {
      if (!intercepted) {
        intercepted = true;
        reg.closePipe(pipeId3, 'aborted-after-stream-open');
        streamAbortSeen.resolve();
      }
      origSendBin(data);
    };
    streamOpenGate.resolve();
    await streamAbortSeen.promise;
    await req3;
    expect(streamIteratorEntered).toBe(false);
    daemonSock.sendBinary = origSendBin;
    c3.close();

    // P3-1: Stale pipe error path must NOT close a re-opened pipe with the same pipeId
    const stalePipeId = '0123456789abcdef0123456789abcdef';
    const reopenPair = createMemoryRelaySocketPair('127.0.0.1');
    let reopenRejectGate = createDeferred<void>();
    let reopenCalls = 0;
    const regReopen = new RelayDaemonRegistration({
      identity,
      dispatchLocalRequest: async () => {
        reopenCalls += 1;
        if (reopenCalls === 1) {
          await reopenRejectGate.promise;
          throw new Error('stale pipe boom');
        }
        return { status: 200, headers: {}, body: new TextEncoder().encode('fresh') };
      },
    });
    const serverReopen = new RelayServer();
    serverReopen.attach(reopenPair.right);
    regReopen.connectSocket(reopenPair.left);
    expect(await regReopen.waitUntilState('registered')).toBe('registered');
    // Inject pipe-open, bad handshake on stale instance is superseded by a second pipe-open of same pipeId
    reopenPair.right.sendText(JSON.stringify({ type: 'pipe-open', pipeId: stalePipeId }));
    // Send invalid handshake bytes (causes async handshake-failed on first instance), immediately re-open same pipeId
    const badFrame = new Uint8Array(16 + 10);
    badFrame.set(Buffer.from(stalePipeId, 'hex'), 0);
    reopenPair.right.sendBinary(badFrame);
    reopenPair.right.sendText(JSON.stringify({ type: 'pipe-open', pipeId: stalePipeId }));
    await new Promise<void>((r) => queueMicrotask(() => queueMicrotask(r)));
    // The fresh pipe instance for stalePipeId must remain open!
    expect(regReopen.getStatus().activePipes).toBe(1);
    reopenRejectGate.resolve();
    regReopen.stop();

    // P2-6: stop() cleans up pipes & socket BEFORE transitioning state to 'stopped'
    const c4Pair = createMemoryRelaySocketPair('127.0.0.1');
    server.attach(c4Pair.right);
    const c4 = new RelayTunnelClient(c4Pair.left, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.rawPublicKey,
      relayCode: 'rc-alpha',
    });
    await c4.connect();
    expect(reg.getStatus().activePipes).toBe(1);

    let activePipesAtStoppedCallback = -1;
    let stateAtStoppedCallback = '';
    const reg2 = new RelayDaemonRegistration({
      identity,
      dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
      onStateChange: (s) => {
        if (s === 'stopped') {
          stateAtStoppedCallback = s;
          activePipesAtStoppedCallback = reg2.getStatus().activePipes;
        }
      },
    });
    const d2Pair = createMemoryRelaySocketPair('127.0.0.1');
    const server2 = new RelayServer();
    server2.attach(d2Pair.right);
    reg2.connectSocket(d2Pair.left);
    expect(await reg2.waitUntilState('registered')).toBe('registered');
    const c5Pair = createMemoryRelaySocketPair('127.0.0.1');
    server2.attach(c5Pair.right);
    const c5 = new RelayTunnelClient(c5Pair.left, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.rawPublicKey,
    });
    await c5.connect();
    expect(reg2.getStatus().activePipes).toBe(1);

    reg2.stop();
    expect(stateAtStoppedCallback).toBe('stopped');
    expect(activePipesAtStoppedCallback).toBe(0);

    c4.close();
    c5.close();
    reg.stop();
    for (const rel of deferredReleases) rel();
  });

  test('RelayServer evictSocket cleanup on throwing close, dead-daemon replacement, async-close prove race, & connect rollback/sync-reject', async () => {
    const { identity } = await generateRelayIdentity();
    let now = 10_000;
    const server = new RelayServer({ nowFn: () => now, challengeTtlMs: 5_000 });

    // 1. evictSocket removes socket from all tracking maps even if socket.close() throws
    const badTextHandlers: Array<(s: string) => void> = [];
    const evictedDeferred = createDeferred<void>();
    const throwingCloseSock: RelaySocket = {
      remoteAddress: '10.0.0.1',
      sendText: () => {},
      sendBinary: () => {},
      close: () => {
        evictedDeferred.resolve();
        throw new Error('close threw');
      },
      onText: (cb) => { badTextHandlers.push(cb); },
      onBinary: () => {},
      onClose: () => {},
    };
    server.attach(throwingCloseSock);
    expect(server.stats().attachedSockets).toBe(1);
    // Trigger protocol-version eviction
    for (const cb of badTextHandlers) {
      cb(JSON.stringify({ type: 'register', version: 999, rid: identity.rendezvousId, pub: identity.publicKeyBase64Url }));
    }
    await evictedDeferred.promise;
    expect(server.stats().attachedSockets).toBe(0);
    expect(server.stats().pendingChallenges).toBe(0);

    // 2. Dead-daemon replacement succeeds even when prior daemon & prior client sockets throw on sendText/close
    let priorDaemonTextCb: ((s: string) => void) | undefined;
    let priorDaemonCloseCb: ((c?: number, r?: string) => void) | undefined;
    const priorChallenge = createDeferred<string>();
    const priorRegistered = createDeferred<void>();
    let makePriorThrow = false;
    const priorDaemonSock: RelaySocket = {
      remoteAddress: '10.0.0.2',
      sendText: (data) => {
        if (makePriorThrow) throw new Error('dead prior daemon sendText');
        const frame = JSON.parse(data) as RelayControlFrame;
        if (frame.type === 'challenge') priorChallenge.resolve(frame.nonce);
        if (frame.type === 'registered') priorRegistered.resolve();
      },
      sendBinary: () => { if (makePriorThrow) throw new Error('dead prior daemon sendBinary'); },
      close: () => { if (makePriorThrow) throw new Error('dead prior daemon close'); },
      onText: (cb) => { priorDaemonTextCb = cb; },
      onBinary: () => {},
      onClose: (cb) => { priorDaemonCloseCb = cb; },
    };
    server.attach(priorDaemonSock);
    priorDaemonTextCb!(JSON.stringify({
      type: 'register',
      version: 1,
      rid: identity.rendezvousId,
      pub: identity.publicKeyBase64Url,
    }));
    const priorNonce = await priorChallenge.promise;
    const priorSig = await signRelayRegisterProof(identity, priorNonce);
    priorDaemonTextCb!(JSON.stringify({
      type: 'prove',
      rid: identity.rendezvousId,
      nonce: priorNonce,
      sig: priorSig,
    }));
    await priorRegistered.promise;
    expect(server.stats().registeredDaemons).toBe(1);

    // Attach a client pipe to priorDaemon that also throws on close()
    let priorClientTextCb: ((s: string) => void) | undefined;
    const priorClientConnected = createDeferred<void>();
    const priorClientSock: RelaySocket = {
      remoteAddress: '10.0.0.3',
      sendText: (raw) => {
        const f = JSON.parse(raw) as RelayControlFrame;
        if (f.type === 'connected') priorClientConnected.resolve();
      },
      sendBinary: () => {},
      close: () => { throw new Error('dead prior client close'); },
      onText: (cb) => { priorClientTextCb = cb; },
      onBinary: () => {},
      onClose: () => {},
    };
    server.attach(priorClientSock);
    priorClientTextCb!(JSON.stringify({ type: 'connect', version: 1, rid: identity.rendezvousId }));
    await priorClientConnected.promise;
    expect(server.stats().activePipes).toBe(1);

    // Now make prior daemon throw on EVERYTHING, and replace it with a healthy new daemon!
    makePriorThrow = true;
    const newDaemonPair = createMemoryRelaySocketPair('10.0.0.4');
    server.attach(newDaemonPair.right);
    const newChallengeDef = createDeferred<string>();
    const newRegisteredDef = createDeferred<Extract<RelayControlFrame, { type: 'registered' }>>();
    newDaemonPair.left.onText((raw) => {
      const f = JSON.parse(raw) as RelayControlFrame;
      if (f.type === 'challenge') newChallengeDef.resolve(f.nonce);
      if (f.type === 'registered') newRegisteredDef.resolve(f);
    });
    newDaemonPair.left.sendText(JSON.stringify({
      type: 'register',
      version: 1,
      rid: identity.rendezvousId,
      pub: identity.publicKeyBase64Url,
    }));
    const newNonce = await newChallengeDef.promise;
    const newSig = await signRelayRegisterProof(identity, newNonce);
    newDaemonPair.left.sendText(JSON.stringify({
      type: 'prove',
      rid: identity.rendezvousId,
      nonce: newNonce,
      sig: newSig,
    }));
    const registeredFrame = await newRegisteredDef.promise;
    expect(registeredFrame.replaced).toBe(true);
    expect(server.stats().registeredDaemons).toBe(1);
    expect(server.stats().activePipes).toBe(0);
    expect(server.stats().attachedSockets).toBe(1);
    // Late close from dead prior daemon must not touch the replacement daemon
    priorDaemonCloseCb?.(1006, 'late-close');
    expect(server.stats().registeredDaemons).toBe(1);

    // 3. connect rollback when daemon.socket.sendText(pipe-open) throws
    const server3 = new RelayServer();
    let d3TextCb: ((s: string) => void) | undefined;
    const d3Challenge = createDeferred<string>();
    const d3Registered = createDeferred<void>();
    let throwOnPipeOpen = false;
    const d3Sock: RelaySocket = {
      remoteAddress: '10.0.0.5',
      sendText: (raw) => {
        const f = JSON.parse(raw) as RelayControlFrame;
        if (f.type === 'challenge') d3Challenge.resolve(f.nonce);
        if (f.type === 'registered') d3Registered.resolve();
        if (f.type === 'pipe-open' && throwOnPipeOpen) throw new Error('pipe-open write failed');
      },
      sendBinary: () => {},
      close: () => {},
      onText: (cb) => { d3TextCb = cb; },
      onBinary: () => {},
      onClose: () => {},
    };
    server3.attach(d3Sock);
    d3TextCb!(JSON.stringify({ type: 'register', version: 1, rid: identity.rendezvousId, pub: identity.publicKeyBase64Url }));
    const d3Nonce = await d3Challenge.promise;
    d3TextCb!(JSON.stringify({
      type: 'prove',
      rid: identity.rendezvousId,
      nonce: d3Nonce,
      sig: await signRelayRegisterProof(identity, d3Nonce),
    }));
    await d3Registered.promise;

    throwOnPipeOpen = true;
    const clientPair3 = createMemoryRelaySocketPair('10.0.0.6');
    const c3Frames: RelayControlFrame[] = [];
    const c3ErrorReceived = createDeferred<void>();
    clientPair3.left.onText((r) => {
      const f = JSON.parse(r) as RelayControlFrame;
      c3Frames.push(f);
      if (f.type === 'error') c3ErrorReceived.resolve();
    });
    server3.attach(clientPair3.right);
    clientPair3.left.sendText(JSON.stringify({ type: 'connect', version: 1, rid: identity.rendezvousId }));
    await c3ErrorReceived.promise;

    expect(server3.stats().activePipes).toBe(0);
    expect(c3Frames.some((f) => f.type === 'connected')).toBe(false);
    expect(c3Frames.some((f) => f.type === 'error' && f.code === 'daemon-offline')).toBe(true);

    // 4. connect synchronous pipe-close rejection: must NOT send bogus 'connected'
    const server4 = new RelayServer();
    let d4TextCb: ((s: string) => void) | undefined;
    const d4Challenge = createDeferred<string>();
    const d4Registered = createDeferred<void>();
    const d4PipeRejected = createDeferred<void>();
    const d4Sock: RelaySocket = {
      remoteAddress: '10.0.0.7',
      sendText: (raw) => {
        const f = JSON.parse(raw) as RelayControlFrame;
        if (f.type === 'challenge') d4Challenge.resolve(f.nonce);
        if (f.type === 'registered') d4Registered.resolve();
        if (f.type === 'pipe-open') {
          // Synchronously reject pipe-open with pipe-close
          d4TextCb!(JSON.stringify({ type: 'pipe-close', pipeId: f.pipeId, reason: 'pipe-limit' }));
          d4PipeRejected.resolve();
        }
      },
      sendBinary: () => {},
      close: () => {},
      onText: (cb) => { d4TextCb = cb; },
      onBinary: () => {},
      onClose: () => {},
    };
    server4.attach(d4Sock);
    d4TextCb!(JSON.stringify({ type: 'register', version: 1, rid: identity.rendezvousId, pub: identity.publicKeyBase64Url }));
    const d4Nonce = await d4Challenge.promise;
    d4TextCb!(JSON.stringify({
      type: 'prove',
      rid: identity.rendezvousId,
      nonce: d4Nonce,
      sig: await signRelayRegisterProof(identity, d4Nonce),
    }));
    await d4Registered.promise;

    const clientPair4 = createMemoryRelaySocketPair('10.0.0.8');
    const c4Frames: RelayControlFrame[] = [];
    const c4Closed = createDeferred<void>();
    clientPair4.left.onText((r) => c4Frames.push(JSON.parse(r) as RelayControlFrame));
    clientPair4.left.onClose(() => c4Closed.resolve());
    server4.attach(clientPair4.right);
    clientPair4.left.sendText(JSON.stringify({ type: 'connect', version: 1, rid: identity.rendezvousId }));
    await d4PipeRejected.promise;
    await c4Closed.promise;

    expect(server4.stats().activePipes).toBe(0);
    expect(c4Frames.some((f) => f.type === 'connected')).toBe(false);

    // 5. Re-entrant close of incoming proving socket during prior daemon eviction must NOT bind zombie daemon
    const server5 = new RelayServer();
    let d5IncomingCloseCb: (() => void) | undefined;
    let d5PriorTextCb: ((s: string) => void) | undefined;
    const d5PriorChallenge = createDeferred<string>();
    const d5PriorRegistered = createDeferred<void>();
    const d5ReentrantFired = createDeferred<void>();
    let triggerReentrantClose = false;
    const d5PriorSock: RelaySocket = {
      remoteAddress: '10.0.0.9',
      sendText: (raw) => {
        const f = JSON.parse(raw) as RelayControlFrame;
        if (f.type === 'challenge') d5PriorChallenge.resolve(f.nonce);
        if (f.type === 'registered') d5PriorRegistered.resolve();
      },
      sendBinary: () => {},
      close: () => {
        if (triggerReentrantClose) {
          d5IncomingCloseCb?.();
          d5ReentrantFired.resolve();
        }
      },
      onText: (cb) => { d5PriorTextCb = cb; },
      onBinary: () => {},
      onClose: () => {},
    };
    server5.attach(d5PriorSock);
    d5PriorTextCb!(JSON.stringify({ type: 'register', version: 1, rid: identity.rendezvousId, pub: identity.publicKeyBase64Url }));
    const d5PriorNonce = await d5PriorChallenge.promise;
    d5PriorTextCb!(JSON.stringify({
      type: 'prove',
      rid: identity.rendezvousId,
      nonce: d5PriorNonce,
      sig: await signRelayRegisterProof(identity, d5PriorNonce),
    }));
    await d5PriorRegistered.promise;
    expect(server5.stats().registeredDaemons).toBe(1);

    let d5NewTextCb: ((s: string) => void) | undefined;
    const d5NewChallenge = createDeferred<string>();
    const d5NewSock: RelaySocket = {
      remoteAddress: '10.0.0.10',
      sendText: (raw) => {
        const f = JSON.parse(raw) as RelayControlFrame;
        if (f.type === 'challenge') d5NewChallenge.resolve(f.nonce);
      },
      sendBinary: () => {},
      close: () => {},
      onText: (cb) => { d5NewTextCb = cb; },
      onBinary: () => {},
      onClose: (cb) => { d5IncomingCloseCb = () => cb(1006, 'closed-during-replace'); },
    };
    server5.attach(d5NewSock);
    d5NewTextCb!(JSON.stringify({ type: 'register', version: 1, rid: identity.rendezvousId, pub: identity.publicKeyBase64Url }));
    const d5NewNonce = await d5NewChallenge.promise;
    triggerReentrantClose = true;
    d5NewTextCb!(JSON.stringify({
      type: 'prove',
      rid: identity.rendezvousId,
      nonce: d5NewNonce,
      sig: await signRelayRegisterProof(identity, d5NewNonce),
    }));
    await d5ReentrantFired.promise;
    await new Promise<void>((r) => queueMicrotask(() => queueMicrotask(r)));
    expect(server5.stats().registeredDaemons).toBe(0);
    expect(server5.stats().attachedSockets).toBe(0);
  });

  test('getOrCreateVapidKeys fails closed on corrupt vault material without overwriting', () => {
    const db = new Database(':memory:');
    try {
      const secretStore = createMemorySecretStore();
      secretStore.set(VAPID_KEYPAIR_SECRET_KEY, '{not-valid-json');
      const svc = new RemoteAccessService(db, () => 1_000, undefined, { secretStore });

      expect(() => svc.getOrCreateVapidKeys()).toThrow(VapidKeypairUnreadableError);
      expect(secretStore.get(VAPID_KEYPAIR_SECRET_KEY)).toBe('{not-valid-json');

      // Invalid schema (missing privateKeyPem)
      secretStore.set(VAPID_KEYPAIR_SECRET_KEY, JSON.stringify({ publicKeyBase64Url: 'abc', publicKeyPem: 'def' }));
      expect(() => svc.getOrCreateVapidKeys()).toThrow(VapidKeypairUnreadableError);
      expect(secretStore.get(VAPID_KEYPAIR_SECRET_KEY)).toBe(JSON.stringify({ publicKeyBase64Url: 'abc', publicKeyPem: 'def' }));

      // Empty string corrupt vault value must fail closed without overwriting
      secretStore.set(VAPID_KEYPAIR_SECRET_KEY, '');
      expect(() => svc.getOrCreateVapidKeys()).toThrow(VapidKeypairUnreadableError);
      expect(secretStore.get(VAPID_KEYPAIR_SECRET_KEY)).toBe('');
      svc.dispose();
    } finally {
      db.close();
    }
  });

  test('dispatchPush re-checks device and subscription revocation before dispatcher and after DNS await', async () => {
    const db = new Database(':memory:');
    try {
      const deliveredEndpoints: string[] = [];
      let svc!: RemoteAccessService;
      svc = new RemoteAccessService(db, () => 10_000, async (endpoint) => {
        deliveredEndpoints.push(endpoint);
        // Revoke device mid-loop after first subscription is dispatched
        svc.revokeDevice(device.id);
        return { delivered: true };
      });
      const offer = svc.createPairingCode();
      const { device } = svc.redeemPairingCode({ code: offer.code, deviceName: 'Phone', principalId: 'p1' });
      svc.registerPushSubscription({ deviceId: device.id, endpoint: 'https://push.example.com/sub-1' });
      svc.registerPushSubscription({ deviceId: device.id, endpoint: 'https://push.example.com/sub-2' });

      const out = await svc.dispatchPush({ deviceId: device.id, title: 'Alert', body: 'Hello' });
      expect(out.sent).toBe(1);
      expect(deliveredEndpoints).toEqual(['https://push.example.com/sub-1']);
      svc.dispose();

      // HTTP path: revoke device DURING await resolveSafePublicDestination -> requester MUST NOT be called
      const db2 = new Database(':memory:');
      try {
        let requesterCalls = 0;
        let svc2!: RemoteAccessService;
        svc2 = new RemoteAccessService(db2, () => 10_000, undefined, {
          pushDnsLookupFn: async () => {
            svc2.revokeDevice(dev2.id);
            return [{ address: '93.184.216.34', family: 4 }];
          },
          pushRequestFn: async () => {
            requesterCalls += 1;
            return new Response(null, { status: 201 });
          },
        });
        const offer2 = svc2.createPairingCode();
        const { device: dev2 } = svc2.redeemPairingCode({ code: offer2.code, deviceName: 'Phone2', principalId: 'p2' });
        svc2.registerPushSubscription({ deviceId: dev2.id, endpoint: 'https://push.example.com/sub-dns' });

        const out2 = await svc2.dispatchPush({ deviceId: dev2.id, title: 'Alert', body: 'Hello' });
        expect(out2.sent).toBe(0);
        expect(requesterCalls).toBe(0);
        svc2.dispose();
      } finally {
        db2.close();
      }
    } finally {
      db.close();
    }
  });

  test('RelayTunnelClient failAndClose tolerates throwing socket.close() and isolates throwing stream callbacks', async () => {
    const { identity } = await generateRelayIdentity();

    // P2-3: throwing socket.close() still completes teardown cleanly
    const textCbs: Array<(s: string) => void> = [];
    const throwingSock: RelaySocket = {
      sendText: () => {},
      sendBinary: () => {},
      close: () => { throw new Error('socket close failed'); },
      onText: (cb) => { textCbs.push(cb); },
      onBinary: () => {},
      onClose: () => {},
    };
    const client = new RelayTunnelClient(throwingSock, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.rawPublicKey,
    });
    const connectP = client.connect();
    // Trigger rid-mismatch error path which calls failAndClose
    for (const cb of textCbs) {
      cb(JSON.stringify({ type: 'connected', rid: 'rid_wrong', pipeId: 'a'.repeat(32) }));
    }
    await expect(connectP).rejects.toThrow(/rid mismatch/i);
    expect(client.isConnected).toBe(false);

    // Also test explicit close() when socket.close throws
    const throwingSock2: RelaySocket = {
      sendText: () => {},
      sendBinary: () => {},
      close: () => { throw new Error('close threw on explicit close'); },
      onText: () => {},
      onBinary: () => {},
      onClose: () => {},
    };
    const client2 = new RelayTunnelClient(throwingSock2, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.rawPublicKey,
    });
    const connectP2 = client2.connect();
    expect(() => client2.close('done')).not.toThrow();
    await expect(connectP2).rejects.toThrow(/closed/i);

    // P3-2: throwing stream callbacks (onOpen, onData, onOverflow, onClose) do not hang request() or break tunnel
    const server = new RelayServer();
    const dPair = createMemoryRelaySocketPair('127.0.0.1');
    const cPair = createMemoryRelaySocketPair('127.0.0.1');
    server.attach(dPair.right);
    server.attach(cPair.right);

    const reg = new RelayDaemonRegistration({
      identity,
      dispatchLocalRequest: async (req) => {
        if (req.path === '/stream') {
          return {
            status: 200,
            headers: { 'content-type': 'text/plain' },
            stream: (async function* () {
              yield new TextEncoder().encode('hello');
            })(),
          };
        }
        return { status: 200, headers: {}, body: new TextEncoder().encode('still-alive') };
      },
    });
    reg.connectSocket(dPair.left);
    expect(await reg.waitUntilState('registered')).toBe('registered');

    const tunnel = new RelayTunnelClient(cPair.left, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.rawPublicKey,
    });
    await tunnel.connect();

    const streamResp = await tunnel.request({
      method: 'GET',
      path: '/stream',
      stream: {
        onOpen: () => { throw new Error('onOpen boom'); },
        onData: () => { throw new Error('onData boom'); },
        onOverflow: () => { throw new Error('onOverflow boom'); },
        onClose: () => { throw new Error('onClose boom'); },
      },
    });
    expect(streamResp.status).toBe(200);
    expect(tunnel.isConnected).toBe(true);

    // Tunnel remains healthy for follow-up requests
    const followUp = await tunnel.request({ method: 'GET', path: '/ping' });
    expect(new TextDecoder().decode(followUp.body)).toBe('still-alive');

    tunnel.close();
    reg.stop();
  });

  test('RelayReachabilityController start() & mintPairing() post-await staleness guards and throwing superseded socket.close', async () => {
    const secretStore = createMemorySecretStore();
    const identityStore = new RelayIdentityStore(secretStore);
    let enabled = true;
    let relayUrl = 'ws://127.0.0.1:4900/ws';

    const openSocketEntered = createDeferred<void>();
    const socketGate = createDeferred<RelaySocket>();
    let supersededCloseCalls = 0;
    const ctrl = new RelayReachabilityController({
      config: () => ({ enabled, url: relayUrl }),
      featureFlagEnabled: () => enabled,
      allowLoopback: true,
      identityStore,
      dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
      openSocket: () => {
        openSocketEntered.resolve();
        return socketGate.promise;
      },
    });

    const startP = ctrl.start();
    await openSocketEntered.promise;
    // Change URL mid-flight before openSocket resolves
    relayUrl = 'ws://127.0.0.1:4901/ws';
    socketGate.resolve({
      sendText: () => {},
      sendBinary: () => {},
      close: () => {
        supersededCloseCalls += 1;
        throw new Error('superseded socket close threw');
      },
      onText: () => {},
      onBinary: () => {},
      onClose: () => {},
    });
    // Must resolve cleanly without throwing, and leave no active registration
    await expect(startP).resolves.toBeUndefined();
    expect(supersededCloseCalls).toBe(1);
    expect(ctrl.rendezvousId).toBeNull();

    // mintPairing() returns null if disabled/disposed during await identityStore.getOrCreate()
    let releaseId!: (id: Awaited<ReturnType<typeof generateRelayIdentity>>['identity']) => void;
    const { identity } = await generateRelayIdentity();
    const slowIdStore = {
      getOrCreate: () => new Promise<typeof identity>((resolve) => { releaseId = resolve; }),
      rotate: () => Promise.resolve(identity),
      clearCache: () => {},
    } as unknown as RelayIdentityStore;

    let enabled2 = true;
    const ctrl2 = new RelayReachabilityController({
      config: () => ({ enabled: enabled2, url: 'ws://127.0.0.1:4900/ws' }),
      featureFlagEnabled: () => enabled2,
      allowLoopback: true,
      identityStore: slowIdStore,
      dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
      openSocket: async () => createMemoryRelaySocketPair().left,
    });
    const mintP = ctrl2.mintPairing('code-123');
    enabled2 = false;
    releaseId(identity);
    expect(await mintP).toBeNull();

    ctrl2.dispose();
    expect(await ctrl2.mintPairing('code-456')).toBeNull();
    ctrl.dispose();
  });

  test('wrapDispatchWithStepUp enforces POST on /api/stepup/challenge, runs authorize before exemption, keeps logout exempt, and re-checks rendezvousId', async () => {
    const db = new Database(':memory:');
    try {
      const svc = new RemoteAccessService(db, () => 10_000);
      // Register a passkey so step-up is active
      const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
      const rawPub = new Uint8Array(spki.subarray(spki.length - 65));
      const cosePrefix = new Uint8Array([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]);
      const coseMid = new Uint8Array([0x22, 0x58, 0x20]);
      const cose = Buffer.concat([cosePrefix, rawPub.subarray(1, 33), coseMid, rawPub.subarray(33, 65)]);
      svc.stepUp.registerCredential({
        credentialId: 'cred-r9',
        publicKeyCoseBase64Url: base64UrlEncode(cose),
        label: 'Test Passkey',
      });

      let currentRid = 'rid_initial';
      let authorizeDeny: string | null = null;
      const dispatchedPaths: string[] = [];

      const wrapped = wrapDispatchWithStepUp(
        async (req): Promise<DaemonLocalResponse> => {
          dispatchedPaths.push(`${req.method} ${req.path}`);
          return { status: 200, headers: {}, body: new TextEncoder().encode('ok') };
        },
        {
          relayEnabled: () => true,
          requireStepUp: () => true,
          rendezvousId: () => currentRid,
          relayCodeAdmits: (c) => c === 'valid-rc',
          expectedOrigin: () => 'https://app.example.com',
          expectedRpId: () => 'app.example.com',
        },
        svc.stepUp,
        {
          principalId: () => 'dev-1',
          methodFacts: () => ({ riskClass: 'admin', effect: 'mutation' }),
          authorize: () => authorizeDeny,
        },
      );

      const baseHeaders = {
        'x-goodvibes-via-relay': '1',
        'x-goodvibes-relay-code': 'valid-rc',
      };
      const ac = new AbortController();

      // 1. GET /api/stepup/challenge is NOT exempted -> requires step-up (428)
      const getMintResp = await wrapped({
        method: 'GET',
        path: STEP_UP_CHALLENGE_MINT_PATH,
        headers: baseHeaders,
        signal: ac.signal,
      });
      expect(getMintResp.status).toBe(428);

      // 2. facts.authorize runs BEFORE step-up challenge mint exemption (returns 403)
      authorizeDeny = 'scope denied';
      const deniedPostMint = await wrapped({
        method: 'POST',
        path: STEP_UP_CHALLENGE_MINT_PATH,
        headers: baseHeaders,
        signal: ac.signal,
      });
      expect(deniedPostMint.status).toBe(403);

      const deniedRpcMint = await wrapped({
        method: 'POST',
        path: '/api/rpc',
        headers: baseHeaders,
        body: new TextEncoder().encode(JSON.stringify({ method: 'stepup.challenge.mint', params: {} })),
        signal: ac.signal,
      });
      expect(deniedRpcMint.status).toBe(403);

      // 3. POST /api/logout remains exempt from BOTH authorize and step-up
      const logoutResp = await wrapped({
        method: 'POST',
        path: '/api/logout',
        headers: baseHeaders,
        signal: ac.signal,
      });
      expect(logoutResp.status).toBe(200);

      // 4. When authorized, POST /api/stepup/challenge succeeds without step-up assertion
      authorizeDeny = null;
      const allowedPostMint = await wrapped({
        method: 'POST',
        path: STEP_UP_CHALLENGE_MINT_PATH,
        headers: baseHeaders,
        signal: ac.signal,
      });
      expect(allowedPostMint.status).toBe(200);

      // 5. Mid-verification rendezvousId rotation fails closed (428) and does NOT dispatch
      const origEval = svc.stepUp.evaluateStepUp.bind(svc.stepUp);
      const fakeStepUp = Object.create(svc.stepUp) as typeof svc.stepUp;
      fakeStepUp.evaluateStepUp = async (input) => {
        currentRid = 'rid_rotated_mid_flight';
        // Avoid unused warning for privateKey & origEval
        void privateKey;
        void origEval;
        expect(input.binding.rendezvousId).toBe('rid_initial');
        return { allowed: true, required: true, reason: 'verified' };
      };
      const wrappedWithRotation = wrapDispatchWithStepUp(
        async (req): Promise<DaemonLocalResponse> => {
          dispatchedPaths.push(`ROTATED:${req.path}`);
          return { status: 200, headers: {}, body: new TextEncoder().encode('ok') };
        },
        {
          relayEnabled: () => true,
          requireStepUp: () => true,
          rendezvousId: () => currentRid,
          relayCodeAdmits: (c) => c === 'valid-rc',
          expectedOrigin: () => 'https://app.example.com',
          expectedRpId: () => 'app.example.com',
        },
        fakeStepUp,
        {
          principalId: () => 'dev-1',
          methodFacts: () => ({ riskClass: 'admin', effect: 'mutation' }),
          authorize: () => null,
        },
      );
      const rotatedResp = await wrappedWithRotation({
        method: 'POST',
        path: '/api/sessions/s1/approve',
        headers: baseHeaders,
        signal: ac.signal,
      });
      expect(rotatedResp.status).toBe(428);
      expect(dispatchedPaths.some((p) => p.startsWith('ROTATED:'))).toBe(false);
      svc.dispose();
    } finally {
      db.close();
    }
  });

  test('inspectGuidedHttps & pairing.guidedHttps & QR label redaction, port 1..65535 bounds, & certDir shell quoting', async () => {
    const secretVal = 'ultra-secret-r9-marker-xyz';
    const getExtraSecrets = () => [secretVal];

    // 1. inspectGuidedHttps redacts tailscale fields, localCert, mkcert, checklist, AND rejected runner error
    const inspected = await inspectGuidedHttps({
      port: 99999, // invalid > 65535 -> fallback to 4878
      host: 'box.local',
      certDir: `/tmp/${secretVal}/a"$(whoami)\`b\\c'd`,
      configuredCertFile: `/tmp/${secretVal}/cert.pem`,
      configuredKeyFile: `/tmp/${secretVal}/key.pem`,
      whichFn: (b) => (b === 'mkcert' ? `/opt/${secretVal}/mkcert` : `/opt/${secretVal}/tailscale`),
      fileExists: () => true,
      tailscaleRunner: {
        runAsync: async () => ({
          status: 0,
          stdout: JSON.stringify({
            BackendState: 'Running',
            Self: { DNSName: `${secretVal}.tailnet.ts.net.`, TailscaleIPs: ['100.64.1.2'] },
          }),
          stderr: '',
        }),
      },
      getExtraSecrets,
    });
    expect(inspected.port).toBe(4878);
    const serialized = JSON.stringify(inspected);
    expect(serialized).not.toContain(secretVal);
    // Single-quoted certDir safely escapes single quotes and neutralizes ", $, `, \
    expect(inspected.mkcert.generateCommand).toContain("mkdir -p '");
    expect(inspected.mkcert.generateCommand).toContain(`'\\''d'`);

    // Invalid ports all fall back to 4878
    for (const badPort of [0, -1, 65536, 4878.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = await inspectGuidedHttps({
        port: badPort,
        whichFn: () => null,
        tailscaleRunner: { runAsync: async () => ({ status: 1, stdout: '', stderr: '' }) },
      });
      expect(res.port).toBe(4878);
    }

    // Control characters in certDir rejected
    await expect(inspectGuidedHttps({
      certDir: '/tmp/bad\ndir',
      whichFn: () => null,
    })).rejects.toThrow(/control characters/i);

    // Rejected tailscale runner error is caught and redacted
    const rejectedTs = await inspectGuidedHttps({
      whichFn: (b) => (b === 'tailscale' ? '/usr/bin/tailscale' : null),
      tailscaleRunner: {
        runAsync: async () => { throw new Error(`boom with ${secretVal}`); },
      },
      getExtraSecrets,
    });
    expect(rejectedTs.tailscale.running).toBe(false);
    expect(rejectedTs.tailscale.detail).not.toContain(secretVal);

    // 2. QR label redaction in createPairingHandoff AND relay.pairing.mint, plus pairing.guidedHttps Zod port bounds
    const db = new Database(':memory:');
    try {
      const svc = new RemoteAccessService(db, () => 10_000, undefined, { getExtraSecrets });
      const handoff = await svc.createPairingHandoff({
        baseUrl: 'https://goodvibes.example.com',
        offers: ['relay'],
        relayUrl: 'wss://relay.goodvibes.dev/ws',
        label: `My Phone ${secretVal}`,
      });
      expect(handoff.relayPairing).toBeDefined();
      const decodedHandoff = decodeRelayPairingPayload(handoff.relayPairing!);
      expect(decodedHandoff.l).toBeDefined();
      expect(decodedHandoff.l).not.toContain(secretVal);
      svc.dispose();

      const dbMod = new Database(':memory:');
      try {
        const rpcs = new Map<string, { readonly inputSchema: { parse: (v: unknown) => unknown }; readonly handler: (p: unknown) => Promise<unknown> }>();
        let modSvc: RemoteAccessService | null = null;
        const mod = createRemoteAccessModule(
          dbMod,
          undefined,
          (s) => { modSvc = s; },
          undefined,
          undefined,
          { getExtraSecrets },
        );
        mod.setup({
          registerRpc: (def: { method: string; inputSchema: { parse: (v: unknown) => unknown }; handler: (p: unknown) => Promise<unknown> }) => {
            rpcs.set(def.method, def);
          },
        } as unknown as Parameters<typeof mod.setup>[0]);

        const guidedRpc = rpcs.get('pairing.guidedHttps')!;
        expect(() => guidedRpc.inputSchema.parse({ port: 0, inspect: true })).toThrow();
        expect(() => guidedRpc.inputSchema.parse({ port: 65536, inspect: true })).toThrow();
        expect(() => guidedRpc.inputSchema.parse({ port: 65535, inspect: true })).not.toThrow();

        const offer = modSvc!.createPairingCode();
        const { device } = modSvc!.redeemPairingCode({ code: offer.code, deviceName: 'Laptop', principalId: 'p1' });
        const mintRpc = rpcs.get('relay.pairing.mint')!;
        // Fails closed when neither relayUrl nor defaultRelayUrl is configured
        await expect(mintRpc.handler({
          deviceId: device.id,
          name: 'Missing Relay URL',
        })).rejects.toThrow(/Relay URL is not configured; set remote\.relayUrl or pass relayUrl explicitly/);
        const minted = await mintRpc.handler({
          deviceId: device.id,
          name: `Device ${secretVal}`,
          relayUrl: 'wss://relay.example.test/ws',
          label: `Label ${secretVal}`,
        }) as { readonly payload: string; readonly record: { readonly name: string } };
        expect(minted.record.name).not.toContain(secretVal);
        const decodedMint = decodeRelayPairingPayload(minted.payload);
        expect(decodedMint.l).toBeDefined();
        expect(decodedMint.l).not.toContain(secretVal);
        mod.dispose?.();
      } finally {
        dbMod.close();
      }
    } finally {
      db.close();
    }
  });

  test('isTailnetHostname octets, 0:0:0:0:0:0:0:1 loopback, reachableFromPhone alignment, & throwing onDeviceRevoked isolation', () => {
    // 1. isTailnetHostname validates all 4 octets 0..255
    expect(isTailnetHostname('100.64.0.1')).toBe(true);
    expect(isTailnetHostname('100.127.255.255')).toBe(true);
    expect(isTailnetHostname('box.tailnet.ts.net')).toBe(true);
    expect(isTailnetHostname('100.64.256.1')).toBe(false);
    expect(isTailnetHostname('100.64.0.999')).toBe(false);
    expect(isTailnetHostname('100.63.0.1')).toBe(false);
    expect(isTailnetHostname('100.128.0.1')).toBe(false);

    // 2. Expanded IPv6 loopback
    expect(isLoopbackHostname('0:0:0:0:0:0:0:1')).toBe(true);
    expect(isLoopbackHostname('[0:0:0:0:0:0:0:1]')).toBe(true);

    // 3. reachableFromPhone aligns with reach.otherDevices
    const lanDisabled = evaluateOriginPosture('http://192.168.1.50:4878', { servesOtherMachines: false });
    expect(lanDisabled.reach?.otherDevices).toBe(false);
    expect(lanDisabled.reachableFromPhone).toBe(false);

    const lanEnabled = evaluateOriginPosture('http://192.168.1.50:4878', { servesOtherMachines: true });
    expect(lanEnabled.reach?.otherDevices).toBe(true);
    expect(lanEnabled.reachableFromPhone).toBe(true);

    // 4. Throwing onDeviceRevoked in PairingAuthorityStore.applySnapshot does NOT abort remaining devices or invalidation listeners
    const primaryDb = new Database(':memory:');
    const replicaDb = new Database(':memory:');
    try {
      const primary = new RemoteAccessService(primaryDb, () => 1_000);
      const replica = new RemoteAccessService(replicaDb, () => 1_000);

      const c1 = primary.createPairingCode();
      const { device: parent } = primary.redeemPairingCode({ code: c1.code, deviceName: 'Parent', principalId: 'p1' });
      const c2 = primary.createPairingCode({ mintedBy: parent.id });
      const { device: child } = primary.redeemPairingCode({ code: c2.code, deviceName: 'Child', principalId: 'p2' });
      // Sync devices to replica first
      replica.authority.applySnapshot(primary.authority.exportSnapshot());
      // Create a pending code minted by parent on replica so pairingInvalidationListeners must fire
      replica.createPairingCode({ mintedBy: parent.id });

      // Revoke parent on primary (cascades to child)
      primary.revokeDevice(parent.id);
      const revokedSnap = primary.authority.exportSnapshot();

      const seenHooks: string[] = [];
      let invalidationEvents = 0;
      replica.authority.onPairingCodesInvalidated(() => { invalidationEvents += 1; });

      const syncRes = replica.authority.applySnapshot(revokedSnap, {
        onDeviceRevoked: (devId) => {
          seenHooks.push(devId);
          throw new Error(`observer failed for ${devId}`);
        },
      });
      expect(syncRes.revocationsPropagated).toContain(parent.id);
      expect(syncRes.revocationsPropagated).toContain(child.id);
      expect(seenHooks).toHaveLength(2);
      expect(invalidationEvents).toBe(1);

      // 5. Throwing onDeviceRevoked in createRemoteAccessModule does NOT abort cascade callbacks
      const modDb = new Database(':memory:');
      try {
        const modSeen: string[] = [];
        let modSvc: RemoteAccessService | null = null;
        const mod = createRemoteAccessModule(
          modDb,
          undefined,
          (s) => { modSvc = s; },
          (devId) => {
            modSeen.push(devId);
            throw new Error(`module observer failed for ${devId}`);
          },
        );
        mod.setup({ registerRpc: () => {} } as unknown as Parameters<typeof mod.setup>[0]);
        const mc1 = modSvc!.createPairingCode();
        const { device: mp } = modSvc!.redeemPairingCode({ code: mc1.code, deviceName: 'P', principalId: 'p1' });
        const mc2 = modSvc!.createPairingCode({ mintedBy: mp.id });
        const { device: mc } = modSvc!.redeemPairingCode({ code: mc2.code, deviceName: 'C', principalId: 'p2' });
        expect(() => modSvc!.revokeDevice(mp.id)).not.toThrow();
        expect(modSeen).toEqual([mp.id, mc.id]);
        mod.dispose?.();
      } finally {
        modDb.close();
      }

      primary.dispose();
      replica.dispose();
    } finally {
      primaryDb.close();
      replicaDb.close();
    }
  });

  test('RelayServer enforces minimum throughput charge and frame-count cap on empty/tiny c2d and d2c binary frames', async () => {
    const now = 1_700_000_000_000;
    const { identity } = await generateRelayIdentity();

    const registerDaemonAndConnectClient = async (server: RelayServer) => {
      const { left: daemonSock, right: serverDaemonSock } = createMemoryRelaySocketPair('10.0.0.1');
      let registeredResolve!: () => void;
      const registered = new Promise<void>((r) => { registeredResolve = r; });
      let pipeOpenedResolve!: (pipeId: string) => void;
      const pipeOpened = new Promise<string>((r) => { pipeOpenedResolve = r; });
      daemonSock.onText(async (raw) => {
        const f = JSON.parse(raw) as RelayControlFrame;
        if (f.type === 'challenge') {
          const sig = await signRelayRegisterProof(identity, f.nonce);
          daemonSock.sendText(JSON.stringify({
            type: 'prove',
            rid: identity.rendezvousId,
            nonce: f.nonce,
            sig,
          }));
        } else if (f.type === 'registered') {
          registeredResolve();
        } else if (f.type === 'pipe-open') {
          pipeOpenedResolve(f.pipeId);
        }
      });
      server.attach(serverDaemonSock);
      daemonSock.sendText(JSON.stringify({
        type: 'register',
        version: 1,
        rid: identity.rendezvousId,
        pub: identity.publicKeyBase64Url,
      }));
      await registered;

      const { left: clientSock, right: serverClientSock } = createMemoryRelaySocketPair('10.0.0.2');
      const clientErrors: RelayControlFrame[] = [];
      let clientClosed: { code?: number; reason?: string } | null = null;
      clientSock.onText((raw) => {
        clientErrors.push(JSON.parse(raw) as RelayControlFrame);
      });
      clientSock.onClose((code, reason) => {
        clientClosed = {
          ...(code !== undefined ? { code } : {}),
          ...(reason !== undefined ? { reason } : {}),
        };
      });
      server.attach(serverClientSock);
      clientSock.sendText(JSON.stringify({
        type: 'connect',
        version: 1,
        rid: identity.rendezvousId,
      }));
      const pipeId = await pipeOpened;
      // Establish daemon binary activity so pre-handshake cap is lifted
      daemonSock.sendBinary(encodeDaemonPipeFrame(pipeId, new Uint8Array([1])));
      return {
        daemonSock,
        clientSock,
        pipeId,
        clientErrors,
        getClientClosed: () => clientClosed,
      };
    };

    // 1. c2d empty-frame flood trips byte cap via MIN_PIPE_FORWARD_FRAME_CHARGE_BYTES (256B/frame)
    const byteCappedServer = new RelayServer({
      maxMessageBytes: 1024,
      maxPipeForwardBytesPerSec: 1280,
      maxPipeForwardFramesPerSec: 100,
      nowFn: () => now,
    });
    const c2dByteCase = await registerDaemonAndConnectClient(byteCappedServer);
    for (let i = 0; i < 6; i += 1) {
      if (c2dByteCase.getClientClosed()) break;
      c2dByteCase.clientSock.sendBinary(new Uint8Array(0));
    }
    expect(c2dByteCase.getClientClosed()).toEqual({ code: 1008, reason: 'pipe-rate-limited' });
    expect(c2dByteCase.clientErrors.some((f) => f.type === 'error' && f.code === 'rate-limited')).toBe(true);

    // 2. c2d empty-frame flood trips frame-count cap even with large byte cap
    const frameCappedServer = new RelayServer({
      maxPipeForwardBytesPerSec: 16 * 1024 * 1024,
      maxPipeForwardFramesPerSec: 5,
      nowFn: () => now,
    });
    const c2dFrameCase = await registerDaemonAndConnectClient(frameCappedServer);
    for (let i = 0; i < 6; i += 1) {
      if (c2dFrameCase.getClientClosed()) break;
      c2dFrameCase.clientSock.sendBinary(new Uint8Array(0));
    }
    expect(c2dFrameCase.getClientClosed()).toEqual({ code: 1008, reason: 'pipe-rate-limited' });
    expect(c2dFrameCase.clientErrors.some((f) => f.type === 'error' && f.code === 'rate-limited')).toBe(true);

    // 3. d2c empty-frame flood symmetrically trips per-pipe throughput/frame cap without dropping daemon
    const d2cServer = new RelayServer({
      maxPipeForwardBytesPerSec: 16 * 1024 * 1024,
      maxPipeForwardFramesPerSec: 4,
      nowFn: () => now,
    });
    const d2cCase = await registerDaemonAndConnectClient(d2cServer);
    // 1 frame already sent during setup; 3 more fit in cap=4, 5th triggers rate limit
    for (let i = 0; i < 5; i += 1) {
      if (d2cCase.getClientClosed()) break;
      d2cCase.daemonSock.sendBinary(encodeDaemonPipeFrame(d2cCase.pipeId, new Uint8Array(0)));
    }
    expect(d2cCase.getClientClosed()).toEqual({ code: 1008, reason: 'pipe-rate-limited' });
    expect(d2cCase.clientErrors.some((f) => f.type === 'error' && f.code === 'rate-limited')).toBe(true);
    expect(d2cServer.stats().registeredDaemons).toBe(1);
  });
});
