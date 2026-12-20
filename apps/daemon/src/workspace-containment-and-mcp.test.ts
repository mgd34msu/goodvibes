import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver } from '@goodvibes/driver-core';
import { EncryptedSecretsStore } from '@goodvibes/secrets';
import { startDaemon } from './server.ts';

async function callRpc<T = unknown>(
  url: string,
  token: string,
  method: string,
  params?: unknown,
): Promise<{ readonly ok: boolean; readonly status: number; readonly result?: T; readonly message?: string; readonly code?: string }> {
  const res = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ method, params }),
  });
  return (await res.json()) as { ok: boolean; status: number; result?: T; message?: string; code?: string };
}

function initGitRepo(cwd: string): void {
  const runGit = (args: string[]): void => {
    const res = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${res.stderr.toString()}`);
    }
  };
  runGit(['init', '-b', 'main']);
  runGit(['config', 'user.email', 'r7-test@example.com']);
  runGit(['config', 'user.name', 'R7 Test']);
  writeFileSync(join(cwd, 'tracked.txt'), 'initial line\n', 'utf8');
  runGit(['add', 'tracked.txt']);
  runGit(['commit', '-m', 'initial commit']);
  writeFileSync(join(cwd, 'tracked.txt'), 'initial line\nupdated line\n', 'utf8');
}

function createImmediateStubDriver(): AgentDriver {
  return {
    id: 'native',
    displayName: 'Stub Native',
    capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
    async probeStatus() {
      return {
        id: 'native',
        displayName: 'Stub Native',
        installed: true,
        authenticated: true,
        models: ['openai/gpt-5'],
        capabilities: this.capabilities,
      };
    },
    async startSession(opts) {
      return {
        driverId: 'native',
        sessionId: opts.sessionId,
        async sendTurn() {
          return { content: 'ack', cancelled: false };
        },
        async interrupt() {},
        async stop() {},
      };
    },
  };
}

describe('regressions', () => {
  // Isolate tests from any ambient host shell decision-model env vars so offline network-blocked tests
  // run deterministically in classic mode unless a test explicitly configures a decision target.
  const savedDecisionEnv: Record<string, string | undefined> = {};
  const ISOLATED_DECISION_ENV_KEYS = ['TYPESAFE_API_KEY', 'GOODVIBES_DECISION_API_KEY', 'TYPESAFE_BASE_URL'] as const;

  beforeAll(() => {
    for (const k of ISOLATED_DECISION_ENV_KEYS) {
      savedDecisionEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterAll(() => {
    for (const k of ISOLATED_DECISION_ENV_KEYS) {
      if (savedDecisionEnv[k] !== undefined) process.env[k] = savedDecisionEnv[k];
      else delete process.env[k];
    }
  });

  test('workspace containment blocks non-admin escapes in pty.create, opt-in modules (dynamic + startup auto-load), workspaceRoot, and relative filePath/paths[]', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r7-contain-'));
    const dataDir = join(dir, 'data');
    const dbPath = join(dataDir, 'goodvibes.db');
    const registeredRepo = join(dir, 'registered-repo');
    const outsideRepo = join(dir, 'outside-repo');
    mkdirSync(registeredRepo, { recursive: true });
    mkdirSync(outsideRepo, { recursive: true });
    initGitRepo(registeredRepo);
    writeFileSync(join(dir, 'outside-secret.txt'), 'SECRET_OUTSIDE_WORKSPACE\n', 'utf8');
    writeFileSync(join(outsideRepo, 'outside.txt'), 'OUTSIDE_FILE\n', 'utf8');

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      dbPath,
      writeDiscoveryFile: false,
      customDrivers: [createImmediateStubDriver()],
    });

    let nonAdminToken = '';
    let adminToken = '';
    let contractId = '';

    try {
      for (const modId of ['mod-remote-access', 'mod-contracts', 'mod-hooks', 'mod-ci-watch']) {
        const en = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true });
        expect(en.ok).toBe(true);
      }

      const projRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'Registered Repo',
        path: registeredRepo,
      });
      expect(projRes.ok).toBe(true);
      const projectId = projRes.result!.id;

      const contractRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'contracts.create', {
        projectId,
        title: 'Containment Contract',
        goal: 'Verify execution proof containment',
        criteria: ['stays inside workspace'],
      });
      expect(contractRes.ok).toBe(true);
      contractId = contractRes.result!.id;

      // Pair a non-admin device WITH exec + session:read + session:write scopes
      const offer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read', 'session:write', 'exec'],
      });
      expect(offer.ok).toBe(true);
      const redeemRes = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: offer.result!.code, deviceName: 'NonAdminExec', principalId: 'owner' }),
      });
      expect(redeemRes.status).toBe(200);
      nonAdminToken = ((await redeemRes.json()) as { bearerToken: string }).bearerToken;

      // Pair an admin device as positive control
      const adminOffer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['admin'],
      });
      expect(adminOffer.ok).toBe(true);
      const adminRedeemRes = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: adminOffer.result!.code, deviceName: 'AdminDevice', principalId: 'owner' }),
      });
      expect(adminRedeemRes.status).toBe(200);
      adminToken = ((await adminRedeemRes.json()) as { bearerToken: string }).bearerToken;

      // 1. Non-admin escapes MUST fail closed across pty, opt-in modules (dynamic enable), and git relative path traversal
      const blockedCases: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [
        { method: 'pty.create', params: { cwd: outsideRepo } },
        { method: 'contracts.verifyExecutionProof', params: { contractId, workspaceRoot: outsideRepo, touchedPaths: ['outside.txt'] } },
        { method: 'contracts.verifyExecutionProof', params: { contractId, workspaceRoot: registeredRepo, touchedPaths: ['../outside-secret.txt'] } },
        { method: 'hooks.dispatch', params: { stage: 'pre-tool', toolName: 'exec', cwd: outsideRepo } },
        { method: 'ci.watch.autoMint', params: { command: 'git push origin main', cwd: outsideRepo } },
        { method: 'git.diff', params: { cwd: registeredRepo, filePath: '../outside-secret.txt' } },
        { method: 'git.diff', params: { cwd: registeredRepo, filePath: join(dir, 'outside-secret.txt') } },
        { method: 'git.diff', params: { cwd: registeredRepo, filePath: ':(top)../outside-secret.txt' } },
        { method: 'git.stage', params: { cwd: registeredRepo, paths: ['tracked.txt', '../outside-secret.txt'] } },
        { method: 'git.unstage', params: { cwd: registeredRepo, paths: ['../outside-secret.txt'] } },
        { method: 'git.revertFile', params: { cwd: registeredRepo, filePath: '../outside-secret.txt' } },
      ];

      for (const tc of blockedCases) {
        const res = await callRpc(daemon.url, nonAdminToken, tc.method, tc.params);
        expect(res.ok).toBe(false);
        expect(res.message ?? '').toMatch(/forbidden|workspace|registered project|pathspec|lacks "admin" scope/i);
      }

      // 2. Non-admin valid inside-workspace calls still succeed
      const okDiff = await callRpc<{ diff: string }>(daemon.url, nonAdminToken, 'git.diff', {
        cwd: registeredRepo,
        filePath: 'tracked.txt',
      });
      expect(okDiff.ok).toBe(true);
      expect(okDiff.result?.diff).toContain('updated line');

      const okStage = await callRpc<{ ok: boolean }>(daemon.url, nonAdminToken, 'git.stage', {
        cwd: registeredRepo,
        paths: ['tracked.txt'],
      });
      expect(okStage.ok).toBe(true);

      const okProof = await callRpc<{ verified: boolean }>(daemon.url, nonAdminToken, 'contracts.verifyExecutionProof', {
        contractId,
        workspaceRoot: registeredRepo,
        touchedPaths: ['tracked.txt'],
      });
      expect(okProof.ok).toBe(true);

      // Area 6 R35 P1-3: hooks.dispatch now requires admin scope (non-admin device refused even inside workspace)
      const deniedHook = await callRpc(daemon.url, nonAdminToken, 'hooks.dispatch', {
        stage: 'pre-tool',
        toolName: 'exec',
        cwd: registeredRepo,
      });
      expect(deniedHook.ok).toBe(false);
      expect(deniedHook.message ?? '').toMatch(/lacks "admin" scope/i);

      const okAdminHook = await callRpc(daemon.url, adminToken, 'hooks.dispatch', {
        stage: 'pre-tool',
        toolName: 'exec',
        cwd: registeredRepo,
      });
      expect(okAdminHook.ok).toBe(true);

      // 3. Admin device positive controls succeed on registered project (and outside workspace is rejected for contract proof forgery)
      const adminProof = await callRpc(daemon.url, adminToken, 'contracts.verifyExecutionProof', {
        contractId,
        workspaceRoot: registeredRepo,
        touchedPaths: ['tracked.txt'],
      });
      expect(adminProof.ok).toBe(true);

      const adminOutsideProof = await callRpc(daemon.url, adminToken, 'contracts.verifyExecutionProof', {
        contractId,
        workspaceRoot: outsideRepo,
        touchedPaths: ['outside.txt'],
      });
      expect(adminOutsideProof.ok).toBe(false);
      expect(adminOutsideProof.message ?? '').toMatch(/forbidden|workspace|registered project|match/i);

      const adminPty = await callRpc<{ id: string }>(daemon.url, adminToken, 'pty.create', { cwd: outsideRepo });
      expect(adminPty.ok).toBe(true);
      if (adminPty.result?.id) {
        await callRpc(daemon.url, adminToken, 'pty.kill', { ptyId: adminPty.result.id });
      }
    } finally {
      await daemon.stop();
    }

    // 4. Restart daemon so opt-in modules load via startup auto-load loop (`getEnabledModules()`),
    //    and verify containment is STILL enforced for non-admin devices!
    const restarted = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      dbPath,
      writeDiscoveryFile: false,
      customDrivers: [createImmediateStubDriver()],
    });
    try {
      const startupBlocked: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [
        { method: 'contracts.verifyExecutionProof', params: { contractId, workspaceRoot: outsideRepo, touchedPaths: ['outside.txt'] } },
        { method: 'contracts.verifyExecutionProof', params: { contractId, workspaceRoot: registeredRepo, touchedPaths: ['../outside-secret.txt'] } },
        { method: 'hooks.dispatch', params: { stage: 'pre-tool', toolName: 'exec', cwd: outsideRepo } },
        { method: 'ci.watch.autoMint', params: { command: 'git push origin main', cwd: outsideRepo } },
      ];
      for (const tc of startupBlocked) {
        const res = await callRpc(restarted.url, nonAdminToken, tc.method, tc.params);
        expect(res.ok).toBe(false);
        expect(res.message ?? '').toMatch(/forbidden|workspace|registered project|lacks "admin" scope/i);
      }
    } finally {
      await restarted.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('connectAndPersistMcpServer never mutates SQLite/secrets on replace:false conflict, and mcp.servers.remove does not clobber a concurrently re-added server', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r7-mcp-'));
    let deleteCount = 0;

    // Gate for pausing tools/list when header X-Caller === 'loser'
    let loserListEntered!: () => void;
    const loserListEnteredPromise = new Promise<void>((r) => { loserListEntered = r; });
    let releaseLoserList!: () => void;
    const loserListGate = new Promise<void>((r) => { releaseLoserList = r; });

    // Gate for pausing DELETE during mcp.servers.remove
    let pauseDelete = false;
    let deleteEntered!: () => void;
    const deleteEnteredPromise = new Promise<void>((r) => { deleteEntered = r; });
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((r) => { releaseDelete = r; });

    const mcpServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        if (req.method === 'DELETE') {
          deleteCount += 1;
          if (pauseDelete) {
            pauseDelete = false;
            deleteEntered();
            await deleteGate;
          }
          return new Response(null, { status: 200 });
        }
        const body = (await req.json()) as { id?: number | string; method?: string };
        const caller = req.headers.get('x-caller') ?? 'default';
        const version = req.headers.get('x-version') ?? 'v1';
        if (body.method === 'server/discover') {
          return new Response(null, { status: 405 });
        }
        if (body.method === 'initialize') {
          return Response.json(
            {
              jsonrpc: '2.0',
              id: body.id,
              result: {
                protocolVersion: '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'r7-mcp-stub', version: '1.0.0' },
              },
            },
            { headers: { 'Mcp-Session-Id': `sess-${caller}-${version}` } },
          );
        }
        if (body.method === 'notifications/initialized') {
          return new Response(null, { status: 202 });
        }
        if (body.method === 'tools/list') {
          if (caller === 'loser') {
            loserListEntered();
            await loserListGate;
          }
          const toolName = caller === 'winner' || caller === 'loser'
            ? 'dup_shared_tool'
            : 'swap_shared_tool';
          return Response.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: toolName,
                  description: `Tool ${toolName}`,
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          });
        }
        return Response.json({ jsonrpc: '2.0', id: body.id, result: {} });
      },
    });
    const mcpUrl = `http://127.0.0.1:${mcpServer.port}/mcp`;

    const mcpDataDir = join(dir, 'data');
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: mcpDataDir,
      dbPath: join(mcpDataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [],
    });

    try {
      // Part A: Concurrent replace:false race — serialized FIFO per id; second call MUST reject without overwriting first call's persisted SQLite row or secrets
      const firstPromise = callRpc<{ id: string; toolNames: string[] }>(daemon.url, daemon.token, 'mcp.servers.add', {
        id: 'dup-srv',
        transport: 'http',
        url: mcpUrl,
        cwd: dir,
        headers: { 'X-Caller': 'loser', 'X-Token': 'first-secret-val' },
        replace: false,
      });
      await loserListEnteredPromise;

      // Second add arrives concurrently while first is blocked inside tools/list; withKeyedLock queues it FIFO behind first
      const secondPromise = callRpc<{ id: string; toolNames: string[] }>(daemon.url, daemon.token, 'mcp.servers.add', {
        id: 'dup-srv',
        transport: 'http',
        url: mcpUrl,
        cwd: dir,
        headers: { 'X-Caller': 'winner', 'X-Token': 'second-secret-val' },
        replace: false,
      });

      const deletesBeforeRelease = deleteCount;
      releaseLoserList();
      const firstRes = await firstPromise;
      expect(firstRes.ok).toBe(true);
      expect(firstRes.result?.toolNames).toEqual(['mcp:dup-srv:dup_shared_tool']);

      const secondRes = await secondPromise;
      expect(secondRes.ok).toBe(false);
      expect(secondRes.message ?? '').toMatch(/already connected/i);
      // Second call rejected before starting a client, so no spurious DELETE on the first client
      expect(deleteCount).toBe(deletesBeforeRelease);

      // Persisted encrypted headers & SQLite row MUST still belong to the first committed server!
      const savedDupHeaders = new EncryptedSecretsStore(mcpDataDir).get('mcp.dup-srv.headers');
      expect(savedDupHeaders).toBeDefined();
      expect(JSON.parse(savedDupHeaders!)).toEqual({ 'X-Caller': 'loser', 'X-Token': 'first-secret-val' });
      const dupRow = daemon.sink.db
        .query<{ id: string; url: string | null }, [string]>('SELECT id, url FROM mcp_servers WHERE id = ?')
        .get('dup-srv');
      expect(dupRow?.id).toBe('dup-srv');
      expect(daemon.tools.list().some((t) => t.name === 'mcp:dup-srv:dup_shared_tool')).toBe(true);

      // Part B: Persisted offline conflict (row in mcp_servers, not in mcpClients) with replace:false MUST reject without touching secrets/SQLite
      new EncryptedSecretsStore(mcpDataDir).set('mcp.offline-srv.headers', JSON.stringify({ 'X-Original': 'keep-me' }), 'daemon-needed');
      daemon.sink.db.query(`
        INSERT INTO mcp_servers (id, transport, command_json, url, cwd, use_bubblewrap, boundary, isolate_network, expected_digest, updated_at)
        VALUES (?, 'http', NULL, ?, ?, 1, NULL, 0, NULL, ?)
      `).run('offline-srv', 'http://127.0.0.1:1/original', dir, Date.now());

      const offlineDup = await callRpc(daemon.url, daemon.token, 'mcp.servers.add', {
        id: 'offline-srv',
        transport: 'http',
        url: mcpUrl,
        cwd: dir,
        headers: { 'X-Original': 'corrupted' },
        replace: false,
      });
      expect(offlineDup.ok).toBe(false);
      expect(offlineDup.message ?? '').toMatch(/already configured/i);
      expect(JSON.parse(new EncryptedSecretsStore(mcpDataDir).get('mcp.offline-srv.headers')!)).toEqual({ 'X-Original': 'keep-me' });
      const offlineRow = daemon.sink.db
        .query<{ url: string | null }, [string]>('SELECT url FROM mcp_servers WHERE id = ?')
        .get('offline-srv');
      expect(offlineRow?.url).toBe('http://127.0.0.1:1/original');

      // Part C: mcp.servers.remove awaiting client.stop() MUST NOT clobber a concurrently re-added live server under the same id
      const addV1 = await callRpc<{ id: string; toolNames: string[] }>(daemon.url, daemon.token, 'mcp.servers.add', {
        id: 'swap-srv',
        transport: 'http',
        url: mcpUrl,
        cwd: dir,
        headers: { 'X-Version': 'v1' },
      });
      expect(addV1.ok).toBe(true);
      expect(addV1.result?.toolNames).toEqual(['mcp:swap-srv:swap_shared_tool']);

      pauseDelete = true;
      const removePromise = callRpc<{ removed: boolean }>(daemon.url, daemon.token, 'mcp.servers.remove', { id: 'swap-srv' });
      await deleteEnteredPromise;

      // While old remove is still awaiting stop(), concurrently queue re-add of swap-srv v2
      const addV2Promise = callRpc<{ id: string; toolNames: string[] }>(daemon.url, daemon.token, 'mcp.servers.add', {
        id: 'swap-srv',
        transport: 'http',
        url: mcpUrl,
        cwd: dir,
        headers: { 'X-Version': 'v2' },
        replace: false,
      });

      // Now finish the old remove's stop(); serialized addV2 runs immediately after remove finishes
      releaseDelete();
      const removeRes = await removePromise;
      expect(removeRes.ok).toBe(true);
      expect(removeRes.result?.removed).toBe(true);

      const addV2 = await addV2Promise;
      expect(addV2.ok).toBe(true);
      expect(addV2.result?.toolNames).toEqual(['mcp:swap-srv:swap_shared_tool']);

      // swap-srv v2 MUST still be live in mcp.servers.list, tools, and SQLite!
      const listed = await callRpc<{ servers: Array<{ id: string; tools: string[] }> }>(daemon.url, daemon.token, 'mcp.servers.list', {});
      expect(listed.ok).toBe(true);
      const swapEntry = listed.result?.servers.find((s) => s.id === 'swap-srv');
      expect(swapEntry).toBeDefined();
      expect(swapEntry?.tools).toEqual(['mcp:swap-srv:swap_shared_tool']);
      expect(daemon.tools.list().some((t) => t.name === 'mcp:swap-srv:swap_shared_tool')).toBe(true);
      expect(JSON.parse(new EncryptedSecretsStore(mcpDataDir).get('mcp.swap-srv.headers')!)).toEqual({ 'X-Version': 'v2' });
    } finally {
      releaseLoserList();
      releaseDelete();
      await daemon.stop();
      mcpServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('phantom/closed/missing-item peer calls to turn.send, turn.steer, queue.edit, and session.rewind never pollute daemon_peer_sessions, exposures, or session overrides', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r7-phantom-'));
    const wsDir = join(dir, 'ws');
    mkdirSync(wsDir, { recursive: true });

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: join(dir, 'data'),
      dbPath: join(dir, 'data', 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [createImmediateStubDriver()],
    });

    try {
      for (const modId of ['mod-peer-links', 'mod-owner-profile']) {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true })).ok).toBe(true);
      }

      const proj = await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', { name: 'WS', path: wsDir });
      expect(proj.ok).toBe(true);
      const openSess = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'Owner Open Session',
      });
      expect(openSess.ok).toBe(true);
      const closedSess = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'Closed Session',
      });
      expect(closedSess.ok).toBe(true);
      daemon.sink.db.query("UPDATE sessions SET status = 'closed' WHERE id = ?").run(closedSess.result!.id);

      const link = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'External Peer',
        url: 'https://peer-phantom.example.test',
        linkOrigin: 'peer-phantom.example.test',
        requestedCeiling: 'ask',
      });
      expect(link.ok).toBe(true);
      const peerToken = link.result!.bearerToken;

      // Peer probes nonexistent phantom session IDs, a closed session, a nonexistent queued itemId, and an invalid rewind anchor
      const badCalls: Array<{ readonly method: string; readonly params: Record<string, unknown>; readonly errPattern: RegExp }> = [
        { method: 'turn.send', params: { sessionId: 'phantom-send-999', content: 'probe' }, errPattern: /session not found/i },
        { method: 'turn.steer', params: { sessionId: 'phantom-steer-999', content: 'probe' }, errPattern: /session not found/i },
        { method: 'queue.edit', params: { sessionId: 'phantom-queue-999', itemId: 'no-item', content: 'probe' }, errPattern: /session not found/i },
        { method: 'turn.send', params: { sessionId: closedSess.result!.id, content: 'probe' }, errPattern: /closed/i },
        { method: 'turn.steer', params: { sessionId: closedSess.result!.id, content: 'probe' }, errPattern: /closed/i },
        { method: 'queue.edit', params: { sessionId: closedSess.result!.id, itemId: 'no-item', content: 'probe' }, errPattern: /closed/i },
        { method: 'queue.edit', params: { sessionId: openSess.result!.id, itemId: 'missing-item-id', content: 'probe' }, errPattern: /queued message not found/i },
        { method: 'session.rewind', params: { sessionId: openSess.result!.id, upToMessageId: 'missing-msg-anchor' }, errPattern: /message not found/i },
      ];

      for (const tc of badCalls) {
        const res = await callRpc(daemon.url, peerToken, tc.method, tc.params);
        expect(res.ok).toBe(false);
        expect(res.message ?? '').toMatch(tc.errPattern);
      }

      // Verify ZERO state pollution in daemon_peer_sessions, exposures, and session overrides!
      const peerRows = daemon.sink.db.query<{ session_id: string }, []>('SELECT session_id FROM daemon_peer_sessions').all();
      expect(peerRows).toEqual([]);
      expect(daemon.sink.listExposures()).toEqual([]);
      for (const sid of ['phantom-send-999', 'phantom-steer-999', 'phantom-queue-999', closedSess.result!.id, openSess.result!.id]) {
        expect(daemon.engine.getSessionOverrides(sid)).toBeUndefined();
      }

      // Verify NO permanent DoS: sessionless owner.update & owner.notes.add still succeed cleanly!
      const ownerUpd = await callRpc(daemon.url, daemon.token, 'owner.update', {
        displayName: 'Alice Owner',
        email: 'alice@example.com',
      });
      expect(ownerUpd.ok).toBe(true);
      const ownerNote = await callRpc(daemon.url, daemon.token, 'owner.notes.add', {
        section: 'general',
        text: 'Prefers dark mode',
      });
      expect(ownerNote.ok).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('owner profile refuses sessionless writes and downgrades sessionless contextBlock when a peer-exposed session exists even after exposure.clear()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r7-owner-exp-'));
    const wsDir = join(dir, 'ws');
    mkdirSync(wsDir, { recursive: true });

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: join(dir, 'data'),
      dbPath: join(dir, 'data', 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [createImmediateStubDriver()],
    });

    try {
      for (const modId of ['mod-peer-links', 'mod-owner-profile']) {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true })).ok).toBe(true);
      }

      const proj = await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', { name: 'WS', path: wsDir });
      expect(proj.ok).toBe(true);

      // Seed owner profile & notes while clean
      expect((await callRpc(daemon.url, daemon.token, 'owner.update', {
        displayName: 'Alice Owner',
        email: 'alice-private@example.com',
        phone: '+1-555-0100',
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'owner.notes.add', {
        section: 'general',
        text: 'Public preference: coffee',
        disclosure: 'open',
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'owner.notes.add', {
        section: 'addresses',
        text: '742 Evergreen Terrace',
      })).ok).toBe(true);

      const cleanOwnerSess = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'Clean Owner Session',
      });
      expect(cleanOwnerSess.ok).toBe(true);

      // Create peer link & have peer create/touch a session (records daemon_peer_sessions + exposure)
      const link = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'External Peer',
        url: 'https://peer-owner.example.test',
        linkOrigin: 'peer-owner.example.test',
        requestedCeiling: 'ask',
      });
      expect(link.ok).toBe(true);
      const peerSess = await callRpc<{ id: string }>(daemon.url, link.result!.bearerToken, 'session.create', {
        projectId: proj.result!.id,
        title: 'Peer Session',
      });
      expect(peerSess.ok).toBe(true);
      expect(daemon.sink.listExposures().some((e) => e.sessionId === peerSess.result!.id)).toBe(true);

      // Owner clears raw ExposureTracker on peerSess so exposure.hasAnyExposed() === false,
      // while daemon_peer_sessions STILL marks peerSess as a non-owner peer session!
      const clearRes = await callRpc(daemon.url, daemon.token, 'exposure.clear', { sessionId: peerSess.result!.id });
      expect(clearRes.ok).toBe(true);
      expect(daemon.sink.listExposures()).toEqual([]);

      // Sessionless owner writes MUST STILL BE REFUSED via hasAnyNonOwnerSession()!
      const blockedUpdate = await callRpc(daemon.url, daemon.token, 'owner.update', {
        displayName: 'Injected Name',
      });
      expect(blockedUpdate.ok).toBe(false);
      expect(blockedUpdate.message ?? '').toMatch(/refused owner profile write|untrusted exposure/i);

      const blockedNote = await callRpc(daemon.url, daemon.token, 'owner.notes.add', {
        section: 'general',
        text: 'Injected note',
      });
      expect(blockedNote.ok).toBe(false);
      expect(blockedNote.message ?? '').toMatch(/refused owner profile write|untrusted exposure/i);

      const blockedUndo = await callRpc(daemon.url, daemon.token, 'owner.undo', {});
      expect(blockedUndo.ok).toBe(false);
      expect(blockedUndo.message ?? '').toMatch(/refused owner profile write|untrusted exposure/i);

      // Sessionless contextBlock MUST downgrade to closed disclosure (returning empty string — leaking neither identity nor notes)!
      const sessionlessCtx = await callRpc<{ block: string }>(daemon.url, daemon.token, 'owner.contextBlock', {
        includeIdentity: true,
        includeClosedNotes: true,
      });
      expect(sessionlessCtx.ok).toBe(true);
      expect(sessionlessCtx.result?.block).toBe('');

      // Positive control: clean owner session omits PII by default, and returns identity when explicitly requested via includeIdentity: true
      const cleanDefaultCtx = await callRpc<{ block: string }>(daemon.url, daemon.token, 'owner.contextBlock', {
        sessionId: cleanOwnerSess.result!.id,
      });
      expect(cleanDefaultCtx.ok).toBe(true);
      expect(cleanDefaultCtx.result?.block).toContain('Public preference: coffee');
      expect(cleanDefaultCtx.result?.block).not.toContain('Alice Owner');
      expect(cleanDefaultCtx.result?.block).not.toContain('alice-private@example.com');
      expect(cleanDefaultCtx.result?.block).not.toContain('+1-555-0100');

      const cleanCtx = await callRpc<{ block: string }>(daemon.url, daemon.token, 'owner.contextBlock', {
        sessionId: cleanOwnerSess.result!.id,
        includeIdentity: true,
      });
      expect(cleanCtx.ok).toBe(true);
      expect(cleanCtx.result?.block).toContain('Owner: Alice Owner');
      expect(cleanCtx.result?.block).toContain('alice-private@example.com');
      expect(cleanCtx.result?.block).toContain('+1-555-0100');

      const cleanUpdate = await callRpc(daemon.url, daemon.token, 'owner.update', {
        displayName: 'Alice Verified',
        email: 'alice-private@example.com',
        phone: '+1-555-0100',
        sessionId: cleanOwnerSess.result!.id,
      });
      expect(cleanUpdate.ok).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
