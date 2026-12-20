import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  CLOUDFLARE_API_TOKEN_KEY,
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CloudflareControlPlaneError,
  CloudflareControlPlaneManager,
  CloudflareService,
  collectExtraCloudflareSecrets,
  formatVaultSecretRef,
  resolveApiToken,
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

describe('mod-cloudflare', () => {
  test('resolveApiToken() enforces operational-token account scoping across manager callers, status(), service helpers, and redaction', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    const opSecretA = ['cf', 'r8', 'opA', 'secret', '1111'].join('_');
    const vaultApiSecret = ['cf', 'r8', 'vaultApi', 'secret', '2222'].join('_');
    const envApiSecret = ['cf', 'r8', 'envApi', 'secret', '3333'].join('_');
    const customMultiSecret = ['cf', 'r8', 'customMulti', 'secret', '4444'].join('_');
    const mintedSecretB = ['cf', 'r8', 'mintedB', 'secret', '5555'].join('_');

    const observedAuthHeaders: Array<{ readonly path: string; readonly method: string; readonly token: string }> = [];
    let forceErrorEchoingSecrets = false;

    const envStore: Record<string, string | undefined> = {};

    const service = new CloudflareService(
      async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');
        const headers = new Headers(init?.headers);
        const auth = headers.get('authorization') ?? '';
        const token = auth.replace(/^Bearer\s+/i, '');
        observedAuthHeaders.push({ path, method, token });

        if (forceErrorEchoingSecrets) {
          return Response.json(
            {
              success: false,
              errors: [{ code: 9109, message: `leak check op=${opSecretA} vault=${vaultApiSecret} env=${envApiSecret}` }],
            },
            { status: 403 },
          );
        }

        if (method === 'GET' && path === '/user/tokens/verify') {
          return Response.json({ success: true, result: { id: 'ver_1', status: 'active' } });
        }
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
          return Response.json({ success: true, result: [] });
        }
        if (method === 'GET' && path === '/user/tokens/permission_groups') {
          return Response.json({
            success: true,
            result: [
              { id: 'pg_tun', name: 'Cloudflare Tunnel Write', scopes: ['com.cloudflare.api.account'] },
            ],
          });
        }
        if (method === 'POST' && path === '/user/tokens') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { name?: string; policies?: unknown[] };
          return Response.json({
            success: true,
            result: {
              id: 'tok_op_B',
              name: body.name ?? 'op-b',
              status: 'active',
              value: mintedSecretB,
              policies: body.policies ?? [],
            },
          });
        }
        if (method === 'GET' && /^\/accounts\/[^/]+\/cfd_tunnel$/.test(path)) {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'GET' && /^\/accounts\/[^/]+\/access\/apps$/.test(path)) {
          return Response.json({ success: true, result: [] });
        }
        if (method === 'POST' && /^\/accounts\/[^/]+\/cfd_tunnel$/.test(path)) {
          const acc = path.split('/')[2] ?? 'acc';
          return Response.json({ success: true, result: { id: `tun_${acc}`, name: 'goodvibes-daemon', status: 'inactive' } });
        }
        if (method === 'GET' && /^\/accounts\/[^/]+\/cfd_tunnel\/[^/]+\/token$/.test(path)) {
          return Response.json({ success: true, result: 'connector-tok-val' });
        }
        return Response.json({ success: true, result: {} });
      },
      envStore,
      {
        db,
        secretStore: vault,
        allowEnvFallback: true,
      },
    );
    const mgr = service.manager;

    // Seed acc_A as active account with acc_A's operational token in vault + config.apiTokenRef
    vault.set(CLOUDFLARE_OPERATIONAL_TOKEN_KEY, opSecretA);
    mgr.operationalTokens.writeRecord({
      version: 1,
      accountId: 'acc_A',
      tokenId: 'tok_op_A',
      tokenName: 'op-a',
      apiTokenRef: formatVaultSecretRef(CLOUDFLARE_OPERATIONAL_TOKEN_KEY),
      signature: 'sig_a',
      createdAt: Date.now(),
    });
    mgr.state.updateConfig({
      enabled: true,
      accountId: 'acc_A',
      apiTokenRef: formatVaultSecretRef(CLOUDFLARE_OPERATIONAL_TOKEN_KEY),
    });

    // 1. Same-account requests (acc_A) MUST resolve acc_A's operational token
    observedAuthHeaders.length = 0;
    const valA = await mgr.validate({ accountId: 'acc_A' });
    expect(valA.valid).toBe(true);
    expect(valA.credentialTier).toBe('vault');
    expect(observedAuthHeaders.every((c) => c.token === opSecretA)).toBe(true);

    const statusA = await mgr.status();
    expect(statusA.configured.apiToken).toBe(true);
    expect(statusA.configured.operationalToken).toBe(true);
    expect(statusA.ready).toBe(true);

    // 2. Foreign-account request (acc_B) with NO CLOUDFLARE_API_TOKEN in vault or env MUST fail with CLOUDFLARE_TOKEN_MISSING
    await expect(mgr.validate({ accountId: 'acc_B' })).rejects.toMatchObject({
      code: 'CLOUDFLARE_TOKEN_MISSING',
    });
    await expect(mgr.discover({ accountId: 'acc_B' })).rejects.toMatchObject({
      code: 'CLOUDFLARE_TOKEN_MISSING',
    });
    await expect(
      mgr.createOperationalToken({
        accountId: 'acc_B',
        components: { workers: false, queues: false, zeroTrustTunnel: true },
        storeApiToken: false,
        returnGeneratedToken: true,
        persistConfig: false,
      }),
    ).rejects.toMatchObject({ code: 'CLOUDFLARE_TOKEN_MISSING' });
    await expect(service.listTunnels('acc_B')).rejects.toMatchObject({
      code: 'CLOUDFLARE_TOKEN_MISSING',
    });
    await expect(mgr.createAccessManager({ accountId: 'acc_B' })).rejects.toMatchObject({
      code: 'CLOUDFLARE_TOKEN_MISSING',
    });

    // 3. Switching config.accountId to acc_B (while only acc_A's operational token is in vault):
    //    status() MUST report configured.apiToken: false, configured.operationalToken: false, ready: false!
    mgr.state.updateConfig({ accountId: 'acc_B' });
    const statusB = await mgr.status();
    expect(statusB.configured.apiToken).toBe(false);
    expect(statusB.configured.operationalToken).toBe(false);
    expect(statusB.credentialTier).toBe('missing');
    expect(statusB.ready).toBe(false);
    expect(statusB.warnings.some((w) => w.includes('no API token is configured'))).toBe(true);

    // 4. Restore config.accountId to acc_A and add env CLOUDFLARE_API_TOKEN:
    //    Foreign-account calls MUST fall through to env CLOUDFLARE_API_TOKEN (NOT acc_A's operational token!)
    mgr.state.updateConfig({ accountId: 'acc_A' });
    envStore['CLOUDFLARE_API_TOKEN'] = envApiSecret;

    observedAuthHeaders.length = 0;
    const valBEnv = await mgr.validate({ accountId: 'acc_B' });
    expect(valBEnv.credentialTier).toBe('env');
    expect(observedAuthHeaders.every((c) => c.token === envApiSecret)).toBe(true);

    // 5. Add vault CLOUDFLARE_API_TOKEN_KEY: foreign-account calls MUST pick vault CLOUDFLARE_API_TOKEN_KEY over env (and skip opSecretA!)
    vault.set(CLOUDFLARE_API_TOKEN_KEY, vaultApiSecret);

    observedAuthHeaders.length = 0;
    const discB = await mgr.discover({ accountId: 'acc_B', includeResources: false });
    expect(discB.selectedAccount?.id).toBe('acc_B');
    expect(observedAuthHeaders.every((c) => c.token === vaultApiSecret)).toBe(true);

    observedAuthHeaders.length = 0;
    const createdB = await mgr.createOperationalToken({
      accountId: 'acc_B',
      components: { workers: false, queues: false, zeroTrustTunnel: true },
      storeApiToken: false,
      returnGeneratedToken: true,
      persistConfig: false,
    });
    expect(createdB.accountId).toBe('acc_B');
    expect(observedAuthHeaders.every((c) => c.token === vaultApiSecret)).toBe(true);

    observedAuthHeaders.length = 0;
    await service.listTunnels('acc_B');
    expect(observedAuthHeaders.every((c) => c.token === vaultApiSecret)).toBe(true);

    observedAuthHeaders.length = 0;
    const accessMgrB = await mgr.createAccessManager({ accountId: 'acc_B' });
    await accessMgrB.listApps('acc_B');
    expect(observedAuthHeaders.every((c) => c.token === vaultApiSecret)).toBe(true);

    // 6. Explicit apiTokenRef pointing at GOODVIBES_CLOUDFLARE_OPERATIONAL_TOKEN MUST enforce
    //    account scoping (fail closed for foreign acc_B, succeed for owning acc_A)
    const explicitForeignResolved = await resolveApiToken(
      {
        secretStore: vault,
        env: envStore,
        allowEnvFallback: true,
        readConfig: () => mgr.state.readConfig(),
        readOperationalTokenRecord: () => mgr.operationalTokens.readRecord(),
      },
      { accountId: 'acc_B', apiTokenRef: formatVaultSecretRef(CLOUDFLARE_OPERATIONAL_TOKEN_KEY) },
    );
    expect(explicitForeignResolved).toEqual({
      value: null,
      tier: 'missing',
      key: CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
    });
    const explicitOwningResolved = await resolveApiToken(
      {
        secretStore: vault,
        env: envStore,
        allowEnvFallback: true,
        readConfig: () => mgr.state.readConfig(),
        readOperationalTokenRecord: () => mgr.operationalTokens.readRecord(),
      },
      { accountId: 'acc_A', apiTokenRef: formatVaultSecretRef(CLOUDFLARE_OPERATIONAL_TOKEN_KEY) },
    );
    expect(explicitOwningResolved).toEqual({
      value: opSecretA,
      tier: 'vault',
      key: CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
    });

    // 7. Symmetry: a custom (non-operational) config.apiTokenRef is still honored for foreign accounts
    const customRef = formatVaultSecretRef('CLOUDFLARE_CUSTOM_MULTI_ACCOUNT_TOKEN');
    vault.set('CLOUDFLARE_CUSTOM_MULTI_ACCOUNT_TOKEN', customMultiSecret);
    mgr.state.updateConfig({ apiTokenRef: customRef });
    observedAuthHeaders.length = 0;
    const valBCustom = await mgr.validate({ accountId: 'acc_B' });
    expect(valBCustom.credentialTier).toBe('vault');
    expect(observedAuthHeaders.every((c) => c.token === customMultiSecret)).toBe(true);

    // 8. Redaction check: collectExtraCloudflareSecrets ALWAYS collects opSecretA, vaultApiSecret, AND envApiSecret
    //    even when config.accountId is acc_B (foreign to opRecord), so ALL stored Cloudflare secrets are redacted!
    mgr.state.updateConfig({ accountId: 'acc_B', apiTokenRef: '' });
    const collected = await collectExtraCloudflareSecrets({
      secretStore: vault,
      env: envStore,
      allowEnvFallback: true,
      readConfig: () => mgr.state.readConfig(),
      readOperationalTokenRecord: () => mgr.operationalTokens.readRecord(),
    });
    expect(collected).toContain(opSecretA);
    expect(collected).toContain(vaultApiSecret);
    expect(collected).toContain(envApiSecret);

    // Verify end-to-end error redaction during a foreign-account API failure echoing all 3 secrets
    forceErrorEchoingSecrets = true;
    try {
      await mgr.validate({ accountId: 'acc_B' });
      throw new Error('Expected validate to throw on HTTP 403');
    } catch (err) {
      expect(err).toBeInstanceOf(CloudflareControlPlaneError);
      const msg = (err as Error).message;
      expect(msg).not.toContain(opSecretA);
      expect(msg).not.toContain(vaultApiSecret);
      expect(msg).not.toContain(envApiSecret);
    }

    await service.dispose();
    db.close();
  });

  test('disable({ revokeOperationalToken: true }) preserves custom config.apiTokenRef and only clears operational apiTokenRef', async () => {
    const db = new Database(':memory:');
    const vault = createInMemoryVault();
    const opSecretA = ['cf', 'r8', 'p31', 'opA', '6666'].join('_');
    const customSecret = ['cf', 'r8', 'p31', 'custom', '7777'].join('_');
    const revokedTokenIds: string[] = [];

    const mgr = new CloudflareControlPlaneManager({
      db,
      secretStore: vault,
      env: {},
      allowEnvFallback: false,
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');
        if (method === 'DELETE' && path.startsWith('/user/tokens/')) {
          revokedTokenIds.push(path.slice('/user/tokens/'.length));
          return Response.json({ success: true, result: { id: path.slice('/user/tokens/'.length) } });
        }
        return Response.json({ success: true, result: {} });
      },
    });

    // Case A: Custom multi-account apiTokenRef in config + operational token record for acc_A
    const customRef = formatVaultSecretRef('CLOUDFLARE_CUSTOM_MULTI_ACCOUNT_TOKEN');
    vault.set('CLOUDFLARE_CUSTOM_MULTI_ACCOUNT_TOKEN', customSecret);
    vault.set(CLOUDFLARE_OPERATIONAL_TOKEN_KEY, opSecretA);
    mgr.operationalTokens.writeRecord({
      version: 1,
      accountId: 'acc_A',
      tokenId: 'tok_op_A1',
      tokenName: 'op-a1',
      apiTokenRef: formatVaultSecretRef(CLOUDFLARE_OPERATIONAL_TOKEN_KEY),
      signature: 'sig_a1',
      createdAt: Date.now(),
    });
    mgr.state.updateConfig({
      enabled: true,
      accountId: 'acc_A',
      apiTokenRef: customRef,
    });

    const disCustom = await mgr.disable({
      accountId: 'acc_A',
      revokeOperationalToken: true,
    });
    expect(disCustom.ok).toBe(true);
    expect(revokedTokenIds).toEqual(['tok_op_A1']);
    expect(mgr.operationalTokens.readRecord()).toBeNull();
    expect(vault.has?.(CLOUDFLARE_OPERATIONAL_TOKEN_KEY)).toBe(false);
    // Custom apiTokenRef MUST be preserved!
    expect(mgr.state.readConfig().apiTokenRef).toBe(customRef);
    expect(vault.has?.('CLOUDFLARE_CUSTOM_MULTI_ACCOUNT_TOKEN')).toBe(true);

    // Case B (inverse / symmetry): config.apiTokenRef points to CLOUDFLARE_OPERATIONAL_TOKEN_KEY -> MUST be cleared to ''
    vault.set(CLOUDFLARE_OPERATIONAL_TOKEN_KEY, opSecretA);
    mgr.operationalTokens.writeRecord({
      version: 1,
      accountId: 'acc_A',
      tokenId: 'tok_op_A2',
      tokenName: 'op-a2',
      apiTokenRef: formatVaultSecretRef(CLOUDFLARE_OPERATIONAL_TOKEN_KEY),
      signature: 'sig_a2',
      createdAt: Date.now(),
    });
    mgr.state.updateConfig({
      enabled: true,
      accountId: 'acc_A',
      apiTokenRef: formatVaultSecretRef(CLOUDFLARE_OPERATIONAL_TOKEN_KEY),
    });

    const disOp = await mgr.disable({
      accountId: 'acc_A',
      revokeOperationalToken: true,
    });
    expect(disOp.ok).toBe(true);
    expect(revokedTokenIds).toEqual(['tok_op_A1', 'tok_op_A2']);
    expect(mgr.operationalTokens.readRecord()).toBeNull();
    expect(mgr.state.readConfig().apiTokenRef).toBe('');

    await mgr.dispose();
    db.close();
  });
});
