import { createPrivateKey, createPublicKey, diffieHellman } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import {
  MAX_RELAY_CODES,
  RELAY_CODE_PREFIX,
  RELAY_PAIRING_PREFIX,
  RELAY_PROTOCOL_VERSION,
  TunnelFragmentJoiner,
  base64UrlDecode,
  base64UrlEncode,
  bytesToHex,
  bytesToPipeId,
  chacha20Poly1305Decrypt,
  chacha20Poly1305Encrypt,
  completeRawX25519RelayHandshake,
  completeRelayHandshake,
  constantTimeEqualHex,
  decodeDaemonPipeFrame,
  decodeRelayPairingPayloadCore,
  decodeTunnelMessage,
  deriveRelayVerificationCode,
  deriveRendezvousId,
  deriveX25519RendezvousId,
  encodeDaemonPipeFrame,
  encodeRelayPairingPayloadCore,
  encodeTunnelMessage,
  fragmentTunnelBytes,
  generateRawX25519KeyPair,
  generateRelayCode,
  hashRelayCode,
  hexToBytes,
  initiateRawX25519RelayHandshake,
  initiateRelayHandshake,
  isValidRelayCodeFormat,
  parseRelayControlFrame,
  pipeIdToBytes,
  respondRawX25519RelayHandshake,
  respondRelayHandshake,
  sha256Bytes,
  signRelayRegisterProof,
  toArrayBuffer,
  verifyRelayRegisterProof,
  x25519ScalarMult,
  x25519SharedSecretRaw,
} from './index.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();

async function generateTestP256Identity() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  if (!jwk.x || !jwk.y || !jwk.d) throw new Error('Expected P-256 JWK fields');
  const cleanPrivate: JsonWebKey = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d, ext: true };
  const [ecdhPrivateKey, ecdsaPrivateKey] = await Promise.all([
    crypto.subtle.importKey('jwk', cleanPrivate, { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']),
    crypto.subtle.importKey('jwk', cleanPrivate, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']),
  ]);
  const rawPublicKey = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  return {
    ecdhPrivateKey,
    ecdsaPrivateKey,
    rawPublicKey,
    publicKeyBase64Url: base64UrlEncode(rawPublicKey),
    rendezvousId: deriveRendezvousId(rawPublicKey),
  };
}

describe('@goodvibes/relay-protocol cryptographic primitives', () => {
  test('pure FIPS 180-4 sha256Bytes matches WebCrypto SHA-256 across boundary lengths', async () => {
    expect(bytesToHex(sha256Bytes(''))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(bytesToHex(sha256Bytes('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

    for (const len of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 128, 255]) {
      const sample = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) sample[i] = (i * 37 + 13) & 0xff;
      const pure = sha256Bytes(sample);
      const web = new Uint8Array(await crypto.subtle.digest('SHA-256', toArrayBuffer(sample)));
      expect(pure).toEqual(web);
    }
  });

  test('pure RFC 7748 X25519 matches test vector, node:crypto diffieHellman, and rejects low-order points', () => {
    // RFC 7748 §6.1 Alice/Bob vector
    const alicePriv = hexToBytes('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
    const aliceExpectedPub = '8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a';
    const bobPriv = hexToBytes('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb');
    const bobExpectedPub = 'de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f';
    const expectedShared = '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742';

    const basepoint = new Uint8Array(32);
    basepoint[0] = 9;
    const alicePub = x25519ScalarMult(alicePriv, basepoint);
    const bobPub = x25519ScalarMult(bobPriv, basepoint);
    expect(bytesToHex(alicePub)).toBe(aliceExpectedPub);
    expect(bytesToHex(bobPub)).toBe(bobExpectedPub);
    expect(bytesToHex(x25519SharedSecretRaw(alicePriv, bobPub))).toBe(expectedShared);
    expect(bytesToHex(x25519SharedSecretRaw(bobPriv, alicePub))).toBe(expectedShared);

    // Interoperate with Node KeyObject X25519
    const pkcs8Prefix = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]);
    const spkiPrefix = new Uint8Array([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00]);
    const nodePriv = createPrivateKey({ key: Buffer.concat([pkcs8Prefix, alicePriv]), format: 'der', type: 'pkcs8' });
    const nodePeer = createPublicKey({ key: Buffer.concat([spkiPrefix, bobPub]), format: 'der', type: 'spki' });
    expect(bytesToHex(new Uint8Array(diffieHellman({ privateKey: nodePriv, publicKey: nodePeer })))).toBe(expectedShared);

    // Reject all-zero low-order peer point
    expect(() => x25519SharedSecretRaw(alicePriv, new Uint8Array(32))).toThrow(/low-order/i);
  });

  test('pure RFC 8439 ChaCha20-Poly1305 matches RFC §2.8.2 test vector and rejects tampered tag/AAD', () => {
    const key = hexToBytes('808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f');
    const nonce = hexToBytes('070000004041424344454647');
    const aad = hexToBytes('50515253c0c1c2c3c4c5c6c7');
    const plaintext = enc.encode("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.");
    const expectedCtHex =
      'd31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d6'
      + '3dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd3b36'
      + '92ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc'
      + '3ff4def08e4b7a9de576d26586cec64b6116';
    const expectedTagHex = '1ae10b594f09e26a7e902ecbd0600691';

    const sealed = chacha20Poly1305Encrypt(key, nonce, plaintext, aad);
    expect(bytesToHex(sealed)).toBe(expectedCtHex + expectedTagHex);
    expect(chacha20Poly1305Decrypt(key, nonce, sealed, aad)).toEqual(plaintext);

    const badTag = new Uint8Array(sealed);
    badTag[badTag.length - 1] = badTag[badTag.length - 1]! ^ 0x01;
    expect(() => chacha20Poly1305Decrypt(key, nonce, badTag, aad)).toThrow(/tag mismatch/i);
    expect(() => chacha20Poly1305Decrypt(key, nonce, sealed, new Uint8Array([1, 2, 3]))).toThrow(/tag mismatch/i);
  });
});

describe('@goodvibes/relay-protocol Noise-NK handshakes, framing, and codes', () => {
  test('completes P-256 Noise-NK handshake with both AES-256-GCM and ChaCha20-Poly1305 and enforces strict ordering', async () => {
    const daemon = await generateTestP256Identity();

    for (const suite of ['aes-256-gcm', 'chacha20-poly1305'] as const) {
      const pending = await initiateRelayHandshake(daemon.rendezvousId, daemon.rawPublicKey, suite);
      const { message2, channel: daemonCh } = await respondRelayHandshake(daemon, pending.message1, suite);
      const clientCh = await completeRelayHandshake(pending, message2);

      expect(clientCh.cipherSuite).toBe(suite);
      expect(daemonCh.cipherSuite).toBe(suite);
      expect(clientCh.transcriptHash).toEqual(daemonCh.transcriptHash);
      expect(clientCh.verificationCode).toEqual(daemonCh.verificationCode);
      expect(clientCh.verificationCode).toEqual(deriveRelayVerificationCode(clientCh.transcriptHash));

      const rec0 = await clientCh.seal(enc.encode('hello-daemon'));
      const rec1 = await clientCh.seal(enc.encode('second-msg'));
      expect(dec.decode(await daemonCh.open(rec0))).toBe('hello-daemon');
      // Replay of rec0 is rejected
      await expect(daemonCh.open(rec0)).rejects.toThrow(/out-of-order|replayed/i);
      expect(dec.decode(await daemonCh.open(rec1))).toBe('second-msg');

      const reply = await daemonCh.seal(enc.encode('hello-client'));
      expect(dec.decode(await clientCh.open(reply))).toBe('hello-client');

      clientCh.close();
      daemonCh.close();
      await expect(clientCh.seal(enc.encode('after-close'))).rejects.toThrow(/closed/i);
    }
  });

  test('completes pure X25519 Noise-NK handshake with both ChaCha20-Poly1305 and AES-256-GCM', async () => {
    const daemonKp = generateRawX25519KeyPair();
    const rid = deriveX25519RendezvousId(daemonKp.rawPublicKey);
    const daemonPort = {
      rendezvousId: rid,
      x25519RawPrivateKey: daemonKp.rawPrivateKey,
      x25519RawPublicKey: daemonKp.rawPublicKey,
    };

    for (const suite of ['chacha20-poly1305', 'aes-256-gcm'] as const) {
      const pending = initiateRawX25519RelayHandshake(rid, daemonKp.rawPublicKey, suite);
      const { message2, channel: daemonCh } = await respondRawX25519RelayHandshake(daemonPort, pending.message1, suite);
      const clientCh = await completeRawX25519RelayHandshake(pending, message2);

      expect(clientCh.transcriptHash).toEqual(daemonCh.transcriptHash);
      expect(clientCh.verificationCode).toEqual(daemonCh.verificationCode);

      const sealed = await clientCh.seal(enc.encode(`x25519-${suite}`));
      expect(dec.decode(await daemonCh.open(sealed))).toBe(`x25519-${suite}`);
      clientCh.close();
      daemonCh.close();
    }
  });

  test('encodes/decodes pipe frames, control frames, ECDSA proofs, pairing payloads, fragments, and relay codes', async () => {
    const daemon = await generateTestP256Identity();
    const sig = await signRelayRegisterProof(daemon, 'nonce_abc');
    expect(await verifyRelayRegisterProof({
      rid: daemon.rendezvousId,
      publicKeyBase64Url: daemon.publicKeyBase64Url,
      nonce: 'nonce_abc',
      signatureBase64Url: sig,
    })).toEqual({ ok: true });
    expect(await verifyRelayRegisterProof({
      rid: daemon.rendezvousId,
      publicKeyBase64Url: daemon.publicKeyBase64Url,
      nonce: 'wrong_nonce',
      signatureBase64Url: sig,
    })).toEqual({ ok: false, code: 'bad-proof' });

    const pipeId = '0123456789abcdef0123456789abcdef';
    expect(bytesToPipeId(pipeIdToBytes(pipeId))).toBe(pipeId);
    const wire = encodeDaemonPipeFrame(pipeId, enc.encode('opaque-ciphertext'));
    const decodedPipe = decodeDaemonPipeFrame(wire);
    expect(decodedPipe.pipeId).toBe(pipeId);
    expect(dec.decode(decodedPipe.payload)).toBe('opaque-ciphertext');

    const parsedCtrl = parseRelayControlFrame(JSON.stringify({ type: 'connect', version: RELAY_PROTOCOL_VERSION, rid: daemon.rendezvousId }));
    expect(parsedCtrl).toEqual({ type: 'connect', version: 1, rid: daemon.rendezvousId });
    expect(parseRelayControlFrame(JSON.stringify({ type: 'unknown' }))).toBeNull();

    const code = generateRelayCode();
    expect(code.startsWith(RELAY_CODE_PREFIX)).toBe(true);
    expect(isValidRelayCodeFormat(code)).toBe(true);
    expect(MAX_RELAY_CODES).toBe(64);
    expect(constantTimeEqualHex(hashRelayCode(code), hashRelayCode(code))).toBe(true);
    expect(constantTimeEqualHex(hashRelayCode(code), hashRelayCode(`${code}x`))).toBe(false);

    const pairing = encodeRelayPairingPayloadCore({
      p: 1,
      u: 'wss://relay.goodvibes.test/ws',
      r: daemon.rendezvousId,
      k: daemon.publicKeyBase64Url,
      c: code,
      l: 'Studio',
    });
    expect(pairing.startsWith(RELAY_PAIRING_PREFIX)).toBe(true);
    expect(decodeRelayPairingPayloadCore(pairing)).toEqual({
      p: 1,
      u: 'wss://relay.goodvibes.test/ws',
      r: daemon.rendezvousId,
      k: daemon.publicKeyBase64Url,
      c: code,
      l: 'Studio',
    });

    const msg = {
      kind: 'response' as const,
      id: 'req_frag_1',
      status: 200,
      headers: { 'content-type': 'text/plain' },
      bodyBase64: base64UrlEncode(enc.encode('A'.repeat(3000))),
    };
    const encoded = encodeTunnelMessage(msg);
    const frags = fragmentTunnelBytes(msg.id, encoded, 1024);
    expect(frags.length).toBeGreaterThan(1);
    const joiner = new TunnelFragmentJoiner();
    let finalMsg = null;
    for (const f of frags) {
      const outcome = joiner.feed(decodeTunnelMessage(encodeTunnelMessage(f)));
      if (outcome.state === 'complete') finalMsg = outcome.message;
    }
    expect(finalMsg).toEqual(msg);
    expect(joiner.pendingCount()).toBe(0);
    expect(joiner.bufferedBytes()).toBe(0);
    expect(base64UrlDecode(base64UrlEncode(enc.encode('ok')))).toEqual(enc.encode('ok'));
  });

  test('control frame parser validates optional keyAgreement and cipherSuite negotiation fields and rejects invalid suites', () => {
    expect(
      parseRelayControlFrame(JSON.stringify({
        type: 'connect',
        version: RELAY_PROTOCOL_VERSION,
        rid: 'rid_test',
        keyAgreement: 'x25519',
        cipherSuite: 'chacha20-poly1305',
      })),
    ).toEqual({
      type: 'connect',
      version: RELAY_PROTOCOL_VERSION,
      rid: 'rid_test',
      keyAgreement: 'x25519',
      cipherSuite: 'chacha20-poly1305',
    });

    expect(
      parseRelayControlFrame(JSON.stringify({
        type: 'pipe-open',
        pipeId: '0123456789abcdef0123456789abcdef',
        keyAgreement: 'p256',
        cipherSuite: 'chacha20-poly1305',
      })),
    ).toEqual({
      type: 'pipe-open',
      pipeId: '0123456789abcdef0123456789abcdef',
      keyAgreement: 'p256',
      cipherSuite: 'chacha20-poly1305',
    });

    expect(
      parseRelayControlFrame(JSON.stringify({
        type: 'connected',
        rid: 'rid_test',
        pipeId: '0123456789abcdef0123456789abcdef',
        keyAgreement: 'x25519',
        cipherSuite: 'aes-256-gcm',
      })),
    ).toEqual({
      type: 'connected',
      rid: 'rid_test',
      pipeId: '0123456789abcdef0123456789abcdef',
      keyAgreement: 'x25519',
      cipherSuite: 'aes-256-gcm',
    });

    // Reject unknown/invalid keyAgreement or cipherSuite values fail-closed
    expect(parseRelayControlFrame(JSON.stringify({ type: 'connect', version: 1, rid: 'rid_test', keyAgreement: 'rsa' }))).toBeNull();
    expect(parseRelayControlFrame(JSON.stringify({ type: 'connect', version: 1, rid: 'rid_test', cipherSuite: 'none' }))).toBeNull();
    expect(parseRelayControlFrame(JSON.stringify({ type: 'pipe-open', pipeId: '0123456789abcdef0123456789abcdef', cipherSuite: 'rc4' }))).toBeNull();
    expect(parseRelayControlFrame(JSON.stringify({ type: 'connected', rid: 'rid_test', pipeId: '0123456789abcdef0123456789abcdef', keyAgreement: 'secp256k1' }))).toBeNull();
  });
});
