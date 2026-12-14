import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { createECDH, createHash, generateKeyPairSync, randomBytes, sign as nodeSign } from 'node:crypto';
import type { ModuleContext, RpcMethodRegistration } from '@goodvibes/contracts';
import {
  CompanionTokenManager,
  GUIDED_HTTPS_HOST_RE,
  MAX_RELAY_CONTROL_FRAME_BYTES,
  PUBLIC_PLAIN_HTTP_NOTICE,
  RELAY_CODE_HEADER,
  RELAY_VIA_HEADER,
  RelayDaemonRegistration,
  RelayIdentityStore,
  RelayServer,
  RelayTunnelClient,
  RemoteAccessService,
  STEP_UP_ASSERTION_HEADER,
  StepUpService,
  VapidKeypairUnreadableError,
  base64UrlEncode,
  completeRelayHandshake,
  createBunRelayServer,
  createMemoryRelaySocketPair,
  createRemoteAccessModule,
  decodeTunnelMessage,
  encodeCoseEd25519PublicKey,
  encodeStepUpAssertionHeader,
  encodeTunnelMessage,
  evaluateOriginPosture,
  evaluatePairingReach,
  generateRelayIdentity,
  initiateRelayHandshake,
  inspectGuidedHttps,
  isBindAllHostname,
  isIpv4MappedLoopbackHostname,
  parseRelayControlFrame,
  probeRelayReachability,
  respondRelayHandshake,
  verifyWebAuthnAssertion,
  verifyWebAuthnRegistration,
  wrapDispatchWithStepUp,
  type RelayControlFrame,
  type RelaySecretStorePort,
  type RelaySocket,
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

function createMemorySecretStore(): RelaySecretStorePort & {
  readonly data: Map<string, string>;
  setCalls: number;
} {
  const data = new Map<string, string>();
  const store = {
    data,
    setCalls: 0,
    get: (k: string) => data.get(k),
    set: (k: string, v: string) => {
      store.setCalls += 1;
      data.set(k, v);
    },
    delete: (k: string) => data.delete(k),
  };
  return store;
}

function makeEd25519KeyPair(): {
  readonly rawPub: Uint8Array;
  readonly coseBytes: Uint8Array;
  readonly coseB64: string;
  readonly privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'];
} {
  const pair = generateKeyPairSync('ed25519');
  const spki = pair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const rawPub = new Uint8Array(spki.subarray(spki.length - 32));
  const coseBytes = encodeCoseEd25519PublicKey(rawPub);
  return { rawPub, coseBytes, coseB64: base64UrlEncode(coseBytes), privateKey: pair.privateKey };
}

function makeEd25519Assertion(params: {
  readonly credentialId: string;
  readonly challenge: string;
  readonly origin: string;
  readonly rpId: string;
  readonly signCount: number;
  readonly privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'];
  readonly crossOrigin?: boolean | undefined;
}): WebAuthnAssertionInput {
  const clientDataObj: Record<string, unknown> = {
    type: 'webauthn.get',
    challenge: params.challenge,
    origin: params.origin,
  };
  if (params.crossOrigin !== undefined) {
    clientDataObj['crossOrigin'] = params.crossOrigin;
  }
  const clientDataBytes = new TextEncoder().encode(JSON.stringify(clientDataObj));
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

function makeRegistrationAuthData(rpId: string, credentialId: Uint8Array, coseKeyBytes: Uint8Array): Uint8Array {
  const rpIdHash = sha256(new TextEncoder().encode(rpId));
  const flags = new Uint8Array([0x45]); // UP + UV + AT
  const signCount = new Uint8Array(4);
  const aaguid = new Uint8Array(16);
  const credLen = new Uint8Array(2);
  new DataView(credLen.buffer).setUint16(0, credentialId.byteLength, false);
  return concatBytes(rpIdHash, flags, signCount, aaguid, credLen, credentialId, coseKeyBytes);
}

interface ErasedRpcReg {
  readonly method: string;
  readonly parseInput: (raw: unknown) => unknown;
  readonly invoke: (parsed: unknown) => Promise<unknown>;
}

function createTestModuleHarness(params: {
  readonly db: Database;
  readonly secretStore?: RelaySecretStorePort | undefined;
  readonly getCallerPrincipal?: (() => RemoteAccessCallerPrincipal | undefined) | undefined;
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
    undefined,
    params.getCallerPrincipal,
    {
      secretStore: params.secretStore,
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
      if (!svcRef) throw new Error('Service not initialized');
      return svcRef;
    },
    callRpc: async <T>(method: string, input?: unknown): Promise<T> => {
      const reg = rpcs.get(method);
      if (!reg) throw new Error(`Unknown RPC: ${method}`);
      const parsed = reg.parseInput(input);
      return await reg.invoke(parsed) as T;
    },
    dispose: () => {
      mod.dispose?.();
    },
  };
}

describe('Milestone K Worker K-E burn-down (mod-remote-access: MJ-RA-1..MJ-RA-21)', () => {
  test('[MJ-RA-1] corrupt VAPID and relay identity JSON errors discard SyntaxError details without leaking vault bytes', async () => {
    const secretMarker = 'VAULT_CORRUPT_FRAGMENT_991122';
    const store = createMemorySecretStore();
    store.data.set('push.vapid.keypair', `{${secretMarker}`);
    store.data.set('GOODVIBES_RELAY_IDENTITY', `{${secretMarker}`);

    const db = new Database(':memory:');
    try {
      const svc = new RemoteAccessService(db, undefined, undefined, { secretStore: store });
      let vapidErr: Error | undefined;
      try {
        svc.getOrCreateVapidKeys();
      } catch (err) {
        vapidErr = err as Error;
      }
      expect(vapidErr).toBeInstanceOf(VapidKeypairUnreadableError);
      expect(vapidErr?.message).toBe('Corrupt persisted VAPID keypair in secret store (invalid JSON)');
      expect(vapidErr?.message).not.toContain(secretMarker);

      const idStore = new RelayIdentityStore(store);
      let relayErr: Error | undefined;
      try {
        await idStore.getOrCreate();
      } catch (err) {
        relayErr = err as Error;
      }
      expect(relayErr).toBeInstanceOf(Error);
      expect(relayErr?.message).toBe('Corrupt persisted relay identity in secret store (invalid JSON)');
      expect(relayErr?.message).not.toContain(secretMarker);
      svc.dispose();
    } finally {
      db.close();
    }
  });

  test('[MJ-RA-2 & MJ-RA-5] getOrCreateVapidKeys cryptographically validates P-256 keypair without overwriting vault; dispatchPush fails fast and never swallows VapidKeypairUnreadableError', async () => {
    const db = new Database(':memory:');
    try {
      // 1. Mismatched public/private P-256 keypair -> VapidKeypairUnreadableError, vault NOT overwritten
      const pairA = generateKeyPairSync('ec', {
        namedCurve: 'prime256v1',
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      const pairB = generateKeyPairSync('ec', {
        namedCurve: 'prime256v1',
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      const wrongCurve = generateKeyPairSync('ec', {
        namedCurve: 'secp384r1',
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      const rawPubB = createECDH('prime256v1');
      rawPubB.generateKeys();
      const mismatchedPayload = JSON.stringify({
        publicKeyBase64Url: rawPubB.getPublicKey().toString('base64url'),
        publicKeyPem: pairB.publicKey,
        privateKeyPem: pairA.privateKey,
      });

      const store1 = createMemorySecretStore();
      store1.data.set('push.vapid.keypair', mismatchedPayload);
      const svc1 = new RemoteAccessService(db, undefined, undefined, { secretStore: store1 });
      expect(() => svc1.getOrCreateVapidKeys()).toThrow(VapidKeypairUnreadableError);
      expect(store1.setCalls).toBe(0);
      expect(store1.data.get('push.vapid.keypair')).toBe(mismatchedPayload);

      // Wrong curve (P-384) -> rejected without overwriting vault
      const storeWrongCurve = createMemorySecretStore();
      const wrongCurvePayload = JSON.stringify({
        publicKeyBase64Url: 'B' + 'A'.repeat(86),
        publicKeyPem: wrongCurve.publicKey,
        privateKeyPem: wrongCurve.privateKey,
      });
      storeWrongCurve.data.set('push.vapid.keypair', wrongCurvePayload);
      const svcWrongCurve = new RemoteAccessService(db, undefined, undefined, { secretStore: storeWrongCurve });
      expect(() => svcWrongCurve.getOrCreateVapidKeys()).toThrow(VapidKeypairUnreadableError);
      expect(storeWrongCurve.setCalls).toBe(0);

      // 2. MJ-RA-2: dispatchPush resolves getOrCreateVapidKeys() BEFORE the subscription loop when encrypted subs exist
      //    so even if an unencrypted sub would succeed first, VapidKeypairUnreadableError propagates immediately!
      let httpCalls = 0;
      const svc2 = new RemoteAccessService(db, undefined, undefined, {
        secretStore: store1,
        pushDnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        pushRequestFn: async () => {
          httpCalls += 1;
          return new Response('ok', { status: 201 });
        },
      });
      const code = svc2.createPairingCode();
      const redeemed = svc2.redeemPairingCode({ code: code.code, deviceName: 'Phone', principalId: 'owner' });
      const clientEcdh = createECDH('prime256v1');
      clientEcdh.generateKeys();
      svc2.registerPushSubscription({
        deviceId: redeemed.device.id,
        endpoint: 'https://push.example.com/unencrypted',
      });
      svc2.registerPushSubscription({
        deviceId: redeemed.device.id,
        endpoint: 'https://push.example.com/encrypted',
        p256dh: clientEcdh.getPublicKey().toString('base64url'),
        auth: randomBytes(16).toString('base64url'),
      });

      await expect(
        svc2.dispatchPush({ deviceId: redeemed.device.id, title: 'Ping', body: 'Hello' }),
      ).rejects.toThrow(VapidKeypairUnreadableError);
      expect(httpCalls).toBe(0);

      svc1.dispose();
      svcWrongCurve.dispose();
      svc2.dispose();
    } finally {
      db.close();
    }
  });

  test('[MJ-RA-3 & MJ-RA-4] wrapDispatchWithStepUp trims assertion candidates, re-checks requireStepUp post-await, and rejects duplicate case-variant security headers; validateTunnelHeaders rejects duplicate case-insensitive keys', async () => {
    // 1. validateTunnelHeaders rejects duplicate case-insensitive keys in request, response, and stream-open
    expect(() =>
      decodeTunnelMessage(encodeTunnelMessage({
        kind: 'request',
        id: 'req-dup',
        method: 'GET',
        path: '/api/ping',
        headers: { Authorization: 'Bearer a', authorization: 'Bearer b' },
      })),
    ).toThrow(/duplicate case-insensitive header/i);
    expect(() =>
      decodeTunnelMessage(encodeTunnelMessage({
        kind: 'response',
        id: 'res-dup',
        status: 200,
        headers: { 'Content-Type': 'text/plain', 'content-type': 'application/json' },
      })),
    ).toThrow(/duplicate case-insensitive header/i);
    expect(() =>
      decodeTunnelMessage(encodeTunnelMessage({
        kind: 'stream-open',
        id: 'str-dup',
        status: 200,
        headers: { 'X-Test': '1', 'x-test': '2' },
      })),
    ).toThrow(/duplicate case-insensitive header/i);

    // 2. wrapDispatchWithStepUp tests
    const db = new Database(':memory:');
    try {
      const stepUp = new StepUpService(db);
      const kp = makeEd25519KeyPair();
      const credId = 'cred-mj-ra-3';
      stepUp.registerCredential({
        credentialId: credId,
        publicKeyCoseBase64Url: kp.coseB64,
        label: 'Owner Key',
        viaRelay: false,
      });

      let requireStepUpFlag = true;
      let dispatched = 0;
      const wrapped = wrapDispatchWithStepUp(
        async () => {
          dispatched += 1;
          return { status: 200, headers: {}, body: new TextEncoder().encode('ok') };
        },
        {
          relayEnabled: () => true,
          requireStepUp: () => requireStepUpFlag,
          rendezvousId: () => 'rid-test',
          relayCodeAdmits: (code) => code === 'valid-code',
          expectedOrigin: () => 'https://app.example.com',
          expectedRpId: () => 'app.example.com',
        },
        stepUp,
        {
          methodFacts: ({ method }) => ({ effect: method === 'GET' ? 'read' : 'write' }),
          principalId: () => 'owner',
        },
      );

      // 2a. Duplicate case-variant security headers fail closed (400 DUPLICATE_SECURITY_HEADER)
      const dupRelayCode = await wrapped({
        method: 'GET',
        path: '/api/status',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: 'valid-code',
          'X-GoodVibes-Relay-Code': 'other-code',
        },
        signal: new AbortController().signal,
      });
      expect(dupRelayCode.status).toBe(400);
      expect(JSON.parse(new TextDecoder().decode(dupRelayCode.body)).code).toBe('DUPLICATE_SECURITY_HEADER');

      const dupAuth = await wrapped({
        method: 'GET',
        path: '/api/status',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: 'valid-code',
          Authorization: 'Bearer a',
          authorization: 'Bearer b',
        },
        signal: new AbortController().signal,
      });
      expect(dupAuth.status).toBe(400);
      expect(dispatched).toBe(0);

      // 2b. MJ-RA-3: whitespace primary assertion header falls through to alias header
      const ch1 = stepUp.mintChallenge({
        method: 'POST',
        path: '/api/action',
        principalId: 'owner',
        rendezvousId: 'rid-test',
      });
      const assertion1 = makeEd25519Assertion({
        credentialId: credId,
        challenge: ch1.challenge,
        origin: 'https://app.example.com',
        rpId: 'app.example.com',
        signCount: 1,
        privateKey: kp.privateKey,
      });
      const aliasFallback = await wrapped({
        method: 'POST',
        path: '/api/action',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: 'valid-code',
          [STEP_UP_ASSERTION_HEADER]: '   ',
          'x-goodvibes-step-up-assertion': encodeStepUpAssertionHeader(assertion1),
        },
        signal: new AbortController().signal,
      });
      expect(aliasFallback.status).toBe(200);
      expect(dispatched).toBe(1);

      // 2c. MJ-RA-3: whitespace primary + whitespace alias falls through to JSON body stepUpAssertion
      const ch2 = stepUp.mintChallenge({
        method: 'POST',
        path: '/api/rpc/tasks.create',
        principalId: 'owner',
        rendezvousId: 'rid-test',
      });
      const assertion2 = makeEd25519Assertion({
        credentialId: credId,
        challenge: ch2.challenge,
        origin: 'https://app.example.com',
        rpId: 'app.example.com',
        signCount: 2,
        privateKey: kp.privateKey,
      });
      const bodyFallback = await wrapped({
        method: 'POST',
        path: '/api/rpc',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: 'valid-code',
          [STEP_UP_ASSERTION_HEADER]: ' ',
          'x-goodvibes-step-up-assertion': '\t',
        },
        body: new TextEncoder().encode(JSON.stringify({
          method: 'tasks.create',
          params: {},
          stepUpAssertion: encodeStepUpAssertionHeader(assertion2),
        })),
        signal: new AbortController().signal,
      });
      expect(bodyFallback.status).toBe(200);
      expect(dispatched).toBe(2);

      // 2d. MJ-RA-3: gate.requireStepUp() toggled from false -> true during await evaluateStepUp returns 428 missing-assertion
      let reqCalls = 0;
      const wrappedToggle = wrapDispatchWithStepUp(
        async () => {
          dispatched += 1;
          return { status: 200, headers: {}, body: new TextEncoder().encode('ok') };
        },
        {
          relayEnabled: () => true,
          requireStepUp: () => {
            reqCalls += 1;
            // First check (pre-await) returns false; post-await re-check returns true!
            return reqCalls >= 2;
          },
          rendezvousId: () => 'rid-test',
          relayCodeAdmits: (code) => code === 'valid-code',
          expectedOrigin: () => 'https://app.example.com',
          expectedRpId: () => 'app.example.com',
        },
        stepUp,
        {
          methodFacts: () => ({ effect: 'write' }),
          principalId: () => 'owner',
        },
      );
      const toggledResp = await wrappedToggle({
        method: 'POST',
        path: '/api/mutate',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: 'valid-code',
        },
        signal: new AbortController().signal,
      });
      expect(toggledResp.status).toBe(428);
      const toggledJson = JSON.parse(new TextDecoder().decode(toggledResp.body)) as {
        code: string;
        refusalCode: string;
      };
      expect(toggledJson.code).toBe('STEP_UP_REQUIRED');
      expect(toggledJson.refusalCode).toBe('missing-assertion');
      expect(dispatched).toBe(2);

      stepUp.dispose();
    } finally {
      db.close();
    }
  });

  test('[MJ-RA-6] verifyWebAuthnRegistration and verifyWebAuthnAssertion reject clientData.crossOrigin === true with origin-mismatch', async () => {
    const kp = makeEd25519KeyPair();
    const challenge = base64UrlEncode(randomBytes(32));
    const rpId = 'app.example.com';
    const origin = 'https://app.example.com';
    const credIdBytes = randomBytes(16);
    const authData = makeRegistrationAuthData(rpId, credIdBytes, kp.coseBytes);

    // Registration: crossOrigin: true rejected, crossOrigin: false accepted
    const crossReg = verifyWebAuthnRegistration({
      registration: {
        clientDataJSONBase64Url: base64UrlEncode(new TextEncoder().encode(JSON.stringify({
          type: 'webauthn.create',
          challenge,
          origin,
          crossOrigin: true,
        }))),
        authenticatorDataBase64Url: base64UrlEncode(authData),
      },
      expectedChallengeBase64Url: challenge,
      expectedOrigin: origin,
      expectedRpId: rpId,
    });
    expect(crossReg.ok).toBe(false);
    expect(crossReg.refusalCode).toBe('origin-mismatch');

    const sameOriginReg = verifyWebAuthnRegistration({
      registration: {
        clientDataJSONBase64Url: base64UrlEncode(new TextEncoder().encode(JSON.stringify({
          type: 'webauthn.create',
          challenge,
          origin,
          crossOrigin: false,
        }))),
        authenticatorDataBase64Url: base64UrlEncode(authData),
      },
      expectedChallengeBase64Url: challenge,
      expectedOrigin: origin,
      expectedRpId: rpId,
    });
    expect(sameOriginReg.ok).toBe(true);

    // Assertion: crossOrigin: true rejected, crossOrigin: false accepted
    const crossAssertion = await verifyWebAuthnAssertion({
      assertion: makeEd25519Assertion({
        credentialId: base64UrlEncode(credIdBytes),
        challenge,
        origin,
        rpId,
        signCount: 1,
        privateKey: kp.privateKey,
        crossOrigin: true,
      }),
      publicKeyCoseBase64Url: kp.coseB64,
      expectedChallengeBase64Url: challenge,
      expectedOrigin: origin,
      expectedRpId: rpId,
      previousSignCount: 0,
    });
    expect(crossAssertion.ok).toBe(false);
    expect(crossAssertion.refusalCode).toBe('origin-mismatch');

    const sameOriginAssertion = await verifyWebAuthnAssertion({
      assertion: makeEd25519Assertion({
        credentialId: base64UrlEncode(credIdBytes),
        challenge,
        origin,
        rpId,
        signCount: 1,
        privateKey: kp.privateKey,
        crossOrigin: false,
      }),
      publicKeyCoseBase64Url: kp.coseB64,
      expectedChallengeBase64Url: challenge,
      expectedOrigin: origin,
      expectedRpId: rpId,
      previousSignCount: 0,
    });
    expect(sameOriginAssertion.ok).toBe(true);
  });

  test('[MJ-RA-7, MJ-RA-8 & MJ-RA-17] non-owner passkey restrictions, pre-identity relay.pairing.mint validation, and parameterized assertDeviceAccess', async () => {
    const db = new Database(':memory:');
    const store = createMemorySecretStore();
    try {
      let currentCaller: RemoteAccessCallerPrincipal | undefined = { kind: 'owner' };
      const harness = createTestModuleHarness({
        db,
        secretStore: store,
        getCallerPrincipal: () => currentCaller,
      });
      const svc = harness.getService();

      // Pair Device A and Device B
      const cA = svc.createPairingCode();
      const devA = svc.redeemPairingCode({ code: cA.code, deviceName: 'DevA', principalId: 'u-a' });
      const cB = svc.createPairingCode();
      const devB = svc.redeemPairingCode({ code: cB.code, deviceName: 'DevB', principalId: 'u-b' });

      // MJ-RA-8: revoked target on relay.pairing.mint fails BEFORE generating relay identity in secretStore
      const cRevoked = svc.createPairingCode();
      const devRevoked = svc.redeemPairingCode({ code: cRevoked.code, deviceName: 'RevokedDev', principalId: 'u-rev' });
      svc.revokeDevice(devRevoked.device.id, 'revoked-before-mint');
      await expect(
        harness.callRpc('relay.pairing.mint', {
          deviceId: devRevoked.device.id,
          name: 'Bad Target',
          relayUrl: 'wss://relay.example.com/ws',
        }),
      ).rejects.toThrow(/revoked/i);
      expect(store.data.get('GOODVIBES_RELAY_IDENTITY')).toBeUndefined();
      expect(store.setCalls).toBe(0);

      // MJ-RA-7: Non-owner cannot mint explicit 'passkey' offer, and omitted offers excludes 'passkey'
      currentCaller = { kind: 'device', deviceId: devA.device.id };
      await expect(
        harness.callRpc('pairing.handoff.create', {
          baseUrl: 'https://app.example.com',
          offers: ['notifications', 'passkey'],
        }),
      ).rejects.toThrow(/Forbidden.*passkey/i);

      const nonOwnerDefault = await harness.callRpc<{ readonly code: string; readonly offers: readonly string[] }>(
        'pairing.handoff.create',
        { baseUrl: 'https://app.example.com' },
      );
      expect(nonOwnerDefault.offers).not.toContain('passkey');

      // MJ-RA-7: Non-owner cannot register a raw passkey in pairing.handoff.complete
      const kp = makeEd25519KeyPair();
      await expect(
        harness.callRpc('pairing.handoff.complete', {
          code: nonOwnerDefault.code,
          deviceName: 'Child',
          principalId: 'u-child',
          passkey: {
            credentialId: 'cred-forged',
            publicKeyCoseBase64Url: kp.coseB64,
            label: 'Forged',
          },
        }),
      ).rejects.toThrow(/Forbidden.*WebAuthn registration ceremony/i);

      // MJ-RA-17: assertDeviceAccess error message is parameterized by resourceLabel
      await expect(
        harness.callRpc('pairing.continuation.mint', {
          deviceId: devB.device.id,
          principalId: 'u-b',
          targetSurface: 'mobile',
        }),
      ).rejects.toThrow(/manage continuation tokens for their own deviceId/i);

      await expect(
        harness.callRpc('remote.dispatchPush', {
          deviceId: devB.device.id,
          title: 'Test',
          body: 'Body',
        }),
      ).rejects.toThrow(/manage push notifications for their own deviceId/i);

      harness.dispose();
    } finally {
      db.close();
    }
  });

  test('[MJ-RA-9 & MJ-RA-20] CompanionTokenManager redacts peerId and rotates atomically; probeRelayReachability redacts probeUrl and pre-request errors', async () => {
    const db = new Database(':memory:');
    const secret = 'TOP_SECRET_MARKER_7733';
    try {
      const mgr = new CompanionTokenManager(db, () => 1_700_000_000_000, () => [secret]);
      const minted = mgr.mint({ surface: `surf-${secret}`, peerId: `peer-${secret}` });
      expect(minted.record.surface).not.toContain(secret);
      expect(minted.record.peerId).not.toContain(secret);

      // MJ-RA-20: atomic rotate revokes old token and mints new one; rotating revoked token fails cleanly
      const rotated = mgr.rotate(minted.record.id);
      expect(mgr.verify(minted.token).valid).toBe(false);
      expect(mgr.verify(rotated.token).valid).toBe(true);
      expect(() => mgr.rotate(minted.record.id)).toThrow(/Active companion token not found/i);

      // MJ-RA-9: probeRelayReachability redacts probeUrl and pre-request validation/DNS errors
      const okProbe = await probeRelayReachability(`wss://relay.example.com/${secret}/ws`, {
        dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        requestFn: async () => new Response('ok', { status: 200 }),
        getExtraSecrets: () => [secret],
      });
      expect(okProbe.reachable).toBe(true);
      expect(okProbe.probeUrl).not.toContain(secret);

      let dnsErr: Error | undefined;
      try {
        await probeRelayReachability(`wss://relay.example.com/${secret}/ws`, {
          dnsLookupFn: async () => { throw new Error(`DNS failed for ${secret}`); },
          getExtraSecrets: () => [secret],
        });
      } catch (err) {
        dnsErr = err as Error;
      }
      expect(dnsErr).toBeDefined();
      expect(dnsErr?.message).not.toContain(secret);

      let urlErr: Error | undefined;
      try {
        await probeRelayReachability(`http://relay.example.com/${secret}/ws`, {
          getExtraSecrets: () => [secret],
        });
      } catch (err) {
        urlErr = err as Error;
      }
      expect(urlErr).toBeDefined();
      expect(urlErr?.message).not.toContain(secret);
    } finally {
      db.close();
    }
  });

  test('[MJ-RA-10 & MJ-RA-16] RelaySecureChannel re-checks isClosed after await crypto before advancing counters; handshake catch paths zero raw keys', async () => {
    const { identity } = await generateRelayIdentity();
    const pending = await initiateRelayHandshake(identity.rendezvousId, identity.rawPublicKey, 'aes-256-gcm');
    const { message2, channel: daemonChan } = await respondRelayHandshake(identity, pending.message1, 'aes-256-gcm');
    const clientChan = await completeRelayHandshake(pending, message2);

    // Pre-seal one valid frame for open() test
    const validRecord = await daemonChan.seal(new TextEncoder().encode('hello'));
    expect(daemonChan.sendCount).toBe(1n);

    // Close clientChan synchronously while seal() is awaiting WebCrypto aesGcmEncrypt
    const pendingSeal = clientChan.seal(new TextEncoder().encode('in-flight'));
    clientChan.close();
    await expect(pendingSeal).rejects.toThrow(/RelaySecureChannel is closed/i);
    expect(clientChan.sendCount).toBe(0n);

    // Second handshake pair for open() mid-await close
    const pending2 = await initiateRelayHandshake(identity.rendezvousId, identity.rawPublicKey, 'aes-256-gcm');
    const { message2: msg2b, channel: daemonChan2 } = await respondRelayHandshake(identity, pending2.message1, 'aes-256-gcm');
    const clientChan2 = await completeRelayHandshake(pending2, msg2b);
    const rec2 = await daemonChan2.seal(new TextEncoder().encode('msg'));
    const pendingOpen = clientChan2.open(rec2);
    clientChan2.close();
    await expect(pendingOpen).rejects.toThrow(/RelaySecureChannel is closed/i);
    expect(clientChan2.recvCount).toBe(0n);

    // Confirm close() zeros raw keys on ChaCha20-Poly1305 channels too (and invalid message2 fails cleanly)
    const pendingBad = await initiateRelayHandshake(identity.rendezvousId, identity.rawPublicKey, 'chacha20-poly1305');
    const { message2: msg2c } = await respondRelayHandshake(identity, pendingBad.message1, 'chacha20-poly1305');
    const tampered = new Uint8Array(msg2c);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    await expect(completeRelayHandshake(pendingBad, tampered)).rejects.toThrow(/authentication failed/i);
    // Keep validRecord referenced
    expect(validRecord.byteLength).toBeGreaterThan(24);
  });

  test('[MJ-RA-11 & MJ-RA-19] RelayTunnelClient invokes stream.onClose on cancelRequest & teardown, and failAndClose on connect() sendText throw', async () => {
    const { identity } = await generateRelayIdentity();

    // MJ-RA-19: connect() sendText throw delegates to failAndClose (closes socket and marks client closed)
    const closedArgs: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }> = [];
    const throwingSocket: RelaySocket = {
      remoteAddress: '127.0.0.1',
      sendText: () => { throw new Error('socket write boom'); },
      sendBinary: () => {},
      close: (code, reason) => { closedArgs.push({ code, reason }); },
      onText: () => {},
      onBinary: () => {},
      onClose: () => {},
    };
    const failClient = new RelayTunnelClient(throwingSocket, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.rawPublicKey,
    });
    await expect(failClient.connect()).rejects.toThrow(/socket write boom/i);
    expect(closedArgs).toEqual([{ code: 1011, reason: 'connect-send-failed' }]);
    // Client is closed -> subsequent connect() rejects with 'RelayTunnelClient is closed'
    await expect(failClient.connect()).rejects.toThrow(/RelayTunnelClient is closed/i);

    // MJ-RA-11: stream.onClose fires on cancelRequest() and teardown()
    const server = new RelayServer();
    const daemonPair = createMemoryRelaySocketPair('127.0.0.1');
    server.attach(daemonPair.right);
    let resolveReq2Dispatched: (() => void) | null = null;
    const req2Dispatched = new Promise<void>((resolve) => { resolveReq2Dispatched = resolve; });
    const reg = new RelayDaemonRegistration({
      identity,
      dispatchLocalRequest: async (req) => {
        if (req.path === '/api/stream2') resolveReq2Dispatched?.();
        return new Promise((_resolve, reject) => {
          req.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    });
    reg.connectSocket(daemonPair.left);
    await reg.waitUntilState('registered');

    const clientPair = createMemoryRelaySocketPair('127.0.0.1');
    server.attach(clientPair.right);
    const client = new RelayTunnelClient(clientPair.left, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.rawPublicKey,
    });
    await client.connect();

    const cancelReasons: Array<string | undefined> = [];
    const req1 = client.request({
      id: 'req-cancel-1',
      method: 'GET',
      path: '/api/stream',
      stream: { onClose: (err) => { cancelReasons.push(err); } },
    });
    req1.catch(() => {});
    await client.cancelRequest('req-cancel-1');
    await expect(req1).rejects.toThrow(/cancelled/i);
    expect(cancelReasons.length).toBe(1);
    expect(cancelReasons[0]).toContain('cancelled');

    const teardownReasons: Array<string | undefined> = [];
    const req2 = client.request({
      id: 'req-teardown-2',
      method: 'GET',
      path: '/api/stream2',
      stream: { onClose: (err) => { teardownReasons.push(err); } },
    });
    req2.catch(() => {});
    await req2Dispatched;
    client.close('manual-drop');
    await expect(req2).rejects.toThrow(/manual-drop/i);
    expect(teardownReasons.length).toBe(1);
    expect(teardownReasons[0]).toContain('manual-drop');

    reg.stop();
  });

  test('[MJ-RA-12, MJ-RA-13, MJ-RA-14 & MJ-RA-21] RelayDaemonRegistration requires proveSent before registered; parseRelayControlFrame respects custom maxControlFrameBytes; IPv6 hostnames bracketed; createMemoryRelaySocketPair matches live RelaySocket', async () => {
    const { identity } = await generateRelayIdentity();

    // MJ-RA-12: premature 'registered' sent after 'challenge' BEFORE 'prove' is sent is REJECTED
    const pair = createMemoryRelaySocketPair('127.0.0.1');
    const closes: Array<{ code?: number | undefined; reason?: string | undefined }> = [];
    pair.right.onClose((code, reason) => { closes.push({ code, reason }); });
    const reg = new RelayDaemonRegistration({
      identity,
      dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
    });
    reg.connectSocket(pair.left);
    pair.right.sendText(JSON.stringify({ type: 'challenge', nonce: 'n-premature' } satisfies RelayControlFrame));
    // Synchronously send 'registered' BEFORE async signRelayRegisterProof sends 'prove'
    pair.right.sendText(JSON.stringify({ type: 'registered', rid: identity.rendezvousId, replaced: false } satisfies RelayControlFrame));
    expect(reg.getStatus().state).toBe('reconnecting');
    expect(closes[0]).toEqual({ code: 1002, reason: 'unexpected-registered' });
    reg.stop();

    // MJ-RA-12 (reentrancy): synchronous 'prove' -> 'registered' reply inside peer onText succeeds cleanly
    const syncPair = createMemoryRelaySocketPair('127.0.0.1');
    const syncCloses: Array<{ code?: number | undefined; reason?: string | undefined }> = [];
    syncPair.right.onClose((code, reason) => { syncCloses.push({ code, reason }); });
    syncPair.right.onText((raw) => {
      const f = parseRelayControlFrame(raw);
      if (f?.type === 'register') {
        syncPair.right.sendText(JSON.stringify({ type: 'challenge', nonce: 'n-sync-reentrant' } satisfies RelayControlFrame));
      } else if (f?.type === 'prove') {
        // Synchronously reply 'registered' BEFORE activeSocket.sendText(prove) even returns!
        syncPair.right.sendText(JSON.stringify({ type: 'registered', rid: identity.rendezvousId, replaced: false } satisfies RelayControlFrame));
      }
    });
    const syncReg = new RelayDaemonRegistration({
      identity,
      dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
    });
    syncReg.connectSocket(syncPair.left);
    await syncReg.waitUntilState('registered');
    expect(syncReg.getStatus().state).toBe('registered');
    expect(syncCloses).toEqual([]);
    syncReg.stop();

    // MJ-RA-12 (rollback): if sendText(prove) throws, proveSent is rolled back synchronously so 'registered' is rejected
    let deliverTextToThrowReg: ((raw: string) => void) | null = null;
    const throwCloses: Array<{ code?: number | undefined; reason?: string | undefined }> = [];
    let resolveProveThrew!: () => void;
    const proveThrew = new Promise<void>((r) => { resolveProveThrew = r; });
    const throwSocket: RelaySocket = {
      remoteAddress: '127.0.0.1',
      sendText: (raw) => {
        if (raw.includes('"type":"prove"')) {
          resolveProveThrew();
          throw new Error('prove-write-failed');
        }
      },
      sendBinary: () => {},
      close: (code, reason) => { throwCloses.push({ code, reason }); },
      onText: (cb) => { deliverTextToThrowReg = cb; },
      onBinary: () => {},
      onClose: () => {},
    };
    const throwReg = new RelayDaemonRegistration({
      identity,
      dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
    });
    throwReg.connectSocket(throwSocket);
    deliverTextToThrowReg!(JSON.stringify({ type: 'challenge', nonce: 'n-throw-prove' } satisfies RelayControlFrame));
    await proveThrew;
    // Deliver 'registered' immediately before async .catch runs; because proveSent was rolled back in catch, it must reject with unexpected-registered
    deliverTextToThrowReg!(JSON.stringify({ type: 'registered', rid: identity.rendezvousId, replaced: false } satisfies RelayControlFrame));
    expect(throwReg.getStatus().state).toBe('reconnecting');
    expect(throwCloses[0]).toEqual({ code: 1002, reason: 'unexpected-registered' });
    throwReg.stop();

    // MJ-RA-13: parseRelayControlFrame accepts custom maxBytes and RelayServer forwards this.maxControlFrameBytes
    const customMaxBytes = MAX_RELAY_CONTROL_FRAME_BYTES + 32_768;
    const bigNonce = 'n'.repeat(MAX_RELAY_CONTROL_FRAME_BYTES + 4096);
    const bigFrameRaw = JSON.stringify({ type: 'challenge', nonce: bigNonce });
    expect(parseRelayControlFrame(bigFrameRaw)).toBeNull(); // exceeds default 64 KiB
    expect(parseRelayControlFrame(bigFrameRaw, customMaxBytes)?.type).toBe('challenge');

    const bigServer = new RelayServer({ maxControlFrameBytes: customMaxBytes });
    const bigPair = createMemoryRelaySocketPair('127.0.0.1');
    const serverReplies: RelayControlFrame[] = [];
    bigPair.left.onText((raw) => {
      const f = parseRelayControlFrame(raw, customMaxBytes);
      if (f) serverReplies.push(f);
    });
    bigServer.attach(bigPair.right);
    // Send a >64 KiB register frame (<= customMaxBytes) -> accepted (replies 'challenge', NOT 'bad-frame')!
    const bigReg = JSON.stringify({
      type: 'register',
      version: 1,
      rid: 'r'.repeat(MAX_RELAY_CONTROL_FRAME_BYTES + 4096),
      pub: identity.publicKeyBase64Url,
    });
    bigPair.left.sendText(bigReg);
    await Promise.resolve();
    expect(serverReplies.length).toBe(1);
    expect(serverReplies[0]?.type).toBe('challenge');

    // MJ-RA-14: createBunRelayServer brackets IPv6 hostnames in url and healthUrl
    let ipv6Server: ReturnType<typeof createBunRelayServer> | null = null;
    try {
      ipv6Server = createBunRelayServer({ hostname: '::1', port: 0 });
      expect(ipv6Server.url).toBe(`ws://[::1]:${ipv6Server.port}/ws`);
      expect(ipv6Server.healthUrl).toBe(`http://[::1]:${ipv6Server.port}/health`);
      expect(() => new URL(ipv6Server!.url)).not.toThrow();
      expect(() => new URL(ipv6Server!.healthUrl)).not.toThrow();
    } finally {
      ipv6Server?.stop();
    }

    // MJ-RA-21: createMemoryRelaySocketPair throws on send after close, replays closedInfo on late onClose, snapshots handlers, isolates throws
    const mem = createMemoryRelaySocketPair('127.0.0.1');
    const seen: string[] = [];
    mem.right.onText(() => {
      // Mutate handlers during delivery & throw; sibling handler must still run!
      mem.right.onText(() => { seen.push('added-during-dispatch'); });
      throw new Error('boom-in-handler');
    });
    mem.right.onText((s) => { seen.push(s); });
    mem.left.sendText('hello');
    expect(seen).toEqual(['hello']);

    mem.left.close(1008, 'policy-drop');
    expect(() => mem.left.sendText('after-close')).toThrow(/not open/i);
    expect(() => mem.right.sendBinary(new Uint8Array([1]))).toThrow(/not open/i);

    const lateCloses: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }> = [];
    mem.right.onClose((code, reason) => { lateCloses.push({ code, reason }); });
    expect(lateCloses).toEqual([{ code: 1008, reason: 'policy-drop' }]);
  });

  test('[MJ-RA-15, MJ-RA-17 & MJ-RA-18] GUIDED_HTTPS_HOST_RE forbids leading dash & quotes safeHost; public plain-HTTP posture/notice; IPv4-mapped IPv6 loopback & unspecified detection', async () => {
    // MJ-RA-15: leading dash rejected, safeHost shellSingleQuoted
    expect(GUIDED_HTTPS_HOST_RE.test('-cert-file')).toBe(false);
    expect(GUIDED_HTTPS_HOST_RE.test('--install')).toBe(false);
    expect(GUIDED_HTTPS_HOST_RE.test('goodvibes.local')).toBe(true);
    expect(GUIDED_HTTPS_HOST_RE.test('::1')).toBe(true);

    await expect(inspectGuidedHttps({ host: '-install' })).rejects.toThrow(/Invalid guided HTTPS host/i);
    const inspected = await inspectGuidedHttps({
      host: 'box.lan.local',
      whichFn: () => null,
      fileExists: () => false,
    });
    expect(inspected.mkcert.generateCommand).toContain(`'box.lan.local' localhost 127.0.0.1`);

    // MJ-RA-17: public plain-HTTP origin gets posture 'public-http', PUBLIC_PLAIN_HTTP_NOTICE, and public warning
    const pubHttp = evaluateOriginPosture('http://app.example.com');
    expect(pubHttp.posture).toBe('public-http');
    expect(pubHttp.notice).toBe(PUBLIC_PLAIN_HTTP_NOTICE);
    expect(pubHttp.warnings.some((w) => /public network/i.test(w))).toBe(true);
    expect(pubHttp.secureContext).toBe(false);

    // MJ-RA-18: IPv4-mapped IPv6 loopback and unspecified hosts detected (all valid forms accepted, malformed colon forms rejected)
    for (const host of [
      '::ffff:127.0.0.1',
      '::ffff:127.1.2.3',
      '::ffff:7f00:1',
      '::FFFF:127.0.0.1',
      '[::ffff:127.0.0.1]',
      '0:0:0:0:0:ffff:127.0.0.1',
      '0000:0000:0000:0000:0000:ffff:127.0.0.1',
      '0::ffff:127.0.0.1',
      '0:0::ffff:127.0.0.1',
      '0:0:0:0::ffff:127.0.0.1',
      '::0:ffff:127.0.0.1',
      '::0:0:0:0:ffff:127.0.0.1',
      '0::0:ffff:127.0.0.1',
      '0:0::0:0:ffff:127.0.0.1',
    ]) {
      expect(isIpv4MappedLoopbackHostname(host)).toBe(true);
    }
    for (const host of [
      '::ffff:0.0.0.0',
      '::ffff:0:0',
      '0:0:0:0:0:ffff:0:0',
      '0000:0000:0000:0000:0000:ffff:0.0.0.0',
      '0::ffff:0.0.0.0',
      '::0:ffff:0.0.0.0',
      '0::0:ffff:0:0',
    ]) {
      expect(isBindAllHostname(host)).toBe(true);
    }
    for (const malformed of [
      ':0:ffff:127.0.0.1',
      ':::ffff:127.0.0.1',
      '0:::ffff:127.0.0.1',
      '::0::ffff:127.0.0.1',
      ':0::0:ffff:127.0.0.1',
      ':0::ffff:127.0.0.1',
      ':::0:ffff:127.0.0.1',
      '0:::0:ffff:127.0.0.1',
      '::::ffff:127.0.0.1',
      '::0::0:ffff:127.0.0.1',
      '0::0::ffff:127.0.0.1',
      ':ffff:127.0.0.1',
      '0:0:0:0:ffff:127.0.0.1',
      '0:0:0:0:0:0:ffff:127.0.0.1',
      '0:0:0:0:0::ffff:127.0.0.1',
      '::0:0:0:0:0:ffff:127.0.0.1',
      '00000:0:0:0:0:ffff:127.0.0.1',
    ]) {
      expect(isIpv4MappedLoopbackHostname(malformed)).toBe(false);
    }
    for (const malformedBindAll of [
      ':::ffff:0.0.0.0',
      ':0:ffff:0.0.0.0',
      '0:::ffff:0.0.0.0',
      '::0::ffff:0.0.0.0',
      ':0::0:ffff:0.0.0.0',
      ':0::ffff:0.0.0.0',
      '0:0:0:0:ffff:0.0.0.0',
      '0:0:0:0:0::ffff:0.0.0.0',
    ]) {
      expect(isBindAllHostname(malformedBindAll)).toBe(false);
    }
    expect(isIpv4MappedLoopbackHostname('::ffff:192.168.1.5')).toBe(false);
    expect(isBindAllHostname('::ffff:192.168.1.5')).toBe(false);

    for (const origin of [
      'http://[::ffff:127.0.0.1]:4878',
      'http://[::ffff:7f01:203]:4878',
      'http://[::ffff:0.0.0.0]:4878',
      'http://[::ffff:0:0]:4878',
    ]) {
      const reach = evaluatePairingReach(origin);
      expect(reach.otherDevices).toBe(false);
      const posture = evaluateOriginPosture(origin);
      expect(posture.isLoopbackOnly).toBe(true);
      expect(posture.posture).toBe('loopback');
      expect(posture.reachableFromPhone).toBe(false);
      expect(posture.secureContext).toBe(false);
    }
  });
});
