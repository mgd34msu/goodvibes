import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign as nodeSign } from 'node:crypto';
import type { ModuleContext, RpcMethodRegistration } from '@goodvibes/contracts';
import {
  RELAY_CODE_HEADER,
  RELAY_VIA_HEADER,
  RelayDaemonRegistration,
  RelayIdentityStore,
  RelayReachabilityController,
  RelayServer,
  RelayTunnelClient,
  RemoteAccessService,
  STEP_UP_ASSERTION_HEADER,
  StepUpService,
  base64UrlEncode,
  createMemoryRelaySocketPair,
  createRemoteAccessModule,
  decodeDaemonPipeFrame,
  decodeRelayPairingPayload,
  decodeTunnelMessage,
  encodeCoseEd25519PublicKey,
  encodeDaemonPipeFrame,
  encodeStepUpAssertionHeader,
  encodeTunnelMessage,
  evaluateOriginPosture,
  evaluatePairingReach,
  generateRelayIdentity,
  initiateRelayHandshake,
  isLoopbackHostname,
  parseStepUpAssertionHeader,
  probeRelayReachability,
  respondRelayHandshake,
  verifyWebAuthnAssertion,
  verifyWebAuthnRegistration,
  wrapDispatchWithStepUp,
  type RelayIdentityKeyPair,
  type RelaySocket,
  type RelayTunnelMessage,
  type RemoteAccessCallerPrincipal,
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

interface ErasedRpcReg {
  readonly method: string;
  readonly parseInput: (raw: unknown) => unknown;
  readonly invoke: (parsed: unknown) => Promise<unknown>;
}

function createTestModuleHarness(params: {
  readonly db: Database;
  readonly onDeviceRevoked?: ((deviceId: string) => void) | undefined;
  readonly getCallerPrincipal?: (() => RemoteAccessCallerPrincipal | undefined) | undefined;
  readonly onRelayCodeRevoked?: ((ev: { readonly codeId?: string | undefined; readonly deviceId?: string | undefined }) => void) | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
}): {
  readonly getService: () => RemoteAccessService;
  readonly callRpc: <T>(method: string, input?: unknown) => Promise<T>;
  readonly dispose: () => void;
} {
  let svcRef: RemoteAccessService | null = null;
  const rpcs = new Map<string, ErasedRpcReg>();
  const mod = createRemoteAccessModule(
    params.db,
    undefined,
    (svc) => { svcRef = svc; },
    params.onDeviceRevoked,
    params.getCallerPrincipal,
    {
      onRelayCodeRevoked: params.onRelayCodeRevoked,
      getExtraSecrets: params.getExtraSecrets,
    },
  );
  const ctx: ModuleContext = {
    registerRpc<TInput, TOutput>(reg: RpcMethodRegistration<TInput, TOutput>) {
      rpcs.set(reg.method, {
        method: reg.method,
        parseInput: (raw) => (reg.inputSchema ? reg.inputSchema.parse(raw) : raw),
        invoke: async (parsed) => reg.handler(parsed as TInput),
      });
    },
    publishEvent() {
      throw new Error('Unexpected publishEvent call');
    },
  };
  mod.setup(ctx);
  return {
    getService: () => {
      if (!svcRef) throw new Error('Service not ready');
      return svcRef;
    },
    callRpc: async <T>(method: string, input?: unknown): Promise<T> => {
      const reg = rpcs.get(method);
      if (!reg) throw new Error(`Missing RPC ${method}`);
      const parsed = reg.parseInput(input);
      return (await reg.invoke(parsed)) as T;
    },
    dispose: () => { mod.dispose?.(); },
  };
}

function createControllableSocket(): {
  readonly socket: RelaySocket;
  readonly sentText: string[];
  readonly sentBinary: Uint8Array[];
  readonly closeCalls: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }>;
  readonly emitText: (data: string) => void;
  readonly emitBinary: (bytes: Uint8Array) => void;
  readonly emitClose: (code?: number, reason?: string) => void;
  readonly waitForSentText: (minCount: number) => Promise<void>;
  readonly waitForSentBinary: (minCount: number) => Promise<void>;
} {
  const sentText: string[] = [];
  const sentBinary: Uint8Array[] = [];
  const closeCalls: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }> = [];
  const textHandlers: Array<(s: string) => void> = [];
  const binHandlers: Array<(b: Uint8Array) => void> = [];
  const closeHandlers: Array<(c?: number, r?: string) => void> = [];
  const textWaiters: Array<{ readonly min: number; readonly resolve: () => void }> = [];
  const binWaiters: Array<{ readonly min: number; readonly resolve: () => void }> = [];
  let closed = false;
  const socket: RelaySocket = {
    sendText(data) {
      sentText.push(data);
      for (let i = textWaiters.length - 1; i >= 0; i -= 1) {
        if (sentText.length >= textWaiters[i]!.min) {
          textWaiters.splice(i, 1)[0]!.resolve();
        }
      }
    },
    sendBinary(bytes) {
      sentBinary.push(new Uint8Array(bytes));
      for (let i = binWaiters.length - 1; i >= 0; i -= 1) {
        if (sentBinary.length >= binWaiters[i]!.min) {
          binWaiters.splice(i, 1)[0]!.resolve();
        }
      }
    },
    close(code, reason) {
      closeCalls.push({ code, reason });
      if (!closed) {
        closed = true;
        for (const cb of [...closeHandlers]) cb(code, reason);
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
    emitText: (data) => { for (const cb of [...textHandlers]) cb(data); },
    emitBinary: (bytes) => { for (const cb of [...binHandlers]) cb(bytes); },
    emitClose: (code, reason) => {
      if (!closed) {
        closed = true;
        for (const cb of [...closeHandlers]) cb(code, reason);
      }
    },
    waitForSentText: (minCount) => {
      if (sentText.length >= minCount) return Promise.resolve();
      return new Promise<void>((resolve) => { textWaiters.push({ min: minCount, resolve }); });
    },
    waitForSentBinary: (minCount) => {
      if (sentBinary.length >= minCount) return Promise.resolve();
      return new Promise<void>((resolve) => { binWaiters.push({ min: minCount, resolve }); });
    },
  };
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('mod-remote-access Milestone J R7 Burn-Down (all 11 items)', () => {
  test('[P1-1] relay.pairing.mint enforces getCallerPrincipal attribution, pair_* ownership, and active caller status', async () => {
    const db = new Database(':memory:');
    let caller: RemoteAccessCallerPrincipal | undefined = { kind: 'owner' };
    const harness = createTestModuleHarness({
      db,
      getCallerPrincipal: () => caller,
    });
    try {
      const svc = harness.getService();
      const offerA = svc.createPairingCode();
      const devA = svc.redeemPairingCode({ code: offerA.code, deviceName: 'Phone A', principalId: 'user-a' });
      const offerB = svc.createPairingCode();
      const devB = svc.redeemPairingCode({ code: offerB.code, deviceName: 'Phone B', principalId: 'user-b' });

      // Owner can mint for any active device or owner-minted pair_*
      const ownerPair = svc.createPairingCode();
      const ownerMinted = await harness.callRpc<{ record: { deviceId: string } }>('relay.pairing.mint', {
        deviceId: devB.device.id,
        name: 'Owner Relay',
        relayUrl: 'wss://relay.goodvibes.example/ws',
      });
      expect(ownerMinted.record.deviceId).toBe(devB.device.id);

      // Non-owner with missing/blank deviceId fails closed
      caller = { kind: 'device', deviceId: '   ' };
      await expect(harness.callRpc('relay.pairing.mint', {
        deviceId: devA.device.id,
        name: 'Blank Caller',
        relayUrl: 'wss://relay.goodvibes.example/ws',
      })).rejects.toThrow(/Forbidden/i);

      caller = { kind: 'device' };
      await expect(harness.callRpc('relay.pairing.mint', {
        deviceId: devA.device.id,
        name: 'No DeviceId Caller',
        relayUrl: 'wss://relay.goodvibes.example/ws',
      })).rejects.toThrow(/Forbidden/i);

      // Non-owner devA can mint for itself
      caller = { kind: 'device', deviceId: devA.device.id };
      const selfMint = await harness.callRpc<{ record: { deviceId: string } }>('relay.pairing.mint', {
        deviceId: devA.device.id,
        name: 'Self Relay',
        relayUrl: 'wss://relay.goodvibes.example/ws',
      });
      expect(selfMint.record.deviceId).toBe(devA.device.id);

      // Non-owner devA can mint for an active unredeemed pair_* code that devA minted
      const devAPair = await harness.callRpc<{ id: string; code: string }>('remote.createPairingCode', {});
      const pairMint = await harness.callRpc<{ record: { deviceId: string } }>('relay.pairing.mint', {
        deviceId: devAPair.id,
        name: 'Child Pair Relay',
        relayUrl: 'wss://relay.goodvibes.example/ws',
      });
      expect(pairMint.record.deviceId).toBe(devAPair.id);

      // Non-owner devA CANNOT mint for devB, a ghost deviceId, owner-minted pair_*, or devB-minted pair_*
      const devBPair = svc.createPairingCode({ mintedBy: devB.device.id });
      const countBeforeRejects = svc.relayCodes.list(true).length;

      await expect(harness.callRpc('relay.pairing.mint', {
        deviceId: devB.device.id,
        name: 'Other Device',
        relayUrl: 'wss://relay.goodvibes.example/ws',
      })).rejects.toThrow(/Forbidden/i);

      await expect(harness.callRpc('relay.pairing.mint', {
        deviceId: 'dev_ghost_escape',
        name: 'Ghost Device',
        relayUrl: 'wss://relay.goodvibes.example/ws',
      })).rejects.toThrow(/Forbidden/i);

      await expect(harness.callRpc('relay.pairing.mint', {
        deviceId: ownerPair.id,
        name: 'Owner Pair',
        relayUrl: 'wss://relay.goodvibes.example/ws',
      })).rejects.toThrow(/Forbidden/i);

      await expect(harness.callRpc('relay.pairing.mint', {
        deviceId: devBPair.id,
        name: 'Other Pair',
        relayUrl: 'wss://relay.goodvibes.example/ws',
      })).rejects.toThrow(/Forbidden/i);

      expect(svc.relayCodes.list(true).length).toBe(countBeforeRejects);

      // Non-owner devA revoked across async relayIdentity.getOrCreate() TOCTOU is rejected inside the transaction
      const realIdentity = await svc.relayIdentity.getOrCreate();
      let releaseIdentity!: () => void;
      const gate = new Promise<void>((resolve) => { releaseIdentity = resolve; });
      svc.relayIdentity.getOrCreate = async (): Promise<RelayIdentityKeyPair> => {
        await gate;
        return realIdentity;
      };
      const racingMint = harness.callRpc('relay.pairing.mint', {
        deviceId: devA.device.id,
        name: 'Racing Revoked Caller',
        relayUrl: 'wss://relay.goodvibes.example/ws',
      });
      svc.revokeDevice(devA.device.id, 'compromised');
      releaseIdentity();
      await expect(racingMint).rejects.toThrow(/Forbidden|revoked/i);
      expect(svc.relayCodes.list(true).length).toBe(countBeforeRejects);
    } finally {
      harness.dispose();
      db.close();
    }
  });

  test('[P1-2] PairingAuthorityStore.applySnapshot cleans artifacts & fires callbacks for absent or pre-revoked Step-1 devices', async () => {
    const db = new Database(':memory:');
    const revokedDevices: string[] = [];
    const relayRevokeEvents: Array<{ readonly codeId?: string | undefined; readonly deviceId?: string | undefined }> = [];
    const harness = createTestModuleHarness({
      db,
      onDeviceRevoked: (id) => revokedDevices.push(id),
      onRelayCodeRevoked: (ev) => relayRevokeEvents.push(ev),
    });
    const remoteDb = new Database(':memory:');
    try {
      const svc = harness.getService();
      const remoteSvc = new RemoteAccessService(remoteDb);

      // Case 1: Revoked device `dev_absent` is NOT in mod_paired_devices locally,
      // yet local DB holds a relay code, push subscription, continuation, and step-up offer for it.
      const absentRelay = svc.relayCodes.mint({ deviceId: 'dev_absent', name: 'Absent Relay' });
      db.query(
        'INSERT INTO mod_push_subscriptions (id, device_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, NULL, NULL, ?)',
      ).run('push_absent_1', 'dev_absent', 'https://push.example/absent', 1000);
      db.query(
        'INSERT INTO mod_native_continuations (id, token_hash, device_id, principal_id, target_surface, session_id, scopes_json, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?)',
      ).run('cont_absent_1', 'hash_absent_1', 'dev_absent', 'user-absent', 'desktop', '["read"]', Date.now() + 60_000, 1000);
      svc.stepUp.createRegistrationOffer('dev_absent');
      expect(svc.stepUp.hasValidRegistrationOffer('dev_absent')).toBe(true);

      remoteSvc.authority.recordRevocation('dev_absent', 'lost-phone');
      remoteSvc.authority.bumpRevision();
      const snap1 = remoteSvc.authority.exportSnapshot({ includeTokenHashes: false });

      const syncRes1 = await harness.callRpc<{
        applied: boolean;
        revocationsPropagated: string[];
        relayCodesRevoked: number;
      }>('pairing.authority.sync', snap1);

      expect(syncRes1.applied).toBe(true);
      expect(syncRes1.revocationsPropagated).toContain('dev_absent');
      expect(syncRes1.relayCodesRevoked).toBe(1);
      expect(svc.relayCodes.verify(absentRelay.code).valid).toBe(false);
      expect(db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM mod_push_subscriptions WHERE device_id = ?').get('dev_absent')?.c).toBe(0);
      expect(db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM mod_native_continuations WHERE device_id = ?').get('dev_absent')?.c).toBe(0);
      expect(svc.stepUp.hasValidRegistrationOffer('dev_absent')).toBe(false);
      expect(revokedDevices).toContain('dev_absent');
      expect(relayRevokeEvents.length).toBeGreaterThanOrEqual(1);

      // Case 2: Device `dev_prerev` is newly inserted PRE-REVOKED in Step 1 (isNewer + tokenHash + revokedAt)
      // while local artifacts exist for `dev_prerev`.
      const remoteOffer = remoteSvc.createPairingCode();
      const remotePaired = remoteSvc.redeemPairingCode({
        code: remoteOffer.code,
        deviceName: 'PreRev Phone',
        principalId: 'user-prerev',
      });
      const devPreRevId = remotePaired.device.id;
      remoteSvc.revokeDevice(devPreRevId, 'revoked-upstream');
      // Ensure remote revision is strictly higher than local so Step 1 runs
      for (let i = 0; i < 4; i += 1) remoteSvc.authority.bumpRevision();
      const snap2 = remoteSvc.authority.exportSnapshot({ includeTokenHashes: true });

      const prerevRelay = svc.relayCodes.mint({ deviceId: devPreRevId, name: 'PreRev Relay' });
      db.query(
        'INSERT INTO mod_push_subscriptions (id, device_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, NULL, NULL, ?)',
      ).run('push_prerev_1', devPreRevId, 'https://push.example/prerev', 2500);
      db.query(
        'INSERT INTO mod_native_continuations (id, token_hash, device_id, principal_id, target_surface, session_id, scopes_json, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?)',
      ).run('cont_prerev_1', 'hash_prerev_1', devPreRevId, 'user-prerev', 'desktop', '["read"]', Date.now() + 60_000, 2500);
      svc.stepUp.createRegistrationOffer(devPreRevId);

      const prevRelayEvents = relayRevokeEvents.length;
      const hookCalls: string[] = [];
      const res2 = svc.authority.applySnapshot(snap2, { onDeviceRevoked: (id) => hookCalls.push(id) });
      expect(res2.applied).toBe(true);
      expect(res2.revocationsPropagated).toContain(devPreRevId);
      expect(res2.relayCodesRevoked).toBe(1);
      expect(hookCalls).toContain(devPreRevId);
      expect(revokedDevices).toContain(devPreRevId);
      expect(svc.relayCodes.verify(prerevRelay.code).valid).toBe(false);
      expect(db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM mod_push_subscriptions WHERE device_id = ?').get(devPreRevId)?.c).toBe(0);
      expect(db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM mod_native_continuations WHERE device_id = ?').get(devPreRevId)?.c).toBe(0);
      expect(svc.stepUp.hasValidRegistrationOffer(devPreRevId)).toBe(false);

      // Inverse / Idempotency check: re-applying snap2 when nothing changed does not spuriously re-fire callbacks
      const hookCallsBefore = hookCalls.length;
      const revokedBefore = revokedDevices.length;
      const res2Again = svc.authority.applySnapshot(snap2, { onDeviceRevoked: (id) => hookCalls.push(id) });
      expect(res2Again.applied).toBe(false);
      expect(res2Again.revocationsPropagated).toEqual([]);
      expect(res2Again.relayCodesRevoked).toBe(0);
      expect(hookCalls.length).toBe(hookCallsBefore);
      expect(revokedDevices.length).toBe(revokedBefore);
      expect(relayRevokeEvents.length).toBe(prevRelayEvents);
    } finally {
      remoteDb.close();
      harness.dispose();
      db.close();
    }
  });

  test('[P2-1] getExtraSecrets redacts custom secrets in probeRelayReachability, RelayDaemonRegistration, and RelayReachabilityController', async () => {
    const customSecret = 'vault-custom-marker-9f8e7d6c5b4a';

    // 1. probeRelayReachability: without getExtraSecrets marker leaks; with getExtraSecrets it is redacted
    const dnsOk = async () => [{ address: '93.184.216.34', family: 4 as const }];
    const failingRequester: typeof import('@goodvibes/sandbox').pinnedHttpRequestAnyAddress = async () => {
      throw new Error(`upstream rejected header ${customSecret}`);
    };
    const probeWithout = await probeRelayReachability('wss://relay.example.com/ws', {
      dnsLookupFn: dnsOk,
      requestFn: failingRequester,
    });
    expect(probeWithout.reachable).toBe(false);
    expect(probeWithout.error).toContain(customSecret);

    const probeWith = await probeRelayReachability('wss://relay.example.com/ws', {
      dnsLookupFn: dnsOk,
      requestFn: failingRequester,
      getExtraSecrets: () => [customSecret],
    });
    expect(probeWith.reachable).toBe(false);
    expect(probeWith.error).not.toContain(customSecret);
    expect(probeWith.error).toContain('[REDACTED]');

    // 2. RelayDaemonRegistration: 502 error body, stream-close error, and error frame lastError all redact extra secrets
    const { identity } = await generateRelayIdentity();
    const relayServer = new RelayServer();
    const { left: daemonSock, right: relayDaemonSock } = createMemoryRelaySocketPair();
    relayServer.attach(relayDaemonSock);

    const reg = new RelayDaemonRegistration({
      identity,
      getExtraSecrets: () => [customSecret],
      dispatchLocalRequest: async (req) => {
        if (req.path === '/fail-502') {
          throw new Error(`local crash leaking ${customSecret}`);
        }
        return {
          status: 200,
          headers: { 'content-type': 'text/plain' },
          stream: {
            async *[Symbol.asyncIterator]() {
              yield new TextEncoder().encode('hello');
              throw new Error(`stream crash leaking ${customSecret}`);
            },
          },
        };
      },
    });
    reg.connectSocket(daemonSock);
    expect(await reg.waitUntilState('registered')).toBe('registered');

    const { left: clientSock, right: relayClientSock } = createMemoryRelaySocketPair();
    relayServer.attach(relayClientSock);
    const client = new RelayTunnelClient(clientSock, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.rawPublicKey,
    });
    await client.connect();

    const resp502 = await client.request({ method: 'GET', path: '/fail-502' });
    expect(resp502.status).toBe(502);
    const body502 = new TextDecoder().decode(resp502.body);
    expect(body502).not.toContain(customSecret);
    expect(body502).toContain('[REDACTED]');

    await expect(client.request({ method: 'GET', path: '/fail-stream' })).rejects.toThrow(/\[REDACTED\]/);
    try {
      await client.request({ method: 'GET', path: '/fail-stream' });
    } catch (err) {
      expect(err instanceof Error ? err.message : String(err)).not.toContain(customSecret);
    }
    client.close();
    reg.stop();

    // 3. RelayReachabilityController: start() error and forwarded registration lastError/lastRefusal redact extra secrets
    const idStore = new RelayIdentityStore();
    const ctrlFailStart = new RelayReachabilityController({
      config: { enabled: true, url: 'ws://127.0.0.1:9999/ws', label: `Host ${customSecret}` },
      featureFlagEnabled: true,
      identityStore: idStore,
      allowLoopback: true,
      getExtraSecrets: () => [customSecret],
      openSocket: async () => {
        throw new Error(`dial failed with ${customSecret}`);
      },
      dispatchLocalRequest: async () => ({ status: 200, headers: {} }),
    });
    await expect(ctrlFailStart.start()).rejects.toThrow();
    expect(ctrlFailStart.lastError).not.toContain(customSecret);
    expect(ctrlFailStart.lastError).toContain('[REDACTED]');
    expect(ctrlFailStart.lastRefusal?.message).not.toContain(customSecret);
    expect(ctrlFailStart.lastRefusal?.state).not.toContain(customSecret);
    const pairing = await ctrlFailStart.mintPairing('gvrc_test_code');
    expect(pairing?.payload.l).not.toContain(customSecret);
    expect(pairing?.payload.l).toContain('[REDACTED]');
    ctrlFailStart.dispose();

    const mockSock = createControllableSocket();
    const ctrlRefused = new RelayReachabilityController({
      config: { enabled: true, url: 'ws://127.0.0.1:9999/ws' },
      featureFlagEnabled: true,
      identityStore: idStore,
      allowLoopback: true,
      getExtraSecrets: () => [customSecret],
      openSocket: async () => mockSock.socket,
      dispatchLocalRequest: async () => ({ status: 200, headers: {} }),
    });
    await ctrlRefused.start();
    mockSock.emitText(JSON.stringify({ type: 'error', code: 'bad-proof', message: `invalid token ${customSecret}` }));
    await flushMicrotasks();
    expect(ctrlRefused.status).toBe('refused');
    expect(ctrlRefused.lastError).not.toContain(customSecret);
    expect(ctrlRefused.lastError).toContain('[REDACTED]');
    expect(ctrlRefused.lastRefusal?.message).not.toContain(customSecret);
    expect(ctrlRefused.lastRefusal?.state).not.toContain(customSecret);
    expect(ctrlRefused.snapshot().words).not.toContain(customSecret);
    ctrlRefused.dispose();
  });

  test('[P2-2] RelayDaemonRegistration tears down socket, pipes, inflight controllers, and pong waiters on permanent error frames & guards onBinary', async () => {
    const { identity } = await generateRelayIdentity();
    const mockSock = createControllableSocket();
    let inflightAborted = false;
    let requestStarted!: () => void;
    const requestStartedPromise = new Promise<void>((resolve) => { requestStarted = resolve; });

    const reg = new RelayDaemonRegistration({
      identity,
      dispatchLocalRequest: async (req) => {
        req.signal.addEventListener('abort', () => { inflightAborted = true; }, { once: true });
        requestStarted();
        return await new Promise((_, reject) => {
          req.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    });
    reg.connectSocket(mockSock.socket);
    expect(reg.getStatus().state).toBe('connecting');

    // Sending binary before registration completes is ignored
    const pipeId = '0123456789abcdef0123456789abcdef';
    mockSock.emitBinary(encodeDaemonPipeFrame(pipeId, new Uint8Array([1, 2, 3, 4])));
    expect(mockSock.sentBinary.length).toBe(0);

    // Complete challenge/prove -> registered
    mockSock.emitText(JSON.stringify({ type: 'challenge', nonce: 'nonce_1' }));
    await mockSock.waitForSentText(2); // register + prove
    expect(mockSock.sentText.length).toBe(2);
    mockSock.emitText(JSON.stringify({ type: 'registered', rid: identity.rendezvousId, replaced: false }));
    expect(await reg.waitUntilState('registered')).toBe('registered');

    // Open a pipe, complete Noise-NK handshake, and start an in-flight request + a pending ping
    mockSock.emitText(JSON.stringify({ type: 'pipe-open', pipeId }));
    await flushMicrotasks();
    expect(reg.getStatus().activePipes).toBe(1);

    const clientPending = await initiateRelayHandshake(identity.rendezvousId, identity.rawPublicKey);
    mockSock.emitBinary(encodeDaemonPipeFrame(pipeId, clientPending.message1));
    await mockSock.waitForSentBinary(1);
    expect(mockSock.sentBinary.length).toBe(1);
    const { payload: msg2 } = decodeDaemonPipeFrame(mockSock.sentBinary[0]!);
    const clientChan = await (await import('./relay-handshake.ts')).completeRelayHandshake(clientPending, msg2);

    const sealedReq = await clientChan.seal(encodeTunnelMessage({
      kind: 'request',
      id: 'req_inflight',
      method: 'GET',
      path: '/slow',
      headers: {},
    }));
    mockSock.emitBinary(encodeDaemonPipeFrame(pipeId, sealedReq));
    await requestStartedPromise;

    // Non-permanent error frame does NOT tear down active pipes or enter 'refused'
    mockSock.emitText(JSON.stringify({ type: 'error', code: 'rate-limited', message: 'slow down' }));
    await flushMicrotasks();
    expect(reg.getStatus().state).toBe('registered');
    expect(reg.getStatus().activePipes).toBe(1);
    expect(inflightAborted).toBe(false);

    // Start a pending ping waiter
    const pingPromise = reg.sendPing(42);

    // Inject permanent error frame `replaced` WITHOUT closing socket first
    mockSock.emitText(JSON.stringify({ type: 'error', code: 'replaced', message: 'superseded by newer daemon' }));
    await flushMicrotasks();

    expect(reg.getStatus().state).toBe('refused');
    expect(reg.getStatus().activePipes).toBe(0);
    expect(inflightAborted).toBe(true);
    await expect(pingPromise).rejects.toThrow(/replaced/i);
    expect(mockSock.closeCalls.some((c) => c.code === 1000 && c.reason === 'replaced')).toBe(true);

    // Subsequent binary frames after 'refused' are ignored
    const sentBefore = mockSock.sentBinary.length;
    mockSock.emitBinary(encodeDaemonPipeFrame(pipeId, sealedReq));
    await flushMicrotasks();
    expect(mockSock.sentBinary.length).toBe(sentBefore);
    clientChan.close();
  });

  test('[P2-3] RelayTunnelClient closes channel if closed during completeRelayHandshake & ignores socket.onText after close', async () => {
    const { identity } = await generateRelayIdentity();
    const mockSock = createControllableSocket();
    const client = new RelayTunnelClient(mockSock.socket, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.rawPublicKey,
    });

    const connectPromise = client.connect();
    mockSock.emitText(JSON.stringify({
      type: 'connected',
      rid: identity.rendezvousId,
      pipeId: 'abcdef0123456789abcdef0123456789',
    }));
    await mockSock.waitForSentBinary(1);
    expect(mockSock.sentBinary.length).toBe(1);

    const { message2, channel: daemonChan } = await respondRelayHandshake(identity, mockSock.sentBinary[0]!);
    // Deliver message2 and immediately close client BEFORE completeRelayHandshake resolves!
    mockSock.emitBinary(message2);
    client.close('race-closed');

    await expect(connectPromise).rejects.toThrow(/race-closed/i);
    await flushMicrotasks(20);

    expect(client.isConnected).toBe(false);
    expect(client.secureChannel).toBeNull();

    // Late control frames delivered via socket.onText after close must be completely ignored
    const closeCallsBefore = mockSock.closeCalls.length;
    const sentBinaryBefore = mockSock.sentBinary.length;
    mockSock.emitText(JSON.stringify({
      type: 'connected',
      rid: identity.rendezvousId,
      pipeId: '11111111111111111111111111111111',
    }));
    mockSock.emitText(JSON.stringify({ type: 'error', code: 'bad-frame', message: 'late error' }));
    await flushMicrotasks();
    expect(mockSock.closeCalls.length).toBe(closeCallsBefore);
    expect(mockSock.sentBinary.length).toBe(sentBinaryBefore);
    daemonChan.close();
  });

  test('[P2-4] RelayTunnelClient.connect() enforces handshakeTimeoutMs deadline and clears timer on success', async () => {
    const { identity } = await generateRelayIdentity();

    // 1. Silent peer triggers handshakeTimeoutMs -> rejects + closes socket(1008, 'handshake-timeout')
    const silentSock = createControllableSocket();
    const slowClient = new RelayTunnelClient(silentSock.socket, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.rawPublicKey,
      handshakeTimeoutMs: 15,
    });
    await expect(slowClient.connect()).rejects.toThrow(/timed out/i);
    expect(slowClient.isConnected).toBe(false);
    expect(silentSock.closeCalls.some((c) => c.code === 1008 && c.reason === 'handshake-timeout')).toBe(true);

    // 2. Healthy handshake completes cleanly and invalid non-positive timeout falls back safely
    const relayServer = new RelayServer();
    const { left: daemonSock, right: relayDaemonSock } = createMemoryRelaySocketPair();
    relayServer.attach(relayDaemonSock);
    const reg = new RelayDaemonRegistration({
      identity,
      dispatchLocalRequest: async () => ({
        status: 200,
        headers: { 'content-type': 'text/plain' },
        body: new TextEncoder().encode('ok'),
      }),
    });
    reg.connectSocket(daemonSock);
    expect(await reg.waitUntilState('registered')).toBe('registered');

    const { left: clientSock, right: relayClientSock } = createMemoryRelaySocketPair();
    relayServer.attach(relayClientSock);
    const okClient = new RelayTunnelClient(clientSock, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.rawPublicKey,
      handshakeTimeoutMs: 0, // invalid non-positive -> safe fallback to 15_000
    });
    await okClient.connect();
    expect(okClient.isConnected).toBe(true);
    const res = await okClient.request({ method: 'GET', path: '/ping' });
    expect(res.status).toBe(200);
    expect(new TextDecoder().decode(res.body)).toBe('ok');
    okClient.close();
    reg.stop();
  });

  test('[P2-5] verifyWebAuthnRegistration, verifyWebAuthnAssertion, decodeRelayPairingPayload, and step-up JSON parsers reject JSON null/array/primitives without TypeError', async () => {
    const key = makeEd25519KeyPair();
    const bogusJsonPayloads = ['null', '[]', '42', '"hello"', 'true'];

    for (const rawJson of bogusJsonPayloads) {
      const b64 = base64UrlEncode(new TextEncoder().encode(rawJson));

      const regRes = verifyWebAuthnRegistration({
        registration: {
          clientDataJSONBase64Url: b64,
          authenticatorDataBase64Url: base64UrlEncode(new Uint8Array(64)),
        },
        expectedChallengeBase64Url: 'chal',
        expectedOrigin: 'https://goodvibes.example',
        expectedRpId: 'goodvibes.example',
      });
      expect(regRes.ok).toBe(false);
      if (!regRes.ok) {
        expect(regRes.refusalCode).toBe('malformed-client-data');
      }

      const assertRes = await verifyWebAuthnAssertion({
        assertion: {
          credentialId: 'cred-1',
          clientDataJSONBase64Url: b64,
          authenticatorDataBase64Url: base64UrlEncode(new Uint8Array(37)),
          signatureBase64Url: base64UrlEncode(new Uint8Array(64)),
        },
        publicKeyCoseBase64Url: key.coseB64,
        expectedChallengeBase64Url: 'chal',
        expectedOrigin: 'https://goodvibes.example',
        expectedRpId: 'goodvibes.example',
        previousSignCount: 0,
      });
      expect(assertRes.ok).toBe(false);
      if (!assertRes.ok) {
        expect(assertRes.refusalCode).toBe('malformed-client-data');
      }

      // decodeRelayPairingPayload must throw Error('Malformed relay pairing payload'), NOT TypeError
      let caught: unknown;
      try {
        decodeRelayPairingPayload(`gvrelay1.${b64}`);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught instanceof TypeError).toBe(false);
      expect((caught as Error).message).toBe('Malformed relay pairing payload');

      // Sibling check: parseStepUpAssertionHeader returns null cleanly
      expect(parseStepUpAssertionHeader(b64)).toBeNull();
    }

    // Sibling check: StepUpService.evaluateStepUp returns malformed-client-data for JSON array clientDataJSON
    const db = new Database(':memory:');
    try {
      const stepUp = new StepUpService(db);
      stepUp.registerCredential({
        credentialId: 'cred-null-check',
        publicKeyCoseBase64Url: key.coseB64,
        label: 'Test Key',
      });
      const arrayClientData = base64UrlEncode(new TextEncoder().encode('[]'));
      const header = encodeStepUpAssertionHeader({
        credentialId: 'cred-null-check',
        clientDataJSONBase64Url: arrayClientData,
        authenticatorDataBase64Url: base64UrlEncode(new Uint8Array(37)),
        signatureBase64Url: base64UrlEncode(new Uint8Array(64)),
      });
      const decision = await stepUp.evaluateStepUp({
        viaRelay: true,
        methodFacts: { riskClass: 'write' },
        requireStepUp: true,
        binding: { method: 'POST', path: '/api/sessions', principalId: 'owner' },
        expectedOrigin: 'https://goodvibes.example',
        expectedRpId: 'goodvibes.example',
        assertionHeader: header,
      });
      expect(decision.allowed).toBe(false);
      expect(decision.refusalCode).toBe('malformed-client-data');
    } finally {
      db.close();
    }
  });

  test('[P2-6] RelayDaemonRegistration streaming catch drains before stream-close and suppresses error stream-close on client abort', async () => {
    const { identity } = await generateRelayIdentity();
    const mockSock = createControllableSocket();
    let streamReleaseAbort!: () => void;
    const streamWaitingForAbort = new Promise<void>((resolve) => { streamReleaseAbort = resolve; });

    let throwCatchFinished!: () => void;
    const throwStreamDone = new Promise<void>((resolve) => { throwCatchFinished = resolve; });
    let abortGeneratorDone!: () => void;
    const abortStreamFinished = new Promise<void>((resolve) => { abortGeneratorDone = resolve; });

    const reg = new RelayDaemonRegistration({
      identity,
      dispatchLocalRequest: async (req) => {
        if (req.path === '/barrier') {
          return {
            status: 200,
            headers: { 'content-type': 'text/plain' },
            body: new TextEncoder().encode('barrier'),
          };
        }
        if (req.path === '/stream-throw') {
          return {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
            stream: {
              async *[Symbol.asyncIterator]() {
                try {
                  yield new TextEncoder().encode('chunk-1');
                  yield new TextEncoder().encode('chunk-2');
                  throw new Error('stream-boom');
                } finally {
                  throwCatchFinished();
                }
              },
            },
          };
        }
        return {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          stream: {
            async *[Symbol.asyncIterator]() {
              try {
                yield new TextEncoder().encode('first-chunk');
                await new Promise<void>((_resolve, reject) => {
                  streamReleaseAbort();
                  req.signal.addEventListener('abort', () => reject(new Error('client-cancelled')), { once: true });
                });
              } finally {
                abortGeneratorDone();
              }
            },
          },
        };
      },
    });
    reg.connectSocket(mockSock.socket);
    mockSock.emitText(JSON.stringify({ type: 'challenge', nonce: 'n2' }));
    await mockSock.waitForSentText(2);
    mockSock.emitText(JSON.stringify({ type: 'registered', rid: identity.rendezvousId, replaced: false }));
    expect(await reg.waitUntilState('registered')).toBe('registered');

    const pipeId = 'fedcba9876543210fedcba9876543210';
    mockSock.emitText(JSON.stringify({ type: 'pipe-open', pipeId }));
    await flushMicrotasks();

    const clientPending = await initiateRelayHandshake(identity.rendezvousId, identity.rawPublicKey);
    mockSock.emitBinary(encodeDaemonPipeFrame(pipeId, clientPending.message1));
    await mockSock.waitForSentBinary(1);
    const { payload: msg2 } = decodeDaemonPipeFrame(mockSock.sentBinary[0]!);
    const clientChan = await (await import('./relay-handshake.ts')).completeRelayHandshake(clientPending, msg2);

    const decodedFrames: RelayTunnelMessage[] = [];
    let decodedCursor = 1; // skip handshake msg2
    const decodeNewFrames = async (): Promise<void> => {
      while (decodedCursor < mockSock.sentBinary.length) {
        const { payload } = decodeDaemonPipeFrame(mockSock.sentBinary[decodedCursor]!);
        decodedCursor += 1;
        decodedFrames.push(decodeTunnelMessage(await clientChan.open(payload)));
      }
    };
    const waitForFrame = async (pred: (m: RelayTunnelMessage) => boolean): Promise<void> => {
      while (true) {
        await decodeNewFrames();
        if (decodedFrames.some(pred)) return;
        await mockSock.waitForSentBinary(decodedCursor + 1);
      }
    };

    // 1. Stream throws mid-drain: NO stream-data/stream-overflow may EVER follow stream-close!
    const req1 = await clientChan.seal(encodeTunnelMessage({
      kind: 'request',
      id: 'req_throw',
      method: 'GET',
      path: '/stream-throw',
      headers: {},
    }));
    mockSock.emitBinary(encodeDaemonPipeFrame(pipeId, req1));
    await throwStreamDone;
    await waitForFrame((m) => m.id === 'req_throw' && m.kind === 'stream-close');
    // Flush pipe.sendQueue via a barrier request to guarantee no trailing frames follow stream-close
    const barrier1 = await clientChan.seal(encodeTunnelMessage({
      kind: 'request',
      id: 'req_barrier_1',
      method: 'GET',
      path: '/barrier',
      headers: {},
    }));
    mockSock.emitBinary(encodeDaemonPipeFrame(pipeId, barrier1));
    await waitForFrame((m) => m.id === 'req_barrier_1' && m.kind === 'response');

    const throwFrames = decodedFrames.filter((m) => m.id === 'req_throw');
    const closeIdx = throwFrames.findIndex((m) => m.kind === 'stream-close');
    expect(closeIdx).toBeGreaterThanOrEqual(1);
    const closeFrame = throwFrames[closeIdx]!;
    expect(closeFrame.kind).toBe('stream-close');
    if (closeFrame.kind === 'stream-close') {
      expect(closeFrame.error).toBe('stream-boom');
    }
    // Critical invariant: ZERO frames after stream-close!
    expect(throwFrames.slice(closeIdx + 1)).toEqual([]);

    // 2. Client sends request-cancel while stream is active and generator throws on abort:
    // daemon MUST NOT emit a spurious error stream-close frame!
    const req2 = await clientChan.seal(encodeTunnelMessage({
      kind: 'request',
      id: 'req_abort',
      method: 'GET',
      path: '/stream-abort',
      headers: {},
    }));
    mockSock.emitBinary(encodeDaemonPipeFrame(pipeId, req2));
    await streamWaitingForAbort;
    await waitForFrame((m) => m.id === 'req_abort' && m.kind === 'stream-open');

    const cancelFrame = await clientChan.seal(encodeTunnelMessage({
      kind: 'request-cancel',
      id: 'req_abort',
    }));
    mockSock.emitBinary(encodeDaemonPipeFrame(pipeId, cancelFrame));
    await abortStreamFinished;

    const barrier2 = await clientChan.seal(encodeTunnelMessage({
      kind: 'request',
      id: 'req_barrier_2',
      method: 'GET',
      path: '/barrier',
      headers: {},
    }));
    mockSock.emitBinary(encodeDaemonPipeFrame(pipeId, barrier2));
    await waitForFrame((m) => m.id === 'req_barrier_2' && m.kind === 'response');

    const abortFrames = decodedFrames.filter((m) => m.id === 'req_abort');
    expect(abortFrames.some((m) => m.kind === 'stream-open')).toBe(true);
    expect(abortFrames.some((m) => m.kind === 'stream-close')).toBe(false);

    clientChan.close();
    reg.stop();
  });

  test('[P3-1] isLoopbackHostname strips trailing DNS dot for localhost. and *.localhost.', () => {
    expect(isLoopbackHostname('localhost.')).toBe(true);
    expect(isLoopbackHostname('sub.localhost.')).toBe(true);
    expect(isLoopbackHostname('LOCALHOST..')).toBe(true);
    expect(isLoopbackHostname('notlocalhost.')).toBe(false);
    expect(isLoopbackHostname('0.0.0.0')).toBe(false);

    const p1 = evaluateOriginPosture('http://localhost.:4878');
    expect(p1.posture).toBe('loopback');
    expect(p1.isLoopbackOnly).toBe(true);
    expect(p1.reachableFromPhone).toBe(false);

    const p2 = evaluateOriginPosture('http://sub.localhost.:4878');
    expect(p2.posture).toBe('loopback');
    expect(p2.isLoopbackOnly).toBe(true);
    expect(p2.reachableFromPhone).toBe(false);

    expect(evaluatePairingReach('http://localhost.:4878').otherDevices).toBe(false);
    expect(evaluatePairingReach('http://sub.localhost.:4878').otherDevices).toBe(false);
  });

  test('[P3-2] remote.revokeDevice invokes onRelayCodeRevoked({ deviceId }) iff revoked === true', async () => {
    const db = new Database(':memory:');
    const events: Array<{ readonly codeId?: string | undefined; readonly deviceId?: string | undefined }> = [];
    const harness = createTestModuleHarness({
      db,
      onRelayCodeRevoked: (ev) => events.push(ev),
    });
    try {
      const svc = harness.getService();
      const offer = svc.createPairingCode();
      const paired = svc.redeemPairingCode({ code: offer.code, deviceName: 'Phone', principalId: 'user-1' });

      const first = await harness.callRpc<{ revoked: boolean }>('remote.revokeDevice', {
        deviceId: paired.device.id,
        reason: 'lost',
      });
      expect(first.revoked).toBe(true);
      expect(events).toEqual([{ deviceId: paired.device.id }]);

      // Re-revoking an already-revoked device returns false and does NOT fire onRelayCodeRevoked again
      const second = await harness.callRpc<{ revoked: boolean }>('remote.revokeDevice', {
        deviceId: paired.device.id,
      });
      expect(second.revoked).toBe(false);
      expect(events).toEqual([{ deviceId: paired.device.id }]);

      // Unknown device returns false and does NOT fire onRelayCodeRevoked
      const unknown = await harness.callRpc<{ revoked: boolean }>('remote.revokeDevice', {
        deviceId: 'dev_does_not_exist',
      });
      expect(unknown.revoked).toBe(false);
      expect(events).toEqual([{ deviceId: paired.device.id }]);
    } finally {
      harness.dispose();
      db.close();
    }
  });

  test('[P3-3] wrapDispatchWithStepUp runs facts.authorize before stepUp.evaluateStepUp, returning 403 FORBIDDEN without burning passkey challenge', async () => {
    const db = new Database(':memory:');
    try {
      const stepUp = new StepUpService(db);
      const key = makeEd25519KeyPair();
      stepUp.registerCredential({
        credentialId: 'cred-authz',
        publicKeyCoseBase64Url: key.coseB64,
        label: 'Authz Test Key',
      });

      let dispatchCalls = 0;
      let denyAdmin = true;
      const seenAuthzPaths: string[] = [];

      const wrapped = wrapDispatchWithStepUp(
        async () => {
          dispatchCalls += 1;
          return { status: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode('{"ok":true}') };
        },
        {
          relayEnabled: () => true,
          requireStepUp: () => true,
          rendezvousId: () => 'rid_test',
          relayCodeAdmits: (code) => code === 'valid-relay-code',
          expectedOrigin: () => 'https://goodvibes.example',
          expectedRpId: () => 'goodvibes.example',
        },
        stepUp,
        {
          methodFacts: () => ({ riskClass: 'admin' }),
          principalId: () => 'dev_non_admin',
          authorize: (req) => {
            seenAuthzPaths.push(`${req.method} ${req.path}`);
            return denyAdmin ? 'Paired device lacks admin scope' : null;
          },
        },
      );

      const rpcBody = new TextEncoder().encode(JSON.stringify({
        method: 'remote.revokeDevice',
        params: { deviceId: 'dev_other' },
      }));

      // 1. Without assertion header, unauthorized caller gets 403 FORBIDDEN (NOT 428 STEP_UP_REQUIRED)
      const resNoHeader = await wrapped({
        method: 'POST',
        path: '/api/rpc',
        headers: { [RELAY_VIA_HEADER]: '1', [RELAY_CODE_HEADER]: 'valid-relay-code' },
        body: rpcBody,
        signal: new AbortController().signal,
      });
      expect(resNoHeader.status).toBe(403);
      expect(JSON.parse(new TextDecoder().decode(resNoHeader.body))).toEqual({
        error: { code: 'FORBIDDEN', message: 'Paired device lacks admin scope', status: 403 },
      });
      expect(dispatchCalls).toBe(0);
      expect(seenAuthzPaths).toEqual(['POST /api/rpc/remote.revokeDevice']);

      // 2. Even WITH a valid signed step-up assertion, unauthorized caller STILL gets 403 AND the challenge is NOT burned!
      const chal = stepUp.mintChallenge({
        method: 'POST',
        path: '/api/rpc/remote.revokeDevice',
        principalId: 'dev_non_admin',
        rendezvousId: 'rid_test',
      });
      const assertion = makeEd25519Assertion({
        credentialId: 'cred-authz',
        challenge: chal.challenge,
        origin: 'https://goodvibes.example',
        rpId: 'goodvibes.example',
        signCount: 1,
        privateKey: key.privateKey,
      });
      const assertionHeader = encodeStepUpAssertionHeader(assertion);

      const resWithHeader = await wrapped({
        method: 'POST',
        path: '/api/rpc',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: 'valid-relay-code',
          [STEP_UP_ASSERTION_HEADER]: assertionHeader,
        },
        body: rpcBody,
        signal: new AbortController().signal,
      });
      expect(resWithHeader.status).toBe(403);
      expect(dispatchCalls).toBe(0);

      // 3. Inverse check: once authorize returns null, the UNBURNED challenge + assertion succeeds with 200!
      denyAdmin = false;
      const resAuthorized = await wrapped({
        method: 'POST',
        path: '/api/rpc',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: 'valid-relay-code',
          [STEP_UP_ASSERTION_HEADER]: assertionHeader,
        },
        body: rpcBody,
        signal: new AbortController().signal,
      });
      expect(resAuthorized.status).toBe(200);
      expect(dispatchCalls).toBe(1);

      // 4. Without assertion once authorized, step-up still returns 428 STEP_UP_REQUIRED
      const resStepUp = await wrapped({
        method: 'POST',
        path: '/api/rpc',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: 'valid-relay-code',
        },
        body: rpcBody,
        signal: new AbortController().signal,
      });
      expect(resStepUp.status).toBe(428);
    } finally {
      db.close();
    }
  });
});
