import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CloudflareApiClient,
  CloudflareControlPlaneError,
  CloudflareControlPlaneManager,
  CloudflareTunnelConnector,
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

function writeTokenAndPwdStub(stubBin: string, expectedToken: string, pwdOutFile?: string): void {
  writeFileSync(
    stubBin,
    [
      '#!/bin/sh',
      'if [ "$3" = "--help" ]; then',
      '  echo "   --token-file value  Read tunnel token from file"',
      '  exit 0',
      'fi',
      'TOKEN_FILE=""',
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = "--token-file" ]; then',
      '    shift',
      '    TOKEN_FILE="$1"',
      '  fi',
      '  shift',
      'done',
      'if [ -z "$TOKEN_FILE" ]; then',
      '  echo "ERR missing --token-file" >&2',
      '  exit 2',
      'fi',
      'VAL=$(cat "$TOKEN_FILE" 2>&1) || { echo "ERR cannot read token file: $VAL" >&2; exit 3; }',
      `if [ "$VAL" != "${expectedToken}" ]; then`,
      '  echo "ERR token mismatch" >&2',
      '  exit 4',
      'fi',
      ...(pwdOutFile ? [`pwd > "${pwdOutFile}"`] : []),
      'echo "INF Registered tunnel connection connIndex=0" >&2',
      'while true; do read _ || break; done',
    ].join('\n') + '\n',
    { mode: 0o755 },
  );
}

describe('mod-cloudflare', () => {
  test('enforces verifyHomeCustody + lstat ownership/0700 on tokenFileFolder for both contain and host, and allocates/cleans atomic ephemeral dir', async () => {
    const workRoot = mkdtempSync(join(tmpdir(), 'gv-cf-r3-p11-'));
    const stubBin = join(workRoot, 'cloudflared-stub');
    const expectedToken = ['cf', 'r3', 'custody', 'tok', '112233'].join('_');
    writeTokenAndPwdStub(stubBin, expectedToken);

    try {
      // 1. Symlink tokenFileFolder rejected under BOTH 'host' and 'contain'
      const realTarget = join(workRoot, 'real-target');
      mkdirSync(realTarget, { mode: 0o700 });
      const symlinkFolder = join(workRoot, 'symlink-tok-dir');
      symlinkSync(realTarget, symlinkFolder);

      for (const policy of ['host', 'contain'] as const) {
        const connector = new CloudflareTunnelConnector({
          binary: stubBin,
          cwd: workRoot,
          tokenFileFolder: symlinkFolder,
          tokenDelivery: 'token-file',
          sandboxPolicy: policy,
          autoRestart: false,
        });
        await connector.start({ tunnelId: `tun-sym-${policy}`, token: expectedToken });
        const settled = await connector.waitUntilSettled(5_000);
        expect(settled.state).toBe('connected');

        const argv = connector.getLastSpawnedArgv();
        const tokenFile = argv[argv.indexOf('--token-file') + 1] ?? '';
        expect(tokenFile).not.toBe('');
        expect(tokenFile.startsWith(symlinkFolder)).toBe(false);
        expect(tokenFile.startsWith(realTarget)).toBe(false);
        // Must never use predictable /tmp/goodvibes-cloudflare-tokens-<uid>
        expect(tokenFile).not.toContain('goodvibes-cloudflare-tokens-');

        if (tokenFile !== '/dev/stdin') {
          const ephemDir = dirname(tokenFile);
          expect(ephemDir).toContain('gv-cf-tok-');
          const st = lstatSync(ephemDir);
          expect(st.isDirectory()).toBe(true);
          expect(st.isSymbolicLink()).toBe(false);
          if (process.platform !== 'win32') {
            expect(st.mode & 0o077).toBe(0);
          }
          await connector.stop();
          expect(existsSync(tokenFile)).toBe(false);
          expect(existsSync(ephemDir)).toBe(false);
        } else {
          await connector.stop();
        }
      }

      // 2. World-writable (0o777) tokenFileFolder is refused BEFORE ensurePrivateDir (not chmod'd in place!)
      const worldWritableDir = join(workRoot, 'world-writable');
      mkdirSync(worldWritableDir, { mode: 0o777 });
      chmodSync(worldWritableDir, 0o777);

      const wwConnector = new CloudflareTunnelConnector({
        binary: stubBin,
        cwd: workRoot,
        tokenFileFolder: worldWritableDir,
        tokenDelivery: 'token-file',
        sandboxPolicy: 'host',
        autoRestart: false,
      });
      await wwConnector.start({ tunnelId: 'tun-ww', token: expectedToken });
      expect((await wwConnector.waitUntilSettled(5_000)).state).toBe('connected');
      const wwArgv = wwConnector.getLastSpawnedArgv();
      const wwTokenFile = wwArgv[wwArgv.indexOf('--token-file') + 1] ?? '';
      expect(wwTokenFile.startsWith(worldWritableDir)).toBe(false);
      // Verify we never mutated the untrusted directory's permissions
      if (process.platform !== 'win32') {
        expect(lstatSync(worldWritableDir).mode & 0o022).not.toBe(0);
      }
      await wwConnector.stop();

      // 3. Omitted tokenFileFolder with tokenDelivery='token-file' uses atomic ephemeral dir and removes it on dispose()
      const omitConnector = new CloudflareTunnelConnector({
        binary: stubBin,
        cwd: workRoot,
        tokenDelivery: 'token-file',
        sandboxPolicy: 'contain',
        autoRestart: false,
      });
      await omitConnector.start({ tunnelId: 'tun-omit', token: expectedToken });
      expect((await omitConnector.waitUntilSettled(5_000)).state).toBe('connected');
      const omitArgv = omitConnector.getLastSpawnedArgv();
      const omitTokenFile = omitArgv[omitArgv.indexOf('--token-file') + 1] ?? '';
      expect(omitTokenFile).toContain('gv-cf-tok-');
      const omitDir = dirname(omitTokenFile);
      expect(existsSync(omitDir)).toBe(true);
      await omitConnector.dispose();
      expect(existsSync(omitDir)).toBe(false);
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
  });

  test('resolveWorkingDir never exposes bare /tmp, tmpdir(), or process.cwd() and cleans up isolated 0700 gv-cf-cwd-* dir on stop', async () => {
    const workRoot = mkdtempSync(join(tmpdir(), 'gv-cf-r3-p12-'));
    const stubBin = join(workRoot, 'cloudflared-stub');
    const expectedToken = ['cf', 'r3', 'cwd', 'tok', '445566'].join('_');
    writeTokenAndPwdStub(stubBin, expectedToken);

    try {
      const bareTmp = resolve(tmpdir());
      const daemonCwd = resolve(process.cwd());
      const unsafeInputs: Array<string | undefined> = [
        undefined,
        '/tmp',
        bareTmp,
        join(homedir(), '.goodvibes'),
        '/',
      ];

      for (const inputCwd of unsafeInputs) {
        const connector = new CloudflareTunnelConnector({
          ...(inputCwd !== undefined ? { cwd: inputCwd } : {}),
          binary: stubBin,
          tokenDelivery: 'token-file',
          sandboxPolicy: 'contain',
          autoRestart: false,
        });

        const resolved = connector.resolveWorkingDir();
        expect(resolved).not.toBe('/tmp');
        expect(resolved).not.toBe('/private/tmp');
        expect(resolved).not.toBe(bareTmp);
        expect(resolved).not.toBe(daemonCwd);
        expect(resolved).toContain('gv-cf-cwd-');
        expect(existsSync(resolved)).toBe(true);
        const st = lstatSync(resolved);
        expect(st.isDirectory()).toBe(true);
        expect(st.isSymbolicLink()).toBe(false);
        if (process.platform !== 'win32') {
          expect(st.mode & 0o077).toBe(0);
        }

        // Launch with omitted/unsafe cwd -> start() cleans up any prior ephemeral cwd and allocates a fresh isolated cwd, then stop() removes it
        await connector.start({ tunnelId: 'tun-cwd', token: expectedToken });
        expect((await connector.waitUntilSettled(5_000)).state).toBe('connected');
        const launchedCwd = connector.getLastWorkingDir() ?? '';
        expect(launchedCwd).toContain('gv-cf-cwd-');
        expect(launchedCwd).not.toBe('/tmp');
        expect(launchedCwd).not.toBe(bareTmp);
        expect(launchedCwd).not.toBe(daemonCwd);
        expect(existsSync(launchedCwd)).toBe(true);
        if (launchedCwd !== resolved) {
          expect(existsSync(resolved)).toBe(false);
        }
        await connector.stop();
        expect(existsSync(launchedCwd)).toBe(false);
      }
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
  });

  test('createOperationalToken with persistConfig=false still updates operationalTokens record when vault secret is written', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    const revokedIds: string[] = [];
    let createCount = 0;

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname === '/client/v4/accounts' && method === 'GET') {
          return new Response(JSON.stringify({ success: true, result: [{ id: 'acc_op1', name: 'Ops' }] }));
        }
        if (url.pathname === '/client/v4/user/tokens/permission_groups' && method === 'GET') {
          return new Response(
            JSON.stringify({
              success: true,
              result: [
                { id: 'pg_tun', name: 'Cloudflare Tunnel Write', scopes: ['com.cloudflare.api.account'] },
                { id: 'pg_acc', name: 'Access: Apps and Policies Write', scopes: ['com.cloudflare.api.account'] },
                { id: 'pg_acc_st', name: 'Access: Service Tokens Write', scopes: ['com.cloudflare.api.account'] },
              ],
            }),
          );
        }
        if (url.pathname === '/client/v4/user/tokens' && method === 'POST') {
          createCount += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { policies?: unknown };
          return new Response(
            JSON.stringify({
              success: true,
              result: {
                id: `tok_op_${createCount}`,
                name: `op-token-${createCount}`,
                status: 'active',
                value: ['cf', 'op', 'secret', `v${createCount}`].join('_'),
                policies: body.policies,
              },
            }),
          );
        }
        if (url.pathname === '/client/v4/user/tokens/verify' && method === 'GET') {
          return new Response(
            JSON.stringify({ success: true, result: { id: `tok_op_${createCount}`, status: 'active' } }),
          );
        }
        if (url.pathname.startsWith('/client/v4/user/tokens/') && method === 'DELETE') {
          revokedIds.push(url.pathname.split('/').pop() ?? '');
          return new Response(JSON.stringify({ success: true, result: { id: revokedIds[revokedIds.length - 1] } }));
        }
        return new Response(JSON.stringify({ success: false, errors: [{ message: `unexpected ${method} ${url.pathname}` }] }), { status: 404 });
      },
    });

    const bootToken = ['cf', 'boot', 'tok', '1111'].join('_');
    // 1. Initial operational token persisted normally
    const first = await mgr.createOperationalToken({
      accountId: 'acc_op1',
      bootstrapToken: bootToken,
      components: { workers: false, queues: false, zeroTrustTunnel: true },
      persistConfig: true,
    });
    expect(first.tokenId).toBe('tok_op_1');
    expect(mgr.operationalTokens.readRecord()?.tokenId).toBe('tok_op_1');
    expect(mgr.state.readConfig().accountId).toBe('acc_op1');

    // 2. Rotate with persistConfig=false & broader scope: vault overwritten, tok_op_1 revoked,
    //    operationalTokens record MUST update to tok_op_2 even though config is not modified!
    mgr.state.updateConfig({ zoneName: 'sentinel-unchanged.example' });
    const second = await mgr.createOperationalToken({
      accountId: 'acc_op1',
      bootstrapToken: bootToken,
      components: { workers: false, queues: false, zeroTrustTunnel: true, zeroTrustAccess: true },
      persistConfig: false,
      reuse: false,
    });
    expect(second.tokenId).toBe('tok_op_2');
    expect(second.storedInVault).toBe(true);
    expect(revokedIds).toEqual(['tok_op_1']);
    expect(vault.get(CLOUDFLARE_OPERATIONAL_TOKEN_KEY)).toBe(['cf', 'op', 'secret', 'v2'].join('_'));
    expect(mgr.operationalTokens.readRecord()?.tokenId).toBe('tok_op_2');
    expect(mgr.state.readConfig().zoneName).toBe('sentinel-unchanged.example');

    // 3. Subsequent rotation reuses/revokes tok_op_2 (not stale tok_op_1!)
    const third = await mgr.createOperationalToken({
      accountId: 'acc_op1',
      bootstrapToken: bootToken,
      components: { workers: false, queues: false, zeroTrustTunnel: true, zeroTrustAccess: true },
      reuse: true,
    });
    expect(third.reused).toBe(true);
    expect(third.tokenId).toBe('tok_op_2');
  });

  test('provision rolls back local SQLite state atomically on partial-persist failure and dynamically redacts minted secrets', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    const mintedTunnelTok = ['cf', 'minted', 'tun', 'secret', '99887766'].join('_');
    const mintedAccessSecret = ['cf', 'minted', 'acc', 'secret', '55443322'].join('_');
    const lateDynamicSecret = ['cf', 'late', 'dyn', 'secret', '11223344'].join('_');
    const extraSecretsBag: string[] = [];
    const deletedPaths: string[] = [];

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'p23', 'api', 'tok', '1234'].join('_') },
      getExtraSecrets: () => extraSecretsBag,
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname === '/client/v4/accounts' && method === 'GET') {
          return new Response(JSON.stringify({ success: true, result: [{ id: 'acc_p23', name: 'P23' }] }));
        }
        if (url.pathname === '/client/v4/zones' && method === 'GET') {
          return new Response(JSON.stringify({ success: true, result: [{ id: 'zone_p23', name: 'p23.example.com', status: 'active' }] }));
        }
        if (url.pathname === '/client/v4/accounts/acc_p23/cfd_tunnel' && method === 'GET') {
          return new Response(JSON.stringify({ success: true, result: [] }));
        }
        if (url.pathname === '/client/v4/accounts/acc_p23/cfd_tunnel' && method === 'POST') {
          return new Response(JSON.stringify({ success: true, result: { id: 'tun_p23', name: 'gv-p23', status: 'inactive' } }));
        }
        if (url.pathname === '/client/v4/accounts/acc_p23/cfd_tunnel/tun_p23/configurations' && method === 'PUT') {
          return new Response(JSON.stringify({ success: true, result: { config: { ingress: [] } } }));
        }
        if (url.pathname === '/client/v4/accounts/acc_p23/cfd_tunnel/tun_p23/token' && method === 'GET') {
          return new Response(JSON.stringify({ success: true, result: mintedTunnelTok }));
        }
        if (url.pathname === '/client/v4/accounts/acc_p23/access/service_tokens' && method === 'GET') {
          return new Response(JSON.stringify({ success: true, result: [] }));
        }
        if (url.pathname === '/client/v4/accounts/acc_p23/access/service_tokens' && method === 'POST') {
          return new Response(
            JSON.stringify({
              success: true,
              result: { id: 'st_p23', name: 'GoodVibes Daemon', client_id: 'cid_p23', client_secret: mintedAccessSecret },
            }),
          );
        }
        if (url.pathname === '/client/v4/accounts/acc_p23/access/apps' && method === 'GET') {
          return new Response(JSON.stringify({ success: true, result: [] }));
        }
        if (url.pathname === '/client/v4/accounts/acc_p23/access/apps' && method === 'POST') {
          return new Response(JSON.stringify({ success: true, result: { id: 'app_p23', name: 'GoodVibes Daemon', domain: 'daemon.p23.example.com', aud: 'aud_p23' } }));
        }
        if (url.pathname === '/client/v4/accounts/acc_p23/access/apps/app_p23/policies' && method === 'GET') {
          return new Response(JSON.stringify({ success: true, result: [] }));
        }
        if (url.pathname === '/client/v4/accounts/acc_p23/access/apps/app_p23/policies' && method === 'POST') {
          return new Response(JSON.stringify({ success: true, result: { id: 'pol_p23', name: 'GoodVibes Service Token', decision: 'non_identity', include: [] } }));
        }
        if (method === 'DELETE') {
          deletedPaths.push(url.pathname);
          return new Response(JSON.stringify({ success: true, result: {} }));
        }
        return new Response(JSON.stringify({ success: false, errors: [{ message: `unexpected ${method} ${url.pathname}` }] }), { status: 404 });
      },
    });

    // Seed pre-existing config so we can prove rollback restores exact pre-provision state
    mgr.state.updateConfig({ enabled: false, accountId: 'acc_prev', zoneName: 'prev.example' });
    extraSecretsBag.push(lateDynamicSecret);

    // Inject failure on mergeProvisioned (AFTER updateConfig already ran inside the transaction!)
    // AND embed freshly minted secrets + late dynamic secret into the error message to verify redaction!
    mgr.state.mergeProvisioned = () => {
      throw new Error(`sqlite write failed leaking ${mintedTunnelTok} and ${mintedAccessSecret} and ${lateDynamicSecret}`);
    };

    let caughtErr: Error | undefined;
    try {
      await mgr.provision({
        accountId: 'acc_p23',
        zoneName: 'p23.example.com',
        daemonHostname: 'daemon.p23.example.com',
        tunnelServiceUrl: 'http://127.0.0.1:4321',
        components: { zeroTrustTunnel: true, zeroTrustAccess: true, dns: false },
        persistConfig: true,
        returnGeneratedSecrets: false,
      });
    } catch (err) {
      caughtErr = err as Error;
    }

    expect(caughtErr).toBeDefined();
    expect(caughtErr!.message).toContain('rollback executed');
    // Zero minted or late dynamic secrets leaked in error message!
    expect(caughtErr!.message).not.toContain(mintedTunnelTok);
    expect(caughtErr!.message).not.toContain(mintedAccessSecret);
    expect(caughtErr!.message).not.toContain(lateDynamicSecret);

    // Remote resources were rolled back
    expect(deletedPaths).toContain('/client/v4/accounts/acc_p23/access/apps/app_p23');
    expect(deletedPaths).toContain('/client/v4/accounts/acc_p23/access/service_tokens/st_p23');
    expect(deletedPaths).toContain('/client/v4/accounts/acc_p23/cfd_tunnel/tun_p23');

    // Local SQLite state was rolled back atomically: config NEVER poisoned with rolled-back IDs!
    const postCfg = mgr.state.readConfig();
    expect(postCfg.enabled).toBe(false);
    expect(postCfg.accountId).toBe('acc_prev');
    expect(postCfg.zoneName).toBe('prev.example');
    expect(postCfg.tunnelId).toBe('');
    expect(mgr.state.readProvisioned()).toBeNull();
    expect(mgr.state.listStoredTunnels()).toEqual([]);

    // Also verify mgr.createClient() invokes getExtraSecrets dynamically on EVERY request (not snapshotted at creation)
    const afterCreationSecret = ['cf', 'after', 'client', 'create', '776655'].join('_');
    const dynMgr = new CloudflareControlPlaneManager({
      db: new Database(':memory:'),
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'dyn', 'mgr', 'tok', '1111'].join('_') },
      getExtraSecrets: () => extraSecretsBag,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ success: false, errors: [{ message: `echo ${afterCreationSecret}` }] }),
          { status: 500 },
        ),
    });
    const { client } = await dynMgr.createClient();
    // Push secret AFTER createClient() returned -> must STILL be redacted on subsequent requests!
    extraSecretsBag.push(afterCreationSecret);
    let dynErr: Error | undefined;
    try {
      await client.verifyToken();
    } catch (e) {
      dynErr = e as Error;
    }
    expect(dynErr).toBeDefined();
    expect(dynErr!.message).not.toContain(afterCreationSecret);
    expect(dynErr!.message).toContain('[REDACTED');
  });

  test('provisions queues, kv, r2, secretsStore idempotently with rollback/disable and fails closed on workers/durableObjects/empty selection', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    const queues: Array<{ queue_id: string; queue_name: string }> = [];
    const kvList: Array<{ id: string; title: string }> = [];
    const r2List: Array<{ name: string }> = [];
    const stores: Array<{ id: string; name: string }> = [];
    const deletedPaths: string[] = [];
    let apiCallCount = 0;
    let failOnSecretsStore = false;

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'p24', 'tok', '1234'].join('_') },
      fetchImpl: async (input, init) => {
        apiCallCount += 1;
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname === '/client/v4/accounts' && method === 'GET') {
          return new Response(JSON.stringify({ success: true, result: [{ id: 'acc_p24', name: 'P24' }] }));
        }
        if (url.pathname === '/client/v4/accounts/acc_p24/queues' && method === 'GET') {
          return new Response(JSON.stringify({ success: true, result: queues }));
        }
        if (url.pathname === '/client/v4/accounts/acc_p24/queues' && method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { queue_name: string };
          const rec = { queue_id: `q_${queues.length + 1}`, queue_name: body.queue_name };
          queues.push(rec);
          return new Response(JSON.stringify({ success: true, result: rec }));
        }
        if (url.pathname === '/client/v4/accounts/acc_p24/storage/kv/namespaces' && method === 'GET') {
          return new Response(JSON.stringify({ success: true, result: kvList }));
        }
        if (url.pathname === '/client/v4/accounts/acc_p24/storage/kv/namespaces' && method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { title: string };
          const rec = { id: `kv_${kvList.length + 1}`, title: body.title };
          kvList.push(rec);
          return new Response(JSON.stringify({ success: true, result: rec }));
        }
        if (url.pathname === '/client/v4/accounts/acc_p24/r2/buckets' && method === 'GET') {
          return new Response(JSON.stringify({ success: true, result: { buckets: r2List } }));
        }
        if (url.pathname === '/client/v4/accounts/acc_p24/r2/buckets' && method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { name: string };
          const rec = { name: body.name };
          r2List.push(rec);
          return new Response(JSON.stringify({ success: true, result: rec }));
        }
        if (url.pathname === '/client/v4/accounts/acc_p24/secrets_store/stores' && method === 'GET') {
          return new Response(JSON.stringify({ success: true, result: stores }));
        }
        if (url.pathname === '/client/v4/accounts/acc_p24/secrets_store/stores' && method === 'POST') {
          if (failOnSecretsStore) {
            return new Response(JSON.stringify({ success: false, errors: [{ message: 'secrets store unavailable' }] }), { status: 503 });
          }
          const body = JSON.parse(String(init?.body ?? '{}')) as { name: string };
          const rec = { id: `ss_${stores.length + 1}`, name: body.name };
          stores.push(rec);
          return new Response(JSON.stringify({ success: true, result: rec }));
        }
        if (method === 'DELETE') {
          deletedPaths.push(url.pathname);
          if (url.pathname.includes('/queues/')) {
            const id = url.pathname.split('/').pop();
            const idx = queues.findIndex((q) => q.queue_id === id);
            if (idx >= 0) queues.splice(idx, 1);
          } else if (url.pathname.includes('/storage/kv/namespaces/')) {
            const id = url.pathname.split('/').pop();
            const idx = kvList.findIndex((k) => k.id === id);
            if (idx >= 0) kvList.splice(idx, 1);
          } else if (url.pathname.includes('/r2/buckets/')) {
            const name = url.pathname.split('/').pop();
            const idx = r2List.findIndex((b) => b.name === name);
            if (idx >= 0) r2List.splice(idx, 1);
          } else if (url.pathname.includes('/secrets_store/stores/')) {
            const id = url.pathname.split('/').pop();
            const idx = stores.findIndex((s) => s.id === id);
            if (idx >= 0) stores.splice(idx, 1);
          }
          return new Response(JSON.stringify({ success: true, result: {} }));
        }
        return new Response(JSON.stringify({ success: false, errors: [{ message: `unexpected ${method} ${url.pathname}` }] }), { status: 404 });
      },
    });

    // 1. Unsupported components (workers, durableObjects) and empty selection fail closed with 0 API calls and never flip enabled=true
    await expect(
      mgr.provision({ accountId: 'acc_p24', components: { workers: true } }),
    ).rejects.toMatchObject({ code: 'CLOUDFLARE_COMPONENT_UNSUPPORTED', status: 400 });
    await expect(
      mgr.provision({ accountId: 'acc_p24', components: { durableObjects: true } }),
    ).rejects.toMatchObject({ code: 'CLOUDFLARE_COMPONENT_UNSUPPORTED', status: 400 });
    await expect(
      mgr.provision({ accountId: 'acc_p24', components: {} }),
    ).rejects.toMatchObject({ code: 'CLOUDFLARE_NO_COMPONENTS_SELECTED', status: 400 });
    expect(apiCallCount).toBe(0);
    expect(mgr.state.readConfig().enabled).toBe(false);

    // 2. Rollback on mid-flight failure removes newly created queues, kv, and r2!
    failOnSecretsStore = true;
    await expect(
      mgr.provision({
        accountId: 'acc_p24',
        components: { queues: true, kv: true, r2: true, secretsStore: true },
        queueName: 'gv-jobs',
        deadLetterQueueName: 'gv-dlq',
        kvNamespaceName: 'gv-state',
        r2BucketName: 'gv-artifacts',
        secretsStoreName: 'gv-secrets',
      }),
    ).rejects.toThrow(/rollback executed/);
    expect(queues).toEqual([]);
    expect(kvList).toEqual([]);
    expect(r2List).toEqual([]);
    expect(deletedPaths.some((p) => p.includes('/r2/buckets/gv-artifacts'))).toBe(true);
    expect(deletedPaths.some((p) => p.includes('/storage/kv/namespaces/'))).toBe(true);
    expect(deletedPaths.filter((p) => p.includes('/queues/')).length).toBe(2);
    expect(mgr.state.readConfig().enabled).toBe(false);

    // 3. Full provisioning succeeds and persists queues, kv, r2, secretsStore
    failOnSecretsStore = false;
    const first = await mgr.provision({
      accountId: 'acc_p24',
      components: { queues: true, kv: true, r2: true, secretsStore: true },
      queueName: 'gv-jobs',
      deadLetterQueueName: 'gv-dlq',
      kvNamespaceName: 'gv-state',
      r2BucketName: 'gv-artifacts',
      secretsStoreName: 'gv-secrets',
    });
    expect(first.ok).toBe(true);
    expect(first.queues?.queueName).toBe('gv-jobs');
    expect(first.queues?.deadLetterQueueName).toBe('gv-dlq');
    expect(first.kv?.title).toBe('gv-state');
    expect(first.r2?.bucketName).toBe('gv-artifacts');
    expect(first.secretsStore?.storeName).toBe('gv-secrets');
    expect(first.steps.map((s) => s.name)).toEqual([
      'dead-letter-queue',
      'queue',
      'kv-namespace',
      'r2-bucket',
      'secrets-store',
    ]);

    const status = await mgr.status();
    expect(status.configured.queueName).toBe(true);
    expect(status.configured.deadLetterQueueName).toBe(true);
    expect(status.configured.kv).toBe(true);
    expect(status.configured.r2).toBe(true);
    expect(status.configured.secretsStore).toBe(true);

    // 4. Second provision is strictly idempotent (reuses all 5 resources without creating duplicates)
    const second = await mgr.provision({
      accountId: 'acc_p24',
      components: { queues: true, kv: true, r2: true, secretsStore: true },
      queueName: 'gv-jobs',
      deadLetterQueueName: 'gv-dlq',
      kvNamespaceName: 'gv-state',
      r2BucketName: 'gv-artifacts',
      secretsStoreName: 'gv-secrets',
    });
    expect(second.ok).toBe(true);
    expect(queues.length).toBe(2);
    expect(kvList.length).toBe(1);
    expect(r2List.length).toBe(1);
    expect(stores.length).toBe(1);

    // 5. disable() tears down queues, kv, r2, secretsStore cleanly
    const dis = await mgr.disable({
      deleteQueues: true,
      deleteKv: true,
      deleteR2: true,
      deleteSecretsStore: true,
    });
    expect(dis.ok).toBe(true);
    expect(dis.remainingDeployed).toEqual([]);
    expect(queues).toEqual([]);
    expect(kvList).toEqual([]);
    expect(r2List).toEqual([]);
    expect(stores).toEqual([]);
  });

  test('partial Access teardown never reports phantom empty access-application in remainingDeployed or status()', async () => {
    const db = new Database(':memory:');
    const mgr = new CloudflareControlPlaneManager({
      db,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'p31', 'tok', '1234'].join('_') },
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname === '/client/v4/accounts/acc_p31/access/apps/app_p31' && method === 'DELETE') {
          return new Response(JSON.stringify({ success: true, result: { id: 'app_p31' } }));
        }
        if (url.pathname === '/client/v4/accounts/acc_p31/access/service_tokens/st_p31' && method === 'DELETE') {
          return new Response(JSON.stringify({ success: false, errors: [{ message: 'service token locked' }] }), { status: 500 });
        }
        return new Response(JSON.stringify({ success: false, errors: [{ message: `unexpected ${method} ${url.pathname}` }] }), { status: 404 });
      },
    });

    mgr.state.updateConfig({
      enabled: true,
      accountId: 'acc_p31',
      accessAppId: 'app_p31',
      accessAppAud: 'aud_p31',
      accessServiceTokenId: 'st_p31',
    });
    mgr.state.mergeProvisioned({
      accountId: 'acc_p31',
      access: {
        appId: 'app_p31',
        hostname: 'daemon.p31.example.com',
        aud: 'aud_p31',
        serviceTokenId: 'st_p31',
        policyIds: ['pol_1'],
      },
    });

    const dis = await mgr.disable({ deleteAccess: true });
    expect(dis.ok).toBe(true);
    // No phantom access-application with empty id!
    expect(dis.remainingDeployed.some((r) => r.kind === 'access-application')).toBe(false);
    expect(dis.remainingDeployed).toEqual([
      {
        kind: 'access-service-token',
        id: 'st_p31',
        message: 'Access service token st_p31',
      },
    ]);

    const st = await mgr.status();
    expect(st.configured.access).toBe(false);
    expect(st.deployed.some((r) => r.kind === 'access-application')).toBe(false);
    expect(st.deployed).toEqual([
      {
        kind: 'access-service-token',
        id: 'st_p31',
        message: 'Access service token st_p31',
      },
    ]);
  });

  test('createDnsRecord and updateDnsRecord default TXT proxied=false and reject TXT proxied=true with 400', async () => {
    const sentBodies: Array<{ method: string; body: Record<string, unknown> }> = [];
    const client = new CloudflareApiClient(['cf', 'p32', 'tok', '1234'].join('_'), {
      fetchImpl: async (_input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        sentBodies.push({ method, body });
        return new Response(
          JSON.stringify({
            success: true,
            result: {
              id: 'rec_1',
              type: body['type'],
              name: body['name'],
              content: body['content'],
              proxied: body['proxied'],
            },
          }),
        );
      },
    });

    // Reject TXT with proxied=true on both create and update (0 network requests!)
    await expect(
      client.createDnsRecord({
        zoneId: 'zone_p32',
        type: 'TXT',
        name: '_acme-challenge.p32.example.com',
        content: 'verification-token',
        proxied: true,
      }),
    ).rejects.toMatchObject({ code: 'CLOUDFLARE_INVALID_DNS_PROXIED', status: 400 });

    await expect(
      client.updateDnsRecord('zone_p32', 'rec_1', {
        type: 'TXT',
        name: '_acme-challenge.p32.example.com',
        content: 'verification-token',
        proxied: true,
      }),
    ).rejects.toMatchObject({ code: 'CLOUDFLARE_INVALID_DNS_PROXIED', status: 400 });

    expect(sentBodies.length).toBe(0);

    // TXT with omitted proxied defaults to false when it is made, and an update leaves it as it is
    const createdTxt = await client.createDnsRecord({
      zoneId: 'zone_p32',
      type: 'TXT',
      name: '_acme-challenge.p32.example.com',
      content: 'txt-val-1',
    });
    expect(createdTxt.proxied).toBe(false);
    expect(sentBodies[0]?.body['proxied']).toBe(false);

    const updatedTxt = await client.updateDnsRecord('zone_p32', 'rec_1', {
      type: 'TXT',
      name: '_acme-challenge.p32.example.com',
      content: 'txt-val-2',
    });
    expect(updatedTxt.proxied).toBe(false);
    expect(sentBodies[1]?.body).not.toHaveProperty('proxied');

    // Non-TXT (CNAME) with omitted proxied still defaults to true
    const createdCname = await client.createDnsRecord({
      zoneId: 'zone_p32',
      type: 'CNAME',
      name: 'app.p32.example.com',
      content: 'tun.cfargotunnel.com',
    });
    expect(createdCname.proxied).toBe(true);
    expect(sentBodies[2]?.body['proxied']).toBe(true);

    expect(CloudflareControlPlaneError).toBeDefined();
  });
});
