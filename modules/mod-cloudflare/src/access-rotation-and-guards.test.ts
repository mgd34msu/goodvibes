import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ACCESS_APP_NAME,
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_API_TOKEN_KEY,
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY,
  CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY,
  CloudflareAccessManager,
  CloudflareApiClient,
  CloudflareControlPlaneManager,
  CloudflareService,
  CloudflareTunnelConnector,
  DNS_RECORD_COMMENT,
  findCloudflared,
  formatVaultSecretRef,
  resolveAccessCredentials,
  resolveApiToken,
  resolveTunnelToken,
  resolveWorkerClientToken,
  resolveWorkerOperatorToken,
  selectDiscoveredZone,
  validateTunnelIngressService,
  withCloudflareAccess,
  type CloudflareAccessAppRecord,
  type CloudflareAccessPolicyRecord,
  type CloudflareDnsRecord,
  type CloudflareSecretStorePort,
} from './index.ts';

function createInMemoryVault(): CloudflareSecretStorePort & {
  readonly store: Map<string, string>;
  readonly deleted: string[];
  failDeleteKeys?: Set<string>;
} {
  const store = new Map<string, string>();
  const deleted: string[] = [];
  const vault: CloudflareSecretStorePort & {
    readonly store: Map<string, string>;
    readonly deleted: string[];
    failDeleteKeys?: Set<string>;
  } = {
    store,
    deleted,
    get(key: string) {
      return store.get(key);
    },
    set(key: string, value: string) {
      store.set(key, value);
    },
    delete(key: string) {
      if (vault.failDeleteKeys?.has(key)) {
        throw new Error(`vault delete refused for ${key}`);
      }
      deleted.push(key);
      return store.delete(key);
    },
    has(key: string) {
      return store.has(key);
    },
  };
  return vault;
}

describe('mod-cloudflare access rotation, SSRF, custody, and teardown guards', () => {
  test('refuses mutating live Access app in place across hostname rotation or foreign ownership, and rolls back mutated Access apps on failure', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    const apiCalls: string[] = [];
    const apps = new Map<string, CloudflareAccessAppRecord>([
      ['app_old', { id: 'app_old', name: ACCESS_APP_NAME, domain: 'old.example.com', aud: 'aud_old' }],
      ['app_foreign', { id: 'app_foreign', name: 'Corporate SSO', domain: 'new.example.com', aud: 'aud_for' }],
    ]);
    const policiesByApp = new Map<string, CloudflareAccessPolicyRecord[]>([
      [
        'app_old',
        [
          {
            id: 'pol_orig',
            name: 'GoodVibes Service Token',
            decision: 'non_identity',
            precedence: 1,
            include: [{ service_token: { token_id: 'st_old' } }],
          },
        ],
      ],
    ]);
    let failDnsCreate = false;

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname.replace('/client/v4', '');
      apiCalls.push(`${method} ${path}`);

      if (method === 'GET' && path === '/accounts') {
        return Response.json({ success: true, result: [{ id: 'acc_c8', name: 'C8' }] });
      }
      if (method === 'GET' && path === '/zones') {
        return Response.json({ success: true, result: [{ id: 'zone_c8', name: 'example.com', account: { id: 'acc_c8' } }] });
      }
      if (method === 'GET' && path === '/accounts/acc_c8/cfd_tunnel') {
        return Response.json({ success: true, result: [{ id: 'tun_c8', name: 'goodvibes-daemon', status: 'healthy' }] });
      }
      if (method === 'GET' && path === '/accounts/acc_c8/cfd_tunnel/tun_c8') {
        return Response.json({ success: true, result: { id: 'tun_c8', name: 'goodvibes-daemon', status: 'healthy' } });
      }
      if (method === 'GET' && path === '/accounts/acc_c8/cfd_tunnel/tun_c8/configurations') {
        return Response.json({
          success: true,
          result: { config: { ingress: [{ hostname: 'old.example.com', service: 'http://127.0.0.1:4242' }, { service: 'http_status:404' }] } },
        });
      }
      if (method === 'PUT' && path === '/accounts/acc_c8/cfd_tunnel/tun_c8/configurations') {
        return Response.json({ success: true, result: JSON.parse(String(init?.body)) });
      }
      if (method === 'GET' && path === '/accounts/acc_c8/cfd_tunnel/tun_c8/token') {
        return Response.json({ success: true, result: ['tun', 'c8', 'tok', '1'].join('_') });
      }
      if (method === 'GET' && path === '/accounts/acc_c8/access/service_tokens') {
        return Response.json({ success: true, result: [{ id: 'st_old', name: ACCESS_APP_NAME }] });
      }
      if (method === 'GET' && path.startsWith('/accounts/acc_c8/access/apps/')) {
        const rest = path.slice('/accounts/acc_c8/access/apps/'.length);
        if (rest.endsWith('/policies')) {
          const appId = rest.slice(0, -'/policies'.length);
          return Response.json({ success: true, result: policiesByApp.get(appId) ?? [] });
        }
        const app = apps.get(rest);
        if (!app) return Response.json({ success: false, errors: [{ message: 'not found' }] }, { status: 404 });
        return Response.json({ success: true, result: app });
      }
      if (method === 'PUT' && path.startsWith('/accounts/acc_c8/access/apps/')) {
        const rest = path.slice('/accounts/acc_c8/access/apps/'.length);
        if (rest.includes('/policies/')) {
          const [appId, , polId] = rest.split('/');
          const body = JSON.parse(String(init?.body)) as CloudflareAccessPolicyRecord;
          const list = policiesByApp.get(appId!) ?? [];
          const idx = list.findIndex((p) => p.id === polId);
          const updated: CloudflareAccessPolicyRecord = { ...body, id: polId! };
          if (idx >= 0) list[idx] = updated;
          policiesByApp.set(appId!, list);
          return Response.json({ success: true, result: updated });
        }
        const body = JSON.parse(String(init?.body)) as { name: string; domain: string };
        const existing = apps.get(rest);
        const updated: CloudflareAccessAppRecord = {
          id: rest,
          name: body.name,
          domain: body.domain,
          ...(existing?.aud ? { aud: existing.aud } : {}),
        };
        apps.set(rest, updated);
        return Response.json({ success: true, result: updated });
      }
      if (method === 'POST' && path.includes('/policies')) {
        const appId = path.split('/')[4]!;
        const body = JSON.parse(String(init?.body)) as CloudflareAccessPolicyRecord;
        const created: CloudflareAccessPolicyRecord = { ...body, id: `pol_new_${Date.now()}` };
        const list = policiesByApp.get(appId) ?? [];
        list.push(created);
        policiesByApp.set(appId, list);
        return Response.json({ success: true, result: created });
      }
      if (method === 'DELETE' && path.includes('/policies/')) {
        const parts = path.split('/');
        const appId = parts[4]!;
        const polId = parts[6]!;
        policiesByApp.set(appId, (policiesByApp.get(appId) ?? []).filter((p) => p.id !== polId));
        return Response.json({ success: true, result: {} });
      }
      if (method === 'GET' && path === '/zones/zone_c8/dns_records') {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/zones/zone_c8/dns_records') {
        if (failDnsCreate) {
          return Response.json({ success: false, errors: [{ message: 'dns unavailable' }] }, { status: 500 });
        }
        return Response.json({
          success: true,
          result: { id: 'dns_1', type: 'CNAME', name: 'old.example.com', content: 'tun_c8.cfargotunnel.com', proxied: true, comment: DNS_RECORD_COMMENT },
        });
      }
      return Response.json({ success: true, result: [] });
    };

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      fetchImpl: mockFetch,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'c8', 'tok', '1001'].join('_') },
    });

    // Seed active deployment on old.example.com with app_old
    mgr.state.updateConfig({
      enabled: true,
      accountId: 'acc_c8',
      zoneId: 'zone_c8',
      zoneName: 'example.com',
      daemonHostname: 'old.example.com',
      tunnelId: 'tun_c8',
      accessAppId: 'app_old',
      accessServiceTokenId: 'st_old',
    });
    mgr.state.mergeProvisioned({
      accountId: 'acc_c8',
      tunnel: { id: 'tun_c8', name: 'goodvibes-daemon', hostname: 'old.example.com' },
      access: { appId: 'app_old', hostname: 'old.example.com', serviceTokenId: 'st_old' },
      dns: [{ id: 'dns_old', zoneId: 'zone_c8', name: 'old.example.com', target: 'tun_c8.cfargotunnel.com' }],
    });

    // (a) Rotating to new.example.com while explicitly passing accessAppId: 'app_old' MUST reject with 0 mutations
    await expect(
      mgr.provision({
        accountId: 'acc_c8',
        zoneName: 'example.com',
        daemonHostname: 'new.example.com',
        accessAppId: 'app_old',
        tunnelServiceUrl: 'http://127.0.0.1:4242',
        components: { zeroTrustTunnel: true, zeroTrustAccess: true, dns: true },
      }),
    ).rejects.toMatchObject({ code: 'CLOUDFLARE_ACCESS_APP_DOMAIN_MISMATCH', status: 409 });
    expect(apiCalls.some((c) => c.startsWith('PUT /accounts/acc_c8/access/apps/app_old'))).toBe(false);
    expect(apps.get('app_old')?.domain).toBe('old.example.com');

    // (b) Direct ensureManagedApp with explicit foreign appId refuses mutation (returns skippedForeignApp)
    const client = new CloudflareApiClient(['cf', 'c8', 'tok', '1001'].join('_'), { fetchImpl: mockFetch });
    const accessMgr = new CloudflareAccessManager(client);
    const foreignRes = await accessMgr.ensureManagedApp('acc_c8', {
      domain: 'new.example.com',
      appId: 'app_foreign',
    });
    expect(foreignRes.skippedForeignApp?.id).toBe('app_foreign');
    expect(apiCalls.some((c) => c.startsWith('PUT /accounts/acc_c8/access/apps/app_foreign'))).toBe(false);

    // (c) Direct ensureManagedApp with explicit appId for another domain throws CLOUDFLARE_ACCESS_APP_DOMAIN_MISMATCH
    await expect(
      accessMgr.ensureManagedApp('acc_c8', {
        domain: 'other.example.com',
        appId: 'app_old',
      }),
    ).rejects.toMatchObject({ code: 'CLOUDFLARE_ACCESS_APP_DOMAIN_MISMATCH' });
    expect(apps.get('app_old')?.domain).toBe('old.example.com');

    // (d) Same-domain update of app_old followed by downstream DNS failure rolls back updated policies on app_old
    failDnsCreate = true;
    await expect(
      mgr.provision({
        accountId: 'acc_c8',
        zoneName: 'example.com',
        daemonHostname: 'old.example.com',
        accessAppId: 'app_old',
        accessAllowedEmails: ['operator@example.com'],
        tunnelServiceUrl: 'http://127.0.0.1:4242',
        components: { zeroTrustTunnel: true, zeroTrustAccess: true, dns: true },
      }),
    ).rejects.toThrow(/What was made for it was taken back/);
    expect(policiesByApp.get('app_old')?.map((p) => p.name)).toEqual(['GoodVibes Service Token']);

    await mgr.dispose();
    db.close();
  });

  test('updateTunnelConfiguration blocks DNS-resolved IMDS SSRF (HTTP & non-HTTP), rejects intermediate catch-all and empty path, and redacts credentials in errors', async () => {
    const putCalls: string[] = [];
    const dnsLookupFn = async (host: string): Promise<Array<{ address: string; family: number }>> => {
      if (host === 'api.cloudflare.com') return [{ address: '104.16.132.229', family: 4 }];
      if (host === 'imds.nip.io') return [{ address: '169.254.169.254', family: 4 }];
      if (host === 'imds6.nip.io') return [{ address: 'fd00:ec2::254', family: 6 }];
      if (host === 'safe.internal.test') return [{ address: '10.0.0.42', family: 4 }];
      return [];
    };
    const client = new CloudflareApiClient(['cf', 'c8', 'tok', '1515'].join('_'), {
      dnsLookupFn,
      fetchImpl: async (input, init) => {
        putCalls.push(`${init?.method ?? 'GET'} ${String(input)}`);
        return Response.json({ success: true, result: { config: { ingress: [] } } });
      },
    });

    // HTTP & non-HTTP DNS-resolved IMDS targets MUST be blocked with zero PUTs
    for (const badService of [
      'http://imds.nip.io',
      'https://imds6.nip.io',
      'tcp://imds.nip.io:80',
      'ssh://imds.nip.io:22',
      'rdp://imds.nip.io:3389',
      'ws://imds.nip.io:8080/ws',
      'wss://imds6.nip.io:443/ws',
    ]) {
      await expect(
        client.updateTunnelConfiguration('acc_15', 'tun_15', {
          ingress: [
            { hostname: 'imds.example.com', service: badService },
            { service: 'http_status:404' },
          ],
        }),
      ).rejects.toThrow(/never connects/);
    }

    // Intermediate catch-all rule MUST be rejected
    await expect(
      client.updateTunnelConfiguration('acc_15', 'tun_15', {
        ingress: [
          { service: 'http_status:404' },
          { hostname: 'daemon.example.com', service: 'http://127.0.0.1:4242' },
          { service: 'http_status:404' },
        ],
      }),
    ).rejects.toThrow(/cannot contain a catch-all rule/i);

    // Empty path on intermediate rule MUST be rejected
    await expect(
      client.updateTunnelConfiguration('acc_15', 'tun_15', {
        ingress: [
          { path: '', service: 'http_status:404' },
          { service: 'http_status:404' },
        ],
      }),
    ).rejects.toThrow(/path cannot be empty/i);

    expect(putCalls).toEqual([]);

    // Safe resolved hostname passes
    await client.updateTunnelConfiguration('acc_15', 'tun_15', {
      ingress: [
        { hostname: 'daemon.example.com', service: 'http://safe.internal.test:4242' },
        { service: 'http_status:404' },
      ],
    });
    expect(putCalls.length).toBe(1);

    // Embedded credentials in invalid service string are redacted in error output
    const fakeCred = ['sup3r', 's3cr3t', 'pass'].join('_');
    try {
      validateTunnelIngressService(`http://admin:${fakeCred}@bad host`);
      throw new Error('expected throw');
    } catch (err) {
      expect((err as Error).message).not.toContain(fakeCred);
    }
  });

  test('dnsRotationBlocked with failed ingress revert withholds deleting replacement Access app, deletes newly minted service token, and never clobbers vault credentials', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    const existingAccessCreds = JSON.stringify({
      clientId: 'cid_live_existing',
      clientSecret: ['csec', 'live', 'existing', '1616'].join('_'),
    });
    vault.set(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY, existingAccessCreds);

    const deletedPaths: string[] = [];
    let ingressPutCount = 0;

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname.replace('/client/v4', '');

      if (method === 'GET' && path === '/accounts') return Response.json({ success: true, result: [{ id: 'acc_16', name: 'Acc16' }] });
      if (method === 'GET' && path === '/zones') return Response.json({ success: true, result: [{ id: 'zone_16', name: 'example.com', account: { id: 'acc_16' } }] });
      if (method === 'GET' && path === '/accounts/acc_16/cfd_tunnel/tun_16') {
        return Response.json({ success: true, result: { id: 'tun_16', name: 'gv-tun', status: 'healthy' } });
      }
      if (method === 'GET' && path === '/accounts/acc_16/cfd_tunnel/tun_16/configurations') {
        return Response.json({
          success: true,
          result: { config: { ingress: [{ hostname: 'old.example.com', service: 'http://127.0.0.1:4242' }, { service: 'http_status:404' }] } },
        });
      }
      if (method === 'PUT' && path === '/accounts/acc_16/cfd_tunnel/tun_16/configurations') {
        ingressPutCount += 1;
        if (ingressPutCount === 2) {
          // Simulate transient failure on ingress REVERT
          return Response.json({ success: false, errors: [{ message: 'transient revert error' }] }, { status: 503 });
        }
        return Response.json({ success: true, result: JSON.parse(String(init?.body)) });
      }
      if (method === 'GET' && path === '/accounts/acc_16/cfd_tunnel/tun_16/token') {
        return Response.json({ success: true, result: ['tun', '16', 'tok'].join('_') });
      }
      if (method === 'GET' && path === '/accounts/acc_16/access/apps') {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'GET' && path === '/accounts/acc_16/access/service_tokens') {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/accounts/acc_16/access/service_tokens') {
        return Response.json({
          success: true,
          result: {
            id: 'st_aborted_new',
            name: ACCESS_APP_NAME,
            client_id: 'cid_new_aborted',
            client_secret: ['csec', 'new', 'aborted', '1616'].join('_'),
          },
        });
      }
      if (method === 'POST' && path === '/accounts/acc_16/access/apps') {
        return Response.json({
          success: true,
          result: { id: 'app_new_rot', name: ACCESS_APP_NAME, domain: 'new.example.com', aud: 'aud_new_rot' },
        });
      }
      if (method === 'GET' && path === '/accounts/acc_16/access/apps/app_new_rot/policies') {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/accounts/acc_16/access/apps/app_new_rot/policies') {
        return Response.json({ success: true, result: { id: 'pol_new_1', name: 'GoodVibes Service Token', decision: 'non_identity', include: [] } });
      }
      if (method === 'GET' && path === '/zones/zone_16/dns_records') {
        // Conflicting foreign CNAME on new.example.com triggers dnsRotationBlocked
        return Response.json({
          success: true,
          result: [{ id: 'dns_conflict', type: 'CNAME', name: 'new.example.com', content: 'foreign.example.net', proxied: true, comment: 'SRE owned' }],
        });
      }
      if (method === 'DELETE') {
        deletedPaths.push(path);
        return Response.json({ success: true, result: {} });
      }
      return Response.json({ success: true, result: [] });
    };

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      fetchImpl: mockFetch,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'c8', 'tok', '1616'].join('_') },
    });

    mgr.state.updateConfig({
      enabled: true,
      accountId: 'acc_16',
      zoneId: 'zone_16',
      zoneName: 'example.com',
      daemonHostname: 'old.example.com',
      tunnelId: 'tun_16',
      accessAppId: 'app_old_live',
      accessServiceTokenId: 'st_old_live',
      accessServiceTokenRef: formatVaultSecretRef(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY),
    });
    mgr.state.mergeProvisioned({
      accountId: 'acc_16',
      tunnel: { id: 'tun_16', name: 'gv-tun', hostname: 'old.example.com' },
      access: { appId: 'app_old_live', hostname: 'old.example.com', serviceTokenId: 'st_old_live' },
      dns: [{ id: 'dns_old_live', zoneId: 'zone_16', name: 'old.example.com', target: 'tun_16.cfargotunnel.com' }],
    });

    const res = await mgr.provision({
      accountId: 'acc_16',
      zoneName: 'example.com',
      daemonHostname: 'new.example.com',
      tunnelServiceUrl: 'http://127.0.0.1:4242',
      components: { zeroTrustTunnel: true, zeroTrustAccess: true, dns: true },
    });

    expect(res.ok).toBe(false);
    // #16: Replacement Access app MUST NOT be deleted because tunnel ingress revert failed!
    expect(deletedPaths).not.toContain('/accounts/acc_16/access/apps/app_new_rot');
    expect(mgr.state.readProvisioned()?.access?.retiredAppIds).toContain('app_new_rot');
    expect(mgr.state.readProvisioned()?.access?.appId).toBe('app_old_live');
    // #41: Newly created Access service token was deleted remotely, live vault secret was NOT clobbered!
    expect(deletedPaths).toContain('/accounts/acc_16/access/service_tokens/st_aborted_new');
    expect(vault.get(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY)).toBe(existingAccessCreds);
    expect(mgr.state.readConfig().accessServiceTokenId).toBe('st_old_live');

    await mgr.dispose();
    db.close();
  });

  test('findCloudflared honors baseEnv.PATH & enforces custody checks; probeTokenFileSupport runs contained', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-c8-bin-'));
    try {
      const safeBinDir = join(root, 'safe-bin');
      const unsafeBinDir = join(root, 'unsafe-bin');
      mkdirSync(safeBinDir, { mode: 0o700 });
      mkdirSync(unsafeBinDir, { mode: 0o700 });

      const safeBin = join(safeBinDir, 'cloudflared');
      writeFileSync(
        safeBin,
        `#!/bin/sh
if [ "$1" = "tunnel" ] && [ "$2" = "run" ] && [ "$3" = "--help" ]; then
  echo "Usage: cloudflared tunnel run --token-file <path>"
  exit 0
fi
echo "Registered tunnel connection" >&2
sleep 10
`,
      );
      chmodSync(safeBin, 0o755);

      // 1. baseEnv.PATH is honored; empty PATH does not fall back to process.env.PATH
      expect(findCloudflared(undefined, { PATH: safeBinDir })).toEqual({ file: safeBin });
      expect(findCloudflared(undefined, { PATH: '' }).file).toBeNull();

      // 2. A binary that every account may change is rejected, and it is said which one
      const wwBin = join(safeBinDir, 'cloudflared-ww');
      writeFileSync(wwBin, '#!/bin/sh\nexit 0\n');
      chmodSync(wwBin, 0o777);
      expect(findCloudflared(wwBin)).toEqual({ file: null, whyNot: expect.stringContaining(wwBin) });

      // 3. Binary inside a directory that every account may change is rejected (and skipped in PATH!)
      const shadowedBin = join(unsafeBinDir, 'cloudflared');
      writeFileSync(shadowedBin, '#!/bin/sh\nexit 0\n');
      chmodSync(shadowedBin, 0o755);
      chmodSync(unsafeBinDir, 0o777);
      expect(findCloudflared(shadowedBin)).toEqual({ file: null, whyNot: expect.stringContaining(unsafeBinDir) });
      // Even when unsafeBinDir appears earlier in PATH, custody check skips it and picks safeBin!
      expect(findCloudflared(undefined, { PATH: `${unsafeBinDir}:${safeBinDir}` }).file).toBe(safeBin);

      // 4. Cold start() with tokenDelivery='auto' probes --token-file through contained launcher and uses --token-file
      const connector = new CloudflareTunnelConnector({
        baseEnv: { ...process.env, PATH: safeBinDir },
        tokenDelivery: 'auto',
        sandboxPolicy: 'contain',
        autoRestart: false,
      });
      await connector.start({ tunnelId: 'tun_c8_probe', token: ['tok', 'probe', '1717'].join('_') });
      await connector.waitUntilSettled(3_000);
      expect(connector.getLastSpawnedArgv()).toContain('--token-file');
      await connector.dispose();
    } finally {
      chmodSync(join(root, 'unsafe-bin'), 0o700);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('disable() refuses modifying untracked, adopted, or name-mismatched Workers, while allowing owned Worker teardown', async () => {
    const db = new Database(':memory:');
    const workerCalls: string[] = [];

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname.replace('/client/v4', '');
      workerCalls.push(`${method} ${path}`);
      return Response.json({ success: true, result: {} });
    };

    const mgr = new CloudflareControlPlaneManager({
      db,
      fetchImpl: mockFetch,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'c8', 'tok', '1818'].join('_') },
    });

    // Case A: untracked Worker (provisioned.worker is undefined) -> MUST refuse mutation
    mgr.state.updateConfig({ accountId: 'acc_18', workerName: 'prod-worker' });
    const resUntracked = await mgr.disable({ disableCron: true, disableWorkerSubdomain: true, workerName: 'prod-worker' });
    expect(workerCalls).toEqual([]);
    expect(resUntracked.steps.some((s) => s.name === 'disable-worker' && s.status === 'warning')).toBe(true);

    // Case B: tracked Worker exists with different name -> MUST refuse mutating unrelated workerName
    mgr.state.mergeProvisioned({
      accountId: 'acc_18',
      worker: { name: 'gv-owned-worker' },
    });
    const resMismatch = await mgr.disable({ disableCron: true, disableWorkerSubdomain: true, workerName: 'unrelated-prod-worker' });
    expect(workerCalls).toEqual([]);
    expect(resMismatch.steps.some((s) => s.name === 'disable-worker' && s.status === 'warning')).toBe(true);

    // Case C: tracked owned Worker with matching name -> allowed!
    await mgr.disable({ disableCron: true, disableWorkerSubdomain: true, workerName: 'gv-owned-worker' });
    expect(workerCalls.some((c) => c.includes('/workers/scripts/gv-owned-worker/schedules'))).toBe(true);
    expect(workerCalls.some((c) => c.includes('/workers/scripts/gv-owned-worker/subdomain'))).toBe(true);
    expect(workerCalls.some((c) => c.includes('/workers/scripts/gv-owned-worker/secrets/GOODVIBES_OPERATOR_TOKEN'))).toBe(true);

    await mgr.dispose();
    db.close();
  });

  test('selectDiscoveredZone returns undefined when explicit zoneId lookup fails instead of falling back to unrelated sole zone', async () => {
    const client = new CloudflareApiClient(['cf', 'c8', 'tok', '3939'].join('_'), {
      fetchImpl: async () => Response.json({ success: false, errors: [{ message: 'zone not found' }] }, { status: 404 }),
    });
    const warnings: string[] = [];
    const selected = await selectDiscoveredZone(
      client,
      [{ id: 'zone_prod_only', name: 'prod.example.com', accountId: 'acc_39' }],
      {
        accountId: 'acc_39',
        zoneId: 'zone_requested_missing',
        configuredZoneId: '',
        configuredZoneName: '',
        warnings,
      },
    );
    expect(selected).toBeUndefined();
    expect(warnings.some((w) => w.includes('zone_requested_missing'))).toBe(true);
  });

  test('upsertDnsRecord sends only what was given, so the rest of the record stays', async () => {
    const records: CloudflareDnsRecord[] = [
      {
        id: 'rec_ssh',
        type: 'A',
        name: 'ssh.example.com',
        content: '203.0.113.10',
        proxied: false,
        ttl: 300,
        comment: 'SSH bastion',
      },
      {
        id: 'rec_gv',
        type: 'CNAME',
        name: 'daemon.example.com',
        content: 'tun_1.cfargotunnel.com',
        proxied: true,
        ttl: 1,
        comment: DNS_RECORD_COMMENT,
      },
    ];
    const sent: Array<Record<string, unknown>> = [];

    const svc = new CloudflareService(
      async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');
        if (method === 'GET' && path === '/zones/zone_40/dns_records') {
          const typeFilter = url.searchParams.get('type');
          const nameFilter = url.searchParams.get('name');
          return Response.json({
            success: true,
            result: records.filter((r) => (!typeFilter || r.type === typeFilter) && (!nameFilter || r.name === nameFilter)),
          });
        }
        if (method === 'PATCH' && path.startsWith('/zones/zone_40/dns_records/')) {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          sent.push(body);
          return Response.json({ success: true, result: { ...records.find((r) => r.id === path.split('/').pop()), ...body } });
        }
        return Response.json({ success: true, result: [] });
      },
      { CLOUDFLARE_API_TOKEN: ['cf', 'c8', 'tok', '4040'].join('_') },
    );

    const updatedSsh = await svc.upsertDnsRecord({
      zoneId: 'zone_40',
      recordId: 'rec_ssh',
      type: 'A',
      name: 'ssh.example.com',
      content: '203.0.113.20',
    });
    expect(updatedSsh.proxied).toBe(false);
    expect(updatedSsh.ttl).toBe(300);
    expect(updatedSsh.comment).toBe('SSH bastion');
    // Cloudflare keeps every field that isn't sent, also those GoodVibes doesn't know of
    expect(sent[0]).toEqual({ type: 'A', name: 'ssh.example.com', content: '203.0.113.20' });

    const updatedGv = await svc.upsertDnsRecord({
      zoneId: 'zone_40',
      type: 'CNAME',
      name: 'daemon.example.com',
      content: 'tun_2.cfargotunnel.com',
    });
    expect(updatedGv.proxied).toBe(true);
    expect(updatedGv.ttl).toBe(1);
    expect(updatedGv.comment).toBe(DNS_RECORD_COMMENT);

    await svc.dispose();
  });

  test('all five token resolvers fail closed when non-empty configured ref fails extractVaultSecretKey', async () => {
    const vault = createInMemoryVault();
    vault.set(CLOUDFLARE_API_TOKEN_KEY, ['def', 'api', '42'].join('_'));
    vault.set(CLOUDFLARE_OPERATIONAL_TOKEN_KEY, ['def', 'op', '42'].join('_'));
    vault.set(CLOUDFLARE_TUNNEL_TOKEN_KEY, ['def', 'tun', '42'].join('_'));
    vault.set(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY, JSON.stringify({ clientId: 'cid', clientSecret: ['def', 'acc', '42'].join('_') }));
    vault.set(CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY, ['def', 'wop', '42'].join('_'));
    vault.set(CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY, ['def', 'wcli', '42'].join('_'));

    const env = {
      CLOUDFLARE_API_TOKEN: ['env', 'api', '42'].join('_'),
      GOODVIBES_CLOUDFLARE_TUNNEL_TOKEN: ['env', 'tun', '42'].join('_'),
      CF_ACCESS_CLIENT_ID: 'env_cid',
      CF_ACCESS_CLIENT_SECRET: ['env', 'acc', '42'].join('_'),
    };

    const mgr = new CloudflareControlPlaneManager({ secretStore: vault, env, allowEnvFallback: true });
    mgr.state.updateConfig({
      apiTokenRef: 'op://Personal/CloudflareApiToken',
      tunnelTokenRef: 'op://Personal/TunnelToken',
      accessServiceTokenRef: 'NON_CF_KEY',
      workerTokenRef: 'op://Personal/WorkerOp',
      workerClientTokenRef: 'UNPREFIXED_WORKER_CLIENT',
    });

    const ctx = {
      secretStore: vault,
      env,
      allowEnvFallback: true,
      readConfig: () => mgr.state.readConfig(),
    };

    expect((await resolveApiToken(ctx)).tier).toBe('missing');
    expect((await resolveTunnelToken(ctx)).tier).toBe('missing');
    expect((await resolveAccessCredentials(ctx)).tier).toBe('missing');
    expect((await resolveWorkerOperatorToken(ctx)).tier).toBe('missing');
    expect((await resolveWorkerClientToken(ctx)).tier).toBe('missing');

    await mgr.dispose();
  });

  test('disable(clearVaultSecrets) clears custom Cloudflare-prefixed vault keys without orphaning; account switch stops prior connector and clears prior vault secrets', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();

    // Part A: disable({ clearVaultSecrets: true }) clears custom Cloudflare-prefixed keys & preserves ref on delete failure
    vault.set('CF_CUSTOM_API_43', ['cf', 'cust', 'api', '43'].join('_'));
    vault.set('CF_CUSTOM_TUN_43', ['cf', 'cust', 'tun', '43'].join('_'));
    vault.set('CF_CUSTOM_ACC_43', JSON.stringify({ clientId: 'cid', clientSecret: ['cf', 'cust', 'acc', '43'].join('_') }));
    vault.set('CF_CUSTOM_WOP_43', ['cf', 'cust', 'wop', '43'].join('_'));
    vault.set('CF_CUSTOM_WCLI_43', ['cf', 'cust', 'wcli', '43'].join('_'));
    vault.failDeleteKeys = new Set(['CF_CUSTOM_WCLI_43']);

    const mgrA = new CloudflareControlPlaneManager({ db, secretStore: vault, env: {} });
    mgrA.state.updateConfig({
      accountId: 'acc_43',
      apiTokenRef: formatVaultSecretRef('CF_CUSTOM_API_43'),
      tunnelTokenRef: formatVaultSecretRef('CF_CUSTOM_TUN_43'),
      accessServiceTokenRef: formatVaultSecretRef('CF_CUSTOM_ACC_43'),
      workerTokenRef: formatVaultSecretRef('CF_CUSTOM_WOP_43'),
      workerClientTokenRef: formatVaultSecretRef('CF_CUSTOM_WCLI_43'),
    });

    await mgrA.disable({ clearVaultSecrets: true });
    expect(vault.has?.('CF_CUSTOM_API_43')).toBe(false);
    expect(vault.has?.('CF_CUSTOM_TUN_43')).toBe(false);
    expect(vault.has?.('CF_CUSTOM_ACC_43')).toBe(false);
    expect(vault.has?.('CF_CUSTOM_WOP_43')).toBe(false);
    expect(vault.has?.('CF_CUSTOM_WCLI_43')).toBe(true);
    const cfgAfter = mgrA.state.readConfig();
    expect(cfgAfter.apiTokenRef).toBe('');
    expect(cfgAfter.tunnelTokenRef).toBe('');
    expect(cfgAfter.accessServiceTokenRef).toBe('');
    expect(cfgAfter.workerTokenRef).toBe('');
    // Failed deletion MUST keep config ref so secret is not orphaned!
    expect(cfgAfter.workerClientTokenRef).toBe(formatVaultSecretRef('CF_CUSTOM_WCLI_43'));
    await mgrA.dispose();
    db.close();

    // Part B: Account switch stops Account A's live connector and clears stale Account A vault secrets
    const root = mkdtempSync(join(tmpdir(), 'gv-c8-acc-'));
    try {
      const stubBin = join(root, 'cloudflared');
      writeFileSync(stubBin, '#!/bin/sh\necho "Registered tunnel connection" >&2\nsleep 30\n');
      chmodSync(stubBin, 0o755);

      const db2 = new Database(':memory:');
      const vault2 = createInMemoryVault();
      vault2.set(CLOUDFLARE_TUNNEL_TOKEN_KEY, ['tun', 'accA', 'tok'].join('_'));
      vault2.set(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY, JSON.stringify({ clientId: 'cidA', clientSecret: ['csec', 'accA'].join('_') }));

      const mgrB = new CloudflareControlPlaneManager({
        db: db2,
        secretStore: vault2,
        env: { CLOUDFLARE_API_TOKEN: ['cf', 'c8', 'tok', '4343'].join('_') },
        connectorOptions: { binary: stubBin, supportsTokenFile: () => false, tokenDelivery: 'env', autoRestart: false },
        fetchImpl: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
          const method = (init?.method ?? 'GET').toUpperCase();
          const path = url.pathname.replace('/client/v4', '');
          if (method === 'GET' && path === '/accounts') {
            return Response.json({ success: true, result: [{ id: 'acc_A', name: 'A' }, { id: 'acc_B', name: 'B' }] });
          }
          if (method === 'GET' && path === '/accounts/acc_B/storage/kv/namespaces') {
            return Response.json({ success: true, result: [] });
          }
          if (method === 'POST' && path === '/accounts/acc_B/storage/kv/namespaces') {
            return Response.json({ success: true, result: { id: 'kv_B', title: 'goodvibes-batch-state' } });
          }
          return Response.json({ success: true, result: [] });
        },
      });

      mgrB.state.updateConfig({
        enabled: true,
        accountId: 'acc_A',
        tunnelId: 'tun_A',
        tunnelTokenRef: formatVaultSecretRef(CLOUDFLARE_TUNNEL_TOKEN_KEY),
        accessAppId: 'app_A',
        accessServiceTokenRef: formatVaultSecretRef(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY),
      });
      await mgrB.startConnector();
      await mgrB.connector.waitUntilSettled(3_000);
      expect(mgrB.connector.status().state).toBe('connected');

      // Provision KV-only on acc_B (switching accounts) -> MUST stop acc_A connector and clear acc_A tunnel/access secrets!
      const resB = await mgrB.provision({
        accountId: 'acc_B',
        components: { kv: true },
      });
      expect(resB.ok).toBe(true);
      expect(mgrB.connector.status().state).toBe('stopped');
      expect(vault2.has?.(CLOUDFLARE_TUNNEL_TOKEN_KEY)).toBe(false);
      expect(vault2.has?.(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY)).toBe(false);

      await mgrB.dispose();
      db2.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('withCloudflareAccess refuses injecting service token headers on non-443 HTTPS ports and embedded-credential URLs', async () => {
    const seenHeaders: Array<{ url: string; hasId: boolean; hasSecret: boolean }> = [];
    const baseFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      seenHeaders.push({
        url,
        hasId: headers.has('CF-Access-Client-Id'),
        hasSecret: headers.has('CF-Access-Client-Secret'),
      });
      if (url === 'https://daemon.example.com/redir-creds') {
        return new Response(null, { status: 302, headers: { location: 'https://user:pass@daemon.example.com/target' } });
      }
      return new Response('ok', { status: 200 });
    };

    const authed = withCloudflareAccess(baseFetch, 'daemon.example.com', {
      clientId: 'cid_56',
      clientSecret: ['csec', '56', 'val'].join('_'),
    });

    await authed('https://daemon.example.com/api');
    await authed('https://daemon.example.com:443/api');
    await authed('https://daemon.example.com:8443/api');
    await authed('https://user:pass@daemon.example.com/api');
    await authed('https://daemon.example.com/redir-creds');

    expect(seenHeaders[0]).toEqual({ url: 'https://daemon.example.com/api', hasId: true, hasSecret: true });
    expect(seenHeaders[1]).toEqual({ url: 'https://daemon.example.com:443/api', hasId: true, hasSecret: true });
    expect(seenHeaders[2]).toEqual({ url: 'https://daemon.example.com:8443/api', hasId: false, hasSecret: false });
    expect(seenHeaders[3]).toEqual({ url: 'https://user:pass@daemon.example.com/api', hasId: false, hasSecret: false });
    // Redirect to embedded-credential URL strips Access headers
    expect(seenHeaders[5]?.hasId).toBe(false);
    expect(seenHeaders[5]?.hasSecret).toBe(false);
  });

  test('unreadable reused-tunnel ingress and initial conflicting DNS CNAME return ok=false/enabled=false; rotation DB rollback never deletes live previous DNS record', async () => {
    // Part A: Unreadable reused-tunnel ingress fails closed (ok=false, enabled=false, DNS withheld)
    const dbA = new Database(':memory:');
    const dnsCreatesA: string[] = [];
    const mgrA = new CloudflareControlPlaneManager({
      db: dbA,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'c8', 'tok', '57a'].join('_') },
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');
        if (method === 'GET' && path === '/accounts') return Response.json({ success: true, result: [{ id: 'acc_57a', name: '57A' }] });
        if (method === 'GET' && path === '/zones') return Response.json({ success: true, result: [{ id: 'zone_57a', name: 'example.com', account: { id: 'acc_57a' } }] });
        if (method === 'GET' && path === '/accounts/acc_57a/cfd_tunnel') {
          return Response.json({ success: true, result: [{ id: 'tun_57a', name: 'goodvibes-daemon', status: 'healthy' }] });
        }
        if (method === 'GET' && path === '/accounts/acc_57a/cfd_tunnel/tun_57a/configurations') {
          return Response.json({ success: false, errors: [{ message: 'forbidden' }] }, { status: 403 });
        }
        if (method === 'GET' && path === '/accounts/acc_57a/cfd_tunnel/tun_57a/token') {
          return Response.json({ success: true, result: ['tun', '57a', 'tok'].join('_') });
        }
        if (method === 'POST' && path.includes('/dns_records')) {
          dnsCreatesA.push(path);
        }
        return Response.json({ success: true, result: [] });
      },
    });

    const resA = await mgrA.provision({
      accountId: 'acc_57a',
      zoneName: 'example.com',
      daemonHostname: 'daemon.example.com',
      tunnelName: 'goodvibes-daemon',
      tunnelServiceUrl: 'http://127.0.0.1:4242',
      components: { zeroTrustTunnel: true, dns: true, zeroTrustAccess: false },
    });
    expect(resA.ok).toBe(false);
    expect(mgrA.state.readConfig().enabled).toBe(false);
    expect(dnsCreatesA).toEqual([]);
    await mgrA.dispose();
    dbA.close();

    // Part B: Hostname rotation whose DB commit throws MUST NOT delete old DNS record in Cloudflare
    const dbB = new Database(':memory:');
    const deletedDnsIds: string[] = [];
    const mgrB = new CloudflareControlPlaneManager({
      db: dbB,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'c8', 'tok', '57b'].join('_') },
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');
        if (method === 'GET' && path === '/accounts') return Response.json({ success: true, result: [{ id: 'acc_57b', name: '57B' }] });
        if (method === 'GET' && path === '/zones') return Response.json({ success: true, result: [{ id: 'zone_57b', name: 'example.com', account: { id: 'acc_57b' } }] });
        if (method === 'GET' && path === '/accounts/acc_57b/cfd_tunnel/tun_57b') {
          return Response.json({ success: true, result: { id: 'tun_57b', name: 'gv-tun', status: 'healthy' } });
        }
        if (method === 'GET' && path === '/accounts/acc_57b/cfd_tunnel/tun_57b/configurations') {
          return Response.json({
            success: true,
            result: { config: { ingress: [{ hostname: 'old.example.com', service: 'http://127.0.0.1:4242' }, { service: 'http_status:404' }] } },
          });
        }
        if (method === 'PUT' && path === '/accounts/acc_57b/cfd_tunnel/tun_57b/configurations') {
          return Response.json({ success: true, result: JSON.parse(String(init?.body)) });
        }
        if (method === 'GET' && path === '/accounts/acc_57b/cfd_tunnel/tun_57b/token') {
          return Response.json({ success: true, result: ['tun', '57b', 'tok'].join('_') });
        }
        if (method === 'GET' && path === '/zones/zone_57b/dns_records') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/zones/zone_57b/dns_records') {
          return Response.json({
            success: true,
            result: { id: 'dns_new_57b', type: 'CNAME', name: 'new.example.com', content: 'tun_57b.cfargotunnel.com', proxied: true, comment: DNS_RECORD_COMMENT },
          });
        }
        if (method === 'DELETE' && path.startsWith('/zones/zone_57b/dns_records/')) {
          deletedDnsIds.push(path.split('/').pop()!);
          return Response.json({ success: true, result: {} });
        }
        return Response.json({ success: true, result: [] });
      },
    });

    mgrB.state.updateConfig({
      enabled: true,
      accountId: 'acc_57b',
      zoneId: 'zone_57b',
      zoneName: 'example.com',
      daemonHostname: 'old.example.com',
      tunnelId: 'tun_57b',
    });
    mgrB.state.mergeProvisioned({
      accountId: 'acc_57b',
      tunnel: { id: 'tun_57b', name: 'gv-tun', hostname: 'old.example.com' },
      dns: [{ id: 'dns_old_57b', zoneId: 'zone_57b', name: 'old.example.com', target: 'tun_57b.cfargotunnel.com' }],
    });

    // Inject DB commit failure
    const origRunInTx = mgrB.state.runInTransaction.bind(mgrB.state);
    mgrB.state.runInTransaction = () => {
      throw new Error('simulated sqlite disk full');
    };

    await expect(
      mgrB.provision({
        accountId: 'acc_57b',
        zoneName: 'example.com',
        daemonHostname: 'new.example.com',
        tunnelServiceUrl: 'http://127.0.0.1:4242',
        components: { zeroTrustTunnel: true, dns: true, zeroTrustAccess: false },
      }),
    ).rejects.toThrow(/simulated sqlite disk full/);

    mgrB.state.runInTransaction = origRunInTx;
    // New DNS record was rolled back; OLD live DNS record was NEVER deleted in Cloudflare and stays synced in SQLite!
    expect(deletedDnsIds).toEqual(['dns_new_57b']);
    expect(mgrB.state.readProvisioned()?.dns?.[0]?.id).toBe('dns_old_57b');

    await mgrB.dispose();
    dbB.close();

    // Part C: Initial conflicting foreign DNS CNAME with Access enabled fails closed, reverts ingress,
    // deletes newly created Access app & service token, and leaves vault & enabled=false untouched.
    const dbC = new Database(':memory:');
    const vaultC = createInMemoryVault();
    const deletedPathsC: string[] = [];
    const ingressPutsC: Array<Array<{ hostname?: string; service: string }>> = [];
    const mgrC = new CloudflareControlPlaneManager({
      db: dbC,
      secretStore: vaultC,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'guard', 'tok', '57c'].join('_') },
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');
        if (method === 'GET' && path === '/accounts') return Response.json({ success: true, result: [{ id: 'acc_57c', name: '57C' }] });
        if (method === 'GET' && path === '/zones') return Response.json({ success: true, result: [{ id: 'zone_57c', name: 'example.com', account: { id: 'acc_57c' } }] });
        if (method === 'GET' && path === '/accounts/acc_57c/cfd_tunnel') return Response.json({ success: true, result: [] });
        if (method === 'POST' && path === '/accounts/acc_57c/cfd_tunnel') {
          return Response.json({ success: true, result: { id: 'tun_57c', name: 'goodvibes-daemon', status: 'inactive' } });
        }
        if (method === 'GET' && path === '/accounts/acc_57c/cfd_tunnel/tun_57c/token') {
          return Response.json({ success: true, result: ['tun', '57c', 'tok'].join('_') });
        }
        if (method === 'PUT' && path === '/accounts/acc_57c/cfd_tunnel/tun_57c/configurations') {
          const body = JSON.parse(String(init?.body)) as { config: { ingress: Array<{ hostname?: string; service: string }> } };
          ingressPutsC.push(body.config.ingress);
          return Response.json({ success: true, result: body });
        }
        if (method === 'GET' && path === '/accounts/acc_57c/access/apps') return Response.json({ success: true, result: [] });
        if (method === 'GET' && path === '/accounts/acc_57c/access/service_tokens') return Response.json({ success: true, result: [] });
        if (method === 'POST' && path === '/accounts/acc_57c/access/service_tokens') {
          return Response.json({
            success: true,
            result: {
              id: 'st_57c',
              name: ACCESS_APP_NAME,
              client_id: 'cid_57c',
              client_secret: ['csec', '57c', 'tok'].join('_'),
            },
          });
        }
        if (method === 'POST' && path === '/accounts/acc_57c/access/apps') {
          return Response.json({
            success: true,
            result: { id: 'app_57c', name: ACCESS_APP_NAME, domain: 'daemon.example.com', aud: 'aud_57c' },
          });
        }
        if (method === 'GET' && path === '/accounts/acc_57c/access/apps/app_57c/policies') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/accounts/acc_57c/access/apps/app_57c/policies') {
          return Response.json({ success: true, result: { id: 'pol_57c', name: 'GoodVibes Service Token', decision: 'non_identity', include: [] } });
        }
        if (method === 'GET' && path === '/zones/zone_57c/dns_records') {
          return Response.json({
            success: true,
            result: [{ id: 'dns_foreign_57c', type: 'CNAME', name: 'daemon.example.com', content: 'other.example.net', proxied: true, comment: 'foreign' }],
          });
        }
        if (method === 'DELETE') {
          deletedPathsC.push(path);
          return Response.json({ success: true, result: {} });
        }
        return Response.json({ success: true, result: [] });
      },
    });

    const resC = await mgrC.provision({
      accountId: 'acc_57c',
      zoneName: 'example.com',
      daemonHostname: 'daemon.example.com',
      tunnelServiceUrl: 'http://127.0.0.1:4242',
      components: { zeroTrustTunnel: true, zeroTrustAccess: true, dns: true },
    });
    expect(resC.ok).toBe(false);
    expect(mgrC.state.readConfig().enabled).toBe(false);
    expect(ingressPutsC.at(-1)).toEqual([{ service: 'http_status:404' }]);
    expect(deletedPathsC).toContain('/accounts/acc_57c/access/apps/app_57c');
    expect(deletedPathsC).toContain('/accounts/acc_57c/access/service_tokens/st_57c');
    expect(vaultC.has?.(CLOUDFLARE_TUNNEL_TOKEN_KEY)).toBe(false);
    expect(vaultC.has?.(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY)).toBe(false);

    await mgrC.dispose();
    dbC.close();
  });
});
