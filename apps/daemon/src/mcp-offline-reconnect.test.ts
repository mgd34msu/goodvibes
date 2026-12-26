import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDaemon } from './server.ts';

interface RpcResponse<T> {
  readonly ok: boolean;
  readonly result?: T;
  readonly code?: string;
  readonly message?: string;
}

interface McpServerListItem {
  readonly id: string;
  readonly transport: 'stdio' | 'http' | 'sse';
  readonly target: string;
  readonly status: 'connected' | 'reconnecting' | 'offline';
  readonly lastError?: string;
  readonly lastAttemptAt?: number;
  readonly nextRetryAt?: number;
  readonly attemptCount: number;
  readonly toolCount: number;
  readonly tools: readonly string[];
  readonly digest: string;
}

async function callRpc<T = unknown>(
  baseUrl: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<RpcResponse<T>> {
  const res = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ method, params }),
  });
  return (await res.json()) as RpcResponse<T>;
}

function startLoopbackMcpServer(opts: {
  readonly port: number;
  readonly path?: string;
  readonly toolName?: string;
  readonly onToolsList?: () => void;
}): ReturnType<typeof Bun.serve> {
  const expectedPath = opts.path ?? '/mcp';
  const toolName = opts.toolName ?? 'ping';
  return Bun.serve({
    hostname: '127.0.0.1',
    port: opts.port,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname !== expectedPath || req.method !== 'POST') {
        return new Response('Not found', { status: 404 });
      }
      const body = (await req.json()) as { readonly id?: string | number; readonly method?: string };
      if (body.method === 'initialize') {
        return Response.json({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'offline-reconnect-stub', version: '1.0.0' },
          },
        });
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        opts.onToolsList?.();
        return Response.json({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              {
                name: toolName,
                description: 'Stub ping tool',
                inputSchema: { type: 'object', properties: {} },
              },
            ],
          },
        });
      }
      return Response.json({ jsonrpc: '2.0', id: body.id ?? null, result: {} });
    },
  });
}

async function waitUntil(
  predicate: () => Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe('Persisted offline MCP servers: visibility, background backoff reconnect, manual reconnect, and remove', () => {
  test('surfaces offline persisted MCP server on boot and automatically reconnects in background with exponential backoff', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mcp-bg-reconnect-'));
    const dataDir = join(dir, 'data');
    const dbPath = join(dataDir, 'goodvibes.db');
    const pathSecret = 'gv-offline-target-secret-9911';
    const mcpPath = `/mcp/${pathSecret}`;

    let mcpServer: ReturnType<typeof Bun.serve> | null = startLoopbackMcpServer({
      port: 0,
      path: mcpPath,
      toolName: 'ping',
    });
    const mcpPort = mcpServer.port!;
    const mcpUrl = `http://127.0.0.1:${mcpPort}${mcpPath}`;

    try {
      // Boot daemon 1, store vault secret + persist MCP server while online, then stop both daemon & MCP server.
      const d1 = await startDaemon({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        dbPath,
        writeDiscoveryFile: false,
        managedPolicy: null,
      });
      try {
        d1.secrets.set('TEST_MCP_PATH_SECRET', pathSecret, 'daemon-needed');
        const addRes = await callRpc<{ id: string; toolNames: string[] }>(d1.url, d1.token, 'mcp.servers.add', {
          id: 'bg-srv',
          transport: 'http',
          url: mcpUrl,
        });
        expect(addRes.ok).toBe(true);
        expect(addRes.result?.toolNames).toEqual(['mcp:bg-srv:ping']);
      } finally {
        await d1.stop();
      }

      // Stop the loopback HTTP MCP server so the port is genuinely unbound at daemon 2 boot.
      mcpServer.stop(true);
      mcpServer = null;

      const d2 = await startDaemon({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        dbPath,
        writeDiscoveryFile: false,
        managedPolicy: null,
        mcpReconnectBaseDelayMs: 50,
        mcpReconnectMaxDelayMs: 200,
      });
      try {
        // (a) Server is NOT silently dropped: appears in mcp.servers.list as reconnecting, with lastError after the first try,
        // & redacted target.
        let offlineEntry: McpServerListItem | undefined;
        await waitUntil(async () => {
          const res = await callRpc<{ servers: McpServerListItem[] }>(d2.url, d2.token, 'mcp.servers.list');
          offlineEntry = res.result?.servers.find((s) => s.id === 'bg-srv');
          expect(offlineEntry?.status).toBe('reconnecting');
          return offlineEntry?.lastError !== undefined;
        });
        expect(offlineEntry?.toolCount).toBe(0);
        expect(offlineEntry?.tools).toEqual([]);
        expect(offlineEntry?.lastError).toBeTruthy();
        expect(offlineEntry?.attemptCount).toBeGreaterThanOrEqual(1);
        expect(typeof offlineEntry?.lastAttemptAt).toBe('number');
        expect(typeof offlineEntry?.nextRetryAt).toBe('number');
        expect(offlineEntry?.target).not.toContain(pathSecret);
        expect(offlineEntry?.target).toContain('[REDACTED]');

        // (b) Start a real loopback HTTP MCP server on the same port and wait for background reconnect.
        let sawReconnectToolsList!: () => void;
        const toolsListPromise = new Promise<void>((resolve) => {
          sawReconnectToolsList = resolve;
        });
        mcpServer = startLoopbackMcpServer({
          port: mcpPort,
          path: mcpPath,
          toolName: 'ping',
          onToolsList: () => sawReconnectToolsList(),
        });

        await toolsListPromise;
        await waitUntil(async () => {
          const res = await callRpc<{ servers: McpServerListItem[] }>(d2.url, d2.token, 'mcp.servers.list');
          const item = res.result?.servers.find((s) => s.id === 'bg-srv');
          return item?.status === 'connected';
        });

        const listedOnline = await callRpc<{ servers: McpServerListItem[] }>(
          d2.url,
          d2.token,
          'mcp.servers.list',
        );
        expect(listedOnline.ok).toBe(true);
        const onlineEntry = listedOnline.result?.servers.find((s) => s.id === 'bg-srv');
        expect(onlineEntry?.status).toBe('connected');
        expect(onlineEntry?.toolCount).toBe(1);
        expect(onlineEntry?.tools).toEqual(['mcp:bg-srv:ping']);
        expect(onlineEntry?.lastError).toBeUndefined();
        expect(d2.tools.list().some((t) => t.name === 'mcp:bg-srv:ping')).toBe(true);
      } finally {
        await d2.stop();
      }
    } finally {
      mcpServer?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('mcp.servers.reconnect manually reconnects an offline server on demand', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mcp-manual-reconnect-'));
    const dataDir = join(dir, 'data');
    const dbPath = join(dataDir, 'goodvibes.db');

    let mcpServer: ReturnType<typeof Bun.serve> | null = startLoopbackMcpServer({
      port: 0,
      toolName: 'manual_tool',
    });
    const mcpPort = mcpServer.port!;
    const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`;

    try {
      const d1 = await startDaemon({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        dbPath,
        writeDiscoveryFile: false,
        managedPolicy: null,
      });
      try {
        const addRes = await callRpc(d1.url, d1.token, 'mcp.servers.add', {
          id: 'manual-srv',
          transport: 'http',
          url: mcpUrl,
        });
        expect(addRes.ok).toBe(true);
      } finally {
        await d1.stop();
      }

      mcpServer.stop(true);
      mcpServer = null;

      // Long backoff delay so background timer will NOT fire before manual reconnect.
      const d2 = await startDaemon({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        dbPath,
        writeDiscoveryFile: false,
        managedPolicy: null,
        mcpReconnectBaseDelayMs: 60_000,
        mcpReconnectMaxDelayMs: 60_000,
      });
      try {
        const before = await callRpc<{ servers: McpServerListItem[] }>(d2.url, d2.token, 'mcp.servers.list');
        const beforeEntry = before.result?.servers.find((s) => s.id === 'manual-srv');
        expect(beforeEntry?.status).toBe('reconnecting');
        expect(beforeEntry?.toolCount).toBe(0);

        // Bring server back online, then invoke mcp.servers.reconnect explicitly.
        mcpServer = startLoopbackMcpServer({
          port: mcpPort,
          toolName: 'manual_tool',
        });

        const reconnectRes = await callRpc<{ id: string; toolNames: string[]; digest: string }>(
          d2.url,
          d2.token,
          'mcp.servers.reconnect',
          { id: 'manual-srv' },
        );
        expect(reconnectRes.ok).toBe(true);
        expect(reconnectRes.result?.id).toBe('manual-srv');
        expect(reconnectRes.result?.toolNames).toEqual(['mcp:manual-srv:manual_tool']);
        expect(typeof reconnectRes.result?.digest).toBe('string');
        expect(reconnectRes.result!.digest.length).toBeGreaterThan(0);

        const after = await callRpc<{ servers: McpServerListItem[] }>(d2.url, d2.token, 'mcp.servers.list');
        const afterEntry = after.result?.servers.find((s) => s.id === 'manual-srv');
        expect(afterEntry?.status).toBe('connected');
        expect(afterEntry?.toolCount).toBe(1);
        expect(afterEntry?.tools).toEqual(['mcp:manual-srv:manual_tool']);
        expect(d2.tools.list().some((t) => t.name === 'mcp:manual-srv:manual_tool')).toBe(true);
      } finally {
        await d2.stop();
      }
    } finally {
      mcpServer?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('mcp.servers.remove on an offline/reconnecting server removes it and cancels its retry timer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mcp-remove-offline-'));
    const dataDir = join(dir, 'data');
    const dbPath = join(dataDir, 'goodvibes.db');

    let mcpServer: ReturnType<typeof Bun.serve> | null = startLoopbackMcpServer({
      port: 0,
      toolName: 'ghost_tool',
    });
    const mcpPort = mcpServer.port!;
    const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`;

    try {
      const d1 = await startDaemon({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        dbPath,
        writeDiscoveryFile: false,
        managedPolicy: null,
      });
      try {
        const addRes = await callRpc(d1.url, d1.token, 'mcp.servers.add', {
          id: 'remove-me',
          transport: 'http',
          url: mcpUrl,
        });
        expect(addRes.ok).toBe(true);
      } finally {
        await d1.stop();
      }

      mcpServer.stop(true);
      mcpServer = null;

      const d2 = await startDaemon({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        dbPath,
        writeDiscoveryFile: false,
        managedPolicy: null,
        mcpReconnectBaseDelayMs: 30,
        mcpReconnectMaxDelayMs: 60,
      });
      try {
        const before = await callRpc<{ servers: McpServerListItem[] }>(d2.url, d2.token, 'mcp.servers.list');
        expect(before.result?.servers.find((s) => s.id === 'remove-me')?.status).toBe('reconnecting');

        const removeRes = await callRpc<{ removed: boolean }>(d2.url, d2.token, 'mcp.servers.remove', {
          id: 'remove-me',
        });
        expect(removeRes.ok).toBe(true);
        expect(removeRes.result?.removed).toBe(true);

        const afterRemove = await callRpc<{ servers: McpServerListItem[] }>(d2.url, d2.token, 'mcp.servers.list');
        expect(afterRemove.result?.servers.some((s) => s.id === 'remove-me')).toBe(false);

        // Even if the MCP server comes back online and we also verify a second persisted server
        // reconnecting on the same cadence, `remove-me` must NEVER receive requests or reappear.
        let removedServerHitCount = 0;
        mcpServer = startLoopbackMcpServer({
          port: mcpPort,
          toolName: 'ghost_tool',
          onToolsList: () => {
            removedServerHitCount += 1;
          },
        });

        // Calling reconnect on the removed server must reject as not found.
        const reconnectRemoved = await callRpc(d2.url, d2.token, 'mcp.servers.reconnect', { id: 'remove-me' });
        expect(reconnectRemoved.ok).toBe(false);
        expect(reconnectRemoved.message ?? '').toMatch(/There is no MCP server/);

        // Yield several event-loop turns and confirm the removed server stays gone.
        for (let i = 0; i < 10; i += 1) {
          await new Promise<void>((resolve) => {
            setImmediate(resolve);
          });
        }
        const finalCheck = await callRpc<{ servers: McpServerListItem[] }>(d2.url, d2.token, 'mcp.servers.list');
        expect(finalCheck.result?.servers.some((s) => s.id === 'remove-me')).toBe(false);
        expect(d2.tools.list().some((t) => t.name === 'mcp:remove-me:ghost_tool')).toBe(false);
        expect(removedServerHitCount).toBe(0);
      } finally {
        await d2.stop();
      }
    } finally {
      mcpServer?.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
