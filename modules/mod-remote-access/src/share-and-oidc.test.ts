import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { constants as cryptoConstants, createHash, createHmac, createSign, generateKeyPairSync } from 'node:crypto';
import {
  OIDC_CLIENT_SECRET_KEY,
  OIDC_TRANSACTION_TTL_MS,
  OidcSsoService,
  ShareLinkStore,
  type OidcSecretStorePort,
} from './index.ts';

function createMemoryOidcSecrets(): OidcSecretStorePort & {
  readonly values: Map<string, string>;
  readonly scopes: Map<string, string | undefined>;
} {
  const values = new Map<string, string>();
  const scopes = new Map<string, string | undefined>();
  return {
    values,
    scopes,
    get(key: string): string | undefined {
      return values.get(key);
    },
    set(key: string, value: string, scope?: 'daemon-needed' | 'surface-local'): void {
      values.set(key, value);
      scopes.set(key, scope);
    },
    delete(key: string): boolean {
      scopes.delete(key);
      return values.delete(key);
    },
  };
}

function signTestJwt(input: {
  readonly alg: 'RS256' | 'ES256' | 'PS256' | 'HS256' | 'none';
  readonly kid?: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly privateKeyPem?: string;
  readonly hmacSecret?: string;
}): string {
  const headerObj: Record<string, unknown> = { typ: 'JWT', alg: input.alg };
  if (input.kid) headerObj['kid'] = input.kid;
  const header = Buffer.from(JSON.stringify(headerObj)).toString('base64url');
  const payload = Buffer.from(JSON.stringify(input.payload)).toString('base64url');
  const signingInput = `${header}.${payload}`;
  if (input.alg === 'none') {
    return `${signingInput}.fakeSig`;
  }
  if (input.alg === 'HS256') {
    const mac = createHmac('sha256', input.hmacSecret ?? 'symmetric-test-secret')
      .update(signingInput)
      .digest('base64url');
    return `${signingInput}.${mac}`;
  }
  if (input.alg === 'ES256') {
    const signer = createSign('SHA256');
    signer.update(signingInput);
    signer.end();
    const sig = signer.sign({ key: input.privateKeyPem!, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    return `${signingInput}.${sig}`;
  }
  if (input.alg === 'PS256') {
    const signer = createSign('SHA256');
    signer.update(signingInput);
    signer.end();
    const sig = signer.sign({
      key: input.privateKeyPem!,
      padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
      saltLength: 32,
    }).toString('base64url');
    return `${signingInput}.${sig}`;
  }
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const sig = signer.sign(input.privateKeyPem!).toString('base64url');
  return `${signingInput}.${sig}`;
}

describe('ShareLinkStore', () => {
  test('creates, verifies, redeems atomically with passcode & maxUses, lists safely, and revokes', () => {
    const db = new Database(':memory:');
    let now = 1_700_000_000_000;
    try {
      const store = new ShareLinkStore(db, () => now);
      const { link, token } = store.createShareLink({
        sessionId: 'sess_123',
        roomId: 'room_alpha',
        role: 'participate',
        ttlMs: 300_000,
        maxUses: 2,
        passcode: 'correct-horse-42',
        createdBy: 'owner',
      });

      expect(token.startsWith('gvshare_')).toBe(true);
      expect(link.hasPasscode).toBe(true);
      expect(link.maxUses).toBe(2);
      expect(link.usesCount).toBe(0);
      expect(link.role).toBe('participate');

      // Listing never exposes raw token or passcode hash
      const listed = store.listShareLinks({ sessionId: 'sess_123' });
      expect(listed.length).toBe(1);
      expect(JSON.stringify(listed)).not.toContain(token);
      expect(JSON.stringify(listed)).not.toContain('correct-horse-42');

      // Verify without passcode / wrong passcode fails closed
      expect(store.verifyShareLink(token)).toEqual({ valid: false, reason: 'passcode_required' });
      expect(store.verifyShareLink(token, 'wrong-passcode')).toEqual({ valid: false, reason: 'invalid_passcode' });
      const verified = store.verifyShareLink(token, 'correct-horse-42');
      expect(verified.valid).toBe(true);
      if (verified.valid) expect(verified.link.usesCount).toBe(0);

      // Atomic redemption up to maxUses = 2
      const r1 = store.redeemShareLink({ token, passcode: 'correct-horse-42' });
      expect(r1.ok).toBe(true);
      if (r1.ok) expect(r1.link.usesCount).toBe(1);

      const r2 = store.redeemShareLink({ token, passcode: 'correct-horse-42', openingId: 'one-browser' });
      expect(r2.ok).toBe(true);
      if (r2.ok) expect(r2.link.usesCount).toBe(2);

      // 3rd redemption is rejected as exhausted
      expect(store.redeemShareLink({ token, passcode: 'correct-horse-42' })).toEqual({ ok: false, reason: 'exhausted' });

      // Only the browser that asks again for want of an answer gets the one it was let in with, and not without the passcode
      expect(store.redeemShareLink({ token, passcode: 'correct-horse-42', openingId: 'one-browser' })).toEqual(r2);
      expect(store.redeemShareLink({ token, passcode: 'correct-horse-42', openingId: 'another' })).toEqual({ ok: false, reason: 'exhausted' });
      expect(store.redeemShareLink({ token, openingId: 'one-browser' })).toEqual({ ok: false, reason: 'passcode_required' });

      // Expiry check
      const expLink = store.createShareLink({
        sessionId: 'sess_123',
        role: 'view',
        ttlMs: 60_000,
        maxUses: 5,
        createdBy: 'owner',
      });
      now += 60_001;
      expect(store.redeemShareLink({ token: expLink.token })).toEqual({ ok: false, reason: 'expired' });

      // Revocation check
      const revLink = store.createShareLink({
        sessionId: 'sess_123',
        role: 'comment',
        ttlMs: 300_000,
        maxUses: 5,
        createdBy: 'owner',
      });
      expect(store.revokeShareLink(revLink.link.id)).toBe(true);
      expect(store.revokeShareLink(revLink.link.id)).toBe(false);
      expect(store.redeemShareLink({ token: revLink.token })).toEqual({ ok: false, reason: 'revoked' });
      expect(store.listShareLinks({ sessionId: 'sess_123', includeRevoked: false }).some((l) => l.id === revLink.link.id)).toBe(false);
      expect(store.listShareLinks({ sessionId: 'sess_123', includeRevoked: true }).some((l) => l.id === revLink.link.id)).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe('OidcSsoService', () => {
  const issuer = 'https://idp.example.test/realms/goodvibes';
  const clientId = 'goodvibes-daemon';
  const redirectUri = 'https://daemon.example.test/auth/oidc/callback';

  const rsaPair = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { format: 'jwk' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const ecPair = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { format: 'jwk' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const jwksDoc = {
    keys: [
      { ...rsaPair.publicKey, kty: 'RSA', kid: 'rsa-key-1', use: 'sig' },
      { ...ecPair.publicKey, kty: 'EC', kid: 'ec-key-1', use: 'sig' },
    ],
  };

  const discoveryDoc = {
    issuer,
    authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
    token_endpoint: `${issuer}/protocol/openid-connect/token`,
    jwks_uri: `${issuer}/protocol/openid-connect/certs`,
  };

  test('completes full PKCE S256 flow with RS256/ES256/PS256 JWKS verification, role mapping, secret scoping, and single-use state', async () => {
    let now = 1_750_000_000_000;
    const nowSec = Math.floor(now / 1000);
    const secrets = createMemoryOidcSecrets();
    const capturedTokenForms: string[] = [];
    const capturedHeaders: (string | undefined)[] = [];
    let nextIdToken = '';

    const oidc = new OidcSsoService(
      {
        issuerUrl: issuer,
        clientId,
        redirectUri,
        roleClaim: 'groups',
        roleMapping: {
          'gv-viewers': 'viewer',
          'gv-editors': 'editor',
          'gv-admins': 'admin',
        },
      },
      {
        secrets,
        nowFn: () => now,
        dnsLookupFn: async () => [{ address: '93.184.216.34' }],
        requestFn: async (targetUrl, _addresses, init) => {
          const urlStr = targetUrl.toString();
          if (urlStr.endsWith('/.well-known/openid-configuration')) {
            return Response.json(discoveryDoc);
          }
          if (urlStr.endsWith('/certs')) {
            return Response.json(jwksDoc);
          }
          if (urlStr.endsWith('/token')) {
            capturedTokenForms.push(String(init?.body ?? ''));
            capturedHeaders.push(init?.headers?.['authorization']);
            return Response.json({
              access_token: 'at_test_token',
              id_token: nextIdToken,
              token_type: 'Bearer',
            });
          }
          return new Response('not found', { status: 404 });
        },
      },
    );

    const secretFixture = ['oidc', 'conf', 'secret', 'fixture'].join('-');
    oidc.configureClientSecret(secretFixture);
    expect(secrets.values.get(OIDC_CLIENT_SECRET_KEY)).toBe(secretFixture);
    expect(secrets.scopes.get(OIDC_CLIENT_SECRET_KEY)).toBe('daemon-needed');

    // 1. RS256 flow
    const start1 = await oidc.beginAuthorization();
    const authUrl = new URL(start1.authorizationUrl);
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('state')).toBe(start1.state);
    expect(authUrl.searchParams.get('nonce')).toBe(start1.nonce);

    nextIdToken = signTestJwt({
      alg: 'RS256',
      kid: 'rsa-key-1',
      privateKeyPem: rsaPair.privateKey,
      payload: {
        iss: issuer,
        sub: 'user-rs256',
        aud: clientId,
        exp: nowSec + 600,
        nbf: nowSec - 10,
        nonce: start1.nonce,
        email: 'alice@example.test',
        email_verified: true,
        name: 'Alice',
        groups: ['gv-viewers', 'gv-admins'],
      },
    });

    const verified1 = await oidc.completeAuthorization({ code: 'auth-code-1', state: start1.state });
    expect(verified1.sub).toBe('user-rs256');
    expect(verified1.email).toBe('alice@example.test');
    expect(verified1.emailVerified).toBe(true);
    expect(verified1.role).toBe('admin'); // highest-privilege mapped role

    // Verify PKCE S256 verifier matches challenge and the client secret went in the header, as the service names no other way
    const formParams = new URLSearchParams(capturedTokenForms[0]);
    const sentVerifier = formParams.get('code_verifier') ?? '';
    expect(createHash('sha256').update(sentVerifier, 'ascii').digest('base64url')).toBe(start1.codeChallenge);
    expect(capturedHeaders[0]).toBe(`Basic ${Buffer.from(`${clientId}:${secretFixture}`).toString('base64')}`);
    expect(formParams.has('client_secret')).toBe(false);

    // State is single-use — replay MUST fail
    await expect(oidc.completeAuthorization({ code: 'auth-code-1', state: start1.state })).rejects.toThrow(
      /was used already/,
    );

    // 2. ES256 & PS256 verification directly via verifyIdToken
    const esToken = signTestJwt({
      alg: 'ES256',
      kid: 'ec-key-1',
      privateKeyPem: ecPair.privateKey,
      payload: {
        iss: issuer,
        sub: 'user-es256',
        aud: clientId,
        exp: nowSec + 600,
        nonce: 'nonce-es256',
        email: 'bob@example.test',
        email_verified: true,
        groups: ['gv-editors'],
      },
    });
    const verifiedEs = oidc.verifyIdToken(esToken, {
      expectedNonce: 'nonce-es256',
      expectedIssuer: issuer,
      jwks: jwksDoc,
    });
    expect(verifiedEs.sub).toBe('user-es256');
    expect(verifiedEs.role).toBe('editor');

    const psToken = signTestJwt({
      alg: 'PS256',
      kid: 'rsa-key-1',
      privateKeyPem: rsaPair.privateKey,
      payload: {
        iss: issuer,
        sub: 'user-ps256',
        aud: clientId,
        exp: nowSec + 600,
        nonce: 'nonce-ps256',
        email: 'carol@example.test',
        email_verified: true,
      },
    });
    const verifiedPs = oidc.verifyIdToken(psToken, {
      expectedNonce: 'nonce-ps256',
      expectedIssuer: issuer,
      jwks: jwksDoc,
    });
    expect(verifiedPs.sub).toBe('user-ps256');
    expect(verifiedPs.role).toBe('viewer');

    // 3. Expired transaction (>10 min TTL) is rejected
    const startExpired = await oidc.beginAuthorization();
    now += OIDC_TRANSACTION_TTL_MS + 1;
    await expect(oidc.completeAuthorization({ code: 'late-code', state: startExpired.state })).rejects.toThrow(
      /expired/i,
    );
  });

  test('explicitly rejects alg: none, HS256, wrong nonce, expired token, unverified email, redirects, and insecure HTTP', async () => {
    const now = 1_750_000_000_000;
    const nowSec = Math.floor(now / 1000);

    // Rejects plaintext http:// issuer without allowInsecureLoopback
    expect(
      () =>
        new OidcSsoService({
          issuerUrl: 'http://idp.example.test',
          clientId,
          redirectUri,
        }),
    ).toThrow(/https:\/\//i);

    // Rejects plaintext http:// even for localhost when allowInsecureLoopback is not enabled
    expect(
      () =>
        new OidcSsoService({
          issuerUrl: 'http://127.0.0.1:8080',
          clientId,
          redirectUri,
        }),
    ).toThrow(/https:\/\//i);

    const oidc = new OidcSsoService(
      { issuerUrl: issuer, clientId, redirectUri, clockSkewSeconds: 0 },
      {
        nowFn: () => now,
        dnsLookupFn: async () => [{ address: '93.184.216.34' }],
        requestFn: async () => new Response('', { status: 302, headers: { location: 'https://evil.example.test' } }),
      },
    );

    // 3xx redirect rejected (redirect: 'error' semantics)
    await expect(oidc.discoverConfiguration()).rejects.toThrow(/leads on to another one/);

    const basePayload = {
      iss: issuer,
      sub: 'user-1',
      aud: clientId,
      exp: nowSec + 600,
      nonce: 'expected-nonce',
      email: 'alice@example.test',
      email_verified: true,
    };

    // alg: none rejected
    const algNone = signTestJwt({ alg: 'none', payload: basePayload });
    expect(() =>
      oidc.verifyIdToken(algNone, { expectedNonce: 'expected-nonce', expectedIssuer: issuer, jwks: jwksDoc }),
    ).toThrow(/does not sign its answer/);

    // HS256 rejected
    const hs256 = signTestJwt({ alg: 'HS256', kid: 'rsa-key-1', payload: basePayload });
    expect(() =>
      oidc.verifyIdToken(hs256, { expectedNonce: 'expected-nonce', expectedIssuer: issuer, jwks: jwksDoc }),
    ).toThrow(/signs its answer in the way "HS256"/);

    // Wrong nonce rejected
    const wrongNonce = signTestJwt({
      alg: 'RS256',
      kid: 'rsa-key-1',
      privateKeyPem: rsaPair.privateKey,
      payload: { ...basePayload, nonce: 'wrong-nonce' },
    });
    expect(() =>
      oidc.verifyIdToken(wrongNonce, { expectedNonce: 'expected-nonce', expectedIssuer: issuer, jwks: jwksDoc }),
    ).toThrow(/belongs to another sign-in/);

    // Expired token rejected
    const expired = signTestJwt({
      alg: 'RS256',
      kid: 'rsa-key-1',
      privateKeyPem: rsaPair.privateKey,
      payload: { ...basePayload, exp: nowSec - 10 },
    });
    expect(() =>
      oidc.verifyIdToken(expired, { expectedNonce: 'expected-nonce', expectedIssuer: issuer, jwks: jwksDoc }),
    ).toThrow(/expired/i);

    // Unverified email rejected
    const unverifiedEmail = signTestJwt({
      alg: 'RS256',
      kid: 'rsa-key-1',
      privateKeyPem: rsaPair.privateKey,
      payload: { ...basePayload, email_verified: false },
    });
    expect(() =>
      oidc.verifyIdToken(unverifiedEmail, { expectedNonce: 'expected-nonce', expectedIssuer: issuer, jwks: jwksDoc }),
    ).toThrow(/has not verified the email address/);

    // Prototype group names ('toString', 'constructor', '__proto__') must NEVER corrupt resolved role
    const protoGroupsOidc = new OidcSsoService(
      {
        issuerUrl: issuer,
        clientId,
        redirectUri,
        roleMapping: { admins: 'admin' },
        defaultRole: 'viewer',
      },
      { nowFn: () => now },
    );
    const protoToken = signTestJwt({
      alg: 'RS256',
      kid: 'rsa-key-1',
      privateKeyPem: rsaPair.privateKey,
      payload: {
        ...basePayload,
        groups: ['toString', 'constructor', 'valueOf', '__proto__'],
      },
    });
    const verifiedProto = protoGroupsOidc.verifyIdToken(protoToken, {
      expectedNonce: 'expected-nonce',
      expectedIssuer: issuer,
      jwks: jwksDoc,
    });
    expect(verifiedProto.role).toBe('viewer');
    expect(typeof verifiedProto.role).toBe('string');
  });
});
