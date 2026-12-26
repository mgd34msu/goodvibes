import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_API_TOKEN_KEY,
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  CLOUDFLARE_VAULT_SECRET_KEYS,
  CloudflareAccessJwtVerifier,
  CloudflareAccessManager,
  CloudflareApiClient,
  CloudflareControlPlaneError,
  CloudflareControlPlaneManager,
  CloudflareTunnelConnector,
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

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

function signJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: KeyObject,
  alg: 'RS256' | 'ES256',
): string {
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig =
    alg === 'ES256'
      ? cryptoSign('sha256', Buffer.from(signingInput, 'ascii'), { key: privateKey, dsaEncoding: 'ieee-p1363' })
      : cryptoSign('sha256', Buffer.from(signingInput, 'ascii'), privateKey);
  return `${signingInput}.${b64url(sig)}`;
}

describe('mod-cloudflare', () => {
  test('redirects product-home tokenFileFolder safely under sandboxPolicy=contain so contained cloudflared reads --token-file without ENOENT/EPERM', async () => {
    const workRoot = mkdtempSync(join(tmpdir(), 'gv-cf-r2-contain-'));
    const stubBin = join(workRoot, 'cloudflared-stub');
    const expectedToken = ['cf', 'contain', 'tun', 'tok', '123456'].join('_');

    // Real stub script that reads `--token-file <path>`, validates content, and emits Cloudflare's connected log line
    writeFileSync(
      stubBin,
      [
        '#!/bin/sh',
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
        'echo "INF Registered tunnel connection connIndex=0" >&2',
        'while true; do read _ || break; done',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );

    const productHomeTokenDir = join(homedir(), '.goodvibes', 'v4', 'cloudflare-tokens');
    const connector = new CloudflareTunnelConnector({
      binary: stubBin,
      cwd: workRoot,
      tokenFileFolder: productHomeTokenDir,
      tokenDelivery: 'token-file',
      sandboxPolicy: 'contain',
      autoRestart: false,
    });

    try {
      await connector.start({ tunnelId: 'tun-contain-1', token: expectedToken });
      const settled = await connector.waitUntilSettled(5_000);
      expect(settled.state).toBe('connected');

      const argv = connector.getLastSpawnedArgv();
      const idx = argv.indexOf('--token-file');
      expect(idx).toBeGreaterThan(-1);
      const actualTokenFile = argv[idx + 1] ?? '';
      expect(actualTokenFile).not.toBe('');
      expect(actualTokenFile.includes('.goodvibes')).toBe(false);
      expect(argv.join(' ')).not.toContain(expectedToken);

      await connector.stop();
      if (actualTokenFile !== '/dev/stdin') {
        expect(existsSync(actualTokenFile)).toBe(false);
      }

      // Also verify custom GOODVIBES_DAEMON_HOME in baseEnv is redirected away from product home
      const customGvHome = join(workRoot, 'custom-gv-home');
      mkdirSync(customGvHome, { recursive: true });
      const customConnector = new CloudflareTunnelConnector({
        binary: stubBin,
        cwd: workRoot,
        tokenFileFolder: join(customGvHome, 'cloudflare-tokens'),
        tokenDelivery: 'token-file',
        sandboxPolicy: 'contain',
        baseEnv: { ...process.env, GOODVIBES_DAEMON_HOME: customGvHome },
        autoRestart: false,
      });
      await customConnector.start({ tunnelId: 'tun-contain-2', token: expectedToken });
      const settled2 = await customConnector.waitUntilSettled(5_000);
      expect(settled2.state).toBe('connected');
      const argv2 = customConnector.getLastSpawnedArgv();
      const actualTokenFile2 = argv2[argv2.indexOf('--token-file') + 1] ?? '';
      expect(actualTokenFile2.startsWith(customGvHome)).toBe(false);
      await customConnector.stop();
    } finally {
      await connector.stop();
      rmSync(workRoot, { recursive: true, force: true });
    }
  });

  test('validates tunnelServiceUrl, ingress rule.service (blocking IMDS, creds, file://), and requires trailing catch-all', async () => {
    let fetchCalls = 0;
    const client = new CloudflareApiClient(['cf', 'p12', 'tok', '1111'].join('_'), {
      fetchImpl: async () => {
        fetchCalls += 1;
        return Response.json({ success: true, result: { config: { ingress: [] } } });
      },
    });

    const credUrl = `http://${['admin', 's3cr3t'].join(':')}@127.0.0.1:4242`;
    const badServices = [
      'http://169.254.169.254',
      'http://metadata.google.internal',
      credUrl,
      'file:///etc/passwd',
      `tcp://${['user', 'pass'].join(':')}@127.0.0.1:22`,
      'tcp://169.254.169.254:80',
      'http_status:999',
    ];

    for (const badService of badServices) {
      await expect(
        client.updateTunnelConfiguration('acc_1', 'tun_1', {
          ingress: [
            { hostname: 'daemon.example.com', service: badService },
            { service: 'http_status:404' },
          ],
        }),
      ).rejects.toThrow(CloudflareControlPlaneError);
    }

    // Missing trailing catch-all rule
    await expect(
      client.updateTunnelConfiguration('acc_1', 'tun_1', {
        ingress: [{ hostname: 'daemon.example.com', service: 'http://127.0.0.1:4242' }],
      }),
    ).rejects.toThrow(/catch-all/i);

    // Final rule with `path` is NOT a catch-all
    await expect(
      client.updateTunnelConfiguration('acc_1', 'tun_1', {
        ingress: [{ path: '/api', service: 'http_status:404' }],
      }),
    ).rejects.toThrow(/catch-all/i);

    expect(fetchCalls).toBe(0);

    // Valid loopback HTTP + SSH + WS + trailing catch-all succeeds
    await client.updateTunnelConfiguration('acc_1', 'tun_1', {
      ingress: [
        { hostname: 'daemon.example.com', service: 'http://127.0.0.1:4242' },
        { hostname: 'ssh.example.com', service: 'ssh://127.0.0.1:22' },
        { hostname: 'ws.example.com', service: 'ws://127.0.0.1:8080/stream' },
        { service: 'http_status:404' },
      ],
    });
    expect(fetchCalls).toBe(1);

    // Manager.provision() rejects bad tunnelServiceUrl BEFORE creating tunnels or persisting daemonBaseUrl
    let tunnelCreateCalls = 0;
    const mgr = new CloudflareControlPlaneManager({
      db: new Database(':memory:'),
      secretStore: createInMemoryVault(),
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'mgr', 'tok', '2222'].join('_') },
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'GET' && url.pathname.endsWith('/accounts')) {
          return Response.json({ success: true, result: [{ id: 'acc_p12', name: 'P12' }] });
        }
        if (method === 'POST' && url.pathname.endsWith('/cfd_tunnel')) {
          tunnelCreateCalls += 1;
          return Response.json({ success: true, result: { id: 'tun_bad', name: 'bad', status: 'inactive' } });
        }
        return Response.json({ success: true, result: [] });
      },
    });

    for (const badServiceUrl of ['http://169.254.169.254', 'http://metadata.google.internal', credUrl, 'file:///etc/passwd']) {
      await expect(
        mgr.provision({
          accountId: 'acc_p12',
          components: { zeroTrustTunnel: true, dns: false, zeroTrustAccess: false },
          daemonHostname: 'daemon.example.com',
          tunnelServiceUrl: badServiceUrl,
        }),
      ).rejects.toThrow(CloudflareControlPlaneError);
    }
    expect(tunnelCreateCalls).toBe(0);
    expect(mgr.state.readConfig().daemonBaseUrl).toBe('');
  });

  test('changing one hostname of a tunnel or one field of an Access policy sends every other setting back to Cloudflare, which replaces the whole object', async () => {
    const policy = {
      name: 'Owner', decision: 'allow', precedence: 3, session_duration: '30m',
      include: [{ email: { email: 'me@example.com' } }, { group: { id: 'grp' } }],
      require: [{ login_method: { id: 'idp' } }],
      approval_required: true, approval_groups: [{ approvals_needed: 1, email_addresses: ['boss@example.com'] }],
      purpose_justification_prompt: `password: ${['a', 'question', '1234'].join('-')}`,
    };
    const config = {
      ingress: [
        { hostname: 'home.example.com', service: 'http://127.0.0.1:8123', originRequest: { httpHostHeader: 'ha.lan' } },
        { hostname: 'files.example.com', path: '^/a', service: 'unix:/run/files.sock' },
        { hostname: '*.example.com', service: 'http://127.0.0.1:80' },
        { service: 'http_status:404' },
      ],
      originRequest: { noTLSVerify: true, access: { audTag: ['f'.repeat(64)] } },
      'warp-routing': { enabled: true },
    };
    const puts: unknown[] = [];
    const client = new CloudflareApiClient(['cf', 'keep', 'tok', '1111'].join('_'), {
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (init?.method === 'PUT') puts.push(JSON.parse(String(init.body)));
        return Response.json({
          success: true,
          result: url.pathname.endsWith('/configurations') ? { config } : { id: 'pol', reusable: false, created_at: '2026-01-02T03:04:05Z', ...policy },
        });
      },
    });

    await client.setTunnelIngressRule('acc', 'tun', { hostname: 'gv.example.com', service: 'http://127.0.0.1:4878' });
    await client.setTunnelIngressRule('acc', 'tun', { hostname: 'home.example.com', service: 'http://127.0.0.1:9000' });
    await new CloudflareAccessManager(client).updatePolicy('acc', 'app', 'pol', { allowedEmails: ['new@example.com', 'me@example.com'] });

    const [home, files, wildcard, rest] = config.ingress;
    expect(puts).toEqual([
      { config: { ...config, ingress: [home, files, { hostname: 'gv.example.com', service: 'http://127.0.0.1:4878' }, wildcard, rest] } },
      { config: { ...config, ingress: [{ ...home, service: 'http://127.0.0.1:9000' }, files, wildcard, rest] } },
      { ...policy, include: [{ email: { email: 'new@example.com' } }, { email: { email: 'me@example.com' } }, { group: { id: 'grp' } }] },
    ]);
  });

  test('createOperationalToken refuses unrecoverable token with 0 API calls, preserves daemon token when storeApiToken=false, and revokes on missing vault', async () => {
    const vault = createInMemoryVault();
    let apiCalls = 0;
    let tokenSeq = 0;
    const revokedIds: string[] = [];

    const makeFetch = () => async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      apiCalls += 1;
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && url.pathname.endsWith('/accounts')) {
        return Response.json({ success: true, result: [{ id: 'acc_op', name: 'Op' }] });
      }
      if (method === 'GET' && url.pathname.endsWith('/user/tokens/permission_groups')) {
        return Response.json({
          success: true,
          result: [{ id: 'pg_tun', name: 'Cloudflare Tunnel Write', scopes: ['com.cloudflare.api.account'] }],
        });
      }
      if (method === 'POST' && url.pathname.endsWith('/user/tokens')) {
        tokenSeq += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { policies?: unknown[] };
        return Response.json({
          success: true,
          result: {
            id: `tok_op_${tokenSeq}`,
            name: `op-${tokenSeq}`,
            value: ['cf', 'op', 'secret', String(tokenSeq), 'zzzz'].join('_'),
            policies: body.policies ?? [{ effect: 'allow', permission_groups: [{ id: 'pg_tun' }], resources: { 'com.cloudflare.api.account.acc_op': '*' } }],
          },
        });
      }
      if (method === 'DELETE' && url.pathname.includes('/user/tokens/')) {
        revokedIds.push(url.pathname.split('/').at(-1)!);
        return Response.json({ success: true, result: {} });
      }
      return Response.json({ success: true, result: [] });
    };

    const mgr = new CloudflareControlPlaneManager({
      db: new Database(':memory:'),
      secretStore: vault,
      env: {},
      fetchImpl: makeFetch(),
    });
    const bootstrap = ['cf', 'boot', 'p13', '0000'].join('_');

    // (a) storeApiToken: false without returnGeneratedToken -> CLOUDFLARE_TOKEN_UNRECOVERABLE (400) with 0 API calls
    let unrecoverableErr: unknown;
    try {
      await mgr.createOperationalToken({
        bootstrapToken: bootstrap,
        components: { workers: false, queues: false, zeroTrustTunnel: true },
        storeApiToken: false,
        returnGeneratedToken: false,
      });
    } catch (err) {
      unrecoverableErr = err;
    }
    expect(unrecoverableErr).toBeInstanceOf(CloudflareControlPlaneError);
    expect((unrecoverableErr as CloudflareControlPlaneError).code).toBe('CLOUDFLARE_TOKEN_UNRECOVERABLE');
    expect((unrecoverableErr as CloudflareControlPlaneError).status).toBe(400);
    expect(apiCalls).toBe(0);

    // (b) First create stored daemon operational token, then mint non-stored token with returnGeneratedToken: true
    const stored = await mgr.createOperationalToken({
      bootstrapToken: bootstrap,
      components: { workers: false, queues: false, zeroTrustTunnel: true },
    });
    expect(stored.tokenId).toBe('tok_op_1');
    expect(stored.storedInVault).toBe(true);
    const originalVaultSecret = vault.data.get(CLOUDFLARE_OPERATIONAL_TOKEN_KEY);
    expect(originalVaultSecret).toBeTruthy();

    const ephemeral = await mgr.createOperationalToken({
      bootstrapToken: bootstrap,
      components: { workers: false, queues: false, zeroTrustTunnel: true },
      storeApiToken: false,
      returnGeneratedToken: true,
      reuse: false,
    });
    expect(ephemeral.tokenId).toBe('tok_op_2');
    expect(ephemeral.storedInVault).toBe(false);
    expect(ephemeral.token).toBeTruthy();
    expect(ephemeral.apiTokenRef).toBeUndefined();
    expect(ephemeral.revokedPreviousTokenId).toBeUndefined();

    // Existing daemon operational token was NOT revoked and record/vault remain intact!
    expect(revokedIds).toEqual([]);
    expect(mgr.operationalTokens.readRecord()?.tokenId).toBe('tok_op_1');
    expect(vault.data.get(CLOUDFLARE_OPERATIONAL_TOKEN_KEY)).toBe(originalVaultSecret);
    expect(mgr.state.readConfig().apiTokenRef).toBe(formatVaultSecretRef(CLOUDFLARE_OPERATIONAL_TOKEN_KEY));

    // (c) Missing secretStore with storeApiToken: true, returnGeneratedToken: false -> CLOUDFLARE_TOKEN_NOT_STORED (500) + revokes newly minted token
    const noVaultMgr = new CloudflareControlPlaneManager({
      db: new Database(':memory:'),
      env: {},
      fetchImpl: makeFetch(),
    });
    let notStoredErr: unknown;
    try {
      await noVaultMgr.createOperationalToken({
        bootstrapToken: bootstrap,
        components: { workers: false, queues: false, zeroTrustTunnel: true },
        storeApiToken: true,
        returnGeneratedToken: false,
      });
    } catch (err) {
      notStoredErr = err;
    }
    expect(notStoredErr).toBeInstanceOf(CloudflareControlPlaneError);
    expect((notStoredErr as CloudflareControlPlaneError).code).toBe('CLOUDFLARE_TOKEN_NOT_STORED');
    expect((notStoredErr as CloudflareControlPlaneError).status).toBe(500);
    expect(revokedIds).toEqual(['tok_op_3']);
  });

  test('disable() isolates per-step remote failures, still revokes op token / clears ALL vault keys (including CLOUDFLARE_API_TOKEN) / disables config, and deletes Access service token independently', async () => {
    const vault = createInMemoryVault();
    for (const key of CLOUDFLARE_VAULT_SECRET_KEYS) {
      vault.set(key, ['val', key.toLowerCase(), '1234'].join('_'));
    }

    const bootstrapToken = ['cf', 'boot', 'dis', '9999'].join('_');
    const deletedPaths: string[] = [];

    const mgr = new CloudflareControlPlaneManager({
      db: new Database(':memory:'),
      secretStore: vault,
      env: {},
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const auth = new Headers(init?.headers).get('authorization');

        if (method === 'DELETE' && url.pathname.endsWith('/user/tokens/tok_op_dis')) {
          expect(auth).toBe(`Bearer ${bootstrapToken}`);
          deletedPaths.push(url.pathname);
          return Response.json({ success: true, result: {} });
        }
        if (method === 'DELETE' && url.pathname.includes('/access/apps/')) {
          return Response.json({ success: false, errors: [{ message: 'Unauthorized' }] }, { status: 401 });
        }
        if (method === 'DELETE' && url.pathname.includes('/access/service_tokens/')) {
          deletedPaths.push(url.pathname);
          return Response.json({ success: true, result: {} });
        }
        if (method === 'DELETE' && url.pathname.includes('/dns_records/')) {
          return Response.json({ success: false, errors: [{ message: 'Internal Error' }] }, { status: 500 });
        }
        if (method === 'DELETE' && url.pathname.includes('/cfd_tunnel/')) {
          return Response.json({ success: false, errors: [{ message: 'Tunnel busy' }] }, { status: 500 });
        }
        return Response.json({ success: true, result: {} });
      },
    });

    mgr.state.updateConfig({
      enabled: true,
      accountId: 'acc_dis',
      tunnelId: 'tun_dis',
      accessAppId: 'app_dis',
      accessServiceTokenId: 'st_dis',
      apiTokenRef: formatVaultSecretRef(CLOUDFLARE_OPERATIONAL_TOKEN_KEY),
    });
    mgr.state.mergeProvisioned({
      accountId: 'acc_dis',
      tunnel: { id: 'tun_dis', name: 'goodvibes-daemon' },
      access: { appId: 'app_dis', hostname: 'daemon.example.com', serviceTokenId: 'st_dis', policyIds: [] },
      dns: [{ id: 'dns_dis', zoneId: 'zone_dis', name: 'daemon.example.com', target: 'tun_dis.cfargotunnel.com' }],
    });
    mgr.operationalTokens.writeRecord({
      version: 1,
      accountId: 'acc_dis',
      tokenId: 'tok_op_dis',
      tokenName: 'op-dis',
      apiTokenRef: formatVaultSecretRef(CLOUDFLARE_OPERATIONAL_TOKEN_KEY),
      signature: 'sig',
      createdAt: Date.now(),
    });

    const res = await mgr.disable({
      deleteAccess: true,
      deleteDns: true,
      deleteTunnel: true,
      revokeOperationalToken: true,
      bootstrapToken,
      clearVaultSecrets: true,
    });

    expect(res.ok).toBe(true);
    // Remote 401/500 failures recorded as warning steps
    expect(res.steps.find((s) => s.name === 'delete-access-app')?.status).toBe('warning');
    expect(res.steps.find((s) => s.name === 'delete-access-service-token')?.status).toBe('ok');
    expect(res.steps.find((s) => s.name === 'delete-dns-record')?.status).toBe('warning');
    expect(res.steps.find((s) => s.name === 'delete-tunnel')?.status).toBe('warning');
    expect(res.steps.find((s) => s.name === 'revoke-operational-token')?.status).toBe('ok');
    expect(res.steps.find((s) => s.name === 'clear-vault-secrets')?.status).toBe('ok');

    // Operational token revoked with bootstrapToken
    expect(deletedPaths).toContain('/client/v4/user/tokens/tok_op_dis');
    expect(deletedPaths).toContain('/client/v4/accounts/acc_dis/access/service_tokens/st_dis');

    // ALL vault secrets including CLOUDFLARE_API_TOKEN_KEY cleared
    expect(vault.data.has(CLOUDFLARE_API_TOKEN_KEY)).toBe(false);
    for (const key of CLOUDFLARE_VAULT_SECRET_KEYS) {
      expect(vault.data.has(key)).toBe(false);
    }

    // Config disabled, failed remote resources preserved in provisioned state
    expect(mgr.state.readConfig().enabled).toBe(false);
    const remaining = mgr.state.readProvisioned();
    expect(remaining?.tunnel?.id).toBe('tun_dis');
    expect(remaining?.dns).toHaveLength(1);
    expect(remaining?.access?.appId).toBe('app_dis');
    expect(remaining?.access?.serviceTokenId).toBeUndefined();

    // Independent Access service token deletion when accessAppId is ABSENT
    const stOnlyDeletes: string[] = [];
    const stOnlyMgr = new CloudflareControlPlaneManager({
      db: new Database(':memory:'),
      secretStore: createInMemoryVault(),
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'stonly', 'tok', '4444'].join('_') },
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if ((init?.method ?? 'GET').toUpperCase() === 'DELETE') {
          stOnlyDeletes.push(url.pathname);
        }
        return Response.json({ success: true, result: {} });
      },
    });
    stOnlyMgr.state.updateConfig({
      enabled: true,
      accountId: 'acc_stonly',
      accessAppId: '',
      accessServiceTokenId: 'st_orphan_only',
    });
    stOnlyMgr.state.mergeProvisioned({
      accountId: 'acc_stonly',
      access: { appId: '', hostname: '', serviceTokenId: 'st_orphan_only' },
    });
    const stOnlyRes = await stOnlyMgr.disable({ deleteAccess: true });
    expect(stOnlyRes.ok).toBe(true);
    expect(stOnlyDeletes).toEqual(['/client/v4/accounts/acc_stonly/access/service_tokens/st_orphan_only']);
    expect(stOnlyRes.steps.find((s) => s.name === 'delete-access-service-token')?.status).toBe('ok');
    expect(stOnlyMgr.state.readConfig().accessServiceTokenId).toBe('');
  });

  test('restores pre-existing vault secrets on rollback, uses internal connectorToken when persistConfig=false & returnGeneratedSecrets=false, and stops connector on late persistence failure', async () => {
    // (a) Restore pre-existing vault secrets on rollback instead of deleting them
    const vault = createInMemoryVault();
    const prevTunnelTok = ['old', 'tun', 'tok', '1111'].join('_');
    const prevAccessSecret = JSON.stringify({ clientId: 'old_cid', clientSecret: ['old', 'csec', '2222'].join('_') });
    vault.set(CLOUDFLARE_TUNNEL_TOKEN_KEY, prevTunnelTok);
    vault.set(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY, prevAccessSecret);

    const rbMgr = new CloudflareControlPlaneManager({
      db: new Database(':memory:'),
      secretStore: vault,
      env: { CLOUDFLARE_API_TOKEN: ['cf', 'p21', 'tok', '3333'].join('_') },
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const p = url.pathname;
        if (method === 'GET' && p.endsWith('/accounts')) return Response.json({ success: true, result: [{ id: 'acc_rb2', name: 'RB2' }] });
        if (method === 'GET' && p.endsWith('/zones')) return Response.json({ success: true, result: [{ id: 'zone_rb2', name: 'rb2.example.net' }] });
        if (method === 'GET' && p.endsWith('/cfd_tunnel')) return Response.json({ success: true, result: [] });
        if (method === 'POST' && p.endsWith('/cfd_tunnel')) return Response.json({ success: true, result: { id: 'tun_rb2', name: 'goodvibes-daemon', status: 'inactive' } });
        if (method === 'PUT' && p.endsWith('/configurations')) return Response.json({ success: true, result: { config: { ingress: [] } } });
        if (method === 'GET' && p.endsWith('/cfd_tunnel/tun_rb2/token')) return Response.json({ success: true, result: ['new', 'tun', 'tok', '9999'].join('_') });
        if (method === 'GET' && p.endsWith('/access/service_tokens')) return Response.json({ success: true, result: [] });
        if (method === 'POST' && p.endsWith('/access/service_tokens')) {
          return Response.json({
            success: true,
            result: { id: 'st_rb2', name: 'GoodVibes Daemon', client_id: 'new_cid', client_secret: ['new', 'csec', '8888'].join('_') },
          });
        }
        if (method === 'GET' && p.endsWith('/access/apps')) return Response.json({ success: true, result: [] });
        if (method === 'POST' && p.endsWith('/access/apps')) return Response.json({ success: true, result: { id: 'app_rb2', name: 'GoodVibes Daemon', domain: 'daemon.rb2.example.net' } });
        if (method === 'GET' && p.endsWith('/policies')) return Response.json({ success: true, result: [] });
        if (method === 'POST' && p.endsWith('/policies')) {
          return Response.json({ success: false, errors: [{ message: 'policy creation failed' }] }, { status: 500 });
        }
        return Response.json({ success: true, result: {} });
      },
    });

    await expect(
      rbMgr.provision({
        components: { zeroTrustTunnel: true, dns: false, zeroTrustAccess: true },
        zoneName: 'rb2.example.net',
        daemonHostname: 'daemon.rb2.example.net',
        tunnelServiceUrl: 'http://127.0.0.1:4242',
      }),
    ).rejects.toThrow(/policy creation failed/);

    // Both pre-existing vault secrets were RESTORED intact!
    expect(vault.data.get(CLOUDFLARE_TUNNEL_TOKEN_KEY)).toBe(prevTunnelTok);
    expect(vault.data.get(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY)).toBe(prevAccessSecret);

    // (b) & (c) Internal connectorToken + stopping connector on late persistence failure
    const workRoot = mkdtempSync(join(tmpdir(), 'gv-cf-r2-p21-'));
    const stubBin = join(workRoot, 'cloudflared-stub');
    const mintedToken = ['minted', 'tun', 'tok', '5678'].join('_');

    writeFileSync(
      stubBin,
      [
        '#!/bin/sh',
        'TOKEN_FILE=""',
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = "--token-file" ]; then shift; TOKEN_FILE="$1"; fi',
        '  shift',
        'done',
        'VAL="$TUNNEL_TOKEN"',
        'if [ -n "$TOKEN_FILE" ]; then VAL=$(cat "$TOKEN_FILE"); fi',
        `if [ "$VAL" != "${mintedToken}" ]; then echo "ERR wrong token" >&2; exit 5; fi`,
        'echo "INF Registered tunnel connection connIndex=0" >&2',
        'while true; do read _ || break; done',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );

    const makeProvisionFetch = (deleted: string[]) => async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const p = url.pathname;
      if (method === 'GET' && p.endsWith('/accounts')) return Response.json({ success: true, result: [{ id: 'acc_conn', name: 'Conn' }] });
      if (method === 'GET' && p.endsWith('/cfd_tunnel')) return Response.json({ success: true, result: [] });
      if (method === 'POST' && p.endsWith('/cfd_tunnel')) return Response.json({ success: true, result: { id: 'tun_conn', name: 'goodvibes-daemon', status: 'inactive' } });
      if (method === 'GET' && p.endsWith('/cfd_tunnel/tun_conn/token')) return Response.json({ success: true, result: mintedToken });
      if (method === 'DELETE') {
        deleted.push(p);
        return Response.json({ success: true, result: {} });
      }
      return Response.json({ success: true, result: {} });
    };

    try {
      // (b) persistConfig: false, returnGeneratedSecrets: false, startConnector: true
      const staleVault = createInMemoryVault();
      staleVault.set(CLOUDFLARE_TUNNEL_TOKEN_KEY, ['stale', 'wrong', 'tok', '0000'].join('_'));

      const ephemMgr = new CloudflareControlPlaneManager({
        db: new Database(':memory:'),
        secretStore: staleVault,
        env: { CLOUDFLARE_API_TOKEN: ['cf', 'ephem', 'tok', '7777'].join('_') },
        fetchImpl: makeProvisionFetch([]),
        connectorOptions: {
          binary: stubBin,
          cwd: workRoot,
          tokenFileFolder: workRoot,
          tokenDelivery: 'token-file',
          sandboxPolicy: 'contain',
          autoRestart: false,
        },
      });

      const ephemRes = await ephemMgr.provision({
        components: { zeroTrustTunnel: true, dns: false, zeroTrustAccess: false },
        persistConfig: false,
        returnGeneratedSecrets: false,
        startConnector: true,
      });

      expect(ephemRes.ok).toBe(true);
      expect(ephemRes.tunnel?.token).toBeUndefined();
      const settled = await ephemMgr.connector.waitUntilSettled(5_000);
      expect(settled.state).toBe('connected');
      await ephemMgr.dispose();

      // (c) Late state-persistence failure stops already-started connector and rolls back tunnel
      const lateDeletes: string[] = [];
      const lateMgr = new CloudflareControlPlaneManager({
        db: new Database(':memory:'),
        secretStore: createInMemoryVault(),
        env: { CLOUDFLARE_API_TOKEN: ['cf', 'late', 'tok', '8888'].join('_') },
        fetchImpl: makeProvisionFetch(lateDeletes),
        connectorOptions: {
          binary: stubBin,
          cwd: workRoot,
          tokenFileFolder: workRoot,
          tokenDelivery: 'token-file',
          sandboxPolicy: 'contain',
          autoRestart: false,
        },
      });

      // Force state persistence failure right after connector.start() succeeds
      lateMgr.state.updateConfig = () => {
        throw new Error('simulated sqlite disk full');
      };

      await expect(
        lateMgr.provision({
          components: { zeroTrustTunnel: true, dns: false, zeroTrustAccess: false },
          persistConfig: true,
          startConnector: true,
        }),
      ).rejects.toThrow(/simulated sqlite disk full/);

      expect(lateMgr.connector.status().state).toBe('stopped');
      expect(lateDeletes).toContain('/client/v4/accounts/acc_conn/cfd_tunnel/tun_conn');
      await lateMgr.dispose();
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
  });

  test('redacts & truncates untrusted JWT kid in errors and bounds jwksCache at 64 entries', async () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'valid-kid', alg: 'RS256', use: 'sig' };

    const fetchesPerDomain = new Map<string, number>();
    const verifier = new CloudflareAccessJwtVerifier({
      nowFn: () => 1_700_000_000_000,
      fetchImpl: async (input) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const host = url.hostname.toLowerCase();
        fetchesPerDomain.set(host, (fetchesPerDomain.get(host) ?? 0) + 1);
        return Response.json({ keys: [jwk] });
      },
    });

    // (a) Untrusted long + secret-bearing kid is truncated to <=128 chars and redacted
    const secretFragment = ['secret', 'bearer', 'token', '99887766'].join('_');
    const tailMarker = 'TAIL_MARKER_MUST_BE_TRUNCATED_OUT';
    const untrustedKid = `Bearer ${secretFragment} ${'x'.repeat(200)} ${tailMarker}`;
    const payload = {
      iss: 'https://acme.cloudflareaccess.com',
      aud: ['aud-p32'],
      sub: 'user-p32',
      exp: 1_700_000_500,
      iat: 1_700_000_000,
    };
    const badKidJwt = signJwt({ alg: 'RS256', kid: untrustedKid, typ: 'JWT' }, payload, rsa.privateKey, 'RS256');

    let caughtErr: unknown;
    try {
      await verifier.verifyJwt(badKidJwt, { teamDomain: 'acme', expectedAud: 'aud-p32' });
    } catch (err) {
      caughtErr = err;
    }
    expect(caughtErr).toBeInstanceOf(CloudflareControlPlaneError);
    const errMsg = (caughtErr as Error).message;
    expect(errMsg).not.toContain(secretFragment);
    expect(errMsg).not.toContain(tailMarker);
    expect(errMsg.length).toBeLessThan(200);

    // (b) jwksCache is bounded at 64 entries (oldest entry evicted when inserting 65th)
    verifier.clearCache();
    fetchesPerDomain.clear();

    for (let i = 0; i < 64; i += 1) {
      const domain = `team-${i}.cloudflareaccess.com`;
      const jwt = signJwt(
        { alg: 'RS256', kid: 'valid-kid', typ: 'JWT' },
        { ...payload, iss: `https://${domain}` },
        rsa.privateKey,
        'RS256',
      );
      const res = await verifier.verifyJwt(jwt, { teamDomain: domain, expectedAud: 'aud-p32' });
      expect(res.valid).toBe(true);
    }

    const firstDomain = 'team-0.cloudflareaccess.com';
    expect(fetchesPerDomain.get(firstDomain)).toBe(1);

    // Re-verifying team-0 while still in the 64-entry cache does NOT re-fetch
    const jwt0 = signJwt(
      { alg: 'RS256', kid: 'valid-kid', typ: 'JWT' },
      { ...payload, iss: `https://${firstDomain}` },
      rsa.privateKey,
      'RS256',
    );
    await verifier.verifyJwt(jwt0, { teamDomain: firstDomain, expectedAud: 'aud-p32' });
    expect(fetchesPerDomain.get(firstDomain)).toBe(1);

    // Inserting 65th distinct domain evicts oldest entry (team-0)
    const domain64 = 'team-64.cloudflareaccess.com';
    const jwt64 = signJwt(
      { alg: 'RS256', kid: 'valid-kid', typ: 'JWT' },
      { ...payload, iss: `https://${domain64}` },
      rsa.privateKey,
      'RS256',
    );
    await verifier.verifyJwt(jwt64, { teamDomain: domain64, expectedAud: 'aud-p32' });
    expect(fetchesPerDomain.get(domain64)).toBe(1);

    // Verifying team-0 now triggers a fresh JWKS fetch because it was evicted at cap 64!
    await verifier.verifyJwt(jwt0, { teamDomain: firstDomain, expectedAud: 'aud-p32' });
    expect(fetchesPerDomain.get(firstDomain)).toBe(2);
  });
});
