import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_API_TOKEN_KEY,
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY,
  CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY,
  CloudflareControlPlaneError,
  CloudflareControlPlaneManager,
  CloudflareService,
  CloudflareTunnelConnector,
  collectExtraCloudflareSecrets,
  createCloudflareModule,
  formatVaultSecretRef,
  type CloudflareSecretStorePort,
} from './index.ts';

function createInMemoryVault(): CloudflareSecretStorePort & {
  readonly store: Map<string, string>;
} {
  const store = new Map<string, string>();
  return {
    store,
    get: (key) => store.get(key),
    set: (key, value) => {
      store.set(key, value);
    },
    delete: (key) => store.delete(key),
    has: (key) => store.has(key),
  };
}

interface ScheduledTimer {
  readonly id: number;
  readonly fn: () => void;
  readonly delayMs: number;
  cleared: boolean;
}

function createFakeTimers(): {
  readonly timers: {
    readonly setTimeout: typeof setTimeout;
    readonly clearTimeout: typeof clearTimeout;
  };
  readonly scheduled: ScheduledTimer[];
  fireAllActive: () => number;
  activeCount: () => number;
} {
  let nextId = 1;
  const scheduled: ScheduledTimer[] = [];
  const timers = {
    setTimeout: ((fn: () => void, delayMs?: number) => {
      const entry: ScheduledTimer = {
        id: nextId++,
        fn,
        delayMs: delayMs ?? 0,
        cleared: false,
      };
      scheduled.push(entry);
      return entry as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeout: ((handle: ReturnType<typeof setTimeout> | undefined) => {
      const entry = handle as unknown as ScheduledTimer | undefined;
      if (entry) entry.cleared = true;
    }) as typeof clearTimeout,
  };
  return {
    timers,
    scheduled,
    fireAllActive: () => {
      const pending = scheduled.filter((t) => !t.cleared);
      for (const t of pending) {
        t.cleared = true;
        t.fn();
      }
      return pending.length;
    },
    activeCount: () => scheduled.filter((t) => !t.cleared).length,
  };
}

function writeImmediateFailCloudflaredStub(filePath: string): void {
  writeFileSync(
    filePath,
    '#!/bin/sh\necho "ERR tunnel handshake failed" >&2\nexit 1\n',
    'utf8',
  );
  chmodSync(filePath, 0o755);
}

function writeSlowTermCloudflaredStub(filePath: string): void {
  writeFileSync(
    filePath,
    [
      '#!/bin/sh',
      'trap "" TERM',
      'echo "INF Registered tunnel connection connIndex=0" >&2',
      'while true; do :; done',
      '',
    ].join('\n'),
    'utf8',
  );
  chmodSync(filePath, 0o755);
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('mod-cloudflare', () => {
  test('createOperationalToken() reuse fast-path honors storeApiToken: false and updates persisted config cleanly', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    const bootstrapSecret = ['cf', 'r9', 'bootstrap', '1111'].join('_');
    const mintedToken1 = ['cf', 'r9', 'op', 'minted1', '2222'].join('_');
    const mintedToken2 = ['cf', 'r9', 'op', 'minted2', '3333'].join('_');

    let createCount = 0;
    const revokedIds: string[] = [];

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
              { id: 'acc_A', name: 'Account Alpha' },
              { id: 'acc_B', name: 'Account Beta' },
            ],
          });
        }
        if (method === 'GET' && path === '/zones') {
          return Response.json({
            success: true,
            result: [
              { id: 'zone_A', name: 'alpha.example.com', status: 'active', account: { id: 'acc_A', name: 'Account Alpha' } },
            ],
          });
        }
        if (method === 'GET' && path === '/user/tokens/permission_groups') {
          return Response.json({
            success: true,
            result: [
              { id: 'pg_tun', name: 'Cloudflare Tunnel Write', scopes: ['com.cloudflare.api.account'] },
              { id: 'pg_zone', name: 'Zone Read', scopes: ['com.cloudflare.api.account.zone'] },
              { id: 'pg_dns', name: 'DNS Write', scopes: ['com.cloudflare.api.account.zone'] },
            ],
          });
        }
        if (method === 'POST' && path === '/user/tokens') {
          createCount += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { name?: string; policies?: unknown[] };
          const tokenValue = createCount === 1 ? mintedToken1 : mintedToken2;
          return Response.json({
            success: true,
            result: {
              id: `tok_op_${createCount}`,
              name: body.name ?? `op-${createCount}`,
              status: 'active',
              value: tokenValue,
              policies: body.policies ?? [],
            },
          });
        }
        if (method === 'GET' && path === '/user/tokens/verify') {
          return Response.json({ success: true, result: { id: `tok_op_${createCount}`, status: 'active' } });
        }
        if (method === 'DELETE' && path.startsWith('/user/tokens/')) {
          revokedIds.push(path.slice('/user/tokens/'.length));
          return Response.json({ success: true, result: { id: path.slice('/user/tokens/'.length) } });
        }
        return Response.json({ success: true, result: {} });
      },
    });

    const components = { workers: false, queues: false, zeroTrustTunnel: true, dns: true } as const;

    // 1. Mint operational token for acc_A with persistConfig: false (vault + record saved, config untouched)
    const first = await mgr.createOperationalToken({
      bootstrapToken: bootstrapSecret,
      accountId: 'acc_A',
      zoneName: 'alpha.example.com',
      components,
      persistConfig: false,
      storeApiToken: true,
    });
    expect(first.reused).toBe(false);
    expect(first.storedInVault).toBe(true);
    expect(first.tokenId).toBe('tok_op_1');
    expect(createCount).toBe(1);
    expect(vault.get(CLOUDFLARE_OPERATIONAL_TOKEN_KEY)).toBe(mintedToken1);
    expect(mgr.state.readConfig().accountId).toBe('');
    expect(mgr.state.readConfig().apiTokenRef).toBe('');
    expect(mgr.state.readConfig().zoneId).toBe('');

    // 2. Call again for acc_A with persistConfig: true (default) -> reuses vaulted token AND persists config!
    const reusedPersist = await mgr.createOperationalToken({
      bootstrapToken: bootstrapSecret,
      accountId: 'acc_A',
      zoneName: 'alpha.example.com',
      components,
    });
    expect(reusedPersist.reused).toBe(true);
    expect(reusedPersist.tokenId).toBe('tok_op_1');
    expect(reusedPersist.storedInVault).toBe(true);
    expect(createCount).toBe(1);
    const cfgAfterReuse = mgr.state.readConfig();
    expect(cfgAfterReuse.accountId).toBe('acc_A');
    expect(cfgAfterReuse.zoneId).toBe('zone_A');
    expect(cfgAfterReuse.zoneName).toBe('alpha.example.com');
    expect(cfgAfterReuse.apiTokenRef).toBe(formatVaultSecretRef(CLOUDFLARE_OPERATIONAL_TOKEN_KEY));

    // 3. Switch config to acc_B with account-scoped state, then reuse acc_A operational token with persistConfig !== false:
    //    MUST apply ACCOUNT_SCOPED_CONFIG_RESET, set enabled: false, and switch account/zone/apiTokenRef back to acc_A!
    mgr.state.updateConfig({
      enabled: true,
      accountId: 'acc_B',
      zoneId: 'zone_B',
      zoneName: 'beta.example.com',
      tunnelId: 'tun_B',
      tunnelTokenRef: formatVaultSecretRef('CLOUDFLARE_TUN_B_TOK'),
      accessAppId: 'app_B',
      kvNamespaceId: 'kv_B',
      apiTokenRef: formatVaultSecretRef('CLOUDFLARE_CUSTOM_B_TOK'),
    });

    const switchedBack = await mgr.createOperationalToken({
      bootstrapToken: bootstrapSecret,
      accountId: 'acc_A',
      zoneName: 'alpha.example.com',
      components,
    });
    expect(switchedBack.reused).toBe(true);
    expect(switchedBack.tokenId).toBe('tok_op_1');
    expect(createCount).toBe(1);
    const cfgSwitchedBack = mgr.state.readConfig();
    expect(cfgSwitchedBack.enabled).toBe(false);
    expect(cfgSwitchedBack.accountId).toBe('acc_A');
    expect(cfgSwitchedBack.zoneId).toBe('zone_A');
    expect(cfgSwitchedBack.zoneName).toBe('alpha.example.com');
    expect(cfgSwitchedBack.apiTokenRef).toBe(formatVaultSecretRef(CLOUDFLARE_OPERATIONAL_TOKEN_KEY));
    expect(cfgSwitchedBack.tunnelId).toBe('');
    expect(cfgSwitchedBack.tunnelTokenRef).toBe('');
    expect(cfgSwitchedBack.accessAppId).toBe('');
    expect(cfgSwitchedBack.kvNamespaceId).toBe('');

    // 4. Inverse check: reuse with persistConfig: false MUST leave config completely untouched
    mgr.state.updateConfig({
      enabled: true,
      accountId: 'acc_B',
      tunnelId: 'tun_B_keep',
    });
    const reusedNoPersist = await mgr.createOperationalToken({
      bootstrapToken: bootstrapSecret,
      accountId: 'acc_A',
      zoneName: 'alpha.example.com',
      components,
      persistConfig: false,
    });
    expect(reusedNoPersist.reused).toBe(true);
    expect(createCount).toBe(1);
    expect(mgr.state.readConfig().accountId).toBe('acc_B');
    expect(mgr.state.readConfig().enabled).toBe(true);
    expect(mgr.state.readConfig().tunnelId).toBe('tun_B_keep');

    // 5. storeApiToken: false MUST NEVER reuse or return the daemon's long-lived vaulted operational token!
    const ephemeral = await mgr.createOperationalToken({
      bootstrapToken: bootstrapSecret,
      accountId: 'acc_A',
      zoneName: 'alpha.example.com',
      components,
      storeApiToken: false,
      returnGeneratedToken: true,
      persistConfig: false,
    });
    expect(ephemeral.reused).toBe(false);
    expect(ephemeral.storedInVault).toBe(false);
    expect(ephemeral.apiTokenRef).toBeUndefined();
    expect(ephemeral.tokenId).toBe('tok_op_2');
    expect(ephemeral.token).toBe(mintedToken2);
    expect(ephemeral.token).not.toBe(mintedToken1);
    expect(createCount).toBe(2);
    // Daemon's existing vaulted operational token & record remain intact and unrevoked
    expect(revokedIds).toEqual([]);
    expect(vault.get(CLOUDFLARE_OPERATIONAL_TOKEN_KEY)).toBe(mintedToken1);
    expect(mgr.operationalTokens.readRecord()?.tokenId).toBe('tok_op_1');

    await mgr.dispose();
    db.close();
  });

  test('collectExtraCloudflareSecrets() collects shadowed default vault keys, raw Access values, and Tunnel/Access env tokens', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();

    // Custom vault ref secrets (shadowing default vault keys & env vars in resolve*())
    const customApi = ['cf', 'r9', 'custom', 'api', '1001'].join('_');
    const customTunnel = ['cf', 'r9', 'custom', 'tunnel', '1002'].join('_');
    const customAccessId = ['cf', 'r9', 'custom', 'accid', '1003'].join('_');
    const customAccessSecret = ['cf', 'r9', 'custom', 'accsec', '1004'].join('_');
    const customWorkerOp = ['cf', 'r9', 'custom', 'wop', '1005'].join('_');
    const customWorkerClient = ['cf', 'r9', 'custom', 'wcli', '1006'].join('_');

    // Shadowed default vault key secrets
    const defaultOp = ['cf', 'r9', 'def', 'op', '2001'].join('_');
    const defaultApi = ['cf', 'r9', 'def', 'api', '2002'].join('_');
    const defaultTunnel = ['cf', 'r9', 'def', 'tunnel', '2003'].join('_');
    const defaultAccessId = ['cf', 'r9', 'def', 'accid', '2004'].join('_');
    const defaultAccessSecret = ['cf', 'r9', 'def', 'accsec', '2005'].join('_');
    const defaultWorkerOp = ['cf', 'r9', 'def', 'wop', '2006'].join('_');
    const defaultWorkerClient = ['cf', 'r9', 'def', 'wcli', '2007'].join('_');

    // Shadowed env secrets
    const envApi = ['cf', 'r9', 'env', 'api', '3001'].join('_');
    const envGvTunnel = ['cf', 'r9', 'env', 'gvtunnel', '3002'].join('_');
    const envCfTunnel = ['cf', 'r9', 'env', 'cftunnel', '3003'].join('_');
    const envAccessId = ['cf', 'r9', 'env', 'accid', '3004'].join('_');
    const envAccessSecret = ['cf', 'r9', 'env', 'accsec', '3005'].join('_');

    vault.set('CLOUDFLARE_CUSTOM_API', customApi);
    vault.set('CLOUDFLARE_CUSTOM_TUNNEL', customTunnel);
    vault.set('CLOUDFLARE_CUSTOM_ACCESS', JSON.stringify({ clientId: customAccessId, clientSecret: customAccessSecret }));
    vault.set('CLOUDFLARE_CUSTOM_WOP', customWorkerOp);
    vault.set('CLOUDFLARE_CUSTOM_WCLI', customWorkerClient);

    vault.set(CLOUDFLARE_OPERATIONAL_TOKEN_KEY, defaultOp);
    vault.set(CLOUDFLARE_API_TOKEN_KEY, defaultApi);
    vault.set(CLOUDFLARE_TUNNEL_TOKEN_KEY, defaultTunnel);
    vault.set(
      CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
      JSON.stringify({ clientId: defaultAccessId, clientSecret: defaultAccessSecret }),
    );
    vault.set(CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY, defaultWorkerOp);
    vault.set(CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY, defaultWorkerClient);

    const envStore: Record<string, string | undefined> = {
      CLOUDFLARE_API_TOKEN: envApi,
      [CLOUDFLARE_TUNNEL_TOKEN_KEY]: envGvTunnel,
      CLOUDFLARE_TUNNEL_TOKEN: envCfTunnel,
      CF_ACCESS_CLIENT_ID: envAccessId,
      CF_ACCESS_CLIENT_SECRET: envAccessSecret,
    };

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      env: envStore,
      allowEnvFallback: true,
      fetchImpl: async () =>
        Response.json(
          {
            success: false,
            errors: [
              {
                code: 9109,
                message: [
                  `dt=${defaultTunnel}`,
                  `daid=${defaultAccessId}`,
                  `dasec=${defaultAccessSecret}`,
                  `dwop=${defaultWorkerOp}`,
                  `dwcli=${defaultWorkerClient}`,
                  `et1=${envGvTunnel}`,
                  `et2=${envCfTunnel}`,
                  `eaid=${envAccessId}`,
                  `easec=${envAccessSecret}`,
                ].join(' '),
              },
            ],
          },
          { status: 403 },
        ),
    });

    mgr.state.updateConfig({
      accountId: 'acc_shadow',
      apiTokenRef: formatVaultSecretRef('CLOUDFLARE_CUSTOM_API'),
      tunnelTokenRef: formatVaultSecretRef('CLOUDFLARE_CUSTOM_TUNNEL'),
      accessServiceTokenRef: formatVaultSecretRef('CLOUDFLARE_CUSTOM_ACCESS'),
      workerTokenRef: formatVaultSecretRef('CLOUDFLARE_CUSTOM_WOP'),
      workerClientTokenRef: formatVaultSecretRef('CLOUDFLARE_CUSTOM_WCLI'),
    });

    // 1. With allowEnvFallback: true -> EVERY custom vault, shadowed default vault, and env secret MUST be collected
    const allCollected = await collectExtraCloudflareSecrets({
      secretStore: vault,
      env: envStore,
      allowEnvFallback: true,
      readConfig: () => mgr.state.readConfig(),
    });
    for (const secret of [
      customApi,
      customTunnel,
      customAccessId,
      customAccessSecret,
      customWorkerOp,
      customWorkerClient,
      defaultOp,
      defaultApi,
      defaultTunnel,
      defaultAccessId,
      defaultAccessSecret,
      defaultWorkerOp,
      defaultWorkerClient,
      envApi,
      envGvTunnel,
      envCfTunnel,
      envAccessId,
      envAccessSecret,
    ]) {
      expect(allCollected).toContain(secret);
    }

    // 2. End-to-end error redaction via CloudflareControlPlaneManager.validate() redacts all shadowed secrets
    try {
      await mgr.validate({ accountId: 'acc_shadow' });
      throw new Error('Expected validate() to throw on HTTP 403');
    } catch (err) {
      expect(err).toBeInstanceOf(CloudflareControlPlaneError);
      const msg = (err as Error).message;
      for (const secret of [
        defaultTunnel,
        defaultAccessId,
        defaultAccessSecret,
        defaultWorkerOp,
        defaultWorkerClient,
        envGvTunnel,
        envCfTunnel,
        envAccessId,
        envAccessSecret,
      ]) {
        expect(msg).not.toContain(secret);
      }
    }

    // 3. Unparseable raw value in CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY and custom access ref MUST also be collected
    const rawAccessSecret = ['cf', 'r9', 'raw', 'unparseable', '4001'].join('_');
    const rawCustomAccessSecret = ['cf', 'r9', 'raw', 'custom', '4002'].join('_');
    vault.set(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY, rawAccessSecret);
    vault.set('CLOUDFLARE_CUSTOM_ACCESS', rawCustomAccessSecret);
    const withRawAccess = await collectExtraCloudflareSecrets({
      secretStore: vault,
      env: { CF_ACCESS_CLIENT_SECRET: envAccessSecret },
      allowEnvFallback: true,
      readConfig: () => mgr.state.readConfig(),
    });
    expect(withRawAccess).toContain(rawAccessSecret);
    expect(withRawAccess).toContain(rawCustomAccessSecret);
    // Partial Access env (only CF_ACCESS_CLIENT_SECRET without CF_ACCESS_CLIENT_ID) is still collected
    expect(withRawAccess).toContain(envAccessSecret);

    // 4. Inverse check: allowEnvFallback: false collects vault secrets but excludes ALL ambient env secrets
    const noEnvCollected = await collectExtraCloudflareSecrets({
      secretStore: vault,
      env: envStore,
      allowEnvFallback: false,
      readConfig: () => mgr.state.readConfig(),
    });
    expect(noEnvCollected).toContain(defaultTunnel);
    expect(noEnvCollected).toContain(defaultWorkerOp);
    expect(noEnvCollected).toContain(defaultWorkerClient);
    expect(noEnvCollected).toContain(rawAccessSecret);
    for (const envSecret of [envApi, envGvTunnel, envCfTunnel, envAccessId, envAccessSecret]) {
      expect(noEnvCollected).not.toContain(envSecret);
    }

    await mgr.dispose();
    db.close();
  });

  test('CloudflareTunnelConnector auto-restart handles launch rejections cleanly & start() with empty credentials stops live child', async () => {
    const workRoot = mkdtempSync(join(tmpdir(), 'gv-cf-r9-p32-'));
    const failBin = join(workRoot, 'cloudflared-fail');
    const slowBin = join(workRoot, 'cloudflared-slow');
    writeImmediateFailCloudflaredStub(failBin);
    writeSlowTermCloudflaredStub(slowBin);

    const restartTok = ['cf', 'r9', 'restart', 'tok', '5001'].join('_');
    const liveTok1 = ['cf', 'r9', 'live', 'tok1', '5002'].join('_');
    const liveTok2 = ['cf', 'r9', 'live', 'tok2', '5003'].join('_');

    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      // (A) Auto-restart launch() rejection MUST be caught, redact token, clean dirs, and transition to 'failed'
      const fake = createFakeTimers();
      let probeCalls = 0;
      const restartConnector = new CloudflareTunnelConnector({
        binary: failBin,
        tokenDelivery: 'auto',
        sandboxPolicy: 'host',
        autoRestart: true,
        timers: fake.timers,
        supportsTokenFile: async () => {
          probeCalls += 1;
          if (probeCalls === 1) return true;
          throw new Error(`token-file probe exploded with secret=${restartTok}`);
        },
      });

      await restartConnector.start({ tunnelId: 'tun-r9-restart', token: restartTok });
      const settledFail = await restartConnector.waitUntilSettled(5_000);
      expect(settledFail.state).toBe('failed');
      expect(fake.activeCount()).toBe(1);
      expect(fake.scheduled[0]?.delayMs).toBe(1_000);

      // Trigger the scheduled auto-restart synchronously (zero wall-clock sleep)
      expect(fake.fireAllActive()).toBe(1);
      await flushMicrotasks(12);

      expect(unhandled).toEqual([]);
      const afterRestartFail = restartConnector.status();
      expect(afterRestartFail.state).toBe('failed');
      expect(afterRestartFail.tunnelId).toBe('tun-r9-restart');
      expect(afterRestartFail.detail).toContain('cloudflared restart failed:');
      expect(afterRestartFail.detail).not.toContain(restartTok);
      const lastWorkDir = restartConnector.getLastWorkingDir();
      if (lastWorkDir) {
        expect(existsSync(lastWorkDir)).toBe(false);
      }
      await restartConnector.dispose();

      // (B) start() with empty tunnelId or empty token MUST stop any live child and clean up token/work paths
      const liveConnector = new CloudflareTunnelConnector({
        binary: slowBin,
        tokenDelivery: 'token-file',
        sandboxPolicy: 'host',
        autoRestart: false,
        stopGraceMs: 80,
      });

      await liveConnector.start({ tunnelId: 'tun-r9-live1', token: liveTok1 });
      const conn1 = await liveConnector.waitUntilSettled(5_000);
      expect(conn1.state).toBe('connected');
      const pid1 = conn1.pid;
      expect(typeof pid1).toBe('number');

      const argv1 = liveConnector.getLastSpawnedArgv();
      const tokFile1 = argv1[argv1.indexOf('--token-file') + 1] ?? '';
      const tokDir1 = dirname(tokFile1);
      const workDir1 = liveConnector.getLastWorkingDir() ?? '';
      expect(existsSync(tokFile1)).toBe(true);
      expect(existsSync(workDir1)).toBe(true);

      const clearedStatus = await liveConnector.start({ tunnelId: '', token: '' });
      expect(clearedStatus.state).toBe('not-configured');
      expect(clearedStatus.pid).toBeUndefined();
      expect(clearedStatus.tunnelId).toBeUndefined();
      expect(existsSync(tokFile1)).toBe(false);
      expect(existsSync(tokDir1)).toBe(false);
      expect(existsSync(workDir1)).toBe(false);
      if (typeof pid1 === 'number') {
        expect(() => process.kill(pid1, 0)).toThrow();
      }

      // (C) Race symmetry: start() with empty credentials superseded mid-teardown by a valid start()
      //     MUST NOT overwrite the newer valid start's status with 'not-configured'!
      await liveConnector.start({ tunnelId: 'tun-r9-race1', token: liveTok1 });
      expect((await liveConnector.waitUntilSettled(5_000)).state).toBe('connected');

      const emptyRace = liveConnector.start({ tunnelId: 'tun-r9-race1', token: '' });
      await liveConnector.start({ tunnelId: 'tun-r9-race2', token: liveTok2 });
      const conn2 = await liveConnector.waitUntilSettled(5_000);
      expect(conn2.state).toBe('connected');
      expect(conn2.tunnelId).toBe('tun-r9-race2');
      await emptyRace;
      expect(liveConnector.status().state).toBe('connected');
      expect(liveConnector.status().tunnelId).toBe('tun-r9-race2');
      const argv2 = liveConnector.getLastSpawnedArgv();
      const tokFile2 = argv2[argv2.indexOf('--token-file') + 1] ?? '';
      expect(existsSync(tokFile2)).toBe(true);

      await liveConnector.dispose();

      // (D) Sibling check: concurrent createCloudflareModule().dispose() awaits in-flight teardown
      const svc = new CloudflareService(fetch, {}, {
        db: new Database(':memory:'),
        connectorOptions: {
          binary: slowBin,
          tokenDelivery: 'token-file',
          sandboxPolicy: 'host',
          autoRestart: false,
          stopGraceMs: 80,
        },
      });
      const mod = createCloudflareModule(svc);
      await svc.manager.startConnector({ tunnelId: 'tun-r9-mod', token: liveTok1 });
      const modConn = await svc.manager.connector.waitUntilSettled(5_000);
      expect(modConn.state).toBe('connected');
      const modPid = modConn.pid;
      const modArgv = svc.manager.connector.getLastSpawnedArgv();
      const modTokFile = modArgv[modArgv.indexOf('--token-file') + 1] ?? '';
      expect(existsSync(modTokFile)).toBe(true);

      const d1 = mod.dispose?.();
      const d2 = mod.dispose?.();
      await d2;
      // Even awaiting the second concurrent dispose() first MUST wait until teardown finished!
      expect(existsSync(modTokFile)).toBe(false);
      if (typeof modPid === 'number') {
        expect(() => process.kill(modPid, 0)).toThrow();
      }
      await d1;
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
      rmSync(workRoot, { recursive: true, force: true });
    }
  });
});
