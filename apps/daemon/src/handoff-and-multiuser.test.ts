import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver, DriverSession, DriverSessionOptions } from '@goodvibes/driver-core';
import {
  ClusterService,
  createEphemeralClusterSecretStore,
} from '@goodvibes/mod-cluster';
import { runContained } from '@goodvibes/sandbox';
import {
  authorizePrincipalRpc,
  sanitizeEventEnvelopeForPrincipal,
  sanitizeSnapshotForPrincipal,
  securityHeaders,
  toPrincipalIdempotencyScope,
  toPrincipalKey,
  type AuthPrincipal,
} from './auth-principals.ts';
import { hasPreviewTunnelScope } from './preview-tunnel.ts';
import { startDaemon, type RunningDaemon } from './server.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createStubDriver(id: 'native' | 'claude-code' | 'codex' = 'native', onTurn?: (sessionId: string) => void): AgentDriver {
  const caps = {
    streaming: true,
    tools: true,
    steer: false,
    rollback: false,
    usageProbe: false,
  };
  return {
    id,
    displayName: `Stub ${id}`,
    capabilities: caps,
    async probeStatus() {
      return {
        id,
        displayName: `Stub ${id}`,
        installed: true,
        authenticated: true,
        models: [`${id}-model`],
        capabilities: caps,
      };
    },
    async startSession(cfg: DriverSessionOptions): Promise<DriverSession> {
      return {
        sessionId: cfg.sessionId,
        driverId: id,
        async sendTurn(prompt: string, callbacks) {
          onTurn?.(cfg.sessionId);
          const reply = `Reply from ${id}: ${prompt.slice(0, 60)}`;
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

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const res = await runContained(['git', ...args], {
    cwd,
    workspaceRoot: cwd,
    boundary: 'host-allowed',
    useBubblewrap: false,
    timeoutMs: 15_000,
  });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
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

describe('Multi-User Principals, Share Links, Rooms, OIDC SSO, Handoff v2 & Cluster Bridges', () => {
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
      if (dir) {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  });

  test('CSP headers allow wasm-unsafe-eval + blob workers while preserving strict object-src none and zero unsafe-eval', () => {
    const headers = securityHeaders();
    const csp = headers['content-security-policy'] ?? '';
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).toContain("worker-src 'self' blob:");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toContain("'unsafe-eval'");
    const scriptSrcMatch = /script-src ([^;]+)/.exec(csp);
    expect(scriptSrcMatch?.[1] ?? '').not.toContain("'unsafe-inline'");
  });

  test('4-kind principal matrix enforces key isolation, RPC RBAC, preview tunnel guard, and snapshot/event sanitization', async () => {
    const owner: AuthPrincipal = { kind: 'owner' };
    const deviceRead: AuthPrincipal = { kind: 'device', deviceId: 'dev_1', scopes: ['session:read'] };
    const guestView: AuthPrincipal = { kind: 'guest', shareId: 'share_1', role: 'view', sessionId: 'sess_a', roomId: 'room_1', workspaceId: 'proj_a' };
    const guestComment: AuthPrincipal = { kind: 'guest', shareId: 'share_2', role: 'comment', sessionId: 'sess_a', roomId: 'room_1', workspaceId: 'proj_a' };
    const guestParticipate: AuthPrincipal = { kind: 'guest', shareId: 'share_3', role: 'participate', sessionId: 'sess_a', roomId: 'room_1', workspaceId: 'proj_a' };
    const userViewer: AuthPrincipal = { kind: 'user', userId: 'u_view', role: 'viewer', workspaceIds: ['proj_a'], authSource: 'oidc' };
    const userParticipant: AuthPrincipal = { kind: 'user', userId: 'u_part', role: 'participant', workspaceIds: ['proj_a'], authSource: 'oidc' };
    const userEditor: AuthPrincipal = { kind: 'user', userId: 'u_edit', role: 'editor', workspaceIds: ['proj_a'], authSource: 'oidc' };
    const userAdmin: AuthPrincipal = { kind: 'user', userId: 'u_adm', role: 'admin', authSource: 'oidc' };

    expect(toPrincipalKey(owner)).toBe('owner');
    expect(toPrincipalKey(deviceRead)).toBe('device:dev_1');
    expect(toPrincipalKey(guestView)).toBe('guest:share_1');
    expect(toPrincipalKey(userViewer)).toBe('user:u_view');
    expect(toPrincipalIdempotencyScope(guestView)).toBe('guest:share_1:session:sess_a');
    expect(toPrincipalIdempotencyScope(userViewer)).toBe('user:u_view');

    // Preview tunnel strictly blocks guests, viewers, participants, and non-admin editors
    expect(hasPreviewTunnelScope(owner)).toBe(true);
    expect(hasPreviewTunnelScope(guestView)).toBe(false);
    expect(hasPreviewTunnelScope(guestParticipate)).toBe(false);
    expect(hasPreviewTunnelScope(userViewer)).toBe(false);
    expect(hasPreviewTunnelScope(userParticipant)).toBe(false);
    expect(hasPreviewTunnelScope(userEditor)).toBe(false);
    expect(hasPreviewTunnelScope(userAdmin)).toBe(true);

    // Guest RBAC matrix
    expect(authorizePrincipalRpc(guestView, 'session.detail').ok).toBe(true);
    expect(authorizePrincipalRpc(guestView, 'rooms.get').ok).toBe(true);
    expect(authorizePrincipalRpc(guestView, 'rooms.postMessage').ok).toBe(false);
    expect(authorizePrincipalRpc(guestView, 'turn.send').ok).toBe(false);
    expect(authorizePrincipalRpc(guestView, 'pty.list').ok).toBe(false);
    expect(authorizePrincipalRpc(guestView, 'settings.get').ok).toBe(false);
    expect(authorizePrincipalRpc(guestComment, 'rooms.postMessage').ok).toBe(true);
    expect(authorizePrincipalRpc(guestComment, 'turn.send').ok).toBe(false);
    expect(authorizePrincipalRpc(guestParticipate, 'turn.send').ok).toBe(true);
    expect(authorizePrincipalRpc(guestParticipate, 'session.handoff').ok).toBe(false);

    // User RBAC matrix
    expect(authorizePrincipalRpc(userViewer, 'session.detail').ok).toBe(true);
    expect(authorizePrincipalRpc(userViewer, 'turn.send').ok).toBe(false);
    expect(authorizePrincipalRpc(userViewer, 'pty.list').ok).toBe(false);
    expect(authorizePrincipalRpc(userViewer, 'settings.get').ok).toBe(false);
    expect(authorizePrincipalRpc(userParticipant, 'turn.send').ok).toBe(true);
    expect(authorizePrincipalRpc(userParticipant, 'rooms.postMessage').ok).toBe(true);
    expect(authorizePrincipalRpc(userParticipant, 'pty.create').ok).toBe(false);
    expect(authorizePrincipalRpc(userEditor, 'session.create').ok).toBe(true);
    expect(authorizePrincipalRpc(userEditor, 'secrets.set').ok).toBe(false);
    expect(authorizePrincipalRpc(userAdmin, 'secrets.set').ok).toBe(true);
    expect(authorizePrincipalRpc(userAdmin, 'custom.ownerOnly', { authPolicy: { access: 'owner-only', peerAllowed: false, sessionScoped: 'forbidden' } }).ok).toBe(false);

    // Snapshot & Event sanitization: zero host paths, zero approvals/previews, strict workspace filtering
    const fakeSnap = {
      cursor: 10,
      permissionMode: 'jev-decides' as const,
      autonomyLevel: 'high' as const,
      defaultDriver: 'native' as const,
      providerDrivers: {},
      projects: [
        { id: 'proj_a', name: 'Alpha', path: '/Users/alice/secret/alpha', createdAt: 1, updatedAt: 1 },
        { id: 'proj_b', name: 'Beta', path: '/Users/alice/secret/beta', createdAt: 1, updatedAt: 1 },
      ],
      sessions: [
        { id: 'sess_a', projectId: 'proj_a', title: 'Alpha Thread', driverId: 'native' as const, status: 'idle' as const, activeTurnId: null, worktreePath: '/Users/alice/wt/a', createdAt: 1, updatedAt: 1 },
        { id: 'sess_b', projectId: 'proj_b', title: 'Beta Secret', driverId: 'native' as const, status: 'idle' as const, activeTurnId: null, worktreePath: '/Users/alice/wt/b', createdAt: 1, updatedAt: 1 },
      ],
      approvals: [
        { id: 'appr_1', sessionId: 'sess_a', turnId: 'turn_1', callId: 'call_1', toolName: 'exec', summary: 'rm -rf', riskClass: 'admin' as const, status: 'pending' as const, createdAt: 1 },
      ],
      fleet: [
        { id: 'session:sess_a', sessionId: 'sess_a', kind: 'session' as const, driverId: 'native' as const, label: 'Alpha', status: 'idle' as const, isBackgroundService: false, updatedAt: 1 },
        { id: 'svc_daemon_heartbeat', kind: 'background-service' as const, driverId: 'native' as const, label: 'Daemon', status: 'idle' as const, isBackgroundService: true, updatedAt: 1 },
      ],
      previews: [
        { id: 'prev_1', projectId: 'proj_a', title: 'Dev', url: 'http://127.0.0.1:3000', port: 3000, alive: true, detectedAt: 1 },
      ],
      drivers: [
        {
          id: 'native' as const,
          displayName: 'Native',
          installed: true,
          authenticated: true,
          models: ['native-model'],
          capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
          binaryPath: '/usr/local/bin/gv',
        },
      ],
    };

    const guestSnap = await sanitizeSnapshotForPrincipal(fakeSnap, guestView);
    expect(guestSnap.sessions.map((s) => s.id)).toEqual(['sess_a']);
    expect(guestSnap.sessions[0]?.worktreePath).toBeUndefined();
    expect(guestSnap.projects.map((p) => p.id)).toEqual(['proj_a']);
    expect(guestSnap.projects[0]?.path).toBe('[workspace]/alpha');
    expect(guestSnap.approvals).toEqual([]);
    expect(guestSnap.previews).toEqual([]);
    expect(guestSnap.fleet.map((f) => f.id)).toEqual(['session:sess_a']);
    expect(guestSnap.drivers[0]?.binaryPath).toBeUndefined();

    const userSnap = await sanitizeSnapshotForPrincipal(fakeSnap, userViewer);
    expect(userSnap.sessions.map((s) => s.id)).toEqual(['sess_a']);
    expect(userSnap.projects.map((p) => p.id)).toEqual(['proj_a']);
    expect(userSnap.approvals).toEqual([]);
    expect(userSnap.previews).toEqual([]);

    // Event envelope filtering drops pty/approval/preview and cross-workspace events
    const ptyDrop = sanitizeEventEnvelopeForPrincipal(
      { seq: 1, eventId: 'e1', ts: 1, sessionId: 'sess_a', event: { type: 'pty.output', ptyId: 'p1', chunk: 'secret' } },
      guestView,
    );
    expect(ptyDrop).toBeNull();
    const crossWsDrop = sanitizeEventEnvelopeForPrincipal(
      {
        seq: 2,
        eventId: 'e2',
        ts: 1,
        sessionId: 'sess_b',
        event: {
          type: 'message.upserted',
          message: { id: 'm1', sessionId: 'sess_b', role: 'user', content: 'beta', deliveryState: 'sent', createdAt: 1, updatedAt: 1 },
        },
      },
      userViewer,
      undefined,
      (sid) => (sid === 'sess_a' ? 'proj_a' : 'proj_b'),
    );
    expect(crossWsDrop).toBeNull();
  });

  test('Guest share links enforce token-not-in-URL, role enforcement, instant revocation, and rooms @claude/@native mention routing + taint', async () => {
    const dataDir = makeTempDir('gv-p5-share-');
    const wsDir = makeTempDir('gv-p5-ws-');
    tempDirs.push(dataDir, wsDir);

    const modesAtWork: string[] = [];
    const onTurn = (sid: string): void => { modesAtWork.push(daemon.engine.getSessionOverrides(sid)?.permissionMode ?? 'general'); };
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [createStubDriver('native', onTurn), createStubDriver('claude-code', onTurn), createStubDriver('codex')],
    });
    daemons.push(daemon);

    const ownerAuth = { authorization: `Bearer ${daemon.token}` };
    expect((await callRpc(daemon.url, ownerAuth, 'permissions.setMode', { mode: 'yolo' })).status).toBe(200);
    const projRes = await callRpc(daemon.url, ownerAuth, 'project.upsert', { name: 'Collab', path: wsDir });
    expect(projRes.status).toBe(200);
    const projectId = (projRes.body['result'] as { id: string }).id;

    const sessRes = await callRpc(daemon.url, ownerAuth, 'session.create', { projectId, title: 'Shared Session', driverId: 'native' });
    expect(sessRes.status).toBe(200);
    const sessionId = (sessRes.body['result'] as { id: string }).id;

    const otherSessRes = await callRpc(daemon.url, ownerAuth, 'session.create', { projectId, title: 'Private Owner Session', driverId: 'native' });
    const otherSessionId = (otherSessRes.body['result'] as { id: string }).id;

    // Create a hosted multi-agent room and attach @claude + @native
    const roomRes = await callRpc(daemon.url, ownerAuth, 'rooms.create', {
      title: 'Architecture Review',
      projectId,
      sessionId,
      guestAccessRole: 'participate',
    });
    expect(roomRes.status).toBe(200);
    const roomId = (roomRes.body['result'] as { room: { id: string } }).room.id;

    const addClaude = await callRpc(daemon.url, ownerAuth, 'rooms.addAgent', {
      roomId,
      driverId: 'claude-code',
      displayName: 'claude',
    });
    expect(addClaude.status).toBe(200);
    const claudeSessionId = (addClaude.body['result'] as { sessionId: string }).sessionId;

    const addNative = await callRpc(daemon.url, ownerAuth, 'rooms.addAgent', {
      roomId,
      driverId: 'native',
      displayName: 'native',
    });
    expect(addNative.status).toBe(200);
    const nativeSessionId = (addNative.body['result'] as { sessionId: string }).sessionId;

    // Create a passcode-protected guest share link for role='participate' and a view-only link
    const createPartShare = await callRpc(daemon.url, ownerAuth, 'share.create', {
      sessionId,
      roomId,
      role: 'participate',
      maxUses: 2,
      passcode: 'open-sesame',
    });
    expect(createPartShare.status).toBe(200);
    const partShareResult = createPartShare.body['result'] as { link: { id: string }; token: string };

    const createViewShare = await callRpc(daemon.url, ownerAuth, 'share.create', {
      sessionId,
      roomId,
      role: 'view',
      maxUses: 2,
    });
    const viewShareResult = createViewShare.body['result'] as { link: { id: string }; token: string };

    // Reject token in URL query string
    const urlLeakResp = await fetch(`${daemon.url}/api/share/redeem?token=${encodeURIComponent(partShareResult.token)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: daemon.url },
      body: JSON.stringify({ token: partShareResult.token }),
    });
    expect(urlLeakResp.status).toBe(400);

    // Reject missing passcode
    const missingPassResp = await fetch(`${daemon.url}/api/share/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: daemon.url },
      body: JSON.stringify({ token: partShareResult.token }),
    });
    expect(missingPassResp.status).toBe(403);

    // Redeem participate share with valid passcode -> receives an HttpOnly SameSite=Strict cookie, beside the browser's own
    const redeemPartResp = await fetch(`${daemon.url}/api/share/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: daemon.url },
      body: JSON.stringify({ token: partShareResult.token, passcode: 'open-sesame' }),
    });
    expect(redeemPartResp.status).toBe(200);
    const partSetCookies = redeemPartResp.headers.getSetCookie();
    expect(partSetCookies.some((c) => c.includes('gv_share=') && c.includes('HttpOnly') && c.includes('SameSite=Strict'))).toBe(true);
    expect(partSetCookies.some((c) => c.includes('gv_session='))).toBe(false);
    const partCookie = extractCookieValue(partSetCookies, 'gv_share');
    expect(partCookie).toBeTruthy();

    // Redeem view-only share
    const redeemViewResp = await fetch(`${daemon.url}/api/share/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: daemon.url },
      body: JSON.stringify({ token: viewShareResult.token }),
    });
    expect(redeemViewResp.status).toBe(200);
    const viewCookie = extractCookieValue(redeemViewResp.headers.getSetCookie(), 'gv_share');
    expect(viewCookie).toBeTruthy();

    const viewHeaders = { cookie: `gv_share=${viewCookie}`, 'x-gv-share': '1', origin: daemon.url };
    const partHeaders = { cookie: `gv_share=${partCookie}`, 'x-gv-share': '1', origin: daemon.url };

    // View guest can read bound session & room, but CANNOT access other session, postMessage, settings, pty, or /mcp
    expect((await callRpc(daemon.url, viewHeaders, 'session.detail', { sessionId })).status).toBe(200);
    expect((await callRpc(daemon.url, viewHeaders, 'session.detail', { sessionId: otherSessionId })).status).toBe(403);
    expect((await callRpc(daemon.url, viewHeaders, 'rooms.get', { roomId })).status).toBe(200);
    expect((await callRpc(daemon.url, viewHeaders, 'rooms.postMessage', { roomId, content: 'hi' })).status).toBe(403);
    expect((await callRpc(daemon.url, viewHeaders, 'settings.get', { key: 'permissions.mode' })).status).toBe(403);
    expect((await callRpc(daemon.url, viewHeaders, 'pty.list', {})).status).toBe(403);
    const guestMcpResp = await fetch(`${daemon.url}/mcp`, {
      method: 'POST',
      headers: { ...viewHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(guestMcpResp.status).toBe(403);

    const askBoth = async (by: Record<string, string>): Promise<void> => {
      const { promise, resolve } = Promise.withResolvers<void>();
      const atWork = new Set([claudeSessionId, nativeSessionId]);
      const unsubscribe = daemon.sink.subscribe(({ event }) => {
        if (event.type === 'turn.completed' && atWork.delete(event.sessionId) && atWork.size === 0) resolve();
      });
      const postRes = await callRpc(daemon.url, by, 'rooms.postMessage', { roomId, content: '@claude @native please audit this module' });
      expect(postRes.status).toBe(200);
      const triggered = (postRes.body['result'] as { triggeredAgents: Array<{ driverId: string; sessionId: string }> }).triggeredAgents;
      expect(triggered.map((t) => t.driverId).sort()).toEqual(['claude-code', 'native']);
      await promise;
      unsubscribe();
    };
    // What comes in through the participate link never runs at the user's level, and what the user writes does
    await askBoth(partHeaders);
    expect(modesAtWork.splice(0)).toEqual(['ask', 'ask']);
    await askBoth(ownerAuth);
    expect(modesAtWork.splice(0)).toEqual(['general', 'general']);

    // Nothing of it is outside text
    for (const sid of [claudeSessionId, nativeSessionId]) {
      expect(daemon.engine.getSessionOverrides(sid)?.turnInputParty).toBeUndefined();
      expect(daemon.sink.listExposures().filter((e) => e.sessionId === sid)).toEqual([]);
    }
    const eventsAfterRoom = daemon.sink.readEventsSince(0).events;
    expect(eventsAfterRoom.some((e) => e.event.type === 'room.message')).toBe(true);
    expect(eventsAfterRoom.some((e) => e.event.type === 'room.agent.mentioned')).toBe(true);

    // Instant revocation: share.revoke immediately invalidates active guest cookie
    const revokeRes = await callRpc(daemon.url, ownerAuth, 'share.revoke', { id: partShareResult.link.id });
    expect(revokeRes.status).toBe(200);
    expect((revokeRes.body['result'] as { revoked: boolean }).revoked).toBe(true);
    const afterRevoke = await callRpc(daemon.url, partHeaders, 'rooms.get', { roomId });
    expect(afterRevoke.status).toBe(401);
  });

  test('OIDC PKCE + JWKS mock-IdP flow sets SameSite=Lax tx -> SameSite=Strict session, enforces workspace isolation, rejects alg:none, and revokes user', async () => {
    const dataDir = makeTempDir('gv-p5-oidc-');
    const wsA = makeTempDir('gv-p5-oidc-a-');
    const wsB = makeTempDir('gv-p5-oidc-b-');
    tempDirs.push(dataDir, wsA, wsB);

    // Generate RSA keypair for mock IdP JWKS
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pubJwk = publicKey.export({ format: 'jwk' }) as { kty: string; n: string; e: string };
    const kid = 'mock-key-1';

    let nextMode: 'valid' | 'alg-none' = 'valid';
    let lastNonce = '';
    let lastCodeChallenge = '';
    let lastClientId = '';
    let issuerBase = '';

    const signJwt = (header: Record<string, unknown>, payload: Record<string, unknown>): string => {
      const h = Buffer.from(JSON.stringify(header)).toString('base64url');
      const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
      if (header['alg'] === 'none') {
        return `${h}.${p}.`;
      }
      const sig = cryptoSign('sha256', Buffer.from(`${h}.${p}`, 'ascii'), privateKey).toString('base64url');
      return `${h}.${p}.${sig}`;
    };

    const idpServer = Bun.serve({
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
          const idToken = nextMode === 'alg-none'
            ? signJwt({ alg: 'none', typ: 'JWT' }, {
                iss: issuerBase,
                sub: 'user-mallory',
                aud: lastClientId,
                exp: nowSec + 300,
                nonce: lastNonce,
                email: 'mallory@example.test',
                email_verified: true,
                groups: ['admins'],
              })
            : signJwt({ alg: 'RS256', typ: 'JWT', kid }, {
                iss: issuerBase,
                sub: 'user-alice',
                aud: lastClientId,
                exp: nowSec + 300,
                nonce: lastNonce,
                email: 'alice@example.test',
                email_verified: true,
                name: 'Alice',
                groups: ['editors'],
              });
          return Response.json({
            token_type: 'Bearer',
            access_token: 'mock-access-tok',
            id_token: idToken,
          });
        }
        return new Response('Not Found', { status: 404 });
      },
    });
    servers.push(idpServer);
    issuerBase = `http://127.0.0.1:${idpServer.port}`;

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [createStubDriver('native')],
    });
    daemons.push(daemon);

    const ownerAuth = { authorization: `Bearer ${daemon.token}` };
    const projA = (await callRpc(daemon.url, ownerAuth, 'project.upsert', { name: 'WorkspaceA', path: wsA })).body['result'] as { id: string };
    const projB = (await callRpc(daemon.url, ownerAuth, 'project.upsert', { name: 'WorkspaceB', path: wsB })).body['result'] as { id: string };
    const sessA = (await callRpc(daemon.url, ownerAuth, 'session.create', { projectId: projA.id, title: 'Alpha Work' })).body['result'] as { id: string };
    const sessB = (await callRpc(daemon.url, ownerAuth, 'session.create', { projectId: projB.id, title: 'Beta Secret' })).body['result'] as { id: string };

    // Configure OIDC SSO scoped to WorkspaceA
    const cfgRes = await callRpc(daemon.url, ownerAuth, 'auth.oidc.configure', {
      enabled: true,
      issuerUrl: issuerBase,
      clientId: 'gv-test-client',
      clientSecret: 'mock-oidc-client-secret-value',
      redirectUri: `${daemon.url}/api/auth/oidc/callback`,
      roleMapping: { editors: 'editor', admins: 'admin' },
      defaultRole: 'viewer',
      workspaceIds: [projA.id],
      allowInsecureLoopback: true,
    });
    expect(cfgRes.status).toBe(200);
    expect((cfgRes.body['result'] as { hasClientSecret: boolean }).hasClientSecret).toBe(true);

    // 1. Start OIDC authorization -> 302 + gv_oidc_tx SameSite=Lax cookie
    const startResp = await fetch(`${daemon.url}/api/auth/oidc/start`, { redirect: 'manual' });
    expect(startResp.status).toBe(302);
    const authLocation = startResp.headers.get('location') ?? '';
    const authUrl = new URL(authLocation);
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    lastCodeChallenge = authUrl.searchParams.get('code_challenge') ?? '';
    lastNonce = authUrl.searchParams.get('nonce') ?? '';
    lastClientId = authUrl.searchParams.get('client_id') ?? '';
    const state = authUrl.searchParams.get('state') ?? '';

    const startCookies = startResp.headers.getSetCookie();
    expect(startCookies.some((c) => c.includes('gv_oidc_tx=') && c.includes('SameSite=Lax') && c.includes('Path=/api/auth/oidc/callback'))).toBe(true);
    const txCookie = extractCookieValue(startCookies, 'gv_oidc_tx');
    expect(txCookie).toBe(state);

    // 2. Callback completes PKCE + RS256 JWKS verification -> issues SameSite=Strict gv_session
    const cbResp = await fetch(
      `${daemon.url}/api/auth/oidc/callback?code=auth-code-1&state=${encodeURIComponent(state)}`,
      {
        redirect: 'manual',
        headers: {
          cookie: `gv_oidc_tx=${txCookie}`,
          accept: 'application/json',
        },
      },
    );
    expect(cbResp.status).toBe(200);
    const cbCookies = cbResp.headers.getSetCookie();
    expect(cbCookies.some((c) => c.includes('gv_session=') && c.includes('HttpOnly') && c.includes('SameSite=Strict'))).toBe(true);
    expect(cbCookies.some((c) => c.includes('gv_oidc_tx=') && c.includes('Max-Age=0'))).toBe(true);
    const userCookie = extractCookieValue(cbCookies, 'gv_session');
    expect(userCookie).toBeTruthy();

    const userHeaders = { cookie: `gv_session=${userCookie}`, origin: daemon.url };

    // 3. Enforce workspace isolation + owner-only /mcp isolation
    expect((await callRpc(daemon.url, userHeaders, 'session.detail', { sessionId: sessA.id })).status).toBe(200);
    expect((await callRpc(daemon.url, userHeaders, 'session.detail', { sessionId: sessB.id })).status).toBe(403);
    const searchRes = await callRpc(daemon.url, userHeaders, 'session.search', { query: 'Beta' });
    expect(searchRes.status).toBe(200);
    expect((searchRes.body['result'] as { sessions: unknown[] }).sessions).toEqual([]);
    const mcpResp = await fetch(`${daemon.url}/mcp`, {
      method: 'POST',
      headers: { ...userHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(mcpResp.status).toBe(403);

    // 3b. Passkey scoping: minting a step-up challenge as OIDC user binds strictly to `user:user-alice`, NEVER `'owner'`!
    await callRpc(daemon.url, ownerAuth, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true });
    const userStepUpMint = await callRpc(daemon.url, userHeaders, 'stepup.challenge.mint', {
      method: 'POST',
      path: '/api/rpc/session.create',
      principalId: 'owner',
    });
    expect(userStepUpMint.status).toBe(200);
    expect((userStepUpMint.body['result'] as { binding: { principalId: string } }).binding.principalId).toBe('user:user-alice');

    // 4. Reject alg: none forged ID token
    nextMode = 'alg-none';
    const start2 = await fetch(`${daemon.url}/api/auth/oidc/start`, { redirect: 'manual' });
    const u2 = new URL(start2.headers.get('location') ?? '');
    lastCodeChallenge = u2.searchParams.get('code_challenge') ?? '';
    lastNonce = u2.searchParams.get('nonce') ?? '';
    const state2 = u2.searchParams.get('state') ?? '';
    const tx2 = extractCookieValue(start2.headers.getSetCookie(), 'gv_oidc_tx');
    const badCb = await fetch(
      `${daemon.url}/api/auth/oidc/callback?code=auth-code-2&state=${encodeURIComponent(state2)}`,
      { redirect: 'manual', headers: { cookie: `gv_oidc_tx=${tx2}` } },
    );
    expect(badCb.status).toBe(401);

    // 5. Revoke OIDC user immediately invalidates live gv_session cookie
    const revRes = await callRpc(daemon.url, ownerAuth, 'auth.oidc.revokeUser', { userId: 'user-alice', reason: 'offboarded' });
    expect(revRes.status).toBe(200);
    const afterRev = await callRpc(daemon.url, userHeaders, 'session.detail', { sessionId: sessA.id });
    expect(afterRev.status).toBe(401);

    // 6. Standalone revoked user trying to sign back in via OIDC callback gets 403 USER_REVOKED and zero gv_session cookie
    nextMode = 'valid';
    const start3 = await fetch(`${daemon.url}/api/auth/oidc/start`, { redirect: 'manual' });
    expect(start3.status).toBe(302);
    const u3 = new URL(start3.headers.get('location') ?? '');
    lastCodeChallenge = u3.searchParams.get('code_challenge') ?? '';
    lastNonce = u3.searchParams.get('nonce') ?? '';
    const state3 = u3.searchParams.get('state') ?? '';
    const tx3 = extractCookieValue(start3.headers.getSetCookie(), 'gv_oidc_tx');
    const revokedCb = await fetch(
      `${daemon.url}/api/auth/oidc/callback?code=auth-code-3&state=${encodeURIComponent(state3)}`,
      {
        redirect: 'manual',
        headers: { cookie: `gv_oidc_tx=${tx3}`, accept: 'application/json' },
      },
    );
    expect(revokedCb.status).toBe(403);
    const revokedCbBody = (await revokedCb.json()) as { ok: boolean; code: string; message: string };
    expect(revokedCbBody.ok).toBe(false);
    expect(revokedCbBody.code).toBe('USER_REVOKED');
    expect(revokedCbBody.message).toContain('user-alice');
    const revokedCbCookies = revokedCb.headers.getSetCookie();
    expect(revokedCbCookies.some((c) => c.startsWith('gv_session='))).toBe(false);
    expect(revokedCbCookies.some((c) => c.includes('gv_oidc_tx=') && c.includes('Max-Age=0'))).toBe(true);

    // 7. auth.oidc.status lists the revoked user
    const statusWhileRevoked = await callRpc(daemon.url, ownerAuth, 'auth.oidc.status', {});
    expect(statusWhileRevoked.status).toBe(200);
    const statusRevokedRes = statusWhileRevoked.body['result'] as {
      revokedUsersCount: number;
      revokedUsers: Array<{ userId: string; revokedAt: number; epoch: number; reason?: string }>;
    };
    expect(statusRevokedRes.revokedUsersCount).toBe(1);
    expect(statusRevokedRes.revokedUsers.length).toBe(1);
    expect(statusRevokedRes.revokedUsers[0]?.userId).toBe('user-alice');
    expect(statusRevokedRes.revokedUsers[0]?.reason).toBe('offboarded');
    expect(statusRevokedRes.revokedUsers[0]?.epoch).toBe(1);

    // 8. auth.oidc.unrevokeUser removes block while preserving epoch (old cookie STILL fails, fresh login succeeds at epoch 2)
    const unrevRes = await callRpc(daemon.url, ownerAuth, 'auth.oidc.unrevokeUser', { userId: 'user-alice' });
    expect(unrevRes.status).toBe(200);
    const unrevResult = unrevRes.body['result'] as { ok: boolean; userId: string; epoch: number; revoked: boolean; wasRevoked: boolean };
    expect(unrevResult.ok).toBe(true);
    expect(unrevResult.userId).toBe('user-alice');
    expect(unrevResult.epoch).toBe(1);
    expect(unrevResult.revoked).toBe(false);
    expect(unrevResult.wasRevoked).toBe(true);

    // Pre-revocation cookie remains invalid forever
    const oldCookieAfterUnrev = await callRpc(daemon.url, userHeaders, 'session.detail', { sessionId: sessA.id });
    expect(oldCookieAfterUnrev.status).toBe(401);

    // auth.oidc.status no longer lists user-alice as revoked
    const statusAfterUnrev = await callRpc(daemon.url, ownerAuth, 'auth.oidc.status', {});
    expect(statusAfterUnrev.status).toBe(200);
    const statusUnrevRes = statusAfterUnrev.body['result'] as {
      revokedUsersCount: number;
      revokedUsers: Array<{ userId: string }>;
    };
    expect(statusUnrevRes.revokedUsersCount).toBe(0);
    expect(statusUnrevRes.revokedUsers).toEqual([]);

    // Fresh OIDC login now succeeds with a higher epoch (> 1)
    const start4 = await fetch(`${daemon.url}/api/auth/oidc/start`, { redirect: 'manual' });
    expect(start4.status).toBe(302);
    const u4 = new URL(start4.headers.get('location') ?? '');
    lastCodeChallenge = u4.searchParams.get('code_challenge') ?? '';
    lastNonce = u4.searchParams.get('nonce') ?? '';
    const state4 = u4.searchParams.get('state') ?? '';
    const tx4 = extractCookieValue(start4.headers.getSetCookie(), 'gv_oidc_tx');
    const restoredCb = await fetch(
      `${daemon.url}/api/auth/oidc/callback?code=auth-code-4&state=${encodeURIComponent(state4)}`,
      {
        redirect: 'manual',
        headers: { cookie: `gv_oidc_tx=${tx4}`, accept: 'application/json' },
      },
    );
    expect(restoredCb.status).toBe(200);
    const restoredBody = (await restoredCb.json()) as { ok: boolean; userId: string; epoch: number };
    expect(restoredBody.ok).toBe(true);
    expect(restoredBody.userId).toBe('user-alice');
    expect(restoredBody.epoch).toBe(2);
    const newUserCookie = extractCookieValue(restoredCb.headers.getSetCookie(), 'gv_session');
    expect(newUserCookie).toBeTruthy();
    const afterRestoreRpc = await callRpc(
      daemon.url,
      { cookie: `gv_session=${newUserCookie}`, origin: daemon.url },
      'session.detail',
      { sessionId: sessA.id },
    );
    expect(afterRestoreRpc.status).toBe(200);
  });

  test('Chunked ThreadHandoff v2 transfers >200 messages + git bundle + uncommitted diff + nested subagents, keeps the user level and rolls back atomically', async () => {
    const srcDataDir = makeTempDir('gv-p5-ho-src-');
    const dstDataDir = makeTempDir('gv-p5-ho-dst-');
    const srcRepoDir = makeTempDir('gv-p5-ho-srcrepo-');
    const dstRepoDir = makeTempDir('gv-p5-ho-dstrepo-');
    tempDirs.push(srcDataDir, dstDataDir, srcRepoDir, dstRepoDir);

    // Initialize shared base git commit on both source and destination repos, plus extra commit + dirty worktree on source
    for (const dir of [srcRepoDir, dstRepoDir]) {
      await runGit(dir, ['init', '-b', 'main']);
      await runGit(dir, ['config', 'user.email', 'test@goodvibes.local']);
      await runGit(dir, ['config', 'user.name', 'Test User']);
    }
    writeFileSync(join(srcRepoDir, 'README.md'), 'Base Repo\n');
    await runGit(srcRepoDir, ['add', 'README.md']);
    await runGit(srcRepoDir, ['commit', '-m', 'Initial commit']);
    // Clone base commit into dstRepoDir via git bundle or mirror file
    writeFileSync(join(dstRepoDir, 'README.md'), 'Base Repo\n');
    await runGit(dstRepoDir, ['add', 'README.md']);
    await runGit(dstRepoDir, ['commit', '-m', 'Initial commit']);

    // Add second commit + uncommitted diff + untracked file on source repo
    writeFileSync(join(srcRepoDir, 'feature.ts'), 'export const feature = 42;\n');
    await runGit(srcRepoDir, ['add', 'feature.ts']);
    await runGit(srcRepoDir, ['commit', '-m', 'Add feature']);
    const headSha = await runGit(srcRepoDir, ['rev-parse', 'HEAD']);
    writeFileSync(join(srcRepoDir, 'feature.ts'), 'export const feature = 99;\n');
    writeFileSync(join(srcRepoDir, 'notes.txt'), 'untracked work in progress\n');

    const srcDaemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: srcDataDir,
      dbPath: join(srcDataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [createStubDriver('native')],
    });
    const dstDaemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: dstDataDir,
      dbPath: join(dstDataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [createStubDriver('native')],
    });
    daemons.push(srcDaemon, dstDaemon);

    const srcAuth = { authorization: `Bearer ${srcDaemon.token}` };
    const dstAuth = { authorization: `Bearer ${dstDaemon.token}` };

    const srcProj = (await callRpc(srcDaemon.url, srcAuth, 'project.upsert', { name: 'Repo', path: srcRepoDir })).body['result'] as { id: string };
    const dstProj = (await callRpc(dstDaemon.url, dstAuth, 'project.upsert', { name: 'Repo', path: dstRepoDir })).body['result'] as { id: string };

    const rootSess = (await callRpc(srcDaemon.url, srcAuth, 'session.create', { projectId: srcProj.id, title: 'Large Thread' })).body['result'] as { id: string };

    // Populate 210 messages (exceeding old 200-message v1 cap!) with thinking + tools
    const now = Date.now();
    const msgEvents = [];
    for (let i = 0; i < 210; i += 1) {
      msgEvents.push({
        sessionId: rootSess.id,
        event: {
          type: 'message.upserted' as const,
          message: {
            id: `m_${i}`,
            sessionId: rootSess.id,
            role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
            content: `Message number ${i}`,
            ...(i === 1 ? { thinking: 'Deep reasoning preserved in v2' } : {}),
            ...(i === 209 ? { turnId: 't_last' } : {}),
            deliveryState: 'sent' as const,
            createdAt: now + i,
            updatedAt: now + i,
          },
        },
      });
    }
    srcDaemon.sink.commit(msgEvents);
    // Add verified checkpoint at HEAD
    srcDaemon.sink.commit([{
      sessionId: rootSess.id,
      event: {
        type: 'checkpoint.created',
        checkpoint: {
          id: 'cp_head',
          sessionId: rootSess.id,
          label: 'Feature commit',
          refName: `refs/goodvibes/checkpoints/${rootSess.id}/cp_head`,
          commitSha: headSha,
          createdAt: now + 300,
        },
      },
    }]);

    // Add nested child subagent (depth 1) + grandchild subagent (depth 2)
    const childSess = srcDaemon.engine.createSession({ projectId: srcProj.id, parentSessionId: rootSess.id, agent: true, title: 'Child Subagent' });
    srcDaemon.sink.commit([{
      sessionId: childSess.id,
      event: {
        type: 'message.upserted',
        message: { id: 'cm_1', sessionId: childSess.id, role: 'assistant', content: 'Child output', deliveryState: 'sent', createdAt: now + 400, updatedAt: now + 400 },
      },
    }]);
    // The last reply ran a command, started the child and a workflow, and failed; a notice was shown after it
    const otherSess = srcDaemon.engine.createSession({ projectId: srcProj.id, title: 'Not handed off' });
    srcDaemon.sink.commit([{
      sessionId: rootSess.id,
      event: {
        type: 'message.upserted',
        message: {
          id: 'm_209',
          sessionId: rootSess.id,
          turnId: 't_last',
          role: 'assistant',
          content: 'Before.After.',
          deliveryState: 'failed',
          error: 'Out of credit',
          usage: { inputTokens: 1200, outputTokens: 34, costUsd: 0.5 },
          tools: [
            { callId: 'c_kept', toolName: 'bash', status: 'done', label: 'ls', startedAt: now, output: { kind: 'text', lines: 1 } },
            { callId: 'c_lost', toolName: 'bash', status: 'done', label: 'pwd', startedAt: now, output: { kind: 'text', lines: 1 } },
          ],
          parts: [
            { kind: 'text', at: 0 },
            { kind: 'tool', callId: 'c_kept' },
            { kind: 'agent', sessionId: childSess.id },
            { kind: 'agent', sessionId: otherSess.id },
            { kind: 'text', at: 7 },
            {
              kind: 'workflow',
              run: {
                runId: 'run_1', name: 'Checks', status: 'running', startedAt: now,
                steps: [{ id: 's1', name: 'Look', kind: 'prompt', dependsOn: [], status: 'running', attempts: 1, sessionId: childSess.id }],
              },
            },
          ],
          createdAt: now + 209,
          updatedAt: now + 209,
        },
      },
    }]);
    srcDaemon.sink.addToolOutputs(rootSess.id, [{ turnId: 't_last', callId: 'c_kept', text: 'feature.ts\nREADME.md' }]);
    srcDaemon.engine.addNote({ sessionId: rootSess.id, id: 'n_1', text: 'Switched model', tone: 'plain' });
    const grandChildSess = srcDaemon.engine.createSession({ projectId: srcProj.id, parentSessionId: childSess.id, agent: true, title: 'Grandchild Subagent' });
    srcDaemon.sink.commit([{
      sessionId: grandChildSess.id,
      event: {
        type: 'message.upserted',
        message: { id: 'gcm_1', sessionId: grandChildSess.id, role: 'assistant', content: 'Grandchild output', deliveryState: 'sent', createdAt: now + 410, updatedAt: now + 410 },
      },
    }]);

    // The session had read a page and carries a mark set by 4.3.0; the user keeps the child at Low
    srcDaemon.engine.policy.exposure.record(rootSess.id, 'web', 'https://example.com/page');
    srcDaemon.engine.policy.exposure.record(rootSess.id, 'peer', 'principal:device:dev_1');
    srcDaemon.engine.setSessionOverrides(rootSess.id, { turnInputParty: { party: 'other', who: 'principal:device:dev_1' } });
    expect((await callRpc(srcDaemon.url, srcAuth, 'session.setOverrides', { sessionId: childSess.id, permissionMode: 'ask' })).status).toBe(200);
    expect((await callRpc(dstDaemon.url, dstAuth, 'permissions.setMode', { mode: 'yolo' })).status).toBe(200);

    // Transfer via session.handoff version=2 (uses POST /api/handoff/upload with SHA-256)
    // AND also test explicit chunked session.handoff.init -> chunk -> commit RPC sequence!
    const v2Res = await callRpc(srcDaemon.url, srcAuth, 'session.handoff', {
      sessionId: rootSess.id,
      targetUrl: dstDaemon.url,
      bearerToken: dstDaemon.token,
      targetProjectId: dstProj.id,
      version: 2,
      markReadOnly: false,
    });
    expect(v2Res.status).toBe(200);
    const remoteCommit = (v2Res.body['result'] as { remote: { sessionId: string; importedMessages: number; importedSubagents: number; importedCheckpoints: number; quarantineBranch?: string; quarantineWorktreePath?: string; subagentSessionIds: string[] } }).remote;
    expect(remoteCommit.importedMessages).toBe(212);
    expect(remoteCommit.importedSubagents).toBe(2);
    expect(remoteCommit.importedCheckpoints).toBe(1);
    expect(remoteCommit.quarantineBranch).toMatch(/^gv\/handoff-/);
    expect(remoteCommit.quarantineWorktreePath && existsSync(remoteCommit.quarantineWorktreePath)).toBe(true);
    expect(readFileSync(join(remoteCommit.quarantineWorktreePath!, 'feature.ts'), 'utf8')).toContain('feature = 99');
    expect(readFileSync(join(remoteCommit.quarantineWorktreePath!, 'notes.txt'), 'utf8')).toContain('untracked work');

    // Verify full 210 root messages + thinking preserved
    const arrivedDetail = dstDaemon.sink.getSessionDetail(remoteCommit.sessionId);
    expect(arrivedDetail?.messages.length).toBe(210);
    expect(arrivedDetail?.messages[1]?.thinking).toBe('Deep reasoning preserved in v2');
    expect(arrivedDetail?.checkpoints.length).toBe(1);
    const lastReply = arrivedDetail!.messages[209]!;
    expect(lastReply).toMatchObject({ deliveryState: 'failed', error: 'Out of credit', usage: { inputTokens: 1200, outputTokens: 34, costUsd: 0.5 } });
    // Only the agent that came along is linked, and the workflow no longer runs
    expect(lastReply.parts).toMatchObject([
      { kind: 'text', at: 0 },
      { kind: 'tool', callId: 'c_kept' },
      { kind: 'agent', sessionId: remoteCommit.subagentSessionIds[0]! },
      { kind: 'text', at: 7 },
      { kind: 'workflow', run: { name: 'Checks', status: 'interrupted', steps: [{ sessionId: remoteCommit.subagentSessionIds[0]! }] } },
    ]);
    // A call whose output is not here says so by having none
    expect(lastReply.tools?.map((t) => Boolean(t.output))).toEqual([true, false]);
    expect(dstDaemon.sink.getToolOutputs(remoteCommit.sessionId, 't_last', ['c_kept'])).toEqual([{ callId: 'c_kept', text: 'feature.ts\nREADME.md' }]);
    expect(arrivedDetail?.notes).toMatchObject([{ text: 'Switched model', afterMessageId: lastReply.id }]);
    // It goes on at this machine's level; only the page it had read stays outside text, and the child stays at Low
    expect(dstDaemon.engine.getSessionOverrides(remoteCommit.sessionId)?.turnInputParty).toBeUndefined();
    expect(dstDaemon.engine.policy.exposure.get(remoteCommit.sessionId).map((e) => e.origin)).toEqual(['handoff-v2-prior:https://example.com/page']);
    const writeIn = (sessionId: string) => dstDaemon.engine.gateToolAction({
      sessionId,
      turnId: 'turn-write-check',
      callId: 'call-write-check',
      workspaceRoot: remoteCommit.quarantineWorktreePath!,
      toolName: 'write',
      riskClass: 'write',
      summary: 'Write file',
      targetPaths: [join(remoteCommit.quarantineWorktreePath!, 'a.txt')],
      rawInput: { path: 'a.txt', content: 'hi' },
      goodvibesHomes: [],
    });
    expect((await writeIn(remoteCommit.sessionId)).allowed).toBe(true);
    expect(dstDaemon.engine.getSessionOverrides(remoteCommit.subagentSessionIds[0]!)?.permissionMode).toBe('ask');
    expect(dstDaemon.fleet.listNodes(true).some((n) => n.sessionId === remoteCommit.subagentSessionIds[0])).toBe(true);

    // Sent once more, as after an answer that got lost, it is the same session there
    const again = await callRpc(srcDaemon.url, srcAuth, 'session.handoff', {
      sessionId: rootSess.id,
      targetUrl: dstDaemon.url,
      bearerToken: dstDaemon.token,
      targetProjectId: dstProj.id,
      version: 2,
      markReadOnly: false,
    });
    expect((again.body['result'] as { remote: { sessionId: string } }).remote.sessionId).toBe(remoteCommit.sessionId);

    // In chunks: the folder of the first session is made, the one of the second is broken, and nothing stays behind
    const sessionsBeforeBad = dstDaemon.sink.listSessions().length;
    const worktreesBeforeBad = await runGit(dstRepoDir, ['worktree', 'list']);
    const refsBeforeBad = await runGit(dstRepoDir, ['for-each-ref']);
    const goodBundlePath = join(srcDataDir, 'good.bundle');
    await runGit(srcRepoDir, ['bundle', 'create', goodBundlePath, 'HEAD']);
    const goodBundle = readFileSync(goodBundlePath);
    const badBundlePayload = Buffer.from(
      JSON.stringify({
        targetProjectId: dstProj.id,
        folders: {
          projects: { p0: { name: 'Repo' } },
          worktrees: { w0: { repository: 'r0', headSha, filesSha: headSha }, w1: { repository: 'r1', headSha, filesSha: headSha } },
          repositories: {
            r0: { sha256: createHash('sha256').update(goodBundle).digest('hex'), bundleBase64: goodBundle.toString('base64') },
            r1: { sha256: 'a'.repeat(64), bundleBase64: Buffer.from('cut off').toString('base64') },
          },
          sessions: {
            src_root_bad: { place: { project: 'p0', inside: '', worktree: 'w0' }, attached: [], checkpoints: [] },
            src_sub_bad: { place: { project: 'p0', inside: '', worktree: 'w1' }, attached: [], checkpoints: [] },
          },
        },
        bundle: {
          version: 2,
          handoffId: 'ho2-atomic-rollback-test',
          session: {
            id: 'src_root_bad',
            projectId: dstProj.id,
            title: 'Should Roll Back',
            driverId: 'native',
            status: 'idle',
            activeTurnId: null,
            createdAt: now,
            updatedAt: now,
          },
          messages: [
            { id: 'bm1', sessionId: 'src_root_bad', role: 'user', content: 'hello', deliveryState: 'sent', createdAt: now, updatedAt: now },
          ],
          contextEdits: [],
          queued: [],
          security: { exposure: [], tainted: false, taintIncomplete: false, turnInputParty: { party: 'owner' } },
          subagents: [
            {
              session: {
                id: 'src_sub_bad',
                projectId: dstProj.id,
                parentSessionId: 'src_root_bad',
                title: 'Agent With Broken Files',
                driverId: 'native',
                status: 'idle',
                activeTurnId: null,
                createdAt: now,
                updatedAt: now,
              },
              messages: [],
              contextEdits: [],
              queued: [],
              security: { exposure: [], tainted: false, taintIncomplete: false, turnInputParty: { party: 'owner' } },
              subagents: [],
            },
          ],
        },
      }),
      'utf8',
    );
    const badSha = createHash('sha256').update(badBundlePayload).digest('hex');
    const mid = Math.ceil(badBundlePayload.byteLength / 2);

    const initBad = await callRpc(dstDaemon.url, dstAuth, 'session.handoff.init', {
      handoffId: 'ho2-atomic-rollback-test',
      totalBytes: badBundlePayload.byteLength,
      totalChunks: 2,
      sha256: badSha,
      targetProjectId: dstProj.id,
    });
    expect(initBad.status).toBe(200);
    const txId = (initBad.body['result'] as { transferId: string }).transferId;

    const c0 = await callRpc(dstDaemon.url, dstAuth, 'session.handoff.chunk', {
      transferId: txId,
      index: 0,
      dataBase64: badBundlePayload.subarray(0, mid).toString('base64'),
    });
    const c1 = await callRpc(dstDaemon.url, dstAuth, 'session.handoff.chunk', {
      transferId: txId,
      index: 1,
      dataBase64: badBundlePayload.subarray(mid).toString('base64'),
    });
    expect(c0.status).toBe(200);
    expect(c1.status).toBe(200);

    const commitBad = await callRpc(dstDaemon.url, dstAuth, 'session.handoff.commit', {
      transferId: txId,
      sha256: badSha,
    });
    expect(commitBad.body['ok']).toBe(false);
    expect(String(commitBad.body['message'])).toContain('SHA-256 mismatch');
    expect(dstDaemon.sink.listSessions().length).toBe(sessionsBeforeBad);
    expect(await runGit(dstRepoDir, ['worktree', 'list'])).toBe(worktreesBeforeBad);
    expect(await runGit(dstRepoDir, ['for-each-ref'])).toBe(refsBeforeBad);
  });

  test('Remote delegate.spawn cluster placement & FleetCoordinator remote control proxy forward fenced job.control frames', async () => {
    const dataDir = makeTempDir('gv-p5-cluster-');
    const wsDir = makeTempDir('gv-p5-cluster-ws-');
    tempDirs.push(dataDir, wsDir);

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [createStubDriver('native')],
    });
    daemons.push(daemon);

    const ownerAuth = { authorization: `Bearer ${daemon.token}` };
    const proj = (await callRpc(daemon.url, ownerAuth, 'project.upsert', { name: 'ClusterProj', path: wsDir })).body['result'] as { id: string };

    // Enable mod-cluster and register one awake GPU worker + one sleeping worker
    const enableCluster = await callRpc(daemon.url, ownerAuth, 'modules.setEnabled', { moduleId: 'mod-cluster', enabled: true });
    expect(enableCluster.status).toBe(200);

    const regGpu = await callRpc(daemon.url, ownerAuth, 'cluster.registerNode', {
      id: 'worker-gpu-1',
      label: 'GPU Worker',
      endpoint: 'https://worker-gpu-1.example.test:8443',
      capabilities: ['gpu', 'build'],
      loadScore: 0.1,
    });
    expect(regGpu.status).toBe(200);

    const regSleep = await callRpc(daemon.url, ownerAuth, 'cluster.registerNode', {
      id: 'worker-sleep-2',
      label: 'Sleeping Worker',
      endpoint: 'https://worker-sleep-2.example.test:8443',
      capabilities: ['gpu'],
      loadScore: 0.0,
    });
    expect(regSleep.status).toBe(200);
    // Mark sleeping worker as draining/sleeping so routeJob skips it
    await callRpc(daemon.url, ownerAuth, 'cluster.setDraining', { id: 'worker-sleep-2', draining: true });

    // Before joining an encrypted cluster mesh group, fallbackLocal: false must fail fast without creating a stuck session
    const sessionsBeforeMesh = daemon.sink.listSessions().length;
    const preMeshRes = await callRpc(daemon.url, ownerAuth, 'delegate.spawn', {
      projectId: proj.id,
      title: 'Should Fail Outside Mesh',
      prompt: 'Run benchmark on GPU worker',
      placement: { requiredCapabilities: ['gpu'], fallbackLocal: false },
    });
    expect(preMeshRes.body['ok']).toBe(false);
    expect(JSON.stringify(preMeshRes.body)).toContain('This machine is not in a group with others.');
    expect(daemon.sink.listSessions().length).toBe(sessionsBeforeMesh);

    // Pair worker-gpu-1 into an active encrypted loopback mesh group and connect over WebSocket mesh
    const groupCreate = await callRpc(daemon.url, ownerAuth, 'cluster.group.create', { name: 'handoff-mesh' });
    expect(groupCreate.body['ok']).toBe(true);
    const joinKey = (groupCreate.body['result'] as { joinKey: string }).joinKey;

    const workerDb = new Database(':memory:');
    const workerCluster = new ClusterService(workerDb, {
      nodeId: 'worker-gpu-1',
      label: 'GPU Worker',
      secretStore: createEphemeralClusterSecretStore(),
    });
    try {
      const admitRes = await callRpc(daemon.url, ownerAuth, 'cluster.group.admit', {
        request: workerCluster.joining.request().text,
        joinKey,
      });
      expect(admitRes.body['ok']).toBe(true);
      const { text: answer } = admitRes.body['result'] as { text: string };
      await workerCluster.joining.join({ answer, joinKey });
      const workerMesh = workerCluster.listenMesh({ host: '127.0.0.1', port: 0 });
      const connectRes = await callRpc(daemon.url, ownerAuth, 'cluster.mesh.connectPeer', {
        peerId: 'worker-gpu-1',
        url: workerMesh.url,
      });
      expect(connectRes.body['ok']).toBe(true);
      // The worker has the project
      workerCluster.group.onEnvelope((env) => {
        if (env.kind !== 'project.ask') return;
        const { askId } = env.payload as { askId: string };
        workerCluster.group.sendEnvelope('project.answer', { askId, projectId: 'proj_there' }, env.senderId);
      });

      // Spawn remote delegated subagent by capability
      const spawnRes = await callRpc(daemon.url, ownerAuth, 'delegate.spawn', {
        projectId: proj.id,
        title: 'Remote GPU Task',
        prompt: 'Run benchmark on GPU worker',
        placement: { requiredCapabilities: ['gpu'], fallbackLocal: false },
      });
      expect(spawnRes.status).toBe(200);
      expect(spawnRes.body['ok']).toBe(true);
      const spawned = spawnRes.body['result'] as {
        sessionId: string;
        hostNodeId?: string;
        remoteSessionId?: string;
        fencingToken?: number;
      };
      expect(spawned.hostNodeId).toBe('worker-gpu-1');
      expect(spawned.remoteSessionId).toBeTruthy();
      expect(spawned.fencingToken).toBe(1);

      // Verify Fleet node carries remote cluster metadata and forwards control verbs via onRemoteControl -> job.control
      const fleetNodeId = `sub_${spawned.sessionId}`;
      const fleetNode = daemon.fleet.getProcessNode(fleetNodeId);
      expect(fleetNode?.hostNodeId).toBe('worker-gpu-1');
      expect(fleetNode?.fencingToken).toBe(1);

      const steerRes = await callRpc(daemon.url, ownerAuth, 'fleet.steer', {
        nodeId: fleetNodeId,
        message: 'Focus on p99 latency',
      });
      expect(steerRes.status).toBe(200);

      const pauseRes = await callRpc(daemon.url, ownerAuth, 'fleet.pause', { nodeId: fleetNodeId });
      expect(pauseRes.status).toBe(200);

      const killRes = await callRpc(daemon.url, ownerAuth, 'fleet.kill', { nodeId: fleetNodeId });
      expect(killRes.status).toBe(200);
    } finally {
      await workerCluster.dispose();
      workerDb.close();
    }
  });
});
