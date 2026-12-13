import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  CloudflareApiClient,
  CloudflareControlPlaneManager,
  CloudflareService,
  MAX_DISCOVERY_ITEMS,
  createCloudflareModule,
  discoverAccountResources,
  ensureTunnel,
  type CloudflareDnsRecord,
  type CloudflareProvisionStep,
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

describe('mod-cloudflare R4 burn-down regressions', () => {
  test('[P1-1] Access runs before DNS: foreign Access app withholds DNS CNAME, connector start, and enabled flag, returns ok=false, and still tracks minted service token in status().deployed', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    const callOrder: string[] = [];
    const dnsMutations: string[] = [];
    const deletedPaths: string[] = [];

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname.replace('/client/v4', '');
      callOrder.push(`${method} ${path}`);

      if (method === 'GET' && path === '/accounts') {
        return Response.json({ success: true, result: [{ id: 'acc_r4', name: 'R4 Account' }] });
      }
      if (method === 'GET' && path === '/zones') {
        return Response.json({ success: true, result: [{ id: 'zone_r4', name: 'goodvibes.dev' }] });
      }
      if (method === 'GET' && path === '/accounts/acc_r4/cfd_tunnel') {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/accounts/acc_r4/cfd_tunnel') {
        return Response.json({ success: true, result: { id: 'tun_r4', name: 'goodvibes-daemon', status: 'inactive' } });
      }
      if (method === 'PUT' && path === '/accounts/acc_r4/cfd_tunnel/tun_r4/configurations') {
        return Response.json({ success: true, result: { config: { ingress: [] } } });
      }
      if (method === 'GET' && path === '/accounts/acc_r4/cfd_tunnel/tun_r4/token') {
        return Response.json({ success: true, result: ['tun', 'r4', 'tok', '9999'].join('_') });
      }
      if (method === 'GET' && path === '/accounts/acc_r4/access/service_tokens') {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/accounts/acc_r4/access/service_tokens') {
        return Response.json({
          success: true,
          result: {
            id: 'st_r4_minted',
            name: 'GoodVibes Daemon',
            client_id: ['cid', 'r4', '1111'].join('_'),
            client_secret: ['csec', 'r4', '2222'].join('_'),
          },
        });
      }
      if (method === 'GET' && path === '/accounts/acc_r4/access/apps') {
        // Foreign Access app protecting the same daemon hostname
        return Response.json({
          success: true,
          result: [{ id: 'app_foreign_r4', name: 'Existing Corporate SSO', domain: 'daemon.goodvibes.dev', aud: 'foreign-aud' }],
        });
      }
      if (path.includes('/dns_records')) {
        if (method === 'POST' || method === 'PUT') {
          dnsMutations.push(`${method} ${path}`);
        }
        // No pre-existing DNS record exists
        return Response.json({ success: true, result: [] });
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
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'r4', 'p11', 'tok'].join('_') },
      connectorOptions: {
        binary: '/nonexistent/cloudflared-must-not-start',
        autoRestart: false,
      },
    });

    const res = await mgr.provision({
      accountId: 'acc_r4',
      zoneName: 'goodvibes.dev',
      daemonHostname: 'daemon.goodvibes.dev',
      tunnelServiceUrl: 'http://127.0.0.1:4321',
      components: { zeroTrustTunnel: true, dns: true, zeroTrustAccess: true },
      startConnector: true,
    });

    // 1. Provisioning MUST fail closed: ok=false, zero DNS records created, connector not started
    expect(res.ok).toBe(false);
    expect(res.dnsRecords).toEqual([]);
    expect(dnsMutations).toEqual([]);
    expect(callOrder.some((c) => c.includes('/dns_records'))).toBe(false);
    expect(res.connector).toBeUndefined();
    expect(mgr.connector.status().state).toBe('not-configured');

    // 2. Warning steps emitted for Access foreign skip, withheld DNS, withheld connector, and switch-on
    expect(res.steps.some((s) => s.name === 'zero-trust-access-app' && s.status === 'warning')).toBe(true);
    expect(res.steps.some((s) => s.name === 'dns-daemon-cname' && s.status === 'warning' && (s.message ?? '').includes('Zero Trust Access'))).toBe(true);
    expect(res.steps.some((s) => s.name === 'tunnel-connector' && s.status === 'warning')).toBe(true);
    expect(res.steps.some((s) => s.name === 'switch-on' && s.status === 'warning')).toBe(true);

    // 3. Integration MUST NOT be enabled, yet newly minted service token MUST appear in status().deployed
    const st = await mgr.status();
    expect(st.enabled).toBe(false);
    expect(st.config.enabled).toBe(false);
    expect(st.configured.access).toBe(false);
    expect(st.deployed.some((d) => d.kind === 'access-service-token' && d.id === 'st_r4_minted')).toBe(true);
    expect(st.deployed.some((d) => d.kind === 'access-application')).toBe(false);
    expect(st.deployed.some((d) => d.kind === 'dns-record')).toBe(false);

    // 4. disable({ deleteAccess: true }) cleanly removes the tracked service token
    const dis = await mgr.disable({ deleteAccess: true, deleteTunnel: true });
    expect(dis.ok).toBe(true);
    expect(deletedPaths).toContain('/accounts/acc_r4/access/service_tokens/st_r4_minted');
    expect(deletedPaths).toContain('/accounts/acc_r4/cfd_tunnel/tun_r4');
    expect(dis.remainingDeployed).toEqual([]);

    await mgr.dispose();
    db.close();
  });

  test('[P2-1] disable({ deleteR2: true }) never falls back to default config.r2BucketName when R2 was not provisioned', async () => {
    const db = new Database(':memory:');
    const r2Deletes: string[] = [];

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname.replace('/client/v4', '');

      if (method === 'GET' && path === '/accounts') {
        return Response.json({ success: true, result: [{ id: 'acc_r2', name: 'R2 Guard' }] });
      }
      if (method === 'GET' && path === '/accounts/acc_r2/storage/kv/namespaces') {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/accounts/acc_r2/storage/kv/namespaces') {
        return Response.json({ success: true, result: { id: 'kv_only_1', title: 'goodvibes-batch-state' } });
      }
      if (method === 'DELETE' && path.includes('/r2/buckets/')) {
        r2Deletes.push(path);
        return Response.json({ success: true, result: {} });
      }
      if (method === 'DELETE') {
        return Response.json({ success: true, result: {} });
      }
      return Response.json({ success: true, result: [] });
    };

    const mgr = new CloudflareControlPlaneManager({
      db,
      fetchImpl: mockFetch,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'r4', 'p21', 'tok'].join('_') },
    });

    // Provision ONLY KV (not R2); config.r2BucketName still holds default 'goodvibes-artifacts'
    await mgr.provision({
      accountId: 'acc_r2',
      components: { kv: true, r2: false },
    });
    expect(mgr.state.readConfig().r2BucketName).toBe('goodvibes-artifacts');
    expect(mgr.state.readProvisioned()?.r2).toBeUndefined();

    // disable({ deleteR2: true }) MUST make 0 DELETE /r2/buckets/* calls
    const dis = await mgr.disable({ deleteR2: true, deleteKv: true });
    expect(dis.ok).toBe(true);
    expect(r2Deletes).toEqual([]);
    expect(dis.steps.some((s) => s.name === 'delete-r2-bucket')).toBe(false);

    await mgr.dispose();
    db.close();
  });

  test('[P2-2] CloudflareApiClient paginates across all list* endpoints, supports cursor-based R2 pagination, and emits discovery truncation warning above 250 items', async () => {
    const seenQueries: Record<string, string[]> = {};
    const recordQuery = (key: string, url: URL): void => {
      const list = seenQueries[key] ?? [];
      list.push(url.search);
      seenQueries[key] = list;
    };

    const mockFetch = async (input: string | URL | Request): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const path = url.pathname.replace('/client/v4', '');
      const page = Number(url.searchParams.get('page') ?? '1');

      if (path === '/user/tokens/permission_groups') {
        recordQuery('permission_groups', url);
        const total = 225;
        const perPage = 100;
        const start = (page - 1) * perPage;
        const end = Math.min(total, start + perPage);
        const rows = Array.from({ length: Math.max(0, end - start) }, (_, i) => ({
          id: `pg_${start + i + 1}`,
          name: `Permission ${start + i + 1}`,
          scopes: ['com.cloudflare.api.account'],
        }));
        return Response.json({
          success: true,
          result: rows,
          result_info: { page, per_page: perPage, total_pages: 3, count: rows.length },
        });
      }

      if (path === '/accounts') {
        recordQuery('accounts', url);
        return Response.json({
          success: true,
          result: [{ id: 'acc_pg', name: 'Paginated Account' }],
          result_info: { page: 1, per_page: 50, total_pages: 1, count: 1 },
        });
      }

      if (path === '/zones') {
        recordQuery('zones', url);
        // 6 pages of 50 zones = 300 zones -> should stop at 251 and trigger discovery truncation warning at 250
        const perPage = 50;
        const total = 300;
        const start = (page - 1) * perPage;
        const end = Math.min(total, start + perPage);
        const rows = Array.from({ length: Math.max(0, end - start) }, (_, i) => ({
          id: `zone_${start + i + 1}`,
          name: `z${start + i + 1}.example.net`,
          status: 'active',
          account: { id: 'acc_pg' },
        }));
        return Response.json({
          success: true,
          result: rows,
          result_info: { page, per_page: perPage, total_pages: 6, count: rows.length },
        });
      }

      if (path === '/accounts/acc_pg/access/apps') {
        recordQuery('access_apps', url);
        // 2 pages of 2 apps with query filter preserved
        const pageRows =
          page === 1
            ? [
                { id: 'app_1', name: 'App 1', domain: 'a1.example.net' },
                { id: 'app_2', name: 'App 2', domain: 'a2.example.net' },
              ]
            : [{ id: 'app_3', name: 'App 3', domain: 'a3.example.net' }];
        return Response.json({
          success: true,
          result: pageRows,
          result_info: { page, per_page: 2, total_pages: 2, count: pageRows.length },
        });
      }

      if (path === '/accounts/acc_pg/storage/kv/namespaces') {
        recordQuery('kv', url);
        // Short-page termination without total_pages
        const pageRows =
          page === 1
            ? [
                { id: 'kv_1', title: 'ns-1' },
                { id: 'kv_2', title: 'ns-2' },
              ]
            : [{ id: 'kv_3', title: 'ns-3' }];
        return Response.json({
          success: true,
          result: pageRows,
          result_info: { page, per_page: 2, count: pageRows.length },
        });
      }

      if (path === '/accounts/acc_pg/r2/buckets') {
        recordQuery('r2', url);
        const cursor = url.searchParams.get('cursor');
        if (!cursor) {
          return Response.json({
            success: true,
            result: { buckets: [{ name: 'b1' }, { name: 'b2' }] },
            result_info: { cursor: 'cur_page_2', per_page: 2 },
          });
        }
        if (cursor === 'cur_page_2') {
          return Response.json({
            success: true,
            result: { buckets: [{ name: 'b3' }] },
            result_info: { cursor: 'cur_page_3', per_page: 2 },
          });
        }
        if (cursor === 'cur_page_3') {
          return Response.json({
            success: true,
            result: { buckets: [{ name: 'b4' }] },
            result_info: { cursor: '', per_page: 2 },
          });
        }
        return Response.json({ success: true, result: { buckets: [] } });
      }

      if (path === '/accounts/acc_pg/cfd_tunnel') {
        recordQuery('tunnels', url);
        const pageRows = page === 1 ? [{ id: 'tun_1', name: 't1', status: 'healthy' }] : [{ id: 'tun_2', name: 't2', status: 'healthy' }];
        return Response.json({
          success: true,
          result: pageRows,
          result_info: { page, per_page: 1, total_pages: 2, count: 1 },
        });
      }

      if (path === '/accounts/acc_pg/queues') {
        recordQuery('queues', url);
        return Response.json({ success: true, result: [{ queue_id: 'q1', queue_name: 'q-one' }] });
      }

      if (path === '/accounts/acc_pg/workers/scripts') {
        return Response.json({ success: true, result: [{ id: 'w1' }] });
      }

      if (path === '/accounts/acc_pg/secrets_store/stores') {
        recordQuery('secrets_stores', url);
        const pageRows = page === 1 ? [{ id: 'ss_1', name: 's1' }] : [{ id: 'ss_2', name: 's2' }];
        return Response.json({
          success: true,
          result: pageRows,
          result_info: { page, per_page: 1, total_pages: 2, count: 1 },
        });
      }

      return Response.json({ success: true, result: [] });
    };

    const client = new CloudflareApiClient(['cf', 'r4', 'p22', 'tok'].join('_'), { fetchImpl: mockFetch });

    // 1. listPermissionGroups collects all 225 items across 3 pages
    const groups = await client.listPermissionGroups();
    expect(groups.length).toBe(225);
    expect(groups[0]?.id).toBe('pg_1');
    expect(groups[224]?.id).toBe('pg_225');
    expect(seenQueries['permission_groups']?.length).toBe(3);

    // 2. listZones preserves account.id filter and caps at MAX_DISCOVERY_ITEMS + 1 = 251
    const zones = await client.listZones({ accountId: 'acc_pg' });
    expect(zones.length).toBe(MAX_DISCOVERY_ITEMS + 1);
    expect(seenQueries['zones']?.every((q) => q.includes('account.id=acc_pg'))).toBe(true);

    // 3. listAccessApplications paginates and preserves domain filter
    const apps = await client.listAccessApplications('acc_pg', { domain: 'a1.example.net' });
    expect(apps.map((a) => a.id)).toEqual(['app_1', 'app_2', 'app_3']);
    expect(seenQueries['access_apps']?.every((q) => q.includes('domain=a1.example.net'))).toBe(true);

    // 4. listKvNamespaces terminates on short page without total_pages
    const kv = await client.listKvNamespaces('acc_pg');
    expect(kv.map((k) => k.id)).toEqual(['kv_1', 'kv_2', 'kv_3']);

    // 5. listR2Buckets follows cursor across 3 pages
    const buckets = await client.listR2Buckets('acc_pg');
    expect(buckets.map((b) => b.name)).toEqual(['b1', 'b2', 'b3', 'b4']);
    expect(seenQueries['r2']?.some((q) => q.includes('cursor=cur_page_2'))).toBe(true);
    expect(seenQueries['r2']?.some((q) => q.includes('cursor=cur_page_3'))).toBe(true);

    // 6. listSecretsStores paginates across 2 pages
    const stores = await client.listSecretsStores('acc_pg');
    expect(stores.map((s) => s.id)).toEqual(['ss_1', 'ss_2']);

    // 7. discoverAccountResources caps zones at MAX_DISCOVERY_ITEMS (250) and emits truncation warning
    const discovered = await discoverAccountResources(client, {
      accountId: 'acc_pg',
      configuredAccountId: '',
      configuredZoneId: '',
      configuredZoneName: '',
      includeResources: true,
    });
    expect(discovered.zones.length).toBe(MAX_DISCOVERY_ITEMS);
    expect(discovered.warnings.some((w) => w.includes('zones') && w.includes(String(MAX_DISCOVERY_ITEMS)))).toBe(true);
    expect(discovered.tunnels.map((t) => t.id)).toEqual(['tun_1', 'tun_2']);
    expect(discovered.kvNamespaces.map((k) => k.id)).toEqual(['kv_1', 'kv_2', 'kv_3']);
    expect(discovered.r2Buckets.map((b) => b.name)).toEqual(['b1', 'b2', 'b3', 'b4']);
  });

  test('[P2-4] cloudflare.dns.upsert creates on first call and updates existing record on second call (no duplicate POST)', async () => {
    const records: CloudflareDnsRecord[] = [];
    const requests: string[] = [];
    let seq = 0;

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname.replace('/client/v4', '');
      requests.push(`${method} ${path}`);

      if (method === 'GET' && path === '/zones/zone_up/dns_records') {
        const typeFilter = url.searchParams.get('type');
        const nameFilter = url.searchParams.get('name');
        const filtered = records.filter(
          (r) => (!typeFilter || r.type === typeFilter) && (!nameFilter || r.name.toLowerCase() === nameFilter.toLowerCase()),
        );
        return Response.json({ success: true, result: filtered });
      }
      if (method === 'POST' && path === '/zones/zone_up/dns_records') {
        const body = JSON.parse(String(init?.body)) as { type: string; name: string; content: string; proxied?: boolean };
        const created: CloudflareDnsRecord = {
          id: `rec_${++seq}`,
          type: body.type,
          name: body.name,
          content: body.content,
          proxied: Boolean(body.proxied),
        };
        records.push(created);
        return Response.json({ success: true, result: created });
      }
      if (method === 'PUT' && path.startsWith('/zones/zone_up/dns_records/')) {
        const recordId = path.split('/').pop() ?? '';
        const body = JSON.parse(String(init?.body)) as { type: string; name: string; content: string; proxied?: boolean };
        const idx = records.findIndex((r) => r.id === recordId);
        const updated: CloudflareDnsRecord = {
          id: recordId,
          type: body.type,
          name: body.name,
          content: body.content,
          proxied: Boolean(body.proxied),
        };
        if (idx >= 0) records[idx] = updated;
        return Response.json({ success: true, result: updated });
      }
      return Response.json({ success: false, errors: [{ message: `unexpected ${method} ${path}` }] }, { status: 404 });
    };

    const svc = new CloudflareService(mockFetch, {
      CLOUDFLARE_API_TOKEN: ['cf', 'r4', 'p24', 'tok'].join('_'),
    });
    const mod = createCloudflareModule(svc);
    let upsertHandler: ((input: unknown) => Promise<unknown>) | undefined;
    let upsertDescription = '';
    mod.setup({
      registerRpc: (def: { method: string; description: string; handler: (input: unknown) => Promise<unknown> }) => {
        if (def.method === 'cloudflare.dns.upsert') {
          upsertHandler = def.handler;
          upsertDescription = def.description;
        }
      },
      registerTool: () => undefined,
      registerCommand: () => undefined,
      registerHook: () => undefined,
      registerEventType: () => undefined,
    } as unknown as Parameters<typeof mod.setup>[0]);

    expect(upsertHandler).toBeDefined();
    expect(upsertDescription.toLowerCase()).toContain('upsert');

    // 1. First CNAME upsert creates via POST
    const first = (await upsertHandler!({
      zoneId: 'zone_up',
      type: 'CNAME',
      name: 'app.goodvibes.dev',
      content: 'tun-a.cfargotunnel.com',
      proxied: true,
    })) as CloudflareDnsRecord;
    expect(first.id).toBe('rec_1');
    expect(first.content).toBe('tun-a.cfargotunnel.com');
    expect(records.length).toBe(1);

    // 2. Second CNAME upsert (case + trailing dot variation) updates via PUT without duplicate POST
    const second = (await upsertHandler!({
      zoneId: 'zone_up',
      type: 'CNAME',
      name: 'APP.GOODVIBES.DEV.',
      content: 'tun-b.cfargotunnel.com',
      proxied: false,
    })) as CloudflareDnsRecord;
    expect(second.id).toBe('rec_1');
    expect(second.content).toBe('tun-b.cfargotunnel.com');
    expect(second.proxied).toBe(false);
    expect(records.length).toBe(1);
    expect(requests.filter((r) => r === 'POST /zones/zone_up/dns_records').length).toBe(1);
    expect(requests.filter((r) => r === 'PUT /zones/zone_up/dns_records/rec_1').length).toBe(1);

    // 3. TXT upsert creates first, updates unambiguous single TXT, and creates when ambiguous
    const txt1 = await svc.upsertDnsRecord({
      zoneId: 'zone_up',
      type: 'TXT',
      name: '_acme-challenge.goodvibes.dev',
      content: 'token-v1',
    });
    expect(txt1.id).toBe('rec_2');
    const txt1Updated = await svc.upsertDnsRecord({
      zoneId: 'zone_up',
      type: 'TXT',
      name: '_acme-challenge.goodvibes.dev',
      content: 'token-v2',
    });
    expect(txt1Updated.id).toBe('rec_2');
    expect(txt1Updated.content).toBe('token-v2');

    // Add a second distinct TXT record directly so matching becomes ambiguous
    records.push({
      id: 'rec_existing_txt',
      type: 'TXT',
      name: '_acme-challenge.goodvibes.dev',
      content: 'token-other',
      proxied: false,
    });
    const txt3 = await svc.upsertDnsRecord({
      zoneId: 'zone_up',
      type: 'TXT',
      name: '_acme-challenge.goodvibes.dev',
      content: 'token-v3',
    });
    expect(txt3.id).toBe('rec_3');

    await mod.dispose?.();
  });

  test('[P3-1] ensureTunnel preserves warp-routing on reused tunnels and updateTunnelConfiguration returns warpRouting', async () => {
    let putBody: Record<string, unknown> | undefined;

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname.replace('/client/v4', '');

      if (method === 'GET' && path === '/accounts/acc_warp/cfd_tunnel') {
        return Response.json({
          success: true,
          result: [{ id: 'tun_warp', name: 'existing-warp-tunnel', status: 'healthy' }],
        });
      }
      if (method === 'GET' && path === '/accounts/acc_warp/cfd_tunnel/tun_warp/configurations') {
        return Response.json({
          success: true,
          result: {
            config: {
              ingress: [
                { hostname: 'other.goodvibes.dev', service: 'http://127.0.0.1:8080' },
                { service: 'http_status:404' },
              ],
              'warp-routing': { enabled: true },
            },
          },
        });
      }
      if (method === 'PUT' && path === '/accounts/acc_warp/cfd_tunnel/tun_warp/configurations') {
        putBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({ success: true, result: putBody });
      }
      if (method === 'GET' && path === '/accounts/acc_warp/cfd_tunnel/tun_warp/token') {
        return Response.json({ success: true, result: ['tun', 'warp', 'tok', '1234'].join('_') });
      }
      return Response.json({ success: false, errors: [{ message: `unexpected ${method} ${path}` }] }, { status: 404 });
    };

    const client = new CloudflareApiClient(['cf', 'r4', 'p31', 'tok'].join('_'), { fetchImpl: mockFetch });
    const steps: CloudflareProvisionStep[] = [];

    const outcome = await ensureTunnel(client, {
      accountId: 'acc_warp',
      tunnelName: 'existing-warp-tunnel',
      daemonHostname: 'daemon.goodvibes.dev',
      tunnelServiceUrl: 'http://127.0.0.1:4321',
      persist: false,
      steps,
    });

    expect(outcome.created).toBe(false);
    expect(putBody).toBeDefined();
    const cfg = (putBody as { config?: { ingress?: Array<{ hostname?: string; service: string }>; 'warp-routing'?: { enabled: boolean } } }).config;
    expect(cfg?.['warp-routing']).toEqual({ enabled: true });
    expect(cfg?.ingress?.some((r) => r.hostname === 'other.goodvibes.dev')).toBe(true);
    expect(cfg?.ingress?.some((r) => r.hostname === 'daemon.goodvibes.dev')).toBe(true);
    expect(cfg?.ingress?.at(-1)).toEqual({ service: 'http_status:404' });

    const updated = await client.updateTunnelConfiguration('acc_warp', 'tun_warp', {
      ingress: [{ service: 'http_status:404' }],
      warpRouting: { enabled: true },
    });
    expect(updated.warpRouting).toEqual({ enabled: true });
  });
});
