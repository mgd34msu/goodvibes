import { createECDH, createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { ModuleContext, RpcMethodRegistration } from '@goodvibes/contracts';
import {
  AddressRateLimiter,
  DEFAULT_VAPID_SUBJECT,
  DaemonStreamPump,
  MAX_LIVE_STEP_UP_CHALLENGES,
  MAX_LIVE_STEP_UP_CHALLENGES_PER_PRINCIPAL,
  MAX_PUSH_ENDPOINT_LENGTH,
  MAX_RATE_LIMITER_IPS,
  MAX_RELAY_CODES,
  RELAY_CODE_HEADER,
  RELAY_VIA_HEADER,
  RelayDaemonRegistration,
  RelayIdentityStore,
  RelayReachabilityController,
  RelaySecureChannel,
  RelayServer,
  RelayTunnelClient,
  RemoteAccessService,
  STEP_UP_ASSERTION_HEADER,
  STEP_UP_CHALLENGE_MINT_PATH,
  StepUpChallengeLimitError,
  TunnelFragmentJoiner,
  base64UrlEncode,
  buildPairingHandoffUrl,
  callNeedsStepUp,
  chacha20Poly1305Decrypt,
  chacha20Poly1305Encrypt,
  completeRelayHandshake,
  completeX25519RelayHandshake,
  concatBytes,
  connectRelayWebSocket,
  createBunRelayServer,
  createMemoryRelaySocketPair,
  createRemoteAccessModule,
  decodeCosePublicKey,
  decodeDaemonPipeFrame,
  decodeRelayPairingPayload,
  decodeTunnelMessage,
  VAPID_KEYPAIR_SECRET_KEY,
  describeRelayStatus,
  detectGuidedHttpsOptions,
  detectTailscale,
  ed25519Sign,
  ed25519Verify,
  encodeCoseEd25519PublicKey,
  encodeCoseP256PublicKey,
  encodeCoseRs256PublicKey,
  encodeDaemonPipeFrame,
  encodeNoneAttestationObject,
  encodeRelayPairingPayload,
  encodeStepUpAssertionHeader,
  encodeTunnelMessage,
  encryptWebPushPayload,
  evaluateOriginPosture,
  fragmentTunnelBytes,
  generateEd25519KeyPair,
  generateP256EcdhKeyPair,
  generatePairingQr,
  generateRelayIdentity,
  initiateRelayHandshake,
  initiateX25519RelayHandshake,
  inspectGuidedHttps,
  isLoopbackRelayHost,
  isValidVapidSubject,
  p1363ToDerEcdsa,
  parseRelayControlFrame,
  probeRelayReachability,
  resolveStableHost,
  respondRelayHandshake,
  respondX25519RelayHandshake,
  sha256Bytes,
  signRelayRegisterProof,
  signVapidJwt,
  toArrayBuffer,
  validateRelayUrl,
  verifyAuthoritySnapshotDigest,
  verifyWebAuthnAssertion,
  wrapDispatchWithStepUp,
  type RelayReachabilityScheduler,
  type RelaySecretStorePort,
  type RemoteAccessCallerPrincipal,
} from './index.ts';

function memorySecrets(): RelaySecretStorePort & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get: (k) => map.get(k),
    set: (k, v) => { map.set(k, v); },
    delete: (k) => map.delete(k),
  };
}

async function buildSignedWebAuthnAssertion(params: {
  readonly keyPair: CryptoKeyPair;
  readonly credentialId: string;
  readonly challenge: string;
  readonly origin: string;
  readonly rpId: string;
  readonly signCount: number;
  readonly flags?: number | undefined;
  readonly type?: string | undefined;
}): Promise<string> {
  const clientDataObj = { type: params.type ?? 'webauthn.get', challenge: params.challenge, origin: params.origin };
  const clientDataBytes = new TextEncoder().encode(JSON.stringify(clientDataObj));
  const rpIdHash = sha256Bytes(params.rpId);
  const authData = new Uint8Array(37);
  authData.set(rpIdHash, 0);
  authData[32] = params.flags ?? 0x05; // UP (0x01) | UV (0x04)
  new DataView(authData.buffer).setUint32(33, params.signCount, false);

  const signedPayload = concatBytes(authData, sha256Bytes(clientDataBytes));
  const p1363 = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, params.keyPair.privateKey, toArrayBuffer(signedPayload)),
  );
  const derSig = p1363ToDerEcdsa(p1363);

  return encodeStepUpAssertionHeader({
    credentialId: params.credentialId,
    clientDataJSONBase64Url: base64UrlEncode(clientDataBytes),
    authenticatorDataBase64Url: base64UrlEncode(authData),
    signatureBase64Url: base64UrlEncode(derSig),
  });
}

function buildRegistrationPayload(params: {
  readonly challenge: string;
  readonly origin: string;
  readonly rpId: string;
  readonly credentialIdBytes: Uint8Array;
  readonly cosePublicKeyBytes: Uint8Array;
  readonly signCount?: number | undefined;
  readonly flags?: number | undefined;
  readonly type?: string | undefined;
}): { readonly clientDataJSONBase64Url: string; readonly attestationObjectBase64Url: string } {
  const clientDataBytes = new TextEncoder().encode(JSON.stringify({
    type: params.type ?? 'webauthn.create',
    challenge: params.challenge,
    origin: params.origin,
  }));
  const rpIdHash = sha256Bytes(params.rpId);
  const aaguid = new Uint8Array(16);
  const credLenBuf = new Uint8Array(2);
  new DataView(credLenBuf.buffer).setUint16(0, params.credentialIdBytes.byteLength, false);
  const header = new Uint8Array(37);
  header.set(rpIdHash, 0);
  header[32] = params.flags ?? 0x45; // UP (0x01) | UV (0x04) | AT (0x40)
  new DataView(header.buffer).setUint32(33, params.signCount ?? 0, false);

  const authData = concatBytes(header, aaguid, credLenBuf, params.credentialIdBytes, params.cosePublicKeyBytes);
  const attObj = encodeNoneAttestationObject(authData);
  return {
    clientDataJSONBase64Url: base64UrlEncode(clientDataBytes),
    attestationObjectBase64Url: base64UrlEncode(attObj),
  };
}

describe('mod-remote-access', () => {
  test('Noise-NK E2E handshake (P-256/AES-GCM & X25519/ChaCha20-Poly1305) binds transcript, SAS code, detects tampering & enforces counter monotonicity', async () => {
    const { identity: daemon } = await generateRelayIdentity();
    const { identity: attacker } = await generateRelayIdentity();

    // 1. P-256 + AES-256-GCM handshake
    const pending = await initiateRelayHandshake(daemon.rendezvousId, daemon.rawPublicKey);
    const { message2, channel: daemonCh } = await respondRelayHandshake(daemon, pending.message1);
    const clientCh = await completeRelayHandshake(pending, message2);

    // Matching SAS verification codes derived from transcriptHash
    expect(clientCh.verificationCode.numericCode).toBe(daemonCh.verificationCode.numericCode);
    expect(clientCh.verificationCode.words).toEqual(daemonCh.verificationCode.words);
    expect(clientCh.verificationCode.hexFingerprint).toBe(daemonCh.verificationCode.hexFingerprint);
    expect(clientCh.verificationCode.numericCode).toMatch(/^\d{6}$/);

    const rec0 = await clientCh.seal(new TextEncoder().encode('hello-0'));
    const rec1 = await clientCh.seal(new TextEncoder().encode('hello-1'));
    expect(new TextDecoder().decode(await daemonCh.open(rec0))).toBe('hello-0');

    // Replay of rec0 MUST be rejected
    await expect(daemonCh.open(rec0)).rejects.toThrow(/out-of-order|replayed/i);

    // Tampered ciphertext byte MUST fail authentication tag verification
    const tamperedRec1 = new Uint8Array(rec1);
    tamperedRec1[tamperedRec1.byteLength - 1] = (tamperedRec1[tamperedRec1.byteLength - 1] ?? 0) ^ 0xff;
    await expect(daemonCh.open(tamperedRec1)).rejects.toThrow();

    // Legitimate rec1 still opens cleanly because failed open did not advance recvCounter
    expect(new TextDecoder().decode(await daemonCh.open(rec1))).toBe('hello-1');

    // Closed channel refuses further seal/open
    clientCh.close();
    await expect(clientCh.seal(new TextEncoder().encode('after-close'))).rejects.toThrow(/closed/i);

    // MITM responder using wrong static identity fails confirmation tag
    const mitmPending = await initiateRelayHandshake(daemon.rendezvousId, daemon.rawPublicKey);
    const { message2: mitmMsg2 } = await respondRelayHandshake(attacker, mitmPending.message1);
    await expect(completeRelayHandshake(mitmPending, mitmMsg2)).rejects.toThrow(/authentication failed/i);

    // 2. X25519 + ChaCha20-Poly1305 Noise-NK handshake + Ed25519 identity signature
    expect(daemon.x25519PrivateKey).toBeDefined();
    expect(daemon.x25519RawPublicKey?.byteLength).toBe(32);
    expect(daemon.ed25519PrivateKey).toBeDefined();
    const edMsg = new TextEncoder().encode('ed25519-register-proof');
    const edSig = ed25519Sign(daemon.ed25519PrivateKey!, edMsg);
    expect(ed25519Verify(daemon.ed25519PublicKey!, edMsg, edSig)).toBe(true);

    const xPending = initiateX25519RelayHandshake(daemon.rendezvousId, daemon.x25519RawPublicKey!, 'chacha20-poly1305');
    const { message2: xMsg2, channel: xDaemonCh } = await respondX25519RelayHandshake(
      {
        rendezvousId: daemon.rendezvousId,
        x25519PrivateKey: daemon.x25519PrivateKey!,
        x25519RawPublicKey: daemon.x25519RawPublicKey!,
      },
      xPending.message1,
      'chacha20-poly1305',
    );
    const xClientCh = await completeX25519RelayHandshake(xPending, xMsg2);
    expect(xClientCh.cipherSuite).toBe('chacha20-poly1305');
    expect(xClientCh.verificationCode.numericCode).toBe(xDaemonCh.verificationCode.numericCode);

    const xSealed = await xClientCh.seal(new TextEncoder().encode('chacha-secret-payload'));
    expect(new TextDecoder().decode(await xDaemonCh.open(xSealed))).toBe('chacha-secret-payload');
    await expect(xDaemonCh.open(xSealed)).rejects.toThrow(/out-of-order|replayed/i);

    // RFC 8439 §2.8.2 official ChaCha20-Poly1305 AEAD test vector (bit-for-bit proof)
    const rfcKey = Uint8Array.from(Buffer.from('808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f', 'hex'));
    const rfcNonce = Uint8Array.from(Buffer.from('070000004041424344454647', 'hex'));
    const rfcAad = Uint8Array.from(Buffer.from('50515253c0c1c2c3c4c5c6c7', 'hex'));
    const rfcPt = new TextEncoder().encode("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.");
    const rfcOut = chacha20Poly1305Encrypt(rfcKey, rfcNonce, rfcPt, rfcAad);
    const rfcTagHex = Buffer.from(rfcOut.subarray(rfcOut.byteLength - 16)).toString('hex');
    expect(rfcTagHex).toBe('1ae10b594f09e26a7e902ecbd0600691');
    expect(new TextDecoder().decode(chacha20Poly1305Decrypt(rfcKey, rfcNonce, rfcOut, rfcAad))).toBe(new TextDecoder().decode(rfcPt));

    // Compact gvrelay1.* pairing codec round-trip + SSRF URL validation
    const encoded = encodeRelayPairingPayload({
      p: 1,
      u: 'wss://relay.example.test/ws',
      r: daemon.rendezvousId,
      k: daemon.publicKeyBase64Url,
      c: 'gvrc_secretcode',
      l: 'Home Mac',
    });
    expect(encoded.startsWith('gvrelay1.')).toBe(true);
    const decoded = decodeRelayPairingPayload(encoded);
    expect(decoded.r).toBe(daemon.rendezvousId);
    expect(decoded.c).toBe('gvrc_secretcode');

    // Relay URL validator rejects userinfo, non-loopback ws://, private/metadata IPs
    expect(() => validateRelayUrl('wss://user:pass@relay.example.test/ws')).toThrow(/credentials/i);
    expect(() => validateRelayUrl('ws://relay.example.test/ws')).toThrow(/wss:\/\//i);
    expect(() => validateRelayUrl('wss://169.254.169.254/ws')).toThrow(/metadata|restricted/i);
    expect(() => validateRelayUrl('wss://10.0.0.5/ws')).toThrow(/restricted/i);
  });

  test('Full E2EE bidirectional tunnel over real loopback Bun.serve WebSocket relay server proves zero-knowledge ciphertext, streaming overflow, and heartbeat', async () => {
    const db = new Database(':memory:');
    const secrets = memorySecrets();
    const svc = new RemoteAccessService(db, undefined, undefined, { secretStore: secrets });
    const identity = await svc.relayIdentity.getOrCreate();
    expect(secrets.map.has('GOODVIBES_RELAY_IDENTITY')).toBe(true);
    const mintedCode = svc.relayCodes.mint({ deviceId: 'dev_loopback', name: 'Loopback Phone' });

    const observedRelayFrames: Uint8Array[] = [];
    const bunRelay = createBunRelayServer({
      hostname: '127.0.0.1',
      port: 0,
      maxDaemons: 4,
      maxPipesPerDaemon: 8,
      onForwardBinary: ({ bytes }) => {
        observedRelayFrames.push(new Uint8Array(bytes));
      },
    });

    const reg = new RelayDaemonRegistration({
      identity,
      verifyRelayCode: (c) => svc.relayCodes.verify(c).valid,
      dispatchLocalRequest: async (req) => {
        if (req.path === '/api/stream') {
          async function* emitChunks(): AsyncIterable<Uint8Array> {
            for (let i = 0; i < 6; i += 1) {
              yield new TextEncoder().encode(`chunk-${i}|`);
            }
          }
          return {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
            stream: emitChunks(),
            streamMaxChunks: 2,
          };
        }
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({
            ok: true,
            viaRelay: req.headers[RELAY_VIA_HEADER],
            secretMarker: 'TOP_SECRET_CONFIDENTIAL_REPLY_9911',
          })),
        };
      },
    });

    try {
      // Health endpoint responds over loopback
      const healthResp = await fetch(bunRelay.healthUrl);
      expect(healthResp.status).toBe(200);

      // Connect daemon via real WebSocket
      const daemonWs = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });
      const registeredPromise = reg.waitUntilState('registered');
      reg.connectSocket(daemonWs);
      expect(await registeredPromise).toBe('registered');
      expect(await reg.sendPing(12345)).toBe(12345);

      // Connect client via real WebSocket + RelayTunnelClient
      const clientWs = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });
      const tunnelClient = new RelayTunnelClient(clientWs, {
        rendezvousId: identity.rendezvousId,
        daemonStaticPub: identity.rawPublicKey,
        relayCode: mintedCode.code,
      });
      await tunnelClient.connect();
      expect(tunnelClient.isConnected).toBe(true);
      expect(await tunnelClient.ping(54321)).toBe(54321);

      // Bidirectional E2EE HTTP request carrying sensitive plaintext
      const secretReqBody = 'CLIENT_SENSITIVE_REQUEST_TOKEN_7788';
      const resp = await tunnelClient.request({
        method: 'POST',
        path: '/api/secret-rpc',
        headers: { 'content-type': 'text/plain' },
        body: new TextEncoder().encode(secretReqBody),
      });
      expect(resp.status).toBe(200);
      const parsed = JSON.parse(new TextDecoder().decode(resp.body)) as { ok: boolean; viaRelay: string; secretMarker: string };
      expect(parsed.ok).toBe(true);
      expect(parsed.viaRelay).toBe('1');
      expect(parsed.secretMarker).toBe('TOP_SECRET_CONFIDENTIAL_REPLY_9911');

      // ZERO-KNOWLEDGE PROOF: none of the intercepted relay frames contain ANY plaintext string or relay code!
      expect(observedRelayFrames.length).toBeGreaterThanOrEqual(4);
      for (const frame of observedRelayFrames) {
        const asLatin1 = Buffer.from(frame).toString('latin1');
        expect(asLatin1).not.toContain('CLIENT_SENSITIVE_REQUEST_TOKEN_7788');
        expect(asLatin1).not.toContain('TOP_SECRET_CONFIDENTIAL_REPLY_9911');
        expect(asLatin1).not.toContain('/api/secret-rpc');
        expect(asLatin1).not.toContain(mintedCode.code);
      }

      // Streaming response with bounded pump overflow signaling
      let overflowCount = 0;
      const streamResp = await tunnelClient.request({
        method: 'GET',
        path: '/api/stream',
        stream: {
          onOverflow: (dropped) => { overflowCount += dropped; },
        },
      });
      expect(streamResp.status).toBe(200);
      expect(overflowCount).toBeGreaterThan(0);
      expect(streamResp.overflowDroppedChunks).toBe(overflowCount);
      expect(new TextDecoder().decode(streamResp.body)).toContain('chunk-0|');

      tunnelClient.close('test-complete');
    } finally {
      reg.stop();
      bunRelay.stop();
      svc.dispose();
      db.close();
    }
  });

  test('RelayServer enforces room limits, frame size limits, rate limits, protocol version, and RelayReachabilityController double-gating + SSRF-safe probe', async () => {
    // 1. RelayServer capacity, protocol-version, oversize, and rate limits
    const { identity: d1 } = await generateRelayIdentity();
    const { identity: d2 } = await generateRelayIdentity();
    const srv = new RelayServer({
      maxDaemons: 1,
      maxPipes: 2,
      maxPipesPerDaemon: 1,
      maxMessageBytes: 128,
      rateLimitPerMin: 5,
    });

    // Wrong protocol version rejected
    const badVer = createMemoryRelaySocketPair('198.51.100.1');
    const badVerTexts: string[] = [];
    badVer.left.onText((t) => badVerTexts.push(t));
    srv.attach(badVer.right);
    badVer.left.sendText(JSON.stringify({ type: 'register', version: 99, rid: d1.rendezvousId, pub: d1.publicKeyBase64Url }));
    expect(badVerTexts.some((t) => t.includes('"protocol-version"'))).toBe(true);

    // Register daemon 1
    const reg1 = new RelayDaemonRegistration({
      identity: d1,
      dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
    });
    const pair1 = createMemoryRelaySocketPair('198.51.100.2');
    srv.attach(pair1.right);
    const p1Reg = reg1.waitUntilState('registered');
    reg1.connectSocket(pair1.left);
    expect(await p1Reg).toBe('registered');

    // Daemon 2 rejected by maxDaemons=1 capacity limit
    const reg2 = new RelayDaemonRegistration({
      identity: d2,
      dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
    });
    const pair2 = createMemoryRelaySocketPair('198.51.100.3');
    const pair2Texts: string[] = [];
    pair2.left.onText((t) => pair2Texts.push(t));
    srv.attach(pair2.right);
    reg2.connectSocket(pair2.left);
    // Allow async ECDSA verify microtasks to flush
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(srv.stats().registeredDaemons).toBe(1);

    // Client 1 connects -> fills maxPipesPerDaemon=1; Client 2 gets pipe-limit
    const c1 = createMemoryRelaySocketPair('198.51.100.4');
    const c1Texts: string[] = [];
    c1.left.onText((t) => c1Texts.push(t));
    srv.attach(c1.right);
    c1.left.sendText(JSON.stringify({ type: 'connect', version: 1, rid: d1.rendezvousId }));
    expect(c1Texts.some((t) => t.includes('"connected"'))).toBe(true);

    const c2 = createMemoryRelaySocketPair('198.51.100.5');
    const c2Texts: string[] = [];
    c2.left.onText((t) => c2Texts.push(t));
    srv.attach(c2.right);
    c2.left.sendText(JSON.stringify({ type: 'connect', version: 1, rid: d1.rendezvousId }));
    expect(c2Texts.some((t) => t.includes('"pipe-limit"'))).toBe(true);

    // Oversize binary frame rejected by maxMessageBytes=128 and evicts the offending pipe
    c1.left.sendBinary(new Uint8Array(256));
    expect(c1Texts.some((t) => t.includes('"message-too-large"'))).toBe(true);
    expect(srv.stats().activePipes).toBe(0);

    // P2-5: Authenticated pings are NEVER rate-limited; ONLY register/connect handshakes trip the rate limit!
    const rl = createMemoryRelaySocketPair('198.51.100.99');
    const rlTexts: string[] = [];
    rl.left.onText((t) => rlTexts.push(t));
    srv.attach(rl.right);
    for (let i = 0; i < 8; i += 1) {
      rl.left.sendText(JSON.stringify({ type: 'ping', ts: i }));
    }
    expect(rlTexts.filter((t) => t.includes('"pong"')).length).toBe(8);
    expect(rlTexts.some((t) => t.includes('"rate-limited"'))).toBe(false);

    // 6 connect handshakes from same IP trip rateLimitPerMin=5
    const rlHandshakeTexts: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const pair = createMemoryRelaySocketPair('198.51.100.99');
      pair.left.onText((t) => rlHandshakeTexts.push(t));
      srv.attach(pair.right);
      pair.left.sendText(JSON.stringify({ type: 'connect', version: 1, rid: 'rid_missing' }));
    }
    expect(rlHandshakeTexts.some((t) => t.includes('"rate-limited"'))).toBe(true);
    reg1.stop();
    reg2.stop();

    // 2. RelayReachabilityController double-gating + status words
    const db = new Database(':memory:');
    const svc = new RemoteAccessService(db, undefined, undefined, { secretStore: memorySecrets() });
    let enabled = false;
    let flag = true;
    const ctrl = new RelayReachabilityController({
      config: () => ({ enabled, url: 'wss://relay.example.test/ws', label: 'Workstation' }),
      featureFlagEnabled: () => flag,
      identityStore: svc.relayIdentity,
      openSocket: async () => createMemoryRelaySocketPair().left,
      dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
    });
    expect(ctrl.status).toBe('disabled');
    expect(ctrl.statusWords).toContain('turned off');
    expect(describeRelayStatus('registered', 'wss://relay.example.test/ws')).toContain('Registered with the relay');
    expect(await ctrl.mintPairing('gvrc_123')).toBeNull();

    enabled = true;
    flag = false;
    expect(ctrl.isEnabled()).toBe(false);
    flag = true;
    expect(ctrl.isEnabled()).toBe(true);
    const minted = await ctrl.mintPairing('gvrc_123');
    expect(minted?.encoded.startsWith('gvrelay1.')).toBe(true);
    ctrl.dispose();
    svc.dispose();
    db.close();

    // 3. SSRF-safe DNS-pinned reachability probe (rejects metadata, private DNS rebinding, 3xx redirects, accepts 200 OK)
    await expect(probeRelayReachability('wss://169.254.169.254/ws')).rejects.toThrow(/metadata|restricted/i);
    await expect(
      probeRelayReachability('wss://rebind.example.test/ws', {
        dnsLookupFn: async () => [{ address: '127.0.0.1' }],
      }),
    ).rejects.toThrow(/restricted/i);

    const redirectProbe = await probeRelayReachability('wss://relay.example.test/ws', {
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
      requestFn: async () => new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/' } }),
    });
    expect(redirectProbe.reachable).toBe(false);
    expect(redirectProbe.error).toMatch(/redirect/i);

    const okProbe = await probeRelayReachability('wss://relay.example.test/ws', {
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
      requestFn: async () => new Response('{"ok":true}', { status: 200 }),
    });
    expect(okProbe.reachable).toBe(true);
    expect(okProbe.status).toBe(200);
  });

  test('TunnelFragmentJoiner reassembles multi-fragment messages and rejects oversize or out-of-order frames', () => {
    const joiner = new TunnelFragmentJoiner(50_000);
    const bigBody = 'x'.repeat(8_000);
    const encoded = encodeTunnelMessage({ kind: 'response', id: 'req1', status: 200, headers: {}, bodyBase64: bigBody });
    const frags = fragmentTunnelBytes('req1', encoded, 2_048);
    expect(frags.length).toBeGreaterThan(2);

    let last = joiner.feed(frags[0]!);
    expect(last.state).toBe('pending');
    for (let i = 1; i < frags.length; i += 1) {
      last = joiner.feed(frags[i]!);
    }
    expect(last.state).toBe('complete');
    if (last.state === 'complete' && last.message.kind === 'response') {
      expect(last.message.bodyBase64).toBe(bigBody);
    }

    const ooo = joiner.feed(frags[1]!);
    expect(ooo.state).toBe('error');
    if (ooo.state === 'error') expect(ooo.code).toBe('malformed');

    const tinyJoiner = new TunnelFragmentJoiner(500);
    const tooBig = tinyJoiner.feed(frags[0]!);
    expect(tooBig.state).toBe('error');
    if (tooBig.state === 'error') expect(tooBig.code).toBe('too-large');

    const pump = new DaemonStreamPump(2);
    expect(pump.enqueue(new Uint8Array([1]))).toBe(true);
    expect(pump.enqueue(new Uint8Array([2]))).toBe(true);
    expect(pump.enqueue(new Uint8Array([3]))).toBe(false);
    const drained = pump.drain(10);
    expect(drained.chunks.length).toBe(2);
    expect(drained.droppedChunks).toBe(1);
    pump.close();
  });

  test('WebAuthn registration & assertion verify real node:crypto EC2 P-256, Ed25519, and RS256 credentials and enforce step-up dispatch policy', async () => {
    const db = new Database(':memory:');
    const svc = new RemoteAccessService(db);

    try {
      // Lockout guard refuses enabling step-up when 0 passkeys exist
      expect(svc.stepUp.admitStepUpRequirement(true).admitted).toBe(false);

      // 1. Real node:crypto EC2 P-256 registration ceremony (`webauthn.create` + CBOR attestationObject)
      const ecPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const spkiDer = ecPair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
      const rawP256 = new Uint8Array(spkiDer.subarray(spkiDer.length - 65));
      const coseP256 = encodeCoseP256PublicKey(rawP256);
      const credIdBytes = new TextEncoder().encode('node-ec2-cred-1');

      // Registration over relay MUST be refused
      expect(() => svc.stepUp.mintRegistrationChallenge({
        principalId: 'owner',
        rpId: 'goodvibes.example.test',
        label: 'MacBook TouchID',
        viaRelay: true,
      })).toThrow(/forbidden|direct local connection/i);

      const regChallenge = svc.stepUp.mintRegistrationChallenge({
        principalId: 'owner',
        rpId: 'goodvibes.example.test',
        label: 'MacBook TouchID',
      });
      const regPayload = buildRegistrationPayload({
        challenge: regChallenge.challenge,
        origin: 'https://goodvibes.example.test',
        rpId: 'goodvibes.example.test',
        credentialIdBytes: credIdBytes,
        cosePublicKeyBytes: coseP256,
        signCount: 1,
      });

      const registered = svc.stepUp.completeRegistration({
        challenge: regChallenge.challenge,
        registration: regPayload,
        expectedOrigin: 'https://goodvibes.example.test',
      });
      expect(registered.algorithm).toBe('ES256');
      expect(registered.signCount).toBe(1);
      expect(svc.stepUp.admitStepUpRequirement(true).admitted).toBe(true);

      // Sign a real WebAuthn assertion using node:crypto createSign('SHA256') (canonical ASN.1 DER)
      const signEcAssertion = (opts: {
        readonly challenge: string;
        readonly origin?: string | undefined;
        readonly rpId?: string | undefined;
        readonly signCount: number;
        readonly flags?: number | undefined;
      }): string => {
        const clientDataBytes = new TextEncoder().encode(JSON.stringify({
          type: 'webauthn.get',
          challenge: opts.challenge,
          origin: opts.origin ?? 'https://goodvibes.example.test',
        }));
        const authData = new Uint8Array(37);
        authData.set(sha256Bytes(opts.rpId ?? 'goodvibes.example.test'), 0);
        authData[32] = opts.flags ?? 0x05; // UP | UV
        new DataView(authData.buffer).setUint32(33, opts.signCount, false);
        const signedPayload = concatBytes(authData, sha256Bytes(clientDataBytes));
        const signer = createSign('SHA256');
        signer.update(signedPayload);
        signer.end();
        const derSig = signer.sign(ecPair.privateKey);
        return encodeStepUpAssertionHeader({
          credentialId: registered.credentialId,
          clientDataJSONBase64Url: base64UrlEncode(clientDataBytes),
          authenticatorDataBase64Url: base64UrlEncode(authData),
          signatureBase64Url: base64UrlEncode(new Uint8Array(derSig.buffer, derSig.byteOffset, derSig.byteLength)),
        });
      };

      const binding = { method: 'POST', path: '/api/rpc', principalId: 'owner' };
      const ch1 = svc.stepUp.mintChallenge(binding);
      const assertion1 = signEcAssertion({ challenge: ch1.challenge, signCount: 2 });

      const ok = await svc.stepUp.evaluateStepUp({
        viaRelay: true,
        mutating: true,
        requireStepUp: true,
        binding,
        expectedOrigin: 'https://goodvibes.example.test',
        expectedRpId: 'goodvibes.example.test',
        assertionHeader: assertion1,
      });
      expect(ok.allowed).toBe(true);

      // Replay rejected
      const replay = await svc.stepUp.evaluateStepUp({
        viaRelay: true,
        mutating: true,
        requireStepUp: true,
        binding,
        expectedOrigin: 'https://goodvibes.example.test',
        expectedRpId: 'goodvibes.example.test',
        assertionHeader: assertion1,
      });
      expect(replay.allowed).toBe(false);
      expect(replay.refusalCode).toBe('challenge-expired');

      // Sign-count rollback (2 <= 2) rejected
      const ch2 = svc.stepUp.mintChallenge(binding);
      const regressed = await svc.stepUp.evaluateStepUp({
        viaRelay: true,
        mutating: true,
        requireStepUp: true,
        binding,
        expectedOrigin: 'https://goodvibes.example.test',
        expectedRpId: 'goodvibes.example.test',
        assertionHeader: signEcAssertion({ challenge: ch2.challenge, signCount: 2 }),
      });
      expect(regressed.allowed).toBe(false);
      expect(regressed.refusalCode).toBe('sign-count-regression');

      // Wrong rpIdHash rejected
      const ch3 = svc.stepUp.mintChallenge(binding);
      const badRp = await svc.stepUp.evaluateStepUp({
        viaRelay: true,
        mutating: true,
        requireStepUp: true,
        binding,
        expectedOrigin: 'https://goodvibes.example.test',
        expectedRpId: 'goodvibes.example.test',
        assertionHeader: signEcAssertion({ challenge: ch3.challenge, rpId: 'evil.example.test', signCount: 3 }),
      });
      expect(badRp.allowed).toBe(false);
      expect(badRp.refusalCode).toBe('rp-id-hash-mismatch');

      // Wrong origin rejected
      const ch4 = svc.stepUp.mintChallenge(binding);
      const badOrigin = await svc.stepUp.evaluateStepUp({
        viaRelay: true,
        mutating: true,
        requireStepUp: true,
        binding,
        expectedOrigin: 'https://goodvibes.example.test',
        expectedRpId: 'goodvibes.example.test',
        assertionHeader: signEcAssertion({ challenge: ch4.challenge, origin: 'https://phish.example.test', signCount: 3 }),
      });
      expect(badOrigin.allowed).toBe(false);
      expect(badOrigin.refusalCode).toBe('origin-mismatch');

      // Missing UV flag rejected when requireUserVerification is true
      const ch5 = svc.stepUp.mintChallenge(binding);
      const noUv = await svc.stepUp.evaluateStepUp({
        viaRelay: true,
        mutating: true,
        requireStepUp: true,
        binding,
        expectedOrigin: 'https://goodvibes.example.test',
        expectedRpId: 'goodvibes.example.test',
        assertionHeader: signEcAssertion({ challenge: ch5.challenge, flags: 0x01, signCount: 3 }),
      });
      expect(noUv.allowed).toBe(false);
      expect(noUv.refusalCode).toBe('user-not-verified');

      // 2. Ed25519 (OKP / EdDSA) COSE verification
      const edKp = generateEd25519KeyPair();
      const edCoseB64 = base64UrlEncode(encodeCoseEd25519PublicKey(edKp.rawPublicKey));
      const edClientData = new TextEncoder().encode(JSON.stringify({
        type: 'webauthn.get',
        challenge: 'ed-chal-1',
        origin: 'https://goodvibes.example.test',
      }));
      const edAuthData = new Uint8Array(37);
      edAuthData.set(sha256Bytes('goodvibes.example.test'), 0);
      edAuthData[32] = 0x05;
      new DataView(edAuthData.buffer).setUint32(33, 5, false);
      const edSig = ed25519Sign(edKp.privateKey, concatBytes(edAuthData, sha256Bytes(edClientData)));
      const edRes = await verifyWebAuthnAssertion({
        assertion: {
          credentialId: 'ed-cred-1',
          clientDataJSONBase64Url: base64UrlEncode(edClientData),
          authenticatorDataBase64Url: base64UrlEncode(edAuthData),
          signatureBase64Url: base64UrlEncode(edSig),
        },
        publicKeyCoseBase64Url: edCoseB64,
        expectedChallengeBase64Url: 'ed-chal-1',
        expectedOrigin: 'https://goodvibes.example.test',
        expectedRpId: 'goodvibes.example.test',
        previousSignCount: 4,
      });
      expect(edRes.ok).toBe(true);
      expect(edRes.nextSignCount).toBe(5);

      // 3. RSA RS256 COSE verification
      const rsaKp = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const rsaJwk = rsaKp.publicKey.export({ format: 'jwk' });
      const rsaMod = Buffer.from(rsaJwk.n!, 'base64url');
      const rsaExp = Buffer.from(rsaJwk.e!, 'base64url');
      const rsaCoseB64 = base64UrlEncode(encodeCoseRs256PublicKey(
        new Uint8Array(rsaMod.buffer, rsaMod.byteOffset, rsaMod.byteLength),
        new Uint8Array(rsaExp.buffer, rsaExp.byteOffset, rsaExp.byteLength),
      ));
      const rsaClientData = new TextEncoder().encode(JSON.stringify({
        type: 'webauthn.get',
        challenge: 'rsa-chal-1',
        origin: 'https://goodvibes.example.test',
      }));
      const rsaAuthData = new Uint8Array(37);
      rsaAuthData.set(sha256Bytes('goodvibes.example.test'), 0);
      rsaAuthData[32] = 0x05;
      new DataView(rsaAuthData.buffer).setUint32(33, 1, false);
      const rsaSigner = createSign('SHA256');
      rsaSigner.update(concatBytes(rsaAuthData, sha256Bytes(rsaClientData)));
      rsaSigner.end();
      const rsaSig = rsaSigner.sign(rsaKp.privateKey);
      const rsaRes = await verifyWebAuthnAssertion({
        assertion: {
          credentialId: 'rsa-cred-1',
          clientDataJSONBase64Url: base64UrlEncode(rsaClientData),
          authenticatorDataBase64Url: base64UrlEncode(rsaAuthData),
          signatureBase64Url: base64UrlEncode(new Uint8Array(rsaSig.buffer, rsaSig.byteOffset, rsaSig.byteLength)),
        },
        publicKeyCoseBase64Url: rsaCoseB64,
        expectedChallengeBase64Url: 'rsa-chal-1',
        expectedOrigin: ['https://goodvibes.example.test'],
        expectedRpId: 'goodvibes.example.test',
        previousSignCount: 0,
      });
      expect(rsaRes.ok).toBe(true);

      // 4. Policy gating (`callNeedsStepUp` + `wrapDispatchWithStepUp`)
      expect(callNeedsStepUp({ riskClass: 'read' }, 'POST')).toBe(false);
      expect(callNeedsStepUp({ riskClass: 'write' }, 'GET')).toBe(true);
      expect(callNeedsStepUp({ scopes: ['read:sessions'] }, 'POST')).toBe(false);
      expect(callNeedsStepUp({ scopes: ['session:write'] }, 'GET')).toBe(true);
      expect(callNeedsStepUp(null, 'GET')).toBe(false);
      expect(callNeedsStepUp(null, 'POST')).toBe(true);

      const rc = svc.relayCodes.mint({ deviceId: 'dev_gate', name: 'Phone' });
      const wrapped = wrapDispatchWithStepUp(
        async () => ({ status: 200, headers: {}, body: new TextEncoder().encode('executed') }),
        {
          relayEnabled: () => true,
          requireStepUp: () => true,
          rendezvousId: () => 'rid_test',
          relayCodeAdmits: (c) => Boolean(c && svc.relayCodes.verify(c).valid),
          expectedOrigin: () => 'https://goodvibes.example.test',
          expectedRpId: () => 'goodvibes.example.test',
        },
        svc.stepUp,
        {
          methodFacts: () => null,
          principalId: () => 'owner',
        },
      );

      // Direct local POST passes without step-up
      const directResp = await wrapped({
        method: 'POST',
        path: '/api/rpc',
        headers: {},
        signal: new AbortController().signal,
      });
      expect(directResp.status).toBe(200);

      // Relayed GET passes without step-up
      const relayedRead = await wrapped({
        method: 'GET',
        path: '/api/sessions',
        headers: { [RELAY_VIA_HEADER]: '1', [RELAY_CODE_HEADER]: rc.code },
        signal: new AbortController().signal,
      });
      expect(relayedRead.status).toBe(200);

      // Relayed POST without step-up header blocked with 428 STEP_UP_REQUIRED
      const blockedMut = await wrapped({
        method: 'POST',
        path: '/api/rpc',
        headers: { [RELAY_VIA_HEADER]: '1', [RELAY_CODE_HEADER]: rc.code },
        signal: new AbortController().signal,
      });
      expect(blockedMut.status).toBe(428);

      // Relayed POST with valid WebAuthn assertion succeeds
      const chGate = svc.stepUp.mintChallenge({ method: 'POST', path: '/api/rpc', principalId: 'owner', rendezvousId: 'rid_test' });
      const allowedMut = await wrapped({
        method: 'POST',
        path: '/api/rpc',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: rc.code,
          [STEP_UP_ASSERTION_HEADER]: signEcAssertion({ challenge: chGate.challenge, signCount: 10 }),
        },
        signal: new AbortController().signal,
      });
      expect(allowedMut.status).toBe(200);

      // Web Crypto P-256 helper check remains green
      const webKp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
      const webRaw = new Uint8Array(await crypto.subtle.exportKey('raw', webKp.publicKey));
      svc.stepUp.registerCredential({
        credentialId: 'web-cred-2',
        publicKeyCoseBase64Url: base64UrlEncode(encodeCoseP256PublicKey(webRaw)),
        label: 'WebAuthn Helper',
      });
      const chWeb = svc.stepUp.mintChallenge(binding);
      const webHdr = await buildSignedWebAuthnAssertion({
        keyPair: webKp,
        credentialId: 'web-cred-2',
        challenge: chWeb.challenge,
        origin: 'https://goodvibes.example.test',
        rpId: 'goodvibes.example.test',
        signCount: 1,
      });
      const webOk = await svc.stepUp.evaluateStepUp({
        viaRelay: true,
        mutating: true,
        requireStepUp: true,
        binding,
        expectedOrigin: 'https://goodvibes.example.test',
        expectedRpId: 'goodvibes.example.test',
        assertionHeader: webHdr,
      });
      expect(webOk.allowed).toBe(true);
    } finally {
      svc.dispose();
      db.close();
    }
  });

  test('Pairing authority sync snapshots propagate revocations monotonically, companion tokens & continuations enforce security invariants, and origin posture + guided HTTPS + lazy module lifecycle hold', async () => {
    const primaryDb = new Database(':memory:');
    const replicaDb = new Database(':memory:');
    const primary = new RemoteAccessService(primaryDb);
    const replica = new RemoteAccessService(replicaDb);

    try {
      // 1. Pair parent & child devices on Primary, sync snapshot to Replica
      const parentOffer = primary.createPairingCode({ scopes: ['session:read', 'session:write'] });
      const parent = primary.redeemPairingCode({ code: parentOffer.code, deviceName: 'Primary Phone', principalId: 'op-1' });
      const childOffer = primary.createPairingCode({ scopes: ['session:read'], mintedBy: parent.device.id });
      const child = primary.redeemPairingCode({ code: childOffer.code, deviceName: 'Child Tablet', principalId: 'op-2' });

      const snapBeforeRevoke = primary.authority.exportSnapshot({ includeTokenHashes: true });
      expect(snapBeforeRevoke.revision).toBeGreaterThanOrEqual(2);

      // Tampered digest MUST fail closed
      expect(() => replica.authority.applySnapshot({ ...snapBeforeRevoke, revision: snapBeforeRevoke.revision + 1 })).toThrow(/integrity digest/i);

      const sync1 = replica.authority.applySnapshot(snapBeforeRevoke);
      expect(sync1.applied).toBe(true);
      expect(sync1.devicesMerged).toBe(2);
      expect(replica.verifyDeviceToken(parent.device.id, parent.bearerToken).valid).toBe(true);
      expect(replica.verifyDeviceToken(child.device.id, child.bearerToken).valid).toBe(true);

      // 2. Native continuation handoff on Replica (scope-narrowed, single-use, cascade-invalidated on revocation)
      expect(() => replica.continuations.mint({
        deviceId: child.device.id,
        principalId: 'op-2',
        targetSurface: 'desktop',
        scopes: ['admin'], // exceeds child's ['session:read']
      })).toThrow(/exceed parent device scopes/i);

      const cont1 = replica.continuations.mint({
        deviceId: parent.device.id,
        principalId: 'op-1',
        targetSurface: 'desktop',
        sessionId: 'sess-42',
        scopes: ['session:read'],
      });
      const redeemedCont = replica.continuations.redeem(cont1.continuationToken);
      expect(redeemedCont.sessionId).toBe('sess-42');
      expect(redeemedCont.scopes).toEqual(['session:read']);
      // Replay of continuation fails
      expect(() => replica.continuations.redeem(cont1.continuationToken)).toThrow(/invalid|expired|already used/i);

      // Mint a second pending continuation to prove synced revocation invalidates it!
      const contPending = replica.continuations.mint({
        deviceId: parent.device.id,
        principalId: 'op-1',
        targetSurface: 'mobile',
        scopes: ['session:read'],
      });

      // 3. Revoke parent on Primary -> cascades to child -> sync to Replica
      const replicaRevokedHookIds: string[] = [];
      const replicaRevokedEvents: string[] = [];
      const unsubRev = replica.authority.onRevoked((ev) => replicaRevokedEvents.push(...ev.deviceIds));

      expect(primary.revokeDevice(parent.device.id, 'lost device')).toBe(true);
      const snapAfterRevoke = primary.authority.exportSnapshot({ includeTokenHashes: true });
      const sync2 = replica.authority.applySnapshot(snapAfterRevoke, {
        onDeviceRevoked: (id) => replicaRevokedHookIds.push(id),
      });
      unsubRev();

      expect(sync2.revocationsPropagated).toContain(parent.device.id);
      expect(sync2.revocationsPropagated).toContain(child.device.id);
      expect(replicaRevokedHookIds).toContain(parent.device.id);
      expect(replicaRevokedEvents).toContain(child.device.id);
      expect(replica.verifyDeviceToken(parent.device.id, parent.bearerToken).valid).toBe(false);
      expect(replica.verifyDeviceToken(child.device.id, child.bearerToken).valid).toBe(false);
      expect(() => replica.continuations.redeem(contPending.continuationToken)).toThrow();

      // Monotonic revocation-wins: replaying the OLD pre-revocation snapshot MUST NOT resurrect revoked devices
      const syncStale = replica.authority.applySnapshot(snapBeforeRevoke);
      expect(syncStale.applied).toBe(false);
      expect(replica.verifyDeviceToken(parent.device.id, parent.bearerToken).valid).toBe(false);

      // 4. Companion operator tokens (mint, verify, rotate, revoke)
      const cmp = primary.companionTokens.mint({ surface: 'desktop' });
      expect(cmp.token.startsWith('gv_')).toBe(true);
      expect(primary.companionTokens.verify(cmp.token).valid).toBe(true);
      const rotated = primary.companionTokens.rotate(cmp.record.id);
      expect(primary.companionTokens.verify(cmp.token).valid).toBe(false);
      expect(primary.companionTokens.verify(rotated.token).valid).toBe(true);
      expect(primary.companionTokens.revoke(rotated.record.id)).toBe(true);
      expect(primary.companionTokens.verify(rotated.token).valid).toBe(false);

      // 5. Multi-offer pairing handoff + attemptId idempotency (zero duplicate relay codes!)
      const codesBefore = primary.relayCodes.list().length;
      const h1 = await primary.createPairingHandoff({
        baseUrl: 'https://goodvibes.example.test',
        offers: ['notifications', 'relay', 'passkey'],
        relayUrl: 'wss://relay.example.test/ws',
        attemptId: 'att-idempotent-1',
        includeQr: true,
      });
      const h2 = await primary.createPairingHandoff({
        baseUrl: 'https://goodvibes.example.test',
        offers: ['notifications', 'relay', 'passkey'],
        relayUrl: 'wss://relay.example.test/ws',
        attemptId: 'att-idempotent-1',
        includeQr: true,
      });
      expect(h1.code).toBe(h2.code);
      expect(h1.relayPairing).toBe(h2.relayPairing);
      expect(h1.qr?.svg).toContain('<svg');
      expect(primary.relayCodes.list().length).toBe(codesBefore + 1);

      // 6. Origin posture classification + stable host + Tailscale & Guided HTTPS
      expect(evaluateOriginPosture('http://127.0.0.1:4878').posture).toBe('loopback');
      expect(evaluateOriginPosture('http://192.168.1.42:4878').posture).toBe('lan-http');
      expect(evaluateOriginPosture('https://192.168.1.42:4878').posture).toBe('lan-https');
      expect(evaluateOriginPosture('https://box.tailnet.ts.net').posture).toBe('tailscale');
      expect(evaluateOriginPosture('https://demo.trycloudflare.com').posture).toBe('cloudflare');
      expect(evaluateOriginPosture('wss://relay.example.test/ws').posture).toBe('relay');
      expect(evaluateOriginPosture('https://app.example.test').posture).toBe('public-https');
      expect(evaluateOriginPosture('not-a-url').posture).toBe('invalid');

      const ts = await detectTailscale({
        port: 4878,
        whichFn: () => '/usr/bin/tailscale',
        runner: {
          runAsync: async () => ({
            status: 0,
            stdout: JSON.stringify({
              BackendState: 'Running',
              Self: { DNSName: 'devbox.tailnet.ts.net.', TailscaleIPs: ['100.64.0.9'] },
            }),
            stderr: '',
          }),
        },
      });
      expect(ts.installed).toBe(true);
      expect(ts.loggedIn).toBe(true);
      expect(ts.httpsUrl).toBe('https://devbox.tailnet.ts.net');

      const inspected = await inspectGuidedHttps({
        port: 4878,
        whichFn: (b) => (b === 'tailscale' ? '/usr/bin/tailscale' : null),
        tailscaleRunner: {
          runAsync: async () => ({
            status: 0,
            stdout: JSON.stringify({
              BackendState: 'Running',
              Self: { DNSName: 'devbox.tailnet.ts.net.', TailscaleIPs: ['100.64.0.9'] },
            }),
            stderr: '',
          }),
        },
      });
      expect(inspected.recommendedKind).toBe('tailscale');
      expect(detectGuidedHttpsOptions(() => null).some((o) => o.kind === 'built-in' && o.available)).toBe(true);

      const stable = resolveStableHost({
        hostname: 'workstation',
        gatewayInterfaceIp: '192.168.1.20',
        tailscale: { up: true, magicDnsName: 'devbox.tailnet.ts.net.' },
      });
      expect(stable.kind).toBe('tailscale-magicdns');
      expect(stable.host).toBe('devbox.tailnet.ts.net');
      expect(stable.alternateHost).toBe('192.168.1.20');
    } finally {
      primary.dispose();
      replica.dispose();
      primaryDb.close();
      replicaDb.close();
    }

    // 7. Strictly lazy defineModule + accurate riskClass + clean dispose()
    const lazyDb = new Database(':memory:');
    try {
      let readyService: RemoteAccessService | null | undefined;
      const mod = createRemoteAccessModule(lazyDb, undefined, (s) => { readyService = s; });

      // Before setup(): ZERO SQLite tables exist
      const tablesBefore = lazyDb.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'mod_%'",
      ).all();
      expect(tablesBefore.length).toBe(0);
      expect(readyService).toBeUndefined();

      const riskByMethod = new Map<string, string>();
      const ctx: ModuleContext = {
        registerRpc<TInput, TOutput>(reg: RpcMethodRegistration<TInput, TOutput>) {
          riskByMethod.set(reg.method, reg.riskClass);
        },
        publishEvent() {
          throw new Error('Unexpected publishEvent call');
        },
      };
      await mod.setup(ctx);
      expect(readyService).not.toBeNull();
      expect(riskByMethod.get('remote.listDevices')).toBe('admin');
      expect(riskByMethod.get('remote.createPairingCode')).toBe('admin');
      expect(riskByMethod.get('remote.renameDevice')).toBe('admin');
      expect(riskByMethod.get('remote.revokeDevice')).toBe('admin');
      expect(riskByMethod.get('relay.identity.get')).toBe('admin');
      expect(riskByMethod.get('relay.codes.list')).toBe('admin');
      expect(riskByMethod.get('stepup.credentials.list')).toBe('admin');
      expect(riskByMethod.get('stepup.registration.begin')).toBe('admin');
      expect(riskByMethod.get('pairing.authority.snapshot')).toBe('admin');
      expect(riskByMethod.get('pairing.authority.sync')).toBe('admin');
      expect(riskByMethod.get('pairing.companion.mint')).toBe('admin');
      expect(riskByMethod.get('remote.registerPush')).toBe('write');
      expect(riskByMethod.get('remote.dispatchPush')).toBe('network');

      // Every registered RPC is listed in manifest.capabilities
      for (const method of riskByMethod.keys()) {
        expect(mod.manifest.capabilities).toContain(method);
      }

      await mod.dispose?.();
      expect(readyService).toBeNull();
    } finally {
      lazyDb.close();
    }
  });

  test('pairing handoff relay re-binding, QR v10..15, pre-mint SSRF validation, 3-level BFS cascade, canonical digest, guidedHttps host guard, loopback ws posture & attemptCache', async () => {
    const db = new Database(':memory:');
    let now = 5_000_000;
    const svc = new RemoteAccessService(db, () => now, undefined, { secretStore: memorySecrets() });

    try {
      // P1-2: Invalid relayUrl in createPairingHandoff leaves 0 rows in mod_pairing_codes & mod_relay_codes
      await expect(svc.createPairingHandoff({
        baseUrl: 'https://goodvibes.example.test',
        offers: ['relay'],
        relayUrl: 'wss://169.254.169.254/ws',
      })).rejects.toThrow(/metadata|restricted/i);
      expect(svc.relayCodes.list(true).length).toBe(0);
      expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_pairing_codes').get()?.c).toBe(0);

      // P1-1: createPairingHandoff -> redeemPairingCode re-binds relay code from pair_... to dev_... -> revokeDevice cascades!
      const handoff = await svc.createPairingHandoff({
        baseUrl: 'https://goodvibes.example.test',
        offers: ['notifications', 'relay'],
        relayUrl: 'wss://relay.goodvibes.dev/ws',
        label: 'Phone Handoff',
        attemptId: 'att-rebind-1',
      });
      expect(handoff.relayPairing).toBeDefined();
      const decodedPairing = decodeRelayPairingPayload(handoff.relayPairing!);
      expect(svc.relayCodes.verify(decodedPairing.c).valid).toBe(true);

      // P3-6: attemptCache rejects mismatched scopes/mintedBy before redeem
      expect(() => svc.createPairingCode({
        attemptId: 'att-rebind-1',
        scopes: ['admin'],
      })).toThrow(/different scopes|mintedBy/i);

      const redeemed = svc.redeemPairingCode({
        code: handoff.code,
        deviceName: 'Phone A',
        principalId: 'op-a',
      });
      // Relay code is now bound to redeemed.device.id (dev_...) and still valid until device revocation
      const boundCodes = svc.relayCodes.list(false);
      expect(boundCodes.some((c) => c.deviceId === redeemed.device.id)).toBe(true);
      expect(boundCodes.some((c) => c.deviceId.startsWith('pair_'))).toBe(false);

      // P3-6: attemptCache evicted on redeem — reusing attemptId mints a brand-new code instead of returning consumed one
      const afterRedeemOffer = svc.createPairingCode({ attemptId: 'att-rebind-1', scopes: ['session:read', 'session:write'] });
      expect(afterRedeemOffer.code).not.toBe(handoff.code);

      // Revoking redeemed device cascades revocation to its re-bound relay code!
      expect(svc.revokeDevice(redeemed.device.id)).toBe(true);
      expect(svc.relayCodes.verify(decodedPairing.c).valid).toBe(false);

      // P1-1: Expired unredeemed pair_... relay code is revoked automatically
      const expiringHandoff = await svc.createPairingHandoff({
        baseUrl: 'https://goodvibes.example.test',
        offers: ['relay'],
        relayUrl: 'wss://relay.goodvibes.dev/ws',
        ttlMs: 30_000,
      });
      const expiringRelayCode = decodeRelayPairingPayload(expiringHandoff.relayPairing!).c;
      expect(svc.relayCodes.verify(expiringRelayCode).valid).toBe(true);
      now += 60_000;
      expect(svc.revokeExpiredPairingRelayCodes()).toBeGreaterThanOrEqual(1);
      expect(svc.relayCodes.verify(expiringRelayCode).valid).toBe(false);

      // P1-2: QR versions 10..15 (260..515 bytes) and relay.pairing.mint with default wss://relay.goodvibes.dev/ws
      for (const payloadLen of [260, 310, 360, 420, 455, 515]) {
        const qr = generatePairingQr('g'.repeat(payloadLen));
        expect(qr.svg).toContain('<svg');
        expect(qr.ascii.split('\n').length).toBeGreaterThanOrEqual(57); // v10 is 57x57 .. v15 is 77x77
      }
      expect(() => generatePairingQr('g'.repeat(530))).toThrow(/too long/i);

      // Module-level tests: relay.pairing.mint default URL + SSRF pre-mint check + 3-level BFS cascade + onDeviceRevoked + stepup.challenge.mint principal binding + guidedHttps admin & host validation
      const modDb = new Database(':memory:');
      const revokedCallbackIds: string[] = [];
      let activeCaller: RemoteAccessCallerPrincipal = { kind: 'owner' };
      const mod = createRemoteAccessModule(
        modDb,
        undefined,
        undefined,
        (devId) => revokedCallbackIds.push(devId),
        () => activeCaller,
        { secretStore: memorySecrets() },
      );
      const rpcs = new Map<string, { readonly riskClass: string; readonly invoke: (raw: unknown) => Promise<unknown> }>();
      await mod.setup({
        registerRpc<TInput, TOutput>(reg: RpcMethodRegistration<TInput, TOutput>) {
          rpcs.set(reg.method, {
            riskClass: reg.riskClass,
            invoke: async (raw) => reg.handler(reg.inputSchema.parse(raw)),
          });
        },
        publishEvent() {
          throw new Error('Unexpected publishEvent');
        },
      });
      try {
        // P1-3b & P2-8 risk classes
        expect(rpcs.get('stepup.challenge.mint')?.riskClass).toBe('read');
        expect(rpcs.get('pairing.guidedHttps')?.riskClass).toBe('admin');

        // P1-2: relay.pairing.mint with invalid SSRF URL leaves 0 rows in mod_relay_codes
        await expect(rpcs.get('relay.pairing.mint')!.invoke({
          deviceId: 'dev_ssrf',
          name: 'SSRF Test',
          relayUrl: 'wss://10.0.0.1/ws',
        })).rejects.toThrow(/restricted/i);
        expect(modDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_relay_codes').get()?.c).toBe(0);

        // WL-P5-D4-02: relay.pairing.mint fails closed when neither relayUrl nor defaultRelayUrl is configured
        await expect(rpcs.get('relay.pairing.mint')!.invoke({
          deviceId: 'dev_default_qr',
          name: 'Unconfigured Relay QR',
          label: 'Home Workstation',
        })).rejects.toThrow(/Relay URL is not configured; set remote\.relayUrl or pass relayUrl explicitly/);
        expect(modDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_relay_codes').get()?.c).toBe(0);

        // P1-2: relay.pairing.mint with explicit relayUrl succeeds with full QR!
        const mintedRelay = await rpcs.get('relay.pairing.mint')!.invoke({
          deviceId: 'dev_default_qr',
          name: 'Explicit Relay QR',
          relayUrl: 'wss://relay.example.test/ws',
          label: 'Home Workstation',
        }) as { payload: string; qr: { svg: string; ascii: string } };
        expect(mintedRelay.payload.startsWith('gvrelay1.')).toBe(true);
        expect(mintedRelay.payload.length).toBeGreaterThan(230);
        expect(mintedRelay.qr.svg).toContain('<svg');
        expect(mintedRelay.qr.ascii).toContain('██');

        // P1-11: 3-level chain A -> B -> C revokes A, B, and C AND fires onDeviceRevoked for ALL 3!
        const offerA = await rpcs.get('remote.createPairingCode')!.invoke({ scopes: ['session:read'] }) as { code: string };
        const devA = await rpcs.get('remote.redeemPairingCode')!.invoke({ code: offerA.code, deviceName: 'A', principalId: 'p-a' }) as { device: { id: string } };
        const svcMod = new RemoteAccessService(modDb);
        const offerB = svcMod.createPairingCode({ scopes: ['session:read'], mintedBy: devA.device.id });
        const devB = svcMod.redeemPairingCode({ code: offerB.code, deviceName: 'B', principalId: 'p-b' });
        const offerC = svcMod.createPairingCode({ scopes: ['session:read'], mintedBy: devB.device.id });
        const devC = svcMod.redeemPairingCode({ code: offerC.code, deviceName: 'C', principalId: 'p-c' });

        // P1-3c: non-owner caller cannot spoof principalId: 'owner' in stepup.challenge.mint
        activeCaller = { kind: 'device', deviceId: devA.device.id };
        const spoofedCh = await rpcs.get('stepup.challenge.mint')!.invoke({
          method: 'POST',
          path: '/api/rpc',
          principalId: 'owner',
        }) as { binding: { principalId: string } };
        expect(spoofedCh.binding.principalId).toBe(devA.device.id);
        activeCaller = { kind: 'owner' };

        await rpcs.get('remote.revokeDevice')!.invoke({ deviceId: devA.device.id });
        expect(revokedCallbackIds).toContain(devA.device.id);
        expect(revokedCallbackIds).toContain(devB.device.id);
        expect(revokedCallbackIds).toContain(devC.device.id);
        expect(svcMod.verifyDeviceToken(devB.device.id, devB.bearerToken).valid).toBe(false);
        expect(svcMod.verifyDeviceToken(devC.device.id, devC.bearerToken).valid).toBe(false);

        // P1-1: relay.pairing.mint rejects already-revoked deviceId
        await expect(rpcs.get('relay.pairing.mint')!.invoke({
          deviceId: devA.device.id,
          name: 'Revoked Device',
          relayUrl: 'wss://relay.example.test/ws',
        })).rejects.toThrow(/revoked/i);

        // P2-8: pairing.guidedHttps & inspectGuidedHttps reject shell metacharacters in host
        await expect(inspectGuidedHttps({ host: 'evil.local; rm -rf /' })).rejects.toThrow(/invalid/i);
        await expect(inspectGuidedHttps({ host: '$(whoami).local' })).rejects.toThrow(/invalid/i);
        await expect(rpcs.get('pairing.guidedHttps')!.invoke({ inspect: true, host: 'bad`id`' })).rejects.toThrow();

        svcMod.dispose();
      } finally {
        await mod.dispose?.();
        modDb.close();
      }

      // P1-11 + P2-7: PairingAuthorityStore canonical key-sorted digest & syncing child under already-revoked parent
      const pDb = new Database(':memory:');
      const rDb = new Database(':memory:');
      const pSvc = new RemoteAccessService(pDb);
      const rSvc = new RemoteAccessService(rDb);
      try {
        const o1 = pSvc.createPairingCode({ scopes: ['session:read'] });
        const dA = pSvc.redeemPairingCode({ code: o1.code, deviceName: 'Root A', principalId: 'p-a' });
        const snapWithA = pSvc.authority.exportSnapshot({ includeTokenHashes: true });
        rSvc.authority.applySnapshot(snapWithA);
        // Revoke A locally on replica FIRST
        expect(rSvc.revokeDevice(dA.device.id, 'local revoke')).toBe(true);

        // Meanwhile primary mints child B -> grandchild C under A and exports higher-revision snapshot
        const o2 = pSvc.createPairingCode({ scopes: ['session:read'], mintedBy: dA.device.id });
        const dB = pSvc.redeemPairingCode({ code: o2.code, deviceName: 'Child B', principalId: 'p-b' });
        const o3 = pSvc.createPairingCode({ scopes: ['session:read'], mintedBy: dB.device.id });
        const dC = pSvc.redeemPairingCode({ code: o3.code, deviceName: 'Grandchild C', principalId: 'p-c' });
        const snapWithChildren = pSvc.authority.exportSnapshot({ includeTokenHashes: true });

        // P2-7: Reorder properties on snapshot entries -> canonical digest STILL verifies!
        const reorderedSnap = {
          digest: snapWithChildren.digest,
          relayCodeRevocations: snapWithChildren.relayCodeRevocations,
          revocations: snapWithChildren.revocations,
          devices: snapWithChildren.devices.map((d) => ({
            createdAt: d.createdAt,
            scopes: d.scopes,
            ...(d.mintedBy ? { mintedBy: d.mintedBy } : {}),
            ...(d.tokenHash ? { tokenHash: d.tokenHash } : {}),
            principalId: d.principalId,
            name: d.name,
            id: d.id,
          })),
          updatedAt: snapWithChildren.updatedAt,
          revision: snapWithChildren.revision,
          authorityId: snapWithChildren.authorityId,
          version: snapWithChildren.version,
        };
        expect(verifyAuthoritySnapshotDigest(reorderedSnap)).toBe(true);

        const syncRevoked: string[] = [];
        const syncRes = rSvc.authority.applySnapshot(reorderedSnap, {
          onDeviceRevoked: (id) => syncRevoked.push(id),
        });
        expect(syncRes.revocationsPropagated).toContain(dB.device.id);
        expect(syncRes.revocationsPropagated).toContain(dC.device.id);
        expect(syncRevoked).toContain(dB.device.id);
        expect(syncRevoked).toContain(dC.device.id);
        expect(rSvc.verifyDeviceToken(dB.device.id, dB.bearerToken).valid).toBe(false);
        expect(rSvc.verifyDeviceToken(dC.device.id, dC.bearerToken).valid).toBe(false);
      } finally {
        pSvc.dispose();
        rSvc.dispose();
        pDb.close();
        rDb.close();
      }

      // P3-6: evaluateOriginPosture loopback ws:// / wss:// is NEVER reachableFromPhone
      const wsLoop = evaluateOriginPosture('ws://127.0.0.1:8787/ws');
      expect(wsLoop.reachableFromPhone).toBe(false);
      expect(wsLoop.posture).toBe('loopback');
      const wssLoop = evaluateOriginPosture('wss://localhost:8787/ws');
      expect(wssLoop.reachableFromPhone).toBe(false);
    } finally {
      svc.dispose();
      db.close();
    }
  });

  test('relay server/tunnel concurrency, fragmentation, streaming, security & lifecycle hardening', async () => {
    // P3-1: RelayIdentityStore memoizes concurrent getOrCreate() & surfaces corrupt JSON instead of silently overwriting
    const sec = memorySecrets();
    let setCalls = 0;
    const trackedStore: RelaySecretStorePort = {
      get: (k) => sec.get(k),
      set: (k, v) => { setCalls += 1; sec.set(k, v); },
      delete: (k) => sec.delete(k),
    };
    const idStore = new RelayIdentityStore(trackedStore);
    const [id1, id2] = await Promise.all([idStore.getOrCreate(), idStore.getOrCreate()]);
    expect(id1.rendezvousId).toBe(id2.rendezvousId);
    expect(setCalls).toBe(1);

    const corruptStore = memorySecrets();
    corruptStore.set('GOODVIBES_RELAY_IDENTITY', '{not-valid-json');
    const corruptIdStore = new RelayIdentityStore(corruptStore);
    await expect(corruptIdStore.getOrCreate()).rejects.toThrow(/corrupt/i);
    expect(corruptStore.get('GOODVIBES_RELAY_IDENTITY')).toBe('{not-valid-json');

    // P3-2: Ephemeral ECDH private key is non-extractable, suite mismatch fails handshake, concurrent open() is serialized
    const eph = await generateP256EcdhKeyPair();
    expect(eph.privateKey.extractable).toBe(false);
    const { identity: suiteDaemon } = await generateRelayIdentity();
    const aesPend = await initiateRelayHandshake(suiteDaemon.rendezvousId, suiteDaemon.rawPublicKey, 'aes-256-gcm');
    const { message2: chachaMsg2 } = await respondRelayHandshake(suiteDaemon, aesPend.message1, 'chacha20-poly1305');
    await expect(completeRelayHandshake(aesPend, chachaMsg2)).rejects.toThrow(/authentication failed/i);

    const p256Pend = await initiateRelayHandshake(suiteDaemon.rendezvousId, suiteDaemon.rawPublicKey, 'aes-256-gcm');
    const { message2: p256Msg2, channel: dCh } = await respondRelayHandshake(suiteDaemon, p256Pend.message1, 'aes-256-gcm');
    const cCh = await completeRelayHandshake(p256Pend, p256Msg2);
    const rec0 = await cCh.seal(new TextEncoder().encode('race-payload'));
    const [oA, oB] = await Promise.allSettled([dCh.open(rec0), dCh.open(rec0)]);
    const fulfilled = [oA, oB].filter((r) => r.status === 'fulfilled');
    const rejected = [oA, oB].filter((r) => r.status === 'rejected');
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
    cCh.close();
    dCh.close();

    // P2-5: UTF-8 multi-byte control frame byte-length check
    const multiBytePayload = JSON.stringify({ type: 'error', code: 'bad-frame', message: '🔥'.repeat(20_000) });
    expect(multiBytePayload.length).toBeLessThan(65_536);
    expect(Buffer.byteLength(multiBytePayload, 'utf8')).toBeGreaterThan(65_536);
    expect(parseRelayControlFrame(multiBytePayload)).toBeNull();

    // P1-5: Zombie daemon on disconnect during async verify + replaced daemon cleans up prior pipes
    const srv = new RelayServer({ maxMessageBytes: 16_384, maxControlFrameBytes: 1024 });
    const { identity: dId } = await generateRelayIdentity();
    const zombiePair = createMemoryRelaySocketPair('198.51.100.10');
    let zombieChallenge = '';
    zombiePair.left.onText((t) => {
      const f = JSON.parse(t) as { type: string; nonce?: string };
      if (f.type === 'challenge' && f.nonce) zombieChallenge = f.nonce;
    });
    srv.attach(zombiePair.right);
    zombiePair.left.sendText(JSON.stringify({ type: 'register', version: 1, rid: dId.rendezvousId, pub: dId.publicKeyBase64Url }));
    expect(zombieChallenge.length).toBeGreaterThan(0);
    const zombieSig = await signRelayRegisterProof(dId, zombieChallenge);
    zombiePair.left.sendText(JSON.stringify({ type: 'prove', rid: dId.rendezvousId, nonce: zombieChallenge, sig: zombieSig }));
    // Close socket IMMEDIATELY while async verifyRelayRegisterProof is still awaiting crypto.subtle.verify!
    zombiePair.left.close(1001, 'dropped-mid-prove');
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(srv.stats().registeredDaemons).toBe(0);

    // Replaced daemon cleans up prior pipes & notifies prior socket with `replaced` error frame
    const oldDaemonPair = createMemoryRelaySocketPair('198.51.100.11');
    const oldDaemonTexts: string[] = [];
    oldDaemonPair.left.onText((t) => oldDaemonTexts.push(t));
    srv.attach(oldDaemonPair.right);
    const oldReg = new RelayDaemonRegistration({
      identity: dId,
      dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
    });
    const oldRegDone = oldReg.waitUntilState('registered');
    oldReg.connectSocket(oldDaemonPair.left);
    expect(await oldRegDone).toBe('registered');

    const attachedClient = createMemoryRelaySocketPair('198.51.100.12');
    let attachedClientClosed = false;
    attachedClient.left.onClose(() => { attachedClientClosed = true; });
    srv.attach(attachedClient.right);
    attachedClient.left.sendText(JSON.stringify({ type: 'connect', version: 1, rid: dId.rendezvousId }));
    expect(srv.stats().activePipes).toBe(1);

    const newDaemonPair = createMemoryRelaySocketPair('198.51.100.13');
    srv.attach(newDaemonPair.right);
    const newReg = new RelayDaemonRegistration({
      identity: dId,
      dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
    });
    const newRegDone = newReg.waitUntilState('registered');
    newReg.connectSocket(newDaemonPair.left);
    expect(await newRegDone).toBe('registered');
    expect(srv.stats().registeredDaemons).toBe(1);
    expect(srv.stats().activePipes).toBe(0);
    expect(attachedClientClosed).toBe(true);
    expect(oldDaemonTexts.some((t) => t.includes('"replaced"'))).toBe(true);
    oldReg.stop();
    newReg.stop();

    // P1-6 + P1-7 + P3-3: Live 2-chunk SSE streaming (no 256-chunk stall), non-blocking request-cancel + concurrent request,
    // 502 on dispatch error, 64 KiB fragmentation under maxMessageBytes = 16384, and ping rejection on socket close!
    const bunRelay = createBunRelayServer({
      hostname: '127.0.0.1',
      port: 0,
      maxMessageBytes: 16_384,
    });
    let releaseChunk2!: () => void;
    const chunk2Gate = new Promise<void>((r) => { releaseChunk2 = r; });
    let slowAborted = false;
    let resolveSlowAborted!: () => void;
    const slowAbortedDone = new Promise<void>((r) => { resolveSlowAborted = r; });

    const reg = new RelayDaemonRegistration({
      identity: dId,
      dispatchLocalRequest: async (req) => {
        if (req.path === '/api/live-sse') {
          async function* liveSse(): AsyncIterable<Uint8Array> {
            yield new TextEncoder().encode('event-1\n');
            await chunk2Gate;
            yield new TextEncoder().encode('event-2\n');
          }
          return { status: 200, headers: { 'content-type': 'text/event-stream' }, stream: liveSse() };
        }
        if (req.path === '/api/slow-cancellable') {
          await new Promise<void>((resolve) => {
            req.signal.addEventListener('abort', () => {
              slowAborted = true;
              resolveSlowAborted();
              resolve();
            }, { once: true });
          });
          return { status: 200, headers: {}, body: new Uint8Array(0) };
        }
        if (req.path === '/api/fail-dispatch') {
          throw new Error('simulated local dispatch boom');
        }
        if (req.path === '/api/big-echo') {
          return { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: req.body ?? new Uint8Array(0) };
        }
        return { status: 200, headers: {}, body: new TextEncoder().encode('fast-ok') };
      },
    });
    try {
      const dWs = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });
      const regWait = reg.waitUntilState('registered');
      reg.connectSocket(dWs);
      expect(await regWait).toBe('registered');

      // P3-3: Concurrent default sendPing() gets distinct monotonic keys
      const [pA, pB] = await Promise.all([reg.sendPing(), reg.sendPing()]);
      expect(pA).not.toBe(pB);

      const cWs = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });
      const client = new RelayTunnelClient(cWs, {
        rendezvousId: dId.rendezvousId,
        daemonStaticPub: dId.rawPublicKey,
      });
      await client.connect();

      // P1-6 & R3 P2-3: Live 2-chunk SSE arrives chunk 1 IMMEDIATELY before chunk 2 is produced,
      // and when `stream.onData` is provided, chunks are NOT buffered into `sseResp.body` (zero memory leak)!
      let resolveFirstChunk!: (s: string) => void;
      const firstChunkArrived = new Promise<string>((r) => { resolveFirstChunk = r; });
      const receivedSseChunks: string[] = [];
      const ssePromise = client.request({
        method: 'GET',
        path: '/api/live-sse',
        stream: {
          onData: (chunk) => {
            const text = new TextDecoder().decode(chunk);
            receivedSseChunks.push(text);
            if (text.includes('event-1')) resolveFirstChunk(text);
          },
        },
      });
      expect(await firstChunkArrived).toBe('event-1\n');
      releaseChunk2();
      const sseResp = await ssePromise;
      expect(receivedSseChunks.join('')).toBe('event-1\nevent-2\n');
      expect(sseResp.body.byteLength).toBe(0);

      // P1-6: Concurrent fast request + request-cancel while slow request is in flight (zero HOL blocking!)
      const slowReq = client.request({ id: 'slow-1', method: 'GET', path: '/api/slow-cancellable' });
      const fastResp = await client.request({ id: 'fast-1', method: 'GET', path: '/api/fast' });
      expect(new TextDecoder().decode(fastResp.body)).toBe('fast-ok');
      await client.cancelRequest('slow-1');
      await expect(slowReq).rejects.toThrow(/cancelled/i);
      await slowAbortedDone;
      expect(slowAborted).toBe(true);

      // P1-6: Dispatch throw returns 502 cleanly without breaking subsequent requests
      const errResp = await client.request({ method: 'POST', path: '/api/fail-dispatch' });
      expect(errResp.status).toBe(502);

      // P1-7: 64 KiB payload fragments cleanly under maxMessageBytes = 16384 in BOTH directions!
      const payload64k = new Uint8Array(64 * 1024);
      for (let i = 0; i < payload64k.byteLength; i += 1) payload64k[i] = i & 0xff;
      const bigResp = await client.request({ method: 'POST', path: '/api/big-echo', body: payload64k });
      expect(bigResp.status).toBe(200);
      expect(bigResp.body.byteLength).toBe(payload64k.byteLength);
      expect(bigResp.body[0]).toBe(0);
      expect(bigResp.body[65_535]).toBe(255);

      // P3-3: Pending ping rejects cleanly on socket close (never hangs)
      const droppedClientPair = createMemoryRelaySocketPair();
      const droppedClient = new RelayTunnelClient(droppedClientPair.left, {
        rendezvousId: dId.rendezvousId,
        daemonStaticPub: dId.rawPublicKey,
      });
      const hangingPing = droppedClient.ping();
      droppedClientPair.right.close(1006, 'abrupt');
      await expect(hangingPing).rejects.toThrow(/closed/i);

      client.close('done');
    } finally {
      reg.stop();
      bunRelay.stop();
    }

    // P1-8: TunnelFragmentJoiner enforces concurrent cap, global cumulative byte cap, and outer/inner ID binding
    const floodJoiner = new TunnelFragmentJoiner(4_096, 2);
    const chunk1k = base64UrlEncode(new Uint8Array(1_500));
    expect(floodJoiner.feed({ kind: 'fragment', id: 'f1', index: 0, total: 3, dataBase64: chunk1k }).state).toBe('pending');
    expect(floodJoiner.feed({ kind: 'fragment', id: 'f2', index: 0, total: 3, dataBase64: chunk1k }).state).toBe('pending');
    // 3rd concurrent ID rejected by maxConcurrent = 2
    const capErr = floodJoiner.feed({ kind: 'fragment', id: 'f3', index: 0, total: 3, dataBase64: chunk1k });
    expect(capErr.state).toBe('error');
    if (capErr.state === 'error') expect(capErr.code).toBe('too-large');
    // Cumulative byte cap across f1 + f2 (3000 + 1500 = 4500 > 4096) rejected!
    const cumErr = floodJoiner.feed({ kind: 'fragment', id: 'f1', index: 1, total: 3, dataBase64: chunk1k });
    expect(cumErr.state).toBe('error');
    if (cumErr.state === 'error') expect(cumErr.code).toBe('too-large');

    // Outer/inner ID mismatch rejected
    const idJoiner = new TunnelFragmentJoiner(16_384);
    const innerEncoded = encodeTunnelMessage({ kind: 'request-cancel', id: 'inner-id' });
    const mismatchRes = idJoiner.feed({
      kind: 'fragment',
      id: 'outer-id',
      index: 0,
      total: 1,
      dataBase64: base64UrlEncode(innerEncoded),
    });
    expect(mismatchRes.state).toBe('error');
    if (mismatchRes.state === 'error') expect(mismatchRes.code).toBe('malformed');

    // P2-6: probeRelayReachability strips trailing slashes (no //health) & RelayReachabilityController coalesces start() + notifies on registration state changes!
    let probedUrl = '';
    const trailingProbe = await probeRelayReachability('wss://relay.example.test/', {
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
      requestFn: async (u) => {
        probedUrl = u.toString();
        return new Response('{"ok":true}', { status: 200 });
      },
    });
    expect(trailingProbe.reachable).toBe(true);
    expect(probedUrl).toBe('https://relay.example.test/health');

    const ctrlSrv = new RelayServer();
    let openSocketCount = 0;
    const statusHistory: string[] = [];
    const ctrl = new RelayReachabilityController({
      config: { enabled: true, url: 'ws://127.0.0.1:9999/ws' },
      featureFlagEnabled: true,
      allowLoopback: true,
      identityStore: new RelayIdentityStore(memorySecrets()),
      openSocket: async () => {
        openSocketCount += 1;
        const p = createMemoryRelaySocketPair();
        ctrlSrv.attach(p.right);
        return p.left;
      },
      dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
    });
    let resolveRegistered!: () => void;
    const registeredDone = new Promise<void>((r) => { resolveRegistered = r; });
    ctrl.onStatusChange(() => {
      statusHistory.push(ctrl.status);
      if (ctrl.status === 'registered') resolveRegistered();
    });
    await Promise.all([ctrl.start(), ctrl.start()]);
    expect(openSocketCount).toBe(1);
    await registeredDone;
    expect(ctrl.status).toBe('registered');
    expect(statusHistory).toContain('registered');
    ctrl.dispose();
  });

  test('StepUpService exact sessionId/rendezvousId binding, duplicate/revoked credential refusal, and fail-closed wrapDispatchWithStepUp', async () => {
    const db = new Database(':memory:');
    const svc = new RemoteAccessService(db);
    try {
      const ecPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const spki = ecPair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
      const cose = base64UrlEncode(encodeCoseP256PublicKey(new Uint8Array(spki.subarray(spki.length - 65))));

      svc.stepUp.registerCredential({
        credentialId: 'cred-unique-1',
        publicKeyCoseBase64Url: cose,
        label: 'Primary Key',
        initialSignCount: 1,
      });

      // P3-4: Reject duplicate active credentialId AND reject re-registering revoked credentialId
      expect(() => svc.stepUp.registerCredential({
        credentialId: 'cred-unique-1',
        publicKeyCoseBase64Url: cose,
        label: 'Duplicate Key',
      })).toThrow(/already registered/i);

      svc.stepUp.registerCredential({
        credentialId: 'cred-revoked-1',
        publicKeyCoseBase64Url: cose,
        label: 'Temp Key',
      });
      expect(svc.stepUp.removeCredential('cred-revoked-1')).toBe(true);
      expect(() => svc.stepUp.registerCredential({
        credentialId: 'cred-revoked-1',
        publicKeyCoseBase64Url: cose,
        label: 'Resurrected Key',
      })).toThrow(/revoked/i);

      const signAssertion = (challenge: string, signCount: number): string => {
        const clientDataBytes = new TextEncoder().encode(JSON.stringify({
          type: 'webauthn.get',
          challenge,
          origin: 'https://goodvibes.example.test',
        }));
        const authData = new Uint8Array(37);
        authData.set(sha256Bytes('goodvibes.example.test'), 0);
        authData[32] = 0x05;
        new DataView(authData.buffer).setUint32(33, signCount, false);
        const signer = createSign('SHA256');
        signer.update(concatBytes(authData, sha256Bytes(clientDataBytes)));
        signer.end();
        const sig = signer.sign(ecPair.privateKey);
        return encodeStepUpAssertionHeader({
          credentialId: 'cred-unique-1',
          clientDataJSONBase64Url: base64UrlEncode(clientDataBytes),
          authenticatorDataBase64Url: base64UrlEncode(authData),
          signatureBase64Url: base64UrlEncode(new Uint8Array(sig.buffer, sig.byteOffset, sig.byteLength)),
        });
      };

      // P1-3d: Challenge omitting sessionId/rendezvousId MUST fail closed when evaluateStepUp specifies them!
      const chNoSess = svc.stepUp.mintChallenge({ method: 'POST', path: '/api/sessions/s1', principalId: 'owner' });
      const missSess = await svc.stepUp.evaluateStepUp({
        viaRelay: true,
        mutating: true,
        requireStepUp: true,
        binding: { method: 'POST', path: '/api/sessions/s1', principalId: 'owner', sessionId: 's1' },
        expectedOrigin: 'https://goodvibes.example.test',
        expectedRpId: 'goodvibes.example.test',
        assertionHeader: signAssertion(chNoSess.challenge, 2),
      });
      expect(missSess.allowed).toBe(false);
      expect(missSess.refusalCode).toBe('binding-mismatch');

      const chNoRid = svc.stepUp.mintChallenge({ method: 'POST', path: '/api/rpc', principalId: 'owner' });
      const missRid = await svc.stepUp.evaluateStepUp({
        viaRelay: true,
        mutating: true,
        requireStepUp: true,
        binding: { method: 'POST', path: '/api/rpc', principalId: 'owner', rendezvousId: 'rid_expected' },
        expectedOrigin: 'https://goodvibes.example.test',
        expectedRpId: 'goodvibes.example.test',
        assertionHeader: signAssertion(chNoRid.challenge, 2),
      });
      expect(missRid.allowed).toBe(false);
      expect(missRid.refusalCode).toBe('binding-mismatch');

      // P1-3e(1): wrapDispatchWithStepUp fails CLOSED when relayCodeAdmits is omitted
      const noVerifierWrap = wrapDispatchWithStepUp(
        async () => ({ status: 200, headers: {} }),
        {
          relayEnabled: () => true,
          requireStepUp: () => false,
          rendezvousId: () => 'rid_1',
          expectedOrigin: () => 'https://goodvibes.example.test',
          expectedRpId: () => 'goodvibes.example.test',
        },
        svc.stepUp,
        { methodFacts: () => null, principalId: () => 'owner' },
      );
      const noVerRes = await noVerifierWrap({
        method: 'GET',
        path: '/api/sessions',
        headers: { [RELAY_VIA_HEADER]: '1' },
        signal: new AbortController().signal,
      });
      expect(noVerRes.status).toBe(401);

      const rc = svc.relayCodes.mint({ deviceId: 'dev_w', name: 'Phone' });

      // P1-3e(3): wrapDispatchWithStepUp fails CLOSED when principalId is null (never defaults to 'owner')
      const nullPrincipalWrap = wrapDispatchWithStepUp(
        async () => ({ status: 200, headers: {} }),
        {
          relayEnabled: () => true,
          requireStepUp: () => true,
          rendezvousId: () => 'rid_1',
          relayCodeAdmits: (c) => Boolean(c && svc.relayCodes.verify(c).valid),
          expectedOrigin: () => 'https://goodvibes.example.test',
          expectedRpId: () => 'goodvibes.example.test',
        },
        svc.stepUp,
        { methodFacts: () => null, principalId: () => null },
      );
      const unauthRes = await nullPrincipalWrap({
        method: 'POST',
        path: '/api/rpc',
        headers: { [RELAY_VIA_HEADER]: '1', [RELAY_CODE_HEADER]: rc.code },
        signal: new AbortController().signal,
      });
      expect(unauthRes.status).toBe(401);

      // P1-3b, P1-3e(2), P1-3e(4): challenge mint exemption, case-insensitive headers, malformed % encoding
      const strictWrap = wrapDispatchWithStepUp(
        async () => ({ status: 200, headers: {}, body: new TextEncoder().encode('ok') }),
        {
          relayEnabled: () => true,
          requireStepUp: () => true,
          rendezvousId: () => 'rid_1',
          relayCodeAdmits: (c) => Boolean(c && svc.relayCodes.verify(c).valid),
          expectedOrigin: () => 'https://goodvibes.example.test',
          expectedRpId: () => 'goodvibes.example.test',
        },
        svc.stepUp,
        { methodFacts: () => null, principalId: () => 'owner' },
      );

      // Bootstrap exemption for STEP_UP_CHALLENGE_MINT_PATH and /api/rpc stepup.challenge.mint
      const mintPathRes = await strictWrap({
        method: 'POST',
        path: STEP_UP_CHALLENGE_MINT_PATH,
        headers: { [RELAY_VIA_HEADER]: '1', 'X-GoodVibes-Relay-Code': rc.code },
        signal: new AbortController().signal,
      });
      expect(mintPathRes.status).toBe(200);

      const mintRpcRes = await strictWrap({
        method: 'POST',
        path: '/api/rpc',
        headers: { [RELAY_VIA_HEADER]: '1', 'X-GoodVibes-Relay-Code': rc.code },
        body: new TextEncoder().encode(JSON.stringify({ method: 'stepup.challenge.mint', params: {} })),
        signal: new AbortController().signal,
      });
      expect(mintRpcRes.status).toBe(200);

      // Malformed percent-encoding returns 400 cleanly instead of throwing URIError
      const badPctRes = await strictWrap({
        method: 'POST',
        path: '/api/sessions/%E0%A4%A',
        headers: { [RELAY_VIA_HEADER]: '1', [RELAY_CODE_HEADER]: rc.code },
        signal: new AbortController().signal,
      });
      expect(badPctRes.status).toBe(400);

      // Case-insensitive mixed-case header lookup for both relay code & step-up assertion
      const chMixed = svc.stepUp.mintChallenge({
        method: 'POST',
        path: '/api/rpc',
        principalId: 'owner',
        rendezvousId: 'rid_1',
      });
      const mixedHdrRes = await strictWrap({
        method: 'POST',
        path: '/api/rpc',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          'X-GoodVibes-Relay-Code': rc.code,
          'X-GoodVibes-StepUp-Assertion': signAssertion(chMixed.challenge, 5),
        },
        signal: new AbortController().signal,
      });
      expect(mixedHdrRes.status).toBe(200);
    } finally {
      svc.dispose();
      db.close();
    }
  });

  test('comprehensive security & concurrency hardening', async () => {
    // 1. [P1-2] wrapDispatchWithStepUp binds POST /api/rpc to /api/rpc/${methodName}
    {
      const db = new Database(':memory:');
      const svc = new RemoteAccessService(db);
      try {
        const ecPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const spki = ecPair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
        const cose = base64UrlEncode(encodeCoseP256PublicKey(new Uint8Array(spki.subarray(spki.length - 65))));
        svc.stepUp.registerCredential({
          credentialId: 'r2-cred-1',
          publicKeyCoseBase64Url: cose,
          label: 'R2 Key',
          initialSignCount: 1,
        });
        const signEc = (challenge: string, signCount: number): string => {
          const clientDataBytes = new TextEncoder().encode(JSON.stringify({
            type: 'webauthn.get',
            challenge,
            origin: 'https://goodvibes.example.test',
          }));
          const authData = new Uint8Array(37);
          authData.set(sha256Bytes('goodvibes.example.test'), 0);
          authData[32] = 0x05;
          new DataView(authData.buffer).setUint32(33, signCount, false);
          const signer = createSign('SHA256');
          signer.update(concatBytes(authData, sha256Bytes(clientDataBytes)));
          signer.end();
          const sig = signer.sign(ecPair.privateKey);
          return encodeStepUpAssertionHeader({
            credentialId: 'r2-cred-1',
            clientDataJSONBase64Url: base64UrlEncode(clientDataBytes),
            authenticatorDataBase64Url: base64UrlEncode(authData),
            signatureBase64Url: base64UrlEncode(new Uint8Array(sig.buffer, sig.byteOffset, sig.byteLength)),
          });
        };
        const rc = svc.relayCodes.mint({ deviceId: 'dev_r2', name: 'Phone' });
        const wrapped = wrapDispatchWithStepUp(
          async () => ({ status: 200, headers: {}, body: new TextEncoder().encode('ok') }),
          {
            relayEnabled: () => true,
            requireStepUp: () => true,
            rendezvousId: () => 'rid_r2',
            relayCodeAdmits: (c) => Boolean(c && svc.relayCodes.verify(c).valid),
            expectedOrigin: () => 'https://goodvibes.example.test',
            expectedRpId: () => 'goodvibes.example.test',
          },
          svc.stepUp,
          { methodFacts: () => null, principalId: () => 'owner' },
        );

        // Assertion minted for bare /api/rpc or a DIFFERENT RPC method MUST be rejected for session.delete!
        const chBare = svc.stepUp.mintChallenge({ method: 'POST', path: '/api/rpc', principalId: 'owner', rendezvousId: 'rid_r2' });
        const bareRes = await wrapped({
          method: 'POST',
          path: '/api/rpc',
          headers: {
            [RELAY_VIA_HEADER]: '1',
            [RELAY_CODE_HEADER]: rc.code,
            [STEP_UP_ASSERTION_HEADER]: signEc(chBare.challenge, 2),
          },
          body: new TextEncoder().encode(JSON.stringify({ method: 'session.delete', params: {} })),
          signal: new AbortController().signal,
        });
        expect(bareRes.status).toBe(428);

        const chOther = svc.stepUp.mintChallenge({ method: 'POST', path: '/api/rpc/session.create', principalId: 'owner', rendezvousId: 'rid_r2' });
        const otherRes = await wrapped({
          method: 'POST',
          path: '/api/rpc',
          headers: {
            [RELAY_VIA_HEADER]: '1',
            [RELAY_CODE_HEADER]: rc.code,
            [STEP_UP_ASSERTION_HEADER]: signEc(chOther.challenge, 3),
          },
          body: new TextEncoder().encode(JSON.stringify({ method: 'session.delete', params: {} })),
          signal: new AbortController().signal,
        });
        expect(otherRes.status).toBe(428);

        // Assertion minted for exact /api/rpc/session.delete SUCCEEDS!
        const chExact = svc.stepUp.mintChallenge({ method: 'POST', path: '/api/rpc/session.delete', principalId: 'owner', rendezvousId: 'rid_r2' });
        const exactRes = await wrapped({
          method: 'POST',
          path: '/api/rpc',
          headers: {
            [RELAY_VIA_HEADER]: '1',
            [RELAY_CODE_HEADER]: rc.code,
            [STEP_UP_ASSERTION_HEADER]: signEc(chExact.challenge, 4),
          },
          body: new TextEncoder().encode(JSON.stringify({ method: 'session.delete', params: {} })),
          signal: new AbortController().signal,
        });
        expect(exactRes.status).toBe(200);
      } finally {
        svc.dispose();
        db.close();
      }
    }

    // 2. [P1-3] Strict decodeTunnelMessage validation, malformed frame DoS resilience, and duplicate active msg.id rejection
    {
      const enc = (obj: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(obj));
      expect(() => decodeTunnelMessage(enc(null))).toThrow();
      expect(() => decodeTunnelMessage(enc([]))).toThrow();
      expect(() => decodeTunnelMessage(enc({ kind: 'request', id: '', method: 'GET', path: '/', headers: {} }))).toThrow();
      expect(() => decodeTunnelMessage(enc({ kind: 'request', id: 'r1', method: 'GET', path: '/', headers: null }))).toThrow();
      expect(() => decodeTunnelMessage(enc({ kind: 'request', id: 'r1', method: 'GET', path: '/', headers: ['a'] }))).toThrow();
      expect(() => decodeTunnelMessage(enc({ kind: 'request', id: 'r1', method: 'GET', path: '/', headers: { x: 123 } }))).toThrow();
      expect(() => decodeTunnelMessage(new TextEncoder().encode('{"kind":"request","id":"r1","method":"GET","path":"/","headers":{"__proto__":"evil"}}'))).toThrow();
      expect(() => decodeTunnelMessage(enc({ kind: 'request', id: 'r1', method: 'GET', path: '/', headers: { constructor: 'evil' } }))).toThrow();
      expect(() => decodeTunnelMessage(enc({ kind: 'request', id: 'r1', method: 'GET', path: '/', headers: { prototype: 'evil' } }))).toThrow();
      expect(() => decodeTunnelMessage(enc({ kind: 'response', id: 'r1', status: 999, headers: {} }))).toThrow();
      expect(() => decodeTunnelMessage(enc({ kind: 'stream-data', id: 'r1' }))).toThrow();
      expect(() => decodeTunnelMessage(enc({ kind: 'stream-overflow', id: 'r1', droppedChunks: -1 }))).toThrow();
      expect(() => decodeTunnelMessage(enc({ kind: 'unknown-kind', id: 'r1' }))).toThrow();

      // Live pipe: malformed tunnel frame closes pipe cleanly with zero unhandled rejection; duplicate active msg.id aborts & closes cleanly
      const srv = new RelayServer();
      const { identity } = await generateRelayIdentity();
      let firstAborted = false;
      let resolveFirstAborted!: () => void;
      const firstAbortedDone = new Promise<void>((r) => { resolveFirstAborted = r; });
      const reg = new RelayDaemonRegistration({
        identity,
        dispatchLocalRequest: async (req) => {
          if (req.path === '/hang') {
            await new Promise<void>((resolve) => {
              req.signal.addEventListener('abort', () => {
                firstAborted = true;
                resolveFirstAborted();
                resolve();
              }, { once: true });
            });
          }
          return { status: 200, headers: {}, body: new Uint8Array(0) };
        },
      });
      const daemonPair = createMemoryRelaySocketPair();
      srv.attach(daemonPair.right);
      const regDone = reg.waitUntilState('registered');
      reg.connectSocket(daemonPair.left);
      expect(await regDone).toBe('registered');

      // Send malformed frame directly over encrypted channel -> pipe must close cleanly
      const badClientPair = createMemoryRelaySocketPair();
      srv.attach(badClientPair.right);
      let badClosed = false;
      let resolveBadClosed!: () => void;
      const badClosedDone = new Promise<void>((r) => { resolveBadClosed = r; });
      badClientPair.left.onClose(() => { badClosed = true; resolveBadClosed(); });
      const badClient = new RelayTunnelClient(badClientPair.left, {
        rendezvousId: identity.rendezvousId,
        daemonStaticPub: identity.rawPublicKey,
      });
      await badClient.connect();
      const badSealed = await badClient.secureChannel!.seal(
        new TextEncoder().encode('{"kind":"request","id":"x","method":"GET","path":"/","headers":null}'),
      );
      badClientPair.left.sendBinary(badSealed);
      await badClosedDone;
      expect(badClosed).toBe(true);
      expect(reg.getStatus().activePipes).toBe(0);

      // Send duplicate active msg.id while first request is still in flight -> closes pipe & aborts first request cleanly
      const dupClientPair = createMemoryRelaySocketPair();
      srv.attach(dupClientPair.right);
      let dupClosed = false;
      let resolveDupClosed!: () => void;
      const dupClosedDone = new Promise<void>((r) => { resolveDupClosed = r; });
      dupClientPair.left.onClose(() => { dupClosed = true; resolveDupClosed(); });
      const dupClient = new RelayTunnelClient(dupClientPair.left, {
        rendezvousId: identity.rendezvousId,
        daemonStaticPub: identity.rawPublicKey,
      });
      await dupClient.connect();
      const hangFrame = encodeTunnelMessage({ kind: 'request', id: 'dup-1', method: 'GET', path: '/hang', headers: {} });
      dupClientPair.left.sendBinary(await dupClient.secureChannel!.seal(hangFrame));
      dupClientPair.left.sendBinary(await dupClient.secureChannel!.seal(hangFrame));
      await Promise.all([dupClosedDone, firstAbortedDone]);
      expect(dupClosed).toBe(true);
      expect(firstAborted).toBe(true);
      expect(reg.getStatus().activePipes).toBe(0);
      reg.stop();
    }

    // 3. [P1-4] VAPID private key persists ONLY in secretStore (no private_key_pem column in SQLite)
    {
      const db = new Database(':memory:');
      const secrets = memorySecrets();
      const svc = new RemoteAccessService(db, undefined, undefined, { secretStore: secrets });
      try {
        const columns = db
          .query<{ name: string }, []>('PRAGMA table_info(mod_vapid_keys)')
          .all()
          .map((c) => c.name);
        expect(columns).not.toContain('private_key_pem');
        expect(columns).toEqual(['id', 'public_key_pem', 'public_key_b64', 'created_at']);

        const keys = svc.getOrCreateVapidKeys();
        expect(keys.publicKeyBase64Url.length).toBeGreaterThan(20);
        const vaultPayload = secrets.get(VAPID_KEYPAIR_SECRET_KEY);
        expect(vaultPayload).toBeDefined();
        expect(JSON.parse(vaultPayload!).privateKeyPem).toBe(keys.privateKeyPem);

        const sqlRow = db.query<{ id: string; public_key_pem: string; public_key_b64: string; created_at: number }, []>(
          "SELECT id, public_key_pem, public_key_b64, created_at FROM mod_vapid_keys WHERE id = 'default'",
        ).get();
        expect(sqlRow?.public_key_b64).toBe(keys.publicKeyBase64Url);
        expect(sqlRow?.public_key_pem).toBe(keys.publicKeyPem);
        expect(JSON.stringify(sqlRow)).not.toContain('PRIVATE KEY');

        // Restart against same DB + vault restores identical keypair strictly from secretStore
        const svc2 = new RemoteAccessService(db, undefined, undefined, { secretStore: secrets });
        expect(svc2.getOrCreateVapidKeys().publicKeyBase64Url).toBe(keys.publicKeyBase64Url);
        expect(svc2.getOrCreateVapidKeys().privateKeyPem).toBe(keys.privateKeyPem);
        svc2.dispose();
      } finally {
        svc.dispose();
        db.close();
      }

      // Ephemeral in-memory fallback without secretStore never persists key material to SQLite
      const ephDb = new Database(':memory:');
      const ephSvc = new RemoteAccessService(ephDb);
      try {
        const ephColumns = ephDb
          .query<{ name: string }, []>('PRAGMA table_info(mod_vapid_keys)')
          .all()
          .map((c) => c.name);
        expect(ephColumns).not.toContain('private_key_pem');
        const k1 = ephSvc.getOrCreateVapidKeys();
        const k2 = ephSvc.getOrCreateVapidKeys();
        expect(k1.privateKeyPem).toBe(k2.privateKeyPem);
        const rows = ephDb.query<{ id: string }, []>('SELECT id FROM mod_vapid_keys').all();
        expect(rows.length).toBe(0);
      } finally {
        ephSvc.dispose();
        ephDb.close();
      }
    }

    // 4. [P1-5] Cascade revocation invalidates unconsumed mod_pairing_codes + bound pair_ relay codes + tombstone enforcement
    {
      const dbA = new Database(':memory:');
      const dbB = new Database(':memory:');
      const svcA = new RemoteAccessService(dbA, undefined, undefined, { secretStore: memorySecrets() });
      const svcB = new RemoteAccessService(dbB, undefined, undefined, { secretStore: memorySecrets() });
      try {
        // Pair root device A
        const rootOffer = svcA.createPairingCode({ scopes: ['session:read'] });
        const devA = svcA.redeemPairingCode({ code: rootOffer.code, deviceName: 'RootA', principalId: 'owner' });

        // Device A mints an unconsumed pairing handoff with relay code + attemptId
        const unconsumedHandoff = await svcA.createPairingHandoff({
          baseUrl: 'https://goodvibes.example.test',
          offers: ['relay', 'passkey'],
          relayUrl: 'wss://relay.example.test/ws',
          mintedBy: devA.device.id,
          attemptId: 'att-cascade-1',
        });
        const decodedRelay = decodeRelayPairingPayload(unconsumedHandoff.relayPairing!);
        expect(svcA.relayCodes.verify(decodedRelay.c).valid).toBe(true);

        // Revoke device A -> unconsumed pairing code, bound pair_ relay code, and attempt cache are ALL invalidated!
        expect(svcA.revokeDevice(devA.device.id, 'lost')).toBe(true);
        expect(svcA.relayCodes.verify(decodedRelay.c).valid).toBe(false);
        expect(() => svcA.redeemPairingCode({
          code: unconsumedHandoff.code,
          deviceName: 'LateChild',
          principalId: 'owner',
        })).toThrow(/invalid|expired|already used|revoked/i);
        expect(() => svcA.createPairingCode({ mintedBy: devA.device.id })).toThrow(/revoked/i);
        expect(() => svcA.assertRelayCodeTargetValid(devA.device.id)).toThrow(/revoked/i);

        // Tombstone-only device on Node B: mint unconsumed pairing code with mintedBy = devA.device.id on Node B BEFORE sync
        const codeOnB = svcB.createPairingCode({ mintedBy: devA.device.id, attemptId: 'att-b-1' });
        const rcOnB = svcB.relayCodes.mint({ deviceId: codeOnB.id, name: 'Pending B' });
        expect(svcB.relayCodes.verify(rcOnB.code).valid).toBe(true);

        // Sync snapshot from Node A -> Node B receives tombstone for devA -> invalidates unconsumed code & bound relay code!
        const snapA = svcA.authority.exportSnapshot();
        const syncRes = svcB.authority.applySnapshot(snapA);
        expect(syncRes.applied).toBe(true);
        expect(svcB.relayCodes.verify(rcOnB.code).valid).toBe(false);
        expect(() => svcB.redeemPairingCode({ code: codeOnB.code, deviceName: 'Sneaky', principalId: 'owner' })).toThrow();
        expect(() => svcB.createPairingCode({ mintedBy: devA.device.id })).toThrow(/revoked/i);
        expect(() => svcB.assertRelayCodeTargetValid(devA.device.id)).toThrow(/revoked/i);
      } finally {
        svcA.dispose();
        svcB.dispose();
        dbA.close();
        dbB.close();
      }
    }

    // 5. [P1-6 & P3-2] RelayReachabilityController.start() & connectRelayWebSocket SSRF blocking + early-close rejection
    {
      let openSocketCalls = 0;
      const ssrfCtrl = new RelayReachabilityController({
        config: { enabled: true, url: 'wss://rebind.example.test/ws' },
        featureFlagEnabled: true,
        allowLoopback: false,
        dnsLookupFn: async () => [{ address: '127.0.0.1' }],
        identityStore: new RelayIdentityStore(memorySecrets()),
        openSocket: async () => {
          openSocketCalls += 1;
          return createMemoryRelaySocketPair().left;
        },
        dispatchLocalRequest: async () => ({ status: 200, headers: {} }),
      });
      await expect(ssrfCtrl.start()).rejects.toThrow(/restricted|loopback|private/i);
      expect(openSocketCalls).toBe(0);
      ssrfCtrl.dispose();

      await expect(
        connectRelayWebSocket('wss://rebind.example.test/ws', {
          dnsLookupFn: async () => [{ address: '169.254.169.254' }],
        }),
      ).rejects.toThrow(/restricted|metadata/i);

      // P3-2: Early close / rejected upgrade settles connectRelayWebSocket promise cleanly (never hangs)
      const rejectSrv = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch() {
          return new Response('Rejected', { status: 403 });
        },
      });
      try {
        await expect(
          connectRelayWebSocket(`ws://127.0.0.1:${rejectSrv.port}/ws`, { allowLoopback: true }),
        ).rejects.toThrow(/WebSocket/i);
      } finally {
        rejectSrv.stop(true);
      }
    }

    // 6. [P2-3] reconcile() cancels in-flight startPromise on URL change/disable & RelayIdentityStore getOrCreate/rotate race
    {
      const srv = new RelayServer();
      let currentEnabled = true;
      let currentUrl = 'ws://127.0.0.1:9991/ws';
      let resolveFirstSocket!: (sock: ReturnType<typeof createMemoryRelaySocketPair>['left']) => void;
      let resolveFirstOpenStarted!: () => void;
      const firstOpenStarted = new Promise<void>((r) => { resolveFirstOpenStarted = r; });
      const firstSocketClosed = { closed: false };
      let openCount = 0;
      const ctrl = new RelayReachabilityController({
        config: () => ({ enabled: currentEnabled, url: currentUrl }),
        featureFlagEnabled: true,
        allowLoopback: true,
        identityStore: new RelayIdentityStore(memorySecrets()),
        openSocket: async (url) => {
          openCount += 1;
          if (url === 'ws://127.0.0.1:9991/ws') {
            resolveFirstOpenStarted();
            return await new Promise((resolve) => { resolveFirstSocket = resolve; });
          }
          const p = createMemoryRelaySocketPair();
          srv.attach(p.right);
          return p.left;
        },
        dispatchLocalRequest: async () => ({ status: 200, headers: {} }),
      });

      const firstStart = ctrl.start();
      // Wait until first start() is actively in-flight awaiting openSocket for URL1, then switch URL and reconcile()
      await firstOpenStarted;
      currentUrl = 'ws://127.0.0.1:9992/ws';
      await ctrl.reconcile();
      expect(openCount).toBe(2);

      // Now resolve the stale URL1 socket -> it MUST be immediately closed as superseded!
      const stalePair = createMemoryRelaySocketPair();
      stalePair.left.onClose(() => { firstSocketClosed.closed = true; });
      resolveFirstSocket(stalePair.left);
      await firstStart;
      expect(firstSocketClosed.closed).toBe(true);

      // Disable while active -> reconcile stops cleanly
      currentEnabled = false;
      await ctrl.reconcile();
      expect(ctrl.status).toBe('disabled');
      ctrl.dispose();

      // RelayIdentityStore getOrCreate() vs rotate() race: rotated key MUST win and never be clobbered
      const raceSecrets = memorySecrets();
      const idStore = new RelayIdentityStore(raceSecrets);
      const [idFromGet, idFromRotate] = await Promise.all([idStore.getOrCreate(), idStore.rotate()]);
      expect(idFromGet.rendezvousId).toBe(idFromRotate.rendezvousId);
      const persisted = JSON.parse(raceSecrets.get('GOODVIBES_RELAY_IDENTITY')!) as { jwk: JsonWebKey };
      const freshStore = new RelayIdentityStore(raceSecrets);
      const reloaded = await freshStore.getOrCreate();
      expect(reloaded.rendezvousId).toBe(idFromRotate.rendezvousId);
      expect(persisted.jwk.x).toBeDefined();
    }

    // 7. [P2-4] decodeCosePublicKey rejects off-curve P-256, zero/low-order Ed25519, and bogus RSA keys
    {
      const offCurveP256 = new Uint8Array(65);
      offCurveP256[0] = 0x04;
      offCurveP256.fill(1, 1);
      const badEc = decodeCosePublicKey(encodeCoseP256PublicKey(offCurveP256));
      expect(badEc.ok).toBe(false);

      const zeroEd = new Uint8Array(32);
      const badEd = decodeCosePublicKey(encodeCoseEd25519PublicKey(zeroEd));
      expect(badEd.ok).toBe(false);

      const evenRsaMod = new Uint8Array(256);
      evenRsaMod[0] = 0x80;
      const badRsaEven = decodeCosePublicKey(encodeCoseRs256PublicKey(evenRsaMod, new Uint8Array([0x01, 0x00, 0x01])));
      expect(badRsaEven.ok).toBe(false);

      const oddRsaMod = new Uint8Array(256);
      oddRsaMod[0] = 0x80;
      oddRsaMod[255] = 0x01;
      const badRsaExp = decodeCosePublicKey(encodeCoseRs256PublicKey(oddRsaMod, new Uint8Array([0x02])));
      expect(badRsaExp.ok).toBe(false);

      const db = new Database(':memory:');
      const svc = new RemoteAccessService(db);
      try {
        expect(() => svc.stepUp.registerCredential({
          credentialId: 'bad-offcurve',
          publicKeyCoseBase64Url: base64UrlEncode(encodeCoseP256PublicKey(offCurveP256)),
          label: 'Bogus Key',
        })).toThrow(/valid point|malformed-cose-key/i);
      } finally {
        svc.dispose();
        db.close();
      }
    }

    // 8. [P2-5] dispatchPush redacts title, body, AND nested input.data using getExtraSecrets
    {
      const db = new Database(':memory:');
      const dynamicSecret = 'dyn_push_vault_secret_alpha_991122';
      const delivered: Array<{ title: string; body: string; data?: Readonly<Record<string, unknown>> | undefined }> = [];
      const svc = new RemoteAccessService(
        db,
        undefined,
        async (_ep, payload) => {
          delivered.push(payload);
          return { delivered: true };
        },
        { getExtraSecrets: () => [dynamicSecret] },
      );
      try {
        const offer = svc.createPairingCode();
        const paired = svc.redeemPairingCode({ code: offer.code, deviceName: 'Phone', principalId: 'owner' });
        svc.registerPushSubscription({ deviceId: paired.device.id, endpoint: 'https://push.example.test/sub1' });
        await svc.dispatchPush({
          deviceId: paired.device.id,
          title: `Alert ${dynamicSecret}`,
          body: `Token=${dynamicSecret}`,
          data: { nested: { secret: dynamicSecret, note: `Bearer ${dynamicSecret}` }, safe: 'ok' },
        });
        expect(delivered.length).toBe(1);
        const serialized = JSON.stringify(delivered[0]);
        expect(serialized).not.toContain(dynamicSecret);
        expect((delivered[0]?.data as { safe?: string })?.safe).toBe('ok');
      } finally {
        svc.dispose();
        db.close();
      }
    }

    // 9. [P2-6] Multi-code pipe tracking & atomic completePairingHandoff rollback + [P3-3] attemptCache offersKey
    {
      const srv = new RelayServer();
      const { identity } = await generateRelayIdentity();
      const validCodes = new Set(['code-A', 'code-B']);
      const reg = new RelayDaemonRegistration({
        identity,
        verifyRelayCode: (c) => validCodes.has(c),
        dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new TextEncoder().encode('ok') }),
      });
      const dPair = createMemoryRelaySocketPair();
      srv.attach(dPair.right);
      const regReady = reg.waitUntilState('registered');
      reg.connectSocket(dPair.left);
      expect(await regReady).toBe('registered');

      const cPair = createMemoryRelaySocketPair();
      srv.attach(cPair.right);
      const client = new RelayTunnelClient(cPair.left, {
        rendezvousId: identity.rendezvousId,
        daemonStaticPub: identity.rawPublicKey,
      });
      await client.connect();
      const r1 = await client.request({ method: 'GET', path: '/1', headers: { [RELAY_CODE_HEADER]: 'code-A' } });
      expect(r1.status).toBe(200);
      const r2 = await client.request({ method: 'GET', path: '/2', headers: { [RELAY_CODE_HEADER]: 'code-B' } });
      expect(r2.status).toBe(200);
      // Revoking code-A MUST still disconnect the pipe even though code-B was presented more recently!
      expect(reg.closePipesPresenting((c) => c === 'code-A')).toBe(1);
      expect(reg.getStatus().activePipes).toBe(0);
      reg.stop();

      // Atomic completePairingHandoff: duplicate credentialId failure rolls back pairing redemption completely!
      const db = new Database(':memory:');
      const svc = new RemoteAccessService(db, undefined, undefined, { secretStore: memorySecrets() });
      try {
        const ecPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const spki = ecPair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
        const validCose = base64UrlEncode(encodeCoseP256PublicKey(new Uint8Array(spki.subarray(spki.length - 65))));
        svc.stepUp.registerCredential({
          credentialId: 'existing-cred',
          publicKeyCoseBase64Url: validCose,
          label: 'Existing',
        });
        const handoff = await svc.createPairingHandoff({
          baseUrl: 'https://goodvibes.example.test',
          offers: ['passkey'],
        });
        // Attempt handoff with colliding credentialId -> throws AND rolls back!
        expect(() => svc.completePairingHandoff({
          code: handoff.code,
          deviceName: 'AtomicPhone',
          principalId: 'owner',
          passkey: { credentialId: 'existing-cred', publicKeyCoseBase64Url: validCose },
        })).toThrow(/already registered/i);
        expect(svc.listDevices().length).toBe(0);

        // Because rollback preserved the unconsumed pairing code, retrying with a fresh credentialId SUCCEEDS!
        const completed = svc.completePairingHandoff({
          code: handoff.code,
          deviceName: 'AtomicPhone',
          principalId: 'owner',
          passkey: { credentialId: 'fresh-cred', publicKeyCoseBase64Url: validCose },
        });
        expect(completed.passkeyRegistered).toBe(true);
        expect(svc.listDevices().length).toBe(1);

        // [P3-3] attemptCache rejects mismatched offers on same attemptId
        svc.createPairingCode({ attemptId: 'att-offers-1', offers: ['notifications'] });
        expect(() => svc.createPairingCode({ attemptId: 'att-offers-1', offers: ['notifications', 'passkey'] }))
          .toThrow(/different scopes, offers, or mintedBy/i);
      } finally {
        svc.dispose();
        db.close();
      }
    }

    // 10. [P3-4] 0.0.0.0 and [::] are NOT browser secure contexts
    {
      const bindAllV4 = evaluateOriginPosture('http://0.0.0.0:4878');
      expect(bindAllV4.secureContext).toBe(false);
      expect(bindAllV4.webPushCapable).toBe(false);
      expect(bindAllV4.passkeyCapable).toBe(false);
      expect(bindAllV4.reachableFromPhone).toBe(false);

      const bindAllV6 = evaluateOriginPosture('http://[::]:4878');
      expect(bindAllV6.secureContext).toBe(false);
      expect(bindAllV6.webPushCapable).toBe(false);
      expect(bindAllV6.passkeyCapable).toBe(false);

      const loopback = evaluateOriginPosture('http://127.0.0.1:4878');
      expect(loopback.secureContext).toBe(true);
      const localhost = evaluateOriginPosture('http://localhost:4878');
      expect(localhost.secureContext).toBe(true);
    }
  });

  test('relay registration caps/headers/replaced, tunnel streaming/coalescing, challenge DoS cap, atomic handoff, LRU & socket caps, signCount=0 race, URL schemes, and passkey offers', async () => {
    // 1. [P2-2] RelayDaemonRegistration: 'replaced' -> 'refused', maxInFlightRequests cap, strip TE/CL headers & compute CL
    {
      const server = new RelayServer();
      const { identity } = await generateRelayIdentity();
      const pair1 = createMemoryRelaySocketPair('127.0.0.1');
      server.attach(pair1.left);

      const seenHeaders: Array<Record<string, string>> = [];
      let releaseSlow1!: () => void;
      let releaseSlow2!: () => void;
      const slow1Ready = new Promise<void>((r) => { releaseSlow1 = r; });
      const slow2Ready = new Promise<void>((r) => { releaseSlow2 = r; });
      let startedSlow = 0;
      let resolveBothStarted!: () => void;
      const bothStarted = new Promise<void>((r) => { resolveBothStarted = r; });

      const reg1 = new RelayDaemonRegistration({
        identity,
        maxInFlightRequests: 2,
        dispatchLocalRequest: async (req) => {
          seenHeaders.push({ ...req.headers });
          if (req.path === '/slow-1') {
            startedSlow += 1;
            if (startedSlow === 2) resolveBothStarted();
            await slow1Ready;
            return { status: 200, headers: {}, body: new TextEncoder().encode('s1') };
          }
          if (req.path === '/slow-2') {
            startedSlow += 1;
            if (startedSlow === 2) resolveBothStarted();
            await slow2Ready;
            return { status: 200, headers: {}, body: new TextEncoder().encode('s2') };
          }
          return { status: 200, headers: { 'content-type': 'text/plain' }, body: new TextEncoder().encode('ok') };
        },
      });
      reg1.connectSocket(pair1.right);
      expect(await reg1.waitUntilState('registered')).toBe('registered');

      // Client connects with coalesced concurrent connect() calls ([P2-3])
      const cPair = createMemoryRelaySocketPair('127.0.0.2');
      let connectFramesSent = 0;
      const spyClientSocket = {
        ...cPair.right,
        sendText: (data: string) => {
          const parsed = parseRelayControlFrame(data);
          if (parsed?.type === 'connect') connectFramesSent += 1;
          cPair.right.sendText(data);
        },
      };
      server.attach(cPair.left);
      const client = new RelayTunnelClient(spyClientSocket, {
        rendezvousId: identity.rendezvousId,
        daemonStaticPub: identity.rawPublicKey,
      });
      await Promise.all([client.connect(), client.connect(), client.connect()]);
      expect(connectFramesSent).toBe(1);

      // [P2-2] Strip untrusted transfer-encoding & content-length; recompute content-length from bodyBytes
      const bodyPayload = new TextEncoder().encode('hello-body');
      const postResp = await client.request({
        method: 'POST',
        path: '/echo',
        headers: {
          'Transfer-Encoding': 'chunked',
          'Content-Length': '999999',
          'X-Custom': 'keep',
        },
        body: bodyPayload,
      });
      expect(postResp.status).toBe(200);
      expect(seenHeaders[0]!['transfer-encoding']).toBeUndefined();
      expect(seenHeaders[0]!['content-length']).toBe(String(bodyPayload.byteLength));
      expect(seenHeaders[0]!['x-custom']).toBe('keep');

      // Bodyless GET omits content-length even if client forged one
      await client.request({
        method: 'GET',
        path: '/no-body',
        headers: { 'Content-Length': '42', 'Transfer-Encoding': 'chunked' },
      });
      expect(seenHeaders[1]!['transfer-encoding']).toBeUndefined();
      expect(seenHeaders[1]!['content-length']).toBeUndefined();

      // [P2-2] maxInFlightRequests=2 rejects 3rd concurrent request cleanly with 503 and leaks 0 counters
      const p1 = client.request({ method: 'GET', path: '/slow-1' });
      const p2 = client.request({ method: 'GET', path: '/slow-2' });
      await bothStarted;
      const p3 = await client.request({ method: 'GET', path: '/overflow' });
      expect(p3.status).toBe(503);
      expect(new TextDecoder().decode(p3.body)).toContain('TOO_MANY_INFLIGHT_REQUESTS');
      releaseSlow1();
      releaseSlow2();
      expect((await p1).status).toBe(200);
      expect((await p2).status).toBe(200);
      // Capacity recovered cleanly after completion
      expect((await client.request({ method: 'GET', path: '/after-recovery' })).status).toBe(200);

      // [P2-2] Second daemon replacing same identity transitions reg1 to 'refused' (never 'reconnecting')
      const pair2 = createMemoryRelaySocketPair('127.0.0.3');
      server.attach(pair2.left);
      const reg2 = new RelayDaemonRegistration({
        identity,
        dispatchLocalRequest: async () => ({ status: 200, headers: {} }),
      });
      reg2.connectSocket(pair2.right);
      expect(await reg2.waitUntilState('registered')).toBe('registered');
      expect(reg1.getStatus().state).toBe('refused');
      expect(reg1.getStatus().lastError).toContain('replaced');
      reg1.stop();
      reg2.stop();
      client.close();
    }

    // 2. [P2-3] RelayTunnelClient buffered stream ceiling fails closed when !stream.onData
    {
      const server = new RelayServer();
      const { identity } = await generateRelayIdentity();
      const dPair = createMemoryRelaySocketPair('127.0.0.1');
      server.attach(dPair.left);
      const reg = new RelayDaemonRegistration({
        identity,
        dispatchLocalRequest: async () => ({
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          stream: (async function* () {
            yield new Uint8Array(64).fill(65);
            yield new Uint8Array(64).fill(66);
            yield new Uint8Array(64).fill(67);
          })(),
        }),
      });
      reg.connectSocket(dPair.right);
      expect(await reg.waitUntilState('registered')).toBe('registered');

      const cPair = createMemoryRelaySocketPair('127.0.0.2');
      server.attach(cPair.left);
      const client = new RelayTunnelClient(cPair.right, {
        rendezvousId: identity.rendezvousId,
        daemonStaticPub: identity.rawPublicKey,
        maxBufferedStreamBytes: 100,
      });
      await client.connect();

      // Without onData: 128 bytes exceeds 100-byte ceiling -> rejects fail-closed!
      await expect(client.request({ method: 'GET', path: '/big-stream' })).rejects.toThrow(/exceeded 100 bytes/i);

      // With onData: chunks stream through directly with 0 buffered bytes, succeeding even past 100 bytes!
      let streamedBytes = 0;
      const streamedResp = await client.request({
        method: 'GET',
        path: '/big-stream',
        stream: { onData: (c) => { streamedBytes += c.byteLength; } },
      });
      expect(streamedBytes).toBe(192);
      expect(streamedResp.body.byteLength).toBe(0);

      client.close();
      reg.stop();
    }

    // 3. [P2-6] StepUpService challenge caps throw StepUpChallengeLimitError instead of evicting other principals
    {
      const db = new Database(':memory:');
      let nowMs = 1_700_000_000_000;
      const svc = new RemoteAccessService(db, () => nowMs);
      try {
        // Per-principal cap (16) throws on 17th for same principal
        const victimChallenges: string[] = [];
        for (let i = 0; i < MAX_LIVE_STEP_UP_CHALLENGES_PER_PRINCIPAL; i += 1) {
          victimChallenges.push(svc.stepUp.mintChallenge({ method: 'POST', path: '/api/rpc/x', principalId: 'p0' }).challenge);
        }
        expect(() => svc.stepUp.mintChallenge({ method: 'POST', path: '/api/rpc/x', principalId: 'p0' }))
          .toThrow(StepUpChallengeLimitError);

        // Fill remaining global cap (256 total = 16 principals x 16)
        const principalsNeeded = Math.floor(MAX_LIVE_STEP_UP_CHALLENGES / MAX_LIVE_STEP_UP_CHALLENGES_PER_PRINCIPAL);
        for (let p = 1; p < principalsNeeded; p += 1) {
          for (let i = 0; i < MAX_LIVE_STEP_UP_CHALLENGES_PER_PRINCIPAL; i += 1) {
            svc.stepUp.mintChallenge({ method: 'POST', path: '/api/rpc/x', principalId: `p${p}` });
          }
        }
        // Global cap reached -> new principal MUST throw StepUpChallengeLimitError, never evicting p0!
        expect(() => svc.stepUp.mintChallenge({ method: 'POST', path: '/api/rpc/x', principalId: 'attacker' }))
          .toThrow(StepUpChallengeLimitError);

        // Registration challenges enforce the exact same per-principal + global non-evicting caps!
        for (let i = 0; i < MAX_LIVE_STEP_UP_CHALLENGES_PER_PRINCIPAL; i += 1) {
          svc.stepUp.mintRegistrationChallenge({ principalId: 'reg0', rpId: 'localhost', label: 'K' });
        }
        expect(() => svc.stepUp.mintRegistrationChallenge({ principalId: 'reg0', rpId: 'localhost', label: 'K' }))
          .toThrow(StepUpChallengeLimitError);

        for (let p = 1; p < principalsNeeded; p += 1) {
          for (let i = 0; i < MAX_LIVE_STEP_UP_CHALLENGES_PER_PRINCIPAL; i += 1) {
            svc.stepUp.mintRegistrationChallenge({ principalId: `reg${p}`, rpId: 'localhost', label: 'K' });
          }
        }
        expect(() => svc.stepUp.mintRegistrationChallenge({ principalId: 'reg-overflow', rpId: 'localhost', label: 'K' }))
          .toThrow(StepUpChallengeLimitError);

        // Advancing clock past expiry prunes expired challenges and allows minting again
        nowMs += 400_000;
        expect(svc.stepUp.mintChallenge({ method: 'POST', path: '/api/rpc/x', principalId: 'fresh' }).challenge.length).toBeGreaterThan(10);
        expect(svc.stepUp.mintRegistrationChallenge({ principalId: 'fresh', rpId: 'localhost', label: 'K' }).challenge.length).toBeGreaterThan(10);
      } finally {
        svc.dispose();
        db.close();
      }
    }

    // 4. [P2-9] createPairingHandoff coalesces concurrent attemptId AND rolls back pairing code atomically if relay mint fails
    {
      const db = new Database(':memory:');
      const secrets = memorySecrets();
      const svc = new RemoteAccessService(db, undefined, undefined, { secretStore: secrets });
      try {
        // Concurrent calls with same attemptId share one handoff and mint only 1 pairing code + 1 relay code
        const [hA, hB, hC] = await Promise.all([
          svc.createPairingHandoff({
            baseUrl: 'https://goodvibes.example.test',
            offers: ['relay'],
            relayUrl: 'wss://relay.example.test/ws',
            attemptId: 'concurrent-att-1',
          }),
          svc.createPairingHandoff({
            baseUrl: 'https://goodvibes.example.test',
            offers: ['relay'],
            relayUrl: 'wss://relay.example.test/ws',
            attemptId: 'concurrent-att-1',
          }),
          svc.createPairingHandoff({
            baseUrl: 'https://goodvibes.example.test',
            offers: ['relay'],
            relayUrl: 'wss://relay.example.test/ws',
            attemptId: 'concurrent-att-1',
          }),
        ]);
        expect(hA.code).toBe(hB.code);
        expect(hB.code).toBe(hC.code);
        expect(hA.relayPairing).toBe(hB.relayPairing);
        expect(svc.relayCodes.list(false).length).toBe(1);
        const pairCountBeforeCap = db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_pairing_codes').get()!.c;
        expect(pairCountBeforeCap).toBe(1);

        // Fill relay codes to MAX_RELAY_CODES (64)
        for (let i = 1; i < MAX_RELAY_CODES; i += 1) {
          svc.relayCodes.mint({ deviceId: `dev_fill_${i}`, name: `Fill ${i}` });
        }
        // Now createPairingHandoff with relay offer MUST fail AND roll back mod_pairing_codes atomically!
        await expect(svc.createPairingHandoff({
          baseUrl: 'https://goodvibes.example.test',
          offers: ['relay'],
          relayUrl: 'wss://relay.example.test/ws',
          attemptId: 'atomic-rollback-att',
        })).rejects.toThrow(/Maximum active relay codes/i);
        const pairCountAfterFail = db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_pairing_codes').get()!.c;
        expect(pairCountAfterFail).toBe(pairCountBeforeCap);
      } finally {
        svc.dispose();
        db.close();
      }
    }

    // 5. [P3-1] AddressRateLimiter LRU refresh order + RelayServer maxAttachedSockets & maxPendingChallenges caps
    {
      let nowMs = 1_700_000_000_000;
      const limiter = new AddressRateLimiter(2, 10_000, () => nowMs);
      // Fill MAX_RATE_LIMITER_IPS buckets (ip-0 is oldest, ip-1 is second oldest)
      for (let i = 0; i < MAX_RATE_LIMITER_IPS; i += 1) {
        expect(limiter.allow(`10.0.${Math.floor(i / 256)}.${i % 256}`)).toBe(true);
      }
      // Expire all entries, then touch ip-0 so it refreshes and moves to the TAIL of the Map
      nowMs += 20_000;
      expect(limiter.allow('10.0.0.0')).toBe(true); // count=1 at tail
      expect(limiter.allow('10.0.0.0')).toBe(true); // count=2 at tail
      expect(limiter.allow('10.0.0.0')).toBe(false); // rate limited
      // Insert a brand-new IP -> evicts true oldest (10.0.0.1), NOT refreshed 10.0.0.0!
      expect(limiter.allow('192.0.2.1')).toBe(true);
      // 10.0.0.0 must STILL be tracked and rate-limited (was not prematurely evicted!)
      expect(limiter.allow('10.0.0.0')).toBe(false);

      // RelayServer maxAttachedSockets + maxPendingChallenges + challenge TTL expiry
      let relayNow = 1_700_000_000_000;
      const cappedServer = new RelayServer({
        maxAttachedSockets: 3,
        maxPendingChallenges: 2,
        challengeTtlMs: 5_000,
        nowFn: () => relayNow,
      });
      const { identity: id1 } = await generateRelayIdentity();
      const { identity: id2 } = await generateRelayIdentity();
      const { identity: id3 } = await generateRelayIdentity();
      const s1 = createMemoryRelaySocketPair('10.1.0.1');
      const s2 = createMemoryRelaySocketPair('10.1.0.2');
      const s3 = createMemoryRelaySocketPair('10.1.0.3');
      const s4 = createMemoryRelaySocketPair('10.1.0.4');
      cappedServer.attach(s1.left);
      cappedServer.attach(s2.left);
      cappedServer.attach(s3.left);
      // 4th unauthenticated socket exceeds maxAttachedSockets=3 and is rejected immediately
      const s4Errors: string[] = [];
      let s4Closed = false;
      s4.right.onText((t) => s4Errors.push(t));
      s4.right.onClose(() => { s4Closed = true; });
      cappedServer.attach(s4.left);
      expect(s4Closed).toBe(true);
      expect(s4Errors.some((m) => m.includes('capacity'))).toBe(true);

      // Registering 3rd pending challenge exceeds maxPendingChallenges=2
      const s3Errors: string[] = [];
      let s3Closed = false;
      s3.right.onText((t) => s3Errors.push(t));
      s3.right.onClose(() => { s3Closed = true; });
      s1.right.sendText(JSON.stringify({ type: 'register', version: 1, rid: id1.rendezvousId, pub: id1.publicKeyBase64Url }));
      s2.right.sendText(JSON.stringify({ type: 'register', version: 1, rid: id2.rendezvousId, pub: id2.publicKeyBase64Url }));
      expect(cappedServer.stats().pendingChallenges).toBe(2);
      s3.right.sendText(JSON.stringify({ type: 'register', version: 1, rid: id3.rendezvousId, pub: id3.publicKeyBase64Url }));
      expect(s3Closed).toBe(true);
      expect(s3Errors.some((m) => m.includes('capacity'))).toBe(true);

      // Advancing clock past challengeTtlMs prunes stale pending challenges cleanly
      relayNow += 10_000;
      const s5 = createMemoryRelaySocketPair('10.1.0.5');
      cappedServer.attach(s5.left);
      expect(cappedServer.stats().pendingChallenges).toBe(0);
    }

    // 6. [P3-4] StepUpService.evaluateStepUp TOCTOU: revoking a signCount===0 synced passkey mid-verify returns 'unknown-credential'
    {
      const db = new Database(':memory:');
      const svc = new RemoteAccessService(db);
      try {
        const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
        const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
        const cose = base64UrlEncode(encodeCoseP256PublicKey(rawPub));
        svc.stepUp.registerCredential({
          credentialId: 'synced-zero-cred',
          publicKeyCoseBase64Url: cose,
          label: 'Synced Passkey',
          initialSignCount: 0,
        });
        const ch = svc.stepUp.mintChallenge({
          method: 'POST',
          path: '/api/rpc/session.create',
          principalId: 'owner',
        });
        const assertion = await buildSignedWebAuthnAssertion({
          keyPair,
          credentialId: 'synced-zero-cred',
          challenge: ch.challenge,
          origin: 'https://goodvibes.example.test',
          rpId: 'goodvibes.example.test',
          signCount: 0,
        });
        // Start async evaluateStepUp (pauses on crypto.subtle.verify) and synchronously revoke credential BEFORE verify finishes!
        const evalPromise = svc.stepUp.evaluateStepUp({
          viaRelay: true,
          mutating: true,
          requireStepUp: true,
          binding: { method: 'POST', path: '/api/rpc/session.create', principalId: 'owner' },
          expectedOrigin: 'https://goodvibes.example.test',
          expectedRpId: 'goodvibes.example.test',
          assertionHeader: assertion,
        });
        expect(svc.stepUp.removeCredential('synced-zero-cred')).toBe(true);
        const decision = await evalPromise;
        expect(decision.allowed).toBe(false);
        expect(decision.refusalCode).toBe('unknown-credential');
      } finally {
        svc.dispose();
        db.close();
      }
    }

    // 7. [P3-5] Non-HTTP(S) baseUrl schemes & embedded credentials rejected across pairingQr, pairing.handoff.create, buildPairingHandoffUrl, and registration.complete
    {
      const db = new Database(':memory:');
      const rpcs = new Map<string, RpcMethodRegistration>();
      const mod = createRemoteAccessModule(db);
      mod.setup({
        registerRpc: (reg: RpcMethodRegistration) => { rpcs.set(reg.method, reg); },
        registerTool: () => {},
        registerCommand: () => {},
      } as unknown as ModuleContext);
      try {
        for (const badUrl of [
          'javascript:alert(1)',
          'file:///etc/passwd',
          'data:text/html,<script>alert(1)</script>',
          'https://user:pass@goodvibes.example.test',
        ]) {
          expect(() => buildPairingHandoffUrl({ baseUrl: badUrl, code: 'GVP-test', offers: ['passkey'] })).toThrow();
          expect(rpcs.get('remote.pairingQr')!.inputSchema.safeParse({ baseUrl: badUrl }).success).toBe(false);
          expect(rpcs.get('pairing.handoff.create')!.inputSchema.safeParse({ baseUrl: badUrl }).success).toBe(false);
          expect(rpcs.get('stepup.registration.complete')!.inputSchema.safeParse({
            challenge: 'ch',
            expectedOrigin: badUrl,
            clientDataJSONBase64Url: 'e30',
          }).success).toBe(false);
        }
        // Valid http(s) URLs pass schema
        expect(rpcs.get('remote.pairingQr')!.inputSchema.safeParse({ baseUrl: 'https://goodvibes.example.test' }).success).toBe(true);
        expect(rpcs.get('pairing.handoff.create')!.inputSchema.safeParse({ baseUrl: 'http://127.0.0.1:4878' }).success).toBe(true);
      } finally {
        await mod.dispose?.();
        db.close();
      }
    }

    // 8. [P3-6 part 3] createRegistrationOffer / hasValidRegistrationOffer end-to-end for non-owner paired devices
    {
      const db = new Database(':memory:');
      let currentCaller: RemoteAccessCallerPrincipal | undefined = { kind: 'owner' };
      const rpcs = new Map<string, RpcMethodRegistration>();
      let activeSvc: RemoteAccessService | null = null;
      const mod = createRemoteAccessModule(
        db,
        undefined,
        (svc) => { activeSvc = svc; },
        undefined,
        () => currentCaller,
      );
      mod.setup({
        registerRpc: (reg: RpcMethodRegistration) => { rpcs.set(reg.method, reg); },
        registerTool: () => {},
        registerCommand: () => {},
      } as unknown as ModuleContext);
      try {
        // Pairing WITH 'passkey' offer creates a valid registration offer for the redeemed device
        const withOfferHandoff = await activeSvc!.createPairingHandoff({
          baseUrl: 'https://goodvibes.example.test',
          offers: ['notifications', 'passkey'],
        });
        const redeemedWithOffer = activeSvc!.redeemPairingCode({
          code: withOfferHandoff.code,
          deviceName: 'PhoneWithOffer',
          principalId: 'owner',
        });
        expect(activeSvc!.stepUp.hasValidRegistrationOffer(redeemedWithOffer.device.id)).toBe(true);

        // Pairing WITHOUT 'passkey' offer does NOT grant a registration offer
        const withoutOfferHandoff = await activeSvc!.createPairingHandoff({
          baseUrl: 'https://goodvibes.example.test',
          offers: ['notifications'],
        });
        const redeemedWithoutOffer = activeSvc!.redeemPairingCode({
          code: withoutOfferHandoff.code,
          deviceName: 'PhoneNoOffer',
          principalId: 'owner',
        });
        expect(activeSvc!.stepUp.hasValidRegistrationOffer(redeemedWithoutOffer.device.id)).toBe(false);

        const keyPair1 = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const spki1 = keyPair1.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
        const cose1 = base64UrlEncode(encodeCoseP256PublicKey(new Uint8Array(spki1.subarray(spki1.length - 65))));

        // Device WITHOUT offer is refused both begin & raw register
        currentCaller = { kind: 'device', deviceId: redeemedWithoutOffer.device.id };
        await expect(rpcs.get('stepup.registration.begin')!.handler({
          principalId: redeemedWithoutOffer.device.id,
          rpId: 'goodvibes.example.test',
          label: 'Denied',
        })).rejects.toThrow(/valid passkey registration offer/i);
        await expect(rpcs.get('stepup.credentials.register')!.handler({
          credentialId: 'denied-cred',
          publicKeyCoseBase64Url: cose1,
          label: 'Denied',
        })).rejects.toThrow(/WebAuthn registration ceremony/i);

        // Device WITH offer MUST use real WebAuthn ceremony (raw stepup.credentials.register is always forbidden!)
        currentCaller = { kind: 'device', deviceId: redeemedWithOffer.device.id };
        await expect(rpcs.get('stepup.credentials.register')!.handler({
          credentialId: 'offered-phone-cred',
          publicKeyCoseBase64Url: cose1,
          label: 'Paired Phone Passkey',
        })).rejects.toThrow(/WebAuthn registration ceremony/i);

        const regBegin = await rpcs.get('stepup.registration.begin')!.handler({
          principalId: redeemedWithOffer.device.id,
          rpId: 'goodvibes.example.test',
          label: 'Paired Phone Passkey',
        }) as { challenge: string };
        expect(regBegin.challenge.length).toBeGreaterThan(10);

        const offeredCredIdBytes = new TextEncoder().encode('offered-phone-cred');
        const offeredCredLen = new Uint8Array(2);
        new DataView(offeredCredLen.buffer).setUint16(0, offeredCredIdBytes.byteLength, false);
        const offeredHdr = new Uint8Array(37);
        offeredHdr.set(sha256Bytes('goodvibes.example.test'), 0);
        offeredHdr[32] = 0x45; // UP | UV | AT
        const offeredCoseBytes = encodeCoseP256PublicKey(new Uint8Array(spki1.subarray(spki1.length - 65)));
        const offeredAttObj = encodeNoneAttestationObject(
          concatBytes(offeredHdr, new Uint8Array(16), offeredCredLen, offeredCredIdBytes, offeredCoseBytes),
        );
        const offeredClientData = new TextEncoder().encode(JSON.stringify({
          type: 'webauthn.create',
          challenge: regBegin.challenge,
          origin: 'https://goodvibes.example.test',
        }));

        const registered = await rpcs.get('stepup.registration.complete')!.handler({
          challenge: regBegin.challenge,
          expectedOrigin: 'https://goodvibes.example.test',
          clientDataJSONBase64Url: base64UrlEncode(offeredClientData),
          attestationObjectBase64Url: base64UrlEncode(offeredAttObj),
        }) as { credentialId: string };
        expect(registered.credentialId).toBe(base64UrlEncode(offeredCredIdBytes));
        // Offer was atomically consumed! Second registration attempt is refused!
        expect(activeSvc!.stepUp.hasValidRegistrationOffer(redeemedWithOffer.device.id)).toBe(false);
        await expect(rpcs.get('stepup.registration.begin')!.handler({
          principalId: redeemedWithOffer.device.id,
          rpId: 'goodvibes.example.test',
          label: 'Second Denied',
        })).rejects.toThrow(/valid passkey registration offer/i);

        // [P1-3] relay.reachability.status NEVER echoes caller-supplied status
        currentCaller = { kind: 'owner' };
        expect(rpcs.get('relay.reachability.status')!.inputSchema.safeParse({ status: 'registered' }).success).toBe(false);
        const realStatus = await rpcs.get('relay.reachability.status')!.handler(undefined) as { status: string; enabled: boolean };
        expect(realStatus.enabled).toBe(false);
        expect(realStatus.status).toBe('disabled');
      } finally {
        await mod.dispose?.();
        db.close();
      }
    }
  });

  test('reachability backoff/keepalive/wake, path canonicalization, registration hijack/policy, SSRF allowLoopback DNS, last-passkey guard, seal queue, Web Push P-256/VAPID, and stream drain error guard', async () => {
    const makeAttestation = (
      challenge: string,
      rpId: string,
      origin: string,
      credIdStr: string,
      flags: number,
    ): {
      readonly clientDataJSONBase64Url: string;
      readonly attestationObjectBase64Url: string;
      readonly credentialIdBase64Url: string;
      readonly coseBase64Url: string;
      readonly privateKey: KeyObject;
    } => {
      const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const spki = pair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
      const cose = encodeCoseP256PublicKey(new Uint8Array(spki.subarray(spki.length - 65)));
      const credIdBytes = new TextEncoder().encode(credIdStr);
      const credLen = new Uint8Array(2);
      new DataView(credLen.buffer).setUint16(0, credIdBytes.byteLength, false);
      const hdr = new Uint8Array(37);
      hdr.set(sha256Bytes(rpId), 0);
      hdr[32] = flags;
      const authData = concatBytes(hdr, new Uint8Array(16), credLen, credIdBytes, cose);
      const attObj = encodeNoneAttestationObject(authData);
      const clientData = new TextEncoder().encode(JSON.stringify({
        type: 'webauthn.create',
        challenge,
        origin,
      }));
      return {
        clientDataJSONBase64Url: base64UrlEncode(clientData),
        attestationObjectBase64Url: base64UrlEncode(attObj),
        credentialIdBase64Url: base64UrlEncode(credIdBytes),
        coseBase64Url: base64UrlEncode(cose),
        privateKey: pair.privateKey,
      };
    };

    // 1. [P1-2] RelayReachabilityController exponential backoff + keepalive missed-pong watchdog + onPowerWake/poke + reconcile()
    {
      let fakeNow = 10_000;
      const timeouts: Array<{ id: number; ms: number; fn: () => void; cleared: boolean }> = [];
      const intervals: Array<{ id: number; ms: number; fn: () => void; cleared: boolean }> = [];
      let nextId = 1;
      const scheduler: RelayReachabilityScheduler = {
        setTimeout(fn, ms) {
          const entry = { id: nextId++, ms, fn, cleared: false };
          timeouts.push(entry);
          return entry.id;
        },
        clearTimeout(handle) {
          const found = timeouts.find((t) => t.id === handle);
          if (found) found.cleared = true;
        },
        setInterval(fn, ms) {
          const entry = { id: nextId++, ms, fn, cleared: false };
          intervals.push(entry);
          return entry.id;
        },
        clearInterval(handle) {
          const found = intervals.find((t) => t.id === handle);
          if (found) found.cleared = true;
        },
      };

      const srv = new RelayServer();
      let failOpensRemaining = 7;
      let suppressPong = false;
      let sentPings = 0;
      const activeSockets: Array<ReturnType<typeof createMemoryRelaySocketPair>> = [];
      const ctrl = new RelayReachabilityController({
        config: { enabled: true, url: 'ws://127.0.0.1:9911/ws' },
        featureFlagEnabled: true,
        allowLoopback: true,
        identityStore: new RelayIdentityStore(memorySecrets()),
        scheduler,
        nowFn: () => fakeNow,
        reconnectBaseDelayMs: 500,
        reconnectMaxDelayMs: 30_000,
        keepaliveIntervalMs: 25_000,
        openSocket: async () => {
          if (failOpensRemaining > 0) {
            failOpensRemaining -= 1;
            throw new Error('transient network failure');
          }
          const pair = createMemoryRelaySocketPair();
          activeSockets.push(pair);
          const origSendText = pair.left.sendText.bind(pair.left);
          const wrappedLeft: typeof pair.left = {
            ...pair.left,
            sendText(data: string) {
              const frame = parseRelayControlFrame(data);
              if (frame?.type === 'ping') {
                sentPings += 1;
                if (suppressPong) return;
              }
              origSendText(data);
            },
          };
          srv.attach(pair.right);
          return wrappedLeft;
        },
        dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
      });

      // Transient initial start() failure schedules capped exponential backoff: 500, 1000, 2000, 4000, 8000, 16000, 30000
      await expect(ctrl.start()).rejects.toThrow(/transient network failure/);
      expect(ctrl.status).toBe('failed');
      const expectedDelays = [500, 1000, 2000, 4000, 8000, 16000, 30000];
      for (const expectedDelay of expectedDelays) {
        const pending = timeouts.filter((t) => !t.cleared);
        expect(pending.length).toBe(1);
        expect(pending[0]!.ms).toBe(expectedDelay);
        const timer = pending[0]!;
        timer.cleared = true;
        timer.fn();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      }
      // 8th attempt succeeded (after 7 failures) -> registered!
      expect(await ctrl.waitUntilState('registered')).toBe('registered');
      expect(ctrl.status).toBe('registered');

      // Keepalive timer is active: first tick sends ping, relay answers pong -> stays registered
      const activeIntervals = intervals.filter((iv) => !iv.cleared);
      expect(activeIntervals.length).toBe(1);
      expect(activeIntervals[0]!.ms).toBe(25_000);
      const pingBefore = sentPings;
      activeIntervals[0]!.fn();
      await Promise.resolve();
      await Promise.resolve();
      expect(sentPings).toBe(pingBefore + 1);
      expect(ctrl.status).toBe('registered');

      // Hold >= keepaliveIntervalMs so backoff resets on next drop; then suppress pong -> missed-pong watchdog drops & schedules 500ms reconnect!
      fakeNow += 30_000;
      suppressPong = true;
      activeIntervals[0]!.fn(); // sends unanswered ping
      await Promise.resolve();
      expect(ctrl.status).toBe('registered');
      activeIntervals[0]!.fn(); // second tick sees awaitingPong === true -> dropConnection() -> 'reconnecting'
      expect(ctrl.status).toBe('reconnecting');
      const afterWatchdogPending = timeouts.filter((t) => !t.cleared);
      expect(afterWatchdogPending.length).toBe(1);
      expect(afterWatchdogPending[0]!.ms).toBe(500);

      // onPowerWake() while 'reconnecting' cancels pending timer & reconnects immediately!
      suppressPong = false;
      await ctrl.onPowerWake();
      expect(afterWatchdogPending[0]!.cleared).toBe(true);
      expect(await ctrl.waitUntilState('registered')).toBe('registered');

      // onPowerWake() while 'registered' fires an immediate liveness ping!
      const pingBeforeWake = sentPings;
      await ctrl.onPowerWake();
      expect(sentPings).toBe(pingBeforeWake + 1);

      // reconcile() while 'reconnecting' reconnects immediately instead of returning early!
      activeSockets[activeSockets.length - 1]!.right.close(1006, 'dropped');
      expect(ctrl.status).toBe('reconnecting');
      await ctrl.reconcile();
      expect(await ctrl.waitUntilState('registered')).toBe('registered');

      // 'refused' stops keepalive, schedules NO reconnect timer, and poke/onPowerWake does NOT reconnect!
      activeSockets[activeSockets.length - 1]!.right.sendText(
        JSON.stringify({ type: 'error', code: 'replaced', message: 'superseded' }),
      );
      expect(ctrl.status).toBe('refused');
      expect(intervals.filter((iv) => !iv.cleared).length).toBe(0);
      expect(timeouts.filter((t) => !t.cleared).length).toBe(0);
      const socketsBeforeWake = activeSockets.length;
      await ctrl.onPowerWake();
      expect(activeSockets.length).toBe(socketsBeforeWake);

      ctrl.dispose();
      expect(intervals.filter((iv) => !iv.cleared).length).toBe(0);
      expect(timeouts.filter((t) => !t.cleared).length).toBe(0);
    }

    // 2. [P1-3] Parser differential in wrapDispatchWithStepUp & isStepUpChallengeMintRequest
    {
      const db = new Database(':memory:');
      const svc = new RemoteAccessService(db);
      try {
        const regCh = svc.stepUp.mintRegistrationChallenge({
          principalId: 'owner',
          rpId: 'goodvibes.example.test',
          label: 'Canon Key',
        });
        const att = makeAttestation(
          regCh.challenge,
          'goodvibes.example.test',
          'https://goodvibes.example.test',
          'canon-cred-1',
          0x45,
        );
        const cred = svc.stepUp.completeRegistration({
          challenge: regCh.challenge,
          expectedOrigin: 'https://goodvibes.example.test',
          registration: {
            clientDataJSONBase64Url: att.clientDataJSONBase64Url,
            attestationObjectBase64Url: att.attestationObjectBase64Url,
          },
        });
        const sign = (challenge: string, signCount: number): string => {
          const clientData = new TextEncoder().encode(JSON.stringify({
            type: 'webauthn.get',
            challenge,
            origin: 'https://goodvibes.example.test',
          }));
          const authData = new Uint8Array(37);
          authData.set(sha256Bytes('goodvibes.example.test'), 0);
          authData[32] = 0x05;
          new DataView(authData.buffer).setUint32(33, signCount, false);
          const signer = createSign('SHA256');
          signer.update(concatBytes(authData, sha256Bytes(clientData)));
          signer.end();
          const sig = signer.sign(att.privateKey);
          return encodeStepUpAssertionHeader({
            credentialId: cred.credentialId,
            clientDataJSONBase64Url: base64UrlEncode(clientData),
            authenticatorDataBase64Url: base64UrlEncode(authData),
            signatureBase64Url: base64UrlEncode(new Uint8Array(sig.buffer, sig.byteOffset, sig.byteLength)),
          });
        };

        const rc = svc.relayCodes.mint({ deviceId: 'dev_canon', name: 'Phone' });
        const wrapped = wrapDispatchWithStepUp(
          async () => ({ status: 200, headers: {}, body: new TextEncoder().encode('ok') }),
          {
            relayEnabled: () => true,
            requireStepUp: () => true,
            rendezvousId: () => 'rid_canon',
            relayCodeAdmits: (c) => Boolean(c && svc.relayCodes.isCodeActive(c)),
            expectedOrigin: () => 'https://goodvibes.example.test',
            expectedRpId: () => 'goodvibes.example.test',
          },
          svc.stepUp,
          { methodFacts: () => null, principalId: () => 'owner' },
        );

        // Control chars & backslashes rejected with 400 MALFORMED_PATH
        for (const badPath of ['/api/rpc\r\n', '/api\\rpc', '']) {
          const badRes = await wrapped({
            method: 'POST',
            path: badPath,
            headers: { [RELAY_VIA_HEADER]: '1', [RELAY_CODE_HEADER]: rc.code },
            signal: new AbortController().signal,
          });
          expect(badRes.status).toBe(400);
          expect(JSON.parse(new TextDecoder().decode(badRes.body)).code).toBe('MALFORMED_PATH');
        }

        // Canonicalization eliminates `#fragment`, `..`, and missing-leading-slash differentials for challenge mint & RPC binding!
        for (const equivPath of ['/api/rpc#frag', '/api/stepup/../rpc', 'api/rpc']) {
          const mintRes = await wrapped({
            method: 'POST',
            path: equivPath,
            headers: { [RELAY_VIA_HEADER]: '1', [RELAY_CODE_HEADER]: rc.code },
            body: new TextEncoder().encode(JSON.stringify({ method: 'stepup.challenge.mint', params: {} })),
            signal: new AbortController().signal,
          });
          expect(mintRes.status).toBe(200);
        }

        // Mutating RPC sent to `/api/rpc#frag` MUST require binding to `/api/rpc/settings.set` (NOT `/api/rpc#frag`!)
        const wrongFragCh = svc.stepUp.mintChallenge({
          method: 'POST',
          path: '/api/rpc#frag',
          principalId: 'owner',
          rendezvousId: 'rid_canon',
        });
        const fragWrongRes = await wrapped({
          method: 'POST',
          path: '/api/rpc#frag',
          headers: {
            [RELAY_VIA_HEADER]: '1',
            [RELAY_CODE_HEADER]: rc.code,
            [STEP_UP_ASSERTION_HEADER]: sign(wrongFragCh.challenge, 1),
          },
          body: new TextEncoder().encode(JSON.stringify({ method: 'settings.set', params: { key: 'a', value: 1 } })),
          signal: new AbortController().signal,
        });
        expect(fragWrongRes.status).toBe(428);
        expect(JSON.parse(new TextDecoder().decode(fragWrongRes.body)).refusalCode).toBe('binding-mismatch');

        const rightCh = svc.stepUp.mintChallenge({
          method: 'POST',
          path: '/api/rpc/settings.set',
          principalId: 'owner',
          rendezvousId: 'rid_canon',
        });
        const fragRightRes = await wrapped({
          method: 'POST',
          path: '/api/stepup/../rpc#frag',
          headers: {
            [RELAY_VIA_HEADER]: '1',
            [RELAY_CODE_HEADER]: rc.code,
            [STEP_UP_ASSERTION_HEADER]: sign(rightCh.challenge, 2),
          },
          body: new TextEncoder().encode(JSON.stringify({ method: 'settings.set', params: { key: 'a', value: 1 } })),
          signal: new AbortController().signal,
        });
        expect(fragRightRes.status).toBe(200);
      } finally {
        svc.dispose();
        db.close();
      }
    }

    // 3. [P1-4 & P2-4] Cross-principal registration hijack, server-side WebAuthn policy, & last-passkey removal refusal
    {
      const db = new Database(':memory:');
      let stepUpRequired = false;
      let currentCaller: RemoteAccessCallerPrincipal = { kind: 'owner' };
      const rpcs = new Map<string, RpcMethodRegistration>();
      let svc: RemoteAccessService | null = null;
      const mod = createRemoteAccessModule(
        db,
        undefined,
        (s) => { svc = s; },
        undefined,
        () => currentCaller,
        {
          resolveWebAuthnPolicy: () => ({
            rpId: 'daemon.example.test',
            expectedOrigins: ['https://daemon.example.test'],
          }),
          isStepUpRequired: () => stepUpRequired,
        },
      );
      await mod.setup({
        registerTool: () => {},
        registerRpc: (r: RpcMethodRegistration) => { rpcs.set(r.method, r); },
        registerSlashCommand: () => {},
        subscribeEvents: () => () => {},
        log: () => {},
      } as unknown as ModuleContext);
      try {
        svc!.stepUp.createRegistrationOffer('dev_A');
        svc!.stepUp.createRegistrationOffer('dev_B');

        // Direct StepUpService: offered challenge FAILS CLOSED when callerPrincipalId is missing or wrong principal (without burning dev_A's challenge!)
        const offeredCh = svc!.stepUp.mintRegistrationChallenge({
          principalId: 'dev_A',
          rpId: 'daemon.example.test',
          label: 'Dev A Key',
          offeredTo: 'dev_A',
        });
        const attA = makeAttestation(offeredCh.challenge, 'daemon.example.test', 'https://daemon.example.test', 'cred-dev-a', 0x45);
        expect(() => svc!.stepUp.completeRegistration({
          challenge: offeredCh.challenge,
          expectedOrigin: 'https://daemon.example.test',
          registration: {
            clientDataJSONBase64Url: attA.clientDataJSONBase64Url,
            attestationObjectBase64Url: attA.attestationObjectBase64Url,
          },
        })).toThrow(/Forbidden/i);
        expect(() => svc!.stepUp.completeRegistration({
          challenge: offeredCh.challenge,
          expectedOrigin: 'https://daemon.example.test',
          callerPrincipalId: 'dev_B',
          registration: {
            clientDataJSONBase64Url: attA.clientDataJSONBase64Url,
            attestationObjectBase64Url: attA.attestationObjectBase64Url,
          },
        })).toThrow(/Forbidden/i);

        // Owner challenge CANNOT be completed by a paired device
        const ownerCh = svc!.stepUp.mintRegistrationChallenge({
          principalId: 'owner',
          rpId: 'daemon.example.test',
          label: 'Owner Key',
        });
        const attOwner = makeAttestation(ownerCh.challenge, 'daemon.example.test', 'https://daemon.example.test', 'cred-owner', 0x45);
        expect(() => svc!.stepUp.completeRegistration({
          challenge: ownerCh.challenge,
          expectedOrigin: 'https://daemon.example.test',
          callerPrincipalId: 'dev_B',
          registration: {
            clientDataJSONBase64Url: attOwner.clientDataJSONBase64Url,
            attestationObjectBase64Url: attOwner.attestationObjectBase64Url,
          },
        })).toThrow(/Forbidden/i);

        // RPC policy enforcement: mismatched rpId & untrusted expectedOrigin & UV=false for non-owner all refused!
        currentCaller = { kind: 'device', deviceId: 'dev_A' };
        await expect(rpcs.get('stepup.registration.begin')!.handler({
          principalId: 'dev_A',
          rpId: 'evil.example',
          label: 'Evil RP',
        })).rejects.toThrow(/WebAuthn policy/i);

        await expect(rpcs.get('stepup.registration.complete')!.handler({
          challenge: offeredCh.challenge,
          expectedOrigin: 'https://evil.example',
          clientDataJSONBase64Url: attA.clientDataJSONBase64Url,
          attestationObjectBase64Url: attA.attestationObjectBase64Url,
        })).rejects.toThrow(/WebAuthn policy/i);

        // Non-owner cannot bypass UV by passing requireUserVerification: false
        currentCaller = { kind: 'device', deviceId: 'dev_B' };
        const uvCh = await rpcs.get('stepup.registration.begin')!.handler({
          principalId: 'dev_B',
          label: 'UV Required Key',
        }) as { challenge: string; rpId: string };
        expect(uvCh.rpId).toBe('daemon.example.test');
        const attNoUv = makeAttestation(uvCh.challenge, 'daemon.example.test', 'https://daemon.example.test', 'cred-no-uv', 0x41); // UP | AT (NO UV!)
        await expect(rpcs.get('stepup.registration.complete')!.handler({
          challenge: uvCh.challenge,
          clientDataJSONBase64Url: attNoUv.clientDataJSONBase64Url,
          attestationObjectBase64Url: attNoUv.attestationObjectBase64Url,
          requireUserVerification: false,
        })).rejects.toThrow(/user-not-verified|user verified/i);

        // Rightful dev_A completes offeredCh using server policy origin (omitting expectedOrigin!)
        currentCaller = { kind: 'device', deviceId: 'dev_A' };
        const completedA = await rpcs.get('stepup.registration.complete')!.handler({
          challenge: offeredCh.challenge,
          clientDataJSONBase64Url: attA.clientDataJSONBase64Url,
          attestationObjectBase64Url: attA.attestationObjectBase64Url,
        }) as { credentialId: string };
        expect(completedA.credentialId).toBe(attA.credentialIdBase64Url);

        // [P2-4] Last active owner passkey removal refused while isStepUpRequired() === true
        // (paired device passkeys can still be revoked without locking out the owner)
        const completedOwner = svc!.stepUp.completeRegistration({
          challenge: ownerCh.challenge,
          expectedOrigin: 'https://daemon.example.test',
          registration: {
            clientDataJSONBase64Url: attOwner.clientDataJSONBase64Url,
            attestationObjectBase64Url: attOwner.attestationObjectBase64Url,
          },
        });
        currentCaller = { kind: 'owner' };
        stepUpRequired = true;
        await expect(rpcs.get('stepup.credentials.remove')!.handler({
          credentialId: completedOwner.credentialId,
        })).rejects.toThrow(/last active passkey/i);
        expect(svc!.stepUp.listCredentials(false).length).toBe(2);

        // Revoking a paired device passkey succeeds even while step-up is enabled
        expect(svc!.stepUp.removeCredential(completedA.credentialId)).toBe(true);
        expect(svc!.stepUp.listCredentials(false).length).toBe(1);

        // Adding a 2nd owner passkey allows removing the 1st, then blocks removing the remaining 2nd!
        const ownerCh2 = svc!.stepUp.mintRegistrationChallenge({
          principalId: 'owner',
          rpId: 'daemon.example.test',
          label: 'Owner Backup Key',
        });
        const attOwner2 = makeAttestation(ownerCh2.challenge, 'daemon.example.test', 'https://daemon.example.test', 'cred-owner-2', 0x45);
        const completedOwner2 = svc!.stepUp.completeRegistration({
          challenge: ownerCh2.challenge,
          expectedOrigin: 'https://daemon.example.test',
          registration: {
            clientDataJSONBase64Url: attOwner2.clientDataJSONBase64Url,
            attestationObjectBase64Url: attOwner2.attestationObjectBase64Url,
          },
        });
        expect(svc!.stepUp.removeCredential(completedOwner.credentialId)).toBe(true);
        expect(() => svc!.stepUp.removeCredential(completedOwner2.credentialId)).toThrow(/last active passkey/i);

        // Disabling step-up allows removing the last owner passkey cleanly
        stepUpRequired = false;
        expect(svc!.stepUp.removeCredential(completedOwner2.credentialId)).toBe(true);
        expect(svc!.stepUp.listCredentials(false).length).toBe(0);
      } finally {
        await mod.dispose?.();
        db.close();
      }
    }

    // 4. [P1-5] SSRF DNS-resolution check for non-loopback hostnames even when allowLoopback: true
    {
      expect(isLoopbackRelayHost('127.0.0.1')).toBe(true);
      expect(isLoopbackRelayHost('localhost')).toBe(true);
      expect(isLoopbackRelayHost('::1')).toBe(true);
      expect(isLoopbackRelayHost('[::1]')).toBe(true);
      expect(isLoopbackRelayHost('rebind.example.test')).toBe(false);

      await expect(
        connectRelayWebSocket('wss://rebind.example.test/ws', {
          allowLoopback: true,
          dnsLookupFn: async () => [{ address: '169.254.169.254' }],
        }),
      ).rejects.toThrow(/restricted|metadata|private/i);

      let openCalls = 0;
      const rebindCtrl = new RelayReachabilityController({
        config: { enabled: true, url: 'wss://rebind.example.test/ws' },
        featureFlagEnabled: true,
        allowLoopback: true,
        dnsLookupFn: async () => [{ address: '10.0.0.1' }],
        identityStore: new RelayIdentityStore(memorySecrets()),
        openSocket: async () => {
          openCalls += 1;
          return createMemoryRelaySocketPair().left;
        },
        dispatchLocalRequest: async () => ({ status: 200, headers: {} }),
      });
      await expect(rebindCtrl.start()).rejects.toThrow(/restricted|private/i);
      expect(openCalls).toBe(0);
      rebindCtrl.dispose();
    }

    // 5. [P3-1] RelaySecureChannel.seal() serialization & post-encrypt sendCounter increment
    {
      const { identity: daemonId } = await generateRelayIdentity();
      const pending = await initiateRelayHandshake(daemonId.rendezvousId, daemonId.rawPublicKey);
      const { message2, channel: daemonCh } = await respondRelayHandshake(daemonId, pending.message1);
      const clientCh = await completeRelayHandshake(pending, message2);

      const sealedAll = await Promise.all(
        Array.from({ length: 16 }, (_, i) => clientCh.seal(new TextEncoder().encode(`msg-${i}`))),
      );
      expect(clientCh.sendCount).toBe(16n);
      for (let i = 0; i < sealedAll.length; i += 1) {
        const rec = sealedAll[i]!;
        const counter = new DataView(rec.buffer, rec.byteOffset, 8).getBigUint64(0, false);
        expect(counter).toBe(BigInt(i));
        const opened = await daemonCh.open(rec);
        expect(new TextDecoder().decode(opened)).toBe(`msg-${i}`);
      }

      // Failed seal (missing ChaCha20 raw key) MUST NOT increment sendCounter!
      const brokenCh = new RelaySecureChannel(
        'client',
        (clientCh as unknown as { sendKey: CryptoKey }).sendKey,
        (clientCh as unknown as { recvKey: CryptoKey }).recvKey,
        clientCh.transcriptHash,
        { cipherSuite: 'chacha20-poly1305' },
      );
      await expect(brokenCh.seal(new Uint8Array([1, 2, 3]))).rejects.toThrow(/Missing 32-byte raw send key/);
      expect(brokenCh.sendCount).toBe(0n);
      clientCh.close();
      daemonCh.close();
    }

    // 6. [P3-2] Web Push p256dh P-256 curve validation + strict base64url + RFC 8292 isValidVapidSubject
    {
      const db = new Database(':memory:');
      const svc = new RemoteAccessService(db);
      try {
        const pairCode = svc.createPairingCode({});
        const redeemed = svc.redeemPairingCode({
          code: pairCode.code,
          deviceName: 'PushPhone',
          principalId: 'owner',
        });

        const validEcdh = createECDH('prime256v1');
        validEcdh.generateKeys();
        const validP256 = validEcdh.getPublicKey().toString('base64url');
        const validAuth = Buffer.alloc(16, 0xab).toString('base64url');

        // Off-curve 65-byte point starting with 0x04 MUST be rejected!
        const offCurve = new Uint8Array(65);
        offCurve[0] = 0x04;
        offCurve.fill(1, 1, 33);
        offCurve.fill(2, 33, 65);
        const offCurveB64 = base64UrlEncode(offCurve);
        expect(() => svc.registerPushSubscription({
          deviceId: redeemed.device.id,
          endpoint: 'https://push.example.test/off-curve',
          p256dh: offCurveB64,
          auth: validAuth,
        })).toThrow(/P-256 curve/i);
        expect(() => encryptWebPushPayload({
          plaintext: 'hi',
          clientPublicKeyBase64Url: offCurveB64,
          authSecretBase64Url: validAuth,
        })).toThrow(/P-256 curve/i);

        // Non-base64url characters MUST be rejected!
        expect(() => svc.registerPushSubscription({
          deviceId: redeemed.device.id,
          endpoint: 'https://push.example.test/bad-b64',
          p256dh: `${validP256.slice(0, -1)}!`,
          auth: validAuth,
        })).toThrow(/base64url/i);
        expect(() => encryptWebPushPayload({
          plaintext: 'hi',
          clientPublicKeyBase64Url: validP256,
          authSecretBase64Url: `${validAuth.slice(0, -1)}+`,
        })).toThrow(/base64url/i);

        // Valid P-256 point + strict base64url succeeds!
        const sub = svc.registerPushSubscription({
          deviceId: redeemed.device.id,
          endpoint: 'https://push.example.test/valid',
          p256dh: validP256,
          auth: validAuth,
        });
        expect(sub.endpoint).toBe('https://push.example.test/valid');
        const enc = encryptWebPushPayload({
          plaintext: 'hello',
          clientPublicKeyBase64Url: validP256,
          authSecretBase64Url: validAuth,
        });
        expect(enc.ciphertext.byteLength).toBeGreaterThan(86);

        // RFC 8292 isValidVapidSubject + signVapidJwt enforcement
        expect(isValidVapidSubject(DEFAULT_VAPID_SUBJECT)).toBe(true);
        expect(isValidVapidSubject('mailto:ops@goodvibes.dev')).toBe(true);
        expect(isValidVapidSubject('https://goodvibes.dev/contact')).toBe(true);
        expect(isValidVapidSubject('mailto:ops@localhost')).toBe(false);
        expect(isValidVapidSubject('http://goodvibes.dev')).toBe(false);
        expect(isValidVapidSubject('mailto:ops@goodvibes.dev extra')).toBe(false);
        expect(isValidVapidSubject('')).toBe(false);
        expect(() => signVapidJwt({ audience: 'https://fcm.googleapis.com', subject: 'mailto:ops@localhost' })).toThrow(/VAPID subject/i);
        expect(() => signVapidJwt({ audience: 'https://fcm.googleapis.com', subject: 'http://insecure.example' })).toThrow(/VAPID subject/i);
      } finally {
        svc.dispose();
        db.close();
      }
    }

    // 7. [P3-3] DaemonStreamPump !drainError guard prevents infinite retry loop when socket sendBinary throws
    {
      const srv = new RelayServer();
      const { identity: daemonId } = await generateRelayIdentity();
      const dPair = createMemoryRelaySocketPair();
      const cPair = createMemoryRelaySocketPair();
      srv.attach(dPair.right);
      srv.attach(cPair.right);

      let sendBinaryCallsAfterStreamOpen = 0;
      let throwOnNextStreamBinary = false;
      const origSendBin = dPair.left.sendBinary.bind(dPair.left);
      const flakyDaemonSocket: typeof dPair.left = {
        ...dPair.left,
        sendBinary(bytes: Uint8Array) {
          if (throwOnNextStreamBinary) {
            sendBinaryCallsAfterStreamOpen += 1;
            throw new Error('simulated socket write failure');
          }
          origSendBin(bytes);
        },
      };

      const reg = new RelayDaemonRegistration({
        identity: daemonId,
        dispatchLocalRequest: async () => ({
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          stream: (async function* () {
            throwOnNextStreamBinary = true;
            for (let i = 0; i < 5; i += 1) {
              yield new TextEncoder().encode(`chunk-${i}`);
            }
          })(),
        }),
      });
      reg.connectSocket(flakyDaemonSocket);
      expect(await reg.waitUntilState('registered')).toBe('registered');

      const client = new RelayTunnelClient(cPair.left, {
        rendezvousId: daemonId.rendezvousId,
        daemonStaticPub: daemonId.rawPublicKey,
      });
      await client.connect();
      await expect(client.request({ method: 'GET', path: '/api/events' })).rejects.toThrow();
      // Without !drainError guard, sendBinary would spin infinitely; with guard it stops bounded (<= 2 calls)
      expect(sendBinaryCallsAfterStreamOpen).toBeLessThanOrEqual(2);
      client.close();
      reg.stop();
    }
  });

  test('ECDSA oracle, duplicate pipe/connected, registration/connect timeouts, request cleanup, silent-socket DoS, push errors & active device lookup, reconcile & control frame validation', async () => {
    // 1. [P1-2] RelayDaemonRegistration ECDSA signing oracle + malformed pipeId + duplicate pipe-open + RelayTunnelClient duplicate connected
    {
      const { identity: daemonId } = await generateRelayIdentity();
      // 1a. Reject post-registration challenge (no 2nd signature!) and back-to-back challenge
      const p1 = createMemoryRelaySocketPair();
      const sentFrames: string[] = [];
      const closeInfo: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }> = [];
      p1.right.onText((t) => sentFrames.push(t));
      p1.right.onClose((code, reason) => { closeInfo.push({ code, reason }); });

      const reg = new RelayDaemonRegistration({
        identity: daemonId,
        dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
      });
      reg.connectSocket(p1.left);
      expect(sentFrames.length).toBe(1);
      expect(JSON.parse(sentFrames[0]!).type).toBe('register');

      // Send first valid challenge -> waits for async ECDSA prove
      const proveReceived = new Promise<void>((resolve) => {
        p1.right.onText((t) => {
          if (JSON.parse(t).type === 'prove') resolve();
        });
      });
      p1.right.sendText(JSON.stringify({ type: 'challenge', nonce: 'nonce-legit-1' }));
      await proveReceived;
      expect(sentFrames.filter((f) => JSON.parse(f).type === 'prove').length).toBe(1);

      // Complete registration
      p1.right.sendText(JSON.stringify({ type: 'registered', rid: daemonId.rendezvousId, replaced: false }));
      expect(reg.getStatus().state).toBe('registered');

      // Malicious relay sends unexpected post-registration challenge -> MUST NOT sign a second prove & MUST close socket!
      p1.right.sendText(JSON.stringify({ type: 'challenge', nonce: 'nonce-oracle-attack' }));
      await Promise.resolve();
      await Promise.resolve();
      expect(sentFrames.filter((f) => JSON.parse(f).type === 'prove').length).toBe(1);
      expect(closeInfo[0]).toEqual({ code: 1002, reason: 'unexpected-challenge' });
      reg.stop();

      // 1b. Two simultaneous challenges while connecting -> only 1 prove, 2nd closes socket
      const p1b = createMemoryRelaySocketPair();
      const sent1b: string[] = [];
      const close1b: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }> = [];
      p1b.right.onText((t) => sent1b.push(t));
      p1b.right.onClose((code, reason) => { close1b.push({ code, reason }); });
      const reg1b = new RelayDaemonRegistration({
        identity: daemonId,
        dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
      });
      reg1b.connectSocket(p1b.left);
      p1b.right.sendText(JSON.stringify({ type: 'challenge', nonce: 'nonce-a' }));
      p1b.right.sendText(JSON.stringify({ type: 'challenge', nonce: 'nonce-b' }));
      await Promise.resolve();
      await Promise.resolve();
      expect(close1b[0]).toEqual({ code: 1002, reason: 'unexpected-challenge' });
      expect(sent1b.filter((f) => JSON.parse(f).type === 'prove').length).toBe(0);
      reg1b.stop();

      // 1c. Reject malformed pipeId on pipe-open
      const p2 = createMemoryRelaySocketPair();
      const close2: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }> = [];
      p2.right.onClose((code, reason) => { close2.push({ code, reason }); });
      const p2Prove = new Promise<void>((resolve) => {
        p2.right.onText((t) => {
          if (JSON.parse(t).type === 'prove') resolve();
        });
      });
      const reg2 = new RelayDaemonRegistration({
        identity: daemonId,
        dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
      });
      reg2.connectSocket(p2.left);
      p2.right.sendText(JSON.stringify({ type: 'challenge', nonce: 'nonce-p2' }));
      await p2Prove;
      p2.right.sendText(JSON.stringify({ type: 'registered', rid: daemonId.rendezvousId, replaced: false }));
      expect(reg2.getStatus().state).toBe('registered');
      p2.right.sendText(JSON.stringify({ type: 'pipe-open', pipeId: 'not-valid-32-hex!' }));
      expect(close2[0]).toEqual({ code: 1002, reason: 'invalid-pipe-id' });
      expect(reg2.getStatus().activePipes).toBe(0);
      reg2.stop();

      // 1d. Duplicate pipe-open cleanly closes prior pipe (aborts in-flight AbortSignal, closes channel, no leak!)
      const p3 = createMemoryRelaySocketPair();
      const p3Prove = new Promise<void>((resolve) => {
        p3.right.onText((t) => {
          if (JSON.parse(t).type === 'prove') resolve();
        });
      });
      let inFlightAborted = false;
      let resolveReqStarted!: () => void;
      const reqStarted = new Promise<void>((r) => { resolveReqStarted = r; });
      const reg3 = new RelayDaemonRegistration({
        identity: daemonId,
        dispatchLocalRequest: async (req) => {
          resolveReqStarted();
          return new Promise((_resolve, reject) => {
            req.signal.addEventListener('abort', () => {
              inFlightAborted = true;
              reject(new Error('aborted'));
            }, { once: true });
          });
        },
      });
      reg3.connectSocket(p3.left);
      p3.right.sendText(JSON.stringify({ type: 'challenge', nonce: 'nonce-p3' }));
      await p3Prove;
      p3.right.sendText(JSON.stringify({ type: 'registered', rid: daemonId.rendezvousId, replaced: false }));
      const dupPipeId = '0123456789abcdef0123456789abcdef';
      p3.right.sendText(JSON.stringify({ type: 'pipe-open', pipeId: dupPipeId }));
      expect(reg3.getStatus().activePipes).toBe(1);

      const pendingHs = await initiateRelayHandshake(daemonId.rendezvousId, daemonId.rawPublicKey);
      const msg2Promise = new Promise<Uint8Array>((resolve) => {
        p3.right.onBinary((b) => {
          const decoded = decodeDaemonPipeFrame(b);
          if (decoded.pipeId === dupPipeId) resolve(decoded.payload);
        });
      });
      p3.right.sendBinary(encodeDaemonPipeFrame(dupPipeId, pendingHs.message1));
      const msg2 = await msg2Promise;
      const clientChan = await completeRelayHandshake(pendingHs, msg2);
      const sealedReq = await clientChan.seal(encodeTunnelMessage({
        kind: 'request',
        id: 'dup-req-1',
        method: 'GET',
        path: '/api/slow',
        headers: {},
      }));
      p3.right.sendBinary(encodeDaemonPipeFrame(dupPipeId, sealedReq));
      await reqStarted;
      expect(inFlightAborted).toBe(false);

      // Sending duplicate pipe-open MUST abort prior in-flight request and keep activePipes === 1
      p3.right.sendText(JSON.stringify({ type: 'pipe-open', pipeId: dupPipeId }));
      expect(inFlightAborted).toBe(true);
      expect(reg3.getStatus().activePipes).toBe(1);
      clientChan.close();
      reg3.stop();

      // 1e. Sibling: RelayTunnelClient rejects duplicate `connected` frame cleanly
      const pc = createMemoryRelaySocketPair();
      const clientClose: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }> = [];
      pc.right.onClose((code, reason) => { clientClose.push({ code, reason }); });
      const tunnelClient = new RelayTunnelClient(pc.left, {
        rendezvousId: daemonId.rendezvousId,
        daemonStaticPub: daemonId.rawPublicKey,
      });
      const connectP = tunnelClient.connect();
      pc.right.sendText(JSON.stringify({ type: 'connected', rid: daemonId.rendezvousId, pipeId: dupPipeId }));
      pc.right.sendText(JSON.stringify({ type: 'connected', rid: daemonId.rendezvousId, pipeId: 'fedcba9876543210fedcba9876543210' }));
      await expect(connectP).rejects.toThrow(/duplicate relay connected/i);
      expect(clientClose[0]).toEqual({ code: 1002, reason: 'unexpected-connected' });
    }

    // 2. [P2-1] RelayReachabilityController registration deadline timeout + connectRelayWebSocket connectTimeoutMs
    {
      const db = new Database(':memory:');
      const svc = new RemoteAccessService(db, undefined, undefined, { secretStore: memorySecrets() });
      const timeouts: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = [];
      let nextTimerId = 1;
      const fakeScheduler: RelayReachabilityScheduler = {
        setTimeout(fn, ms) {
          const entry = { id: nextTimerId++, fn, ms, cleared: false };
          timeouts.push(entry);
          return entry;
        },
        clearTimeout(handle) {
          const entry = handle as { cleared: boolean };
          if (entry) entry.cleared = true;
        },
        setInterval() {
          return { id: nextTimerId++ };
        },
        clearInterval() {},
      };

      let openCount = 0;
      const ctrl = new RelayReachabilityController({
        config: () => ({ enabled: true, url: 'ws://127.0.0.1:19999/ws' }),
        featureFlagEnabled: true,
        identityStore: svc.relayIdentity,
        allowLoopback: true,
        scheduler: fakeScheduler,
        registrationTimeoutMs: 5_000,
        reconnectBaseDelayMs: 1_000,
        openSocket: async () => {
          openCount += 1;
          // Silent relay socket: never sends challenge or registered!
          return createMemoryRelaySocketPair().left;
        },
        dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
      });
      try {
        await ctrl.start();
        expect(openCount).toBe(1);
        expect(ctrl.status).toBe('connecting');
        const regTimer = timeouts.find((t) => !t.cleared && t.ms === 5_000);
        expect(regTimer).toBeDefined();

        // Fire registration deadline timer -> drops connection & arms exponential backoff reconnect!
        regTimer!.fn();
        expect(ctrl.status).toBe('reconnecting');
        expect(ctrl.lastError).toContain('timed out');
        const reconnectTimer = timeouts.find((t) => !t.cleared && t.ms === 1_000);
        expect(reconnectTimer).toBeDefined();

        // Fire reconnect timer -> opens 2nd socket automatically!
        reconnectTimer!.fn();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(openCount).toBe(2);
      } finally {
        ctrl.dispose();
        svc.dispose();
        db.close();
      }

      // connectRelayWebSocket connectTimeoutMs against silent TCP server that never responds to HTTP upgrade
      const hangingServer = Bun.listen({
        hostname: '127.0.0.1',
        port: 0,
        socket: {
          data() {},
        },
      });
      try {
        await expect(
          connectRelayWebSocket(`ws://127.0.0.1:${hangingServer.port}/ws`, {
            allowLoopback: true,
            connectTimeoutMs: 50,
          }),
        ).rejects.toThrow(/timed out/i);
      } finally {
        hangingServer.stop(true);
      }
    }

    // 3. [P2-2] RelayTunnelClient.request() cleans up pendingRequests on send failure with zero UnhandledPromiseRejection + sibling ping/sendPing
    {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
      process.on('unhandledRejection', onUnhandled);
      try {
        const srv = new RelayServer();
        const { identity: daemonId } = await generateRelayIdentity();
        const dPair = createMemoryRelaySocketPair();
        const cPair = createMemoryRelaySocketPair();
        srv.attach(dPair.right);
        srv.attach(cPair.right);

        const reg = new RelayDaemonRegistration({
          identity: daemonId,
          dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
        });
        reg.connectSocket(dPair.left);
        expect(await reg.waitUntilState('registered')).toBe('registered');

        let failNextSendBinary = false;
        let failNextSendText = false;
        const origSendBin = cPair.left.sendBinary.bind(cPair.left);
        const origSendText = cPair.left.sendText.bind(cPair.left);
        const flakyClientSocket: typeof cPair.left = {
          ...cPair.left,
          sendBinary(bytes) {
            if (failNextSendBinary) {
              failNextSendBinary = false;
              throw new Error('simulated-send-fail');
            }
            origSendBin(bytes);
          },
          sendText(data) {
            if (failNextSendText) {
              failNextSendText = false;
              throw new Error('simulated-ping-send-fail');
            }
            origSendText(data);
          },
        };

        const client = new RelayTunnelClient(flakyClientSocket, {
          rendezvousId: daemonId.rendezvousId,
          daemonStaticPub: daemonId.rawPublicKey,
        });
        await client.connect();

        // Sibling: ping() cleans up pongWaiters if sendText throws synchronously
        failNextSendText = true;
        await expect(client.ping(777)).rejects.toThrow(/simulated-ping-send-fail/);

        // Trigger sendBinary failure during request() — R10 P2-1 immediately tears down the tunnel
        // so the desynchronized Noise-NK counter is never reused on subsequent requests.
        failNextSendBinary = true;
        await expect(client.request({ id: 'req-fail-1', method: 'GET', path: '/api/health' })).rejects.toThrow(/simulated-send-fail/);
        expect(client.isConnected).toBe(false);

        // Confirm 'req-fail-1' was cleaned up and client is closed (NOT rejected as "Duplicate active tunnel request id")
        await expect(client.request({ id: 'req-fail-1', method: 'GET', path: '/api/health' })).rejects.toThrow(/not connected/i);

        // Closing client must produce ZERO unhandled rejections
        client.close();
        await Promise.resolve();
        await Promise.resolve();
        expect(unhandled.length).toBe(0);

        // Sibling: RelayDaemonRegistration.sendPing() cleans up pongWaiters when sendText throws
        const dpThrow = createMemoryRelaySocketPair();
        let throwDaemonText = false;
        const origDaemonText = dpThrow.left.sendText.bind(dpThrow.left);
        const flakyDaemonSock: typeof dpThrow.left = {
          ...dpThrow.left,
          sendText(data) {
            if (throwDaemonText) {
              throwDaemonText = false;
              throw new Error('simulated-daemon-ping-fail');
            }
            origDaemonText(data);
          },
        };
        const regThrow = new RelayDaemonRegistration({
          identity: daemonId,
          dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
        });
        regThrow.connectSocket(flakyDaemonSock);
        throwDaemonText = true;
        await expect(regThrow.sendPing(888)).rejects.toThrow(/simulated-daemon-ping-fail/);
        regThrow.stop();
        await Promise.resolve();
        expect(unhandled.length).toBe(0);
        reg.stop();
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    }

    // 4. [P2-3] RelayServer prunes stale silent 'unknown' sockets after challengeTtlMs and caps per-IP unauthenticated sockets
    {
      let relayNow = 1_750_000_000_000;
      const srv = new RelayServer({
        maxAttachedSockets: 10,
        maxUnauthenticatedSocketsPerIp: 3,
        challengeTtlMs: 5_000,
        nowFn: () => relayNow,
      });
      const attackerClosed: boolean[] = [false, false, false, false];
      const attackerErrors: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        const pair = createMemoryRelaySocketPair('198.51.100.10');
        const idx = i;
        pair.right.onText((t) => attackerErrors.push(t));
        pair.right.onClose(() => { attackerClosed[idx] = true; });
        srv.attach(pair.left);
      }
      // First 3 attach, 4th from same IP is rejected with rate-limited
      expect(attackerClosed[0]).toBe(false);
      expect(attackerClosed[1]).toBe(false);
      expect(attackerClosed[2]).toBe(false);
      expect(attackerClosed[3]).toBe(true);
      expect(attackerErrors.some((e) => e.includes('"rate-limited"'))).toBe(true);
      expect(srv.stats().attachedSockets).toBe(3);

      // Different IP is NOT DoS'd and attaches cleanly
      let legitClosed = false;
      const legit = createMemoryRelaySocketPair('198.51.100.20');
      legit.right.onClose(() => { legitClosed = true; });
      srv.attach(legit.left);
      expect(legitClosed).toBe(false);
      expect(srv.stats().attachedSockets).toBe(4);

      // Advance clock past challengeTtlMs -> all 4 silent 'unknown' sockets are pruned & closed!
      relayNow += 6_000;
      const fresh = createMemoryRelaySocketPair('198.51.100.30');
      srv.attach(fresh.left);
      expect(attackerClosed[0]).toBe(true);
      expect(attackerClosed[1]).toBe(true);
      expect(attackerClosed[2]).toBe(true);
      expect(legitClosed).toBe(true);
      expect(srv.stats().attachedSockets).toBe(1);
    }

    // 5. [P2-4] RemoteAccessService push non-2xx error reporting, MAX_PUSH_ENDPOINT_LENGTH=2048, active-only listDevices & isDeviceActive past 200+ revoked rows
    {
      const db = new Database(':memory:');
      let nextHttpStatus = 500;
      const svc = new RemoteAccessService(db, undefined, undefined, {
        secretStore: memorySecrets(),
        pushDnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        pushRequestFn: async () => new Response('upstream error', { status: nextHttpStatus }),
      });
      try {
        const offer = svc.createPairingCode({});
        const activeDev = svc.redeemPairingCode({
          code: offer.code,
          deviceName: 'OldActivePhone',
          principalId: 'owner',
        }).device;

        // MAX_PUSH_ENDPOINT_LENGTH = 2048 enforced
        expect(MAX_PUSH_ENDPOINT_LENGTH).toBe(2048);
        const tooLongEndpoint = `https://push.example.test/${'a'.repeat(MAX_PUSH_ENDPOINT_LENGTH)}`;
        expect(() => svc.registerPushSubscription({
          deviceId: activeDev.id,
          endpoint: tooLongEndpoint,
        })).toThrow(/maximum length/i);

        svc.registerPushSubscription({
          deviceId: activeDev.id,
          endpoint: 'https://push.example.test/sub-active',
        });

        // Non-2xx responses (500, 401) MUST throw instead of silently returning { sent: 0 }!
        nextHttpStatus = 500;
        await expect(svc.dispatchPush({
          deviceId: activeDev.id,
          title: 'Test',
          body: 'Server fail',
        })).rejects.toThrow(/HTTP 500/);

        nextHttpStatus = 401;
        await expect(svc.dispatchPush({
          deviceId: activeDev.id,
          title: 'Test',
          body: 'Auth fail',
        })).rejects.toThrow(/HTTP 401/);

        // 201 succeeds
        nextHttpStatus = 201;
        expect(await svc.dispatchPush({
          deviceId: activeDev.id,
          title: 'Test',
          body: 'Delivered',
        })).toEqual({ sent: 1 });

        // Insert 210 newer REVOKED devices so naive listDevices(200) would miss activeDev!
        const insertRevoked = db.query(
          'INSERT INTO mod_paired_devices (id, name, principal_id, scopes_json, token_hash, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        const baseTs = Date.now() + 10_000;
        for (let i = 0; i < 210; i += 1) {
          insertRevoked.run(`dev_revoked_${i}`, `Revoked ${i}`, 'owner', '["read"]', 'deadbeef', baseTs + i, baseTs + i);
        }

        expect(svc.isDeviceActive(activeDev.id)).toBe(true);
        expect(svc.isDeviceActive('dev_revoked_0')).toBe(false);
        expect(svc.isDeviceActive('dev_missing')).toBe(false);

        const activeOnly = svc.listDevices(50, { includeRevoked: false });
        expect(activeOnly.map((d) => d.id)).toEqual([activeDev.id]);

        // dispatchPushToAll MUST find and deliver to activeDev despite 210 newer revoked rows!
        expect(await svc.dispatchPushToAll({ title: 'Ping', body: 'Still reachable' })).toBe(1);
      } finally {
        svc.dispose();
        db.close();
      }
    }

    // 6. [P3-2 & P3-3] RelayReachabilityController.reconcile() clears startFailure when disabled + parseRelayControlFrame strict validation
    {
      const db = new Database(':memory:');
      const svc = new RemoteAccessService(db, undefined, undefined, { secretStore: memorySecrets() });
      let enabled = true;
      const url = 'http://not-wss.example.test/ws'; // permanent validation failure
      let statusChangeCount = 0;
      const ctrl = new RelayReachabilityController({
        config: () => ({ enabled, url }),
        featureFlagEnabled: true,
        identityStore: svc.relayIdentity,
        openSocket: async () => createMemoryRelaySocketPair().left,
        dispatchLocalRequest: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
      });
      ctrl.onStatusChange(() => { statusChangeCount += 1; });
      try {
        await expect(ctrl.start()).rejects.toThrow();
        expect(ctrl.status).toBe('failed');
        expect(ctrl.lastRefusal).not.toBeNull();

        const beforeDisableNotifications = statusChangeCount;
        enabled = false;
        await ctrl.reconcile();
        expect(ctrl.status).toBe('disabled');
        expect(ctrl.lastRefusal).toBeNull();
        expect(statusChangeCount).toBeGreaterThan(beforeDisableNotifications);
      } finally {
        ctrl.dispose();
        svc.dispose();
        db.close();
      }

      // parseRelayControlFrame strict optional field & error code validation
      expect(parseRelayControlFrame(JSON.stringify({ type: 'pipe-close', pipeId: 'a'.repeat(32) }))).not.toBeNull();
      expect(parseRelayControlFrame(JSON.stringify({ type: 'pipe-close', pipeId: 'a'.repeat(32), reason: 'done' }))).not.toBeNull();
      expect(parseRelayControlFrame(JSON.stringify({ type: 'pipe-close', pipeId: 'a'.repeat(32), reason: 123 }))).toBeNull();
      expect(parseRelayControlFrame(JSON.stringify({ type: 'pipe-close', pipeId: 'a'.repeat(32), reason: null }))).toBeNull();

      expect(parseRelayControlFrame(JSON.stringify({ type: 'registered', rid: 'rid_1', replaced: false, maxMessageBytes: 65536 }))).not.toBeNull();
      expect(parseRelayControlFrame(JSON.stringify({ type: 'registered', rid: 'rid_1', replaced: false, maxMessageBytes: 0 }))).toBeNull();
      expect(parseRelayControlFrame(JSON.stringify({ type: 'registered', rid: 'rid_1', replaced: false, maxMessageBytes: -5 }))).toBeNull();
      expect(parseRelayControlFrame(JSON.stringify({ type: 'registered', rid: 'rid_1', replaced: false, maxMessageBytes: '4096' }))).toBeNull();

      expect(parseRelayControlFrame(JSON.stringify({ type: 'connected', rid: 'rid_1', pipeId: 'a'.repeat(32), maxMessageBytes: 65536 }))).not.toBeNull();
      expect(parseRelayControlFrame(JSON.stringify({ type: 'connected', rid: 'rid_1', pipeId: 'a'.repeat(32), maxMessageBytes: 0 }))).toBeNull();
      expect(parseRelayControlFrame(JSON.stringify({ type: 'connected', rid: 'rid_1', pipeId: 'a'.repeat(32), maxMessageBytes: null }))).toBeNull();

      expect(parseRelayControlFrame(JSON.stringify({ type: 'error', code: 'bad-frame', message: 'oops' }))).not.toBeNull();
      expect(parseRelayControlFrame(JSON.stringify({ type: 'error', code: 'unknown-code', message: 'oops' }))).toBeNull();
      expect(parseRelayControlFrame(JSON.stringify({ type: 'error', code: 'constructor', message: 'oops' }))).toBeNull();
      expect(parseRelayControlFrame(JSON.stringify({ type: 'error', code: 'toString', message: 'oops' }))).toBeNull();
      expect(parseRelayControlFrame(JSON.stringify({ type: 'error', code: 'bad-frame', message: 42 }))).toBeNull();
    }
  });

  test('wrapDispatchWithStepUp canonicalize-first exact POST /api/pair/redeem exemption admits active pair_* relay codes and rejects smuggling, other routes/methods, and non-pairing codes', async () => {
    let now = 1_700_000_000_000;
    const db = new Database(':memory:');
    const svc = new RemoteAccessService(db, () => now, undefined, { secretStore: memorySecrets() });
    try {
      const offer = svc.createPairingCode({ ttlMs: 60_000, scopes: ['session:read', 'session:write'] });
      const pairingRelayCode = svc.relayCodes.mint({ deviceId: offer.id, name: 'Cold Pair Handoff' });
      const revokedPairOffer = svc.createPairingCode({ ttlMs: 60_000, scopes: ['session:read'] });
      const revokedPairRelay = svc.relayCodes.mint({ deviceId: revokedPairOffer.id, name: 'Revoked Pair' });
      svc.relayCodes.revoke(revokedPairRelay.record.id);
      const deviceRelayCode = svc.relayCodes.mint({ deviceId: 'dev_existing1', name: 'Paired Laptop' });

      expect(svc.relayCodes.isPairingCodeActive(pairingRelayCode.code)).toBe(true);
      expect(svc.relayCodes.isPairingCodeActive(revokedPairRelay.code)).toBe(false);
      expect(svc.relayCodes.isPairingCodeActive(deviceRelayCode.code)).toBe(false);

      const dispatched: Array<{ readonly method: string; readonly path: string }> = [];
      let principalCalls = 0;
      const wrapped = wrapDispatchWithStepUp(
        async (req) => {
          dispatched.push({ method: req.method, path: req.path });
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: new TextEncoder().encode(JSON.stringify({ ok: true })),
          };
        },
        {
          relayEnabled: () => true,
          requireStepUp: () => true,
          rendezvousId: () => 'rid_pair_exempt',
          relayCodeAdmits: (c) => Boolean(c && svc.relayCodes.isCodeActive(c)),
          expectedOrigin: () => 'https://goodvibes.example.test',
          expectedRpId: () => 'goodvibes.example.test',
        },
        svc.stepUp,
        {
          methodFacts: () => null,
          principalId: () => {
            principalCalls += 1;
            return null;
          },
          isPairingRelayCode: (c) => svc.relayCodes.isPairingCodeActive(c),
        },
      );

      // 1. Unauthenticated POST /api/pair/redeem with active pair_* relay code passes straight to inner dispatch
      const allowedRes = await wrapped({
        method: 'POST',
        path: '/api/pair/redeem',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: pairingRelayCode.code,
          'content-type': 'application/json',
        },
        body: new TextEncoder().encode(JSON.stringify({ code: offer.code, deviceName: 'Cold Phone', principalId: 'client-1' })),
        signal: new AbortController().signal,
      });
      expect(allowedRes.status).toBe(200);
      expect(dispatched).toEqual([{ method: 'POST', path: '/api/pair/redeem' }]);
      expect(principalCalls).toBe(0);

      // 2. Wrong method, path-smuggling variants, and non-pairing endpoints MUST all be rejected with 401 UNAUTHENTICATED
      const unauthCases: readonly { readonly method: string; readonly path: string; readonly label: string }[] = [
        { method: 'GET', path: '/api/pair/redeem', label: 'GET /api/pair/redeem' },
        { method: 'POST', path: '//api/pair/redeem', label: 'POST //api/pair/redeem' },
        { method: 'POST', path: '/api/pair/../rpc', label: 'POST /api/pair/../rpc' },
        { method: 'POST', path: '/api/pair/redeem/extra', label: 'POST /api/pair/redeem/extra' },
        { method: 'POST', path: '/api/rpc', label: 'POST /api/rpc' },
      ];
      for (const tc of unauthCases) {
        const res = await wrapped({
          method: tc.method,
          path: tc.path,
          headers: {
            [RELAY_VIA_HEADER]: '1',
            [RELAY_CODE_HEADER]: pairingRelayCode.code,
          },
          signal: new AbortController().signal,
        });
        expect(res.status, tc.label).toBe(401);
        expect(JSON.parse(new TextDecoder().decode(res.body)).code, tc.label).toBe('UNAUTHENTICATED');
      }

      // 3. Control chars / backslashes are rejected with 400 MALFORMED_PATH before principalId
      for (const badPath of ['/api/pair/redeem\r\n', '/api\\pair/redeem']) {
        const res = await wrapped({
          method: 'POST',
          path: badPath,
          headers: {
            [RELAY_VIA_HEADER]: '1',
            [RELAY_CODE_HEADER]: pairingRelayCode.code,
          },
          signal: new AbortController().signal,
        });
        expect(res.status).toBe(400);
        expect(JSON.parse(new TextDecoder().decode(res.body)).code).toBe('MALFORMED_PATH');
      }

      // 4. Missing relay code -> 401 RELAY_CODE_REVOKED
      const missingCodeRes = await wrapped({
        method: 'POST',
        path: '/api/pair/redeem',
        headers: { [RELAY_VIA_HEADER]: '1' },
        signal: new AbortController().signal,
      });
      expect(missingCodeRes.status).toBe(401);
      expect(JSON.parse(new TextDecoder().decode(missingCodeRes.body)).code).toBe('RELAY_CODE_REVOKED');

      // 5. Revoked pairing relay code -> 401 RELAY_CODE_REVOKED
      const revokedCodeRes = await wrapped({
        method: 'POST',
        path: '/api/pair/redeem',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: revokedPairRelay.code,
        },
        signal: new AbortController().signal,
      });
      expect(revokedCodeRes.status).toBe(401);
      expect(JSON.parse(new TextDecoder().decode(revokedCodeRes.body)).code).toBe('RELAY_CODE_REVOKED');

      // 6. Duplicate case-variant X-GoodVibes-Relay-Code header -> 400 DUPLICATE_SECURITY_HEADER
      const dupHeaderRes = await wrapped({
        method: 'POST',
        path: '/api/pair/redeem',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          'X-GoodVibes-Relay-Code': pairingRelayCode.code,
          'x-goodvibes-relay-code': pairingRelayCode.code,
        },
        signal: new AbortController().signal,
      });
      expect(dupHeaderRes.status).toBe(400);
      expect(JSON.parse(new TextDecoder().decode(dupHeaderRes.body)).code).toBe('DUPLICATE_SECURITY_HEADER');

      // 7. Non-pair_* paired device relay code MUST NOT bypass principalId on POST /api/pair/redeem
      const deviceCodeRes = await wrapped({
        method: 'POST',
        path: '/api/pair/redeem',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: deviceRelayCode.code,
        },
        signal: new AbortController().signal,
      });
      expect(deviceCodeRes.status).toBe(401);
      expect(JSON.parse(new TextDecoder().decode(deviceCodeRes.body)).code).toBe('UNAUTHENTICATED');

      // 8. Once redeemed, the pair_* relay code is re-bound to dev_* and can no longer bypass principalId
      svc.redeemPairingCode({ code: offer.code, deviceName: 'Cold Phone', principalId: 'client-1' });
      expect(svc.relayCodes.isCodeActive(pairingRelayCode.code)).toBe(true);
      expect(svc.relayCodes.isPairingCodeActive(pairingRelayCode.code)).toBe(false);
      const postRedeemRes = await wrapped({
        method: 'POST',
        path: '/api/pair/redeem',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: pairingRelayCode.code,
        },
        signal: new AbortController().signal,
      });
      expect(postRedeemRes.status).toBe(401);
      expect(JSON.parse(new TextDecoder().decode(postRedeemRes.body)).code).toBe('UNAUTHENTICATED');

      // 9. Expired unredeemed pairing relay code is auto-revoked -> 401 RELAY_CODE_REVOKED
      const expiringOffer = svc.createPairingCode({ ttlMs: 30_000, scopes: ['session:read'] });
      const expiringRelay = svc.relayCodes.mint({ deviceId: expiringOffer.id, name: 'Expiring Pair' });
      now += 31_000;
      const expiredRes = await wrapped({
        method: 'POST',
        path: '/api/pair/redeem',
        headers: {
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: expiringRelay.code,
        },
        signal: new AbortController().signal,
      });
      expect(expiredRes.status).toBe(401);
      expect(JSON.parse(new TextDecoder().decode(expiredRes.body)).code).toBe('RELAY_CODE_REVOKED');

      // Inner dispatch was ONLY ever called once (for case 1)
      expect(dispatched.length).toBe(1);
    } finally {
      svc.dispose();
      db.close();
    }
  });
});
