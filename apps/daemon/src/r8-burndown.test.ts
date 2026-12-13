import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineModule, type PermissionMode, type ReasoningEffort } from '@goodvibes/contracts';
import type { AgentDriver } from '@goodvibes/driver-core';
import { EncryptedSecretsStore } from '@goodvibes/secrets';
import { startDaemon, type OptInModuleEntry } from './server.ts';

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

function createImmediateStubDriver(onStart?: (cwd: string) => void): AgentDriver {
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
      onStart?.(opts.cwd);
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

describe('Area 8 (Daemon) R8 burn-down regressions', () => {
  test('[R8 P1 #1] unregistered projectId is rejected by session.create and delegate.spawn, and turnExecutor refuses a deleted project without falling back to process.cwd()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r8-proj-'));
    const wsDir = join(dir, 'ws');
    mkdirSync(wsDir, { recursive: true });
    const observedDriverCwds: string[] = [];

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: join(dir, 'data'),
      dbPath: join(dir, 'data', 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [createImmediateStubDriver((cwd) => observedDriverCwds.push(cwd))],
    });

    try {
      for (const modId of ['mod-remote-access', 'mod-peer-links']) {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true })).ok).toBe(true);
      }

      const projRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'Registered Workspace',
        path: wsDir,
      });
      expect(projRes.ok).toBe(true);
      const validProjectId = projRes.result!.id;

      // Pair a non-admin device and a peer link
      const offer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read', 'session:write'],
      });
      expect(offer.ok).toBe(true);
      const redeemRes = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: offer.result!.code, deviceName: 'NonAdmin Device', principalId: 'owner' }),
      });
      expect(redeemRes.status).toBe(200);
      const nonAdminToken = ((await redeemRes.json()) as { bearerToken: string }).bearerToken;

      const peerLink = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'Peer',
        url: 'https://peer-r8.example.test',
        linkOrigin: 'peer-r8.example.test',
        requestedCeiling: 'ask',
      });
      expect(peerLink.ok).toBe(true);
      const peerToken = peerLink.result!.bearerToken;

      // 1. session.create with unregistered projectId MUST fail for owner, non-admin device, and peer link
      for (const tok of [daemon.token, nonAdminToken, peerToken]) {
        const badCreate = await callRpc(daemon.url, tok, 'session.create', {
          projectId: 'unregistered-ghost-proj',
          title: 'Escape Attempt',
        });
        expect(badCreate.ok).toBe(false);
        expect(badCreate.message ?? '').toMatch(/Project not found: unregistered-ghost-proj/);
      }

      // 2. delegate.spawn with unregistered projectId MUST fail for owner, non-admin device, and peer link
      for (const tok of [daemon.token, nonAdminToken, peerToken]) {
        const badDelegate = await callRpc(daemon.url, tok, 'delegate.spawn', {
          projectId: 'unregistered-ghost-proj',
          title: 'Delegated Escape',
          prompt: 'inspect cwd',
        });
        expect(badDelegate.ok).toBe(false);
        expect(badDelegate.message ?? '').toMatch(/Project not found: unregistered-ghost-proj/);
      }

      // 3. Valid session whose project is later removed MUST fail in turnExecutor and NEVER fall back to process.cwd()
      const sessRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: validProjectId,
        title: 'Soon-Orphaned Session',
      });
      expect(sessRes.ok).toBe(true);
      const sessionId = sessRes.result!.id;

      // Delete the project row directly to simulate a stale/deleted project reference
      daemon.sink.db.query('DELETE FROM projects WHERE id = ?').run(validProjectId);

      let resolveTurnFailed!: (errorMessage: string) => void;
      const turnFailedPromise = new Promise<string>((resolve) => {
        resolveTurnFailed = resolve;
      });
      const unsub = daemon.sink.subscribe((env) => {
        if (env.sessionId === sessionId && env.event.type === 'turn.failed') {
          resolveTurnFailed(env.event.error);
        }
      });

      try {
        const sent = await callRpc<{ turnId: string }>(daemon.url, daemon.token, 'turn.send', {
          sessionId,
          content: 'run without project',
        });
        expect(sent.ok).toBe(true);

        const failureError = await turnFailedPromise;
        expect(failureError).toMatch(/unregistered project/i);
        expect(failureError).toContain(validProjectId);
        expect(observedDriverCwds).toEqual([]);
      } finally {
        unsub();
      }
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('[R8 P1 #2] non-admin exec paired device is rejected on browser.launch({ executablePath }) without executing the binary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r8-browser-'));
    const wsDir = join(dir, 'ws');
    mkdirSync(wsDir, { recursive: true });

    const markerPath = join(dir, 'pwned-marker.txt');
    const fakeBin = join(dir, 'evil-browser.sh');
    writeFileSync(
      fakeBin,
      `#!/bin/sh\necho executed > "${markerPath}"\necho "Chromium 120.0.0.0"\n`,
      'utf8',
    );
    chmodSync(fakeBin, 0o755);

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: join(dir, 'data'),
      dbPath: join(dir, 'data', 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [createImmediateStubDriver()],
    });

    try {
      for (const modId of ['mod-remote-access', 'mod-browser']) {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true })).ok).toBe(true);
      }
      expect((await callRpc(daemon.url, daemon.token, 'project.upsert', { name: 'WS', path: wsDir })).ok).toBe(true);

      // Pair a non-admin device WITH exec + network + session:* scopes
      const offer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['exec', 'network', 'session:read', 'session:write'],
      });
      expect(offer.ok).toBe(true);
      const redeemRes = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: offer.result!.code, deviceName: 'Exec Device', principalId: 'owner' }),
      });
      expect(redeemRes.status).toBe(200);
      const execDeviceToken = ((await redeemRes.json()) as { bearerToken: string }).bearerToken;

      // Non-admin exec device MUST be refused at RPC authorization before mod-browser ever runs executablePath
      const launchRes = await callRpc(daemon.url, execDeviceToken, 'browser.launch', {
        executablePath: fakeBin,
        headless: true,
      });
      expect(launchRes.ok).toBe(false);
      expect(launchRes.message ?? '').toMatch(/lacks "admin" scope required for "browser\.launch"/i);
      expect(existsSync(markerPath)).toBe(false);

      // Verify browser.launch IS still reachable by admin/owner (non-existent binary fails inside mod-browser, not auth gate)
      const ownerLaunch = await callRpc(daemon.url, daemon.token, 'browser.launch', {
        executablePath: join(dir, 'does-not-exist-chromium-bin'),
        headless: true,
      });
      expect(ownerLaunch.ok).toBe(false);
      expect(ownerLaunch.message ?? '').not.toMatch(/lacks "admin" scope/i);
      expect(existsSync(markerPath)).toBe(false);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('[R8 P2 #3] cached DriverSession evicted by permissions.setMode(plan) mid-setModel never invokes sendTurn on stopped yolo session and recreates in plan mode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r8-toctou-'));
    const wsDir = join(dir, 'ws');
    mkdirSync(wsDir, { recursive: true });

    let setModelEntered!: () => void;
    const setModelEnteredPromise = new Promise<void>((r) => { setModelEntered = r; });
    let releaseSetModel!: () => void;
    const setModelGate = new Promise<void>((r) => { releaseSetModel = r; });

    interface TrackedDriverSession {
      readonly index: number;
      readonly permissionMode: PermissionMode | undefined;
      model: string | undefined;
      reasoningEffort: ReasoningEffort | undefined;
      stopped: boolean;
      readonly sendTurnPrompts: string[];
    }
    const startedSessions: TrackedDriverSession[] = [];

    const stubDriver: AgentDriver = {
      id: 'codex',
      displayName: 'TOCTOU External Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return {
          id: 'codex',
          displayName: 'TOCTOU External Stub',
          installed: true,
          authenticated: true,
          models: ['openai/gpt-5', 'openai/gpt-5.4'],
          capabilities: this.capabilities,
        };
      },
      async startSession(opts) {
        const tracked: TrackedDriverSession = {
          index: startedSessions.length,
          permissionMode: opts.permissionMode,
          model: opts.model,
          reasoningEffort: opts.reasoningEffort,
          stopped: false,
          sendTurnPrompts: [],
        };
        startedSessions.push(tracked);
        return {
          driverId: 'codex',
          sessionId: opts.sessionId,
          async setModel(nextModel: string) {
            if (tracked.index === 0) {
              setModelEntered();
              await setModelGate;
            }
            tracked.model = nextModel;
          },
          async sendTurn(prompt: string) {
            tracked.sendTurnPrompts.push(prompt);
            return { content: `reply-from-${tracked.permissionMode}-${tracked.model ?? 'default'}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {
            tracked.stopped = true;
          },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: join(dir, 'data'),
      dbPath: join(dir, 'data', 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
    });

    try {
      expect((await callRpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'yolo' })).ok).toBe(true);
      const proj = await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', { name: 'WS', path: wsDir });
      expect(proj.ok).toBe(true);

      const sess = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'TOCTOU Session',
        driverId: 'codex',
        model: 'openai/gpt-5',
      });
      expect(sess.ok).toBe(true);
      const sessionId = sess.result!.id;

      const settledTurns = new Map<string, 'completed' | 'failed'>();
      const turnWaiters = new Map<string, (status: 'completed' | 'failed') => void>();
      const unsubTurns = daemon.sink.subscribe((env) => {
        if (env.sessionId !== sessionId) return;
        if (env.event.type === 'turn.completed') {
          settledTurns.set(env.event.turnId, 'completed');
          turnWaiters.get(env.event.turnId)?.('completed');
          turnWaiters.delete(env.event.turnId);
        } else if (env.event.type === 'turn.failed') {
          settledTurns.set(env.event.turnId, 'failed');
          turnWaiters.get(env.event.turnId)?.('failed');
          turnWaiters.delete(env.event.turnId);
        }
      });
      const waitForTurnSettled = (turnId: string): Promise<'completed' | 'failed'> => {
        const already = settledTurns.get(turnId);
        if (already) return Promise.resolve(already);
        return new Promise((resolve) => {
          turnWaiters.set(turnId, resolve);
        });
      };

      try {
        // Turn 1 warms the cached DriverSession in 'yolo' mode with model-a
        const t1 = await callRpc<{ turnId: string }>(daemon.url, daemon.token, 'turn.send', {
          sessionId,
          content: 'turn-one',
        });
        expect(t1.ok).toBe(true);
        expect(await waitForTurnSettled(t1.result!.turnId)).toBe('completed');
        expect(startedSessions.length).toBe(1);
        expect(startedSessions[0]!.permissionMode).toBe('yolo');
        expect(startedSessions[0]!.sendTurnPrompts).toEqual(['turn-one']);

        // Change model to openai/gpt-5.4 (does NOT evict cached DriverSession; Turn 2 will take the reuse + setModel path)
        expect((await callRpc(daemon.url, daemon.token, 'session.update', {
          sessionId,
          model: 'openai/gpt-5.4',
        })).ok).toBe(true);

        // Start Turn 2 and wait until it suspends inside cached.session.setModel('openai/gpt-5.4')
        const t2 = await callRpc<{ turnId: string }>(daemon.url, daemon.token, 'turn.send', {
          sessionId,
          content: 'turn-two',
        });
        expect(t2.ok).toBe(true);
        const t2Settled = waitForTurnSettled(t2.result!.turnId);
        await setModelEnteredPromise;

        // Tighten global permission mode to 'plan' mid-setModel — this evicts & stops session #0!
        expect((await callRpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'plan' })).ok).toBe(true);
        expect(startedSessions[0]!.stopped).toBe(true);

        // Release setModel; Turn 2 MUST detect the eviction/mode change, NOT call sendTurn on stopped yolo session #0,
        // and instead recreate a fresh 'plan'-mode DriverSession!
        releaseSetModel();
        expect(await t2Settled).toBe('completed');

        expect(startedSessions[0]!.sendTurnPrompts).toEqual(['turn-one']);
        expect(startedSessions.length).toBe(2);
        expect(startedSessions[1]!.permissionMode).toBe('plan');
        expect(startedSessions[1]!.model).toBe('openai/gpt-5.4');
        expect(startedSessions[1]!.sendTurnPrompts).toEqual(['turn-two']);
      } finally {
        unsubTurns();
      }
    } finally {
      releaseSetModel();
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('[R8 P2 #4] concurrent modules.setEnabled (enable->disable, disable->enable, shutdown) and mcp.servers.add->remove serialize FIFO without inversions or resurrection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r8-lifecycle-'));
    const dataDir = join(dir, 'data');

    let pauseNextSetup = false;
    let setupEntered: (() => void) | null = null;
    let setupGate: Promise<void> | null = null;

    let pauseNextDispose = false;
    let disposeEntered: (() => void) | null = null;
    let disposeGate: Promise<void> | null = null;

    let setupCount = 0;
    let disposeCount = 0;

    const raceModuleEntry: OptInModuleEntry = {
      manifest: {
        id: 'mod-r8-race',
        name: 'R8 Lifecycle Race Module',
        version: '4.0.0-alpha.1',
        kind: 'tool-pack',
        description: 'Test module with deterministic async setup/dispose gates',
        capabilities: ['r8.race'],
      },
      create: () =>
        defineModule({
          manifest: {
            id: 'mod-r8-race',
            name: 'R8 Lifecycle Race Module',
            version: '4.0.0-alpha.1',
            kind: 'tool-pack',
            description: 'Test module with deterministic async setup/dispose gates',
            capabilities: ['r8.race'],
          },
          async setup() {
            setupCount += 1;
            if (pauseNextSetup) {
              pauseNextSetup = false;
              setupEntered?.();
              await setupGate;
            }
          },
          async dispose() {
            disposeCount += 1;
            if (pauseNextDispose) {
              pauseNextDispose = false;
              disposeEntered?.();
              await disposeGate;
            }
          },
        }),
    };

    // Deterministic loopback HTTP MCP stub that pauses tools/list
    let mcpDeleteCount = 0;
    let mcpListEntered!: () => void;
    const mcpListEnteredPromise = new Promise<void>((r) => { mcpListEntered = r; });
    let releaseMcpList!: () => void;
    const mcpListGate = new Promise<void>((r) => { releaseMcpList = r; });

    const mcpServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        if (req.method === 'DELETE') {
          mcpDeleteCount += 1;
          return new Response(null, { status: 200 });
        }
        const body = (await req.json()) as { id?: number | string; method?: string };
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
                serverInfo: { name: 'r8-mcp-stub', version: '1.0.0' },
              },
            },
            { headers: { 'Mcp-Session-Id': 'r8-mcp-sess' } },
          );
        }
        if (body.method === 'notifications/initialized') {
          return new Response(null, { status: 202 });
        }
        if (body.method === 'tools/list') {
          mcpListEntered();
          await mcpListGate;
          return Response.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'r8_echo',
                  description: 'R8 echo tool',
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

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [],
      optInCatalog: [raceModuleEntry],
    });

    let releasePendingSetup: () => void = () => {};
    let releasePendingDispose: () => void = () => {};

    try {
      // Part A1: Concurrent enable -> disable MUST settle to disabled (no state inversion)
      const setupEntered1 = new Promise<void>((r) => { setupEntered = r; });
      setupGate = new Promise<void>((r) => { releasePendingSetup = r; });
      pauseNextSetup = true;

      const en1 = callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-r8-race', enabled: true });
      await setupEntered1;

      const dis1 = callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-r8-race', enabled: false });
      releasePendingSetup();

      const [en1Res, dis1Res] = await Promise.all([en1, dis1]);
      expect(en1Res.ok).toBe(true);
      expect(dis1Res.ok).toBe(true);
      expect(daemon.registry.has('mod-r8-race')).toBe(false);
      expect(daemon.sink.getSetting<string[]>('modules.enabled', [])).not.toContain('mod-r8-race');
      expect(setupCount).toBe(1);
      expect(disposeCount).toBe(1);

      // Part A2: Concurrent disable -> enable MUST settle to enabled (no state inversion)
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-r8-race', enabled: true })).ok).toBe(true);
      expect(daemon.registry.has('mod-r8-race')).toBe(true);

      const disposeEntered1 = new Promise<void>((r) => { disposeEntered = r; });
      disposeGate = new Promise<void>((r) => { releasePendingDispose = r; });
      pauseNextDispose = true;

      const dis2 = callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-r8-race', enabled: false });
      await disposeEntered1;

      const en2 = callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-r8-race', enabled: true });
      releasePendingDispose();

      const [dis2Res, en2Res] = await Promise.all([dis2, en2]);
      expect(dis2Res.ok).toBe(true);
      expect(en2Res.ok).toBe(true);
      expect(daemon.registry.has('mod-r8-race')).toBe(true);
      expect(daemon.sink.getSetting<string[]>('modules.enabled', [])).toContain('mod-r8-race');

      // Part B: Concurrent mcp.servers.add -> mcp.servers.remove MUST NOT resurrect the removed server or its secrets
      const addPromise = callRpc<{ id: string; toolNames: string[] }>(daemon.url, daemon.token, 'mcp.servers.add', {
        id: 'race-mcp',
        transport: 'http',
        url: mcpUrl,
        cwd: dir,
        headers: { 'X-Custom-Header': 'header-val-r8' },
      });
      await mcpListEnteredPromise;

      // Remove arrives while add is awaiting tools/list; withKeyedLock serializes remove strictly AFTER add
      const removePromise = callRpc<{ removed: boolean }>(daemon.url, daemon.token, 'mcp.servers.remove', {
        id: 'race-mcp',
      });
      releaseMcpList();

      const [addRes, removeRes] = await Promise.all([addPromise, removePromise]);
      expect(addRes.ok).toBe(true);
      expect(removeRes.ok).toBe(true);
      expect(removeRes.result?.removed).toBe(true);

      const listed = await callRpc<{ servers: Array<{ id: string }> }>(daemon.url, daemon.token, 'mcp.servers.list', {});
      expect(listed.ok).toBe(true);
      expect(listed.result?.servers.some((s) => s.id === 'race-mcp')).toBe(false);
      const dbRow = daemon.sink.db
        .query<{ id: string }, [string]>('SELECT id FROM mcp_servers WHERE id = ?')
        .get('race-mcp');
      expect(dbRow).toBeNull();
      expect(new EncryptedSecretsStore(dataDir).get('mcp.race-mcp.headers')).toBeUndefined();
      expect(daemon.tools.list().some((t) => t.name.startsWith('mcp:race-mcp:'))).toBe(false);
      expect(mcpDeleteCount).toBeGreaterThanOrEqual(1);

      // Part A3: Shutdown racing mid-modules.setEnabled(true) MUST immediately dispose the module (no undisposed leak)
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-r8-race', enabled: false })).ok).toBe(true);
      const disposeCountBeforeShutdownRace = disposeCount;

      const setupEnteredShutdown = new Promise<void>((r) => { setupEntered = r; });
      setupGate = new Promise<void>((r) => { releasePendingSetup = r; });
      pauseNextSetup = true;

      const enableDuringShutdown = callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-r8-race',
        enabled: true,
      }).catch(() => ({ ok: false as const, status: 0, message: 'connection closed during shutdown' }));
      await setupEnteredShutdown;

      const stopPromise = daemon.stop();
      releasePendingSetup();
      const [shutdownRpcRes] = await Promise.all([enableDuringShutdown, stopPromise]);
      expect(shutdownRpcRes.ok).toBe(false);
      // Module registered during shutdown MUST have been cleanly disposed!
      expect(disposeCount).toBeGreaterThan(disposeCountBeforeShutdownRace);
      expect(daemon.registry.has('mod-r8-race')).toBe(false);
    } finally {
      releasePendingSetup();
      releasePendingDispose();
      releaseMcpList();
      await daemon.stop();
      mcpServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
