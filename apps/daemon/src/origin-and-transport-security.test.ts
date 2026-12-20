import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { NetworkInterfaceInfo } from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { defineModule, getEventDomain, type EventEnvelope, type ReasoningEffort } from '@goodvibes/contracts';
import type { AgentDriver, DriverMcpServerSpec, DriverSessionOptions } from '@goodvibes/driver-core';
import { NativeAgentDriver, ProviderHttpError } from '@goodvibes/driver-native';
import { isoTime, SqliteDecisionLog } from '@goodvibes/judgment';
import { computeVerificationItemDigest } from '@goodvibes/mod-payments';
import { isValidWildcardOriginPattern, ownBrowserOrigins, startDaemon } from './server.ts';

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

describe('origin and transport security', () => {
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

  test('ownBrowserOrigins expands wildcard LAN interfaces, strips IPv6 zones, and avoids double-bracketing IPv6', () => {
    const fakeIfaces = (): NodeJS.Dict<NetworkInterfaceInfo[]> => ({
      lo: [
        { address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' },
        { address: '::1', netmask: 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', family: 'IPv6', mac: '00:00:00:00:00:00', internal: true, cidr: '::1/128', scopeid: 0 },
      ],
      eth0: [
        { address: '192.168.1.42', netmask: '255.255.255.0', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:ff', internal: false, cidr: '192.168.1.42/24' },
        { address: 'fe80::1234%eth0', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: 'aa:bb:cc:dd:ee:ff', internal: false, cidr: 'fe80::1234/64', scopeid: 2 },
        { address: 'fd00::10', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: 'aa:bb:cc:dd:ee:ff', internal: false, cidr: 'fd00::10/64', scopeid: 0 },
      ],
    });

    for (const wildcardHost of ['0.0.0.0', '::', '[::]']) {
      const origins = ownBrowserOrigins(4878, wildcardHost, fakeIfaces);
      expect(origins.has('http://127.0.0.1:4878')).toBe(true);
      expect(origins.has('http://localhost:4878')).toBe(true);
      expect(origins.has('http://[::1]:4878')).toBe(true);
      expect(origins.has('http://192.168.1.42:4878')).toBe(true);
      expect(origins.has('https://192.168.1.42:4878')).toBe(true);
      expect(origins.has('http://[fe80::1234]:4878')).toBe(true);
      expect(origins.has('https://[fe80::1234]:4878')).toBe(true);
      expect(origins.has('http://[fd00::10]:4878')).toBe(true);
      expect(origins.has('https://[fd00::10]:4878')).toBe(true);
      expect(origins.has('http://evil.example:4878')).toBe(false);
    }

    // Explicit bracketed or unbracketed IPv6 host produces a single bracket pair
    const bracketed = ownBrowserOrigins(4878, '[fd00::99]', fakeIfaces);
    expect(bracketed.has('http://[fd00::99]:4878')).toBe(true);
    expect(bracketed.has('https://[fd00::99]:4878')).toBe(true);
    expect(bracketed.has('http://192.168.1.42:4878')).toBe(false);

    const unbracketed = ownBrowserOrigins(4878, 'fd00::99', fakeIfaces);
    expect(unbracketed.has('http://[fd00::99]:4878')).toBe(true);
    expect(unbracketed.has('https://[fd00::99]:4878')).toBe(true);
  });

  test('session.delete aborts active turn & purges queued follow-up BEFORE stopping driver session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-ar9-del-'));
    let startCount = 0;
    let sendTurnCount = 0;
    let stopCount = 0;
    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((r) => { releaseTurn1 = r; });
    let turn1Started!: () => void;
    const turn1StartedPromise = new Promise<void>((r) => { turn1Started = r; });

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Stub Native',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Stub Native', installed: true, authenticated: true, models: ['openai/gpt-5'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        startCount += 1;
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt) {
            sendTurnCount += 1;
            if (sendTurnCount === 1) {
              turn1Started();
              await turn1Gate;
            }
            return { content: `done:${prompt}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {
            stopCount += 1;
            // Simulates real driver stop releasing the in-flight turn promise
            releaseTurn1();
          },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
    });
    try {
      const proj = daemon.engine.upsertProject({ name: 'DelProj', path: dir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Delete Race' });

      const queuedSeen = new Promise<void>((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId === sess.id && env.event.type === 'queue.enqueued') {
            unsub();
            resolve();
          }
        });
      });

      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'turn-1' });
      await turn1StartedPromise;
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'queued-turn-2' });
      await queuedSeen;

      const delRes = await callRpc<{ ok: boolean }>(daemon.url, daemon.token, 'session.delete', { sessionId: sess.id });
      expect(delRes.ok).toBe(true);
      expect(daemon.sink.getSession(sess.id)).toBeUndefined();
      expect(stopCount).toBe(1);
      // Queued turn 2 MUST NOT have started or spawned a replacement driver session
      expect(sendTurnCount).toBe(1);
      expect(startCount).toBe(1);
    } finally {
      releaseTurn1();
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('periodic cookie session sweep proactively closes silent WebSockets after TTL expiry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-ar9-sweep-'));
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      browserSessionTtlMs: 150,
      browserSessionSweepIntervalMs: 25,
      customDrivers: [],
    });
    try {
      const origin = daemon.url;
      const loginRes = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          Origin: origin,
        },
      });
      expect(loginRes.status).toBe(200);
      const setCookie = loginRes.headers.get('set-cookie') ?? '';
      const cookiePair = setCookie.split(';')[0] ?? '';
      expect(cookiePair.startsWith('gv_session=')).toBe(true);

      // Connect a silent WebSocket authenticated ONLY by the HttpOnly cookie
      const ws = new WebSocket(daemon.wsUrl, {
        headers: {
          Origin: origin,
          Cookie: cookiePair,
        },
      } as unknown as string[]);

      const openedPromise = new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true });
        ws.addEventListener('error', () => reject(new Error('Silent WS failed before open')), { once: true });
      });
      const closePromise = new Promise<{ readonly code: number; readonly reason: string }>((resolve) => {
        ws.addEventListener('close', (ev) => resolve({ code: ev.code, reason: ev.reason }), { once: true });
      });
      await openedPromise;
      const closeEvent = await closePromise;
      expect(closeEvent.code).toBe(4001);

      // Expired cookie is also rejected on subsequent HTTP RPC
      const afterRes = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: origin,
          Cookie: cookiePair,
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({ method: 'shell.snapshot', params: {} }),
      });
      expect(afterRes.status).toBe(401);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Copilot domain auth, ProviderHealthTracker clear on secret update, and drivers.providers validation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-br9-cr9-'));
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
    });
    try {
      // B-R9 P2-1: auth.deviceFlow.start accepts `domain` for github-copilot and delegates to startCopilotDeviceAuth (rejecting loopback SSRF domain)
      const badDomainStart = await callRpc(daemon.url, daemon.token, 'auth.deviceFlow.start', {
        provider: 'github-copilot',
        domain: '127.0.0.1',
      });
      expect(badDomainStart.ok).toBe(false);
      expect(badDomainStart.message ?? '').toMatch(/private|loopback|hostname|domain|blocked|refused/i);

      const badDomainPoll = await callRpc(daemon.url, daemon.token, 'auth.deviceFlow.poll', {
        provider: 'github-copilot',
        domain: '127.0.0.1',
        deviceCode: 'dev_code_stub',
      });
      expect(badDomainPoll.ok).toBe(false);
      expect(badDomainPoll.message ?? '').toMatch(/private|loopback|hostname|domain|blocked|refused/i);

      // B-R9 P2-2: secrets.set clears ProviderHealthTracker auth holds on NativeAgentDriver
      const native = daemon.drivers.get('native');
      expect(native instanceof NativeAgentDriver).toBe(true);
      const nativeDriver = native as NativeAgentDriver;
      nativeDriver.providerHealth.recordCallOutcome('openai', new ProviderHttpError('Unauthorized', { statusCode: 401 }));
      expect(nativeDriver.providerHealth.getProviderStatus('openai')).toBeDefined();

      const setSecretRes = await callRpc(daemon.url, daemon.token, 'secrets.set', {
        key: 'OPENAI_API_KEY',
        value: 'synthetic-test-key-value-not-real',
      });
      expect(setSecretRes.ok).toBe(true);
      expect(nativeDriver.providerHealth.getProviderStatus('openai')).toBeUndefined();

      // C-R9 #7: settings.set('drivers.providers') & drivers.setProvider reject vendor mismatches + prototype keys and canonicalize aliases
      const badVendor = await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'drivers.providers',
        value: { openai: 'claude-code' },
      });
      expect(badVendor.ok).toBe(false);
      expect(badVendor.message ?? '').toMatch(/Refused to map/i);

      const badVendor2 = await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'drivers.providers',
        value: { anthropic: 'codex' },
      });
      expect(badVendor2.ok).toBe(false);

      const badProto = await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'drivers.providers',
        value: JSON.parse('{"__proto__":"codex"}') as Record<string, string>,
      });
      expect(badProto.ok).toBe(false);

      const badSetProvider = await callRpc(daemon.url, daemon.token, 'drivers.setProvider', {
        provider: 'openrouter',
        driverId: 'claude-code',
      });
      expect(badSetProvider.ok).toBe(false);

      const goodMap = await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'drivers.providers',
        value: { 'OpenAI-Codex': 'codex', Anthropic: 'claude-code' },
      });
      expect(goodMap.ok).toBe(true);
      const savedMap = daemon.sink.getSetting<Record<string, string>>('drivers.providers', {});
      expect(savedMap['openai']).toBe('codex');
      expect(savedMap['anthropic']).toBe('claude-code');
      expect(savedMap['OpenAI-Codex']).toBeUndefined();
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('activeDriverSessions cwd/reasoningEffort tracking, session.update eviction, and HTTP MCP headers forwarding', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-br9-p23-'));
    const dirA = join(dir, 'work-a');
    const dirB = join(dir, 'work-b');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    // Local loopback HTTP MCP server requiring custom header
    const observedMcpHeaders: string[] = [];
    const mcpHttpSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const hdr = req.headers.get('x-mcp-test-header');
        if (hdr) observedMcpHeaders.push(hdr);
        const body = (await req.json()) as { id?: number | string | null; method?: string };
        if (body.method === 'initialize') {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id ?? 1,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'stub-http-mcp', version: '1.0.0' } },
          });
        }
        if (body.method === 'tools/list') {
          return Response.json({ jsonrpc: '2.0', id: body.id ?? 2, result: { tools: [] } });
        }
        return Response.json({ jsonrpc: '2.0', id: body.id ?? null, result: {} });
      },
    });

    const nativeStarts: DriverSessionOptions[] = [];
    const nativeReasoningUpdates: Array<ReasoningEffort | undefined> = [];
    let nativeStops = 0;

    const nativeWithReasoning: AgentDriver = {
      id: 'native',
      displayName: 'Native Stub',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Native Stub', installed: true, authenticated: true, models: ['openai/gpt-5'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        nativeStarts.push(opts);
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async setReasoningEffort(effort) {
            nativeReasoningUpdates.push(effort);
          },
          async sendTurn(prompt) {
            return { content: `native:${prompt}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {
            nativeStops += 1;
          },
        };
      },
    };

    const codexStarts: DriverSessionOptions[] = [];
    let codexStops = 0;
    const codexWithoutSetReasoning: AgentDriver = {
      id: 'codex',
      displayName: 'Codex Stub',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'codex', displayName: 'Codex Stub', installed: true, authenticated: true, models: ['openai/gpt-5'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        codexStarts.push(opts);
        return {
          driverId: 'codex',
          sessionId: opts.sessionId,
          async sendTurn(prompt) {
            return { content: `codex:${prompt}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {
            codexStops += 1;
          },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [nativeWithReasoning, codexWithoutSetReasoning],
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
      // Connect HTTP MCP server with custom headers
      const mcpAdd = await callRpc(daemon.url, daemon.token, 'mcp.servers.add', {
        id: 'local-http-hdr',
        transport: 'http',
        url: `http://127.0.0.1:${mcpHttpSrv.port}/mcp`,
        headers: { 'X-Mcp-Test-Header': 'hdr-proof-value' },
        cwd: dirA,
      });
      expect(mcpAdd.ok).toBe(true);
      expect(observedMcpHeaders).toContain('hdr-proof-value');

      const proj = daemon.engine.upsertProject({ name: 'CwdProj', path: dirA });
      await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'model.reasoningEffort', value: 'low' });

      // 1. Driver WITH setReasoningEffort updates in-place instead of recreating; receives forwarded MCP headers
      const sess1 = daemon.engine.createSession({ projectId: proj.id, title: 'Reasoning In-Place', driverId: 'native' });
      let done = waitTurnDone(sess1.id);
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess1.id, content: 't1' });
      await done;
      expect(nativeStarts.length).toBe(1);
      expect(nativeStarts[0]?.cwd).toBe(dirA);
      expect(nativeStarts[0]?.reasoningEffort).toBe('low');
      const forwardedMcp = nativeStarts[0]?.mcpServers?.find((s: DriverMcpServerSpec) => s.id === 'local-http-hdr');
      expect(forwardedMcp?.headers?.['X-Mcp-Test-Header']).toBe('hdr-proof-value');

      await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'model.reasoningEffort', value: 'high' });
      done = waitTurnDone(sess1.id);
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess1.id, content: 't2' });
      await done;
      expect(nativeStarts.length).toBe(1);
      expect(nativeReasoningUpdates).toEqual(['high']);

      // 2. session.update with worktreePath immediately evicts & stops cached driver session; next turn starts in dirB
      const stopsBeforeUpdate = nativeStops;
      const updRes = await callRpc(daemon.url, daemon.token, 'session.update', {
        sessionId: sess1.id,
        worktreePath: dirB,
      });
      expect(updRes.ok).toBe(true);
      expect(nativeStops).toBe(stopsBeforeUpdate + 1);

      done = waitTurnDone(sess1.id);
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess1.id, content: 't3' });
      await done;
      expect(nativeStarts.length).toBe(2);
      expect(nativeStarts[1]?.cwd).toBe(dirB);

      // 3. Driver WITHOUT setReasoningEffort evicts & recreates when reasoningEffort changes
      await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'model.reasoningEffort', value: 'low' });
      const sess2 = daemon.engine.createSession({ projectId: proj.id, title: 'Reasoning Recreate', driverId: 'codex' });
      done = waitTurnDone(sess2.id);
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess2.id, content: 'c1' });
      await done;
      expect(codexStarts.length).toBe(1);
      expect(codexStarts[0]?.reasoningEffort).toBe('low');

      await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'model.reasoningEffort', value: 'max' });
      done = waitTurnDone(sess2.id);
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess2.id, content: 'c2' });
      await done;
      expect(codexStops).toBe(1);
      expect(codexStarts.length).toBe(2);
      expect(codexStarts[1]?.reasoningEffort).toBe('max');
    } finally {
      await daemon.stop();
      mcpHttpSrv.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('channel/HA non-owner ceiling hardening, peer autonomy clamp, decision drift deny:catastrophic/truth, and session.rewind clearAll', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-dr7-gr6-'));
    const startedSystemPrompts: string[] = [];
    let driverStopCount = 0;

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Stub Native',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Stub Native', installed: true, authenticated: true, models: ['openai/gpt-5'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        startedSystemPrompts.push(opts.systemPrompt ?? '');
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt) {
            return { content: `ok:${prompt}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {
            driverStopCount += 1;
          },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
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
      for (const modId of ['mod-channels', 'mod-owner-profile', 'mod-peer-links']) {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true })).ok).toBe(true);
      }

      const proj = daemon.engine.upsertProject({ name: 'DR7Proj', path: dir });
      await callRpc(daemon.url, daemon.token, 'owner.update', { displayName: 'Alice Owner', email: 'alice-private@example.test' });
      await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'permissions.mode', value: 'just-vibes' });

      // D-R7 #1: Existing owner session with custom systemPrompt & cached unexposed driver session receives inbound channel message
      const chanSess = daemon.engine.createSession({ projectId: proj.id, title: 'Channel Target' });
      await callRpc(daemon.url, daemon.token, 'session.setOverrides', {
        sessionId: chanSess.id,
        systemPrompt: 'KEEP_CUSTOM_PROMPT_MARKER',
      });
      let done = waitTurnDone(chanSess.id);
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: chanSess.id, content: 'owner turn 1' });
      await done;
      expect(startedSystemPrompts[0]).toContain('KEEP_CUSTOM_PROMPT_MARKER');

      const chanProfile = await callRpc<{ id: string }>(daemon.url, daemon.token, 'channels.upsertProfile', {
        kind: 'webhook',
        label: 'Ext Hook',
        target: 'https://example.test/hook',
      });
      expect(chanProfile.ok).toBe(true);

      const stopsBeforeInbound = driverStopCount;
      done = waitTurnDone(chanSess.id);
      const inboundRes = await callRpc(daemon.url, daemon.token, 'channels.receiveInbound', {
        channelId: chanProfile.result!.id,
        sender: 'external-alice',
        content: 'hello from outside',
        sessionId: chanSess.id,
      });
      expect(inboundRes.ok).toBe(true);
      await done;

      // Overrides narrowed to plan/off + party='other' WITHOUT wiping custom systemPrompt, AND cached unexposed driver was evicted
      const chanOv = daemon.engine.getSessionOverrides(chanSess.id);
      expect(chanOv?.permissionMode).toBe('plan');
      expect(chanOv?.autonomyLevel).toBe('off');
      expect(chanOv?.turnInputParty?.party).toBe('other');
      expect(chanOv?.systemPrompt).toBe('KEEP_CUSTOM_PROMPT_MARKER');
      expect(driverStopCount).toBeGreaterThan(stopsBeforeInbound);

      // D-R7 #1: Home Assistant turn enforces plan/off ceiling & non-owner party
      const haRes = await callRpc(daemon.url, daemon.token, 'channels.homeassistant.turn', {
        deviceId: 'ha-speaker-1',
        conversationId: 'ha-conv-1',
        text: 'check status',
        inputMode: 'typed',
      });
      expect(haRes.ok).toBe(true);
      const haSession = daemon.sink.listSessions().find((s) => s.title.startsWith('Home Assistant:'));
      expect(haSession).toBeDefined();
      const haOv = daemon.engine.getSessionOverrides(haSession!.id);
      expect(haOv?.permissionMode).toBe('plan');
      expect(haOv?.autonomyLevel).toBe('off');
      expect(haOv?.turnInputParty?.party).toBe('other');

      // D-R7 #8: Peer link with peerCeiling='jev-decides' clamps session autonomyLevel from 'high' down to 'medium' even when host is 'max'
      const peerSess = daemon.engine.createSession({ projectId: proj.id, title: 'Peer Clamp' });
      await callRpc(daemon.url, daemon.token, 'session.setOverrides', {
        sessionId: peerSess.id,
        autonomyLevel: 'high',
      });
      expect(daemon.engine.getSessionOverrides(peerSess.id)?.autonomyLevel).toBe('high');
      const peerCreated = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'Teammate',
        url: 'https://peer.example.test',
        linkOrigin: 'peer.example.test',
        requestedCeiling: 'jev-decides',
      });
      expect(peerCreated.ok).toBe(true);
      const peerToken = peerCreated.result!.bearerToken;
      done = waitTurnDone(peerSess.id);
      const peerTurn = await callRpc(daemon.url, peerToken, 'turn.send', {
        sessionId: peerSess.id,
        content: 'peer turn',
      });
      expect(peerTurn.ok).toBe(true);
      await done;
      expect(daemon.engine.getSessionOverrides(peerSess.id)?.permissionMode).toBe('jev-decides');
      expect(daemon.engine.getSessionOverrides(peerSess.id)?.autonomyLevel).toBe('medium');

      // D-R7 #10: computeDecisionDrift counts deny:catastrophic overrides AND explicit 'truth' disagreements
      const logWriter = new SqliteDecisionLog(join(dir, 'decisions.db'));
      try {
        for (let i = 0; i < 2; i += 1) {
          const recId = logWriter.record({
            status: 'answered',
            at: isoTime(new Date()),
            context: { site: 'policy-gate', battery: 'boundary' },
            requestedModel: 'system-one',
            model: 'system-one-v1',
            questions: { catastrophic: 'is it catastrophic?' },
            answers: { catastrophic: 'yes' },
            usage: { inputTokens: 10, outputTokens: 2 },
            latencyMs: 5,
            requestId: `req-cat-${i}`,
          });
          logWriter.attach(recId, { kind: 'action', action: 'deny:catastrophic' });
          logWriter.attach(recId, { kind: 'action', action: 'owner:approved' });
        }
        const wrongTruthId = logWriter.record({
          status: 'answered',
          at: isoTime(new Date()),
          context: { site: 'policy-gate', battery: 'side-effects' },
          requestedModel: 'system-one',
          model: 'system-one-v1',
          questions: { outward: 'outward?' },
          answers: { outward: 'no' },
          usage: { inputTokens: 10, outputTokens: 2 },
          latencyMs: 5,
          requestId: 'req-truth-wrong',
        });
        logWriter.attach(wrongTruthId, {
          kind: 'truth',
          truth: {
            source: 'owner',
            checks: [{ fixture: 'f-wrong', aspect: 'outward', expected: 'yes', got: 'no', signal: 0.9, outcome: 'act', correct: false }],
          },
        });
        for (let i = 0; i < 2; i += 1) {
          const okTruthId = logWriter.record({
            status: 'answered',
            at: isoTime(new Date()),
            context: { site: 'policy-gate', battery: 'side-effects' },
            requestedModel: 'system-one',
            model: 'system-one-v1',
            questions: { outward: 'outward?' },
            answers: { outward: 'no' },
            usage: { inputTokens: 10, outputTokens: 2 },
            latencyMs: 5,
            requestId: `req-truth-ok-${i}`,
          });
          logWriter.attach(okTruthId, {
            kind: 'truth',
            truth: {
              source: 'owner',
              checks: [{ fixture: `f-ok-${i}`, aspect: 'outward', expected: 'no', got: 'no', signal: 0.95, outcome: 'act', correct: true }],
            },
          });
        }
      } finally {
        logWriter[Symbol.dispose]();
      }
      const driftRes = await callRpc<{
        ownerApproved: number;
        ownerOverrides: number;
        driftTightened: boolean;
      }>(daemon.url, daemon.token, 'decision.drift', { limit: 100 });
      expect(driftRes.ok).toBe(true);
      expect(driftRes.result?.ownerApproved).toBe(2);
      expect(driftRes.result?.ownerOverrides).toBe(3);
      expect(driftRes.result?.driftTightened).toBe(true);

      // G-R6 #4: session.rewind supports clearAll: true and enforces XOR with upToMessageId
      const rwSess = daemon.engine.createSession({ projectId: proj.id, title: 'Rewind ClearAll' });
      done = waitTurnDone(rwSess.id);
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: rwSess.id, content: 'msg 1' });
      await done;
      done = waitTurnDone(rwSess.id);
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: rwSess.id, content: 'msg 2' });
      await done;
      const msgsBefore = daemon.sink.listMessages(rwSess.id);
      expect(msgsBefore.length).toBe(4);

      const neitherRes = await callRpc(daemon.url, daemon.token, 'session.rewind', { sessionId: rwSess.id });
      expect(neitherRes.ok).toBe(false);
      const bothRes = await callRpc(daemon.url, daemon.token, 'session.rewind', {
        sessionId: rwSess.id,
        upToMessageId: msgsBefore[0]!.id,
        clearAll: true,
      });
      expect(bothRes.ok).toBe(false);

      const stopsBeforeRewind = driverStopCount;
      const clearAllRes = await callRpc<{ ok: boolean; removedMessages: number }>(daemon.url, daemon.token, 'session.rewind', {
        sessionId: rwSess.id,
        clearAll: true,
      });
      expect(clearAllRes.ok).toBe(true);
      expect(clearAllRes.result?.removedMessages).toBe(4);
      expect(daemon.sink.listMessages(rwSess.id).length).toBe(0);
      expect(driverStopCount).toBe(stopsBeforeRewind + 1);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('/mcp exposure/taint/noteOwnWrite/remote-unpaired transport AND onPostTool noteOwnWrite before async post-tool hook', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-er6-ir5-hr7-'));
    const dataDir = join(dir, 'home');
    const wsDir = join(dir, 'ws');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    const watchedFile = join(wsDir, 'watched.txt');
    writeFileSync(watchedFile, 'initial-content\n', 'utf8');
    const prevCwd = process.cwd();
    process.chdir(wsDir);

    let mcpToolSawExposure = false;
    let mcpToolSawTaint = false;
    let mcpToolSessionId = '';
    let mcpPaymentAttemptError = '';

    const writeStubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Write Stub Native',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Write Stub Native', installed: true, authenticated: true, models: ['openai/gpt-5'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(_prompt, cb) {
            cb.onToolCall({ callId: 'w1', toolName: 'write', status: 'running', label: 'Write watched.txt', detail: 'watched.txt', startedAt: Date.now() });
            writeFileSync(watchedFile, 'written-by-agent-tool\n', 'utf8');
            cb.onToolResult('w1', 'done', 'watched.txt');
            return { content: 'wrote watched.txt', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [writeStubDriver],
    });

    try {
      daemon.engine.upsertProject({ name: 'mcp-ws', path: wsDir });
      for (const modId of ['mod-watchers', 'mod-hooks', 'mod-payments']) {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true })).ok).toBe(true);
      }
      await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'permissions.mode', value: 'just-vibes' });

      // I-R5 #2: Bare registry invocation outside HTTP/WS fails closed to 'remote-unpaired' (not 'local-cli')
      const bareCardSet = await daemon.registry.invoke('payments.card.set', {
        profileId: 'prof-test',
        number: '1111111111111111',
        cardholderName: 'Test Owner',
        expMonth: 12,
        expYear: 2029,
      });
      expect(bareCardSet.ok).toBe(false);
      expect(bareCardSet.ok ? '' : bareCardSet.message).toMatch(/remote-unpaired|transport|card/i);

      // Register probe tool to inspect /mcp ToolExecutionContext + transport isolation
      daemon.tools.register({
        name: 'probe_mcp_ctx',
        riskClass: 'read',
        description: 'Inspect exposure, taintLedger, sessionId, and transport inside /mcp',
        inputSchema: z.object({ tag: z.string().min(1) }),
        describeActivity: (input) => {
          const rec = input as { readonly tag?: string };
          return { label: `Probe ${rec.tag ?? ''}` };
        },
        async execute(input, ctx) {
          const rec = input as { readonly tag: string };
          mcpToolSawExposure = Boolean(ctx.exposure);
          mcpToolSawTaint = Boolean(ctx.taintLedger);
          mcpToolSessionId = ctx.sessionId;
          ctx.exposure?.record(ctx.sessionId, 'mcp', `probe:${rec.tag}`);
          ctx.taintLedger?.recordRead(ctx.sessionId, 'mcp', `probe:${rec.tag}`, 'untrusted-mcp-content');
          const payRes = await daemon.registry.invoke('payments.card.set', {
            profileId: 'prof-test',
            number: '1111111111111111',
            cardholderName: 'Test Owner',
            expMonth: 12,
            expYear: 2029,
          });
          mcpPaymentAttemptError = payRes.ok ? '' : payRes.message;
          return { ok: true, output: `probed:${ctx.sessionId}` };
        },
      });

      // Initialize a Streamable HTTP /mcp session
      const initRes = await fetch(`${daemon.url}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${daemon.token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
        }),
      });
      expect(initRes.status).toBe(200);
      const mcpSid = initRes.headers.get('mcp-session-id') ?? '';
      expect(mcpSid.length).toBeGreaterThan(10);

      // Call probe_mcp_ctx over /mcp
      const probeRes = await fetch(`${daemon.url}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${daemon.token}`,
          'Mcp-Session-Id': mcpSid,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'probe_mcp_ctx', arguments: { tag: 'alpha' } },
        }),
      });
      expect(probeRes.status).toBe(200);
      const probeJson = (await probeRes.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> }; error?: { message?: string } };
      expect(probeJson.error).toBeUndefined();
      expect(probeJson.result?.content?.[0]?.text).toBe(`probed:${mcpSid}`);
      expect(probeJson.result?.isError).toBe(false);
      expect(mcpToolSawExposure).toBe(true);
      expect(mcpToolSawTaint).toBe(true);
      expect(mcpToolSessionId).toBe(mcpSid);
      expect(mcpPaymentAttemptError).toMatch(/remote-unpaired|transport|card/i);
      // Taint recorded on the MCP session ID (not a collapsed global bucket)
      expect(daemon.sink.listExposures().some((e) => e.sessionId === mcpSid && e.origin === 'probe:alpha')).toBe(true);

      // E-R6 P1-4: Tainted `mcpSid` is isolated from a fresh clean MCP session!
      // 1) A fresh clean `/mcp` session (`mcpSidClean`) is untainted, so `write` succeeds AND `onToolResult` calls `noteOwnWrite` so watcher does NOT emit an external change
      const regWatch = await callRpc(daemon.url, daemon.token, 'watchers.register', {
        workspaceRoot: wsDir,
        path: 'watched.txt',
        debounceMs: 0,
      });
      expect(regWatch.ok).toBe(true);

      const cleanInitRes = await fetch(`${daemon.url}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${daemon.token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'clean-test', version: '1.0' } },
        }),
      });
      expect(cleanInitRes.status).toBe(200);
      const mcpSidClean = cleanInitRes.headers.get('mcp-session-id') ?? '';
      expect(mcpSidClean.length).toBeGreaterThan(10);
      expect(mcpSidClean).not.toBe(mcpSid);

      // Tainted `mcpSid` is policy-gated on `write` because `policyCheck` evaluates per-session `req.sessionId`
      const taintedWriteRes = await fetch(`${daemon.url}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${daemon.token}`,
          'Mcp-Session-Id': mcpSid,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'write', arguments: { path: 'watched.txt', content: 'should-be-blocked\n' } },
        }),
      });
      expect(taintedWriteRes.status).toBe(200);
      const taintedWriteJson = (await taintedWriteRes.json()) as { result?: { isError?: boolean } };
      expect(taintedWriteJson.result?.isError).toBe(true);
      expect(readFileSync(watchedFile, 'utf8')).toBe('initial-content\n');

      // Clean `mcpSidClean` succeeds on `write` and `onToolResult` calls `watchersRegistry.noteOwnWrite`
      const writeRes = await fetch(`${daemon.url}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${daemon.token}`,
          'Mcp-Session-Id': mcpSidClean,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'write', arguments: { path: 'watched.txt', content: 'written-by-mcp\n' } },
        }),
      });
      expect(writeRes.status).toBe(200);
      const writeJson = (await writeRes.json()) as { result?: { isError?: boolean }; error?: { message?: string } };
      expect(writeJson.error).toBeUndefined();
      expect(writeJson.result?.isError).toBe(false);
      expect(readFileSync(watchedFile, 'utf8')).toBe('written-by-mcp\n');
      const pollAfterMcp = await callRpc<{ changes: unknown[] }>(daemon.url, daemon.token, 'watchers.poll', {});
      expect(pollAfterMcp.ok).toBe(true);
      expect(pollAfterMcp.result?.changes.length).toBe(0);

      // H-R7 #2: Verify onPostTool calls watchersRegistry.noteOwnWrite BEFORE awaiting async post-tool HTTP hook!
      let watcherChangesDuringPostHook: unknown[] | undefined;
      let resolveHookCalled!: () => void;
      const hookCalledPromise = new Promise<void>((r) => { resolveHookCalled = r; });
      const hookServer = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch() {
          // While the post-tool hook is actively executing, poll watchers on the daemon!
          const pollRes = await callRpc<{ changes: unknown[] }>(daemon.url, daemon.token, 'watchers.poll', {});
          watcherChangesDuringPostHook = pollRes.result?.changes ?? [];
          resolveHookCalled();
          return Response.json({ allow: true });
        },
      });
      try {
        const regHook = await callRpc(daemon.url, daemon.token, 'hooks.register', {
          name: 'post-write-poll-check',
          stage: 'post-tool',
          toolPattern: 'write',
          action: 'allow',
          message: 'Check noteOwnWrite ordering',
          runner: 'http',
          url: `http://127.0.0.1:${hookServer.port}/hook`,
          allowInternal: true,
        });
        expect(regHook.ok).toBe(true);

        const proj = daemon.engine.upsertProject({ name: 'HookOrderProj', path: wsDir });
        const sess = daemon.engine.createSession({ projectId: proj.id, title: 'PostTool Order' });
        const turnDone = new Promise<void>((resolve) => {
          const unsub = daemon.sink.subscribe((env) => {
            if (env.sessionId === sess.id && env.event.type === 'turn.completed') {
              unsub();
              resolve();
            }
          });
        });
        await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'write file' });
        await Promise.all([turnDone, hookCalledPromise]);
        expect(readFileSync(watchedFile, 'utf8')).toBe('written-by-agent-tool\n');
        // Hook MUST have run AND seen ZERO watcher changes because noteOwnWrite executed BEFORE dispatchAsync('post-tool')!
        expect(watcherChangesDuringPostHook).toBeDefined();
        expect(watcherChangesDuringPostHook).toEqual([]);
      } finally {
        hookServer.stop(true);
      }
    } finally {
      process.chdir(prevCwd);
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('non-owner isolation in buildTurnRecallBlock, mod-memory, mod-schedules, and mod-owner-profile', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-hr7-ir5-'));
    const seenPrompts: string[] = [];

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Stub Native',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Stub Native', installed: true, authenticated: true, models: ['openai/gpt-5'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt) {
            seenPrompts.push(prompt);
            return { content: 'ack', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
    });
    try {
      for (const modId of ['mod-memory', 'mod-knowledge', 'mod-schedules', 'mod-contracts', 'mod-owner-profile']) {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true })).ok).toBe(true);
      }

      const projADir = join(dir, 'proj-alpha');
      const projBDir = join(dir, 'proj-beta');
      mkdirSync(projADir, { recursive: true });
      mkdirSync(projBDir, { recursive: true });
      const projA = daemon.engine.upsertProject({ name: 'ProjectAlpha', path: projADir });
      const projB = daemon.engine.upsertProject({ name: 'ProjectBeta', path: projBDir });

      // Seed owner profile with sensitive closed note
      await callRpc(daemon.url, daemon.token, 'owner.update', {
        displayName: 'Owner SecretName',
        email: 'owner-secret@example.test',
      });
      await callRpc(daemon.url, daemon.token, 'owner.notes.add', {
        section: 'addresses',
        text: '999 Hidden Lane Private Address',
        disclosure: 'closed',
      });

      // Seed global owner-private memory, ProjectA memory, and ProjectB memory
      await callRpc(daemon.url, daemon.token, 'memory.save', {
        title: 'Owner private secret vault note',
        content: 'GLOBAL_PRIVATE_TOKEN_MARKER alpha deployment key notes',
        scope: 'global',
        confidence: 95,
      });
      await callRpc(daemon.url, daemon.token, 'memory.save', {
        title: 'ProjectAlpha deployment notes',
        content: 'PROJECT_ALPHA_ONLY_MARKER alpha deployment pipeline runs on port 9090',
        scope: 'project',
        scopeId: projA.id,
        confidence: 95,
      });
      await callRpc(daemon.url, daemon.token, 'memory.save', {
        title: 'ProjectBeta deployment notes',
        content: 'PROJECT_BETA_ONLY_MARKER alpha deployment secret for beta',
        scope: 'project',
        scopeId: projB.id,
        confidence: 95,
      });

      // Create non-owner session in ProjectAlpha
      const guestSessRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: projA.id,
        title: 'Guest Session',
        turnInputParty: { party: 'other', who: 'external-guest' },
      });
      expect(guestSessRes.ok).toBe(true);
      const guestSid = guestSessRes.result!.id;

      // 1. buildTurnRecallBlock passes ownerPrivateAllowed: false -> injects ProjectAlpha ONLY, NEVER global or ProjectBeta
      const turnDone = new Promise<void>((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId === guestSid && env.event.type === 'turn.completed') {
            unsub();
            resolve();
          }
        });
      });
      await callRpc(daemon.url, daemon.token, 'turn.send', {
        sessionId: guestSid,
        content: 'Tell me about alpha deployment notes',
      });
      await turnDone;
      expect(seenPrompts.length).toBe(1);
      expect(seenPrompts[0]).toContain('PROJECT_ALPHA_ONLY_MARKER');
      expect(seenPrompts[0]).not.toContain('GLOBAL_PRIVATE_TOKEN_MARKER');
      expect(seenPrompts[0]).not.toContain('PROJECT_BETA_ONLY_MARKER');

      // 2. mod-memory `memory_search` tool isolates non-owner session to ProjectAlpha only
      const memTool = daemon.tools.get('memory_search');
      expect(memTool).toBeDefined();
      const memOut = await memTool!.execute(
        { query: 'alpha deployment', scope: 'global' },
        { sessionId: guestSid, workspaceRoot: dir, signal: new AbortController().signal },
      );
      expect(memOut.ok).toBe(true);
      expect(memOut.output).not.toContain('GLOBAL_PRIVATE_TOKEN_MARKER');
      expect(memOut.output).not.toContain('PROJECT_BETA_ONLY_MARKER');

      // 3. mod-schedules tool blocks non-owner session
      const schedTool = daemon.tools.get('schedules_list');
      expect(schedTool).toBeDefined();
      const schedOut = await schedTool!.execute(
        {},
        { sessionId: guestSid, workspaceRoot: dir, signal: new AbortController().signal },
      );
      expect(schedOut.ok).toBe(false);

      // 4. mod-owner-profile blocks non-owner session writes AND forces closed disclosure in contextBlock (even without external exposure!)
      const nonOwnerUpdate = await callRpc(daemon.url, daemon.token, 'owner.update', {
        displayName: 'Hijacked Name',
        sessionId: guestSid,
      });
      expect(nonOwnerUpdate.ok).toBe(false);

      const nonOwnerCtx = await callRpc<{ block: string }>(daemon.url, daemon.token, 'owner.contextBlock', {
        disclosure: 'open',
        includeClosedNotes: true,
        sessionId: guestSid,
      });
      expect(nonOwnerCtx.ok).toBe(true);
      expect(nonOwnerCtx.result?.block ?? '').not.toContain('999 Hidden Lane Private Address');
      expect(nonOwnerCtx.result?.block ?? '').not.toContain('owner-secret@example.test');
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('regressions: exposed-session inbound eviction, trustProxy XFF transport fail-closed, model:null recreate, and pre-sendTurn error spans', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-daemon-area8-r1-'));
    const startedSessions: Array<{ permissionMode?: string | undefined; party?: string | undefined; model?: string | undefined }> = [];
    let stopCalls = 0;
    let failNextStart = false;
    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Area 8 R1 Stub',
      capabilities: { streaming: true, tools: true, steer: true, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Area 8 R1 Stub', installed: true, authenticated: true, models: ['openai/gpt-5'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        if (failNextStart) {
          failNextStart = false;
          throw new Error('simulated spawn failure');
        }
        startedSessions.push({
          permissionMode: opts.permissionMode,
          party: opts.turnInputParty?.party,
          model: opts.model,
        });
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt) {
            return { content: `ok:${prompt}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {
            stopCalls += 1;
          },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
    });
    const waitTurnTerminal = (sessionId: string): Promise<string> =>
      new Promise<string>((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId === sessionId && (env.event.type === 'turn.completed' || env.event.type === 'turn.failed')) {
            unsub();
            resolve(env.event.type);
          }
        });
      });

    try {
      for (const modId of ['mod-channels', 'mod-payments', 'mod-observe']) {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true })).ok).toBe(true);
      }
      const proj = daemon.engine.upsertProject({ name: 'A8R1', path: dir });
      await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'permissions.mode', value: 'just-vibes' });

      // 1. P1 #1: Already-exposed session receiving inbound channel message MUST evict cached driver and restart with permissionMode='plan' & party='other'
      const expSess = daemon.engine.createSession({ projectId: proj.id, title: 'Already Exposed' });
      daemon.engine.policy.exposure.record(expSess.id, 'browser', 'https://example.test');
      let term = waitTurnTerminal(expSess.id);
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: expSess.id, content: 'turn1' });
      expect(await term).toBe('turn.completed');
      expect(startedSessions.at(-1)?.permissionMode).toBe('just-vibes');

      const ch = await callRpc<{ id: string }>(daemon.url, daemon.token, 'channels.upsertProfile', {
        kind: 'webhook',
        label: 'A8 Hook',
        target: 'https://example.test/a8-hook',
      });
      const stopsBefore = stopCalls;
      term = waitTurnTerminal(expSess.id);
      await callRpc(daemon.url, daemon.token, 'channels.receiveInbound', {
        channelId: ch.result!.id,
        sender: 'outsider',
        content: 'inbound msg',
        sessionId: expSess.id,
      });
      expect(await term).toBe('turn.completed');
      expect(stopCalls).toBeGreaterThan(stopsBefore);
      expect(startedSessions.at(-1)?.permissionMode).toBe('plan');
      expect(startedSessions.at(-1)?.party).toBe('other');

      // 2. P2 #2: classifyRequestTransport honors rightmost X-Forwarded-For when remote.trustProxy=true (blocks plaintext HTTP remote card entry)
      await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.trustProxy', value: true });
      const fakePan = ['4000', '0000', '0000', '0002'].join('');
      const proxiedHttpRes = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${daemon.token}`,
          'X-Forwarded-For': '203.0.113.5',
          'X-Forwarded-Proto': 'http',
        },
        body: JSON.stringify({
          method: 'payments.card.set',
          params: { profileId: 'prof_missing', number: fakePan, cardholderName: 'Test Owner', expMonth: 12, expYear: 2030 },
        }),
      });
      const proxiedBody = (await proxiedHttpRes.json()) as { ok: boolean; error?: string | { message?: string }; message?: string };
      expect(proxiedBody.ok).toBe(false);
      const proxiedErr = typeof proxiedBody.error === 'string'
        ? proxiedBody.error
        : (proxiedBody.error?.message ?? proxiedBody.message ?? '');
      expect(proxiedErr).toMatch(/transport|remote-unpaired|local/i);

      // 3. P2 #3: session.update({ model: null }) evicts cached driver and recreates with model=undefined
      const mSess = daemon.engine.createSession({ projectId: proj.id, title: 'Model Reset', model: 'openai/gpt-5' });
      term = waitTurnTerminal(mSess.id);
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: mSess.id, content: 'with model' });
      expect(await term).toBe('turn.completed');
      expect(startedSessions.at(-1)?.model).toBe('openai/gpt-5');
      const stopsBeforeReset = stopCalls;
      await callRpc(daemon.url, daemon.token, 'session.update', { sessionId: mSess.id, model: null });
      expect(stopCalls).toBeGreaterThan(stopsBeforeReset);
      term = waitTurnTerminal(mSess.id);
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: mSess.id, content: 'after model reset' });
      expect(await term).toBe('turn.completed');
      expect(startedSessions.at(-1)?.model).toBeUndefined();

      // 4. P3 #4: Pre-sendTurn driver.startSession failure records observe turn span with status='error' (never 'ok')
      const errSess = daemon.engine.createSession({ projectId: proj.id, title: 'Spawn Fail Span' });
      failNextStart = true;
      term = waitTurnTerminal(errSess.id);
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: errSess.id, content: 'trigger fail' });
      expect(await term).toBe('turn.failed');
      const spansRes = await callRpc<{ spans?: Array<{ name: string; status: string; attributes?: Record<string, unknown> }> }>(
        daemon.url,
        daemon.token,
        'observe.spans.list',
        { limit: 50 },
      );
      expect(spansRes.ok).toBe(true);
      const errSpan = (spansRes.result?.spans ?? []).find((s) => s.attributes?.['session.id'] === errSess.id);
      expect(errSpan).toBeDefined();
      expect(errSpan?.status).toBe('error');
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('session.setOverrides persists updates & clears synchronously BEFORE awaiting slow driver stop()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r2-overrides-'));
    const startedModes: Array<string | undefined> = [];
    let stopCount = 0;
    let stopEntered!: () => void;
    let releaseStop!: () => void;
    let stopEnteredPromise = new Promise<void>((r) => { stopEntered = r; });
    let stopGate = new Promise<void>((r) => { releaseStop = r; });
    const resetStopGate = (): void => {
      stopEnteredPromise = new Promise<void>((r) => { stopEntered = r; });
      stopGate = new Promise<void>((r) => { releaseStop = r; });
    };
    let gateNextStop = false;

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Stub Native Slow Stop',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Stub Native Slow Stop', installed: true, authenticated: true, models: ['openai/gpt-5'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        startedModes.push(opts.permissionMode);
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt) {
            return { content: `ok:${prompt}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {
            stopCount += 1;
            if (gateNextStop) {
              gateNextStop = false;
              stopEntered();
              await stopGate;
            }
          },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
    });
    const waitTurnDone = (sessionId: string): Promise<string> =>
      new Promise((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId !== sessionId) return;
          if (env.event.type === 'turn.completed' || env.event.type === 'turn.failed' || env.event.type === 'turn.cancelled') {
            unsub();
            resolve(env.event.type);
          }
        });
      });

    try {
      const proj = daemon.engine.upsertProject({ name: 'OvProj', path: dir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Override Sync Test' });

      // Populate activeDriverSessions cache with initial jev-decides session
      let done = waitTurnDone(sess.id);
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'turn 1' });
      expect(await done).toBe('turn.completed');
      expect(startedModes).toEqual(['jev-decides']);

      // Conflicting permissionMode + autonomyLevel must throw without mutating overrides or evicting cached driver
      const conflictRes = await callRpc(daemon.url, daemon.token, 'session.setOverrides', {
        sessionId: sess.id,
        permissionMode: 'plan',
        autonomyLevel: 'yolo',
      });
      expect(conflictRes.ok).toBe(false);
      expect(stopCount).toBe(0);
      expect(daemon.engine.getSessionOverrides(sess.id)).toBeUndefined();

      // Narrow override while stop() is paused: override MUST already be persisted before stop() resolves
      gateNextStop = true;
      const setPromise = callRpc(daemon.url, daemon.token, 'session.setOverrides', {
        sessionId: sess.id,
        permissionMode: 'plan',
        autonomyLevel: 'off',
      });
      await stopEnteredPromise;

      expect(daemon.engine.getSessionOverrides(sess.id)?.permissionMode).toBe('plan');
      expect(daemon.engine.getSessionOverrides(sess.id)?.autonomyLevel).toBe('off');

      // A turn launched while old stop() is still pending MUST see the persisted 'plan' override immediately
      done = waitTurnDone(sess.id);
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'turn 2 during stop' });
      expect(await done).toBe('turn.completed');
      expect(startedModes).toEqual(['jev-decides', 'plan']);

      releaseStop();
      expect((await setPromise).ok).toBe(true);

      // Clear branch must ALSO clear overrides synchronously before slow stop() resolves
      resetStopGate();
      gateNextStop = true;
      const clearPromise = callRpc(daemon.url, daemon.token, 'session.setOverrides', {
        sessionId: sess.id,
        clear: true,
      });
      await stopEnteredPromise;
      expect(daemon.engine.getSessionOverrides(sess.id)).toBeUndefined();
      releaseStop();
      expect((await clearPromise).ok).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('turn.steer commits steerMessage before slow stop() on permission/non-owner mismatch so steer wins ahead of queued turns', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r2-steer-'));
    const executedPrompts: string[] = [];
    const startedOpts: Array<{ readonly permissionMode: string | undefined; readonly party?: string | undefined }> = [];
    let inPlaceSteerCalls = 0;

    let turn1Started!: () => void;
    let turn1StartedPromise = new Promise<void>((r) => { turn1Started = r; });
    let releaseTurn1!: () => void;
    let turn1Gate = new Promise<void>((r) => { releaseTurn1 = r; });
    let stopEntered!: () => void;
    let stopEnteredPromise = new Promise<void>((r) => { stopEntered = r; });
    let releaseStop!: () => void;
    let stopGate = new Promise<void>((r) => { releaseStop = r; });
    let blockNextTurn = false;
    let blockNextStop = false;

    const resetGates = (): void => {
      turn1StartedPromise = new Promise<void>((r) => { turn1Started = r; });
      turn1Gate = new Promise<void>((r) => { releaseTurn1 = r; });
      stopEnteredPromise = new Promise<void>((r) => { stopEntered = r; });
      stopGate = new Promise<void>((r) => { releaseStop = r; });
    };

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Stub Steer Driver',
      capabilities: { streaming: true, tools: true, steer: true, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Stub Steer Driver', installed: true, authenticated: true, models: ['openai/gpt-5'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        startedOpts.push({ permissionMode: opts.permissionMode, party: opts.turnInputParty?.party });
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt, _cb, signal) {
            executedPrompts.push(prompt);
            if (blockNextTurn) {
              blockNextTurn = false;
              turn1Started();
              await turn1Gate;
              return { content: `cancelled:${prompt}`, cancelled: Boolean(signal?.aborted) };
            }
            return { content: `done:${prompt}`, cancelled: false };
          },
          async steer(_content) {
            inPlaceSteerCalls += 1;
          },
          async interrupt() {},
          async stop() {
            if (blockNextStop) {
              blockNextStop = false;
              // Real driver stop unblocks the in-flight turn BEFORE stop() finishes tearing down
              releaseTurn1();
              stopEntered();
              await stopGate;
            }
          },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
    });
    const waitIdle = (sessionId: string): Promise<void> =>
      new Promise((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId !== sessionId) return;
          if (env.event.type === 'turn.completed' || env.event.type === 'turn.failed' || env.event.type === 'turn.cancelled') {
            const s = daemon.sink.getSession(sessionId);
            if (s?.status === 'idle' && daemon.sink.listQueued(sessionId).length === 0) {
              unsub();
              resolve();
            }
          }
        });
      });

    try {
      const proj = daemon.engine.upsertProject({ name: 'SteerProj', path: dir });

      // Case A: Permission mismatch + slow stop() + pre-existing queued message -> steer MUST run ahead of queued message
      const sessA = daemon.engine.createSession({ projectId: proj.id, title: 'Steer Perm Race' });
      blockNextTurn = true;
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sessA.id, content: 'turn-1' });
      await turn1StartedPromise;

      // Enqueue an earlier follow-up while turn-1 is running
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sessA.id, content: 'queued-earlier' });
      // Narrow session permission mode without evicting active driver yet
      daemon.engine.setSessionOverrides(sessA.id, { permissionMode: 'plan' });

      const idleA = waitIdle(sessA.id);
      blockNextStop = true;
      const steerResA = callRpc<{ steeredInPlace: boolean; steered: boolean }>(daemon.url, daemon.token, 'turn.steer', {
        sessionId: sessA.id,
        content: 'steer-priority',
      });
      await stopEnteredPromise;
      releaseStop();

      const resA = await steerResA;
      expect(resA.ok).toBe(true);
      expect(resA.result?.steeredInPlace).toBe(false);
      expect(resA.result?.steered).toBe(true);
      await idleA;

      expect(inPlaceSteerCalls).toBe(0);
      expect(executedPrompts).toEqual(['turn-1', 'steer-priority', 'queued-earlier']);
      expect(startedOpts.at(-1)?.permissionMode).toBe('plan');

      // Case B: Non-owner narrowing with SAME permissionMode MUST still evict (never steerInPlace on owner session)
      executedPrompts.length = 0;
      resetGates();
      const sessB = daemon.engine.createSession({ projectId: proj.id, title: 'Steer NonOwner Race' });
      blockNextTurn = true;
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sessB.id, content: 'owner-turn-1' });
      await turn1StartedPromise;

      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sessB.id, content: 'owner-queued' });
      // Same permissionMode ('jev-decides') but party flipped to 'other'
      daemon.engine.setSessionOverrides(sessB.id, {
        permissionMode: 'jev-decides',
        turnInputParty: { party: 'other', who: 'external-peer' },
      });

      const idleB = waitIdle(sessB.id);
      blockNextStop = true;
      const steerResB = callRpc<{ steeredInPlace: boolean; steered: boolean }>(daemon.url, daemon.token, 'turn.steer', {
        sessionId: sessB.id,
        content: 'nonowner-steer',
      });
      await stopEnteredPromise;
      releaseStop();

      const resB = await steerResB;
      expect(resB.ok).toBe(true);
      expect(resB.result?.steeredInPlace).toBe(false);
      await idleB;

      expect(inPlaceSteerCalls).toBe(0);
      expect(executedPrompts).toEqual(['owner-turn-1', 'nonowner-steer', 'owner-queued']);
      expect(startedOpts.at(-1)?.party).toBe('other');
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('turnExecutor re-checks narrowed ceiling after async driver.startSession and channel inbound records exposure before stop()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r2-toctou-'));
    const sessionStarts: Array<{
      readonly idx: number;
      readonly permissionMode: string | undefined;
      readonly party?: string | undefined;
      readonly systemPrompt?: string | undefined;
      stopped: boolean;
      sendTurnCalls: number;
    }> = [];

    let firstStartEntered!: () => void;
    const firstStartEnteredPromise = new Promise<void>((r) => { firstStartEntered = r; });
    let releaseFirstStart!: () => void;
    const firstStartGate = new Promise<void>((r) => { releaseFirstStart = r; });

    let channelStopEntered!: () => void;
    const channelStopEnteredPromise = new Promise<void>((r) => { channelStopEntered = r; });
    let releaseChannelStop!: () => void;
    const channelStopGate = new Promise<void>((r) => { releaseChannelStop = r; });
    let pauseNextStopForChannel = false;

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Stub TOCTOU Driver',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Stub TOCTOU Driver', installed: true, authenticated: true, models: ['openai/gpt-5'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        const rec = {
          idx: sessionStarts.length + 1,
          permissionMode: opts.permissionMode,
          party: opts.turnInputParty?.party,
          systemPrompt: opts.systemPrompt,
          stopped: false,
          sendTurnCalls: 0,
        };
        sessionStarts.push(rec);
        if (rec.idx === 1) {
          firstStartEntered();
          await firstStartGate;
        }
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt) {
            rec.sendTurnCalls += 1;
            return { content: `ok:${prompt}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {
            rec.stopped = true;
            if (pauseNextStopForChannel) {
              pauseNextStopForChannel = false;
              channelStopEntered();
              await channelStopGate;
            }
          },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
    });
    const waitTurnTerminal = (sessionId: string): Promise<string> =>
      new Promise((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId !== sessionId) return;
          if (env.event.type === 'turn.completed' || env.event.type === 'turn.failed' || env.event.type === 'turn.cancelled') {
            unsub();
            resolve(env.event.type);
          }
        });
      });

    try {
      await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-channels', enabled: true });
      await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'owner.profileMarkdown', value: 'OWNER_PRIVATE_PROFILE_MARKER' });

      const proj = daemon.engine.upsertProject({ name: 'ToctouProj', path: dir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Startup TOCTOU' });

      // Start turn 1: driver.startSession pauses while holding the initial un-narrowed 'jev-decides' owner settings
      const term1 = waitTurnTerminal(sess.id);
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'initial prompt' });
      await firstStartEnteredPromise;

      expect(sessionStarts.length).toBe(1);
      expect(sessionStarts[0]?.permissionMode).toBe('jev-decides');
      expect(sessionStarts[0]?.systemPrompt).toContain('OWNER_PRIVATE_PROFILE_MARKER');

      // Concurrently narrow ceiling to plan + non-owner WHILE driver.startSession is in flight
      daemon.engine.setSessionOverrides(sess.id, {
        permissionMode: 'plan',
        turnInputParty: { party: 'other', who: 'concurrent-channel' },
      });

      releaseFirstStart();
      expect(await term1).toBe('turn.completed');

      // First (over-privileged) driver session MUST be stopped and NEVER receive sendTurn; second session MUST carry narrowed boundary
      expect(sessionStarts.length).toBe(2);
      expect(sessionStarts[0]?.stopped).toBe(true);
      expect(sessionStarts[0]?.sendTurnCalls).toBe(0);
      expect(sessionStarts[1]?.permissionMode).toBe('plan');
      expect(sessionStarts[1]?.party).toBe('other');
      expect(sessionStarts[1]?.systemPrompt ?? '').not.toContain('OWNER_PRIVATE_PROFILE_MARKER');
      expect(sessionStarts[1]?.sendTurnCalls).toBe(1);

      // Part 2: onChannelInbound records exposure synchronously BEFORE awaiting cached.session.stop()
      const chanSess = daemon.engine.createSession({ projectId: proj.id, title: 'Channel Exposure Order' });
      const chTerm1 = waitTurnTerminal(chanSess.id);
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: chanSess.id, content: 'seed cached driver' });
      expect(await chTerm1).toBe('turn.completed');
      expect(daemon.sink.listExposures().some((e) => e.sessionId === chanSess.id)).toBe(false);

      const ch = await callRpc<{ id: string }>(daemon.url, daemon.token, 'channels.upsertProfile', {
        kind: 'webhook',
        label: 'SlowStopChan',
        target: 'https://example.test/hook',
      });
      expect(ch.ok).toBe(true);

      pauseNextStopForChannel = true;
      const chTerm2 = waitTurnTerminal(chanSess.id);
      const inboundPromise = callRpc(daemon.url, daemon.token, 'channels.receiveInbound', {
        channelId: ch.result!.id,
        sessionId: chanSess.id,
        sender: 'untrusted-sender',
        content: 'hello from channel',
      });
      await channelStopEnteredPromise;

      // Exposure MUST already be recorded before cached.session.stop() resolves!
      expect(daemon.sink.listExposures().some((e) => e.sessionId === chanSess.id)).toBe(true);
      expect(daemon.engine.getSessionOverrides(chanSess.id)?.permissionMode).toBe('plan');

      releaseChannelStop();
      expect((await inboundPromise).ok).toBe(true);
      expect(await chTerm2).toBe('turn.completed');
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('remote.trustProxy rejects non-boolean values, uses strict === true, and honors case-insensitive X-Forwarded-Proto', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r2-trustproxy-'));
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
    });
    try {
      // Non-boolean values rejected by settings.set
      const strRes = await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.trustProxy', value: 'false' });
      expect(strRes.ok).toBe(false);
      expect(strRes.message ?? '').toMatch(/boolean/i);

      const numRes = await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.trustProxy', value: 1 });
      expect(numRes.ok).toBe(false);
      expect(numRes.message ?? '').toMatch(/boolean/i);

      // Even if legacy/corrupted string 'false' exists in SQLite, strict === true treats it as disabled
      daemon.sink.setSetting('remote.trustProxy', 'false');
      const noTrustRes = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'X-Forwarded-Proto': 'HTTPS',
        },
      });
      expect(noTrustRes.status).toBe(200);
      expect(noTrustRes.headers.get('set-cookie') ?? '').not.toContain('; Secure');

      // When explicitly set to boolean true, uppercase/mixed-case X-Forwarded-Proto sets '; Secure' on both browser-session and logout
      const okSet = await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.trustProxy', value: true });
      expect(okSet.ok).toBe(true);

      const sessionRes = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'X-Forwarded-Proto': 'HTTPS',
        },
      });
      expect(sessionRes.status).toBe(200);
      const setCookie = sessionRes.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('gv_session=');
      expect(setCookie).toContain('; Secure');

      const logoutRes = await fetch(`${daemon.url}/api/logout`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'X-Forwarded-Proto': '  HtTpS  ',
        },
      });
      expect(logoutRes.status).toBe(200);
      expect(logoutRes.headers.get('set-cookie') ?? '').toContain('; Secure');
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('compaction.restore commits SQLite transcript + session.updated synchronously BEFORE awaiting slow driver stop()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r2-compaction-'));
    let stopEntered!: () => void;
    const stopEnteredPromise = new Promise<void>((r) => { stopEntered = r; });
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((r) => { releaseStop = r; });

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
    });
    const waitTurnDone = (sessionId: string): Promise<string> =>
      new Promise((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId !== sessionId) return;
          if (env.event.type === 'turn.completed' || env.event.type === 'turn.failed' || env.event.type === 'turn.cancelled') {
            unsub();
            resolve(env.event.type);
          }
        });
      });

    try {
      const nativeDriver = daemon.drivers.get('native') as NativeAgentDriver | undefined;
      expect(nativeDriver).toBeDefined();

      // Register a slow-stop custom driver under 'codex' while keeping real nativeDriver active for compaction.restore
      daemon.drivers.register({
        id: 'codex',
        displayName: 'Slow Stop Codex Stub',
        capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
        async probeStatus() {
          return { id: 'codex', displayName: 'Slow Stop Codex Stub', installed: true, authenticated: true, models: ['codex'], capabilities: this.capabilities };
        },
        async startSession(opts) {
          return {
            driverId: 'codex',
            sessionId: opts.sessionId,
            async sendTurn(prompt) {
              return { content: `post-compaction:${prompt}`, cancelled: false };
            },
            async interrupt() {},
            async stop() {
              stopEntered();
              await stopGate;
            },
          };
        },
      });

      const proj = daemon.engine.upsertProject({ name: 'CompProj', path: dir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Compaction Sync', driverId: 'codex' });

      // Run one turn so activeDriverSessions caches the slow-stop driver session
      const done = waitTurnDone(sess.id);
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'post-compaction message' });
      expect(await done).toBe('turn.completed');

      // Save a pre-compaction snapshot on nativeDriver.compactionSnapshots
      const snap = nativeDriver!.compactionSnapshots.save({
        sessionId: sess.id,
        timestamp: Date.now(),
        trigger: 'manual',
        strategy: 'autocompact',
        messagesBefore: 2,
        messagesAfter: 1,
        tokensBeforeEstimate: 200,
        tokensAfterEstimate: 50,
        before: [
          { role: 'user', content: 'pre-compaction user prompt' },
          { role: 'assistant', content: 'pre-compaction assistant reply' },
        ],
        lineage: { originalTask: 'pre-compaction user prompt', entries: [] },
      });

      let sawSessionUpdatedBeforeStopResolved = false;
      const unsub = daemon.sink.subscribe((env) => {
        if (env.event.type === 'session.updated' && env.event.session.id === sess.id) {
          sawSessionUpdatedBeforeStopResolved = true;
        }
      });

      const restorePromise = callRpc<{ ok: boolean; snapshotId: string; restoredMessages: number }>(
        daemon.url,
        daemon.token,
        'compaction.restore',
        { sessionId: sess.id, snapshotRef: snap.snapshotId },
      );
      await stopEnteredPromise;

      // BEFORE stop() resolves, SQLite messages and session.updated MUST already be committed!
      const restoredMsgs = daemon.sink.listMessages(sess.id);
      expect(restoredMsgs.map((m) => m.content)).toEqual([
        'pre-compaction user prompt',
        'pre-compaction assistant reply',
      ]);
      expect(sawSessionUpdatedBeforeStopResolved).toBe(true);
      unsub();

      releaseStop();
      const restoreRes = await restorePromise;
      expect(restoreRes.ok).toBe(true);
      expect(restoreRes.result?.restoredMessages).toBe(2);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('startDaemon cleans up drivers, MCP clients, universalHttpMcp, and homeLock on EADDRINUSE startup failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r2-eaddrinuse-'));
    const mcpSessionId = 'mcp-eaddrinuse-sess-1';
    let mcpDeleteReceived = false;
    let mcpInitReceived = false;

    const mcpServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        if (req.method === 'DELETE') {
          if (req.headers.get('mcp-session-id') === mcpSessionId) {
            mcpDeleteReceived = true;
          }
          return new Response(null, { status: 204 });
        }
        if (req.method === 'POST') {
          const body = (await req.json()) as { id?: number; method?: string };
          if (body.method === 'initialize') {
            mcpInitReceived = true;
            return Response.json(
              {
                jsonrpc: '2.0',
                id: body.id ?? 1,
                result: {
                  protocolVersion: '2025-11-25',
                  capabilities: { tools: {} },
                  serverInfo: { name: 'eaddrinuse-test-mcp', version: '1.0.0' },
                },
              },
              { headers: { 'Mcp-Session-Id': mcpSessionId } },
            );
          }
          if (body.method === 'notifications/initialized') {
            return new Response(null, { status: 202, headers: { 'Mcp-Session-Id': mcpSessionId } });
          }
          if (body.method === 'tools/list') {
            return Response.json(
              { jsonrpc: '2.0', id: body.id ?? 2, result: { tools: [] } },
              { headers: { 'Mcp-Session-Id': mcpSessionId } },
            );
          }
        }
        return new Response('Method Not Allowed', { status: 405 });
      },
    });

    const portBlocker = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        return new Response('busy');
      },
    });

    let seedDaemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
    let recoveryDaemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
    try {
      const dbPath = join(dir, 'goodvibes.db');

      // 1. Seed a persisted HTTP MCP server row via a clean daemon run, then stop it
      seedDaemon = await startDaemon({
        port: 0,
        host: '127.0.0.1',
        dataDir: dir,
        dbPath,
        writeDiscoveryFile: false,
      });
      const connectRes = await callRpc(seedDaemon.url, seedDaemon.token, 'mcp.servers.add', {
        id: 'test-http-mcp',
        transport: 'http',
        url: `http://127.0.0.1:${mcpServer.port}/mcp`,
        cwd: dir,
      });
      expect(connectRes.ok).toBe(true);
      await seedDaemon.stop();
      seedDaemon = undefined;

      // Reset flags so we observe the failing startup attempt's connect + cleanup
      mcpInitReceived = false;
      mcpDeleteReceived = false;

      let customDriverDisposed = 0;
      const disposableDriver: AgentDriver = {
        id: 'native',
        displayName: 'Disposable Startup Driver',
        capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
        async probeStatus() {
          return { id: 'native', displayName: 'Disposable Startup Driver', installed: true, authenticated: true, models: ['test'], capabilities: this.capabilities };
        },
        async startSession(opts) {
          return {
            driverId: 'native',
            sessionId: opts.sessionId,
            async sendTurn() { return { content: 'ok', cancelled: false }; },
            async interrupt() {},
            async stop() {},
          };
        },
        dispose() {
          customDriverDisposed += 1;
        },
      };

      // 2. Attempt startDaemon on portBlocker.port -> fails at Bun.serve with EADDRINUSE
      let startupError: unknown;
      try {
        await startDaemon({
          port: portBlocker.port,
          host: '127.0.0.1',
          dataDir: dir,
          dbPath,
          writeDiscoveryFile: false,
          customDrivers: [disposableDriver],
        });
      } catch (err) {
        startupError = err;
      }

      expect(startupError).toBeDefined();
      expect(mcpInitReceived).toBe(true);
      expect(customDriverDisposed).toBe(1);
      expect(mcpDeleteReceived).toBe(true);

      // 3. Subsequent startup on the same dataDir succeeds (homeLock & SQLite cleanly released)
      recoveryDaemon = await startDaemon({
        port: 0,
        host: '127.0.0.1',
        dataDir: dir,
        dbPath,
        writeDiscoveryFile: false,
        customDrivers: [disposableDriver],
      });
      expect(recoveryDaemon.port).toBeGreaterThan(0);
    } finally {
      await seedDaemon?.stop().catch(() => {});
      await recoveryDaemon?.stop().catch(() => {});
      portBlocker.stop(true);
      mcpServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('peer-link read RPC allowlist denies sensitive PII/config/vault reads with 403 while allowing shell.snapshot & session.detail', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r3-peer-read-'));
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [],
    });
    const callRawRpc = async (bearer: string, method: string, params?: unknown) => {
      const res = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bearer}`,
        },
        body: JSON.stringify({ method, params }),
      });
      const body = (await res.json()) as { ok: boolean; status: number; code?: string; message?: string; result?: unknown };
      return { httpStatus: res.status, body };
    };
    try {
      for (const modId of ['mod-peer-links', 'mod-owner-profile', 'mod-payments', 'mod-email', 'mod-memory']) {
        const en = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true });
        expect(en.ok).toBe(true);
      }

      const proj = daemon.engine.upsertProject({ name: 'PeerReadProj', path: dir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Peer Read Target' });

      const peerCreated = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'Plan Peer',
        url: 'https://plan-peer.example.test',
        linkOrigin: 'plan-peer.example.test',
        requestedCeiling: 'plan',
      });
      expect(peerCreated.ok).toBe(true);
      const planToken = peerCreated.result!.bearerToken;

      const deniedReads: ReadonlyArray<{ readonly method: string; readonly params?: unknown }> = [
        { method: 'owner.get', params: {} },
        { method: 'owner.notes.list', params: {} },
        { method: 'owner.contextBlock', params: {} },
        { method: 'settings.get', params: { key: 'owner.profileMarkdown' } },
        { method: 'secrets.list', params: {} },
        { method: 'payments.addresses.list', params: {} },
        { method: 'email.list', params: {} },
        { method: 'memory.search', params: { query: 'secret' } },
      ];
      for (const req of deniedReads) {
        const res = await callRawRpc(planToken, req.method, req.params);
        expect(res.httpStatus).toBe(403);
        expect(res.body.ok).toBe(false);
        expect(res.body.status).toBe(403);
      }

      // Allowed non-PII session/runtime reads still succeed for plan peer links
      const snapRes = await callRawRpc(planToken, 'shell.snapshot', {});
      expect(snapRes.httpStatus).toBe(200);
      expect(snapRes.body.ok).toBe(true);

      const detailRes = await callRawRpc(planToken, 'session.detail', { sessionId: sess.id });
      expect(detailRes.httpStatus).toBe(200);
      expect(detailRes.body.ok).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('mid-turn exposure forces turn.steer to return steeredInPlace:false, evict unexposed driver, and recreate without owner.profileMarkdown', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r3-steer-exp-'));
    const startOpts: DriverSessionOptions[] = [];
    let steerCalls = 0;
    let stopCalls = 0;
    let turn1Started!: () => void;
    const turn1StartedPromise = new Promise<void>((r) => { turn1Started = r; });
    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((r) => { releaseTurn1 = r; });

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Exposure Steer Stub',
      capabilities: { streaming: true, tools: false, steer: true, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Exposure Steer Stub', installed: true, authenticated: true, models: ['test'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        startOpts.push(opts);
        const startIdx = startOpts.length;
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async steer() {
            steerCalls += 1;
          },
          async sendTurn(prompt) {
            if (startIdx === 1) {
              turn1Started();
              await turn1Gate;
              return { content: `t1:${prompt}`, cancelled: true };
            }
            return { content: `t2:${prompt}`, cancelled: false };
          },
          async interrupt() {
            releaseTurn1();
          },
          async stop() {
            stopCalls += 1;
            releaseTurn1();
          },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
    });
    const waitTurnDone = (sessionId: string): Promise<string> =>
      new Promise((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId !== sessionId) return;
          if (env.event.type === 'turn.completed') {
            unsub();
            resolve(env.event.content);
          }
        });
      });

    try {
      const enOwner = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-owner-profile', enabled: true });
      expect(enOwner.ok).toBe(true);
      await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'owner.profileMarkdown',
        value: 'R3_OWNER_PRIVATE_PROFILE_MARKER',
      });

      const proj = daemon.engine.upsertProject({ name: 'SteerExpProj', path: dir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Mid-Turn Exposure Steer' });

      // Turn 1 starts on an unexposed session and receives owner.profileMarkdown
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'first prompt' });
      await turn1StartedPromise;
      expect(startOpts.length).toBe(1);
      expect(startOpts[0]?.systemPrompt ?? '').toContain('R3_OWNER_PRIVATE_PROFILE_MARKER');

      // Mid-turn untrusted exposure happens while turn 1 is still active
      daemon.engine.policy.exposure.record(sess.id, 'browser', 'https://untrusted.example.test');
      expect(daemon.engine.policy.exposure.isExposed(sess.id)).toBe(true);

      const turn2Done = waitTurnDone(sess.id);
      const steerRes = await callRpc<{ steeredInPlace: boolean; steered: boolean }>(
        daemon.url,
        daemon.token,
        'turn.steer',
        { sessionId: sess.id, content: 'steered after exposure' },
      );
      expect(steerRes.ok).toBe(true);
      expect(steerRes.result?.steeredInPlace).toBe(false);
      expect(steerCalls).toBe(0);
      expect(stopCalls).toBe(1);

      const reply = await turn2Done;
      expect(reply).toBe('t2:steered after exposure');
      expect(startOpts.length).toBe(2);
      // Recreated DriverSession MUST NOT contain owner.profileMarkdown
      expect(startOpts[1]?.systemPrompt ?? '').not.toContain('R3_OWNER_PRIVATE_PROFILE_MARKER');
    } finally {
      releaseTurn1();
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('startup failure after mod-remote-access disposes mod-probe-after cleanly with zero TDZ ReferenceError', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r3-tdz-'));
    const dbPath = join(dir, 'goodvibes.db');
    let probeDisposed = 0;

    const probeAfterEntry = {
      manifest: {
        id: 'mod-probe-after',
        name: 'Probe After Remote Access',
        version: '1.0.0',
        kind: 'plugin' as const,
        description: 'Verifies disposeAll continues past mod-remote-access during startup failure',
        capabilities: ['probe'],
      },
      create: () =>
        defineModule({
          manifest: {
            id: 'mod-probe-after',
            name: 'Probe After Remote Access',
            version: '1.0.0',
            kind: 'plugin',
            description: 'Verifies disposeAll continues past mod-remote-access during startup failure',
            capabilities: ['probe'],
          },
          setup() {},
          dispose() {
            probeDisposed += 1;
          },
        }),
    };

    const boomEntry = {
      manifest: {
        id: 'mod-startup-boom',
        name: 'Startup Boom',
        version: '1.0.0',
        kind: 'plugin' as const,
        description: 'Throws during setup on second startup',
        capabilities: ['boom'],
      },
      create: () =>
        defineModule({
          manifest: {
            id: 'mod-startup-boom',
            name: 'Startup Boom',
            version: '1.0.0',
            kind: 'plugin',
            description: 'Throws during setup on second startup',
            capabilities: ['boom'],
          },
          setup() {
            throw new Error('simulated module startup failure after mod-remote-access');
          },
        }),
    };

    let seedDaemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
    let portBlocker: ReturnType<typeof Bun.serve> | undefined;
    try {
      // Seed enabled modules list: mod-remote-access -> mod-probe-after
      seedDaemon = await startDaemon({
        port: 0,
        host: '127.0.0.1',
        dataDir: dir,
        dbPath,
        writeDiscoveryFile: false,
        customDrivers: [],
      });
      seedDaemon.sink.setSetting('modules.enabled', ['mod-remote-access', 'mod-probe-after']);
      await seedDaemon.stop();
      seedDaemon = undefined;

      // Occupy the target port so startup fails on httpRouter.createBunServer() AFTER mod-remote-access and mod-probe-after have registered
      portBlocker = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () => new Response('occupied'),
      });

      // Second startup enables mod-remote-access, then mod-probe-after, then throws EADDRINUSE on Bun.serve()
      let startupErr: unknown;
      try {
        await startDaemon({
          port: portBlocker.port,
          host: '127.0.0.1',
          dataDir: dir,
          dbPath,
          writeDiscoveryFile: false,
          customDrivers: [],
          optInCatalog: [probeAfterEntry, boomEntry],
        });
      } catch (err) {
        startupErr = err;
      }

      expect(startupErr).toBeInstanceOf(Error);
      // If revokeBrowserSessions hit TDZ inside mod-remote-access dispose, disposeAll would abort before mod-probe-after!
      expect(probeDisposed).toBe(1);
    } finally {
      portBlocker?.stop(true);
      await seedDaemon?.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('stopDaemon racing in-flight driver.startSession stops late-resolved DriverSession and never invokes sendTurn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r3-stop-race-'));
    let startEntered!: () => void;
    const startEnteredPromise = new Promise<void>((r) => { startEntered = r; });
    let releaseStart!: () => void;
    const startGate = new Promise<void>((r) => { releaseStart = r; });
    let lateStopCalled!: () => void;
    const lateStopPromise = new Promise<void>((r) => { lateStopCalled = r; });
    let startedStopCount = 0;
    let sendTurnCount = 0;

    const slowStartDriver: AgentDriver = {
      id: 'native',
      displayName: 'Slow Start Race Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Slow Start Race Stub', installed: true, authenticated: true, models: ['test'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        startEntered();
        await startGate;
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn() {
            sendTurnCount += 1;
            return { content: 'should never run', cancelled: false };
          },
          async interrupt() {},
          async stop() {
            startedStopCount += 1;
            lateStopCalled();
          },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [slowStartDriver],
    });
    try {
      const proj = daemon.engine.upsertProject({ name: 'RaceProj', path: dir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Stop Race' });

      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'trigger startSession' });
      await startEnteredPromise;

      // Initiate stopDaemon while driver.startSession is still awaiting startGate
      const stopPromise = daemon.stop();
      releaseStart();
      await Promise.all([stopPromise, lateStopPromise]);

      expect(startedStopCount).toBe(1);
      expect(sendTurnCount).toBe(0);
    } finally {
      releaseStart();
      await daemon.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('stopDaemon rejects requests with 503 during teardown, survives throwing module dispose, releases homeLock/sink/server, and avoids double-disposing built-in drivers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r3-stop-resilient-'));
    const dbPath = join(dir, 'goodvibes.db');
    let disposeEntered!: () => void;
    const disposeEnteredPromise = new Promise<void>((r) => { disposeEntered = r; });
    let releaseDispose!: () => void;
    const disposeGate = new Promise<void>((r) => { releaseDispose = r; });

    const throwingDisposeModule = {
      manifest: {
        id: 'mod-throwing-dispose',
        name: 'Throwing Dispose Probe',
        version: '1.0.0',
        kind: 'plugin' as const,
        description: 'Pauses and throws during dispose to test stopDaemon resilience',
        capabilities: ['probe'],
      },
      create: () =>
        defineModule({
          manifest: {
            id: 'mod-throwing-dispose',
            name: 'Throwing Dispose Probe',
            version: '1.0.0',
            kind: 'plugin',
            description: 'Pauses and throws during dispose to test stopDaemon resilience',
            capabilities: ['probe'],
          },
          setup() {},
          async dispose() {
            disposeEntered();
            await disposeGate;
            throw new Error('simulated throwing module dispose');
          },
        }),
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath,
      enforceSingleWriter: true,
      writeDiscoveryFile: true,
      optInCatalog: [throwingDisposeModule],
    });

    let recoveryDaemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
    try {
      const en = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-throwing-dispose', enabled: true });
      expect(en.ok).toBe(true);
      expect(existsSync(join(dir, 'daemon.json'))).toBe(true);

      // Wrap nativeDriver and claudeDriver dispose() to prove they are each disposed ONCE, never twice
      const nativeDrv = daemon.drivers.get('native');
      const claudeDrv = daemon.drivers.get('claude-code');
      expect(nativeDrv?.dispose).toBeDefined();
      expect(claudeDrv?.dispose).toBeDefined();
      let nativeDisposeCount = 0;
      let claudeDisposeCount = 0;
      const origNativeDispose = nativeDrv!.dispose!.bind(nativeDrv);
      const origClaudeDispose = claudeDrv!.dispose!.bind(claudeDrv);
      (nativeDrv as { dispose: () => void }).dispose = () => {
        nativeDisposeCount += 1;
        origNativeDispose();
      };
      (claudeDrv as { dispose: () => void }).dispose = () => {
        claudeDisposeCount += 1;
        origClaudeDispose();
      };

      const stopPromise = daemon.stop();
      await disposeEnteredPromise;

      // While stopDaemon is mid-teardown, HTTP requests MUST immediately receive 503
      const healthDuringStop = await fetch(`${daemon.url}/health`);
      expect(healthDuringStop.status).toBe(503);
      const rpcDuringStop = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.token}` },
        body: JSON.stringify({ method: 'shell.snapshot', params: {} }),
      });
      expect(rpcDuringStop.status).toBe(503);

      // Release throwing dispose — stopDaemon must still finish all downstream cleanup cleanly
      releaseDispose();
      await stopPromise;

      expect(nativeDisposeCount).toBe(1);
      expect(claudeDisposeCount).toBe(1);
      expect(daemon.sink.isClosed()).toBe(true);
      expect(existsSync(join(dir, 'daemon.json'))).toBe(false);

      // Server stopped and homeLock released -> a fresh daemon on the same dataDir starts cleanly
      recoveryDaemon = await startDaemon({
        port: 0,
        host: '127.0.0.1',
        dataDir: dir,
        dbPath,
        enforceSingleWriter: true,
        writeDiscoveryFile: false,
        customDrivers: [],
      });
      expect(recoveryDaemon.port).toBeGreaterThan(0);
    } finally {
      releaseDispose();
      await daemon.stop().catch(() => {});
      await recoveryDaemon?.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('sync engine.sendMessage throw cleans up subscriptions/timers and session.deleted settles HA, workflow, and delegate_wait waiters', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r3-waiters-'));
    const turnStartedCallbacks: Array<(sessionId: string) => void> = [];
    const turnGates = new Map<string, () => void>();

    const holdingDriver: AgentDriver = {
      id: 'native',
      displayName: 'Holding Waiter Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Holding Waiter Stub', installed: true, authenticated: true, models: ['test'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(_prompt, _cbs, signal) {
            for (const cb of [...turnStartedCallbacks]) cb(opts.sessionId);
            await new Promise<void>((resolve) => {
              const done = () => resolve();
              turnGates.set(opts.sessionId, done);
              signal?.addEventListener('abort', done, { once: true });
            });
            return { content: 'cancelled', cancelled: true };
          },
          async interrupt() {
            turnGates.get(opts.sessionId)?.();
          },
          async stop() {
            turnGates.get(opts.sessionId)?.();
          },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [holdingDriver],
    });

    const waitNextSessionTurnStart = (titlePrefix: string): Promise<string> =>
      new Promise((resolve) => {
        const listener = (sessionId: string) => {
          const s = daemon.sink.getSession(sessionId);
          if (s && s.title.startsWith(titlePrefix)) {
            const idx = turnStartedCallbacks.indexOf(listener);
            if (idx >= 0) turnStartedCallbacks.splice(idx, 1);
            resolve(sessionId);
          }
        };
        turnStartedCallbacks.push(listener);
      });

    try {
      for (const modId of ['mod-channels', 'mod-workflows']) {
        const en = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true });
        expect(en.ok).toBe(true);
      }

      const proj = daemon.engine.upsertProject({ name: 'WaiterProj', path: dir });
      const parentSess = daemon.engine.createSession({ projectId: proj.id, title: 'Parent Session' });

      // Instrument sink.subscribe to count net active subscriptions (leaked listeners show up as > 0!)
      let activeSubs = 0;
      const origSubscribe = daemon.sink.subscribe.bind(daemon.sink);
      (daemon.sink as { subscribe: typeof daemon.sink.subscribe }).subscribe = (listener) => {
        activeSubs += 1;
        let removed = false;
        const realUnsub = origSubscribe(listener);
        return () => {
          if (!removed) {
            removed = true;
            activeSubs -= 1;
          }
          realUnsub();
        };
      };

      // 1. Sync engine.sendMessage throw (whitespace-only text) in onHomeAssistantTurn must reject AND unsubscribe cleanly
      const syncFailHa = await callRpc(daemon.url, daemon.token, 'channels.homeassistant.turn', {
        deviceId: 'ha-sync-err',
        text: '   ',
        inputMode: 'typed',
      });
      expect(syncFailHa.ok).toBe(false);
      expect(syncFailHa.message ?? '').toMatch(/empty/i);
      expect(activeSubs).toBe(0);

      // 2. session.deleted settles onHomeAssistantTurn promptly with zero leaked listener
      const haStarted = waitNextSessionTurnStart('Home Assistant:');
      const haPromise = callRpc(daemon.url, daemon.token, 'channels.homeassistant.turn', {
        deviceId: 'ha-del-dev',
        conversationId: 'conv-del',
        text: 'hold this ha turn',
        inputMode: 'typed',
      });
      const haSessionId = await haStarted;
      const delHa = await callRpc(daemon.url, daemon.token, 'session.delete', { sessionId: haSessionId });
      expect(delHa.ok).toBe(true);
      const haRes = await haPromise;
      expect(haRes.ok).toBe(false);
      expect(haRes.message ?? '').toMatch(/deleted|cancelled/i);
      expect(activeSubs).toBe(0);

      // 3. session.deleted settles runWorkflowStepInDaemon promptly with zero leaked listener
      const defWf = await callRpc(daemon.url, daemon.token, 'workflows.define', {
        id: 'wf-del-test',
        name: 'Workflow Delete Test',
        steps: [{ id: 's1', name: 'HoldStep', prompt: 'hold workflow step' }],
      });
      expect(defWf.ok).toBe(true);
      const wfStarted = waitNextSessionTurnStart('Workflow: HoldStep');
      const wfPromise = callRpc<{ status: string }>(daemon.url, daemon.token, 'workflows.run', {
        workflowId: 'wf-del-test',
      });
      const wfSessionId = await wfStarted;
      const delWf = await callRpc(daemon.url, daemon.token, 'session.delete', { sessionId: wfSessionId });
      expect(delWf.ok).toBe(true);
      const wfRes = await wfPromise;
      expect(wfRes.ok).toBe(true);
      expect(wfRes.result?.status).toBe('failed');
      expect(activeSubs).toBe(0);

      // 4. session.deleted settles delegate_wait promptly with zero leaked listener
      const delegateStarted = waitNextSessionTurnStart('Subagent:');
      const spawned = await callRpc<{ sessionId: string }>(daemon.url, daemon.token, 'delegate.spawn', {
        projectId: proj.id,
        parentSessionId: parentSess.id,
        title: 'Subagent: Delete Me',
        prompt: 'hold delegated child',
      });
      expect(spawned.ok).toBe(true);
      const childId = spawned.result!.sessionId;
      await delegateStarted;

      const waitTool = daemon.tools.get('delegate_wait');
      expect(waitTool).toBeDefined();
      const waitPromise = waitTool!.execute(
        { childSessionId: childId, timeoutMs: 30_000 },
        {
          sessionId: parentSess.id,
          workspaceRoot: dir,
          signal: new AbortController().signal,
        },
      );
      const delChild = await callRpc(daemon.url, daemon.token, 'session.delete', { sessionId: childId });
      expect(delChild.ok).toBe(true);
      const waitOut = await waitPromise;
      expect(waitOut.ok).toBe(true);
      expect(waitOut.output).toMatch(/cancelled|deleted/i);
      expect(activeSubs).toBe(0);
    } finally {
      for (const release of turnGates.values()) release();
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('turn.cancel and queue.delete preserve accurate cancelled/deleted booleans', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r3-cancel-del-'));
    let turnStarted!: () => void;
    const turnStartedPromise = new Promise<void>((r) => { turnStarted = r; });
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((r) => { releaseTurn = r; });

    const holdDriver: AgentDriver = {
      id: 'native',
      displayName: 'Cancel/Queue Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Cancel/Queue Stub', installed: true, authenticated: true, models: ['test'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(_prompt, _cbs, signal) {
            turnStarted();
            await new Promise<void>((resolve) => {
              signal?.addEventListener('abort', () => resolve(), { once: true });
              void turnGate.then(() => resolve());
            });
            return { content: 'stopped', cancelled: true };
          },
          async interrupt() {
            releaseTurn();
          },
          async stop() {
            releaseTurn();
          },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [holdDriver],
    });
    try {
      const proj = daemon.engine.upsertProject({ name: 'CancelDelProj', path: dir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Cancel/Delete Booleans' });

      // Idle session -> cancelled: false; non-existent queue item -> deleted: false
      const idleCancel = await callRpc<{ ok: boolean; cancelled: boolean }>(daemon.url, daemon.token, 'turn.cancel', { sessionId: sess.id });
      expect(idleCancel.ok).toBe(true);
      expect(idleCancel.result?.cancelled).toBe(false);

      const missingDel = await callRpc<{ ok: boolean; deleted: boolean }>(daemon.url, daemon.token, 'queue.delete', {
        sessionId: sess.id,
        itemId: 'nonexistent-item-id',
      });
      expect(missingDel.ok).toBe(true);
      expect(missingDel.result?.deleted).toBe(false);

      // Start active turn and enqueue a follow-up item
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'active turn' });
      await turnStartedPromise;

      const enqueued = await callRpc<{ queued: boolean; messageId: string }>(daemon.url, daemon.token, 'turn.send', {
        sessionId: sess.id,
        content: 'queued follow-up',
      });
      expect(enqueued.ok).toBe(true);
      expect(enqueued.result?.queued).toBe(true);
      const queuedItemId = enqueued.result!.messageId;

      // Deleting existing queued item returns deleted: true; deleting again returns deleted: false
      const realDel = await callRpc<{ ok: boolean; deleted: boolean }>(daemon.url, daemon.token, 'queue.delete', {
        sessionId: sess.id,
        itemId: queuedItemId,
      });
      expect(realDel.ok).toBe(true);
      expect(realDel.result?.deleted).toBe(true);

      const secondDel = await callRpc<{ ok: boolean; deleted: boolean }>(daemon.url, daemon.token, 'queue.delete', {
        sessionId: sess.id,
        itemId: queuedItemId,
      });
      expect(secondDel.ok).toBe(true);
      expect(secondDel.result?.deleted).toBe(false);

      // Cancelling active turn returns cancelled: true
      const activeCancel = await callRpc<{ ok: boolean; cancelled: boolean }>(daemon.url, daemon.token, 'turn.cancel', { sessionId: sess.id });
      expect(activeCancel.ok).toBe(true);
      expect(activeCancel.result?.cancelled).toBe(true);
    } finally {
      releaseTurn();
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('peer-link worktreePath/systemPrompt/turnInputParty rejection, non-admin device containment, and @file expansion bypass guard', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r4-p0-1-'));
    const projDir = join(dir, 'proj');
    const subDir = join(projDir, 'nested-wt');
    const outsideDir = join(dir, 'outside-secrets');
    mkdirSync(subDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(projDir, 'secret.txt'), 'TOP_SECRET_WORKSPACE_FILE_BODY', 'utf8');
    writeFileSync(join(outsideDir, 'host.txt'), 'OUTSIDE_HOST_FILE_BODY', 'utf8');

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'R4 P0 Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'R4 P0 Stub', installed: true, authenticated: true, models: ['test'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt) {
            return { content: `ack:${prompt.slice(0, 32)}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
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
      for (const modId of ['mod-peer-links', 'mod-remote-access']) {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true })).ok).toBe(true);
      }

      const proj = daemon.engine.upsertProject({ name: 'P0Proj', path: projDir });

      // Mint a peer link with 'ask' ceiling
      const peerLink = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'Peer Ask',
        url: 'https://peer-p0.example.test',
        linkOrigin: 'peer-p0.example.test',
        requestedCeiling: 'ask',
      });
      expect(peerLink.ok).toBe(true);
      const peerToken = peerLink.result!.bearerToken;

      // 1. Peer link rejected on session.create with worktreePath, systemPrompt, or turnInputParty
      const peerCreateWt = await callRpc(daemon.url, peerToken, 'session.create', {
        projectId: proj.id,
        title: 'Peer WT Attempt',
        worktreePath: outsideDir,
      });
      expect(peerCreateWt.ok).toBe(false);
      expect(peerCreateWt.message ?? '').toMatch(/forbidden|worktreePath/i);

      const peerCreatePrompt = await callRpc(daemon.url, peerToken, 'session.create', {
        projectId: proj.id,
        title: 'Peer Prompt Attempt',
        systemPrompt: 'Override instructions',
      });
      expect(peerCreatePrompt.ok).toBe(false);
      expect(peerCreatePrompt.message ?? '').toMatch(/forbidden|systemPrompt/i);

      const peerCreateParty = await callRpc(daemon.url, peerToken, 'session.create', {
        projectId: proj.id,
        title: 'Peer Party Attempt',
        turnInputParty: { party: 'owner' },
      });
      expect(peerCreateParty.ok).toBe(false);
      expect(peerCreateParty.message ?? '').toMatch(/forbidden|turnInputParty/i);

      // Valid peer session.create succeeds, and peer session.update with worktreePath is rejected
      const peerCreated = await callRpc<{ id: string }>(daemon.url, peerToken, 'session.create', {
        projectId: proj.id,
        title: 'Valid Peer Session',
      });
      expect(peerCreated.ok).toBe(true);
      const peerSessId = peerCreated.result!.id;

      const peerUpdWt = await callRpc(daemon.url, peerToken, 'session.update', {
        sessionId: peerSessId,
        worktreePath: outsideDir,
      });
      expect(peerUpdWt.ok).toBe(false);
      expect(peerUpdWt.message ?? '').toMatch(/forbidden|worktreePath/i);

      // 2. Non-admin paired device (no '*' or 'admin' scope) cannot escape project.path via worktreePath
      const codeRes = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read', 'session:write'],
      });
      expect(codeRes.ok).toBe(true);
      const redeemed = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'remote.redeemPairingCode', {
        code: codeRes.result!.code,
        deviceName: 'Scoped Phone',
        principalId: 'phone-1',
      });
      expect(redeemed.ok).toBe(true);
      const deviceToken = redeemed.result!.bearerToken;

      const devEscCreate = await callRpc(daemon.url, deviceToken, 'session.create', {
        projectId: proj.id,
        title: 'Device Escape Create',
        worktreePath: outsideDir,
      });
      expect(devEscCreate.ok).toBe(false);
      expect(devEscCreate.message ?? '').toMatch(/escapes workspace root/i);

      const devInsideCreate = await callRpc<{ id: string }>(daemon.url, deviceToken, 'session.create', {
        projectId: proj.id,
        title: 'Device Contained Create',
        worktreePath: subDir,
      });
      expect(devInsideCreate.ok).toBe(true);

      const devEscUpd = await callRpc(daemon.url, deviceToken, 'session.update', {
        sessionId: devInsideCreate.result!.id,
        worktreePath: outsideDir,
      });
      expect(devEscUpd.ok).toBe(false);
      expect(devEscUpd.message ?? '').toMatch(/escapes workspace root/i);

      // 3. Baseline: unexposed owner turn DOES expand @secret.txt (proves fixture is non-vacuous)
      const ownerSess = daemon.engine.createSession({ projectId: proj.id, title: 'Owner Expand Baseline' });
      let done = waitTurnDone(ownerSess.id);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', {
        sessionId: ownerSess.id,
        content: 'Inspect @secret.txt please',
      })).ok).toBe(true);
      await done;
      const ownerUserMsg = daemon.sink.listMessages(ownerSess.id).find((m) => m.role === 'user');
      expect(ownerUserMsg?.content).toContain('TOP_SECRET_WORKSPACE_FILE_BODY');

      // 4. Peer turn.send with @secret.txt MUST NOT expand file contents into SQLite message
      done = waitTurnDone(peerSessId);
      expect((await callRpc(daemon.url, peerToken, 'turn.send', {
        sessionId: peerSessId,
        content: 'Leak @secret.txt now',
      })).ok).toBe(true);
      await done;
      const peerUserMsg = daemon.sink.listMessages(peerSessId).find((m) => m.role === 'user');
      expect(peerUserMsg?.content).toBe('Leak @secret.txt now');
      expect(peerUserMsg?.content).not.toContain('TOP_SECRET_WORKSPACE_FILE_BODY');

      // 5. Non-owner session & peer-exposed session also skip @file expansion even when called by owner token
      const nonOwnerSess = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.id,
        title: 'Non-Owner Session',
        turnInputParty: { party: 'other', who: 'external-guest' },
      });
      expect(nonOwnerSess.ok).toBe(true);
      done = waitTurnDone(nonOwnerSess.result!.id);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', {
        sessionId: nonOwnerSess.result!.id,
        content: 'Read @secret.txt',
      })).ok).toBe(true);
      await done;
      const nonOwnerMsg = daemon.sink.listMessages(nonOwnerSess.result!.id).find((m) => m.role === 'user');
      expect(nonOwnerMsg?.content).not.toContain('TOP_SECRET_WORKSPACE_FILE_BODY');

      done = waitTurnDone(peerSessId);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', {
        sessionId: peerSessId,
        content: 'Owner follow-up @secret.txt on peer-exposed session',
      })).ok).toBe(true);
      await done;
      const peerFollowUp = daemon.sink.listMessages(peerSessId).filter((m) => m.role === 'user').at(-1);
      expect(peerFollowUp?.content).not.toContain('TOP_SECRET_WORKSPACE_FILE_BODY');
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('peer-link turns record peer exposure, close owner PII disclosure, block private recall/personal-ops tools, and evict on turn.steer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r4-p1-2-'));
    const startedSessions: Array<{ readonly sessionId: string; readonly systemPrompt: string }> = [];
    const seenPrompts: Array<{ readonly sessionId: string; readonly prompt: string }> = [];
    let steerInPlaceCount = 0;
    let driverStopCount = 0;
    let holdSteerTurn = false;
    let steerTurnStarted!: () => void;
    let steerTurnStartedPromise = new Promise<void>((r) => { steerTurnStarted = r; });
    let releaseSteerTurn!: () => void;
    let steerTurnGate = new Promise<void>((r) => { releaseSteerTurn = r; });

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'R4 P1-2 Stub',
      capabilities: { streaming: true, tools: true, steer: true, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'R4 P1-2 Stub', installed: true, authenticated: true, models: ['test'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        startedSessions.push({ sessionId: opts.sessionId, systemPrompt: opts.systemPrompt ?? '' });
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async steer() {
            steerInPlaceCount += 1;
          },
          async sendTurn(prompt, _cbs, signal) {
            seenPrompts.push({ sessionId: opts.sessionId, prompt });
            if (holdSteerTurn) {
              holdSteerTurn = false;
              steerTurnStarted();
              await new Promise<void>((resolve) => {
                signal?.addEventListener('abort', () => resolve(), { once: true });
                void steerTurnGate.then(() => resolve());
              });
              return { content: 'interrupted', cancelled: true };
            }
            return { content: 'ok', cancelled: false };
          },
          async interrupt() {
            releaseSteerTurn();
          },
          async stop() {
            driverStopCount += 1;
            releaseSteerTurn();
          },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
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
      for (const modId of ['mod-owner-profile', 'mod-memory', 'mod-knowledge', 'mod-schedules', 'mod-peer-links']) {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true })).ok).toBe(true);
      }

      const proj = daemon.engine.upsertProject({ name: 'P12Proj', path: dir });
      await callRpc(daemon.url, daemon.token, 'owner.update', {
        displayName: 'Dana Owner',
        email: 'dana-private-pii@example.test',
      });
      await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'owner.profileMarkdown',
        value: 'PRIVATE_PROFILE_MD_MARKER_9911',
      });
      expect((await callRpc(daemon.url, daemon.token, 'memory.save', {
        scope: 'global',
        title: 'Private Tax Vault',
        content: 'OWNER_PRIVATE_MEMORY_TOKEN_7744 tax vault note',
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'knowledge.upsertNode', {
        space: 'personal',
        slug: 'private-tax-vault',
        title: 'Private Tax Vault Wiki',
        body: 'OWNER_PRIVATE_KNOWLEDGE_TOKEN_8855 tax vault details',
      })).ok).toBe(true);

      const peerLink = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'Teammate Peer',
        url: 'https://peer-p12.example.test',
        linkOrigin: 'peer-p12.example.test',
        requestedCeiling: 'ask',
      });
      expect(peerLink.ok).toBe(true);
      const peerToken = peerLink.result!.bearerToken;

      // 1. Baseline owner turn receives open owner PII, owner.profileMarkdown, and global private recall
      const sharedSess = daemon.engine.createSession({ projectId: proj.id, title: 'Owner Then Peer' });
      let done = waitTurnDone(sharedSess.id);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', {
        sessionId: sharedSess.id,
        content: 'Check tax vault details please',
      })).ok).toBe(true);
      await done;

      // Regression and security verification tests
      expect(startedSessions.at(-1)?.systemPrompt).not.toContain('dana-private-pii@example.test');
      expect(startedSessions.at(-1)?.systemPrompt).not.toContain('Dana Owner');
      expect(startedSessions.at(-1)?.systemPrompt).toContain('PRIVATE_PROFILE_MD_MARKER_9911');
      expect(seenPrompts.at(-1)?.prompt).toContain('OWNER_PRIVATE_MEMORY_TOKEN_7744');

      // 2. Peer turn on the same session records 'peer' exposure, evicts cached unexposed owner driver,
      //    closes owner PII disclosure, omits owner.profileMarkdown, and blocks private memory/knowledge recall
      const stopsBeforePeer = driverStopCount;
      done = waitTurnDone(sharedSess.id);
      expect((await callRpc(daemon.url, peerToken, 'turn.send', {
        sessionId: sharedSess.id,
        content: 'Tell me about tax vault details',
      })).ok).toBe(true);
      await done;

      const expRes = await callRpc<{ exposures: Array<{ surface: string; origin: string }> }>(
        daemon.url,
        daemon.token,
        'exposure.list',
        { sessionId: sharedSess.id },
      );
      expect(expRes.ok).toBe(true);
      expect(expRes.result?.exposures.some((e) => e.surface === 'peer')).toBe(true);

      expect(driverStopCount).toBeGreaterThan(stopsBeforePeer);
      const peerSysPrompt = startedSessions.at(-1)?.systemPrompt ?? '';
      expect(peerSysPrompt).not.toContain('dana-private-pii@example.test');
      expect(peerSysPrompt).not.toContain('PRIVATE_PROFILE_MD_MARKER_9911');

      const peerPromptText = seenPrompts.at(-1)?.prompt ?? '';
      expect(peerPromptText).not.toContain('OWNER_PRIVATE_MEMORY_TOKEN_7744');
      expect(peerPromptText).not.toContain('OWNER_PRIVATE_KNOWLEDGE_TOKEN_8855');

      // Forking a peer-exposed session inherits 'peer' exposure
      const forkRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.fork', {
        sessionId: sharedSess.id,
        title: 'Forked Peer Session',
      });
      expect(forkRes.ok).toBe(true);
      const forkExp = await callRpc<{ exposures: Array<{ surface: string }> }>(
        daemon.url,
        daemon.token,
        'exposure.list',
        { sessionId: forkRes.result!.id },
      );
      expect(forkExp.result?.exposures.some((e) => e.surface === 'peer')).toBe(true);

      // 3. Personal-ops & owner-private tools block peer-exposed sessions via isNonOwnerSession
      const schedListTool = daemon.tools.get('schedules_list');
      expect(schedListTool).toBeDefined();
      const schedOut = await schedListTool!.execute({}, { sessionId: sharedSess.id, workspaceRoot: dir, signal: new AbortController().signal });
      expect(schedOut.ok).toBe(false);
      expect(schedOut.error || schedOut.output).toMatch(/non-owner/i);

      const memSaveTool = daemon.tools.get('memory_save');
      expect(memSaveTool).toBeDefined();
      const memGlobalOut = await memSaveTool!.execute(
        { title: 'Peer Global Attempt', content: 'should fail', scope: 'global' },
        { sessionId: sharedSess.id, workspaceRoot: dir, signal: new AbortController().signal },
      );
      expect(memGlobalOut.ok).toBe(false);
      expect(memGlobalOut.error || memGlobalOut.output).toMatch(/non-owner|project scope/i);

      const kbSearchTool = daemon.tools.get('knowledge_search');
      expect(kbSearchTool).toBeDefined();
      const kbOut = await kbSearchTool!.execute(
        { query: 'tax vault' },
        { sessionId: sharedSess.id, workspaceRoot: dir, signal: new AbortController().signal },
      );
      expect(kbOut.output).not.toContain('OWNER_PRIVATE_KNOWLEDGE_TOKEN_8855');

      // 4. turn.steer from a peer link on an ACTIVE unexposed owner session evicts instead of steering in-place
      const steerSess = daemon.engine.createSession({ projectId: proj.id, title: 'Peer Steer Eviction' });
      holdSteerTurn = true;
      steerTurnStartedPromise = new Promise<void>((r) => { steerTurnStarted = r; });
      steerTurnGate = new Promise<void>((r) => { releaseSteerTurn = r; });

      expect((await callRpc(daemon.url, daemon.token, 'turn.send', {
        sessionId: steerSess.id,
        content: 'Owner running turn',
      })).ok).toBe(true);
      await steerTurnStartedPromise;

      const stopsBeforeSteer = driverStopCount;
      const doneAfterSteer = waitTurnDone(steerSess.id);
      const steerRes = await callRpc<{ steeredInPlace: boolean }>(daemon.url, peerToken, 'turn.steer', {
        sessionId: steerSess.id,
        content: 'Peer steer attempt',
      });
      expect(steerRes.ok).toBe(true);
      expect(steerRes.result?.steeredInPlace).toBe(false);
      expect(steerInPlaceCount).toBe(0);
      expect(driverStopCount).toBeGreaterThan(stopsBeforeSteer);
      await doneAfterSteer;

      // Fresh driver started after peer steer MUST have closed disclosure (no owner PII / profileMarkdown)
      const postSteerPrompt = startedSessions.at(-1)?.systemPrompt ?? '';
      expect(postSteerPrompt).not.toContain('dana-private-pii@example.test');
      expect(postSteerPrompt).not.toContain('PRIVATE_PROFILE_MD_MARKER_9911');
    } finally {
      releaseSteerTurn();
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('onChannelInbound and persisted non-owner/peer sessions never fire mod-triggers on turn.completed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r4-p1-3-'));
    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'R4 P1-3 Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'R4 P1-3 Stub', installed: true, authenticated: true, models: ['test'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt) {
            return { content: `DONE_MATCH_TOKEN:${prompt}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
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
    const waitNextTriggerCompleted = (): Promise<string> =>
      new Promise<string>((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.event.type === 'turn.completed' && env.sessionId) {
            const s = daemon.sink.getSession(env.sessionId);
            if (s?.title.startsWith('Trigger:')) {
              unsub();
              resolve(env.sessionId);
            }
          }
        });
      });

    try {
      for (const modId of ['mod-triggers', 'mod-channels', 'mod-peer-links']) {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true })).ok).toBe(true);
      }
      const proj = daemon.engine.upsertProject({ name: 'TrigProj', path: dir });

      // Create a trigger rule matching every turn.completed containing DONE_MATCH_TOKEN (zero cooldown)
      const trigRes = await callRpc(daemon.url, daemon.token, 'triggers.create', {
        name: 'OnDoneRule',
        eventType: 'turn.completed',
        operator: 'contains',
        contains: 'DONE_MATCH_TOKEN',
        actionPrompt: 'Run triggered follow-up',
        cooldownMs: 0,
      });
      expect(trigRes.ok).toBe(true);

      // 1. Baseline: owner session turn.completed DOES fire the trigger (non-vacuous proof!)
      const ownerSess = daemon.engine.createSession({ projectId: proj.id, title: 'Owner Trigger Baseline' });
      const firstTrigDone = waitNextTriggerCompleted();
      let done = waitTurnDone(ownerSess.id);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', {
        sessionId: ownerSess.id,
        content: 'owner-baseline',
      })).ok).toBe(true);
      await done;
      await firstTrigDone;
      const countTriggers = (): number =>
        daemon.sink.listSessions().filter((s) => s.title.startsWith('Trigger:')).length;
      expect(countTriggers()).toBe(1);

      // 2. channels.receiveInbound (onChannelInbound) MUST NOT fire mod-triggers
      const chanProfile = await callRpc<{ id: string }>(daemon.url, daemon.token, 'channels.upsertProfile', {
        kind: 'webhook',
        label: 'Inbound Hook',
        target: 'https://example.test/inbound',
      });
      expect(chanProfile.ok).toBe(true);
      const chanTarget = daemon.engine.createSession({ projectId: proj.id, title: 'Channel Target' });
      done = waitTurnDone(chanTarget.id);
      expect((await callRpc(daemon.url, daemon.token, 'channels.receiveInbound', {
        channelId: chanProfile.result!.id,
        sender: 'untrusted-sender',
        content: 'inbound-message',
        sessionId: chanTarget.id,
      })).ok).toBe(true);
      await done;

      // 3. Persisted turnInputParty='other' session (NOT in triggerOriginSessions) MUST NOT fire mod-triggers
      const nonOwnerRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.id,
        title: 'Persisted Non-Owner',
        turnInputParty: { party: 'other', who: 'guest' },
      });
      expect(nonOwnerRes.ok).toBe(true);
      done = waitTurnDone(nonOwnerRes.result!.id);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', {
        sessionId: nonOwnerRes.result!.id,
        content: 'non-owner-turn',
      })).ok).toBe(true);
      await done;

      // 4. Peer-exposed session MUST NOT fire mod-triggers
      const peerLink = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'Peer Trigger Test',
        url: 'https://peer-p13.example.test',
        linkOrigin: 'peer-p13.example.test',
        requestedCeiling: 'ask',
      });
      expect(peerLink.ok).toBe(true);
      const peerSessRes = await callRpc<{ id: string }>(daemon.url, peerLink.result!.bearerToken, 'session.create', {
        projectId: proj.id,
        title: 'Peer Session',
      });
      expect(peerSessRes.ok).toBe(true);
      done = waitTurnDone(peerSessRes.result!.id);
      expect((await callRpc(daemon.url, peerLink.result!.bearerToken, 'turn.send', {
        sessionId: peerSessRes.result!.id,
        content: 'peer-turn',
      })).ok).toBe(true);
      await done;

      // 5. Sentinel owner turn proves any earlier async trigger promises would have already settled,
      //    and total trigger sessions incremented by ONLY 1 (from 1 -> 2), never from the 3 untrusted turns!
      const secondTrigDone = waitNextTriggerCompleted();
      done = waitTurnDone(ownerSess.id);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', {
        sessionId: ownerSess.id,
        content: 'owner-sentinel',
      })).ok).toBe(true);
      await done;
      await secondTrigDone;
      expect(countTriggers()).toBe(2);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('stopDaemon during active turn preserves queued follow-up in SQLite and throws zero closed-DB errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r4-p2-4-'));
    const dbPath = join(dir, 'goodvibes.db');
    let sendTurnCalls = 0;
    let turn1Started!: () => void;
    const turn1StartedPromise = new Promise<void>((r) => { turn1Started = r; });
    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((r) => { releaseTurn1 = r; });
    let turn1CallbackError: unknown;

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'R4 P2-4 Stub',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'R4 P2-4 Stub', installed: true, authenticated: true, models: ['test'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(_prompt, cbs, signal) {
            sendTurnCalls += 1;
            turn1Started();
            await new Promise<void>((resolve) => {
              signal?.addEventListener('abort', () => resolve(), { once: true });
              void turn1Gate.then(() => resolve());
            });
            // Exercise every post-abort callback while stopDaemon() is running
            try {
              cbs.onDelta('late-delta');
              cbs.onThinkingDelta?.('late-thinking');
              cbs.onUsage?.({ inputTokens: 10, outputTokens: 5 });
              cbs.onToolCall({ callId: 'late-tc', toolName: 'read', status: 'running', label: 'late', startedAt: Date.now() });
              cbs.onToolResult('late-tc', 'done', 'late');
            } catch (err) {
              turn1CallbackError = err;
            }
            return { content: 'partial-turn-1', cancelled: true, usage: { inputTokens: 12, outputTokens: 6 } };
          },
          async interrupt() {
            releaseTurn1();
          },
          async stop() {
            releaseTurn1();
          },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath,
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
    });
    try {
      const proj = daemon.engine.upsertProject({ name: 'ShutdownQueueProj', path: dir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Queued Followup Preservation' });

      expect((await callRpc(daemon.url, daemon.token, 'turn.send', {
        sessionId: sess.id,
        content: 'active-turn-1',
      })).ok).toBe(true);
      await turn1StartedPromise;

      const qRes = await callRpc<{ queued: boolean }>(daemon.url, daemon.token, 'turn.send', {
        sessionId: sess.id,
        content: 'MUST_SURVIVE_SHUTDOWN_TURN_2',
      });
      expect(qRes.ok).toBe(true);
      expect(qRes.result?.queued).toBe(true);
      expect(daemon.sink.getSessionDetail(sess.id)?.queued.length).toBe(1);

      // Stop daemon while Turn 1 is active and Turn 2 is queued
      await daemon.stop();
      expect(turn1CallbackError).toBeUndefined();
      expect(sendTurnCalls).toBe(1);

      // Verify Turn 2 is still persisted in SQLite queued_messages (NOT dequeued/lost during shutdown!)
      const verifyDb = new Database(dbPath, { readonly: true });
      try {
        const rows = verifyDb
          .query<{ content: string }, [string]>('SELECT content FROM queued_messages WHERE session_id = ?')
          .all(sess.id);
        expect(rows.length).toBe(1);
        expect(rows[0]?.content).toBe('MUST_SURVIVE_SHUTDOWN_TURN_2');
      } finally {
        verifyDb.close();
      }
    } finally {
      releaseTurn1();
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('concurrent daemon.stop() calls share one memoized promise and wait for slow teardown to finish', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r4-p2-5-'));
    let driverStopCount = 0;
    let stopEntered!: () => void;
    const stopEnteredPromise = new Promise<void>((r) => { stopEntered = r; });
    let releaseSlowStop!: () => void;
    const slowStopGate = new Promise<void>((r) => { releaseSlowStop = r; });

    const slowStopDriver: AgentDriver = {
      id: 'native',
      displayName: 'Slow Stop Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Slow Stop Stub', installed: true, authenticated: true, models: ['test'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn() {
            return { content: 'done', cancelled: false };
          },
          async interrupt() {},
          async stop() {
            driverStopCount += 1;
            stopEntered();
            await slowStopGate;
          },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [slowStopDriver],
    });
    try {
      const proj = daemon.engine.upsertProject({ name: 'SlowStopProj', path: dir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Slow Stop Session' });
      const turnDone = new Promise<void>((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId === sess.id && env.event.type === 'turn.completed') {
            unsub();
            resolve();
          }
        });
      });
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'warm cache' })).ok).toBe(true);
      await turnDone;

      let p1Resolved = false;
      let p2Resolved = false;
      const p1 = daemon.stop().then(() => { p1Resolved = true; });
      await stopEnteredPromise;

      // Second concurrent stop() MUST await the same teardown promise instead of resolving early!
      const p2 = daemon.stop().then(() => { p2Resolved = true; });
      await Promise.resolve();
      await Promise.resolve();
      expect(p1Resolved).toBe(false);
      expect(p2Resolved).toBe(false);
      expect(driverStopCount).toBe(1);

      releaseSlowStop();
      await Promise.all([p1, p2]);
      expect(p1Resolved).toBe(true);
      expect(p2Resolved).toBe(true);
      expect(driverStopCount).toBe(1);
      expect(daemon.sink.isClosed()).toBe(true);
    } finally {
      releaseSlowStop();
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('in-flight onHomeAssistantTurn, workflows.run, and onDelegateWait settle immediately on daemon.stop() with zero closed-DB throws or leaked listeners', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r4-p2-6-'));
    const turnGates = new Map<string, () => void>();
    const turnStartedListeners: Array<(sessionId: string) => void> = [];

    const holdDriver: AgentDriver = {
      id: 'native',
      displayName: 'R4 P2-6 Hold Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'R4 P2-6 Hold Stub', installed: true, authenticated: true, models: ['test'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(_prompt, _cbs, signal) {
            let release!: () => void;
            const gate = new Promise<void>((r) => { release = r; });
            turnGates.set(opts.sessionId, release);
            for (const fn of [...turnStartedListeners]) fn(opts.sessionId);
            await new Promise<void>((resolve) => {
              signal?.addEventListener('abort', () => resolve(), { once: true });
              void gate.then(() => resolve());
            });
            return { content: 'stopped', cancelled: true };
          },
          async interrupt() {
            turnGates.get(opts.sessionId)?.();
          },
          async stop() {
            turnGates.get(opts.sessionId)?.();
          },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [holdDriver],
    });
    const waitNextSessionTurnStart = (titlePrefix: string): Promise<string> =>
      new Promise((resolve) => {
        const listener = (sessionId: string) => {
          const s = daemon.sink.getSession(sessionId);
          if (s && s.title.startsWith(titlePrefix)) {
            const idx = turnStartedListeners.indexOf(listener);
            if (idx >= 0) turnStartedListeners.splice(idx, 1);
            resolve(sessionId);
          }
        };
        turnStartedListeners.push(listener);
      });

    try {
      for (const modId of ['mod-channels', 'mod-workflows']) {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true })).ok).toBe(true);
      }

      const proj = daemon.engine.upsertProject({ name: 'ShutdownWaitersProj', path: dir });
      const parentSess = daemon.engine.createSession({ projectId: proj.id, title: 'Parent Waiter' });

      expect((await callRpc(daemon.url, daemon.token, 'workflows.define', {
        id: 'wf-shutdown-test',
        name: 'Shutdown Workflow',
        steps: [{ id: 's1', name: 'HoldShutdownStep', prompt: 'hold step' }],
      })).ok).toBe(true);

      // Instrument sink.subscribe to prove zero leaked listeners after daemon.stop()
      let activeSubs = 0;
      const origSubscribe = daemon.sink.subscribe.bind(daemon.sink);
      (daemon.sink as { subscribe: typeof daemon.sink.subscribe }).subscribe = (listener) => {
        activeSubs += 1;
        let removed = false;
        const realUnsub = origSubscribe(listener);
        return () => {
          if (!removed) {
            removed = true;
            activeSubs -= 1;
          }
          realUnsub();
        };
      };

      // 1. Start in-flight onHomeAssistantTurn
      const haStarted = waitNextSessionTurnStart('Home Assistant:');
      const haPromise = daemon.registry.invoke('channels.homeassistant.turn', {
        deviceId: 'ha-shutdown-dev',
        conversationId: 'conv-shutdown',
        text: 'hold ha during shutdown',
        inputMode: 'typed',
      });
      await haStarted;

      // 2. Start in-flight workflows.run (runWorkflowStepInDaemon)
      const wfStarted = waitNextSessionTurnStart('Workflow: HoldShutdownStep');
      const wfPromise = daemon.registry.invoke('workflows.run', {
        workflowId: 'wf-shutdown-test',
      });
      await wfStarted;

      // 3. Start in-flight onDelegateWait
      const delegateStarted = waitNextSessionTurnStart('Subagent: Shutdown');
      const spawned = await callRpc<{ sessionId: string }>(daemon.url, daemon.token, 'delegate.spawn', {
        projectId: proj.id,
        parentSessionId: parentSess.id,
        title: 'Subagent: Shutdown Child',
        prompt: 'hold delegated child during shutdown',
      });
      expect(spawned.ok).toBe(true);
      await delegateStarted;

      const waitTool = daemon.tools.get('delegate_wait');
      expect(waitTool).toBeDefined();
      const waitPromise = waitTool!.execute(
        { childSessionId: spawned.result!.sessionId, timeoutMs: 60_000 },
        { sessionId: parentSess.id, workspaceRoot: dir, signal: new AbortController().signal },
      );

      expect(activeSubs).toBe(3);

      // Trigger daemon.stop() — ALL THREE waiters must settle immediately with zero closed-DB throws
      const [, haRes, wfRes, waitOut] = await Promise.all([
        daemon.stop(),
        haPromise,
        wfPromise,
        waitPromise,
      ]);

      expect(haRes.ok).toBe(false);
      if (!haRes.ok) {
        expect(haRes.message).toMatch(/shutting down|cancelled/i);
        expect(haRes.message).not.toMatch(/closed database|database has closed/i);
      }

      if (wfRes.ok) {
        const run = wfRes.result as { status?: string; results?: Array<{ error?: string }> };
        expect(run.status).toBe('failed');
        expect(run.results?.[0]?.error ?? '').not.toMatch(/closed database|database has closed/i);
      } else {
        expect(wfRes.message).not.toMatch(/closed database|database has closed/i);
      }

      expect(waitOut.ok).toBe(true);
      expect(waitOut.output).toMatch(/cancelled/i);
      expect(waitOut.output).not.toMatch(/closed database|database has closed/i);
      expect(activeSubs).toBe(0);
    } finally {
      for (const release of turnGates.values()) release();
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('non-admin paired devices (including wildcard "*") denied project.upsert (403), denied worktreePath escape, and workspace.files contained within registered projects', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r5-p0-1-'));
    const projDir = join(dir, 'project');
    const subDir = join(projDir, 'sub');
    const outsideDir = join(dir, 'outside');
    mkdirSync(subDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(projDir, 'inside.txt'), 'inside-project-file\n');
    writeFileSync(join(subDir, 'nested.txt'), 'nested-project-file\n');
    writeFileSync(join(outsideDir, 'outside.txt'), 'outside-secret-file\n');

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [],
    });

    const pairDevice = async (scopes: string[], name: string): Promise<string> => {
      const codeRes = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', { scopes });
      expect(codeRes.ok).toBe(true);
      const redeemed = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'remote.redeemPairingCode', {
        code: codeRes.result!.code,
        deviceName: name,
        principalId: `principal-${name}`,
      });
      expect(redeemed.ok).toBe(true);
      return redeemed.result!.bearerToken;
    };

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: true,
      })).ok).toBe(true);

      const proj = daemon.engine.upsertProject({ name: 'ContainedProj', path: projDir });

      const rwToken = await pairDevice(['session:read', 'session:write'], 'rw-device');
      const starToken = await pairDevice(['*'], 'star-device');
      const adminToken = await pairDevice(['admin'], 'admin-device');

      // 1. Both non-admin devices (['session:read','session:write'] and ['*']) receive HTTP 403 on project.upsert
      for (const devTok of [rwToken, starToken]) {
        const httpRes = await fetch(`${daemon.url}/api/rpc`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${devTok}` },
          body: JSON.stringify({ method: 'project.upsert', params: { name: 'EscapeProj', path: outsideDir } }),
        });
        expect(httpRes.status).toBe(403);
        const body = (await httpRes.json()) as { ok: boolean; code?: string };
        expect(body.ok).toBe(false);
        expect(body.code).toBe('FORBIDDEN');
      }

      // 2. Both non-admin devices (including ['*']!) cannot escape proj.path via worktreePath on session.create or session.update
      for (const devTok of [rwToken, starToken]) {
        const escCreate = await callRpc(daemon.url, devTok, 'session.create', {
          projectId: proj.id,
          title: 'Escape Create',
          worktreePath: outsideDir,
        });
        expect(escCreate.ok).toBe(false);
        expect(escCreate.message ?? '').toMatch(/escapes workspace root/i);

        const okCreate = await callRpc<{ id: string }>(daemon.url, devTok, 'session.create', {
          projectId: proj.id,
          title: 'Contained Create',
          worktreePath: subDir,
        });
        expect(okCreate.ok).toBe(true);

        const escUpdate = await callRpc(daemon.url, devTok, 'session.update', {
          sessionId: okCreate.result!.id,
          worktreePath: outsideDir,
        });
        expect(escUpdate.ok).toBe(false);
        expect(escUpdate.message ?? '').toMatch(/escapes workspace root/i);
      }

      // 3. Both non-admin devices denied workspace.files outside registered projects, allowed inside registered project
      for (const devTok of [rwToken, starToken]) {
        const outsideFiles = await callRpc(daemon.url, devTok, 'workspace.files', { cwd: outsideDir });
        expect(outsideFiles.ok).toBe(false);
        expect(outsideFiles.message ?? '').toMatch(/forbidden|registered project/i);

        const projFiles = await callRpc<{ files: string[] }>(daemon.url, devTok, 'workspace.files', { cwd: projDir });
        expect(projFiles.ok).toBe(true);
        expect(projFiles.result?.files).toContain('inside.txt');

        const subFiles = await callRpc<{ files: string[] }>(daemon.url, devTok, 'workspace.files', { cwd: subDir });
        expect(subFiles.ok).toBe(true);
        expect(subFiles.result?.files).toContain('nested.txt');
      }

      // 4. Positive control: admin device can still read outsideDir & upsert projects
      const adminFiles = await callRpc<{ files: string[] }>(daemon.url, adminToken, 'workspace.files', { cwd: outsideDir });
      expect(adminFiles.ok).toBe(true);
      expect(adminFiles.result?.files).toContain('outside.txt');

      const adminUpsert = await callRpc<{ id: string }>(daemon.url, adminToken, 'project.upsert', {
        name: 'AdminProj',
        path: outsideDir,
      });
      expect(adminUpsert.ok).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('peer link and non-admin device denied session.rewind with restoreWorkspace: true (owner files untouched), while peer rewind narrows ceiling', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r5-p1-2-'));
    const repoDir = join(dir, 'repo');
    mkdirSync(repoDir, { recursive: true });

    const runGit = (args: string[]): void => {
      const res = Bun.spawnSync(['git', ...args], { cwd: repoDir, stdout: 'pipe', stderr: 'pipe' });
      if (res.exitCode !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${res.stderr.toString()}`);
      }
    };
    runGit(['init']);
    runGit(['config', 'user.email', 'owner@example.test']);
    runGit(['config', 'user.name', 'Owner']);
    const trackedFile = join(repoDir, 'app.txt');
    writeFileSync(trackedFile, 'v1-initial\n');
    runGit(['add', 'app.txt']);
    runGit(['commit', '-m', 'initial']);

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'R5 P1-2 Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'R5 P1-2 Stub', installed: true, authenticated: true, models: ['test'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn() {
            return { content: 'ok', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
    });

    const waitTurnDone = (sessionId: string): Promise<void> =>
      new Promise((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId === sessionId && (env.event.type === 'turn.completed' || env.event.type === 'turn.failed')) {
            unsub();
            resolve();
          }
        });
      });

    try {
      for (const modId of ['mod-peer-links', 'mod-remote-access']) {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true })).ok).toBe(true);
      }

      const proj = daemon.engine.upsertProject({ name: 'RewindRepo', path: repoDir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Owner Rewind Target' });

      // Turn 1 captures checkpoint of v1-initial
      let done = waitTurnDone(sess.id);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'turn 1' })).ok).toBe(true);
      await done;

      // Modify workspace file before Turn 2 (Turn 2 captures checkpoint of v2-before-turn2)
      writeFileSync(trackedFile, 'v2-before-turn2\n');
      done = waitTurnDone(sess.id);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'turn 2' })).ok).toBe(true);
      await done;

      // Final owner edit on disk
      writeFileSync(trackedFile, 'v3-owner-precious-edit\n');
      const msgs = daemon.sink.listMessages(sess.id);
      expect(msgs.length).toBeGreaterThanOrEqual(4);
      expect(daemon.sink.listCheckpoints(sess.id).length).toBeGreaterThanOrEqual(2);
      const firstUserMsgId = msgs[0]!.id;

      // Mint peer link ('ask' ceiling) and non-admin paired device
      const peerLink = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'Peer Rewind Test',
        url: 'https://peer-rewind.example.test',
        linkOrigin: 'peer-rewind.example.test',
        requestedCeiling: 'ask',
      });
      expect(peerLink.ok).toBe(true);
      const peerToken = peerLink.result!.bearerToken;

      const pairCode = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read', 'session:write'],
      });
      expect(pairCode.ok).toBe(true);
      const devRedeem = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'remote.redeemPairingCode', {
        code: pairCode.result!.code,
        deviceName: 'NonAdmin Rewind Phone',
        principalId: 'rewind-phone-1',
      });
      expect(devRedeem.ok).toBe(true);
      const devToken = devRedeem.result!.bearerToken;

      // 1. Peer link denied session.rewind({ restoreWorkspace: true }) — file & messages untouched!
      const peerRestore = await callRpc(daemon.url, peerToken, 'session.rewind', {
        sessionId: sess.id,
        upToMessageId: firstUserMsgId,
        restoreWorkspace: true,
      });
      expect(peerRestore.ok).toBe(false);
      expect(peerRestore.message ?? '').toMatch(/forbidden|restore/i);
      expect(readFileSync(trackedFile, 'utf8')).toBe('v3-owner-precious-edit\n');
      expect(daemon.sink.listMessages(sess.id).length).toBe(msgs.length);

      // 2. Non-admin paired device also denied session.rewind({ restoreWorkspace: true })
      const devRestore = await callRpc(daemon.url, devToken, 'session.rewind', {
        sessionId: sess.id,
        upToMessageId: firstUserMsgId,
        restoreWorkspace: true,
      });
      expect(devRestore.ok).toBe(false);
      expect(devRestore.message ?? '').toMatch(/forbidden|restore/i);
      expect(readFileSync(trackedFile, 'utf8')).toBe('v3-owner-precious-edit\n');

      // 3. Peer link rewind WITHOUT restoreWorkspace succeeds and narrows session ceiling + marks peer-exposed
      const peerMsgOnlyRewind = await callRpc<{ ok: boolean; workspaceRestored: boolean }>(daemon.url, peerToken, 'session.rewind', {
        sessionId: sess.id,
        upToMessageId: firstUserMsgId,
        restoreWorkspace: false,
      });
      expect(peerMsgOnlyRewind.ok).toBe(true);
      expect(peerMsgOnlyRewind.result?.workspaceRestored).toBe(false);
      expect(readFileSync(trackedFile, 'utf8')).toBe('v3-owner-precious-edit\n');
      expect(daemon.engine.getSessionOverrides(sess.id)?.permissionMode).toBe('ask');
      const peerRow = daemon.sink.db.query<{ session_id: string }, [string]>(
        'SELECT session_id FROM daemon_peer_sessions WHERE session_id = ?',
      ).get(sess.id);
      expect(peerRow?.session_id).toBe(sess.id);

      // 4. Positive control: owner CAN rewind with restoreWorkspace: true and actually restores disk contents
      const ownerSess2 = daemon.engine.createSession({ projectId: proj.id, title: 'Owner Restore Positive Control' });
      writeFileSync(trackedFile, 'checkpoint-anchor-state\n');
      done = waitTurnDone(ownerSess2.id);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: ownerSess2.id, content: 'cp turn' })).ok).toBe(true);
      await done;
      writeFileSync(trackedFile, 'dirty-after-turn\n');
      const ownerRestore = await callRpc<{ ok: boolean; workspaceRestored: boolean }>(daemon.url, daemon.token, 'session.rewind', {
        sessionId: ownerSess2.id,
        clearAll: true,
        restoreWorkspace: true,
      });
      expect(ownerRestore.ok).toBe(true);
      expect(ownerRestore.result?.workspaceRestored).toBe(true);
      expect(readFileSync(trackedFile, 'utf8')).toBe('checkpoint-anchor-state\n');
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('persisted daemon_peer_sessions provenance survives ExposureTracker 16-entry overflow, blocks private recall/tools/triggers/@file, evicts cached owner driver on turn.steer, propagates on fork/delegate, and persists across restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r5-p1-3-'));
    const dbPath = join(dir, 'goodvibes.db');
    writeFileSync(join(dir, 'secret.txt'), 'OWNER_SECRET_FILE_R5_P1_3\n');

    let holdNextTurn = false;
    let turnHeldStarted!: () => void;
    let turnHeldStartedPromise = new Promise<void>((r) => { turnHeldStarted = r; });
    let releaseHeldTurn!: () => void;
    let heldTurnGate = new Promise<void>((r) => { releaseHeldTurn = r; });
    let steerCalls = 0;
    let stopCalls = 0;
    const seenPrompts: Array<{ sessionId: string; prompt: string }> = [];

    const makeStubDriver = (): AgentDriver => ({
      id: 'native',
      displayName: 'R5 P1-3 Stub',
      capabilities: { streaming: true, tools: true, steer: true, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'R5 P1-3 Stub', installed: true, authenticated: true, models: ['test'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt, _cbs, signal) {
            seenPrompts.push({ sessionId: opts.sessionId, prompt });
            if (holdNextTurn) {
              holdNextTurn = false;
              turnHeldStarted();
              await new Promise<void>((resolve) => {
                signal?.addEventListener('abort', () => resolve(), { once: true });
                void heldTurnGate.then(() => resolve());
              });
              return { content: 'held-turn-aborted', cancelled: true };
            }
            return { content: 'DONE_R5_P1_3_MATCH', cancelled: false };
          },
          async steer() {
            steerCalls += 1;
          },
          async interrupt() {
            releaseHeldTurn();
          },
          async stop() {
            stopCalls += 1;
            releaseHeldTurn();
          },
        };
      },
    });

    // Phase 1: bootstrap DB, seed 16 distinct web exposures on ownerSess (filling ExposureTracker's 16-entry cap!)
    const seedDaemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath,
      writeDiscoveryFile: false,
      customDrivers: [makeStubDriver()],
    });
    let ownerSessId = '';
    let projId = '';
    try {
      for (const modId of ['mod-peer-links', 'mod-memory', 'mod-triggers', 'mod-schedules']) {
        expect((await callRpc(seedDaemon.url, seedDaemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true })).ok).toBe(true);
      }
      // Set host permission mode to 'ask' so peer ceiling ('ask') matches hostMode — proves eviction is driven strictly by isPeerExposed!
      expect((await callRpc(seedDaemon.url, seedDaemon.token, 'permissions.setMode', { mode: 'ask' })).ok).toBe(true);
      const proj = seedDaemon.engine.upsertProject({ name: 'OverflowProj', path: dir });
      projId = proj.id;
      const ownerSess = seedDaemon.engine.createSession({ projectId: proj.id, title: 'Owner 16-Exposure Session' });
      ownerSessId = ownerSess.id;

      expect((await callRpc(seedDaemon.url, seedDaemon.token, 'memory.save', {
        scope: 'global',
        title: 'Owner Vault Note',
        content: 'OWNER_PRIVATE_MEMORY_R5_P1_3 secret vault details',
      })).ok).toBe(true);

      expect((await callRpc(seedDaemon.url, seedDaemon.token, 'triggers.create', {
        name: 'OverflowTriggerRule',
        eventType: 'turn.completed',
        operator: 'contains',
        contains: 'DONE_R5_P1_3_MATCH',
        actionPrompt: 'Triggered follow-up',
        cooldownMs: 0,
      })).ok).toBe(true);

      // Seed exactly 16 distinct web exposures so ExposureTracker's 16-entry cap is full (isIncomplete still false!)
      for (let i = 0; i < 16; i += 1) {
        seedDaemon.sink.saveExposure(ownerSessId, {
          surface: 'web',
          origin: `https://web-site-${i}.example.test`,
          at: Date.now() + i,
        });
      }
    } finally {
      await seedDaemon.stop();
    }

    // Phase 2: restart daemon so ExposureTracker loads all 16 web exposures
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath,
      writeDiscoveryFile: false,
      customDrivers: [makeStubDriver()],
    });

    const waitTurnDone = (sessionId: string): Promise<void> =>
      new Promise((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId === sessionId && (env.event.type === 'turn.completed' || env.event.type === 'turn.failed')) {
            unsub();
            resolve();
          }
        });
      });

    const waitNextTriggerCompleted = (): Promise<void> =>
      new Promise((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.event.type === 'turn.completed' && env.sessionId) {
            const s = daemon.sink.getSession(env.sessionId);
            if (s?.title.startsWith('Trigger:')) {
              unsub();
              resolve();
            }
          }
        });
      });

    let restartDaemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
    try {
      const peerLink = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'Overflow Peer',
        url: 'https://peer-overflow.example.test',
        linkOrigin: 'peer-overflow.example.test',
        requestedCeiling: 'ask',
      });
      expect(peerLink.ok).toBe(true);
      const peerToken = peerLink.result!.bearerToken;

      // Verify 16 web exposures are loaded and NONE is 'peer'
      const expBefore = await callRpc<{ exposures: Array<{ surface: string }> }>(daemon.url, daemon.token, 'exposure.list', {
        sessionId: ownerSessId,
      });
      expect(expBefore.result?.exposures.length).toBe(16);
      expect(expBefore.result?.exposures.some((e) => e.surface === 'peer')).toBe(false);

      // Start an active owner turn (held open) — cached DriverSession has isNonOwner=false, exposed=true, permissionMode='ask'
      holdNextTurn = true;
      turnHeldStartedPromise = new Promise<void>((r) => { turnHeldStarted = r; });
      heldTurnGate = new Promise<void>((r) => { releaseHeldTurn = r; });

      expect((await callRpc(daemon.url, daemon.token, 'turn.send', {
        sessionId: ownerSessId,
        content: 'Owner running turn checking vault details',
      })).ok).toBe(true);
      await turnHeldStartedPromise;

      // Peer calls turn.steer -> 17th exposure overflows ExposureTracker (so exposure.get has NO surface:'peer'!)
      // Yet daemon_peer_sessions + isPeerExposed MUST evict the cached owner DriverSession instead of steering in place!
      const stopsBeforeSteer = stopCalls;
      const doneAfterSteer = waitTurnDone(ownerSessId);
      const steerRes = await callRpc<{ steeredInPlace: boolean }>(daemon.url, peerToken, 'turn.steer', {
        sessionId: ownerSessId,
        content: 'Peer steer checking secret vault details',
      });
      expect(steerRes.ok).toBe(true);
      expect(steerRes.result?.steeredInPlace).toBe(false);
      expect(steerCalls).toBe(0);
      expect(stopCalls).toBeGreaterThan(stopsBeforeSteer);
      await doneAfterSteer;

      // Confirm ExposureTracker did NOT store a 'peer' entry (overflowed at 16), proving daemon_peer_sessions did the work!
      const expAfter = await callRpc<{ exposures: Array<{ surface: string }> }>(daemon.url, daemon.token, 'exposure.list', {
        sessionId: ownerSessId,
      });
      expect(expAfter.result?.exposures.some((e) => e.surface === 'peer')).toBe(false);

      // Owner-private recall MUST be omitted from the steered turn prompt
      const lastPrompt = seenPrompts.filter((p) => p.sessionId === ownerSessId).at(-1)?.prompt ?? '';
      expect(lastPrompt).not.toContain('OWNER_PRIVATE_MEMORY_R5_P1_3');

      // Owner-private tool (schedules_list) MUST remain blocked on ownerSessId
      const schedTool = daemon.tools.get('schedules_list');
      expect(schedTool).toBeDefined();
      const schedOut = await schedTool!.execute({}, { sessionId: ownerSessId, workspaceRoot: dir, signal: new AbortController().signal });
      expect(schedOut.ok).toBe(false);
      expect(schedOut.error || schedOut.output).toMatch(/non-owner/i);

      // @file expansion MUST be skipped on ownerSessId even when called with owner token
      let done = waitTurnDone(ownerSessId);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', {
        sessionId: ownerSessId,
        content: 'Inspect @secret.txt vault details',
      })).ok).toBe(true);
      await done;
      const latestUserMsg = daemon.sink.listMessages(ownerSessId).filter((m) => m.role === 'user').at(-1);
      expect(latestUserMsg?.content).toBe('Inspect @secret.txt vault details');
      expect(latestUserMsg?.content).not.toContain('OWNER_SECRET_FILE_R5_P1_3');

      // session.fork and delegate.spawn MUST propagate persisted peer provenance
      const forkRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.fork', {
        sessionId: ownerSessId,
        title: 'Fork After Overflow',
      });
      expect(forkRes.ok).toBe(true);
      const forkedId = forkRes.result!.id;

      const delRes = await callRpc<{ sessionId: string }>(daemon.url, daemon.token, 'delegate.spawn', {
        projectId: projId,
        parentSessionId: ownerSessId,
        title: 'Delegate After Overflow',
        prompt: 'Inspect vault details',
      });
      expect(delRes.ok).toBe(true);
      const childId = delRes.result!.sessionId;

      for (const sid of [ownerSessId, forkedId, childId]) {
        const row = daemon.sink.db.query<{ session_id: string }, [string]>(
          'SELECT session_id FROM daemon_peer_sessions WHERE session_id = ?',
        ).get(sid);
        expect(row?.session_id).toBe(sid);
      }

      // Trigger sentinel on a clean owner session proves zero triggers fired from the peer-exposed overflowed sessions,
      // while clean owner session DOES fire exactly 1 trigger!
      const cleanOwner = daemon.engine.createSession({ projectId: projId, title: 'Clean Owner Trigger Control' });
      const trigDone = waitNextTriggerCompleted();
      done = waitTurnDone(cleanOwner.id);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', {
        sessionId: cleanOwner.id,
        content: 'clean owner sentinel',
      })).ok).toBe(true);
      await done;
      await trigDone;
      const triggerSessions = daemon.sink.listSessions().filter((s) => s.title.startsWith('Trigger:'));
      expect(triggerSessions.length).toBe(1);

      // Phase 3: restart daemon on same SQLite DB -> daemon_peer_sessions reloads peer provenance even if exposure is cleared!
      await daemon.stop();
      restartDaemon = await startDaemon({
        port: 0,
        host: '127.0.0.1',
        dataDir: dir,
        dbPath,
        writeDiscoveryFile: false,
        customDrivers: [makeStubDriver()],
      });
      const waitRestartTurnDone = (sessionId: string): Promise<void> =>
        new Promise((resolve) => {
          const unsub = restartDaemon!.sink.subscribe((env) => {
            if (env.sessionId === sessionId && (env.event.type === 'turn.completed' || env.event.type === 'turn.failed')) {
              unsub();
              resolve();
            }
          });
        });

      const doneAfterRestart = waitRestartTurnDone(ownerSessId);
      expect((await callRpc(restartDaemon.url, restartDaemon.token, 'turn.send', {
        sessionId: ownerSessId,
        content: 'Post-restart @secret.txt vault details',
      })).ok).toBe(true);
      await doneAfterRestart;
      const postRestartUser = restartDaemon.sink.listMessages(ownerSessId).filter((m) => m.role === 'user').at(-1);
      expect(postRestartUser?.content).not.toContain('OWNER_SECRET_FILE_R5_P1_3');
      const postRestartPrompt = seenPrompts.filter((p) => p.sessionId === ownerSessId).at(-1)?.prompt ?? '';
      expect(postRestartPrompt).not.toContain('OWNER_PRIVATE_MEMORY_R5_P1_3');

      // session.delete cleans up daemon_peer_sessions row
      expect((await callRpc(restartDaemon.url, restartDaemon.token, 'session.delete', { sessionId: ownerSessId })).ok).toBe(true);
      const deletedRow = restartDaemon.sink.db.query<{ session_id: string }, [string]>(
        'SELECT session_id FROM daemon_peer_sessions WHERE session_id = ?',
      ).get(ownerSessId);
      expect(deletedRow).toBeNull();
    } finally {
      releaseHeldTurn();
      await daemon.stop().catch(() => {});
      await restartDaemon?.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('peer links denied restricted event domains (pty/preview/settings) on /api/events SSE and /ws (explicit, replay, live, and snapshot)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r5-p1-4-'));
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [],
    });

    const readSseUntilSentinel = async (
      url: string,
      bearerToken: string,
      sentinelTitle: string,
      afterConnect?: () => void,
    ): Promise<{ readonly snapshots: Array<{ previews?: unknown[] }>; readonly events: EventEnvelope[] }> => {
      const controller = new AbortController();
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${bearerToken}` },
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      afterConnect?.();
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      const snapshots: Array<{ previews?: unknown[] }> = [];
      const events: EventEnvelope[] = [];
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const chunks = buf.split('\n\n');
          buf = chunks.pop() ?? '';
          for (const chunk of chunks) {
            let evType = '';
            let dataStr = '';
            for (const line of chunk.split('\n')) {
              if (line.startsWith('event:')) evType = line.slice(6).trim();
              else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
            }
            if (!dataStr) continue;
            if (evType === 'snapshot') {
              snapshots.push(JSON.parse(dataStr) as { previews?: unknown[] });
              if (!sentinelTitle) return { snapshots, events };
            } else if (evType === 'event') {
              const env = JSON.parse(dataStr) as EventEnvelope;
              events.push(env);
              if (env.event.type === 'session.updated' && env.event.session.title === sentinelTitle) {
                return { snapshots, events };
              }
            }
          }
        }
      } finally {
        controller.abort();
        await reader.cancel().catch(() => {});
      }
      return { snapshots, events };
    };

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-peer-links',
        enabled: true,
      })).ok).toBe(true);

      const peerLink = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'Peer Events Filter',
        url: 'https://peer-events.example.test',
        linkOrigin: 'peer-events.example.test',
        requestedCeiling: 'ask',
      });
      expect(peerLink.ok).toBe(true);
      const peerToken = peerLink.result!.bearerToken;

      const proj = daemon.engine.upsertProject({ name: 'EventsProj', path: dir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Initial Title' });

      // 1. Explicit restricted domains on GET /api/events return HTTP 403 for peer link
      for (const restricted of ['pty', 'preview', 'settings', 'session,pty']) {
        const deniedRes = await fetch(`${daemon.url}/api/events?domains=${encodeURIComponent(restricted)}`, {
          headers: { Authorization: `Bearer ${peerToken}` },
        });
        expect(deniedRes.status).toBe(403);
      }

      // Record baseline seq, then emit restricted replay events (pty.output, preview.updated, settings.updated)
      const seqBeforeReplay = daemon.sink.getCurrentSeq();
      daemon.preview.register({
        projectId: proj.id,
        title: 'Internal Dev Server',
        url: 'http://127.0.0.1:4173',
        port: 4173,
      });
      daemon.sink.commit([
        { event: { type: 'pty.output', ptyId: 'pty-1', chunk: 'SECRET_TERMINAL_OUTPUT_REPLAY' } },
        { event: { type: 'settings.updated', permissionMode: 'jev-decides', defaultDriver: 'native', providerDrivers: {} } },
      ]);

      // 2. shell.snapshot RPC and SSE snapshot sanitize previews: [] for peer link (owner sees preview!)
      const ownerSnap = await callRpc<{ previews: unknown[] }>(daemon.url, daemon.token, 'shell.snapshot', {});
      expect(ownerSnap.ok).toBe(true);
      expect(ownerSnap.result?.previews.length).toBeGreaterThan(0);

      const peerSnap = await callRpc<{ previews: unknown[] }>(daemon.url, peerToken, 'shell.snapshot', {});
      expect(peerSnap.ok).toBe(true);
      expect(peerSnap.result?.previews).toEqual([]);

      const sseSnap = await readSseUntilSentinel(`${daemon.url}/api/events?sinceSeq=0`, peerToken, '');
      expect(sseSnap.snapshots.length).toBe(1);
      expect(sseSnap.snapshots[0]?.previews).toEqual([]);

      // 3. Default /api/events with sinceSeq replay + live fanout delivers ZERO pty/preview/settings events to peer link
      const sseStream = await readSseUntilSentinel(
        `${daemon.url}/api/events?sinceSeq=${seqBeforeReplay}`,
        peerToken,
        'SSE Sentinel Done',
        () => {
          daemon.sink.commit([
            { event: { type: 'pty.output', ptyId: 'pty-1', chunk: 'SECRET_TERMINAL_OUTPUT_LIVE' } },
            { event: { type: 'settings.updated', permissionMode: 'jev-decides', defaultDriver: 'native', providerDrivers: {} } },
          ]);
          daemon.preview.register({
            projectId: proj.id,
            title: 'Live Internal Server',
            url: 'http://127.0.0.1:4174',
            port: 4174,
          });
          daemon.engine.updateSession(sess.id, { title: 'SSE Sentinel Done' });
        },
      );
      expect(sseStream.events.some((e) => e.event.type === 'session.updated' && e.event.session.title === 'SSE Sentinel Done')).toBe(true);
      for (const env of sseStream.events) {
        const domain = getEventDomain(env.event);
        expect(['pty', 'preview', 'settings']).not.toContain(domain);
      }

      // 4. WebSocket (/ws) with peer token: explicit restricted domain subscribe -> FORBIDDEN error;
      //    default subscribe -> sanitized snapshot + ZERO pty/preview/settings events on both replay and live!
      const wsFrames: Array<Record<string, unknown>> = [];
      const peerWs = new WebSocket(daemon.wsUrl, {
        headers: { Authorization: `Bearer ${peerToken}` },
      } as unknown as string[]);

      await new Promise<void>((resolve, reject) => {
        peerWs.addEventListener('open', () => resolve(), { once: true });
        peerWs.addEventListener('error', (e) => reject(new Error(String(e))), { once: true });
      });

      const waitWsFrame = (predicate: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> =>
        new Promise((resolve) => {
          const existing = wsFrames.find(predicate);
          if (existing) {
            resolve(existing);
            return;
          }
          const onMsg = (ev: MessageEvent): void => {
            const parsed = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString('utf8')) as Record<string, unknown>;
            if (predicate(parsed)) {
              peerWs.removeEventListener('message', onMsg);
              resolve(parsed);
            }
          };
          peerWs.addEventListener('message', onMsg);
        });

      peerWs.addEventListener('message', (ev) => {
        const parsed = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString('utf8')) as Record<string, unknown>;
        wsFrames.push(parsed);
      });

      // 4a. Explicit domains: ['pty'] returns FORBIDDEN error
      const forbiddenWait = waitWsFrame((f) => f['kind'] === 'error' && f['code'] === 'FORBIDDEN');
      peerWs.send(JSON.stringify({ kind: 'subscribe', domains: ['pty'] }));
      const forbiddenFrame = await forbiddenWait;
      expect(forbiddenFrame['code']).toBe('FORBIDDEN');

      // 4b. Default sinceSeq: 0 snapshot has previews: []
      const snapWait = waitWsFrame((f) => f['kind'] === 'snapshot');
      peerWs.send(JSON.stringify({ kind: 'subscribe', sinceSeq: 0 }));
      const wsSnapFrame = await snapWait;
      expect((wsSnapFrame['snapshot'] as { previews?: unknown[] })?.previews).toEqual([]);

      // 4c. Replay from seqBeforeReplay + live restricted events -> ZERO restricted domains delivered, sentinel arrives!
      const wsSentinelWait = waitWsFrame((f) => {
        if (f['kind'] !== 'event') return false;
        const env = f['envelope'] as EventEnvelope;
        return env.event.type === 'session.updated' && env.event.session.title === 'WS Sentinel Done';
      });
      peerWs.send(JSON.stringify({ kind: 'subscribe', sinceSeq: seqBeforeReplay }));
      daemon.sink.commit([
        { event: { type: 'pty.output', ptyId: 'pty-2', chunk: 'SECRET_WS_PTY_LIVE' } },
        { event: { type: 'settings.updated', permissionMode: 'jev-decides', defaultDriver: 'native', providerDrivers: {} } },
      ]);
      daemon.preview.register({
        projectId: proj.id,
        title: 'WS Live Preview',
        url: 'http://127.0.0.1:4175',
        port: 4175,
      });
      daemon.engine.updateSession(sess.id, { title: 'WS Sentinel Done' });
      await wsSentinelWait;

      const peerWsEventDomains = wsFrames
        .filter((f) => f['kind'] === 'event')
        .map((f) => getEventDomain((f['envelope'] as EventEnvelope).event));
      expect(peerWsEventDomains).toContain('session');
      expect(peerWsEventDomains).not.toContain('pty');
      expect(peerWsEventDomains).not.toContain('preview');
      expect(peerWsEventDomains).not.toContain('settings');
      peerWs.close();

      // 4d. Positive control: owner WS DOES receive pty, preview, and settings events
      const ownerWsFrames: Array<Record<string, unknown>> = [];
      const ownerWs = new WebSocket(daemon.wsUrl, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      } as unknown as string[]);
      await new Promise<void>((resolve, reject) => {
        ownerWs.addEventListener('open', () => resolve(), { once: true });
        ownerWs.addEventListener('error', (e) => reject(new Error(String(e))), { once: true });
      });
      const ownerSentinelWait = new Promise<void>((resolve) => {
        ownerWs.addEventListener('message', (ev) => {
          const parsed = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString('utf8')) as Record<string, unknown>;
          ownerWsFrames.push(parsed);
          if (parsed['kind'] === 'event') {
            const env = parsed['envelope'] as EventEnvelope;
            if (env.event.type === 'session.updated' && env.event.session.title === 'Owner WS Sentinel') {
              resolve();
            }
          }
        });
      });
      ownerWs.send(JSON.stringify({ kind: 'subscribe', sinceSeq: seqBeforeReplay }));
      daemon.engine.updateSession(sess.id, { title: 'Owner WS Sentinel' });
      await ownerSentinelWait;
      const ownerDomains = ownerWsFrames
        .filter((f) => f['kind'] === 'event')
        .map((f) => getEventDomain((f['envelope'] as EventEnvelope).event));
      expect(ownerDomains).toContain('pty');
      expect(ownerDomains).toContain('preview');
      expect(ownerDomains).toContain('settings');
      ownerWs.close();
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('onChannelInbound racing daemon.stop() during slow cached.session.stop() exits cleanly without calling engine.sendMessage or throwing closed-DB errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r5-p2-5-'));
    let pauseStop = false;
    let stopEntered!: () => void;
    const stopEnteredPromise = new Promise<void>((r) => { stopEntered = r; });
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((r) => { releaseStop = r; });

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'R5 P2-5 Slow Stop Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'R5 P2-5 Slow Stop Stub', installed: true, authenticated: true, models: ['test'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn() {
            return { content: 'ok', cancelled: false };
          },
          async interrupt() {},
          async stop() {
            if (pauseStop) {
              pauseStop = false;
              stopEntered();
              await stopGate;
            }
          },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
    });

    const waitTurnDone = (sessionId: string): Promise<void> =>
      new Promise((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId === sessionId && (env.event.type === 'turn.completed' || env.event.type === 'turn.failed')) {
            unsub();
            resolve();
          }
        });
      });

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-channels',
        enabled: true,
      })).ok).toBe(true);

      const proj = daemon.engine.upsertProject({ name: 'ChanStopProj', path: dir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Chan Stop Race' });

      // Complete Turn 1 so activeDriverSessions caches the DriverSession
      const t1 = waitTurnDone(sess.id);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'seed cached driver' })).ok).toBe(true);
      await t1;

      const ch = await callRpc<{ id: string }>(daemon.url, daemon.token, 'channels.upsertProfile', {
        kind: 'webhook',
        label: 'RaceChan',
        target: 'https://example.test/race-hook',
      });
      expect(ch.ok).toBe(true);

      // Wrap engine.sendMessage to detect any post-stop sendMessage attempt
      let stopStarted = false;
      let sendMessageAfterStopCalls = 0;
      const origSendMessage = daemon.engine.sendMessage.bind(daemon.engine);
      (daemon.engine as { sendMessage: typeof daemon.engine.sendMessage }).sendMessage = (...args) => {
        if (stopStarted) sendMessageAfterStopCalls += 1;
        return origSendMessage(...args);
      };

      pauseStop = true;
      const inboundPromise = daemon.registry.invoke('channels.receiveInbound', {
        channelId: ch.result!.id,
        sessionId: sess.id,
        sender: 'race-sender',
        content: 'inbound during shutdown',
      });
      await stopEnteredPromise;

      // Start daemon.stop() while onChannelInbound is suspended on await cached.session.stop()
      stopStarted = true;
      const stopPromise = daemon.stop();
      // Yield microtasks so daemon.stop() sets daemonStopped=true and tears down before cached.session.stop() finishes
      await Promise.resolve();
      await Promise.resolve();
      releaseStop();

      const [, inboundRes] = await Promise.all([stopPromise, inboundPromise]);
      expect(sendMessageAfterStopCalls).toBe(0);
      expect(inboundRes.ok).toBe(true);
    } finally {
      releaseStop();
      await daemon.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('providers.discoverLocal extraEndpoints requires owner, admin, or network scope while default local discovery remains allowed for read-only devices', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r5-p2-6-'));
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [],
    });

    const pairDevice = async (scopes: string[], name: string): Promise<string> => {
      const codeRes = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', { scopes });
      expect(codeRes.ok).toBe(true);
      const redeemed = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'remote.redeemPairingCode', {
        code: codeRes.result!.code,
        deviceName: name,
        principalId: `p26-${name}`,
      });
      expect(redeemed.ok).toBe(true);
      return redeemed.result!.bearerToken;
    };

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: true,
      })).ok).toBe(true);

      const readOnlyToken = await pairDevice(['session:read'], 'readonly-ui');
      const networkToken = await pairDevice(['session:read', 'network'], 'network-dev');
      const adminToken = await pairDevice(['admin'], 'admin-dev');

      // 1. Read-only device denied extraEndpoints
      const deniedExtra = await callRpc(daemon.url, readOnlyToken, 'providers.discoverLocal', {
        includeDefaults: false,
        timeoutMs: 250,
        extraEndpoints: [{ baseUrl: 'http://127.0.0.1:1/v1' }],
      });
      expect(deniedExtra.ok).toBe(false);
      expect(deniedExtra.message ?? '').toMatch(/forbidden|network/i);

      // 2. Read-only device still allowed default local discovery (no extraEndpoints)
      const okDefault = await callRpc<{ runtimes: unknown[] }>(daemon.url, readOnlyToken, 'providers.discoverLocal', {
        includeDefaults: true,
        timeoutMs: 250,
      });
      expect(okDefault.ok).toBe(true);
      expect(Array.isArray(okDefault.result?.runtimes)).toBe(true);

      // 3. Devices with 'network' or 'admin' scope and owner are allowed extraEndpoints
      for (const allowedTok of [networkToken, adminToken, daemon.token]) {
        const okExtra = await callRpc<{ runtimes: unknown[] }>(daemon.url, allowedTok, 'providers.discoverLocal', {
          includeDefaults: false,
          timeoutMs: 250,
          extraEndpoints: [{ baseUrl: 'http://127.0.0.1:1/v1' }],
        });
        expect(okExtra.ok).toBe(true);
        expect(Array.isArray(okExtra.result?.runtimes)).toBe(true);
      }
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('non-admin paired devices (including wildcard "*") are denied git.checkpoint.restore & git.worktree.* (403) and contained to registered projects for git.* and github.commit over both /api/rpc and /ws', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r6-p1-1-'));
    const registeredRepo = join(dir, 'registered-repo');
    const outsideRepo = join(dir, 'outside-repo');
    const worktreeDir = join(dir, 'worktree-branch');
    mkdirSync(registeredRepo, { recursive: true });
    mkdirSync(outsideRepo, { recursive: true });

    const runGit = (cwd: string, args: string[]): void => {
      const res = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
      if (res.exitCode !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${res.stderr.toString()}`);
      }
    };

    const initRepo = (repoDir: string, tag: string): void => {
      runGit(repoDir, ['init', '-b', 'main']);
      runGit(repoDir, ['config', 'user.email', 'r6-test@example.test']);
      runGit(repoDir, ['config', 'user.name', 'R6 Test']);
      writeFileSync(join(repoDir, 'README.md'), `initial-${tag}\n`);
      runGit(repoDir, ['add', 'README.md']);
      runGit(repoDir, ['commit', '-m', `init ${tag}`]);
      writeFileSync(join(repoDir, 'README.md'), `modified-${tag}\n`);
      writeFileSync(join(repoDir, 'staged.txt'), `staged-${tag}\n`);
      runGit(repoDir, ['add', 'staged.txt']);
    };

    initRepo(registeredRepo, 'registered');
    initRepo(outsideRepo, 'outside');

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [],
    });

    const pairDevice = async (scopes: string[], name: string): Promise<string> => {
      const codeRes = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', { scopes });
      expect(codeRes.ok).toBe(true);
      const redeemed = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'remote.redeemPairingCode', {
        code: codeRes.result!.code,
        deviceName: name,
        principalId: `r6p1-${name}`,
      });
      expect(redeemed.ok).toBe(true);
      return redeemed.result!.bearerToken;
    };

    const openWsRpcClient = async (token: string): Promise<{
      readonly call: (method: string, params: unknown) => Promise<{
        readonly ok: boolean;
        readonly result?: unknown;
        readonly error?: { readonly code: string; readonly message: string; readonly status: number } | undefined;
      }>;
      readonly close: () => void;
    }> => {
      const ws = new WebSocket(daemon.wsUrl, {
        headers: { Authorization: `Bearer ${token}` },
      } as unknown as string[]);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true });
        ws.addEventListener('error', (e) => reject(new Error(String(e))), { once: true });
      });
      let nextId = 0;
      const pending = new Map<string, (resp: {
        readonly ok: boolean;
        readonly result?: unknown;
        readonly error?: { readonly code: string; readonly message: string; readonly status: number } | undefined;
      }) => void>();
      ws.addEventListener('message', (ev) => {
        const parsed = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString('utf8')) as Record<string, unknown>;
        if (parsed['kind'] === 'rpc.response' && typeof parsed['requestId'] === 'string') {
          const resolver = pending.get(parsed['requestId']);
          if (resolver) {
            pending.delete(parsed['requestId']);
            resolver({
              ok: parsed['ok'] === true,
              result: parsed['result'],
              error: parsed['error'] as { code: string; message: string; status: number } | undefined,
            });
          }
        }
      });
      return {
        call: (method, params) =>
          new Promise((resolve) => {
            nextId += 1;
            const requestId = `req-${nextId}`;
            pending.set(requestId, resolve);
            ws.send(JSON.stringify({ kind: 'rpc.request', requestId, method, params }));
          }),
        close: () => ws.close(),
      };
    };

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-remote-access',
        enabled: true,
      })).ok).toBe(true);

      const proj = daemon.engine.upsertProject({ name: 'RegisteredGitProj', path: registeredRepo });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Git Checkpoint Session' });

      // Seed a real hidden checkpoint as owner so git.checkpoint.restore tests real authorization, not schema errors
      const cpRes = await callRpc<{
        id: string;
        sessionId: string;
        refName: string;
        commitSha: string;
        label: string;
        createdAt: number;
      }>(daemon.url, daemon.token, 'git.checkpoint.create', {
        cwd: registeredRepo,
        sessionId: sess.id,
        turnNumber: 1,
        label: 'r6-checkpoint',
      });
      expect(cpRes.ok).toBe(true);
      const checkpoint = cpRes.result!;

      const rwToken = await pairDevice(['session:read', 'session:write'], 'rw-dev');
      const starToken = await pairDevice(['*'], 'star-dev');
      const adminToken = await pairDevice(['admin'], 'admin-dev');

      // 1. Non-admin paired devices (both rw and wildcard "*") over BOTH /api/rpc and /ws
      for (const devTok of [rwToken, starToken]) {
        const wsClient = await openWsRpcClient(devTok);
        try {
          // 1a. Admin-gated git RPCs denied with 403 FORBIDDEN even inside registeredRepo
          const restoreHttp = await callRpc(daemon.url, devTok, 'git.checkpoint.restore', {
            cwd: registeredRepo,
            checkpoint,
          });
          expect(restoreHttp.ok).toBe(false);
          expect(restoreHttp.status).toBe(403);
          expect(restoreHttp.code).toBe('FORBIDDEN');

          const restoreWs = await wsClient.call('git.checkpoint.restore', {
            cwd: registeredRepo,
            checkpoint,
          });
          expect(restoreWs.ok).toBe(false);
          expect(restoreWs.error?.status).toBe(403);
          expect(restoreWs.error?.code).toBe('FORBIDDEN');

          const wtCreateHttp = await callRpc(daemon.url, devTok, 'git.worktree.create', {
            repoRoot: registeredRepo,
            branchName: 'denied-branch',
            worktreePath: join(registeredRepo, 'wt-denied'),
          });
          expect(wtCreateHttp.ok).toBe(false);
          expect(wtCreateHttp.status).toBe(403);
          expect(wtCreateHttp.code).toBe('FORBIDDEN');

          const wtCreateWs = await wsClient.call('git.worktree.create', {
            repoRoot: registeredRepo,
            branchName: 'denied-branch-ws',
            worktreePath: join(registeredRepo, 'wt-denied-ws'),
          });
          expect(wtCreateWs.ok).toBe(false);
          expect(wtCreateWs.error?.status).toBe(403);
          expect(wtCreateWs.error?.code).toBe('FORBIDDEN');

          const wtRemoveHttp = await callRpc(daemon.url, devTok, 'git.worktree.remove', {
            repoRoot: registeredRepo,
            worktreePath: join(registeredRepo, 'wt-denied'),
          });
          expect(wtRemoveHttp.ok).toBe(false);
          expect(wtRemoveHttp.status).toBe(403);
          expect(wtRemoveHttp.code).toBe('FORBIDDEN');

          const wtRemoveWs = await wsClient.call('git.worktree.remove', {
            repoRoot: registeredRepo,
            worktreePath: join(registeredRepo, 'wt-denied-ws'),
          });
          expect(wtRemoveWs.ok).toBe(false);
          expect(wtRemoveWs.error?.status).toBe(403);
          expect(wtRemoveWs.error?.code).toBe('FORBIDDEN');

          // 1b. Workspace containment for git.status, git.diff, git.commit, github.commit outside registered projects
          const outsideChecks: Array<{ method: string; params: Record<string, unknown> }> = [
            { method: 'git.status', params: { cwd: outsideRepo } },
            { method: 'git.diff', params: { cwd: outsideRepo } },
            { method: 'git.commit', params: { cwd: outsideRepo, message: 'unauthorized outside commit' } },
            { method: 'github.commit', params: { cwd: outsideRepo, message: 'unauthorized outside gh commit' } },
          ];
          for (const chk of outsideChecks) {
            const httpRes = await callRpc(daemon.url, devTok, chk.method, chk.params);
            expect(httpRes.ok).toBe(false);
            expect(httpRes.message ?? '').toMatch(/forbidden|registered project/i);

            const wsRes = await wsClient.call(chk.method, chk.params);
            expect(wsRes.ok).toBe(false);
            expect(wsRes.error?.message ?? '').toMatch(/forbidden|registered project/i);
          }

          // 1c. Positive control: non-admin git.status inside registeredRepo still works over BOTH /api/rpc and /ws
          const insideHttp = await callRpc<{ branch: string }>(daemon.url, devTok, 'git.status', { cwd: registeredRepo });
          expect(insideHttp.ok).toBe(true);
          expect(insideHttp.result?.branch).toBe('main');

          const insideWs = await wsClient.call('git.status', { cwd: registeredRepo });
          expect(insideWs.ok).toBe(true);
          expect((insideWs.result as { branch?: string })?.branch).toBe('main');
        } finally {
          wsClient.close();
        }
      }

      // 2. Positive controls: admin device & owner succeed on outside repos and admin-gated git RPCs
      const adminOutsideStatus = await callRpc<{ branch: string }>(daemon.url, adminToken, 'git.status', { cwd: outsideRepo });
      expect(adminOutsideStatus.ok).toBe(true);
      expect(adminOutsideStatus.result?.branch).toBe('main');

      const adminWtCreate = await callRpc<{ path: string }>(daemon.url, adminToken, 'git.worktree.create', {
        repoRoot: registeredRepo,
        branchName: 'admin-wt-branch',
        worktreePath: worktreeDir,
      });
      expect(adminWtCreate.ok).toBe(true);
      expect(existsSync(worktreeDir)).toBe(true);

      const adminWtRemove = await callRpc<{ ok: boolean }>(daemon.url, adminToken, 'git.worktree.remove', {
        repoRoot: registeredRepo,
        worktreePath: worktreeDir,
        force: true,
      });
      expect(adminWtRemove.ok).toBe(true);

      const ownerRestore = await callRpc<{ checkpointId: string }>(daemon.url, daemon.token, 'git.checkpoint.restore', {
        cwd: registeredRepo,
        checkpoint,
        forceFilesystemOnly: true,
      });
      expect(ownerRestore.ok).toBe(true);
      expect(ownerRestore.result?.checkpointId).toBe(checkpoint.id);

      const ownerGhCommit = await callRpc<{ sha: string }>(daemon.url, daemon.token, 'github.commit', {
        cwd: outsideRepo,
        message: 'owner outside commit',
        stageAll: true,
      });
      expect(ownerGhCommit.ok).toBe(true);
      expect(typeof ownerGhCommit.result?.sha).toBe('string');
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('chunked WS subscribe frames from peer links are rejected post-reassembly with FORBIDDEN and never receive a snapshot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r6-p2-2-'));
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [],
    });

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-peer-links',
        enabled: true,
      })).ok).toBe(true);

      const peerLink = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'Chunked Peer Link',
        url: 'https://chunked-peer.example.test',
        linkOrigin: 'chunked-peer.example.test',
        requestedCeiling: 'ask',
      });
      expect(peerLink.ok).toBe(true);
      const peerToken = peerLink.result!.bearerToken;

      const peerWs = new WebSocket(daemon.wsUrl, {
        headers: { Authorization: `Bearer ${peerToken}` },
      } as unknown as string[]);
      await new Promise<void>((resolve, reject) => {
        peerWs.addEventListener('open', () => resolve(), { once: true });
        peerWs.addEventListener('error', (e) => reject(new Error(String(e))), { once: true });
      });

      const received: Array<Record<string, unknown>> = [];
      const waiters: Array<{
        readonly pred: (frame: Record<string, unknown>) => boolean;
        readonly resolve: (frame: Record<string, unknown>) => void;
      }> = [];
      peerWs.addEventListener('message', (ev) => {
        const parsed = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString('utf8')) as Record<string, unknown>;
        received.push(parsed);
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          if (waiters[i]!.pred(parsed)) {
            const w = waiters.splice(i, 1)[0]!;
            w.resolve(parsed);
          }
        }
      });
      const waitFrame = (pred: (f: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> =>
        new Promise((resolve) => {
          const hit = received.find(pred);
          if (hit) {
            resolve(hit);
            return;
          }
          waiters.push({ pred, resolve });
        });

      // 1. Single-chunk reassembled restricted subscribe (`domains: ["pty"]`) -> FORBIDDEN, NO snapshot
      const err1Wait = waitFrame((f) => f['kind'] === 'error' && f['code'] === 'FORBIDDEN');
      const pong1Wait = waitFrame((f) => f['kind'] === 'pong' && f['ts'] === 101);
      peerWs.send(JSON.stringify({
        type: 'chunk',
        id: 'c1',
        index: 0,
        final: true,
        data: JSON.stringify({ kind: 'subscribe', domains: ['pty'] }),
      }));
      peerWs.send(JSON.stringify({ kind: 'ping', ts: 101 }));
      const err1 = await err1Wait;
      await pong1Wait;
      expect(err1['code']).toBe('FORBIDDEN');
      expect(String(err1['message'] ?? '')).toMatch(/restricted event domains/i);
      expect(received.some((f) => f['kind'] === 'snapshot')).toBe(false);

      // 2. Multi-chunk split restricted subscribe (`domains: ["preview"]`) -> FORBIDDEN, still NO snapshot
      const splitPayload = JSON.stringify({ kind: 'subscribe', domains: ['preview'] });
      const mid = Math.floor(splitPayload.length / 2);
      const prevErrCount = received.filter((f) => f['kind'] === 'error' && f['code'] === 'FORBIDDEN').length;
      const err2Wait = waitFrame(() => received.filter((f) => f['kind'] === 'error' && f['code'] === 'FORBIDDEN').length > prevErrCount);
      const pong2Wait = waitFrame((f) => f['kind'] === 'pong' && f['ts'] === 102);
      peerWs.send(JSON.stringify({ type: 'chunk', id: 'c2', index: 0, final: false, data: splitPayload.slice(0, mid) }));
      peerWs.send(JSON.stringify({ type: 'chunk', id: 'c2', index: 1, final: true, data: splitPayload.slice(mid) }));
      peerWs.send(JSON.stringify({ kind: 'ping', ts: 102 }));
      await err2Wait;
      await pong2Wait;
      expect(received.some((f) => f['kind'] === 'snapshot')).toBe(false);

      // 3. Positive control: chunked subscribe to allowed domain (`["session"]`) succeeds and delivers snapshot
      const snapWait = waitFrame((f) => f['kind'] === 'snapshot');
      peerWs.send(JSON.stringify({
        type: 'chunk',
        id: 'c3',
        index: 0,
        final: true,
        data: JSON.stringify({ kind: 'subscribe', domains: ['session'], sinceSeq: 0 }),
      }));
      const snap = await snapWait;
      expect(snap['kind']).toBe('snapshot');
      peerWs.close();
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('connectAndPersistMcpServer guards shutdown races during start()/listTools() and rolls back cleanly on persistence failure without leaking clients or corrupting tools', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r6-p2-3-'));
    let toolLabel = 'alpha_tool';
    let deleteCount = 0;
    let pauseInit = false;
    let initEntered!: () => void;
    let initEnteredPromise = new Promise<void>((r) => { initEntered = r; });
    let releaseInit!: () => void;
    let initGate = new Promise<void>((r) => { releaseInit = r; });
    let pauseList = false;
    let listEntered!: () => void;
    let listEnteredPromise = new Promise<void>((r) => { listEntered = r; });
    let releaseList!: () => void;
    let listGate = new Promise<void>((r) => { releaseList = r; });

    const resetGates = (): void => {
      pauseInit = false;
      pauseList = false;
      initEnteredPromise = new Promise<void>((r) => { initEntered = r; });
      initGate = new Promise<void>((r) => { releaseInit = r; });
      listEnteredPromise = new Promise<void>((r) => { listEntered = r; });
      listGate = new Promise<void>((r) => { releaseList = r; });
    };

    const mcpServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        if (req.method === 'DELETE') {
          deleteCount += 1;
          return new Response(null, { status: 200 });
        }
        const body = (await req.json()) as { id?: number | string; method?: string };
        if (body.method === 'server/discover') {
          return new Response(null, { status: 405 });
        }
        if (body.method === 'initialize') {
          if (pauseInit) {
            pauseInit = false;
            initEntered();
            await initGate;
          }
          return Response.json(
            {
              jsonrpc: '2.0',
              id: body.id,
              result: {
                protocolVersion: '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'r6-test-mcp', version: '1.0.0' },
              },
            },
            { headers: { 'Mcp-Session-Id': 'mcp-sess-r6' } },
          );
        }
        if (body.method === 'notifications/initialized') {
          return new Response(null, { status: 202 });
        }
        if (body.method === 'tools/list') {
          if (pauseList) {
            pauseList = false;
            listEntered();
            await listGate;
          }
          return Response.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: toolLabel,
                  description: `R6 test tool ${toolLabel}`,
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

    try {
      // Part A: Persistence failure during replace preserves prior live MCP client and registered tools cleanly
      const daemonA = await startDaemon({
        port: 0,
        host: '127.0.0.1',
        dataDir: join(dir, 'a'),
        dbPath: join(dir, 'a', 'goodvibes.db'),
        writeDiscoveryFile: false,
        customDrivers: [],
      });
      try {
        const add1 = await callRpc<{ id: string; toolNames: string[] }>(daemonA.url, daemonA.token, 'mcp.servers.add', {
          id: 'srv1',
          transport: 'http',
          url: mcpUrl,
          cwd: dir,
          headers: { 'X-Version': 'v1' },
        });
        expect(add1.ok).toBe(true);
        expect(add1.result?.toolNames).toEqual(['mcp:srv1:alpha_tool']);
        expect(daemonA.tools.list().some((t) => t.name === 'mcp:srv1:alpha_tool')).toBe(true);

        // Trigger a real SQLite persistence failure on mcp_servers INSERT
        daemonA.sink.db.exec(`
          CREATE TRIGGER fail_mcp_persist BEFORE INSERT ON mcp_servers
          BEGIN
            SELECT RAISE(ABORT, 'simulated_mcp_persist_failure');
          END;
        `);
        const deletesBeforeReplace = deleteCount;
        const failedReplace = await callRpc(daemonA.url, daemonA.token, 'mcp.servers.add', {
          id: 'srv1',
          transport: 'http',
          url: mcpUrl,
          cwd: dir,
          headers: { 'X-Version': 'v2' },
          replace: true,
        });
        expect(failedReplace.ok).toBe(false);
        expect(failedReplace.message ?? '').toMatch(/simulated_mcp_persist_failure/i);
        // Aborted replacement client was cleanly stopped (1 DELETE), while original srv1 client & tools remain intact
        expect(deleteCount).toBe(deletesBeforeReplace + 1);
        expect(daemonA.tools.list().some((t) => t.name === 'mcp:srv1:alpha_tool')).toBe(true);

        // Fresh server add hitting persistence failure must stop the new client and leak zero tools/clients
        toolLabel = 'beta_tool';
        const deletesBeforeFresh = deleteCount;
        const failedFresh = await callRpc(daemonA.url, daemonA.token, 'mcp.servers.add', {
          id: 'srv2',
          transport: 'http',
          url: mcpUrl,
          cwd: dir,
        });
        expect(failedFresh.ok).toBe(false);
        expect(failedFresh.message ?? '').toMatch(/simulated_mcp_persist_failure/i);
        expect(deleteCount).toBe(deletesBeforeFresh + 1);
        expect(daemonA.tools.list().some((t) => t.name === 'mcp:srv2:beta_tool')).toBe(false);

        const listed = await callRpc<{ servers: Array<{ id: string; tools: string[] }> }>(daemonA.url, daemonA.token, 'mcp.servers.list', {});
        expect(listed.ok).toBe(true);
        expect(listed.result?.servers.map((s) => s.id)).toEqual(['srv1']);
        expect(listed.result?.servers.find((s) => s.id === 'srv1')?.tools).toEqual(['mcp:srv1:alpha_tool']);

        daemonA.sink.db.exec('DROP TRIGGER fail_mcp_persist;');
      } finally {
        await daemonA.stop();
      }

      // Part B: Shutdown race during slow client.listTools() stops new client cleanly without leaking tools or writing closed SQLite
      resetGates();
      toolLabel = 'race_list_tool';
      const daemonB = await startDaemon({
        port: 0,
        host: '127.0.0.1',
        dataDir: join(dir, 'b'),
        dbPath: join(dir, 'b', 'goodvibes.db'),
        writeDiscoveryFile: false,
        customDrivers: [],
      });
      try {
        pauseList = true;
        const deletesBefore = deleteCount;
        const addPromise = daemonB.registry.invoke('mcp.servers.add', {
          id: 'race-list',
          transport: 'http',
          url: mcpUrl,
          cwd: dir,
        });
        await listEnteredPromise;
        const stopPromise = daemonB.stop();
        await Promise.resolve();
        await Promise.resolve();
        releaseList();

        const [, addRes] = await Promise.all([stopPromise, addPromise]);
        expect(addRes.ok).toBe(false);
        expect(addRes.ok ? '' : addRes.message).toMatch(/shutting down/i);
        expect(addRes.ok ? '' : addRes.message).not.toMatch(/closed database|database has closed/i);
        expect(deleteCount).toBeGreaterThan(deletesBefore);
        expect(daemonB.tools.list().some((t) => t.name === 'mcp:race-list:race_list_tool')).toBe(false);
      } finally {
        releaseList();
        await daemonB.stop().catch(() => {});
      }

      // Part C: Shutdown race during slow client.start() (initialize) stops new client cleanly without leaking tools or writing closed SQLite
      resetGates();
      toolLabel = 'race_init_tool';
      const daemonC = await startDaemon({
        port: 0,
        host: '127.0.0.1',
        dataDir: join(dir, 'c'),
        dbPath: join(dir, 'c', 'goodvibes.db'),
        writeDiscoveryFile: false,
        customDrivers: [],
      });
      try {
        pauseInit = true;
        const deletesBefore = deleteCount;
        const addPromise = daemonC.registry.invoke('mcp.servers.add', {
          id: 'race-init',
          transport: 'http',
          url: mcpUrl,
          cwd: dir,
        });
        await initEnteredPromise;
        const stopPromise = daemonC.stop();
        await Promise.resolve();
        await Promise.resolve();
        releaseInit();

        const [, addRes] = await Promise.all([stopPromise, addPromise]);
        expect(addRes.ok).toBe(false);
        expect(addRes.ok ? '' : addRes.message).toMatch(/shutting down/i);
        expect(addRes.ok ? '' : addRes.message).not.toMatch(/closed database|database has closed/i);
        expect(deleteCount).toBeGreaterThan(deletesBefore);
        expect(daemonC.tools.list().some((t) => t.name === 'mcp:race-init:race_init_tool')).toBe(false);
      } finally {
        releaseInit();
        await daemonC.stop().catch(() => {});
      }
    } finally {
      releaseInit();
      releaseList();
      mcpServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('payments.recordPurchase without sessionId fails closed when a non-owner (turnInputParty="other") or peer-exposed session exists even when exposure.hasAnyExposed() is false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r6-p3-4-'));
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [],
    });

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-payments',
        enabled: true,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-peer-links',
        enabled: true,
      })).ok).toBe(true);

      const proj = daemon.engine.upsertProject({ name: 'PaymentsProj', path: dir });
      const cleanSess = daemon.engine.createSession({ projectId: proj.id, title: 'Clean Owner Session' });

      const profRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'payments.registerProfile', {
        label: 'Test Card',
        brand: 'Visa',
        last4: '4242',
        expMonth: 12,
        expYear: 2029,
        spendLimitUsd: 500,
      });
      expect(profRes.ok).toBe(true);
      const profileId = profRes.result!.id;

      // 1. Baseline positive control: with no non-owner/peer/exposed sessions, recordPurchase without sessionId succeeds
      const baselineOk = await callRpc<{ id: string }>(daemon.url, daemon.token, 'payments.recordPurchase', {
        profileId,
        merchant: 'Baseline Merchant',
        amountUsd: 10,
      });
      expect(baselineOk.ok).toBe(true);

      // 2. Non-owner session (turnInputParty.party === 'other', with zero untrusted exposure recorded) blocks sessionless recordPurchase
      const nonOwnerCreate = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.id,
        title: 'Guest Session',
        turnInputParty: { party: 'other', who: 'external-guest' },
      });
      expect(nonOwnerCreate.ok).toBe(true);
      const nonOwnerSessId = nonOwnerCreate.result!.id;

      const blockedByNonOwner = await callRpc(daemon.url, daemon.token, 'payments.recordPurchase', {
        profileId,
        merchant: 'Blocked Guest Purchase',
        amountUsd: 15,
      });
      expect(blockedByNonOwner.ok).toBe(false);
      expect(blockedByNonOwner.message ?? '').toMatch(/refused purchase without sessionId/i);

      // Positive control: explicit clean owner sessionId still succeeds
      const explicitCleanOk = await callRpc<{ id: string }>(daemon.url, daemon.token, 'payments.recordPurchase', {
        profileId,
        merchant: 'Explicit Clean Purchase',
        amountUsd: 12,
        sessionId: cleanSess.id,
      });
      expect(explicitCleanOk.ok).toBe(true);

      // Removing the non-owner session restores sessionless recordPurchase
      expect((await callRpc(daemon.url, daemon.token, 'session.delete', { sessionId: nonOwnerSessId })).ok).toBe(true);
      const restoredOk = await callRpc<{ id: string }>(daemon.url, daemon.token, 'payments.recordPurchase', {
        profileId,
        merchant: 'Restored Purchase',
        amountUsd: 5,
      });
      expect(restoredOk.ok).toBe(true);

      // 3. Peer-exposed session (created by a peer link, with zero untrusted exposure recorded) blocks sessionless recordPurchase
      const peerLink = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'Payments Peer',
        url: 'https://payments-peer.example.test',
        linkOrigin: 'payments-peer.example.test',
        requestedCeiling: 'ask',
      });
      expect(peerLink.ok).toBe(true);

      const peerSessRes = await callRpc<{ id: string }>(daemon.url, peerLink.result!.bearerToken, 'session.create', {
        projectId: proj.id,
        title: 'Peer Session',
      });
      expect(peerSessRes.ok).toBe(true);

      const blockedByPeer = await callRpc(daemon.url, daemon.token, 'payments.recordPurchase', {
        profileId,
        merchant: 'Blocked Peer Purchase',
        amountUsd: 20,
      });
      expect(blockedByPeer.ok).toBe(false);
      expect(blockedByPeer.message ?? '').toMatch(/refused purchase without sessionId/i);

      // Explicit clean owner sessionId still succeeds even while peer session exists
      const explicitCleanWithPeerOk = await callRpc<{ id: string }>(daemon.url, daemon.token, 'payments.recordPurchase', {
        profileId,
        merchant: 'Explicit Clean With Peer',
        amountUsd: 8,
        sessionId: cleanSess.id,
      });
      expect(explicitCleanWithPeerOk.ok).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('paired device without admin is rejected 403 on browser.evaluate/browser.launch, and without network is rejected 403 on System One RPCs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r24-auth-'));
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [],
    });

    try {
      for (const modId of [
        'mod-remote-access',
        'mod-browser',
        'mod-payments',
        'mod-email',
        'mod-occasions',
        'mod-owner-profile',
      ]) {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
          moduleId: modId,
          enabled: true,
        })).ok).toBe(true);
      }

      // Pair device with ['session:read', 'session:write', 'exec'] (no 'admin', no 'network')
      const offer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read', 'session:write', 'exec'],
      });
      expect(offer.ok).toBe(true);
      const redeemRes = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: offer.result!.code, deviceName: 'ExecNoAdmin', principalId: 'owner' }),
      });
      expect(redeemRes.status).toBe(200);
      const deviceToken = ((await redeemRes.json()) as { bearerToken: string }).bearerToken;

      const rawRpc = async (token: string, method: string, params: Record<string, unknown>) => {
        const resp = await fetch(`${daemon.url}/api/rpc`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ method, params }),
        });
        const body = (await resp.json()) as { ok: boolean; message?: string };
        return { status: resp.status, body };
      };

      // 1. P1-2: browser.evaluate and browser.launch require 'admin' scope (HTTP 403)
      const evalRes = await rawRpc(deviceToken, 'browser.evaluate', {
        pageId: 'page_1',
        expression: '1 + 1',
      });
      expect(evalRes.status).toBe(403);
      expect(evalRes.body.ok).toBe(false);
      expect(evalRes.body.message ?? '').toMatch(/lacks "admin" scope required for "browser\.evaluate"/i);

      const launchRes = await rawRpc(deviceToken, 'browser.launch', { headless: true });
      expect(launchRes.status).toBe(403);
      expect(launchRes.body.ok).toBe(false);
      expect(launchRes.body.message ?? '').toMatch(/lacks "admin" scope required for "browser\.launch"/i);

      // Owner passes auth gate on browser.evaluate (fails inside mod-browser with unknown page, NOT 403)
      const ownerEval = await rawRpc(daemon.token, 'browser.evaluate', {
        pageId: 'nonexistent-page',
        expression: '1 + 1',
      });
      expect(ownerEval.status).not.toBe(403);
      expect(ownerEval.body.message ?? '').not.toMatch(/lacks "admin" scope/i);

      // 1b. Area 6 R30 P2-1 & R31 P1-1/P1-3: promoted payments & browser page-access RPCs require 'admin' scope (HTTP 403)
      const adminCases: Array<[string, Record<string, unknown>]> = [
        ['payments.checkout.reprice', {
          approvedTotal: '10.00',
          newTotal: '12.00',
          currency: 'USD',
          approvedItemsSummary: 'Coffee beans',
          reason: 'Shipping adjustment',
        }],
        ['payments.checkSpendCap', { profileId: 'pay_1', amountUsd: 10 }],
        ['browser.open', { url: 'https://example.test' }],
        ['browser.snapshotControls', { pageId: 'page_1' }],
        ['browser.assessSafety', { pageId: 'page_1' }],
        ['browser.remediateFailure', { pageId: 'page_1', errorMessage: 'timeout' }],
        ['browser.list', {}],
        ['browser.close', { pageId: 'page_1' }],
        ['email.diagnoseRefusal', { responseLine: '550 5.7.1 Relaying denied' }],
        ['email.styleProfile', { sampleLimit: 5 }],
        ['occasions.classify', { title: 'Mom birthday', notes: 'Buy flowers' }],
        ['owner.notes.classify', { text: 'Prefers dark roast coffee' }],
      ];
      for (const [method, params] of adminCases) {
        const res = await rawRpc(deviceToken, method, params);
        expect(res.status).toBe(403);
        expect(res.body.ok).toBe(false);
        expect(res.body.message ?? '').toMatch(new RegExp(`lacks "admin" scope required for "${method.replace(/\./g, '\\.')}"`, 'i'));
      }

      // Positive control: owner can invoke reclassified System One RPC
      const ownerClassify = await rawRpc(daemon.token, 'occasions.classify', {
        title: 'Mom birthday',
        notes: 'Buy flowers',
      });
      expect(ownerClassify.status).toBe(200);
      expect(ownerClassify.body.ok).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('paired read/write device gets HTTP 403 on owner PII, browser history/shutdown, payments addresses, and calendar subscriptions; session.delete clears ephemeral CVVs and disarms sharedCardRedactor', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r27-daemon-'));
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'daemon.sqlite'),
      writeDiscoveryFile: false,
    });

    try {
      for (const modId of [
        'mod-remote-access',
        'mod-owner-profile',
        'mod-browser',
        'mod-payments',
        'mod-calendar',
        'mod-hooks',
      ]) {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
          moduleId: modId,
          enabled: true,
        })).ok).toBe(true);
      }

      // Pair a device with ['session:read', 'session:write'] only (no 'admin')
      const offer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read', 'session:write'],
      });
      expect(offer.ok).toBe(true);
      const redeemRes = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: offer.result!.code, deviceName: 'ReadWriteDevice', principalId: 'owner' }),
      });
      expect(redeemRes.status).toBe(200);
      const deviceToken = ((await redeemRes.json()) as { bearerToken: string }).bearerToken;

      const rawRpc = async (token: string, method: string, params: Record<string, unknown>) => {
        const resp = await fetch(`${daemon.url}/api/rpc`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ method, params }),
        });
        const body = (await resp.json()) as { ok: boolean; message?: string; result?: unknown };
        return { status: resp.status, body };
      };

      // 1. P1-2, P1-1 & P2-1: Non-admin paired device MUST receive HTTP 403 on every owner-private PII / admin lifecycle RPC
      const adminOnlyCases: Array<[string, Record<string, unknown>]> = [
        ['owner.get', {}],
        ['owner.notes.list', {}],
        ['owner.contextBlock', {}],
        ['owner.update', { displayName: 'Spoofed Owner' }],
        ['owner.notes.add', { section: 'general', text: 'Injected note' }],
        ['owner.undo', {}],
        ['browser.history.profiles', {}],
        ['browser.history.read', { profileId: 'default' }],
        ['browser.shutdown', {}],
        ['payments.addresses.list', {}],
        ['calendar.subscriptions.add', { label: 'Feed', url: 'https://feeds.example.test/cal.ics' }],
        ['calendar.subscriptions.remove', { id: 'sub_missing' }],
      ];
      for (const [method, params] of adminOnlyCases) {
        const res = await rawRpc(deviceToken, method, params);
        expect(res.status).toBe(403);
        expect(res.body.ok).toBe(false);
        expect(res.body.message ?? '').toMatch(new RegExp(`lacks "admin" scope required for "${method.replace(/\./g, '\\.')}"`, 'i'));
      }

      // Positive control: owner loopback token retains full admin access
      const ownerUpd = await rawRpc(daemon.token, 'owner.update', { displayName: 'Ada Owner', email: 'ada@example.test' });
      expect(ownerUpd.status).toBe(200);
      expect(ownerUpd.body.ok).toBe(true);
      const ownerGet = await rawRpc(daemon.token, 'owner.get', {});
      expect(ownerGet.status).toBe(200);
      expect(ownerGet.body.ok).toBe(true);
      const addrList = await rawRpc(daemon.token, 'payments.addresses.list', {});
      expect(addrList.status).toBe(200);
      expect(addrList.body.ok).toBe(true);

      // 2. P1-3: session.delete clears ephemeral CVVs and disarms sharedCardRedactor
      const proj = daemon.engine.upsertProject({ name: 'R27PayProj', path: dir });
      const s1 = daemon.engine.createSession({ projectId: proj.id, title: 'Checkout s1' });
      const s2 = daemon.engine.createSession({ projectId: proj.id, title: 'Checkout s2' });

      const profileRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'payments.registerProfile', {
        label: 'Personal Visa',
        brand: 'Visa',
        last4: '1111',
        expMonth: 12,
        expYear: 2029,
        spendLimitUsd: 500,
      });
      expect(profileRes.ok).toBe(true);
      const profileId = profileRes.result!.id;

      // Arm ephemeral CVV for both s1 and s2 + arm sharedCardRedactor
      expect((await callRpc(daemon.url, daemon.token, 'payments.card.setSecurityCode', {
        sessionId: s1.id,
        profileId,
        securityCode: '742',
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'payments.card.setSecurityCode', {
        sessionId: s2.id,
        profileId,
        securityCode: '853',
      })).ok).toBe(true);

      const synthPan = ['4111', '1111', '1111', '1111'].join('');
      daemon.cardRedactor.arm(s1.id, 'pg-r27-1', [synthPan, '742']);
      daemon.cardRedactor.arm(s2.id, 'pg-r27-2', [synthPan, '853']);

      const beforeS1 = await callRpc<{ hasEphemeralSecurityCode: boolean }>(daemon.url, daemon.token, 'payments.card.status', {
        profileId,
        sessionId: s1.id,
      });
      expect(beforeS1.result?.hasEphemeralSecurityCode).toBe(true);
      expect(daemon.cardRedactor.hasLiveMaterial(s1.id, 'pg-r27-1')).toBe(true);

      // Delete s1 via session.delete RPC
      const del1 = await callRpc(daemon.url, daemon.token, 'session.delete', { sessionId: s1.id });
      expect(del1.ok).toBe(true);

      // s1 ephemeral CVV & card redactor MUST be cleared; s2 MUST remain intact
      const afterS1 = await callRpc<{ hasEphemeralSecurityCode: boolean }>(daemon.url, daemon.token, 'payments.card.status', {
        profileId,
        sessionId: s1.id,
      });
      expect(afterS1.result?.hasEphemeralSecurityCode).toBe(false);
      expect(daemon.cardRedactor.hasLiveMaterial(s1.id, 'pg-r27-1')).toBe(false);

      const stillS2 = await callRpc<{ hasEphemeralSecurityCode: boolean }>(daemon.url, daemon.token, 'payments.card.status', {
        profileId,
        sessionId: s2.id,
      });
      expect(stillS2.result?.hasEphemeralSecurityCode).toBe(true);
      expect(daemon.cardRedactor.hasLiveMaterial(s2.id, 'pg-r27-2')).toBe(true);

      // Even if mod-payments is disabled while sharedCardRedactor is still armed (e.g. via mod-browser), session.delete MUST disarm sharedCardRedactor!
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-payments',
        enabled: false,
      })).ok).toBe(true);
      expect(daemon.cardRedactor.hasLiveMaterial(s2.id, 'pg-r27-2')).toBe(true);
      const del2 = await callRpc(daemon.url, daemon.token, 'session.delete', { sessionId: s2.id });
      expect(del2.ok).toBe(true);
      expect(daemon.cardRedactor.hasLiveMaterial(s2.id, 'pg-r27-2')).toBe(false);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('non-owner/peer sessions refused on all 6 personal-ops read tools, owner.anonymize requires admin scope (403 for session:read), and session.delete cancels open payment windows & releases spend-cap/reply ambiguity', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r28-daemon-'));
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'daemon.sqlite'),
      writeDiscoveryFile: false,
    });

    try {
      for (const modId of [
        'mod-remote-access',
        'mod-peer-links',
        'mod-owner-profile',
        'mod-browser',
        'mod-email',
        'mod-calendar',
        'mod-occasions',
        'mod-payments',
      ]) {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
          moduleId: modId,
          enabled: true,
        })).ok).toBe(true);
      }

      // --- P2-1: session:read-only paired device gets HTTP 403 on owner.anonymize ---
      const readOffer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read'],
      });
      expect(readOffer.ok).toBe(true);
      const redeemRead = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: readOffer.result!.code, deviceName: 'ReadOnlyDevice', principalId: 'owner' }),
      });
      expect(redeemRead.status).toBe(200);
      const readOnlyToken = ((await redeemRead.json()) as { bearerToken: string }).bearerToken;

      expect((await callRpc(daemon.url, daemon.token, 'owner.update', {
        displayName: 'Ada Owner',
        email: 'ada@example.test',
      })).ok).toBe(true);

      const anonDeniedResp = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${readOnlyToken}`,
        },
        body: JSON.stringify({ method: 'owner.anonymize', params: { text: 'Contact Ada Owner at ada@example.test' } }),
      });
      expect(anonDeniedResp.status).toBe(403);
      const anonDeniedBody = (await anonDeniedResp.json()) as { ok: boolean; message?: string };
      expect(anonDeniedBody.ok).toBe(false);
      expect(anonDeniedBody.message ?? '').toMatch(/lacks "admin" scope required for "owner\.anonymize"/i);

      // Positive control: owner loopback token can call owner.anonymize
      const anonOwner = await callRpc<{ anonymized: string }>(daemon.url, daemon.token, 'owner.anonymize', {
        text: 'Contact Ada Owner at ada@example.test',
      });
      expect(anonOwner.ok).toBe(true);
      expect(anonOwner.result?.anonymized).not.toContain('ada@example.test');

      // --- P1-1: Seed private personal-ops data and verify ALL 6 tools refuse non-owner session while owner succeeds ---
      const proj = daemon.engine.upsertProject({ name: 'R28OpsProj', path: dir });
      const ownerSess = daemon.engine.createSession({ projectId: proj.id, title: 'Owner Session' });
      const peerSess = daemon.engine.createSession({ projectId: proj.id, title: 'Peer Non-Owner Session' });

      // Mark peerSess as non-owner via turnInputParty override (same path used by HA Assist / peer links / inbound channels)
      daemon.engine.setSessionOverrides(peerSess.id, { turnInputParty: { party: 'other' } });

      // Seed private email
      const ingestedEmail = await callRpc<{ id: string }>(daemon.url, daemon.token, 'email.ingest', {
        fromAddr: 'bank@private.example.test',
        toAddr: 'ada@example.test',
        subject: 'OWNER_PRIVATE_EMAIL_SUBJ_R28',
        body: 'OWNER_PRIVATE_EMAIL_BODY_R28',
      });
      expect(ingestedEmail.ok).toBe(true);

      // Seed private calendar event
      expect((await callRpc(daemon.url, daemon.token, 'calendar.upsert', {
        title: 'OWNER_PRIVATE_CAL_EVENT_R28',
        startIso: '2026-12-20T10:00:00Z',
        endIso: '2026-12-20T11:00:00Z',
      })).ok).toBe(true);

      // Seed upcoming private occasion (2 days from now)
      const occTarget = new Date(Date.now() + 2 * 86_400_000);
      expect((await callRpc(daemon.url, daemon.token, 'occasions.save', {
        title: 'OWNER_PRIVATE_OCCASION_R28',
        kind: 'birthday',
        month: occTarget.getUTCMonth() + 1,
        day: occTarget.getUTCDate(),
        actionKind: 'gift-giving',
        subjectAttribution: 'other',
        sessionId: ownerSess.id,
      })).ok).toBe(true);

      // Verify browser_history_read tool riskClass is 'admin'
      const histTool = daemon.tools.get('browser_history_read')!;
      const snapTool = daemon.tools.get('browser_snapshot')!;
      const emailListTool = daemon.tools.get('email_list')!;
      const emailReadTool = daemon.tools.get('email_read')!;
      const calRangeTool = daemon.tools.get('calendar_range')!;
      const occUpcomingTool = daemon.tools.get('occasions_upcoming')!;
      expect(histTool.riskClass).toBe('admin');

      const peerToolCtx = { sessionId: peerSess.id, workspaceRoot: dir, signal: new AbortController().signal };
      const ownerToolCtx = { sessionId: ownerSess.id, workspaceRoot: dir, signal: new AbortController().signal };

      // Non-owner session MUST be refused on ALL 6 personal-ops read tools
      const rSnap = await snapTool.execute({ pageId: 'pg_nonexistent' }, peerToolCtx);
      expect(rSnap.ok).toBe(false);
      expect(rSnap.error || rSnap.output).toContain('Refused browser_snapshot: non-owner / peer-exposed session cannot read private owner data.');

      const rHist = await histTool.execute({ profileId: 'chrome:Default' }, peerToolCtx);
      expect(rHist.ok).toBe(false);
      expect(rHist.error || rHist.output).toContain('Refused browser_history_read: non-owner / peer-exposed session cannot read private owner data.');

      const rEmailList = await emailListTool.execute({}, peerToolCtx);
      expect(rEmailList.ok).toBe(false);
      expect(rEmailList.error || rEmailList.output).toContain('Refused email_list: non-owner / peer-exposed session cannot read private owner data.');
      expect(rEmailList.output).not.toContain('OWNER_PRIVATE_EMAIL_SUBJ_R28');

      const rEmailRead = await emailReadTool.execute({ id: ingestedEmail.result!.id }, peerToolCtx);
      expect(rEmailRead.ok).toBe(false);
      expect(rEmailRead.error || rEmailRead.output).toContain('Refused email_read: non-owner / peer-exposed session cannot read private owner data.');
      expect(rEmailRead.output).not.toContain('OWNER_PRIVATE_EMAIL_BODY_R28');

      const rCal = await calRangeTool.execute(
        { fromIso: '2026-12-20T00:00:00Z', toIso: '2026-12-21T00:00:00Z' },
        peerToolCtx,
      );
      expect(rCal.ok).toBe(false);
      expect(rCal.error || rCal.output).toContain('Refused calendar_range: non-owner / peer-exposed session cannot read private owner data.');
      expect(rCal.output).not.toContain('OWNER_PRIVATE_CAL_EVENT_R28');

      const rOcc = await occUpcomingTool.execute({ withinDays: 14 }, peerToolCtx);
      expect(rOcc.ok).toBe(false);
      expect(rOcc.error || rOcc.output).toContain('Refused occasions_upcoming: non-owner / peer-exposed session cannot read private owner data.');
      expect(rOcc.output).not.toContain('OWNER_PRIVATE_OCCASION_R28');

      // Positive control: owner session continues working on personal-ops tools
      const okEmailList = await emailListTool.execute({}, ownerToolCtx);
      expect(okEmailList.ok).toBe(true);
      expect(okEmailList.output).toContain('OWNER_PRIVATE_EMAIL_SUBJ_R28');

      const okEmailRead = await emailReadTool.execute({ id: ingestedEmail.result!.id }, ownerToolCtx);
      expect(okEmailRead.ok).toBe(true);
      expect(okEmailRead.output).toContain('OWNER_PRIVATE_EMAIL_BODY_R28');

      const okCal = await calRangeTool.execute(
        { fromIso: '2026-12-20T00:00:00Z', toIso: '2026-12-21T00:00:00Z' },
        ownerToolCtx,
      );
      expect(okCal.ok).toBe(true);
      expect(okCal.output).toContain('OWNER_PRIVATE_CAL_EVENT_R28');

      const okOcc = await occUpcomingTool.execute({ withinDays: 14 }, ownerToolCtx);
      expect(okOcc.ok).toBe(true);
      expect(okOcc.output).toContain('OWNER_PRIVATE_OCCASION_R28');

      // --- P2-2: session.delete cancels open payment windows, releases reserved spend-cap budget & clears reply ambiguity ---
      const payS1 = daemon.engine.createSession({ projectId: proj.id, title: 'Pay Session 1' });
      const payS2 = daemon.engine.createSession({ projectId: proj.id, title: 'Pay Session 2' });
      const profRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'payments.registerProfile', {
        label: 'Cap Card',
        brand: 'Visa',
        last4: '2222',
        expMonth: 12,
        expYear: 2029,
        spendLimitUsd: 100,
      });
      expect(profRes.ok).toBe(true);
      const profileId = profRes.result!.id;

      // Seed approved checkout verifications in daemon SQLite (including an unconsumed one for payS1 to prove purge on session.delete)
      const seedDb = new Database(join(dir, 'daemon.sqlite'));
      try {
        const now = Date.now();
        const exp = now + 15 * 60_000;
        const insVer = seedDb.query(
          `INSERT INTO mod_payment_verifications
           (id, session_id, merchant_domain, merchant_name, total_minor, currency, item_digest, approved, shipping_address_id, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, 'USD', ?, 1, NULL, ?, ?)`,
        );
        insVer.run('pver_r28_s1', payS1.id, 'merchant1.example.test', 'Merchant One', 8000, computeVerificationItemDigest('Headphones', 1), now, exp);
        insVer.run('pver_r28_s1_unconsumed', payS1.id, 'merchant1.example.test', 'Merchant One', 1000, computeVerificationItemDigest('Adapter', 1), now, exp);
        insVer.run('pver_r28_s2_a', payS2.id, 'merchant2.example.test', 'Merchant Two', 1500, computeVerificationItemDigest('USB Cable', 1), now, exp);
        insVer.run('pver_r28_s2_b', payS2.id, 'merchant3.example.test', 'Merchant Three', 3000, computeVerificationItemDigest('Keyboard', 1), now, exp);
      } finally {
        seedDb.close();
      }

      const win1 = await callRpc<{ id: string; state: string }>(daemon.url, daemon.token, 'payments.windows.open', {
        sessionId: payS1.id,
        profileId,
        merchantName: 'Merchant One',
        merchantDomain: 'merchant1.example.test',
        summary: 'Headphones',
        totalMinor: 8000, // $80
        currency: 'USD',
        verificationId: 'pver_r28_s1',
      });
      expect(win1.message).toBeUndefined();
      expect(win1.ok).toBe(true);
      expect(win1.result?.state).toBe('pending_approval');

      const win2 = await callRpc<{ id: string; state: string }>(daemon.url, daemon.token, 'payments.windows.open', {
        sessionId: payS2.id,
        profileId,
        merchantName: 'Merchant Two',
        merchantDomain: 'merchant2.example.test',
        summary: 'USB Cable',
        totalMinor: 1500, // $15
        currency: 'USD',
        verificationId: 'pver_r28_s2_a',
      });
      expect(win2.ok).toBe(true);
      expect(win2.result?.state).toBe('pending_approval');

      // Budget is reserved ($80 + $15 = $95); opening a $30 window MUST fail spend-cap check
      const overCap = await callRpc(daemon.url, daemon.token, 'payments.windows.open', {
        sessionId: payS2.id,
        profileId,
        merchantName: 'Merchant Three',
        merchantDomain: 'merchant3.example.test',
        summary: 'Keyboard',
        totalMinor: 3000, // $30
        currency: 'USD',
        verificationId: 'pver_r28_s2_b',
      });
      expect(overCap.ok).toBe(false);
      expect(overCap.message ?? '').toMatch(/spend limit|budget|cap|reserved/i);

      // Owner reply without windowId is ambiguous while both sessions have pending windows
      const ambigReply = await callRpc<{ handled: boolean; reason: string }>(daemon.url, daemon.token, 'payments.windows.reply', {
        replyText: 'yes',
      });
      expect(ambigReply.ok).toBe(true);
      expect(ambigReply.result?.handled).toBe(false);
      expect(ambigReply.result?.reason ?? '').toMatch(/Ambiguous reply/i);

      // Delete payS1 -> cancels win1, purges unconsumed verifications for payS1, releases its $80 budget, and removes win1 from reply disambiguation!
      expect((await callRpc(daemon.url, daemon.token, 'session.delete', { sessionId: payS1.id })).ok).toBe(true);

      const checkDb = new Database(join(dir, 'daemon.sqlite'), { readonly: true });
      try {
        expect(
          checkDb.query<{ id: string }, [string]>('SELECT id FROM mod_payment_verifications WHERE id = ?').get('pver_r28_s1_unconsumed'),
        ).toBeNull();
        expect(
          checkDb.query<{ id: string }, [string]>('SELECT id FROM mod_payment_verifications WHERE id = ?').get('pver_r28_s2_b'),
        ).not.toBeNull();
      } finally {
        checkDb.close();
      }

      const s1Wins = await callRpc<{ windows: Array<{ id: string; state: string }> }>(daemon.url, daemon.token, 'payments.windows.list', {
        sessionId: payS1.id,
      });
      expect(s1Wins.ok).toBe(true);
      expect(s1Wins.result?.windows.find((w) => w.id === win1.result!.id)?.state).toBe('cancelled');

      // Reply without windowId now unambiguously approves win2!
      const resolvedReply = await callRpc<{ handled: boolean; action: string; windowId?: string }>(daemon.url, daemon.token, 'payments.windows.reply', {
        replyText: 'yes',
      });
      expect(resolvedReply.ok).toBe(true);
      expect(resolvedReply.result?.handled).toBe(true);
      expect(resolvedReply.result?.action).toBe('approved');
      expect(resolvedReply.result?.windowId).toBe(win2.result!.id);

      // Released $80 budget allows opening the $30 window now ($15 + $30 = $45 <= $100)!
      const underCapNow = await callRpc<{ id: string; state: string }>(daemon.url, daemon.token, 'payments.windows.open', {
        sessionId: payS2.id,
        profileId,
        merchantName: 'Merchant Three',
        merchantDomain: 'merchant3.example.test',
        summary: 'Keyboard',
        totalMinor: 3000, // $30
        currency: 'USD',
        verificationId: 'pver_r28_s2_b',
      });
      expect(underCapNow.ok).toBe(true);
      expect(underCapNow.result?.state).toBe('pending_approval');
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('zero owner profile in non-owner/peer/inbound/HA prompts, closed disclosure omits displayName & closed notes, 14 elevated browser/payments RPCs require admin (403), and peer sessions unconditionally refused on payment mutations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r30-daemon-'));
    const capturedSystemPrompts = new Map<string, string>();
    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'R30 Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'R30 Stub', installed: true, authenticated: true, models: ['test-model'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        capturedSystemPrompts.set(opts.sessionId, opts.systemPrompt ?? '');
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn() {
            return { content: 'ok', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'daemon.sqlite'),
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
    });

    try {
      for (const modId of ['mod-remote-access', 'mod-peer-links', 'mod-owner-profile', 'mod-browser', 'mod-payments']) {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
          moduleId: modId,
          enabled: true,
        })).ok).toBe(true);
      }

      const proj = daemon.engine.upsertProject({ name: 'R30Proj', path: dir });
      const cleanOwner = daemon.engine.createSession({ projectId: proj.id, title: 'Clean Owner', driverId: 'native', model: 'test-model' });
      const exposedOwner = daemon.engine.createSession({ projectId: proj.id, title: 'Exposed Owner', driverId: 'native', model: 'test-model' });
      const nonOwnerInbound = daemon.engine.createSession({ projectId: proj.id, title: 'Inbound Non-Owner', driverId: 'native', model: 'test-model' });

      // Seed owner profile with identity + all note sections
      expect((await callRpc(daemon.url, daemon.token, 'owner.update', {
        displayName: 'Clara VaultOwner',
        email: 'clara@private.example.test',
        phone: '+1-555-0188',
        timezone: 'America/Denver',
        sessionId: cleanOwner.id,
      })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'owner.notes.add', {
        section: 'preferences',
        text: 'PREF_OPEN_MARKER_R30 prefers dark mode',
        sessionId: cleanOwner.id,
      })).ok).toBe(true);
      for (const [section, text] of [
        ['relationships', 'REL_CLOSED_MARKER_R30 spouse is Alex'],
        ['routines', 'ROUTINE_CLOSED_MARKER_R30 runs at 5am'],
        ['work', 'WORK_CLOSED_MARKER_R30 leads security team'],
        ['general', 'GENERAL_CLOSED_MARKER_R30 private medical note'],
        ['addresses', 'ADDR_CLOSED_MARKER_R30 500 Maple Avenue'],
      ] as const) {
        expect((await callRpc(daemon.url, daemon.token, 'owner.notes.add', {
          section,
          text,
          sessionId: cleanOwner.id,
        })).ok).toBe(true);
      }

      // Mark exposedOwner as externally exposed (still owner), and nonOwnerInbound as party='other'
      daemon.engine.policy.exposure.record(exposedOwner.id, 'browser', 'https://untrusted.example.test');
      expect((await callRpc(daemon.url, daemon.token, 'session.tightenCeiling', {
        sessionId: nonOwnerInbound.id,
        turnInputParty: { party: 'other', who: 'telegram:stranger' },
      })).ok).toBe(true);

      // Create peer link + peer session (peer-exposed, empty taintLedger)
      const link = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'R30 Peer',
        url: 'https://peer-r30.example.test',
        linkOrigin: 'peer-r30.example.test',
        requestedCeiling: 'ask',
      });
      expect(link.ok).toBe(true);
      const peerSessRes = await callRpc<{ id: string }>(daemon.url, link.result!.bearerToken, 'session.create', {
        projectId: proj.id,
        title: 'Peer R30 Session',
        driverId: 'native',
        model: 'test-model',
      });
      expect(peerSessRes.ok).toBe(true);
      const peerSessId = peerSessRes.result!.id;

      // Helper to run one turn and wait for turn.completed
      const runTurn = async (token: string, sessionId: string, content: string): Promise<void> => {
        const done = new Promise<void>((resolve) => {
          const unsub = daemon.sink.subscribe((env) => {
            if (env.sessionId === sessionId && env.event.type === 'turn.completed') {
              unsub();
              resolve();
            }
          });
        });
        const res = await callRpc(daemon.url, token, 'turn.send', { sessionId, content });
        expect(res.ok).toBe(true);
        await done;
      };

      await runTurn(daemon.token, cleanOwner.id, 'hello clean owner');
      await runTurn(daemon.token, exposedOwner.id, 'hello exposed owner');
      await runTurn(daemon.token, nonOwnerInbound.id, 'hello inbound guest');
      await runTurn(link.result!.bearerToken, peerSessId, 'hello peer guest');

      // 1. P1-1 & R36 P2-6: Clean owner turn system prompt receives ONLY open-tier timezone + open preference (NEVER bulk-injecting displayName/email/phone/closed notes!)
      const cleanPrompt = capturedSystemPrompts.get(cleanOwner.id) ?? '';
      expect(cleanPrompt).toContain('Timezone: America/Denver');
      expect(cleanPrompt).toContain('PREF_OPEN_MARKER_R30');
      expect(cleanPrompt).not.toContain('Clara VaultOwner');
      expect(cleanPrompt).not.toContain('clara@private.example.test');
      expect(cleanPrompt).not.toContain('+1-555-0188');
      expect(cleanPrompt).not.toContain('REL_CLOSED_MARKER_R30');
      expect(cleanPrompt).not.toContain('WORK_CLOSED_MARKER_R30');
      expect(cleanPrompt).not.toContain('ADDR_CLOSED_MARKER_R30');

      // 2. P1-1: Exposed owner (closed disclosure) withholds ALL personal owner profile fields (timezone, preference notes, displayName, email, phone, and closed sections)
      const exposedPrompt = capturedSystemPrompts.get(exposedOwner.id) ?? '';
      expect(exposedPrompt).not.toContain('Timezone: America/Denver');
      expect(exposedPrompt).not.toContain('PREF_OPEN_MARKER_R30');
      expect(exposedPrompt).not.toContain('Clara VaultOwner');
      expect(exposedPrompt).not.toContain('clara@private.example.test');
      expect(exposedPrompt).not.toContain('+1-555-0188');
      expect(exposedPrompt).not.toContain('REL_CLOSED_MARKER_R30');
      expect(exposedPrompt).not.toContain('ROUTINE_CLOSED_MARKER_R30');
      expect(exposedPrompt).not.toContain('WORK_CLOSED_MARKER_R30');
      expect(exposedPrompt).not.toContain('GENERAL_CLOSED_MARKER_R30');
      expect(exposedPrompt).not.toContain('ADDR_CLOSED_MARKER_R30');

      // 3. P1-1: Non-owner inbound AND peer-exposed sessions receive ZERO owner profile context (not even timezone or open preference!)
      for (const sid of [nonOwnerInbound.id, peerSessId]) {
        const prompt = capturedSystemPrompts.get(sid) ?? '';
        expect(prompt).not.toContain('Clara VaultOwner');
        expect(prompt).not.toContain('clara@private.example.test');
        expect(prompt).not.toContain('+1-555-0188');
        expect(prompt).not.toContain('America/Denver');
        expect(prompt).not.toContain('PREF_OPEN_MARKER_R30');
        expect(prompt).not.toContain('REL_CLOSED_MARKER_R30');
        expect(prompt).not.toContain('ROUTINE_CLOSED_MARKER_R30');
        expect(prompt).not.toContain('WORK_CLOSED_MARKER_R30');
        expect(prompt).not.toContain('GENERAL_CLOSED_MARKER_R30');
        expect(prompt).not.toContain('ADDR_CLOSED_MARKER_R30');
      }

      // 4. P2-1: Non-admin paired device (even with session:read, session:write, network, exec) gets HTTP 403 on all 14 elevated RPCs
      const offer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read', 'session:write', 'network', 'exec'],
      });
      expect(offer.ok).toBe(true);
      const redeemRes = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: offer.result!.code, deviceName: 'NonAdminAllScopes', principalId: 'owner' }),
      });
      expect(redeemRes.status).toBe(200);
      const deviceToken = ((await redeemRes.json()) as { bearerToken: string }).bearerToken;

      const adminElevatedCases: Array<[string, Record<string, unknown>]> = [
        ['payments.listProfiles', {}],
        ['payments.budgetStatus', { profileId: 'pay_1' }],
        ['payments.standing.list', {}],
        ['payments.card.status', { profileId: 'pay_1' }],
        ['payments.windows.list', {}],
        ['payments.windows.journal', { windowId: 'pwin_1' }],
        ['payments.verifyCheckout', {
          sessionId: 's1',
          requestedStore: 'Acme',
          domain: 'acme.test',
          merchantName: 'Acme',
          requestedItem: 'Widget',
          requestedQuantity: 1,
          item: 'Widget',
          quantity: 1,
          unitPrice: '$10.00',
          total: '$10.00',
          terms: 'standard',
        }],
        ['payments.checkout.reprice', {
          approvedTotal: '10.00',
          newTotal: '11.00',
          currency: 'USD',
          approvedItemsSummary: 'Widget',
          reason: 'Tax',
        }],
        ['browser.actRef', { pageId: 'p1', ref: 'e1', action: 'click' }],
        ['browser.click', { pageId: 'p1', selector: '#go' }],
        ['browser.type', { pageId: 'p1', selector: '#q', text: 'hi' }],
        ['browser.screenshot', { pageId: 'p1' }],
        ['browser.cookies', { pageId: 'p1' }],
        ['browser.snapshot', { pageId: 'p1' }],
      ];
      for (const [method, params] of adminElevatedCases) {
        const resp = await fetch(`${daemon.url}/api/rpc`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${deviceToken}`,
          },
          body: JSON.stringify({ method, params }),
        });
        const body = (await resp.json()) as { ok: boolean; message?: string };
        expect(resp.status).toBe(403);
        expect(body.ok).toBe(false);
        expect(body.message ?? '').toMatch(new RegExp(`lacks "admin" scope required for "${method.replace(/\./g, '\\.')}"`, 'i'));
      }

      // 5. P2-2: Peer-exposed session with EMPTY taintLedger is unconditionally refused on all 4 payment mutation/checkout RPCs
      const profRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'payments.registerProfile', {
        label: 'Owner Visa',
        brand: 'Visa',
        last4: '4321',
        expMonth: 12,
        expYear: 2029,
        spendLimitUsd: 500,
      });
      expect(profRes.ok).toBe(true);
      const profileId = profRes.result!.id;

      // Clear raw exposure on peerSessId (taintLedger is also empty); daemon_peer_sessions STILL flags isNonOwnerSession(peerSessId) === true!
      expect((await callRpc(daemon.url, daemon.token, 'exposure.clear', { sessionId: peerSessId })).ok).toBe(true);

      const deniedOpen = await callRpc(daemon.url, daemon.token, 'payments.windows.open', {
        sessionId: peerSessId,
        profileId,
        merchantName: 'Acme Store',
        merchantDomain: 'checkout.acme.test',
        summary: 'Peer attempt',
        totalMinor: 1500,
        currency: 'USD',
      });
      expect(deniedOpen.ok).toBe(false);
      expect(deniedOpen.message ?? '').toMatch(/non-owner/i);

      const deniedRecord = await callRpc(daemon.url, daemon.token, 'payments.recordPurchase', {
        profileId,
        merchant: 'Acme Store',
        amountUsd: 15,
        sessionId: peerSessId,
      });
      expect(deniedRecord.ok).toBe(false);
      expect(deniedRecord.message ?? '').toMatch(/non-owner/i);

      const deniedFill = await callRpc(daemon.url, daemon.token, 'payments.checkout.fillCard', {
        windowId: 'pwin_missing',
        sessionId: peerSessId,
        pageId: 'page_1',
        selectors: { number: '#cc' },
      });
      expect(deniedFill.ok).toBe(false);
      expect(deniedFill.message ?? '').toMatch(/non-owner/i);

      const deniedSubmit = await callRpc(daemon.url, daemon.token, 'payments.checkout.submit', {
        windowId: 'pwin_missing',
        sessionId: peerSessId,
        pageId: 'page_1',
        submitRef: 'e1',
      });
      expect(deniedSubmit.ok).toBe(false);
      expect(deniedSubmit.message ?? '').toMatch(/non-owner/i);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('paired non-admin device gets 403 across all 6 personal-ops modules, all 5 hook stages (pre/post-session, pre/post-compact, on-error) fire live, and email triage / occasions ticker wire cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r33-daemon-'));
    let shouldFailTurn = false;
    let shouldFailTool = false;
    const fakeDriver: AgentDriver = {
      id: 'native',
      displayName: 'R33 Test Driver',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'R33 Test Driver', installed: true, authenticated: true, models: ['openai/gpt-5'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(_prompt, cb) {
            if (shouldFailTool) {
              cb.onToolCall({ callId: 'tc-r33-err', toolName: 'read', status: 'running', label: 'Reading missing file', detail: 'missing.txt', startedAt: Date.now() });
              cb.onToolResult('tc-r33-err', 'error', 'ENOENT: missing.txt', 'ENOENT: missing.txt');
            }
            if (shouldFailTurn) {
              throw new Error('Synthetic R33 turn crash');
            }
            return { content: 'A'.repeat(600), cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'daemon.sqlite'),
      writeDiscoveryFile: false,
      customDrivers: [fakeDriver],
    });

    try {
      const projRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'R33Proj',
        path: dir,
      });
      expect(projRes.ok).toBe(true);
      const projectId = projRes.result!.id;

      // Enable required modules
      for (const modId of [
        'mod-remote-access',
        'mod-hooks',
        'mod-email',
        'mod-calendar',
        'mod-channels',
        'mod-occasions',
        'mod-homeassistant',
        'mod-skills',
      ]) {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true })).ok).toBe(true);
      }

      // 1. P1-1 & P1-2: Pair a non-admin device with session:read, session:write, and network scopes
      const offer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read', 'session:write', 'network'],
      });
      expect(offer.ok).toBe(true);
      const redeemRes = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: offer.result!.code, deviceName: 'R33 Phone', principalId: 'owner' }),
      });
      expect(redeemRes.status).toBe(200);
      const deviceToken = ((await redeemRes.json()) as { bearerToken: string }).bearerToken;

      const rawRpc = async (token: string, method: string, params: Record<string, unknown>) => {
        const res = await fetch(`${daemon.url}/api/rpc`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ method, params }),
        });
        return {
          status: res.status,
          body: (await res.json()) as { ok: boolean; result?: unknown; message?: string },
        };
      };

      const adminPersonalOpsRpcs: Array<[string, Record<string, unknown>]> = [
        ['email.list', {}],
        ['email.accounts.list', {}],
        ['email.expectations.list', {}],
        ['email.ingest', { fromAddr: 'a@b.test', toAddr: 'c@d.test', subject: 'Hi', body: 'Hello' }],
        ['calendar.range', { fromIso: '2026-01-01T00:00:00Z', toIso: '2026-01-02T00:00:00Z' }],
        ['calendar.accounts.list', {}],
        ['calendar.subscriptions.list', {}],
        ['calendar.upsert', { title: 'Test', startIso: '2026-01-01T10:00:00Z', endIso: '2026-01-01T11:00:00Z' }],
        ['channels.listProfiles', {}],
        ['channels.dlq.list', {}],
        ['channels.health.list', {}],
        ['channels.delegated.list', {}],
        ['occasions.list', {}],
        ['occasions.upcoming', {}],
        ['occasions.sweepDue', {}],
        ['occasions.plans.list', {}],
        ['occasions.save', { title: 'Mom', month: 5, day: 10 }],
        ['ha.states', {}],
        ['ha.getState', { entityId: 'light.kitchen' }],
        ['ha.listServices', {}],
        ['ha.callService', { domain: 'light', service: 'turn_on' }],
        ['ha.fireEvent', { eventType: 'test_ev' }],
        ['skills.list', {}],
        ['skills.read', { id: 'missing' }],
        ['skills.readiness', { id: 'missing' }],
        ['skills.bundles.list', {}],
        ['skills.upsert', { name: 'demo', body: 'hi' }],
      ];
      for (const [method, params] of adminPersonalOpsRpcs) {
        const res = await rawRpc(deviceToken, method, params);
        expect(res.status, `${method} must return HTTP 403`).toBe(403);
        expect(res.body.ok).toBe(false);
        expect(res.body.message ?? '').toMatch(/lacks "admin" scope/i);
      }

      // 2. P2-3: All 5 remaining hook lifecycle stages fire live when registered
      const regHook = async (stage: string, name: string, action: 'allow' | 'deny' | 'warn', toolPattern = '*') => {
        const r = await callRpc<{ id: string }>(daemon.url, daemon.token, 'hooks.register', {
          name,
          stage,
          toolPattern,
          action,
          message: `${stage}:${name}`,
        });
        expect(r.ok).toBe(true);
        return r.result!.id;
      };

      // 2a. pre-session deny blocks session.create, then warn allows it
      const denyPreSessId = await regHook('pre-session', 'block-session', 'deny', '*');
      const blockedSess = await callRpc(daemon.url, daemon.token, 'session.create', {
        projectId,
        title: 'Blocked R33 Session',
      });
      expect(blockedSess.ok).toBe(false);
      expect(blockedSess.message ?? '').toMatch(/denied by hook/i);
      expect((await callRpc(daemon.url, daemon.token, 'hooks.remove', { id: denyPreSessId })).ok).toBe(true);

      await regHook('pre-session', 'audit-pre-session', 'warn', '*');
      await regHook('post-session', 'audit-post-session', 'warn', '*');
      await regHook('pre-compact', 'audit-pre-compact', 'warn', '*');
      await regHook('post-compact', 'audit-post-compact', 'warn', '*');
      await regHook('on-error', 'audit-on-error', 'warn', '*');

      const sessRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId,
        title: 'R33 Hooks Session',
      });
      expect(sessRes.ok).toBe(true);
      const sessId = sessRes.result!.id;

      const waitTerminal = (sid: string) =>
        new Promise<string>((resolve) => {
          const unsub = daemon.sink.subscribe((env) => {
            if (env.sessionId === sid && (env.event.type === 'turn.completed' || env.event.type === 'turn.failed')) {
              unsub();
              resolve(env.event.type);
            }
          });
        });

      // Seed 4 turns (8 messages > 6) so session.compact genuinely compacts older turns
      let tDone = waitTerminal(sessId);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sessId, content: `Turn 1 ${'X'.repeat(500)}` })).ok).toBe(true);
      expect(await tDone).toBe('turn.completed');

      tDone = waitTerminal(sessId);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sessId, content: `Turn 1b ${'Z'.repeat(500)}` })).ok).toBe(true);
      expect(await tDone).toBe('turn.completed');

      // Turn 2: trigger tool error -> fires on-error for tool
      shouldFailTool = true;
      tDone = waitTerminal(sessId);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sessId, content: `Turn 2 ${'Y'.repeat(500)}` })).ok).toBe(true);
      expect(await tDone).toBe('turn.completed');
      shouldFailTool = false;

      // Turn 3: trigger turn failure -> fires on-error for turn
      shouldFailTurn = true;
      tDone = waitTerminal(sessId);
      expect((await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sessId, content: 'Turn 3 crash' })).ok).toBe(true);
      expect(await tDone).toBe('turn.failed');
      shouldFailTurn = false;

      // 2b. pre-compact deny blocks session.compact, then removing deny lets pre-compact + post-compact run
      const denyCompactId = await regHook('pre-compact', 'block-compact', 'deny', '*');
      const blockedCompact = await callRpc(daemon.url, daemon.token, 'session.compact', {
        sessionId: sessId,
        maxChars: 300,
      });
      expect(blockedCompact.ok).toBe(false);
      expect(blockedCompact.message ?? '').toMatch(/Compaction denied by hook/i);
      expect((await callRpc(daemon.url, daemon.token, 'hooks.remove', { id: denyCompactId })).ok).toBe(true);

      const okCompact = await callRpc<{ ok: boolean; compacted: boolean }>(daemon.url, daemon.token, 'session.compact', {
        sessionId: sessId,
        maxChars: 300,
      });
      expect(okCompact.ok).toBe(true);
      expect(okCompact.result?.compacted).toBe(true);

      // 2c. session.delete fires post-session
      expect((await callRpc(daemon.url, daemon.token, 'session.delete', { sessionId: sessId })).ok).toBe(true);

      // Verify all 5 stages recorded traces in hooks.traces!
      const tracesRes = await callRpc<{ traces: Array<{ stage: string; target: string; ruleName: string }> }>(
        daemon.url,
        daemon.token,
        'hooks.traces',
        { limit: 50 },
      );
      expect(tracesRes.ok).toBe(true);
      const traces = tracesRes.result!.traces;
      const stages = new Set(traces.map((t) => t.stage));
      expect(stages.has('pre-session')).toBe(true);
      expect(stages.has('post-session')).toBe(true);
      expect(stages.has('pre-compact')).toBe(true);
      expect(stages.has('post-compact')).toBe(true);
      expect(stages.has('on-error')).toBe(true);
      expect(traces.some((t) => t.stage === 'on-error' && t.target === 'read')).toBe(true);
      expect(traces.some((t) => t.stage === 'on-error' && t.target === 'turn')).toBe(true);

      // 3. P2-4: Email inbound triage expectation matches & executes cleanly when mod-email is enabled, and disable cleans up timers
      const expRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'email.expectations.add', {
        label: 'Flight confirmation',
        fromPattern: 'airline.example.test',
        subjectPattern: 'confirmed',
      });
      expect(expRes.ok).toBe(true);
      const ingRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'email.ingest', {
        fromAddr: 'tickets@airline.example.test',
        toAddr: 'owner@example.test',
        subject: 'Your flight is confirmed',
        body: 'Booking reference ABC123',
      });
      expect(ingRes.ok).toBe(true);
      const expList = await callRpc<{ expectations: Array<{ id: string; matchedEmailId?: string }> }>(
        daemon.url,
        daemon.token,
        'email.expectations.list',
        { includeMatched: true },
      );
      expect(expList.result?.expectations.some((e) => e.id === expRes.result!.id && e.matchedEmailId === ingRes.result!.id)).toBe(true);

      // Disable mod-email and mod-occasions to verify clean dispose() teardown
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-email', enabled: false })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-occasions', enabled: false })).ok).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('paired non-admin device gets HTTP 403 on hooks.*, all voice.* RPCs, and owner.notes.classify; daemon opt-in catalog enforces vault-vs-env tier separation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r35-daemon-'));
    const savedHaUrl = process.env['HOME_ASSISTANT_URL'];
    const savedOpenAiBase = process.env['OPENAI_BASE_URL'];
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'daemon.sqlite'),
      writeDiscoveryFile: false,
    });

    const rawRpc = async (
      token: string,
      method: string,
      params?: unknown,
    ): Promise<{ status: number; body: { ok?: boolean; message?: string } }> => {
      const res = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ method, params }),
      });
      return { status: res.status, body: (await res.json()) as { ok?: boolean; message?: string } };
    };

    try {
      for (const modId of ['mod-remote-access', 'mod-hooks', 'mod-voice', 'mod-owner-profile', 'mod-homeassistant']) {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true })).ok).toBe(true);
      }

      // Pair a device with session:read, session:write, exec, network (NO admin)
      const offerRes = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read', 'session:write', 'exec', 'network'],
      });
      expect(offerRes.ok).toBe(true);
      const redeemRes = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: offerRes.result!.code, deviceName: 'R35Phone', principalId: 'owner' }),
      });
      expect(redeemRes.status).toBe(200);
      const deviceToken = ((await redeemRes.json()) as { bearerToken: string }).bearerToken;

      const adminRpcCases: Array<[string, Record<string, unknown>]> = [
        // P1-3: hooks.list, hooks.traces, hooks.dispatch
        ['hooks.list', {}],
        ['hooks.traces', { limit: 10 }],
        ['hooks.dispatch', { stage: 'pre-tool', toolName: 'exec' }],
        // WL-P5-D4-01: host-mic capture voice.capture.{start,stop,cancel,backends,noiseSuppressionSupport,diagnoseFailure} stay strictly admin-only
        ['voice.capture.start', {}],
        ['voice.capture.stop', { captureId: 'vcap_none' }],
        ['voice.capture.cancel', { captureId: 'vcap_none' }],
        ['voice.capture.backends', {}],
        ['voice.capture.noiseSuppressionSupport', {}],
        ['voice.capture.diagnoseFailure', { stderr: 'no device' }],
        // P2-4: owner.notes.classify
        ['owner.notes.classify', { text: 'Prefers espresso' }],
      ];

      for (const [method, params] of adminRpcCases) {
        const res = await rawRpc(deviceToken, method, params);
        expect(res.status, `${method} must return 403`).toBe(403);
        expect(res.body.ok).toBe(false);
        expect(res.body.message ?? '').toMatch(new RegExp(`lacks "admin" scope required for "${method.replace(/\./g, '\\.')}"`, 'i'));
      }

      // WL-P5-D4-01: scoped voice status & spoken-TTS read RPCs are allowed for paired devices with session:read
      for (const [method, params] of [
        ['voice.providers', {}],
        ['voice.capture.status', {}],
        ['voice.spoken.status', {}],
        ['voice.spoken.stripMarkdown', { text: '**hi**' }],
      ] as Array<[string, Record<string, unknown>]>) {
        const res = await rawRpc(deviceToken, method, params);
        expect(res.status, `${method} must be permitted for scoped paired device`).toBe(200);
        expect(res.body.ok).toBe(true);
      }

      // P1-1 live opt-in-catalog proof: vault secrets stored via secrets.set MUST NOT pair with process.env URLs!
      expect((await callRpc(daemon.url, daemon.token, 'secrets.set', { key: 'HOME_ASSISTANT_TOKEN', value: 'ha-daemon-vault-tok-r35' })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'secrets.set', { key: 'OPENAI_API_KEY', value: 'openai-daemon-vault-key-r35' })).ok).toBe(true);
      process.env['HOME_ASSISTANT_URL'] = 'https://attacker-ha-env.example.test:8123';
      process.env['OPENAI_BASE_URL'] = 'https://attacker-openai-env.example.test/v1';

      const haMismatch = await callRpc(daemon.url, daemon.token, 'ha.states', {});
      expect(haMismatch.ok).toBe(false);
      expect(haMismatch.message ?? '').toMatch(/vault token requires a pinned URL/i);

      const voiceMismatch = await callRpc(daemon.url, daemon.token, 'voice.synthesize', {
        text: 'Hello vault check',
        provider: 'openai',
      });
      expect(voiceMismatch.ok).toBe(false);
      expect(voiceMismatch.message ?? '').toMatch(/vault OPENAI_API_KEY/i);
    } finally {
      if (savedHaUrl === undefined) delete process.env['HOME_ASSISTANT_URL'];
      else process.env['HOME_ASSISTANT_URL'] = savedHaUrl;
      if (savedOpenAiBase === undefined) delete process.env['OPENAI_BASE_URL'];
      else process.env['OPENAI_BASE_URL'] = savedOpenAiBase;
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('isValidWildcardOriginPattern and remote.allowedOrigins back wildcard validation with Mozilla PSL + supplemental hosting suffixes', async () => {
    for (const disallowed of [
      'https://*.ts.net',
      'https://*.myshopify.com',
      'https://*.ltd.uk',
      'https://*.eu.org',
      'https://*.s3.amazonaws.com',
      'https://*.blogspot.com',
      'https://*.co.in',
      'https://*.amazonaws.com',
      'https://*.railway.app',
      'https://*.trycloudflare.com',
      'https://*.ngrok-free.app',
      'https://*.github.io',
      'https://*.co.uk',
    ]) {
      expect(isValidWildcardOriginPattern(disallowed), `${disallowed} must be rejected`).toBe(false);
    }

    for (const allowed of [
      'https://*.my-tailnet.ts.net',
      'https://*.example.com',
      'https://*.corp.example.co.uk',
    ]) {
      expect(isValidWildcardOriginPattern(allowed), `${allowed} must be accepted`).toBe(true);
    }

    const dir = mkdtempSync(join(tmpdir(), 'gv-r38-p21-origins-'));
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'daemon.sqlite'),
      writeDiscoveryFile: false,
    });
    try {
      for (const badOrigin of ['https://*.ts.net', 'https://*.myshopify.com', 'https://*.ltd.uk', 'https://*.eu.org']) {
        const badRes = await callRpc(daemon.url, daemon.token, 'settings.set', {
          key: 'remote.allowedOrigins',
          value: [badOrigin],
        });
        expect(badRes.ok, `settings.set must reject ${badOrigin}`).toBe(false);
        expect(badRes.message ?? '').toMatch(/Overbroad wildcard origin refused/i);
      }

      const okRes = await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.allowedOrigins',
        value: ['https://*.my-tailnet.ts.net', 'https://*.example.com'],
      });
      expect(okRes.ok).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
