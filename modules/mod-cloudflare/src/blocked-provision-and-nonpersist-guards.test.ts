import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  ACCESS_APP_NAME,
  CloudflareControlPlaneManager,
  DNS_RECORD_COMMENT,
  type CloudflareAccessAppRecord,
  type CloudflareDnsRecord,
  type CloudflareSecretStorePort,
} from './index.ts';

function createInMemoryVault(): CloudflareSecretStorePort & { readonly store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    get(key: string) { return store.get(key); },
    set(key: string, value: string) { store.set(key, value); },
    delete(key: string) { return store.delete(key); },
    has(key: string) { return store.has(key); },
  };
}

describe('mod-cloudflare blocked provision and persistConfig=false guards', () => {
  test('blocked provision with alternate existing tunnelId preserves owned provisioned.tunnel, active config fields, and Access protection on disable()', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    const deletedTunnels: string[] = [];
    const deletedApps: string[] = [];
    const deletedDns: string[] = [];
    const tunnelConfigs = new Map<string, Array<{ hostname?: string; service: string }>>([
      ['tun_live_1', [{ hostname: 'a.gv-demo.dev', service: 'http://127.0.0.1:4000' }, { service: 'http_status:404' }]],
      ['tun_alt_2', [{ service: 'http_status:404' }]],
    ]);
    const apps = new Map<string, CloudflareAccessAppRecord>([
      ['app_live_1', { id: 'app_live_1', name: ACCESS_APP_NAME, domain: 'a.gv-demo.dev', aud: 'aud_live_1' }],
      ['app_foreign_b', { id: 'app_foreign_b', name: 'Foreign SSO App', domain: 'b.other-demo.dev', aud: 'aud_foreign' }],
    ]);
    const dnsByZone = new Map<string, CloudflareDnsRecord[]>([
      ['zone_a', [{ id: 'dns_a_1', type: 'CNAME', name: 'a.gv-demo.dev', content: 'tun_live_1.cfargotunnel.com', proxied: true, comment: DNS_RECORD_COMMENT }]],
      ['zone_b', []],
    ]);
    let failTunnel1Delete = false;

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname.replace('/client/v4', '');

      if (method === 'GET' && path === '/accounts') {
        return Response.json({ success: true, result: [{ id: 'acc_1', name: 'Primary' }] });
      }
      if (method === 'GET' && path === '/zones') {
        return Response.json({
          success: true,
          result: [
            { id: 'zone_a', name: 'gv-demo.dev', account: { id: 'acc_1' } },
            { id: 'zone_b', name: 'other-demo.dev', account: { id: 'acc_1' } },
          ],
        });
      }
      if (method === 'GET' && path === '/zones/zone_a') {
        return Response.json({ success: true, result: { id: 'zone_a', name: 'gv-demo.dev', account: { id: 'acc_1' } } });
      }
      if (method === 'GET' && path === '/zones/zone_b') {
        return Response.json({ success: true, result: { id: 'zone_b', name: 'other-demo.dev', account: { id: 'acc_1' } } });
      }
      if (method === 'GET' && path === '/accounts/acc_1/cfd_tunnel') {
        return Response.json({
          success: true,
          result: [
            { id: 'tun_live_1', name: 'goodvibes-live', status: 'healthy' },
            { id: 'tun_alt_2', name: 'shared-alt', status: 'healthy' },
          ],
        });
      }
      if (method === 'GET' && path === '/accounts/acc_1/cfd_tunnel/tun_live_1') {
        return Response.json({ success: true, result: { id: 'tun_live_1', name: 'goodvibes-live', status: 'healthy' } });
      }
      if (method === 'GET' && path === '/accounts/acc_1/cfd_tunnel/tun_alt_2') {
        return Response.json({ success: true, result: { id: 'tun_alt_2', name: 'shared-alt', status: 'healthy' } });
      }
      if (method === 'GET' && path.endsWith('/token')) {
        return Response.json({ success: true, result: 'eyJ0b2tlbiI6InRlc3QifQ==' });
      }
      const cfgMatch = /^\/accounts\/acc_1\/cfd_tunnel\/([^/]+)\/configurations$/.exec(path);
      if (cfgMatch) {
        const tid = cfgMatch[1]!;
        if (method === 'GET') {
          return Response.json({ success: true, result: { config: { ingress: tunnelConfigs.get(tid) ?? [{ service: 'http_status:404' }] } } });
        }
        if (method === 'PUT') {
          const parsed = JSON.parse(String(init?.body)) as { config: { ingress: Array<{ hostname?: string; service: string }> } };
          tunnelConfigs.set(tid, parsed.config.ingress);
          return Response.json({ success: true, result: parsed });
        }
      }
      const delTunMatch = /^\/accounts\/acc_1\/cfd_tunnel\/([^/]+)$/.exec(path);
      if (method === 'DELETE' && delTunMatch) {
        const tid = delTunMatch[1]!;
        if (tid === 'tun_live_1' && failTunnel1Delete) {
          return Response.json({ success: false, errors: [{ code: 1000, message: 'active connections' }] }, { status: 400 });
        }
        deletedTunnels.push(tid);
        return Response.json({ success: true, result: { id: tid } });
      }
      if (method === 'GET' && path === '/accounts/acc_1/access/organizations') {
        return Response.json({ success: true, result: { auth_domain: 'team-b.cloudflareaccess.com' } });
      }
      if (method === 'GET' && path === '/accounts/acc_1/access/apps') {
        return Response.json({ success: true, result: [...apps.values()] });
      }
      const appMatch = /^\/accounts\/acc_1\/access\/apps\/([^/]+)$/.exec(path);
      if (appMatch) {
        const aid = appMatch[1]!;
        if (method === 'GET') {
          const rec = apps.get(aid);
          if (!rec) return Response.json({ success: false, errors: [{ code: 404, message: 'not found' }] }, { status: 404 });
          return Response.json({ success: true, result: rec });
        }
        if (method === 'DELETE') {
          deletedApps.push(aid);
          apps.delete(aid);
          return Response.json({ success: true, result: { id: aid } });
        }
      }
      if (method === 'GET' && path === '/accounts/acc_1/access/service_tokens') {
        return Response.json({ success: true, result: [{ id: 'st_1', name: 'goodvibes-daemon-access', client_id: 'cid_1' }] });
      }
      if (method === 'POST' && path === '/accounts/acc_1/access/service_tokens') {
        return Response.json({ success: true, result: { id: 'st_new', name: 'goodvibes-daemon-access', client_id: 'cid_new', client_secret: 'csec_new' } });
      }
      const dnsListMatch = /^\/zones\/([^/]+)\/dns_records$/.exec(path);
      if (method === 'GET' && dnsListMatch) {
        return Response.json({ success: true, result: dnsByZone.get(dnsListMatch[1]!) ?? [] });
      }
      const dnsDelMatch = /^\/zones\/([^/]+)\/dns_records\/([^/]+)$/.exec(path);
      if (method === 'DELETE' && dnsDelMatch) {
        deletedDns.push(dnsDelMatch[2]!);
        return Response.json({ success: true, result: { id: dnsDelMatch[2]! } });
      }
      return Response.json({ success: true, result: {} });
    };

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'guard', 'tok', '1111'].join('_') },
      fetchImpl: mockFetch,
    });
    try {
      // Seed live owned deployment on a.gv-demo.dev / zone_a / team-a / tun_live_1 / app_live_1
      mgr.state.updateConfig({
        enabled: true,
        accountId: 'acc_1',
        zoneId: 'zone_a',
        zoneName: 'gv-demo.dev',
        daemonHostname: 'a.gv-demo.dev',
        daemonBaseUrl: 'http://127.0.0.1:4000',
        tunnelId: 'tun_live_1',
        tunnelName: 'goodvibes-live',
        accessAppId: 'app_live_1',
        accessAppAud: 'aud_live_1',
        accessTeamDomain: 'team-a.cloudflareaccess.com',
      });
      mgr.state.mergeProvisioned({
        accountId: 'acc_1',
        tunnel: {
          id: 'tun_live_1',
          name: 'goodvibes-live',
          hostname: 'a.gv-demo.dev',
          serviceUrl: 'http://127.0.0.1:4000',
        },
        access: {
          appId: 'app_live_1',
          hostname: 'a.gv-demo.dev',
          aud: 'aud_live_1',
          teamDomain: 'team-a.cloudflareaccess.com',
        },
        dns: [{ id: 'dns_a_1', zoneId: 'zone_a', name: 'a.gv-demo.dev', target: 'tun_live_1.cfargotunnel.com' }],
      });

      // Blocked provision targeting alternate existing tunnel tun_alt_2, zone_b, team-b, and foreign Access app on b.other-demo.dev
      const res = await mgr.provision({
        accountId: 'acc_1',
        zoneName: 'other-demo.dev',
        tunnelId: 'tun_alt_2',
        daemonHostname: 'b.other-demo.dev',
        tunnelServiceUrl: 'http://127.0.0.1:5000',
        accessTeamDomain: 'team-b.cloudflareaccess.com',
        components: { zeroTrustTunnel: true, zeroTrustAccess: true, dns: true },
      });
      expect(res.ok).toBe(false);

      // D3-H6: provisioned.tunnel MUST remain owned tun_live_1 with original hostname and serviceUrl
      const prov = mgr.state.readProvisioned();
      expect(prov?.tunnel?.id).toBe('tun_live_1');
      expect(prov?.tunnel?.adopted).toBeUndefined();
      expect(prov?.tunnel?.hostname).toBe('a.gv-demo.dev');
      expect(prov?.tunnel?.serviceUrl).toBe('http://127.0.0.1:4000');

      // D3-H7: active config.accessTeamDomain, zoneId, zoneName, daemonBaseUrl MUST remain intact
      const cfg = mgr.state.readConfig();
      expect(cfg.accessTeamDomain).toBe('team-a.cloudflareaccess.com');
      expect(cfg.zoneId).toBe('zone_a');
      expect(cfg.zoneName).toBe('gv-demo.dev');
      expect(cfg.daemonBaseUrl).toBe('http://127.0.0.1:4000');
      expect(cfg.daemonHostname).toBe('a.gv-demo.dev');
      expect(cfg.tunnelId).toBe('tun_live_1');

      // Fail-closed teardown proof: if deleting tun_live_1 fails, disable() MUST NOT delete app_live_1!
      failTunnel1Delete = true;
      const dis1 = await mgr.disable({ deleteDns: true, deleteTunnel: true, deleteAccess: true });
      expect(dis1.ok).toBe(true);
      expect(deletedDns).toEqual(['dns_a_1']);
      expect(deletedTunnels).toEqual([]);
      expect(deletedApps).toEqual([]);

      // When tun_live_1 CAN be deleted, disable() deletes tun_live_1 and then app_live_1
      failTunnel1Delete = false;
      await mgr.disable({ deleteDns: true, deleteTunnel: true, deleteAccess: true });
      expect(deletedTunnels).toEqual(['tun_live_1']);
      expect(deletedApps).toEqual(['app_live_1']);
    } finally {
      await mgr.dispose();
      db.close();
    }
  });

  test('blocked provision with failed replacement tunnel delete tracks retiredTunnelIds without replacing active tunnel', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    let failNewTunnelDelete = true;
    const deletedTunnels: string[] = [];

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname.replace('/client/v4', '');

      if (method === 'GET' && path === '/accounts') {
        return Response.json({ success: true, result: [{ id: 'acc_1', name: 'Primary' }] });
      }
      if (method === 'GET' && path === '/zones') {
        return Response.json({ success: true, result: [{ id: 'zone_a', name: 'gv-demo.dev', account: { id: 'acc_1' } }] });
      }
      if (method === 'GET' && path === '/accounts/acc_1/cfd_tunnel') {
        return Response.json({ success: true, result: [{ id: 'tun_live_1', name: 'goodvibes-live', status: 'healthy' }] });
      }
      if (method === 'GET' && path === '/accounts/acc_1/cfd_tunnel/tun_live_1') {
        return Response.json({ success: true, result: { id: 'tun_live_1', name: 'goodvibes-live', status: 'healthy' } });
      }
      if (method === 'GET' && path === '/accounts/acc_1/cfd_tunnel/tun_new_missing') {
        return Response.json({ success: false, errors: [{ code: 404, message: 'not found' }] }, { status: 404 });
      }
      if (method === 'POST' && path === '/accounts/acc_1/cfd_tunnel') {
        return Response.json({ success: true, result: { id: 'tun_created_9', name: 'replacement-tun', status: 'inactive', token: 'tok-rep-9' } });
      }
      if (method === 'GET' && path === '/accounts/acc_1/cfd_tunnel/tun_created_9/token') {
        return Response.json({ success: true, result: 'eyJ0b2tlbiI6InJlcDkifQ==' });
      }
      if (method === 'GET' && path.endsWith('/configurations')) {
        return Response.json({ success: true, result: { config: { ingress: [{ service: 'http_status:404' }] } } });
      }
      if (method === 'PUT' && path.endsWith('/configurations')) {
        return Response.json({ success: true, result: JSON.parse(String(init?.body)) });
      }
      const delMatch = /^\/accounts\/acc_1\/cfd_tunnel\/([^/]+)$/.exec(path);
      if (method === 'DELETE' && delMatch) {
        const tid = delMatch[1]!;
        if (tid === 'tun_created_9' && failNewTunnelDelete) {
          return Response.json({ success: false, errors: [{ code: 500, message: 'transient error' }] }, { status: 500 });
        }
        deletedTunnels.push(tid);
        return Response.json({ success: true, result: { id: tid } });
      }
      if (method === 'GET' && path === '/accounts/acc_1/access/apps') {
        return Response.json({
          success: true,
          result: [{ id: 'app_foreign', name: 'Foreign App', domain: 'b.gv-demo.dev', aud: 'aud_f' }],
        });
      }
      if (method === 'GET' && path === '/accounts/acc_1/access/service_tokens') {
        return Response.json({ success: true, result: [] });
      }
      return Response.json({ success: true, result: {} });
    };

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'ret', 'tok', '2222'].join('_') },
      fetchImpl: mockFetch,
    });
    try {
      mgr.state.updateConfig({
        enabled: true,
        accountId: 'acc_1',
        zoneId: 'zone_a',
        zoneName: 'gv-demo.dev',
        daemonHostname: 'a.gv-demo.dev',
        tunnelId: '',
        tunnelName: 'goodvibes-live',
      });
      mgr.state.mergeProvisioned({
        accountId: 'acc_1',
        tunnel: { id: 'tun_live_1', name: 'goodvibes-live', hostname: 'a.gv-demo.dev', serviceUrl: 'http://127.0.0.1:4000' },
      });

      const res = await mgr.provision({
        accountId: 'acc_1',
        tunnelName: 'replacement-tun',
        daemonHostname: 'b.gv-demo.dev',
        tunnelServiceUrl: 'http://127.0.0.1:5000',
        components: { zeroTrustTunnel: true, zeroTrustAccess: true },
      });
      expect(res.ok).toBe(false);

      const prov = mgr.state.readProvisioned();
      expect(prov?.tunnel?.id).toBe('tun_live_1');
      expect(prov?.tunnel?.retiredTunnelIds).toEqual(['tun_created_9']);

      // disable() cleans up both tun_live_1 and retired tun_created_9
      failNewTunnelDelete = false;
      await mgr.disable({ deleteTunnel: true });
      expect(deletedTunnels).toEqual(['tun_live_1', 'tun_created_9']);
      expect(mgr.state.readProvisioned()?.tunnel).toBeUndefined();
    } finally {
      await mgr.dispose();
      db.close();
    }
  });

  test('provision({ persistConfig: false }) on a new daemonHostname does not retire persisted Tunnel ingress, DNS CNAME, or Access app', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    let currentIngress: Array<{ hostname?: string; service: string }> = [
      { hostname: 'old.gv-demo.dev', service: 'http://127.0.0.1:4000' },
      { service: 'http_status:404' },
    ];
    const deletedDnsIds: string[] = [];
    const deletedAppIds: string[] = [];

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname.replace('/client/v4', '');

      if (method === 'GET' && path === '/accounts') {
        return Response.json({ success: true, result: [{ id: 'acc_1', name: 'Primary' }] });
      }
      if (method === 'GET' && path === '/zones') {
        return Response.json({ success: true, result: [{ id: 'zone_1', name: 'gv-demo.dev', account: { id: 'acc_1' } }] });
      }
      if (method === 'GET' && path === '/zones/zone_1') {
        return Response.json({ success: true, result: { id: 'zone_1', name: 'gv-demo.dev', account: { id: 'acc_1' } } });
      }
      if (method === 'GET' && path === '/accounts/acc_1/cfd_tunnel') {
        return Response.json({ success: true, result: [{ id: 'tun_1', name: 'goodvibes-daemon', status: 'healthy' }] });
      }
      if (method === 'GET' && path === '/accounts/acc_1/cfd_tunnel/tun_1') {
        return Response.json({ success: true, result: { id: 'tun_1', name: 'goodvibes-daemon', status: 'healthy' } });
      }
      if (method === 'GET' && path === '/accounts/acc_1/cfd_tunnel/tun_1/token') {
        return Response.json({ success: true, result: 'eyJ0b2tlbiI6Im5vbnBlcnNpc3QifQ==' });
      }
      if (method === 'GET' && path === '/accounts/acc_1/cfd_tunnel/tun_1/configurations') {
        return Response.json({ success: true, result: { config: { ingress: currentIngress } } });
      }
      if (method === 'PUT' && path === '/accounts/acc_1/cfd_tunnel/tun_1/configurations') {
        const parsed = JSON.parse(String(init?.body)) as { config: { ingress: Array<{ hostname?: string; service: string }> } };
        currentIngress = parsed.config.ingress;
        return Response.json({ success: true, result: parsed });
      }
      if (method === 'GET' && path === '/accounts/acc_1/access/organizations') {
        return Response.json({ success: true, result: { auth_domain: 'team.cloudflareaccess.com' } });
      }
      if (method === 'GET' && path === '/accounts/acc_1/access/apps') {
        return Response.json({
          success: true,
          result: [{ id: 'app_old', name: ACCESS_APP_NAME, domain: 'old.gv-demo.dev', aud: 'aud_old' }],
        });
      }
      if (method === 'POST' && path === '/accounts/acc_1/access/apps') {
        return Response.json({
          success: true,
          result: { id: 'app_new', name: ACCESS_APP_NAME, domain: 'new.gv-demo.dev', aud: 'aud_new' },
        });
      }
      if (method === 'GET' && path === '/accounts/acc_1/access/apps/app_new/policies') {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/accounts/acc_1/access/apps/app_new/policies') {
        return Response.json({ success: true, result: { id: 'pol_new', name: 'Allow', decision: 'allow', include: [] } });
      }
      const delAppMatch = /^\/accounts\/acc_1\/access\/apps\/([^/]+)$/.exec(path);
      if (method === 'DELETE' && delAppMatch) {
        deletedAppIds.push(delAppMatch[1]!);
        return Response.json({ success: true, result: { id: delAppMatch[1]! } });
      }
      if (method === 'GET' && path === '/accounts/acc_1/access/service_tokens') {
        return Response.json({ success: true, result: [{ id: 'st_1', name: 'goodvibes-daemon-access', client_id: 'cid_1' }] });
      }
      if (method === 'POST' && path === '/accounts/acc_1/access/service_tokens') {
        return Response.json({ success: true, result: { id: 'st_new', name: 'goodvibes-daemon-access', client_id: 'cid_new', client_secret: 'csec_new' } });
      }
      if (method === 'GET' && path === '/zones/zone_1/dns_records') {
        const nameParam = url.searchParams.get('name');
        const allRecs = [
          { id: 'dns_old', type: 'CNAME', name: 'old.gv-demo.dev', content: 'tun_1.cfargotunnel.com', proxied: true, comment: DNS_RECORD_COMMENT },
        ];
        const filtered = nameParam ? allRecs.filter((r) => r.name === nameParam) : allRecs;
        return Response.json({ success: true, result: filtered });
      }
      if (method === 'POST' && path === '/zones/zone_1/dns_records') {
        return Response.json({
          success: true,
          result: { id: 'dns_new', type: 'CNAME', name: 'new.gv-demo.dev', content: 'tun_1.cfargotunnel.com', proxied: true, comment: DNS_RECORD_COMMENT },
        });
      }
      const delDnsMatch = /^\/zones\/zone_1\/dns_records\/([^/]+)$/.exec(path);
      if (method === 'DELETE' && delDnsMatch) {
        deletedDnsIds.push(delDnsMatch[1]!);
        return Response.json({ success: true, result: { id: delDnsMatch[1]! } });
      }
      return Response.json({ success: true, result: {} });
    };

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'np', 'tok', '3333'].join('_') },
      fetchImpl: mockFetch,
    });
    try {
      mgr.state.updateConfig({
        enabled: true,
        accountId: 'acc_1',
        zoneId: 'zone_1',
        zoneName: 'gv-demo.dev',
        daemonHostname: 'old.gv-demo.dev',
        daemonBaseUrl: 'http://127.0.0.1:4000',
        tunnelId: 'tun_1',
        tunnelName: 'goodvibes-daemon',
        accessAppId: 'app_old',
        accessAppAud: 'aud_old',
        accessTeamDomain: 'team.cloudflareaccess.com',
      });
      mgr.state.mergeProvisioned({
        accountId: 'acc_1',
        tunnel: { id: 'tun_1', name: 'goodvibes-daemon', hostname: 'old.gv-demo.dev', serviceUrl: 'http://127.0.0.1:4000' },
        access: { appId: 'app_old', hostname: 'old.gv-demo.dev', aud: 'aud_old', teamDomain: 'team.cloudflareaccess.com' },
        dns: [{ id: 'dns_old', zoneId: 'zone_1', name: 'old.gv-demo.dev', target: 'tun_1.cfargotunnel.com' }],
      });

      const res = await mgr.provision({
        accountId: 'acc_1',
        daemonHostname: 'new.gv-demo.dev',
        tunnelServiceUrl: 'http://127.0.0.1:4000',
        accessServiceTokenId: 'st_1',
        accessAllowedEmails: ['owner@gv-demo.dev'],
        persistConfig: false,
        components: { zeroTrustTunnel: true, zeroTrustAccess: true, dns: true },
      });
      expect(res.steps.filter((s) => s.status === 'warning')).toEqual([]);
      expect(res.ok).toBe(true);

      // Persisted old.gv-demo.dev ingress, DNS CNAME, and Access app MUST NOT have been retired
      expect(currentIngress.some((r) => r.hostname === 'old.gv-demo.dev')).toBe(true);
      expect(currentIngress.some((r) => r.hostname === 'new.gv-demo.dev')).toBe(true);
      expect(deletedDnsIds).toEqual([]);
      expect(deletedAppIds).toEqual([]);

      // SQLite state remains untouched on old.gv-demo.dev
      expect(mgr.state.readConfig().daemonHostname).toBe('old.gv-demo.dev');
      expect(mgr.state.readProvisioned()?.access?.appId).toBe('app_old');
      expect(mgr.state.readProvisioned()?.dns?.map((d) => d.id)).toEqual(['dns_old']);
    } finally {
      await mgr.dispose();
      db.close();
    }
  });
});
