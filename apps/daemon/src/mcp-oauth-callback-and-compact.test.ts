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
});
