import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContainmentUnavailableError } from '@goodvibes/sandbox';
import {
  CloudflareAccessManager,
  restoreAccessApplicationState,
  validateAccessPolicyInput,
} from './access-client.ts';
import { CloudflareApiClient } from './client.ts';
import {
  ACCESS_APP_NAME,
  ACCESS_SERVICE_TOKEN_NAME,
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
} from './constants.ts';
import { CloudflareControlPlaneManager } from './manager.ts';
import { describeDeployedResources } from './provisioned.ts';
import { ensureKvNamespace, ensureSecretsStore } from './resources.ts';
import { formatVaultSecretRef } from './token-resolvers.ts';
import { CloudflareTunnelConnector } from './tunnel-connector.ts';
import type { CloudflareProvisionStep, CloudflareSecretStorePort } from './types.ts';

function createInMemoryVault(): CloudflareSecretStorePort & { readonly data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => {
      data.set(key, value);
    },
    delete: async (key) => {
      data.delete(key);
    },
  };
}

describe('Cloudflare tunnel retirement, post-commit isolation, Access app/policy preservation, and resource lookup', () => {
  test('disable() keeps Access apps protected while retired tunnels remain live, strips retired tunnel ingress, and deletes retired tunnel rows', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    const apiOps: string[] = [];
    let failRetiredDelete = true;

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'd305', 'tok', '1111'].join('_') },
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');
        apiOps.push(`${method} ${path}`);

        if (method === 'GET' && path === '/accounts/acc_ret/cfd_tunnel/tun_main/configurations') {
          return Response.json({
            success: true,
            result: {
              config: {
                ingress: [
                  { hostname: 'new.example.com', service: 'http://127.0.0.1:4878' },
                  { service: 'http_status:404' },
                ],
              },
            },
          });
        }
        if (method === 'GET' && path === '/accounts/acc_ret/cfd_tunnel/tun_retired/configurations') {
          return Response.json({
            success: true,
            result: {
              config: {
                ingress: [
                  { hostname: 'old.example.com', service: 'http://127.0.0.1:4878' },
                  { service: 'http_status:404' },
                ],
              },
            },
          });
        }
        if (method === 'PUT' && path.endsWith('/configurations')) {
          return Response.json({ success: true, result: {} });
        }
        if (method === 'DELETE' && path === '/accounts/acc_ret/cfd_tunnel/tun_retired') {
          if (failRetiredDelete) {
            return Response.json({ success: false, errors: [{ message: 'active connections' }] }, { status: 400 });
          }
          return Response.json({ success: true, result: {} });
        }
        if (method === 'DELETE') {
          return Response.json({ success: true, result: {} });
        }
        return Response.json({ success: true, result: [] });
      },
    });

    mgr.state.updateConfig({
      enabled: true,
      accountId: 'acc_ret',
      zoneId: 'zone_ret',
      zoneName: 'example.com',
      daemonHostname: 'new.example.com',
      tunnelId: 'tun_main',
      accessAppId: 'app_main',
    });
    mgr.state.replaceProvisioned({
      version: 1,
      accountId: 'acc_ret',
      updatedAt: 1000,
      tunnel: {
        id: 'tun_main',
        name: 'gv-main',
        hostname: 'new.example.com',
        retiredTunnelIds: ['tun_retired'],
      },
      access: {
        appId: 'app_main',
        hostname: 'new.example.com',
        retiredAppIds: ['app_old'],
      },
      dns: [{ id: 'dns_1', zoneId: 'zone_ret', name: 'old.example.com', target: 'tun_retired.cfargotunnel.com' }],
    });
    mgr.state.upsertTunnel({
      id: 'tun_main',
      accountId: 'acc_ret',
      name: 'gv-main',
      hostname: 'new.example.com',
      cnameTarget: 'tun_main.cfargotunnel.com',
      status: 'provisioned',
      updatedAt: 1000,
    });
    mgr.state.upsertTunnel({
      id: 'tun_retired',
      accountId: 'acc_ret',
      name: 'gv-retired',
      hostname: 'old.example.com',
      cnameTarget: 'tun_retired.cfargotunnel.com',
      status: 'provisioned',
      updatedAt: 1000,
    });

    // 1. Failing to delete tun_retired strips its ingress AND withholds deleting BOTH app_main and app_old
    const res1 = await mgr.disable({ deleteDns: true, deleteTunnel: true, deleteAccess: true });
    expect(res1.ok).toBe(true);
    expect(apiOps).toContain('PUT /accounts/acc_ret/cfd_tunnel/tun_retired/configurations');
    expect(apiOps).not.toContain('DELETE /accounts/acc_ret/access/apps/app_main');
    expect(apiOps).not.toContain('DELETE /accounts/acc_ret/access/apps/app_old');
    expect(mgr.state.readProvisioned()?.tunnel?.retiredTunnelIds).toEqual(['tun_retired']);

    // 2. With targetTunnelId now empty and deleteTunnel: false, retiredTunnelIds STILL blocks Access deletion!
    apiOps.length = 0;
    const res2 = await mgr.disable({ deleteDns: true, deleteTunnel: false, deleteAccess: true });
    expect(res2.ok).toBe(true);
    expect(apiOps).not.toContain('DELETE /accounts/acc_ret/access/apps/app_main');
    expect(apiOps).not.toContain('DELETE /accounts/acc_ret/access/apps/app_old');

    // 3. Once tun_retired deletes cleanly, both its DB row and Access apps are removed
    apiOps.length = 0;
    failRetiredDelete = false;
    const res3 = await mgr.disable({ deleteDns: true, deleteTunnel: true, deleteAccess: true });
    expect(res3.ok).toBe(true);
    expect(apiOps).toContain('DELETE /accounts/acc_ret/cfd_tunnel/tun_retired');
    expect(apiOps).toContain('DELETE /accounts/acc_ret/access/apps/app_main');
    expect(apiOps).toContain('DELETE /accounts/acc_ret/access/apps/app_old');
    expect(mgr.state.listStoredTunnels()).toEqual([]);

    await mgr.dispose();
    db.close();
  });

  test('replacing an owned tunnel during provision() tracks the replaced tunnel in retiredTunnelIds and stops inheriting its custom tunnelTokenRef', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    vault.data.set('CLOUDFLARE_CUSTOM_TUN1_TOKEN', ['tok', 'custom', 'tun1', '1111'].join('_'));
    const tun2Token = ['tok', 'fetched', 'tun2', '2222'].join('_');

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'd306', 'tok', '1111'].join('_') },
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');

        if (method === 'GET' && path === '/accounts') {
          return Response.json({ success: true, result: [{ id: 'acc_swap', name: 'Swap' }] });
        }
        if (method === 'GET' && path === '/zones') {
          return Response.json({ success: true, result: [{ id: 'zone_swap', name: 'example.com', status: 'active' }] });
        }
        if (method === 'GET' && path === '/accounts/acc_swap/cfd_tunnel/tun_2') {
          return Response.json({ success: true, result: { id: 'tun_2', name: 'gv-tun-2', status: 'healthy' } });
        }
        if (method === 'GET' && path === '/accounts/acc_swap/cfd_tunnel/tun_2/token') {
          return Response.json({ success: true, result: tun2Token });
        }
        if (method === 'GET' && path === '/accounts/acc_swap/cfd_tunnel/tun_2/configurations') {
          return Response.json({ success: true, result: { config: { ingress: [{ service: 'http_status:404' }] } } });
        }
        if (method === 'PUT' && path === '/accounts/acc_swap/cfd_tunnel/tun_2/configurations') {
          return Response.json({ success: true, result: {} });
        }
        return Response.json({ success: true, result: [] });
      },
    });

    mgr.state.updateConfig({
      enabled: true,
      accountId: 'acc_swap',
      zoneId: 'zone_swap',
      zoneName: 'example.com',
      daemonHostname: 'old.example.com',
      tunnelId: 'tun_1',
      tunnelName: 'gv-tun-1',
      tunnelTokenRef: formatVaultSecretRef('CLOUDFLARE_CUSTOM_TUN1_TOKEN'),
    });
    mgr.state.replaceProvisioned({
      version: 1,
      accountId: 'acc_swap',
      updatedAt: 1000,
      tunnel: {
        id: 'tun_1',
        name: 'gv-tun-1',
        hostname: 'old.example.com',
        // owned (not adopted)
      },
    });

    const res = await mgr.provision({
      accountId: 'acc_swap',
      zoneName: 'example.com',
      tunnelId: 'tun_2',
      daemonHostname: 'new.example.com',
      tunnelServiceUrl: 'http://127.0.0.1:4878',
      components: { zeroTrustTunnel: true },
    });

    expect(res.ok).toBe(true);
    expect(res.tunnel?.id).toBe('tun_2');
    // Previous owned tun_1 is tracked in retiredTunnelIds so disable() will tear it down
    expect(mgr.state.readProvisioned()?.tunnel?.retiredTunnelIds).toEqual(['tun_1']);
    // Custom tun_1 vault ref MUST NOT be inherited for tun_2; tun_2's token is stored in the default vault key
    expect(mgr.state.readConfig().tunnelTokenRef).toBe(formatVaultSecretRef(CLOUDFLARE_TUNNEL_TOKEN_KEY));
    expect(vault.data.get(CLOUDFLARE_TUNNEL_TOKEN_KEY)).toBe(tun2Token);

    await mgr.dispose();
    db.close();
  });

  test('post-commit DNS/Access retirement SQLite failure does not trigger rollbackProvisionedResources on committed resources', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    const deletedPaths: string[] = [];

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'd307', 'tok', '1111'].join('_') },
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');

        if (method === 'GET' && path === '/accounts') {
          return Response.json({ success: true, result: [{ id: 'acc_pc', name: 'PC' }] });
        }
        if (method === 'GET' && path === '/zones') {
          return Response.json({ success: true, result: [{ id: 'zone_pc', name: 'example.com', status: 'active' }] });
        }
        if (method === 'GET' && path === '/accounts/acc_pc/cfd_tunnel/tun_pc') {
          return Response.json({ success: true, result: { id: 'tun_pc', name: 'gv-pc', status: 'healthy' } });
        }
        if (method === 'GET' && path === '/accounts/acc_pc/cfd_tunnel/tun_pc/token') {
          return Response.json({ success: true, result: ['tok', 'pc', '1111'].join('_') });
        }
        if (method === 'GET' && path === '/accounts/acc_pc/cfd_tunnel/tun_pc/configurations') {
          return Response.json({
            success: true,
            result: {
              config: {
                ingress: [
                  { hostname: 'old.example.com', service: 'http://127.0.0.1:4878' },
                  { service: 'http_status:404' },
                ],
              },
            },
          });
        }
        if (method === 'PUT' && path === '/accounts/acc_pc/cfd_tunnel/tun_pc/configurations') {
          return Response.json({ success: true, result: {} });
        }
        if (method === 'GET' && path === '/zones/zone_pc/dns_records') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/zones/zone_pc/dns_records') {
          return Response.json({
            success: true,
            result: { id: 'dns_new', type: 'CNAME', name: 'new.example.com', content: 'tun_pc.cfargotunnel.com', proxied: true },
          });
        }
        if (method === 'DELETE') {
          deletedPaths.push(path);
          return Response.json({ success: true, result: {} });
        }
        return Response.json({ success: true, result: [] });
      },
    });

    mgr.state.updateConfig({
      enabled: true,
      accountId: 'acc_pc',
      zoneId: 'zone_pc',
      zoneName: 'example.com',
      daemonHostname: 'old.example.com',
      tunnelId: 'tun_pc',
      tunnelName: 'gv-pc',
    });
    mgr.state.replaceProvisioned({
      version: 1,
      accountId: 'acc_pc',
      updatedAt: 1000,
      tunnel: { id: 'tun_pc', name: 'gv-pc', hostname: 'old.example.com' },
      dns: [{ id: 'dns_old', zoneId: 'zone_pc', name: 'old.example.com', target: 'tun_pc.cfargotunnel.com' }],
    });

    // Inject transient SQLITE_BUSY on the post-commit mergeProvisioned call (2nd call overall)
    let mergeCalls = 0;
    const origMerge = mgr.state.mergeProvisioned.bind(mgr.state);
    mgr.state.mergeProvisioned = (patch) => {
      mergeCalls += 1;
      if (mergeCalls === 2) {
        throw new Error('SQLITE_BUSY: database is locked');
      }
      return origMerge(patch);
    };

    const res = await mgr.provision({
      accountId: 'acc_pc',
      zoneName: 'example.com',
      daemonHostname: 'new.example.com',
      tunnelServiceUrl: 'http://127.0.0.1:4878',
      components: { zeroTrustTunnel: true, dns: true },
    });

    expect(res.ok).toBe(true);
    // Old DNS was retired, and NEW DNS MUST NOT have been rolled back!
    expect(deletedPaths).toContain('/zones/zone_pc/dns_records/dns_old');
    expect(deletedPaths).not.toContain('/zones/zone_pc/dns_records/dns_new');
    expect(mgr.state.readConfig().daemonHostname).toBe('new.example.com');
    expect(res.steps.some((s) => s.name === 'dns-previous-daemon-cname-retired' && s.status === 'warning')).toBe(true);

    await mgr.dispose();
    db.close();
  });

  test('ensureManagedApp preserves custom sessionDuration/type, enforces prefetchedApp domain mismatch, and validateAccessPolicyInput validates non_identity exclude/require & precedence', async () => {
    const putBodies: Array<Record<string, unknown>> = [];
    const client = new CloudflareApiClient(['cf', 'd318', 'tok', '1111'].join('_'), {
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');
        if (method === 'PUT' && path.startsWith('/accounts/acc_18/access/apps/')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          putBodies.push(body);
          return Response.json({
            success: true,
            result: {
              id: 'app_18',
              name: body['name'],
              domain: body['domain'],
              type: body['type'],
              session_duration: body['session_duration'],
            },
          });
        }
        if (method === 'GET' && path.endsWith('/policies')) {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'GET' && path === '/accounts/acc_18/access/apps/app_18') {
          return Response.json({
            success: true,
            result: {
              id: 'app_18',
              aud: 'aud_18',
              created_at: '2026-01-02T03:04:05Z',
              name: ACCESS_APP_NAME,
              domain: 'Daemon.Example.COM',
              type: 'saas',
              session_duration: '15m',
              custom_deny_message: 'Ask me first',
              destinations: [{ type: 'public', uri: 'Daemon.Example.COM' }, { type: 'public', uri: 'other.example.com' }],
              policies: [{ id: 'own_18', name: 'Own' }, { id: 'shared_18', name: 'Shared', reusable: true, precedence: 2 }],
            },
          });
        }
        return Response.json({ success: true, result: [] });
      },
    });
    const accessMgr = new CloudflareAccessManager(client);

    // 1. D3-18: Exact name + domain match skips redundant PUT completely (preserves custom sessionDuration/type)
    const idempotent = await accessMgr.ensureManagedApp('acc_18', {
      appId: 'app_18',
      domain: 'daemon.example.com',
      prefetchedApp: {
        id: 'app_18',
        name: ACCESS_APP_NAME,
        domain: 'daemon.example.com',
        type: 'saas',
        sessionDuration: '15m',
      },
    });
    expect(putBodies).toHaveLength(0);
    expect(idempotent.app?.sessionDuration).toBe('15m');
    expect(idempotent.app?.type).toBe('saas');

    // 2. D3-18: Case-normalization PUT preserves custom type & sessionDuration instead of resetting to 24h/self_hosted
    await accessMgr.ensureManagedApp('acc_18', {
      appId: 'app_18',
      domain: 'daemon.example.com',
      prefetchedApp: {
        id: 'app_18',
        name: ACCESS_APP_NAME,
        domain: 'Daemon.Example.COM',
        type: 'saas',
        sessionDuration: '15m',
      },
    });
    expect(putBodies).toHaveLength(1);
    expect(putBodies[0]).toEqual({
      name: ACCESS_APP_NAME,
      domain: 'daemon.example.com',
      type: 'saas',
      session_duration: '15m',
      custom_deny_message: 'Ask me first',
      destinations: [{ type: 'public', uri: 'daemon.example.com' }, { type: 'public', uri: 'other.example.com' }],
    });

    // 3. D3-23: !input.appId with mismatched prefetchedApp domain throws CLOUDFLARE_ACCESS_APP_DOMAIN_MISMATCH (409)
    await expect(
      accessMgr.ensureManagedApp('acc_18', {
        domain: 'new.example.com',
        prefetchedApp: {
          id: 'app_other',
          name: ACCESS_APP_NAME,
          domain: 'old.example.com',
        },
      }),
    ).rejects.toMatchObject({ code: 'CLOUDFLARE_ACCESS_APP_DOMAIN_MISMATCH' });

    // 4. D3-24: validateAccessPolicyInput rejects identity rules in exclude/require for non_identity AND bad precedence
    expect(() =>
      validateAccessPolicyInput({
        name: 'bad-exclude',
        decision: 'non_identity',
        include: [{ service_token: { token_id: 'st_1' } }],
        exclude: [{ email: { email: 'alice@example.com' } }],
      }),
    ).toThrow(/exclude\[0\]/);

    expect(() =>
      validateAccessPolicyInput({
        name: 'bad-require',
        decision: 'non_identity',
        include: [{ any_valid_service_token: {} }],
        require: [{ email_domain: { domain: 'example.com' } }],
      }),
    ).toThrow(/require\[0\]/);

    for (const badPrec of [0, -2, 1.5, Number.NaN]) {
      expect(() =>
        validateAccessPolicyInput({
          name: 'bad-prec',
          decision: 'allow',
          precedence: badPrec,
          include: [{ email: { email: 'alice@example.com' } }],
        }),
      ).toThrow(/precedence/i);
    }
  });

  test('restoreAccessApplicationState isolates per-policy errors, restores remaining prior policies, and deletes unwanted new policies', async () => {
    const updatedPolicyIds: string[] = [];
    const deletedPolicyIds: string[] = [];

    const client = new CloudflareApiClient(['cf', 'd319', 'tok', '1111'].join('_'), {
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');

        if (method === 'PUT' && path === '/accounts/acc_19/access/apps/app_19') {
          return Response.json({ success: true, result: { id: 'app_19', name: ACCESS_APP_NAME, domain: 'd.example.com' } });
        }
        if (method === 'GET' && path === '/accounts/acc_19/access/apps/app_19/policies') {
          return Response.json({
            success: true,
            result: [
              { id: 'pol_1', name: 'Prior 1', decision: 'allow', include: [{ email: { email: 'a@example.com' } }] },
              { id: 'pol_2', name: 'Prior 2', decision: 'allow', include: [{ email: { email: 'b@example.com' } }] },
              { id: 'pol_new', name: 'Unwanted New', decision: 'allow', include: [{ email: { email: 'c@example.com' } }] },
              { id: 'pol_own', name: 'Family', decision: 'allow', include: [{ email: { email: 'd@example.com' } }] },
              { id: 'pol_own_new', name: 'Made meanwhile', decision: 'allow', include: [{ email: { email: 'e@example.com' } }] },
            ].map((policy) => ({ ...policy, reusable: false })),
          });
        }
        if (method === 'PUT' && path === '/accounts/acc_19/access/apps/app_19/policies/pol_1') {
          return Response.json({ success: false, errors: [{ message: 'transient 500 on pol_1' }] }, { status: 500 });
        }
        if (method === 'PUT' && path === '/accounts/acc_19/access/apps/app_19/policies/pol_2') {
          updatedPolicyIds.push('pol_2');
          return Response.json({
            success: true,
            result: { id: 'pol_2', name: 'Prior 2', decision: 'allow', include: [{ email: { email: 'b@example.com' } }] },
          });
        }
        if (method === 'DELETE' && path.startsWith('/accounts/acc_19/access/apps/app_19/policies/')) {
          deletedPolicyIds.push(path.split('/').pop()!);
          return Response.json({ success: true, result: {} });
        }
        return Response.json({ success: true, result: {} });
      },
    });

    await expect(
      restoreAccessApplicationState(
        client,
        'acc_19',
        { id: 'app_19', name: ACCESS_APP_NAME, domain: 'd.example.com', sessionDuration: '1h', type: 'self_hosted' },
        {
          policies: [
            { id: 'pol_1', name: 'Prior 1', decision: 'allow', include: [{ email: { email: 'a@example.com' } }], reusable: false },
            { id: 'pol_2', name: 'Prior 2', decision: 'allow', include: [{ email: { email: 'b@example.com' } }], reusable: false },
            { id: 'pol_own', name: 'Family', decision: 'allow', include: [{ email: { email: 'd@example.com' } }], reusable: false },
          ],
          changedIds: new Set(['pol_1', 'pol_2']),
          madeNames: new Set(['Prior 1', 'Prior 2', 'Unwanted New']),
        },
      ),
    ).rejects.toMatchObject({ code: 'CLOUDFLARE_ACCESS_RESTORE_FAILED' });

    // pol_2 was STILL restored, pol_new was STILL deleted, and prior pol_1 was NOT mistakenly deleted!
    // The user's own policies, also one made in the meantime, were not touched.
    expect(updatedPolicyIds).toEqual(['pol_2']);
    expect(deletedPolicyIds).toEqual(['pol_new']);
  });

  test('failed rollback of newly minted Access service token during blocked provision tracks retiredServiceTokenIds, hides credentials, and cleans up in disable()', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    let allowRetiredTokenDelete = false;
    const deletedTokenIds: string[] = [];

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'd320', 'tok', '1111'].join('_') },
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');

        if (method === 'GET' && path === '/accounts') {
          return Response.json({ success: true, result: [{ id: 'acc_20', name: 'A20' }] });
        }
        if (method === 'GET' && path === '/zones') {
          return Response.json({ success: true, result: [{ id: 'zone_20', name: 'example.com', status: 'active' }] });
        }
        if (method === 'GET' && path === '/accounts/acc_20/cfd_tunnel/tun_20') {
          return Response.json({ success: true, result: { id: 'tun_20', name: 'gv-20', status: 'healthy' } });
        }
        if (method === 'GET' && path === '/accounts/acc_20/cfd_tunnel/tun_20/token') {
          return Response.json({ success: true, result: ['tok', '20', '1111'].join('_') });
        }
        if (method === 'GET' && path === '/accounts/acc_20/cfd_tunnel/tun_20/configurations') {
          return Response.json({ success: true, result: { config: { ingress: [{ service: 'http_status:404' }] } } });
        }
        if (method === 'PUT' && path === '/accounts/acc_20/cfd_tunnel/tun_20/configurations') {
          return Response.json({ success: true, result: {} });
        }
        if (method === 'GET' && path === '/accounts/acc_20/access/service_tokens') {
          return Response.json({
            success: true,
            result: [{ id: 'st_old_exp', name: ACCESS_SERVICE_TOKEN_NAME, expires_at: '2020-01-01T00:00:00Z' }],
          });
        }
        if (method === 'POST' && path === '/accounts/acc_20/access/service_tokens') {
          return Response.json({
            success: true,
            result: {
              id: 'st_new_orphan',
              name: `${ACCESS_SERVICE_TOKEN_NAME} (2026-06-01)`,
              client_id: 'cid_new_20',
              client_secret: ['csec', 'new', '20', '9999'].join('_'),
              expires_at: '2027-06-01T00:00:00Z',
            },
          });
        }
        if (method === 'DELETE' && path.startsWith('/accounts/acc_20/access/service_tokens/')) {
          const id = path.split('/').pop()!;
          if (id === 'st_new_orphan' && !allowRetiredTokenDelete) {
            return Response.json({ success: false, errors: [{ message: 'transient 500' }] }, { status: 500 });
          }
          deletedTokenIds.push(id);
          return Response.json({ success: true, result: {} });
        }
        if (method === 'GET' && path === '/accounts/acc_20/access/apps') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/accounts/acc_20/access/apps') {
          return Response.json({
            success: true,
            result: { id: 'app_20_new', name: ACCESS_APP_NAME, domain: 'new.example.com', aud: 'aud_20_new' },
          });
        }
        if (method === 'GET' && path === '/accounts/acc_20/access/apps/app_20_new/policies') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/accounts/acc_20/access/apps/app_20_new/policies') {
          return Response.json({ success: true, result: { id: 'pol_20', name: 'Service Token', decision: 'non_identity', include: [] } });
        }
        if (method === 'DELETE' && path === '/accounts/acc_20/access/apps/app_20_new') {
          return Response.json({ success: true, result: {} });
        }
        // Conflicting foreign CNAME record blocks DNS CNAME publication!
        if (method === 'GET' && path === '/zones/zone_20/dns_records') {
          return Response.json({
            success: true,
            result: [{ id: 'dns_foreign', type: 'CNAME', name: 'new.example.com', content: 'other.external.example', proxied: false }],
          });
        }
        if (method === 'DELETE') {
          return Response.json({ success: true, result: {} });
        }
        return Response.json({ success: true, result: [] });
      },
    });

    mgr.state.updateConfig({
      enabled: true,
      accountId: 'acc_20',
      zoneId: 'zone_20',
      zoneName: 'example.com',
      daemonHostname: 'old.example.com',
      tunnelId: 'tun_20',
      accessAppId: 'app_old_20',
      accessServiceTokenId: 'st_old_exp',
    });
    mgr.state.replaceProvisioned({
      version: 1,
      accountId: 'acc_20',
      updatedAt: 1000,
      tunnel: { id: 'tun_20', name: 'gv-20', hostname: 'old.example.com' },
      access: { appId: 'app_old_20', hostname: 'old.example.com', serviceTokenId: 'st_old_exp' },
    });

    const provRes = await mgr.provision({
      accountId: 'acc_20',
      zoneName: 'example.com',
      daemonHostname: 'new.example.com',
      tunnelServiceUrl: 'http://127.0.0.1:4878',
      returnGeneratedSecrets: true,
      components: { zeroTrustTunnel: true, zeroTrustAccess: true, dns: true },
    });

    expect(provRes.ok).toBe(false);
    // Aborted service token credentials MUST NOT be disclosed
    expect(provRes.access?.credentials).toBeUndefined();
    // Orphaned service token IS tracked in retiredServiceTokenIds and reported by describeDeployedResources
    const provisioned = mgr.state.readProvisioned();
    expect(provisioned?.access?.retiredServiceTokenIds).toEqual(['st_new_orphan']);
    expect(describeDeployedResources(provisioned).some((d) => d.kind === 'access-service-token' && d.id === 'st_new_orphan')).toBe(true);

    // disable({ deleteAccess: true }) cleans up the retired service token once Cloudflare recovers
    allowRetiredTokenDelete = true;
    const disRes = await mgr.disable({ deleteAccess: true });
    expect(disRes.ok).toBe(true);
    expect(deletedTokenIds).toContain('st_new_orphan');
    expect(mgr.state.readProvisioned()?.access?.retiredServiceTokenIds).toBeUndefined();

    await mgr.dispose();
    db.close();
  });

  test('ensureKvNamespace and ensureSecretsStore match explicit configured ID before an earlier same-named resource', async () => {
    const client = new CloudflareApiClient(['cf', 'd326', 'tok', '1111'].join('_'), {
      fetchImpl: async (input) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const path = url.pathname.replace('/client/v4', '');
        if (path === '/accounts/acc_26/storage/kv/namespaces') {
          return Response.json({
            success: true,
            result: [
              { id: 'kv_wrong_default_name', title: 'goodvibes-state' },
              { id: 'kv_explicit_target', title: 'custom-operator-kv' },
            ],
          });
        }
        if (path === '/accounts/acc_26/secrets_store/stores') {
          return Response.json({
            success: true,
            result: [
              { id: 'ss_wrong_default_name', name: 'goodvibes-secrets' },
              { id: 'ss_explicit_target', name: 'custom-operator-store' },
            ],
          });
        }
        return Response.json({ success: true, result: [] });
      },
    });

    const steps: CloudflareProvisionStep[] = [];
    const kv = await ensureKvNamespace(client, {
      accountId: 'acc_26',
      namespaceName: 'goodvibes-state',
      configuredNamespaceId: 'kv_explicit_target',
      steps,
    });
    expect(kv.id).toBe('kv_explicit_target');
    expect(kv.title).toBe('custom-operator-kv');

    const store = await ensureSecretsStore(client, {
      accountId: 'acc_26',
      storeName: 'goodvibes-secrets',
      configuredStoreId: 'ss_explicit_target',
      steps,
    });
    expect(store.id).toBe('ss_explicit_target');
    expect(store.name).toBe('custom-operator-store');
  });

  test('ensureManagedApp skips PUT on policy-sync rollback when app was not mutated and preserves allowed_idps when mutated', async () => {
    const appPuts: Array<{ path: string; body: Record<string, unknown> }> = [];
    let failPolicyUpdate = true;

    const client = new CloudflareApiClient(['cf', 'm2', 'tok', '1111'].join('_'), {
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;

        if (method === 'GET' && path === '/accounts/acc_m2/access/apps/app_unmutated') {
          return Response.json({
            success: true,
            result: {
              id: 'app_unmutated',
              name: ACCESS_APP_NAME,
              domain: 'gv.example.com',
              type: 'self_hosted',
              session_duration: '12h',
              allowed_idps: ['idp_okta_1'],
              auto_redirect_to_identity: true,
            },
          });
        }
        if (method === 'GET' && path === '/accounts/acc_m2/access/apps/app_mutated') {
          return Response.json({
            success: true,
            result: {
              id: 'app_mutated',
              name: ACCESS_APP_NAME,
              domain: 'GV.EXAMPLE.COM',
              type: 'self_hosted',
              session_duration: '12h',
              allowed_idps: ['idp_okta_1'],
              auto_redirect_to_identity: true,
            },
          });
        }
        if (method === 'PUT' && path.startsWith('/accounts/acc_m2/access/apps/') && !path.includes('/policies')) {
          appPuts.push({ path, body: body ?? {} });
          return Response.json({
            success: true,
            result: {
              id: path.split('/').pop(),
              ...(body ?? {}),
            },
          });
        }
        if (method === 'GET' && path.endsWith('/policies')) {
          return Response.json({
            success: true,
            result: [
              {
                id: 'pol_1',
                name: 'Existing Policy',
                decision: 'allow',
                precedence: 1,
                include: [{ email: { email: 'alice@example.com' } }],
              },
            ],
          });
        }
        if (method === 'POST' && path.endsWith('/policies')) {
          if (failPolicyUpdate) {
            return Response.json({ success: false, errors: [{ code: 1000, message: 'policy sync boom' }] }, { status: 500 });
          }
          return Response.json({ success: true, result: { id: 'pol_2', ...(body ?? {}) } });
        }
        if (method === 'PUT' && path.includes('/policies/')) {
          return Response.json({ success: true, result: { id: 'pol_1', ...(body ?? {}) } });
        }
        return Response.json({ success: true, result: [] });
      },
    });

    const mgr = new CloudflareAccessManager(client);

    // 1. Unmutated app: policy sync fails -> rollback MUST NOT PUT /access/apps/app_unmutated (allowed_idps untouched!)
    await expect(
      mgr.ensureManagedApp('acc_m2', {
        domain: 'gv.example.com',
        appId: 'app_unmutated',
        appName: ACCESS_APP_NAME,
        policies: [
          validateAccessPolicyInput({
            name: 'New Policy',
            decision: 'allow',
            include: [{ email: { email: 'bob@example.com' } }],
          }),
        ],
      }),
    ).rejects.toThrow(/policy sync boom/i);
    expect(appPuts).toHaveLength(0);

    // 2. Mutated app (uppercase domain -> lowercase): both update AND rollback PUT MUST preserve allowed_idps & auto_redirect_to_identity
    await expect(
      mgr.ensureManagedApp('acc_m2', {
        domain: 'gv.example.com',
        appId: 'app_mutated',
        appName: ACCESS_APP_NAME,
        policies: [
          validateAccessPolicyInput({
            name: 'New Policy',
            decision: 'allow',
            include: [{ email: { email: 'bob@example.com' } }],
          }),
        ],
      }),
    ).rejects.toThrow(/policy sync boom/i);
    expect(appPuts).toHaveLength(2);
    expect(appPuts[0]?.body['allowed_idps']).toEqual(['idp_okta_1']);
    expect(appPuts[0]?.body['auto_redirect_to_identity']).toBe(true);
    expect(appPuts[1]?.body['allowed_idps']).toEqual(['idp_okta_1']);
    expect(appPuts[1]?.body['auto_redirect_to_identity']).toBe(true);

    // 3. Direct restoreAccessApplicationState(..., { restoreApp: false }) skips PUT while still restoring policies
    appPuts.length = 0;
    failPolicyUpdate = false;
    await restoreAccessApplicationState(
      client,
      'acc_m2',
      { id: 'app_unmutated', name: ACCESS_APP_NAME, domain: 'gv.example.com', allowedIdps: ['idp_okta_1'] },
      { policies: [], changedIds: new Set(), madeNames: new Set() },
      { restoreApp: false },
    );
    expect(appPuts).toHaveLength(0);
  });

  test('ensureManagedApp changes and deletes only the policies GoodVibes made', async () => {
    const rule = (email: string) => ({ decision: 'allow' as const, include: [{ email: { email } }] });
    const policies = [
      { id: 'block', name: 'Block abroad', precedence: 1, reusable: false, ...rule('a@example.com') },
      { id: 'token', name: 'GoodVibes Service Token', precedence: 2, reusable: false, ...rule('b@example.com') },
      { id: 'team', name: 'Team', precedence: 3, reusable: false, ...rule('c@example.com') },
      { id: 'family', name: 'Family', precedence: 4, reusable: true, ...rule('d@example.com') },
    ];
    const changed: string[] = [];
    const client = new CloudflareApiClient(['cf', 'own', 'tok', '1111'].join('_'), {
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = init?.method ?? 'GET';
        if (method !== 'GET') changed.push(`${method} ${url.pathname.split('/').pop()}`);
        const result = method === 'GET' && url.pathname.endsWith('/policies')
          ? policies
          : url.pathname.endsWith('/access/apps/app')
            ? { id: 'app', name: ACCESS_APP_NAME, domain: 'gv.example.com', type: 'self_hosted' }
            : { id: 'made' };
        return Response.json({ success: true, result });
      },
    });

    const res = await new CloudflareAccessManager(client).ensureManagedApp('acc', {
      domain: 'gv.example.com',
      appId: 'app',
      appName: ACCESS_APP_NAME,
      ownPolicyIds: ['token', 'team'],
      dropsPolicy: () => true,
      policies: [validateAccessPolicyInput({ name: 'GoodVibes Service Token', ...rule('new@example.com') })],
    });

    expect(res.policies.map((p) => p.id)).toEqual(['made']);
    expect(changed).toEqual(['PUT token', 'DELETE team']);
  });

  test('probeTokenFileSupport retries with isolateNetwork: false on ContainmentUnavailableError instead of downgrading to env', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-cf-probe-m3-'));
    try {
      const fakeBin = join(dir, 'cloudflared-m3-stub');
      writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const probeCalls: Array<{ readonly isolateNetwork?: boolean | undefined }> = [];

      const connector = new CloudflareTunnelConnector({
        binary: fakeBin,
        cwd: dir,
        sandboxPolicy: 'contain',
        spawnProbeProcess: (_argv, opts) => {
          probeCalls.push({ isolateNetwork: opts?.isolateNetwork });
          if (opts?.isolateNetwork) {
            throw new ContainmentUnavailableError('bwrap --unshare-net unavailable on Landlock-only host');
          }
          const helpBytes = new TextEncoder().encode('Usage: cloudflared tunnel run --token-file <path>\n');
          return {
            pid: 99_999,
            sandboxBackend: 'none',
            sandboxedWithBwrap: false,
            wrappedCmd: [fakeBin, 'tunnel', 'run', '--help'],
            containmentStatus: 'host',
            stdout: new ReadableStream({
              start(controller) {
                controller.enqueue(helpBytes);
                controller.close();
              },
            }),
            stderr: new ReadableStream({
              start(controller) {
                controller.close();
              },
            }),
            exited: Promise.resolve(0),
            kill: () => {},
          };
        },
      });

      const supports = await (
        connector as unknown as { probeTokenFileSupport(binary: string, gen: number): Promise<boolean> }
      ).probeTokenFileSupport(fakeBin, 0);
      expect(supports).toBe(true);
      expect(probeCalls).toEqual([{ isolateNetwork: true }, { isolateNetwork: false }]);
      await connector.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('replacing an owned Access service token tracks the prior token in retiredServiceTokenIds and clears stale accessServiceTokenRef', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    const deletedTokenIds: string[] = [];
    const oldTokenRef = formatVaultSecretRef(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY);
    await vault.set(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY, JSON.stringify({
      clientId: 'cid-old-1',
      clientSecret: 'csec-old-1',
    }));

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'm45', 'tok', '1111'].join('_') },
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');

        if (method === 'GET' && path === '/zones') {
          return Response.json({
            success: true,
            result: [{ id: 'z_m45', name: 'example.com', status: 'active', account: { id: 'acc_m45' } }],
          });
        }
        if (method === 'GET' && path === '/zones/z_m45') {
          return Response.json({
            success: true,
            result: { id: 'z_m45', name: 'example.com', status: 'active', account: { id: 'acc_m45' } },
          });
        }
        if (method === 'GET' && path === '/accounts/acc_m45/access/organizations') {
          return Response.json({ success: true, result: { auth_domain: 'acme.cloudflareaccess.com' } });
        }
        if (method === 'GET' && path === '/accounts/acc_m45/access/apps') {
          return Response.json({
            success: true,
            result: [{ id: 'app_m45', name: ACCESS_APP_NAME, domain: 'gv.example.com', aud: 'aud_m45' }],
          });
        }
        if (method === 'GET' && path === '/accounts/acc_m45/access/apps/app_m45') {
          return Response.json({
            success: true,
            result: { id: 'app_m45', name: ACCESS_APP_NAME, domain: 'gv.example.com', aud: 'aud_m45' },
          });
        }
        if (method === 'GET' && path === '/accounts/acc_m45/access/apps/app_m45/policies') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/accounts/acc_m45/access/apps/app_m45/policies') {
          return Response.json({ success: true, result: { id: 'pol_m45', name: 'GoodVibes Service Token', decision: 'non_identity', include: [] } });
        }
        if (method === 'GET' && path === '/accounts/acc_m45/access/service_tokens') {
          return Response.json({
            success: true,
            result: [
              { id: 'st_owned_1', name: ACCESS_SERVICE_TOKEN_NAME, client_id: 'cid-old-1', expires_at: '2099-01-01T00:00:00Z' },
              { id: 'st_existing_2', name: 'Operator Custom Token', client_id: 'cid-existing-2', expires_at: '2099-01-01T00:00:00Z' },
            ],
          });
        }
        if (method === 'DELETE' && path.startsWith('/accounts/acc_m45/access/service_tokens/')) {
          deletedTokenIds.push(path.split('/').pop() ?? '');
          return Response.json({ success: true, result: {} });
        }
        if (method === 'DELETE' && path.startsWith('/accounts/acc_m45/access/apps/')) {
          return Response.json({ success: true, result: {} });
        }
        return Response.json({ success: true, result: [] });
      },
    });

    // Seed existing GoodVibes-owned service token st_owned_1 with vault ref
    mgr.state.updateConfig({
      enabled: true,
      accountId: 'acc_m45',
      zoneId: 'z_m45',
      zoneName: 'example.com',
      daemonHostname: 'gv.example.com',
      accessAppId: 'app_m45',
      accessAppAud: 'aud_m45',
      accessServiceTokenId: 'st_owned_1',
      accessServiceTokenRef: oldTokenRef,
    });
    mgr.state.mergeProvisioned({
      accountId: 'acc_m45',
      access: {
        appId: 'app_m45',
        hostname: 'gv.example.com',
        aud: 'aud_m45',
        serviceTokenId: 'st_owned_1',
      },
    });

    // Switch to existing st_existing_2 without supplying a new accessServiceTokenRef
    const provRes = await mgr.provision({
      accountId: 'acc_m45',
      zoneName: 'example.com',
      daemonHostname: 'gv.example.com',
      accessServiceTokenId: 'st_existing_2',
      components: { zeroTrustAccess: true, zeroTrustTunnel: false, dns: false },
    });
    expect(provRes.ok).toBe(true);

    // M-4: Prior owned token st_owned_1 is tracked in retiredServiceTokenIds (not orphaned!)
    const provisioned = mgr.state.readProvisioned();
    expect(provisioned?.access?.serviceTokenId).toBe('st_existing_2');
    expect(provisioned?.access?.serviceTokenAdopted).toBe(true);
    expect(provisioned?.access?.retiredServiceTokenIds).toEqual(['st_owned_1']);
    expect(provRes.steps.some((s) => s.name === 'zero-trust-access-service-token-previous-retired')).toBe(true);

    // M-5: Stale accessServiceTokenRef pointing to st_owned_1 is cleared!
    const cfg = mgr.state.readConfig();
    expect(cfg.accessServiceTokenId).toBe('st_existing_2');
    expect(cfg.accessServiceTokenRef).toBe('');
    expect(provRes.steps.some((s) => s.name === 'zero-trust-access-service-token-ref-cleared')).toBe(true);

    // disable({ deleteAccess: true }) deletes the retired owned st_owned_1 (and spares adopted st_existing_2)
    const disRes = await mgr.disable({ deleteAccess: true });
    expect(disRes.ok).toBe(true);
    expect(deletedTokenIds).toEqual(['st_owned_1']);

    await mgr.dispose();
    db.close();
  });

  test('expired owned Access service token falling back to existing named token retires expired token and clears stale accessServiceTokenRef', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    const oldTokenRef = formatVaultSecretRef(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY);
    await vault.set(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY, JSON.stringify({
      clientId: 'cid-exp-1',
      clientSecret: 'csec-exp-1',
    }));

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      nowFn: () => Date.parse('2026-06-01T00:00:00Z'),
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'm45exp', 'tok', '1111'].join('_') },
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');

        if (method === 'GET' && path === '/zones') {
          return Response.json({
            success: true,
            result: [{ id: 'z_exp', name: 'example.com', status: 'active', account: { id: 'acc_exp' } }],
          });
        }
        if (method === 'GET' && path === '/zones/z_exp') {
          return Response.json({
            success: true,
            result: { id: 'z_exp', name: 'example.com', status: 'active', account: { id: 'acc_exp' } },
          });
        }
        if (method === 'GET' && path === '/accounts/acc_exp/access/organizations') {
          return Response.json({ success: true, result: { auth_domain: 'acme.cloudflareaccess.com' } });
        }
        if (method === 'GET' && path === '/accounts/acc_exp/access/apps/app_exp') {
          return Response.json({
            success: true,
            result: { id: 'app_exp', name: ACCESS_APP_NAME, domain: 'gv.example.com', aud: 'aud_exp' },
          });
        }
        if (method === 'GET' && path === '/accounts/acc_exp/access/apps/app_exp/policies') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/accounts/acc_exp/access/apps/app_exp/policies') {
          return Response.json({ success: true, result: { id: 'pol_exp', name: 'GoodVibes Service Token', decision: 'non_identity', include: [] } });
        }
        if (method === 'GET' && path === '/accounts/acc_exp/access/service_tokens') {
          return Response.json({
            success: true,
            result: [
              { id: 'st_expired_owned', name: ACCESS_SERVICE_TOKEN_NAME, client_id: 'cid-exp-1', expires_at: '2025-01-01T00:00:00Z' },
              { id: 'st_named_fallback', name: `${ACCESS_SERVICE_TOKEN_NAME} (2026-01-01)`, client_id: 'cid-fallback-2', expires_at: '2099-01-01T00:00:00Z' },
            ],
          });
        }
        return Response.json({ success: true, result: [] });
      },
    });

    mgr.state.updateConfig({
      enabled: true,
      accountId: 'acc_exp',
      zoneId: 'z_exp',
      zoneName: 'example.com',
      daemonHostname: 'gv.example.com',
      accessAppId: 'app_exp',
      accessAppAud: 'aud_exp',
      accessServiceTokenId: 'st_expired_owned',
      accessServiceTokenRef: oldTokenRef,
    });
    mgr.state.mergeProvisioned({
      accountId: 'acc_exp',
      access: {
        appId: 'app_exp',
        hostname: 'gv.example.com',
        aud: 'aud_exp',
        serviceTokenId: 'st_expired_owned',
      },
    });

    // Re-provision without explicit accessServiceTokenId -> expired token falls back to st_named_fallback
    const provRes = await mgr.provision({
      accountId: 'acc_exp',
      zoneName: 'example.com',
      daemonHostname: 'gv.example.com',
      components: { zeroTrustAccess: true, zeroTrustTunnel: false, dns: false },
    });
    expect(provRes.ok).toBe(true);
    expect(mgr.state.readProvisioned()?.access?.serviceTokenId).toBe('st_named_fallback');
    expect(mgr.state.readProvisioned()?.access?.retiredServiceTokenIds).toEqual(['st_expired_owned']);
    expect(mgr.state.readConfig().accessServiceTokenId).toBe('st_named_fallback');
    expect(mgr.state.readConfig().accessServiceTokenRef).toBe('');

    await mgr.dispose();
    db.close();
  });

  test('indirect tunnelName switch without input.tunnelId stops inheriting prior custom tunnelTokenRef (with vault and with secretStore: undefined)', async () => {
    const tun2Token = ['tok', 'indirect', 'tun2', '3333'].join('_');
    const makeFetch = () => async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname.replace('/client/v4', '');

      if (method === 'GET' && path === '/accounts') {
        return Response.json({ success: true, result: [{ id: 'acc_ind', name: 'Indirect' }] });
      }
      if (method === 'GET' && path === '/zones') {
        return Response.json({ success: true, result: [{ id: 'zone_ind', name: 'example.com', status: 'active' }] });
      }
      if (method === 'GET' && path === '/accounts/acc_ind/cfd_tunnel') {
        return Response.json({
          success: true,
          result: [{ id: 'tun_ind_2', name: 'gv-ind-2', status: 'healthy' }],
        });
      }
      if (method === 'GET' && path === '/accounts/acc_ind/cfd_tunnel/tun_ind_2/token') {
        return Response.json({ success: true, result: tun2Token });
      }
      if (method === 'GET' && path === '/accounts/acc_ind/cfd_tunnel/tun_ind_2/configurations') {
        return Response.json({ success: true, result: { config: { ingress: [{ service: 'http_status:404' }] } } });
      }
      if (method === 'PUT' && path === '/accounts/acc_ind/cfd_tunnel/tun_ind_2/configurations') {
        return Response.json({ success: true, result: {} });
      }
      return Response.json({ success: true, result: [] });
    };

    // Case A: secretStore provided -> writes tun_ind_2 token to default vault key instead of inheriting custom tun_ind_1 ref
    const dbWithVault = new Database(':memory:');
    const vault = createInMemoryVault();
    vault.data.set('CLOUDFLARE_CUSTOM_IND_1', ['tok', 'custom', 'ind1', '1111'].join('_'));
    const mgrWithVault = new CloudflareControlPlaneManager({
      db: dbWithVault,
      secretStore: vault,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'ind', 'tok', '1111'].join('_') },
      fetchImpl: makeFetch(),
    });
    try {
      mgrWithVault.state.updateConfig({
        enabled: true,
        accountId: 'acc_ind',
        zoneId: 'zone_ind',
        zoneName: 'example.com',
        daemonHostname: 'old.example.com',
        tunnelId: '',
        tunnelName: 'gv-ind-1',
        tunnelTokenRef: formatVaultSecretRef('CLOUDFLARE_CUSTOM_IND_1'),
      });
      mgrWithVault.state.replaceProvisioned({
        version: 1,
        accountId: 'acc_ind',
        updatedAt: 1000,
        tunnel: { id: 'tun_ind_1', name: 'gv-ind-1', hostname: 'old.example.com' },
      });

      const resA = await mgrWithVault.provision({
        accountId: 'acc_ind',
        zoneName: 'example.com',
        tunnelName: 'gv-ind-2',
        daemonHostname: 'new.example.com',
        tunnelServiceUrl: 'http://127.0.0.1:4878',
        components: { zeroTrustTunnel: true },
      });
      expect(resA.ok).toBe(true);
      expect(resA.tunnel?.id).toBe('tun_ind_2');
      expect(mgrWithVault.state.readConfig().tunnelTokenRef).toBe(formatVaultSecretRef(CLOUDFLARE_TUNNEL_TOKEN_KEY));
      expect(vault.data.get(CLOUDFLARE_TUNNEL_TOKEN_KEY)).toBe(tun2Token);
    } finally {
      await mgrWithVault.dispose();
      dbWithVault.close();
    }

    // Case B: secretStore: undefined -> vault write did NOT occur, so stale custom tunnelTokenRef is cleared with warning step
    const dbNoVault = new Database(':memory:');
    const mgrNoVault = new CloudflareControlPlaneManager({
      db: dbNoVault,
      secretStore: undefined,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'ind', 'tok', '2222'].join('_') },
      fetchImpl: makeFetch(),
    });
    try {
      mgrNoVault.state.updateConfig({
        enabled: true,
        accountId: 'acc_ind',
        zoneId: 'zone_ind',
        zoneName: 'example.com',
        daemonHostname: 'old.example.com',
        tunnelId: '',
        tunnelName: 'gv-ind-1',
        tunnelTokenRef: formatVaultSecretRef('CLOUDFLARE_CUSTOM_IND_1'),
      });
      mgrNoVault.state.replaceProvisioned({
        version: 1,
        accountId: 'acc_ind',
        updatedAt: 1000,
        tunnel: { id: 'tun_ind_1', name: 'gv-ind-1', hostname: 'old.example.com' },
      });

      const resB = await mgrNoVault.provision({
        accountId: 'acc_ind',
        zoneName: 'example.com',
        tunnelName: 'gv-ind-2',
        daemonHostname: 'new.example.com',
        tunnelServiceUrl: 'http://127.0.0.1:4878',
        components: { zeroTrustTunnel: true },
      });
      expect(resB.ok).toBe(true);
      expect(resB.tunnel?.id).toBe('tun_ind_2');
      expect(resB.tunnel?.tokenRef).toBeUndefined();
      expect(mgrNoVault.state.readConfig().tunnelTokenRef).toBe('');
      expect(resB.steps.some((s) => s.name === 'zero-trust-tunnel-token-ref-cleared' && s.status === 'warning')).toBe(true);
    } finally {
      await mgrNoVault.dispose();
      dbNoVault.close();
    }
  });

  test('switching Access service token when secretStore is undefined clears stale accessServiceTokenRef even when new credentials are generated in memory', async () => {
    const db = new Database(':memory:');
    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: undefined,
      nowFn: () => Date.parse('2026-06-01T00:00:00Z'),
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'novault', 'st', '1111'].join('_') },
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');

        if (method === 'GET' && path === '/zones') {
          return Response.json({
            success: true,
            result: [{ id: 'z_nv', name: 'example.com', status: 'active', account: { id: 'acc_nv' } }],
          });
        }
        if (method === 'GET' && path === '/zones/z_nv') {
          return Response.json({
            success: true,
            result: { id: 'z_nv', name: 'example.com', status: 'active', account: { id: 'acc_nv' } },
          });
        }
        if (method === 'GET' && path === '/accounts/acc_nv/access/organizations') {
          return Response.json({ success: true, result: { auth_domain: 'acme.cloudflareaccess.com' } });
        }
        if (method === 'GET' && path === '/accounts/acc_nv/access/apps/app_nv') {
          return Response.json({
            success: true,
            result: { id: 'app_nv', name: ACCESS_APP_NAME, domain: 'gv.example.com', aud: 'aud_nv' },
          });
        }
        if (method === 'GET' && path === '/accounts/acc_nv/access/apps/app_nv/policies') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/accounts/acc_nv/access/apps/app_nv/policies') {
          return Response.json({
            success: true,
            result: { id: 'pol_nv', name: 'GoodVibes Service Token', decision: 'non_identity', include: [] },
          });
        }
        if (method === 'GET' && path === '/accounts/acc_nv/access/service_tokens') {
          return Response.json({
            success: true,
            result: [
              { id: 'st_old_exp', name: ACCESS_SERVICE_TOKEN_NAME, client_id: 'cid-old', expires_at: '2025-01-01T00:00:00Z' },
            ],
          });
        }
        if (method === 'POST' && path === '/accounts/acc_nv/access/service_tokens') {
          return Response.json({
            success: true,
            result: {
              id: 'st_new_created',
              name: `${ACCESS_SERVICE_TOKEN_NAME} (2026-06-01)`,
              client_id: 'cid-new-created',
              client_secret: ['csec', 'new', 'created', '9999'].join('_'),
              expires_at: '2027-06-01T00:00:00Z',
            },
          });
        }
        return Response.json({ success: true, result: [] });
      },
    });

    try {
      mgr.state.updateConfig({
        enabled: true,
        accountId: 'acc_nv',
        zoneId: 'z_nv',
        zoneName: 'example.com',
        daemonHostname: 'gv.example.com',
        accessAppId: 'app_nv',
        accessAppAud: 'aud_nv',
        accessServiceTokenId: 'st_old_exp',
        accessServiceTokenRef: formatVaultSecretRef('CLOUDFLARE_CUSTOM_ST_OLD'),
      });
      mgr.state.mergeProvisioned({
        accountId: 'acc_nv',
        access: {
          appId: 'app_nv',
          hostname: 'gv.example.com',
          aud: 'aud_nv',
          serviceTokenId: 'st_old_exp',
        },
      });

      const res = await mgr.provision({
        accountId: 'acc_nv',
        zoneName: 'example.com',
        daemonHostname: 'gv.example.com',
        components: { zeroTrustAccess: true, zeroTrustTunnel: false, dns: false },
      });

      expect(res.ok).toBe(true);
      expect(res.access?.serviceTokenId).toBe('st_new_created');
      expect(res.access?.serviceTokenRef).toBeUndefined();
      expect(mgr.state.readConfig().accessServiceTokenId).toBe('st_new_created');
      expect(mgr.state.readConfig().accessServiceTokenRef).toBe('');
      expect(res.steps.some((s) => s.name === 'zero-trust-access-service-token-ref-cleared' && s.status === 'warning')).toBe(true);
    } finally {
      await mgr.dispose();
      db.close();
    }
  });
});
