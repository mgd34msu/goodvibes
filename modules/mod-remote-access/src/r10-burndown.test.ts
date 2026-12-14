import { Database } from 'bun:sqlite';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import {
  RELAY_CODE_HEADER,
  RELAY_VIA_HEADER,
  RelayCodeStore,
  RelayDaemonRegistration,
  RelayIdentityStore,
  RelayReachabilityController,
  RelayServer,
  RelayTunnelClient,
  RemoteAccessService,
  STEP_UP_ASSERTION_HEADER,
  base64UrlEncode,
  createMemoryRelaySocketPair,
  describeStepUpRefusal,
  ed25519Sign,
  encodeCoseEd25519PublicKey,
  encodeStepUpAssertionHeader,
  generateEd25519KeyPair,
  generateRelayIdentity,
  generateX25519KeyPair,
  importEd25519PrivateKeyFromPkcs8,
  importRelayIdentityFromJwk,
  importX25519PrivateKeyFromPkcs8,
  isCloudflareTunnelHostname,
  isLoopbackHostname,
  isTailnetHostname,
  mdnsLocalName,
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
  readonly reject: (err: Error) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function captureRejection(p: Promise<unknown>): Promise<Error> {
  return p.then(
    () => {
      throw new Error('Expected promise to reject, but it resolved');
    },
    (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
  );
}

function createSilentCloseSocket(options?: {
  readonly throwOnSendText?: (raw: string) => Error | null;
  readonly onSentText?: (raw: string) => void;
}): {
  readonly socket: RelaySocket;
  readonly sentText: string[];
  readonly sentBinary: Uint8Array[];
  readonly closes: Array<{ readonly code: number | undefined; readonly reason: string | undefined }>;
  readonly deliverText: (raw: string) => void;
  readonly deliverBinary: (bytes: Uint8Array) => void;
} {
  const textHandlers: Array<(raw: string) => void> = [];
  const binHandlers: Array<(bytes: Uint8Array) => void> = [];
  const closeHandlers: Array<(code?: number, reason?: string) => void> = [];
  const sentText: string[] = [];
  const sentBinary: Uint8Array[] = [];
  const closes: Array<{ readonly code: number | undefined; readonly reason: string | undefined }> = [];

  const socket: RelaySocket = {
    remoteAddress: '127.0.0.1',
    sendText: (raw) => {
      const err = options?.throwOnSendText?.(raw);
      if (err) throw err;
      sentText.push(raw);
      options?.onSentText?.(raw);
    },
    sendBinary: (bytes) => {
      sentBinary.push(new Uint8Array(bytes));
    },
    // Intentionally does NOT invoke closeHandlers, simulating half-open / non-reentrant WebSocket close
    close: (code, reason) => {
      closes.push({ code, reason });
    },
    onText: (cb) => { textHandlers.push(cb); },
    onBinary: (cb) => { binHandlers.push(cb); },
    onClose: (cb) => { closeHandlers.push(cb); },
  };

  return {
    socket,
    sentText,
    sentBinary,
    closes,
    deliverText: (raw) => { for (const cb of [...textHandlers]) cb(raw); },
    deliverBinary: (bytes) => { for (const cb of [...binHandlers]) cb(new Uint8Array(bytes)); },
  };
}

function makeEd25519WebAuthnAssertion(input: {
  readonly credentialId: string;
  readonly privateKey: ReturnType<typeof generateEd25519KeyPair>['privateKey'];
  readonly challenge: string;
  readonly origin: string;
  readonly rpId: string;
  readonly signCount: number;
}): string {
  const clientData = new TextEncoder().encode(JSON.stringify({
    type: 'webauthn.get',
    challenge: input.challenge,
    origin: input.origin,
  }));
  const rpIdHash = new Uint8Array(createHash('sha256').update(input.rpId).digest());
  const authData = new Uint8Array(37);
  authData.set(rpIdHash, 0);
  authData[32] = 0x05; // UP | UV
  new DataView(authData.buffer).setUint32(33, input.signCount, false);
  const clientDataHash = new Uint8Array(createHash('sha256').update(clientData).digest());
  const signedPayload = new Uint8Array(authData.byteLength + clientDataHash.byteLength);
  signedPayload.set(authData, 0);
  signedPayload.set(clientDataHash, authData.byteLength);
  const sig = ed25519Sign(input.privateKey, signedPayload);
  return encodeStepUpAssertionHeader({
    credentialId: input.credentialId,
    clientDataJSONBase64Url: base64UrlEncode(clientData),
    authenticatorDataBase64Url: base64UrlEncode(authData),
    signatureBase64Url: base64UrlEncode(sig),
  });
}

describe('Milestone J R10 Burn-Down — mod-remote-access', () => {
  test('P2-1 (client): post-seal sendBinary throw tears down RelayTunnelClient and settles all pendingRequests (single-frame, cancelRequest, and fragmented)', async () => {
    const { identity } = await generateRelayIdentity();
    const server = new RelayServer({ maxMessageBytes: 4096 });
    const daemonPair = createMemoryRelaySocketPair('127.0.0.1');

    const hangArrived = createDeferred<void>();
    const releaseHang = createDeferred<void>();

    const reg = new RelayDaemonRegistration({
      identity,
      verifyRelayCode: (code) => code === 'rc-p2-1',
      dispatchLocalRequest: async (req): Promise<DaemonLocalResponse> => {
        if (req.path === '/hang') {
          hangArrived.resolve();
          await releaseHang.promise;
          return { status: 200, headers: {}, body: new TextEncoder().encode('late') };
        }
        return { status: 200, headers: {}, body: new TextEncoder().encode('ok') };
      },
    });
    server.attach(daemonPair.right);
    reg.connectSocket(daemonPair.left);
    await reg.waitUntilState('registered');

    // Case A: single-frame post-seal sendBinary throw during cancelRequest tears down tunnel & settles pendingRequests
    {
      const clientPair = createMemoryRelaySocketPair('127.0.0.1');
      let failClientSend = false;
      const clientCloses: Array<{ readonly code: number | undefined; readonly reason: string | undefined }> = [];
      const wrappedClientSock: RelaySocket = {
        remoteAddress: clientPair.left.remoteAddress,
        sendText: (d) => clientPair.left.sendText(d),
        sendBinary: (d) => {
          if (failClientSend) throw new Error('client-socket-write-boom');
          clientPair.left.sendBinary(d);
        },
        close: (c, r) => {
          clientCloses.push({ code: c, reason: r });
          // Deliberately do NOT invoke close handlers first to verify failAndClose tears down immediately
        },
        onText: (cb) => clientPair.left.onText(cb),
        onBinary: (cb) => clientPair.left.onBinary(cb),
        onClose: (cb) => clientPair.left.onClose(cb),
      };

      server.attach(clientPair.right);
      const client = new RelayTunnelClient(wrappedClientSock, {
        rendezvousId: identity.rendezvousId,
        daemonStaticPub: identity.rawPublicKey,
        relayCode: 'rc-p2-1',
      });
      await client.connect();

      const pendingHang = client.request({ id: 'req-hang-1', method: 'GET', path: '/hang' });
      const pendingHangErr = captureRejection(pendingHang);
      await hangArrived.promise;

      failClientSend = true;
      await expect(client.cancelRequest('req-hang-1')).rejects.toThrow('client-socket-write-boom');
      // Existing pending request MUST settle cleanly rather than hanging forever on a desynced channel
      expect((await pendingHangErr).message).toContain('client-socket-write-boom');
      expect(client.isConnected).toBe(false);
      expect(clientCloses).toEqual([{ code: 1011, reason: 'send-failed' }]);
    }

    // Case B: fragmented post-seal sendBinary throw on 2nd fragment tears down tunnel & settles pendingRequests
    {
      const clientPair = createMemoryRelaySocketPair('127.0.0.1');
      let binaryAfterArm = 0;
      let armFailOnSecondFragment = false;
      const clientCloses: Array<{ readonly code: number | undefined; readonly reason: string | undefined }> = [];

      const wrappedClientSock: RelaySocket = {
        remoteAddress: clientPair.left.remoteAddress,
        sendText: (d) => clientPair.left.sendText(d),
        sendBinary: (d) => {
          if (armFailOnSecondFragment) {
            binaryAfterArm += 1;
            if (binaryAfterArm === 2) {
              throw new Error('fragment-2-write-boom');
            }
          }
          clientPair.left.sendBinary(d);
        },
        close: (c, r) => {
          clientCloses.push({ code: c, reason: r });
        },
        onText: (cb) => clientPair.left.onText(cb),
        onBinary: (cb) => clientPair.left.onBinary(cb),
        onClose: (cb) => clientPair.left.onClose(cb),
      };

      server.attach(clientPair.right);
      const client = new RelayTunnelClient(wrappedClientSock, {
        rendezvousId: identity.rendezvousId,
        daemonStaticPub: identity.rawPublicKey,
        relayCode: 'rc-p2-1',
      });
      await client.connect();

      // Send a normal request first to prove healthy baseline
      const baseline = await client.request({ method: 'GET', path: '/ping' });
      expect(baseline.status).toBe(200);

      // Start an active hanging request, wait until its request frame is sent, then send a large fragmented request whose 2nd chunk throws
      const reg2Hang = client.request({ id: 'req-hang-2', method: 'GET', path: '/hang' });
      const reg2HangErr = captureRejection(reg2Hang);
      // Wait for reg2Hang's sealed frame to be dispatched before arming fragment failure
      await Promise.resolve();
      await Promise.resolve();
      armFailOnSecondFragment = true;
      const largeBody = new Uint8Array(6000).fill(0x41);
      await expect(client.request({ method: 'POST', path: '/upload', body: largeBody }))
        .rejects.toThrow('fragment-2-write-boom');
      expect((await reg2HangErr).message).toContain('fragment-2-write-boom');
      expect(client.isConnected).toBe(false);
      expect(clientCloses).toEqual([{ code: 1011, reason: 'send-failed' }]);
    }

    releaseHang.resolve();
    reg.stop();
  });

  test('P2-1 (daemon): post-seal sendBinary throw in RelayDaemonRegistration.sendTunnelResponse tears down the pipe (single-frame 503 & fragmented response)', async () => {
    const { identity } = await generateRelayIdentity();
    const server = new RelayServer({ maxMessageBytes: 4096 });
    const daemonPair = createMemoryRelaySocketPair('127.0.0.1');

    let daemonSendMode: 'pass' | 'fail-next-binary' | 'fail-second-binary' = 'pass';
    let daemonBinaryCount = 0;
    const daemonPipeCloseReasons: string[] = [];

    const wrappedDaemonSock: RelaySocket = {
      remoteAddress: daemonPair.left.remoteAddress,
      sendText: (raw) => {
        try {
          const parsed = JSON.parse(raw) as RelayControlFrame;
          if (parsed.type === 'pipe-close' && parsed.reason) {
            daemonPipeCloseReasons.push(parsed.reason);
          }
        } catch {
          /* ignore */
        }
        daemonPair.left.sendText(raw);
      },
      sendBinary: (bytes) => {
        if (daemonSendMode === 'fail-next-binary') {
          daemonSendMode = 'pass';
          throw new Error('daemon-single-send-boom');
        }
        if (daemonSendMode === 'fail-second-binary') {
          daemonBinaryCount += 1;
          if (daemonBinaryCount === 2) {
            daemonSendMode = 'pass';
            throw new Error('daemon-frag2-send-boom');
          }
        }
        daemonPair.left.sendBinary(bytes);
      },
      close: (c, r) => daemonPair.left.close(c, r),
      onText: (cb) => daemonPair.left.onText(cb),
      onBinary: (cb) => daemonPair.left.onBinary(cb),
      onClose: (cb) => daemonPair.left.onClose(cb),
    };

    const hang1Started = createDeferred<void>();
    const hang1Aborted = createDeferred<void>();
    const fragReqStarted = createDeferred<void>();

    const reg = new RelayDaemonRegistration({
      identity,
      maxInFlightRequests: 1,
      verifyRelayCode: (code) => code === 'rc-daemon-send',
      dispatchLocalRequest: async (req): Promise<DaemonLocalResponse> => {
        if (req.path === '/hang') {
          req.signal.addEventListener('abort', () => hang1Aborted.resolve(), { once: true });
          hang1Started.resolve();
          await new Promise<void>((res) => {
            if (req.signal.aborted) { res(); return; }
            req.signal.addEventListener('abort', () => res(), { once: true });
          });
          return { status: 200, headers: {}, body: new Uint8Array(0) };
        }
        if (req.path === '/big') {
          fragReqStarted.resolve();
          return { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array(6000).fill(0x42) };
        }
        return { status: 200, headers: {}, body: new TextEncoder().encode('ok') };
      },
    });
    server.attach(daemonPair.right);
    reg.connectSocket(wrappedDaemonSock);
    await reg.waitUntilState('registered');

    // Case A: single-frame post-seal throw on 503 TOO_MANY_INFLIGHT_REQUESTS (whose caller swallows rejection!)
    {
      const clientPair = createMemoryRelaySocketPair('127.0.0.1');
      server.attach(clientPair.right);
      const client = new RelayTunnelClient(clientPair.left, {
        rendezvousId: identity.rendezvousId,
        daemonStaticPub: identity.rawPublicKey,
        relayCode: 'rc-daemon-send',
      });
      await client.connect();
      expect(reg.getStatus().activePipes).toBe(1);

      const req1 = client.request({ method: 'GET', path: '/hang' });
      const req1Err = captureRejection(req1);
      await hang1Started.promise;

      // Arm failure on the next daemon sendBinary (the 503 TOO_MANY_INFLIGHT_REQUESTS frame)
      daemonSendMode = 'fail-next-binary';
      const req2 = client.request({ method: 'GET', path: '/overflow' });
      const req2Err = captureRejection(req2);
      await hang1Aborted.promise;

      // Pipe MUST be torn down immediately on daemon, aborting req1 and notifying relay with 'send-failed'
      expect(reg.getStatus().activePipes).toBe(0);
      expect(daemonPipeCloseReasons).toContain('send-failed');
      expect((await req1Err).message).toMatch(/send-failed|closed/i);
      expect((await req2Err).message).toMatch(/send-failed|closed/i);
    }

    // Case B: fragmented response post-seal throw on 2nd fragment tears down the pipe
    {
      daemonPipeCloseReasons.length = 0;
      const clientPair = createMemoryRelaySocketPair('127.0.0.1');
      server.attach(clientPair.right);
      const client = new RelayTunnelClient(clientPair.left, {
        rendezvousId: identity.rendezvousId,
        daemonStaticPub: identity.rawPublicKey,
        relayCode: 'rc-daemon-send',
      });
      await client.connect();
      expect(reg.getStatus().activePipes).toBe(1);

      daemonBinaryCount = 0;
      daemonSendMode = 'fail-second-binary';
      const bigReq = client.request({ method: 'GET', path: '/big' });
      const bigReqErr = captureRejection(bigReq);
      await fragReqStarted.promise;
      expect((await bigReqErr).message).toMatch(/send-failed|closed/i);
      expect(reg.getStatus().activePipes).toBe(0);
      expect(daemonPipeCloseReasons).toContain('send-failed');
    }

    reg.stop();
  });

  test('P2-2: RelayReachabilityController.start() synchronous throw with re-entrant reconcile() does not clobber newer startPromise or spawn duplicate sockets', async () => {
    const secretStore = createMemorySecretStore();
    const identityStore = new RelayIdentityStore(secretStore);
    const server = new RelayServer();

    let currentUrl = 'http://not-wss.invalid.example';
    let openSocketCalls = 0;
    const openSocketGate = createDeferred<RelaySocket>();
    const openSocketEntered = createDeferred<void>();
    const reentrantStarted = createDeferred<{ readonly promise: Promise<void> }>();

    const controller = new RelayReachabilityController({
      config: () => ({ enabled: true, url: currentUrl }),
      featureFlagEnabled: () => true,
      allowLoopback: true,
      identityStore,
      openSocket: async (url) => {
        expect(url).toBe('ws://127.0.0.1:4878');
        openSocketCalls += 1;
        openSocketEntered.resolve();
        return openSocketGate.promise;
      },
      dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
    });

    let triggeredReentrant = false;
    controller.onStatusChange(() => {
      if (!triggeredReentrant && controller.status === 'failed') {
        triggeredReentrant = true;
        currentUrl = 'ws://127.0.0.1:4878';
        // Synchronously triggered inside the failing start()'s catch -> notify() BEFORE outer startPromise = run!
        const p = controller.reconcile();
        reentrantStarted.resolve({ promise: p });
      }
    });

    // Outer start() throws synchronously inside validateRelayUrl before any await
    await expect(controller.start()).rejects.toThrow(/wss:\/\//i);
    expect(triggeredReentrant).toBe(true);

    const { promise: reentrantPromise } = await reentrantStarted.promise;
    await openSocketEntered.promise;
    expect(openSocketCalls).toBe(1);

    // Calling reconcile() and start() while the re-entrant start is still awaiting openSocket
    // MUST coalesce onto the live startPromise and NEVER spawn a duplicate socket!
    const concurrentReconcile = controller.reconcile();
    const concurrentStart = controller.start();

    const daemonPair = createMemoryRelaySocketPair('127.0.0.1');
    server.attach(daemonPair.right);
    openSocketGate.resolve(daemonPair.left);

    await Promise.all([reentrantPromise, concurrentReconcile, concurrentStart]);
    await controller.waitUntilState('registered');

    expect(openSocketCalls).toBe(1);
    expect(controller.status).toBe('registered');
    controller.dispose();
  });

  test('P2-3: RelayDaemonRegistration protocol-violation & control-error teardown detaches socket/pipes, rejects pongWaiters, redacts lastError, and transitions to reconnecting without onClose', async () => {
    const { identity } = await generateRelayIdentity();
    const extraSecret = 'gv-r10-secret-pipe-marker';

    // Helper to bring a registration to 'registered' with 1 active pipe (with in-flight request) + 1 pending pong waiter
    async function makeRegisteredWithPipeAndPong() {
      const proveSent = createDeferred<void>();
      const mock = createSilentCloseSocket({
        onSentText: (raw) => {
          if (raw.includes('"type":"prove"')) proveSent.resolve();
        },
      });
      const reqStarted = createDeferred<void>();
      let reqAborted = false;
      const states: string[] = [];

      const reg = new RelayDaemonRegistration({
        identity,
        getExtraSecrets: () => [extraSecret],
        onStateChange: (s) => states.push(s),
        dispatchLocalRequest: async (req): Promise<DaemonLocalResponse> => {
          req.signal.addEventListener('abort', () => { reqAborted = true; }, { once: true });
          reqStarted.resolve();
          await new Promise<void>((res) => {
            if (req.signal.aborted) { res(); return; }
            req.signal.addEventListener('abort', () => res(), { once: true });
          });
          return { status: 200, headers: {}, body: new Uint8Array(0) };
        },
      });
      reg.connectSocket(mock.socket);
      mock.deliverText(JSON.stringify({ type: 'challenge', nonce: 'n-1234567890' } satisfies RelayControlFrame));
      await proveSent.promise;
      mock.deliverText(JSON.stringify({ type: 'registered', rid: identity.rendezvousId, replaced: false } satisfies RelayControlFrame));
      expect(reg.getStatus().state).toBe('registered');

      // Open a pipe so activePipes === 1 and queue a pending sendPing()
      mock.deliverText(JSON.stringify({ type: 'pipe-open', pipeId: '0123456789abcdef0123456789abcdef' } satisfies RelayControlFrame));
      expect(reg.getStatus().activePipes).toBe(1);
      const pingPromise = reg.sendPing(42);
      pingPromise.catch(() => {});

      return { reg, mock, states, pingPromise, isReqAborted: () => reqAborted };
    }

    // Site 1: onText catch ('control-error', 1011) when prove sendText throws
    {
      const mock = createSilentCloseSocket({
        throwOnSendText: (raw) => (raw.includes('"type":"prove"') ? new Error(`send failed with ${extraSecret}`) : null),
      });
      const reg = new RelayDaemonRegistration({
        identity,
        getExtraSecrets: () => [extraSecret],
        dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
      });
      reg.connectSocket(mock.socket);
      const pingP = reg.sendPing(7);
      pingP.catch(() => {});
      mock.deliverText(JSON.stringify({ type: 'challenge', nonce: 'n-fail-prove' } satisfies RelayControlFrame));
      await expect(pingP).rejects.toThrow(/Relay connection dropped/i);
      expect(reg.getStatus().state).toBe('reconnecting');
      expect(reg.getStatus().lastError).toBeDefined();
      expect(reg.getStatus().lastError).not.toContain(extraSecret);
      expect(mock.closes).toEqual([{ code: 1011, reason: 'control-error' }]);
      // Subsequent frame on detached socket MUST be ignored
      mock.deliverText(JSON.stringify({ type: 'registered', rid: identity.rendezvousId, replaced: false } satisfies RelayControlFrame));
      expect(reg.getStatus().state).toBe('reconnecting');
      reg.stop();
    }

    // Site 2: unexpected-challenge (1002) while already registered
    {
      const { reg, mock, pingPromise } = await makeRegisteredWithPipeAndPong();
      mock.deliverText(JSON.stringify({ type: 'challenge', nonce: 'dup-nonce' } satisfies RelayControlFrame));
      await expect(pingPromise).rejects.toThrow(/Relay connection dropped/i);
      expect(reg.getStatus().state).toBe('reconnecting');
      expect(reg.getStatus().activePipes).toBe(0);
      expect(reg.getStatus().lastError).toContain('Unexpected relay challenge');
      expect(mock.closes).toEqual([{ code: 1002, reason: 'unexpected-challenge' }]);
      reg.stop();
    }

    // Site 3: unexpected-registered (1002) before challenge / wrong rid
    {
      const mock = createSilentCloseSocket();
      const reg = new RelayDaemonRegistration({
        identity,
        dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
      });
      reg.connectSocket(mock.socket);
      const pingP = reg.sendPing(9);
      pingP.catch(() => {});
      mock.deliverText(JSON.stringify({ type: 'registered', rid: identity.rendezvousId, replaced: false } satisfies RelayControlFrame));
      await expect(pingP).rejects.toThrow(/Relay connection dropped/i);
      expect(reg.getStatus().state).toBe('reconnecting');
      expect(mock.closes).toEqual([{ code: 1002, reason: 'unexpected-registered' }]);
      reg.stop();
    }

    // Site 4: unexpected-pipe-open (1002) before registration
    {
      const mock = createSilentCloseSocket();
      const reg = new RelayDaemonRegistration({
        identity,
        dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
      });
      reg.connectSocket(mock.socket);
      const pingP = reg.sendPing(10);
      pingP.catch(() => {});
      mock.deliverText(JSON.stringify({ type: 'pipe-open', pipeId: '0123456789abcdef0123456789abcdef' } satisfies RelayControlFrame));
      await expect(pingP).rejects.toThrow(/Relay connection dropped/i);
      expect(reg.getStatus().state).toBe('reconnecting');
      expect(reg.getStatus().activePipes).toBe(0);
      expect(mock.closes).toEqual([{ code: 1002, reason: 'unexpected-pipe-open' }]);
      reg.stop();
    }

    // Site 5: invalid-pipe-id (1002) while registered — tears down active pipes, rejects pongWaiters, redacts secret in lastError
    {
      const { reg, mock, pingPromise } = await makeRegisteredWithPipeAndPong();
      mock.deliverText(JSON.stringify({ type: 'pipe-open', pipeId: `bad-${extraSecret}` } satisfies RelayControlFrame));
      await expect(pingPromise).rejects.toThrow(/Relay connection dropped/i);
      expect(reg.getStatus().state).toBe('reconnecting');
      expect(reg.getStatus().activePipes).toBe(0);
      expect(reg.getStatus().lastError).toBeDefined();
      expect(reg.getStatus().lastError).not.toContain(extraSecret);
      expect(mock.closes).toEqual([{ code: 1002, reason: 'invalid-pipe-id' }]);
      reg.stop();
    }
  });

  test('P3-1: importX25519PrivateKeyFromPkcs8 enforces asymmetricKeyType === x25519 and X25519 SPKI structure', async () => {
    const validX = generateX25519KeyPair();
    const imported = importX25519PrivateKeyFromPkcs8(validX.pkcs8Base64Url);
    expect(imported.privateKey.asymmetricKeyType).toBe('x25519');
    expect(imported.publicKey.asymmetricKeyType).toBe('x25519');
    expect(Buffer.from(imported.rawPublicKey).equals(Buffer.from(validX.rawPublicKey))).toBe(true);

    // Reject Ed25519 PKCS#8 passed to X25519 importer (and vice versa for symmetry)
    const validEd = generateEd25519KeyPair();
    expect(() => importX25519PrivateKeyFromPkcs8(validEd.pkcs8Base64Url)).toThrow(/Invalid X25519 PKCS#8 private key/);
    expect(() => importEd25519PrivateKeyFromPkcs8(validX.pkcs8Base64Url)).toThrow(/Invalid Ed25519 PKCS#8 private key/);

    // Reject P-256 EC PKCS#8 passed to X25519 importer
    const ecKp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const ecPkcs8 = ecKp.privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer;
    const ecPkcs8B64 = base64UrlEncode(new Uint8Array(ecPkcs8.buffer, ecPkcs8.byteOffset, ecPkcs8.byteLength));
    expect(() => importX25519PrivateKeyFromPkcs8(ecPkcs8B64)).toThrow(/Invalid X25519 PKCS#8 private key/);

    // End-to-end: importRelayIdentityFromJwk rejects Ed25519 PKCS#8 supplied in x25519Pkcs8Base64Url
    const { serialized } = await generateRelayIdentity();
    await expect(importRelayIdentityFromJwk(serialized.jwk, {
      x25519Pkcs8Base64Url: validEd.pkcs8Base64Url,
    })).rejects.toThrow(/Invalid X25519 PKCS#8 private key/);
  });

  test('P3-2: getExtraSecrets redaction flows through redeemPairingCode, renameDevice, RelayCodeStore.mint, and sibling stores', () => {
    const db = new Database(':memory:');
    const extraSecret = 'gv-custom-r10-secret-marker-9876';
    const getExtraSecrets = () => [extraSecret];
    try {
      const svc = new RemoteAccessService(db, () => 1_700_000_000_000, undefined, { getExtraSecrets });
      try {
        const offer = svc.createPairingCode({ scopes: ['session:read', 'session:write'] });
        const redeemed = svc.redeemPairingCode({
          code: offer.code,
          deviceName: `Phone (${extraSecret})`,
          principalId: `user-${extraSecret}`,
        });
        expect(redeemed.device.name).not.toContain(extraSecret);
        expect(redeemed.device.principalId).not.toContain(extraSecret);

        const renamed = svc.renameDevice(redeemed.device.id, `Tablet ${extraSecret}`);
        expect(renamed).toBe(true);
        const devices = svc.listDevices();
        expect(devices).toHaveLength(1);
        expect(devices[0]!.name).not.toContain(extraSecret);
        expect(devices[0]!.principalId).not.toContain(extraSecret);

        // RelayCodeStore via RemoteAccessService
        const rc = svc.relayCodes.mint({
          deviceId: redeemed.device.id,
          name: `Relay ${extraSecret}`,
        });
        expect(rc.record.name).not.toContain(extraSecret);
        expect(svc.relayCodes.list()[0]!.name).not.toContain(extraSecret);

        // Standalone RelayCodeStore with options.getExtraSecrets
        const standaloneStore = new RelayCodeStore(db, () => 1_700_000_000_001, { getExtraSecrets });
        const rc2 = standaloneStore.mint({
          deviceId: redeemed.device.id,
          name: `Standalone ${extraSecret}`,
        });
        expect(rc2.record.name).not.toContain(extraSecret);

        // Sibling stores wired from RemoteAccessService also redact extra secrets
        const regChallenge = svc.stepUp.mintRegistrationChallenge({
          principalId: `owner-${extraSecret}`,
          rpId: 'localhost',
          label: `Key ${extraSecret}`,
        });
        expect(regChallenge.principalId).not.toContain(extraSecret);
        expect(regChallenge.label).not.toContain(extraSecret);

        const comp = svc.companionTokens.mint({ surface: `cli-${extraSecret}` });
        expect(comp.record.surface).not.toContain(extraSecret);

        const cont = svc.continuations.mint({
          deviceId: 'local-owner',
          principalId: `local-${extraSecret}`,
          targetSurface: `desktop-${extraSecret}`,
        });
        expect(cont.record.principalId).not.toContain(extraSecret);
        expect(cont.record.targetSurface).not.toContain(extraSecret);

        svc.authority.recordRevocation(redeemed.device.id, `revoked-for-${extraSecret}`);
        const snap = svc.authority.exportSnapshot();
        expect(snap.revocations.some((r) => r.reason.includes(extraSecret))).toBe(false);
      } finally {
        svc.dispose();
      }
    } finally {
      db.close();
    }
  });

  test('P3-3: RelayServer.onBinary isolates throwing onForwardBinary observer in both c2d and d2c directions', async () => {
    const { identity } = await generateRelayIdentity();
    const observedDirections: string[] = [];
    const server = new RelayServer({
      onForwardBinary: (meta) => {
        observedDirections.push(meta.direction);
        throw new Error(`observer boom on ${meta.direction}`);
      },
    });

    const daemonPair = createMemoryRelaySocketPair('127.0.0.1');
    const reg = new RelayDaemonRegistration({
      identity,
      verifyRelayCode: (c) => c === 'rc-obs',
      dispatchLocalRequest: async (req): Promise<DaemonLocalResponse> => ({
        status: 200,
        headers: { 'content-type': 'text/plain' },
        body: new TextEncoder().encode(`echo:${req.path}`),
      }),
    });
    server.attach(daemonPair.right);
    reg.connectSocket(daemonPair.left);
    await reg.waitUntilState('registered');

    const clientPair = createMemoryRelaySocketPair('127.0.0.1');
    server.attach(clientPair.right);
    const client = new RelayTunnelClient(clientPair.left, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.rawPublicKey,
      relayCode: 'rc-obs',
    });
    await client.connect();

    const resp = await client.request({ method: 'GET', path: '/hello' });
    expect(resp.status).toBe(200);
    expect(new TextDecoder().decode(resp.body)).toBe('echo:/hello');
    expect(observedDirections).toContain('c2d');
    expect(observedDirections).toContain('d2c');

    client.close();
    reg.stop();
  });

  test('P3-4: handoff-posture hostname predicates reject leading-dot and double-dot empty labels while accepting valid subdomains', () => {
    // Leading-dot / empty-label rejections
    expect(isLoopbackHostname('.localhost')).toBe(false);
    expect(isLoopbackHostname('..localhost')).toBe(false);
    expect(isLoopbackHostname('a..localhost')).toBe(false);
    expect(isLoopbackHostname('.a.localhost')).toBe(false);
    expect(isLoopbackHostname('.localhost.')).toBe(false);

    expect(isTailnetHostname('.ts.net')).toBe(false);
    expect(isTailnetHostname('..ts.net')).toBe(false);
    expect(isTailnetHostname('a..ts.net')).toBe(false);
    expect(isTailnetHostname('.box.ts.net')).toBe(false);
    expect(isTailnetHostname('.ts.net.')).toBe(false);

    expect(isCloudflareTunnelHostname('.trycloudflare.com')).toBe(false);
    expect(isCloudflareTunnelHostname('..trycloudflare.com')).toBe(false);
    expect(isCloudflareTunnelHostname('a..trycloudflare.com')).toBe(false);
    expect(isCloudflareTunnelHostname('.a.trycloudflare.com')).toBe(false);
    expect(isCloudflareTunnelHostname('.cfargotunnel.com')).toBe(false);
    expect(isCloudflareTunnelHostname('a..cfargotunnel.com')).toBe(false);

    // Valid hostnames still accepted
    expect(isLoopbackHostname('localhost')).toBe(true);
    expect(isLoopbackHostname('localhost.')).toBe(true);
    expect(isLoopbackHostname('app.localhost')).toBe(true);
    expect(isLoopbackHostname('sub.app.localhost.')).toBe(true);
    expect(isLoopbackHostname('127.0.0.1')).toBe(true);
    expect(isLoopbackHostname('::1')).toBe(true);

    expect(isTailnetHostname('box.tail1234.ts.net')).toBe(true);
    expect(isTailnetHostname('box.ts.net.')).toBe(true);
    expect(isTailnetHostname('100.64.0.1')).toBe(true);

    expect(isCloudflareTunnelHostname('my-demo.trycloudflare.com')).toBe(true);
    expect(isCloudflareTunnelHostname('my-demo.cfargotunnel.com.')).toBe(true);

    // Sibling mdnsLocalName guard against empty labels / double dots
    expect(mdnsLocalName('.local')).toBeNull();
    expect(mdnsLocalName('foo..local')).toBe('foo.local');
    expect(mdnsLocalName('workstation.local.')).toBe('workstation.local');
  });

  test('P3-5: wrapDispatchWithStepUp post-await rendezvousId rotation 428 response includes next guidance array', async () => {
    const db = new Database(':memory:');
    try {
      const svc = new RemoteAccessService(db, () => 1_700_000_000_000);
      try {
        const kp = generateEd25519KeyPair();
        const credentialId = 'cred-r10-ed25519';
        svc.stepUp.registerCredential({
          credentialId,
          publicKeyCoseBase64Url: base64UrlEncode(encodeCoseEd25519PublicKey(kp.rawPublicKey)),
          label: 'R10 Passkey',
        });

        const initialRid = 'rid_before_rotation';
        const rotatedRid = 'rid_after_rotation';
        let ridReads = 0;

        const challengeRec = svc.stepUp.mintChallenge({
          method: 'POST',
          path: '/api/sessions/s1/approve',
          principalId: 'dev-r10',
          sessionId: 's1',
          rendezvousId: initialRid,
        });
        const assertionHeader = makeEd25519WebAuthnAssertion({
          credentialId,
          privateKey: kp.privateKey,
          challenge: challengeRec.challenge,
          origin: 'https://app.example.com',
          rpId: 'app.example.com',
          signCount: 1,
        });

        let dispatched = false;
        const wrapped = wrapDispatchWithStepUp(
          async (): Promise<DaemonLocalResponse> => {
            dispatched = true;
            return { status: 200, headers: {}, body: new TextEncoder().encode('ok') };
          },
          {
            relayEnabled: () => true,
            requireStepUp: () => true,
            rendezvousId: () => {
              ridReads += 1;
              return ridReads === 1 ? initialRid : rotatedRid;
            },
            relayCodeAdmits: (code) => code === 'rc-stepup-r10',
            expectedOrigin: () => 'https://app.example.com',
            expectedRpId: () => 'app.example.com',
          },
          svc.stepUp,
          {
            principalId: () => 'dev-r10',
            methodFacts: () => ({ riskClass: 'admin', effect: 'mutation' }),
            authorize: () => null,
          },
        );

        const ac = new AbortController();
        const resp = await wrapped({
          method: 'POST',
          path: '/api/sessions/s1/approve',
          headers: {
            [RELAY_VIA_HEADER]: '1',
            [RELAY_CODE_HEADER]: 'rc-stepup-r10',
            [STEP_UP_ASSERTION_HEADER]: assertionHeader,
          },
          signal: ac.signal,
        });

        expect(dispatched).toBe(false);
        expect(resp.status).toBe(428);
        const body = JSON.parse(new TextDecoder().decode(resp.body)) as {
          code: string;
          refusalCode: string;
          nextAction: string;
          next: readonly string[];
          error: string;
        };
        const expected = describeStepUpRefusal('binding-mismatch');
        expect(body.code).toBe('STEP_UP_REQUIRED');
        expect(body.refusalCode).toBe('binding-mismatch');
        expect(body.nextAction).toBe(expected.nextAction);
        expect(body.next).toEqual(expected.next);
        expect(body.next.length).toBeGreaterThan(0);
      } finally {
        svc.dispose();
      }
    } finally {
      db.close();
    }
  });
});
