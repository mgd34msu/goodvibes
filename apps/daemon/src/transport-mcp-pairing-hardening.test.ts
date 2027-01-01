import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  parseRelayPairingPayload,
  redeemPairingCodeOverRelay,
} from '@goodvibes/client-runtime';
import { defineModule } from '@goodvibes/contracts';
import {
  base64UrlDecode,
  connectRelayWebSocket,
  createBunRelayServer,
  decodeRelayPairingPayload,
  RELAY_CODE_HEADER,
  RELAY_VIA_HEADER,
  RelayTunnelClient,
} from '@goodvibes/mod-remote-access';
import { formatDaemonStartupLines, resolveDaemonWebDistDir } from './daemon-cli.ts';
import { startDaemon } from './server.ts';

async function callRpc<T = unknown>(
  baseUrl: string,
  token: string,
  method: string,
  params?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ readonly ok: boolean; readonly result?: T; readonly message?: string; readonly code?: string; readonly status: number }> {
  const resp = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(extraHeaders ?? {}),
    },
    body: JSON.stringify({ method, params }),
  });
  const body = (await resp.json().catch(() => ({}))) as {
    readonly ok?: boolean;
    readonly result?: T;
    readonly message?: string;
    readonly code?: string;
  };
  return {
    ok: body.ok === true,
    ...(body.result !== undefined ? { result: body.result } : {}),
    ...(body.message !== undefined ? { message: body.message } : {}),
    ...(body.code !== undefined ? { code: body.code } : {}),
    status: resp.status,
  };
}

async function mcpPost(
  url: string,
  token: string,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{
  readonly status: number;
  readonly sessionId: string | null;
  readonly json: {
    readonly result?: {
      readonly isError?: boolean;
      readonly content?: ReadonlyArray<{ readonly text?: string }>;
    };
    readonly error?: { readonly code?: number; readonly message?: string };
  };
}> {
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(extraHeaders ?? {}),
    },
    body: JSON.stringify(payload),
  });
  const json = (await resp.json().catch(() => ({}))) as {
    readonly result?: {
      readonly isError?: boolean;
      readonly content?: ReadonlyArray<{ readonly text?: string }>;
    };
    readonly error?: { readonly code?: number; readonly message?: string };
  };
  return {
    status: resp.status,
    sessionId: resp.headers.get('mcp-session-id'),
    json,
  };
}

describe('HTTP /mcp workspace pinning, relayed cold pairing, stdout redaction, web-dist resolution, and device HTTP route scopes', () => {
  test('HTTP /mcp CORS exposes project/workspace headers, fails closed with 0 or >1 projects, pins to registered project for tool/policy/watcher, and rejects rebind or mid-session project deletion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-p2-mcp-pin-'));
    const dataDir = join(dir, 'data');
    const projADir = join(dir, 'project-a');
    const projBDir = join(dir, 'project-b');
    const outsideDir = join(dir, 'outside-unregistered');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(projADir, { recursive: true });
    mkdirSync(projBDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(projADir, 'watched.txt'), 'initial-a\n', 'utf8');
    writeFileSync(join(projBDir, 'note.txt'), 'initial-b\n', 'utf8');
    writeFileSync(join(outsideDir, 'secret.txt'), 'outside-secret\n', 'utf8');

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
    });

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-watchers', enabled: true })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'permissions.mode', value: 'just-vibes' })).ok).toBe(true);

      // 1. CORS OPTIONS preflight includes X-GoodVibes-Project-Id and X-GoodVibes-Workspace
      const optRes = await fetch(`${daemon.url}/mcp`, {
        method: 'OPTIONS',
        headers: {
          Origin: daemon.url,
          'Access-Control-Request-Method': 'POST',
        },
      });
      expect(optRes.status).toBe(204);
      const allowHeaders = optRes.headers.get('access-control-allow-headers') ?? '';
      expect(allowHeaders).toContain('X-GoodVibes-Project-Id');
      expect(allowHeaders).toContain('X-GoodVibes-Workspace');

      const seenWorkspaceRoots: string[] = [];
      daemon.tools.register({
        name: 'probe_workspace_root',
        riskClass: 'read',
        description: 'Returns the tool execution workspaceRoot',
        inputSchema: z.object({}),
        describeActivity: () => ({ label: 'probe workspace root' }),
        execute: async (_input, ctx) => {
          seenWorkspaceRoots.push(ctx.workspaceRoot);
          return { ok: true, output: ctx.workspaceRoot };
        },
      });

      // 2. 0 registered projects: initialize succeeds, tools/call FAILS CLOSED with -32602 (never process.cwd())
      const initZero = await mcpPost(`${daemon.url}/mcp`, daemon.token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'p2', version: '1.0' } },
      });
      expect(initZero.status).toBe(200);
      const sidZero = initZero.sessionId!;
      expect(sidZero).toBeTruthy();

      const callZero = await mcpPost(
        `${daemon.url}/mcp`,
        daemon.token,
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'probe_workspace_root', arguments: {} } },
        { 'Mcp-Session-Id': sidZero },
      );
      expect(callZero.status).toBe(400);
      expect(callZero.json.error?.code).toBe(-32602);
      expect(callZero.json.error?.message).toMatch(/no registered projects/i);
      expect(seenWorkspaceRoots.length).toBe(0);

      // 3. Single registered project fallback pins tool.execute, policy.evaluate, and watchersRegistry.noteOwnWrite
      const projA = daemon.engine.upsertProject({ name: 'Project A', path: projADir });
      expect((await callRpc(daemon.url, daemon.token, 'watchers.register', {
        workspaceRoot: projADir,
        path: 'watched.txt',
        debounceMs: 0,
      })).ok).toBe(true);

      const initSingle = await mcpPost(`${daemon.url}/mcp`, daemon.token, {
        jsonrpc: '2.0',
        id: 3,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'p2', version: '1.0' } },
      });
      expect(initSingle.status).toBe(200);
      const sidSingle = initSingle.sessionId!;

      const callSingle = await mcpPost(
        `${daemon.url}/mcp`,
        daemon.token,
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'probe_workspace_root', arguments: {} } },
        { 'Mcp-Session-Id': sidSingle },
      );
      expect(callSingle.status).toBe(200);
      expect(callSingle.json.result?.isError).toBe(false);
      expect(resolve(callSingle.json.result?.content?.[0]?.text ?? '')).toBe(resolve(projADir));

      // Policy evaluates against pinned projADir (attempt to write outside projADir is denied)
      const escapeWrite = await mcpPost(
        `${daemon.url}/mcp`,
        daemon.token,
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'write', arguments: { path: join(outsideDir, 'escaped.txt'), content: 'nope' } },
        },
        { 'Mcp-Session-Id': sidSingle },
      );
      expect(escapeWrite.status).toBe(200);
      expect(escapeWrite.json.result?.isError).toBe(true);

      // In-project write succeeds and watchersRegistry.noteOwnWrite suppresses external change under projADir (NOT process.cwd())
      const inProjWrite = await mcpPost(
        `${daemon.url}/mcp`,
        daemon.token,
        {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'write', arguments: { path: 'watched.txt', content: 'updated-by-mcp\n' } },
        },
        { 'Mcp-Session-Id': sidSingle },
      );
      expect(inProjWrite.status).toBe(200);
      expect(inProjWrite.json.result?.isError).toBe(false);
      expect(readFileSync(join(projADir, 'watched.txt'), 'utf8')).toBe('updated-by-mcp\n');
      const pollWatchers = await callRpc<{ changes: unknown[] }>(daemon.url, daemon.token, 'watchers.poll', {});
      expect(pollWatchers.ok).toBe(true);
      expect(pollWatchers.result?.changes.length).toBe(0);

      // 4. 2 registered projects: no selector fails closed listing both project IDs; headers & query params select accurately
      const projB = daemon.engine.upsertProject({ name: 'Project B', path: projBDir });

      const initMultiNoSel = await mcpPost(`${daemon.url}/mcp`, daemon.token, {
        jsonrpc: '2.0',
        id: 7,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'p2', version: '1.0' } },
      });
      expect(initMultiNoSel.status).toBe(200);
      const callMultiNoSel = await mcpPost(
        `${daemon.url}/mcp`,
        daemon.token,
        { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'probe_workspace_root', arguments: {} } },
        { 'Mcp-Session-Id': initMultiNoSel.sessionId! },
      );
      expect(callMultiNoSel.status).toBe(400);
      expect(callMultiNoSel.json.error?.code).toBe(-32602);
      expect(callMultiNoSel.json.error?.message).toContain(projA.id);
      expect(callMultiNoSel.json.error?.message).toContain(projB.id);

      // Unregistered workspace selector fails closed with -32602
      const callUnreg = await mcpPost(
        `${daemon.url}/mcp`,
        daemon.token,
        { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'probe_workspace_root', arguments: {} } },
        { 'Mcp-Session-Id': initMultiNoSel.sessionId!, 'X-GoodVibes-Workspace': outsideDir },
      );
      expect(callUnreg.status).toBe(400);
      expect(callUnreg.json.error?.code).toBe(-32602);
      expect(callUnreg.json.error?.message).toMatch(/not a registered project/i);

      // Select project B via X-GoodVibes-Project-Id header at initialize, then invoke tools/call WITHOUT repeating header
      const initProjB = await mcpPost(
        `${daemon.url}/mcp`,
        daemon.token,
        {
          jsonrpc: '2.0',
          id: 10,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'p2', version: '1.0' } },
        },
        { 'X-GoodVibes-Project-Id': projB.id },
      );
      expect(initProjB.status).toBe(200);
      const sidProjB = initProjB.sessionId!;

      const callProjB = await mcpPost(
        `${daemon.url}/mcp`,
        daemon.token,
        { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'probe_workspace_root', arguments: {} } },
        { 'Mcp-Session-Id': sidProjB },
      );
      expect(callProjB.status).toBe(200);
      expect(resolve(callProjB.json.result?.content?.[0]?.text ?? '')).toBe(resolve(projBDir));

      // Attempt mid-session rebind from projB to projA fails closed
      const rebindRes = await mcpPost(
        `${daemon.url}/mcp`,
        daemon.token,
        { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'probe_workspace_root', arguments: {} } },
        { 'Mcp-Session-Id': sidProjB, 'X-GoodVibes-Project-Id': projA.id },
      );
      expect(rebindRes.status).toBe(400);
      expect(rebindRes.json.error?.code).toBe(-32602);
      expect(rebindRes.json.error?.message).toMatch(/pinned/i);

      // Query param `?workspace=` selector also pins properly
      const initQueryWs = await mcpPost(
        `${daemon.url}/mcp?workspace=${encodeURIComponent(projBDir)}`,
        daemon.token,
        {
          jsonrpc: '2.0',
          id: 13,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'p2', version: '1.0' } },
        },
      );
      expect(initQueryWs.status).toBe(200);
      const callQueryWs = await mcpPost(
        `${daemon.url}/mcp`,
        daemon.token,
        { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'probe_workspace_root', arguments: {} } },
        { 'Mcp-Session-Id': initQueryWs.sessionId! },
      );
      expect(callQueryWs.status).toBe(200);
      expect(resolve(callQueryWs.json.result?.content?.[0]?.text ?? '')).toBe(resolve(projBDir));

      // 5. Mid-session project deletion: deleting projB invalidates pinned sidProjB on next tools/call
      const countBeforeDelete = seenWorkspaceRoots.length;
      daemon.sink.db.query('DELETE FROM projects WHERE id = ?').run(projB.id);

      const callAfterDelete = await mcpPost(
        `${daemon.url}/mcp`,
        daemon.token,
        { jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'probe_workspace_root', arguments: {} } },
        { 'Mcp-Session-Id': sidProjB },
      );
      expect(callAfterDelete.status).toBe(400);
      expect(callAfterDelete.json.error?.code).toBe(-32602);
      expect(callAfterDelete.json.error?.message).toMatch(/no longer registered/i);
      expect(seenWorkspaceRoots.length).toBe(countBeforeDelete);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('relayed cold pairing E2EE end-to-end: redeemPairingCodeOverRelay mints token, enforces Origin & pairing-code-only exemption, cascades device revocation to relay code, and isolates relay rate limits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-p2-relayed-pair-'));
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const bunRelay = createBunRelayServer({ hostname: '127.0.0.1', port: 0 });
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      relayAllowLoopback: true,
      managedPolicy: null,
    });

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.relayUrl', value: bunRelay.url })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.relayEnabled', value: true })).ok).toBe(true);
      // Enable WebAuthn step-up for relayed mutations to prove /api/pair/redeem is exempt for active pair_* relay codes!
      daemon.sink.setSetting('remote.requireStepUpForMutations', true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.allowedOrigins',
        value: ['https://app.goodvibes.test'],
      })).ok).toBe(true);

      const ctrl = daemon.getRelayReachability()!;
      expect(await ctrl.waitUntilState('registered')).toBe('registered');

      // 1. Create pairing handoff with relay offer -> mints pairing code + pair_* relay code
      const handoff1 = await callRpc<{ code: string; relayPairing?: string }>(
        daemon.url,
        daemon.token,
        'pairing.handoff.create',
        {
          baseUrl: daemon.url,
          offers: ['relay'],
          relayUrl: 'wss://relay.example.test/ws',
          scopes: ['session:read'],
        },
      );
      expect(handoff1.ok).toBe(true);
      expect(handoff1.result?.relayPairing).toBeTruthy();
      const parsed1 = await parseRelayPairingPayload(handoff1.result!.relayPairing!);
      const localPairing1 = { ...parsed1, relayUrl: bunRelay.url };

      // 2. Disallowed Origin over E2EE relay MUST fail with 403 FORBIDDEN_ORIGIN (does NOT consume pairing code)
      await expect(
        redeemPairingCodeOverRelay({
          pairing: localPairing1,
          pairCode: handoff1.result!.code,
          deviceName: 'Cold Phone Evil Origin',
          principalId: 'cold-user',
          origin: 'https://evil.example.test',
          allowInsecureWs: true,
        }),
      ).rejects.toThrow("GoodVibes doesn't answer pages at this address yet");

      // 3. Allowed Origin cold pairing over E2EE relay succeeds without prior token or passkey!
      const redeemed = await redeemPairingCodeOverRelay({
        pairing: localPairing1,
        pairCode: handoff1.result!.code,
        deviceName: 'Cold Phone Allowed',
        principalId: 'cold-user',
        origin: 'https://app.goodvibes.test',
        allowInsecureWs: true,
      });
      expect(redeemed.bearerToken).toBeTruthy();
      expect(redeemed.deviceId).toMatch(/^dev_/);
      expect(redeemed.scopes).toEqual(['session:read']);

      // 4. Use minted device token + re-bound relay code over E2EE relay for authenticated RPC (`shell.snapshot`)
      const authedWs = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });
      const authedTunnel = new RelayTunnelClient(authedWs, {
        rendezvousId: localPairing1.rendezvousId,
        daemonStaticPub: localPairing1.daemonStaticPub,
        relayCode: localPairing1.relayCode,
      });
      try {
        await authedTunnel.connect();
        const rpcResp = await authedTunnel.request({
          method: 'POST',
          path: '/api/rpc',
          headers: {
            Authorization: `Bearer ${redeemed.bearerToken}`,
            'Content-Type': 'application/json',
            Origin: 'https://app.goodvibes.test',
          },
          body: new TextEncoder().encode(JSON.stringify({ method: 'shell.snapshot', params: {} })),
        });
        expect(rpcResp.status).toBe(200);
        const rpcJson = JSON.parse(new TextDecoder().decode(rpcResp.body)) as { ok?: boolean };
        expect(rpcJson.ok).toBe(true);

        // 5. Now that relayCode is re-bound to `dev_*`, it MUST NOT bypass auth on POST /api/pair/redeem!
        const nonPairingRedeem = await authedTunnel.request({
          method: 'POST',
          path: '/api/pair/redeem',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://app.goodvibes.test',
          },
          body: new TextEncoder().encode(JSON.stringify({
            code: 'FAKE-PAIR-CODE',
            deviceName: 'Sneaky',
            principalId: 'sneaky',
          })),
        });
        expect(nonPairingRedeem.status).toBe(401);
      } finally {
        authedTunnel.close();
      }

      // 6. Revoking the paired device cascades and invalidates the re-bound relay code!
      const revRes = await callRpc<{ revoked: boolean }>(daemon.url, daemon.token, 'remote.revokeDevice', {
        deviceId: redeemed.deviceId,
      });
      expect(revRes.ok).toBe(true);
      expect(revRes.result?.revoked).toBe(true);

      // Direct HTTP request presenting the cascaded-revoked relay code hears that its device was removed, even with owner token
      const revokedDirect = await callRpc(
        daemon.url,
        daemon.token,
        'shell.snapshot',
        {},
        { [RELAY_CODE_HEADER]: localPairing1.relayCode },
      );
      expect(revokedDirect.status).toBe(401);
      expect(revokedDirect.code).toBe('DEVICE_REMOVED');

      // Re-using the revoked relay code to send a request over E2EE relay fails even with owner token!
      const revokedWs = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });
      const revokedTunnel = new RelayTunnelClient(revokedWs, {
        rendezvousId: localPairing1.rendezvousId,
        daemonStaticPub: localPairing1.daemonStaticPub,
        relayCode: localPairing1.relayCode,
      });
      try {
        let tunnelBlocked = false;
        try {
          await revokedTunnel.connect();
          const resp = await revokedTunnel.request({
            method: 'POST',
            path: '/api/rpc',
            headers: {
              Authorization: `Bearer ${daemon.token}`,
              'Content-Type': 'application/json',
              Origin: 'https://app.goodvibes.test',
            },
            body: new TextEncoder().encode(JSON.stringify({ method: 'shell.snapshot', params: {} })),
          });
          if (resp.status === 401 || resp.status === 403) {
            tunnelBlocked = true;
          }
        } catch {
          tunnelBlocked = true;
        }
        expect(tunnelBlocked).toBe(true);
      } finally {
        revokedTunnel.close();
      }

      // 7. Rate-limit isolation: 10 failed attempts on relay code A trip 429 ONLY for relay code A,
      //    NOT for relay code B and NOT for direct local 127.0.0.1 pairing!
      const handoffA = await callRpc<{ code: string; relayPairing?: string }>(
        daemon.url,
        daemon.token,
        'pairing.handoff.create',
        { baseUrl: daemon.url, offers: ['relay'], relayUrl: 'wss://relay.example.test/ws', scopes: ['session:read'] },
      );
      const handoffB = await callRpc<{ code: string; relayPairing?: string }>(
        daemon.url,
        daemon.token,
        'pairing.handoff.create',
        { baseUrl: daemon.url, offers: ['relay'], relayUrl: 'wss://relay.example.test/ws', scopes: ['session:read'] },
      );
      const directOffer = await callRpc<{ code: string }>(
        daemon.url,
        daemon.token,
        'remote.createPairingCode',
        { scopes: ['session:read'] },
      );
      expect(handoffA.ok && handoffB.ok && directOffer.ok).toBe(true);
      const relayCodeA = decodeRelayPairingPayload(handoffA.result!.relayPairing!).c;
      const parsedB = await parseRelayPairingPayload(handoffB.result!.relayPairing!);
      const localPairingB = { ...parsedB, relayUrl: bunRelay.url };

      // Exhaust 10 failed attempts on relay code A
      for (let i = 0; i < 10; i += 1) {
        const failRes = await fetch(`${daemon.url}/api/pair/redeem`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://app.goodvibes.test',
            [RELAY_VIA_HEADER]: '1',
            [RELAY_CODE_HEADER]: relayCodeA,
          },
          body: JSON.stringify({ code: `WRONG-CODE-${i}`, deviceName: 'Attacker', principalId: 'attacker' }),
        });
        expect(failRes.status).toBe(401);
      }

      // 11th attempt on relay code A gets 429 RATE_LIMITED
      const blockedA = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://app.goodvibes.test',
          [RELAY_VIA_HEADER]: '1',
          [RELAY_CODE_HEADER]: relayCodeA,
        },
        body: JSON.stringify({ code: handoffA.result!.code, deviceName: 'Attacker', principalId: 'attacker' }),
      });
      expect(blockedA.status).toBe(429);

      // Relayed client B (different relay code) is NOT rate-limited and redeems cleanly over E2EE relay!
      const redeemedB = await redeemPairingCodeOverRelay({
        pairing: localPairingB,
        pairCode: handoffB.result!.code,
        deviceName: 'Clean Relayed Device B',
        principalId: 'clean-b',
        origin: 'https://app.goodvibes.test',
        allowInsecureWs: true,
      });
      expect(redeemedB.bearerToken).toBeTruthy();

      // Direct loopback client on 127.0.0.1 is NOT rate-limited by relayed failures!
      const directRedeem = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: daemon.url,
        },
        body: JSON.stringify({
          code: directOffer.result!.code,
          deviceName: 'Direct Loopback Device',
          principalId: 'direct-local',
        }),
      });
      expect(directRedeem.status).toBe(200);
    } finally {
      await daemon.stop();
      bunRelay.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('daemon startup stdout formatting never leaks bearer tokens or ?token= and resolveDaemonWebDistDir follows strict precedence', () => {
    const syntheticToken = 'gv_tok_synthetic_never_print_me_987654321';
    const linesWithWeb = formatDaemonStartupLines({
      url: 'http://127.0.0.1:4878',
      localUrl: 'http://127.0.0.1:4878',
      wsUrl: 'ws://127.0.0.1:4878/ws',
      webDistDir: '/opt/goodvibes/web-dist',
      signsInByItself: true,
      dataDir: '/home/me/.goodvibes/v4',
    });
    const combinedWithWeb = linesWithWeb.join('\n');
    expect(combinedWithWeb).toContain('GoodVibes runs at http://127.0.0.1:4878 (ws://127.0.0.1:4878/ws)');
    expect(combinedWithWeb).toContain('The web app: http://127.0.0.1:4878');
    expect(combinedWithWeb).not.toContain('?token=');
    expect(combinedWithWeb).not.toContain(syntheticToken);

    const linesNoWeb = formatDaemonStartupLines({
      url: 'http://127.0.0.1:4878',
      localUrl: 'http://127.0.0.1:4878',
      wsUrl: 'ws://127.0.0.1:4878/ws',
      signsInByItself: true,
      dataDir: '/home/me/.goodvibes/v4',
    });
    expect(linesNoWeb.length).toBe(1);
    expect(linesNoWeb[0]).not.toContain('?token=');

    // Precedence order for resolveDaemonWebDistDir:
    // 1. GOODVIBES_WEB_DIST_DIR -> 2. <execDir>/web-dist -> 3. <execDir>/../web-dist -> 4. <moduleDir>/../../web/dist
    const dir = mkdtempSync(join(tmpdir(), 'gv-p2-webdist-'));
    try {
      const envWebDir = join(dir, 'custom-web-dist');
      const binDir = join(dir, 'install', 'bin');
      const siblingWebDist = join(binDir, 'web-dist');
      const parentWebDist = join(dir, 'install', 'web-dist');
      const repoSrcDir = join(dir, 'repo', 'apps', 'daemon', 'src');
      const repoWebDist = join(dir, 'repo', 'apps', 'web', 'dist');
      const fakeExecPath = join(binDir, 'goodvibes-daemon');

      mkdirSync(repoWebDist, { recursive: true });
      expect(
        resolveDaemonWebDistDir({
          env: {},
          execPath: fakeExecPath,
          moduleDir: repoSrcDir,
        }),
      ).toBe(resolve(repoWebDist));

      mkdirSync(parentWebDist, { recursive: true });
      expect(
        resolveDaemonWebDistDir({
          env: {},
          execPath: fakeExecPath,
          moduleDir: repoSrcDir,
        }),
      ).toBe(resolve(parentWebDist));

      mkdirSync(siblingWebDist, { recursive: true });
      expect(
        resolveDaemonWebDistDir({
          env: {},
          execPath: fakeExecPath,
          moduleDir: repoSrcDir,
        }),
      ).toBe(resolve(siblingWebDist));

      mkdirSync(envWebDir, { recursive: true });
      expect(
        resolveDaemonWebDistDir({
          env: { GOODVIBES_WEB_DIST_DIR: envWebDir },
          execPath: fakeExecPath,
          moduleDir: repoSrcDir,
        }),
      ).toBe(resolve(envWebDir));

      expect(
        resolveDaemonWebDistDir({
          env: {},
          execPath: fakeExecPath,
          moduleDir: repoSrcDir,
          exists: () => false,
        }),
      ).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('module HTTP route auth="device" enforces requiredScopes (or admin) with 403 FORBIDDEN_SCOPE over BOTH direct HTTP and E2EE relay', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-p2-device-route-scopes-'));
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const bunRelay = createBunRelayServer({ hostname: '127.0.0.1', port: 0 });
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      relayAllowLoopback: true,
      managedPolicy: null,
    });

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.relayUrl', value: bunRelay.url })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.relayEnabled', value: true })).ok).toBe(true);

      const ctrl = daemon.getRelayReachability()!;
      expect(await ctrl.waitUntilState('registered')).toBe('registered');

      let writeRouteCalls = 0;
      let multiScopeRouteCalls = 0;
      const scopedMod = defineModule({
        manifest: {
          id: 'mod-p2-device-scopes',
          name: 'Device Scope Route Proof',
          version: '1.0.0',
          kind: 'plugin',
          description: 'Verifies auth=device requiredScopes enforcement on direct HTTP and E2EE relay',
          capabilities: ['custom.http'],
        },
        setup(ctx) {
          ctx.registerHttpRoute?.({
            method: 'POST',
            path: '/api/p2-device/write-action',
            auth: 'device',
            requiredScopes: ['session:write'],
            handler: (req) => {
              writeRouteCalls += 1;
              return { status: 200, body: { ok: true, principal: req.principal } };
            },
          });
          ctx.registerHttpRoute?.({
            method: 'GET',
            path: '/api/p2-device/multi-scope',
            auth: 'device',
            requiredScopes: ['session:read', 'exec'],
            handler: (req) => {
              multiScopeRouteCalls += 1;
              return { status: 200, body: { ok: true, principal: req.principal } };
            },
          });
        },
      });
      await daemon.registry.register(scopedMod);

      const pairDevice = async (name: string, scopes: readonly string[]) => {
        const offer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', { scopes });
        expect(offer.ok).toBe(true);
        const redeemed = await callRpc<{ bearerToken: string; device: { id: string } }>(
          daemon.url,
          daemon.token,
          'remote.redeemPairingCode',
          { code: offer.result!.code, deviceName: name, principalId: name },
        );
        expect(redeemed.ok).toBe(true);
        const relayMint = await callRpc<{ payload: string }>(daemon.url, daemon.token, 'relay.pairing.mint', {
          deviceId: redeemed.result!.device.id,
          name,
          relayUrl: 'wss://relay.example.test/ws',
        });
        expect(relayMint.ok).toBe(true);
        const decoded = decodeRelayPairingPayload(relayMint.result!.payload);
        return {
          deviceId: redeemed.result!.device.id,
          token: redeemed.result!.bearerToken,
          rendezvousId: decoded.r,
          daemonStaticPub: base64UrlDecode(decoded.k),
          relayCode: decoded.c,
        };
      };

      const readOnlyDev = await pairDevice('dev-read-only', ['session:read']);
      const writeDev = await pairDevice('dev-write', ['session:write']);
      const adminDev = await pairDevice('dev-admin', ['admin']);

      // Direct HTTP checks:
      // 1. session:read-only device gets 403 FORBIDDEN_SCOPE on requiredScopes: ['session:write']
      const directDenied = await fetch(`${daemon.url}/api/p2-device/write-action`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${readOnlyDev.token}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(directDenied.status).toBe(403);
      const directDeniedJson = (await directDenied.json()) as { code?: string; message?: string };
      expect(directDeniedJson.code).toBe('FORBIDDEN_SCOPE');
      expect(directDeniedJson.message).toContain('may only read');
      expect(writeRouteCalls).toBe(0);

      // 2. session:write device succeeds on ['session:write'] but gets 403 FORBIDDEN_SCOPE on ['session:read', 'exec']
      const directAllowedWrite = await fetch(`${daemon.url}/api/p2-device/write-action`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${writeDev.token}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(directAllowedWrite.status).toBe(200);
      expect(writeRouteCalls).toBe(1);

      const directMissingMulti = await fetch(`${daemon.url}/api/p2-device/multi-scope`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${writeDev.token}` },
      });
      expect(directMissingMulti.status).toBe(403);
      const directMissingMultiJson = (await directMissingMulti.json()) as { code?: string };
      expect(directMissingMultiJson.code).toBe('FORBIDDEN_SCOPE');
      expect(multiScopeRouteCalls).toBe(0);

      // 3. admin device and owner succeed on both routes
      const directAdminWrite = await fetch(`${daemon.url}/api/p2-device/write-action`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminDev.token}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(directAdminWrite.status).toBe(200);
      const directAdminMulti = await fetch(`${daemon.url}/api/p2-device/multi-scope`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${adminDev.token}` },
      });
      expect(directAdminMulti.status).toBe(200);
      expect(multiScopeRouteCalls).toBe(1);

      const directOwnerWrite = await fetch(`${daemon.url}/api/p2-device/write-action`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(directOwnerWrite.status).toBe(200);

      // E2EE Relay checks:
      // 4. Even with requireStepUpForMutations=true, session:read-only device gets 403 (NOT 428) on POST /api/p2-device/write-action
      daemon.sink.setSetting('remote.requireStepUpForMutations', true);
      const wsReadOnly = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });
      const tunnelReadOnly = new RelayTunnelClient(wsReadOnly, {
        rendezvousId: readOnlyDev.rendezvousId,
        daemonStaticPub: readOnlyDev.daemonStaticPub,
        relayCode: readOnlyDev.relayCode,
      });
      try {
        await tunnelReadOnly.connect();
        const callsBefore = writeRouteCalls;
        const relayedDenied = await tunnelReadOnly.request({
          method: 'POST',
          path: '/api/p2-device/write-action',
          headers: {
            Authorization: `Bearer ${readOnlyDev.token}`,
            'Content-Type': 'application/json',
          },
          body: new TextEncoder().encode('{}'),
        });
        expect(relayedDenied.status).toBe(403);
        expect(new TextDecoder().decode(relayedDenied.body)).toContain('may only read');
        expect(writeRouteCalls).toBe(callsBefore);
      } finally {
        tunnelReadOnly.close();
      }

      // 5. With requireStepUpForMutations=false, session:write device succeeds over E2EE relay on write-action,
      //    and still gets 403 on multi-scope; admin device succeeds on multi-scope over E2EE relay!
      expect((await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.requireStepUpForMutations', value: false })).ok).toBe(true);
      const wsWrite = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });
      const tunnelWrite = new RelayTunnelClient(wsWrite, {
        rendezvousId: writeDev.rendezvousId,
        daemonStaticPub: writeDev.daemonStaticPub,
        relayCode: writeDev.relayCode,
      });
      try {
        await tunnelWrite.connect();
        const relayedWriteOk = await tunnelWrite.request({
          method: 'POST',
          path: '/api/p2-device/write-action',
          headers: {
            Authorization: `Bearer ${writeDev.token}`,
            'Content-Type': 'application/json',
          },
          body: new TextEncoder().encode('{}'),
        });
        expect(relayedWriteOk.status).toBe(200);

        const relayedMultiDenied = await tunnelWrite.request({
          method: 'GET',
          path: '/api/p2-device/multi-scope',
          headers: {
            Authorization: `Bearer ${writeDev.token}`,
          },
        });
        expect(relayedMultiDenied.status).toBe(403);
      } finally {
        tunnelWrite.close();
      }

      const wsAdmin = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });
      const tunnelAdmin = new RelayTunnelClient(wsAdmin, {
        rendezvousId: adminDev.rendezvousId,
        daemonStaticPub: adminDev.daemonStaticPub,
        relayCode: adminDev.relayCode,
      });
      try {
        await tunnelAdmin.connect();
        const relayedAdminOk = await tunnelAdmin.request({
          method: 'GET',
          path: '/api/p2-device/multi-scope',
          headers: {
            Authorization: `Bearer ${adminDev.token}`,
          },
        });
        expect(relayedAdminOk.status).toBe(200);
      } finally {
        tunnelAdmin.close();
      }
    } finally {
      await daemon.stop();
      bunRelay.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
