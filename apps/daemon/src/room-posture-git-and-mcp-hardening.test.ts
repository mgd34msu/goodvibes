import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventEnvelope } from '@goodvibes/contracts';
import type { AgentDriver } from '@goodvibes/driver-core';
import {
  NativeAgentDriver,
  type NativeDriverSession,
  type NativeDriverSessionOptions,
} from '@goodvibes/driver-native';
import type { EventSink } from '@goodvibes/kernel';
import {
  ClusterService,
  createEphemeralClusterSecretStore,
  generateNodeKeyBundle,
} from '@goodvibes/mod-cluster';
import { ToolRegistry } from '@goodvibes/tools-core';
import {
  authorizePrincipalSessionScope,
  readSessionCeiling,
  sanitizeEventEnvelopeForPrincipal,
  sanitizeGitRpcOutputForPrincipal,
  type AuthPrincipal,
} from './auth-principals.ts';
import { startDaemon, type RunningDaemon } from './server.ts';

const tempDirs: string[] = [];
const activeDaemons: RunningDaemon[] = [];
const activeServers: Array<{ stop: (closeActive?: boolean) => void }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop()!;
    await d.stop().catch(() => {});
  }
  while (activeServers.length > 0) {
    const s = activeServers.pop()!;
    try { s.stop(true); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

async function callRpc<T = Record<string, unknown>>(
  url: string,
  authHeader: Record<string, string>,
  method: string,
  params: unknown = {},
): Promise<{
  readonly status: number;
  readonly body: { readonly ok: boolean; readonly result?: T; readonly error?: string; readonly message?: string };
}> {
  const resp = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeader },
    body: JSON.stringify({ method, params }),
  });
  const text = await resp.text();
  const body = JSON.parse(text) as {
    readonly ok: boolean;
    readonly result?: T;
    readonly error?: string;
    readonly message?: string;
  };
  return { status: resp.status, body };
}

function extractCookieValue(setCookies: readonly string[], name: string): string | undefined {
  for (const header of setCookies) {
    const first = header.split(';')[0]?.trim() ?? '';
    const eq = first.indexOf('=');
    if (eq > 0 && first.slice(0, eq).trim() === name) {
      return first.slice(eq + 1).trim();
    }
  }
  return undefined;
}

function waitForEvent(
  sink: EventSink,
  predicate: (env: EventEnvelope) => boolean,
): Promise<EventEnvelope> {
  return new Promise((resolve) => {
    const unsub = sink.subscribe((env) => {
      if (predicate(env)) {
        unsub();
        resolve(env);
      }
    });
  });
}

function createOidcMockIdp(): {
  readonly issuerBase: string;
  setNextUser: (user: {
    readonly sub: string;
    readonly email: string;
    readonly groups: readonly string[];
  }) => void;
  loginCookie: (daemonUrl: string) => Promise<string>;
} {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubJwk = publicKey.export({ format: 'jwk' }) as { kty: string; n: string; e: string };
  const kid = 'idp-hardening-1';
  let lastNonce = '';
  let lastCodeChallenge = '';
  let lastClientId = '';
  let issuerBase = '';
  let nextUser: {
    readonly sub: string;
    readonly email: string;
    readonly groups: readonly string[];
  } = { sub: 'u-ed', email: 'editor@example.test', groups: ['editors'] };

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
        const idToken = signJwt({ alg: 'RS256', typ: 'JWT', kid }, {
          iss: issuerBase,
          sub: nextUser.sub,
          aud: lastClientId,
          exp: nowSec + 300,
          nonce: lastNonce,
          email: nextUser.email,
          email_verified: true,
          groups: [...nextUser.groups],
        });
        return Response.json({ token_type: 'Bearer', access_token: 'mock-tok', id_token: idToken });
      }
      return new Response('Not Found', { status: 404 });
    },
  });
  activeServers.push(srv);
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

async function pairDeviceToken(
  daemonUrl: string,
  ownerToken: string,
  scopes: readonly string[],
  deviceName: string,
  principalId: string,
): Promise<string> {
  const ownerAuth = { authorization: `Bearer ${ownerToken}` };
  await callRpc(daemonUrl, ownerAuth, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true });
  const codeRes = await callRpc<{ code: string }>(daemonUrl, ownerAuth, 'remote.createPairingCode', { scopes });
  expect(codeRes.body.ok).toBe(true);
  const redeemRes = await callRpc<{ bearerToken: string }>(daemonUrl, ownerAuth, 'remote.redeemPairingCode', {
    code: codeRes.body.result?.code,
    deviceName,
    principalId,
  });
  expect(redeemRes.body.ok).toBe(true);
  return redeemRes.body.result!.bearerToken;
}

class TrackingNativeDriver extends NativeAgentDriver {
  public startCount = 0;

  override async startSession(options: NativeDriverSessionOptions): Promise<NativeDriverSession> {
    this.startCount += 1;
    return super.startSession(options);
  }
}

describe('Daemon room isolation, fleet ownership, non-owner posture, git/branch redaction, external protocols, and MCP Apps bounds', () => {
  test('cross-workspace live room events never leak over WS, SSE, or envelope sanitization even when user is in room_participants', async () => {
    const dir = makeTempDir('gv-room-iso-');
    const dataDir = join(dir, 'data');
    const wsA = join(dir, 'ws-a');
    const wsB = join(dir, 'ws-b');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });

    const idp = createOidcMockIdp();
    const daemon = await startDaemon({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    activeDaemons.push(daemon);
    const ownerAuth = { authorization: `Bearer ${daemon.token}` };

    const projA = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'project.upsert', { name: 'A', path: wsA })).body.result!;
    const projB = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'project.upsert', { name: 'B', path: wsB })).body.result!;

    const cfg = await callRpc(daemon.url, ownerAuth, 'auth.oidc.configure', {
      enabled: true,
      issuerUrl: idp.issuerBase,
      clientId: 'gv-client',
      clientSecret: 'test-oidc-secret',
      redirectUri: `${daemon.url}/api/auth/oidc/callback`,
      roleMapping: { editors: 'editor' },
      defaultRole: 'viewer',
      workspaceIds: [projA.id],
      allowInsecureLoopback: true,
    });
    expect(cfg.body.ok).toBe(true);

    idp.setNextUser({ sub: 'u-scoped', email: 'scoped@example.test', groups: ['editors'] });
    const userCookie = await idp.loginCookie(daemon.url);

    // 1. Direct envelope sanitizer check: room.created in disallowed workspace MUST be dropped even if user is listed in participants
    const scopedUser: AuthPrincipal = {
      kind: 'user',
      userId: 'u-scoped',
      role: 'editor',
      workspaceIds: [projA.id],
      authSource: 'oidc',
    };
    const nowTs = Date.now();
    const foreignRoomCreated: EventEnvelope = {
      seq: 10,
      eventId: 'ev_rm_create_b',
      ts: nowTs,
      event: {
        type: 'room.created',
        room: {
          id: 'room_foreign_b',
          projectId: projB.id,
          title: 'Secret B Room',
          createdBy: 'owner',
          participants: [
            {
              id: 'p1',
              roomId: 'room_foreign_b',
              principalId: 'user:u-scoped',
              kind: 'user',
              displayName: 'Scoped',
              role: 'editor',
              joinedAt: nowTs,
              updatedAt: nowTs,
            },
          ],
          status: 'active',
          createdAt: nowTs,
          updatedAt: nowTs,
        },
      },
    };
    expect(sanitizeEventEnvelopeForPrincipal(foreignRoomCreated, scopedUser)).toBeNull();

    // Unscoped room (no projectId) where user IS a participant remains allowed
    const projectlessRoomCreated: EventEnvelope = {
      seq: 11,
      eventId: 'ev_rm_create_none',
      ts: nowTs,
      event: {
        type: 'room.created',
        room: {
          id: 'room_unscoped',
          title: 'Shared Chat',
          createdBy: 'owner',
          participants: [
            {
              id: 'p2',
              roomId: 'room_unscoped',
              principalId: 'user:u-scoped',
              kind: 'user',
              displayName: 'Scoped',
              role: 'editor',
              joinedAt: nowTs,
              updatedAt: nowTs,
            },
          ],
          status: 'active',
          createdAt: nowTs,
          updatedAt: nowTs,
        },
      },
    };
    expect(sanitizeEventEnvelopeForPrincipal(projectlessRoomCreated, scopedUser)).not.toBeNull();

    // 2. Live daemon rooms: create roomA in projA and roomB in projB; insert user:u-scoped into roomB's room_participants
    const roomA = (await callRpc<{ room: { id: string } }>(daemon.url, ownerAuth, 'rooms.create', {
      projectId: projA.id,
      title: 'Room A',
    })).body.result!.room;
    const roomB = (await callRpc<{ room: { id: string } }>(daemon.url, ownerAuth, 'rooms.create', {
      projectId: projB.id,
      title: 'Room B',
    })).body.result!.room;

    // Simulate previously-added participant in roomB whose workspaceIds no longer includes projB
    daemon.sink.db
      .query(
        'INSERT INTO room_participants (id, room_id, principal_id, kind, display_name, role, joined_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('rp_stale_b', roomB.id, 'user:u-scoped', 'user', 'Scoped', 'editor', nowTs, nowTs);

    // Mint a WS ticket for the projA-scoped user and connect live WebSocket
    const ticketResp = await fetch(`${daemon.url}/api/ws-ticket`, {
      method: 'POST',
      headers: { cookie: userCookie, origin: daemon.url },
    });
    expect(ticketResp.status).toBe(200);
    const { ticket } = (await ticketResp.json()) as { ticket: string };

    const wsReceived: string[] = [];
    const ws = Reflect.construct(WebSocket, [
      daemon.wsUrl,
      {
        protocols: ['goodvibes-v4', `gv-ticket.${ticket}`],
        headers: { Origin: daemon.url },
      },
    ]) as WebSocket;
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error('WS error')), { once: true });
    });
    ws.addEventListener('message', (ev) => {
      const text = typeof ev.data === 'string' ? ev.data : '';
      wsReceived.push(text);
    });
    const wsSubscribed = new Promise<void>((resolve) => {
      const onSnap = (ev: MessageEvent): void => {
        const text = typeof ev.data === 'string' ? ev.data : '';
        if (text.includes('"kind":"snapshot"')) {
          ws.removeEventListener('message', onSnap);
          resolve();
        }
      };
      ws.addEventListener('message', onSnap);
    });
    ws.send(JSON.stringify({ kind: 'subscribe', sinceSeq: 0 }));
    await wsSubscribed;

    // Connect live SSE stream as the projA-scoped user
    const sseAbort = new AbortController();
    const sseResp = await fetch(`${daemon.url}/api/events`, {
      headers: { cookie: userCookie, origin: daemon.url },
      signal: sseAbort.signal,
    });
    expect(sseResp.status).toBe(200);
    const sseReader = sseResp.body!.getReader();
    const sseDecoder = new TextDecoder();
    let sseBuffer = '';

    // Post secret message into roomB (disallowed) and sentinel message into roomA (allowed)
    const wsSawRoomA = new Promise<void>((resolve) => {
      ws.addEventListener('message', (ev) => {
        const text = typeof ev.data === 'string' ? ev.data : '';
        if (text.includes('ROOM_A_SENTINEL')) {
          resolve();
        }
      });
    });

    expect((await callRpc(daemon.url, ownerAuth, 'rooms.postMessage', { roomId: roomB.id, content: 'ROOM_B_SECRET_LEAK' })).body.ok).toBe(true);
    expect((await callRpc(daemon.url, ownerAuth, 'rooms.postMessage', { roomId: roomA.id, content: 'ROOM_A_SENTINEL' })).body.ok).toBe(true);

    await wsSawRoomA;
    while (!sseBuffer.includes('ROOM_A_SENTINEL')) {
      const chunk = await sseReader.read();
      if (chunk.done) break;
      sseBuffer += sseDecoder.decode(chunk.value, { stream: true });
    }
    sseAbort.abort();
    ws.close();

    expect(wsReceived.join('\n')).toContain('ROOM_A_SENTINEL');
    expect(wsReceived.join('\n')).not.toContain('ROOM_B_SECRET_LEAK');
    expect(sseBuffer).toContain('ROOM_A_SENTINEL');
    expect(sseBuffer).not.toContain('ROOM_B_SECRET_LEAK');
  });

  test('workspace-scoped user fleet.register enforces workspace ownership on id, parentId, and reserved prefixes', () => {
    const wsUser: AuthPrincipal = {
      kind: 'user',
      userId: 'u-ws-a',
      role: 'editor',
      workspaceIds: ['proj-a'],
      authSource: 'oidc',
    };
    const lookup = {
      resolveSessionProjectId: (sid: string) =>
        sid === 'sess-a' ? 'proj-a' : sid === 'sess-b' ? 'proj-b' : undefined,
      resolveFleetNodeSessionId: (nid: string) => {
        if (nid === 'node-a' || nid === 'session:sess-a' || nid === 'sub_sess-a') return 'sess-a';
        if (nid === 'node-b' || nid === 'session:sess-b' || nid === 'sub_sess-b') return 'sess-b';
        return undefined;
      },
      hasFleetNode: (nid: string) =>
        nid === 'node-a' || nid === 'node-b' || nid === 'owner-unscoped-node',
    };

    // Allowed: fresh node or own-workspace node with allowed sessionId & parentId
    expect(authorizePrincipalSessionScope(wsUser, 'fleet.register', {
      id: 'worker-a-1',
      sessionId: 'sess-a',
      parentId: 'session:sess-a',
    }, lookup)).toBeNull();
    expect(authorizePrincipalSessionScope(wsUser, 'fleet.register', {
      id: 'node-a',
      sessionId: 'sess-a',
    }, lookup)).toBeNull();

    // Denied: missing or foreign sessionId
    expect(authorizePrincipalSessionScope(wsUser, 'fleet.register', { id: 'w1' }, lookup)).not.toBeNull();
    expect(authorizePrincipalSessionScope(wsUser, 'fleet.register', { id: 'w1', sessionId: 'sess-b' }, lookup)).not.toBeNull();
    expect(authorizePrincipalSessionScope(wsUser, 'fleet.register', { id: 'w1', sessionId: 'sess-unknown' }, lookup)).not.toBeNull();

    // Denied: existing foreign-workspace node or unscoped owner node
    expect(authorizePrincipalSessionScope(wsUser, 'fleet.register', { id: 'node-b', sessionId: 'sess-a' }, lookup)).not.toBeNull();
    expect(authorizePrincipalSessionScope(wsUser, 'fleet.register', { id: 'owner-unscoped-node', sessionId: 'sess-a' }, lookup)).not.toBeNull();

    // Denied: reserved host and foreign/engine prefixes
    for (const badId of ['svc_daemon', 'external-harness-codex', 'obs_watcher', 'session:sess-b', 'sub_sess-b', 'turn_99']) {
      expect(authorizePrincipalSessionScope(wsUser, 'fleet.register', { id: badId, sessionId: 'sess-a' }, lookup)).not.toBeNull();
    }

    // Denied: foreign, unscoped, or empty parentId
    for (const badParent of ['session:sess-b', 'node-b', 'owner-unscoped-node', '']) {
      expect(authorizePrincipalSessionScope(wsUser, 'fleet.register', {
        id: 'worker-a-2',
        sessionId: 'sess-a',
        parentId: badParent,
      }, lookup)).not.toBeNull();
    }

    // Fail-closed: omitting lookup or lookup.resolveSessionProjectId MUST deny fleet.register!
    expect(authorizePrincipalSessionScope(wsUser, 'fleet.register', {
      id: 'worker-a-1',
      sessionId: 'sess-a',
    })).not.toBeNull();
    expect(authorizePrincipalSessionScope(wsUser, 'fleet.register', {
      id: 'session:sess-a',
      sessionId: 'sess-a',
    }, {})).not.toBeNull();
    expect(authorizePrincipalSessionScope(wsUser, 'fleet.register', {
      id: 'sub_sess-a',
      sessionId: 'sess-a',
    }, {})).not.toBeNull();
    expect(authorizePrincipalSessionScope(wsUser, 'fleet.register', {
      id: 'worker-a-3',
      sessionId: 'sess-a',
      parentId: 'session:sess-a',
    }, {})).not.toBeNull();
  });

  test('non-owner posture & live-global reclamp apply across branch.switch (evicting native driver), rewind, compaction.restore, fork, compact, and local + remote delegation', async () => {
    const dir = makeTempDir('gv-posture-mut-');
    const dataDir = join(dir, 'data');
    const wsDir = join(dir, 'ws');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    const nativeDriver = new TrackingNativeDriver({
      tools: new ToolRegistry(),
      env: { OPENAI_API_KEY: 'test-key-posture' },
      fetchImpl: async () =>
        Response.json({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'gpt-4.1',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok-reply' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
    });

    const idp = createOidcMockIdp();
    const daemon = await startDaemon({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [nativeDriver],
    });
    activeDaemons.push(daemon);
    const ownerAuth = { authorization: `Bearer ${daemon.token}` };

    // Put host in yolo mode so reclamp to jev-decides for non-admin device is visibly proven!
    expect((await callRpc(daemon.url, ownerAuth, 'permissions.setMode', { mode: 'yolo' })).body.ok).toBe(true);
    const proj = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'project.upsert', { name: 'WS', path: wsDir })).body.result!;
    const devToken = await pairDeviceToken(daemon.url, daemon.token, ['session:read', 'session:write'], 'NonAdminDev', 'dev-posture-1');
    const devAuth = { authorization: `Bearer ${devToken}` };

    const assertClampedNonOwner = (sid: string): void => {
      const ov = daemon.engine.getSessionOverrides(sid);
      expect(ov?.turnInputParty?.party).toBe('other');
      expect(ov?.permissionMode).toBe('jev-decides');
      expect(readSessionCeiling(daemon.sink, sid)?.permissionCeiling).toBe('jev-decides');
      expect(daemon.sink.listExposures().some((e) => e.sessionId === sid)).toBe(true);
    };

    // 1. session.branch.switch: run an owner turn on native driver (caches native session), then switch branch as non-admin device
    const sBranch = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'session.create', {
      projectId: proj.id,
      title: 'BranchSess',
      driverId: 'native',
      model: 'openai/gpt-4.1',
    })).body.result!;
    const t1Done = waitForEvent(daemon.sink, (e) => e.sessionId === sBranch.id && e.event.type === 'turn.completed');
    await callRpc(daemon.url, ownerAuth, 'turn.send', { sessionId: sBranch.id, content: 'owner hello' });
    await t1Done;
    const startsBeforeSwitch = nativeDriver.startCount;
    const msgsBranch = daemon.sink.listMessages(sBranch.id);
    expect(msgsBranch.length).toBeGreaterThanOrEqual(2);
    const switchRes = await callRpc(daemon.url, devAuth, 'session.branch.switch', {
      sessionId: sBranch.id,
      targetLeafId: msgsBranch[0]!.id,
    });
    expect(switchRes.body.ok).toBe(true);
    assertClampedNonOwner(sBranch.id);

    // Next turn MUST launch a fresh native driver session (previous owner native session was evicted!)
    const t2Done = waitForEvent(daemon.sink, (e) => e.sessionId === sBranch.id && e.event.type === 'turn.completed');
    await callRpc(daemon.url, ownerAuth, 'turn.send', { sessionId: sBranch.id, content: 'post-switch turn' });
    await t2Done;
    expect(nativeDriver.startCount).toBeGreaterThan(startsBeforeSwitch);

    // 2. session.rewind by non-admin device
    const sRewind = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'session.create', {
      projectId: proj.id,
      title: 'RewindSess',
      driverId: 'native',
    })).body.result!;
    const rwMsg1 = daemon.sink.appendMessage({ id: 'rw_1', sessionId: sRewind.id, role: 'user', content: 'first', deliveryState: 'sent' });
    daemon.sink.appendMessage({ id: 'rw_2', sessionId: sRewind.id, role: 'assistant', content: 'second', deliveryState: 'sent' });
    const rwRes = await callRpc(daemon.url, devAuth, 'session.rewind', {
      sessionId: sRewind.id,
      upToMessageId: rwMsg1.id,
    });
    expect(rwRes.body.ok).toBe(true);
    assertClampedNonOwner(sRewind.id);

    // 3. compaction.restore by non-admin device on default-native daemon (with active compactionSnapshots store)
    const compactDir = makeTempDir('gv-compact-restore-');
    const compactDataDir = join(compactDir, 'data');
    const compactWsDir = join(compactDir, 'ws');
    mkdirSync(compactDataDir, { recursive: true });
    mkdirSync(compactWsDir, { recursive: true });
    const compactDaemon = await startDaemon({
      dataDir: compactDataDir,
      host: '127.0.0.1',
      port: 0,
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    activeDaemons.push(compactDaemon);
    const compactOwnerAuth = { authorization: `Bearer ${compactDaemon.token}` };
    expect((await callRpc(compactDaemon.url, compactOwnerAuth, 'permissions.setMode', { mode: 'yolo' })).body.ok).toBe(true);
    const compactProj = (await callRpc<{ id: string }>(compactDaemon.url, compactOwnerAuth, 'project.upsert', {
      name: 'CompactWS',
      path: compactWsDir,
    })).body.result!;
    const compactDevToken = await pairDeviceToken(
      compactDaemon.url,
      compactDaemon.token,
      ['session:read', 'session:write'],
      'CompactNonAdmin',
      'dev-compact-1',
    );
    const compactDevAuth = { authorization: `Bearer ${compactDevToken}` };
    const sCompact = (await callRpc<{ id: string }>(compactDaemon.url, compactOwnerAuth, 'session.create', {
      projectId: compactProj.id,
      title: 'CompactSess',
      driverId: 'native',
    })).body.result!;
    for (let i = 0; i < 10; i += 1) {
      compactDaemon.sink.appendMessage({
        id: `cr_${i}`,
        sessionId: sCompact.id,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `compaction message ${i} ${'z'.repeat(240)}`,
        deliveryState: 'sent',
      });
    }
    const ownerCompact = await callRpc<{ ok: boolean; compacted: boolean; snapshotId?: string }>(
      compactDaemon.url,
      compactOwnerAuth,
      'session.compact',
      { sessionId: sCompact.id, maxChars: 600 },
    );
    expect(ownerCompact.body.ok).toBe(true);
    expect(ownerCompact.body.result?.snapshotId).toBeTruthy();
    const restoreRes = await callRpc(compactDaemon.url, compactDevAuth, 'compaction.restore', {
      sessionId: sCompact.id,
      snapshotRef: ownerCompact.body.result!.snapshotId!,
    });
    expect(restoreRes.body.ok).toBe(true);
    const compactOv = compactDaemon.engine.getSessionOverrides(sCompact.id);
    expect(compactOv?.turnInputParty?.party).toBe('other');
    expect(compactOv?.permissionMode).toBe('jev-decides');
    expect(readSessionCeiling(compactDaemon.sink, sCompact.id)?.permissionCeiling).toBe('jev-decides');
    expect(compactDaemon.sink.listExposures().some((e) => e.sessionId === sCompact.id)).toBe(true);

    // 4. session.fork and session.compact by non-admin device
    const sForkSrc = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'session.create', {
      projectId: proj.id,
      title: 'ForkSrc',
      driverId: 'native',
    })).body.result!;
    for (let i = 0; i < 8; i += 1) {
      daemon.sink.appendMessage({
        id: `fc_${i}`,
        sessionId: sForkSrc.id,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `message payload ${i} ${'x'.repeat(200)}`,
        deliveryState: 'sent',
      });
    }
    const forkRes = await callRpc<{ id: string }>(daemon.url, devAuth, 'session.fork', {
      sessionId: sForkSrc.id,
      title: 'DevFork',
    });
    expect(forkRes.body.ok).toBe(true);
    assertClampedNonOwner(forkRes.body.result!.id);

    const compactRes = await callRpc(daemon.url, devAuth, 'session.compact', {
      sessionId: sForkSrc.id,
      maxChars: 500,
    });
    expect(compactRes.body.ok).toBe(true);
    assertClampedNonOwner(sForkSrc.id);

    // 5. Local delegate.spawn by non-admin device
    const delRes = await callRpc<{ sessionId: string }>(daemon.url, devAuth, 'delegate.spawn', {
      projectId: proj.id,
      title: 'DevDelegate',
      prompt: 'delegated untrusted prompt',
      driverId: 'native',
      model: 'openai/gpt-4.1',
    });
    expect(delRes.body.ok).toBe(true);
    assertClampedNonOwner(delRes.body.result!.sessionId);

    // 6. Remote cluster delegation (trySpawnRemoteDelegatedSession): non-owner OIDC admin user
    //    spawns remote GPU worker over a real encrypted loopback mesh and records non-owner
    //    exposure + turnInputParty before replication!
    expect((await callRpc(daemon.url, ownerAuth, 'modules.setEnabled', { moduleId: 'mod-cluster', enabled: true })).body.ok).toBe(true);
    const createdGroupRes = await callRpc<{ joinKey: string }>(daemon.url, ownerAuth, 'cluster.group.create', {
      name: 'posture-mesh',
    });
    expect(createdGroupRes.body.ok).toBe(true);
    const workerDb = new Database(':memory:');
    const workerCluster = new ClusterService(workerDb, {
      nodeId: 'worker-gpu-posture-1',
      label: 'GPU Worker',
      secretStore: createEphemeralClusterSecretStore(),
    });
    try {
      const workerKeys = generateNodeKeyBundle();
      const admitRes = await callRpc<{ ok: boolean; bundle?: Parameters<ClusterService['group']['joinFromAdmissionBundle']>[0]['bundle'] }>(
        daemon.url,
        ownerAuth,
        'cluster.group.admit',
        {
          candidateNodeId: 'worker-gpu-posture-1',
          candidateLabel: 'GPU Worker',
          candidateVersion: '4.2.5',
          candidatePublicKeys: {
            identityPublicPem: workerKeys.identityPublicPem,
            agreementPublicPem: workerKeys.agreementPublicPem,
          },
          joinKey: createdGroupRes.body.result!.joinKey,
        },
      );
      expect(admitRes.body.ok).toBe(true);
      expect(admitRes.body.result?.ok).toBe(true);
      expect(
        workerCluster.group.joinFromAdmissionBundle({
          nodeKeys: workerKeys,
          bundle: admitRes.body.result!.bundle!,
        }).ok,
      ).toBe(true);
      const workerMeshInfo = workerCluster.listenMesh({ host: '127.0.0.1', port: 0 });
      expect((await callRpc(daemon.url, ownerAuth, 'cluster.mesh.connectPeer', {
        peerId: 'worker-gpu-posture-1',
        url: workerMeshInfo.url,
      })).body.ok).toBe(true);
      expect((await callRpc(daemon.url, ownerAuth, 'cluster.registerNode', {
        id: 'worker-gpu-posture-1',
        label: 'GPU Worker',
        endpoint: 'https://worker-gpu-posture-1.example.test:8443',
        capabilities: ['gpu'],
        loadScore: 0.1,
      })).body.ok).toBe(true);
      expect((await callRpc(daemon.url, ownerAuth, 'auth.oidc.configure', {
        enabled: true,
        issuerUrl: idp.issuerBase,
        clientId: 'gv-cluster-admin',
        clientSecret: 'test-oidc-cluster',
        redirectUri: `${daemon.url}/api/auth/oidc/callback`,
        roleMapping: { admins: 'admin' },
        defaultRole: 'viewer',
        allowInsecureLoopback: true,
      })).body.ok).toBe(true);
      idp.setNextUser({ sub: 'u-host-admin', email: 'admin@example.test', groups: ['admins'] });
      const adminCookie = await idp.loginCookie(daemon.url);
      const adminHeaders = { cookie: adminCookie, origin: daemon.url };

      const remoteSpawnRes = await callRpc<{ sessionId: string; hostNodeId?: string }>(daemon.url, adminHeaders, 'delegate.spawn', {
        projectId: proj.id,
        title: 'RemoteAdminDelegate',
        prompt: 'remote non-owner user task',
        placement: { requiredCapabilities: ['gpu'], fallbackLocal: false },
      });
      expect(remoteSpawnRes.body.ok).toBe(true);
      expect(remoteSpawnRes.body.result?.hostNodeId).toBe('worker-gpu-posture-1');
      const remoteSid = remoteSpawnRes.body.result!.sessionId;
      expect(daemon.engine.getSessionOverrides(remoteSid)?.turnInputParty?.party).toBe('other');
      expect(daemon.sink.listExposures().some((e) => e.sessionId === remoteSid && e.surface === 'delegate.spawn')).toBe(true);
    } finally {
      await workerCluster.dispose();
      workerDb.close();
    }
  });

  test('session.contextEdit rejects add mutations while a turn is running and allows list and idle add', async () => {
    const dir = makeTempDir('gv-ctxedit-run-');
    const dataDir = join(dir, 'data');
    const wsDir = join(dir, 'ws');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    let releaseTurn!: () => void;
    let notifyTurnStarted!: () => void;
    const turnStarted = new Promise<void>((resolve) => { notifyTurnStarted = resolve; });
    const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve; });

    const blockingDriver: AgentDriver = {
      id: 'native',
      displayName: 'Blocking Test Driver',
      capabilities: {
        streaming: true,
        tools: false,
        steer: false,
        rollback: false,
        usageProbe: false,
      },
      probeStatus: async () => ({
        id: 'native',
        displayName: 'Blocking Test Driver',
        installed: true,
        authenticated: true,
        models: [],
        capabilities: {
          streaming: true,
          tools: false,
          steer: false,
          rollback: false,
          usageProbe: false,
        },
      }),
      startSession: async (opts) => ({
        sessionId: opts.sessionId,
        driverId: 'native',
        sendTurn: async (_prompt, callbacks) => {
          notifyTurnStarted();
          await turnGate;
          callbacks.onDelta('finished');
          return { content: 'finished', cancelled: false };
        },
        interrupt: async () => { releaseTurn(); },
        stop: async () => { releaseTurn(); },
      }),
    };

    const daemon = await startDaemon({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [blockingDriver],
    });
    activeDaemons.push(daemon);
    const ownerAuth = { authorization: `Bearer ${daemon.token}` };
    const proj = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'project.upsert', { name: 'RunWS', path: wsDir })).body.result!;
    const devToken = await pairDeviceToken(daemon.url, daemon.token, ['session:read', 'session:write'], 'CtxDev', 'dev-ctx-1');
    const devAuth = { authorization: `Bearer ${devToken}` };

    const sess = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'session.create', {
      projectId: proj.id,
      title: 'RunningCtxSess',
      driverId: 'native',
    })).body.result!;
    const m1 = daemon.sink.appendMessage({ id: 'm_run_1', sessionId: sess.id, role: 'user', content: 'seed', deliveryState: 'sent' });

    const turnCompleted = waitForEvent(daemon.sink, (e) => e.sessionId === sess.id && e.event.type === 'turn.completed');
    await callRpc(daemon.url, ownerAuth, 'turn.send', { sessionId: sess.id, content: 'long running turn' });
    await turnStarted;

    // While running, BOTH non-owner and owner contextEdit('add') MUST fail closed
    const devAddWhileRunning = await callRpc(daemon.url, devAuth, 'session.contextEdit', {
      sessionId: sess.id,
      action: 'add',
      operation: 'rewrite',
      targetMessageId: m1.id,
      replacementContent: 'mid-turn-injection',
    });
    expect(devAddWhileRunning.body.ok).toBe(false);
    expect(devAddWhileRunning.body.message ?? devAddWhileRunning.body.error).toMatch(/Cannot edit context while session/i);

    const ownerAddWhileRunning = await callRpc(daemon.url, ownerAuth, 'session.contextEdit', {
      sessionId: sess.id,
      action: 'add',
      operation: 'omit',
      targetMessageId: m1.id,
    });
    expect(ownerAddWhileRunning.body.ok).toBe(false);

    // action: 'list' remains permitted while running
    const listWhileRunning = await callRpc<{ edits: unknown[] }>(daemon.url, ownerAuth, 'session.contextEdit', {
      sessionId: sess.id,
      action: 'list',
    });
    expect(listWhileRunning.body.ok).toBe(true);

    // Release turn; once idle, contextEdit('add') succeeds cleanly
    releaseTurn();
    await turnCompleted;
    const addIdle = await callRpc(daemon.url, devAuth, 'session.contextEdit', {
      sessionId: sess.id,
      action: 'add',
      operation: 'rewrite',
      targetMessageId: m1.id,
      replacementContent: 'idle-edit-ok',
    });
    expect(addIdle.body.ok).toBe(true);
  });

  test('session.branch.summarize and git.* RPCs redact secrets/PII and strip host paths for restricted principals', async () => {
    const dir = makeTempDir('gv-git-redaction-');
    const dataDir = join(dir, 'data');
    const repoDir = join(dir, 'secret-host-repo');
    const linkedWtDir = join(dir, 'linked-wt');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    const secretVal = ['gv', 'vault', 'sentinel', '99887766', 'xyz'].join('-');
    const hostPrivatePath = join(homedir(), 'private-owner-notes.txt');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'dev@example.test'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: repoDir });
    writeFileSync(join(repoDir, 'app.txt'), 'initial line\n');
    execFileSync('git', ['add', 'app.txt'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    execFileSync('git', ['worktree', 'add', '-b', 'feat-wt', linkedWtDir], { cwd: repoDir });
    // Unstaged diff containing both a vault secret and host home directory path
    writeFileSync(join(repoDir, 'app.txt'), `initial line\ntoken=${secretVal}\nnotes=${hostPrivatePath}\n`);

    const idp = createOidcMockIdp();
    const daemon = await startDaemon({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    activeDaemons.push(daemon);
    const ownerAuth = { authorization: `Bearer ${daemon.token}` };

    await callRpc(daemon.url, ownerAuth, 'secrets.set', { key: 'OPENAI_API_KEY', value: secretVal, scope: 'daemon-needed' });
    const proj = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'project.upsert', { name: 'Repo', path: repoDir })).body.result!;

    await callRpc(daemon.url, ownerAuth, 'auth.oidc.configure', {
      enabled: true,
      issuerUrl: idp.issuerBase,
      clientId: 'gv-git-client',
      clientSecret: 'test-git-secret',
      redirectUri: `${daemon.url}/api/auth/oidc/callback`,
      roleMapping: { editors: 'editor' },
      defaultRole: 'viewer',
      workspaceIds: [proj.id],
      allowInsecureLoopback: true,
    });
    idp.setNextUser({ sub: 'u-git-ed', email: 'ed@example.test', groups: ['editors'] });
    const edCookie = await idp.loginCookie(daemon.url);
    const edAuth = { cookie: edCookie, origin: daemon.url };

    // 1. session.branch.summarize export-redacts for restricted principal (email + secret)
    const sess = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'session.create', {
      projectId: proj.id,
      title: 'BranchSummarySess',
      driverId: 'native',
    })).body.result!;
    const msg = daemon.sink.appendMessage({
      id: 'm_sum_1',
      sessionId: sess.id,
      role: 'user',
      content: `hello ${hostPrivatePath} and ${secretVal}`,
      deliveryState: 'sent',
    });
    const sumRes = await callRpc<{ ok: boolean; summary: { summary: string } }>(daemon.url, edAuth, 'session.branch.summarize', {
      sessionId: sess.id,
      leafMessageId: msg.id,
    });
    expect(sumRes.body.ok).toBe(true);
    expect(sumRes.body.result!.summary.summary).not.toContain(secretVal);
    expect(sumRes.body.result!.summary.summary).not.toContain(homedir());

    // 2. git.diff: owner gets local redaction (secret redacted); editor gets export redaction (secret + home dir redacted)
    const ownerDiff = await callRpc<{ diff: string }>(daemon.url, ownerAuth, 'git.diff', { cwd: repoDir });
    expect(ownerDiff.body.ok).toBe(true);
    expect(ownerDiff.body.result!.diff).not.toContain(secretVal);

    const edDiff = await callRpc<{ diff: string }>(daemon.url, edAuth, 'git.diff', { cwd: repoDir });
    expect(edDiff.body.ok).toBe(true);
    expect(edDiff.body.result!.diff).not.toContain(secretVal);
    expect(edDiff.body.result!.diff).not.toContain(homedir());

    // 3. git.worktree.list: owner sees real host path; editor gets stripped [workspace]/<basename> paths
    const ownerWts = await callRpc<{ worktrees: Array<{ path: string }> }>(daemon.url, ownerAuth, 'git.worktree.list', { cwd: repoDir });
    expect(ownerWts.body.ok).toBe(true);
    expect(ownerWts.body.result!.worktrees.length).toBeGreaterThanOrEqual(2);
    expect(ownerWts.body.result!.worktrees.some((w) => w.path.includes('linked-wt'))).toBe(true);

    const edWts = await callRpc<{ worktrees: Array<{ path: string }> }>(daemon.url, edAuth, 'git.worktree.list', { cwd: repoDir });
    expect(edWts.body.ok).toBe(true);
    for (const wt of edWts.body.result!.worktrees) {
      expect(wt.path.startsWith('[workspace]/')).toBe(true);
      expect(wt.path).not.toContain(dir);
    }

    // 4. Direct helper check for git.worktree.create and git.checkpoint.create host path stripping
    const edPrincipal: AuthPrincipal = {
      kind: 'user',
      userId: 'u-git-ed',
      role: 'editor',
      workspaceIds: [proj.id],
      authSource: 'oidc',
    };
    const sanitizedCreate = sanitizeGitRpcOutputForPrincipal('git.worktree.create', { path: '/home/secretuser/work/wt1', branch: 'b1' }, edPrincipal);
    expect(sanitizedCreate.path).toBe('[workspace]/wt1');
    const sanitizedCp = sanitizeGitRpcOutputForPrincipal('git.checkpoint.create', { id: 'cp1', repoPath: '/home/secretuser/repo' }, edPrincipal);
    expect('repoPath' in sanitizedCp).toBe(false);
  });

  test('external protocols clamp non-admin devices on yolo host, redact persisted prompts, and block read-only A2A tasks/cancel', async () => {
    const dir = makeTempDir('gv-ext-proto-');
    const dataDir = join(dir, 'data');
    const wsDir = join(dir, 'ws');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    const fastDriver: AgentDriver = {
      id: 'native',
      displayName: 'Fast Test Driver',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      probeStatus: async () => ({
        id: 'native',
        displayName: 'Fast Test Driver',
        installed: true,
        authenticated: true,
        models: [],
        capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      }),
      startSession: async (opts) => ({
        sessionId: opts.sessionId,
        driverId: 'native',
        sendTurn: async (_prompt, callbacks) => {
          callbacks.onDelta('ack');
          return { content: 'ack', cancelled: false };
        },
        interrupt: async () => {},
        stop: async () => {},
      }),
    };

    const daemon = await startDaemon({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [fastDriver],
    });
    activeDaemons.push(daemon);
    const ownerAuth = { authorization: `Bearer ${daemon.token}` };
    const extSecret = 'gv-ext-prompt-secret-55443322';
    await callRpc(daemon.url, ownerAuth, 'secrets.set', { key: 'OPENAI_API_KEY', value: extSecret, scope: 'daemon-needed' });
    await callRpc(daemon.url, ownerAuth, 'permissions.setMode', { mode: 'yolo' });
    await callRpc(daemon.url, ownerAuth, 'project.upsert', { name: 'ExtWS', path: wsDir });

    const writeDevToken = await pairDeviceToken(daemon.url, daemon.token, ['session:read', 'session:write'], 'WriteDev', 'dev-ext-write');
    const readOnlyDevToken = await pairDeviceToken(daemon.url, daemon.token, ['session:read'], 'ReadOnlyDev', 'dev-ext-ro');

    // 1. /v1/chat/completions clamps non-admin device to jev-decides on yolo host & redacts secret before persisting
    const chatRes = await fetch(`${daemon.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${writeDevToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: `use secret ${extSecret} please` }] }),
    });
    expect(chatRes.status).toBe(200);
    const chatBody = (await chatRes.json()) as { session_id: string };
    expect(daemon.engine.getSessionOverrides(chatBody.session_id)?.permissionMode).toBe('jev-decides');
    expect(daemon.engine.getSessionOverrides(chatBody.session_id)?.turnInputParty?.party).toBe('other');
    const chatMsgs = daemon.sink.listMessages(chatBody.session_id);
    expect(chatMsgs.some((m) => m.content.includes(extSecret))).toBe(false);

    // 2. /v1/runs clamps non-admin device & redacts persisted prompt and session title
    const runRes = await fetch(`${daemon.url}/v1/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${writeDevToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: `run with ${extSecret}` }),
    });
    expect(runRes.status).toBe(202);
    const runBody = (await runRes.json()) as { session_id: string };
    expect(daemon.engine.getSessionOverrides(runBody.session_id)?.permissionMode).toBe('jev-decides');
    expect(daemon.sink.listMessages(runBody.session_id).some((m) => m.content.includes(extSecret))).toBe(false);
    expect(daemon.sink.getSession(runBody.session_id)?.title).not.toContain(extSecret);

    // 3. A2A tasks/send by write device + tasks/cancel blocked for read-only device (403)
    const a2aSend = await fetch(`${daemon.url}/a2a`, {
      method: 'POST',
      headers: { authorization: `Bearer ${writeDevToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'req-send',
        method: 'tasks/send',
        params: { id: 'a2a_task_ro_test', message: { role: 'user', parts: [{ type: 'text', text: `a2a ${extSecret}` }] } },
      }),
    });
    expect(a2aSend.status).toBe(200);
    const a2aSendBody = (await a2aSend.json()) as { result: { sessionId: string } };
    expect(daemon.engine.getSessionOverrides(a2aSendBody.result.sessionId)?.permissionMode).toBe('jev-decides');
    expect(daemon.sink.listMessages(a2aSendBody.result.sessionId).some((m) => m.content.includes(extSecret))).toBe(false);

    const roCancel = await fetch(`${daemon.url}/a2a`, {
      method: 'POST',
      headers: { authorization: `Bearer ${readOnlyDevToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'req-cancel-ro',
        method: 'tasks/cancel',
        params: { id: 'a2a_task_ro_test' },
      }),
    });
    expect(roCancel.status).toBe(403);
    const roCancelBody = (await roCancel.json()) as { error?: { code?: number; message?: string } };
    expect(roCancelBody.error?.code).toBe(-32003);
  });

  test('mcp.apps.readResource redacts base64 blob payloads and enforces the 2 MiB size cap on blob and text resources', async () => {
    const dir = makeTempDir('gv-mcp-blob-');
    const dataDir = join(dir, 'data');
    const wsDir = join(dir, 'ws');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    const blobSecret = ['gv', 'mcp', 'blob', 'sentinel', '11223344'].join('-');
    const oversizedPayload = 'A'.repeat(2 * 1024 * 1024 + 128);

    const mcpServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number | string | null; method?: string; params?: Record<string, unknown> };
        const id = body.id ?? null;
        if (body.method === 'initialize') {
          return Response.json({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { resources: {} },
              serverInfo: { name: 'blob-app-mcp', version: '1.0.0' },
            },
          });
        }
        if (body.method === 'notifications/initialized') {
          return new Response(null, { status: 202 });
        }
        if (body.method === 'tools/list') {
          return Response.json({ jsonrpc: '2.0', id, result: { tools: [] } });
        }
        if (body.method === 'resources/read') {
          const uri = String(body.params?.['uri'] ?? '');
          if (uri === 'ui://app/blob-secret') {
            return Response.json({
              jsonrpc: '2.0',
              id,
              result: {
                contents: [{
                  uri,
                  mimeType: 'text/html',
                  blob: Buffer.from(`<html><body>secret=${blobSecret}</body></html>`, 'utf8').toString('base64'),
                }],
              },
            });
          }
          if (uri === 'ui://app/blob-huge') {
            return Response.json({
              jsonrpc: '2.0',
              id,
              result: {
                contents: [{
                  uri,
                  mimeType: 'text/html',
                  blob: Buffer.from(oversizedPayload, 'utf8').toString('base64'),
                }],
              },
            });
          }
          if (uri === 'ui://app/text-huge') {
            return Response.json({
              jsonrpc: '2.0',
              id,
              result: {
                contents: [{
                  uri,
                  mimeType: 'text/html',
                  text: oversizedPayload,
                }],
              },
            });
          }
        }
        return Response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'not found' } });
      },
    });
    activeServers.push(mcpServer);

    const daemon = await startDaemon({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    activeDaemons.push(daemon);
    const ownerAuth = { authorization: `Bearer ${daemon.token}` };
    await callRpc(daemon.url, ownerAuth, 'secrets.set', { key: 'OPENAI_API_KEY', value: blobSecret, scope: 'daemon-needed' });
    await callRpc(daemon.url, ownerAuth, 'permissions.setMode', { mode: 'just-vibes' });
    const proj = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'project.upsert', { name: 'McpWS', path: wsDir })).body.result!;
    const sess = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'session.create', { projectId: proj.id, title: 'McpSess', driverId: 'native' })).body.result!;

    const connRes = await callRpc(daemon.url, ownerAuth, 'mcp.servers.add', {
      id: 'blob-app',
      transport: 'http',
      url: `http://127.0.0.1:${mcpServer.port}/mcp`,
      cwd: wsDir,
    });
    expect(connRes.body.ok).toBe(true);

    // 1. Base64 blob secret MUST be decoded, redacted, and re-encoded cleanly
    const blobRes = await callRpc<{ contents: Array<{ blob?: string }> }>(daemon.url, ownerAuth, 'mcp.apps.readResource', {
      serverName: 'blob-app',
      uri: 'ui://app/blob-secret',
      sessionId: sess.id,
    });
    expect(blobRes.body.ok).toBe(true);
    const returnedBlob = blobRes.body.result!.contents[0]?.blob ?? '';
    expect(returnedBlob.length).toBeGreaterThan(0);
    const decodedHtml = Buffer.from(returnedBlob, 'base64').toString('utf8');
    expect(decodedHtml).toContain('<html><body>secret=');
    expect(decodedHtml).not.toContain(blobSecret);

    // 2. Oversized base64 blob (> 2 MiB) MUST be rejected by both RPC and HTTP route
    const hugeBlobRpc = await callRpc(daemon.url, ownerAuth, 'mcp.apps.readResource', {
      serverName: 'blob-app',
      uri: 'ui://app/blob-huge',
      sessionId: sess.id,
    });
    expect(hugeBlobRpc.body.ok).toBe(false);
    expect(hugeBlobRpc.body.message ?? hugeBlobRpc.body.error).toMatch(/2 MiB|2097152|exceeded maximum allowed size/i);

    const hugeBlobHttp = await fetch(
      `${daemon.url}/api/mcp/apps/blob-app?uri=${encodeURIComponent('ui://app/blob-huge')}&sessionId=${encodeURIComponent(sess.id)}`,
      { headers: ownerAuth },
    );
    expect(hugeBlobHttp.status).toBe(413);

    // 3. Oversized text resource (> 2 MiB) MUST be rejected by RPC
    const hugeTextRpc = await callRpc(daemon.url, ownerAuth, 'mcp.apps.readResource', {
      serverName: 'blob-app',
      uri: 'ui://app/text-huge',
      sessionId: sess.id,
    });
    expect(hugeTextRpc.body.ok).toBe(false);
    expect(hugeTextRpc.body.message ?? hugeTextRpc.body.error).toMatch(/2 MiB|2097152|exceeded maximum allowed size/i);
  });

  test('non-owner posture, live-global reclamp, and cached driver eviction apply on session.update, session.workspace.{attach,detach}, and session.branch.summarize', async () => {
    const dir = makeTempDir('gv-posture-rem4-');
    const dataDir = join(dir, 'data');
    const wsA = join(dir, 'ws-a');
    const wsB = join(dir, 'ws-b');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });

    const nativeDriver = new TrackingNativeDriver({
      tools: new ToolRegistry(),
      env: { OPENAI_API_KEY: 'test-key-posture-rem4' },
      fetchImpl: async () =>
        Response.json({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'gpt-4.1',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok-reply' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
    });

    const idp = createOidcMockIdp();
    const daemon = await startDaemon({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [nativeDriver],
    });
    activeDaemons.push(daemon);
    const ownerAuth = { authorization: `Bearer ${daemon.token}` };
    expect((await callRpc(daemon.url, ownerAuth, 'permissions.setMode', { mode: 'yolo' })).body.ok).toBe(true);

    const projA = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'project.upsert', { name: 'WsA', path: wsA })).body.result!;
    const projB = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'project.upsert', { name: 'WsB', path: wsB })).body.result!;
    const devToken = await pairDeviceToken(daemon.url, daemon.token, ['session:read', 'session:write'], 'NonAdminMut', 'dev-rem4-1');
    const devAuth = { authorization: `Bearer ${devToken}` };

    expect((await callRpc(daemon.url, ownerAuth, 'auth.oidc.configure', {
      enabled: true,
      issuerUrl: idp.issuerBase,
      clientId: 'gv-editor-ws',
      clientSecret: 'test-oidc-editor',
      redirectUri: `${daemon.url}/api/auth/oidc/callback`,
      roleMapping: { editors: 'editor' },
      defaultRole: 'viewer',
      allowInsecureLoopback: true,
    })).body.ok).toBe(true);
    idp.setNextUser({ sub: 'u-ws-editor', email: 'editor@example.test', groups: ['editors'] });
    const editorCookie = await idp.loginCookie(daemon.url);
    const editorAuth = { cookie: editorCookie, origin: daemon.url };

    const warmOwnerTurn = async (sid: string): Promise<void> => {
      const done = waitForEvent(daemon.sink, (e) => e.sessionId === sid && e.event.type === 'turn.completed');
      expect((await callRpc(daemon.url, ownerAuth, 'turn.send', { sessionId: sid, content: 'warm owner turn' })).body.ok).toBe(true);
      await done;
    };

    // 1. session.update by non-admin device -> non-owner posture + reclamp + cached native driver eviction
    const sUpdate = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'session.create', {
      projectId: projA.id,
      title: 'UpdateSess',
      driverId: 'native',
      model: 'openai/gpt-4.1',
    })).body.result!;
    await warmOwnerTurn(sUpdate.id);
    const startsBeforeUpdate = nativeDriver.startCount;
    expect((await callRpc(daemon.url, devAuth, 'session.update', {
      sessionId: sUpdate.id,
      title: 'Untrusted Renamed Title',
    })).body.ok).toBe(true);
    expect(daemon.engine.getSessionOverrides(sUpdate.id)?.turnInputParty?.party).toBe('other');
    expect(daemon.engine.getSessionOverrides(sUpdate.id)?.permissionMode).toBe('jev-decides');
    expect(readSessionCeiling(daemon.sink, sUpdate.id)?.permissionCeiling).toBe('jev-decides');
    expect(daemon.sink.listExposures().some((e) => e.sessionId === sUpdate.id && e.surface === 'session.update')).toBe(true);
    await warmOwnerTurn(sUpdate.id);
    expect(nativeDriver.startCount).toBeGreaterThan(startsBeforeUpdate);

    // 2. session.workspace.attach by non-owner OIDC editor -> non-owner posture + reclamp + driver eviction
    const sAttach = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'session.create', {
      projectId: projA.id,
      title: 'AttachSess',
      driverId: 'native',
      model: 'openai/gpt-4.1',
    })).body.result!;
    await warmOwnerTurn(sAttach.id);
    const startsBeforeAttach = nativeDriver.startCount;
    expect((await callRpc(daemon.url, editorAuth, 'session.workspace.attach', {
      sessionId: sAttach.id,
      path: wsB,
      projectId: projB.id,
    })).body.ok).toBe(true);
    expect(daemon.engine.getSessionOverrides(sAttach.id)?.turnInputParty?.party).toBe('other');
    expect(daemon.sink.listExposures().some((e) => e.sessionId === sAttach.id && e.surface === 'session.workspace.attach')).toBe(true);
    await warmOwnerTurn(sAttach.id);
    expect(nativeDriver.startCount).toBeGreaterThan(startsBeforeAttach);

    // 3. session.workspace.detach by non-owner OIDC editor -> non-owner posture + reclamp + driver eviction
    const sDetach = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'session.create', {
      projectId: projA.id,
      title: 'DetachSess',
      driverId: 'native',
      model: 'openai/gpt-4.1',
    })).body.result!;
    expect((await callRpc(daemon.url, ownerAuth, 'session.workspace.attach', {
      sessionId: sDetach.id,
      path: wsB,
      projectId: projB.id,
    })).body.ok).toBe(true);
    await warmOwnerTurn(sDetach.id);
    const startsBeforeDetach = nativeDriver.startCount;
    expect((await callRpc(daemon.url, editorAuth, 'session.workspace.detach', {
      sessionId: sDetach.id,
      path: wsB,
    })).body.ok).toBe(true);
    expect(daemon.engine.getSessionOverrides(sDetach.id)?.turnInputParty?.party).toBe('other');
    expect(daemon.sink.listExposures().some((e) => e.sessionId === sDetach.id && e.surface === 'session.workspace.detach')).toBe(true);
    await warmOwnerTurn(sDetach.id);
    expect(nativeDriver.startCount).toBeGreaterThan(startsBeforeDetach);

    // 4. session.branch.summarize by non-admin device -> non-owner posture + reclamp + cached native driver eviction
    const sSumm = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'session.create', {
      projectId: projA.id,
      title: 'SummSess',
      driverId: 'native',
      model: 'openai/gpt-4.1',
    })).body.result!;
    await warmOwnerTurn(sSumm.id);
    const summMsgs = daemon.sink.listMessages(sSumm.id);
    expect(summMsgs.length).toBeGreaterThan(0);
    const startsBeforeSumm = nativeDriver.startCount;
    const summRes = await callRpc(daemon.url, devAuth, 'session.branch.summarize', {
      sessionId: sSumm.id,
      leafMessageId: summMsgs[summMsgs.length - 1]!.id,
      summary: 'untrusted branch summary injection',
    });
    expect(summRes.body).toMatchObject({ ok: true });
    expect(daemon.engine.getSessionOverrides(sSumm.id)?.turnInputParty?.party).toBe('other');
    expect(daemon.engine.getSessionOverrides(sSumm.id)?.permissionMode).toBe('jev-decides');
    expect(readSessionCeiling(daemon.sink, sSumm.id)?.permissionCeiling).toBe('jev-decides');
    expect(daemon.sink.listExposures().some((e) => e.sessionId === sSumm.id && e.surface === 'session.branch.summarize')).toBe(true);
    await warmOwnerTurn(sSumm.id);
    expect(nativeDriver.startCount).toBeGreaterThan(startsBeforeSumm);

    // 5. session.create by non-admin device and OIDC editor -> non-owner posture + taint + reclamped ceiling
    const devCreated = (await callRpc<{ id: string }>(daemon.url, devAuth, 'session.create', {
      projectId: projA.id,
      title: 'Device Created Untrusted Session',
      driverId: 'native',
      model: 'openai/gpt-4.1',
    })).body.result!;
    expect(daemon.engine.getSessionOverrides(devCreated.id)?.turnInputParty?.party).toBe('other');
    expect(daemon.engine.getSessionOverrides(devCreated.id)?.permissionMode).toBe('jev-decides');
    expect(readSessionCeiling(daemon.sink, devCreated.id)?.permissionCeiling).toBe('jev-decides');
    expect(daemon.sink.listExposures().some((e) => e.sessionId === devCreated.id && e.surface === 'session.create')).toBe(true);

    const editorCreated = (await callRpc<{ id: string }>(daemon.url, editorAuth, 'session.create', {
      projectId: projA.id,
      title: 'Editor Created Session',
      driverId: 'native',
      model: 'openai/gpt-4.1',
    })).body.result!;
    expect(daemon.engine.getSessionOverrides(editorCreated.id)?.turnInputParty?.party).toBe('other');
    expect(daemon.sink.listExposures().some((e) => e.sessionId === editorCreated.id && e.surface === 'session.create')).toBe(true);

    // 6. queue.delete rejects missing/closed sessions and applies non-owner posture + cached driver eviction
    const missingQDel = await callRpc(daemon.url, ownerAuth, 'queue.delete', {
      sessionId: 'sess_does_not_exist',
      itemId: 'q_none',
    });
    expect(missingQDel.body.ok).toBe(false);

    const sQueueClosed = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'session.create', {
      projectId: projA.id,
      title: 'ClosedQueueSess',
      driverId: 'native',
    })).body.result!;
    const curClosed = daemon.sink.getSession(sQueueClosed.id)!;
    daemon.sink.commit([{ sessionId: sQueueClosed.id, event: { type: 'session.updated', session: { ...curClosed, status: 'closed' } } }]);
    const closedQDel = await callRpc(daemon.url, ownerAuth, 'queue.delete', {
      sessionId: sQueueClosed.id,
      itemId: 'q_closed',
    });
    expect(closedQDel.body.ok).toBe(false);

    const sQueueDel = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'session.create', {
      projectId: projA.id,
      title: 'QueueDelPostureSess',
      driverId: 'native',
      model: 'openai/gpt-4.1',
    })).body.result!;
    await warmOwnerTurn(sQueueDel.id);
    const startsBeforeQDel = nativeDriver.startCount;
    const devQDel = await callRpc<{ ok: boolean; deleted: boolean }>(daemon.url, devAuth, 'queue.delete', {
      sessionId: sQueueDel.id,
      itemId: 'nonexistent-queue-item',
    });
    expect(devQDel.body.ok).toBe(true);
    expect(devQDel.body.result?.deleted).toBe(false);
    expect(daemon.engine.getSessionOverrides(sQueueDel.id)?.turnInputParty?.party).toBe('other');
    expect(daemon.engine.getSessionOverrides(sQueueDel.id)?.permissionMode).toBe('jev-decides');
    expect(readSessionCeiling(daemon.sink, sQueueDel.id)?.permissionCeiling).toBe('jev-decides');
    expect(daemon.sink.listExposures().some((e) => e.sessionId === sQueueDel.id && e.surface === 'queue.delete')).toBe(true);
    await warmOwnerTurn(sQueueDel.id);
    expect(nativeDriver.startCount).toBeGreaterThan(startsBeforeQDel);
  });

  test('room-bound guest cannot enumerate or access sibling rooms sharing the same sessionId via rooms.list or rooms.get', async () => {
    const dir = makeTempDir('gv-room-guest-iso-');
    const dataDir = join(dir, 'data');
    const wsDir = join(dir, 'ws');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    const daemon = await startDaemon({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    activeDaemons.push(daemon);
    const ownerAuth = { authorization: `Bearer ${daemon.token}` };
    const proj = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'project.upsert', { name: 'RoomIsoWS', path: wsDir })).body.result!;
    const sess = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'session.create', {
      projectId: proj.id,
      title: 'SharedSession',
      driverId: 'native',
    })).body.result!;

    // Create TWO rooms backed by the SAME sessionId
    const roomA = (await callRpc<{ room: { id: string } }>(daemon.url, ownerAuth, 'rooms.create', {
      title: 'Room Alpha',
      projectId: proj.id,
      sessionId: sess.id,
    })).body.result!.room;
    const roomB = (await callRpc<{ room: { id: string } }>(daemon.url, ownerAuth, 'rooms.create', {
      title: 'Room Beta Private',
      projectId: proj.id,
      sessionId: sess.id,
    })).body.result!.room;

    // Create a room-bound share link for Room A (carrying BOTH sessionId and roomId!)
    const roomShare = (await callRpc<{ token: string }>(daemon.url, ownerAuth, 'share.create', {
      sessionId: sess.id,
      roomId: roomA.id,
      role: 'view',
    })).body.result!;
    const redeemRoom = await fetch(`${daemon.url}/api/share/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: roomShare.token }),
    });
    expect(redeemRoom.status).toBe(200);
    const roomGuestCookie = redeemRoom.headers.get('set-cookie')?.split(';')[0] ?? '';
    const roomGuestAuth = { cookie: roomGuestCookie, origin: daemon.url };

    // rooms.list for Room A guest MUST ONLY include Room A and NEVER leak sibling Room B!
    const listRes = await callRpc<{ rooms: Array<{ id: string; title: string }> }>(daemon.url, roomGuestAuth, 'rooms.list', {});
    expect(listRes.status).toBe(200);
    expect(listRes.body.ok).toBe(true);
    const listedIds = (listRes.body.result?.rooms ?? []).map((r) => r.id);
    expect(listedIds).toEqual([roomA.id]);
    expect(listedIds).not.toContain(roomB.id);

    // rooms.get for sibling Room B MUST be forbidden!
    const getSibling = await callRpc(daemon.url, roomGuestAuth, 'rooms.get', { roomId: roomB.id });
    expect(getSibling.status).toBe(403);

    // Session-only guest (no roomId) MUST NOT enumerate or access rooms attached to the session
    const sessShare = (await callRpc<{ token: string }>(daemon.url, ownerAuth, 'share.create', {
      sessionId: sess.id,
      role: 'view',
    })).body.result!;
    const redeemSess = await fetch(`${daemon.url}/api/share/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: sessShare.token }),
    });
    expect(redeemSess.status).toBe(200);
    const sessGuestCookie = redeemSess.headers.get('set-cookie')?.split(';')[0] ?? '';
    const sessGuestAuth = { cookie: sessGuestCookie, origin: daemon.url };
    const sessListRes = await callRpc<{ rooms: Array<{ id: string }> }>(daemon.url, sessGuestAuth, 'rooms.list', {});
    expect(sessListRes.body.ok).toBe(true);
    expect(sessListRes.body.result?.rooms ?? []).toEqual([]);

    const sessGetRoomA = await callRpc(daemon.url, sessGuestAuth, 'rooms.get', { roomId: roomA.id });
    expect(sessGetRoomA.status).toBe(403);
    const sessGetRoomB = await callRpc(daemon.url, sessGuestAuth, 'rooms.get', { roomId: roomB.id });
    expect(sessGetRoomB.status).toBe(403);
  });
});
