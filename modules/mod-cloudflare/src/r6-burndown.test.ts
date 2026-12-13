import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  CloudflareAccessJwtVerifier,
  CloudflareApiClient,
  CloudflareControlPlaneError,
  CloudflareControlPlaneManager,
  CloudflareTunnelConnector,
  validateTunnelIngressService,
  type CloudflareSecretStorePort,
} from './index.ts';

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

function signTestJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
): string {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const sig = cryptoSign('sha256', Buffer.from(`${h}.${p}`, 'ascii'), privateKey);
  return `${h}.${p}.${b64url(sig)}`;
}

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

function writeQuickCloudflaredStub(stubBin: string): void {
  writeFileSync(
    stubBin,
    [
      '#!/bin/sh',
      'if [ "$3" = "--help" ]; then',
      '  echo "   --token-file value  Read tunnel token from file"',
      '  exit 0',
      'fi',
      'echo "INF Registered tunnel connection connIndex=0" >&2',
      'while true; do read _ || exit 0; done',
    ].join('\n') + '\n',
    { mode: 0o755 },
  );
}

describe('mod-cloudflare R6 burn-down regressions', () => {
  test('[P1-1] validateTunnelIngressService blocks percent-encoded cloud IMDS hosts, query strings, and fragments on non-HTTP ingress schemes', () => {
    const blockedTargets = [
      'tcp://169%2e254.169.254:80',
      'tcp://%31%36%39.254.169.254:80',
      'tcp://m%65tadata.google.internal:80',
      'ssh://%31%30%30.100.100.200:22',
      'rdp://169%2e254.169.254:3389',
      'ws://[fd00:ec2::254%25eth0]:80',
      'tcp://127.0.0.1:80?x=1',
      'tcp://127.0.0.1:80#frag',
      'ssh://127.0.0.1:22?user=root',
      'ws://127.0.0.1:8080/ws?token=abc',
      'wss://127.0.0.1:8443/ws#section',
    ];

    for (const target of blockedTargets) {
      let caught: unknown;
      try {
        validateTunnelIngressService(target);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CloudflareControlPlaneError);
      const cfErr = caught as CloudflareControlPlaneError;
      expect(cfErr.code).toBe('CLOUDFLARE_INVALID_INGRESS');
      expect(cfErr.status).toBe(400);
    }

    // Legitimate non-HTTP and HTTP ingress targets remain permitted
    expect(validateTunnelIngressService('tcp://127.0.0.1:22')).toBe('tcp://127.0.0.1:22');
    expect(validateTunnelIngressService('ssh://127.0.0.1:22')).toBe('ssh://127.0.0.1:22');
    expect(validateTunnelIngressService('rdp://10.0.0.5:3389')).toBe('rdp://10.0.0.5:3389');
    expect(validateTunnelIngressService('ws://127.0.0.1:8080/ws')).toBe('ws://127.0.0.1:8080/ws');
    expect(validateTunnelIngressService('wss://daemon.corp.io:8443/ws')).toBe('wss://daemon.corp.io:8443/ws');
    expect(validateTunnelIngressService('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
    expect(validateTunnelIngressService('http_status:404')).toBe('http_status:404');
  });

  test('[P2-1] CloudflareAccessJwtVerifier fails closed on non-finite/out-of-range clockSkewSeconds and nowMs, and sanitizes non-finite constructor options', async () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'rsa-r6-1', alg: 'RS256', use: 'sig' };
    const fixedNowMs = 1_700_000_000_000;
    const fixedNowSec = Math.floor(fixedNowMs / 1_000);
    let jwksFetchCount = 0;

    const verifier = new CloudflareAccessJwtVerifier({
      nowFn: () => fixedNowMs,
      jwksTtlMs: Number.NaN,
      minRefreshIntervalMs: Number.NaN,
      timeoutMs: Number.NaN,
      fetchImpl: async () => {
        jwksFetchCount += 1;
        return Response.json({ keys: [jwk] });
      },
    });

    const expiredJwt = signTestJwt(
      { alg: 'RS256', kid: 'rsa-r6-1', typ: 'JWT' },
      {
        iss: 'https://r6team.cloudflareaccess.com',
        aud: ['aud-r6'],
        sub: 'user-r6',
        iat: fixedNowSec - 3600,
        nbf: fixedNowSec - 3600,
        exp: fixedNowSec - 600,
      },
      rsa.privateKey,
    );

    const validJwt = signTestJwt(
      { alg: 'RS256', kid: 'rsa-r6-1', typ: 'JWT' },
      {
        iss: 'https://r6team.cloudflareaccess.com',
        aud: ['aud-r6'],
        sub: 'user-r6',
        iat: fixedNowSec - 10,
        nbf: fixedNowSec - 10,
        exp: fixedNowSec + 600,
      },
      rsa.privateKey,
    );

    // Non-finite / out-of-range clockSkewSeconds MUST fail closed (never bypass expired exp!)
    for (const badSkew of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 301]) {
      await expect(
        verifier.verifyJwt(expiredJwt, {
          teamDomain: 'r6team',
          expectedAud: 'aud-r6',
          clockSkewSeconds: badSkew,
        }),
      ).rejects.toThrow(CloudflareControlPlaneError);
    }

    // Non-finite nowMs MUST fail closed
    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      await expect(
        verifier.verifyJwt(expiredJwt, {
          teamDomain: 'r6team',
          expectedAud: 'aud-r6',
          nowMs: badNow,
        }),
      ).rejects.toThrow(CloudflareControlPlaneError);
    }

    // Non-finite nowFn MUST fail closed even when options.nowMs is omitted
    const brokenClockVerifier = new CloudflareAccessJwtVerifier({
      nowFn: () => Number.NaN,
      fetchImpl: async () => Response.json({ keys: [jwk] }),
    });
    await expect(
      brokenClockVerifier.verifyJwt(expiredJwt, {
        teamDomain: 'r6team',
        expectedAud: 'aud-r6',
      }),
    ).rejects.toThrow(CloudflareControlPlaneError);

    // Constructor with NaN jwksTtlMs / minRefreshIntervalMs / timeoutMs still verifies valid JWT,
    // caches JWKS (no repeated fetches), and enforces unknown-kid refresh cooldown!
    const res1 = await verifier.verifyJwt(validJwt, { teamDomain: 'r6team', expectedAud: 'aud-r6' });
    expect(res1.valid).toBe(true);
    expect(jwksFetchCount).toBe(1);

    const res2 = await verifier.verifyJwt(validJwt, { teamDomain: 'r6team', expectedAud: 'aud-r6' });
    expect(res2.valid).toBe(true);
    expect(jwksFetchCount).toBe(1);

    // Unknown kid during sanitized minRefreshIntervalMs cooldown MUST NOT trigger another fetch
    const unknownKidJwt = signTestJwt(
      { alg: 'RS256', kid: 'unknown-kid-r6', typ: 'JWT' },
      {
        iss: 'https://r6team.cloudflareaccess.com',
        aud: ['aud-r6'],
        sub: 'user-r6',
        exp: fixedNowSec + 600,
      },
      rsa.privateKey,
    );
    await expect(
      verifier.verifyJwt(unknownKidJwt, { teamDomain: 'r6team', expectedAud: 'aud-r6' }),
    ).rejects.toThrow(/Unknown Cloudflare Access JWT key id/i);
    expect(jwksFetchCount).toBe(1);

    // Symmetry check: CloudflareApiClient also sanitizes NaN timeoutMs without throwing RangeError
    const apiClient = new CloudflareApiClient('cf-api-fixture-token-value', {
      timeoutMs: Number.NaN,
      fetchImpl: async () => Response.json({ success: true, result: { id: 'tok_1', status: 'active' } }),
    });
    const verified = await apiClient.verifyToken();
    expect(verified.status).toBe('active');
  });

  test('[P2-2] cross-account provision() and createOperationalToken() isolate account-scoped config and reset stale fields on account switch', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname.replace('/client/v4', '');

      if (method === 'GET' && path === '/accounts') {
        return Response.json({
          success: true,
          result: [
            { id: 'acc_A', name: 'Alpha' },
            { id: 'acc_B', name: 'Beta' },
            { id: 'acc_C', name: 'Gamma' },
          ],
        });
      }
      if (method === 'GET' && path === '/zones') {
        const acc = url.searchParams.get('account.id');
        if (acc === 'acc_A') {
          return Response.json({ success: true, result: [{ id: 'zone_A', name: 'alpha.corp.io', status: 'active', account: { id: 'acc_A' } }] });
        }
        if (acc === 'acc_B') {
          return Response.json({ success: true, result: [{ id: 'zone_B', name: 'beta.corp.io', status: 'active', account: { id: 'acc_B' } }] });
        }
        if (acc === 'acc_C') {
          return Response.json({ success: true, result: [{ id: 'zone_C', name: 'gamma.corp.io', status: 'active', account: { id: 'acc_C' } }] });
        }
      }
      if (method === 'GET' && path === '/zones/zone_A') {
        return Response.json({ success: true, result: { id: 'zone_A', name: 'alpha.corp.io', status: 'active', account: { id: 'acc_A' } } });
      }
      if (method === 'GET' && path === '/zones/zone_B') {
        return Response.json({ success: true, result: { id: 'zone_B', name: 'beta.corp.io', status: 'active', account: { id: 'acc_B' } } });
      }
      if (method === 'GET' && path === '/zones/zone_C') {
        return Response.json({ success: true, result: { id: 'zone_C', name: 'gamma.corp.io', status: 'active', account: { id: 'acc_C' } } });
      }
      if (method === 'GET' && /^\/accounts\/(acc_A|acc_B)\/cfd_tunnel$/.test(path)) {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/accounts/acc_A/cfd_tunnel') {
        return Response.json({ success: true, result: { id: 'tun_A', name: 'goodvibes-daemon', status: 'inactive' } });
      }
      if (method === 'POST' && path === '/accounts/acc_B/cfd_tunnel') {
        return Response.json({ success: true, result: { id: 'tun_B', name: 'goodvibes-daemon', status: 'inactive' } });
      }
      if (method === 'PUT' && /^\/accounts\/(acc_A|acc_B)\/cfd_tunnel\/(tun_A|tun_B)\/configurations$/.test(path)) {
        return Response.json({ success: true, result: { config: { ingress: [{ service: 'http_status:404' }] } } });
      }
      if (method === 'GET' && path === '/accounts/acc_A/cfd_tunnel/tun_A/token') {
        return Response.json({ success: true, result: 'tunnel-token-alpha-value' });
      }
      if (method === 'GET' && path === '/accounts/acc_B/cfd_tunnel/tun_B/token') {
        return Response.json({ success: true, result: 'tunnel-token-beta-value' });
      }
      if (method === 'GET' && /^\/accounts\/(acc_A|acc_B)\/access\/service_tokens$/.test(path)) {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/accounts/acc_A/access/service_tokens') {
        return Response.json({ success: true, result: { id: 'st_A', name: 'GoodVibes Daemon', client_id: 'cid_A', client_secret: 'csec_alpha_val' } });
      }
      if (method === 'POST' && path === '/accounts/acc_B/access/service_tokens') {
        return Response.json({ success: true, result: { id: 'st_B', name: 'GoodVibes Daemon', client_id: 'cid_B', client_secret: 'csec_beta_val' } });
      }
      if (method === 'GET' && /^\/accounts\/(acc_A|acc_B)\/access\/apps$/.test(path)) {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/accounts/acc_A/access/apps') {
        return Response.json({ success: true, result: { id: 'app_A', name: 'GoodVibes Daemon', domain: 'daemon.alpha.corp.io', aud: 'aud_A' } });
      }
      if (method === 'POST' && path === '/accounts/acc_B/access/apps') {
        return Response.json({ success: true, result: { id: 'app_B', name: 'GoodVibes Daemon', domain: 'daemon.beta.corp.io', aud: 'aud_B' } });
      }
      if (method === 'GET' && /^\/accounts\/(acc_A|acc_B)\/access\/apps\/(app_A|app_B)\/policies$/.test(path)) {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && /^\/accounts\/(acc_A|acc_B)\/access\/apps\/(app_A|app_B)\/policies$/.test(path)) {
        return Response.json({ success: true, result: { id: 'pol_1', name: 'GoodVibes Service Token', decision: 'non_identity', include: [] } });
      }
      if (method === 'GET' && /^\/zones\/(zone_A|zone_B)\/dns_records$/.test(path)) {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && /^\/zones\/(zone_A|zone_B)\/dns_records$/.test(path)) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { name?: string; content?: string };
        return Response.json({ success: true, result: { id: 'dns_1', type: 'CNAME', name: body.name ?? '', content: body.content ?? '', proxied: true } });
      }
      if (method === 'GET' && path === '/accounts/acc_A/storage/kv/namespaces') {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/accounts/acc_A/storage/kv/namespaces') {
        return Response.json({ success: true, result: { id: 'kv_A', title: 'goodvibes-batch-state' } });
      }
      if (method === 'GET' && path === '/accounts/acc_A/secrets_store/stores') {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/accounts/acc_A/secrets_store/stores') {
        return Response.json({ success: true, result: { id: 'ss_A', name: 'goodvibes-secrets' } });
      }
      if (method === 'GET' && path === '/user/tokens/permission_groups') {
        return Response.json({
          success: true,
          result: [
            { id: 'pg_dns', name: 'DNS Write', scopes: ['com.cloudflare.api.account.zone'] },
            { id: 'pg_tunnel', name: 'Cloudflare Tunnel Write', scopes: ['com.cloudflare.api.account'] },
          ],
        });
      }
      if (method === 'POST' && path === '/user/tokens') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { name?: string; policies?: unknown };
        return Response.json({
          success: true,
          result: {
            id: 'op_tok_C',
            name: body.name ?? 'goodvibes-operational',
            status: 'active',
            value: 'generated-op-token-gamma-value',
            policies: body.policies,
          },
        });
      }
      return Response.json({ success: false, errors: [{ message: `unexpected ${method} ${path}` }] }, { status: 404 });
    };

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      fetchImpl: mockFetch,
      env: { CLOUDFLARE_API_TOKEN: 'cf-r6-bootstrap-fixture' },
    });

    // 1. Provision acc_A with full resources + teamDomain + worker metadata
    const resA = await mgr.provision({
      accountId: 'acc_A',
      zoneName: 'alpha.corp.io',
      accessTeamDomain: 'team-alpha.cloudflareaccess.com',
      tunnelServiceUrl: 'http://127.0.0.1:4321',
      components: {
        zeroTrustTunnel: true,
        zeroTrustAccess: true,
        dns: true,
        kv: true,
        secretsStore: true,
      },
    });
    expect(resA.ok).toBe(true);
    expect(resA.daemonHostname).toBe('daemon.alpha.corp.io');
    // Seed worker/DO account-scoped fields on acc_A to verify full reset on switch
    mgr.state.updateConfig({
      workerHostname: 'worker.alpha.corp.io',
      workerSubdomain: 'alpha-sub',
      workerBaseUrl: 'https://worker.alpha.corp.io',
      durableObjectNamespaceId: 'do_A',
    });

    // 2. Provision acc_B WITHOUT kv/secretsStore/accessTeamDomain/daemonHostname
    const resB = await mgr.provision({
      accountId: 'acc_B',
      zoneName: 'beta.corp.io',
      tunnelServiceUrl: 'http://127.0.0.1:4321',
      components: {
        zeroTrustTunnel: true,
        zeroTrustAccess: true,
        dns: true,
      },
    });
    expect(resB.ok).toBe(true);
    expect(resB.daemonHostname).toBe('daemon.beta.corp.io');
    expect(resB.tunnel?.id).toBe('tun_B');
    expect(resB.access?.appId).toBe('app_B');
    expect(resB.access?.teamDomain).toBeUndefined();

    const cfgB = mgr.state.readConfig();
    expect(cfgB.accountId).toBe('acc_B');
    expect(cfgB.zoneId).toBe('zone_B');
    expect(cfgB.zoneName).toBe('beta.corp.io');
    expect(cfgB.daemonHostname).toBe('daemon.beta.corp.io');
    expect(cfgB.tunnelId).toBe('tun_B');
    expect(cfgB.accessAppId).toBe('app_B');
    expect(cfgB.accessAppAud).toBe('aud_B');
    // All acc_A fields NOT provisioned in acc_B MUST be reset to ''
    expect(cfgB.accessTeamDomain).toBe('');
    expect(cfgB.kvNamespaceId).toBe('');
    expect(cfgB.secretsStoreId).toBe('');
    expect(cfgB.workerHostname).toBe('');
    expect(cfgB.workerSubdomain).toBe('');
    expect(cfgB.workerBaseUrl).toBe('');
    expect(cfgB.durableObjectNamespaceId).toBe('');

    // 3. Switch account via createOperationalToken() to acc_C -> ALL prior acc_B account-scoped fields reset!
    const opC = await mgr.createOperationalToken({
      accountId: 'acc_C',
      bootstrapToken: 'cf-bootstrap-gamma-fixture',
      components: { workers: false, queues: false, zeroTrustTunnel: true },
    });
    expect(opC.accountId).toBe('acc_C');

    const cfgC = mgr.state.readConfig();
    expect(cfgC.accountId).toBe('acc_C');
    expect(cfgC.enabled).toBe(false);
    expect(cfgC.zoneId).toBe('');
    expect(cfgC.zoneName).toBe('');
    expect(cfgC.daemonHostname).toBe('');
    expect(cfgC.workerHostname).toBe('');
    expect(cfgC.workerSubdomain).toBe('');
    expect(cfgC.workerBaseUrl).toBe('');
    expect(cfgC.tunnelId).toBe('');
    expect(cfgC.tunnelTokenRef).toBe('');
    expect(cfgC.accessAppId).toBe('');
    expect(cfgC.accessAppAud).toBe('');
    expect(cfgC.accessTeamDomain).toBe('');
    expect(cfgC.accessServiceTokenId).toBe('');
    expect(cfgC.accessServiceTokenRef).toBe('');
    expect(cfgC.kvNamespaceId).toBe('');
    expect(cfgC.durableObjectNamespaceId).toBe('');
    expect(cfgC.secretsStoreId).toBe('');

    await mgr.dispose();
    db.close();
  });

  test('[P2-3] CloudflareTunnelConnector enforces universal home, product-home, and shared-temp guards under sandboxPolicy=host without chmodding or writing inside them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-r6-p23-'));
    try {
      const fakeHome = join(root, 'user-home');
      const v3Home = join(fakeHome, '.goodvibes');
      const v4Home = join(v3Home, 'next');
      const stubBin = join(root, 'cloudflared-stub.sh');
      mkdirSync(v4Home, { recursive: true });
      chmodSync(fakeHome, 0o755);
      chmodSync(v3Home, 0o755);
      chmodSync(v4Home, 0o755);
      writeQuickCloudflaredStub(stubBin);

      const baseEnv = { ...process.env, HOME: fakeHome };

      for (const forbiddenFolder of [fakeHome, v3Home, v4Home, '/tmp']) {
        const connector = new CloudflareTunnelConnector({
          binary: stubBin,
          tokenDelivery: 'token-file',
          tokenFileFolder: forbiddenFolder,
          sandboxPolicy: 'host',
          baseEnv,
          autoRestart: false,
          supportsTokenFile: () => true,
        });

        await connector.start({ tunnelId: 'tun-host-guard', token: 'fixture-host-guard-token-value' });
        await connector.waitUntilSettled(2_000);

        const argv = connector.getLastSpawnedArgv();
        const tfIdx = argv.indexOf('--token-file');
        expect(tfIdx).toBeGreaterThan(-1);
        const usedTokenFile = argv[tfIdx + 1] ?? '';
        expect(usedTokenFile).not.toBe('/dev/stdin');
        // Must have fallen back to an atomic ephemeral gv-cf-tok-* directory
        expect(basename(dirname(usedTokenFile))).toMatch(/^gv-cf-tok-/);
        expect(usedTokenFile.startsWith(fakeHome)).toBe(false);

        await connector.dispose();
      }

      // Neither fakeHome nor ~/.goodvibes was chmod'd to 0o700 or written into
      expect(statSync(fakeHome).mode & 0o777).toBe(0o755);
      expect(statSync(v3Home).mode & 0o777).toBe(0o755);
      expect(statSync(v4Home).mode & 0o777).toBe(0o755);
      expect(readdirSync(fakeHome)).toEqual(['.goodvibes']);
      expect(readdirSync(v3Home)).toEqual(['next']);
      expect(readdirSync(v4Home)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('[P3-1] provision() redacts newly minted tunnel token and Access clientSecret even when errors throw inside ensureTunnel / ensureAccess before returning', async () => {
    const mintedTunnelToken = ['r6-tunnel', 'secret', '998877665544'].join('-');
    const mintedClientSecret = ['r6-access-client', 'secret', '112233445566'].join('-');

    // (a) Vault set() throws echoing newly fetched tunnel token inside ensureTunnel()
    {
      const db = new Database(':memory:');
      const throwingVault: CloudflareSecretStorePort = {
        get: () => undefined,
        set: (_key, value) => {
          throw new Error(`vault write failed while storing ${value}`);
        },
        delete: () => true,
        has: () => false,
      };
      const mgr = new CloudflareControlPlaneManager({
        db,
        secretStore: throwingVault,
        env: { CLOUDFLARE_API_TOKEN: 'cf-r6-p31-a' },
        fetchImpl: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
          const method = (init?.method ?? 'GET').toUpperCase();
          const path = url.pathname.replace('/client/v4', '');
          if (method === 'GET' && path === '/accounts') {
            return Response.json({ success: true, result: [{ id: 'acc_p31', name: 'P31' }] });
          }
          if (method === 'GET' && path === '/accounts/acc_p31/cfd_tunnel') {
            return Response.json({ success: true, result: [] });
          }
          if (method === 'POST' && path === '/accounts/acc_p31/cfd_tunnel') {
            return Response.json({ success: true, result: { id: 'tun_p31', name: 'goodvibes-daemon', status: 'inactive' } });
          }
          if (method === 'GET' && path === '/accounts/acc_p31/cfd_tunnel/tun_p31/token') {
            return Response.json({ success: true, result: mintedTunnelToken });
          }
          if (method === 'DELETE' && path === '/accounts/acc_p31/cfd_tunnel/tun_p31') {
            return Response.json({ success: true, result: {} });
          }
          return Response.json({ success: true, result: [] });
        },
      });

      let caught: unknown;
      try {
        await mgr.provision({
          accountId: 'acc_p31',
          components: { zeroTrustTunnel: true },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).not.toContain(mintedTunnelToken);
      await mgr.dispose();
      db.close();
    }

    // (b) ensureManagedApp API call fails echoing newly minted clientSecret inside ensureAccess()
    {
      const db = new Database(':memory:');
      const vault = createInMemoryVault();
      const mgr = new CloudflareControlPlaneManager({
        db,
        secretStore: vault,
        env: { CLOUDFLARE_API_TOKEN: 'cf-r6-p31-b' },
        fetchImpl: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
          const method = (init?.method ?? 'GET').toUpperCase();
          const path = url.pathname.replace('/client/v4', '');
          if (method === 'GET' && path === '/accounts') {
            return Response.json({ success: true, result: [{ id: 'acc_p31', name: 'P31' }] });
          }
          if (method === 'GET' && path === '/zones') {
            return Response.json({ success: true, result: [{ id: 'zone_p31', name: 'p31.corp.io', status: 'active' }] });
          }
          if (method === 'GET' && path === '/accounts/acc_p31/access/service_tokens') {
            return Response.json({ success: true, result: [] });
          }
          if (method === 'POST' && path === '/accounts/acc_p31/access/service_tokens') {
            return Response.json({
              success: true,
              result: { id: 'st_p31', name: 'GoodVibes Daemon', client_id: 'cid_p31', client_secret: mintedClientSecret },
            });
          }
          if (method === 'GET' && path === '/accounts/acc_p31/access/apps') {
            return Response.json({ success: true, result: [] });
          }
          if (method === 'POST' && path === '/accounts/acc_p31/access/apps') {
            return Response.json(
              { success: false, errors: [{ message: `upstream failure leaking ${mintedClientSecret}` }] },
              { status: 500 },
            );
          }
          if (method === 'DELETE' && path === '/accounts/acc_p31/access/service_tokens/st_p31') {
            return Response.json({ success: true, result: {} });
          }
          return Response.json({ success: true, result: [] });
        },
      });

      let caught: unknown;
      try {
        await mgr.provision({
          accountId: 'acc_p31',
          zoneName: 'p31.corp.io',
          components: { zeroTrustAccess: true },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).not.toContain(mintedClientSecret);
      await mgr.dispose();
      db.close();
    }

    // (c) secretStore.set() throws echoing newly minted clientSecret inside ensureAccess()
    {
      const db = new Database(':memory:');
      const throwingVault: CloudflareSecretStorePort = {
        get: () => undefined,
        set: (_key, value) => {
          throw new Error(`vault write failed while storing ${value}`);
        },
        delete: () => true,
        has: () => false,
      };
      const mgr = new CloudflareControlPlaneManager({
        db,
        secretStore: throwingVault,
        env: { CLOUDFLARE_API_TOKEN: 'cf-r6-p31-c' },
        fetchImpl: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
          const method = (init?.method ?? 'GET').toUpperCase();
          const path = url.pathname.replace('/client/v4', '');
          if (method === 'GET' && path === '/accounts') {
            return Response.json({ success: true, result: [{ id: 'acc_p31', name: 'P31' }] });
          }
          if (method === 'GET' && path === '/zones') {
            return Response.json({ success: true, result: [{ id: 'zone_p31', name: 'p31.corp.io', status: 'active' }] });
          }
          if (method === 'GET' && path === '/accounts/acc_p31/access/service_tokens') {
            return Response.json({ success: true, result: [] });
          }
          if (method === 'POST' && path === '/accounts/acc_p31/access/service_tokens') {
            return Response.json({
              success: true,
              result: { id: 'st_p31', name: 'GoodVibes Daemon', client_id: 'cid_p31', client_secret: mintedClientSecret },
            });
          }
          if (method === 'DELETE' && path === '/accounts/acc_p31/access/service_tokens/st_p31') {
            return Response.json({ success: true, result: {} });
          }
          return Response.json({ success: true, result: [] });
        },
      });

      let caught: unknown;
      try {
        await mgr.provision({
          accountId: 'acc_p31',
          zoneName: 'p31.corp.io',
          components: { zeroTrustAccess: true },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).not.toContain(mintedClientSecret);
      await mgr.dispose();
      db.close();
    }
  });
});
