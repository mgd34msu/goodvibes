import { Database } from 'bun:sqlite';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext, RpcMethodRegistration, SessionEvent } from '@goodvibes/contracts';
import {
  ACCESS_APP_NAME,
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_API_TOKEN_KEY,
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  CloudflareAccessJwtVerifier,
  CloudflareApiClient,
  CloudflareControlPlaneManager,
  CloudflareService,
  CloudflareTunnelConnector,
  assertValidAccessTeamDomain,
  assertValidHostname,
  createCloudflareModule,
  extractAccessJwtFromHeaders,
  validateAccessPolicyInput,
  withCloudflareAccess,
  type CloudflareCredentialScope,
  type CloudflareSecretStorePort,
} from './index.ts';

function createInMemoryVault(): CloudflareSecretStorePort & {
  readonly entries: Map<string, { readonly value: string; readonly scope?: CloudflareCredentialScope | undefined }>;
} {
  const entries = new Map<string, { readonly value: string; readonly scope?: CloudflareCredentialScope | undefined }>();
  return {
    entries,
    get(key: string) {
      return entries.get(key)?.value;
    },
    set(key: string, value: string, scope?: CloudflareCredentialScope) {
      entries.set(key, { value, scope });
    },
    delete(key: string) {
      return entries.delete(key);
    },
    has(key: string) {
      return entries.has(key);
    },
  };
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function signTestJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: KeyObject,
  alg: 'RS256' | 'ES256',
): string {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const signingInput = Buffer.from(`${h}.${p}`, 'ascii');
  const sig = alg === 'ES256'
    ? cryptoSign('sha256', signingInput, { key: privateKey, dsaEncoding: 'ieee-p1363' })
    : cryptoSign('sha256', signingInput, privateKey);
  return `${h}.${p}.${b64url(sig)}`;
}

describe('mod-cloudflare', () => {
  describe('Cryptographic Cloudflare Access JWT verification', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const rsaJwk = { ...(rsa.publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'rsa-key-1', use: 'sig', alg: 'RS256' };
    const ecJwk = { ...(ec.publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'ec-key-1', use: 'sig', alg: 'ES256' };

    const teamDomain = 'goodvibes-team.cloudflareaccess.com';
    const expectedIss = `https://${teamDomain}`;
    const expectedAud = 'aud-tag-goodvibes-daemon-0123456789abcdef';
    const fixedNowMs = 1_750_000_000_000;
    const fixedNowSec = Math.floor(fixedNowMs / 1_000);

    test('verifies real RS256 and ES256 Access JWTs, extracts identity, and caches JWKS', async () => {
      let jwksFetchCount = 0;
      const verifier = new CloudflareAccessJwtVerifier({
        nowFn: () => fixedNowMs,
        fetchImpl: async (input) => {
          jwksFetchCount += 1;
          expect(String(input)).toBe(`https://${teamDomain}/cdn-cgi/access/certs`);
          return new Response(JSON.stringify({ keys: [rsaJwk, ecJwk] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });

      const rsJwt = signTestJwt(
        { alg: 'RS256', kid: 'rsa-key-1', typ: 'JWT' },
        {
          iss: expectedIss,
          aud: [expectedAud],
          sub: 'user-sub-123',
          email: 'owner@goodvibes.dev',
          iat: fixedNowSec - 30,
          nbf: fixedNowSec - 30,
          exp: fixedNowSec + 3600,
          type: 'app',
          country: 'US',
        },
        rsa.privateKey,
        'RS256',
      );

      const rsRes = await verifier.verifyJwt(rsJwt, { teamDomain, expectedAud });
      expect(rsRes.valid).toBe(true);
      expect(rsRes.identity.sub).toBe('user-sub-123');
      expect(rsRes.identity.email).toBe('owner@goodvibes.dev');
      expect(rsRes.identity.kid).toBe('rsa-key-1');
      expect(rsRes.identity.iss).toBe(expectedIss);
      expect(rsRes.identity.aud).toContain(expectedAud);
      expect(jwksFetchCount).toBe(1);

      const esJwt = signTestJwt(
        { alg: 'ES256', kid: 'ec-key-1', typ: 'JWT' },
        {
          iss: expectedIss,
          aud: expectedAud,
          sub: 'svc-token-sub',
          common_name: 'service-token-client-id.access',
          iat: fixedNowSec - 10,
          exp: fixedNowSec + 1800,
        },
        ec.privateKey,
        'ES256',
      );

      const esRes = await verifier.verifyJwt(esJwt, { teamDomain: 'goodvibes-team', expectedAud });
      expect(esRes.valid).toBe(true);
      expect(esRes.identity.commonName).toBe('service-token-client-id.access');
      expect(esRes.identity.sub).toBe('svc-token-sub');
      // Cached JWKS should be reused without a second fetch
      expect(jwksFetchCount).toBe(1);

      // Header extraction (assertion header + optional cookie fallback)
      const h1 = new Headers({ 'Cf-Access-Jwt-Assertion': rsJwt });
      expect(extractAccessJwtFromHeaders(h1)).toBe(rsJwt);
      const h2 = new Headers({ Cookie: `foo=bar; CF_Authorization=${esJwt}; baz=1` });
      expect(extractAccessJwtFromHeaders(h2)).toBeNull();
      expect(extractAccessJwtFromHeaders(h2, { allowCookieFallback: true })).toBe(esJwt);
    });

    test('fails closed on wrong aud, wrong iss, expired exp, future nbf, invalid signature, alg=none, HS256, non-cloudflareaccess domain, redirects, and DNS rebinding', async () => {
      const verifier = new CloudflareAccessJwtVerifier({
        nowFn: () => fixedNowMs,
        fetchImpl: async () => new Response(JSON.stringify({ keys: [rsaJwk, ecJwk] }), { status: 200 }),
      });

      const baseClaims = {
        iss: expectedIss,
        aud: [expectedAud],
        sub: 'user-1',
        email: 'owner@goodvibes.dev',
        iat: fixedNowSec - 10,
        nbf: fixedNowSec - 10,
        exp: fixedNowSec + 600,
      };

      // Wrong aud
      const wrongAud = signTestJwt({ alg: 'RS256', kid: 'rsa-key-1' }, { ...baseClaims, aud: ['wrong-aud'] }, rsa.privateKey, 'RS256');
      await expect(verifier.verifyJwt(wrongAud, { teamDomain, expectedAud })).rejects.toThrow(/audience mismatch/i);

      // Wrong iss
      const wrongIss = signTestJwt({ alg: 'RS256', kid: 'rsa-key-1' }, { ...baseClaims, iss: 'https://other.cloudflareaccess.com' }, rsa.privateKey, 'RS256');
      await expect(verifier.verifyJwt(wrongIss, { teamDomain, expectedAud })).rejects.toThrow(/issuer mismatch/i);

      // Expired exp (beyond 60s skew)
      const expired = signTestJwt({ alg: 'RS256', kid: 'rsa-key-1' }, { ...baseClaims, exp: fixedNowSec - 120 }, rsa.privateKey, 'RS256');
      await expect(verifier.verifyJwt(expired, { teamDomain, expectedAud })).rejects.toThrow(/expired/i);

      // Future nbf (beyond 60s skew)
      const futureNbf = signTestJwt({ alg: 'RS256', kid: 'rsa-key-1' }, { ...baseClaims, nbf: fixedNowSec + 180 }, rsa.privateKey, 'RS256');
      await expect(verifier.verifyJwt(futureNbf, { teamDomain, expectedAud })).rejects.toThrow(/not yet valid/i);

      // Tampered payload / invalid signature
      const valid = signTestJwt({ alg: 'RS256', kid: 'rsa-key-1' }, baseClaims, rsa.privateKey, 'RS256');
      const [h, , s] = valid.split('.');
      const tampered = `${h}.${b64url(JSON.stringify({ ...baseClaims, email: 'attacker@evil.example' }))}.${s}`;
      await expect(verifier.verifyJwt(tampered, { teamDomain, expectedAud })).rejects.toThrow(/signature verification failed/i);

      // alg: none
      const algNone = `${b64url(JSON.stringify({ alg: 'none', kid: 'rsa-key-1' }))}.${b64url(JSON.stringify(baseClaims))}.${b64url('fake')}`;
      await expect(verifier.verifyJwt(algNone, { teamDomain, expectedAud })).rejects.toThrow(/unsupported.*algorithm/i);

      // alg: HS256
      const algHs256 = `${b64url(JSON.stringify({ alg: 'HS256', kid: 'rsa-key-1' }))}.${b64url(JSON.stringify(baseClaims))}.${b64url('hmac')}`;
      await expect(verifier.verifyJwt(algHs256, { teamDomain, expectedAud })).rejects.toThrow(/unsupported.*algorithm/i);

      // Non-cloudflareaccess.com team domains rejected
      await expect(verifier.verifyJwt(valid, { teamDomain: 'evil.example.com', expectedAud })).rejects.toMatchObject({ code: 'CLOUDFLARE_ACCESS_TEAM_DOMAIN_INVALID' });
      await expect(verifier.verifyJwt(valid, { teamDomain: 'http://goodvibes-team.cloudflareaccess.com', expectedAud })).rejects.toMatchObject({ code: 'CLOUDFLARE_ACCESS_TEAM_DOMAIN_INVALID' });
      expect(() => assertValidAccessTeamDomain('a.b.cloudflareaccess.com')).toThrow(/not the address of a team/);
      expect(() => assertValidAccessTeamDomain('127.0.0.1')).toThrow(/can't lead to/);

      // JWKS 3xx redirect blocked & body cancelled
      let redirectBodyCancelled = false;
      const redirectVerifier = new CloudflareAccessJwtVerifier({
        nowFn: () => fixedNowMs,
        fetchImpl: async () =>
          new Response(
            new ReadableStream({
              cancel() {
                redirectBodyCancelled = true;
              },
            }),
            { status: 302, headers: { location: 'https://evil.example.com/certs' } },
          ),
      });
      await expect(redirectVerifier.verifyJwt(valid, { teamDomain, expectedAud })).rejects.toMatchObject({ code: 'CLOUDFLARE_ACCESS_JWKS_REDIRECT' });
      expect(redirectBodyCancelled).toBe(true);

      // DNS rebinding to private IP blocked fail-closed
      const rebindVerifier = new CloudflareAccessJwtVerifier({
        nowFn: () => fixedNowMs,
        dnsLookupFn: async () => [{ address: '127.0.0.1' }],
        fetchImpl: async () => new Response(JSON.stringify({ keys: [rsaJwk] }), { status: 200 }),
      });
      await expect(rebindVerifier.verifyJwt(valid, { teamDomain, expectedAud })).rejects.toThrow(/leads to 127\.0\.0\.1, which is this computer/);
    });

    test('withCloudflareAccess attaches service token ONLY to protected HTTPS origin and strips on cross-origin/HTTP redirects', async () => {
      const seenRequests: Array<{ url: string; clientId: string | null; clientSecret: string | null }> = [];
      const wrapped = withCloudflareAccess(
        async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const headers = new Headers(init?.headers);
          seenRequests.push({
            url,
            clientId: headers.get('CF-Access-Client-Id'),
            clientSecret: headers.get('CF-Access-Client-Secret'),
          });
          if (url === 'https://daemon.goodvibes.dev/redirect-cross') {
            return new Response(null, { status: 302, headers: { location: 'https://other.goodvibes.dev/target' } });
          }
          if (url === 'https://daemon.goodvibes.dev/redirect-http') {
            return new Response(null, { status: 302, headers: { location: 'http://daemon.goodvibes.dev/downgraded' } });
          }
          return new Response('ok', { status: 200 });
        },
        'daemon.goodvibes.dev',
        { clientId: 'cid-123', clientSecret: 'csec-999' },
      );

      await wrapped('https://daemon.goodvibes.dev/health');
      await wrapped('https://other.goodvibes.dev/health');
      await wrapped('https://daemon.goodvibes.dev/redirect-cross');
      await wrapped('https://daemon.goodvibes.dev/redirect-http');

      expect(seenRequests[0]).toEqual({ url: 'https://daemon.goodvibes.dev/health', clientId: 'cid-123', clientSecret: 'csec-999' });
      expect(seenRequests[1]).toEqual({ url: 'https://other.goodvibes.dev/health', clientId: null, clientSecret: null });
      // Initial hit had headers, redirected cross-origin request stripped them
      expect(seenRequests[2]?.clientId).toBe('cid-123');
      expect(seenRequests[3]).toEqual({ url: 'https://other.goodvibes.dev/target', clientId: null, clientSecret: null });
      // HTTP downgrade redirect stripped them
      expect(seenRequests[4]?.clientId).toBe('cid-123');
      expect(seenRequests[5]).toEqual({ url: 'http://daemon.goodvibes.dev/downgraded', clientId: null, clientSecret: null });
    });
  });

  describe('API client pinning, hostname/policy validation, provisioning, rollback & teardown', () => {
    test('pins Cloudflare API v4 to https://api.cloudflare.com/client/v4, blocks 3xx redirects, DNS rebinding, and redacts secrets', async () => {
      const dummyToken = ['cf', 'dummy', 'api', '9876543210'].join('_');
      expect(() => new CloudflareApiClient(dummyToken, { baseUrl: 'https://evil.example.com/client/v4' })).toThrow(/must target https:\/\/api\.cloudflare\.com/i);
      expect(() => new CloudflareApiClient(dummyToken, { baseUrl: 'http://api.cloudflare.com/client/v4' })).toThrow(/has to begin with https:/);
      expect(() => new CloudflareApiClient(dummyToken, { baseUrl: 'https://api.cloudflare.com/other' })).toThrow(/must start with \/client\/v4/i);

      let cancelled = false;
      const redirectClient = new CloudflareApiClient(dummyToken, {
        fetchImpl: async () =>
          new Response(
            new ReadableStream({
              cancel() {
                cancelled = true;
              },
            }),
            { status: 301, headers: { location: 'https://attacker.example/steal' } },
          ),
      });
      await expect(redirectClient.listAccounts()).rejects.toMatchObject({ code: 'CLOUDFLARE_REDIRECT_BLOCKED' });
      expect(cancelled).toBe(true);

      const rebindClient = new CloudflareApiClient(dummyToken, {
        dnsLookupFn: async () => [{ address: '10.0.0.1' }],
        fetchImpl: async () => new Response(JSON.stringify({ success: true, result: [] })),
      });
      await expect(rebindClient.listAccounts()).rejects.toThrow(/leads to 10\.0\.0\.1, which is in a private network/);

      // Hostname & policy validation
      expect(() => assertValidHostname('*.goodvibes.dev')).toThrow(/has a \* in it/);
      expect(() => assertValidHostname('localhost')).toThrow(/can't lead to/);
      expect(() => assertValidHostname('-bad.goodvibes.dev')).toThrow(/is not a name on the internet/);
      expect(() =>
        validateAccessPolicyInput({
          name: 'bad',
          decision: 'non_identity',
          include: [{ email: { email: 'user@goodvibes.dev' } }],
        }),
      ).toThrow(/non_identity/i);
      expect(() =>
        validateAccessPolicyInput({
          name: 'bad-email',
          decision: 'allow',
          include: [{ email: { email: 'not-an-email' } }],
        }),
      ).toThrow(/is not an email address/);
    });

    test('executes full tunnel + ingress + DNS CNAME + Access app/policy provisioning, stores secrets ONLY in vault (never SQLite), and tears down cleanly', async () => {
      const db = new Database(':memory:');
      const vault = createInMemoryVault();
      const apiToken = ['cf', 'vault', 'op', 'token', 'abc123456'].join('_');
      const tunnelSecret = ['tun', 'secret', 'payload', 'xyz987654'].join('_');
      const accessClientId = 'cf-access-cid-0001.access';
      const accessClientSecret = ['access', 'secret', 'val', '555666777'].join('_');

      vault.set(CLOUDFLARE_API_TOKEN_KEY, apiToken, 'daemon-needed');

      const apiCalls: Array<{ method: string; path: string; body?: unknown }> = [];
      const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        const path = url.pathname.replace('/client/v4', '');
        apiCalls.push({ method, path, body });

        if (method === 'GET' && path === '/accounts') {
          return Response.json({ success: true, result: [{ id: 'acc_001', name: 'Owner Account' }] });
        }
        if (method === 'GET' && path === '/zones') {
          return Response.json({ success: true, result: [{ id: 'zone_001', name: 'goodvibes.dev', status: 'active' }] });
        }
        if (method === 'GET' && path === '/accounts/acc_001/cfd_tunnel') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/accounts/acc_001/cfd_tunnel') {
          return Response.json({ success: true, result: { id: 'tun_001', name: 'gv-daemon', status: 'inactive' } });
        }
        if (method === 'PUT' && path === '/accounts/acc_001/cfd_tunnel/tun_001/configurations') {
          return Response.json({ success: true, result: body });
        }
        if (method === 'GET' && path === '/accounts/acc_001/cfd_tunnel/tun_001/token') {
          return Response.json({ success: true, result: tunnelSecret });
        }
        if (method === 'GET' && path === '/zones/zone_001/dns_records') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/zones/zone_001/dns_records') {
          return Response.json({
            success: true,
            result: { id: 'dns_001', type: 'CNAME', name: 'daemon.goodvibes.dev', content: 'tun_001.cfargotunnel.com', proxied: true },
          });
        }
        if (method === 'GET' && path === '/accounts/acc_001/access/service_tokens') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/accounts/acc_001/access/service_tokens') {
          return Response.json({
            success: true,
            result: { id: 'st_001', name: ACCESS_APP_NAME, client_id: accessClientId, client_secret: accessClientSecret },
          });
        }
        if (method === 'GET' && path === '/accounts/acc_001/access/apps') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/accounts/acc_001/access/apps') {
          return Response.json({
            success: true,
            result: { id: 'app_001', name: ACCESS_APP_NAME, domain: 'daemon.goodvibes.dev', aud: 'aud_tag_001' },
          });
        }
        if (method === 'GET' && path === '/accounts/acc_001/access/apps/app_001/policies') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/accounts/acc_001/access/apps/app_001/policies') {
          const p = body as { name: string; decision: string; include: unknown[] };
          return Response.json({
            success: true,
            result: { id: `pol_${p.decision}`, name: p.name, decision: p.decision, include: p.include },
          });
        }
        if (method === 'DELETE') {
          return Response.json({ success: true, result: {} });
        }
        return Response.json({ success: false, errors: [{ message: `Unhandled ${method} ${path}` }] }, { status: 404 });
      };

      const mgr = new CloudflareControlPlaneManager({
        db,
        secretStore: vault,
        fetchImpl: mockFetch,
        env: {},
      });

      const res = await mgr.provision({
        accountId: 'acc_001',
        zoneName: 'goodvibes.dev',
        daemonHostname: 'daemon.goodvibes.dev',
        tunnelName: 'gv-daemon',
        tunnelServiceUrl: 'http://127.0.0.1:4321',
        accessTeamDomain: 'goodvibes-team.cloudflareaccess.com',
        accessAllowedEmails: ['owner@goodvibes.dev'],
        components: {
          zeroTrustTunnel: true,
          dns: true,
          zeroTrustAccess: true,
        },
      });

      expect(res.ok).toBe(true);
      expect(res.tunnel?.id).toBe('tun_001');
      expect(res.tunnel?.cnameTarget).toBe('tun_001.cfargotunnel.com');
      expect(res.tunnel?.token).toBeUndefined(); // not leaked unless returnGeneratedSecrets=true
      expect(res.dnsRecords).toHaveLength(1);
      expect(res.dnsRecords[0]?.content).toBe('tun_001.cfargotunnel.com');
      expect(res.access?.appId).toBe('app_001');
      expect(res.access?.aud).toBe('aud_tag_001');
      expect(res.access?.policyIds).toEqual(['pol_non_identity', 'pol_allow']);

      // Verify ingress rule was configured with catch-all 404
      const ingressCall = apiCalls.find((c) => c.method === 'PUT' && c.path.endsWith('/configurations'));
      expect(ingressCall?.body).toEqual({
        config: {
          ingress: [
            { hostname: 'daemon.goodvibes.dev', service: 'http://127.0.0.1:4321' },
            { service: 'http_status:404' },
          ],
        },
      });

      // Verify vault holds tunnel token & access service token with explicit daemon-needed scope
      expect(vault.entries.get(CLOUDFLARE_TUNNEL_TOKEN_KEY)).toEqual({ value: tunnelSecret, scope: 'daemon-needed' });
      expect(vault.entries.get(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY)?.scope).toBe('daemon-needed');
      expect(JSON.parse(vault.entries.get(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY)?.value ?? '{}')).toEqual({
        clientId: accessClientId,
        clientSecret: accessClientSecret,
      });

      // Verify ZERO raw tokens or secrets exist anywhere in SQLite tables
      const stateDump = JSON.stringify(db.query('SELECT * FROM mod_cloudflare_state').all());
      const tunnelDump = JSON.stringify(db.query('SELECT * FROM mod_cloudflare_tunnels').all());
      const combinedDb = `${stateDump}\n${tunnelDump}`;
      expect(combinedDb).not.toContain(apiToken);
      expect(combinedDb).not.toContain(tunnelSecret);
      expect(combinedDb).not.toContain(accessClientSecret);

      // Tear down everything cleanly via disable()
      const disableRes = await mgr.disable({
        deleteTunnel: true,
        deleteDns: true,
        deleteAccess: true,
        clearVaultSecrets: true,
      });
      expect(disableRes.ok).toBe(true);
      expect(disableRes.remainingDeployed).toEqual([]);
      expect(apiCalls.some((c) => c.method === 'DELETE' && c.path === '/accounts/acc_001/access/apps/app_001')).toBe(true);
      expect(apiCalls.some((c) => c.method === 'DELETE' && c.path === '/accounts/acc_001/access/service_tokens/st_001')).toBe(true);
      expect(apiCalls.some((c) => c.method === 'DELETE' && c.path === '/zones/zone_001/dns_records/dns_001')).toBe(true);
      expect(apiCalls.some((c) => c.method === 'DELETE' && c.path === '/accounts/acc_001/cfd_tunnel/tun_001')).toBe(true);
      expect(vault.has?.(CLOUDFLARE_TUNNEL_TOKEN_KEY)).toBe(false);
      expect(vault.has?.(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY)).toBe(false);

      await mgr.dispose();
      db.close();
    });

    test('rolls back newly created tunnel without publishing DNS when Access provisioning fails', async () => {
      const deletedPaths: string[] = [];
      let dnsCreateCalls = 0;
      const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');
        if (method === 'GET' && path === '/accounts') return Response.json({ success: true, result: [{ id: 'acc_rb', name: 'RB' }] });
        if (method === 'GET' && path === '/zones') return Response.json({ success: true, result: [{ id: 'zone_rb', name: 'goodvibes.dev' }] });
        if (method === 'GET' && path === '/accounts/acc_rb/cfd_tunnel') return Response.json({ success: true, result: [] });
        if (method === 'POST' && path === '/accounts/acc_rb/cfd_tunnel') return Response.json({ success: true, result: { id: 'tun_rb', name: 'rb' } });
        if (method === 'PUT' && path.endsWith('/configurations')) return Response.json({ success: true, result: { config: { ingress: [] } } });
        if (method === 'GET' && path.endsWith('/token')) return Response.json({ success: true, result: 'rb-tunnel-secret' });
        if (method === 'GET' && path === '/zones/zone_rb/dns_records') return Response.json({ success: true, result: [] });
        if (method === 'POST' && path === '/zones/zone_rb/dns_records') {
          dnsCreateCalls += 1;
          return Response.json({ success: true, result: { id: 'dns_rb', type: 'CNAME', name: 'daemon.goodvibes.dev', content: 'tun_rb.cfargotunnel.com', proxied: true } });
        }
        if (method === 'GET' && path === '/accounts/acc_rb/access/service_tokens') {
          return Response.json({ success: false, errors: [{ message: 'Access permission denied' }] }, { status: 403 });
        }
        if (method === 'DELETE') {
          deletedPaths.push(path);
          return Response.json({ success: true, result: {} });
        }
        return Response.json({ success: true, result: {} });
      };

      const mgr = new CloudflareControlPlaneManager({
        fetchImpl: mockFetch,
        env: { CLOUDFLARE_API_TOKEN: 'cf_rb_token_123456' },
      });

      await expect(
        mgr.provision({
          accountId: 'acc_rb',
          zoneName: 'goodvibes.dev',
          daemonHostname: 'daemon.goodvibes.dev',
          tunnelServiceUrl: 'http://127.0.0.1:4321',
          components: { zeroTrustTunnel: true, dns: true, zeroTrustAccess: true },
        }),
      ).rejects.toThrow(/could not be set up/);

      // Access runs before DNS, so DNS was never published and the newly created tunnel was rolled back
      expect(dnsCreateCalls).toBe(0);
      expect(deletedPaths).toEqual([
        '/accounts/acc_rb/cfd_tunnel/tun_rb',
      ]);
      await mgr.dispose();
    });

    test('protects foreign DNS CNAME records and foreign Access applications from overwrite', async () => {
      const mutatedPaths: string[] = [];
      const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');
        if (method === 'PUT' || method === 'POST') mutatedPaths.push(`${method} ${path}`);

        if (method === 'GET' && path === '/accounts') return Response.json({ success: true, result: [{ id: 'acc_for', name: 'Acc' }] });
        if (method === 'GET' && path === '/zones') return Response.json({ success: true, result: [{ id: 'zone_for', name: 'goodvibes.dev' }] });
        if (method === 'GET' && path === '/accounts/acc_for/cfd_tunnel') {
          return Response.json({ success: true, result: [{ id: 'tun_for', name: 'gv-daemon', status: 'healthy' }] });
        }
        if (method === 'GET' && path === '/accounts/acc_for/cfd_tunnel/tun_for/configurations') {
          return Response.json({
            success: true,
            result: {
              config: {
                ingress: [
                  { hostname: 'other.goodvibes.dev', service: 'http://127.0.0.1:9000' },
                  { service: 'http_status:404' },
                ],
              },
            },
          });
        }
        if (method === 'PUT' && path === '/accounts/acc_for/cfd_tunnel/tun_for/configurations') {
          const body = JSON.parse(String(init?.body)) as { config: { ingress: Array<{ hostname?: string; service: string }> } };
          // Existing unrelated hostname rule MUST always be preserved!
          expect(body.config.ingress.some((r) => r.hostname === 'other.goodvibes.dev')).toBe(true);
          expect(body.config.ingress.at(-1)).toEqual({ service: 'http_status:404' });
          return Response.json({ success: true, result: body });
        }
        if (method === 'GET' && path === '/accounts/acc_for/cfd_tunnel/tun_for/token') {
          return Response.json({ success: true, result: 'for-tunnel-token' });
        }
        if (method === 'GET' && path === '/zones/zone_for/dns_records') {
          return Response.json({
            success: true,
            result: [{ id: 'dns_foreign', type: 'CNAME', name: 'daemon.goodvibes.dev', content: 'someone-else.example.net', proxied: true, comment: 'Hand-created by SRE' }],
          });
        }
        if (method === 'GET' && path === '/accounts/acc_for/access/service_tokens') {
          return Response.json({ success: true, result: [{ id: 'st_existing', name: ACCESS_APP_NAME }] });
        }
        if (method === 'GET' && path === '/accounts/acc_for/access/apps') {
          return Response.json({
            success: true,
            result: [{ id: 'app_foreign', name: 'Corporate SSO App', domain: 'daemon.goodvibes.dev', aud: 'foreign-aud' }],
          });
        }
        return Response.json({ success: true, result: [] });
      };

      const mgr = new CloudflareControlPlaneManager({
        fetchImpl: mockFetch,
        env: { CLOUDFLARE_API_TOKEN: 'cf_for_tok_123456' },
      });

      const res = await mgr.provision({
        accountId: 'acc_for',
        zoneName: 'goodvibes.dev',
        daemonHostname: 'daemon.goodvibes.dev',
        tunnelName: 'gv-daemon',
        tunnelServiceUrl: 'http://127.0.0.1:4321',
        components: { zeroTrustTunnel: true, dns: true, zeroTrustAccess: true },
      });

      expect(res.ok).toBe(false);
      expect(res.dnsRecords).toEqual([]);
      expect(res.access?.appId).toBeUndefined();
      expect(res.steps.some((s) => s.name === 'dns-daemon-cname' && s.status === 'warning')).toBe(true);
      expect(res.steps.some((s) => s.name === 'zero-trust-access-app' && s.status === 'warning')).toBe(true);
      expect(res.steps.some((s) => s.name === 'switch-on' && s.status === 'warning')).toBe(true);
      // Verify neither foreign DNS record nor foreign Access app was mutated
      expect(mutatedPaths.some((p) => p.includes('/dns_records'))).toBe(false);
      expect(mutatedPaths.some((p) => p.includes('/access/apps'))).toBe(false);

      // Re-provisioning on the SAME Access-attempted account with zeroTrustAccess=false MUST fail closed
      await expect(
        mgr.provision({
          accountId: 'acc_for',
          zoneName: 'goodvibes.dev',
          daemonHostname: 'daemon.goodvibes.dev',
          tunnelName: 'gv-daemon',
          tunnelServiceUrl: 'http://127.0.0.1:4321',
          components: { zeroTrustTunnel: true, dns: true, zeroTrustAccess: false },
        }),
      ).rejects.toMatchObject({ code: 'CLOUDFLARE_ACCESS_NOT_READY', status: 409 });

      // Also verify foreign DNS CNAME protection directly on a fresh manager when zeroTrustAccess is off:
      // conflicting foreign CNAME must NOT silently return ok=true / enabled=true and must revert tunnel ingress
      const dnsOnlyMgr = new CloudflareControlPlaneManager({
        fetchImpl: mockFetch,
        env: { CLOUDFLARE_API_TOKEN: 'cf_for_tok_123456' },
      });
      const dnsOnly = await dnsOnlyMgr.provision({
        accountId: 'acc_for',
        zoneName: 'goodvibes.dev',
        daemonHostname: 'daemon.goodvibes.dev',
        tunnelName: 'gv-daemon',
        tunnelServiceUrl: 'http://127.0.0.1:4321',
        components: { zeroTrustTunnel: true, dns: true, zeroTrustAccess: false },
      });
      expect(dnsOnly.ok).toBe(false);
      expect(dnsOnlyMgr.state.readConfig().enabled).toBe(false);
      expect(dnsOnly.dnsRecords).toEqual([]);
      expect(dnsOnly.steps.some((s) => s.name === 'dns-daemon-cname' && s.status === 'warning')).toBe(true);
      expect(dnsOnly.steps.some((s) => s.name === 'zero-trust-tunnel-config-revert' && s.status === 'ok')).toBe(true);
      expect(mutatedPaths.some((p) => p.includes('/dns_records'))).toBe(false);

      await dnsOnlyMgr.dispose();
      await mgr.dispose();
    });

    test('operational token record stores secret ONLY in vault, reuses matching signature, rotates & revokes superseded token, and enforces vault-over-env tier separation', async () => {
      const db = new Database(':memory:');
      const vault = createInMemoryVault();
      const bootstrapToken = ['cf', 'bootstrap', 'tok', '111222333'].join('_');
      const opToken1 = ['cf', 'narrow', 'op', 'tok1', '444555'].join('_');
      const opToken2 = ['cf', 'narrow', 'op', 'tok2', '666777'].join('_');
      const ambientEnvToken = ['cf', 'ambient', 'env', '888999'].join('_');

      let createCount = 0;
      const revokedIds: string[] = [];

      const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');
        if (method === 'GET' && path === '/accounts') return Response.json({ success: true, result: [{ id: 'acc_op', name: 'Op' }] });
        if (method === 'GET' && path === '/user/tokens/permission_groups') {
          return Response.json({
            success: true,
            result: [
              { id: 'pg_tunnel', name: 'Cloudflare Tunnel Write', scopes: ['com.cloudflare.api.account'] },
              { id: 'pg_access_app', name: 'Access: Apps and Policies Write', scopes: ['com.cloudflare.api.account'] },
              { id: 'pg_access_st', name: 'Access: Service Tokens Write', scopes: ['com.cloudflare.api.account'] },
            ],
          });
        }
        if (method === 'POST' && path === '/user/tokens') {
          createCount += 1;
          const body = JSON.parse(String(init?.body)) as { name: string; policies: unknown[] };
          return Response.json({
            success: true,
            result: {
              id: `tok_id_${createCount}`,
              name: body.name,
              status: 'active',
              value: createCount === 1 ? opToken1 : opToken2,
              policies: body.policies,
            },
          });
        }
        if (method === 'DELETE' && path.startsWith('/user/tokens/')) {
          revokedIds.push(path.slice('/user/tokens/'.length));
          return Response.json({ success: true, result: {} });
        }
        if (method === 'GET' && path === '/user/tokens/verify') {
          const auth = new Headers(init?.headers).get('authorization');
          if (createCount === 1) {
            expect(auth).toBe(`Bearer ${opToken1}`);
            return Response.json({ success: true, result: { id: 'tok_id_1', status: 'active' } });
          }
          expect(auth).toBe(`Bearer ${opToken2}`);
          return Response.json({ success: true, result: { id: 'tok_id_2', status: 'active' } });
        }
        return Response.json({ success: true, result: [] });
      };

      const mgr = new CloudflareControlPlaneManager({
        db,
        secretStore: vault,
        fetchImpl: mockFetch,
        env: { CLOUDFLARE_API_TOKEN: ambientEnvToken },
      });

      // 1. Mint operational token for tunnel only
      const first = await mgr.createOperationalToken({
        accountId: 'acc_op',
        bootstrapToken,
        components: { workers: false, queues: false, zeroTrustTunnel: true },
      });
      expect(first.reused).toBe(false);
      expect(first.tokenId).toBe('tok_id_1');
      expect(first.storedInVault).toBe(true);
      expect(first.token).toBeUndefined();
      expect(vault.entries.get(CLOUDFLARE_OPERATIONAL_TOKEN_KEY)).toEqual({ value: opToken1, scope: 'daemon-needed' });

      // 2. Reuse on identical signature (no extra POST /user/tokens)
      const reused = await mgr.createOperationalToken({
        accountId: 'acc_op',
        bootstrapToken,
        components: { workers: false, queues: false, zeroTrustTunnel: true },
      });
      expect(reused.reused).toBe(true);
      expect(reused.tokenId).toBe('tok_id_1');
      expect(createCount).toBe(1);

      // 3. Scope expansion rotates token & revokes previous token
      const rotated = await mgr.createOperationalToken({
        accountId: 'acc_op',
        bootstrapToken,
        components: { workers: false, queues: false, zeroTrustTunnel: true, zeroTrustAccess: true },
      });
      expect(rotated.reused).toBe(false);
      expect(rotated.tokenId).toBe('tok_id_2');
      expect(rotated.revokedPreviousTokenId).toBe('tok_id_1');
      expect(revokedIds).toEqual(['tok_id_1']);
      expect(vault.get(CLOUDFLARE_OPERATIONAL_TOKEN_KEY)).toBe(opToken2);

      // 4. Vault operational token strictly wins over ambient env CLOUDFLARE_API_TOKEN
      const validation = await mgr.validate({ accountId: 'acc_op' });
      expect(validation.valid).toBe(true);
      expect(validation.credentialTier).toBe('vault');

      // 5. SQLite contains ZERO raw tokens
      const rawSql = JSON.stringify(db.query('SELECT * FROM mod_cloudflare_state').all());
      expect(rawSql).not.toContain(bootstrapToken);
      expect(rawSql).not.toContain(opToken1);
      expect(rawSql).not.toContain(opToken2);
      expect(rawSql).not.toContain(ambientEnvToken);

      // 6. Strict vault-only mode refuses ambient env fallback
      const strictMgr = new CloudflareControlPlaneManager({
        secretStore: createInMemoryVault(),
        allowEnvFallback: false,
        env: { CLOUDFLARE_API_TOKEN: ambientEnvToken },
        fetchImpl: mockFetch,
      });
      await expect(strictMgr.validate()).rejects.toThrow(/has no key for Cloudflare/);

      await mgr.dispose();
      await strictMgr.dispose();
      db.close();
    });
  });

  describe('Contained cloudflared connector lifecycle', () => {
    test('spawns stub executable via spawnContainedProcess + buildSanitizedEnv without leaking argv token or daemon secrets, detects connection, and cleans up on dispose', async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'gv-cf-conn-'));
      const tokenDir = join(workDir, 'tok');
      const reportFile = join(workDir, 'stub-report.json');
      const stubBin = join(workDir, 'cloudflared-stub.sh');
      const tunnelSecret = ['cf', 'tun', 'connector', 'secret', '999888777'].join('_');
      const daemonOpenAi = ['dummy', 'openai', 'secret', 'abcdef1234'].join('_');
      const daemonCfApi = ['dummy', 'cf', 'api', 'token', 'zyxw9876'].join('_');

      // Shell stub that records argv, env, and token file contents, emits cloudflared connected line, and waits until SIGTERM
      writeFileSync(
        stubBin,
        [
          '#!/bin/sh',
          'if [ "$3" = "--help" ]; then',
          '  echo "   --token-file value  Read tunnel token from file"',
          '  exit 0',
          'fi',
          `OUT="${reportFile}"`,
          'TOKEN_FILE_VAL=""',
          'if [ "$4" = "--token-file" ] && [ -f "$5" ]; then',
          '  TOKEN_FILE_VAL=$(cat "$5")',
          'fi',
          'printf "ARGV=%s\\nOPENAI=%s\\nCF_API=%s\\nTUN_ENV=%s\\nLD_PRELOAD=%s\\nFILE_TOK=%s\\n" "$*" "${OPENAI_API_KEY:-}" "${CLOUDFLARE_API_TOKEN:-}" "${TUNNEL_TOKEN:-}" "${LD_PRELOAD:-}" "$TOKEN_FILE_VAL" > "$OUT"',
          'echo "2026-01-01T00:00:00Z INF Registered tunnel connection connIndex=0" >&2',
          'trap "exit 0" TERM INT',
          'while true; do sleep 1; done',
        ].join('\n'),
      );
      chmodSync(stubBin, 0o755);

      const connector = new CloudflareTunnelConnector({
        binary: stubBin,
        cwd: workDir,
        tokenFileFolder: tokenDir,
        tokenDelivery: 'auto',
        autoRestart: false,
        sandboxPolicy: 'host',
        baseEnv: {
          PATH: process.env['PATH'],
          HOME: process.env['HOME'],
          OPENAI_API_KEY: daemonOpenAi,
          CLOUDFLARE_API_TOKEN: daemonCfApi,
          LD_PRELOAD: '/tmp/evil.so',
        },
      });

      try {
        await connector.start({ tunnelId: 'tun_live_1', token: tunnelSecret });
        const settled = await connector.waitUntilSettled(5_000);
        expect(settled.state).toBe('connected');
        expect(settled.tunnelId).toBe('tun_live_1');
        expect(typeof settled.pid).toBe('number');

        // Verify token NEVER appeared in argv
        const argv = connector.getLastSpawnedArgv();
        expect(argv.join(' ')).not.toContain(tunnelSecret);
        expect(argv).toContain('--token-file');
        const tokenFileIdx = argv.indexOf('--token-file');
        const tokenFilePath = argv[tokenFileIdx + 1]!;
        expect(existsSync(tokenFilePath)).toBe(true);

        // Verify stub saw clean sanitized environment (ZERO daemon secret leakage!) and received token via 0600 file
        const report = readFileSync(reportFile, 'utf8');
        expect(report).not.toContain(daemonOpenAi);
        expect(report).not.toContain(daemonCfApi);
        expect(report).not.toContain('/tmp/evil.so');
        expect(report).toContain('OPENAI=\n');
        expect(report).toContain('CF_API=\n');
        expect(report).toContain('LD_PRELOAD=\n');
        expect(report).toContain('TUN_ENV=\n');
        expect(report).toContain(`FILE_TOK=${tunnelSecret}\n`);
        // Argv inside child process itself must not contain token
        const argvLine = report.split('\n').find((l) => l.startsWith('ARGV=')) ?? '';
        expect(argvLine).not.toContain(tunnelSecret);

        // Clean dispose stops child process and removes private token file
        await connector.dispose();
        expect(connector.status().state).toBe('stopped');
        expect(existsSync(tokenFilePath)).toBe(false);
      } finally {
        await connector.dispose();
        rmSync(workDir, { recursive: true, force: true });
      }
    });

    test('supports TUNNEL_TOKEN env delivery under OS containment without leaking daemon secrets or argv token', async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'gv-cf-env-'));
      const binDir = mkdtempSync(join(tmpdir(), 'gv-cf-bin-'));
      const reportFile = join(workDir, 'env-report.txt');
      const stubBin = join(binDir, 'cloudflared-env-stub.sh');
      const tunnelSecret = ['cf', 'env', 'tun', 'tok', '11223344'].join('_');
      const daemonSecret = ['daemon', 'anthropic', 'secret', '998877'].join('_');

      writeFileSync(
        stubBin,
        [
          '#!/bin/sh',
          `printf "ARGV=%s\\nTUN_ENV=%s\\nANTHROPIC=%s\\n" "$*" "\${TUNNEL_TOKEN:-}" "\${ANTHROPIC_API_KEY:-}" > "${reportFile}"`,
          'echo "INF Registered tunnel connection connIndex=0" >&2',
          'trap "exit 0" TERM INT',
          'while true; do sleep 1; done',
        ].join('\n'),
      );
      chmodSync(stubBin, 0o755);

      const connector = new CloudflareTunnelConnector({
        binary: stubBin,
        cwd: workDir,
        tokenDelivery: 'env',
        autoRestart: false,
        sandboxPolicy: 'contain',
        baseEnv: {
          PATH: process.env['PATH'],
          HOME: process.env['HOME'],
          ANTHROPIC_API_KEY: daemonSecret,
        },
      });

      try {
        await connector.start({ tunnelId: 'tun_env_1', token: tunnelSecret });
        const settled = await connector.waitUntilSettled(5_000);
        expect(settled.state).toBe('connected');
        expect(connector.getLastSpawnedArgv().join(' ')).not.toContain(tunnelSecret);

        const report = readFileSync(reportFile, 'utf8');
        expect(report).toContain(`TUN_ENV=${tunnelSecret}\n`);
        expect(report).toContain('ANTHROPIC=\n');
        expect(report).not.toContain(daemonSecret);
      } finally {
        await connector.dispose();
        rmSync(workDir, { recursive: true, force: true });
        rmSync(binDir, { recursive: true, force: true });
      }
    });
  });

  describe('Strictly lazy defineModule & RPC risk classification', () => {
    test('creates zero SQLite tables while disabled or after setup(), classifies all admin RPCs as admin, and disposes cleanly', async () => {
      const db = new Database(':memory:');
      const vault = createInMemoryVault();
      const mod = createCloudflareModule(undefined, {
        managerOptions: {
          db,
          secretStore: vault,
          env: {},
          fetchImpl: async () => Response.json({ success: true, result: [] }),
        },
      });

      // Before setup: ZERO SQLite tables
      const tablesBefore = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'").all();
      expect(tablesBefore).toEqual([]);

      const registeredRpcs = new Map<string, RpcMethodRegistration>();
      const ctx: ModuleContext = {
        registerRpc: (reg) => {
          registeredRpcs.set(reg.method, reg as RpcMethodRegistration);
        },
        registerTool: () => {},
        publishEvent: (_event: SessionEvent): EventEnvelope => ({
          seq: 1,
          eventId: 'evt-1',
          ts: Date.now(),
          event: _event,
        }),
      };

      await mod.setup(ctx);

      // Even after setup, ZERO SQLite tables created until an actual RPC accesses state
      const tablesAfterSetup = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'").all();
      expect(tablesAfterSetup).toEqual([]);

      // Verify all control-plane, token, provisioning, access, connector & mutating RPCs are riskClass: 'admin'
      const requiredAdminRpcs = [
        'cloudflare.status',
        'cloudflare.token.requirements.get',
        'cloudflare.token.create',
        'cloudflare.credentials.verify',
        'cloudflare.resources.list',
        'cloudflare.provision',
        'cloudflare.disable',
        'cloudflare.worker.verify',
        'cloudflare.tunnels.create',
        'cloudflare.tunnels.delete',
        'cloudflare.tunnels.config.get',
        'cloudflare.tunnels.config.update',
        'cloudflare.dns.upsert',
        'cloudflare.dns.delete',
        'cloudflare.access.apps.list',
        'cloudflare.access.apps.create',
        'cloudflare.access.apps.update',
        'cloudflare.access.apps.delete',
        'cloudflare.access.policies.list',
        'cloudflare.access.policies.create',
        'cloudflare.access.policies.update',
        'cloudflare.access.policies.delete',
        'cloudflare.access.jwt.verify',
        'cloudflare.connector.status',
        'cloudflare.connector.start',
        'cloudflare.connector.stop',
      ];
      for (const method of requiredAdminRpcs) {
        const reg = registeredRpcs.get(method);
        expect(reg, `Expected RPC ${method} to be registered`).toBeDefined();
        expect(reg?.riskClass, `Expected RPC ${method} to have riskClass "admin"`).toBe('admin');
      }

      // Calling cloudflare.status initializes schema lazily and reports not-ready status with zero secrets
      const statusRpc = registeredRpcs.get('cloudflare.status')!;
      const status = (await statusRpc.handler({})) as { enabled: boolean; ready: boolean; credentialTier: string };
      expect(status.enabled).toBe(false);
      expect(status.ready).toBe(false);
      expect(status.credentialTier).toBe('missing');

      const tablesAfterCall = db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .all()
        .map((r) => r.name);
      expect(tablesAfterCall).toEqual(['mod_cloudflare_state', 'mod_cloudflare_tunnels']);

      // Dispose cleanly
      await mod.dispose?.();
      db.close();
    });

    test('CloudflareService maintains full backwards compatibility', async () => {
      const svc = new CloudflareService(
        async () => Response.json({ success: true, result: [{ id: 'w1', modified_on: '2026-01-01T00:00:00Z' }] }),
        { CLOUDFLARE_API_TOKEN: ['cf', 'compat', 'tok', '12345'].join('_') },
      );
      const workers = await svc.listWorkers('acc_compat');
      expect(workers).toEqual([{ id: 'w1', modifiedOn: '2026-01-01T00:00:00Z' }]);
      await svc.dispose();
    });
  });
});
