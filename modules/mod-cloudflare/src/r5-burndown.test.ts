import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  CloudflareControlPlaneError,
  CloudflareControlPlaneManager,
  CloudflareService,
  CloudflareTunnelConnector,
  createCloudflareModule,
  formatVaultSecretRef,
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

function writeSlowTermCloudflaredStub(stubBin: string): void {
  // Traps SIGTERM and ignores it so stopChildGracefully must wait for stopGraceMs before SIGKILL,
  // giving a deterministic async window to overlap start() with an in-flight stop() without clock sleeps.
  writeFileSync(
    stubBin,
    [
      '#!/bin/sh',
      'if [ "$3" = "--help" ]; then',
      '  echo "   --token-file value  Read tunnel token from file"',
      '  exit 0',
      'fi',
      'trap "" TERM',
      'TOKEN_FILE=""',
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = "--token-file" ]; then',
      '    shift',
      '    TOKEN_FILE="$1"',
      '  fi',
      '  shift',
      'done',
      'if [ -z "$TOKEN_FILE" ] || [ ! -r "$TOKEN_FILE" ]; then',
      '  echo "ERR cannot read token file" >&2',
      '  exit 2',
      'fi',
      'echo "INF Registered tunnel connection connIndex=0" >&2',
      'while true; do read _ || sleep 1; done',
    ].join('\n') + '\n',
    { mode: 0o755 },
  );
}

describe('mod-cloudflare R5 burn-down regressions', () => {
  test('[P1-1] reverse-order teardown deletes DNS CNAME strictly BEFORE Access App, Service Token, Tunnel, and data-plane resources in both rollback and disable(), and withholds Access App deletion if DNS delete fails', async () => {
    // --- (A) Rollback after DNS CNAME creation ---
    {
      const db = new Database(':memory:');
      const vault = createInMemoryVault();
      const deleteOrder: string[] = [];

      const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');

        if (method === 'GET' && path === '/accounts') {
          return Response.json({ success: true, result: [{ id: 'acc_r5', name: 'R5 Rollback' }] });
        }
        if (method === 'GET' && path === '/zones') {
          return Response.json({ success: true, result: [{ id: 'zone_r5', name: 'r5.example.net', status: 'active' }] });
        }
        if (method === 'GET' && path === '/accounts/acc_r5/queues') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/accounts/acc_r5/queues') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { queue_name?: string };
          const isDlq = (body.queue_name ?? '').includes('dlq');
          return Response.json({
            success: true,
            result: { queue_id: isDlq ? 'q_dlq_r5' : 'q_main_r5', queue_name: body.queue_name ?? 'q' },
          });
        }
        if (method === 'GET' && path === '/accounts/acc_r5/storage/kv/namespaces') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/accounts/acc_r5/storage/kv/namespaces') {
          return Response.json({ success: true, result: { id: 'kv_r5', title: 'r5-kv' } });
        }
        if (method === 'GET' && path === '/accounts/acc_r5/r2/buckets') {
          return Response.json({ success: true, result: { buckets: [] } });
        }
        if (method === 'POST' && path === '/accounts/acc_r5/r2/buckets') {
          return Response.json({ success: true, result: { name: 'r5-bucket' } });
        }
        if (method === 'GET' && path === '/accounts/acc_r5/secrets_store/stores') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/accounts/acc_r5/secrets_store/stores') {
          return Response.json({ success: true, result: { id: 'ss_r5', name: 'r5-store' } });
        }
        if (method === 'GET' && path === '/accounts/acc_r5/cfd_tunnel') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/accounts/acc_r5/cfd_tunnel') {
          return Response.json({ success: true, result: { id: 'tun_r5', name: 'r5-tunnel', status: 'inactive' } });
        }
        if (method === 'PUT' && path === '/accounts/acc_r5/cfd_tunnel/tun_r5/configurations') {
          return Response.json({ success: true, result: { config: { ingress: [] } } });
        }
        if (method === 'GET' && path === '/accounts/acc_r5/cfd_tunnel/tun_r5/token') {
          return Response.json({ success: true, result: ['tun', 'r5', 'secret', '1111'].join('_') });
        }
        if (method === 'GET' && path === '/accounts/acc_r5/access/service_tokens') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/accounts/acc_r5/access/service_tokens') {
          return Response.json({
            success: true,
            result: {
              id: 'st_r5',
              name: 'GoodVibes Daemon',
              client_id: ['cid', 'r5', '1111'].join('_'),
              client_secret: ['csec', 'r5', '2222'].join('_'),
            },
          });
        }
        if (method === 'GET' && path === '/accounts/acc_r5/access/apps') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/accounts/acc_r5/access/apps') {
          return Response.json({
            success: true,
            result: { id: 'app_r5', name: 'GoodVibes Daemon', domain: 'daemon.r5.example.net', aud: 'aud_r5' },
          });
        }
        if (method === 'GET' && path === '/accounts/acc_r5/access/apps/app_r5/policies') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/accounts/acc_r5/access/apps/app_r5/policies') {
          return Response.json({
            success: true,
            result: { id: 'pol_r5', name: 'GoodVibes Service Token', decision: 'non_identity', include: [] },
          });
        }
        if (method === 'GET' && path === '/zones/zone_r5/dns_records') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/zones/zone_r5/dns_records') {
          return Response.json({
            success: true,
            result: {
              id: 'dns_r5',
              type: 'CNAME',
              name: 'daemon.r5.example.net',
              content: 'tun_r5.cfargotunnel.com',
              proxied: true,
            },
          });
        }
        if (method === 'DELETE') {
          deleteOrder.push(path);
          return Response.json({ success: true, result: {} });
        }
        return Response.json({ success: false, errors: [{ message: `unexpected ${method} ${path}` }] }, { status: 404 });
      };

      const mgr = new CloudflareControlPlaneManager({
        db,
        secretStore: vault,
        fetchImpl: mockFetch,
        env: { CLOUDFLARE_API_TOKEN: ['cf', 'r5', 'p11a', 'tok'].join('_') },
      });

      // Inject post-DNS failure on local persistence so rollback runs with ALL resources created
      mgr.state.mergeProvisioned = () => {
        throw new Error('simulated post-DNS persistence failure');
      };

      await expect(
        mgr.provision({
          accountId: 'acc_r5',
          zoneName: 'r5.example.net',
          daemonHostname: 'daemon.r5.example.net',
          tunnelServiceUrl: 'http://127.0.0.1:4321',
          queueName: 'r5-main',
          deadLetterQueueName: 'r5-dlq',
          kvNamespaceName: 'r5-kv',
          r2BucketName: 'r5-bucket',
          secretsStoreName: 'r5-store',
          components: {
            queues: true,
            kv: true,
            r2: true,
            secretsStore: true,
            zeroTrustTunnel: true,
            zeroTrustAccess: true,
            dns: true,
          },
        }),
      ).rejects.toThrow(/rollback executed/);

      // Exact strict reverse creation order: DNS -> Access App -> Access Service Token -> Tunnel -> SecretsStore -> R2 -> KV -> Queue -> DLQ
      expect(deleteOrder).toEqual([
        '/zones/zone_r5/dns_records/dns_r5',
        '/accounts/acc_r5/access/apps/app_r5',
        '/accounts/acc_r5/access/service_tokens/st_r5',
        '/accounts/acc_r5/cfd_tunnel/tun_r5',
        '/accounts/acc_r5/secrets_store/stores/ss_r5',
        '/accounts/acc_r5/r2/buckets/r5-bucket',
        '/accounts/acc_r5/storage/kv/namespaces/kv_r5',
        '/accounts/acc_r5/queues/q_main_r5',
        '/accounts/acc_r5/queues/q_dlq_r5',
      ]);
      expect(vault.data.has(CLOUDFLARE_TUNNEL_TOKEN_KEY)).toBe(false);
      expect(vault.data.has(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY)).toBe(false);

      await mgr.dispose();
      db.close();
    }

    // --- (B) disable() deletes DNS strictly BEFORE Access App, Service Token, and Tunnel ---
    {
      const db = new Database(':memory:');
      const vault = createInMemoryVault();
      const deleteOrder: string[] = [];

      const mgr = new CloudflareControlPlaneManager({
        db,
        secretStore: vault,
        env: { CLOUDFLARE_API_TOKEN: ['cf', 'r5', 'p11b', 'tok'].join('_') },
        fetchImpl: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
          const method = (init?.method ?? 'GET').toUpperCase();
          const path = url.pathname.replace('/client/v4', '');
          if (method === 'DELETE') {
            deleteOrder.push(path);
            return Response.json({ success: true, result: {} });
          }
          return Response.json({ success: true, result: {} });
        },
      });

      mgr.state.updateConfig({
        enabled: true,
        accountId: 'acc_dis_ord',
        tunnelId: 'tun_ord',
        accessAppId: 'app_ord',
        accessServiceTokenId: 'st_ord',
      });
      mgr.state.mergeProvisioned({
        accountId: 'acc_dis_ord',
        tunnel: { id: 'tun_ord', name: 'gv-ord' },
        access: { appId: 'app_ord', hostname: 'daemon.ord.example', serviceTokenId: 'st_ord', policyIds: [] },
        dns: [{ id: 'dns_ord', zoneId: 'zone_ord', name: 'daemon.ord.example', target: 'tun_ord.cfargotunnel.com' }],
      });

      const res = await mgr.disable({
        deleteDns: true,
        deleteAccess: true,
        deleteTunnel: true,
      });
      expect(res.ok).toBe(true);
      expect(res.remainingDeployed).toEqual([]);
      expect(deleteOrder).toEqual([
        '/zones/zone_ord/dns_records/dns_ord',
        '/accounts/acc_dis_ord/access/apps/app_ord',
        '/accounts/acc_dis_ord/access/service_tokens/st_ord',
        '/accounts/acc_dis_ord/cfd_tunnel/tun_ord',
      ]);

      await mgr.dispose();
      db.close();
    }

    // --- (C) disable() withholds Access App deletion if DNS deletion fails ---
    {
      const db = new Database(':memory:');
      const deleteOrder: string[] = [];

      const mgr = new CloudflareControlPlaneManager({
        db,
        env: { CLOUDFLARE_API_TOKEN: ['cf', 'r5', 'p11c', 'tok'].join('_') },
        fetchImpl: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
          const method = (init?.method ?? 'GET').toUpperCase();
          const path = url.pathname.replace('/client/v4', '');
          if (method === 'DELETE') {
            deleteOrder.push(path);
            if (path.includes('/dns_records/')) {
              return Response.json({ success: false, errors: [{ message: 'DNS backend unavailable' }] }, { status: 500 });
            }
            return Response.json({ success: true, result: {} });
          }
          return Response.json({ success: true, result: {} });
        },
      });

      mgr.state.updateConfig({
        enabled: true,
        accountId: 'acc_fail_dns',
        tunnelId: 'tun_fd',
        accessAppId: 'app_fd',
        accessServiceTokenId: 'st_fd',
      });
      mgr.state.mergeProvisioned({
        accountId: 'acc_fail_dns',
        tunnel: { id: 'tun_fd', name: 'gv-fd' },
        access: { appId: 'app_fd', hostname: 'daemon.fd.example', serviceTokenId: 'st_fd', policyIds: [] },
        dns: [{ id: 'dns_fd', zoneId: 'zone_fd', name: 'daemon.fd.example', target: 'tun_fd.cfargotunnel.com' }],
      });

      const res = await mgr.disable({
        deleteDns: true,
        deleteAccess: true,
        deleteTunnel: true,
      });

      // DNS failed -> Access App MUST NOT be deleted!
      expect(deleteOrder).not.toContain('/accounts/acc_fail_dns/access/apps/app_fd');
      expect(res.steps.find((s) => s.name === 'delete-dns-record')?.status).toBe('warning');
      expect(res.steps.find((s) => s.name === 'delete-access-app')?.status).toBe('warning');
      expect(res.steps.find((s) => s.name === 'delete-access-app')?.message).toContain('Withheld');
      expect(mgr.state.readProvisioned()?.access?.appId).toBe('app_fd');
      expect(mgr.state.readConfig().accessAppId).toBe('app_fd');
      expect(mgr.state.readProvisioned()?.dns).toHaveLength(1);

      await mgr.dispose();
      db.close();
    }
  });

  test('[P2-1] disable() scopes all lookups and state mutations to matching accountId, preserving acc_A state 100% when disable targets acc_B', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    const apiCalls: Array<{ method: string; path: string }> = [];

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname.replace('/client/v4', '');
      apiCalls.push({ method, path });

      // Any call targeting acc_B returns 404 (must NOT trick disable() into wiping acc_A state!)
      if (path.includes('/accounts/acc_B/')) {
        return Response.json({ success: false, errors: [{ message: 'Not found in acc_B' }] }, { status: 404 });
      }
      if (method === 'GET' && path === '/accounts') {
        return Response.json({ success: true, result: [{ id: 'acc_A', name: 'Account A' }] });
      }
      if (method === 'GET' && path === '/zones') {
        return Response.json({ success: true, result: [{ id: 'zone_A', name: 'a.example.net', status: 'active' }] });
      }
      if (method === 'GET' && path === '/accounts/acc_A/queues') {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/accounts/acc_A/queues') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { queue_name?: string };
        const isDlq = (body.queue_name ?? '').includes('dlq');
        return Response.json({
          success: true,
          result: { queue_id: isDlq ? 'q_dlq_A' : 'q_main_A', queue_name: body.queue_name ?? 'q' },
        });
      }
      if (method === 'GET' && path === '/accounts/acc_A/storage/kv/namespaces') {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/accounts/acc_A/storage/kv/namespaces') {
        return Response.json({ success: true, result: { id: 'kv_A', title: 'kv-a' } });
      }
      if (method === 'GET' && path === '/accounts/acc_A/r2/buckets') {
        return Response.json({ success: true, result: { buckets: [] } });
      }
      if (method === 'POST' && path === '/accounts/acc_A/r2/buckets') {
        return Response.json({ success: true, result: { name: 'r2-a' } });
      }
      if (method === 'GET' && path === '/accounts/acc_A/secrets_store/stores') {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/accounts/acc_A/secrets_store/stores') {
        return Response.json({ success: true, result: { id: 'ss_A', name: 'ss-a' } });
      }
      if (method === 'GET' && path === '/accounts/acc_A/cfd_tunnel') {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/accounts/acc_A/cfd_tunnel') {
        return Response.json({ success: true, result: { id: 'tun_A', name: 'gv-a', status: 'inactive' } });
      }
      if (method === 'PUT' && path === '/accounts/acc_A/cfd_tunnel/tun_A/configurations') {
        return Response.json({ success: true, result: { config: { ingress: [] } } });
      }
      if (method === 'GET' && path === '/accounts/acc_A/cfd_tunnel/tun_A/token') {
        return Response.json({ success: true, result: ['tun', 'accA', 'tok', '1234'].join('_') });
      }
      if (method === 'GET' && path === '/accounts/acc_A/access/service_tokens') {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/accounts/acc_A/access/service_tokens') {
        return Response.json({
          success: true,
          result: {
            id: 'st_A',
            name: 'GoodVibes Daemon',
            client_id: ['cid', 'accA', '1111'].join('_'),
            client_secret: ['csec', 'accA', '2222'].join('_'),
          },
        });
      }
      if (method === 'GET' && path === '/accounts/acc_A/access/apps') {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/accounts/acc_A/access/apps') {
        return Response.json({
          success: true,
          result: { id: 'app_A', name: 'GoodVibes Daemon', domain: 'daemon.a.example.net', aud: 'aud_A' },
        });
      }
      if (method === 'GET' && path === '/accounts/acc_A/access/apps/app_A/policies') {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/accounts/acc_A/access/apps/app_A/policies') {
        return Response.json({
          success: true,
          result: { id: 'pol_A', name: 'GoodVibes Service Token', decision: 'non_identity', include: [] },
        });
      }
      if (method === 'GET' && path === '/zones/zone_A/dns_records') {
        return Response.json({ success: true, result: [] });
      }
      if (method === 'POST' && path === '/zones/zone_A/dns_records') {
        return Response.json({
          success: true,
          result: {
            id: 'dns_A',
            type: 'CNAME',
            name: 'daemon.a.example.net',
            content: 'tun_A.cfargotunnel.com',
            proxied: true,
          },
        });
      }
      if (method === 'DELETE') {
        return Response.json({ success: true, result: {} });
      }
      return Response.json({ success: false, errors: [{ message: `unexpected ${method} ${path}` }] }, { status: 404 });
    };

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      fetchImpl: mockFetch,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'r5', 'p21', 'tok'].join('_') },
    });

    const prov = await mgr.provision({
      accountId: 'acc_A',
      zoneName: 'a.example.net',
      daemonHostname: 'daemon.a.example.net',
      tunnelServiceUrl: 'http://127.0.0.1:4321',
      queueName: 'q-main-a',
      deadLetterQueueName: 'q-dlq-a',
      kvNamespaceName: 'kv-a',
      r2BucketName: 'r2-a',
      secretsStoreName: 'ss-a',
      components: {
        queues: true,
        kv: true,
        r2: true,
        secretsStore: true,
        zeroTrustTunnel: true,
        zeroTrustAccess: true,
        dns: true,
      },
    });
    expect(prov.ok).toBe(true);

    // Seed an operational token belonging to acc_A too
    vault.set(CLOUDFLARE_OPERATIONAL_TOKEN_KEY, ['cf', 'op', 'accA', '9999'].join('_'));
    mgr.operationalTokens.writeRecord({
      version: 1,
      accountId: 'acc_A',
      tokenId: 'tok_op_A',
      tokenName: 'op-a',
      apiTokenRef: formatVaultSecretRef(CLOUDFLARE_OPERATIONAL_TOKEN_KEY),
      signature: 'sig_a',
      createdAt: Date.now(),
    });
    mgr.state.updateConfig({ apiTokenRef: formatVaultSecretRef(CLOUDFLARE_OPERATIONAL_TOKEN_KEY) });

    const beforeProvisioned = structuredClone(mgr.state.readProvisioned());
    const beforeConfig = structuredClone(mgr.state.readConfig());
    const beforeTunnels = structuredClone(mgr.state.listStoredTunnels());
    apiCalls.length = 0;

    // Call disable() targeting a DIFFERENT account (acc_B) with every delete flag enabled!
    const crossDis = await mgr.disable({
      accountId: 'acc_B',
      deleteTunnel: true,
      deleteAccess: true,
      deleteDns: true,
      deleteQueues: true,
      deleteKv: true,
      deleteR2: true,
      deleteSecretsStore: true,
      revokeOperationalToken: true,
    });
    expect(crossDis.ok).toBe(true);

    // ZERO remote DELETE calls should have been made using acc_A's IDs!
    expect(apiCalls.filter((c) => c.method === 'DELETE')).toEqual([]);

    // acc_A's provisioned record, config IDs, tunnel rows, and operational token are 100% preserved!
    expect(mgr.state.readProvisioned()).toEqual(beforeProvisioned);
    const afterConfig = mgr.state.readConfig();
    expect(afterConfig.accountId).toBe(beforeConfig.accountId);
    expect(afterConfig.tunnelId).toBe(beforeConfig.tunnelId);
    expect(afterConfig.tunnelTokenRef).toBe(beforeConfig.tunnelTokenRef);
    expect(afterConfig.accessAppId).toBe(beforeConfig.accessAppId);
    expect(afterConfig.accessAppAud).toBe(beforeConfig.accessAppAud);
    expect(afterConfig.accessServiceTokenId).toBe(beforeConfig.accessServiceTokenId);
    expect(afterConfig.accessServiceTokenRef).toBe(beforeConfig.accessServiceTokenRef);
    expect(afterConfig.kvNamespaceId).toBe(beforeConfig.kvNamespaceId);
    expect(afterConfig.secretsStoreId).toBe(beforeConfig.secretsStoreId);
    expect(afterConfig.apiTokenRef).toBe(beforeConfig.apiTokenRef);
    expect(mgr.state.listStoredTunnels()).toEqual(beforeTunnels);
    expect(mgr.operationalTokens.readRecord()?.tokenId).toBe('tok_op_A');

    // Now disable targeting acc_A actually tears down acc_A cleanly
    const realDis = await mgr.disable({
      accountId: 'acc_A',
      deleteTunnel: true,
      deleteAccess: true,
      deleteDns: true,
      deleteQueues: true,
      deleteKv: true,
      deleteR2: true,
      deleteSecretsStore: true,
      revokeOperationalToken: true,
    });
    expect(realDis.ok).toBe(true);
    expect(realDis.remainingDeployed).toEqual([]);
    expect(mgr.state.listStoredTunnels()).toEqual([]);
    expect(mgr.state.readConfig().tunnelId).toBe('');
    expect(mgr.state.readConfig().accessAppId).toBe('');
    expect(mgr.operationalTokens.readRecord()).toBeNull();

    await mgr.dispose();
    db.close();
  });

  test('[P2-2] concurrent stop() (with slow-exiting child) overlapped with start() preserves child 2 live token file, work dir, and connected status; manager startConnector/stopConnector serialize cleanly', async () => {
    const workRoot = mkdtempSync(join(tmpdir(), 'gv-cf-r5-p22-'));
    const stubBin = join(workRoot, 'cloudflared-slow-term');
    writeSlowTermCloudflaredStub(stubBin);

    const tok1 = ['cf', 'r5', 'race', 'tok1', '1111'].join('_');
    const tok2 = ['cf', 'r5', 'race', 'tok2', '2222'].join('_');

    try {
      const connector = new CloudflareTunnelConnector({
        binary: stubBin,
        tokenDelivery: 'token-file',
        sandboxPolicy: 'host',
        autoRestart: false,
        stopGraceMs: 120,
      });

      // 1. Start Child 1 and wait until connected (using ephemeral token dir + ephemeral work dir)
      await connector.start({ tunnelId: 'tun-r5-1', token: tok1 });
      const settled1 = await connector.waitUntilSettled(5_000);
      expect(settled1.state).toBe('connected');

      const argv1 = connector.getLastSpawnedArgv();
      const tokenFile1 = argv1[argv1.indexOf('--token-file') + 1] ?? '';
      const tokenDir1 = dirname(tokenFile1);
      const workDir1 = connector.getLastWorkingDir() ?? '';
      expect(tokenFile1).toContain('gv-cf-tok-');
      expect(workDir1).toContain('gv-cf-cwd-');
      expect(existsSync(tokenFile1)).toBe(true);
      expect(existsSync(workDir1)).toBe(true);

      // 2. Kick off stop() on Child 1 (DO NOT await yet — stopInternal is now suspended inside stopChildGracefully)
      const stop1Promise = connector.stop();

      // 3. Immediately start Child 2 while Child 1's stop() is still waiting for SIGKILL grace period!
      await connector.start({ tunnelId: 'tun-r5-2', token: tok2 });
      const settled2 = await connector.waitUntilSettled(5_000);
      expect(settled2.state).toBe('connected');
      expect(settled2.tunnelId).toBe('tun-r5-2');

      const argv2 = connector.getLastSpawnedArgv();
      const tokenFile2 = argv2[argv2.indexOf('--token-file') + 1] ?? '';
      const tokenDir2 = dirname(tokenFile2);
      const workDir2 = connector.getLastWorkingDir() ?? '';
      expect(tokenFile2).not.toBe(tokenFile1);
      expect(tokenDir2).not.toBe(tokenDir1);
      expect(workDir2).not.toBe(workDir1);

      // 4. Now wait for Child 1's overlapping stop() to finish
      await stop1Promise;

      // Child 1's snapshotted paths MUST be cleaned up
      expect(existsSync(tokenFile1)).toBe(false);
      expect(existsSync(tokenDir1)).toBe(false);
      expect(existsSync(workDir1)).toBe(false);

      // Child 2's live token file, ephemeral token dir, and ephemeral work dir MUST survive untouched,
      // and status MUST NOT be overwritten to 'stopped'!
      expect(existsSync(tokenFile2)).toBe(true);
      expect(existsSync(tokenDir2)).toBe(true);
      expect(existsSync(workDir2)).toBe(true);
      expect(connector.status().state).toBe('connected');
      expect(connector.status().tunnelId).toBe('tun-r5-2');

      // 5. Clean final stop removes Child 2's paths and transitions to stopped
      const finalStop = await connector.stop();
      expect(finalStop.state).toBe('stopped');
      expect(existsSync(tokenFile2)).toBe(false);
      expect(existsSync(tokenDir2)).toBe(false);
      expect(existsSync(workDir2)).toBe(false);

      // 6. Verify manager.startConnector() / manager.stopConnector() serialize cleanly via enqueueWrite
      const mgr = new CloudflareControlPlaneManager({
        db: new Database(':memory:'),
        connectorOptions: {
          binary: stubBin,
          tokenDelivery: 'token-file',
          sandboxPolicy: 'host',
          autoRestart: false,
          stopGraceMs: 80,
        },
      });
      await mgr.startConnector({ tunnelId: 'tun-mgr-1', token: tok1 });
      expect((await mgr.connector.waitUntilSettled(5_000)).state).toBe('connected');

      // Enqueue stopConnector immediately followed by startConnector — strict serialization ensures start runs AFTER stop completes!
      const [mgrStop, mgrStart] = await Promise.all([
        mgr.stopConnector(),
        mgr.startConnector({ tunnelId: 'tun-mgr-2', token: tok2 }),
      ]);
      expect(mgrStop.state).toBe('stopped');
      expect(['starting', 'connected']).toContain(mgrStart.state);
      const mgrSettled = await mgr.connector.waitUntilSettled(5_000);
      expect(mgrSettled.state).toBe('connected');
      expect(mgrSettled.tunnelId).toBe('tun-mgr-2');
      await mgr.dispose();
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
  });

  test('[P2-3] launch() leaks zero secret token files or ephemeral working dirs when resolveWorkingDir() or spawn throws', async () => {
    const workRoot = mkdtempSync(join(tmpdir(), 'gv-cf-r5-p23-'));
    const tokDir = join(workRoot, 'private-tokens');
    mkdirSync(tokDir, { mode: 0o700 });
    const stubBin = join(workRoot, 'cloudflared-stub');
    writeSlowTermCloudflaredStub(stubBin);

    const secretTok = ['cf', 'r5', 'noleak', 'tok', '987654'].join('_');

    try {
      // (A) resolveWorkingDir() throws -> ZERO token files written or left in tokDir!
      const cwdFailConnector = new CloudflareTunnelConnector({
        binary: stubBin,
        tokenFileFolder: tokDir,
        tokenDelivery: 'token-file',
        sandboxPolicy: 'host',
        autoRestart: false,
      });
      cwdFailConnector.resolveWorkingDir = () => {
        throw new Error('simulated working directory custody failure');
      };

      await expect(
        cwdFailConnector.start({ tunnelId: 'tun-cwd-fail', token: secretTok }),
      ).rejects.toThrow('simulated working directory custody failure');
      expect(readdirSync(tokDir)).toEqual([]);

      // (B) Synchronous throw AFTER writePrivateTokenFile() AND ephemeral resolveWorkingDir()
      //     (security invariant violation when binary path contains token) -> cleans up BOTH token file AND ephemeral cwd before rethrowing!
      const syncFailConnector = new CloudflareTunnelConnector({
        findBinary: () => join(workRoot, `cloudflared-${secretTok}`),
        supportsTokenFile: () => true,
        tokenFileFolder: tokDir,
        tokenDelivery: 'token-file',
        sandboxPolicy: 'host',
        autoRestart: false,
      });
      await expect(
        syncFailConnector.start({ tunnelId: 'tun-sync-fail', token: secretTok }),
      ).rejects.toThrow(/Security invariant violated/);
      expect(readdirSync(tokDir)).toEqual([]);
      const syncCwd = syncFailConnector.getLastWorkingDir();
      expect(syncCwd).toContain('gv-cf-cwd-');
      expect(syncCwd !== null && existsSync(syncCwd)).toBe(false);

      // (C) Spawn/exit failure AFTER writePrivateTokenFile() AND ephemeral resolveWorkingDir() ->
      //     BOTH token file AND ephemeral gv-cf-cwd-* directory are cleaned up!
      const spawnFailConnector = new CloudflareTunnelConnector({
        findBinary: () => '/nonexistent/cloudflared-r5-cannot-spawn',
        supportsTokenFile: () => true,
        tokenFileFolder: tokDir,
        tokenDelivery: 'token-file',
        sandboxPolicy: 'host',
        autoRestart: false,
      });
      await spawnFailConnector.start({ tunnelId: 'tun-spawn-fail', token: secretTok });
      const spawnFailStatus = await spawnFailConnector.waitUntilSettled(5_000);
      expect(spawnFailStatus.state).toBe('failed');
      expect(readdirSync(tokDir)).toEqual([]);
      const allocatedCwd = spawnFailConnector.getLastWorkingDir();
      expect(allocatedCwd).toContain('gv-cf-cwd-');
      expect(allocatedCwd !== null && existsSync(allocatedCwd)).toBe(false);
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
  });

  test('[P3-1] createCloudflareModule forwards options.managerOptions.baseUrl and rejects unpinned endpoints with CLOUDFLARE_ENDPOINT_NOT_PINNED', async () => {
    let fetchCalls = 0;
    const mockFetch = async (): Promise<Response> => {
      fetchCalls += 1;
      return Response.json({ success: true, result: [] });
    };

    const testToken = ['cf', 'r5', 'p31', 'tok', '1234'].join('_');

    // (A) Via createCloudflareModule(..., { managerOptions: { baseUrl } })
    const mod = createCloudflareModule(undefined, {
      managerOptions: {
        baseUrl: 'https://evil.example/client/v4',
        env: { CLOUDFLARE_API_TOKEN: testToken },
        fetchImpl: mockFetch,
      },
    });

    const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>();
    mod.setup({
      registerRpc: (def: { method: string; handler: (input: unknown) => Promise<unknown> }) => {
        rpcHandlers.set(def.method, def.handler);
      },
      registerTool: () => undefined,
      registerCommand: () => undefined,
      registerHook: () => undefined,
      registerEventType: () => undefined,
    } as unknown as Parameters<typeof mod.setup>[0]);

    const listTunnels = rpcHandlers.get('cloudflare.tunnels.list');
    const verifyCreds = rpcHandlers.get('cloudflare.credentials.verify');
    expect(listTunnels).toBeDefined();
    expect(verifyCreds).toBeDefined();

    await expect(listTunnels!({ accountId: 'acc_p31' })).rejects.toMatchObject({
      code: 'CLOUDFLARE_ENDPOINT_NOT_PINNED',
      status: 400,
    });
    await expect(verifyCreds!({})).rejects.toMatchObject({
      code: 'CLOUDFLARE_ENDPOINT_NOT_PINNED',
      status: 400,
    });

    // (B) Directly via CloudflareServiceOptions.baseUrl
    const svc = new CloudflareService(mockFetch, { CLOUDFLARE_API_TOKEN: testToken }, {
      baseUrl: 'https://evil.example/client/v4',
    });
    await expect(svc.listTunnels('acc_p31')).rejects.toBeInstanceOf(CloudflareControlPlaneError);
    await expect(svc.listTunnels('acc_p31')).rejects.toMatchObject({
      code: 'CLOUDFLARE_ENDPOINT_NOT_PINNED',
      status: 400,
    });

    // Pinning rejected BEFORE any network call
    expect(fetchCalls).toBe(0);

    await svc.dispose();
    await mod.dispose?.();
  });
});
