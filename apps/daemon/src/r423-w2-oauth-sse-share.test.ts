import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver } from '@goodvibes/driver-core';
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

describe('R423-W2 daemon fixes: MCP OAuth private/HTTP opt-in, OpenAI SSE backpressure, and guest share bootstrap', () => {
  test('R423-W2 #6 (daemon): mcp.oauthStart supports allowHttp + allowPrivateHost, propagates to callback/oauthComplete, and still blocks cloud metadata IPs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r423-mcp-oauth-'));
    const issuedCode = 'gv-test-code-r423-001';
    const issuedAccess = 'gv-test-access-r423-001';
    let lastChallenge = '';

    const mockOAuth = Bun.serve({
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
            grant_types_supported: ['authorization_code'],
            code_challenge_methods_supported: ['S256'],
          });
        }
        if (u.pathname === '/register' && req.method === 'POST') {
          const body = (await req.json()) as { readonly redirect_uris?: readonly string[] };
          return Response.json(
            {
              client_id: 'r423-dyn-client',
              token_endpoint_auth_method: 'none',
              redirect_uris: body.redirect_uris ?? [],
            },
            { status: 201 },
          );
        }
        if (u.pathname === '/token' && req.method === 'POST') {
          const form = new URLSearchParams(await req.text());
          const code = form.get('code');
          const verifier = form.get('code_verifier') ?? '';
          const computed = createHash('sha256').update(verifier).digest('base64url');
          if (code !== issuedCode || (lastChallenge && computed !== lastChallenge)) {
            return Response.json({ error: 'invalid_grant' }, { status: 400 });
          }
          return Response.json({
            access_token: issuedAccess,
            token_type: 'Bearer',
            expires_in: 3600,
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
      const origin = `http://127.0.0.1:${mockOAuth.port}`;
      const callbackUri = `${daemon.url}/api/mcp/oauth/callback`;

      // 1. Plain HTTP loopback is refused without allowHttp
      const refusedHttp = await callRpc(daemon.url, daemon.token, 'mcp.oauthStart', {
        id: 'local-srv',
        serverUrl: `${origin}/mcp`,
        redirectUri: callbackUri,
      });
      expect(refusedHttp.ok).toBe(false);
      expect(refusedHttp.message ?? '').toMatch(/non-HTTPS|HTTPS/i);

      // 2. Cloud metadata host is ALWAYS blocked even when both allowHttp and allowPrivateHost are true
      const refusedMeta = await callRpc(daemon.url, daemon.token, 'mcp.oauthStart', {
        id: 'meta-srv',
        serverUrl: 'http://169.254.169.254/mcp',
        redirectUri: callbackUri,
        allowHttp: true,
        allowPrivateHost: true,
      });
      expect(refusedMeta.ok).toBe(false);
      expect(refusedMeta.message ?? '').toMatch(/never connects/);

      // 3. With allowHttp + allowPrivateHost on loopback HTTP, start succeeds AND oauthComplete succeeds
      //    even without repeating flags (inherited from flow metadata for browser callback compatibility)
      const started = await callRpc<{ state: string; authorizationUrl: string; issuer: string }>(
        daemon.url,
        daemon.token,
        'mcp.oauthStart',
        {
          id: 'local-srv',
          serverUrl: `${origin}/mcp`,
          redirectUri: callbackUri,
          allowHttp: true,
          allowPrivateHost: true,
        },
      );
      expect(started.ok).toBe(true);
      expect(started.result?.state).toBeTruthy();
      lastChallenge = new URL(started.result!.authorizationUrl).searchParams.get('code_challenge') ?? '';

      const completed = await callRpc<{ ok: boolean; serverId: string }>(
        daemon.url,
        daemon.token,
        'mcp.oauthComplete',
        {
          state: started.result!.state,
          code: issuedCode,
        },
      );
      expect(completed.ok).toBe(true);
      expect(completed.result?.serverId).toBe('local-srv');
      const storedRaw = daemon.secrets.get(mcpOAuthSecretKey('local-srv'));
      expect(storedRaw).toContain(issuedAccess);
    } finally {
      await daemon.stop();
      mockOAuth.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('R423-W2 #7: OpenAI-compatible SSE stream delivers all chunks, also to a reader that only reads once the reply has ended', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r423-openai-sse-'));
    // The end of so long a reply is stored only together with all of it.
    const smallPieces = Array.from({ length: 4 }, (_, i) => `chunk-${i}-${'b'.repeat(60_000)}`);
    const floodPieces = Array.from({ length: 6_000 }, (_, i) => `chunk-${i}-${'a'.repeat(1_000)}\n`);

    const burstDriver: AgentDriver = {
      id: 'native',
      displayName: 'Burst Test Driver',
      capabilities: {
        streaming: true,
        tools: false,
        steer: false,
        rollback: false,
        usageProbe: false,
      },
      async probeStatus() {
        return {
          id: 'native',
          displayName: 'Burst Test Driver',
          installed: true,
          authenticated: true,
          models: ['burst-model'],
          capabilities: this.capabilities,
        };
      },
      async startSession(options) {
        return {
          driverId: 'native',
          sessionId: options.sessionId,
          async sendTurn(prompt, callbacks) {
            const pieces = prompt.includes('FLOOD') ? floodPieces : smallPieces;
            for (const piece of pieces) callbacks.onDelta(piece);
            return {
              content: pieces.join(''),
              cancelled: false,
              usage: { inputTokens: 1, outputTokens: pieces.length },
            };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      dataDir: dir,
      dbPath: ':memory:',
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    daemon.drivers.register(burstDriver);

    try {
      const proj = daemon.engine.upsertProject({ name: 'SSE', path: dir });
      const sessNormal = daemon.engine.createSession({ projectId: proj.id, title: 'Normal', driverId: 'native' });
      const sessFlood = daemon.engine.createSession({ projectId: proj.id, title: 'Flood', driverId: 'native' });

      const contentOf = (body: string): string => body
        .split('\n')
        .filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]')
        .map((l) => {
          const parsed = JSON.parse(l.slice(6)) as { readonly choices?: ReadonlyArray<{ readonly delta?: { readonly content?: string } }> };
          return parsed.choices?.[0]?.delta?.content ?? '';
        })
        .join('');

      // 1. Active reader receives every chunk + [DONE]
      const normalResp = await daemon.dispatchHttp(
        new Request(`${daemon.url}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${daemon.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            session_id: sessNormal.id,
            model: 'burst-model',
            stream: true,
            messages: [{ role: 'user', content: 'SMALL' }],
          }),
        }),
      );
      expect(normalResp.status).toBe(200);
      const normalBody = await normalResp.text();
      expect(contentOf(normalBody) === smallPieces.join('')).toBe(true);
      expect(normalBody).toContain('data: [DONE]');

      // 2. Somebody who takes nothing before the reply has ended gets all of it afterwards
      const floodTurnDone = new Promise<string>((resolve) => {
        daemon.sink.subscribe(({ event }) => {
          if ((event.type === 'turn.completed' || event.type === 'turn.cancelled') && event.sessionId === sessFlood.id) resolve(event.type);
        });
      });
      const stalledResp = await daemon.dispatchHttp(
        new Request(`${daemon.url}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${daemon.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            session_id: sessFlood.id,
            model: 'burst-model',
            stream: true,
            messages: [{ role: 'user', content: 'FLOOD' }],
          }),
        }),
      );
      expect(stalledResp.status).toBe(200);
      expect(await floodTurnDone).toBe('turn.completed');
      const stalledText = await stalledResp.text();
      expect(contentOf(stalledText) === floodPieces.join('')).toBe(true);
      expect(stalledText).toContain('data: [DONE]');
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('R423-W2 #2 (daemon): share-link navigations suppress owner loopback bootstrap nonce and POST /api/share/redeem sets guest cookie', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r423-share-http-'));
    const webDist = join(dir, 'web-dist');
    mkdirSync(webDist, { recursive: true });
    writeFileSync(join(webDist, 'index.html'), '<!doctype html><html><head></head><body>App</body></html>', 'utf8');

    const daemon = await startDaemon({
      port: 0,
      dataDir: dir,
      dbPath: ':memory:',
      writeDiscoveryFile: false,
      webDistDir: webDist,
      managedPolicy: null,
      ownRequestsAreUsers: true,
    });

    try {
      // Normal loopback document navigation gets gv-local-bootstrap
      const normalHtml = await (await fetch(`${daemon.url}/`, {
        headers: { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' },
      })).text();
      expect(normalHtml).toContain('gv-local-bootstrap');
      // The same page load handed on by the page's service worker gets it, and so does the open page itself, which signs in
      // again with it after a restart. A script of another page doesn't.
      const viaWorkerHtml = await (await fetch(`${daemon.url}/`, {
        headers: { 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'navigate' },
      })).text();
      expect(viaWorkerHtml).toContain('gv-local-bootstrap');
      const ownPageHtml = await (await fetch(`${daemon.url}/`, {
        headers: { 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors', 'sec-fetch-site': 'same-origin' },
      })).text();
      expect(ownPageHtml).toContain('gv-local-bootstrap');
      for (const site of ['cross-site', 'same-site', 'none', undefined]) {
        const scriptHtml = await (await fetch(`${daemon.url}/`, {
          headers: { 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors', ...(site ? { 'sec-fetch-site': site } : {}) },
        })).text();
        expect(scriptHtml).not.toContain('gv-local-bootstrap');
      }

      // Pages opened with a link to a chat must NOT get the owner's loopback bootstrap
      const queryShareHtml = await (await fetch(`${daemon.url}/?share=tok_demo`, {
        headers: { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' },
      })).text();
      expect(queryShareHtml).not.toContain('gv-local-bootstrap');

      // From any other address the browser goes to the page, which finds its files next to itself, below the path of a proxy too
      for (const [asked, goal] of [
        ['/share/tok_demo', '../#/share/tok_demo'],
        ['/share/tok_demo/?a=1', '../../?a=1#/share/tok_demo'],
        ['/chat', './'],
      ] as const) {
        const elsewhere = await fetch(`${daemon.url}${asked}`, { redirect: 'manual' });
        expect([elsewhere.status, elsewhere.headers.get('location')]).toEqual([302, goal]);
      }

      // Create and redeem a guest share link via JSON POST /api/share/redeem
      const proj = daemon.engine.upsertProject({ name: 'ShareProj', path: dir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Shared Session', driverId: 'native' });
      const created = await callRpc<{ token: string; link: { id: string } }>(
        daemon.url,
        daemon.token,
        'share.create',
        { sessionId: sess.id, role: 'view', ttlMs: 300_000 },
      );
      expect(created.ok).toBe(true);
      expect(created.result?.token).toBeTruthy();

      const redeemResp = await fetch(`${daemon.url}/api/share/redeem`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: daemon.url,
        },
        body: JSON.stringify({ token: created.result!.token, includeTicket: true }),
      });
      expect(redeemResp.status).toBe(200);
      expect(redeemResp.headers.get('set-cookie') ?? '').toContain('gv_share=');
      const redeemBody = (await redeemResp.json()) as {
        readonly ok: boolean;
        readonly principalKind: string;
        readonly sessionId: string;
        readonly role: string;
      };
      expect(redeemBody.ok).toBe(true);
      expect(redeemBody.principalKind).toBe('guest');
      expect(redeemBody.sessionId).toBe(sess.id);
      expect(redeemBody.role).toBe('view');
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
