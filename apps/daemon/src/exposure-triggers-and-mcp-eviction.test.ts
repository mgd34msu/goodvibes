import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver, DriverMcpServerSpec } from '@goodvibes/driver-core';
import { DaemonAutoUpdater } from './auto-updater.ts';
import { startDaemon } from './server.ts';

async function callRpc<T = unknown>(
  url: string,
  token: string,
  method: string,
  params?: unknown,
  cookie?: string,
  origin?: string,
): Promise<{ readonly ok: boolean; readonly status: number; readonly result?: T; readonly message?: string; readonly code?: string }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cookie) {
    headers['Cookie'] = cookie;
    headers['Origin'] = origin ?? url;
    headers['Sec-Fetch-Site'] = 'same-origin';
  } else {
    headers['Authorization'] = `Bearer ${token}`;
  }
  const res = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ method, params }),
  });
  const rawText = await res.text();
  try {
    const body = JSON.parse(rawText) as { ok: boolean; result?: T; message?: string; code?: string };
    return { ...body, status: res.status };
  } catch {
    return { ok: false, status: res.status, message: rawText };
  }
}

function extractSessionCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0] ?? '';
}

async function openCookieWs(wsUrl: string, cookie: string, origin: string): Promise<WebSocket> {
  const ws = new (WebSocket as unknown as new (url: string, opts?: { headers?: Record<string, string> }) => WebSocket)(
    wsUrl,
    { headers: { Origin: origin, Cookie: cookie } },
  );
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('Cookie WS failed to open')), { once: true });
  });
  return ws;
}

describe('regressions', () => {
  test('untrusted-exposure sessions (web, browser, email, mcp) never fire mod-triggers (spawned sessions or action grants)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r10-triggers-'));
    const dataDir = join(dir, 'data');
    const wsDir = join(dir, 'ws');
    mkdirSync(wsDir, { recursive: true });
    const dbPath = join(dataDir, 'goodvibes.db');

    const makeStubDriver = (): AgentDriver => ({
      id: 'native',
      displayName: 'R10 Trigger Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return {
          id: 'native',
          displayName: 'R10 Trigger Stub',
          installed: true,
          authenticated: true,
          models: ['test-model'],
          capabilities: this.capabilities,
        };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt) {
            return { content: `DONE_R10_TRIG_MATCH:${prompt}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    });

    // Step 1: Seed project, sessions, trigger rules (both session-spawning & grant-backed), and persisted untrusted exposures
    let daemon1 = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      dbPath,
      writeDiscoveryFile: false,
      customDrivers: [makeStubDriver()],
    });

    let ownerSessionId = '';
    const exposedSessions: Array<{ readonly surface: 'web' | 'browser' | 'email' | 'mcp'; readonly id: string }> = [];
    try {
      expect((await callRpc(daemon1.url, daemon1.token, 'modules.setEnabled', { moduleId: 'mod-triggers', enabled: true })).ok).toBe(true);
      const proj = daemon1.engine.upsertProject({ name: 'R10TrigProj', path: wsDir });

      const grantRes = await callRpc<{ id: string; digest: string }>(daemon1.url, daemon1.token, 'triggers.grants.register', {
        id: 'r10-grant',
        description: 'Echo marker for R10 trigger test',
        command: 'echo',
        args: ['r10-grant-ran'],
        cwd: wsDir,
        confirmedBy: 'owner',
      });
      expect(grantRes.ok).toBe(true);

      const promptRule = await callRpc(daemon1.url, daemon1.token, 'triggers.create', {
        name: 'R10PromptRule',
        eventType: 'turn.completed',
        operator: 'contains',
        contains: 'DONE_R10_TRIG_MATCH',
        actionPrompt: 'Follow-up triggered turn',
        cooldownMs: 0,
      });
      expect(promptRule.ok).toBe(true);

      const grantRule = await callRpc(daemon1.url, daemon1.token, 'triggers.create', {
        name: 'R10GrantRule',
        eventType: 'turn.completed',
        operator: 'contains',
        contains: 'DONE_R10_TRIG_MATCH',
        actionPrompt: 'Execute pinned grant',
        grantId: grantRes.result!.id,
        grantDigest: grantRes.result!.digest,
        cooldownMs: 0,
      });
      expect(grantRule.ok).toBe(true);

      ownerSessionId = daemon1.engine.createSession({ projectId: proj.id, title: 'Clean Owner Session' }).id;
      for (const surface of ['web', 'browser', 'email', 'mcp'] as const) {
        const s = daemon1.engine.createSession({ projectId: proj.id, title: `Exposed ${surface}` });
        daemon1.sink.saveExposure(s.id, {
          surface,
          origin: `${surface}://untrusted.example/item`,
          at: Date.now(),
        });
        exposedSessions.push({ surface, id: s.id });
      }
    } finally {
      await daemon1.stop();
    }

    // Step 2: Restart daemon so ExposureTracker hydrates all 4 persisted exposures cleanly from SQLite
    const daemon2 = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      dbPath,
      writeDiscoveryFile: false,
      customDrivers: [makeStubDriver()],
    });

    const waitTurnDone = (sessionId: string): Promise<void> =>
      new Promise<void>((resolve) => {
        const unsub = daemon2.sink.subscribe((env) => {
          if (env.sessionId === sessionId && env.event.type === 'turn.completed') {
            unsub();
            resolve();
          }
        });
      });

    const waitNextTriggerCompleted = (): Promise<string> =>
      new Promise<string>((resolve) => {
        const unsub = daemon2.sink.subscribe((env) => {
          if (env.event.type === 'turn.completed' && env.sessionId) {
            const s = daemon2.sink.getSession(env.sessionId);
            if (s?.title.startsWith('Trigger:')) {
              unsub();
              resolve(env.sessionId);
            }
          }
        });
      });

    try {
      // Confirm all 4 untrusted exposures are loaded in ExposureTracker
      for (const entry of exposedSessions) {
        const expRes = await callRpc<{ exposures: Array<{ surface: string }> }>(daemon2.url, daemon2.token, 'exposure.list', {
          sessionId: entry.id,
        });
        expect(expRes.ok).toBe(true);
        expect(expRes.result?.exposures.some((e) => e.surface === entry.surface)).toBe(true);
      }

      // 1. Run turns on ALL 4 exposed sessions (web, browser, email, mcp) — MUST produce ZERO firings, ZERO spawned sessions, ZERO grant executions!
      for (const entry of exposedSessions) {
        const done = waitTurnDone(entry.id);
        expect((await callRpc(daemon2.url, daemon2.token, 'turn.send', {
          sessionId: entry.id,
          content: `exposed-${entry.surface}-payload`,
        })).ok).toBe(true);
        await done;
      }

      // 2. Non-vacuous proof: send a turn on the clean owner session; wait for its spawned Trigger session to complete.
      //    When this completes, ONLY the single owner turn may appear in firings (2 firings: 1 prompt rule + 1 grant rule) and 1 spawned trigger session!
      const ownerTriggerDone = waitNextTriggerCompleted();
      const ownerDone = waitTurnDone(ownerSessionId);
      expect((await callRpc(daemon2.url, daemon2.token, 'turn.send', {
        sessionId: ownerSessionId,
        content: 'clean-owner-baseline',
      })).ok).toBe(true);
      await ownerDone;
      await ownerTriggerDone;

      const triggerSessionsAfterExposed = daemon2.sink.listSessions().filter((s) => s.title.startsWith('Trigger:'));
      expect(triggerSessionsAfterExposed).toHaveLength(1);

      const firingsRes = await callRpc<{ firings: Array<{ status: string; observationSample: string; grantId?: string }> }>(
        daemon2.url,
        daemon2.token,
        'triggers.firings',
        { limit: 50 },
      );
      expect(firingsRes.ok).toBe(true);
      const firings = firingsRes.result?.firings ?? [];
      // Exactly 2 firings (prompt rule + grant rule) — BOTH strictly from clean-owner-baseline, ZERO from any exposed session!
      expect(firings).toHaveLength(2);
      for (const f of firings) {
        expect(f.observationSample).toContain('clean-owner-baseline');
        for (const entry of exposedSessions) {
          expect(f.observationSample).not.toContain(`exposed-${entry.surface}-payload`);
        }
      }
      expect(firings.filter((f) => f.grantId === 'r10-grant' && f.status === 'grant_executed')).toHaveLength(1);

      // 3. Clearing exposure on the 'web' session restores trigger eligibility (proves suppression is strictly driven by exposure.isExposed)
      const webSessionId = exposedSessions[0]!.id;
      expect((await callRpc(daemon2.url, daemon2.token, 'exposure.clear', { sessionId: webSessionId })).ok).toBe(true);
      const clearedTriggerDone = waitNextTriggerCompleted();
      const clearedTurnDone = waitTurnDone(webSessionId);
      expect((await callRpc(daemon2.url, daemon2.token, 'turn.send', {
        sessionId: webSessionId,
        content: 'after-exposure-clear',
      })).ok).toBe(true);
      await clearedTurnDone;
      await clearedTriggerDone;

      expect(daemon2.sink.listSessions().filter((s) => s.title.startsWith('Trigger:'))).toHaveLength(2);
    } finally {
      await daemon2.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('mcp.servers.add and mcp.servers.remove evict cached external DriverSessions and retry startSession on concurrent MCP changes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r10-mcp-evict-'));
    const dataDir = join(dir, 'data');
    const wsDir = join(dir, 'ws');
    mkdirSync(wsDir, { recursive: true });

    const mcpServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        if (req.method === 'DELETE') return new Response(null, { status: 200 });
        const body = (await req.json()) as { id?: number | string; method?: string };
        if (body.method === 'server/discover') return new Response(null, { status: 405 });
        if (body.method === 'initialize') {
          return Response.json(
            {
              jsonrpc: '2.0',
              id: body.id,
              result: {
                protocolVersion: '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'r10-ext-mcp', version: '1.0.0' },
              },
            },
            { headers: { 'Mcp-Session-Id': 'r10-mcp-sess' } },
          );
        }
        if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
        if (body.method === 'tools/list') {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'r10_ping',
                  description: 'R10 ping tool',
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

    let extStartCount = 0;
    let extStopCount = 0;
    const extStartMcpSnapshots: Array<readonly DriverMcpServerSpec[]> = [];

    let pauseNextExtStart = false;
    let extStartEntered!: () => void;
    let extStartEnteredPromise = new Promise<void>((r) => { extStartEntered = r; });
    let releaseExtStart!: () => void;
    let extStartGate = new Promise<void>((r) => { releaseExtStart = r; });

    const extDriver: AgentDriver = {
      id: 'claude-code',
      displayName: 'R10 External Stub',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return {
          id: 'claude-code',
          displayName: 'R10 External Stub',
          installed: true,
          authenticated: true,
          models: ['claude-sonnet-4'],
          capabilities: this.capabilities,
        };
      },
      async startSession(opts) {
        extStartCount += 1;
        extStartMcpSnapshots.push(opts.mcpServers ? [...opts.mcpServers] : []);
        if (pauseNextExtStart) {
          pauseNextExtStart = false;
          extStartEntered();
          await extStartGate;
        }
        return {
          driverId: 'claude-code',
          sessionId: opts.sessionId,
          async sendTurn(prompt) {
            return { content: `ext-reply:${prompt}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {
            extStopCount += 1;
          },
        };
      },
    };

    let nativeStartCount = 0;
    let nativeStopCount = 0;
    const nativeStub: AgentDriver = {
      id: 'native',
      displayName: 'R10 Native Stub',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return {
          id: 'native',
          displayName: 'R10 Native Stub',
          installed: true,
          authenticated: true,
          models: ['native-test'],
          capabilities: this.capabilities,
        };
      },
      async startSession(opts) {
        nativeStartCount += 1;
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt) {
            return { content: `native-reply:${prompt}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {
            nativeStopCount += 1;
          },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [nativeStub, extDriver],
    });

    const waitTurnDone = (sessionId: string): Promise<void> =>
      new Promise<void>((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId === sessionId && env.event.type === 'turn.completed') {
            unsub();
            resolve();
          }
        });
      });

    try {
      const proj = daemon.engine.upsertProject({ name: 'R10McpProj', path: wsDir });
      const extSession = daemon.engine.createSession({
        projectId: proj.id,
        title: 'External CLI Session',
        driverId: 'claude-code',
      });
      const nativeSession = daemon.engine.createSession({
        projectId: proj.id,
        title: 'Native Session',
        driverId: 'native',
      });

      // Add ext-mcp with a synthetic header secret
      const add1 = await callRpc(daemon.url, daemon.token, 'mcp.servers.add', {
        id: 'ext-mcp',
        transport: 'http',
        url: mcpUrl,
        cwd: wsDir,
        headers: { 'X-Ext-Auth': 'synthetic-ext-mcp-header-val' },
      });
      expect(add1.ok).toBe(true);

      // Turn 1 on external driver sees ext-mcp + its secret; native session also starts
      let done = waitTurnDone(extSession.id);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: extSession.id, content: 'turn-1' })).ok).toBe(true);
      await done;

      done = waitTurnDone(nativeSession.id);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: nativeSession.id, content: 'native-1' })).ok).toBe(true);
      await done;

      expect(extStartCount).toBe(1);
      expect(extStopCount).toBe(0);
      expect(nativeStartCount).toBe(1);
      expect(nativeStopCount).toBe(0);
      const extSpec = extStartMcpSnapshots[0]?.find((m) => m.id === 'ext-mcp');
      expect(extSpec).toBeDefined();
      expect(extSpec?.url).toContain('/mcp/up/ext-mcp');
      expect(extSpec?.headers?.['Authorization']).toMatch(/^Bearer gv_mcpgw_/);
      expect(extSpec?.headers?.['X-Ext-Auth']).toBeUndefined();

      // Remove ext-mcp -> MUST immediately evict & stop external DriverSession (leaving native untouched)
      const rem1 = await callRpc<{ removed: boolean }>(daemon.url, daemon.token, 'mcp.servers.remove', { id: 'ext-mcp' });
      expect(rem1.ok).toBe(true);
      expect(rem1.result?.removed).toBe(true);
      expect(extStopCount).toBe(1);
      expect(nativeStopCount).toBe(0);

      // Turn 2 on external driver MUST recreate DriverSession WITHOUT ext-mcp or its deleted secret!
      done = waitTurnDone(extSession.id);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: extSession.id, content: 'turn-2' })).ok).toBe(true);
      await done;
      expect(extStartCount).toBe(2);
      expect(extStopCount).toBe(1);
      expect(extStartMcpSnapshots[1]).toEqual([]);
      expect(JSON.stringify(extStartMcpSnapshots[1])).not.toContain('ext-mcp');
      expect(JSON.stringify(extStartMcpSnapshots[1])).not.toContain('synthetic-ext-mcp-header-val');

      // Native session reuses cached DriverSession across MCP changes (native reads live tools registry)
      done = waitTurnDone(nativeSession.id);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: nativeSession.id, content: 'native-2' })).ok).toBe(true);
      await done;
      expect(nativeStartCount).toBe(1);
      expect(nativeStopCount).toBe(0);

      // Adding a new MCP server ALSO evicts cached external DriverSession immediately
      const add2 = await callRpc(daemon.url, daemon.token, 'mcp.servers.add', {
        id: 'ext-mcp-v2',
        transport: 'http',
        url: mcpUrl,
        cwd: wsDir,
        headers: { 'X-Ext-Auth': 'synthetic-ext-mcp-v2-val' },
      });
      expect(add2.ok).toBe(true);
      expect(extStopCount).toBe(2);

      // Concurrent startSession race: mcp.servers.remove happens while startSession is in flight -> daemon stops stale session & retries with fresh mcpServers!
      pauseNextExtStart = true;
      extStartEnteredPromise = new Promise<void>((r) => { extStartEntered = r; });
      extStartGate = new Promise<void>((r) => { releaseExtStart = r; });

      const turn3Done = waitTurnDone(extSession.id);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: extSession.id, content: 'turn-3-race' })).ok).toBe(true);
      await extStartEnteredPromise;
      // Attempt 1 captured ext-mcp-v2; remove ext-mcp-v2 BEFORE startSession resolves
      expect(extStartCount).toBe(3);
      expect(extStartMcpSnapshots[2]?.some((m) => m.id === 'ext-mcp-v2')).toBe(true);

      const rem2 = await callRpc<{ removed: boolean }>(daemon.url, daemon.token, 'mcp.servers.remove', { id: 'ext-mcp-v2' });
      expect(rem2.ok).toBe(true);
      expect(rem2.result?.removed).toBe(true);

      releaseExtStart();
      await turn3Done;

      // Attempt 1 was stopped due to mcpConfigGeneration mismatch and attempt 2 started with empty mcpServers
      expect(extStartCount).toBe(4);
      expect(extStopCount).toBe(3);
      expect(extStartMcpSnapshots[3]).toEqual([]);
    } finally {
      await daemon.stop();
      mcpServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('expired browser cookie sessions stop receiving passive WS (send & sendRaw) and SSE events immediately before background timers run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r10-cookie-passive-'));
    const dataDir = join(dir, 'data');
    const wsDir = join(dir, 'ws');
    mkdirSync(wsDir, { recursive: true });

    let fakeNow = 1_700_000_000_000;
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      browserSessionTtlMs: 1_000,
      // Keep periodic sweep far in the future so background timers do NOT run during the test
      browserSessionSweepIntervalMs: 60_000,
      now: () => fakeNow,
      customDrivers: [],
    });

    try {
      const origin = daemon.url;
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-peer-links', enabled: true })).ok).toBe(true);
      const proj = daemon.engine.upsertProject({ name: 'R10CookieProj', path: wsDir });

      // 1. Obtain owner HttpOnly browser cookie (expires at fakeNow + 1000)
      const ownerLogin = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, Origin: origin },
      });
      expect(ownerLogin.status).toBe(200);
      const ownerCookie = extractSessionCookie(ownerLogin);
      expect(ownerCookie.startsWith('gv_session=')).toBe(true);

      // 2. Obtain peer-link HttpOnly browser cookie (exercises WS `send`, since peerWs omits `sendRaw`)
      const peerLink = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'R10 Peer Cookie',
        url: 'https://peer-r10.example.test',
        linkOrigin: 'peer-r10.example.test',
        requestedCeiling: 'ask',
      });
      expect(peerLink.ok).toBe(true);
      const peerLogin = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${peerLink.result!.bearerToken}`, Origin: origin },
      });
      expect(peerLogin.status).toBe(200);
      const peerCookie = extractSessionCookie(peerLogin);
      expect(peerCookie.startsWith('gv_session=')).toBe(true);

      // 3. Connect passive Owner WS (`sendRaw`), passive Peer WS (`send`), and passive Owner SSE (`sendEvent`)
      const ownerWs = await openCookieWs(daemon.wsUrl, ownerCookie, origin);
      const ownerWsMessages: string[] = [];
      let resolveOwnerBefore!: () => void;
      const ownerBeforePromise = new Promise<void>((r) => { resolveOwnerBefore = r; });
      const ownerWsClosePromise = new Promise<{ code: number; reason: string }>((resolve) => {
        ownerWs.addEventListener('close', (ev) => resolve({ code: ev.code, reason: ev.reason }), { once: true });
      });
      ownerWs.addEventListener('message', (ev) => {
        const text = typeof ev.data === 'string' ? ev.data : '';
        ownerWsMessages.push(text);
        if (text.includes('BEFORE_EXPIRY_MARKER')) resolveOwnerBefore();
      });

      const peerWs = await openCookieWs(daemon.wsUrl, peerCookie, origin);
      const peerWsMessages: string[] = [];
      let resolvePeerBefore!: () => void;
      const peerBeforePromise = new Promise<void>((r) => { resolvePeerBefore = r; });
      const peerWsClosePromise = new Promise<{ code: number; reason: string }>((resolve) => {
        peerWs.addEventListener('close', (ev) => resolve({ code: ev.code, reason: ev.reason }), { once: true });
      });
      peerWs.addEventListener('message', (ev) => {
        const text = typeof ev.data === 'string' ? ev.data : '';
        peerWsMessages.push(text);
        if (text.includes('BEFORE_EXPIRY_MARKER')) resolvePeerBefore();
      });

      const sseRes = await fetch(`${daemon.url}/api/events?sinceSeq=0`, {
        headers: { Origin: origin, Cookie: ownerCookie },
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.body).toBeTruthy();
      const sseReader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = '';
      const readSseUntil = async (needle: string): Promise<void> => {
        while (!sseBuffer.includes(needle)) {
          const chunk = await sseReader.read();
          if (chunk.done) break;
          sseBuffer += decoder.decode(chunk.value, { stream: true });
        }
      };

      // Subscribe both WS clients to live events (hello/subscribe)
      ownerWs.send(JSON.stringify({ kind: 'subscribe', sinceSeq: 0 }));
      peerWs.send(JSON.stringify({ kind: 'subscribe', sinceSeq: 0 }));

      // Wait for initial SSE snapshot so SSE stream is live and subscribed
      await readSseUntil('event: snapshot');

      // 4. Non-vacuous baseline BEFORE expiry: all 3 passive streams receive BEFORE_EXPIRY_MARKER
      fakeNow += 500;
      const beforeSess = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.id,
        title: 'BEFORE_EXPIRY_MARKER',
      });
      expect(beforeSess.ok).toBe(true);
      await Promise.all([ownerBeforePromise, peerBeforePromise, readSseUntil('BEFORE_EXPIRY_MARKER')]);
      expect(sseBuffer).toContain('BEFORE_EXPIRY_MARKER');

      // 5. Advance virtual clock PAST cookie TTL (background 60s sweep & 20s SSE keepalive have NOT run!)
      fakeNow += 2_000;

      // Emit a sensitive event AFTER expiry: ZERO passive streams may receive it, and ALL 3 must close immediately!
      const afterSess = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.id,
        title: 'AFTER_EXPIRY_SECRET_LEAK',
      });
      expect(afterSess.ok).toBe(true);

      const [ownerClosed, peerClosed] = await Promise.all([ownerWsClosePromise, peerWsClosePromise]);
      expect(ownerClosed.code).toBe(4001);
      expect(peerClosed.code).toBe(4001);

      // Drain remaining SSE chunks until stream closes cleanly
      while (true) {
        const chunk = await sseReader.read();
        if (chunk.done) break;
        sseBuffer += decoder.decode(chunk.value, { stream: true });
      }

      expect(ownerWsMessages.some((m) => m.includes('AFTER_EXPIRY_SECRET_LEAK'))).toBe(false);
      expect(peerWsMessages.some((m) => m.includes('AFTER_EXPIRY_SECRET_LEAK'))).toBe(false);
      expect(sseBuffer).not.toContain('AFTER_EXPIRY_SECRET_LEAK');

      // Subsequent HTTP RPC with the expired cookie is also rejected with 401
      const afterRpc = await callRpc(daemon.url, daemon.token, 'shell.snapshot', {}, ownerCookie, origin);
      expect(afterRpc.status).toBe(401);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('DaemonAutoUpdater preserves <binary>.previous when post-swap hooks throw or checkNow() is re-entered after updated', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r10-updater-'));
    try {
      const makeFeedFetch = (
        getVersion: () => { readonly version: string; readonly bytes: Uint8Array<ArrayBuffer> },
        onDownload: () => void,
      ): typeof fetch =>
        (async (input: string | URL | Request): Promise<Response> => {
          const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const cur = getVersion();
          if (u.endsWith('/latest')) {
            const sha = createHash('sha256').update(cur.bytes).digest('hex');
            return Response.json({
              version: cur.version,
              assetUrl: 'https://93.184.216.34/downloads/goodvibes-daemon',
              sha256: sha,
            });
          }
          onDownload();
          return new Response(cur.bytes, { status: 200 });
        }) as typeof fetch;

      const v2Bytes = new TextEncoder().encode('NEW_V2_BINARY');
      const v3Bytes = new TextEncoder().encode('NEW_V3_BINARY');

      // Part A: `onInstalled` throws AFTER live binary swap -> handover still completes, updater is paused, and second checkNow() does NOT overwrite `.previous`
      {
        const binPath = join(dir, 'daemon-a');
        writeFileSync(binPath, 'OLD_V1_BINARY', 'utf8');
        let feedVer = { version: '4.2.2', bytes: v2Bytes };
        let downloads = 0;
        let restartCalls = 0;
        const updater = new DaemonAutoUpdater({
          enabled: true,
          currentVersion: '4.1.0',
          binaryPath: binPath,
          releasesLatestUrl: 'https://93.184.216.34/releases/latest',
          isIdle: () => true,
          fetchImpl: makeFeedFetch(() => feedVer, () => { downloads += 1; }),
          onInstalled: () => {
            throw new Error('synthetic post-swap onInstalled error');
          },
          requestRestart: () => {
            restartCalls += 1;
            return { ok: true };
          },
        });

        const res1 = await updater.checkNow();
        expect(res1.status).toBe('updated');
        expect(restartCalls).toBe(1);
        expect(updater.getStatus().paused).toBe(true);
        expect(readFileSync(binPath, 'utf8')).toBe('NEW_V2_BINARY');
        expect(readFileSync(`${binPath}.previous`, 'utf8')).toBe('OLD_V1_BINARY');

        // Re-entering checkNow() with a newer release MUST return paused and NEVER overwrite `.previous` with `NEW_V2_BINARY`
        feedVer = { version: '4.3.0', bytes: v3Bytes };
        const res2 = await updater.checkNow();
        expect(res2).toEqual({ status: 'paused' });
        expect(downloads).toBe(1);
        expect(readFileSync(binPath, 'utf8')).toBe('NEW_V2_BINARY');
        expect(readFileSync(`${binPath}.previous`, 'utf8')).toBe('OLD_V1_BINARY');
      }

      // Part B: `onReceipt` throws AFTER live binary swap -> handover still completes, updater stays paused, and `.previous` remains `OLD_V1_BINARY`
      {
        const binPath = join(dir, 'daemon-b');
        writeFileSync(binPath, 'OLD_V1_BINARY', 'utf8');
        let feedVer = { version: '4.2.2', bytes: v2Bytes };
        let downloads = 0;
        let restartCalls = 0;
        const updater = new DaemonAutoUpdater({
          enabled: true,
          currentVersion: '4.1.0',
          binaryPath: binPath,
          releasesLatestUrl: 'https://93.184.216.34/releases/latest',
          isIdle: () => true,
          fetchImpl: makeFeedFetch(() => feedVer, () => { downloads += 1; }),
          onReceipt: () => {
            throw new Error('synthetic post-swap onReceipt error');
          },
          requestRestart: () => {
            restartCalls += 1;
            return { ok: true };
          },
        });

        const res1 = await updater.checkNow();
        expect(res1.status).toBe('updated');
        expect(restartCalls).toBe(1);
        expect(updater.getStatus().paused).toBe(true);
        expect(readFileSync(binPath, 'utf8')).toBe('NEW_V2_BINARY');
        expect(readFileSync(`${binPath}.previous`, 'utf8')).toBe('OLD_V1_BINARY');

        feedVer = { version: '4.3.0', bytes: v3Bytes };
        const res2 = await updater.checkNow();
        expect(res2).toEqual({ status: 'paused' });
        expect(downloads).toBe(1);
        expect(readFileSync(`${binPath}.previous`, 'utf8')).toBe('OLD_V1_BINARY');
      }

      // Part C: Healthy `{ status: 'updated' }` return keeps `paused === true` so duplicate `checkNow()` before process exit cannot clobber `.previous`
      {
        const binPath = join(dir, 'daemon-c');
        writeFileSync(binPath, 'OLD_V1_BINARY', 'utf8');
        let feedVer = { version: '4.2.2', bytes: v2Bytes };
        let downloads = 0;
        const updater = new DaemonAutoUpdater({
          enabled: true,
          currentVersion: '4.1.0',
          binaryPath: binPath,
          releasesLatestUrl: 'https://93.184.216.34/releases/latest',
          isIdle: () => true,
          fetchImpl: makeFeedFetch(() => feedVer, () => { downloads += 1; }),
          requestRestart: () => ({ ok: true }),
        });

        const res1 = await updater.checkNow();
        expect(res1.status).toBe('updated');
        expect(updater.getStatus().paused).toBe(true);
        expect(readFileSync(binPath, 'utf8')).toBe('NEW_V2_BINARY');
        expect(readFileSync(`${binPath}.previous`, 'utf8')).toBe('OLD_V1_BINARY');

        feedVer = { version: '4.3.0', bytes: v3Bytes };
        const res2 = await updater.checkNow();
        expect(res2).toEqual({ status: 'paused' });
        expect(downloads).toBe(1);
        expect(readFileSync(binPath, 'utf8')).toBe('NEW_V2_BINARY');
        expect(readFileSync(`${binPath}.previous`, 'utf8')).toBe('OLD_V1_BINARY');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
