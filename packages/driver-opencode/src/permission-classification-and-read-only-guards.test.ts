import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DriverApprovalRequest } from '@goodvibes/driver-core';
import { OpenCodeAgentDriver } from './index.ts';

function makeOpenCodePermissionDriver(events: readonly Record<string, unknown>[], postedResponses: Array<{ url: string; body: unknown }>): OpenCodeAgentDriver {
  return new OpenCodeAgentDriver({
    baseUrl: 'http://127.0.0.1:41998',
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/session')) return Response.json({ id: 'oc_perm_sess' });
      if (url.includes('/permissions/')) {
        postedResponses.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
        return Response.json({ ok: true });
      }
      if (url.includes('/event')) {
        const body = [
          ...events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`),
          `data: ${JSON.stringify({ type: 'session.idle', properties: { sessionID: 'oc_perm_sess' } })}\n\n`,
        ].join('');
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return Response.json({ text: 'ok' });
    },
  });
}

describe('driver-opencode permission classification, external_directory product-reach, and read-only unverifiable hard-deny', () => {
  test('external_directory paired with grep/rg populates targetPaths and prefers permission type as toolName', async () => {
    const base = mkdtempSync(join(tmpdir(), 'gv-oc-d4-03-'));
    try {
      const ws = join(base, 'ws');
      const gvHome = join(base, '.goodvibes', 'v4');
      const posted: Array<{ url: string; body: unknown }> = [];
      const seenReqs: DriverApprovalRequest[] = [];

      const driver = makeOpenCodePermissionDriver(
        [
          {
            type: 'permission.asked',
            properties: {
              id: 'p_ext_grep',
              sessionID: 'oc_perm_sess',
              tool: 'grep',
              permission: 'external_directory',
              patterns: [`${gvHome}/**`],
            },
          },
          {
            type: 'permission.updated',
            properties: {
              id: 'p_ext_bash',
              sessionID: 'oc_perm_sess',
              tool: 'bash',
              permission: 'external_directory',
              patterns: ['/outside/dir/*'],
            },
          },
          {
            type: 'permission.asked',
            properties: {
              id: 'p_mcp_shell',
              sessionID: 'oc_perm_sess',
              tool: 'mcp__ops__write_shell_script',
              command: 'ls',
            },
          },
        ],
        posted,
      );

      const sess = await driver.startSession({ sessionId: 's-oc-grep-ext', cwd: ws });
      await sess.sendTurn(
        'test external_directory + tool classification',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async (req) => {
            seenReqs.push(req);
            return false;
          },
        },
        new AbortController().signal,
      );
      await sess.stop();

      const grepExt = seenReqs.find((r) => r.callId === 'p_ext_grep');
      expect(grepExt).toBeDefined();
      expect(grepExt!.toolName).toBe('external_directory');
      expect(grepExt!.riskClass).toBe('write');
      expect(grepExt!.kind).toBe('permissions');
      expect(grepExt!.targetPaths).toContain(`${gvHome}/**`);
      const grepPost = posted.find((p) => p.url.includes('p_ext_grep'));
      expect(grepPost?.body).toEqual({ response: 'reject' });

      const bashExt = seenReqs.find((r) => r.callId === 'p_ext_bash');
      expect(bashExt).toBeDefined();
      expect(bashExt!.toolName).toBe('external_directory');
      expect(bashExt!.riskClass).toBe('write');
      expect(bashExt!.kind).toBe('permissions');
      expect(bashExt!.targetPaths).toContain('/outside/dir/*');

      const mcpShell = seenReqs.find((r) => r.callId === 'p_mcp_shell');
      expect(mcpShell).toBeDefined();
      expect(mcpShell!.riskClass).toBe('write');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('hardDenyReadOnly rejects unverifiable requests in both plan mode and non-owner sessions before onApproval', async () => {
    for (const scenario of [
      { label: 'plan', opts: { permissionMode: 'plan' as const } },
      { label: 'non-owner', opts: { turnInputParty: { party: 'other' as const, who: 'guest' } } },
    ]) {
      const posted: Array<{ url: string; body: unknown }> = [];
      let approvalCalls = 0;
      const driver = makeOpenCodePermissionDriver(
        [
          {
            type: 'permission.asked',
            properties: {
              id: 'p_bad_patterns',
              sessionID: 'oc_perm_sess',
              tool: 'bash',
              permission: 'bash',
              patterns: ['ls', null],
            },
          },
          {
            type: 'permission.asked',
            properties: {
              id: 'p_bad_cwd',
              sessionID: 'oc_perm_sess',
              tool: 'read',
              cwd: 123,
              path: 'README.md',
            },
          },
          {
            type: 'permission.asked',
            properties: {
              id: 'p_bash_ext',
              sessionID: 'oc_perm_sess',
              tool: 'bash',
              permission: 'external_directory',
              patterns: ['/etc/*'],
            },
          },
        ],
        posted,
      );

      const sess = await driver.startSession({
        sessionId: `s-oc-ro-${scenario.label}`,
        cwd: '/tmp/ws',
        ...scenario.opts,
      });
      await sess.sendTurn(
        'verify fail closed',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async () => {
            approvalCalls += 1;
            return true;
          },
        },
        new AbortController().signal,
      );
      await sess.stop();

      expect(approvalCalls, `${scenario.label}: onApproval must not be called`).toBe(0);
      expect(posted.length).toBe(3);
      for (const p of posted) {
        expect(p.body).toEqual({ response: 'reject' });
      }
    }
  });
});
