import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  createUniversalHttpMcpHandler,
  MCP_ERROR_CODES,
  McpStdioServer,
  OperatorMcpServer,
  ToolRegistry,
  type CoreToolDefinition,
  type McpHttpWorkspaceSessionState,
  type McpToolResultNotification,
  type McpWorkspaceResolution,
} from './index.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

interface RecordedInvocation {
  readonly policy: Array<{
    readonly toolName: string;
    readonly sessionId?: string | undefined;
    readonly workspaceRoot: string;
    readonly projectId?: string | undefined;
  }>;
  readonly execute: Array<{
    readonly sessionId: string;
    readonly workspaceRoot: string;
    readonly note: string;
  }>;
  readonly onResult: McpToolResultNotification[];
}

function createEchoWorkspaceTools(recorded: RecordedInvocation): ToolRegistry {
  const registry = new ToolRegistry();
  const echoTool: CoreToolDefinition<{ readonly note: string }> = {
    name: 'workspace_echo',
    riskClass: 'read',
    description: 'Echoes the resolved workspaceRoot for testing',
    inputSchema: z.object({ note: z.string() }),
    describeActivity: (input) => ({ label: `echo ${input.note}` }),
    execute: async (input, ctx) => {
      recorded.execute.push({
        sessionId: ctx.sessionId,
        workspaceRoot: ctx.workspaceRoot,
        note: input.note,
      });
      return { ok: true, output: `ws=${ctx.workspaceRoot};note=${input.note}` };
    },
  };
  registry.register(echoTool);
  return registry;
}

function createRecordingHarness(): {
  readonly recorded: RecordedInvocation;
  readonly tools: ToolRegistry;
} {
  const recorded: RecordedInvocation = { policy: [], execute: [], onResult: [] };
  return { recorded, tools: createEchoWorkspaceTools(recorded) };
}

function postJsonRpc(
  url: string,
  body: unknown,
  headers?: Record<string, string>,
): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(headers ?? {}),
    },
    body: JSON.stringify(body),
  });
}

describe('WL-P2-A1-01 dynamic MCP workspaceRoot binding & policy pinning', () => {
  test('maintains 100% static workspaceRoot backwards compatibility across OperatorMcpServer, McpStdioServer, and UniversalHttpMcpHandler', async () => {
    const ws = makeTempDir('gv-mcp-static-');
    try {
      // 1. OperatorMcpServer
      const h1 = createRecordingHarness();
      const core = new OperatorMcpServer({
        tools: h1.tools,
        workspaceRoot: ws,
        policyCheck: (input) => {
          h1.recorded.policy.push({
            toolName: input.toolName,
            sessionId: input.sessionId,
            workspaceRoot: input.workspaceRoot,
            projectId: input.projectId,
          });
          return { allowed: true };
        },
        onToolResult: (info) => {
          h1.recorded.onResult.push(info);
        },
      });
      const coreRes = await core.handleMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'workspace_echo', arguments: { note: 'core' } },
      });
      expect(coreRes?.error).toBeUndefined();
      expect(h1.recorded.policy).toEqual([{ toolName: 'workspace_echo', sessionId: 'mcp-server', workspaceRoot: ws, projectId: undefined }]);
      expect(h1.recorded.execute).toEqual([{ sessionId: 'mcp-server', workspaceRoot: ws, note: 'core' }]);
      expect(h1.recorded.onResult).toHaveLength(1);
      expect(h1.recorded.onResult[0]?.workspaceRoot).toBe(ws);

      // 2. McpStdioServer
      const h2 = createRecordingHarness();
      const lines: string[] = [];
      const stdio = new McpStdioServer({
        tools: h2.tools,
        workspaceRoot: ws,
        writeLine: (line) => lines.push(line),
        policyCheck: (input) => {
          h2.recorded.policy.push({
            toolName: input.toolName,
            sessionId: input.sessionId,
            workspaceRoot: input.workspaceRoot,
            projectId: input.projectId,
          });
          return { allowed: true };
        },
        onToolResult: (info) => {
          h2.recorded.onResult.push(info);
        },
      });
      await stdio.handleLine(JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'workspace_echo', arguments: { note: 'stdio' } },
      }));
      expect(lines).toHaveLength(1);
      expect(h2.recorded.policy[0]?.workspaceRoot).toBe(ws);
      expect(h2.recorded.execute[0]?.workspaceRoot).toBe(ws);
      expect(h2.recorded.onResult[0]?.workspaceRoot).toBe(ws);

      // 3. UniversalHttpMcpHandler
      const h3 = createRecordingHarness();
      const http = createUniversalHttpMcpHandler({
        tools: h3.tools,
        workspaceRoot: ws,
        policyCheck: (input) => {
          h3.recorded.policy.push({
            toolName: input.toolName,
            sessionId: input.sessionId,
            workspaceRoot: input.workspaceRoot,
            projectId: input.projectId,
          });
          return { allowed: true };
        },
        onToolResult: (info) => {
          h3.recorded.onResult.push(info);
        },
      });
      const resp = await http.handle(postJsonRpc('http://127.0.0.1/mcp', {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'workspace_echo', arguments: { note: 'http-static' } },
      }));
      expect(resp.status).toBe(200);
      expect(h3.recorded.policy[0]?.workspaceRoot).toBe(ws);
      expect(h3.recorded.execute[0]?.workspaceRoot).toBe(ws);
      expect(h3.recorded.onResult[0]?.workspaceRoot).toBe(ws);
      http.close();
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('OperatorMcpServer resolves dynamic workspaceRoot, allows metadata methods when unresolved, and fails closed on tools/call', async () => {
    const ws = makeTempDir('gv-mcp-core-dyn-');
    try {
      const { recorded, tools } = createRecordingHarness();
      let resolution: McpWorkspaceResolution = {
        ok: false,
        code: MCP_ERROR_CODES.INVALID_PARAMS,
        message: 'No active project selected',
      };
      const server = new OperatorMcpServer({
        tools,
        // Even if a static fallback exists, dynamic resolveWorkspaceRoot returning { ok: false } MUST fail closed.
        workspaceRoot: '/should-never-be-used',
        resolveWorkspaceRoot: () => resolution,
        policyCheck: (input) => {
          recorded.policy.push({
            toolName: input.toolName,
            sessionId: input.sessionId,
            workspaceRoot: input.workspaceRoot,
            projectId: input.projectId,
          });
          return { allowed: true };
        },
        onToolResult: (info) => {
          recorded.onResult.push(info);
        },
      });

      // Metadata methods succeed even when resolution returns { ok: false }
      const initRes = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      expect(initRes?.error).toBeUndefined();
      const pingRes = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' });
      expect(pingRes?.error).toBeUndefined();
      const notifRes = await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
      expect(notifRes).toBeUndefined();
      const listRes = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
      expect(listRes?.error).toBeUndefined();

      // tools/call fails closed and invokes none of policyCheck / tool.execute / onToolResult
      const deniedRes = await server.handleMessage({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'workspace_echo', arguments: { note: 'blocked' } },
      });
      expect(deniedRes?.error?.code).toBe(MCP_ERROR_CODES.INVALID_PARAMS);
      expect(deniedRes?.error?.message).toBe('No active project selected');
      expect(recorded.policy).toHaveLength(0);
      expect(recorded.execute).toHaveLength(0);
      expect(recorded.onResult).toHaveLength(0);

      // Once resolver succeeds, resolved workspaceRoot & projectId propagate to policyCheck, tool.execute, and onToolResult
      resolution = { ok: true, workspaceRoot: ws, projectId: 'proj-core' };
      const okRes = await server.handleMessage(
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'workspace_echo', arguments: { note: 'allowed' } },
        },
        { sessionId: 'sess-core' },
      );
      expect(okRes?.error).toBeUndefined();
      expect(recorded.policy).toEqual([{ toolName: 'workspace_echo', sessionId: 'sess-core', workspaceRoot: ws, projectId: 'proj-core' }]);
      expect(recorded.execute).toEqual([{ sessionId: 'sess-core', workspaceRoot: ws, note: 'allowed' }]);
      expect(recorded.onResult).toHaveLength(1);
      expect(recorded.onResult[0]?.workspaceRoot).toBe(ws);
      expect(recorded.onResult[0]?.projectId).toBe('proj-core');

      // Omitting both workspaceRoot and resolveWorkspaceRoot fails closed on tools/call
      const emptyServer = new OperatorMcpServer({ tools });
      const noWsRes = await emptyServer.handleMessage({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'workspace_echo', arguments: { note: 'none' } },
      });
      expect(noWsRes?.error?.code).toBe(MCP_ERROR_CODES.INVALID_PARAMS);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('UniversalHttpMcpHandler pins workspace on initialize, propagates resolved workspaceRoot to policyCheck/execute/onToolResult, rejects mid-session mutation (-32602 / 400), and rejects mid-session project deletion', async () => {
    const wsA = makeTempDir('gv-mcp-proj-a-');
    const wsB = makeTempDir('gv-mcp-proj-b-');
    try {
      const projects = new Map<string, string>([
        ['proj-a', wsA],
        ['proj-b', wsB],
      ]);
      const { recorded, tools } = createRecordingHarness();
      const resolverCalls: Array<{ readonly method: string; readonly session: McpHttpWorkspaceSessionState; readonly header: string | null }> = [];

      const handler = createUniversalHttpMcpHandler({
        tools,
        // Deliberately omit static workspaceRoot to prove dynamic resolution works standalone
        resolveHttpWorkspaceRoot: (req, session, method) => {
          const url = new URL(req.url);
          const requestedId = req.headers.get('x-project-id') ?? url.searchParams.get('project');
          resolverCalls.push({ method, session, header: requestedId });
          const effectiveId = requestedId ?? session.pinnedProjectId ?? (projects.size === 1 ? [...projects.keys()][0] : undefined);
          if (!effectiveId) {
            return {
              ok: false,
              code: MCP_ERROR_CODES.INVALID_PARAMS,
              message: 'Project selector required when multiple projects exist',
            };
          }
          const root = projects.get(effectiveId);
          if (!root) {
            return {
              ok: false,
              code: MCP_ERROR_CODES.INVALID_PARAMS,
              message: `Project "${effectiveId}" does not exist`,
            };
          }
          return { ok: true, workspaceRoot: root, projectId: effectiveId };
        },
        policyCheck: (input) => {
          recorded.policy.push({
            toolName: input.toolName,
            sessionId: input.sessionId,
            workspaceRoot: input.workspaceRoot,
            projectId: input.projectId,
          });
          return { allowed: true };
        },
        onToolResult: (info) => {
          recorded.onResult.push(info);
        },
      });

      // 1. Initialize session A pinned to proj-a via header
      const initA = await handler.handle(postJsonRpc(
        'http://127.0.0.1/mcp',
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
        { 'X-Project-Id': 'proj-a' },
      ));
      expect(initA.status).toBe(200);
      const sidA = initA.headers.get('mcp-session-id');
      expect(sidA).toBeTruthy();

      // 2. Initialize session B pinned to proj-b via query param
      const initB = await handler.handle(postJsonRpc(
        'http://127.0.0.1/mcp?project=proj-b',
        { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      ));
      expect(initB.status).toBe(200);
      const sidB = initB.headers.get('mcp-session-id');
      expect(sidB).toBeTruthy();

      // 3. tools/call on session A WITHOUT repeating header uses pinned proj-a and re-validates via resolveHttpWorkspaceRoot
      const callA = await handler.handle(postJsonRpc(
        'http://127.0.0.1/mcp',
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'workspace_echo', arguments: { note: 'from-a' } } },
        { 'Mcp-Session-Id': sidA!, 'MCP-Protocol-Version': '2025-11-25' },
      ));
      expect(callA.status).toBe(200);
      const callAJson = (await callA.json()) as { result?: { content?: Array<{ text?: string }>; isError?: boolean } };
      expect(callAJson.result?.isError).toBe(false);
      expect(callAJson.result?.content?.[0]?.text).toBe(`ws=${wsA};note=from-a`);
      expect(recorded.policy[0]).toEqual({ toolName: 'workspace_echo', sessionId: sidA!, workspaceRoot: wsA, projectId: 'proj-a' });
      expect(recorded.execute[0]).toEqual({ sessionId: sidA!, workspaceRoot: wsA, note: 'from-a' });
      expect(recorded.onResult[0]?.workspaceRoot).toBe(wsA);
      expect(recorded.onResult[0]?.projectId).toBe('proj-a');

      // Confirm resolver received pinned state on tools/call
      const lastCallA = resolverCalls[resolverCalls.length - 1];
      expect(lastCallA?.method).toBe('tools/call');
      expect(lastCallA?.session).toEqual({ sessionId: sidA!, pinnedWorkspaceRoot: wsA, pinnedProjectId: 'proj-a' });

      // 4. tools/call on session B runs in wsB without interfering with session A
      const callB = await handler.handle(postJsonRpc(
        'http://127.0.0.1/mcp',
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'workspace_echo', arguments: { note: 'from-b' } } },
        { 'Mcp-Session-Id': sidB!, 'MCP-Protocol-Version': '2025-11-25' },
      ));
      expect(callB.status).toBe(200);
      expect(recorded.policy[1]).toEqual({ toolName: 'workspace_echo', sessionId: sidB!, workspaceRoot: wsB, projectId: 'proj-b' });
      expect(recorded.execute[1]).toEqual({ sessionId: sidB!, workspaceRoot: wsB, note: 'from-b' });
      expect(recorded.onResult[1]?.workspaceRoot).toBe(wsB);
      expect(recorded.onResult[1]?.projectId).toBe('proj-b');

      // 5. Mid-session mutation attempts on session A (header & query, across tools/call, tools/list, ping, GET SSE) MUST be rejected (-32602 / 400)
      const mutateCallHdr = await handler.handle(postJsonRpc(
        'http://127.0.0.1/mcp',
        { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'workspace_echo', arguments: { note: 'hijack' } } },
        { 'Mcp-Session-Id': sidA!, 'MCP-Protocol-Version': '2025-11-25', 'X-Project-Id': 'proj-b' },
      ));
      expect(mutateCallHdr.status).toBe(400);
      const mutateCallHdrJson = (await mutateCallHdr.json()) as { id?: number; error?: { code?: number; message?: string } };
      expect(mutateCallHdrJson.id).toBe(5);
      expect(mutateCallHdrJson.error?.code).toBe(MCP_ERROR_CODES.INVALID_PARAMS);

      const mutateListQuery = await handler.handle(postJsonRpc(
        'http://127.0.0.1/mcp?project=proj-b',
        { jsonrpc: '2.0', id: 6, method: 'tools/list' },
        { 'Mcp-Session-Id': sidA!, 'MCP-Protocol-Version': '2025-11-25' },
      ));
      expect(mutateListQuery.status).toBe(400);
      const mutateListQueryJson = (await mutateListQuery.json()) as { error?: { code?: number } };
      expect(mutateListQueryJson.error?.code).toBe(MCP_ERROR_CODES.INVALID_PARAMS);

      const mutatePing = await handler.handle(postJsonRpc(
        'http://127.0.0.1/mcp',
        { jsonrpc: '2.0', id: 7, method: 'ping' },
        { 'Mcp-Session-Id': sidA!, 'MCP-Protocol-Version': '2025-11-25', 'X-Project-Id': 'proj-b' },
      ));
      expect(mutatePing.status).toBe(400);
      const mutatePingJson = (await mutatePing.json()) as { error?: { code?: number } };
      expect(mutatePingJson.error?.code).toBe(MCP_ERROR_CODES.INVALID_PARAMS);

      const mutateGetSse = await handler.handle(new Request('http://127.0.0.1/mcp?project=proj-b', {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          'Mcp-Session-Id': sidA!,
          'MCP-Protocol-Version': '2025-11-25',
        },
      }));
      expect(mutateGetSse.status).toBe(400);
      const mutateGetSseJson = (await mutateGetSse.json()) as { error?: { code?: number } };
      expect(mutateGetSseJson.error?.code).toBe(MCP_ERROR_CODES.INVALID_PARAMS);

      // Zero extra policy/execute/onResult calls occurred during rejected mutation attempts
      expect(recorded.policy).toHaveLength(2);
      expect(recorded.execute).toHaveLength(2);
      expect(recorded.onResult).toHaveLength(2);

      // 6. Mid-session project deletion: deleting proj-a causes next tools/call on session A to fail closed
      projects.delete('proj-a');
      const callAfterDelete = await handler.handle(postJsonRpc(
        'http://127.0.0.1/mcp',
        { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'workspace_echo', arguments: { note: 'post-delete' } } },
        { 'Mcp-Session-Id': sidA!, 'MCP-Protocol-Version': '2025-11-25' },
      ));
      expect(callAfterDelete.status).toBe(400);
      const callAfterDeleteJson = (await callAfterDelete.json()) as { id?: number; error?: { code?: number; message?: string } };
      expect(callAfterDeleteJson.id).toBe(8);
      expect(callAfterDeleteJson.error?.code).toBe(MCP_ERROR_CODES.INVALID_PARAMS);
      expect(callAfterDeleteJson.error?.message).toContain('proj-a');
      expect(recorded.policy).toHaveLength(2);
      expect(recorded.execute).toHaveLength(2);
      expect(recorded.onResult).toHaveLength(2);

      // DELETE session cleanup still works even after the pinned project was deleted
      const delA = await handler.handle(new Request('http://127.0.0.1/mcp', {
        method: 'DELETE',
        headers: { 'Mcp-Session-Id': sidA!, 'MCP-Protocol-Version': '2025-11-25' },
      }));
      expect(delA.status).toBe(204);

      handler.close();
    } finally {
      rmSync(wsA, { recursive: true, force: true });
      rmSync(wsB, { recursive: true, force: true });
    }
  });

  test('allows workspace-independent metadata methods before any project is pinned, fails closed on tools/call, and supports late pinning + stateless resolution', async () => {
    const wsA = makeTempDir('gv-mcp-meta-a-');
    const wsB = makeTempDir('gv-mcp-meta-b-');
    try {
      const projects = new Map<string, string>([
        ['proj-a', wsA],
        ['proj-b', wsB],
      ]);
      const { recorded, tools } = createRecordingHarness();

      const handler = createUniversalHttpMcpHandler({
        tools,
        // Even with static workspaceRoot set, failing resolveHttpWorkspaceRoot MUST fail closed on tools/call!
        workspaceRoot: '/must-not-fallback',
        resolveHttpWorkspaceRoot: (req, session) => {
          const url = new URL(req.url);
          const pid = req.headers.get('x-project-id') ?? url.searchParams.get('project') ?? session.pinnedProjectId;
          if (!pid) {
            return { ok: false, code: MCP_ERROR_CODES.INVALID_PARAMS, message: 'No project pinned or selected' };
          }
          const root = projects.get(pid);
          if (!root) {
            return { ok: false, code: MCP_ERROR_CODES.INVALID_PARAMS, message: `Unknown project ${pid}` };
          }
          return { ok: true, workspaceRoot: root, projectId: pid };
        },
        policyCheck: (input) => {
          recorded.policy.push({
            toolName: input.toolName,
            sessionId: input.sessionId,
            workspaceRoot: input.workspaceRoot,
            projectId: input.projectId,
          });
          return { allowed: true };
        },
        onToolResult: (info) => {
          recorded.onResult.push(info);
        },
      });

      // 1. Initialize without project selector -> succeeds unpinned!
      const initResp = await handler.handle(postJsonRpc('http://127.0.0.1/mcp', {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25' },
      }));
      expect(initResp.status).toBe(200);
      const sid = initResp.headers.get('mcp-session-id')!;

      // 2. notifications/initialized, ping, and tools/list ALL succeed while unpinned!
      const notifResp = await handler.handle(postJsonRpc(
        'http://127.0.0.1/mcp',
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { 'Mcp-Session-Id': sid, 'MCP-Protocol-Version': '2025-11-25' },
      ));
      expect(notifResp.status).toBe(202);

      const pingResp = await handler.handle(postJsonRpc(
        'http://127.0.0.1/mcp',
        { jsonrpc: '2.0', id: 2, method: 'ping' },
        { 'Mcp-Session-Id': sid, 'MCP-Protocol-Version': '2025-11-25' },
      ));
      expect(pingResp.status).toBe(200);

      const listResp = await handler.handle(postJsonRpc(
        'http://127.0.0.1/mcp',
        { jsonrpc: '2.0', id: 3, method: 'tools/list' },
        { 'Mcp-Session-Id': sid, 'MCP-Protocol-Version': '2025-11-25' },
      ));
      expect(listResp.status).toBe(200);
      const listJson = (await listResp.json()) as { result?: { tools?: Array<{ name: string }> } };
      expect(listJson.result?.tools?.map((t) => t.name)).toEqual(['workspace_echo']);

      // 3. tools/call without selector FAILS CLOSED (never falls back to static workspaceRoot)
      const failCall = await handler.handle(postJsonRpc(
        'http://127.0.0.1/mcp',
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'workspace_echo', arguments: { note: 'fail' } } },
        { 'Mcp-Session-Id': sid, 'MCP-Protocol-Version': '2025-11-25' },
      ));
      expect(failCall.status).toBe(400);
      const failJson = (await failCall.json()) as { error?: { code?: number; message?: string } };
      expect(failJson.error?.code).toBe(MCP_ERROR_CODES.INVALID_PARAMS);
      expect(failJson.error?.message).toBe('No project pinned or selected');
      expect(recorded.policy).toHaveLength(0);
      expect(recorded.execute).toHaveLength(0);
      expect(recorded.onResult).toHaveLength(0);

      // 4. First valid tools/call with selector pins the session to proj-a, then trying proj-b rejects mutation
      const firstCall = await handler.handle(postJsonRpc(
        'http://127.0.0.1/mcp?project=proj-a',
        { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'workspace_echo', arguments: { note: 'late-pin' } } },
        { 'Mcp-Session-Id': sid, 'MCP-Protocol-Version': '2025-11-25' },
      ));
      expect(firstCall.status).toBe(200);
      expect(recorded.execute[0]?.workspaceRoot).toBe(wsA);

      const mutateAfterLatePin = await handler.handle(postJsonRpc(
        'http://127.0.0.1/mcp?project=proj-b',
        { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'workspace_echo', arguments: { note: 'switch' } } },
        { 'Mcp-Session-Id': sid, 'MCP-Protocol-Version': '2025-11-25' },
      ));
      expect(mutateAfterLatePin.status).toBe(400);
      const mutateJson = (await mutateAfterLatePin.json()) as { error?: { code?: number } };
      expect(mutateJson.error?.code).toBe(MCP_ERROR_CODES.INVALID_PARAMS);

      // 5. Stateless requests (no Mcp-Session-Id) resolve per-request without cross-request pinning
      const statelessA = await handler.handle(postJsonRpc(
        'http://127.0.0.1/mcp?project=proj-a',
        { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'workspace_echo', arguments: { note: 'sl-a' } } },
        { 'MCP-Protocol-Version': '2026-07-28' },
      ));
      expect(statelessA.status).toBe(200);
      const statelessB = await handler.handle(postJsonRpc(
        'http://127.0.0.1/mcp?project=proj-b',
        { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'workspace_echo', arguments: { note: 'sl-b' } } },
        { 'MCP-Protocol-Version': '2026-07-28' },
      ));
      expect(statelessB.status).toBe(200);
      expect(recorded.policy.slice(-2).map((p) => p.workspaceRoot)).toEqual([wsA, wsB]);
      expect(recorded.execute.slice(-2).map((e) => e.workspaceRoot)).toEqual([wsA, wsB]);
      expect(recorded.onResult.slice(-2).map((r) => r.workspaceRoot)).toEqual([wsA, wsB]);

      // 6. Batch (2025-03-26) on unpinned stateless request: ping succeeds while tools/call fails closed per-item
      const batchResp = await handler.handle(postJsonRpc(
        'http://127.0.0.1/mcp',
        [
          { jsonrpc: '2.0', id: 20, method: 'ping' },
          { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'workspace_echo', arguments: { note: 'batch-fail' } } },
        ],
        { 'MCP-Protocol-Version': '2025-03-26' },
      ));
      expect(batchResp.status).toBe(200);
      const batchJson = (await batchResp.json()) as Array<{ id: number; result?: unknown; error?: { code?: number } }>;
      expect(batchJson).toHaveLength(2);
      expect(batchJson[0]?.id).toBe(20);
      expect(batchJson[0]?.result).toEqual({});
      expect(batchJson[1]?.id).toBe(21);
      expect(batchJson[1]?.error?.code).toBe(MCP_ERROR_CODES.INVALID_PARAMS);

      handler.close();
    } finally {
      rmSync(wsA, { recursive: true, force: true });
      rmSync(wsB, { recursive: true, force: true });
    }
  });

  test('enforces workspace pinning, mutation rejection, and deletion fail-closed on Legacy 2024-11-05 HTTP+SSE', async () => {
    const wsA = makeTempDir('gv-mcp-legacy-a-');
    const wsB = makeTempDir('gv-mcp-legacy-b-');
    try {
      const projects = new Map<string, string>([
        ['proj-a', wsA],
        ['proj-b', wsB],
      ]);
      const { recorded, tools } = createRecordingHarness();
      const handler = createUniversalHttpMcpHandler({
        tools,
        resolveHttpWorkspaceRoot: (req, session) => {
          const url = new URL(req.url);
          const pid = req.headers.get('x-project-id') ?? url.searchParams.get('project') ?? session.pinnedProjectId;
          if (!pid) return { ok: false, code: MCP_ERROR_CODES.INVALID_PARAMS, message: 'No project selected' };
          const root = projects.get(pid);
          if (!root) return { ok: false, code: MCP_ERROR_CODES.INVALID_PARAMS, message: `Missing project ${pid}` };
          return { ok: true, workspaceRoot: root, projectId: pid };
        },
        policyCheck: (input) => {
          recorded.policy.push({
            toolName: input.toolName,
            sessionId: input.sessionId,
            workspaceRoot: input.workspaceRoot,
            projectId: input.projectId,
          });
          return { allowed: true };
        },
        onToolResult: (info) => {
          recorded.onResult.push(info);
        },
      });

      // Open legacy SSE pinned to proj-a
      const sseResp = await handler.handle(new Request('http://127.0.0.1/mcp/sse?project=proj-a', { method: 'GET' }));
      expect(sseResp.status).toBe(200);
      const sid = sseResp.headers.get('mcp-session-id')!;
      const reader = sseResp.body!.getReader();
      const firstChunk = await reader.read();
      expect(new TextDecoder().decode(firstChunk.value)).toContain(`sessionId=${encodeURIComponent(sid)}`);

      // Valid tools/call on legacy messages uses pinned wsA
      const okMsg = await handler.handle(postJsonRpc(
        `http://127.0.0.1/mcp/messages?sessionId=${encodeURIComponent(sid)}`,
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workspace_echo', arguments: { note: 'legacy-a' } } },
      ));
      expect(okMsg.status).toBe(202);
      expect(recorded.policy[0]?.workspaceRoot).toBe(wsA);
      expect(recorded.execute[0]?.workspaceRoot).toBe(wsA);
      expect(recorded.onResult[0]?.workspaceRoot).toBe(wsA);

      // Mid-session mutation attempt on legacy messages is rejected (-32602 / 400)
      const mutateMsg = await handler.handle(postJsonRpc(
        `http://127.0.0.1/mcp/messages?sessionId=${encodeURIComponent(sid)}&project=proj-b`,
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'workspace_echo', arguments: { note: 'legacy-b' } } },
      ));
      expect(mutateMsg.status).toBe(400);
      const mutateJson = (await mutateMsg.json()) as { error?: { code?: number } };
      expect(mutateJson.error?.code).toBe(MCP_ERROR_CODES.INVALID_PARAMS);

      // Deleting proj-a causes next legacy tools/call to fail closed (-32602 / 400)
      projects.delete('proj-a');
      const deletedMsg = await handler.handle(postJsonRpc(
        `http://127.0.0.1/mcp/messages?sessionId=${encodeURIComponent(sid)}`,
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'workspace_echo', arguments: { note: 'legacy-del' } } },
      ));
      expect(deletedMsg.status).toBe(400);
      const deletedJson = (await deletedMsg.json()) as { error?: { code?: number } };
      expect(deletedJson.error?.code).toBe(MCP_ERROR_CODES.INVALID_PARAMS);
      expect(recorded.execute).toHaveLength(1);

      await reader.cancel();
      handler.close();
    } finally {
      rmSync(wsA, { recursive: true, force: true });
      rmSync(wsB, { recursive: true, force: true });
    }
  });

  test('normalizes trailing slashes without false conflicts, auto-pins single-project defaults, rejects pinned batch mutations, and redacts resolver exceptions', async () => {
    const wsA = makeTempDir('gv-mcp-edge-a-');
    const wsB = makeTempDir('gv-mcp-edge-b-');
    try {
      const secretToken = 'super-secret-resolver-token-9988';
      const { recorded, tools } = createRecordingHarness();
      let shouldThrow = false;
      let forcePath: string | undefined;

      const handler = createUniversalHttpMcpHandler({
        tools,
        secretValuesProvider: () => [secretToken],
        resolveHttpWorkspaceRoot: (req, session) => {
          if (shouldThrow) {
            throw new Error(`database failed with ${secretToken}`);
          }
          const hdr = req.headers.get('x-workspace-override');
          if (hdr) return { ok: true, workspaceRoot: hdr, projectId: 'proj-other' };
          if (forcePath) return { ok: true, workspaceRoot: forcePath, projectId: session.pinnedProjectId ?? 'proj-a' };
          return { ok: true, workspaceRoot: `${wsA}/`, projectId: 'proj-a' };
        },
        policyCheck: (input) => {
          recorded.policy.push({
            toolName: input.toolName,
            sessionId: input.sessionId,
            workspaceRoot: input.workspaceRoot,
            projectId: input.projectId,
          });
          return { allowed: true };
        },
        onToolResult: (info) => {
          recorded.onResult.push(info);
        },
      });

      // Single-project default auto-pins on initialize (with trailing slash)
      const initResp = await handler.handle(postJsonRpc('http://127.0.0.1/mcp', {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      }));
      expect(initResp.status).toBe(200);
      const sid = initResp.headers.get('mcp-session-id')!;

      // Subsequent tools/call resolving same path WITHOUT trailing slash does NOT trigger a false conflict
      forcePath = wsA;
      const okCall = await handler.handle(postJsonRpc(
        'http://127.0.0.1/mcp',
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'workspace_echo', arguments: { note: 'norm' } } },
        { 'Mcp-Session-Id': sid, 'MCP-Protocol-Version': '2025-03-26' },
      ));
      expect(okCall.status).toBe(200);
      expect(recorded.execute).toHaveLength(1);
      expect(recorded.execute[0]?.workspaceRoot).toBe(wsA);

      // Pinned batch attempting mutation is rejected with HTTP 400 and -32602
      const mutateBatch = await handler.handle(postJsonRpc(
        'http://127.0.0.1/mcp',
        [{ jsonrpc: '2.0', id: 3, method: 'ping' }],
        { 'Mcp-Session-Id': sid, 'MCP-Protocol-Version': '2025-03-26', 'X-Workspace-Override': wsB },
      ));
      expect(mutateBatch.status).toBe(400);
      const mutateBatchJson = (await mutateBatch.json()) as { error?: { code?: number } };
      expect(mutateBatchJson.error?.code).toBe(MCP_ERROR_CODES.INVALID_PARAMS);

      // Thrown error from resolver fails closed and redacts secret values
      shouldThrow = true;
      const errCall = await handler.handle(postJsonRpc(
        'http://127.0.0.1/mcp',
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'workspace_echo', arguments: { note: 'boom' } } },
        { 'Mcp-Session-Id': sid, 'MCP-Protocol-Version': '2025-03-26' },
      ));
      expect(errCall.status).toBe(500);
      const errJson = (await errCall.json()) as { error?: { code?: number; message?: string } };
      expect(errJson.error?.code).toBe(MCP_ERROR_CODES.INTERNAL_ERROR);
      expect(errJson.error?.message).not.toContain(secretToken);
      expect(recorded.execute).toHaveLength(1);

      handler.close();
    } finally {
      rmSync(wsA, { recursive: true, force: true });
      rmSync(wsB, { recursive: true, force: true });
    }
  });
});
