import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_API_TOKEN_KEY,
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

function createDeferred(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
} {
  let resolveFn!: () => void;
  const promise = new Promise<void>((res) => {
    resolveFn = res;
  });
  return { promise, resolve: resolveFn };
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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('mod-cloudflare R10 burn-down regressions', () => {
  test('[P2-1] validateExplicitWorkingDir enforces custody, symlink, ownership/mode, shared-temp, and HOME-ancestor checks under both contain and host', async () => {
    const workRoot = mkdtempSync(join(tmpdir(), 'gv-cf-r10-p21-'));
    try {
      const homeParent = join(workRoot, 'home-parent');
      const fakeHome = join(homeParent, 'alice');
      const safeInsideHome = join(fakeHome, 'safe-subdir');
      const safeOutsideHome = join(workRoot, 'safe-cwd');
      const safeReadOnlyGroup = join(workRoot, 'safe-755');
      const realTarget = join(workRoot, 'symlink-target');
      const symlinkDir = join(workRoot, 'symlink-cwd');
      const regularFile = join(workRoot, 'not-a-dir');
      const groupWritable = join(workRoot, 'group-writable');
      const worldWritable = join(workRoot, 'world-writable');
      const gwParent = join(workRoot, 'gw-parent');
      const childUnderGwParent = join(gwParent, 'private-child');

      mkdirSync(safeInsideHome, { recursive: true, mode: 0o700 });
      chmodSync(homeParent, 0o700);
      chmodSync(fakeHome, 0o700);
      chmodSync(safeInsideHome, 0o700);

      mkdirSync(safeOutsideHome, { mode: 0o700 });
      chmodSync(safeOutsideHome, 0o700);

      mkdirSync(safeReadOnlyGroup, { mode: 0o755 });
      chmodSync(safeReadOnlyGroup, 0o755);

      mkdirSync(realTarget, { mode: 0o700 });
      chmodSync(realTarget, 0o700);
      symlinkSync(realTarget, symlinkDir);

      writeFileSync(regularFile, 'plain file', 'utf8');

      mkdirSync(groupWritable, { mode: 0o770 });
      chmodSync(groupWritable, 0o770);

      mkdirSync(worldWritable, { mode: 0o777 });
      chmodSync(worldWritable, 0o777);

      mkdirSync(childUnderGwParent, { recursive: true, mode: 0o700 });
      chmodSync(gwParent, 0o777);
      chmodSync(childUnderGwParent, 0o700);

      const baseEnv: Record<string, string | undefined> = {
        ...process.env,
        HOME: fakeHome,
      };

      const rejectedCandidates: string[] = [
        symlinkDir,
        regularFile,
        groupWritable,
        worldWritable,
        childUnderGwParent,
        homeParent,
        fakeHome,
        '/var/tmp',
        '/dev/shm',
        '/tmp',
      ];

      for (const policy of ['contain', 'host'] as const) {
        for (const badCwd of rejectedCandidates) {
          const connector = new CloudflareTunnelConnector({
            cwd: badCwd,
            baseEnv,
            sandboxPolicy: policy,
            autoRestart: false,
          });
          const resolved = connector.resolveWorkingDir();
          expect(basename(resolved)).toMatch(/^gv-cf-cwd-/);
          expect(resolved).not.toBe(resolve(badCwd));
          expect(resolved).not.toBe(resolve(realTarget));
          const st = lstatSync(resolved);
          expect(st.isDirectory()).toBe(true);
          expect(st.isSymbolicLink()).toBe(false);
          if (process.platform !== 'win32') {
            expect(st.mode & 0o077).toBe(0);
          }
          await connector.dispose();
          expect(existsSync(resolved)).toBe(false);
        }

        // Inverse/symmetry check: valid non-symlink, user-owned, non-group/world-writable
        // directories outside product homes and not HOME/ancestors are accepted verbatim
        for (const goodCwd of [safeOutsideHome, safeReadOnlyGroup, safeInsideHome]) {
          const connector = new CloudflareTunnelConnector({
            cwd: goodCwd,
            baseEnv,
            sandboxPolicy: policy,
            autoRestart: false,
          });
          const resolved = connector.resolveWorkingDir();
          expect(resolved).toBe(realpathSync(goodCwd));
          expect(basename(resolved)).not.toMatch(/^gv-cf-cwd-/);
          await connector.dispose();
          expect(existsSync(goodCwd)).toBe(true);
        }
      }

      // Untrusted directories must never be chmod'd in place
      if (process.platform !== 'win32') {
        expect(lstatSync(groupWritable).mode & 0o020).not.toBe(0);
        expect(lstatSync(worldWritable).mode & 0o022).not.toBe(0);
        expect(lstatSync(gwParent).mode & 0o022).not.toBe(0);
      }
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
  });

  test('[P2-3] createCloudflareModule refuses post-dispose RPCs & tools without resurrecting a service, resets on re-setup, and chains overlapping dispose()', async () => {
    let fetchCalls = 0;
    let findBinaryCalls = 0;

    const mod = createCloudflareModule(undefined, {
      managerOptions: {
        env: { CLOUDFLARE_API_TOKEN: ['cf', 'r10', 'mod', 'tok', '1111'].join('_') },
        fetchImpl: async () => {
          fetchCalls += 1;
          return Response.json({ success: true, result: [] });
        },
        connectorOptions: {
          findBinary: () => {
            findBinaryCalls += 1;
            return null;
          },
        },
      },
    });

    const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>();
    const toolHandlers = new Map<string, (input: unknown) => Promise<unknown>>();
    const makeCtx = (): Parameters<typeof mod.setup>[0] =>
      ({
        registerRpc: (def: { method: string; handler: (input: unknown) => Promise<unknown> }) => {
          rpcHandlers.set(def.method, def.handler);
        },
        registerTool: (def: { name: string; execute: (input: unknown) => Promise<unknown> }) => {
          toolHandlers.set(def.name, def.execute);
        },
        registerCommand: () => undefined,
        registerHook: () => undefined,
        registerEventType: () => undefined,
      }) as unknown as Parameters<typeof mod.setup>[0];

    // (A) Dispose BEFORE any RPC was ever invoked -> post-dispose RPCs MUST NOT lazily instantiate a service!
    await mod.setup(makeCtx());
    await mod.dispose?.();

    const statusRpc = rpcHandlers.get('cloudflare.status')!;
    const startConnRpc = rpcHandlers.get('cloudflare.connector.start')!;
    const listTunnelsRpc = rpcHandlers.get('cloudflare.tunnels.list')!;
    const tunnelsTool = toolHandlers.get('cloudflare_tunnels')!;

    for (const fn of [
      () => statusRpc({}),
      () => startConnRpc({ tunnelId: 'tun_dead', token: ['cf', 'r10', 'dead', 'tok'].join('_') }),
      () => listTunnelsRpc({ accountId: 'acc_dead' }),
      () => tunnelsTool({ accountId: 'acc_dead' }),
    ]) {
      await expect(fn()).rejects.toMatchObject({
        code: 'CLOUDFLARE_MANAGER_DISPOSED',
        status: 409,
      });
    }
    expect(fetchCalls).toBe(0);
    expect(findBinaryCalls).toBe(0);

    // (B) Inverse check: re-calling setup() resets disposed=false so RPCs work again,
    //     and a subsequent dispose() again rejects post-dispose RPCs without resurrecting a service
    await mod.setup(makeCtx());
    const liveStatus = (await statusRpc({})) as { enabled: boolean };
    expect(liveStatus.enabled).toBe(false);
    await mod.dispose?.();

    await expect(statusRpc({})).rejects.toBeInstanceOf(CloudflareControlPlaneError);
    await expect(statusRpc({})).rejects.toMatchObject({
      code: 'CLOUDFLARE_MANAGER_DISPOSED',
      status: 409,
    });
    await expect(
      startConnRpc({ tunnelId: 'tun_after_dispose', token: ['cf', 'r10', 'after', 'tok'].join('_') }),
    ).rejects.toMatchObject({
      code: 'CLOUDFLARE_MANAGER_DISPOSED',
      status: 409,
    });
    expect(fetchCalls).toBe(0);
    expect(findBinaryCalls).toBe(0);

    // (C) Overlapping dispose() chains with in-flight pendingDispose without overwriting/dropping it!
    const gate1 = createDeferred();
    const svc1 = new CloudflareService(fetch, {}, { db: new Database(':memory:') });
    const origDispose1 = svc1.dispose.bind(svc1);
    let svc1DisposeFinished = false;
    svc1.dispose = async () => {
      await gate1.promise;
      await origDispose1();
      svc1DisposeFinished = true;
    };

    const chainMod = createCloudflareModule(svc1, {
      managerOptions: {
        db: new Database(':memory:'),
      },
    });
    const chainRpcs = new Map<string, (input: unknown) => Promise<unknown>>();
    const chainCtx = {
      registerRpc: (def: { method: string; handler: (input: unknown) => Promise<unknown> }) => {
        chainRpcs.set(def.method, def.handler);
      },
      registerTool: () => undefined,
      registerCommand: () => undefined,
      registerHook: () => undefined,
      registerEventType: () => undefined,
    } as unknown as Parameters<typeof chainMod.setup>[0];

    await chainMod.setup(chainCtx);
    // Start first dispose (suspended on gate1)
    let disp1Done = false;
    const disp1 = Promise.resolve(chainMod.dispose?.()).then(() => {
      disp1Done = true;
    });
    await flushMicrotasks();
    expect(disp1Done).toBe(false);

    // Re-setup and lazily materialize a second service while disp1 is STILL pending
    await chainMod.setup(chainCtx);
    await chainRpcs.get('cloudflare.status')!({});

    // Second and third dispose() MUST wait for BOTH gate1 (svc1) AND svc2!
    let disp2Done = false;
    let disp3Done = false;
    const disp2 = Promise.resolve(chainMod.dispose?.()).then(() => {
      disp2Done = true;
    });
    const disp3 = Promise.resolve(chainMod.dispose?.()).then(() => {
      disp3Done = true;
    });
    await flushMicrotasks();
    expect(svc1DisposeFinished).toBe(false);
    expect(disp1Done).toBe(false);
    expect(disp2Done).toBe(false);
    expect(disp3Done).toBe(false);

    gate1.resolve();
    await Promise.all([disp1, disp2, disp3]);
    expect(svc1DisposeFinished).toBe(true);
    expect(disp1Done).toBe(true);
    expect(disp2Done).toBe(true);
    expect(disp3Done).toBe(true);
  });

  test('[P2-4] CloudflareTunnelConnector.stopInternal(false) always awaits activeTeardowns before returning not-configured or launching replacement child', async () => {
    const workRoot = mkdtempSync(join(tmpdir(), 'gv-cf-r10-p24-'));
    const stubBin = join(workRoot, 'cloudflared-slow-term');
    writeSlowTermCloudflaredStub(stubBin);

    const tok1 = ['cf', 'r10', 'p24', 'tok1', '1111'].join('_');
    const tok2 = ['cf', 'r10', 'p24', 'tok2', '2222'].join('_');
    const tok3 = ['cf', 'r10', 'p24', 'tok3', '3333'].join('_');

    try {
      // (A) stop() in flight + start({ tunnelId: '', token: '' }) MUST wait for Child 1 exit & cleanup
      //     BEFORE returning 'not-configured'!
      const connA = new CloudflareTunnelConnector({
        binary: stubBin,
        tokenDelivery: 'token-file',
        sandboxPolicy: 'host',
        autoRestart: false,
        stopGraceMs: 120,
      });

      await connA.start({ tunnelId: 'tun-p24-a1', token: tok1 });
      const settledA1 = await connA.waitUntilSettled(5_000);
      expect(settledA1.state).toBe('connected');
      const pidA1 = settledA1.pid!;
      const argvA1 = connA.getLastSpawnedArgv();
      const tokFileA1 = argvA1[argvA1.indexOf('--token-file') + 1] ?? '';
      const tokDirA1 = dirname(tokFileA1);
      const workDirA1 = connA.getLastWorkingDir() ?? '';
      expect(isPidAlive(pidA1)).toBe(true);
      expect(existsSync(tokFileA1)).toBe(true);
      expect(existsSync(workDirA1)).toBe(true);

      // Start stop() (does NOT resolve immediately because stub traps SIGTERM for 120ms)
      const stopAPromise = connA.stop();
      // Immediately call start() with empty credentials while stop() is still awaiting Child 1 exit!
      const clearedStatus = await connA.start({ tunnelId: '', token: '' });

      // By the time start('', '') returns, Child 1 MUST already be dead and its files deleted!
      expect(clearedStatus.state).toBe('not-configured');
      expect(isPidAlive(pidA1)).toBe(false);
      expect(existsSync(tokFileA1)).toBe(false);
      expect(existsSync(tokDirA1)).toBe(false);
      expect(existsSync(workDirA1)).toBe(false);

      await stopAPromise;
      expect(connA.status().state).toBe('not-configured');
      await connA.dispose();

      // (B) stop() in flight + valid replacement start() MUST wait until Child 1 is dead AND its
      //     token/work files are deleted BEFORE Child 2 even begins launching!
      const observedBeforeLaunch2: {
        child1Alive: boolean | null;
        tok1Exists: boolean | null;
        work1Exists: boolean | null;
      } = {
        child1Alive: null,
        tok1Exists: null,
        work1Exists: null,
      };
      let pidB1 = -1;
      let tokFileB1 = '';
      let workDirB1 = '';
      let probeCount = 0;

      const connB = new CloudflareTunnelConnector({
        binary: stubBin,
        tokenDelivery: 'auto',
        sandboxPolicy: 'host',
        autoRestart: false,
        stopGraceMs: 120,
        supportsTokenFile: () => {
          probeCount += 1;
          if (probeCount === 2) {
            observedBeforeLaunch2.child1Alive = isPidAlive(pidB1);
            observedBeforeLaunch2.tok1Exists = existsSync(tokFileB1);
            observedBeforeLaunch2.work1Exists = existsSync(workDirB1);
          }
          return true;
        },
      });

      await connB.start({ tunnelId: 'tun-p24-b1', token: tok2 });
      const settledB1 = await connB.waitUntilSettled(5_000);
      expect(settledB1.state).toBe('connected');
      pidB1 = settledB1.pid!;
      const argvB1 = connB.getLastSpawnedArgv();
      tokFileB1 = argvB1[argvB1.indexOf('--token-file') + 1] ?? '';
      workDirB1 = connB.getLastWorkingDir() ?? '';
      expect(isPidAlive(pidB1)).toBe(true);
      expect(existsSync(tokFileB1)).toBe(true);
      expect(existsSync(workDirB1)).toBe(true);

      // Start stop() on Child 1, then immediately launch replacement Child 2
      const stopBPromise = connB.stop();
      await connB.start({ tunnelId: 'tun-p24-b2', token: tok3 });
      const settledB2 = await connB.waitUntilSettled(5_000);

      // Child 1 was GUARANTEED dead & cleaned up BEFORE Child 2 launched!
      expect(probeCount).toBe(2);
      expect(observedBeforeLaunch2.child1Alive).toBe(false);
      expect(observedBeforeLaunch2.tok1Exists).toBe(false);
      expect(observedBeforeLaunch2.work1Exists).toBe(false);

      // Generation fencing still preserves Child 2's connected status & live token file
      await stopBPromise;
      expect(settledB2.state).toBe('connected');
      expect(settledB2.tunnelId).toBe('tun-p24-b2');
      expect(connB.status().state).toBe('connected');
      expect(connB.status().tunnelId).toBe('tun-p24-b2');
      const argvB2 = connB.getLastSpawnedArgv();
      const tokFileB2 = argvB2[argvB2.indexOf('--token-file') + 1] ?? '';
      expect(existsSync(tokFileB2)).toBe(true);

      await connB.dispose();
      expect(existsSync(tokFileB2)).toBe(false);
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
  });

  test('[P3-1] bootstrapToken clients, createOperationalToken catch/revoke warnings, disable warnings, and provisionInner catch redact all vault/env + bootstrap secrets', async () => {
    const bootstrapSecret = ['cf', 'r10', 'boot', 'secret', '1001'].join('_');
    const vaultApiSecret = ['cf', 'r10', 'vapi', 'secret', '1002'].join('_');
    const vaultOpSecret = ['cf', 'r10', 'vop', 'secret', '1003'].join('_');
    const vaultTunnelSecret = ['cf', 'r10', 'vtun', 'secret', '1004'].join('_');
    const vaultAccessId = ['cf', 'r10', 'vaccid', 'secret', '1005'].join('_');
    const vaultAccessSecret = ['cf', 'r10', 'vaccsec', 'secret', '1006'].join('_');
    const envTunnelSecret = ['cf', 'r10', 'etun', 'secret', '1007'].join('_');
    const mintedOpSecret = ['cf', 'r10', 'minted', 'op', '1008'].join('_');
    const mintedTunnelSecret = ['cf', 'r10', 'minted', 'tun', '1009'].join('_');

    const seedVault = (vault: ReturnType<typeof createInMemoryVault>): void => {
      vault.set(CLOUDFLARE_API_TOKEN_KEY, vaultApiSecret);
      vault.set(CLOUDFLARE_OPERATIONAL_TOKEN_KEY, vaultOpSecret);
      vault.set(CLOUDFLARE_TUNNEL_TOKEN_KEY, vaultTunnelSecret);
      vault.set(
        CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
        JSON.stringify({ clientId: vaultAccessId, clientSecret: vaultAccessSecret }),
      );
    };

    const envStore: Record<string, string | undefined> = {
      CLOUDFLARE_TUNNEL_TOKEN: envTunnelSecret,
    };

    const allAmbientSecrets = [
      bootstrapSecret,
      vaultApiSecret,
      vaultOpSecret,
      vaultTunnelSecret,
      vaultAccessId,
      vaultAccessSecret,
      envTunnelSecret,
    ];

    // (A) createOperationalToken({ bootstrapToken }) API failure redacts BOTH bootstrapToken AND all vault/env secrets
    {
      const db = new Database(':memory:');
      const vault = createInMemoryVault();
      seedVault(vault);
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
                  message: `echo ${allAmbientSecrets.join(' ')}`,
                },
              ],
            },
            { status: 403 },
          ),
      });

      let caught: unknown;
      try {
        await mgr.createOperationalToken({
          bootstrapToken: bootstrapSecret,
          accountId: 'acc_r10',
          components: { workers: false, queues: false, zeroTrustTunnel: true },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CloudflareControlPlaneError);
      const msg = (caught as Error).message;
      for (const secret of allAmbientSecrets) {
        expect(msg).not.toContain(secret);
      }
      await mgr.dispose();
      db.close();
    }

    // (B) createOperationalToken({ bootstrapToken }) catch block (vault set failure) redacts bootstrapToken, minted token, AND baseSecrets
    {
      const db = new Database(':memory:');
      const vault = createInMemoryVault();
      seedVault(vault);
      const throwingVault: CloudflareSecretStorePort = {
        get: (key) => vault.get(key),
        set: (_key, _value) => {
          throw new Error(`vault write failed: ${[...allAmbientSecrets, mintedOpSecret].join(' ')}`);
        },
        delete: (key) => vault.delete!(key),
        has: (key) => vault.has!(key),
      };

      const mgr = new CloudflareControlPlaneManager({
        db,
        secretStore: throwingVault,
        env: envStore,
        allowEnvFallback: true,
        fetchImpl: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
          const method = (init?.method ?? 'GET').toUpperCase();
          const path = url.pathname.replace('/client/v4', '');
          if (method === 'GET' && path === '/accounts') {
            return Response.json({ success: true, result: [{ id: 'acc_r10', name: 'R10' }] });
          }
          if (method === 'GET' && path === '/user/tokens/permission_groups') {
            return Response.json({
              success: true,
              result: [{ id: 'pg_tun', name: 'Cloudflare Tunnel Write', scopes: ['com.cloudflare.api.account'] }],
            });
          }
          if (method === 'POST' && path === '/user/tokens') {
            const body = JSON.parse(String(init?.body ?? '{}')) as { name?: string; policies?: unknown[] };
            return Response.json({
              success: true,
              result: {
                id: 'tok_new_r10',
                name: body.name ?? 'op-r10',
                status: 'active',
                value: mintedOpSecret,
                policies: body.policies ?? [],
              },
            });
          }
          if (method === 'DELETE' && path === '/user/tokens/tok_new_r10') {
            return Response.json({ success: true, result: { id: 'tok_new_r10' } });
          }
          return Response.json({ success: true, result: {} });
        },
      });

      let caught: unknown;
      try {
        await mgr.createOperationalToken({
          bootstrapToken: bootstrapSecret,
          accountId: 'acc_r10',
          components: { workers: false, queues: false, zeroTrustTunnel: true },
          reuse: false,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const msg = (caught as Error).message;
      for (const secret of [...allAmbientSecrets, mintedOpSecret]) {
        expect(msg).not.toContain(secret);
      }
      await mgr.dispose();
      db.close();
    }

    // (C) createOperationalToken({ bootstrapToken }) previous-token revoke warning redacts bootstrapToken, minted token, AND baseSecrets
    {
      const db = new Database(':memory:');
      const vault = createInMemoryVault();
      seedVault(vault);
      const mgr = new CloudflareControlPlaneManager({
        db,
        secretStore: vault,
        env: envStore,
        allowEnvFallback: true,
        fetchImpl: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
          const method = (init?.method ?? 'GET').toUpperCase();
          const path = url.pathname.replace('/client/v4', '');
          if (method === 'GET' && path === '/accounts') {
            return Response.json({ success: true, result: [{ id: 'acc_r10', name: 'R10' }] });
          }
          if (method === 'GET' && path === '/user/tokens/permission_groups') {
            return Response.json({
              success: true,
              result: [{ id: 'pg_tun', name: 'Cloudflare Tunnel Write', scopes: ['com.cloudflare.api.account'] }],
            });
          }
          if (method === 'POST' && path === '/user/tokens') {
            const body = JSON.parse(String(init?.body ?? '{}')) as { name?: string; policies?: unknown[] };
            return Response.json({
              success: true,
              result: {
                id: 'tok_new_r10_rev',
                name: body.name ?? 'op-r10',
                status: 'active',
                value: mintedOpSecret,
                policies: body.policies ?? [],
              },
            });
          }
          if (method === 'DELETE' && path === '/user/tokens/tok_prev_r10') {
            return Response.json(
              {
                success: false,
                errors: [{ code: 9109, message: `revoke boom ${[...allAmbientSecrets, mintedOpSecret].join(' ')}` }],
              },
              { status: 500 },
            );
          }
          return Response.json({ success: true, result: {} });
        },
      });
      mgr.operationalTokens.writeRecord({
        version: 1,
        accountId: 'acc_r10',
        tokenId: 'tok_prev_r10',
        tokenName: 'prev',
        apiTokenRef: formatVaultSecretRef(CLOUDFLARE_OPERATIONAL_TOKEN_KEY),
        signature: 'old-sig',
        createdAt: Date.now(),
      });

      const res = await mgr.createOperationalToken({
        bootstrapToken: bootstrapSecret,
        accountId: 'acc_r10',
        components: { workers: false, queues: false, zeroTrustTunnel: true },
        reuse: false,
      });
      expect(res.warnings.length).toBe(1);
      for (const secret of [...allAmbientSecrets, mintedOpSecret]) {
        expect(res.warnings[0]).not.toContain(secret);
      }
      await mgr.dispose();
      db.close();
    }

    // (D) disable({ revokeOperationalToken: true, bootstrapToken }) redacts BOTH bootstrapToken AND vault/env secrets on failure
    {
      const db = new Database(':memory:');
      const vault = createInMemoryVault();
      seedVault(vault);
      const mgr = new CloudflareControlPlaneManager({
        db,
        secretStore: vault,
        env: envStore,
        allowEnvFallback: true,
        fetchImpl: async () =>
          Response.json(
            {
              success: false,
              errors: [{ code: 9109, message: `disable revoke leak ${allAmbientSecrets.join(' ')}` }],
            },
            { status: 500 },
          ),
      });
      mgr.state.updateConfig({ accountId: 'acc_r10', enabled: true });
      mgr.operationalTokens.writeRecord({
        version: 1,
        accountId: 'acc_r10',
        tokenId: 'tok_dis_r10',
        tokenName: 'dis-op',
        apiTokenRef: formatVaultSecretRef(CLOUDFLARE_OPERATIONAL_TOKEN_KEY),
        signature: 'sig-dis',
        createdAt: Date.now(),
      });

      const dis = await mgr.disable({
        accountId: 'acc_r10',
        bootstrapToken: bootstrapSecret,
        revokeOperationalToken: true,
      });
      const revStep = dis.steps.find((s) => s.name === 'revoke-operational-token');
      expect(revStep?.status).toBe('warning');
      for (const secret of allAmbientSecrets) {
        expect(revStep?.message).not.toContain(secret);
      }
      await mgr.dispose();
      db.close();
    }

    // (E) provisionInner() catch block redacts baseSecrets (vault/env secrets) + dynamicSecrets (minted tunnel token)
    //     even when input.apiToken was NOT passed inline, for BOTH rollbackOnFailure: true and false!
    for (const rollbackOnFailure of [true, false]) {
      const db = new Database(':memory:');
      const vault = createInMemoryVault();
      seedVault(vault);
      const throwingVault: CloudflareSecretStorePort = {
        get: (key) => vault.get(key),
        set: () => {
          throw new Error(
            `vault error echoing base=${vaultApiSecret} op=${vaultOpSecret} tun=${vaultTunnelSecret} acc=${vaultAccessSecret} env=${envTunnelSecret} minted=${mintedTunnelSecret}`,
          );
        },
        delete: (key) => vault.delete!(key),
        has: (key) => vault.has!(key),
      };

      const mgr = new CloudflareControlPlaneManager({
        db,
        secretStore: throwingVault,
        env: envStore,
        allowEnvFallback: true,
        fetchImpl: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
          const method = (init?.method ?? 'GET').toUpperCase();
          const path = url.pathname.replace('/client/v4', '');
          if (method === 'GET' && path === '/accounts') {
            return Response.json({ success: true, result: [{ id: 'acc_r10', name: 'R10' }] });
          }
          if (method === 'GET' && path === '/accounts/acc_r10/cfd_tunnel') {
            return Response.json({ success: true, result: [] });
          }
          if (method === 'POST' && path === '/accounts/acc_r10/cfd_tunnel') {
            return Response.json({ success: true, result: { id: 'tun_r10', name: 'goodvibes-daemon', status: 'inactive' } });
          }
          if (method === 'GET' && path === '/accounts/acc_r10/cfd_tunnel/tun_r10/token') {
            return Response.json({ success: true, result: mintedTunnelSecret });
          }
          if (method === 'DELETE' && path === '/accounts/acc_r10/cfd_tunnel/tun_r10') {
            return Response.json({ success: true, result: {} });
          }
          return Response.json({ success: true, result: [] });
        },
      });

      let caught: unknown;
      try {
        await mgr.provision({
          accountId: 'acc_r10',
          components: { zeroTrustTunnel: true, zeroTrustAccess: false, dns: false },
          rollbackOnFailure,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const msg = (caught as Error).message;
      for (const secret of [
        vaultApiSecret,
        vaultOpSecret,
        vaultTunnelSecret,
        vaultAccessSecret,
        envTunnelSecret,
        mintedTunnelSecret,
      ]) {
        expect(msg).not.toContain(secret);
      }
      await mgr.dispose();
      db.close();
    }
  });
});
