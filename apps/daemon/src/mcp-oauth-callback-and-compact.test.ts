import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mcpOAuthSecretKey } from '@goodvibes/tools-core';
import { startDaemon } from './server.ts';

async function callRpc<T = unknown>(
  baseUrl: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ readonly status: number; readonly ok: boolean; readonly result?: T | undefined; readonly message?: string | undefined }> {
  const resp = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Origin: baseUrl,
    },
    body: JSON.stringify({ method, params }),
  });
  const body = (await resp.json()) as {
    readonly ok: boolean;
    readonly result?: T | undefined;
    readonly message?: string | undefined;
  };
  return { status: resp.status, ...body };
}

describe('MCP OAuth callback route (/api/mcp/oauth/callback) & context.autoCompactThreshold wiring', () => {
  test('GET /api/mcp/oauth/callback completes PKCE exchange, stores encrypted token, prevents replay, and escapes HTML errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-daemon-mcp-oauth-cb-'));
    const issuedCode = 'gv-test-oauth-auth-code-001';
    const issuedAccessToken = 'gv-test-oauth-access-val-999';
    const issuedRefreshToken = 'gv-test-oauth-refresh-val-888';
    let lastCodeChallenge = '';
    let tokenExchanges = 0;

    const mockOAuthServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req): Promise<Response> {
        const u = new URL(req.url);
        const origin = u.origin;
        if (u.pathname === '/.well-known/oauth-protected-resource') {
          return Response.json({
            resource: `${origin}/mcp`,
            authorization_servers: [origin],
            scopes_supported: ['mcp:read'],
          });
        }
        if (u.pathname === '/.well-known/oauth-authorization-server') {
          return Response.json({
            issuer: origin,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: `${origin}/token`,
            registration_endpoint: `${origin}/register`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            code_challenge_methods_supported: ['S256'],
          });
        }
        if (u.pathname === '/register' && req.method === 'POST') {
          const body = (await req.json()) as { readonly redirect_uris?: readonly string[] };
          return Response.json(
            {
              client_id: 'dyn-client-1',
              token_endpoint_auth_method: 'none',
              redirect_uris: body.redirect_uris ?? [],
            },
            { status: 201 },
          );
        }
        if (u.pathname === '/token' && req.method === 'POST') {
          tokenExchanges += 1;
          const form = new URLSearchParams(await req.text());
          const code = form.get('code');
          const verifier = form.get('code_verifier') ?? '';
          const computedChallenge = createHash('sha256').update(verifier).digest('base64url');
          if (code !== issuedCode || (lastCodeChallenge && computedChallenge !== lastCodeChallenge)) {
            return Response.json({ error: 'invalid_grant' }, { status: 400 });
          }
          return Response.json({
            access_token: issuedAccessToken,
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: issuedRefreshToken,
            scope: 'mcp:read',
          });
        }
        return new Response('Not Found', { status: 404 });
      },
    });

    const daemon = await startDaemon({
      port: 0,
      dataDir: dir,
      dbPath: ':memory:',
      writeDiscoveryFile: false,
      managedPolicy: null,
    });

    try {
      const oauthOrigin = `http://127.0.0.1:${mockOAuthServer.port}`;
      const callbackUri = `${daemon.url}/api/mcp/oauth/callback`;

      // Non-GET method is refused with 405
      const postResp = await fetch(callbackUri, { method: 'POST' });
      expect(postResp.status).toBe(405);

      // Unknown state is refused with 400 safe HTML
      const badStateResp = await fetch(`${callbackUri}?code=abc&state=nonexistent-state`);
      expect(badStateResp.status).toBe(400);
      expect(badStateResp.headers.get('content-type')).toContain('text/html');
      expect(badStateResp.headers.get('cache-control')).toBe('no-store');
      expect(badStateResp.headers.get('referrer-policy')).toBe('no-referrer');

      // Start a real PKCE flow via mcp.oauthStart
      const startRes = await callRpc<{
        readonly state: string;
        readonly authorizationUrl: string;
      }>(daemon.url, daemon.token, 'mcp.oauthStart', {
        id: 'demo-mcp',
        serverUrl: `${oauthOrigin}/mcp`,
        redirectUri: callbackUri,
        allowHttp: true,
      });
      expect(startRes.ok).toBe(true);
      const state = startRes.result!.state;
      const authUrl = new URL(startRes.result!.authorizationUrl);
      lastCodeChallenge = authUrl.searchParams.get('code_challenge') ?? '';
      expect(lastCodeChallenge.length).toBeGreaterThan(10);

      // Browser redirect hits GET /api/mcp/oauth/callback?code=...&state=...
      const cbResp = await fetch(`${callbackUri}?code=${encodeURIComponent(issuedCode)}&state=${encodeURIComponent(state)}`);
      expect(cbResp.status).toBe(200);
      expect(cbResp.headers.get('content-type')).toContain('text/html');
      expect(cbResp.headers.get('cache-control')).toBe('no-store');
      const cbHtml = await cbResp.text();
      expect(cbHtml).toContain('demo-mcp');
      expect(cbHtml).not.toContain(issuedAccessToken);
      expect(cbHtml).not.toContain(issuedRefreshToken);
      expect(cbHtml).not.toContain(issuedCode);
      expect(cbHtml).not.toContain(state);
      expect(tokenExchanges).toBe(1);

      // Token is stored in daemon's encrypted vault
      const storedRaw = daemon.secrets.get(mcpOAuthSecretKey('demo-mcp'));
      expect(storedRaw).toBeDefined();
      const storedParsed = JSON.parse(storedRaw!) as { readonly accessToken?: string; readonly refreshToken?: string };
      expect(storedParsed.accessToken).toBe(issuedAccessToken);
      expect(storedParsed.refreshToken).toBe(issuedRefreshToken);

      // Replaying the same callback state fails cleanly (single-use state)
      const replayResp = await fetch(`${callbackUri}?code=${encodeURIComponent(issuedCode)}&state=${encodeURIComponent(state)}`);
      expect(replayResp.status).toBe(400);
      expect(tokenExchanges).toBe(1);

      // Provider error query parameter escapes HTML safely (no XSS)
      const errResp = await fetch(
        `${callbackUri}?error=${encodeURIComponent('access_denied')}&error_description=${encodeURIComponent('<script>alert(1)</script>')}`,
      );
      expect(errResp.status).toBe(400);
      const errHtml = await errResp.text();
      expect(errHtml).not.toContain('<script>');
      expect(errHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    } finally {
      await daemon.stop();
      mockOAuthServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a sign-in that was renewed for a change that then failed is kept, because the old one is used up', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-daemon-mcp-renewed-'));
    let current = 1;
    let failsToList = false;
    const mcpServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req): Promise<Response> {
        if (new URL(req.url).pathname === '/token') {
          const usable = new URLSearchParams(await req.text()).get('refresh_token') === `refresh-${current}`;
          if (!usable) return Response.json({ error: 'invalid_grant' }, { status: 400 });
          current += 1;
          return Response.json({ access_token: `access-${current}`, refresh_token: `refresh-${current}`, token_type: 'Bearer', expires_in: 3600 });
        }
        if (req.headers.get('authorization') !== `Bearer access-${current}`) return new Response(null, { status: 401 });
        const body = (await req.json()) as { readonly id?: number; readonly method?: string };
        if (body.id === undefined) return new Response(null, { status: 202 });
        if (body.method === 'tools/list' && failsToList) return new Response(null, { status: 500 });
        const result = body.method === 'initialize'
          ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'signed', version: '1.0.0' } }
          : { tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }] };
        return Response.json({ jsonrpc: '2.0', id: body.id, result });
      },
    });
    const origin = `http://127.0.0.1:${mcpServer.port}`;
    const daemon = await startDaemon({ port: 0, dataDir: dir, dbPath: ':memory:', writeDiscoveryFile: false, managedPolicy: null });

    try {
      daemon.secrets.set(mcpOAuthSecretKey('signed'), JSON.stringify({
        accessToken: 'access-1', refreshToken: 'refresh-1', tokenType: 'Bearer', resource: `${origin}/mcp`, issuer: origin,
        clientId: 'client-1', tokenEndpoint: `${origin}/token`, tokenEndpointAuthMethod: 'none',
      }), 'daemon-needed');
      const added = await callRpc(daemon.url, daemon.token, 'mcp.servers.add', { id: 'signed', transport: 'http', url: `${origin}/mcp` });
      expect(added.ok).toBe(true);

      // The access token runs out and is renewed for the change, which then fails.
      daemon.secrets.set(mcpOAuthSecretKey('signed'), daemon.secrets.get(mcpOAuthSecretKey('signed'))!.replace('access-1', 'access-0'), 'daemon-needed');
      failsToList = true;
      const changed = await callRpc(daemon.url, daemon.token, 'mcp.servers.add', { id: 'signed', headers: { 'X-Team': '2' }, replace: true });
      expect(changed.ok).toBe(false);
      expect(current).toBe(2);

      failsToList = false;
      const reconnected = await callRpc(daemon.url, daemon.token, 'mcp.servers.reconnect', { id: 'signed' });
      expect(reconnected.message).toBeUndefined();
      expect(reconnected.ok).toBe(true);
      expect(current).toBe(2);
    } finally {
      await daemon.stop();
      mcpServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('session.compact preserves structured compaction + snapshot restore, incorporates optional focus instructions, and reports already-compact sessions cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-daemon-compact-focus-'));
    const daemon = await startDaemon({
      port: 0,
      dataDir: dir,
      dbPath: ':memory:',
      writeDiscoveryFile: false,
      managedPolicy: null,
    });

    try {
      const proj = daemon.engine.upsertProject({ name: 'CompactFocusProj', path: dir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Compact Focus Session' });
      const now = Date.now();

      // Seed 6 turns (12 messages) with substantive text so structured compaction compresses older turns
      for (let i = 0; i < 6; i += 1) {
        daemon.sink.commit([
          {
            sessionId: sess.id,
            event: {
              type: 'message.upserted',
              message: {
                id: `cf_u_${i}`,
                sessionId: sess.id,
                role: 'user',
                content: `Turn ${i}: investigate database migration step ${i} ${'alpha '.repeat(120)}`,
                deliveryState: 'sent',
                createdAt: now + i * 2,
                updatedAt: now + i * 2,
              },
            },
          },
          {
            sessionId: sess.id,
            event: {
              type: 'message.upserted',
              message: {
                id: `cf_a_${i}`,
                sessionId: sess.id,
                role: 'assistant',
                content: `Completed analysis for step ${i} in src/migrate_${i}.ts ${'beta '.repeat(120)}`,
                deliveryState: 'sent',
                createdAt: now + i * 2 + 1,
                updatedAt: now + i * 2 + 1,
              },
            },
          },
        ]);
      }

      // Compact with focus instructions
      const focusPrompt = 'Keep PostgreSQL rollback instructions and API auth header invariants';
      const cmpRes = await callRpc<{
        readonly ok: boolean;
        readonly messagesBefore: number;
        readonly messagesAfter: number;
        readonly compacted: boolean;
        readonly strategy: string;
        readonly snapshotId?: string | undefined;
      }>(daemon.url, daemon.token, 'session.compact', {
        sessionId: sess.id,
        maxChars: 3500,
        focus: `  ${focusPrompt}  `,
      });
      expect(cmpRes.ok).toBe(true);
      expect(cmpRes.result?.compacted).toBe(true);
      expect(cmpRes.result?.messagesBefore).toBe(12);
      expect(cmpRes.result?.messagesAfter).toBeLessThan(12);
      expect(typeof cmpRes.result?.snapshotId).toBe('string');
      expect(cmpRes.result!.snapshotId!.length).toBeGreaterThan(0);

      // Persisted compacted transcript includes structured handoff and [Compaction Focus]
      const compactedMsgs = daemon.sink.listMessages(sess.id);
      expect(compactedMsgs.length).toBeLessThan(12);
      expect(compactedMsgs.some((m) => m.content.includes(`[Compaction Focus]: ${focusPrompt}`))).toBe(true);

      // Written after the summary
      daemon.sink.commit(daemon.sink.asNewestMessage({
        id: 'since', sessionId: sess.id, role: 'user', content: 'And one more thing', deliveryState: 'sent', createdAt: Date.now(), updatedAt: Date.now(),
      }));

      // Snapshot is listed and restores the full original 12-message transcript, and what was written since stays
      const snapsRes = await callRpc<{
        readonly snapshots: readonly { readonly snapshotId: string; readonly messagesBefore: number }[];
      }>(daemon.url, daemon.token, 'compaction.snapshots', { sessionId: sess.id });
      expect(snapsRes.ok).toBe(true);
      expect(snapsRes.result?.snapshots.some((s) => s.snapshotId === cmpRes.result?.snapshotId)).toBe(true);

      const restoreRes = await callRpc<{ readonly ok: boolean; readonly restoredMessages: number }>(
        daemon.url,
        daemon.token,
        'compaction.restore',
        { sessionId: sess.id, snapshotRef: cmpRes.result!.snapshotId! },
      );
      expect(restoreRes.ok).toBe(true);
      expect(daemon.sink.listMessages(sess.id).length).toBe(13);
      expect(daemon.sink.listMessages(sess.id).at(-1)?.id).toBe('since');

      // An ACP agent without a command for it: the transcript is shortened, and keeps [Compaction Focus]
      const fallbackSess = daemon.engine.createSession({
        projectId: proj.id,
        title: 'Fallback Compact Session',
        driverId: 'acp',
      });
      for (let i = 0; i < 6; i += 1) {
        daemon.sink.commit([
          {
            sessionId: fallbackSess.id,
            event: {
              type: 'message.upserted',
              message: {
                id: `fb_u_${i}`,
                sessionId: fallbackSess.id,
                role: 'user',
                content: `Fallback user turn ${i} ${'gamma '.repeat(120)}`,
                deliveryState: 'sent',
                createdAt: now + 100 + i * 2,
                updatedAt: now + 100 + i * 2,
              },
            },
          },
          {
            sessionId: fallbackSess.id,
            event: {
              type: 'message.upserted',
              message: {
                id: `fb_a_${i}`,
                sessionId: fallbackSess.id,
                role: 'assistant',
                content: `Fallback assistant turn ${i} ${'delta '.repeat(120)}`,
                deliveryState: 'sent',
                createdAt: now + 100 + i * 2 + 1,
                updatedAt: now + 100 + i * 2 + 1,
              },
            },
          },
        ]);
      }
      const fbCompact = await callRpc<{
        readonly ok: boolean;
        readonly messagesBefore: number;
        readonly messagesAfter: number;
        readonly compacted: boolean;
        readonly snapshotId?: string | undefined;
      }>(daemon.url, daemon.token, 'session.compact', {
        sessionId: fallbackSess.id,
        maxChars: 2000,
        focus: 'Track fallback driver state',
      });
      expect(fbCompact.ok).toBe(true);
      expect(fbCompact.result?.compacted).toBe(true);
      expect(fbCompact.result?.messagesBefore).toBe(12);
      expect(fbCompact.result?.messagesAfter).toBeLessThan(12);
      expect(typeof fbCompact.result?.snapshotId).toBe('string');
      expect(
        daemon.sink.listMessages(fallbackSess.id).some((m) => m.content.includes('[Compaction Focus]: Track fallback driver state')),
      ).toBe(true);

      // Already-compact session returns compacted: false without mutating transcript
      const smallSess = daemon.engine.createSession({ projectId: proj.id, title: 'Already Compact' });
      daemon.sink.commit([
        {
          sessionId: smallSess.id,
          event: {
            type: 'message.upserted',
            message: {
              id: 'sm_u_0',
              sessionId: smallSess.id,
              role: 'user',
              content: 'hello',
              deliveryState: 'sent',
              createdAt: now + 200,
              updatedAt: now + 200,
            },
          },
        },
        {
          sessionId: smallSess.id,
          event: {
            type: 'message.upserted',
            message: {
              id: 'sm_a_0',
              sessionId: smallSess.id,
              role: 'assistant',
              content: 'hi there',
              deliveryState: 'sent',
              createdAt: now + 201,
              updatedAt: now + 201,
            },
          },
        },
      ]);
      const noopRes = await callRpc<{
        readonly ok: boolean;
        readonly messagesBefore: number;
        readonly messagesAfter: number;
        readonly compacted: boolean;
        readonly snapshotId?: string | undefined;
      }>(daemon.url, daemon.token, 'session.compact', {
        sessionId: smallSess.id,
        focus: 'preserve greeting',
      });
      expect(noopRes.ok).toBe(true);
      expect(noopRes.result?.compacted).toBe(false);
      expect(noopRes.result?.messagesBefore).toBe(2);
      expect(noopRes.result?.messagesAfter).toBe(2);
      expect(noopRes.result?.snapshotId).toBeUndefined();
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
