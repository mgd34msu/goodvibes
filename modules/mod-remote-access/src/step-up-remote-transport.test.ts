import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { base64UrlEncode } from './relay-crypto.ts';
import {
  encodeStepUpAssertionHeader,
  STEP_UP_ASSERTION_HEADER,
  StepUpService,
} from './step-up-service.ts';

function encodeCoseEd25519(rawPubKey: Uint8Array): string {
  const out = Buffer.concat([
    Buffer.from([0xa4, 0x01, 0x01, 0x03, 0x27, 0x20, 0x06, 0x21, 0x58, rawPubKey.length]),
    Buffer.from(rawPubKey),
  ]);
  return base64UrlEncode(out);
}

describe('StepUpService remoteTransport (non-relay all-remote scope)', () => {
  test('enforces step-up on remoteTransport with transport-accurate refusal message and accepts valid assertion without rendezvousId', async () => {
    const db = new Database(':memory:');
    const svc = new StepUpService(db);
    try {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const spki = publicKey.export({ format: 'der', type: 'spki' });
      const rawPub = spki.subarray(spki.length - 32);
      const credId = 'cred_remote_transport_1';
      svc.registerCredential({
        credentialId: credId,
        publicKeyCoseBase64Url: encodeCoseEd25519(rawPub),
        label: 'Remote Key',
      });

      // Local non-relay, non-remote request does NOT require step-up
      const localDec = await svc.evaluateStepUp({
        viaRelay: false,
        remoteTransport: false,
        mutating: true,
        requireStepUp: true,
        binding: { method: 'POST', path: '/api/rpc/session.create', principalId: 'owner' },
        expectedOrigin: 'http://127.0.0.1:4878',
        expectedRpId: '127.0.0.1',
      });
      expect(localDec.allowed).toBe(true);
      expect(localDec.required).toBe(false);

      // Non-relay remoteTransport requires step-up and reports "remote mutation" (not "relayed mutation")
      const missingDec = await svc.evaluateStepUp({
        viaRelay: false,
        remoteTransport: true,
        mutating: true,
        requireStepUp: true,
        binding: { method: 'POST', path: '/api/rpc/session.create', principalId: 'owner' },
        expectedOrigin: 'https://remote.example.test',
        expectedRpId: 'remote.example.test',
      });
      expect(missingDec.allowed).toBe(false);
      expect(missingDec.required).toBe(true);
      expect(missingDec.refusalCode).toBe('missing-assertion');
      expect(missingDec.reason).toContain(STEP_UP_ASSERTION_HEADER);
      expect(missingDec.reason).toContain('remote mutation');
      expect(missingDec.reason).not.toContain('relayed mutation');

      // Signing a minted challenge without rendezvousId succeeds
      const ch = svc.mintChallenge({
        method: 'POST',
        path: '/api/rpc/session.create',
        principalId: 'owner',
      });
      const clientDataJSON = Buffer.from(JSON.stringify({
        type: 'webauthn.get',
        challenge: ch.challenge,
        origin: 'https://remote.example.test',
      }), 'utf8');
      const rpIdHash = createHash('sha256').update('remote.example.test', 'utf8').digest();
      const counter = Buffer.alloc(4);
      counter.writeUInt32BE(1, 0);
      const authData = Buffer.concat([rpIdHash, Buffer.from([0x05]), counter]);
      const sig = sign(null, Buffer.concat([authData, createHash('sha256').update(clientDataJSON).digest()]), privateKey);
      const header = encodeStepUpAssertionHeader({
        credentialId: credId,
        clientDataJSONBase64Url: base64UrlEncode(clientDataJSON),
        authenticatorDataBase64Url: base64UrlEncode(authData),
        signatureBase64Url: base64UrlEncode(sig),
      });

      const okDec = await svc.evaluateStepUp({
        viaRelay: false,
        remoteTransport: true,
        mutating: true,
        requireStepUp: true,
        binding: { method: 'POST', path: '/api/rpc/session.create', principalId: 'owner' },
        expectedOrigin: 'https://remote.example.test',
        expectedRpId: 'remote.example.test',
        assertionHeader: header,
        requireUserVerification: true,
      });
      expect(okDec.allowed).toBe(true);
      expect(okDec.required).toBe(true);
    } finally {
      svc.dispose();
      db.close();
    }
  });
});
