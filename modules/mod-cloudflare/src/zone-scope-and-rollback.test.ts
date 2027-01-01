import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventEnvelope, ModuleContext, RpcMethodRegistration, SessionEvent } from '@goodvibes/contracts';
import {
  assertValidDnsRecordName,
  assertValidHostname,
  buildTokenPolicies,
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY,
  CloudflareAccessJwtVerifier,
  CloudflareAccessManager,
  CloudflareApiClient,
  CloudflareControlPlaneError,
  CloudflareControlPlaneManager,
  CloudflareTunnelConnector,
  createCloudflareModule,
  formatVaultSecretRef,
  validatePinnedCloudflareApiBaseUrl,
  type CloudflareSecretStorePort,
} from './index.ts';

function createInMemoryVault(): CloudflareSecretStorePort & { readonly data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get(key) {
      return data.get(key);
    },
    set(key, value) {
      data.set(key, value);
    },
    delete(key) {
      return data.delete(key);
    },
    has(key) {
      return data.has(key);
    },
  };
}

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

function signJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: KeyObject,
  alg: 'RS256' | 'ES256',
): string {
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig =
    alg === 'ES256'
      ? cryptoSign('sha256', Buffer.from(signingInput, 'ascii'), { key: privateKey, dsaEncoding: 'ieee-p1363' })
      : cryptoSign('sha256', Buffer.from(signingInput, 'ascii'), privateKey);
  return `${signingInput}.${b64url(sig)}`;
}

describe('mod-cloudflare', () => {
  test('refuses wildcard zone scope and requires resolved zone for DNS operational tokens', async () => {
    // Direct buildTokenPolicies refuses wildcard zone scope
    expect(() =>
      buildTokenPolicies(
        [
          {
            id: 'pg-dns',
            name: 'DNS Write',
            scope: 'com.cloudflare.api.account.zone',
            requirement: {
              component: 'dns',
              scope: 'zone',
              permission: 'DNS Write',
              reason: 'DNS records',
            },
          },
        ],
        'acc_1',
        undefined,
      ),
    ).toThrow(/zoneId is required/i);

    let mintedCount = 0;
    const mgr = new CloudflareControlPlaneManager({
      secretStore: createInMemoryVault(),
      env: {},
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'GET' && url.pathname.endsWith('/accounts')) {
          return Response.json({ success: true, result: [{ id: 'acc_multi', name: 'Multi' }] });
        }
        if (method === 'GET' && url.pathname.endsWith('/zones')) {
          const requestedName = url.searchParams.get('name');
          const allZones = [
            { id: 'zone_a', name: 'alpha.example.org' },
            { id: 'zone_b', name: 'beta.example.org' },
          ];
          const filtered = requestedName ? allZones.filter((z) => z.name === requestedName) : allZones;
          return Response.json({ success: true, result: filtered });
        }
        if (method === 'POST' && url.pathname.endsWith('/user/tokens')) {
          mintedCount += 1;
          return Response.json({ success: true, result: { id: 'tok_bad', name: 'bad', value: 'bad', policies: [] } });
        }
        return Response.json({ success: true, result: [] });
      },
    });

    const bootstrap = ['cf', 'boot', 'tok', '11111'].join('_');

    // Multi-zone account without zoneId/zoneName -> CLOUDFLARE_ZONE_REQUIRED
    let multiErr: unknown;
    try {
      await mgr.createOperationalToken({
        bootstrapToken: bootstrap,
        components: { workers: false, queues: false, dns: true },
      });
    } catch (err) {
      multiErr = err;
    }
    expect(multiErr).toBeInstanceOf(CloudflareControlPlaneError);
    expect((multiErr as CloudflareControlPlaneError).code).toBe('CLOUDFLARE_ZONE_REQUIRED');

    // Explicitly misspelled zoneName -> CLOUDFLARE_ZONE_NOT_FOUND
    let missingErr: unknown;
    try {
      await mgr.createOperationalToken({
        bootstrapToken: bootstrap,
        zoneName: 'typo.example.org',
        components: { workers: false, queues: false, dns: true },
      });
    } catch (err) {
      missingErr = err;
    }
    expect(missingErr).toBeInstanceOf(CloudflareControlPlaneError);
    expect((missingErr as CloudflareControlPlaneError).code).toBe('CLOUDFLARE_ZONE_NOT_FOUND');
    expect((missingErr as CloudflareControlPlaneError).status).toBe(404);
    expect(mintedCount).toBe(0);
  });

  test('rolls back Access app & newly written vault keys on policy failure, and revokes bad operational token', async () => {
    const vault = createInMemoryVault();
    const deletedResources: string[] = [];

    let dnsCreateCalls = 0;
    const mgr = new CloudflareControlPlaneManager({
      db: new Database(':memory:'),
      secretStore: vault,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'prov', 'tok', '22222'].join('_') },
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const p = url.pathname;

        if (method === 'GET' && p.endsWith('/accounts')) {
          return Response.json({ success: true, result: [{ id: 'acc_rb', name: 'Rollback' }] });
        }
        if (method === 'GET' && p.endsWith('/zones')) {
          return Response.json({ success: true, result: [{ id: 'zone_rb', name: 'rb.example.net' }] });
        }
        if (method === 'GET' && p.endsWith('/cfd_tunnel')) {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && p.endsWith('/cfd_tunnel')) {
          return Response.json({ success: true, result: { id: 'tun_rb', name: 'goodvibes-daemon', status: 'inactive' } });
        }
        if (method === 'PUT' && p.endsWith('/cfd_tunnel/tun_rb/configurations')) {
          return Response.json({ success: true, result: { config: { ingress: [] } } });
        }
        if (method === 'GET' && p.endsWith('/cfd_tunnel/tun_rb/token')) {
          return Response.json({ success: true, result: ['tun', 'secret', 'rb', '9999'].join('_') });
        }
        if (method === 'GET' && p.endsWith('/dns_records')) {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && p.endsWith('/dns_records')) {
          dnsCreateCalls += 1;
          return Response.json({ success: true, result: { id: 'dns_rb', type: 'CNAME', name: 'daemon.rb.example.net', content: 'tun_rb.cfargotunnel.com', proxied: true } });
        }
        if (method === 'GET' && p.endsWith('/access/service_tokens')) {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && p.endsWith('/access/service_tokens')) {
          return Response.json({
            success: true,
            result: {
              id: 'st_rb',
              name: 'GoodVibes Daemon',
              client_id: ['cid', 'rb', '1111'].join('_'),
              client_secret: ['csec', 'rb', '2222'].join('_'),
            },
          });
        }
        if (method === 'GET' && p.endsWith('/access/apps')) {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && p.endsWith('/access/apps')) {
          return Response.json({ success: true, result: { id: 'app_rb', name: 'GoodVibes Daemon', domain: 'daemon.rb.example.net', aud: 'aud_rb' } });
        }
        if (method === 'GET' && p.endsWith('/access/apps/app_rb/policies')) {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && p.endsWith('/access/apps/app_rb/policies')) {
          return Response.json({ success: false, errors: [{ message: 'policy quota exceeded' }] }, { status: 400 });
        }
        if (method === 'DELETE') {
          deletedResources.push(p);
          return Response.json({ success: true, result: {} });
        }
        return Response.json({ success: true, result: {} });
      },
    });

    await expect(
      mgr.provision({
        components: { zeroTrustTunnel: true, dns: true, zeroTrustAccess: true },
        daemonHostname: 'daemon.rb.example.net',
        tunnelServiceUrl: 'http://127.0.0.1:4242',
      }),
    ).rejects.toThrow(/policy quota exceeded/);

    // Access runs before DNS, so DNS was never created; newly created Access app, service token, and tunnel were ALL rolled back
    expect(dnsCreateCalls).toBe(0);
    expect(deletedResources).toContain('/client/v4/accounts/acc_rb/access/apps/app_rb');
    expect(deletedResources).toContain('/client/v4/accounts/acc_rb/access/service_tokens/st_rb');
    expect(deletedResources).toContain('/client/v4/accounts/acc_rb/cfd_tunnel/tun_rb');

    // Newly written vault keys were rolled back cleanly
    expect(vault.data.has(CLOUDFLARE_TUNNEL_TOKEN_KEY)).toBe(false);
    expect(vault.data.has(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY)).toBe(false);

    // Direct CloudflareAccessManager.createApp also deletes created app if policy creation fails
    const directDeletes: string[] = [];
    const directClient = new CloudflareApiClient(['cf', 'direct', 'tok', '3333'].join('_'), {
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'POST' && url.pathname.endsWith('/access/apps')) {
          return Response.json({ success: true, result: { id: 'app_direct', name: 'Test', domain: 'app.example.net' } });
        }
        if (method === 'POST' && url.pathname.endsWith('/policies')) {
          return Response.json({ success: false, errors: [{ message: 'invalid policy' }] }, { status: 400 });
        }
        if (method === 'DELETE') {
          directDeletes.push(url.pathname);
          return Response.json({ success: true, result: {} });
        }
        return Response.json({ success: true, result: {} });
      },
    });
    const accessMgr = new CloudflareAccessManager(directClient);
    await expect(
      accessMgr.createApp('acc_direct', {
        name: 'Test',
        domain: 'app.example.net',
        policies: [{ name: 'Allow Ops', decision: 'allow', include: [{ email: { email: 'ops@example.net' } }] }],
      }),
    ).rejects.toThrow(/invalid policy/);
    expect(directDeletes).toEqual(['/client/v4/accounts/acc_direct/access/apps/app_direct']);

    // Token policy verification failure calls revokeUserToken(created.id)
    const revokedTokens: string[] = [];
    const tokMgr = new CloudflareControlPlaneManager({
      secretStore: createInMemoryVault(),
      env: {},
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'GET' && url.pathname.endsWith('/accounts')) {
          return Response.json({ success: true, result: [{ id: 'acc_tok', name: 'Tok' }] });
        }
        if (method === 'GET' && url.pathname.endsWith('/user/tokens/permission_groups')) {
          return Response.json({
            success: true,
            result: [{ id: 'pg_tunnel', name: 'Cloudflare Tunnel Write', scopes: ['com.cloudflare.api.account'] }],
          });
        }
        if (method === 'POST' && url.pathname.endsWith('/user/tokens')) {
          // Return mismatched empty policies so verifyCreatedTokenPolicies throws
          return Response.json({
            success: true,
            result: { id: 'tok_orphan_123', name: 'bad', value: ['cf', 'orphan', '4444'].join('_'), policies: [] },
          });
        }
        if (method === 'DELETE' && url.pathname.includes('/user/tokens/')) {
          revokedTokens.push(url.pathname.split('/').at(-1)!);
          return Response.json({ success: true, result: {} });
        }
        return Response.json({ success: true, result: [] });
      },
    });

    await expect(
      tokMgr.createOperationalToken({
        bootstrapToken: ['cf', 'boot', 'tok', '5555'].join('_'),
        components: { workers: false, queues: false, zeroTrustTunnel: true },
      }),
    ).rejects.toThrow(/no permission policies/i);
    expect(revokedTokens).toEqual(['tok_orphan_123']);
  });

  test('rejects P-384 EC JWK under ES256, non-64-byte ES256 sig, crit header, and exp boundary now === exp', async () => {
    const p384 = generateKeyPairSync('ec', { namedCurve: 'P-384' });
    const p256 = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });

    const p384Jwk = { ...p384.publicKey.export({ format: 'jwk' }), kid: 'kid-p384', alg: 'ES256', use: 'sig' };
    const p256Jwk = { ...p256.publicKey.export({ format: 'jwk' }), kid: 'kid-p256', alg: 'ES256', use: 'sig' };
    const rsaJwk = { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'kid-rsa', alg: 'RS256', use: 'sig' };

    const verifier = new CloudflareAccessJwtVerifier({
      fetchImpl: async () => Response.json({ keys: [p384Jwk, p256Jwk, rsaJwk] }),
      nowFn: () => 1_700_000_000_000,
    });

    const exp = 1_700_000_100;
    const basePayload = {
      iss: 'https://acme.cloudflareaccess.com',
      aud: ['aud-123'],
      sub: 'user-1',
      exp,
      iat: 1_700_000_000,
    };

    // 1. P-384 EC key must be rejected (filtered out of JWKS -> unknown kid)
    const p384Jwt = signJwt({ alg: 'ES256', kid: 'kid-p384', typ: 'JWT' }, basePayload, p384.privateKey, 'ES256');
    await expect(
      verifier.verifyJwt(p384Jwt, { teamDomain: 'acme', expectedAud: 'aud-123', clockSkewSeconds: 0 }),
    ).rejects.toThrow(/Unknown Cloudflare Access JWT key id/i);

    // 2. Non-64-byte ES256 signature (e.g. 63 bytes) rejected before verify
    const badLenJwt = `${b64url(JSON.stringify({ alg: 'ES256', kid: 'kid-p256' }))}.${b64url(JSON.stringify(basePayload))}.${b64url(Buffer.alloc(63, 1))}`;
    await expect(
      verifier.verifyJwt(badLenJwt, { teamDomain: 'acme', expectedAud: 'aud-123', clockSkewSeconds: 0 }),
    ).rejects.toThrow(/64 bytes/i);

    // 3. `crit` header field rejected
    const critJwt = signJwt({ alg: 'RS256', kid: 'kid-rsa', typ: 'JWT', crit: ['exp'] }, basePayload, rsa.privateKey, 'RS256');
    await expect(
      verifier.verifyJwt(critJwt, { teamDomain: 'acme', expectedAud: 'aud-123', clockSkewSeconds: 0 }),
    ).rejects.toThrow(/critical header extension/i);

    // 4. `exp` boundary: nowMs === exp * 1000 AND exp * 1000 + 500 rejected when clockSkewSeconds === 0; exp * 1000 - 1 passes
    const validP256Jwt = signJwt({ alg: 'ES256', kid: 'kid-p256', typ: 'JWT' }, basePayload, p256.privateKey, 'ES256');
    await expect(
      verifier.verifyJwt(validP256Jwt, { teamDomain: 'acme', expectedAud: 'aud-123', clockSkewSeconds: 0, nowMs: exp * 1_000 }),
    ).rejects.toThrow(/expired/i);
    await expect(
      verifier.verifyJwt(validP256Jwt, { teamDomain: 'acme', expectedAud: 'aud-123', clockSkewSeconds: 0, nowMs: exp * 1_000 + 500 }),
    ).rejects.toThrow(/expired/i);

    const ok = await verifier.verifyJwt(validP256Jwt, {
      teamDomain: 'acme',
      expectedAud: 'aud-123',
      clockSkewSeconds: 0,
      nowMs: exp * 1_000 - 1,
    });
    expect(ok.valid).toBe(true);
    expect(ok.identity.sub).toBe('user-1');
  });

  test('blocks non-443 port, /client/v4evil prefix, and /../../cdn-cgi/trace path traversal', async () => {
    expect(() => validatePinnedCloudflareApiBaseUrl('https://api.cloudflare.com:8443/client/v4')).toThrow(/port 443/i);
    expect(() => validatePinnedCloudflareApiBaseUrl('https://api.cloudflare.com/client/v4evil')).toThrow(/\/client\/v4/i);
    expect(validatePinnedCloudflareApiBaseUrl('https://api.cloudflare.com/client/v4/')).toBe('https://api.cloudflare.com/client/v4');

    let fetchCalls = 0;
    const client = new CloudflareApiClient(['cf', 'pin', 'tok', '6666'].join('_'), {
      fetchImpl: async () => {
        fetchCalls += 1;
        return Response.json({ success: true, result: {} });
      },
    });

    await expect(client.requestRaw('/../../cdn-cgi/trace')).rejects.toThrow(/escaped pinned endpoint/i);
    await expect(client.requestRaw('user/tokens/verify')).rejects.toThrow(/must start with \//i);
    expect(fetchCalls).toBe(0);
  });

  test('stop() during probeTokenFileSupport spawns zero processes and leaves zero token files; resolveWorkingDir() falls back to tmpdir()', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'gv-cf-probe-race-'));
    const stubBin = join(folder, 'cloudflared-stub');
    writeFileSync(stubBin, '#!/bin/sh\necho "should never run"\n', { mode: 0o755 });

    try {
      let resolveProbe!: (val: boolean) => void;
      let probeEntered!: () => void;
      const probePromise = new Promise<boolean>((resolve) => {
        resolveProbe = resolve;
      });
      const probeStarted = new Promise<void>((resolve) => {
        probeEntered = resolve;
      });

      const connector = new CloudflareTunnelConnector({
        binary: stubBin,
        tokenFileFolder: folder,
        tokenDelivery: 'auto',
        supportsTokenFile: () => {
          probeEntered();
          return probePromise;
        },
        autoRestart: false,
      });

      const startPromise = connector.start({
        tunnelId: 'tun-race',
        token: ['cf', 'race', 'tok', '7777'].join('_'),
      });

      // Wait until probeTokenFileSupport is actually in flight, then stop()
      await probeStarted;
      await connector.stop();
      resolveProbe(true);
      await startPromise;

      // Zero processes spawned and zero .tok files written
      expect(connector.getLastSpawnedArgv()).toEqual([]);
      const tokFiles = readdirSync(folder).filter((f) => f.endsWith('.tok'));
      expect(tokFiles).toEqual([]);

      // resolveWorkingDir() rejects unsafe cwd (/, /etc, ~/.goodvibes, and $HOME when distinct from tmpdir)
      const gvHome = join(homedir(), '.goodvibes');
      const unsafeDirs = ['/', '/etc', gvHome, ...(homedir() !== tmpdir() ? [homedir()] : [])];
      for (const unsafeDir of unsafeDirs) {
        const c = new CloudflareTunnelConnector({ cwd: unsafeDir });
        const resolved = c.resolveWorkingDir();
        expect(resolved).not.toBe('/');
        expect(resolved).not.toBe('/etc');
        expect(resolved).not.toBe(gvHome);
        if (homedir() !== tmpdir()) {
          expect(resolved).not.toBe(homedir());
        }
        expect(existsSync(resolved)).toBe(true);
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test('manager.verify() probes /batch/health, fails when down/redirected, and never leaks workerClientToken to mismatched origins', async () => {
    const vault = createInMemoryVault();
    const clientToken = ['cf', 'wrk', 'client', '8888'].join('_');
    vault.set(CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY, clientToken);

    const seenRequests: Array<{ readonly url: string; readonly auth: string | null; readonly redirect: string | undefined }> = [];
    let workerStatus = 200;

    const mgr = new CloudflareControlPlaneManager({
      db: new Database(':memory:'),
      secretStore: vault,
      env: {},
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const headers = new Headers(init?.headers);
        seenRequests.push({
          url,
          auth: headers.get('authorization'),
          redirect: init?.redirect,
        });
        if (workerStatus === 302) {
          return new Response('', { status: 302, headers: { location: 'https://evil.example.net/steal' } });
        }
        return new Response(JSON.stringify({ ok: workerStatus === 200 }), { status: workerStatus });
      },
    });

    mgr.state.updateConfig({ workerBaseUrl: 'https://trusted-worker.example.com' });

    // 1. Matching origin sends stored workerClientToken and succeeds
    const okRes = await mgr.verify({ workerBaseUrl: 'https://trusted-worker.example.com' });
    expect(okRes.ok).toBe(true);
    expect(okRes.workerHealth).toEqual({ ok: true, status: 200 });
    expect(seenRequests[0]?.url).toBe('https://trusted-worker.example.com/batch/health');
    expect(seenRequests[0]?.auth).toBe(`Bearer ${clientToken}`);
    expect(seenRequests[0]?.redirect).toBe('error');

    // 2. Mismatched origin MUST NOT receive stored workerClientToken
    const mismatchRes = await mgr.verify({ workerBaseUrl: 'https://other-worker.example.com' });
    expect(mismatchRes.ok).toBe(true);
    expect(seenRequests[1]?.url).toBe('https://other-worker.example.com/batch/health');
    expect(seenRequests[1]?.auth).toBeNull();

    // 3. Worker down (503) folds into overall ok: false
    workerStatus = 503;
    const downRes = await mgr.verify({ workerBaseUrl: 'https://trusted-worker.example.com' });
    expect(downRes.ok).toBe(false);
    expect(downRes.workerHealth?.ok).toBe(false);
    expect(downRes.workerHealth?.status).toBe(503);

    // 4. Redirect (302) fails closed
    workerStatus = 302;
    const redirectRes = await mgr.verify({ workerBaseUrl: 'https://trusted-worker.example.com' });
    expect(redirectRes.ok).toBe(false);
    expect(redirectRes.workerHealth?.ok).toBe(false);
    expect(redirectRes.workerHealth?.status).toBe(302);
  });

  test('status() lists what there is in an earlier account and new tunnel overwrites stale vault token', async () => {
    const vault = createInMemoryVault();
    const staleToken = ['old', 'stale', 'tun', '0001'].join('_');
    const freshToken = ['new', 'fresh', 'tun', '0002'].join('_');
    vault.set(CLOUDFLARE_TUNNEL_TOKEN_KEY, staleToken);

    const mgr = new CloudflareControlPlaneManager({
      db: new Database(':memory:'),
      secretStore: vault,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'p25', 'tok', '9999'].join('_') },
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'GET' && url.pathname.endsWith('/accounts')) {
          return Response.json({ success: true, result: [{ id: 'acc_new', name: 'New' }] });
        }
        if (method === 'GET' && url.pathname.endsWith('/cfd_tunnel')) {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && url.pathname.endsWith('/cfd_tunnel')) {
          return Response.json({ success: true, result: { id: 'tun_new', name: 'goodvibes-daemon', status: 'inactive' } });
        }
        if (method === 'GET' && url.pathname.endsWith('/cfd_tunnel/tun_new/token')) {
          return Response.json({ success: true, result: freshToken });
        }
        return Response.json({ success: true, result: {} });
      },
    });

    // Provisioned resources belong to acc_old while config points to acc_new
    mgr.state.updateConfig({
      accountId: 'acc_new',
      tunnelTokenRef: formatVaultSecretRef(CLOUDFLARE_TUNNEL_TOKEN_KEY),
    });
    mgr.state.mergeProvisioned({
      accountId: 'acc_old',
      tunnel: { id: 'tun_old', name: 'old-tunnel' },
    });

    const st = await mgr.status();
    expect(st.deployed).toEqual([{ kind: 'tunnel', id: 'tun_old', message: 'The tunnel old-tunnel, in another account' }]);
    expect(st.configured.tunnel).toBe(false);

    // Creating a new tunnel overwrites stale vault tunnel token even when tunnelTokenRef was pre-configured
    await mgr.provision({
      accountId: 'acc_new',
      components: { zeroTrustTunnel: true, dns: false, zeroTrustAccess: false },
    });
    expect(vault.data.get(CLOUDFLARE_TUNNEL_TOKEN_KEY)).toBe(freshToken);
    // What there is in the earlier account is not forgotten.
    expect((await mgr.status()).deployed.map(({ id }) => id)).toEqual(['tun_new', 'tun_old']);
  });

  test('enforces riskClass === "admin" on tunnels.list, dns.list, workers.list, and cloudflare_tunnels tool', async () => {
    const mod = createCloudflareModule(undefined, {
      managerOptions: {
        db: new Database(':memory:'),
        secretStore: createInMemoryVault(),
        env: {},
        fetchImpl: async () => Response.json({ success: true, result: [] }),
      },
    });

    const rpcs = new Map<string, RpcMethodRegistration>();
    type RegisteredTool = Parameters<NonNullable<ModuleContext['registerTool']>>[0];
    const tools = new Map<string, RegisteredTool>();
    const ctx: ModuleContext = {
      registerRpc: (reg) => {
        rpcs.set(reg.method, reg as RpcMethodRegistration);
      },
      registerTool: (tool) => {
        tools.set(tool.name, tool);
      },
      publishEvent: (_event: SessionEvent): EventEnvelope => ({
        seq: 1,
        eventId: 'evt-r1',
        ts: Date.now(),
        event: _event,
      }),
    };

    await mod.setup(ctx);
    expect(rpcs.get('cloudflare.tunnels.list')?.riskClass).toBe('admin');
    expect(rpcs.get('cloudflare.dns.list')?.riskClass).toBe('admin');
    expect(rpcs.get('cloudflare.workers.list')?.riskClass).toBe('admin');
    expect(tools.get('cloudflare_tunnels')?.riskClass).toBe('admin');
    await mod.dispose?.();
  });

  test('rotates expired operational tokens, handles 404 idempotently on disable, clears operational token record, and serializes writes', async () => {
    let nowMs = 1_700_000_000_000;
    let tokenSeq = 0;
    const vault = createInMemoryVault();
    const trace: string[] = [];
    let releaseFirstProvision!: () => void;
    let firstProvisionEntered!: () => void;
    const firstProvisionGate = new Promise<void>((resolve) => {
      releaseFirstProvision = resolve;
    });
    const firstProvisionStarted = new Promise<void>((resolve) => {
      firstProvisionEntered = resolve;
    });
    let slowProvisionOnce = false;

    const mgr = new CloudflareControlPlaneManager({
      db: new Database(':memory:'),
      secretStore: vault,
      env: {},
      nowFn: () => nowMs,
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const p = url.pathname;

        if (method === 'GET' && p.endsWith('/accounts')) {
          if (slowProvisionOnce) {
            slowProvisionOnce = false;
            trace.push('provision:start');
            firstProvisionEntered();
            await firstProvisionGate;
            trace.push('provision:end');
          }
          return Response.json({ success: true, result: [{ id: 'acc_ser', name: 'Ser' }] });
        }
        if (method === 'GET' && p.endsWith('/user/tokens/permission_groups')) {
          return Response.json({
            success: true,
            result: [{ id: 'pg_tun', name: 'Cloudflare Tunnel Write', scopes: ['com.cloudflare.api.account'] }],
          });
        }
        if (method === 'POST' && p.endsWith('/user/tokens')) {
          tokenSeq += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { policies?: unknown[] };
          return Response.json({
            success: true,
            result: {
              id: `tok_op_${tokenSeq}`,
              name: `op-${tokenSeq}`,
              value: ['cf', 'op', 'tok', String(tokenSeq), 'abcd'].join('_'),
              policies: body.policies ?? [{ effect: 'allow', permission_groups: [{ id: 'pg_tun' }], resources: { 'com.cloudflare.api.account.acc_ser': '*' } }],
            },
          });
        }
        if (method === 'GET' && p.endsWith('/user/tokens/verify')) {
          if (trace.includes(`delete:tok_op_${tokenSeq}`)) return Response.json({ success: false, errors: [{ message: 'Invalid API Token' }] }, { status: 401 });
          return Response.json({ success: true, result: { id: `tok_op_${tokenSeq}`, status: 'active' } });
        }
        if (method === 'GET' && p.endsWith('/cfd_tunnel')) {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && p.endsWith('/cfd_tunnel')) {
          return Response.json({ success: true, result: { id: 'tun_ser', name: 'goodvibes-daemon', status: 'inactive' } });
        }
        if (method === 'GET' && p.endsWith('/cfd_tunnel/tun_ser/token')) {
          return Response.json({ success: true, result: ['tun', 'ser', 'tok', '1234'].join('_') });
        }
        if (method === 'DELETE') {
          trace.push(`delete:${p.split('/').at(-1)}`);
          // Simulate 404 already-removed on remote deletes
          return Response.json({ success: false, errors: [{ message: 'Not Found' }] }, { status: 404 });
        }
        return Response.json({ success: true, result: {} });
      },
    });

    const bootstrap = ['cf', 'boot', 'ser', '0000'].join('_');
    const expiresOn = new Date(nowMs + 60_000).toISOString();
    const first = await mgr.createOperationalToken({
      bootstrapToken: bootstrap,
      components: { workers: false, queues: false, zeroTrustTunnel: true },
      expiresOn,
    });
    expect(first.reused).toBe(false);
    expect(first.tokenId).toBe('tok_op_1');

    // Before expiry -> reused
    const reused = await mgr.createOperationalToken({
      bootstrapToken: bootstrap,
      components: { workers: false, queues: false, zeroTrustTunnel: true },
      expiresOn,
    });
    expect(reused.reused).toBe(true);
    expect(reused.tokenId).toBe('tok_op_1');

    // Advance past expiresOn -> rotated, NOT reused!
    nowMs += 60_001;
    const rotated = await mgr.createOperationalToken({
      bootstrapToken: bootstrap,
      components: { workers: false, queues: false, zeroTrustTunnel: true },
      expiresOn: new Date(nowMs + 60_000).toISOString(),
    });
    expect(rotated.reused).toBe(false);
    expect(rotated.tokenId).toBe('tok_op_2');

    // Serialize concurrent provision + disable
    trace.length = 0;
    slowProvisionOnce = true;
    const p1 = mgr.provision({
      components: { zeroTrustTunnel: true, dns: false, zeroTrustAccess: false },
    });
    await firstProvisionStarted;

    const p2 = mgr.disable({
      deleteTunnel: true,
      revokeOperationalToken: true,
      clearVaultSecrets: true,
    });

    // Even before releasing p1, disable MUST NOT have deleted yet
    await Promise.resolve();
    expect(trace).toEqual(['provision:start']);

    releaseFirstProvision();
    await p1;
    const disRes = await p2;

    expect(disRes.ok).toBe(true);
    expect(trace.indexOf('provision:end')).toBeLessThan(trace.indexOf('delete:tun_ser'));

    // 404 during disable still cleared vault secrets, operational token record, and config refs
    expect(vault.data.has(CLOUDFLARE_OPERATIONAL_TOKEN_KEY)).toBe(false);
    expect(mgr.operationalTokens.readRecord()).toBeNull();
    const afterStatus = await mgr.status();
    expect(afterStatus.configured.operationalToken).toBe(false);
    expect(afterStatus.config.apiTokenRef).toBe('');
    expect(afterStatus.config.tunnelTokenRef).toBe('');
  });

  test('rejects all-numeric TLD in hostnames and allows RFC 8552 underscore labels in DNS record names only', () => {
    expect(() => assertValidHostname('1.2')).toThrow(/is not a name on the internet/);
    expect(() => assertValidHostname('_acme-challenge.example.com')).toThrow(/is not a name on the internet/);

    expect(assertValidDnsRecordName('_acme-challenge.example.com')).toBe('_acme-challenge.example.com');
    expect(assertValidDnsRecordName('_DMARC.Example.COM.')).toBe('_dmarc.example.com');
    expect(assertValidDnsRecordName('_443._tcp.example.com')).toBe('_443._tcp.example.com');

    expect(() => assertValidDnsRecordName('1.2')).toThrow(/is not a name on the internet/);
    expect(assertValidDnsRecordName('*.example.com')).toBe('*.example.com');
    expect(() => assertValidDnsRecordName('a.*.example.com')).toThrow(/is not a name on the internet/);
    expect(() => assertValidDnsRecordName('foo._bar')).toThrow(/is not a name on the internet/);
  });
});
