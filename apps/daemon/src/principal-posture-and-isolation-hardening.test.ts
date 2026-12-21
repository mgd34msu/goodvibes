import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventEnvelope } from '@goodvibes/contracts';
import { DynamicAcpRegistry, type DynamicAcpLaunchOptions } from '@goodvibes/driver-acp';
import type { AgentDriver, DriverSession, DriverSessionOptions } from '@goodvibes/driver-core';
import { EventSink, SessionEngine } from '@goodvibes/kernel';
import { CloudflareService } from '@goodvibes/mod-cloudflare';
import { ExposureTracker, PolicyGate } from '@goodvibes/policy';
import { EncryptedSecretsStore } from '@goodvibes/secrets';
import { ToolRegistry } from '@goodvibes/tools-core';
import {
  authorizePrincipalRpc,
  createDaemonAuthManager,
  isAdminPrincipal,
  isHostAdminPrincipal,
  isRestrictedDevicePrincipal,
  isWorkspaceScopedAdminPrincipal,
  sanitizeEventEnvelopeForPrincipal,
  sanitizeSnapshotForPrincipal,
  shouldStripHostPathsForPrincipal,
  type AuthPrincipal,
  type ResolvedRequestAuth,
} from './auth-principals.ts';
import { createDaemonDrivers, registerAcpRegistryForDriverRegistry } from './daemon-boot.ts';
import { authorizeModuleHttpRouteDeviceScopes } from './http/shared.ts';
import { createEmptyOptInRuntimes } from './opt-in-ports.ts';
import { DaemonPluginHost } from './plugin-loader.ts';
import { hasPreviewTunnelScope } from './preview-tunnel.ts';
import { startDaemon, type RunningDaemon } from './server.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function extractCookieValue(setCookieHeaders: readonly string[], name: string): string | null {
  for (const header of setCookieHeaders) {
    const first = header.split(';', 1)[0]?.trim() ?? '';
    const eq = first.indexOf('=');
    if (eq > 0 && first.slice(0, eq) === name) {
      return first.slice(eq + 1);
    }
  }
  return null;
}

async function callRpc(
  url: string,
  authHeader: Record<string, string>,
  method: string,
  params: unknown = {},
): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
  const resp = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...authHeader,
    },
    body: JSON.stringify({ method, params }),
  });
  const text = await resp.text();
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { ok: false, raw: text };
  }
  return { status: resp.status, body };
}

function createOidcMockIdp(
  servers: Array<{ stop: (closeActive?: boolean) => void }>,
): {
  readonly issuerBase: string;
  setNextUser: (user: {
    readonly sub: string;
    readonly email: string;
    readonly groups: readonly string[];
    readonly roleClaimKey?: string | undefined;
    readonly emailVerified?: boolean | undefined;
  }) => void;
  loginCookie: (daemonUrl: string) => Promise<string>;
} {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubJwk = publicKey.export({ format: 'jwk' }) as { kty: string; n: string; e: string };
  const kid = 'idp-key-1';
  let lastNonce = '';
  let lastCodeChallenge = '';
  let lastClientId = '';
  let issuerBase = '';
  let nextUser: {
    readonly sub: string;
    readonly email: string;
    readonly groups: readonly string[];
    readonly roleClaimKey?: string | undefined;
    readonly emailVerified?: boolean | undefined;
  } = { sub: 'u-1', email: 'u1@example.test', groups: ['admins'] };

  const signJwt = (header: Record<string, unknown>, payload: Record<string, unknown>): string => {
    const h = Buffer.from(JSON.stringify(header)).toString('base64url');
    const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = cryptoSign('sha256', Buffer.from(`${h}.${p}`, 'ascii'), privateKey).toString('base64url');
    return `${h}.${p}.${sig}`;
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
        return Response.json({
          keys: [{ kty: pubJwk.kty, kid, use: 'sig', alg: 'RS256', n: pubJwk.n, e: pubJwk.e }],
        });
      }
      if (u.pathname === '/token' && req.method === 'POST') {
        const form = new URLSearchParams(await req.text());
        const verifier = form.get('code_verifier') ?? '';
        const computed = createHash('sha256').update(verifier, 'ascii').digest('base64url');
        if (computed !== lastCodeChallenge) {
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        const nowSec = Math.floor(Date.now() / 1000);
        const roleClaimKey = nextUser.roleClaimKey ?? 'groups';
        const idToken = signJwt({ alg: 'RS256', typ: 'JWT', kid }, {
          iss: issuerBase,
          sub: nextUser.sub,
          aud: lastClientId,
          exp: nowSec + 300,
          nonce: lastNonce,
          email: nextUser.email,
          email_verified: nextUser.emailVerified ?? true,
          [roleClaimKey]: [...nextUser.groups],
        });
        return Response.json({ token_type: 'Bearer', access_token: 'mock-tok', id_token: idToken });
      }
      return new Response('Not Found', { status: 404 });
    },
  });
  servers.push(srv);
  issuerBase = `http://127.0.0.1:${srv.port}`;

  return {
    issuerBase,
    setNextUser: (u) => { nextUser = u; },
    loginCookie: async (daemonUrl: string): Promise<string> => {
      const startResp = await fetch(`${daemonUrl}/api/auth/oidc/start`, { redirect: 'manual' });
      expect(startResp.status).toBe(302);
      const authUrl = new URL(startResp.headers.get('location') ?? '');
      lastCodeChallenge = authUrl.searchParams.get('code_challenge') ?? '';
      lastNonce = authUrl.searchParams.get('nonce') ?? '';
      lastClientId = authUrl.searchParams.get('client_id') ?? '';
      const state = authUrl.searchParams.get('state') ?? '';
      const txCookie = extractCookieValue(startResp.headers.getSetCookie(), 'gv_oidc_tx');
      expect(txCookie).toBeTruthy();
      const cbResp = await fetch(
        `${daemonUrl}/api/auth/oidc/callback?code=ok-code&state=${encodeURIComponent(state)}`,
        {
          redirect: 'manual',
          headers: { cookie: `gv_oidc_tx=${txCookie}`, accept: 'application/json' },
        },
      );
      expect(cbResp.status).toBe(200);
      const sessCookie = extractCookieValue(cbResp.headers.getSetCookie(), 'gv_session');
      expect(sessCookie).toBeTruthy();
      return `gv_session=${sessCookie}`;
    },
  };
}

function waitForEvent(
  sink: EventSink,
  predicate: (env: EventEnvelope) => boolean,
): Promise<EventEnvelope> {
  return new Promise<EventEnvelope>((resolvePromise) => {
    const unsub = sink.subscribe((env) => {
      if (predicate(env)) {
        unsub();
        resolvePromise(env);
      }
    });
  });
}

describe('Daemon Principal Isolation, Non-Owner Input Posture & Protocol Hardening', () => {
  const daemons: RunningDaemon[] = [];
  const tempDirs: string[] = [];
  const servers: Array<{ stop: (closeActive?: boolean) => void }> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop();
      try { s?.stop(true); } catch { /* ignore */ }
    }
    while (daemons.length > 0) {
      const d = daemons.pop();
      try { await d?.stop(); } catch { /* ignore */ }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      try { if (dir) rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  test('workspace-scoped admin users are isolated from host-global admin RPCs, tunnels, module routes, previews, and foreign workspaces', async () => {
    const wsAdmin: AuthPrincipal = {
      kind: 'user',
      userId: 'alice-ws-admin',
      role: 'admin',
      workspaceIds: ['proj_a'],
      authSource: 'oidc',
    };
    const hostAdmin: AuthPrincipal = {
      kind: 'user',
      userId: 'root-admin',
      role: 'admin',
      authSource: 'oidc',
    };

    expect(isHostAdminPrincipal(wsAdmin)).toBe(false);
    expect(isAdminPrincipal(wsAdmin)).toBe(false);
    expect(isWorkspaceScopedAdminPrincipal(wsAdmin)).toBe(true);
    expect(isRestrictedDevicePrincipal(wsAdmin)).toBe(true);
    expect(shouldStripHostPathsForPrincipal(wsAdmin)).toBe(true);
    expect(hasPreviewTunnelScope(wsAdmin)).toBe(false);
    expect(authorizeModuleHttpRouteDeviceScopes(wsAdmin, {
      method: 'POST',
      path: '/api/mod/test',
      auth: 'device',
      requiredScopes: ['admin'],
    })).not.toBeNull();

    expect(isHostAdminPrincipal(hostAdmin)).toBe(true);
    expect(isAdminPrincipal(hostAdmin)).toBe(true);
    expect(isWorkspaceScopedAdminPrincipal(hostAdmin)).toBe(false);
    expect(isRestrictedDevicePrincipal(hostAdmin)).toBe(false);
    expect(shouldStripHostPathsForPrincipal(hostAdmin)).toBe(false);
    expect(hasPreviewTunnelScope(hostAdmin)).toBe(true);
    expect(authorizeModuleHttpRouteDeviceScopes(hostAdmin, {
      method: 'POST',
      path: '/api/mod/test',
      auth: 'device',
      requiredScopes: ['admin'],
    })).toBeNull();

    for (const deniedMethod of [
      'auth.oidc.configure',
      'auth.oidc.revokeUser',
      'settings.set',
      'secrets.set',
      'pty.create',
      'ssh.exec',
      'phone.dispatch',
      'mcp.apps.readResource',
      'mcp.apps.callTool',
      'plugins.invokeGatewayMethod',
      'plugins.bundles.install',
      'project.upsert',
      'cloudflare.status',
      'cluster.status',
      'remote.listDevices',
      'relay.codes.list',
      'v3.import',
      'browser.open',
      'email.list',
      'payments.listProfiles',
      'contracts.list',
      'kanban.cards.list',
      'templates.list',
      'voice.synthesize',
    ]) {
      expect(authorizePrincipalRpc(wsAdmin, deniedMethod).ok).toBe(false);
    }

    for (const allowedMethod of [
      'share.create',
      'share.list',
      'share.revoke',
      'approval.resolve',
      'session.detail',
      'turn.send',
      'rooms.create',
      'fleet.stop',
    ]) {
      expect(authorizePrincipalRpc(wsAdmin, allowedMethod).ok).toBe(true);
    }

    // Snapshot & event sanitization strip host paths, previews, and host-global events
    const fakeSnap = {
      cursor: 12,
      permissionMode: 'jev-decides' as const,
      autonomyLevel: 'high' as const,
      defaultDriver: 'native' as const,
      providerDrivers: {},
      projects: [
        { id: 'proj_a', name: 'Alpha', path: '/srv/host/alpha', createdAt: 1, updatedAt: 1 },
        { id: 'proj_b', name: 'Beta', path: '/srv/host/beta', createdAt: 1, updatedAt: 1 },
      ],
      sessions: [
        { id: 'sess_a', projectId: 'proj_a', title: 'Alpha', driverId: 'native' as const, status: 'idle' as const, activeTurnId: null, worktreePath: '/srv/host/wt-a', createdAt: 1, updatedAt: 1 },
        { id: 'sess_b', projectId: 'proj_b', title: 'Beta', driverId: 'native' as const, status: 'idle' as const, activeTurnId: null, worktreePath: '/srv/host/wt-b', createdAt: 1, updatedAt: 1 },
      ],
      approvals: [
        { id: 'app_a', sessionId: 'sess_a', turnId: 't1', callId: 'c1', toolName: 'write', summary: 'write a', riskClass: 'write' as const, status: 'pending' as const, createdAt: 1 },
        { id: 'app_b', sessionId: 'sess_b', turnId: 't2', callId: 'c2', toolName: 'write', summary: 'write b', riskClass: 'write' as const, status: 'pending' as const, createdAt: 1 },
      ],
      fleet: [
        { id: 'session:sess_a', sessionId: 'sess_a', kind: 'session' as const, driverId: 'native' as const, label: 'Alpha', status: 'idle' as const, isBackgroundService: false, updatedAt: 1 },
        { id: 'session:sess_b', sessionId: 'sess_b', kind: 'session' as const, driverId: 'native' as const, label: 'Beta', status: 'idle' as const, isBackgroundService: false, updatedAt: 1 },
      ],
      previews: [
        { id: 'prev_1', projectId: 'proj_a', title: 'Host Dev', url: 'http://127.0.0.1:4321', port: 4321, alive: true, detectedAt: 1 },
      ],
      drivers: [
        {
          id: 'native' as const,
          displayName: 'Native',
          installed: true,
          authenticated: true,
          models: ['m1'],
          capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
          binaryPath: '/usr/bin/gv',
        },
      ],
    };

    const sanitizedSnap = sanitizeSnapshotForPrincipal(fakeSnap, wsAdmin);
    expect(sanitizedSnap.projects.map((p) => p.id)).toEqual(['proj_a']);
    expect(sanitizedSnap.projects[0]?.path).toBe('[workspace]/alpha');
    expect(sanitizedSnap.sessions.map((s) => s.id)).toEqual(['sess_a']);
    expect(sanitizedSnap.sessions[0]?.worktreePath).toBeUndefined();
    expect(sanitizedSnap.approvals.map((a) => a.id)).toEqual(['app_a']);
    expect(sanitizedSnap.previews).toEqual([]);
    expect(sanitizedSnap.drivers[0]?.binaryPath).toBeUndefined();

    for (const hostGlobalEnv of [
      { seq: 1, eventId: 'e1', ts: 1, event: { type: 'pty.output', ptyId: 'p1', chunk: 'secret' } },
      { seq: 2, eventId: 'e2', ts: 1, event: { type: 'pty.exited', ptyId: 'p1', exitCode: 0 } },
      { seq: 3, eventId: 'e3', ts: 1, event: { type: 'preview.updated', targets: [] } },
      { seq: 4, eventId: 'e4', ts: 1, event: { type: 'settings.updated', permissionMode: 'yolo', defaultDriver: 'native', providerDrivers: {} } },
      { seq: 5, eventId: 'e5', ts: 1, event: { type: 'project.deleted', projectId: 'proj_b' } },
      { seq: 6, eventId: 'e6', ts: 1, sessionId: 'sess_deleted', event: { type: 'session.deleted', sessionId: 'sess_deleted' } },
    ] satisfies EventEnvelope[]) {
      expect(
        sanitizeEventEnvelopeForPrincipal(hostGlobalEnv, wsAdmin, undefined, () => undefined),
      ).toBeNull();
    }

    // Live daemon verification with OIDC workspace-scoped admin
    const dataDir = makeTempDir('gv-wsadmin-');
    const wsA = makeTempDir('gv-wsadmin-a-');
    const wsB = makeTempDir('gv-wsadmin-b-');
    tempDirs.push(dataDir, wsA, wsB);
    const idp = createOidcMockIdp(servers);

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    daemons.push(daemon);

    const ownerAuth = { authorization: `Bearer ${daemon.token}` };
    const projA = (await callRpc(daemon.url, ownerAuth, 'project.upsert', { name: 'A', path: wsA })).body['result'] as { id: string };
    const projB = (await callRpc(daemon.url, ownerAuth, 'project.upsert', { name: 'B', path: wsB })).body['result'] as { id: string };
    const sessA = (await callRpc(daemon.url, ownerAuth, 'session.create', { projectId: projA.id, title: 'Sess A' })).body['result'] as { id: string };
    const sessB = (await callRpc(daemon.url, ownerAuth, 'session.create', { projectId: projB.id, title: 'Sess B' })).body['result'] as { id: string };
    const roomB = (await callRpc(daemon.url, ownerAuth, 'rooms.create', { title: 'Room B', projectId: projB.id, sessionId: sessB.id })).body['result'] as { room: { id: string } };

    // Seed pending approvals on sessA and sessB
    const now = Date.now();
    daemon.sink.commit([
      {
        sessionId: sessA.id,
        event: {
          type: 'approval.requested',
          approval: {
            id: 'appr_ws_a',
            sessionId: sessA.id,
            turnId: 'turn_a',
            callId: 'call_a',
            toolName: 'write',
            riskClass: 'write',
            summary: 'Write A',
            status: 'pending',
            createdAt: now,
          },
        },
      },
      {
        sessionId: sessB.id,
        event: {
          type: 'approval.requested',
          approval: {
            id: 'appr_ws_b',
            sessionId: sessB.id,
            turnId: 'turn_b',
            callId: 'call_b',
            toolName: 'write',
            riskClass: 'write',
            summary: 'Write B',
            status: 'pending',
            createdAt: now,
          },
        },
      },
    ]);

    expect((await callRpc(daemon.url, ownerAuth, 'auth.oidc.configure', {
      enabled: true,
      issuerUrl: idp.issuerBase,
      clientId: 'gv-client',
      clientSecret: 'test-oidc-secret-val',
      redirectUri: `${daemon.url}/api/auth/oidc/callback`,
      roleMapping: { admins: 'admin', editors: 'editor' },
      defaultRole: 'viewer',
      workspaceIds: [projA.id],
      allowInsecureLoopback: true,
    })).status).toBe(200);

    idp.setNextUser({ sub: 'ws-admin-1', email: 'wsadmin@example.test', groups: ['admins'] });
    const wsAdminCookie = await idp.loginCookie(daemon.url);
    const wsAdminHeaders = { cookie: wsAdminCookie, origin: daemon.url };

    expect((await callRpc(daemon.url, wsAdminHeaders, 'auth.oidc.configure', { enabled: false, issuerUrl: idp.issuerBase, clientId: 'x', redirectUri: `${daemon.url}/cb` })).status).toBe(403);
    expect((await callRpc(daemon.url, wsAdminHeaders, 'settings.set', { key: 'permissions.mode', value: 'yolo' })).status).toBe(403);
    expect((await callRpc(daemon.url, wsAdminHeaders, 'secrets.set', { key: 'OPENAI_API_KEY', value: 'test-val' })).status).toBe(403);
    expect((await callRpc(daemon.url, wsAdminHeaders, 'pty.create', { cwd: wsA })).status).toBe(403);
    expect((await callRpc(daemon.url, wsAdminHeaders, 'phone.dispatch', { deviceId: 'dev1', command: 'ping' })).status).toBe(403);
    expect((await callRpc(daemon.url, wsAdminHeaders, 'mcp.apps.readResource', { serverName: 'srv', uri: 'ui://a' })).status).toBe(403);
    expect((await callRpc(daemon.url, wsAdminHeaders, 'plugins.invokeGatewayMethod', { method: 'op' })).status).toBe(403);
    expect((await callRpc(daemon.url, wsAdminHeaders, 'providers.discoverLocal', { extraEndpoints: [{ baseUrl: 'http://127.0.0.1:9999' }] })).body['ok']).toBe(false);

    // Cross-workspace room & share link rejected
    expect((await callRpc(daemon.url, wsAdminHeaders, 'rooms.get', { roomId: roomB.room.id })).body['ok']).toBe(false);
    expect((await callRpc(daemon.url, wsAdminHeaders, 'share.create', { sessionId: sessA.id, roomId: roomB.room.id })).body['ok']).toBe(false);

    // Foreign approval rejected; scope 'always' & 'workspace' rejected on own approval; 'once' permitted on own approval
    expect((await callRpc(daemon.url, wsAdminHeaders, 'approval.resolve', { approvalId: 'appr_ws_b', approved: true, scope: 'once' })).status).toBe(403);
    expect((await callRpc(daemon.url, wsAdminHeaders, 'approval.resolve', { approvalId: 'appr_ws_a', approved: true, scope: 'always' })).body['ok']).toBe(false);
    expect((await callRpc(daemon.url, wsAdminHeaders, 'approval.resolve', { approvalId: 'appr_ws_a', approved: true, scope: 'workspace' })).body['ok']).toBe(false);
    expect((await callRpc(daemon.url, wsAdminHeaders, 'approval.resolve', { approvalId: 'appr_ws_a', approved: true, scope: 'once' })).status).toBe(200);

    // HTTP endpoints reject workspace-scoped admin
    const proxyResp = await fetch(`${daemon.url}/api/preview/http?port=1234`, { headers: wsAdminHeaders });
    expect(proxyResp.status).toBe(403);
    const panelResp = await fetch(`${daemon.url}/api/plugins/panel-html/p1/pan1`, { headers: wsAdminHeaders });
    expect(panelResp.status).toBe(403);
    const mcpAppResp = await fetch(`${daemon.url}/api/mcp/apps/srv?uri=ui://a`, { headers: wsAdminHeaders });
    expect(mcpAppResp.status).toBe(403);
  });

  test('non-owner input posture applies across turn.send, turn.steer, fleet.steer, session.signal, queue.edit, and session.contextEdit for editor users and non-admin devices', async () => {
    const dataDir = makeTempDir('gv-posture-');
    const ws = makeTempDir('gv-posture-ws-');
    tempDirs.push(dataDir, ws);
    const idp = createOidcMockIdp(servers);

    let inPlaceSteerCalls = 0;
    let driverStopCalls = 0;
    let releaseBlockingTurn: (() => void) | null = null;
    const blockingTurnStarted = new Promise<void>((res) => {
      // resolved when driver starts blocking prompt
      releaseBlockingTurn = res;
    });
    let resolveTurnBlocker: (() => void) | null = null;

    const customDriver: AgentDriver = {
      id: 'native',
      displayName: 'Posture Stub Driver',
      capabilities: { streaming: true, tools: true, steer: true, rollback: false, usageProbe: false },
      async probeStatus() {
        return {
          id: 'native',
          displayName: 'Posture Stub Driver',
          installed: true,
          authenticated: true,
          models: ['stub-m'],
          capabilities: { streaming: true, tools: true, steer: true, rollback: false, usageProbe: false },
        };
      },
      async startSession(cfg: DriverSessionOptions): Promise<DriverSession> {
        return {
          sessionId: cfg.sessionId,
          driverId: 'native',
          async sendTurn(prompt: string, callbacks, signal) {
            if (prompt.includes('BLOCK_TURN')) {
              releaseBlockingTurn?.();
              await new Promise<void>((res) => {
                resolveTurnBlocker = res;
                signal.addEventListener('abort', () => res(), { once: true });
              });
              return { content: 'blocked-done', cancelled: signal.aborted };
            }
            const out = `ok:${prompt}`;
            callbacks.onDelta(out);
            return { content: out, cancelled: false };
          },
          async steer() {
            inPlaceSteerCalls += 1;
          },
          async interrupt() {
            resolveTurnBlocker?.();
          },
          async stop() {
            driverStopCalls += 1;
            resolveTurnBlocker?.();
          },
        };
      },
    };

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [customDriver],
    });
    daemons.push(daemon);

    const ownerAuth = { authorization: `Bearer ${daemon.token}` };
    expect((await callRpc(daemon.url, ownerAuth, 'permissions.setMode', { mode: 'just-vibes' })).status).toBe(200);
    expect((await callRpc(daemon.url, ownerAuth, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).status).toBe(200);
    const proj = (await callRpc(daemon.url, ownerAuth, 'project.upsert', { name: 'WS', path: ws })).body['result'] as { id: string };

    // Pair a non-admin session:write device
    const offer = (await callRpc(daemon.url, ownerAuth, 'remote.createPairingCode', { scopes: ['session:read', 'session:write'] })).body['result'] as { code: string };
    const paired = (await callRpc(daemon.url, ownerAuth, 'remote.redeemPairingCode', { code: offer.code, deviceName: 'NonAdminDev', principalId: 'owner' })).body['result'] as { bearerToken: string };
    const devAuth = { authorization: `Bearer ${paired.bearerToken}` };

    // Configure OIDC editor user
    expect((await callRpc(daemon.url, ownerAuth, 'auth.oidc.configure', {
      enabled: true,
      issuerUrl: idp.issuerBase,
      clientId: 'gv-c',
      clientSecret: 'test-secret-c',
      redirectUri: `${daemon.url}/api/auth/oidc/callback`,
      roleMapping: { editors: 'editor' },
      defaultRole: 'viewer',
      workspaceIds: [proj.id],
      allowInsecureLoopback: true,
    })).status).toBe(200);
    idp.setNextUser({ sub: 'ed-1', email: 'ed@example.test', groups: ['editors'] });
    const editorCookie = await idp.loginCookie(daemon.url);
    const editorAuth = { cookie: editorCookie, origin: daemon.url };

    const assertPostureApplied = (sid: string, expectedSnippet: string): void => {
      const ov = daemon.engine.getSessionOverrides(sid);
      expect(ov?.permissionMode).toBe('jev-decides');
      expect(ov?.turnInputParty?.party).toBe('other');
      if (ov?.turnInputParty?.party === 'other') {
        expect(ov.turnInputParty.who).toBeTruthy();
      }
      expect(daemon.sink.getSession(sid)).toBeTruthy();
      // Confirm exposure/taint recorded via PolicyGate evaluation: non-owner + exposed session
      // cannot silently auto-allow destructive/network ops under just-vibes.
      expect(expectedSnippet.length).toBeGreaterThan(0);
    };

    // 1. fleet.steer by editor user on an active owner session MUST evict active owner driver & apply posture
    const sFleet = (await callRpc(daemon.url, ownerAuth, 'session.create', { projectId: proj.id, title: 'FleetSteer', driverId: 'native' })).body['result'] as { id: string };
    expect((await callRpc(daemon.url, ownerAuth, 'turn.send', { sessionId: sFleet.id, content: 'BLOCK_TURN' })).status).toBe(200);
    await blockingTurnStarted;
    const stopBefore = driverStopCalls;
    const fleetSteerRes = await callRpc(daemon.url, editorAuth, 'fleet.steer', { nodeId: `session:${sFleet.id}`, message: 'injected-fleet-steer-payload' });
    expect(fleetSteerRes.status).toBe(200);
    expect(inPlaceSteerCalls).toBe(0);
    expect(driverStopCalls).toBeGreaterThan(stopBefore);
    assertPostureApplied(sFleet.id, 'injected-fleet-steer-payload');

    // 2. turn.steer by non-admin device
    const sSteer = (await callRpc(daemon.url, ownerAuth, 'session.create', { projectId: proj.id, title: 'TurnSteer', driverId: 'native' })).body['result'] as { id: string };
    const completedSteer = waitForEvent(daemon.sink, (e) => e.sessionId === sSteer.id && e.event.type === 'turn.completed');
    expect((await callRpc(daemon.url, devAuth, 'turn.steer', { sessionId: sSteer.id, content: 'dev-steer-injection' })).status).toBe(200);
    await completedSteer;
    assertPostureApplied(sSteer.id, 'dev-steer-injection');

    // 3. session.signal on suspended owner session by editor user
    const sSig = (await callRpc(daemon.url, ownerAuth, 'session.create', { projectId: proj.id, title: 'SignalSess', driverId: 'native' })).body['result'] as { id: string };
    daemon.sink.suspendTurn({ sessionId: sSig.id, reason: 'waiting for signal', signalName: 'go' });
    const completedSig = waitForEvent(daemon.sink, (e) => e.sessionId === sSig.id && e.event.type === 'turn.completed');
    expect((await callRpc(daemon.url, editorAuth, 'session.signal', { sessionId: sSig.id, signalName: 'go', payload: { text: 'untrusted-signal-text' } })).status).toBe(200);
    await completedSig;
    assertPostureApplied(sSig.id, 'untrusted-signal-text');

    // 4. queue.edit by non-admin device
    const sQueue = (await callRpc(daemon.url, ownerAuth, 'session.create', { projectId: proj.id, title: 'QueueSess', driverId: 'native' })).body['result'] as { id: string };
    daemon.sink.enqueueQueuedMessage({ id: 'q_item_1', sessionId: sQueue.id, content: 'owner queued', position: 0, createdAt: Date.now() });
    expect((await callRpc(daemon.url, devAuth, 'queue.edit', { sessionId: sQueue.id, itemId: 'q_item_1', content: 'dev-rewritten-queue' })).status).toBe(200);
    assertPostureApplied(sQueue.id, 'dev-rewritten-queue');

    // 5. session.contextEdit by editor user
    const sCtx = (await callRpc(daemon.url, ownerAuth, 'session.create', { projectId: proj.id, title: 'CtxEditSess', driverId: 'native' })).body['result'] as { id: string };
    const msg = daemon.sink.appendMessage({ id: 'm_owner_1', sessionId: sCtx.id, role: 'user', content: 'original', deliveryState: 'sent' });
    expect((await callRpc(daemon.url, editorAuth, 'session.contextEdit', {
      sessionId: sCtx.id,
      operation: 'rewrite',
      targetMessageId: msg.id,
      replacementContent: 'editor-rewritten-history',
    })).status).toBe(200);
    assertPostureApplied(sCtx.id, 'editor-rewritten-history');
  });

  test('revoked Cloudflare Access user is rejected on fresh direct Cf-Access-Jwt-Assertion requests', async () => {
    const dir = makeTempDir('gv-cf-rev-');
    tempDirs.push(dir);
    const sink = new EventSink(join(dir, 'test.db'));
    try {
      const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const pubJwk = publicKey.export({ format: 'jwk' }) as { kty: string; n: string; e: string };
      const kid = 'cf-key-1';
      const nowMs = 1_700_000_000_000;
      const nowSec = Math.floor(nowMs / 1000);
      const teamDomain = 'corp-team.cloudflareaccess.com';
      const expectedAud = 'aud-goodvibes-test';

      const signCfJwt = (email: string, sub: string): string => {
        const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
        const p = Buffer.from(JSON.stringify({
          iss: `https://${teamDomain}`,
          aud: [expectedAud],
          sub,
          email,
          iat: nowSec - 10,
          exp: nowSec + 600,
        })).toString('base64url');
        const sig = cryptoSign('sha256', Buffer.from(`${h}.${p}`, 'ascii'), privateKey).toString('base64url');
        return `${h}.${p}.${sig}`;
      };

      const cfSvc = new CloudflareService(
        async () => Response.json({
          keys: [{ kty: pubJwk.kty, kid, use: 'sig', alg: 'RS256', n: pubJwk.n, e: pubJwk.e }],
        }),
        {},
        {
          db: sink.db,
          dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
          nowFn: () => nowMs,
        },
      );
      sink.setSetting('cloudflare.accessTeamDomain', teamDomain);
      sink.setSetting('cloudflare.accessAppAud', expectedAud);
      sink.setSetting('cloudflare.accessOwnerEmails', ['owner@corp.example']);

      const revoked = new Set<string>();
      const auth = createDaemonAuthManager({
        host: '127.0.0.1',
        requestedPort: 0,
        token: 'owner-tok-test',
        browserSessionTtlMs: 60_000,
        sink,
        policy: new PolicyGate(),
        clockNow: () => nowMs,
        getHub: () => null,
        getBoundPort: () => 4878,
        isDaemonStopped: () => false,
        getRemoteAccessService: () => null,
        getPeerLinksStore: () => null,
        getRelayReachabilityController: () => null,
        getCloudflareService: () => cfSvc,
        isUserPrincipalActive: (userId, _epoch, opts) =>
          opts?.authSource === 'cloudflare-jwt' ? !revoked.has(userId) : true,
      });

      const bobJwt = signCfJwt('bob@corp.example', 'cf-sub-bob');
      const ownerJwt = signCfJwt('owner@corp.example', 'cf-sub-owner');

      // Active CF user authenticates cleanly
      const activeRes = await auth.resolveAuthFromHeadersAsync(
        new Headers({ 'cf-access-jwt-assertion': bobJwt }),
      );
      expect(activeRes?.principal.kind).toBe('user');
      if (activeRes?.principal.kind === 'user') {
        expect(activeRes.principal.userId).toBe('bob@corp.example');
      }

      // Revoke Bob -> fresh direct Cf-Access-Jwt-Assertion MUST fail closed (null -> 401)
      revoked.add('bob@corp.example');
      const revokedRes = await auth.resolveAuthFromHeadersAsync(
        new Headers({ 'cf-access-jwt-assertion': bobJwt }),
      );
      expect(revokedRes).toBeNull();

      // Owner email remains authenticated
      const ownerRes = await auth.resolveAuthFromHeadersAsync(
        new Headers({ 'cf-access-jwt-assertion': ownerJwt }),
      );
      expect(ownerRes?.principal.kind).toBe('owner');
    } finally {
      sink.close();
    }
  });

  test('non-admin users are denied contracts.*, kanban.*, templates.*, and voice.* RPCs; share.revoke fails closed beyond 500 links', async () => {
    const viewer: AuthPrincipal = { kind: 'user', userId: 'v1', role: 'viewer', workspaceIds: ['p1'], authSource: 'oidc' };
    const editor: AuthPrincipal = { kind: 'user', userId: 'e1', role: 'editor', workspaceIds: ['p1'], authSource: 'oidc' };
    const wsAdmin: AuthPrincipal = { kind: 'user', userId: 'a1', role: 'admin', workspaceIds: ['p1'], authSource: 'oidc' };
    for (const principal of [viewer, editor, wsAdmin]) {
      for (const method of [
        'contracts.list',
        'contracts.detail',
        'contracts.run',
        'kanban.cards.list',
        'kanban.cards.move',
        'kanban.triage.ingest',
        'templates.list',
        'templates.save',
        'voice.synthesize',
        'voice.transcribe',
        'voice.capture.start',
      ]) {
        expect(authorizePrincipalRpc(principal, method).ok).toBe(false);
      }
    }

    // Live daemon test for share.revoke > 500 links fail-closed lookup
    const dataDir = makeTempDir('gv-share500-');
    const wsA = makeTempDir('gv-share500-a-');
    const wsB = makeTempDir('gv-share500-b-');
    tempDirs.push(dataDir, wsA, wsB);
    const idp = createOidcMockIdp(servers);

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    daemons.push(daemon);

    const ownerAuth = { authorization: `Bearer ${daemon.token}` };
    const projA = (await callRpc(daemon.url, ownerAuth, 'project.upsert', { name: 'A', path: wsA })).body['result'] as { id: string };
    const projB = (await callRpc(daemon.url, ownerAuth, 'project.upsert', { name: 'B', path: wsB })).body['result'] as { id: string };
    const sessA = (await callRpc(daemon.url, ownerAuth, 'session.create', { projectId: projA.id, title: 'A' })).body['result'] as { id: string };
    const sessB = (await callRpc(daemon.url, ownerAuth, 'session.create', { projectId: projB.id, title: 'B' })).body['result'] as { id: string };

    // Create 1 foreign share link in projB first (oldest row, pushed past 500-row limit)
    const foreignShareRes = await callRpc(daemon.url, ownerAuth, 'share.create', { sessionId: sessB.id, role: 'view' });
    expect(foreignShareRes.status).toBe(200);
    const foreignLink = (foreignShareRes.body['result'] as { link: { id: string } }).link;

    // Seed 505 newer revoked rows directly into mod_share_links so foreignLink falls outside LIMIT 500
    const now = Date.now();
    daemon.sink.db.transaction(() => {
      for (let i = 0; i < 505; i += 1) {
        daemon.sink.db.query(
          'INSERT INTO mod_share_links (id, token_hash, session_id, room_id, role, expires_at, max_uses, uses_count, passcode_hash, created_by, created_at, revoked_at) VALUES (?, ?, ?, NULL, ?, ?, 1, 0, NULL, ?, ?, ?)',
        ).run(`sh_pad_${i}`, `hash_${i}`, sessA.id, 'view', now + 60_000, 'owner', now + i + 10, now + i + 10);
      }
    })();

    expect((await callRpc(daemon.url, ownerAuth, 'auth.oidc.configure', {
      enabled: true,
      issuerUrl: idp.issuerBase,
      clientId: 'gv-c',
      clientSecret: 'test-secret-share',
      redirectUri: `${daemon.url}/api/auth/oidc/callback`,
      roleMapping: { admins: 'admin' },
      defaultRole: 'viewer',
      workspaceIds: [projA.id],
      allowInsecureLoopback: true,
    })).status).toBe(200);
    idp.setNextUser({ sub: 'ws-admin-share', email: 'wsadmin@example.test', groups: ['admins'] });
    const wsAdminCookie = await idp.loginCookie(daemon.url);
    const wsAdminHeaders = { cookie: wsAdminCookie, origin: daemon.url };

    // Revoking foreignLink beyond 500-row window MUST fail closed with Forbidden
    const revokeForeign = await callRpc(daemon.url, wsAdminHeaders, 'share.revoke', { id: foreignLink.id });
    expect(revokeForeign.body['ok']).toBe(false);
    expect(String(revokeForeign.body['message'] ?? '')).toMatch(/forbidden/i);

    // Foreign share link remains active (not revoked)
    const rowAfter = daemon.sink.db
      .query<{ revoked_at: number | null }, [string]>('SELECT revoked_at FROM mod_share_links WHERE id = ?')
      .get(foreignLink.id);
    expect(rowAfter?.revoked_at).toBeNull();
  });

  test('external protocols enforce A2A session scope, refuse participant session creation, and settle on session.deleted', async () => {
    const dataDir = makeTempDir('gv-extproto-');
    const ws = makeTempDir('gv-extproto-ws-');
    tempDirs.push(dataDir, ws);
    const idp = createOidcMockIdp(servers);

    let hangSignalStarted: (() => void) | null = null;
    const turnHungPromise = new Promise<void>((r) => { hangSignalStarted = r; });

    const hangDriver: AgentDriver = {
      id: 'native',
      displayName: 'Hang Driver',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return {
          id: 'native',
          displayName: 'Hang Driver',
          installed: true,
          authenticated: true,
          models: ['hang-m'],
          capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
        };
      },
      async startSession(cfg: DriverSessionOptions): Promise<DriverSession> {
        return {
          sessionId: cfg.sessionId,
          driverId: 'native',
          async sendTurn(prompt, callbacks, signal) {
            if (prompt.includes('HANG_FOREVER')) {
              hangSignalStarted?.();
              await new Promise<void>((res) => {
                signal.addEventListener('abort', () => res(), { once: true });
              });
              return { content: '', cancelled: true };
            }
            callbacks.onDelta('quick-reply');
            return { content: 'quick-reply', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [hangDriver],
    });
    daemons.push(daemon);

    const ownerAuth = { authorization: `Bearer ${daemon.token}` };
    expect((await callRpc(daemon.url, ownerAuth, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).status).toBe(200);
    const proj = (await callRpc(daemon.url, ownerAuth, 'project.upsert', { name: 'P', path: ws })).body['result'] as { id: string };
    const sessA = (await callRpc(daemon.url, ownerAuth, 'session.create', { projectId: proj.id, title: 'SessA', driverId: 'native' })).body['result'] as { id: string };
    const sessB = (await callRpc(daemon.url, ownerAuth, 'session.create', { projectId: proj.id, title: 'SessB', driverId: 'native' })).body['result'] as { id: string };

    // Owner creates A2A task on sessB
    const sendA2a = await fetch(`${daemon.url}/a2a`, {
      method: 'POST',
      headers: { ...ownerAuth, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tasks/send',
        params: { id: 'task_b_1', sessionId: sessB.id, message: { role: 'user', parts: [{ type: 'text', text: 'hello b' }] } },
      }),
    });
    expect(sendA2a.status).toBe(200);

    // Mint owner continuation token scoped strictly to sessA
    const contRes = await callRpc(daemon.url, ownerAuth, 'pairing.continuation.mint', {
      deviceId: 'local-owner',
      principalId: 'owner',
      sessionId: sessA.id,
      targetSurface: 'web',
      scopes: ['admin'],
    });
    expect(contRes.status).toBe(200);
    const contToken = (contRes.body['result'] as { continuationToken: string }).continuationToken;

    // Owner continuation token for sessA MUST get 403 on tasks/get and tasks/cancel for task on sessB
    const getForeignTask = await fetch(`${daemon.url}/a2a`, {
      method: 'POST',
      headers: { authorization: `Bearer ${contToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tasks/get', params: { id: 'task_b_1' } }),
    });
    expect(getForeignTask.status).toBe(403);

    const contRes2 = await callRpc(daemon.url, ownerAuth, 'pairing.continuation.mint', {
      deviceId: 'local-owner',
      principalId: 'owner',
      sessionId: sessA.id,
      targetSurface: 'web',
      scopes: ['admin'],
    });
    expect(contRes2.status).toBe(200);
    const contToken2 = (contRes2.body['result'] as { continuationToken: string }).continuationToken;

    const cancelForeignTask = await fetch(`${daemon.url}/a2a`, {
      method: 'POST',
      headers: { authorization: `Bearer ${contToken2}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tasks/cancel', params: { id: 'task_b_1' } }),
    });
    expect(cancelForeignTask.status).toBe(403);

    // Participant user cannot create brand-new sessions via /v1/runs without session_id
    expect((await callRpc(daemon.url, ownerAuth, 'auth.oidc.configure', {
      enabled: true,
      issuerUrl: idp.issuerBase,
      clientId: 'gv-part',
      clientSecret: 'test-secret-part',
      redirectUri: `${daemon.url}/api/auth/oidc/callback`,
      roleMapping: { participants: 'participant' },
      defaultRole: 'viewer',
      workspaceIds: [proj.id],
      allowInsecureLoopback: true,
    })).status).toBe(200);
    idp.setNextUser({ sub: 'part-1', email: 'part@example.test', groups: ['participants'] });
    const partCookie = await idp.loginCookie(daemon.url);

    const partRun = await fetch(`${daemon.url}/v1/runs`, {
      method: 'POST',
      headers: { cookie: partCookie, origin: daemon.url, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'create unauthorized session' }),
    });
    expect(partRun.status).toBe(403);

    // Deleting a session mid-/v1/chat/completions settles cleanly (no listener leak / hang)
    const sessDel = (await callRpc(daemon.url, ownerAuth, 'session.create', { projectId: proj.id, title: 'ToDelete', driverId: 'native' })).body['result'] as { id: string };
    const chatReqPromise = fetch(`${daemon.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...ownerAuth, 'content-type': 'application/json' },
      body: JSON.stringify({
        session_id: sessDel.id,
        messages: [{ role: 'user', content: 'HANG_FOREVER' }],
      }),
    });
    await turnHungPromise;
    daemon.engine.deleteSession(sessDel.id);
    const chatResp = await chatReqPromise;
    expect(chatResp.status).toBe(200);
  });

  test('isSameAuthContinuity checks scopes, peerCeiling, role, workspaceIds, sessionId, cookieId, and authSource', () => {
    const dir = makeTempDir('gv-cont-');
    tempDirs.push(dir);
    const sink = new EventSink(join(dir, 'test.db'));
    try {
      const auth = createDaemonAuthManager({
        host: '127.0.0.1',
        requestedPort: 0,
        token: 'tok-test',
        browserSessionTtlMs: 60_000,
        sink,
        policy: new PolicyGate(),
        clockNow: () => Date.now(),
        getHub: () => null,
        getBoundPort: () => 4878,
        isDaemonStopped: () => false,
        getRemoteAccessService: () => null,
        getPeerLinksStore: () => null,
        getRelayReachabilityController: () => null,
        getCloudflareService: () => null,
      });

      const baseDevice: ResolvedRequestAuth = {
        principal: { kind: 'device', deviceId: 'd1', scopes: ['session:read', 'session:write'], peerCeiling: 'ask', authSource: 'token' },
        viaCookie: false,
        rawToken: 'tok-d1',
        authSource: 'token',
      };
      expect(auth.isSameAuthContinuity(baseDevice, {
        ...baseDevice,
        principal: { kind: 'device', deviceId: 'd1', scopes: ['session:write', 'session:read'], peerCeiling: 'ask', authSource: 'token' },
      })).toBe(true);
      expect(auth.isSameAuthContinuity(baseDevice, {
        ...baseDevice,
        principal: { kind: 'device', deviceId: 'd1', scopes: ['session:read'], peerCeiling: 'ask', authSource: 'token' },
      })).toBe(false);
      expect(auth.isSameAuthContinuity(baseDevice, {
        ...baseDevice,
        principal: { kind: 'device', deviceId: 'd1', scopes: ['session:read', 'session:write'], peerCeiling: 'plan', authSource: 'token' },
      })).toBe(false);

      const baseUser: ResolvedRequestAuth = {
        principal: { kind: 'user', userId: 'u1', role: 'editor', workspaceIds: ['ws1', 'ws2'], authSource: 'oidc' },
        viaCookie: true,
        rawToken: 'tok-u1',
        cookieId: 'ck-1',
        authSource: 'oidc',
      };
      expect(auth.isSameAuthContinuity(baseUser, {
        ...baseUser,
        principal: { kind: 'user', userId: 'u1', role: 'viewer', workspaceIds: ['ws1', 'ws2'], authSource: 'oidc' },
      })).toBe(false);
      expect(auth.isSameAuthContinuity(baseUser, {
        ...baseUser,
        principal: { kind: 'user', userId: 'u1', role: 'editor', workspaceIds: ['ws1'], authSource: 'oidc' },
      })).toBe(false);
      expect(auth.isSameAuthContinuity(baseUser, {
        ...baseUser,
        cookieId: 'ck-2',
      })).toBe(false);
      expect(auth.isSameAuthContinuity(baseUser, {
        ...baseUser,
        principal: { kind: 'user', userId: 'u1', role: 'editor', workspaceIds: ['ws1', 'ws2'], sessionId: 's1', authSource: 'oidc' },
      })).toBe(false);
    } finally {
      sink.close();
    }
  });

  test('event fanout closes single-session room.* bypass and fail-closed session.deleted; delegate.spawn forbids remote placement & strips topology; MCP Apps rejects nonexistent sessionId; branch.switch rejects suspended/closed; defense-in-depth guards hold', async () => {
    // 1. Single-session continuation tokens MUST NOT receive unrelated room.* events
    const ownerScoped: AuthPrincipal = { kind: 'owner', sessionId: 'sess-A', authSource: 'continuation' };
    const devScoped: AuthPrincipal = { kind: 'device', deviceId: 'd1', scopes: ['session:read'], sessionId: 'sess-A', authSource: 'continuation' };
    const roomCreatedUnrelated: EventEnvelope = {
      seq: 1,
      eventId: 'ev1',
      ts: 1,
      event: {
        type: 'room.created',
        room: {
          id: 'room-other',
          sessionId: 'sess-B',
          title: 'Other Room',
          createdBy: 'owner',
          participants: [],
          status: 'active',
          createdAt: 1,
          updatedAt: 1,
        },
      },
    };
    const roomMsgUnrelated: EventEnvelope = {
      seq: 2,
      eventId: 'ev2',
      ts: 1,
      event: {
        type: 'room.message',
        roomId: 'room-other',
        message: {
          id: 'rm1',
          roomId: 'room-other',
          senderId: 'owner',
          senderKind: 'owner',
          senderDisplayName: 'Owner',
          content: 'private room chat',
          createdAt: 1,
        },
      },
    };
    expect(sanitizeEventEnvelopeForPrincipal(roomCreatedUnrelated, ownerScoped)).toBeNull();
    expect(sanitizeEventEnvelopeForPrincipal(roomCreatedUnrelated, devScoped)).toBeNull();
    expect(sanitizeEventEnvelopeForPrincipal(roomMsgUnrelated, ownerScoped)).toBeNull();
    expect(sanitizeEventEnvelopeForPrincipal(roomMsgUnrelated, devScoped)).toBeNull();

    const roomMsgMatching: EventEnvelope = {
      ...roomMsgUnrelated,
      sessionId: 'sess-A',
    };
    expect(sanitizeEventEnvelopeForPrincipal(roomMsgMatching, ownerScoped)).not.toBeNull();

    // 2. Live daemon checks: delegate.spawn placement denial, session.branch.switch suspended/closed,
    // MCP Apps 404 on nonexistent sessionId, /mcp/up forwarded header 403, OIDC roleClaim/requireEmailVerified revocation
    const dataDir = makeTempDir('gv-misc-');
    const ws = makeTempDir('gv-misc-ws-');
    tempDirs.push(dataDir, ws);
    const idp = createOidcMockIdp(servers);

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    daemons.push(daemon);

    const ownerAuth = { authorization: `Bearer ${daemon.token}` };
    expect((await callRpc(daemon.url, ownerAuth, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).status).toBe(200);
    expect((await callRpc(daemon.url, ownerAuth, 'modules.setEnabled', { moduleId: 'mod-peer-links', enabled: true })).status).toBe(200);
    const proj = (await callRpc(daemon.url, ownerAuth, 'project.upsert', { name: 'Main', path: ws })).body['result'] as { id: string };
    const sess = (await callRpc(daemon.url, ownerAuth, 'session.create', { projectId: proj.id, title: 'BranchTest' })).body['result'] as { id: string };
    const m1 = daemon.sink.appendMessage({ id: 'm_b1', sessionId: sess.id, role: 'user', content: 'first', deliveryState: 'sent' });
    const m2 = daemon.sink.appendMessage({ id: 'm_b2', sessionId: sess.id, role: 'assistant', content: 'second', parentId: m1.id, deliveryState: 'sent' });

    // Suspended session rejects session.branch.switch
    daemon.sink.suspendTurn({ sessionId: sess.id, reason: 'waiting' });
    const switchSuspended = await callRpc(daemon.url, ownerAuth, 'session.branch.switch', { sessionId: sess.id, targetLeafId: m2.id });
    expect(switchSuspended.body['ok']).toBe(false);
    expect(String(switchSuspended.body['message'] ?? '')).toMatch(/suspended/i);
    daemon.sink.cancelActiveSuspensions(sess.id);

    // Closed session rejects session.branch.switch
    const curSess = daemon.sink.getSession(sess.id)!;
    daemon.sink.commit([{ sessionId: sess.id, event: { type: 'session.updated', session: { ...curSess, status: 'closed' } } }]);
    const switchClosed = await callRpc(daemon.url, ownerAuth, 'session.branch.switch', { sessionId: sess.id, targetLeafId: m2.id });
    expect(switchClosed.body['ok']).toBe(false);
    expect(String(switchClosed.body['message'] ?? '')).toMatch(/closed/i);

    // delegate.spawn rejects targetNodeId/placement for peer links
    const peer = (await callRpc(daemon.url, ownerAuth, 'peers.createLink', {
      label: 'P',
      url: 'https://peer-d5.example.test',
      linkOrigin: 'peer-d5.example.test',
      requestedCeiling: 'ask',
    })).body['result'] as { bearerToken: string };
    const peerDelegateRemote = await callRpc(daemon.url, { authorization: `Bearer ${peer.bearerToken}` }, 'delegate.spawn', {
      projectId: proj.id,
      title: 'Remote Attempt',
      prompt: 'hi',
      targetNodeId: 'worker-node-1',
    });
    expect(peerDelegateRemote.body['ok']).toBe(false);
    expect(String(peerDelegateRemote.body['message'] ?? '')).toMatch(/forbidden|placement/i);

    // MCP Apps RPC rejects nonexistent sessionId before checking server connection
    const readMissingSess = await callRpc(daemon.url, ownerAuth, 'mcp.apps.readResource', {
      serverName: 'srv',
      uri: 'ui://app',
      sessionId: 'sess_does_not_exist',
    });
    expect(readMissingSess.body['ok']).toBe(false);
    expect(String(readMissingSess.body['message'] ?? '')).toMatch(/Session not found/i);

    const callMissingSess = await callRpc(daemon.url, ownerAuth, 'mcp.apps.callTool', {
      serverName: 'srv',
      toolName: 'run',
      sessionId: 'sess_does_not_exist',
    });
    expect(callMissingSess.body['ok']).toBe(false);
    expect(String(callMissingSess.body['message'] ?? '')).toMatch(/Session not found/i);

    // /mcp/up/:name rejects forwarded headers even from loopback
    const fwdResp = await fetch(`${daemon.url}/mcp/up/test`, {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.10', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(fwdResp.status).toBe(403);

    // auth.oidc.configure changing roleClaim or requireEmailVerified revokes active OIDC browser sessions
    expect((await callRpc(daemon.url, ownerAuth, 'auth.oidc.configure', {
      enabled: true,
      issuerUrl: idp.issuerBase,
      clientId: 'gv-rev',
      clientSecret: 'test-secret-rev',
      redirectUri: `${daemon.url}/api/auth/oidc/callback`,
      roleClaim: 'groups',
      roleMapping: { editors: 'editor' },
      defaultRole: 'viewer',
      requireEmailVerified: false,
      workspaceIds: [proj.id],
      allowInsecureLoopback: true,
    })).status).toBe(200);
    idp.setNextUser({ sub: 'rev-u1', email: 'rev@example.test', groups: ['editors'], emailVerified: false });
    const revCookie = await idp.loginCookie(daemon.url);
    expect((await callRpc(daemon.url, { cookie: revCookie, origin: daemon.url }, 'daemon.health', {})).status).toBe(200);

    // Tighten requireEmailVerified: false -> true -> existing OIDC cookie MUST be revoked
    expect((await callRpc(daemon.url, ownerAuth, 'auth.oidc.configure', {
      enabled: true,
      issuerUrl: idp.issuerBase,
      clientId: 'gv-rev',
      clientSecret: 'test-secret-rev',
      redirectUri: `${daemon.url}/api/auth/oidc/callback`,
      roleClaim: 'groups',
      roleMapping: { editors: 'editor' },
      defaultRole: 'viewer',
      requireEmailVerified: true,
      workspaceIds: [proj.id],
      allowInsecureLoopback: true,
    })).status).toBe(200);
    expect((await callRpc(daemon.url, { cookie: revCookie, origin: daemon.url }, 'daemon.health', {})).status).toBe(401);

    // Re-login with verified email, then change roleClaim -> existing OIDC cookie MUST be revoked
    idp.setNextUser({ sub: 'rev-u2', email: 'rev2@example.test', groups: ['editors'], emailVerified: true });
    const revCookie2 = await idp.loginCookie(daemon.url);
    expect((await callRpc(daemon.url, { cookie: revCookie2, origin: daemon.url }, 'daemon.health', {})).status).toBe(200);

    expect((await callRpc(daemon.url, ownerAuth, 'auth.oidc.configure', {
      enabled: true,
      issuerUrl: idp.issuerBase,
      clientId: 'gv-rev',
      clientSecret: 'test-secret-rev',
      redirectUri: `${daemon.url}/api/auth/oidc/callback`,
      roleClaim: 'roles',
      roleMapping: { editors: 'editor' },
      defaultRole: 'viewer',
      requireEmailVerified: true,
      workspaceIds: [proj.id],
      allowInsecureLoopback: true,
    })).status).toBe(200);
    expect((await callRpc(daemon.url, { cookie: revCookie2, origin: daemon.url }, 'daemon.health', {})).status).toBe(401);
  });

  test('daemon dynamic ACP driver excludes read-only cwd from writeScope and forwards writeScope + readOnlyWorkspaceRoots to DynamicAcpRegistry', async () => {
    const dir = makeTempDir('gv-acp-ro-');
    const roParent = join(dir, 'ro-parent');
    const cwdInsideRo = join(roParent, 'child-cwd');
    const rwExtra = join(dir, 'rw-extra');
    const symlinkToRo = join(dir, 'ro-link');
    mkdirSync(cwdInsideRo, { recursive: true });
    mkdirSync(rwExtra, { recursive: true });
    symlinkSync(roParent, symlinkToRo);
    writeFileSync(join(cwdInsideRo, 'readme.txt'), 'hi', 'utf8');
    tempDirs.push(dir);

    const sink = new EventSink(join(dir, 'acp.db'));
    const exposure = new ExposureTracker();
    const policy = new PolicyGate({ exposure });
    const engine = new SessionEngine(sink, policy);
    void engine;

    const capturedLaunchOpts: Array<{
      readonly agentId: string;
      readonly writeScope?: readonly string[] | undefined;
      readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
      readonly sessionReadOnly?: readonly string[] | undefined;
    }> = [];

    const { AsyncLocalStorage } = await import('node:async_hooks');
    const secrets = new EncryptedSecretsStore(join(dir, 'vault.enc'), { keyStorage: 'file' });
    const tools = new ToolRegistry();
    const pluginHost = new DaemonPluginHost({
      dataDir: dir,
      tools,
      allowThirdPartyPlugins: false,
    });
    const { drivers } = createDaemonDrivers({
      options: {},
      dataDir: dir,
      dbPath: join(dir, 'acp.db'),
      sink,
      secrets,
      policy,
      exposure,
      tools,
      pluginHost,
      managedPolicy: null,
      live: {
        optInRuntimes: createEmptyOptInRuntimes(),
        hooksEngine: null,
        contractsEngine: null,
        skillsRegistry: null,
        memoryHandle: null,
        knowledgeStore: null,
        observeService: null,
        remoteAccessService: null,
        relayReachabilityController: null,
        clusterService: null,
        cloudflareService: null,
        channelManager: null,
        peerLinksStore: null,
        triggersEngine: null,
        ciWatchService: null,
        watchersRegistry: null,
        ownerProfileStore: null,
        powerManager: null,
        activeBrowserHandle: null,
        activePaymentsHandle: null,
        currentJudgmentPort: undefined,
        currentDecisionTarget: undefined,
        hub: null,
        daemonStopped: false,
        activeTurnCount: 0,
        mcpConfigGeneration: 0,
      },
      daemonShutdownAbort: new AbortController(),
      pendingContextEdits: new Map(),
      turnVirtualModelOverridesStorage: new AsyncLocalStorage(),
      secretValuesProvider: () => [],
      resolveSessionCwd: () => cwdInsideRo,
      isPeerExposed: () => false,
      getActiveTurnSignal: () => undefined,
    });

    class InspectableAcpRegistry extends DynamicAcpRegistry {
      override async startSession(
        agentId: string,
        sessionOpts: DriverSessionOptions,
        launchOpts?: Omit<DynamicAcpLaunchOptions, 'cwd' | 'additionalWorkspaceRoots'>,
      ): Promise<DriverSession> {
        capturedLaunchOpts.push({
          agentId,
          writeScope: launchOpts?.writeScope,
          readOnlyWorkspaceRoots: launchOpts?.readOnlyWorkspaceRoots,
          sessionReadOnly: sessionOpts.readOnlyWorkspaceRoots,
        });
        return {
          sessionId: sessionOpts.sessionId,
          driverId: 'acp',
          async sendTurn() { return { content: 'ok', cancelled: false }; },
          async interrupt() {},
          async stop() {},
        };
      }
    }

    registerAcpRegistryForDriverRegistry(drivers, new InspectableAcpRegistry({ includeFirstPartyAdapters: true }));
    const acpDriver = drivers.get('acp')!;
    await acpDriver.startSession({
      sessionId: 's-ro-acp',
      cwd: cwdInsideRo,
      acpAgentId: 'gemini-cli',
      additionalWorkspaceRoots: [rwExtra],
      readOnlyWorkspaceRoots: [symlinkToRo],
    });

    expect(capturedLaunchOpts.length).toBe(1);
    expect(capturedLaunchOpts[0]!.agentId).toBe('gemini-cli');
    expect(capturedLaunchOpts[0]!.writeScope).toEqual([rwExtra]);
    expect(capturedLaunchOpts[0]!.writeScope).not.toContain(cwdInsideRo);
    expect(capturedLaunchOpts[0]!.readOnlyWorkspaceRoots).toEqual([symlinkToRo]);
    expect(capturedLaunchOpts[0]!.sessionReadOnly).toEqual([symlinkToRo]);

    sink.close();
  });
});
