import { describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { defineModule, type SessionRecord } from '@goodvibes/contracts';
import { GoodVibesClient } from '@goodvibes/client-runtime';
import type { AgentDriver } from '@goodvibes/driver-core';
import { bindDualStackLoopbackCallbackServer, startDaemon } from './server.ts';

describe('daemon + client-runtime end-to-end WebSocket sync', () => {
  test('streams deltas, shows queued follow-ups live, enforces bearer auth, and toggles opt-in modules', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'gv-daemon-'));
    let releaseFirstTurn!: () => void;
    const firstTurnGate = new Promise<void>((r) => { releaseFirstTurn = r; });
    let turnNum = 0;

    const fakeNative: AgentDriver = {
      id: 'native',
      displayName: 'GoodVibes Native',
      capabilities: { streaming: true, tools: true, steer: true, rollback: true, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'GoodVibes Native', installed: true, authenticated: true, models: ['openai/gpt-4.1'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt, cb) {
            turnNum += 1;
            cb.onToolCall({ callId: `c${turnNum}`, toolName: 'read', status: 'running', label: 'Reading README.md', startedAt: Date.now() });
            cb.onDelta(`Echo(${turnNum}): `);
            if (turnNum === 1) await firstTurnGate;
            cb.onDelta(prompt);
            cb.onToolResult(`c${turnNum}`, 'done', 'README.md');
            return { content: `Echo(${turnNum}): ${prompt}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const optInDemo = {
      manifest: {
        id: 'mod-demo',
        name: 'Demo Opt-In',
        version: '4.0.0',
        kind: 'tool-pack' as const,
        description: 'Demo module for live enable/disable',
        capabilities: ['demo.ping'],
      },
      create: () => defineModule({
        manifest: optInDemo.manifest,
        setup(ctx) {
          ctx.registerRpc({
            method: 'demo.ping',
            riskClass: 'read',
            description: 'Ping',
            inputSchema: z.object({}).optional(),
            handler: async () => ({ pong: true }),
          });
        },
      }),
    };

    const daemon = await startDaemon({
      port: 0,
      dataDir,
      customDrivers: [fakeNative],
      optInCatalog: [optInDemo],
    });

    try {
      // Unauthenticated WS upgrade is refused
      const unauth = await fetch(`${daemon.url}/api/rpc`, { method: 'POST', body: '{}' });
      expect(unauth.status).toBe(401);

      const client = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
      await client.connect();

      const proj = await client.call<{ id: string }>('project.upsert', { name: 'demo', path: dataDir });
      const sess = await client.call<SessionRecord>('session.create', { projectId: proj.id, title: 'Live Test' });

      // Wait for turn 1 delta, then enqueue turn 2 while turn 1 is still running
      let resolveTurn2Done!: () => void;
      const turn2Done = new Promise<void>((r) => { resolveTurn2Done = r; });
      let resolveQueuedVisible!: () => void;
      const queuedVisible = new Promise<void>((r) => { resolveQueuedVisible = r; });
      let completedTurns = 0;

      client.subscribeEvents((env) => {
        if (env.event.type === 'queue.enqueued') resolveQueuedVisible();
        if (env.event.type === 'turn.completed') {
          completedTurns += 1;
          if (completedTurns === 2) resolveTurn2Done();
        }
      });

      await client.call('turn.send', { sessionId: sess.id, content: 'first prompt' });
      await client.call('turn.send', { sessionId: sess.id, content: 'queued follow-up' });
      await queuedVisible;

      // Queued follow-up MUST be immediately visible in client state before turn 1 finishes!
      expect(client.getState().queuedBySession[sess.id]?.[0]?.content).toBe('queued follow-up');

      // Release turn 1 -> turn 2 drains automatically
      releaseFirstTurn();
      await turn2Done;

      const msgs = client.getState().messagesBySession[sess.id] ?? [];
      expect(msgs.some((m) => m.content === 'Echo(1): first prompt')).toBe(true);
      expect(msgs.some((m) => m.content === 'Echo(2): queued follow-up')).toBe(true);
      expect(msgs.some((m) => m.tools?.[0]?.label === 'Reading README.md')).toBe(true);

      // Background services (like daemon heartbeat) are hidden by default in fleet.list
      const fleetRes = await client.call<{ nodes: Array<{ id: string; isBackgroundService: boolean }> }>('fleet.list', {});
      expect(fleetRes.nodes.some((n) => n.isBackgroundService)).toBe(false);
      const fleetAll = await client.call<{ nodes: Array<{ id: string; isBackgroundService: boolean }> }>('fleet.list', { includeBackground: true });
      expect(fleetAll.nodes.some((n) => n.id === 'svc_daemon_heartbeat')).toBe(true);

      // Opt-in module live toggle
      await client.call('modules.setEnabled', { moduleId: 'mod-demo', enabled: true });
      const pong = await client.call<{ pong: boolean }>('demo.ping', {});
      expect(pong.pong).toBe(true);
      await client.call('modules.setEnabled', { moduleId: 'mod-demo', enabled: false });
      await expect(client.call('demo.ping', {})).rejects.toThrow(/The module "Demo Opt-In" is switched off/);

      // Remote-access pairing HTTP redeem + paired device token auth
      await client.call('modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true });
      const offer = await client.call<{ code: string }>('remote.createPairingCode', { scopes: ['session:read', 'session:write'] });
      const redeemResp = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: offer.code, deviceName: 'Phone', principalId: 'owner' }),
      });
      expect(redeemResp.status).toBe(200);
      const redeemed = (await redeemResp.json()) as { ok: boolean; bearerToken: string; device: { id: string } };
      expect(redeemed.ok).toBe(true);
      expect(redeemed.bearerToken.startsWith('gvdev_')).toBe(true);
      const authedRpc = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${redeemed.bearerToken}` },
        body: JSON.stringify({ method: 'shell.snapshot', params: {} }),
      });
      expect(authedRpc.status).toBe(200);
      // Paired device without `admin` scope MUST be rejected with 403 on admin RPCs
      const blockedAdmin = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${redeemed.bearerToken}` },
        body: JSON.stringify({ method: 'permissions.setMode', params: { mode: 'yolo' } }),
      });
      expect(blockedAdmin.status).toBe(403);
      // Paired device with only ['session:read', 'session:write'] MUST be rejected with 403 on exec and network RPCs
      const blockedExec = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${redeemed.bearerToken}` },
        body: JSON.stringify({ method: 'pty.create', params: { cwd: dataDir } }),
      });
      expect(blockedExec.status).toBe(403);
      const blockedNet = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${redeemed.bearerToken}` },
        body: JSON.stringify({ method: 'remote.dispatchPush', params: { deviceId: redeemed.device.id, title: 'hi', body: 'test' } }),
      });
      expect(blockedNet.status).toBe(403);

      // Write-only paired device cannot read shell.snapshot via HTTP or WS subscribe
      const writeOnlyOffer = await client.call<{ code: string }>('remote.createPairingCode', { scopes: ['session:write'] });
      const writeOnlyRedeem = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: writeOnlyOffer.code, deviceName: 'WriteOnly', principalId: 'owner' }),
      });
      const writeOnly = (await writeOnlyRedeem.json()) as { bearerToken: string; device: { id: string } };
      const blockedRead = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${writeOnly.bearerToken}` },
        body: JSON.stringify({ method: 'shell.snapshot', params: {} }),
      });
      expect(blockedRead.status).toBe(403);

      // Revoking device immediately invalidates bearer token
      await client.call('remote.revokeDevice', { deviceId: redeemed.device.id });
      const afterRevoke = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${redeemed.bearerToken}` },
        body: JSON.stringify({ method: 'shell.snapshot', params: {} }),
      });
      expect(afterRevoke.status).toBe(401);

      client.disconnect();
    } finally {
      await daemon.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('daemon expands @file mentions, supplies default workspace system prompt, preserves partial content on turn.failed, and blocks live antigravity routing', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'gv-daemon-m17-'));
    const wsDir = mkdtempSync(join(tmpdir(), 'gv-ws-m17-'));
    let capturedSystemPrompt = '';
    let capturedPrompt = '';
    const m17Driver: AgentDriver = {
      id: 'native',
      displayName: 'GoodVibes Native',
      capabilities: { streaming: true, tools: true, steer: true, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'GoodVibes Native', installed: true, authenticated: true, models: ['stub'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        capturedSystemPrompt = opts.systemPrompt ?? '';
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt, cb) {
            capturedPrompt = prompt;
            if (prompt.includes('TRIGGER_PARTIAL_FAIL')) {
              cb.onDelta('Partial answer before crash.');
              throw new Error('Upstream HTTP 500');
            }
            cb.onDelta('OK');
            return { content: 'OK', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };
    const daemon = await startDaemon({
      port: 0,
      dataDir,
      writeDiscoveryFile: false,
      customDrivers: [m17Driver],
    });
    try {
      writeFileSync(join(wsDir, 'notes.txt'), 'secret-workspace-fact-123', 'utf8');
      const client = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token });
      await client.connect();
      const proj = await client.call<{ id: string }>('project.upsert', { name: 'm17', path: wsDir });
      const sess = await client.call<{ id: string }>('session.create', { projectId: proj.id, title: 'M17 Test' });

      // 1. Daemon-side @file expansion + default workspace system prompt
      const done1 = new Promise<void>((res) => {
        const unsub = client.subscribeEvents((env) => {
          if (env.sessionId === sess.id && env.event.type === 'turn.completed') { unsub(); res(); }
        });
      });
      await client.call('turn.send', { sessionId: sess.id, content: 'Please inspect @notes.txt' });
      await done1;
      expect(capturedSystemPrompt).toContain(`Workspace root: ${wsDir}`);
      expect(capturedPrompt).toContain('<file path="notes.txt">');
      expect(capturedPrompt).toContain('secret-workspace-fact-123');

      // 2. Mid-turn failure preserves partial streamed content AND appends error message
      const doneFail = new Promise<void>((res) => {
        const unsub = client.subscribeEvents((env) => {
          if (env.sessionId === sess.id && env.event.type === 'turn.failed') { unsub(); res(); }
        });
      });
      await client.call('turn.send', { sessionId: sess.id, content: 'TRIGGER_PARTIAL_FAIL' });
      await doneFail;
      const detail = await client.call<{ messages: Array<{ role: string; content: string; deliveryState: string }> }>('session.detail', { sessionId: sess.id });
      const failedMsg = detail.messages.findLast((m) => m.role === 'assistant');
      expect(failedMsg?.deliveryState).toBe('failed');
      expect(failedMsg?.content).toContain('Partial answer before crash.');
      expect(failedMsg?.content).toContain('Upstream HTTP 500');

      // 3. Antigravity routing allowed for default & google provider, while incompatible provider families stay blocked
      const setAgyDefault = await client.call<{ defaultDriver: string }>('drivers.setDefault', { driverId: 'antigravity' });
      expect(setAgyDefault.defaultDriver).toBe('antigravity');
      const setAgyGoogle = await client.call<{ providerDrivers: Record<string, string> }>('drivers.setProvider', { provider: 'google', driverId: 'antigravity' });
      expect(setAgyGoogle.providerDrivers['google']).toBe('antigravity');
      await expect(client.call('drivers.setProvider', { provider: 'anthropic', driverId: 'antigravity' })).rejects.toThrow(/can't use the models of/);
      await client.call('drivers.setDefault', { driverId: 'native' });

      client.disconnect();
    } finally {
      await daemon.stop();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test('boots with active System One / Jev decision evaluator from persisted decision.baseUrl without TDZ failure', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'gv-daemon-jev-boot-'));
    const wsDir = mkdtempSync(join(tmpdir(), 'gv-daemon-jev-ws-'));
    let jevCalls = 0;
    const mockJevServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        jevCalls += 1;
        const body = (await req.json()) as {
          model?: string;
          questions?: Record<string, { type?: string; criteria?: Record<string, unknown> }>;
        };
        const answers: Record<string, unknown> = {};
        for (const [key, q] of Object.entries(body.questions ?? {})) {
          if (q?.type === 'choice' && q.criteria) {
            const opts = Object.keys(q.criteria);
            const chosen = opts.includes('shell') ? 'shell' : opts[0]!;
            const probs: Record<string, number> = {};
            const rest = opts.length > 1 ? 0.04 / (opts.length - 1) : 0;
            for (const o of opts) probs[o] = o === chosen ? 0.96 : rest;
            answers[key] = { type: 'choice', choice: chosen, confidence: 0.96, probabilities: probs };
          } else if (key === 'safe' || key.endsWith('__workspace_dev')) {
            answers[key] = { type: 'noul', noul: 0.96 };
          } else {
            answers[key] = { type: 'noul', noul: 0.02 };
          }
        }
        return Response.json({
          model: body.model ?? 'jev-latest',
          answers,
          usage: { input_tokens: 10, output_tokens: 2 },
        });
      },
    });
    try {
      // First boot: persist decision.baseUrl and stop
      const d1 = await startDaemon({ port: 0, dataDir, writeDiscoveryFile: false });
      try {
        d1.sink.setSetting('decision.baseUrl', `http://127.0.0.1:${mockJevServer.port}`);
        d1.sink.setSetting('permissions.mode', 'jev-decides');
      } finally {
        await d1.stop();
      }

      // Second boot: verify startDaemon builds the live Jev evaluator at startup
      const approvalDriver: AgentDriver = {
        id: 'native',
        displayName: 'GoodVibes Native',
        capabilities: { streaming: true, tools: true, steer: true, rollback: false, usageProbe: false },
        async probeStatus() {
          return { id: 'native', displayName: 'GoodVibes Native', installed: true, authenticated: true, models: ['stub'], capabilities: this.capabilities };
        },
        async startSession(opts) {
          return {
            driverId: 'native',
            sessionId: opts.sessionId,
            async sendTurn(_prompt, cb) {
              const allowed = await cb.onApproval({
                callId: 'c_jev_boot',
                toolName: 'exec',
                riskClass: 'exec',
                summary: 'Run bun test',
                command: 'bun run test',
              });
              return { content: `jev-allowed=${allowed}`, cancelled: false };
            },
            async interrupt() {},
            async stop() {},
          };
        },
      };

      const d2 = await startDaemon({
        port: 0,
        dataDir,
        writeDiscoveryFile: false,
        customDrivers: [approvalDriver],
      });
      try {
        const client = new GoodVibesClient({ wsUrl: d2.wsUrl, token: d2.token });
        await client.connect();
        try {
          const proj = await client.call<{ id: string }>('project.upsert', { name: 'jev-boot', path: wsDir });
          const sess = await client.call<{ id: string }>('session.create', { projectId: proj.id, title: 'Jev Boot' });
          const done = new Promise<string>((resolveDone) => {
            const unsub = client.subscribeEvents((env) => {
              if (env.sessionId === sess.id && env.event.type === 'turn.completed') {
                unsub();
                resolveDone(env.event.content);
              }
            });
          });
          await client.call('turn.send', { sessionId: sess.id, content: 'test jev on boot' });
          const out = await done;
          expect(jevCalls).toBeGreaterThanOrEqual(1);
          expect(out).toBe('jev-allowed=true');
        } finally {
          client.disconnect();
        }
      } finally {
        await d2.stop();
      }
    } finally {
      mockJevServer.stop(true);
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test('cookie-bound ws-tickets revoke on logout, Bearer-only logout checks Origin, CSP allows https images, and conflicting session overrides fail', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'gv-daemon-ar6-'));
    const webDistDir = mkdtempSync(join(tmpdir(), 'gv-web-ar6-'));
    writeFileSync(join(webDistDir, 'index.html'), '<!doctype html><html><head><title>Test</title></head><body>OK</body></html>');
    const daemon = await startDaemon({
      port: 0,
      dataDir,
      webDistDir,
      writeDiscoveryFile: false,
      ownRequestsAreUsers: true,
    });
    try {
      // 1. CSP allows https: click-to-load images and blocks object-src
      const sessRes = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, Origin: daemon.url },
      });
      expect(sessRes.status).toBe(200);
      const csp = sessRes.headers.get('content-security-policy') ?? '';
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("img-src 'self' data: blob: https:");
      const cookie1 = (sessRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

      // 2. Pre-upgrade revocation: cookie-minted ws-ticket cannot be redeemed after POST /api/logout
      const t1Res = await fetch(`${daemon.url}/api/ws-ticket`, {
        method: 'POST',
        headers: { Cookie: cookie1, Origin: daemon.url },
      });
      const t1Body = await t1Res.json() as { ticket: string };
      const logout1 = await fetch(`${daemon.url}/api/logout`, {
        method: 'POST',
        headers: { Cookie: cookie1, Origin: daemon.url },
      });
      expect(logout1.status).toBe(200);
      const lateUpgrade = await fetch(`${daemon.url}/ws`, {
        headers: {
          Origin: daemon.url,
          'Sec-WebSocket-Protocol': `goodvibes-v4, gv-ticket.${t1Body.ticket}`,
        },
      });
      expect(lateUpgrade.status).toBe(401);

      // 3. Post-upgrade revocation: live WS upgraded via cookie-minted ticket closes on POST /api/logout
      const sess2Res = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, Origin: daemon.url },
      });
      const cookie2 = (sess2Res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      const t2Res = await fetch(`${daemon.url}/api/ws-ticket`, {
        method: 'POST',
        headers: { Cookie: cookie2, Origin: daemon.url },
      });
      const t2Body = await t2Res.json() as { ticket: string };
      const ws2 = new (WebSocket as unknown as new (url: string, opts?: { protocols?: string[]; headers?: Record<string, string> }) => WebSocket)(
        daemon.wsUrl,
        {
          protocols: ['goodvibes-v4', `gv-ticket.${t2Body.ticket}`],
          headers: { Origin: daemon.url },
        },
      );
      await new Promise<void>((resolve, reject) => {
        ws2.addEventListener('open', () => resolve(), { once: true });
        ws2.addEventListener('error', () => reject(new Error('WS ticket open failed')), { once: true });
      });
      const ws2Closed = new Promise<void>((resolve) => {
        ws2.addEventListener('close', () => resolve(), { once: true });
      });
      const logout2 = await fetch(`${daemon.url}/api/logout`, {
        method: 'POST',
        headers: { Cookie: cookie2, Origin: daemon.url },
      });
      expect(logout2.status).toBe(200);
      await ws2Closed;

      // 4. Bearer-only POST /api/logout rejects disallowed Origin with 403
      const badLogout = await fetch(`${daemon.url}/api/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, Origin: 'https://evil.example' },
      });
      expect(badLogout.status).toBe(403);

      // 5. D-R5 #9: session.setOverrides rejects conflicting (permissionMode, autonomyLevel) pair
      const proj = daemon.engine.upsertProject({ name: 'ov-check', path: dataDir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Override Check' });
      const conflictRes = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.token}` },
        body: JSON.stringify({
          method: 'session.setOverrides',
          params: { sessionId: sess.id, permissionMode: 'plan', autonomyLevel: 'yolo' },
        }),
      });
      const conflictBody = await conflictRes.json() as { ok: boolean; error?: string | { message?: string }; message?: string };
      expect(conflictBody.ok).toBe(false);

      // 6. Local loopback same-origin browser bootstrap requires per-boot nonce from loopback HTML + Fetch Metadata headers on supported OSes (Linux, macOS, Windows) and fails closed on unsupported hosts
      const indexRes = await fetch(`${daemon.url}/`, {
        headers: { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate' },
      });
      expect(indexRes.status).toBe(200);
      const indexHtml = await indexRes.text();
      const nonceMatch = /<meta\s+name="gv-local-bootstrap"\s+content="([^"]+)">/i.exec(indexHtml);
      const supportsNativeLoopbackOwner =
        process.platform === 'linux' || process.platform === 'darwin' || process.platform === 'win32';
      if (supportsNativeLoopbackOwner) {
        expect(indexRes.headers.get('cache-control')).toBe('no-store');
        expect(nonceMatch?.[1]).toBeTruthy();
        const bootstrapNonce = nonceMatch![1]!;

        // Missing bootstrap nonce or wrong Fetch Metadata MUST fail closed with 403
        const noNonceLocal = await fetch(`${daemon.url}/api/local-session`, {
          method: 'POST',
          headers: {
            Origin: daemon.url,
            'Sec-Fetch-Site': 'same-origin',
            'Sec-Fetch-Mode': 'cors',
            'Sec-Fetch-Dest': 'empty',
            'Content-Type': 'application/json',
          },
          body: '{}',
        });
        expect(noNonceLocal.status).toBe(403);

        const badModeLocal = await fetch(`${daemon.url}/api/local-session`, {
          method: 'POST',
          headers: {
            Origin: daemon.url,
            'Sec-Fetch-Site': 'same-origin',
            'Sec-Fetch-Mode': 'no-cors',
            'Sec-Fetch-Dest': 'empty',
            'X-GoodVibes-Local-Bootstrap': bootstrapNonce,
            'Content-Type': 'application/json',
          },
          body: '{}',
        });
        expect(badModeLocal.status).toBe(403);

        const localOk = await fetch(`${daemon.url}/api/local-session`, {
          method: 'POST',
          headers: {
            Origin: daemon.url,
            'Sec-Fetch-Site': 'same-origin',
            'Sec-Fetch-Mode': 'cors',
            'Sec-Fetch-Dest': 'empty',
            'X-GoodVibes-Local-Bootstrap': bootstrapNonce,
            'Content-Type': 'application/json',
          },
          body: '{}',
        });
        expect(localOk.status).toBe(200);
        const localCookie = (localOk.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
        expect(localCookie).toContain('gv_session=');
        const localTicket = await fetch(`${daemon.url}/api/ws-ticket`, {
          method: 'POST',
          headers: { Cookie: localCookie, Origin: daemon.url },
        });
        expect(localTicket.status).toBe(200);

        // Cross-site Origin, missing Sec-Fetch-Site, or forwarded proxy header MUST fail closed with 403
        const badOriginLocal = await fetch(`${daemon.url}/api/local-session`, {
          method: 'POST',
          headers: {
            Origin: 'https://evil.example',
            'Sec-Fetch-Site': 'cross-site',
            'Sec-Fetch-Mode': 'cors',
            'Sec-Fetch-Dest': 'empty',
            'X-GoodVibes-Local-Bootstrap': bootstrapNonce,
            'Content-Type': 'application/json',
          },
          body: '{}',
        });
        expect(badOriginLocal.status).toBe(403);
        const badFetchSite = await fetch(`${daemon.url}/api/local-session`, {
          method: 'POST',
          headers: {
            Origin: daemon.url,
            'Sec-Fetch-Site': 'cross-site',
            'Sec-Fetch-Mode': 'cors',
            'Sec-Fetch-Dest': 'empty',
            'X-GoodVibes-Local-Bootstrap': bootstrapNonce,
            'Content-Type': 'application/json',
          },
          body: '{}',
        });
        expect(badFetchSite.status).toBe(403);
        const proxiedLocal = await fetch(`${daemon.url}/api/local-session`, {
          method: 'POST',
          headers: {
            Origin: daemon.url,
            'Sec-Fetch-Site': 'same-origin',
            'Sec-Fetch-Mode': 'cors',
            'Sec-Fetch-Dest': 'empty',
            'X-GoodVibes-Local-Bootstrap': bootstrapNonce,
            'Content-Type': 'application/json',
            'X-Forwarded-For': '203.0.113.42',
          },
          body: '{}',
        });
        expect(proxiedLocal.status).toBe(403);
      } else {
        expect(nonceMatch).toBeNull();
      }
    } finally {
      await daemon.stop();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(webDistDir, { recursive: true, force: true });
    }
  });

  test('an open connection is closed at the end, so that nobody gets the ended service on it while its process stays', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'gv-daemon-end-'));
    const daemon = await startDaemon({ port: 0, dataDir, writeDiscoveryFile: false });
    const connection = connect(Number(new URL(daemon.url).port), '127.0.0.1').on('error', () => {});
    const ask = (): Promise<string> => {
      connection.write('GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
      return once(connection, 'data').then(([answer]) => String(answer).slice(0, 12));
    };
    try {
      const closed = once(connection, 'close').then(() => 'closed');
      expect(await ask()).toBe('HTTP/1.1 200');
      await daemon.stop();
      expect(await Promise.race([closed, ask()])).toBe('closed');
    } finally {
      connection.destroy();
      await daemon.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('bindDualStackLoopbackCallbackServer serves OAuth callback on BOTH 127.0.0.1 and [::1] and flushes HTTP 200 cleanly on graceful stop (zero ECONNRESET / ECONNREFUSED)', async () => {
    let stopRef: ((graceful: boolean) => void) | undefined;
    const bound = bindDualStackLoopbackCallbackServer(0, (req) => {
      const url = new URL(req.url);
      if (url.pathname !== '/auth/callback') {
        return new Response('Not found', { status: 404, headers: { connection: 'close' } });
      }
      if (url.searchParams.get('finish') === '1') {
        stopRef?.(true);
      }
      return new Response('<h2>Signed in to GoodVibes</h2>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', connection: 'close' },
      });
    });
    stopRef = bound.stop;
    try {
      expect(bound.servers.length).toBeGreaterThanOrEqual(1);
      expect(bound.boundPort).toBeGreaterThan(0);

      // IPv4 callback succeeds cleanly
      const r4 = await fetch(`http://127.0.0.1:${bound.boundPort}/auth/callback?code=v4`);
      expect(r4.status).toBe(200);
      expect(await r4.text()).toContain('Signed in to GoodVibes');

      // IPv6 callback (when ::1 bound) ALSO succeeds AND graceful stop MUST flush HTTP 200 without ECONNRESET!
      if (bound.servers.length >= 2) {
        const r6 = await fetch(`http://[::1]:${bound.boundPort}/auth/callback?code=v6&finish=1`);
        expect(r6.status).toBe(200);
        expect(await r6.text()).toContain('Signed in to GoodVibes');
      } else {
        const r4Finish = await fetch(`http://127.0.0.1:${bound.boundPort}/auth/callback?code=v4&finish=1`);
        expect(r4Finish.status).toBe(200);
        expect(await r4Finish.text()).toContain('Signed in to GoodVibes');
      }
    } finally {
      bound.stop(false);
    }
  });

  test('a conversation keeps what is set for its model, takes it to another model, and a message goes out without what the program refuses', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'gv-model-options-'));
    const thinking = { id: 'thinking', name: 'Thinking', kind: 'choice' as const, choices: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], default: 'low' };
    const speed = (fast: string) => ({
      id: 'speed', name: 'Speed', kind: 'choice' as const, choices: [{ id: 'default', name: 'Standard' }, { id: fast, name: 'Fast', isFast: true }], default: 'default',
    });
    const sent: unknown[] = [];
    let set: unknown;
    let isRefusing = false;
    const capabilities = { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false };
    const codex: AgentDriver = {
      id: 'codex',
      displayName: 'Codex',
      capabilities,
      async probeStatus() {
        return { id: 'codex', displayName: 'Codex', installed: true, authenticated: true, models: [], capabilities };
      },
      async probeModels() {
        return { models: [
          { id: 'big', displayName: 'Big', options: [thinking, speed('priority')] },
          { id: 'next', displayName: 'Next', options: [thinking, speed('fast')] },
          { id: 'plain', displayName: 'Plain', options: [thinking] },
        ] };
      },
      async startSession(opts) {
        let model = opts.model;
        set = { reasoningEffort: opts.reasoningEffort, options: opts.options ?? [] };
        return {
          driverId: 'codex',
          sessionId: opts.sessionId,
          async setModel(next, chosen) { model = next; set = chosen; },
          async setOptions(chosen) { set = chosen; },
          async sendTurn(_prompt, { onOptionsRefused }) {
            sent.push([model, set]);
            if (isRefusing) onOptionsRefused?.([{ id: 'speed', value: 'priority' }]);
            return { content: 'ok', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };
    const daemon = await startDaemon({ dataDir, port: 0, host: '127.0.0.1', customDrivers: [codex] });
    const client = new GoodVibesClient({ httpBaseUrl: daemon.url, wsUrl: daemon.wsUrl, token: daemon.token });
    try {
      await client.connect();
      const project = daemon.engine.upsertProject({ name: 'options', path: dataDir });
      await client.call('drivers.models', { driverId: 'codex' });
      const create = async (): Promise<SessionRecord> =>
        await client.call('session.create', { projectId: project.id, title: 'Options', driverId: 'codex', model: 'big' }) as SessionRecord;
      const { id: sessionId } = await create();
      const update = async (change: Record<string, unknown>): Promise<SessionRecord & { readonly notice?: string }> =>
        await client.call('session.update', { sessionId, ...change }) as SessionRecord;
      const send = async (): Promise<void> => {
        const isDone = new Promise<void>((resolve) => {
          const stop = daemon.sink.subscribe(({ event }) => {
            if (event.type !== 'turn.completed') return;
            stop();
            resolve();
          });
        });
        await client.call('turn.send', { sessionId, content: 'go' });
        await isDone;
      };
      const notes = (): string[] => daemon.sink.listMessages(sessionId)
        .flatMap(({ tools }) => (tools ?? []).filter(({ toolName }) => toolName === 'sandbox_warning').map(({ label }) => label));

      await update({ options: [{ id: 'thinking', value: 'high' }, { id: 'speed', value: 'priority' }] });
      await send();
      expect(sent.at(-1)).toEqual(['big', { reasoningEffort: 'high', options: [{ id: 'speed', value: 'priority' }] }]);
      await expect(update({ options: [{ id: 'speed', value: 'warp' }] })).rejects.toThrow('Big does not have Speed warp');

      // Fast stays fast, whatever the next model calls it.
      expect((await update({ model: 'next' })).notice).toBeUndefined();
      await send();
      expect(sent.at(-1)).toEqual(['next', { reasoningEffort: 'high', options: [{ id: 'speed', value: 'fast' }] }]);
      expect((await update({ model: 'plain' })).notice).toBe('Plain does not have Speed Fast, so that choice no longer counts.');

      // The first model still has what was set for it, and a new conversation begins with that.
      await update({ model: 'big' });
      expect((await create()).options).toEqual([{ id: 'thinking', value: 'high' }, { id: 'speed', value: 'priority' }]);
      isRefusing = true;
      await send();
      await send();
      expect(notes()).toEqual(['Big did not take Speed Fast, so that choice no longer counts.']);
      expect(sent.at(-1)).toEqual(['big', { reasoningEffort: 'high', options: [] }]);
      expect((await create()).options).toEqual([{ id: 'thinking', value: 'high' }]);
    } finally {
      client.disconnect();
      await daemon.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('the default program and the model kept for each program apply to new sessions, also after a restart', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'gv-model-persist-'));
    let daemon1 = await startDaemon({ dataDir, port: 0, host: '127.0.0.1' });
    try {
      const proj = daemon1.engine.upsertProject({ name: 'persist-proj', path: dataDir });
      for (const [key, value] of [['model.default', 'anthropic/claude-sonnet-4-6'], ['drivers.codex.model', 'gpt-6.2-sol']]) {
        const setModelRes = await fetch(`${daemon1.url}/api/rpc`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon1.token}` },
          body: JSON.stringify({ method: 'settings.set', params: { key, value } }),
        });
        expect(((await setModelRes.json()) as { ok: boolean }).ok).toBe(true);
      }
      const setDrvRes = await fetch(`${daemon1.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon1.token}` },
        body: JSON.stringify({ method: 'settings.set', params: { key: 'drivers.default', value: 'codex' } }),
      });
      expect(((await setDrvRes.json()) as { ok: boolean }).ok).toBe(true);

      // New session without explicit model/driver inherits persisted defaults
      const s1Res = await fetch(`${daemon1.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon1.token}` },
        body: JSON.stringify({ method: 'session.create', params: { projectId: proj.id, title: 'Inherited' } }),
      });
      const s1 = ((await s1Res.json()) as { result: SessionRecord }).result;
      expect(s1.model).toBe('gpt-6.2-sol');
      expect(s1.driverId).toBe('codex');

      // GoodVibes' own agent keeps its own default
      const s2Res = await fetch(`${daemon1.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon1.token}` },
        body: JSON.stringify({ method: 'session.create', params: { projectId: proj.id, title: 'Own agent', driverId: 'native' } }),
      });
      const s2 = ((await s2Res.json()) as { result: SessionRecord }).result;
      expect(s2.model).toBe('anthropic/claude-sonnet-4-6');
      expect(s2.driverId).toBe('native');

      // Full daemon restart against the same SQLite dataDir preserves defaults!
      await daemon1.stop();
      daemon1 = await startDaemon({ dataDir, port: 0, host: '127.0.0.1' });
      const s3Res = await fetch(`${daemon1.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon1.token}` },
        body: JSON.stringify({ method: 'session.create', params: { projectId: proj.id, title: 'After Restart' } }),
      });
      const s3 = ((await s3Res.json()) as { result: SessionRecord }).result;
      expect(s3.model).toBe('gpt-6.2-sol');
      expect(s3.driverId).toBe('codex');

      // Without a model of its own the program runs its default, never GoodVibes' one
      await fetch(`${daemon1.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon1.token}` },
        body: JSON.stringify({ method: 'settings.set', params: { key: 'drivers.codex.model', value: null } }),
      });
      const s4Res = await fetch(`${daemon1.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon1.token}` },
        body: JSON.stringify({ method: 'session.create', params: { projectId: proj.id, title: 'Cleared Default' } }),
      });
      const s4 = ((await s4Res.json()) as { result: SessionRecord }).result;
      expect(s4.model).toBeUndefined();
    } finally {
      await daemon1.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
