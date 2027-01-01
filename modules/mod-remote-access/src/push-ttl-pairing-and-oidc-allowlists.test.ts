import { Database } from 'bun:sqlite';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import type { ModuleContext } from '@goodvibes/contracts';
import {
  OidcSsoService,
  RemoteAccessService,
  createRemoteAccessModule,
  type OidcJwksDocument,
} from './index.ts';

function signRs256Jwt(
  claims: Record<string, unknown>,
  privateKeyPem: string,
  kid: string,
): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }), 'utf8').toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const sig = createSign('RSA-SHA256').update(`${headerB64}.${payloadB64}`).sign(privateKeyPem).toString('base64url');
  return `${headerB64}.${payloadB64}.${sig}`;
}

describe('mod-remote-access workstream 3 fixes', () => {
  test('Web Push dispatch sets 24h TTL (86400s)', async () => {
    const db = new Database(':memory:');
    const capturedHeaders: Array<Record<string, string>> = [];
    const svc = new RemoteAccessService(db, () => 1_700_000_000_000, undefined, {
      pushDnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      pushRequestFn: async (_url, _addrs, init) => {
        const hdrs: Record<string, string> = {};
        if (init?.headers && !Array.isArray(init.headers) && !(init.headers instanceof Headers)) {
          for (const [k, v] of Object.entries(init.headers)) {
            hdrs[k.toLowerCase()] = String(v);
          }
        }
        capturedHeaders.push(hdrs);
        return new Response(null, { status: 201 });
      },
    });

    try {
      const code = svc.createPairingCode({ scopes: ['session:read', 'session:write', 'admin'] });
      const { device } = svc.redeemPairingCode({
        code: code.code,
        deviceName: 'Owner Phone',
        principalId: 'owner',
      });
      svc.registerPushSubscription({
        deviceId: device.id,
        endpoint: 'https://push.example.com/sub/abc123',
      });
      const res = await svc.dispatchPush({
        deviceId: device.id,
        title: 'Approval needed',
        body: 'Confirm command',
      });
      expect(res.sent).toBe(1);
      expect(capturedHeaders.length).toBe(1);
      expect(capturedHeaders[0]?.['ttl']).toBe('86400');
    } finally {
      db.close();
    }
  });

  test('remote.pairingQr grants approvals by default and never more than the caller has', async () => {
    const db = new Database(':memory:');
    let caller: { kind: 'owner' | 'device'; deviceId?: string; scopes?: readonly string[] } = { kind: 'owner' };
    const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
    const mod = createRemoteAccessModule(db, undefined, undefined, undefined, () => caller);
    const ctx: ModuleContext = {
      registerRpc: (reg) => {
        rpcs.set(reg.method, async (input) => reg.handler(reg.inputSchema.parse(input)));
      },
      publishEvent: (event, sessionId) => ({ seq: 1, eventId: 'ev_1', ts: Date.now(), ...(sessionId ? { sessionId } : {}), event }),
    };
    await mod.setup(ctx);

    try {
      const pairingQr = rpcs.get('remote.pairingQr')!;
      const redeem = rpcs.get('remote.redeemPairingCode')!;

      // A device the user pairs gets the normal permissions, approvals included, without naming them
      const qrAdmin = (await pairingQr({
        baseUrl: 'https://box.tailnet.ts.net',
      })) as { code: string; scopes: readonly string[]; url: string; svg: string };
      expect(qrAdmin.scopes).toEqual(['session:read', 'session:write', 'admin']);
      expect(qrAdmin.svg).toContain('<svg');

      const redeemed = (await redeem({
        code: qrAdmin.code,
        deviceName: 'Admin Phone',
        principalId: 'owner',
      })) as { device: { id: string; scopes: readonly string[] } };
      expect(redeemed.device.scopes).toContain('admin');

      // Non-admin device cannot escalate to admin via remote.pairingQr
      const nonAdminQr = (await pairingQr({
        baseUrl: 'https://box.tailnet.ts.net',
        scopes: ['session:read', 'session:write'],
      })) as { code: string };
      const nonAdminDev = (await redeem({
        code: nonAdminQr.code,
        deviceName: 'ReadWrite Tablet',
        principalId: 'owner',
      })) as { device: { id: string; scopes: readonly string[] } };

      caller = { kind: 'device', deviceId: nonAdminDev.device.id, scopes: nonAdminDev.device.scopes };
      await expect(
        pairingQr({ baseUrl: 'https://box.tailnet.ts.net', scopes: ['session:read', 'admin'] }),
      ).rejects.toThrow(/more rights than it has/);
    } finally {
      await mod.dispose?.();
      db.close();
    }
  });

  test('OidcSsoService enforces allowedEmailDomains and allowedEmails allowlists fail-closed', () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = publicKey.export({ format: 'jwk' }) as { kty: string; n: string; e: string };
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const kid = 'kid-workstream3';
    const jwks: OidcJwksDocument = {
      keys: [{ kty: jwk.kty, n: jwk.n, e: jwk.e, kid, alg: 'RS256', use: 'sig' }],
    };
    const nowSec = 1_700_000_000;
    const svc = new OidcSsoService(
      {
        issuerUrl: 'https://idp.example.com',
        clientId: 'gv-client',
        redirectUri: 'https://gv.example.com/api/auth/oidc/callback',
        allowedEmailDomains: ['corp.example.com'],
        allowedEmails: ['contractor@partner.org'],
        roleClaim: 'groups',
        roleMapping: { admins: 'admin', devs: 'editor' },
        defaultRole: 'viewer',
      },
      { nowFn: () => nowSec * 1000 },
    );

    const makeToken = (email: string | undefined, groups: string[] = []): string =>
      signRs256Jwt(
        {
          iss: 'https://idp.example.com',
          aud: 'gv-client',
          sub: `user:${email ?? 'no-email'}`,
          exp: nowSec + 600,
          nonce: 'nonce-123',
          email_verified: true,
          ...(email ? { email } : {}),
          groups,
        },
        privatePem,
        kid,
      );

    // Allowed by domain + mapped role
    const okDomain = svc.verifyIdToken(makeToken('alice@corp.example.com', ['devs']), {
      expectedNonce: 'nonce-123',
      expectedIssuer: 'https://idp.example.com',
      jwks,
    });
    expect(okDomain.email).toBe('alice@corp.example.com');
    expect(okDomain.role).toBe('editor');

    // Allowed by explicit email allowlist
    const okEmail = svc.verifyIdToken(makeToken('Contractor@Partner.Org'), {
      expectedNonce: 'nonce-123',
      expectedIssuer: 'https://idp.example.com',
      jwks,
    });
    expect(okEmail.role).toBe('viewer');

    // Rejected when email domain not on allowlist
    expect(() =>
      svc.verifyIdToken(makeToken('outsider@evil.example'), {
        expectedNonce: 'nonce-123',
        expectedIssuer: 'https://idp.example.com',
        jwks,
      }),
    ).toThrow(/is not among the email addresses/);

    // Rejected when email claim is absent while allowlist is active
    expect(() =>
      svc.verifyIdToken(makeToken(undefined), {
        expectedNonce: 'nonce-123',
        expectedIssuer: 'https://idp.example.com',
        jwks,
      }),
    ).toThrow(/did not say the one of this account/);
  });
});
