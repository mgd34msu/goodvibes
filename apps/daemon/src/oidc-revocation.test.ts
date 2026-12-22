import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver, DriverSession, DriverSessionOptions } from '@goodvibes/driver-core';
import { OIDC_REVOKED_USERS_SETTING_KEY } from './oidc-routes.ts';
import { startDaemon, type RunningDaemon } from './server.ts';

const daemons: RunningDaemon[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (daemons.length > 0) {
    const d = daemons.pop()!;
    try {
      await d.stop();
    } catch {
      // ignore already stopped
    }
  }
  while (servers.length > 0) {
    servers.pop()!.stop(true);
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createStubDriver(): AgentDriver {
  const caps = {
    streaming: true,
    tools: true,
    steer: false,
    rollback: false,
    usageProbe: false,
  };
  return {
    id: 'native',
    displayName: 'Stub native',
    capabilities: caps,
    async probeStatus() {
      return {
        id: 'native',
        displayName: 'Stub native',
        installed: true,
        authenticated: true,
        models: ['native-model'],
        capabilities: caps,
      };
    },
    async startSession(cfg: DriverSessionOptions): Promise<DriverSession> {
      return {
        sessionId: cfg.sessionId,
        driverId: 'native',
        async sendTurn(prompt: string, callbacks) {
          const reply = `Reply: ${prompt.slice(0, 60)}`;
          callbacks.onDelta(reply);
          return { content: reply, cancelled: false };
        },
        async interrupt() {},
        async stop() {},
      };
    },
  };
}

async function callRpc(
  url: string,
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const resp = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ id: '1', method, params }),
  });
  const text = await resp.text();
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    body = { raw: text };
  }
  return { status: resp.status, body };
}

function extractCookieValue(setCookies: readonly string[], name: string): string {
  for (const line of setCookies) {
    const firstPart = line.split(';')[0] ?? '';
    const eq = firstPart.indexOf('=');
    if (eq > 0 && firstPart.slice(0, eq).trim() === name) {
      return firstPart.slice(eq + 1).trim();
    }
  }
  return '';
}

function startMockOidcIdp(): {
  readonly issuerBase: string;
  setSubject: (sub: string, email: string, groups?: readonly string[]) => void;
  setLastParams: (codeChallenge: string, nonce: string, clientId: string) => void;
} {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubJwk = publicKey.export({ format: 'jwk' });
  const kid = 'oidc-revocation-test-key';
  let issuerBase = '';
  let currentSub = 'user-alice';
  let currentEmail = 'alice@example.test';
  let currentGroups: readonly string[] = ['editors'];
  let lastCodeChallenge = '';
  let lastNonce = '';
  let lastClientId = 'gv-revocation-client';

  const signJwt = (header: Record<string, unknown>, payload: Record<string, unknown>): string => {
    const h = Buffer.from(JSON.stringify(header)).toString('base64url');
    const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signer = createSign('RSA-SHA256');
    signer.update(`${h}.${p}`);
    signer.end();
    return `${h}.${p}.${signer.sign(privateKey).toString('base64url')}`;
  };

  const srv = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === '/.well-known/openid-configuration') {
        return Response.json({
          issuer: issuerBase,
          authorization_endpoint: `${issuerBase}/authorize`,
          token_endpoint: `${issuerBase}/token`,
          jwks_uri: `${issuerBase}/jwks`,
        });
      }
      if (u.pathname === '/jwks') {
        return Response.json({ keys: [{ ...pubJwk, kid, alg: 'RS256', use: 'sig' }] });
      }
      if (u.pathname === '/token' && req.method === 'POST') {
        const form = new URLSearchParams(await req.text());
        const verifier = form.get('code_verifier') ?? '';
        const computedChallenge = createHash('sha256').update(verifier).digest('base64url');
        if (!verifier || computedChallenge !== lastCodeChallenge) {
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        const nowSec = Math.floor(Date.now() / 1000);
        const idToken = signJwt(
          { alg: 'RS256', typ: 'JWT', kid },
          {
            iss: issuerBase,
            sub: currentSub,
            aud: lastClientId,
            exp: nowSec + 300,
            nonce: lastNonce,
            email: currentEmail,
            email_verified: true,
            name: currentSub,
            groups: [...currentGroups],
          },
        );
        return Response.json({
          token_type: 'Bearer',
          access_token: 'mock-access-tok',
          id_token: idToken,
        });
      }
      return new Response('Not Found', { status: 404 });
    },
  });
  servers.push(srv);
  issuerBase = `http://127.0.0.1:${srv.port}`;

  return {
    issuerBase,
    setSubject: (sub, email, groups = ['editors']) => {
      currentSub = sub;
      currentEmail = email;
      currentGroups = groups;
    },
    setLastParams: (codeChallenge, nonce, clientId) => {
      lastCodeChallenge = codeChallenge;
      lastNonce = nonce;
      lastClientId = clientId;
    },
  };
}

async function performOidcCallback(
  daemonUrl: string,
  idp: ReturnType<typeof startMockOidcIdp>,
): Promise<Response> {
  const startResp = await fetch(`${daemonUrl}/api/auth/oidc/start`, { redirect: 'manual' });
  expect(startResp.status).toBe(302);
  const authUrl = new URL(startResp.headers.get('location') ?? '');
  idp.setLastParams(
    authUrl.searchParams.get('code_challenge') ?? '',
    authUrl.searchParams.get('nonce') ?? '',
    authUrl.searchParams.get('client_id') ?? '',
  );
  const state = authUrl.searchParams.get('state') ?? '';
  const txCookie = extractCookieValue(startResp.headers.getSetCookie(), 'gv_oidc_tx');
  return fetch(
    `${daemonUrl}/api/auth/oidc/callback?code=code-${state.slice(0, 6)}&state=${encodeURIComponent(state)}`,
    {
      redirect: 'manual',
      headers: {
        cookie: `gv_oidc_tx=${txCookie}`,
        accept: 'application/json',
      },
    },
  );
}

describe('OIDC durable user revocation & unrevocation', () => {
  test('legacy pre-upgrade revocation records without blocked field fail closed immediately and revocation persists across daemon restarts', async () => {
    const dataDir = makeTempDir('gv-oidc-rev-persist-');
    const wsDir = makeTempDir('gv-oidc-rev-ws-');
    const idp = startMockOidcIdp();

    let daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [createStubDriver()],
    });
    daemons.push(daemon);

    let ownerAuth = { authorization: `Bearer ${daemon.token}` };
    const proj = (await callRpc(daemon.url, ownerAuth, 'project.upsert', { name: 'WS', path: wsDir })).body['result'] as { id: string };
    const sess = (await callRpc(daemon.url, ownerAuth, 'session.create', { projectId: proj.id, title: 'Revocation Check' })).body['result'] as { id: string };
    await callRpc(daemon.url, ownerAuth, 'auth.oidc.configure', {
      enabled: true,
      issuerUrl: idp.issuerBase,
      clientId: 'gv-revocation-client',
      redirectUri: `${daemon.url}/api/auth/oidc/callback`,
      roleMapping: { editors: 'editor' },
      defaultRole: 'viewer',
      workspaceIds: [proj.id],
      allowInsecureLoopback: true,
    });

    // Simulate pre-upgrade persisted record with NO `blocked` property
    daemon.sink.setSetting(OIDC_REVOKED_USERS_SETTING_KEY, {
      'user-legacy': {
        revokedAt: 1700000000000,
        epoch: 3,
        reason: 'legacy-offboard',
      },
    });

    // Legacy record must immediately appear in auth.oidc.status and block OIDC callback
    const statusLegacy = await callRpc(daemon.url, ownerAuth, 'auth.oidc.status', {});
    expect(statusLegacy.status).toBe(200);
    const legacyResult = statusLegacy.body['result'] as {
      revokedUsersCount: number;
      revokedUsers: Array<{ userId: string; epoch: number; reason?: string }>;
    };
    expect(legacyResult.revokedUsersCount).toBe(1);
    expect(legacyResult.revokedUsers[0]).toMatchObject({
      userId: 'user-legacy',
      epoch: 3,
      reason: 'legacy-offboard',
    });

    idp.setSubject('user-legacy', 'legacy@example.test');
    const legacyCb = await performOidcCallback(daemon.url, idp);
    expect(legacyCb.status).toBe(403);
    expect(((await legacyCb.json()) as { code: string }).code).toBe('USER_REVOKED');
    expect(legacyCb.headers.getSetCookie().some((c) => c.startsWith('gv_session='))).toBe(false);

    // Revoke user-alice normally, then restart the daemon on the same DB
    const revAlice = await callRpc(daemon.url, ownerAuth, 'auth.oidc.revokeUser', {
      userId: 'user-alice',
      reason: 'security-review',
    });
    expect(revAlice.status).toBe(200);

    await daemon.stop();
    daemons.pop();

    daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [createStubDriver()],
    });
    daemons.push(daemon);
    ownerAuth = { authorization: `Bearer ${daemon.token}` };

    // Update redirectUri for new ephemeral port after restart
    await callRpc(daemon.url, ownerAuth, 'auth.oidc.configure', {
      enabled: true,
      issuerUrl: idp.issuerBase,
      clientId: 'gv-revocation-client',
      redirectUri: `${daemon.url}/api/auth/oidc/callback`,
      roleMapping: { editors: 'editor' },
      defaultRole: 'viewer',
      workspaceIds: [proj.id],
      allowInsecureLoopback: true,
    });

    // After restart, user-alice is STILL blocked at OIDC callback and listed in status
    idp.setSubject('user-alice', 'alice@example.test');
    const afterRestartCb = await performOidcCallback(daemon.url, idp);
    expect(afterRestartCb.status).toBe(403);
    expect(((await afterRestartCb.json()) as { code: string }).code).toBe('USER_REVOKED');

    const statusAfterRestart = await callRpc(daemon.url, ownerAuth, 'auth.oidc.status', {});
    const afterRestartRes = statusAfterRestart.body['result'] as {
      revokedUsersCount: number;
      revokedUsers: Array<{ userId: string }>;
    };
    expect(afterRestartRes.revokedUsersCount).toBe(2);
    expect(afterRestartRes.revokedUsers.map((u) => u.userId).sort()).toEqual(['user-alice', 'user-legacy']);

    // Unrevoke -> login at epoch 2 -> re-revoke bumps epoch to 2 and kills new session + blocks again
    const unrevAlice = await callRpc(daemon.url, ownerAuth, 'auth.oidc.unrevokeUser', { userId: 'user-alice' });
    expect(unrevAlice.status).toBe(200);
    const login2 = await performOidcCallback(daemon.url, idp);
    expect(login2.status).toBe(200);
    const login2Body = (await login2.json()) as { epoch: number };
    expect(login2Body.epoch).toBe(2);
    const cookie2 = extractCookieValue(login2.headers.getSetCookie(), 'gv_session');
    expect(cookie2).toBeTruthy();

    // Cookie2 works for workspace session access
    const cookie2Valid = await callRpc(
      daemon.url,
      { cookie: `gv_session=${cookie2}`, origin: daemon.url },
      'session.detail',
      { sessionId: sess.id },
    );
    expect(cookie2Valid.status).toBe(200);

    // Non-admin OIDC editor cannot call auth.oidc.unrevokeUser
    const nonAdminUnrev = await callRpc(
      daemon.url,
      { cookie: `gv_session=${cookie2}`, origin: daemon.url },
      'auth.oidc.unrevokeUser',
      { userId: 'user-legacy' },
    );
    expect(nonAdminUnrev.status).toBe(403);

    // Re-revoking user-alice bumps epoch monotonically to 2 and kills cookie2
    const reRev = await callRpc(daemon.url, ownerAuth, 'auth.oidc.revokeUser', {
      userId: 'user-alice',
      reason: 'second-incident',
    });
    expect(reRev.status).toBe(200);
    expect((reRev.body['result'] as { epoch: number }).epoch).toBe(2);

    const cookie2AfterReRev = await callRpc(
      daemon.url,
      { cookie: `gv_session=${cookie2}`, origin: daemon.url },
      'session.detail',
      { sessionId: sess.id },
    );
    expect(cookie2AfterReRev.status).toBe(401);

    const blockedAgain = await performOidcCallback(daemon.url, idp);
    expect(blockedAgain.status).toBe(403);
    expect(((await blockedAgain.json()) as { code: string }).code).toBe('USER_REVOKED');
  });

  test('auth.oidc.unrevokeUser preserves cluster authority revocation tombstones and returns warning', async () => {
    const dataDir = makeTempDir('gv-oidc-rev-cluster-');
    const wsDir = makeTempDir('gv-oidc-rev-cluster-ws-');
    const idp = startMockOidcIdp();

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [createStubDriver()],
    });
    daemons.push(daemon);

    const ownerAuth = { authorization: `Bearer ${daemon.token}` };
    const proj = (await callRpc(daemon.url, ownerAuth, 'project.upsert', { name: 'WS', path: wsDir })).body['result'] as { id: string };
    await callRpc(daemon.url, ownerAuth, 'modules.setEnabled', { moduleId: 'mod-cluster', enabled: true });
    const grp = await callRpc(daemon.url, ownerAuth, 'cluster.group.create', {
      name: 'revocation-test-mesh',
    });
    expect(grp.status).toBe(200);

    await callRpc(daemon.url, ownerAuth, 'auth.oidc.configure', {
      enabled: true,
      issuerUrl: idp.issuerBase,
      clientId: 'gv-revocation-client',
      redirectUri: `${daemon.url}/api/auth/oidc/callback`,
      roleMapping: { editors: 'editor' },
      defaultRole: 'viewer',
      workspaceIds: [proj.id],
      allowInsecureLoopback: true,
    });

    // Revoking propagates a permanent tombstone into cluster authority
    const rev = await callRpc(daemon.url, ownerAuth, 'auth.oidc.revokeUser', {
      userId: 'user-alice',
      reason: 'cluster-wide-ban',
    });
    expect(rev.status).toBe(200);

    // Local unrevoke clears local flag but warns and keeps cluster tombstone active
    const unrev = await callRpc(daemon.url, ownerAuth, 'auth.oidc.unrevokeUser', {
      userId: 'user-alice',
    });
    expect(unrev.status).toBe(200);
    const unrevRes = unrev.body['result'] as {
      ok: boolean;
      revoked: boolean;
      localRevoked: boolean;
      clusterRevoked?: boolean;
      warning?: string;
    };
    expect(unrevRes.ok).toBe(true);
    expect(unrevRes.localRevoked).toBe(false);
    expect(unrevRes.clusterRevoked).toBe(true);
    expect(unrevRes.revoked).toBe(true);
    expect(unrevRes.warning).toContain('cluster authority');

    // Cluster tombstone STILL blocks OIDC callback
    idp.setSubject('user-alice', 'alice@example.test');
    const cbResp = await performOidcCallback(daemon.url, idp);
    expect(cbResp.status).toBe(403);
    const cbBody = (await cbResp.json()) as { code: string; message: string };
    expect(cbBody.code).toBe('USER_REVOKED');
    expect(cbBody.message).toContain('cluster authority');
  });

  test('auth.oidc.configure and auth.oidc.status report openToAllVerifiedAccounts and warning when allowlists are blank', async () => {
    const dataDir = makeTempDir('gv-oidc-open-warn-');
    const idp = startMockOidcIdp();

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [createStubDriver()],
    });
    daemons.push(daemon);

    const ownerAuth = { authorization: `Bearer ${daemon.token}` };

    // Unconfigured status is not open
    const initialStatus = await callRpc(daemon.url, ownerAuth, 'auth.oidc.status', {});
    expect(initialStatus.status).toBe(200);
    expect((initialStatus.body['result'] as { openToAllVerifiedAccounts: boolean; warning?: string }).openToAllVerifiedAccounts).toBe(false);
    expect((initialStatus.body['result'] as { warning?: string }).warning).toBeUndefined();

    // Enabled with blank allowlists -> openToAllVerifiedAccounts: true + warning mentioning defaultRole
    const openCfg = await callRpc(daemon.url, ownerAuth, 'auth.oidc.configure', {
      enabled: true,
      issuerUrl: idp.issuerBase,
      clientId: 'gv-open-client',
      redirectUri: `${daemon.url}/api/auth/oidc/callback`,
      defaultRole: 'editor',
      allowedEmails: [],
      allowedEmailDomains: [],
      allowInsecureLoopback: true,
    });
    expect(openCfg.status).toBe(200);
    const openCfgRes = openCfg.body['result'] as { openToAllVerifiedAccounts: boolean; warning?: string };
    expect(openCfgRes.openToAllVerifiedAccounts).toBe(true);
    expect(openCfgRes.warning).toContain('editor');

    const openStatus = await callRpc(daemon.url, ownerAuth, 'auth.oidc.status', {});
    expect(openStatus.status).toBe(200);
    const openStatusRes = openStatus.body['result'] as { openToAllVerifiedAccounts: boolean; warning?: string };
    expect(openStatusRes.openToAllVerifiedAccounts).toBe(true);
    expect(openStatusRes.warning).toContain('editor');

    // Adding an allowedEmailDomain clears openToAllVerifiedAccounts and warning
    const restrictedCfg = await callRpc(daemon.url, ownerAuth, 'auth.oidc.configure', {
      enabled: true,
      issuerUrl: idp.issuerBase,
      clientId: 'gv-open-client',
      redirectUri: `${daemon.url}/api/auth/oidc/callback`,
      defaultRole: 'editor',
      allowedEmailDomains: ['example.test'],
      allowInsecureLoopback: true,
    });
    expect(restrictedCfg.status).toBe(200);
    const restrictedRes = restrictedCfg.body['result'] as { openToAllVerifiedAccounts: boolean; warning?: string };
    expect(restrictedRes.openToAllVerifiedAccounts).toBe(false);
    expect(restrictedRes.warning).toBeUndefined();

    const restrictedStatus = await callRpc(daemon.url, ownerAuth, 'auth.oidc.status', {});
    const restrictedStatusRes = restrictedStatus.body['result'] as { openToAllVerifiedAccounts: boolean; warning?: string };
    expect(restrictedStatusRes.openToAllVerifiedAccounts).toBe(false);
    expect(restrictedStatusRes.warning).toBeUndefined();
  });
});
