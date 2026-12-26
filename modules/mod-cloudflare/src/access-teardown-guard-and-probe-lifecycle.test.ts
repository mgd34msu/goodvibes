import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, unwatchFile, watch, watchFile, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ACCESS_APP_NAME,
  ACCESS_SERVICE_TOKEN_NAME,
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  CloudflareControlPlaneManager,
  CloudflareTunnelConnector,
  DNS_RECORD_COMMENT,
  formatVaultSecretRef,
  type CloudflareSecretStorePort,
} from './index.ts';

function createInMemoryVault(): CloudflareSecretStorePort & { readonly data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get: (key) => data.get(key),
    set: (key, value) => {
      data.set(key, value);
    },
    delete: (key) => data.delete(key),
    has: (key) => data.has(key),
  };
}

function waitForMarkerFile(dir: string, filename: string, timeoutMs = 5_000): Promise<string> {
  const fullPath = join(dir, filename);
  if (existsSync(fullPath)) {
    return Promise.resolve(readFileSync(fullPath, 'utf8'));
  }
  return new Promise<string>((resolveWait, rejectWait) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      watcher.close();
      unwatchFile(fullPath, onStatPoll);
    };
    const tryResolve = (): void => {
      if (settled || !existsSync(fullPath)) return;
      settled = true;
      cleanup();
      resolveWait(readFileSync(fullPath, 'utf8'));
    };
    const onStatPoll = (): void => {
      tryResolve();
    };
    const watcher = watch(dir, (_event, changed) => {
      if (settled) return;
      if (changed === filename || existsSync(fullPath)) {
        tryResolve();
      }
    });
    watchFile(fullPath, { interval: 25 }, onStatPoll);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectWait(new Error(`Timed out waiting for marker file ${fullPath}`));
    }, timeoutMs);
    tryResolve();
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

describe('mod-cloudflare Access teardown order, fail-closed Access guard, probe lifecycle, and service token expiry', () => {
  test('F-08: disable() removes tunnel ingress / deletes tunnel strictly BEFORE Access deletion and fails closed on external DNS, omitted deleteTunnel, failed tunnel delete, adopted tunnel strip failure, and retired apps', async () => {
    // --- (A) External DNS (no tracked DNS) + owned tunnel delete fails (HTTP 400 active edge connection) ---
    // Access app AND retired Access apps MUST be withheld!
    {
      const db = new Database(':memory:');
      const ops: string[] = [];
      const mgr = new CloudflareControlPlaneManager({
        db,
        env: { CLOUDFLARE_API_TOKEN: ['cf', 'f08a', 'tok', '1001'].join('_') },
        fetchImpl: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
          const method = (init?.method ?? 'GET').toUpperCase();
          const path = url.pathname.replace('/client/v4', '');
          ops.push(`${method} ${path}`);

          if (method === 'GET' && path === '/accounts/acc_f08a/cfd_tunnel/tun_ext/configurations') {
            return Response.json({
              success: true,
              result: {
                config: {
                  ingress: [
                    { hostname: 'daemon.ext.example', service: 'http://127.0.0.1:4242' },
                    { service: 'http_status:404' },
                  ],
                },
              },
            });
          }
          if (method === 'PUT' && path === '/accounts/acc_f08a/cfd_tunnel/tun_ext/configurations') {
            return Response.json({ success: true, result: JSON.parse(String(init?.body ?? '{}')) });
          }
          if (method === 'DELETE' && path === '/accounts/acc_f08a/cfd_tunnel/tun_ext') {
            return Response.json(
              { success: false, errors: [{ code: 10022, message: 'Cannot delete tunnel because it has active connections' }] },
              { status: 400 },
            );
          }
          if (method === 'DELETE') {
            return Response.json({ success: true, result: {} });
          }
          return Response.json({ success: true, result: {} });
        },
      });

      mgr.state.updateConfig({
        enabled: true,
        accountId: 'acc_f08a',
        daemonHostname: 'daemon.ext.example',
        tunnelId: 'tun_ext',
        accessAppId: 'app_ext',
        accessTeamDomain: 'team-ext.cloudflareaccess.com',
        accessServiceTokenId: 'st_ext',
      });
      mgr.state.mergeProvisioned({
        accountId: 'acc_f08a',
        tunnel: { id: 'tun_ext', name: 'gv-ext', hostname: 'daemon.ext.example' },
        access: {
          appId: 'app_ext',
          hostname: 'daemon.ext.example',
          teamDomain: 'team-ext.cloudflareaccess.com',
          serviceTokenId: 'st_ext',
          retiredAppIds: ['app_ext_retired'],
          policyIds: ['pol_1'],
        },
        // Externally managed DNS: no `dns` entries tracked!
      });

      const res = await mgr.disable({ deleteAccess: true, deleteTunnel: true });
      expect(res.ok).toBe(true);
      // Ingress strip ran BEFORE deleteTunnel
      expect(ops.indexOf('PUT /accounts/acc_f08a/cfd_tunnel/tun_ext/configurations')).toBeGreaterThan(-1);
      expect(ops.indexOf('PUT /accounts/acc_f08a/cfd_tunnel/tun_ext/configurations')).toBeLessThan(
        ops.indexOf('DELETE /accounts/acc_f08a/cfd_tunnel/tun_ext'),
      );
      // Neither active nor retired Access app was deleted because owned tunnel deletion failed
      expect(ops).not.toContain('DELETE /accounts/acc_f08a/access/apps/app_ext');
      expect(ops).not.toContain('DELETE /accounts/acc_f08a/access/apps/app_ext_retired');
      expect(res.steps.find((s) => s.name === 'delete-access-app')?.status).toBe('warning');
      expect(res.steps.find((s) => s.name === 'delete-retired-access-app')?.status).toBe('warning');
      // State preserves active app, retired app, and teamDomain
      expect(mgr.state.readProvisioned()?.access?.appId).toBe('app_ext');
      expect(mgr.state.readProvisioned()?.access?.retiredAppIds).toEqual(['app_ext_retired']);
      expect(mgr.state.readConfig().accessAppId).toBe('app_ext');
      expect(mgr.state.readConfig().accessTeamDomain).toBe('team-ext.cloudflareaccess.com');

      await mgr.dispose();
      db.close();
    }

    // --- (B) deleteAccess: true WITHOUT deleteTunnel: true MUST withhold Access deletion ---
    {
      const db = new Database(':memory:');
      const ops: string[] = [];
      const mgr = new CloudflareControlPlaneManager({
        db,
        env: { CLOUDFLARE_API_TOKEN: ['cf', 'f08b', 'tok', '1002'].join('_') },
        fetchImpl: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
          const method = (init?.method ?? 'GET').toUpperCase();
          const path = url.pathname.replace('/client/v4', '');
          ops.push(`${method} ${path}`);
          return Response.json({ success: true, result: {} });
        },
      });

      mgr.state.updateConfig({
        enabled: true,
        accountId: 'acc_f08b',
        daemonHostname: 'daemon.notun.example',
        tunnelId: 'tun_kept',
        accessAppId: 'app_kept',
        accessTeamDomain: 'team-kept.cloudflareaccess.com',
      });
      mgr.state.mergeProvisioned({
        accountId: 'acc_f08b',
        tunnel: { id: 'tun_kept', name: 'gv-kept', hostname: 'daemon.notun.example' },
        access: {
          appId: 'app_kept',
          hostname: 'daemon.notun.example',
          retiredAppIds: ['app_kept_old'],
          policyIds: [],
        },
        dns: [{ id: 'dns_kept', zoneId: 'zone_kept', name: 'daemon.notun.example', target: 'tun_kept.cfargotunnel.com' }],
      });

      // Even if DNS is deleted, omitting deleteTunnel keeps tunnel ingress live -> Access MUST be withheld!
      const res = await mgr.disable({ deleteDns: true, deleteAccess: true });
      expect(res.ok).toBe(true);
      expect(ops).toContain('DELETE /zones/zone_kept/dns_records/dns_kept');
      expect(ops).not.toContain('DELETE /accounts/acc_f08b/access/apps/app_kept');
      expect(ops).not.toContain('DELETE /accounts/acc_f08b/access/apps/app_kept_old');
      expect(res.steps.find((s) => s.name === 'delete-access-app')?.status).toBe('warning');
      expect(res.steps.find((s) => s.name === 'delete-access-app')?.message).toContain('deleteTunnel was not requested');
      expect(mgr.state.readConfig().accessAppId).toBe('app_kept');
      expect(mgr.state.readConfig().accessTeamDomain).toBe('team-kept.cloudflareaccess.com');

      await mgr.dispose();
      db.close();
    }

    // --- (C) Adopted shared tunnel: strip failure withholds Access; strip success runs BEFORE Access deletion ---
    {
      const db = new Database(':memory:');
      const ops: string[] = [];
      let failIngressUpdate = true;
      let latestIngress: Array<{ hostname?: string; service: string }> = [
        { hostname: 'other.corp.example', service: 'http://127.0.0.1:9000' },
        { hostname: 'daemon.shared.example', service: 'http://127.0.0.1:4242' },
        { hostname: 'old.shared.example', service: 'http://127.0.0.1:4242' },
        { service: 'http_status:404' },
      ];

      const mgr = new CloudflareControlPlaneManager({
        db,
        env: { CLOUDFLARE_API_TOKEN: ['cf', 'f08c', 'tok', '1003'].join('_') },
        fetchImpl: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
          const method = (init?.method ?? 'GET').toUpperCase();
          const path = url.pathname.replace('/client/v4', '');
          ops.push(`${method} ${path}`);

          if (method === 'GET' && path === '/accounts/acc_f08c/access/apps/app_shared_old') {
            return Response.json({
              success: true,
              result: { id: 'app_shared_old', name: ACCESS_APP_NAME, domain: 'old.shared.example' },
            });
          }
          if (method === 'GET' && path === '/accounts/acc_f08c/cfd_tunnel/tun_shared/configurations') {
            return Response.json({ success: true, result: { config: { ingress: latestIngress } } });
          }
          if (method === 'PUT' && path === '/accounts/acc_f08c/cfd_tunnel/tun_shared/configurations') {
            if (failIngressUpdate) {
              return Response.json({ success: false, errors: [{ message: 'tunnel config write denied' }] }, { status: 403 });
            }
            const parsed = JSON.parse(String(init?.body ?? '{}')) as { config: { ingress: Array<{ hostname?: string; service: string }> } };
            latestIngress = parsed.config.ingress;
            return Response.json({ success: true, result: parsed });
          }
          if (method === 'DELETE') {
            return Response.json({ success: true, result: {} });
          }
          return Response.json({ success: true, result: {} });
        },
      });

      mgr.state.updateConfig({
        enabled: true,
        accountId: 'acc_f08c',
        daemonHostname: 'daemon.shared.example',
        tunnelId: 'tun_shared',
        accessAppId: 'app_shared',
        accessTeamDomain: 'team-shared.cloudflareaccess.com',
      });
      mgr.state.mergeProvisioned({
        accountId: 'acc_f08c',
        tunnel: { id: 'tun_shared', name: 'shared-corp-tun', hostname: 'daemon.shared.example', adopted: true },
        access: {
          appId: 'app_shared',
          hostname: 'daemon.shared.example',
          teamDomain: 'team-shared.cloudflareaccess.com',
          retiredAppIds: ['app_shared_old'],
          policyIds: [],
        },
      });

      // 1st attempt: ingress PUT fails -> BOTH active and retired Access apps withheld
      const failedRes = await mgr.disable({ deleteTunnel: true, deleteAccess: true });
      expect(failedRes.ok).toBe(true);
      expect(ops).not.toContain('DELETE /accounts/acc_f08c/access/apps/app_shared');
      expect(ops).not.toContain('DELETE /accounts/acc_f08c/access/apps/app_shared_old');
      expect(ops).not.toContain('DELETE /accounts/acc_f08c/cfd_tunnel/tun_shared');
      expect(failedRes.steps.find((s) => s.name === 'delete-tunnel-ingress')?.status).toBe('warning');
      expect(failedRes.steps.find((s) => s.name === 'delete-access-app')?.status).toBe('warning');
      expect(failedRes.steps.find((s) => s.name === 'delete-retired-access-app')?.status).toBe('warning');

      // 2nd attempt: ingress PUT succeeds -> strips BOTH GoodVibes hostnames while preserving other.corp.example,
      // and executes strictly BEFORE deleting active & retired Access apps!
      ops.length = 0;
      failIngressUpdate = false;
      const okRes = await mgr.disable({ deleteTunnel: true, deleteAccess: true });
      expect(okRes.ok).toBe(true);
      expect(latestIngress).toEqual([
        { hostname: 'other.corp.example', service: 'http://127.0.0.1:9000' },
        { service: 'http_status:404' },
      ]);
      const putIdx = ops.indexOf('PUT /accounts/acc_f08c/cfd_tunnel/tun_shared/configurations');
      const delMainIdx = ops.indexOf('DELETE /accounts/acc_f08c/access/apps/app_shared');
      const delRetiredIdx = ops.indexOf('DELETE /accounts/acc_f08c/access/apps/app_shared_old');
      expect(putIdx).toBeGreaterThan(-1);
      expect(delMainIdx).toBeGreaterThan(putIdx);
      expect(delRetiredIdx).toBeGreaterThan(putIdx);
      // Adopted tunnel was NOT deleted
      expect(ops).not.toContain('DELETE /accounts/acc_f08c/cfd_tunnel/tun_shared');
      // All Access resources + teamDomain cleanly cleared
      expect(mgr.state.readProvisioned()?.access).toBeUndefined();
      expect(mgr.state.readConfig().accessAppId).toBe('');
      expect(mgr.state.readConfig().accessTeamDomain).toBe('');

      await mgr.dispose();
      db.close();
    }
  });

  test('F-09: re-provisioning Tunnel/DNS or rotating daemonHostname without zeroTrustAccess=true fails closed on Access-configured/attempted accounts, and startConnector() enforces hostname match', async () => {
    // --- (A) Hostname rotation omitting zeroTrustAccess=true fails closed; same-hostname re-provision & Access-included rotation succeed ---
    {
      const db = new Database(':memory:');
      const vault = createInMemoryVault();
      const mutations: string[] = [];
      let appSeq = 0;

      const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');
        if (method !== 'GET') mutations.push(`${method} ${path}`);

        if (method === 'GET' && path === '/accounts') {
          return Response.json({ success: true, result: [{ id: 'acc_f09a', name: 'F09A' }] });
        }
        if (method === 'GET' && path === '/zones') {
          return Response.json({ success: true, result: [{ id: 'zone_f09a', name: 'example.com', account: { id: 'acc_f09a' } }] });
        }
        if (method === 'GET' && path === '/accounts/acc_f09a/cfd_tunnel') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/accounts/acc_f09a/cfd_tunnel') {
          return Response.json({ success: true, result: { id: 'tun_f09a', name: 'gv-f09a', status: 'inactive' } });
        }
        if (method === 'GET' && path === '/accounts/acc_f09a/cfd_tunnel/tun_f09a') {
          return Response.json({ success: true, result: { id: 'tun_f09a', name: 'gv-f09a', status: 'active' } });
        }
        if (method === 'GET' && path === '/accounts/acc_f09a/cfd_tunnel/tun_f09a/configurations') {
          return Response.json({ success: true, result: { config: { ingress: [{ service: 'http_status:404' }] } } });
        }
        if (method === 'PUT' && path === '/accounts/acc_f09a/cfd_tunnel/tun_f09a/configurations') {
          return Response.json({ success: true, result: JSON.parse(String(init?.body ?? '{}')) });
        }
        if (method === 'GET' && path === '/accounts/acc_f09a/cfd_tunnel/tun_f09a/token') {
          return Response.json({ success: true, result: ['tun', 'f09a', 'tok', '1111'].join('_') });
        }
        if (method === 'GET' && path === '/accounts/acc_f09a/access/service_tokens') {
          return Response.json({
            success: true,
            result: [{ id: 'st_f09a', name: ACCESS_SERVICE_TOKEN_NAME, expires_at: '2030-01-01T00:00:00Z' }],
          });
        }
        if (method === 'GET' && path === '/accounts/acc_f09a/access/apps') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'GET' && path.startsWith('/accounts/acc_f09a/access/apps/app_f09a_')) {
          const rest = path.slice('/accounts/acc_f09a/access/apps/'.length);
          if (rest.endsWith('/policies')) return Response.json({ success: true, result: [] });
          return Response.json({ success: true, result: { id: rest, name: ACCESS_APP_NAME, domain: 'daemon1.example.com', aud: 'aud_1' } });
        }
        if (method === 'POST' && path === '/accounts/acc_f09a/access/apps') {
          appSeq += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { name: string; domain: string };
          return Response.json({
            success: true,
            result: { id: `app_f09a_${appSeq}`, name: body.name, domain: body.domain, aud: `aud_${appSeq}` },
          });
        }
        if (method === 'POST' && path.endsWith('/policies')) {
          return Response.json({ success: true, result: { id: `pol_${appSeq}`, name: 'GoodVibes Service Token', decision: 'non_identity', include: [] } });
        }
        if (method === 'GET' && path === '/zones/zone_f09a/dns_records') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/zones/zone_f09a/dns_records') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { name: string; content: string };
          return Response.json({
            success: true,
            result: { id: `dns_${body.name}`, type: 'CNAME', name: body.name, content: body.content, proxied: true, comment: DNS_RECORD_COMMENT },
          });
        }
        if (method === 'DELETE') {
          return Response.json({ success: true, result: {} });
        }
        return Response.json({ success: true, result: [] });
      };

      const mgr = new CloudflareControlPlaneManager({
        db,
        secretStore: vault,
        fetchImpl: mockFetch,
        env: { CLOUDFLARE_API_TOKEN: ['cf', 'f09a', 'api', '1111'].join('_') },
        connectorOptions: { binary: '/nonexistent/cloudflared', autoRestart: false },
      });

      // 1. Provision daemon1.example.com WITH Access
      const initial = await mgr.provision({
        accountId: 'acc_f09a',
        zoneName: 'example.com',
        daemonHostname: 'daemon1.example.com',
        tunnelServiceUrl: 'http://127.0.0.1:4242',
        accessTeamDomain: 'team-f09.cloudflareaccess.com',
        components: { zeroTrustTunnel: true, zeroTrustAccess: true, dns: true },
      });
      expect(initial.ok).toBe(true);
      expect(initial.access?.appId).toBe('app_f09a_1');

      // 2. Attempt hostname rotation to daemon2.example.com OMITTING zeroTrustAccess: true -> MUST fail closed with 0 mutations!
      mutations.length = 0;
      await expect(
        mgr.provision({
          accountId: 'acc_f09a',
          zoneName: 'example.com',
          daemonHostname: 'daemon2.example.com',
          tunnelServiceUrl: 'http://127.0.0.1:4242',
          components: { zeroTrustTunnel: true, dns: true },
          startConnector: true,
        }),
      ).rejects.toMatchObject({ code: 'CLOUDFLARE_ACCESS_NOT_READY', status: 409 });
      expect(mutations).toEqual([]);
      expect(mgr.state.readConfig().daemonHostname).toBe('daemon1.example.com');
      expect(mgr.connector.status().state).toBe('not-configured');

      // 2b. DNS-only or Tunnel-only rotation to daemon2.example.com omitting zeroTrustAccess also fails closed!
      await expect(
        mgr.provision({
          accountId: 'acc_f09a',
          zoneName: 'example.com',
          daemonHostname: 'daemon2.example.com',
          components: { dns: true },
        }),
      ).rejects.toMatchObject({ code: 'CLOUDFLARE_ACCESS_NOT_READY', status: 409 });
      await expect(
        mgr.provision({
          accountId: 'acc_f09a',
          zoneName: 'example.com',
          daemonHostname: 'daemon2.example.com',
          tunnelServiceUrl: 'http://127.0.0.1:4242',
          components: { zeroTrustTunnel: true },
        }),
      ).rejects.toMatchObject({ code: 'CLOUDFLARE_ACCESS_NOT_READY', status: 409 });
      expect(mutations).toEqual([]);

      // 3. Re-provisioning the SAME Access-protected hostname (daemon1.example.com) omitting zeroTrustAccess succeeds
      const sameHost = await mgr.provision({
        accountId: 'acc_f09a',
        zoneName: 'example.com',
        daemonHostname: 'daemon1.example.com',
        tunnelServiceUrl: 'http://127.0.0.1:4242',
        components: { zeroTrustTunnel: true, dns: true },
      });
      expect(sameHost.ok).toBe(true);

      // 4. Rotating to daemon2.example.com WITH zeroTrustAccess: true succeeds and protects daemon2.example.com
      const rotated = await mgr.provision({
        accountId: 'acc_f09a',
        zoneName: 'example.com',
        daemonHostname: 'daemon2.example.com',
        tunnelServiceUrl: 'http://127.0.0.1:4242',
        components: { zeroTrustTunnel: true, zeroTrustAccess: true, dns: true },
      });
      expect(rotated.ok).toBe(true);
      expect(rotated.access?.appId).toBe('app_f09a_2');
      expect(mgr.state.readProvisioned()?.access?.hostname).toBe('daemon2.example.com');

      await mgr.dispose();
      db.close();
    }

    // --- (B) Failed Access provision (both with and without accessTeamDomain) blocks Tunnel/DNS re-provision without zeroTrustAccess ---
    for (const withTeamDomain of [true, false]) {
      const db = new Database(':memory:');
      const vault = createInMemoryVault();
      const mutations: string[] = [];

      const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');
        if (method !== 'GET') mutations.push(`${method} ${path}`);

        if (method === 'GET' && path === '/accounts') {
          return Response.json({ success: true, result: [{ id: 'acc_f09b', name: 'F09B' }] });
        }
        if (method === 'GET' && path === '/zones') {
          return Response.json({ success: true, result: [{ id: 'zone_f09b', name: 'example.com', account: { id: 'acc_f09b' } }] });
        }
        if (method === 'GET' && path === '/accounts/acc_f09b/cfd_tunnel') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/accounts/acc_f09b/cfd_tunnel') {
          return Response.json({ success: true, result: { id: 'tun_f09b', name: 'gv-f09b', status: 'inactive' } });
        }
        if (method === 'GET' && path === '/accounts/acc_f09b/cfd_tunnel/tun_f09b/token') {
          return Response.json({ success: true, result: ['tun', 'f09b', 'tok', '2222'].join('_') });
        }
        if (method === 'GET' && path === '/accounts/acc_f09b/access/apps') {
          // Foreign Access app causes Access to be withheld (accessBlocked = true)
          return Response.json({
            success: true,
            result: [{ id: 'app_foreign', name: 'Corp SSO', domain: 'daemon.example.com', aud: 'foreign' }],
          });
        }
        if (method === 'GET' && path === '/zones/zone_f09b/dns_records') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/zones/zone_f09b/dns_records') {
          return Response.json({
            success: true,
            result: { id: 'dns_after', type: 'CNAME', name: 'daemon.example.com', content: 'tun_f09b.cfargotunnel.com', proxied: true, comment: DNS_RECORD_COMMENT },
          });
        }
        if (method === 'PUT' && path.endsWith('/configurations')) {
          return Response.json({ success: true, result: JSON.parse(String(init?.body ?? '{}')) });
        }
        if (method === 'DELETE') {
          return Response.json({ success: true, result: {} });
        }
        return Response.json({ success: true, result: [] });
      };

      const mgr = new CloudflareControlPlaneManager({
        db,
        secretStore: vault,
        fetchImpl: mockFetch,
        env: { CLOUDFLARE_API_TOKEN: ['cf', 'f09b', 'api', '2222'].join('_') },
        connectorOptions: { binary: '/nonexistent/cloudflared', autoRestart: false },
      });

      const blocked = await mgr.provision({
        accountId: 'acc_f09b',
        zoneName: 'example.com',
        daemonHostname: 'daemon.example.com',
        tunnelServiceUrl: 'http://127.0.0.1:4242',
        ...(withTeamDomain ? { accessTeamDomain: 'team-blocked.cloudflareaccess.com' } : {}),
        components: { zeroTrustTunnel: true, zeroTrustAccess: true, dns: true },
        startConnector: true,
      });
      expect(blocked.ok).toBe(false);

      // Both startConnector() AND provision({ zeroTrustTunnel: true, dns: true }) MUST fail closed!
      await expect(
        mgr.startConnector({ tunnelId: 'tun_f09b', token: ['tun', 'f09b', 'tok', '2222'].join('_') }),
      ).rejects.toMatchObject({ code: 'CLOUDFLARE_ACCESS_NOT_READY', status: 409 });

      mutations.length = 0;
      await expect(
        mgr.provision({
          accountId: 'acc_f09b',
          zoneName: 'example.com',
          daemonHostname: 'daemon.example.com',
          tunnelServiceUrl: 'http://127.0.0.1:4242',
          components: { zeroTrustTunnel: true, dns: true },
          startConnector: true,
        }),
      ).rejects.toMatchObject({ code: 'CLOUDFLARE_ACCESS_NOT_READY', status: 409 });
      expect(mutations).toEqual([]);

      // Explicit disable({ deleteAccess: true, deleteTunnel: true }) clears Access intent so non-Access provision works
      const dis = await mgr.disable({ deleteAccess: true, deleteTunnel: true });
      expect(dis.ok).toBe(true);
      expect(mgr.state.readConfig().accessTeamDomain).toBe('');
      expect(mgr.state.readProvisioned()?.access).toBeUndefined();

      const afterDisable = await mgr.provision({
        accountId: 'acc_f09b',
        zoneName: 'example.com',
        daemonHostname: 'daemon.example.com',
        tunnelServiceUrl: 'http://127.0.0.1:4242',
        components: { zeroTrustTunnel: true, dns: true },
      });
      expect(afterDisable.ok).toBe(true);

      await mgr.dispose();
      db.close();
    }

    // --- (C) startConnector() rejects hostname drift between Access app and active daemonHostname & status() warns ---
    {
      const db = new Database(':memory:');
      const vault = createInMemoryVault();
      vault.set(CLOUDFLARE_TUNNEL_TOKEN_KEY, ['tun', 'f09c', 'tok', '3333'].join('_'));

      const mgr = new CloudflareControlPlaneManager({
        db,
        secretStore: vault,
        env: { CLOUDFLARE_API_TOKEN: ['cf', 'f09c', 'api', '3333'].join('_') },
        connectorOptions: { binary: '/nonexistent/cloudflared', autoRestart: false },
      });

      mgr.state.updateConfig({
        enabled: true,
        accountId: 'acc_f09c',
        daemonHostname: 'daemon2.example.com',
        tunnelId: 'tun_f09c',
        tunnelTokenRef: formatVaultSecretRef(CLOUDFLARE_TUNNEL_TOKEN_KEY),
        accessAppId: 'app_f09c',
        accessTeamDomain: 'team-f09c.cloudflareaccess.com',
      });
      mgr.state.mergeProvisioned({
        accountId: 'acc_f09c',
        tunnel: { id: 'tun_f09c', name: 'gv-f09c', hostname: 'daemon2.example.com' },
        access: { appId: 'app_f09c', hostname: 'daemon1.example.com', policyIds: [] },
      });

      await expect(mgr.startConnector()).rejects.toMatchObject({
        code: 'CLOUDFLARE_ACCESS_NOT_READY',
        status: 409,
      });

      const status = await mgr.status();
      expect(status.warnings.some((w) => w.includes('daemon1.example.com') && w.includes('daemon2.example.com'))).toBe(true);

      await mgr.dispose();
      db.close();
    }
  });

  test('F-16: stop() and manager.dispose() terminate in-flight probeTokenFileSupport() child BEFORE deleting its ephemeral cwd', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-cf-f16-'));
    try {
      const writeSlowProbeStub = (name: string, markerDir: string): string => {
        const scriptPath = join(root, `${name}.mjs`);
        writeFileSync(
          scriptPath,
          [
            "import { existsSync, renameSync, writeFileSync } from 'node:fs';",
            "import { join } from 'node:path';",
            "// It goes on until it is told to end, or until whoever started it is gone.",
            "const parent = process.ppid;",
            "const goOn = () => { setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 1_000); };",
            `const markerDir = ${JSON.stringify(markerDir)};`,
            "const args = process.argv.slice(2);",
            "if (args[0] === 'tunnel' && args[1] === 'run' && args[2] === '--help') {",
            "  const cwd = process.cwd();",
            "  let handled = false;",
            "  const onTerm = () => {",
            "    if (handled) return;",
            "    handled = true;",
            "    writeFileSync(join(markerDir, 'cwd-on-term.tmp'), existsSync(cwd) ? 'alive' : 'deleted');",
            "    renameSync(join(markerDir, 'cwd-on-term.tmp'), join(markerDir, 'cwd-on-term'));",
            "    process.exit(0);",
            "  };",
            "  // Register signal handlers and keep-alive timer BEFORE advertising probe.ready",
            "  // so SIGTERM sent immediately on readiness can never race handler registration.",
            "  process.on('SIGTERM', onTerm);",
            "  process.on('SIGINT', onTerm);",
            "  goOn();",
            "  writeFileSync(join(markerDir, 'probe.tmp'), `${process.pid}\\n${cwd}\\n`);",
            "  renameSync(join(markerDir, 'probe.tmp'), join(markerDir, 'probe.ready'));",
            "} else {",
            "  console.error('Registered tunnel connection');",
            "  process.on('SIGTERM', () => process.exit(0));",
            "  goOn();",
            "}",
          ].join('\n'),
          'utf8',
        );
        const binPath = join(root, name);
        writeFileSync(binPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`, 'utf8');
        chmodSync(binPath, 0o755);
        return binPath;
      };

      // --- (A) Direct CloudflareTunnelConnector.stop() during probeTokenFileSupport() ---
      {
        const markerDir = mkdtempSync(join(root, 'markers-a-'));
        const stubBin = writeSlowProbeStub('cloudflared-slow-probe-a', markerDir);
        const connector = new CloudflareTunnelConnector({
          binary: stubBin,
          tokenDelivery: 'auto',
          sandboxPolicy: 'host',
          autoRestart: false,
          stopGraceMs: 500,
        });

        const readyPromise = waitForMarkerFile(markerDir, 'probe.ready');
        const startPromise = connector.start({
          tunnelId: 'tun-f16-a',
          token: ['cf', 'f16a', 'tok', '1111'].join('_'),
        });

        const readyRaw = await readyPromise;
        const [pidStr, probeCwd] = readyRaw.trim().split('\n');
        const probePid = Number(pidStr);
        expect(Number.isInteger(probePid) && probePid > 0).toBe(true);
        expect(probeCwd).toContain('gv-cf-cwd-');
        expect(isPidAlive(probePid)).toBe(true);
        expect(existsSync(probeCwd!)).toBe(true);

        // Call stop() while probe is running: MUST terminate probe BEFORE deleting its cwd!
        await connector.stop();
        await startPromise;

        expect(isPidAlive(probePid)).toBe(false);
        expect(readFileSync(join(markerDir, 'cwd-on-term'), 'utf8')).toBe('alive');
        expect(existsSync(probeCwd!)).toBe(false);
      }

      // --- (B) CloudflareControlPlaneManager.dispose() during in-flight startConnector() probe ---
      {
        const markerDir = mkdtempSync(join(root, 'markers-b-'));
        const stubBin = writeSlowProbeStub('cloudflared-slow-probe-b', markerDir);
        const db = new Database(':memory:');
        const mgr = new CloudflareControlPlaneManager({
          db,
          connectorOptions: {
            binary: stubBin,
            tokenDelivery: 'auto',
            sandboxPolicy: 'host',
            autoRestart: false,
            stopGraceMs: 2_000,
          },
        });

        const readyPromise = waitForMarkerFile(markerDir, 'probe.ready');
        const startPromise = mgr.startConnector({
          tunnelId: 'tun-f16-b',
          token: ['cf', 'f16b', 'tok', '2222'].join('_'),
        });

        const readyRaw = await readyPromise;
        const [pidStr, probeCwd] = readyRaw.trim().split('\n');
        const probePid = Number(pidStr);
        expect(isPidAlive(probePid)).toBe(true);
        expect(existsSync(probeCwd!)).toBe(true);

        await mgr.dispose();
        await startPromise;

        expect(isPidAlive(probePid)).toBe(false);
        expect(readFileSync(join(markerDir, 'cwd-on-term'), 'utf8')).toBe('alive');
        expect(existsSync(probeCwd!)).toBe(false);
        db.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('F-21: ensureAccess() refuses silently reusing expired Access service tokens (discovered by name or configured by ID) and rotates to a fresh non-expired token', async () => {
    const fixedNowMs = Date.parse('2026-06-01T12:00:00Z');
    const createdTokenNames: string[] = [];
    const createdPolicyBodies: Array<{ name: string; include: Array<{ service_token?: { token_id: string } }> }> = [];
    let listedTokens: Array<{ id: string; name: string; expires_at?: string }> = [
      { id: 'st_expired_1', name: ACCESS_SERVICE_TOKEN_NAME, expires_at: '2026-05-01T00:00:00Z' },
    ];
    let createSeq = 0;

    const db = new Database(':memory:');
    const vault = createInMemoryVault();

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname.replace('/client/v4', '');

      if (method === 'GET' && path === '/accounts') {
        return Response.json({ success: true, result: [{ id: 'acc_f21', name: 'F21' }] });
      }
      if (method === 'GET' && path === '/zones') {
        return Response.json({ success: true, result: [{ id: 'zone_f21', name: 'example.com', account: { id: 'acc_f21' } }] });
      }
      if (method === 'GET' && path === '/accounts/acc_f21/access/service_tokens') {
        return Response.json({ success: true, result: listedTokens });
      }
      if (method === 'POST' && path === '/accounts/acc_f21/access/service_tokens') {
        createSeq += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { name: string };
        createdTokenNames.push(body.name);
        const created = {
          id: `st_fresh_${createSeq}`,
          name: body.name,
          client_id: `cid_fresh_${createSeq}`,
          client_secret: ['csec', 'fresh', String(createSeq), '9999'].join('_'),
          expires_at: '2027-06-01T12:00:00Z',
        };
        listedTokens = [...listedTokens, { id: created.id, name: created.name, expires_at: created.expires_at }];
        return Response.json({ success: true, result: created });
      }
      if (method === 'GET' && path === '/accounts/acc_f21/access/apps') {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'GET' && path === '/accounts/acc_f21/access/apps/app_f21') {
        return Response.json({
          success: true,
          result: { id: 'app_f21', name: ACCESS_APP_NAME, domain: 'daemon.example.com', aud: 'aud_f21' },
        });
      }
      if (method === 'POST' && path === '/accounts/acc_f21/access/apps') {
        return Response.json({
          success: true,
          result: { id: 'app_f21', name: ACCESS_APP_NAME, domain: 'daemon.example.com', aud: 'aud_f21' },
        });
      }
      if (method === 'PUT' && path === '/accounts/acc_f21/access/apps/app_f21') {
        return Response.json({
          success: true,
          result: { id: 'app_f21', name: ACCESS_APP_NAME, domain: 'daemon.example.com', aud: 'aud_f21' },
        });
      }
      if (method === 'GET' && path === '/accounts/acc_f21/access/apps/app_f21/policies') {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/accounts/acc_f21/access/apps/app_f21/policies') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { name: string; include: Array<{ service_token?: { token_id: string } }> };
        createdPolicyBodies.push(body);
        return Response.json({ success: true, result: { id: `pol_${createdPolicyBodies.length}`, ...body } });
      }
      return Response.json({ success: true, result: [] });
    };

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      fetchImpl: mockFetch,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'f21', 'api', '9999'].join('_') },
      nowFn: () => fixedNowMs,
    });

    // 1. Expired service token discovered by name MUST NOT be reused; emits warning and rotates to non-colliding fresh token
    const first = await mgr.provision({
      accountId: 'acc_f21',
      zoneName: 'example.com',
      daemonHostname: 'daemon.example.com',
      components: { zeroTrustAccess: true },
    });
    expect(first.ok).toBe(true);
    expect(first.access?.serviceTokenId).toBe('st_fresh_1');
    expect(first.steps.some((s) => s.name === 'zero-trust-access-service-token-expired' && s.status === 'warning' && s.resourceId === 'st_expired_1')).toBe(true);
    expect(createdTokenNames).toEqual([`${ACCESS_SERVICE_TOKEN_NAME} (2026-06-01)`]);
    expect(createdPolicyBodies.at(-1)?.include).toEqual([{ service_token: { token_id: 'st_fresh_1' } }]);
    expect(mgr.state.readConfig().accessServiceTokenId).toBe('st_fresh_1');
    expect(JSON.parse(vault.data.get(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY) ?? '{}')).toEqual({
      clientId: 'cid_fresh_1',
      clientSecret: ['csec', 'fresh', '1', '9999'].join('_'),
    });

    // 2. Re-provisioning while st_fresh_1 is STILL valid reuses st_fresh_1 with ZERO new token creations and ZERO expiry warnings
    const second = await mgr.provision({
      accountId: 'acc_f21',
      zoneName: 'example.com',
      daemonHostname: 'daemon.example.com',
      components: { zeroTrustAccess: true },
    });
    expect(second.ok).toBe(true);
    expect(second.access?.serviceTokenId).toBe('st_fresh_1');
    expect(createdTokenNames).toHaveLength(1);
    expect(second.steps.some((s) => s.name === 'zero-trust-access-service-token-expired')).toBe(false);

    // 3. Once the configured st_fresh_1 also expires, re-provisioning detects expiry on configured ID and rotates to st_fresh_2
    listedTokens = listedTokens.map((st) =>
      st.id === 'st_fresh_1' ? { ...st, expires_at: '2026-06-01T11:59:59Z' } : st,
    );
    const third = await mgr.provision({
      accountId: 'acc_f21',
      zoneName: 'example.com',
      daemonHostname: 'daemon.example.com',
      components: { zeroTrustAccess: true },
    });
    expect(third.ok).toBe(true);
    expect(third.access?.serviceTokenId).toBe('st_fresh_2');
    expect(third.steps.some((s) => s.name === 'zero-trust-access-service-token-expired' && s.status === 'warning' && s.resourceId === 'st_fresh_1')).toBe(true);
    expect(createdTokenNames).toEqual([
      `${ACCESS_SERVICE_TOKEN_NAME} (2026-06-01)`,
      `${ACCESS_SERVICE_TOKEN_NAME} (2026-06-01-2)`,
    ]);
    expect(createdPolicyBodies.at(-1)?.include).toEqual([{ service_token: { token_id: 'st_fresh_2' } }]);
    expect(mgr.state.readConfig().accessServiceTokenId).toBe('st_fresh_2');

    // 4. Discovery without configured ID when expired + active tokens coexist reuses the active one without creating another
    mgr.state.updateConfig({ accessServiceTokenId: '' });
    const fourth = await mgr.provision({
      accountId: 'acc_f21',
      zoneName: 'example.com',
      daemonHostname: 'daemon.example.com',
      components: { zeroTrustAccess: true },
    });
    expect(fourth.ok).toBe(true);
    expect(fourth.access?.serviceTokenId).toBe('st_fresh_2');
    expect(createdTokenNames).toHaveLength(2);
    expect(fourth.steps.some((s) => s.name === 'zero-trust-access-service-token-expired' && s.status === 'warning')).toBe(true);

    await mgr.dispose();
    db.close();
  });
});
