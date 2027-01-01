import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CloudflareApiClient,
  CloudflareControlPlaneError,
  CloudflareControlPlaneManager,
  CloudflareTunnelConnector,
  formatVaultSecretRef,
  resolveZone,
  selectDiscoveredZone,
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

describe('mod-cloudflare', () => {
  test('disable() tears down DNS and data-plane resources in strict reverse creation order matching rollbackProvisionedResources', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    const apiToken = ['cf', 'r7', 'rev', 'tok', '1111'].join('_');
    const deleteOrder: string[] = [];

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      env: { CLOUDFLARE_API_TOKEN: apiToken },
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');
        if (method === 'DELETE') {
          deleteOrder.push(path);
          return Response.json({ success: true, result: { id: path.split('/').at(-1) } });
        }
        return Response.json({ success: false, errors: [{ message: `unexpected ${method} ${path}` }] }, { status: 404 });
      },
    });

    mgr.state.updateConfig({
      enabled: true,
      accountId: 'acc_rev',
      zoneId: 'zone_1',
      zoneName: 'rev.corp.io',
      tunnelId: 'tun_1',
      accessAppId: 'app_1',
      accessServiceTokenId: 'st_1',
      kvNamespaceId: 'kv_1',
      secretsStoreId: 'ss_1',
      r2BucketName: 'r2-bucket',
      queueName: 'main-q',
      deadLetterQueueName: 'dlq-q',
    });

    mgr.state.replaceProvisioned({
      version: 1,
      accountId: 'acc_rev',
      updatedAt: Date.now(),
      queues: {
        queueId: 'q_main',
        queueName: 'main-q',
        deadLetterQueueId: 'q_dlq',
        deadLetterQueueName: 'dlq-q',
      },
      kv: { namespaceId: 'kv_1', title: 'kv-state' },
      r2: { bucketName: 'r2-bucket' },
      secretsStore: { storeId: 'ss_1', storeName: 'ss-main', secrets: [] },
      tunnel: { id: 'tun_1', name: 'goodvibes-daemon', hostname: 'daemon.rev.corp.io' },
      access: { appId: 'app_1', hostname: 'daemon.rev.corp.io', serviceTokenId: 'st_1', policyIds: ['pol_1'] },
      dns: [
        { id: 'dns_1', zoneId: 'zone_1', name: 'first.rev.corp.io', target: 'tun_1.cfargotunnel.com' },
        { id: 'dns_2', zoneId: 'zone_1', name: 'second.rev.corp.io', target: 'tun_1.cfargotunnel.com' },
      ],
    });

    const res = await mgr.disable({
      accountId: 'acc_rev',
      deleteDns: true,
      deleteAccess: true,
      deleteTunnel: true,
      deleteSecretsStore: true,
      deleteR2: true,
      deleteKv: true,
      deleteQueues: true,
    });

    expect(res.ok).toBe(true);
    expect(res.remainingDeployed).toEqual([]);
    expect(deleteOrder).toEqual([
      '/zones/zone_1/dns_records/dns_2',
      '/zones/zone_1/dns_records/dns_1',
      '/accounts/acc_rev/cfd_tunnel/tun_1',
      '/accounts/acc_rev/access/apps/app_1',
      '/accounts/acc_rev/access/service_tokens/st_1',
      '/accounts/acc_rev/secrets_store/stores/ss_1',
      '/accounts/acc_rev/r2/buckets/r2-bucket',
      '/accounts/acc_rev/storage/kv/namespaces/kv_1',
      '/accounts/acc_rev/queues/q_main',
      '/accounts/acc_rev/queues/q_dlq',
    ]);

    // Symmetry check: when DNS deletion fails, remainingDns preserves creation order
    // so a retry still deletes in reverse creation order, and Access app deletion is withheld.
    const failDnsMgr = new CloudflareControlPlaneManager({
      db: new Database(':memory:'),
      env: { CLOUDFLARE_API_TOKEN: apiToken },
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');
        if (method === 'DELETE' && path.includes('/dns_records/')) {
          return Response.json({ success: false, errors: [{ message: 'dns delete failed' }] }, { status: 500 });
        }
        return Response.json({ success: true, result: {} });
      },
    });
    failDnsMgr.state.updateConfig({ enabled: true, accountId: 'acc_rev', zoneId: 'zone_1', accessAppId: 'app_1' });
    failDnsMgr.state.replaceProvisioned({
      version: 1,
      accountId: 'acc_rev',
      updatedAt: Date.now(),
      access: { appId: 'app_1', hostname: 'daemon.rev.corp.io', policyIds: [] },
      dns: [
        { id: 'dns_1', zoneId: 'zone_1', name: 'first.rev.corp.io', target: 'tun_1.cfargotunnel.com' },
        { id: 'dns_2', zoneId: 'zone_1', name: 'second.rev.corp.io', target: 'tun_1.cfargotunnel.com' },
      ],
    });
    const failedDis = await failDnsMgr.disable({ accountId: 'acc_rev', deleteDns: true, deleteAccess: true });
    expect(failedDis.steps.some((s) => s.name === 'delete-access-app' && s.status === 'warning')).toBe(true);
    expect(failDnsMgr.state.readProvisioned()?.dns?.map((d) => d.id)).toEqual(['dns_1', 'dns_2']);
    expect(failDnsMgr.state.readProvisioned()?.access?.appId).toBe('app_1');

    await failDnsMgr.dispose();
    await mgr.dispose();
    db.close();
  });

  test('cross-account zoneId mismatch is rejected in resolveZone, provision, createOperationalToken, and refused with warning in discover/selectDiscoveredZone', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    const apiToken = ['cf', 'r7', 'zone', 'tok', '2222'].join('_');
    let tunnelCreateCalls = 0;
    let tokenCreateCalls = 0;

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
          ],
        });
      }
      if (method === 'GET' && path === '/zones') {
        const acc = url.searchParams.get('account.id');
        if (acc === 'acc_A') {
          return Response.json({
            success: true,
            result: [{ id: 'zone_A', name: 'alpha.corp.io', status: 'active', account: { id: 'acc_A' } }],
          });
        }
        if (acc === 'acc_B') {
          return Response.json({
            success: true,
            result: [{ id: 'zone_B', name: 'beta.corp.io', status: 'active', account: { id: 'acc_B' } }],
          });
        }
      }
      if (method === 'GET' && path === '/zones/zone_A') {
        return Response.json({
          success: true,
          result: { id: 'zone_A', name: 'alpha.corp.io', status: 'active', account: { id: 'acc_A' } },
        });
      }
      if (method === 'GET' && path === '/zones/zone_B') {
        return Response.json({
          success: true,
          result: { id: 'zone_B', name: 'beta.corp.io', status: 'active', account: { id: 'acc_B' } },
        });
      }
      if (method === 'POST' && path.includes('/cfd_tunnel')) {
        tunnelCreateCalls += 1;
        return Response.json({ success: true, result: { id: 'tun_bad', name: 'bad', status: 'inactive' } });
      }
      if (method === 'POST' && path === '/user/tokens') {
        tokenCreateCalls += 1;
        return Response.json({ success: true, result: { id: 'tok_bad', name: 'bad', value: 'bad-val', policies: [] } });
      }
      if (method === 'GET' && path.includes('/dns_records')) {
        return Response.json({ success: true, result: [] });
      }
      return Response.json({ success: true, result: [] });
    };

    const client = new CloudflareApiClient(apiToken, { fetchImpl: mockFetch });
    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      env: { CLOUDFLARE_API_TOKEN: apiToken },
      fetchImpl: mockFetch,
    });

    // 1. Direct resolveZone throws CLOUDFLARE_ZONE_ACCOUNT_MISMATCH (400) on foreign zoneId
    let resolveErr: unknown;
    try {
      await resolveZone(client, {
        accountId: 'acc_A',
        zoneId: 'zone_B',
        configuredZoneId: '',
        configuredZoneName: '',
        required: true,
      });
    } catch (err) {
      resolveErr = err;
    }
    expect(resolveErr).toBeInstanceOf(CloudflareControlPlaneError);
    expect((resolveErr as CloudflareControlPlaneError).code).toBe('CLOUDFLARE_ZONE_ACCOUNT_MISMATCH');
    expect((resolveErr as CloudflareControlPlaneError).status).toBe(400);

    // Same-account resolveZone succeeds
    const validZone = await resolveZone(client, {
      accountId: 'acc_A',
      zoneId: 'zone_A',
      configuredZoneId: '',
      configuredZoneName: '',
      required: true,
    });
    expect(validZone?.id).toBe('zone_A');

    // 2. provision() with foreign zoneId rejects BEFORE creating any tunnel or resource
    await expect(
      mgr.provision({
        accountId: 'acc_A',
        zoneId: 'zone_B',
        components: { zeroTrustTunnel: true, dns: true, zeroTrustAccess: false },
      }),
    ).rejects.toMatchObject({
      code: 'CLOUDFLARE_ZONE_ACCOUNT_MISMATCH',
      status: 400,
    });
    expect(tunnelCreateCalls).toBe(0);

    // 3. createOperationalToken() with foreign zoneId rejects both with dns=true and dns=false (symmetry)
    await expect(
      mgr.createOperationalToken({
        accountId: 'acc_A',
        zoneId: 'zone_B',
        bootstrapToken: apiToken,
        components: { workers: false, queues: false, dns: true },
      }),
    ).rejects.toMatchObject({
      code: 'CLOUDFLARE_ZONE_ACCOUNT_MISMATCH',
      status: 400,
    });
    await expect(
      mgr.createOperationalToken({
        accountId: 'acc_A',
        zoneId: 'zone_B',
        bootstrapToken: apiToken,
        components: { workers: false, queues: false, dns: false, zeroTrustTunnel: true },
      }),
    ).rejects.toMatchObject({
      code: 'CLOUDFLARE_ZONE_ACCOUNT_MISMATCH',
      status: 400,
    });
    expect(tokenCreateCalls).toBe(0);

    // 4. discover() with foreign zoneId records clear warning and refuses to select the foreign zone
    const discovered = await mgr.discover({ accountId: 'acc_A', zoneId: 'zone_B' });
    expect(discovered.selectedZone).toBeUndefined();
    expect(discovered.dnsRecords).toEqual([]);
    expect(discovered.warnings.some((w) => w.includes('belongs to another account'))).toBe(true);

    // 5. selectDiscoveredZone() directly also refuses foreign zone whether fetched or in-list
    const listWarnings: string[] = [];
    const fromForeignList = await selectDiscoveredZone(
      client,
      [{ id: 'zone_B', name: 'beta.corp.io', status: 'active', accountId: 'acc_B' }],
      {
        accountId: 'acc_A',
        zoneId: 'zone_B',
        configuredZoneId: '',
        configuredZoneName: '',
        warnings: listWarnings,
      },
    );
    expect(fromForeignList).toBeUndefined();
    expect(listWarnings.some((w) => w.includes('beta.corp.io belongs to another account'))).toBe(true);

    // Positive discover with same-account zoneId selects zone_A with no foreign-zone warning
    const goodDiscover = await mgr.discover({ accountId: 'acc_A', zoneId: 'zone_A' });
    expect(goodDiscover.selectedZone?.id).toBe('zone_A');
    expect(goodDiscover.warnings).toEqual([]);

    await mgr.dispose();
    db.close();
  });

  test('concurrent connector stop()/dispose() waits for in-flight teardown completion, and manager dispose() serializes & refuses post-dispose starts', async () => {
    const workRoot = mkdtempSync(join(tmpdir(), 'gv-cf-r7-p23-'));
    const stubBin = join(workRoot, 'cloudflared-slow-term');
    writeSlowTermCloudflaredStub(stubBin);

    const tok1 = ['cf', 'r7', 'conn', 'tok1', '3333'].join('_');
    const apiToken = ['cf', 'r7', 'api', 'tok', '4444'].join('_');

    try {
      // (A) Concurrent CloudflareTunnelConnector.stop() / dispose():
      //     second stop()/dispose() MUST NOT return before child exits and token/work paths are removed!
      const connector = new CloudflareTunnelConnector({
        binary: stubBin,
        tokenDelivery: 'token-file',
        sandboxPolicy: 'host',
        autoRestart: false,
        stopGraceMs: 120,
      });

      await connector.start({ tunnelId: 'tun-r7-1', token: tok1 });
      const settled = await connector.waitUntilSettled(5_000);
      expect(settled.state).toBe('connected');
      const childPid = settled.pid;
      expect(typeof childPid).toBe('number');

      const argv = connector.getLastSpawnedArgv();
      const tokenFile = argv[argv.indexOf('--token-file') + 1] ?? '';
      const tokenDir = dirname(tokenFile);
      const workDir = connector.getLastWorkingDir() ?? '';
      expect(existsSync(tokenFile)).toBe(true);
      expect(existsSync(workDir)).toBe(true);

      // Start teardown 1 (suspended in stopChildGracefully), then immediately call concurrent stop() and dispose()
      const stop1 = connector.stop();
      const stop2 = connector.stop();
      const disp = connector.dispose();

      // Even awaiting stop2 or disp first MUST wait until teardown 1 completes!
      const stop2Status = await stop2;
      expect(stop2Status.state).toBe('stopped');
      expect(existsSync(tokenFile)).toBe(false);
      expect(existsSync(tokenDir)).toBe(false);
      expect(existsSync(workDir)).toBe(false);
      if (typeof childPid === 'number') {
        expect(() => process.kill(childPid, 0)).toThrow();
      }
      await Promise.all([stop1, disp]);

      // (B) CloudflareControlPlaneManager.dispose() refuses queued/post-dispose startConnector()
      //     and mid-flight provision({ startConnector: true }), and serializes cleanly with active writes!
      let releaseMidProvision!: () => void;
      const midProvisionGate = new Promise<void>((resolve) => {
        releaseMidProvision = resolve;
      });
      let notifyTunnelCreated!: () => void;
      const tunnelCreatedSignal = new Promise<void>((resolve) => {
        notifyTunnelCreated = resolve;
      });
      const deletedTunnels: string[] = [];
      let totalApiCalls = 0;

      const mgr = new CloudflareControlPlaneManager({
        db: new Database(':memory:'),
        secretStore: createInMemoryVault(),
        env: { CLOUDFLARE_API_TOKEN: apiToken },
        computer: 'laptop',
        connectorOptions: {
          binary: stubBin,
          tokenDelivery: 'token-file',
          sandboxPolicy: 'host',
          autoRestart: false,
          stopGraceMs: 80,
        },
        fetchImpl: async (input, init) => {
          totalApiCalls += 1;
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
          const method = (init?.method ?? 'GET').toUpperCase();
          const path = url.pathname.replace('/client/v4', '');

          if (method === 'GET' && path === '/accounts') {
            return Response.json({ success: true, result: [{ id: 'acc_disp', name: 'Disp' }] });
          }
          if (method === 'GET' && path === '/accounts/acc_disp/cfd_tunnel') {
            return Response.json({ success: true, result: [] });
          }
          if (method === 'POST' && path === '/accounts/acc_disp/cfd_tunnel') {
            return Response.json({ success: true, result: { id: 'tun_disp', name: 'goodvibes-daemon', status: 'inactive' } });
          }
          if (method === 'GET' && path === '/accounts/acc_disp/cfd_tunnel/tun_disp/token') {
            notifyTunnelCreated();
            await midProvisionGate;
            return Response.json({ success: true, result: tok1 });
          }
          if (method === 'DELETE' && path === '/accounts/acc_disp/cfd_tunnel/tun_disp') {
            deletedTunnels.push('tun_disp');
            return Response.json({ success: true, result: { id: 'tun_disp' } });
          }
          return Response.json({ success: true, result: {} });
        },
      });

      // Kick off provision({ startConnector: true }) — pauses inside GET /token
      const provPromise = mgr.provision({
        accountId: 'acc_disp',
        components: { zeroTrustTunnel: true, zeroTrustAccess: false, dns: false },
        startConnector: true,
      });
      await tunnelCreatedSignal;

      // Queue startConnector() AND dispose() while provision is in-flight!
      const provOutcome = provPromise.then(
        () => null,
        (err: unknown) => err,
      );
      const queuedStartOutcome = mgr.startConnector({ tunnelId: 'tun_queued', token: tok1 }).then(
        () => null,
        (err: unknown) => err,
      );
      const disposePromise = mgr.dispose();

      // The request under way never gets an answer, and nothing waits for one: the tunnel stays noted for the next time
      const [provErr, queuedErr] = await Promise.all([provOutcome, queuedStartOutcome, disposePromise]);
      releaseMidProvision();
      expect(provErr).toBeInstanceOf(CloudflareControlPlaneError);
      expect(provErr).toMatchObject({
        code: 'CLOUDFLARE_MANAGER_DISPOSED',
        status: 409,
      });
      expect(queuedErr).toBeInstanceOf(CloudflareControlPlaneError);
      expect(queuedErr).toMatchObject({
        code: 'CLOUDFLARE_MANAGER_DISPOSED',
        status: 409,
      });
      expect(deletedTunnels).toEqual([]);
      expect(mgr.state.readBegun().map(({ kind, name }) => `${kind} ${name}`)).toEqual(['tunnel goodvibes-laptop']);
      expect(mgr.connector.status().state).not.toBe('connected');
      expect(mgr.connector.status().state).not.toBe('starting');

      // Post-dispose startConnector() and provision({ startConnector: true }) immediately reject with 0 extra API calls!
      const callsBefore = totalApiCalls;
      await expect(mgr.startConnector({ tunnelId: 'tun_after', token: tok1 })).rejects.toMatchObject({
        code: 'CLOUDFLARE_MANAGER_DISPOSED',
        status: 409,
      });
      await expect(
        mgr.provision({
          accountId: 'acc_disp',
          components: { zeroTrustTunnel: true, zeroTrustAccess: false, dns: false },
          startConnector: true,
        }),
      ).rejects.toMatchObject({
        code: 'CLOUDFLARE_MANAGER_DISPOSED',
        status: 409,
      });
      expect(totalApiCalls).toBe(callsBefore);

      // (C) dispose() called while startConnector() is awaiting async secretStore.get() refuses launch
      //     (re-checking disposed after resolveTunnelToken), and dispose() on a live connector cleans up child + token file!
      let releaseSecretRead!: () => void;
      const secretReadGate = new Promise<void>((resolve) => {
        releaseSecretRead = resolve;
      });
      let notifySecretReadStarted!: () => void;
      const secretReadStarted = new Promise<void>((resolve) => {
        notifySecretReadStarted = resolve;
      });
      const slowVault: CloudflareSecretStorePort = {
        async get() {
          notifySecretReadStarted();
          await secretReadGate;
          return tok1;
        },
        set() {},
      };
      const mgr2 = new CloudflareControlPlaneManager({
        db: new Database(':memory:'),
        secretStore: slowVault,
        connectorOptions: {
          binary: stubBin,
          tokenDelivery: 'token-file',
          sandboxPolicy: 'host',
          autoRestart: false,
          stopGraceMs: 80,
        },
      });
      const start2Outcome = mgr2.startConnector({ tunnelId: 'tun-r7-slow-secret' }).then(
        () => null,
        (err: unknown) => err,
      );
      await secretReadStarted;
      const disp2 = mgr2.dispose();
      releaseSecretRead();
      const [start2Err] = await Promise.all([start2Outcome, disp2]);
      expect(start2Err).toBeInstanceOf(CloudflareControlPlaneError);
      expect(start2Err).toMatchObject({
        code: 'CLOUDFLARE_MANAGER_DISPOSED',
        status: 409,
      });
      expect(mgr2.connector.status().state).toBe('not-configured');
      expect(mgr2.connector.getLastSpawnedArgv()).toEqual([]);

      // (D) Live manager connector started then disposed cleans up child process and token file completely
      const mgr3 = new CloudflareControlPlaneManager({
        db: new Database(':memory:'),
        connectorOptions: {
          binary: stubBin,
          tokenDelivery: 'token-file',
          sandboxPolicy: 'host',
          autoRestart: false,
          stopGraceMs: 80,
        },
      });
      await mgr3.startConnector({ tunnelId: 'tun-r7-live', token: tok1 });
      const liveSettled = await mgr3.connector.waitUntilSettled(5_000);
      expect(liveSettled.state).toBe('connected');
      const liveArgv = mgr3.connector.getLastSpawnedArgv();
      const liveTokenFile = liveArgv[liveArgv.indexOf('--token-file') + 1] ?? '';
      expect(existsSync(liveTokenFile)).toBe(true);
      await mgr3.dispose();
      expect(mgr3.connector.status().state).toBe('stopped');
      expect(existsSync(liveTokenFile)).toBe(false);
      if (typeof liveSettled.pid === 'number') {
        expect(() => process.kill(liveSettled.pid!, 0)).toThrow();
      }
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
  });

  test('status().configured.operationalToken requires live vault secret matching configured account; cross-account provision clears stale operational apiTokenRef', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    const bootstrap = ['cf', 'r7', 'boot', 'tok', '5555'].join('_');
    const opSecretA = ['cf', 'r7', 'opA', 'secret', '6666'].join('_');
    const opSecretC = ['cf', 'r7', 'opC', 'secret', '7777'].join('_');
    let mintedSeq = 0;

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      env: {},
      allowEnvFallback: false,
      fetchImpl: async (input, init) => {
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
        if (method === 'GET' && path === '/user/tokens/permission_groups') {
          return Response.json({
            success: true,
            result: [
              { id: 'pg_tun', name: 'Cloudflare Tunnel Write', scopes: ['com.cloudflare.api.account'] },
              { id: 'pg_acc', name: 'Account Settings Read', scopes: ['com.cloudflare.api.account'] },
            ],
          });
        }
        if (method === 'POST' && path === '/user/tokens') {
          mintedSeq += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { name?: string; policies?: unknown[] };
          return Response.json({
            success: true,
            result: {
              id: `tok_op_${mintedSeq}`,
              name: body.name ?? 'op',
              status: 'active',
              value: mintedSeq === 1 ? opSecretA : opSecretC,
              policies: body.policies ?? [],
            },
          });
        }
        if (method === 'GET' && /^\/accounts\/(acc_A|acc_B|acc_C)\/cfd_tunnel$/.test(path)) {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && /^\/accounts\/(acc_A|acc_B|acc_C)\/cfd_tunnel$/.test(path)) {
          const acc = path.split('/')[2] ?? 'acc';
          return Response.json({ success: true, result: { id: `tun_${acc}`, name: 'goodvibes-daemon', status: 'inactive' } });
        }
        if (method === 'GET' && /^\/accounts\/(acc_A|acc_B|acc_C)\/cfd_tunnel\/tun_[^/]+\/token$/.test(path)) {
          return Response.json({ success: true, result: 'tun-connector-secret-val' });
        }
        return Response.json({ success: true, result: {} });
      },
    });

    // 1. Mint operational token for acc_A -> configured.operationalToken is true
    await mgr.createOperationalToken({
      accountId: 'acc_A',
      bootstrapToken: bootstrap,
      components: { workers: false, queues: false, zeroTrustTunnel: true },
    });
    expect(mgr.state.readConfig().apiTokenRef).toBe(formatVaultSecretRef(CLOUDFLARE_OPERATIONAL_TOKEN_KEY));
    expect((await mgr.status()).configured.operationalToken).toBe(true);

    // 2. Delete vault secret while SQLite metadata record still exists -> operationalToken MUST be false!
    vault.delete?.(CLOUDFLARE_OPERATIONAL_TOKEN_KEY);
    expect(mgr.operationalTokens.readRecord()?.accountId).toBe('acc_A');
    expect((await mgr.status()).configured.operationalToken).toBe(false);

    // 3. Restore vault secret for acc_A, then provision acc_B with explicit bootstrap apiToken:
    //    - config.apiTokenRef MUST be cleared to '' (because it pointed to acc_A's operational token)
    //    - status().configured.operationalToken MUST be false (opRecord belongs to acc_A, config is acc_B)!
    vault.set(CLOUDFLARE_OPERATIONAL_TOKEN_KEY, opSecretA);
    expect((await mgr.status()).configured.operationalToken).toBe(true);

    await mgr.provision({
      accountId: 'acc_B',
      apiToken: bootstrap,
      components: { zeroTrustTunnel: true, zeroTrustAccess: false, dns: false },
    });
    expect(mgr.state.readConfig().accountId).toBe('acc_B');
    expect(mgr.state.readConfig().apiTokenRef).toBe('');
    expect((await mgr.status()).configured.operationalToken).toBe(false);

    // 4. Symmetry check: a non-operational custom apiTokenRef is preserved across cross-account provision()
    const customRef = formatVaultSecretRef('CF_CUSTOM_MULTI_ACCOUNT_TOKEN');
    vault.set('CF_CUSTOM_MULTI_ACCOUNT_TOKEN', bootstrap);
    mgr.state.updateConfig({ apiTokenRef: customRef });
    await mgr.provision({
      accountId: 'acc_A',
      components: { zeroTrustTunnel: true, zeroTrustAccess: false, dns: false },
    });
    expect(mgr.state.readConfig().accountId).toBe('acc_A');
    expect(mgr.state.readConfig().apiTokenRef).toBe(customRef);

    // 5. Symmetry check: switching accounts via createOperationalToken(storeApiToken: false, returnGeneratedToken: true)
    //    also clears stale operational apiTokenRef from the previous account!
    mgr.state.updateConfig({ apiTokenRef: formatVaultSecretRef(CLOUDFLARE_OPERATIONAL_TOKEN_KEY) });
    await mgr.createOperationalToken({
      accountId: 'acc_C',
      bootstrapToken: bootstrap,
      components: { workers: false, queues: false, zeroTrustTunnel: true },
      storeApiToken: false,
      returnGeneratedToken: true,
      persistConfig: true,
    });
    expect(mgr.state.readConfig().accountId).toBe('acc_C');
    expect(mgr.state.readConfig().apiTokenRef).toBe('');

    await mgr.dispose();
    db.close();
  });

  test('provisionInner() persists inherited serviceUrl from config.daemonBaseUrl into provisioned.tunnel and mod_cloudflare_tunnels', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    const apiToken = ['cf', 'r7', 'svc', 'tok', '8888'].join('_');
    const capturedIngressServices: string[] = [];

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      env: { CLOUDFLARE_API_TOKEN: apiToken },
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');

        if (method === 'GET' && path === '/accounts') {
          return Response.json({ success: true, result: [{ id: 'acc_svc', name: 'Svc' }] });
        }
        if (method === 'GET' && path === '/zones/zone_svc') {
          return Response.json({
            success: true,
            result: { id: 'zone_svc', name: 'svc.corp.io', status: 'active', account: { id: 'acc_svc' } },
          });
        }
        if (method === 'GET' && path === '/accounts/acc_svc/cfd_tunnel') {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && path === '/accounts/acc_svc/cfd_tunnel') {
          return Response.json({ success: true, result: { id: 'tun_svc', name: 'goodvibes-daemon', status: 'inactive' } });
        }
        if (method === 'GET' && path === '/accounts/acc_svc/cfd_tunnel/tun_svc') {
          return Response.json({ success: true, result: { id: 'tun_svc', name: 'goodvibes-daemon', status: 'inactive' } });
        }
        if (method === 'GET' && path === '/accounts/acc_svc/cfd_tunnel/tun_svc/configurations') {
          return Response.json({ success: true, result: { config: { ingress: [{ service: 'http_status:404' }] } } });
        }
        if (method === 'PUT' && path === '/accounts/acc_svc/cfd_tunnel/tun_svc/configurations') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { config?: { ingress?: Array<{ hostname?: string; service?: string }> } };
          const rule = body.config?.ingress?.find((r) => Boolean(r.hostname));
          if (rule?.service) capturedIngressServices.push(rule.service);
          return Response.json({ success: true, result: body });
        }
        if (method === 'GET' && path === '/accounts/acc_svc/cfd_tunnel/tun_svc/token') {
          return Response.json({ success: true, result: 'tun-svc-secret-val' });
        }
        return Response.json({ success: true, result: {} });
      },
    });

    // Configure daemonBaseUrl in persisted config, then provision WITHOUT input.tunnelServiceUrl
    mgr.state.updateConfig({ daemonBaseUrl: 'http://127.0.0.1:4242/' });

    const res = await mgr.provision({
      accountId: 'acc_svc',
      zoneId: 'zone_svc',
      daemonHostname: 'daemon.svc.corp.io',
      components: { zeroTrustTunnel: true, zeroTrustAccess: false, dns: false },
    });

    expect(res.ok).toBe(true);
    expect(capturedIngressServices).toEqual(['http://127.0.0.1:4242']);
    expect(mgr.state.readProvisioned()?.tunnel?.serviceUrl).toBe('http://127.0.0.1:4242');
    expect(mgr.state.listStoredTunnels()[0]?.serviceUrl).toBe('http://127.0.0.1:4242');

    // Explicit input.tunnelServiceUrl overrides config.daemonBaseUrl everywhere
    const res2 = await mgr.provision({
      accountId: 'acc_svc',
      zoneId: 'zone_svc',
      daemonHostname: 'daemon.svc.corp.io',
      tunnelServiceUrl: 'http://127.0.0.1:5353/',
      components: { zeroTrustTunnel: true, zeroTrustAccess: false, dns: false },
    });
    expect(res2.ok).toBe(true);
    expect(capturedIngressServices).toEqual(['http://127.0.0.1:4242', 'http://127.0.0.1:5353']);
    expect(mgr.state.readConfig().daemonBaseUrl).toBe('http://127.0.0.1:5353');
    expect(mgr.state.readProvisioned()?.tunnel?.serviceUrl).toBe('http://127.0.0.1:5353');
    expect(mgr.state.listStoredTunnels()[0]?.serviceUrl).toBe('http://127.0.0.1:5353');

    await mgr.dispose();
    db.close();
  });
});
