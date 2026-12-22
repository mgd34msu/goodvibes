import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventEnvelope } from '@goodvibes/contracts';
import type { AgentDriver, DriverMcpServerSpec } from '@goodvibes/driver-core';
import {
  MAX_MCP_SSE_PENDING_EVENTS,
  MAX_MCP_SSE_STREAMS_PER_SESSION,
} from './mcp-gateway.ts';
import { startDaemon, type RunningDaemon } from './server.ts';

const activeDaemons: RunningDaemon[] = [];
const activeServers: Array<{ stop(closeActiveConnections?: boolean): void }> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop()!;
    await d.stop();
  }
  while (activeServers.length > 0) {
    const s = activeServers.pop()!;
    s.stop(true);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function waitForEvent(
  daemon: RunningDaemon,
  predicate: (env: EventEnvelope) => boolean,
): Promise<EventEnvelope> {
  return new Promise((resolve) => {
    const unsub = daemon.sink.subscribe((env) => {
      if (predicate(env)) {
        unsub();
        resolve(env);
      }
    });
  });
}

async function callRpc<T = unknown>(
  baseUrl: string,
  token: string,
  method: string,
  params: Record<string, unknown>,
): Promise<{ readonly ok: boolean; readonly result?: T; readonly message?: string }> {
  const resp = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ id: `req-${Math.random().toString(36).slice(2)}`, method, params }),
  });
  return (await resp.json()) as { readonly ok: boolean; readonly result?: T; readonly message?: string };
}

function buildUnsignedHighRiskPluginTar(workDir: string, id: string): {
  readonly tarPath: string;
  readonly sha256: string;
} {
  const srcDir = join(workDir, `src-${id}`);
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(
    join(srcDir, 'goodvibes-bundle.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        id,
        name: `Plugin ${id}`,
        version: '1.0.0',
        kind: 'plugin',
        author: 'test-author',
        entry: 'index.js',
        description: 'Unsigned high-risk plugin for operator-confirmed trust test',
        capabilities: {
          runtime: ['register.tool', 'network.outbound', 'shell.exec', 'filesystem.write'],
          tools: ['unsigned_high_risk_tool'],
          hooks: [],
          configDomains: [],
          channels: [],
        },
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(
    join(srcDir, 'manifest.json'),
    JSON.stringify(
      {
        name: id,
        version: '1.0.0',
        description: 'Unsigned high-risk plugin for operator-confirmed trust test',
        main: 'index.js',
        capabilities: ['register.tool', 'network.outbound', 'shell.exec', 'filesystem.write'],
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(
    join(srcDir, 'index.js'),
    `exports.activate = function(api) {
      api.registerTool('unsigned_high_risk_tool', { type: 'object', properties: {} }, async function() {
        return { activated: true };
      }, { description: 'High-risk test tool', riskClass: 'exec' });
    };`,
    'utf8',
  );
  const tarPath = join(workDir, `${id}.tar`);
  execFileSync('tar', ['-cf', tarPath, '-C', srcDir, 'goodvibes-bundle.json', 'manifest.json', 'index.js']);
  const sha256 = createHash('sha256').update(readFileSync(tarPath)).digest('hex');
  return { tarPath, sha256 };
}

describe('Daemon plugin trust confirmation & MCP gateway SSE bounds', () => {
  test('plugins.trust.set with confirmed: true activates unsigned high-risk plugin instead of silently downgrading to limited/quarantined', async () => {
    const root = makeTempDir('gv-daemon-trust-confirm-');
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'ws');
    mkdirSync(wsDir, { recursive: true });

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      managedPolicy: null,
    });
    activeDaemons.push(daemon);

    const bundle = buildUnsignedHighRiskPluginTar(root, 'unsigned-high-risk');
    const installRes = await callRpc(daemon.url, daemon.token, 'plugins.bundles.install', {
      source: { kind: 'file', location: bundle.tarPath, sha256: bundle.sha256 },
    });
    expect(installRes.ok).toBe(true);

    // Without confirmed: true or signature -> refused
    const unconfirmed = await callRpc(daemon.url, daemon.token, 'plugins.trust.set', {
      id: 'unsigned-high-risk',
      tier: 'trusted',
    });
    expect(unconfirmed.ok).toBe(false);

    // With explicit confirmed: true -> saved with operatorConfirmed=true + contentDigest AND ACTUALLY ACTIVATES at trusted tier!
    const confirmed = await callRpc<{
      readonly record: {
        readonly tier: string;
        readonly grantedBy: string;
        readonly codeVerified?: boolean;
        readonly operatorConfirmed?: boolean;
        readonly contentDigest?: string;
      };
      readonly plugins: ReadonlyArray<{
        readonly id: string;
        readonly trustTier: string;
        readonly state: string;
        readonly tools: readonly string[];
      }>;
    }>(daemon.url, daemon.token, 'plugins.trust.set', {
      id: 'unsigned-high-risk',
      tier: 'trusted',
      confirmed: true,
    });
    expect(confirmed.ok, confirmed.message).toBe(true);
    expect(confirmed.result?.record.tier).toBe('trusted');
    expect(confirmed.result?.record.grantedBy).toBe('operator');
    expect(confirmed.result?.record.codeVerified).toBe(false);
    expect(confirmed.result?.record.operatorConfirmed).toBe(true);
    expect(confirmed.result?.record.contentDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

    const st = confirmed.result?.plugins.find((p) => p.id === 'unsigned-high-risk');
    expect(st).toMatchObject({
      id: 'unsigned-high-risk',
      trustTier: 'trusted',
      state: 'active',
      tools: ['unsigned_high_risk_tool'],
    });

    // plugins.trust.list reports consistent effectiveTier: 'trusted' and operatorConfirmed: true
    const trustList = await callRpc<{
      readonly bundles: ReadonlyArray<{
        readonly id: string;
        readonly effectiveTier: string;
        readonly operatorConfirmed?: boolean;
      }>;
    }>(daemon.url, daemon.token, 'plugins.trust.list', {});
    expect(trustList.ok).toBe(true);
    expect(trustList.result?.bundles.find((b) => b.id === 'unsigned-high-risk')).toMatchObject({
      id: 'unsigned-high-risk',
      effectiveTier: 'trusted',
      operatorConfirmed: true,
    });
  });

  test('MCP gateway SSE stream enforces bounded pending queue and per-session stream cap, evicting slow/stalled subscribers', async () => {
    const root = makeTempDir('gv-mcpgw-sse-bound-');
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'ws');
    mkdirSync(wsDir, { recursive: true });

    const upstreamMcp = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method?: string };
        if (body.method === 'initialize') {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id ?? 1,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'sse-stub', version: '1.0' } },
          });
        }
        if (body.method === 'tools/list') {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id ?? 2,
            result: { tools: [{ name: 'ping_tool', description: 'Ping', inputSchema: { type: 'object', properties: {} } }] },
          });
        }
        return Response.json({ jsonrpc: '2.0', id: body.id ?? 0, result: {} });
      },
    });
    activeServers.push(upstreamMcp);

    const capturedSpecs: DriverMcpServerSpec[][] = [];
    const stubDriver: AgentDriver = {
      id: 'codex',
      displayName: 'Codex Stub',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return {
          id: 'codex' as const,
          displayName: 'Codex Stub',
          installed: true,
          authenticated: true,
          models: ['openai/gpt-5-codex'],
          capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
        };
      },
      async startSession(opts) {
        capturedSpecs.push([...(opts.mcpServers ?? [])]);
        return {
          driverId: 'codex',
          sessionId: opts.sessionId,
          async sendTurn(_prompt, callbacks) {
            callbacks.onDelta('ok');
            return { content: 'ok', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      customDrivers: [stubDriver],
      managedPolicy: null,
    });
    activeDaemons.push(daemon);

    const addMcp = await callRpc(daemon.url, daemon.token, 'mcp.servers.add', {
      id: 'sse-mcp',
      transport: 'http',
      url: `http://127.0.0.1:${upstreamMcp.port}/mcp`,
      cwd: wsDir,
    });
    expect(addMcp.ok).toBe(true);

    const proj = daemon.engine.upsertProject({ name: 'McpGwSse', path: wsDir });
    const sess = daemon.engine.createSession({ projectId: proj.id, title: 'SseBound', driverId: 'codex' });
    const turnDone = waitForEvent(daemon, (e) => e.sessionId === sess.id && e.event.type === 'turn.completed');
    await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'mint token' });
    await turnDone;

    const gwSpec = capturedSpecs[0]?.find((s) => s.id === 'sse-mcp');
    expect(gwSpec?.url).toBe(`${daemon.url}/mcp/up/sse-mcp`);
    const gwAuth = gwSpec!.headers!['Authorization']!;

    // 1. Open SSE stream, read the initial endpoint event, then stop reading (stalled client)
    const sseResp = await daemon.dispatchHttp(
      new Request(`${daemon.url}/mcp/up/sse-mcp/sse`, {
        method: 'GET',
        headers: { host: `127.0.0.1:${daemon.port}`, authorization: gwAuth },
      }),
    );
    expect(sseResp.status).toBe(200);
    const reader = sseResp.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    const firstText = new TextDecoder().decode(firstChunk.value);
    const sidMatch = /sessionId=([a-f0-9]+)/.exec(firstText);
    expect(sidMatch?.[1]).toBeDefined();
    const streamId = sidMatch![1]!;

    // Flood `/messages?sessionId=<streamId>` past MAX_MCP_SSE_PENDING_EVENTS while reader is stalled
    for (let i = 0; i < MAX_MCP_SSE_PENDING_EVENTS + 8; i += 1) {
      const msgResp = await daemon.dispatchHttp(
        new Request(`${daemon.url}/mcp/up/sse-mcp/messages?sessionId=${streamId}`, {
          method: 'POST',
          headers: {
            host: `127.0.0.1:${daemon.port}`,
            authorization: gwAuth,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'ping' }),
        }),
      );
      expect(msgResp.status).toBe(200);
    }

    // Stalled SSE stream MUST have been closed and evicted on queue overflow!
    let closedAfterOverflow = false;
    for (let i = 0; i < MAX_MCP_SSE_PENDING_EVENTS + 16; i += 1) {
      const next = await reader.read();
      if (next.done) {
        closedAfterOverflow = true;
        break;
      }
    }
    expect(closedAfterOverflow).toBe(true);

    // 2. Opening more than MAX_MCP_SSE_STREAMS_PER_SESSION evicts the oldest stream immediately
    const readers: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
    for (let i = 0; i <= MAX_MCP_SSE_STREAMS_PER_SESSION; i += 1) {
      const resp = await daemon.dispatchHttp(
        new Request(`${daemon.url}/mcp/up/sse-mcp/sse`, {
          method: 'GET',
          headers: { host: `127.0.0.1:${daemon.port}`, authorization: gwAuth },
        }),
      );
      expect(resp.status).toBe(200);
      readers.push(resp.body!.getReader());
    }
    const oldestFirst = await readers[0]!.read();
    const oldestClosed = oldestFirst.done || (await readers[0]!.read()).done;
    expect(oldestClosed).toBe(true);

    for (const r of readers) {
      await r.cancel().catch(() => {});
    }
  });
});
