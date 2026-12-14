import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLOUDFLARE_API_TOKEN_KEY,
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  CloudflareAccessJwtVerifier,
  CloudflareControlPlaneManager,
  CloudflareTunnelConnector,
  isPlaceholderHostname,
  normalizeProvisionHostnames,
  type CloudflareProvisionStep,
  type CloudflareSecretStorePort,
} from './index.ts';

function b64url(data: Buffer | string): string {
  return Buffer.from(data)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function signEs256Jwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: KeyObject,
): string {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const sig = cryptoSign('sha256', Buffer.from(`${h}.${p}`, 'ascii'), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return `${h}.${p}.${b64url(sig)}`;
}

function createDeferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('mod-cloudflare Milestone K burn-down regressions (MJ-CF-1..5)', () => {
  test('[MJ-CF-1] CloudflareAccessJwtVerifier coalesces concurrent in-flight JWKS fetches and fences stale writes across clearCache()', async () => {
    const ec1 = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const ec2 = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk1 = { ...(ec1.publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'ec-k1', use: 'sig', alg: 'ES256' };
    const jwk2 = { ...(ec2.publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'ec-k2', use: 'sig', alg: 'ES256' };

    const teamDomain = 'coalesce-team.cloudflareaccess.com';
    const expectedIss = `https://${teamDomain}`;
    const expectedAud = 'aud-milestone-k-cf1';
    const nowMs = 1_760_000_000_000;
    const nowSec = Math.floor(nowMs / 1_000);

    const jwt1 = signEs256Jwt(
      { alg: 'ES256', kid: 'ec-k1', typ: 'JWT' },
      { iss: expectedIss, aud: [expectedAud], sub: 'u1', iat: nowSec - 10, exp: nowSec + 3600 },
      ec1.privateKey,
    );
    const jwt2 = signEs256Jwt(
      { alg: 'ES256', kid: 'ec-k2', typ: 'JWT' },
      { iss: expectedIss, aud: [expectedAud], sub: 'u2', iat: nowSec - 10, exp: nowSec + 3600 },
      ec2.privateKey,
    );

    const gates: Array<ReturnType<typeof createDeferred<Response>>> = [];
    let fetchCount = 0;

    const verifier = new CloudflareAccessJwtVerifier({
      nowFn: () => nowMs,
      fetchImpl: async () => {
        fetchCount += 1;
        const gate = createDeferred<Response>();
        gates.push(gate);
        return gate.promise;
      },
    });

    // 1. Two concurrent verifications on a cold cache MUST coalesce to ONE network fetch
    const p1 = verifier.verifyJwt(jwt1, { teamDomain, expectedAud });
    const p2 = verifier.verifyJwt(jwt1, { teamDomain, expectedAud });
    await Promise.resolve();
    expect(fetchCount).toBe(1);
    expect(gates.length).toBe(1);

    // 2. Call clearCache() BEFORE fetch #1 resolves, then start a verification for jwt2 (fetch #2)
    verifier.clearCache();
    const p3 = verifier.verifyJwt(jwt2, { teamDomain, expectedAud });
    await Promise.resolve();
    expect(fetchCount).toBe(2);
    expect(gates.length).toBe(2);

    // 3. Resolve stale fetch #1 first (gen 0 != cacheGen 1): p1/p2 succeed, but stale entry MUST NOT pollute jwksCache
    //    AND its finally MUST NOT delete fetch #2 from inFlightJwks!
    gates[0]!.resolve(new Response(JSON.stringify({ keys: [jwk1] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.valid).toBe(true);
    expect(r2.valid).toBe(true);

    // A concurrent verification for jwt2 MUST still coalesce with in-flight fetch #2 (no fetch #3!)
    const p4 = verifier.verifyJwt(jwt2, { teamDomain, expectedAud });
    await Promise.resolve();
    expect(fetchCount).toBe(2);

    // 4. Resolve fetch #2 (gen 1 === cacheGen 1): populates jwksCache with jwk2 only
    gates[1]!.resolve(new Response(JSON.stringify({ keys: [jwk2] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    const [r3, r4] = await Promise.all([p3, p4]);
    expect(r3.valid).toBe(true);
    expect(r4.valid).toBe(true);

    // 5. Verify jwksCache holds jwk2 (NOT stale jwk1): jwt2 hits cache (still fetchCount === 2),
    //    while jwt1 is unknown-kid within minRefreshIntervalMs cooldown -> 401 UNKNOWN_KID
    const r5 = await verifier.verifyJwt(jwt2, { teamDomain, expectedAud });
    expect(r5.valid).toBe(true);
    expect(fetchCount).toBe(2);
    await expect(verifier.verifyJwt(jwt1, { teamDomain, expectedAud })).rejects.toThrow(/Unknown Cloudflare Access JWT key id/i);
  });

  test('[MJ-CF-2] disable({ clearVaultSecrets: true }) warns when secretStore.delete is missing and preserves operational record/apiTokenRef if operational token deletion fails', async () => {
    const seededOpRecord = {
      version: 1 as const,
      accountId: 'acc_cf2',
      tokenId: 'tok_cf2',
      tokenName: 'op-cf2',
      apiTokenRef: `vault:${CLOUDFLARE_OPERATIONAL_TOKEN_KEY}`,
      signature: '{"accountId":"acc_cf2"}',
      createdAt: 1_760_000_000_000,
    };

    // (A) secretStore without delete() -> emits warning, does NOT clear record or apiTokenRef
    const readOnlyStore: CloudflareSecretStorePort = {
      get: async (k) => (k === CLOUDFLARE_OPERATIONAL_TOKEN_KEY ? 'placeholder-op-token-a' : undefined),
      set: async () => undefined,
    };
    const mgrReadOnly = new CloudflareControlPlaneManager({
      secretStore: readOnlyStore,
      allowEnvFallback: false,
    });
    mgrReadOnly.state.updateConfig({
      enabled: true,
      accountId: 'acc_cf2',
      apiTokenRef: `vault:${CLOUDFLARE_OPERATIONAL_TOKEN_KEY}`,
      tunnelTokenRef: `vault:${CLOUDFLARE_TUNNEL_TOKEN_KEY}`,
    });
    mgrReadOnly.operationalTokens.writeRecord(seededOpRecord);

    const resReadOnly = await mgrReadOnly.disable({ clearVaultSecrets: true });
    const stepA = resReadOnly.steps.find((s) => s.name === 'clear-vault-secrets');
    expect(stepA?.status).toBe('warning');
    expect(mgrReadOnly.operationalTokens.readRecord()).not.toBeNull();
    expect(mgrReadOnly.state.readConfig().apiTokenRef).toBe(`vault:${CLOUDFLARE_OPERATIONAL_TOKEN_KEY}`);
    expect(mgrReadOnly.state.readConfig().tunnelTokenRef).toBe(`vault:${CLOUDFLARE_TUNNEL_TOKEN_KEY}`);
    await mgrReadOnly.dispose();

    // (B) secretStore.delete fails ONLY for CLOUDFLARE_OPERATIONAL_TOKEN_KEY ->
    //     warns, does NOT clear operational record or apiTokenRef, while clearing tunnelTokenRef whose key succeeded
    const deletedKeys: string[] = [];
    const partialDeleteStore: CloudflareSecretStorePort = {
      get: async () => undefined,
      set: async () => undefined,
      delete: async (key) => {
        if (key === CLOUDFLARE_OPERATIONAL_TOKEN_KEY) {
          throw new Error('vault locked for operational key');
        }
        deletedKeys.push(key);
      },
    };
    const mgrPartial = new CloudflareControlPlaneManager({
      secretStore: partialDeleteStore,
      allowEnvFallback: false,
    });
    mgrPartial.state.updateConfig({
      enabled: true,
      accountId: 'acc_cf2',
      apiTokenRef: `vault:${CLOUDFLARE_OPERATIONAL_TOKEN_KEY}`,
      tunnelTokenRef: `vault:${CLOUDFLARE_TUNNEL_TOKEN_KEY}`,
    });
    mgrPartial.operationalTokens.writeRecord(seededOpRecord);

    const resPartial = await mgrPartial.disable({ clearVaultSecrets: true });
    const stepB = resPartial.steps.find((s) => s.name === 'clear-vault-secrets');
    expect(stepB?.status).toBe('warning');
    expect(stepB?.message).toContain(CLOUDFLARE_OPERATIONAL_TOKEN_KEY);
    expect(deletedKeys).toContain(CLOUDFLARE_API_TOKEN_KEY);
    expect(deletedKeys).toContain(CLOUDFLARE_TUNNEL_TOKEN_KEY);
    expect(mgrPartial.operationalTokens.readRecord()?.tokenId).toBe('tok_cf2');
    expect(mgrPartial.state.readConfig().apiTokenRef).toBe(`vault:${CLOUDFLARE_OPERATIONAL_TOKEN_KEY}`);
    expect(mgrPartial.state.readConfig().tunnelTokenRef).toBe('');
    await mgrPartial.dispose();
  });

  test('[MJ-CF-3] CloudflareTunnelConnector.start() catches launch() throws, cleans up state/paths, sets redacted failed status, and rethrows redacted error', async () => {
    const rawSecret = 'cf-tunnel-secret-never-leak-987654';
    const tempDir = mkdtempSync(join(tmpdir(), 'gv-cf3-'));
    try {
      // Case 1: launch() throws during supportsTokenFile probe with raw token in error message
      const connector = new CloudflareTunnelConnector({
        findBinary: () => '/usr/bin/cloudflared',
        tokenDelivery: 'auto',
        supportsTokenFile: async () => {
          throw new Error(`probe boom leaking ${rawSecret}`);
        },
        cwd: tempDir,
      });

      let caught: Error | null = null;
      try {
        await connector.start({ tunnelId: 'tun_cf3', token: rawSecret });
      } catch (err) {
        caught = err as Error;
      }
      expect(caught).not.toBeNull();
      expect(caught!.message).not.toContain(rawSecret);
      expect(caught!.message).toContain('probe boom');

      const st = connector.status();
      expect(st.state).toBe('failed');
      expect(st.tunnelId).toBe('tun_cf3');
      expect(st.detail).not.toContain(rawSecret);

      // Case 2: launch() throws AFTER creating token file (Security invariant violated when binary path leaks token)
      //         -> start() cleans up token file, sets redacted failed status, and rethrows redacted error
      const tokenFolder = mkdtempSync(join(tmpdir(), 'gv-cf3-tok-'));
      try {
        const connectorSecViolation = new CloudflareTunnelConnector({
          findBinary: () => `/usr/bin/cloudflared-${rawSecret}`,
          tokenDelivery: 'token-file',
          tokenFileFolder: tokenFolder,
          cwd: tempDir,
        });
        let secErr: Error | null = null;
        try {
          await connectorSecViolation.start({ tunnelId: 'tun_sec', token: rawSecret });
        } catch (err) {
          secErr = err as Error;
        }
        expect(secErr).not.toBeNull();
        expect(secErr!.message).toContain('Security invariant violated');
        expect(secErr!.message).not.toContain(rawSecret);
        expect(connectorSecViolation.status().state).toBe('failed');
        expect(connectorSecViolation.status().tunnelId).toBe('tun_sec');
        expect(connectorSecViolation.status().detail).not.toContain(rawSecret);
        // Verify token file was cleaned up inside tokenFolder
        const remainingEntries = (await import('node:fs')).readdirSync(tokenFolder);
        expect(remainingEntries).toEqual([]);
        await connectorSecViolation.dispose();
      } finally {
        if (existsSync(tokenFolder)) rmSync(tokenFolder, { recursive: true, force: true });
      }

      // Case 3: concurrent stop() while launch() is pending -> throw from stale startGen does NOT overwrite 'stopped'
      const probeGate = createDeferred<boolean>();
      const connectorRace = new CloudflareTunnelConnector({
        findBinary: () => '/usr/bin/cloudflared',
        tokenDelivery: 'auto',
        supportsTokenFile: async () => probeGate.promise,
        cwd: tempDir,
      });
      const startPromise = connectorRace.start({ tunnelId: 'tun_race', token: rawSecret });
      await Promise.resolve();
      const stopPromise = connectorRace.stop();
      probeGate.reject(new Error(`late failure with ${rawSecret}`));

      let raceErr: Error | null = null;
      try {
        await startPromise;
      } catch (err) {
        raceErr = err as Error;
      }
      await stopPromise;
      expect(raceErr).not.toBeNull();
      expect(raceErr!.message).not.toContain(rawSecret);
      // Stale generation must not overwrite status to 'failed'
      expect(connectorRace.status().state).not.toBe('failed');

      await connector.dispose();
      await connectorRace.dispose();
    } finally {
      if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('[MJ-CF-4] normalizeProvisionHostnames guards empty daemonHostname/workerHostname so no malformed empty-interpolation warning steps are emitted', () => {
    expect(isPlaceholderHostname('')).toBe(true);

    const emptySteps: CloudflareProvisionStep[] = [];
    const emptyRes = normalizeProvisionHostnames({
      zoneName: '',
      workerName: 'goodvibes-control-plane',
      daemonHostname: '',
      workerHostname: '',
      needsDaemonHostname: true,
      needsWorkerHostname: true,
      steps: emptySteps,
    });
    expect(emptyRes).toEqual({ daemonHostname: '', workerHostname: '' });
    expect(emptySteps).toEqual([]);

    // Non-empty placeholder hostnames without zone still produce well-formed warning steps
    const placeholderSteps: CloudflareProvisionStep[] = [];
    const placeholderRes = normalizeProvisionHostnames({
      zoneName: '',
      workerName: 'goodvibes-control-plane',
      daemonHostname: 'daemon.example.com',
      workerHostname: 'worker.example.com',
      needsDaemonHostname: true,
      needsWorkerHostname: true,
      steps: placeholderSteps,
    });
    expect(placeholderRes).toEqual({ daemonHostname: '', workerHostname: '' });
    expect(placeholderSteps).toHaveLength(2);
    expect(placeholderSteps[0]!.message).toContain('daemon.example.com');
    expect(placeholderSteps[1]!.message).toContain('worker.example.com');
  });

  test('[MJ-CF-5] createOperationalToken wraps operationalTokens.writeRecord() and persistOperationalTokenConfig() atomically with rollback on throw (both in-memory and SQLite)', async () => {
    const buildFetch = (): ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) => {
      return async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        const path = url.pathname.replace('/client/v4', '');
        if (method === 'GET' && path === '/accounts') {
          return Response.json({ success: true, result: [{ id: 'acc_cf5', name: 'CF5' }] });
        }
        if (method === 'GET' && path === '/user/tokens/permission_groups') {
          return Response.json({
            success: true,
            result: [
              { id: 'pg_workers', name: 'Workers Scripts Write', scopes: ['com.cloudflare.api.account'] },
              { id: 'pg_queues', name: 'Queues Write', scopes: ['com.cloudflare.api.account'] },
              { id: 'pg_acct', name: 'Account Settings Read', scopes: ['com.cloudflare.api.account'] },
            ],
          });
        }
        if (method === 'POST' && path === '/user/tokens') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { policies: unknown[] };
          return Response.json({
            success: true,
            result: {
              id: 'tok_new_cf5',
              name: 'op-cf5',
              status: 'active',
              value: 'placeholder-generated-op-token-cf5',
              policies: body.policies,
            },
          });
        }
        return Response.json({ success: true, result: {} });
      };
    };

    const vaultMap = new Map<string, string>();
    const secretStore: CloudflareSecretStorePort = {
      get: async (k) => vaultMap.get(k),
      set: async (k, v) => { vaultMap.set(k, v); },
      delete: async (k) => { vaultMap.delete(k); },
    };

    // (A) In-memory mode: if state.updateConfig throws inside runInTransaction,
    //     operationalTokens.readRecord() MUST roll back to its previous snapshot!
    const mgrMem = new CloudflareControlPlaneManager({
      secretStore,
      fetchImpl: buildFetch(),
      allowEnvFallback: false,
      nowFn: () => 1_760_000_000_000,
    });
    const prevRecord = {
      version: 1 as const,
      accountId: 'acc_prev',
      tokenId: 'tok_prev',
      tokenName: 'op-prev',
      apiTokenRef: `vault:${CLOUDFLARE_OPERATIONAL_TOKEN_KEY}`,
      signature: '{"accountId":"acc_prev"}',
      createdAt: 1_750_000_000_000,
    };
    mgrMem.operationalTokens.writeRecord(prevRecord);
    mgrMem.state.updateConfig({ accountId: 'acc_prev' });

    const origUpdateConfig = mgrMem.state.updateConfig.bind(mgrMem.state);
    mgrMem.state.updateConfig = () => {
      throw new Error('simulated config persist failure');
    };

    await expect(
      mgrMem.createOperationalToken({
        bootstrapToken: 'placeholder-bootstrap-token-cf5',
        accountId: 'acc_cf5',
        components: { workers: true, queues: true },
        reuse: false,
      }),
    ).rejects.toThrow('simulated config persist failure');

    expect(mgrMem.operationalTokens.readRecord()?.tokenId).toBe('tok_prev');
    expect(mgrMem.state.readConfig().accountId).toBe('acc_prev');
    mgrMem.state.updateConfig = origUpdateConfig;
    await mgrMem.dispose();

    // (B) SQLite mode: DB transaction rolls back operational token row when updateConfig throws
    const tempDir = mkdtempSync(join(tmpdir(), 'gv-cf5-db-'));
    try {
      const dbPath = join(tempDir, 'cf5.sqlite');
      writeFileSync(dbPath, '');
      const db = new Database(dbPath);
      const mgrDb = new CloudflareControlPlaneManager({
        db,
        secretStore,
        fetchImpl: buildFetch(),
        allowEnvFallback: false,
        nowFn: () => 1_760_000_000_000,
      });
      mgrDb.operationalTokens.writeRecord(prevRecord);
      mgrDb.state.updateConfig({ accountId: 'acc_prev' });

      mgrDb.state.updateConfig = () => {
        throw new Error('simulated sqlite config failure');
      };

      await expect(
        mgrDb.createOperationalToken({
          bootstrapToken: 'placeholder-bootstrap-token-cf5',
          accountId: 'acc_cf5',
          components: { workers: true, queues: true },
          reuse: false,
        }),
      ).rejects.toThrow('simulated sqlite config failure');

      expect(mgrDb.operationalTokens.readRecord()?.tokenId).toBe('tok_prev');
      expect(mgrDb.state.readConfig().accountId).toBe('acc_prev');
      await mgrDb.dispose();
      db.close();
    } finally {
      if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
