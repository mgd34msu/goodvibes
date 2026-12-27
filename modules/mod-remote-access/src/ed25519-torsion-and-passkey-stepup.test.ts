import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { createECDH, createHash, generateKeyPairSync, randomBytes, sign as nodeSign, type KeyObject } from 'node:crypto';
import type { ModuleContext, RpcMethodRegistration } from '@goodvibes/contracts';
import {
  PUSH_MAX_PLAINTEXT_BYTES,
  RELAY_CODE_HEADER,
  RELAY_VIA_HEADER,
  RelayCodeStore,
  RelayDaemonRegistration,
  RelayServer,
  RelayTunnelClient,
  RemoteAccessService,
  StepUpService,
  base64UrlDecode,
  base64UrlEncode,
  buildPairingHandoffUrl,
  createMemoryRelaySocketPair,
  createRemoteAccessModule,
  decodeCosePublicKey,
  decodeTunnelMessage,
  encodeCoseEd25519PublicKey,
  encodeStepUpAssertionHeader,
  encodeTunnelMessage,
  encryptWebPushPayload,
  evaluateOriginPosture,
  evaluatePairingReach,
  generateRelayIdentity,
  isRelayTunneledRequest,
  validateHttpBaseUrl,
  verifyWebAuthnAssertion,
  verifyWebAuthnRegistration,
  wrapDispatchWithStepUp,
  type RelayIdentityKeyPair,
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

function bigIntToLittleEndian32(val: bigint, signBit: boolean): Uint8Array {
  const out = new Uint8Array(32);
  let cur = val;
  for (let i = 0; i < 32; i += 1) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  if (signBit) out[31] = (out[31]! & 0x7f) | 0x80;
  else out[31] = out[31]! & 0x7f;
  return out;
}

function makeEd25519KeyPair(): { readonly rawPub: Uint8Array; readonly coseB64: string; readonly privateKey: KeyObject } {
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
  readonly privateKey: KeyObject;
  readonly overrideSignature?: Uint8Array | undefined;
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
  const sig = params.overrideSignature ?? new Uint8Array(nodeSign(null, Buffer.from(signedPayload), params.privateKey));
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
  readonly getCallerPrincipal?: (() => RemoteAccessCallerPrincipal | undefined) | undefined;
  readonly resolveWebAuthnPolicy?: (() => { readonly rpId: string; readonly expectedOrigins: readonly string[] }) | undefined;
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
      resolveWebAuthnPolicy: params.resolveWebAuthnPolicy,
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

describe('mod-remote-access', () => {
  test('rejects all 4 Ed25519 order-8 torsion points in decodeCosePublicKey and low-order R in verifyWebAuthnAssertion', async () => {
    const ED25519_P = (1n << 255n) - 19n;
    const ED25519_ORDER8_Y = 55188659117513257062467267217118295137698188065244968500265048394206261417927n;
    const torsionYs = [0n, 1n, ED25519_P - 1n, ED25519_ORDER8_Y, ED25519_P - ED25519_ORDER8_Y];

    for (const y of torsionYs) {
      for (const signBit of [false, true]) {
        const pt = bigIntToLittleEndian32(y, signBit);
        const cose = encodeCoseEd25519PublicKey(pt);
        const decoded = decodeCosePublicKey(cose);
        expect(decoded.ok).toBe(false);
        if (!decoded.ok) {
          expect(decoded.code).toBe('malformed-cose-key');
        }
      }
    }

    // Valid Ed25519 key still decodes and verifies cleanly
    const validKey = makeEd25519KeyPair();
    expect(decodeCosePublicKey(base64UrlDecode(validKey.coseB64)).ok).toBe(true);

    // Defense-in-depth: signature whose R component is an order-8 torsion point is rejected as malformed-signature
    const challenge = base64UrlEncode(randomBytes(32));
    const order8R = bigIntToLittleEndian32(ED25519_ORDER8_Y, false);
    const badSig = new Uint8Array(64);
    badSig.set(order8R, 0);
    const badAssertion = makeEd25519Assertion({
      credentialId: 'cred-ed-1',
      challenge,
      origin: 'https://goodvibes.example',
      rpId: 'goodvibes.example',
      signCount: 1,
      privateKey: validKey.privateKey,
      overrideSignature: badSig,
    });
    const res = await verifyWebAuthnAssertion({
      assertion: badAssertion,
      publicKeyCoseBase64Url: validKey.coseB64,
      expectedChallengeBase64Url: challenge,
      expectedOrigin: 'https://goodvibes.example',
      expectedRpId: 'goodvibes.example',
      previousSignCount: 0,
    });
    expect(res.ok).toBe(false);
    expect(res.refusalCode).toBe('malformed-signature');

    // Valid signature passes
    const goodAssertion = makeEd25519Assertion({
      credentialId: 'cred-ed-1',
      challenge,
      origin: 'https://goodvibes.example',
      rpId: 'goodvibes.example',
      signCount: 1,
      privateKey: validKey.privateKey,
    });
    const goodRes = await verifyWebAuthnAssertion({
      assertion: goodAssertion,
      publicKeyCoseBase64Url: validKey.coseB64,
      expectedChallengeBase64Url: challenge,
      expectedOrigin: 'https://goodvibes.example',
      expectedRpId: 'goodvibes.example',
      previousSignCount: 0,
    });
    expect(goodRes.ok).toBe(true);
  });

  test('StepUpService.evaluateStepUp blocks synced-passkey signCount=0 clone-regression TOCTOU', async () => {
    const db = new Database(':memory:');
    try {
      const stepUp = new StepUpService(db);
      const key = makeEd25519KeyPair();
      stepUp.registerCredential({
        credentialId: 'cred-sync-race',
        publicKeyCoseBase64Url: key.coseB64,
        label: 'Synced Passkey',
        initialSignCount: 0,
      });

      const binding = { method: 'POST', path: '/api/sessions/s1', principalId: 'owner' };
      const chA = stepUp.mintChallenge(binding);
      const chB = stepUp.mintChallenge(binding);

      // Assertion A has signCount=0 (would enter the else branch when initial DB sign_count was 0).
      // Assertion B has signCount=5 (advances DB sign_count to 5 concurrently).
      const assertionA = makeEd25519Assertion({
        credentialId: 'cred-sync-race',
        challenge: chA.challenge,
        origin: 'https://goodvibes.example',
        rpId: 'goodvibes.example',
        signCount: 0,
        privateKey: key.privateKey,
      });
      const assertionB = makeEd25519Assertion({
        credentialId: 'cred-sync-race',
        challenge: chB.challenge,
        origin: 'https://goodvibes.example',
        rpId: 'goodvibes.example',
        signCount: 5,
        privateKey: key.privateKey,
      });

      // Launch both concurrently so both read cred.signCount === 0 before the async verifyWebAuthnAssertion yield;
      // B advances DB sign_count -> 5, and A's post-verify re-read MUST detect current.sign_count > 0!
      const [resB, resA] = await Promise.all([
        stepUp.evaluateStepUp({
          viaRelay: true,
          requireStepUp: true,
          binding,
          expectedOrigin: 'https://goodvibes.example',
          expectedRpId: 'goodvibes.example',
          assertionHeader: encodeStepUpAssertionHeader(assertionB),
        }),
        stepUp.evaluateStepUp({
          viaRelay: true,
          requireStepUp: true,
          binding,
          expectedOrigin: 'https://goodvibes.example',
          expectedRpId: 'goodvibes.example',
          assertionHeader: encodeStepUpAssertionHeader(assertionA),
        }),
      ]);

      // Either B finished first (A rejected with sign-count-regression) or A finished first before B ran;
      // deterministically simulate the exact TOCTOU window by advancing DB sign_count right before A's post-verify check too:
      expect(resB.allowed).toBe(true);
      if (!resA.allowed) {
        expect(resA.refusalCode).toBe('sign-count-regression');
      }

      // Deterministic proof: reset sign_count=0, start evaluateStepUp(signCount=0), mutate DB sign_count=3 during microtask yield
      db.query('UPDATE mod_stepup_credentials SET sign_count = 0 WHERE credential_id = ?').run('cred-sync-race');
      const chRace = stepUp.mintChallenge(binding);
      const assertionZero = makeEd25519Assertion({
        credentialId: 'cred-sync-race',
        challenge: chRace.challenge,
        origin: 'https://goodvibes.example',
        rpId: 'goodvibes.example',
        signCount: 0,
        privateKey: key.privateKey,
      });
      const pendingEval = stepUp.evaluateStepUp({
        viaRelay: true,
        requireStepUp: true,
        binding,
        expectedOrigin: 'https://goodvibes.example',
        expectedRpId: 'goodvibes.example',
        assertionHeader: encodeStepUpAssertionHeader(assertionZero),
      });
      // Immediately bump sign_count while verifyWebAuthnAssertion is suspended
      db.query('UPDATE mod_stepup_credentials SET sign_count = 3 WHERE credential_id = ?').run('cred-sync-race');
      const raceDecision = await pendingEval;
      expect(raceDecision.allowed).toBe(false);
      expect(raceDecision.refusalCode).toBe('sign-count-regression');
    } finally {
      db.close();
    }
  });

  test('re-checks minter/target revocation atomically AFTER async relayIdentity.getOrCreate() yield', async () => {
    const db = new Database(':memory:');
    try {
      const harness = createTestModuleHarness({ db });
      const svc = harness.getService();

      // Pair an active device that will be revoked mid-flight during async relayIdentity.getOrCreate()
      const offer = svc.createPairingCode();
      const paired = svc.redeemPairingCode({ code: offer.code, deviceName: 'Minter Phone', principalId: 'user-1' });

      let releaseIdentity!: () => void;
      const identityGate = new Promise<void>((resolve) => { releaseIdentity = resolve; });
      const realIdentity = (await generateRelayIdentity()).identity;

      // Inject controlled async delay in relayIdentity.getOrCreate() (no clock sleep!)
      const origGetOrCreate = svc.relayIdentity.getOrCreate.bind(svc.relayIdentity);
      svc.relayIdentity.getOrCreate = async (): Promise<RelayIdentityKeyPair> => {
        await identityGate;
        return realIdentity;
      };

      // 1. Start createPairingHandoff while minter is active -> revoke minter during async yield -> MUST reject with 0 leaked rows
      const handoffPromise = svc.createPairingHandoff({
        baseUrl: 'https://app.goodvibes.example',
        offers: ['relay'],
        relayUrl: 'wss://relay.goodvibes.example/ws',
        mintedBy: paired.device.id,
      });
      svc.revokeDevice(paired.device.id, 'compromised');
      releaseIdentity();
      await expect(handoffPromise).rejects.toMatchObject({ code: 'FORBIDDEN' });

      const remainingPairCodes = db.query<{ c: number }, [string]>(
        'SELECT COUNT(*) AS c FROM mod_pairing_codes WHERE minted_by = ?',
      ).get(paired.device.id)?.c ?? 0;
      expect(remainingPairCodes).toBe(0);
      expect(svc.relayCodes.list(true).length).toBe(0);

      // 2. Pair a second device and test relay.pairing.mint revocation TOCTOU across async relayIdentity.getOrCreate()
      const offer2 = svc.createPairingCode();
      const paired2 = svc.redeemPairingCode({ code: offer2.code, deviceName: 'Target Tablet', principalId: 'user-2' });
      let releaseIdentity2!: () => void;
      const identityGate2 = new Promise<void>((resolve) => { releaseIdentity2 = resolve; });
      svc.relayIdentity.getOrCreate = async (): Promise<RelayIdentityKeyPair> => {
        await identityGate2;
        return realIdentity;
      };

      const mintPromise = harness.callRpc('relay.pairing.mint', {
        deviceId: paired2.device.id,
        name: 'Tablet Relay',
        relayUrl: 'wss://relay.goodvibes.example/ws',
      });
      svc.revokeDevice(paired2.device.id, 'stolen');
      releaseIdentity2();
      await expect(mintPromise).rejects.toThrow(/That device was removed/);
      expect(svc.relayCodes.list(true).length).toBe(0);

      svc.relayIdentity.getOrCreate = origGetOrCreate;
      harness.dispose();
    } finally {
      db.close();
    }
  });

  test('RelayCodeStore prunes expired pairing-handoff relay codes via beforeQuery across isCodeActive, verify, list, and mint', async () => {
    const db = new Database(':memory:');
    try {
      let now = 1_700_000_000_000;
      const svc = new RemoteAccessService(db, () => now);
      const handoff = await svc.createPairingHandoff({
        baseUrl: 'https://app.goodvibes.example',
        offers: ['relay'],
        relayUrl: 'wss://relay.goodvibes.example/ws',
        ttlMs: 60_000,
      });
      expect(handoff.relayPairing).toBeDefined();
      const parsedB64 = handoff.relayPairing!.slice('gvrelay1.'.length);
      const parsed = JSON.parse(new TextDecoder().decode(base64UrlDecode(parsedB64))) as { c: string };
      const relayCode = parsed.c;

      // Active before expiry
      expect(svc.relayCodes.isCodeActive(relayCode)).toBe(true);
      expect(svc.relayCodes.list(false).length).toBe(1);

      // Advance clock past pairing code expiry WITHOUT calling revokeExpiredPairingRelayCodes manually
      now += 61_000;

      // Every RelayCodeStore entry point MUST prune and refuse the expired pair_... relay code!
      expect(svc.relayCodes.isCodeActive(relayCode)).toBe(false);
      expect(svc.relayCodes.verify(relayCode).valid).toBe(false);
      expect(svc.relayCodes.list(false).length).toBe(0);
      expect(svc.relayCodes.list(true)[0]?.revokedAt).toBeDefined();

      // Standalone RelayCodeStore beforeQuery option also triggers on mint
      let beforeQueryCalls = 0;
      const standalone = new RelayCodeStore(db, () => now, {
        beforeQuery: () => { beforeQueryCalls += 1; },
      });
      standalone.mint({ deviceId: 'dev_manual', name: 'Manual' });
      standalone.isCodeActive('gvrc_missing');
      standalone.verify('gvrc_missing');
      standalone.list();
      expect(beforeQueryCalls).toBe(4);
    } finally {
      db.close();
    }
  });

  test('isRelayTunneledRequest tokenizes multi-value comma-separated and array headers without failing open', () => {
    // Plain record comma-separated values
    expect(isRelayTunneledRequest({ [RELAY_VIA_HEADER]: '0, 1' })).toBe(true);
    expect(isRelayTunneledRequest({ [RELAY_VIA_HEADER]: '0, true' })).toBe(true);
    expect(isRelayTunneledRequest({ 'X-GoodVibes-Via-Relay': 'false, TRUE' })).toBe(true);
    expect(isRelayTunneledRequest({ [RELAY_VIA_HEADER]: ['0', '1'] })).toBe(true);
    expect(isRelayTunneledRequest({ [RELAY_VIA_HEADER]: ['0', 'false, true'] })).toBe(true);

    // Headers instance with appended values ("0, 1")
    const h = new Headers();
    h.append(RELAY_VIA_HEADER, '0');
    h.append(RELAY_VIA_HEADER, '1');
    expect(isRelayTunneledRequest(h)).toBe(true);

    // Negative cases
    expect(isRelayTunneledRequest({ [RELAY_VIA_HEADER]: '0' })).toBe(false);
    expect(isRelayTunneledRequest({ [RELAY_VIA_HEADER]: '0, false' })).toBe(false);
    expect(isRelayTunneledRequest({ [RELAY_VIA_HEADER]: ['0', 'false'] })).toBe(false);
    expect(isRelayTunneledRequest({})).toBe(false);
  });

  test('remote.pairingQr, remote.createPairingCode, and pairing.handoff.create enforce getCallerPrincipal() mintedBy attribution', async () => {
    const db = new Database(':memory:');
    try {
      let currentCaller: RemoteAccessCallerPrincipal | undefined = { kind: 'owner' };
      const harness = createTestModuleHarness({
        db,
        getCallerPrincipal: () => currentCaller,
      });
      const svc = harness.getService();

      // Pair a non-owner device
      const initialOffer = svc.createPairingCode();
      const devA = svc.redeemPairingCode({ code: initialOffer.code, deviceName: 'Device A', principalId: 'user-a' });

      // 1. Non-owner missing deviceId is refused on all three RPCs
      currentCaller = { kind: 'device' };
      await expect(harness.callRpc('remote.pairingQr', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(harness.callRpc('remote.createPairingCode', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(harness.callRpc('pairing.handoff.create', { baseUrl: 'https://app.goodvibes.example' })).rejects.toMatchObject({ code: 'FORBIDDEN' });

      // 2. Non-owner with valid deviceId cannot spoof another mintedBy in pairing.handoff.create
      currentCaller = { kind: 'device', deviceId: devA.device.id };
      await expect(harness.callRpc('pairing.handoff.create', {
        baseUrl: 'https://app.goodvibes.example',
        mintedBy: 'dev_someone_else',
      })).rejects.toThrow('in its own name');

      // 3. Non-owner mints via all three RPCs -> minted_by is FORCED to caller.deviceId
      const qrRes = await harness.callRpc<{ id: string; code: string }>('remote.pairingQr', { baseUrl: 'https://app.goodvibes.example' });
      const codeRes = await harness.callRpc<{ id: string; code: string }>('remote.createPairingCode', {});
      const handoffRes = await harness.callRpc<{ code: string }>('pairing.handoff.create', { baseUrl: 'https://app.goodvibes.example' });

      const rows = db.query<{ id: string; minted_by: string | null }, [string, string]>(
        'SELECT id, minted_by FROM mod_pairing_codes WHERE id IN (?, ?)',
      ).all(qrRes.id, codeRes.id);
      expect(rows.length).toBe(2);
      for (const r of rows) expect(r.minted_by).toBe(devA.device.id);

      const handoffRow = db.query<{ minted_by: string | null }, [string]>(
        'SELECT minted_by FROM mod_pairing_codes WHERE code_hash = ?',
      ).get(createHash('sha256').update(handoffRes.code).digest('hex'));
      expect(handoffRow?.minted_by).toBe(devA.device.id);

      // Revoking devA invalidates all codes minted by devA!
      svc.revokeDevice(devA.device.id, 'test');
      expect(() => svc.redeemPairingCode({ code: qrRes.code, deviceName: 'Child', principalId: 'u' })).toThrow();
      expect(() => svc.redeemPairingCode({ code: codeRes.code, deviceName: 'Child', principalId: 'u' })).toThrow();
      expect(() => svc.redeemPairingCode({ code: handoffRes.code, deviceName: 'Child', principalId: 'u' })).toThrow();

      harness.dispose();
    } finally {
      db.close();
    }
  });

  test('validateHttpBaseUrl rejects query strings & fragments and strips trailing slashes canonically', () => {
    expect(() => validateHttpBaseUrl('https://app.goodvibes.example/?q=1')).toThrow(/Query strings and fragments/i);
    expect(() => validateHttpBaseUrl('https://app.goodvibes.example/#frag')).toThrow(/Query strings and fragments/i);
    expect(() => validateHttpBaseUrl('https://app.goodvibes.example/?')).toThrow(/Query strings and fragments/i);
    expect(() => validateHttpBaseUrl('https://app.goodvibes.example/#')).toThrow(/Query strings and fragments/i);

    expect(validateHttpBaseUrl('https://app.goodvibes.example///')).toBe('https://app.goodvibes.example');
    expect(validateHttpBaseUrl('https://app.goodvibes.example/sub/path///')).toBe('https://app.goodvibes.example/sub/path');

    const handoffUrl = buildPairingHandoffUrl({
      baseUrl: 'https://app.goodvibes.example/ui///',
      code: 'GVP-abc123',
      offers: ['passkey'],
    });
    expect(handoffUrl).toBe('https://app.goodvibes.example/ui/#pair=GVP-abc123&offers=passkey');
  });

  test('RelayTunnelClient closes WebSocket on rid mismatch, relay error frames, and failed Noise-NK handshake', async () => {
    const daemonId = (await generateRelayIdentity()).identity;

    // 1. connected frame with mismatched rid -> rejects AND closes socket (1002, rid-mismatch)
    const p1 = createMemoryRelaySocketPair();
    const close1: Array<{ code?: number | undefined; reason?: string | undefined }> = [];
    p1.right.onClose((code, reason) => { close1.push({ code, reason }); });
    const c1 = new RelayTunnelClient(p1.left, {
      rendezvousId: daemonId.rendezvousId,
      daemonStaticPub: daemonId.rawPublicKey,
    });
    const conn1 = c1.connect();
    p1.right.sendText(JSON.stringify({ type: 'connected', rid: 'wrong-rid', pipeId: '0123456789abcdef0123456789abcdef' }));
    await expect(conn1).rejects.toThrow(/rid mismatch/i);
    expect(close1[0]).toEqual({ code: 1002, reason: 'rid-mismatch' });

    // 2. relay error frame -> rejects AND closes socket (1000, frame.code)
    const p2 = createMemoryRelaySocketPair();
    const close2: Array<{ code?: number | undefined; reason?: string | undefined }> = [];
    p2.right.onClose((code, reason) => { close2.push({ code, reason }); });
    const c2 = new RelayTunnelClient(p2.left, {
      rendezvousId: daemonId.rendezvousId,
      daemonStaticPub: daemonId.rawPublicKey,
    });
    const conn2 = c2.connect();
    p2.right.sendText(JSON.stringify({ type: 'error', code: 'daemon-offline', message: 'Offline' }));
    await expect(conn2).rejects.toThrow(/daemon-offline/i);
    expect(close2[0]).toEqual({ code: 1000, reason: 'daemon-offline' });

    // 3. failed Noise-NK handshake -> rejects AND closes socket (1002, handshake-failed)
    const p3 = createMemoryRelaySocketPair();
    const close3: Array<{ code?: number | undefined; reason?: string | undefined }> = [];
    p3.right.onClose((code, reason) => { close3.push({ code, reason }); });
    const msg1Received = new Promise<void>((resolve) => {
      p3.right.onBinary(() => resolve());
    });
    const c3 = new RelayTunnelClient(p3.left, {
      rendezvousId: daemonId.rendezvousId,
      daemonStaticPub: daemonId.rawPublicKey,
    });
    const conn3 = c3.connect();
    p3.right.sendText(JSON.stringify({ type: 'connected', rid: daemonId.rendezvousId, pipeId: '0123456789abcdef0123456789abcdef' }));
    await msg1Received;
    // Send corrupt message2 bytes to fail completeRelayHandshake
    p3.right.sendBinary(new Uint8Array(65));
    await expect(conn3).rejects.toThrow();
    expect(close3[0]).toEqual({ code: 1002, reason: 'handshake-failed' });
  });

  test('RelayDaemonRegistration guards stale sockets & unsolicited/wrong-rid registered frames; RelayServer ignores detached sockets', async () => {
    const daemonId = (await generateRelayIdentity()).identity;

    // 1. Unsolicited registered frame (before challenge) -> rejected & closed 1002
    const pUnsol = createMemoryRelaySocketPair();
    const closeUnsol: Array<{ code?: number | undefined; reason?: string | undefined }> = [];
    pUnsol.right.onClose((code, reason) => { closeUnsol.push({ code, reason }); });
    const reg1 = new RelayDaemonRegistration({
      identity: daemonId,
      dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
    });
    reg1.connectSocket(pUnsol.left);
    pUnsol.right.sendText(JSON.stringify({ type: 'registered', rid: daemonId.rendezvousId, replaced: false }));
    expect(closeUnsol[0]).toEqual({ code: 1002, reason: 'unexpected-registered' });
    expect(reg1.getStatus().state).not.toBe('registered');
    reg1.stop();

    // 2. Registered frame with wrong rid even after challenge -> rejected & closed 1002
    const pWrongRid = createMemoryRelaySocketPair();
    const closeWrongRid: Array<{ code?: number | undefined; reason?: string | undefined }> = [];
    pWrongRid.right.onClose((code, reason) => { closeWrongRid.push({ code, reason }); });
    const reg2 = new RelayDaemonRegistration({
      identity: daemonId,
      dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
    });
    reg2.connectSocket(pWrongRid.left);
    pWrongRid.right.sendText(JSON.stringify({ type: 'challenge', nonce: 'n-wrong' }));
    pWrongRid.right.sendText(JSON.stringify({ type: 'registered', rid: 'other-rid', replaced: false }));
    expect(closeWrongRid[0]).toEqual({ code: 1002, reason: 'unexpected-registered' });
    reg2.stop();

    // 3. Stale socket events (text/binary/close) after connectSocket(newSocket) MUST NOT disturb active socket
    const staleCloseCbs: Array<(code?: number, reason?: string) => void> = [];
    const staleTextCbs: Array<(raw: string) => void> = [];
    const staleSocket = {
      sendText: () => {},
      sendBinary: () => {},
      close: () => { /* intentionally defer onClose to simulate async close race */ },
      onText: (cb: (raw: string) => void) => { staleTextCbs.push(cb); },
      onBinary: () => {},
      onClose: (cb: (code?: number, reason?: string) => void) => { staleCloseCbs.push(cb); },
    };
    const pNew = createMemoryRelaySocketPair();
    const pNewProve = new Promise<void>((resolve) => {
      pNew.right.onText((t) => {
        if (JSON.parse(t).type === 'prove') resolve();
      });
    });
    const reg3 = new RelayDaemonRegistration({
      identity: daemonId,
      dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
    });
    reg3.connectSocket(staleSocket);
    reg3.connectSocket(pNew.left);
    pNew.right.sendText(JSON.stringify({ type: 'challenge', nonce: 'n-live' }));
    await pNewProve;
    pNew.right.sendText(JSON.stringify({ type: 'registered', rid: daemonId.rendezvousId, replaced: false }));
    expect(reg3.getStatus().state).toBe('registered');

    // Late error & close from the stale socket MUST be ignored completely!
    for (const cb of staleTextCbs) cb(JSON.stringify({ type: 'error', code: 'replaced', message: 'stale' }));
    for (const cb of staleCloseCbs) cb(1006, 'stale-drop');
    expect(reg3.getStatus().state).toBe('registered');
    reg3.stop();

    // 4. RelayServer MUST NOT resurrect a detached socket that emits late text after onClose
    const server = new RelayServer();
    const detachedTextCbs: Array<(raw: string) => void> = [];
    const detachedCloseCbs: Array<(code?: number, reason?: string) => void> = [];
    const sentAfterClose: string[] = [];
    const flakySocket = {
      remoteAddress: '127.0.0.1',
      sendText: (d: string) => { sentAfterClose.push(d); },
      sendBinary: () => {},
      close: () => {},
      onText: (cb: (raw: string) => void) => { detachedTextCbs.push(cb); },
      onBinary: () => {},
      onClose: (cb: (code?: number, reason?: string) => void) => { detachedCloseCbs.push(cb); },
    };
    server.attach(flakySocket);
    for (const cb of detachedCloseCbs) cb(1000, 'closed');
    for (const cb of detachedTextCbs) cb(JSON.stringify({ type: 'register', version: 1, rid: daemonId.rendezvousId, pub: daemonId.publicKeyBase64Url }));
    await Promise.resolve();
    expect(sentAfterClose.length).toBe(0);
    expect(server.stats().pendingChallenges).toBe(0);
  });

  test('decodeTunnelMessage validates RFC 9110 method token & header values; StepUpService & wrapDispatchWithStepUp normalize method', async () => {
    // Whitespace / control chars in method rejected
    for (const badMethod of [' GET', 'GET ', 'GET\r\n', 'GE T', '', 'A'.repeat(33)]) {
      expect(() => decodeTunnelMessage(encodeTunnelMessage({
        kind: 'request',
        id: 'req-1',
        method: badMethod,
        path: '/api/health',
        headers: {},
      }))).toThrow(/invalid method/i);
    }

    // Valid lowercase method normalized to uppercase
    const decodedReq = decodeTunnelMessage(encodeTunnelMessage({
      kind: 'request',
      id: 'req-2',
      method: 'post',
      path: '/api/rpc',
      headers: { 'x-ok': 'value' },
    }));
    expect(decodedReq.kind).toBe('request');
    if (decodedReq.kind === 'request') expect(decodedReq.method).toBe('POST');

    // CRLF / NUL in header values rejected
    for (const badVal of ['ok\r\nX-Injected: 1', 'ok\nline2', 'null\0byte']) {
      expect(() => decodeTunnelMessage(encodeTunnelMessage({
        kind: 'request',
        id: 'req-3',
        method: 'GET',
        path: '/api/health',
        headers: { 'x-test': badVal },
      }))).toThrow(/invalid header value/i);
    }

    // StepUpService normalizes leading/trailing whitespace in binding.method on mint and evaluate
    const db = new Database(':memory:');
    try {
      const stepUp = new StepUpService(db);
      const key = makeEd25519KeyPair();
      stepUp.registerCredential({ credentialId: 'cred-norm', publicKeyCoseBase64Url: key.coseB64, label: 'Norm' });
      const ch = stepUp.mintChallenge({ method: ' post ', path: '/api/sessions', principalId: 'owner' });
      expect(ch.binding.method).toBe('POST');
      const assertion = makeEd25519Assertion({
        credentialId: 'cred-norm',
        challenge: ch.challenge,
        origin: 'https://goodvibes.example',
        rpId: 'goodvibes.example',
        signCount: 1,
        privateKey: key.privateKey,
      });
      const evalRes = await stepUp.evaluateStepUp({
        viaRelay: true,
        requireStepUp: true,
        binding: { method: '  POST\t', path: '/api/sessions', principalId: 'owner' },
        expectedOrigin: 'https://goodvibes.example',
        expectedRpId: 'goodvibes.example',
        assertionHeader: encodeStepUpAssertionHeader(assertion),
      });
      expect(evalRes.allowed).toBe(true);
    } finally {
      db.close();
    }
  });

  test('QR payload overflow (>520 bytes) rolls back DB rows atomically in createPairingHandoff, remote.pairingQr, and relay.pairing.mint', async () => {
    const db = new Database(':memory:');
    try {
      const harness = createTestModuleHarness({ db });
      const svc = harness.getService();
      const longBaseUrl = `https://app.goodvibes.example/${'a'.repeat(510)}`;

      // 1. createPairingHandoff with includeQr: true and >520-byte URL
      await expect(svc.createPairingHandoff({
        baseUrl: longBaseUrl,
        offers: ['relay'],
        relayUrl: 'wss://relay.goodvibes.example/ws',
        includeQr: true,
      })).rejects.toThrow(/QR/i);
      expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_pairing_codes').get()?.c).toBe(0);
      expect(svc.relayCodes.list(true).length).toBe(0);

      // 2. remote.pairingQr with >520-byte URL
      await expect(harness.callRpc('remote.pairingQr', { baseUrl: longBaseUrl })).rejects.toThrow(/QR/i);
      expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_pairing_codes').get()?.c).toBe(0);

      // 3. relay.pairing.mint with huge label causing gvrelay1.* payload > 520 bytes
      const offer = svc.createPairingCode();
      const paired = svc.redeemPairingCode({ code: offer.code, deviceName: 'Phone', principalId: 'owner' });
      await expect(harness.callRpc('relay.pairing.mint', {
        deviceId: paired.device.id,
        name: 'Relay',
        relayUrl: 'wss://relay.goodvibes.example/ws',
        label: 'L'.repeat(400),
      })).rejects.toThrow(/QR/i);
      expect(svc.relayCodes.list(true).length).toBe(0);

      harness.dispose();
    } finally {
      db.close();
    }
  });

  test('encryptWebPushPayload caps plaintext at 3993 bytes (4096B body) and dispatchPush does not swallow 500 when mixed with 410', async () => {
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    const p256dh = ecdh.getPublicKey().toString('base64url');
    const auth = randomBytes(16).toString('base64url');

    expect(PUSH_MAX_PLAINTEXT_BYTES).toBe(3993);
    const maxEnc = encryptWebPushPayload({
      plaintext: 'x'.repeat(3993),
      clientPublicKeyBase64Url: p256dh,
      authSecretBase64Url: auth,
    });
    expect(maxEnc.ciphertext.byteLength).toBe(4096);

    expect(() => encryptWebPushPayload({
      plaintext: 'x'.repeat(3994),
      clientPublicKeyBase64Url: p256dh,
      authSecretBase64Url: auth,
    })).toThrow(/3993/);

    // dispatchPush: 1 subscription returns 410 (pruned) + 1 subscription returns 500 -> MUST throw (not return { sent: 0 })!
    const db = new Database(':memory:');
    try {
      const statuses = new Map<string, number>([
        ['https://push.goodvibes.example/gone', 410],
        ['https://push.goodvibes.example/err', 500],
      ]);
      const svc = new RemoteAccessService(db, undefined, undefined, {
        pushDnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        pushRequestFn: async (url) => new Response('', { status: statuses.get(url.toString()) ?? 500 }),
      });
      const offer = svc.createPairingCode();
      const paired = svc.redeemPairingCode({ code: offer.code, deviceName: 'Phone', principalId: 'owner' });
      svc.registerPushSubscription({ deviceId: paired.device.id, endpoint: 'https://push.goodvibes.example/gone', p256dh, auth });
      svc.registerPushSubscription({ deviceId: paired.device.id, endpoint: 'https://push.goodvibes.example/err', p256dh, auth });

      await expect(svc.dispatchPush({ deviceId: paired.device.id, title: 'Hi', body: 'Test' }))
        .rejects.toThrow(/HTTP 500/);
      // Dead 410 subscription was still pruned
      const remainingSubs = db.query<{ endpoint: string }, [string]>(
        'SELECT endpoint FROM mod_push_subscriptions WHERE device_id = ?',
      ).all(paired.device.id);
      expect(remainingSubs.map((s) => s.endpoint)).toEqual(['https://push.goodvibes.example/err']);
    } finally {
      db.close();
    }
  });

  test('wrapDispatchWithStepUp exempts authenticated POST /api/logout while enforcing step-up on other mutations', async () => {
    const db = new Database(':memory:');
    try {
      const stepUp = new StepUpService(db);
      const dispatchedPaths: string[] = [];
      const wrapped = wrapDispatchWithStepUp(
        async (req) => {
          dispatchedPaths.push(`${req.method} ${req.path}`);
          return { status: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode('{"ok":true}') };
        },
        {
          relayEnabled: () => true,
          requireStepUp: () => true,
          relayCodeAdmits: (code) => code === 'gvrc_valid',
          expectedOrigin: () => 'https://goodvibes.example',
          expectedRpId: () => 'goodvibes.example',
          rendezvousId: () => 'rid-1',
        },
        stepUp,
        {
          principalId: (headers) => headers['x-test-principal'] ?? null,
          methodFacts: () => null,
        },
      );

      const ac = new AbortController();

      // Authenticated POST /api/logout bypasses step-up even with zero registered passkeys
      const logoutResp = await wrapped({
        method: 'post',
        path: '/api/logout?reason=user',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: 'gvrc_valid',
          'x-test-principal': 'dev_1',
        },
        signal: ac.signal,
      });
      expect(logoutResp.status).toBe(200);
      expect(dispatchedPaths).toEqual(['post /api/logout?reason=user']);

      // Unauthenticated POST /api/logout is STILL blocked (401)
      const unauthLogout = await wrapped({
        method: 'POST',
        path: '/api/logout',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: 'gvrc_valid',
        },
        signal: ac.signal,
      });
      expect(unauthLogout.status).toBe(401);

      // Other mutations STILL require step-up (428)
      const otherMutation = await wrapped({
        method: 'POST',
        path: '/api/sessions/s1/stop',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: 'gvrc_valid',
          'x-test-principal': 'dev_1',
        },
        signal: ac.signal,
      });
      expect(otherMutation.status).toBe(428);
      const body428 = JSON.parse(new TextDecoder().decode(otherMutation.body)) as { code?: string };
      expect(body428.code).toBe('STEP_UP_REQUIRED');
    } finally {
      db.close();
    }
  });

  test('RelayDaemonRegistration drains >256 stream chunks without truncation and redacts error messages in 502 & stream-close', async () => {
    const server = new RelayServer();
    const daemonId = (await generateRelayIdentity()).identity;
    const daemonPipe = createMemoryRelaySocketPair();
    server.attach(daemonPipe.right);

    const syntheticBearer = ['Bea', 'rer ', 'synthetic', 'RelaySecret987654'].join('');

    let resolveRegistered!: () => void;
    const registered = new Promise<void>((resolve) => { resolveRegistered = resolve; });
    const reg = new RelayDaemonRegistration({
      identity: daemonId,
      onStateChange: (state) => { if (state === 'registered') resolveRegistered(); },
      dispatchLocalRequest: async (req) => {
        if (req.path === '/big-stream') {
          async function* gen(): AsyncGenerator<Uint8Array> {
            for (let i = 0; i < 320; i += 1) {
              yield new Uint8Array([i & 0xff]);
            }
          }
          return {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
            stream: gen(),
          };
        }
        if (req.path === '/boom-502') {
          throw new Error(`Upstream failed with ${syntheticBearer}`);
        }
        if (req.path === '/boom-stream') {
          async function* failGen(): AsyncGenerator<Uint8Array> {
            yield new TextEncoder().encode('first');
            throw new Error(`Stream crashed with ${syntheticBearer}`);
          }
          return {
            status: 200,
            headers: { 'content-type': 'text/plain' },
            stream: failGen(),
          };
        }
        return { status: 200, headers: {}, body: new Uint8Array(0) };
      },
    });
    reg.connectSocket(daemonPipe.left);
    await registered;

    const clientPipe = createMemoryRelaySocketPair();
    server.attach(clientPipe.right);
    const client = new RelayTunnelClient(clientPipe.left, {
      rendezvousId: daemonId.rendezvousId,
      daemonStaticPub: daemonId.rawPublicKey,
    });
    await client.connect();

    // P3-1: All 320 chunks delivered with 0 truncation!
    const streamResp = await client.request({ method: 'GET', path: '/big-stream' });
    expect(streamResp.status).toBe(200);
    expect(streamResp.body.byteLength).toBe(320);
    expect(streamResp.overflowDroppedChunks).toBeUndefined();
    for (let i = 0; i < 320; i += 1) {
      expect(streamResp.body[i]).toBe(i & 0xff);
    }

    // P3-2a: 502 error message redacted
    const err502 = await client.request({ method: 'GET', path: '/boom-502' });
    expect(err502.status).toBe(502);
    const err502Text = new TextDecoder().decode(err502.body);
    expect(err502Text).not.toContain('syntheticRelaySecret987654');
    expect(err502Text).toContain('[REDACTED');

    // P3-2b: stream-close error message redacted
    let streamErrMsg = '';
    try {
      await client.request({ method: 'GET', path: '/boom-stream' });
    } catch (err) {
      streamErrMsg = err instanceof Error ? err.message : String(err);
    }
    expect(streamErrMsg).toContain('Stream crashed');
    expect(streamErrMsg).not.toContain('syntheticRelaySecret987654');
    expect(streamErrMsg).toContain('[REDACTED');

    client.close();
    reg.stop();
  });

  test('evaluateOriginPosture and evaluatePairingReach reject non-HTTP/WS schemes as invalid/unreachable', () => {
    for (const badOrigin of ['javascript:alert(1)', 'file:///etc/passwd', 'ftp://files.example.com', 'data:text/html,hi']) {
      const posture = evaluateOriginPosture(badOrigin);
      expect(posture.posture).toBe('invalid');
      expect(posture.scheme).toBe('other');
      expect(posture.reachableFromPhone).toBe(false);
      expect(posture.secureContext).toBe(false);
      expect(posture.webPushCapable).toBe(false);
      expect(posture.passkeyCapable).toBe(false);
      expect(posture.capabilities.every((c) => !c.available)).toBe(true);

      const reach = evaluatePairingReach(badOrigin);
      expect(reach.otherDevices).toBe(false);
    }
  });

  test('base64UrlDecode rejects malformed length % 4 === 1 inputs', () => {
    for (const bad of ['a', 'abcde', 'A'.repeat(9)]) {
      expect(() => base64UrlDecode(bad)).toThrow(/Invalid base64url encoding/i);
    }
    expect(base64UrlDecode('')).toEqual(new Uint8Array(0));
    expect(base64UrlDecode('YQ')).toEqual(new Uint8Array([0x61]));
  });

  test('PairingAuthorityStore.applySnapshot advances revision when stale-revision snapshot inserts a new tombstone', () => {
    const db = new Database(':memory:');
    const peerDb = new Database(':memory:');
    try {
      const svc = new RemoteAccessService(db);
      const peerSvc = new RemoteAccessService(peerDb);

      // Peer pairs and revokes a device unknown to `svc` (revision stays small, e.g. 2)
      const peerOffer = peerSvc.createPairingCode();
      const peerDev = peerSvc.redeemPairingCode({ code: peerOffer.code, deviceName: 'Remote Phone', principalId: 'owner' });
      peerSvc.revokeDevice(peerDev.device.id, 'peer-revoked');
      const staleWithTombstone = peerSvc.authority.exportSnapshot();
      expect(staleWithTombstone.revocations.some((r) => r.deviceId === peerDev.device.id)).toBe(true);

      // Bump local revision past peer's revision so `isNewer` is false
      const higherRev = staleWithTombstone.revision + 5;
      svc.authority.bumpRevision(higherRev);
      expect(svc.authority.getRevision()).toBe(higherRev);

      const first = svc.authority.applySnapshot(staleWithTombstone);
      expect(first.applied).toBe(true);
      expect(first.revision).toBe(higherRev + 1);

      // Re-applying identical snapshot is idempotent (no further revision bump)
      const second = svc.authority.applySnapshot(staleWithTombstone);
      expect(second.applied).toBe(false);
      expect(second.revision).toBe(higherRev + 1);
    } finally {
      peerDb.close();
      db.close();
    }
  });

  test('stepup.registration.complete uses normalized policy.expectedOrigins when p.expectedOrigin is omitted', async () => {
    const db = new Database(':memory:');
    try {
      const harness = createTestModuleHarness({
        db,
        resolveWebAuthnPolicy: () => ({
          rpId: 'goodvibes.example',
          // Deliberately unnormalized (trailing slash + uppercase host)
          expectedOrigins: ['HTTPS://GOODVIBES.EXAMPLE/'],
        }),
      });

      const begin = await harness.callRpc<{ challenge: string }>('stepup.registration.begin', {
        principalId: 'owner',
        label: 'Normalized Origin Key',
      });

      const key = makeEd25519KeyPair();
      const credIdBytes = randomBytes(16);
      const authData = makeRegistrationAuthData('goodvibes.example', credIdBytes, base64UrlDecode(key.coseB64));
      const clientDataBytes = new TextEncoder().encode(JSON.stringify({
        type: 'webauthn.create',
        challenge: begin.challenge,
        origin: 'https://goodvibes.example',
      }));

      // Omit expectedOrigin -> MUST match against normalizedAllowed ('https://goodvibes.example'), not raw 'HTTPS://GOODVIBES.EXAMPLE/'!
      const completed = await harness.callRpc<{ credentialId: string }>('stepup.registration.complete', {
        challenge: begin.challenge,
        clientDataJSONBase64Url: base64UrlEncode(clientDataBytes),
        authenticatorDataBase64Url: base64UrlEncode(authData),
      });
      expect(completed.credentialId).toBe(base64UrlEncode(credIdBytes));
      harness.dispose();
    } finally {
      db.close();
    }
  });

  test('stepup.registration.complete preserves tauri://localhost origin and never permits opaque "null" origin', async () => {
    const db = new Database(':memory:');
    try {
      const harness = createTestModuleHarness({
        db,
        resolveWebAuthnPolicy: () => ({
          rpId: 'localhost',
          expectedOrigins: ['http://127.0.0.1:4410', 'tauri://localhost'],
        }),
      });

      const key = makeEd25519KeyPair();

      // 1. Opaque "null" origin MUST be rejected even though tauri://localhost is allowlisted
      const beginNull = await harness.callRpc<{ challenge: string }>('stepup.registration.begin', {
        principalId: 'owner',
        label: 'Opaque Null Attempt',
      });
      const nullCredId = randomBytes(16);
      const nullAuthData = makeRegistrationAuthData('localhost', nullCredId, base64UrlDecode(key.coseB64));
      const nullClientData = new TextEncoder().encode(JSON.stringify({
        type: 'webauthn.create',
        challenge: beginNull.challenge,
        origin: 'null',
      }));
      await expect(harness.callRpc('stepup.registration.complete', {
        challenge: beginNull.challenge,
        clientDataJSONBase64Url: base64UrlEncode(nullClientData),
        authenticatorDataBase64Url: base64UrlEncode(nullAuthData),
      })).rejects.toThrow(/for another address/);

      // 2. Legitimate tauri://localhost registration MUST succeed
      const beginTauri = await harness.callRpc<{ challenge: string }>('stepup.registration.begin', {
        principalId: 'owner',
        label: 'Tauri Desktop Passkey',
      });
      const tauriCredId = randomBytes(16);
      const tauriAuthData = makeRegistrationAuthData('localhost', tauriCredId, base64UrlDecode(key.coseB64));
      const tauriClientData = new TextEncoder().encode(JSON.stringify({
        type: 'webauthn.create',
        challenge: beginTauri.challenge,
        origin: 'tauri://localhost',
      }));
      const completed = await harness.callRpc<{ credentialId: string }>('stepup.registration.complete', {
        challenge: beginTauri.challenge,
        clientDataJSONBase64Url: base64UrlEncode(tauriClientData),
        authenticatorDataBase64Url: base64UrlEncode(tauriAuthData),
      });
      expect(completed.credentialId).toBe(base64UrlEncode(tauriCredId));

      // 3. Defense-in-depth: direct verifyWebAuthnRegistration rejects "null" even if passed in expectedOrigin
      const directResult = verifyWebAuthnRegistration({
        registration: {
          clientDataJSONBase64Url: base64UrlEncode(nullClientData),
          authenticatorDataBase64Url: base64UrlEncode(nullAuthData),
        },
        expectedChallengeBase64Url: beginNull.challenge,
        expectedOrigin: ['null', 'tauri://localhost'],
        expectedRpId: 'localhost',
      });
      expect(directResult.ok).toBe(false);
      if (!directResult.ok) {
        expect(directResult.refusalCode).toBe('origin-mismatch');
      }

      harness.dispose();
    } finally {
      db.close();
    }
  });

  test('stepup.registration.complete preserves case-sensitive non-HTTP WebAuthn origins (android:apk-key-hash) while normalizing tauri://localhost and rejecting "null"', async () => {
    const db = new Database(':memory:');
    try {
      const androidOrigin = ['android', 'apk-key-hash', ['AbCdEf', '123456'].join('')].join(':');
      const harness = createTestModuleHarness({
        db,
        resolveWebAuthnPolicy: () => ({
          rpId: 'goodvibes.example',
          expectedOrigins: [androidOrigin, 'TAURI://LOCALHOST/'],
        }),
      });

      const key = makeEd25519KeyPair();

      // 1. Exact-case android:apk-key-hash:<base64url> origin MUST succeed
      const beginAndroid = await harness.callRpc<{ challenge: string }>('stepup.registration.begin', {
        principalId: 'owner',
        label: 'Android Passkey',
      });
      const androidCredId = randomBytes(16);
      const androidAuthData = makeRegistrationAuthData('goodvibes.example', androidCredId, base64UrlDecode(key.coseB64));
      const androidClientData = new TextEncoder().encode(JSON.stringify({
        type: 'webauthn.create',
        challenge: beginAndroid.challenge,
        origin: androidOrigin,
      }));
      const completedAndroid = await harness.callRpc<{ credentialId: string }>('stepup.registration.complete', {
        challenge: beginAndroid.challenge,
        clientDataJSONBase64Url: base64UrlEncode(androidClientData),
        authenticatorDataBase64Url: base64UrlEncode(androidAuthData),
      });
      expect(completedAndroid.credentialId).toBe(base64UrlEncode(androidCredId));

      // 2. Wrong-case android:apk-key-hash origin MUST be rejected (base64url is case-sensitive)
      const beginWrongCase = await harness.callRpc<{ challenge: string }>('stepup.registration.begin', {
        principalId: 'owner',
        label: 'Wrong Case Android Passkey',
      });
      const wrongCaseCredId = randomBytes(16);
      const wrongCaseAuthData = makeRegistrationAuthData('goodvibes.example', wrongCaseCredId, base64UrlDecode(key.coseB64));
      const wrongCaseClientData = new TextEncoder().encode(JSON.stringify({
        type: 'webauthn.create',
        challenge: beginWrongCase.challenge,
        origin: androidOrigin.toLowerCase(),
      }));
      await expect(harness.callRpc('stepup.registration.complete', {
        challenge: beginWrongCase.challenge,
        clientDataJSONBase64Url: base64UrlEncode(wrongCaseClientData),
        authenticatorDataBase64Url: base64UrlEncode(wrongCaseAuthData),
      })).rejects.toThrow(/for another address/);

      // 3. Normalized tauri://localhost still succeeds
      const beginTauri = await harness.callRpc<{ challenge: string }>('stepup.registration.begin', {
        principalId: 'owner',
        label: 'Tauri Passkey',
      });
      const tauriCredId = randomBytes(16);
      const tauriAuthData = makeRegistrationAuthData('goodvibes.example', tauriCredId, base64UrlDecode(key.coseB64));
      const tauriClientData = new TextEncoder().encode(JSON.stringify({
        type: 'webauthn.create',
        challenge: beginTauri.challenge,
        origin: 'tauri://localhost',
      }));
      const completedTauri = await harness.callRpc<{ credentialId: string }>('stepup.registration.complete', {
        challenge: beginTauri.challenge,
        clientDataJSONBase64Url: base64UrlEncode(tauriClientData),
        authenticatorDataBase64Url: base64UrlEncode(tauriAuthData),
      });
      expect(completedTauri.credentialId).toBe(base64UrlEncode(tauriCredId));

      // 4. Opaque "null" origin is still rejected
      const beginNull = await harness.callRpc<{ challenge: string }>('stepup.registration.begin', {
        principalId: 'owner',
        label: 'Null Origin Attempt',
      });
      const nullCredId = randomBytes(16);
      const nullAuthData = makeRegistrationAuthData('goodvibes.example', nullCredId, base64UrlDecode(key.coseB64));
      const nullClientData = new TextEncoder().encode(JSON.stringify({
        type: 'webauthn.create',
        challenge: beginNull.challenge,
        origin: 'null',
      }));
      await expect(harness.callRpc('stepup.registration.complete', {
        challenge: beginNull.challenge,
        clientDataJSONBase64Url: base64UrlEncode(nullClientData),
        authenticatorDataBase64Url: base64UrlEncode(nullAuthData),
      })).rejects.toThrow(/for another address/);

      harness.dispose();
    } finally {
      db.close();
    }
  });
});
