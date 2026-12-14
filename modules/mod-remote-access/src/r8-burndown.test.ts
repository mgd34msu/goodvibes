import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign as nodeSign } from 'node:crypto';
import type { ModuleContext, RpcMethodRegistration } from '@goodvibes/contracts';
import {
  RELAY_CODE_HEADER,
  RELAY_PROTOCOL_VERSION,
  RELAY_VIA_HEADER,
  RelayDaemonRegistration,
  RelayIdentityStore,
  RelayReachabilityController,
  RelayServer,
  RelayTunnelClient,
  STEP_UP_ASSERTION_HEADER,
  StepUpService,
  base64UrlEncode,
  connectRelayWebSocket,
  createMemoryRelaySocketPair,
  createRemoteAccessModule,
  decodeTunnelMessage,
  encodeCoseEd25519PublicKey,
  encodeStepUpAssertionHeader,
  encodeTunnelMessage,
  generateRelayIdentity,
  inspectGuidedHttps,
  wrapDispatchWithStepUp,
  type RelayReachabilityScheduler,
  type RelaySocket,
  type StepUpPolicyDecision,
  type WebAuthnAssertionInput,
} from './index.ts';

function sha256(bytes: Uint8Array): Uint8Array {
  const buf = createHash('sha256').update(bytes).digest();
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function makeEd25519KeyPair(): {
  readonly rawPub: Uint8Array;
  readonly coseB64: string;
  readonly privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'];
} {
  const pair = generateKeyPairSync('ed25519');
  const spki = pair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const rawPub = new Uint8Array(spki.subarray(spki.length - 32));
  const cose = encodeCoseEd25519PublicKey(rawPub);
  return { rawPub, coseB64: base64UrlEncode(cose), privateKey: pair.privateKey };
}

function makeEd25519Assertion(params: {
  readonly credentialId: string;
  readonly challenge: string;
  readonly origin: string;
  readonly rpId: string;
  readonly signCount: number;
  readonly privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'];
}): WebAuthnAssertionInput {
  const clientDataBytes = new TextEncoder().encode(JSON.stringify({
    type: 'webauthn.get',
    challenge: params.challenge,
    origin: params.origin,
  }));
  const authData = new Uint8Array(37);
  authData.set(sha256(new TextEncoder().encode(params.rpId)), 0);
  authData[32] = 0x05; // UP + UV
  new DataView(authData.buffer).setUint32(33, params.signCount, false);
  const signedPayload = concatBytes(authData, sha256(clientDataBytes));
  const sig = new Uint8Array(nodeSign(null, Buffer.from(signedPayload), params.privateKey));
  return {
    credentialId: params.credentialId,
    clientDataJSONBase64Url: base64UrlEncode(clientDataBytes),
    authenticatorDataBase64Url: base64UrlEncode(authData),
    signatureBase64Url: base64UrlEncode(sig),
  };
}

function makeMemoryIdentityStore(serialized: string): RelayIdentityStore {
  const map = new Map<string, string>([['relay.daemonIdentity', serialized]]);
  return new RelayIdentityStore({
    get(key: string) {
      return map.get(key);
    },
    set(key: string, value: string) {
      map.set(key, value);
    },
    delete(key: string) {
      return map.delete(key);
    },
  });
}

function createFakeScheduler(): {
  readonly scheduler: RelayReachabilityScheduler;
  readonly timeouts: Array<{ readonly id: number; readonly fn: () => void; readonly ms: number; cleared: boolean }>;
  readonly intervals: Array<{ readonly id: number; readonly fn: () => void; readonly ms: number; cleared: boolean }>;
  readonly activeTimeouts: () => Array<{ readonly id: number; readonly fn: () => void; readonly ms: number; cleared: boolean }>;
} {
  let nextId = 1;
  const timeouts: Array<{ readonly id: number; readonly fn: () => void; readonly ms: number; cleared: boolean }> = [];
  const intervals: Array<{ readonly id: number; readonly fn: () => void; readonly ms: number; cleared: boolean }> = [];
  const scheduler: RelayReachabilityScheduler = {
    setTimeout(fn, ms) {
      const entry = { id: nextId++, fn, ms, cleared: false };
      timeouts.push(entry);
      return entry;
    },
    clearTimeout(handle) {
      const entry = handle as { cleared: boolean } | null;
      if (entry) entry.cleared = true;
    },
    setInterval(fn, ms) {
      const entry = { id: nextId++, fn, ms, cleared: false };
      intervals.push(entry);
      return entry;
    },
    clearInterval(handle) {
      const entry = handle as { cleared: boolean } | null;
      if (entry) entry.cleared = true;
    },
  };
  return {
    scheduler,
    timeouts,
    intervals,
    activeTimeouts: () => timeouts.filter((t) => !t.cleared),
  };
}

function createControllableSocket(options?: {
  readonly throwOnSendText?: (() => Error) | undefined;
}): {
  readonly socket: RelaySocket;
  readonly sentText: string[];
  readonly sentBinary: Uint8Array[];
  readonly closeCalls: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }>;
  readonly emitText: (data: string) => void;
  readonly emitBinary: (bytes: Uint8Array) => void;
  readonly emitClose: (code?: number, reason?: string) => void;
} {
  const sentText: string[] = [];
  const sentBinary: Uint8Array[] = [];
  const closeCalls: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }> = [];
  const textHandlers: Array<(s: string) => void> = [];
  const binHandlers: Array<(b: Uint8Array) => void> = [];
  const closeHandlers: Array<(c?: number, r?: string) => void> = [];
  let closed = false;
  const socket: RelaySocket = {
    remoteAddress: '127.0.0.1',
    sendText(data) {
      if (options?.throwOnSendText) {
        throw options.throwOnSendText();
      }
      sentText.push(data);
    },
    sendBinary(bytes) {
      sentBinary.push(bytes);
    },
    close(code, reason) {
      closeCalls.push({ code, reason });
      if (!closed) {
        closed = true;
        for (const cb of closeHandlers) cb(code, reason);
      }
    },
    onText(cb) { textHandlers.push(cb); },
    onBinary(cb) { binHandlers.push(cb); },
    onClose(cb) { closeHandlers.push(cb); },
  };
  return {
    socket,
    sentText,
    sentBinary,
    closeCalls,
    emitText: (data) => { for (const cb of textHandlers) cb(data); },
    emitBinary: (bytes) => { for (const cb of binHandlers) cb(bytes); },
    emitClose: (code, reason) => {
      if (closed) return;
      closed = true;
      for (const cb of closeHandlers) cb(code, reason);
    },
  };
}

class HookedStepUpService extends StepUpService {
  private onPostEvaluate?: (() => void) | undefined;

  setPostEvaluateHook(hook: (() => void) | undefined): void {
    this.onPostEvaluate = hook;
  }

  override async evaluateStepUp(
    params: Parameters<StepUpService['evaluateStepUp']>[0],
  ): Promise<StepUpPolicyDecision> {
    const decision = await super.evaluateStepUp(params);
    this.onPostEvaluate?.();
    return decision;
  }
}

describe('Milestone J R8 Burn-Down Regressions (mod-remote-access)', () => {
  test('[P2-1] RelayServer.handleControlFrame (register & connect) never resurrects expired sockets after pruneExpiredChallenges', async () => {
    let now = 1_000;
    const server = new RelayServer({
      challengeTtlMs: 5_000,
      nowFn: () => now,
    });
    const { identity } = await generateRelayIdentity();

    // 1. Expired socket sending `register` MUST be pruned and NEVER resurrected into pendingChallenges/socketRole
    const expiredRegSock = createControllableSocket();
    server.attach(expiredRegSock.socket);
    expect(server.stats().attachedSockets).toBe(1);

    now += 5_000; // >= challengeTtlMs
    expiredRegSock.emitText(JSON.stringify({
      type: 'register',
      version: RELAY_PROTOCOL_VERSION,
      rid: identity.rendezvousId,
      pub: identity.publicKeyBase64Url,
    }));
    await Promise.resolve();

    expect(expiredRegSock.closeCalls.some((c) => c.code === 1008 && c.reason === 'handshake-timeout')).toBe(true);
    expect(expiredRegSock.sentText).toHaveLength(0);
    expect(server.stats().pendingChallenges).toBe(0);
    expect(server.stats().attachedSockets).toBe(0);

    // 2. Inverse: fresh daemon registers cleanly within TTL
    const daemonPair = createMemoryRelaySocketPair('127.0.0.1');
    server.attach(daemonPair.right);
    const reg = new RelayDaemonRegistration({
      identity,
      dispatchLocalRequest: async () => ({ status: 200, headers: {} }),
    });
    reg.connectSocket(daemonPair.left);
    await reg.waitUntilState('registered');
    expect(server.stats().registeredDaemons).toBe(1);
    expect(server.stats().attachedSockets).toBe(1);

    // 3. Symmetry: expired socket sending `connect` MUST be pruned and NEVER open a pipe
    const expiredConnectSock = createControllableSocket();
    server.attach(expiredConnectSock.socket);
    expect(server.stats().attachedSockets).toBe(2);

    now += 5_000; // >= challengeTtlMs
    expiredConnectSock.emitText(JSON.stringify({
      type: 'connect',
      version: RELAY_PROTOCOL_VERSION,
      rid: identity.rendezvousId,
    }));
    await Promise.resolve();

    expect(expiredConnectSock.closeCalls.some((c) => c.code === 1008 && c.reason === 'handshake-timeout')).toBe(true);
    expect(expiredConnectSock.sentText).toHaveLength(0);
    expect(server.stats().activePipes).toBe(0);
    expect(server.stats().attachedSockets).toBe(1);

    // 4. Inverse: fresh client connecting within TTL succeeds
    const freshClientSock = createControllableSocket();
    server.attach(freshClientSock.socket);
    now += 1_000;
    freshClientSock.emitText(JSON.stringify({
      type: 'connect',
      version: RELAY_PROTOCOL_VERSION,
      rid: identity.rendezvousId,
    }));
    await Promise.resolve();

    expect(freshClientSock.sentText.length).toBe(1);
    expect(JSON.parse(freshClientSock.sentText[0]!)).toMatchObject({ type: 'connected', rid: identity.rendezvousId });
    expect(server.stats().activePipes).toBe(1);

    reg.stop();
  });

  test('[P2-2] RelayDaemonRegistration.connectSocket & RelayReachabilityController.start clean up and schedule reconnect when socket.sendText throws', async () => {
    const secret = 'R8_SENDTEXT_SECRET_TOKEN_9911';
    const generated = await generateRelayIdentity();
    const { identity } = generated;

    // Part A: RelayDaemonRegistration.connectSocket
    const stateHistory: string[] = [];
    let errorAtReconnecting: string | undefined;
    const reg = new RelayDaemonRegistration({
      identity,
      dispatchLocalRequest: async () => ({ status: 200, headers: {} }),
      getExtraSecrets: () => [secret],
      onStateChange: (next) => {
        stateHistory.push(next);
        if (next === 'reconnecting') {
          errorAtReconnecting = reg.getStatus().lastError;
        }
      },
    });
    const brokenSock = createControllableSocket({
      throwOnSendText: () => new Error(`write EPIPE bearer=${secret}`),
    });

    let caughtErr: Error | null = null;
    try {
      reg.connectSocket(brokenSock.socket);
    } catch (err) {
      caughtErr = err instanceof Error ? err : new Error(String(err));
    }
    expect(caughtErr).not.toBeNull();
    expect(caughtErr!.message).not.toContain(secret);
    expect(caughtErr!.message).toContain('[REDACTED]');
    expect(reg.getStatus().state).toBe('reconnecting');
    expect(reg.getStatus().lastError).toContain('[REDACTED]');
    expect(reg.getStatus().lastError).not.toContain(secret);
    expect(errorAtReconnecting).toContain('[REDACTED]');
    expect(stateHistory).toEqual(['connecting', 'reconnecting']);
    expect(brokenSock.closeCalls.length).toBe(1);

    // Recovery: attaching a working socket transitions cleanly to 'registered'
    const server = new RelayServer();
    const goodPair = createMemoryRelaySocketPair('127.0.0.1');
    server.attach(goodPair.right);
    reg.connectSocket(goodPair.left);
    await reg.waitUntilState('registered');
    expect(reg.getStatus().state).toBe('registered');
    reg.stop();

    // Part B: RelayReachabilityController.start()
    const fakeSched = createFakeScheduler();
    const relayServer = new RelayServer();
    let openAttempts = 0;
    const controller = new RelayReachabilityController({
      config: { enabled: true, url: 'ws://127.0.0.1:4999/ws' },
      featureFlagEnabled: true,
      allowLoopback: true,
      identityStore: makeMemoryIdentityStore(JSON.stringify(generated.serialized)),
      scheduler: fakeSched.scheduler,
      reconnectBaseDelayMs: 250,
      registrationTimeoutMs: 5_000,
      getExtraSecrets: () => [secret],
      dispatchLocalRequest: async () => ({ status: 200, headers: {} }),
      async openSocket() {
        openAttempts += 1;
        if (openAttempts === 1) {
          return createControllableSocket({
            throwOnSendText: () => new Error(`socket write failed key=${secret}`),
          }).socket;
        }
        const pair = createMemoryRelaySocketPair('127.0.0.1');
        relayServer.attach(pair.right);
        return pair.left;
      },
    });

    let startErr: Error | null = null;
    try {
      await controller.start();
    } catch (err) {
      startErr = err instanceof Error ? err : new Error(String(err));
    }
    expect(startErr).not.toBeNull();
    expect(startErr!.message).not.toContain(secret);
    expect(startErr!.message).toContain('[REDACTED]');
    expect(controller.status).toBe('failed');
    expect(controller.lastRefusal?.retryable).toBe(true);
    expect(controller.lastError).toContain('[REDACTED]');
    expect(controller.lastError).not.toContain(secret);

    // Registration timer (5_000ms) must be cleared; reconnect timer (250ms) must be active!
    const regTimers = fakeSched.activeTimeouts().filter((t) => t.ms === 5_000);
    const reconnectTimers = fakeSched.activeTimeouts().filter((t) => t.ms === 250);
    expect(regTimers).toHaveLength(0);
    expect(reconnectTimers).toHaveLength(1);

    // Firing the backoff reconnect recovers to 'registered'
    const registeredDone = new Promise<void>((resolve) => {
      const unsub = controller.onStatusChange(() => {
        if (controller.status === 'registered') {
          unsub();
          resolve();
        }
      });
    });
    reconnectTimers[0]!.fn();
    await registeredDone;
    expect(controller.status).toBe('registered');
    expect(openAttempts).toBe(2);

    controller.dispose();
  });

  test('[P2-3] getExtraSecrets redaction in RelayReachabilityController.start(), connectRelayWebSocket(), and pairing.guidedHttps', async () => {
    const startSecret = 'R8_OPEN_SOCKET_SECRET_7788';
    const closeSecret = 'R8_WS_CLOSE_REASON_SECRET_4455';
    const querySecret = 'R8_WS_QUERY_TOKEN_3322';
    const tsSecret = 'R8_TAILSCALE_STDERR_SECRET_6611';
    const generated = await generateRelayIdentity();

    // 1. RelayReachabilityController.start() redacts thrown error even when openSocket rejects
    const controller = new RelayReachabilityController({
      config: { enabled: true, url: 'ws://127.0.0.1:4998/ws' },
      featureFlagEnabled: true,
      allowLoopback: true,
      identityStore: makeMemoryIdentityStore(JSON.stringify(generated.serialized)),
      scheduler: createFakeScheduler().scheduler,
      getExtraSecrets: () => [startSecret],
      dispatchLocalRequest: async () => ({ status: 200, headers: {} }),
      async openSocket() {
        throw new Error(`dial failed with token=${startSecret}`);
      },
    });
    let thrownMsg = '';
    try {
      await controller.start();
    } catch (err) {
      thrownMsg = err instanceof Error ? err.message : String(err);
    }
    expect(thrownMsg).toContain('[REDACTED]');
    expect(thrownMsg).not.toContain(startSecret);
    expect(controller.lastError).not.toContain(startSecret);
    controller.dispose();

    // 2. connectRelayWebSocket strips query string from errors and redacts close reason
    const rejectingSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        return new Response('Forbidden', { status: 403 });
      },
    });
    try {
      let wsErr = '';
      try {
        await connectRelayWebSocket(
          `ws://127.0.0.1:${rejectingSrv.port}/ws?token=${querySecret}`,
          { allowLoopback: true, getExtraSecrets: () => [closeSecret] },
        );
      } catch (err) {
        wsErr = err instanceof Error ? err.message : String(err);
      }
      expect(wsErr).toContain(`ws://127.0.0.1:${rejectingSrv.port}/ws`);
      expect(wsErr).not.toContain(querySecret);
      expect(wsErr).not.toContain('?token=');
    } finally {
      rejectingSrv.stop(true);
    }

    // Server closes with custom secret in close reason after message -> closeHandlers receive redacted reason
    const closingSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined;
        return new Response('Upgrade required', { status: 426 });
      },
      websocket: {
        message(ws) {
          ws.close(1008, `denied ${closeSecret}`);
        },
      },
    });
    try {
      const sock = await connectRelayWebSocket(
        `ws://127.0.0.1:${closingSrv.port}/ws?token=${querySecret}`,
        { allowLoopback: true, getExtraSecrets: () => [closeSecret] },
      );
      const observed = await new Promise<string>((resolve) => {
        sock.onClose((_code, reason) => resolve(reason ?? ''));
        sock.sendText('trigger-close');
      });
      expect(observed).toContain('[REDACTED]');
      expect(observed).not.toContain(closeSecret);
      expect(observed).not.toContain(querySecret);
    } finally {
      closingSrv.stop(true);
    }

    // Timeout error strips query string secret from displayed URL
    const silentTcp = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        data() {},
      },
    });
    try {
      let timeoutErr = '';
      try {
        await connectRelayWebSocket(
          `ws://127.0.0.1:${silentTcp.port}/ws?token=${querySecret}`,
          { allowLoopback: true, connectTimeoutMs: 50, getExtraSecrets: () => [querySecret] },
        );
      } catch (err) {
        timeoutErr = err instanceof Error ? err.message : String(err);
      }
      expect(timeoutErr).toContain(`ws://127.0.0.1:${silentTcp.port}/ws`);
      expect(timeoutErr).not.toContain(querySecret);
      expect(timeoutErr).not.toContain('?token=');
    } finally {
      silentTcp.stop(true);
    }

    // 3. inspectGuidedHttps & pairing.guidedHttps RPC redact tailscale.detail using getExtraSecrets
    const directInspected = await inspectGuidedHttps({
      port: 4878,
      whichFn: (bin) => (bin === 'tailscale' ? '/usr/bin/tailscale' : null),
      tailscaleRunner: {
        async runAsync() {
          return { status: 1, stdout: '', stderr: `tailscale auth error: ${tsSecret}` };
        },
      },
      getExtraSecrets: () => [tsSecret],
    });
    expect(directInspected.tailscale.detail).toContain('[REDACTED]');
    expect(directInspected.tailscale.detail).not.toContain(tsSecret);
    expect(directInspected.checklist.join('\n')).not.toContain(tsSecret);

    // Module RPC pairing.guidedHttps redacts tailscale.detail with options.getExtraSecrets
    const db = new Database(':memory:');
    try {
      const baseline = await inspectGuidedHttps({ port: 4878 });
      const sampleToken = baseline.tailscale.detail.trim().split(/\s+/)[0] || 'Tailscale';
      const rpcs = new Map<string, { invoke: (raw: unknown) => Promise<unknown> }>();
      const mod = createRemoteAccessModule(
        db,
        undefined,
        undefined,
        undefined,
        undefined,
        { getExtraSecrets: () => [sampleToken] },
      );
      const ctx: ModuleContext = {
        registerRpc<TInput, TOutput>(reg: RpcMethodRegistration<TInput, TOutput>) {
          rpcs.set(reg.method, {
            invoke: async (raw) => reg.handler((reg.inputSchema ? reg.inputSchema.parse(raw) : raw) as TInput),
          });
        },
        publishEvent() {
          throw new Error('Unexpected publishEvent');
        },
      };
      mod.setup(ctx);
      const rpcRes = (await rpcs.get('pairing.guidedHttps')!.invoke({ inspect: true, port: 4878 })) as {
        readonly tailscale: { readonly detail: string };
      };
      expect(rpcRes.tailscale.detail).toContain('[REDACTED]');
      expect(rpcRes.tailscale.detail).not.toContain(sampleToken);
      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('[P3-1] RelayDaemonRegistration socket.onClose clears socket & sets redacted lastError BEFORE onStateChange, and dropConnection redacts pongWaiters', async () => {
    const closeSecret = 'R8_ONCLOSE_SECRET_1122';
    const dropSecret = 'R8_DROPCONN_SECRET_3344';
    const { identity } = await generateRelayIdentity();
    const server = new RelayServer();

    let sawLastErrorDuringOnStateChange: string | undefined;
    let reconnectedSynchronously = false;
    const replacementPair = createMemoryRelaySocketPair('127.0.0.1');

    const reg = new RelayDaemonRegistration({
      identity,
      dispatchLocalRequest: async () => ({ status: 200, headers: {} }),
      getExtraSecrets: () => [closeSecret, dropSecret],
      onStateChange: (next) => {
        if (next === 'reconnecting' && !reconnectedSynchronously) {
          reconnectedSynchronously = true;
          sawLastErrorDuringOnStateChange = reg.getStatus().lastError;
          // Synchronously attach replacement socket inside onStateChange!
          // If socket.onClose cleared this.socket AFTER setState('reconnecting'),
          // this replacement socket would be clobbered to null.
          server.attach(replacementPair.right);
          reg.connectSocket(replacementPair.left);
        }
      },
    });

    // Attach initial socket (suppressing ping replies so pongWaiter stays pending until close)
    const pair1 = createMemoryRelaySocketPair('127.0.0.1');
    server.attach(pair1.right);
    const wrappedPair1Left: RelaySocket = {
      remoteAddress: pair1.left.remoteAddress,
      sendText: (d) => {
        const parsed = JSON.parse(d) as { type?: string };
        if (parsed.type === 'ping') return; // leave pongWaiter pending until onClose fires
        pair1.left.sendText(d);
      },
      sendBinary: (b) => pair1.left.sendBinary(b),
      close: (c, r) => pair1.left.close(c, r),
      onText: (cb) => pair1.left.onText(cb),
      onBinary: (cb) => pair1.left.onBinary(cb),
      onClose: (cb) => pair1.left.onClose(cb),
    };
    reg.connectSocket(wrappedPair1Left);
    await reg.waitUntilState('registered');

    const silentSock = createControllableSocket();
    const pair1Ping = reg.sendPing();
    // Close via server side with custom secret reason
    pair1.right.close(1011, `upstream reset ${closeSecret}`);

    let pingErr1 = '';
    try {
      await pair1Ping;
    } catch (err) {
      pingErr1 = err instanceof Error ? err.message : String(err);
    }
    expect(pingErr1).toContain('[REDACTED]');
    expect(pingErr1).not.toContain(closeSecret);
    expect(sawLastErrorDuringOnStateChange).toContain('[REDACTED]');
    expect(sawLastErrorDuringOnStateChange).not.toContain(closeSecret);

    // Replacement socket attached synchronously inside onStateChange MUST NOT have been clobbered!
    await reg.waitUntilState('registered');
    expect(reg.getStatus().state).toBe('registered');

    // Now test dropConnection redacting pongWaiters, lastError, and close reason
    const dropReg = new RelayDaemonRegistration({
      identity,
      dispatchLocalRequest: async () => ({ status: 200, headers: {} }),
      getExtraSecrets: () => [dropSecret],
    });
    dropReg.connectSocket(silentSock.socket);
    const pendingDropPing = dropReg.sendPing();
    dropReg.dropConnection(`keepalive failed ${dropSecret}`);

    let pingErr2 = '';
    try {
      await pendingDropPing;
    } catch (err) {
      pingErr2 = err instanceof Error ? err.message : String(err);
    }
    expect(pingErr2).toContain('[REDACTED]');
    expect(pingErr2).not.toContain(dropSecret);
    expect(dropReg.getStatus().lastError).toContain('[REDACTED]');
    expect(dropReg.getStatus().lastError).not.toContain(dropSecret);
    expect(silentSock.closeCalls[0]?.reason).toContain('[REDACTED]');
    expect(silentSock.closeCalls[0]?.reason).not.toContain(dropSecret);

    reg.stop();
    dropReg.stop();
  });

  test('[P3-2] Mid-fragment teardown guards stop RelayTunnelClient.sendTunnelMessage & RelayDaemonRegistration.sendTunnelResponse immediately', async () => {
    const { identity } = await generateRelayIdentity();
    const server = new RelayServer({ maxMessageBytes: 4096 });

    // Part A: Client mid-fragment close during multi-fragment request
    const daemonPairA = createMemoryRelaySocketPair('127.0.0.1');
    server.attach(daemonPairA.right);
    const regA = new RelayDaemonRegistration({
      identity,
      dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new TextEncoder().encode('ok') }),
    });
    regA.connectSocket(daemonPairA.left);
    await regA.waitUntilState('registered');

    const clientPairA = createMemoryRelaySocketPair('127.0.0.1');
    server.attach(clientPairA.right);

    let handshakeDone = false;
    let postHandshakeSends = 0;
    let clientA!: RelayTunnelClient;
    const wrappedClientSockA: RelaySocket = {
      remoteAddress: clientPairA.left.remoteAddress,
      sendText: (d) => clientPairA.left.sendText(d),
      sendBinary: (b) => {
        clientPairA.left.sendBinary(b);
        if (handshakeDone) {
          postHandshakeSends += 1;
          if (postHandshakeSends === 1) {
            // Tear down client mid-fragment loop immediately after 1st fragment!
            clientA.close('mid-fragment-teardown');
          }
        }
      },
      close: (c, r) => clientPairA.left.close(c, r),
      onText: (cb) => clientPairA.left.onText(cb),
      onBinary: (cb) => clientPairA.left.onBinary(cb),
      onClose: (cb) => clientPairA.left.onClose(cb),
    };
    clientA = new RelayTunnelClient(wrappedClientSockA, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.rawPublicKey,
    });
    await clientA.connect();
    handshakeDone = true;

    const largeBody = new Uint8Array(12_000).fill(0x61); // forces >= 4 fragments at maxMessageBytes=4096
    await expect(
      clientA.request({ method: 'POST', path: '/api/large', body: largeBody }),
    ).rejects.toThrow(/closed/i);
    expect(postHandshakeSends).toBe(1);
    regA.stop();

    // Part B: Daemon mid-fragment closePipe during multi-fragment response
    const daemonPairB = createMemoryRelaySocketPair('127.0.0.1');
    server.attach(daemonPairB.right);
    let daemonHandshakeDone = false;
    let daemonResponseFragSends = 0;
    let regB!: RelayDaemonRegistration;
    let activePipeId = '';
    const wrappedDaemonSockB: RelaySocket = {
      remoteAddress: daemonPairB.left.remoteAddress,
      sendText: (d) => daemonPairB.left.sendText(d),
      sendBinary: (b) => {
        if (daemonHandshakeDone) {
          daemonResponseFragSends += 1;
          if (daemonResponseFragSends === 1 && activePipeId) {
            // Sever the pipe mid-fragment response send!
            regB.closePipe(activePipeId, 'mid-fragment-pipe-closed');
          }
        }
        daemonPairB.left.sendBinary(b);
      },
      close: (c, r) => daemonPairB.left.close(c, r),
      onText: (cb) => daemonPairB.left.onText(cb),
      onBinary: (cb) => daemonPairB.left.onBinary(cb),
      onClose: (cb) => daemonPairB.left.onClose(cb),
    };
    regB = new RelayDaemonRegistration({
      identity,
      dispatchLocalRequest: async () => ({
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
        body: new Uint8Array(12_000).fill(0x62), // forces >= 4 response fragments
      }),
    });
    regB.connectSocket(wrappedDaemonSockB);
    await regB.waitUntilState('registered');

    const clientPairB = createMemoryRelaySocketPair('127.0.0.1');
    server.attach(clientPairB.right);
    const clientB = new RelayTunnelClient(clientPairB.left, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.rawPublicKey,
    });
    await clientB.connect();
    activePipeId = clientB.activePipeId!;
    daemonHandshakeDone = true;

    await expect(
      clientB.request({ method: 'GET', path: '/api/large-response' }),
    ).rejects.toThrow();
    expect(daemonResponseFragSends).toBe(1);
    regB.stop();
  });

  test('[P3-3] validateTunnelHeaders enforces RFC 9110 header name token syntax & decodeTunnelMessage rejects fragment index >= total', () => {
    const badHeaderNames = [
      '',
      'Bad Header',
      'X-Foo: bar',
      'Content-Type\t',
      'X-Header/1',
      'X-(Bad)',
      'X-NonAscii-\u00e9',
      'a'.repeat(257),
      '__proto__',
      'constructor',
      'prototype',
    ];
    for (const badKey of badHeaderNames) {
      const reqPayload = new TextEncoder().encode(JSON.stringify({
        kind: 'request',
        id: 'req-1',
        method: 'GET',
        path: '/api/health',
        headers: { [badKey]: 'val' },
      }));
      expect(() => decodeTunnelMessage(reqPayload)).toThrow(/header key/i);

      const respPayload = new TextEncoder().encode(JSON.stringify({
        kind: 'response',
        id: 'req-1',
        status: 200,
        headers: { [badKey]: 'val' },
      }));
      expect(() => decodeTunnelMessage(respPayload)).toThrow(/header key/i);

      const streamPayload = new TextEncoder().encode(JSON.stringify({
        kind: 'stream-open',
        id: 'req-1',
        status: 200,
        headers: { [badKey]: 'val' },
      }));
      expect(() => decodeTunnelMessage(streamPayload)).toThrow(/header key/i);
    }

    // Inverse: valid RFC 9110 token header names decode cleanly
    const validHeaders = {
      'content-type': 'application/json',
      'X-GoodVibes_Token.1!#$%&\'*+^`|~': 'ok',
    };
    const decodedValid = decodeTunnelMessage(encodeTunnelMessage({
      kind: 'request',
      id: 'req-ok',
      method: 'GET',
      path: '/api/health',
      headers: validHeaders,
    }));
    expect(decodedValid.kind).toBe('request');
    if (decodedValid.kind === 'request') {
      expect(decodedValid.headers).toEqual(validHeaders);
    }

    // Fragment index >= total rejected
    const equalIdx = new TextEncoder().encode(JSON.stringify({
      kind: 'fragment',
      id: 'frag-1',
      index: 2,
      total: 2,
      dataBase64: 'AAAA',
    }));
    expect(() => decodeTunnelMessage(equalIdx)).toThrow(/invalid index/i);

    const greaterIdx = new TextEncoder().encode(JSON.stringify({
      kind: 'fragment',
      id: 'frag-1',
      index: 5,
      total: 2,
      dataBase64: 'AAAA',
    }));
    expect(() => decodeTunnelMessage(greaterIdx)).toThrow(/invalid index/i);

    // Inverse: valid 0 <= index < total decodes cleanly
    const validFrag = decodeTunnelMessage(new TextEncoder().encode(JSON.stringify({
      kind: 'fragment',
      id: 'frag-1',
      index: 1,
      total: 2,
      dataBase64: 'AAAA',
    })));
    expect(validFrag).toEqual({
      kind: 'fragment',
      id: 'frag-1',
      index: 1,
      total: 2,
      dataBase64: 'AAAA',
    });
  });

  test('[J-R8-4 P1-1 sibling] wrapDispatchWithStepUp re-checks abort, relayEnabled, relayCodeAdmits, principalId, and authorize AFTER await stepUp.evaluateStepUp', async () => {
    const db = new Database(':memory:');
    try {
      const stepUp = new HookedStepUpService(db);
      const key = makeEd25519KeyPair();
      stepUp.registerCredential({
        credentialId: 'cred-post-check',
        publicKeyCoseBase64Url: key.coseB64,
        label: 'Post-Await Check Key',
      });

      let relayEnabled = true;
      let codeValid = true;
      let currentPrincipal: string | null = 'dev_owner';
      let denyMsg: string | null = null;
      let dispatchCalls = 0;
      let signCount = 1;

      const wrapped = wrapDispatchWithStepUp(
        async () => {
          dispatchCalls += 1;
          return { status: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode('{"ok":true}') };
        },
        {
          relayEnabled: () => relayEnabled,
          requireStepUp: () => true,
          rendezvousId: () => 'rid_r8',
          relayCodeAdmits: (code) => codeValid && code === 'valid-code',
          expectedOrigin: () => 'https://goodvibes.example',
          expectedRpId: () => 'goodvibes.example',
        },
        stepUp,
        {
          methodFacts: () => ({ riskClass: 'admin' }),
          principalId: () => currentPrincipal,
          authorize: () => denyMsg,
        },
      );

      const rpcBody = new TextEncoder().encode(JSON.stringify({
        method: 'session.delete',
        params: { sessionId: 'sess-r8' },
      }));

      const mintHeader = (): string => {
        const chal = stepUp.mintChallenge({
          method: 'POST',
          path: '/api/rpc/session.delete',
          principalId: 'dev_owner',
          sessionId: 'sess-r8',
          rendezvousId: 'rid_r8',
        });
        return encodeStepUpAssertionHeader(makeEd25519Assertion({
          credentialId: 'cred-post-check',
          challenge: chal.challenge,
          origin: 'https://goodvibes.example',
          rpId: 'goodvibes.example',
          signCount: signCount++,
          privateKey: key.privateKey,
        }));
      };

      const resetState = (): void => {
        relayEnabled = true;
        codeValid = true;
        currentPrincipal = 'dev_owner';
        denyMsg = null;
        stepUp.setPostEvaluateHook(undefined);
      };

      // Case 1: signal aborted during evaluateStepUp -> 499 REQUEST_ABORTED, dispatch NOT called
      resetState();
      const ac1 = new AbortController();
      stepUp.setPostEvaluateHook(() => { ac1.abort(); });
      const resAbort = await wrapped({
        method: 'POST',
        path: '/api/rpc',
        headers: { [RELAY_VIA_HEADER]: '1', [RELAY_CODE_HEADER]: 'valid-code', [STEP_UP_ASSERTION_HEADER]: mintHeader() },
        body: rpcBody,
        signal: ac1.signal,
      });
      expect(resAbort.status).toBe(499);
      expect(JSON.parse(new TextDecoder().decode(resAbort.body))).toMatchObject({ code: 'REQUEST_ABORTED' });
      expect(dispatchCalls).toBe(0);

      // Case 2: relay disabled during evaluateStepUp -> 503 RELAY_DISABLED, dispatch NOT called
      resetState();
      stepUp.setPostEvaluateHook(() => { relayEnabled = false; });
      const resDisabled = await wrapped({
        method: 'POST',
        path: '/api/rpc',
        headers: { [RELAY_VIA_HEADER]: '1', [RELAY_CODE_HEADER]: 'valid-code', [STEP_UP_ASSERTION_HEADER]: mintHeader() },
        body: rpcBody,
        signal: new AbortController().signal,
      });
      expect(resDisabled.status).toBe(503);
      expect(JSON.parse(new TextDecoder().decode(resDisabled.body))).toMatchObject({ code: 'RELAY_DISABLED' });
      expect(dispatchCalls).toBe(0);

      // Case 3: relay code revoked during evaluateStepUp -> 401 RELAY_CODE_REVOKED, dispatch NOT called
      resetState();
      stepUp.setPostEvaluateHook(() => { codeValid = false; });
      const resRevoked = await wrapped({
        method: 'POST',
        path: '/api/rpc',
        headers: { [RELAY_VIA_HEADER]: '1', [RELAY_CODE_HEADER]: 'valid-code', [STEP_UP_ASSERTION_HEADER]: mintHeader() },
        body: rpcBody,
        signal: new AbortController().signal,
      });
      expect(resRevoked.status).toBe(401);
      expect(JSON.parse(new TextDecoder().decode(resRevoked.body))).toMatchObject({ code: 'RELAY_CODE_REVOKED' });
      expect(dispatchCalls).toBe(0);

      // Case 4: principal revoked/changed during evaluateStepUp -> 401 UNAUTHENTICATED, dispatch NOT called
      resetState();
      stepUp.setPostEvaluateHook(() => { currentPrincipal = null; });
      const resPrincipalRevoked = await wrapped({
        method: 'POST',
        path: '/api/rpc',
        headers: { [RELAY_VIA_HEADER]: '1', [RELAY_CODE_HEADER]: 'valid-code', [STEP_UP_ASSERTION_HEADER]: mintHeader() },
        body: rpcBody,
        signal: new AbortController().signal,
      });
      expect(resPrincipalRevoked.status).toBe(401);
      expect(JSON.parse(new TextDecoder().decode(resPrincipalRevoked.body))).toMatchObject({ code: 'UNAUTHENTICATED' });
      expect(dispatchCalls).toBe(0);

      // Case 5: authorize loses permission during evaluateStepUp -> 403 FORBIDDEN, dispatch NOT called
      resetState();
      stepUp.setPostEvaluateHook(() => { denyMsg = 'Device admin scope revoked mid-flight'; });
      const resAuthzRevoked = await wrapped({
        method: 'POST',
        path: '/api/rpc',
        headers: { [RELAY_VIA_HEADER]: '1', [RELAY_CODE_HEADER]: 'valid-code', [STEP_UP_ASSERTION_HEADER]: mintHeader() },
        body: rpcBody,
        signal: new AbortController().signal,
      });
      expect(resAuthzRevoked.status).toBe(403);
      expect(JSON.parse(new TextDecoder().decode(resAuthzRevoked.body))).toEqual({
        error: { code: 'FORBIDDEN', message: 'Device admin scope revoked mid-flight', status: 403 },
      });
      expect(dispatchCalls).toBe(0);

      // Case 6 (Inverse): when all checks stay live across evaluateStepUp, dispatch executes -> 200
      resetState();
      const resOk = await wrapped({
        method: 'POST',
        path: '/api/rpc',
        headers: { [RELAY_VIA_HEADER]: '1', [RELAY_CODE_HEADER]: 'valid-code', [STEP_UP_ASSERTION_HEADER]: mintHeader() },
        body: rpcBody,
        signal: new AbortController().signal,
      });
      expect(resOk.status).toBe(200);
      expect(dispatchCalls).toBe(1);
    } finally {
      db.close();
    }
  });

  test('[J-R8-4 P3-1] wrapDispatchWithStepUp extracts JSON body stepUpAssertion fallback on tunneled POST /api/rpc', async () => {
    const db = new Database(':memory:');
    try {
      const stepUp = new StepUpService(db);
      const key = makeEd25519KeyPair();
      stepUp.registerCredential({
        credentialId: 'cred-rpc-body',
        publicKeyCoseBase64Url: key.coseB64,
        label: 'RPC Body Step-Up Key',
      });

      let dispatchCalls = 0;
      let signCount = 1;
      const wrapped = wrapDispatchWithStepUp(
        async () => {
          dispatchCalls += 1;
          return { status: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode('{"ok":true}') };
        },
        {
          relayEnabled: () => true,
          requireStepUp: () => true,
          rendezvousId: () => 'rid_body',
          relayCodeAdmits: (code) => code === 'valid-code',
          expectedOrigin: () => 'https://goodvibes.example',
          expectedRpId: () => 'goodvibes.example',
        },
        stepUp,
        {
          methodFacts: () => ({ riskClass: 'admin' }),
          principalId: () => 'dev_owner',
          authorize: () => null,
        },
      );

      const mintFor = (path: string, sessionId?: string): string => {
        const chal = stepUp.mintChallenge({
          method: 'POST',
          path,
          principalId: 'dev_owner',
          ...(sessionId ? { sessionId } : {}),
          rendezvousId: 'rid_body',
        });
        return encodeStepUpAssertionHeader(makeEd25519Assertion({
          credentialId: 'cred-rpc-body',
          challenge: chal.challenge,
          origin: 'https://goodvibes.example',
          rpId: 'goodvibes.example',
          signCount: signCount++,
          privateKey: key.privateKey,
        }));
      };

      // 1. Valid stepUpAssertion in POST /api/rpc JSON body with NO step-up header -> 200!
      const bodyAssertion = mintFor('/api/rpc/session.delete', 'sess-body-1');
      const resBodyFallback = await wrapped({
        method: 'POST',
        path: '/api/rpc',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: 'valid-code',
          'content-type': 'application/json',
        },
        body: new TextEncoder().encode(JSON.stringify({
          method: 'session.delete',
          params: { sessionId: 'sess-body-1' },
          stepUpAssertion: bodyAssertion,
        })),
        signal: new AbortController().signal,
      });
      expect(resBodyFallback.status).toBe(200);
      expect(dispatchCalls).toBe(1);

      // 2. Header precedence: header takes priority over body stepUpAssertion
      const headerAssertion = mintFor('/api/rpc/session.delete', 'sess-body-2');
      const resHeaderWins = await wrapped({
        method: 'POST',
        path: '/api/rpc',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: 'valid-code',
          [STEP_UP_ASSERTION_HEADER]: headerAssertion,
        },
        body: new TextEncoder().encode(JSON.stringify({
          method: 'session.delete',
          params: { sessionId: 'sess-body-2' },
          stepUpAssertion: 'not-a-valid-assertion',
        })),
        signal: new AbortController().signal,
      });
      expect(resHeaderWins.status).toBe(200);
      expect(dispatchCalls).toBe(2);

      // 3. Inverse: non-/api/rpc endpoint does NOT extract JSON body stepUpAssertion -> 428
      const nonRpcAssertion = mintFor('/api/sessions/sess-body-3', 'sess-body-3');
      const resNonRpc = await wrapped({
        method: 'POST',
        path: '/api/sessions/sess-body-3',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: 'valid-code',
        },
        body: new TextEncoder().encode(JSON.stringify({ stepUpAssertion: nonRpcAssertion })),
        signal: new AbortController().signal,
      });
      expect(resNonRpc.status).toBe(428);
      expect(dispatchCalls).toBe(2);
    } finally {
      db.close();
    }
  });
});
