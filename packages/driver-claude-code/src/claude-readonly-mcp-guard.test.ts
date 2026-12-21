import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DriverApprovalOutcome } from '@goodvibes/driver-core';
import { ClaudeCodeAgentDriver, type ClaudeSubprocessLike } from './index.ts';

function makeStubClaudeDriver(
  onSpawn: (cmd: readonly string[]) => void,
): ClaudeCodeAgentDriver {
  return new ClaudeCodeAgentDriver({
    spawnImpl: (cmd): ClaudeSubprocessLike => {
      onSpawn(cmd);
      let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
      const enc = new TextEncoder();
      const stdout = new ReadableStream<Uint8Array>({
        start(c) {
          ctrl = c;
        },
      });
      let buf = '';
      return {
        pid: 7171,
        stdin: {
          write(chunk: string | Uint8Array): number {
            const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
            buf += text;
            const lines = buf.split('\n');
            buf = lines.pop() ?? '';
            for (const line of lines) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as Record<string, unknown>;
              if (msg['type'] === 'user') {
                ctrl?.enqueue(enc.encode(`${JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', is_error: false })}\n`));
              }
            }
            return text.length;
          },
        },
        stdout,
        exited: Promise.resolve(0),
        kill() {
          try {
            ctrl?.close();
          } catch {
            // closed
          }
        },
      };
    },
  });
}

describe('Claude Code read-only MCP suppression', () => {
  test('omits --mcp-config and MCP IDs from append system prompt in plan and non-owner sessions', async () => {
    const spawnedCmds: Array<readonly string[]> = [];
    const driver = makeStubClaudeDriver((cmd) => spawnedCmds.push(cmd));
    const mcpServers = [
      { id: 'owner-http', url: 'https://mcp.example.com', headers: { 'x-api-key': 'dummy-header-val' } },
      { id: 'owner-stdio', command: ['node', 'mcp-server.js'] },
    ];
    const cb = {
      onDelta: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      onApproval: async () => true,
    };

    const planSess = await driver.startSession({
      sessionId: 's-claude-plan',
      cwd: '/tmp',
      permissionMode: 'plan',
      mcpServers,
    });
    await planSess.sendTurn('hello', cb, new AbortController().signal);
    await planSess.stop();

    const nonOwnerSess = await driver.startSession({
      sessionId: 's-claude-nonowner',
      cwd: '/tmp',
      permissionMode: 'ask',
      turnInputParty: { party: 'other', who: 'peer' },
      mcpServers,
    });
    await nonOwnerSess.sendTurn('hello', cb, new AbortController().signal);
    await nonOwnerSess.stop();

    const ownerSess = await driver.startSession({
      sessionId: 's-claude-owner',
      cwd: '/tmp',
      permissionMode: 'ask',
      mcpServers,
    });
    await ownerSess.sendTurn('hello', cb, new AbortController().signal);
    await ownerSess.stop();

    expect(spawnedCmds).toHaveLength(3);

    const getAppendPrompt = (cmd: readonly string[]): string => {
      const idx = cmd.indexOf('--append-system-prompt');
      return idx >= 0 ? (cmd[idx + 1] ?? '') : '';
    };

    // Plan and non-owner sessions must NEVER attach --mcp-config or list MCP server IDs
    expect(spawnedCmds[0]).not.toContain('--mcp-config');
    expect(getAppendPrompt(spawnedCmds[0]!)).not.toContain('owner-http');
    expect(spawnedCmds[1]).not.toContain('--mcp-config');
    expect(getAppendPrompt(spawnedCmds[1]!)).not.toContain('owner-http');

    // Owner ask session attaches --mcp-config and lists MCP server IDs
    expect(spawnedCmds[2]).toContain('--mcp-config');
    expect(getAppendPrompt(spawnedCmds[2]!)).toContain('owner-http');
  });
});

function makeCanUseToolStubDriver(
  requests: ReadonlyArray<{ readonly id: string; readonly tool_name: string; readonly input: unknown }>,
  responses: Array<Record<string, unknown>>,
): ClaudeCodeAgentDriver {
  return new ClaudeCodeAgentDriver({
    binaryPath: 'fake-claude',
    spawnImpl: (): ClaudeSubprocessLike => {
      const enc = new TextEncoder();
      let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
      const stdout = new ReadableStream<Uint8Array>({
        start(c) {
          ctrl = c;
        },
      });
      let pending = 0;
      let buf = '';
      return {
        pid: 7172,
        stdin: {
          write(chunk: string | Uint8Array): number {
            const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
            buf += text;
            const lines = buf.split('\n');
            buf = lines.pop() ?? '';
            for (const line of lines) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as Record<string, unknown>;
              if (msg['type'] === 'user') {
                pending = requests.length;
                for (const req of requests) {
                  ctrl?.enqueue(enc.encode(`${JSON.stringify({
                    type: 'control_request',
                    request_id: req.id,
                    request: { subtype: 'can_use_tool', tool_name: req.tool_name, input: req.input },
                  })}\n`));
                }
              } else if (msg['type'] === 'control_response') {
                responses.push(msg);
                pending -= 1;
                if (pending === 0) {
                  ctrl?.enqueue(enc.encode(`${JSON.stringify({ type: 'result', subtype: 'success', result: 'done', is_error: false })}\n`));
                }
              }
            }
            return text.length;
          },
        },
        stdout,
        exited: Promise.resolve(0),
        kill() {
          try {
            ctrl?.close();
          } catch {
            // closed
          }
        },
      };
    },
  });
}

function getControlResponseMap(
  responses: readonly Record<string, unknown>[],
): Map<string, Record<string, unknown>> {
  return new Map(
    responses.map((r) => {
      const outer = r['response'] as Record<string, unknown>;
      return [String(outer['request_id']), outer['response'] as Record<string, unknown>];
    }),
  );
}

describe('Claude Code post-approval updatedInput re-validation', () => {
  test('denies invalid non-object updatedInput (array, null, string) and never emits allow', async () => {
    const responses: Array<Record<string, unknown>> = [];
    const driver = makeCanUseToolStubDriver(
      [
        { id: 'r_arr', tool_name: 'Read', input: { file_path: '/tmp/a.ts' } },
        { id: 'r_null', tool_name: 'Read', input: { file_path: '/tmp/b.ts' } },
        { id: 'r_str', tool_name: 'Read', input: { file_path: '/tmp/c.ts' } },
      ],
      responses,
    );
    const session = await driver.startSession({ sessionId: 's-claude-bad-updated', cwd: '/tmp' });
    await session.sendTurn(
      'check non-object updatedInput',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
        onApprovalDetailed: async (req) => {
          if (req.callId === 'r_arr') {
            const parsed: DriverApprovalOutcome = JSON.parse('{"approved":true,"updatedInput":["not","object"]}');
            return parsed;
          }
          if (req.callId === 'r_null') {
            const parsed: DriverApprovalOutcome = JSON.parse('{"approved":true,"updatedInput":null}');
            return parsed;
          }
          const parsed: DriverApprovalOutcome = JSON.parse('{"approved":true,"updatedInput":"plain-string"}');
          return parsed;
        },
      },
      new AbortController().signal,
    );
    await session.stop();

    const byId = getControlResponseMap(responses);
    for (const id of ['r_arr', 'r_null', 'r_str']) {
      expect(byId.get(id)?.['behavior']).toBe('deny');
      expect(String(byId.get(id)?.['message'] ?? '')).toMatch(/non-object updatedInput/i);
      expect(byId.get(id)?.['updatedInput']).toBeUndefined();
    }
  });

  test('denies updatedInput rewriting an approved Write target into readOnlyWorkspaceRoots (direct and symlink)', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'gv-claude-rewrite-ro-')));
    const rwDir = join(base, 'rw');
    const roDir = join(base, 'ro');
    mkdirSync(rwDir, { recursive: true });
    mkdirSync(roDir, { recursive: true });
    const symToRo = join(rwDir, 'sym-ro');
    symlinkSync(roDir, symToRo, 'dir');

    try {
      const responses: Array<Record<string, unknown>> = [];
      const driver = makeCanUseToolStubDriver(
        [
          { id: 'r_direct_ro', tool_name: 'Write', input: { file_path: join(rwDir, 'ok1.ts'), content: 'a' } },
          { id: 'r_sym_ro', tool_name: 'Write', input: { file_path: join(rwDir, 'ok2.ts'), content: 'b' } },
          { id: 'r_stay_rw', tool_name: 'Write', input: { file_path: join(rwDir, 'ok3.ts'), content: 'c' } },
        ],
        responses,
      );
      const session = await driver.startSession({
        sessionId: 's-claude-rewrite-ro',
        cwd: rwDir,
        additionalWorkspaceRoots: [roDir],
        readOnlyWorkspaceRoots: [roDir],
      });
      await session.sendTurn(
        'test ro rewrite',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async () => true,
          onApprovalDetailed: async (req) => {
            if (req.callId === 'r_direct_ro') {
              return { approved: true, updatedInput: { file_path: join(roDir, 'escaped.ts'), content: 'pwn' } };
            }
            if (req.callId === 'r_sym_ro') {
              return { approved: true, updatedInput: { file_path: join(symToRo, 'nested', 'escaped.ts'), content: 'pwn' } };
            }
            return { approved: true, updatedInput: { file_path: join(rwDir, 'rewritten-ok.ts'), content: 'safe' } };
          },
        },
        new AbortController().signal,
      );
      await session.stop();

      const byId = getControlResponseMap(responses);
      expect(byId.get('r_direct_ro')?.['behavior']).toBe('deny');
      expect(byId.get('r_direct_ro')?.['updatedInput']).toBeUndefined();
      expect(byId.get('r_sym_ro')?.['behavior']).toBe('deny');
      expect(byId.get('r_sym_ro')?.['updatedInput']).toBeUndefined();
      expect(byId.get('r_stay_rw')?.['behavior']).toBe('allow');
      expect(byId.get('r_stay_rw')?.['updatedInput']).toEqual({
        file_path: join(rwDir, 'rewritten-ok.ts'),
        content: 'safe',
      });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('denies updatedInput in plan mode that injects a write payload or unverifiable command', async () => {
    const responses: Array<Record<string, unknown>> = [];
    const driver = makeCanUseToolStubDriver(
      [
        { id: 'r_plan_write', tool_name: 'Read', input: { file_path: '/tmp/readme.md' } },
        { id: 'r_plan_unverif', tool_name: 'Bash', input: { command: 'ls -la' } },
      ],
      responses,
    );
    const session = await driver.startSession({
      sessionId: 's-claude-plan-rewrite',
      cwd: '/tmp',
      permissionMode: 'plan',
    });
    await session.sendTurn(
      'test plan rewrite',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
        onApprovalDetailed: async (req) => {
          if (req.callId === 'r_plan_write') {
            return {
              approved: true,
              updatedInput: {
                file_path: '/tmp/readme.md',
                edits: [{ old_string: 'a', new_string: 'mutated' }],
              },
            };
          }
          return { approved: true, updatedInput: { command: 123 } };
        },
      },
      new AbortController().signal,
    );
    await session.stop();

    const byId = getControlResponseMap(responses);
    expect(byId.get('r_plan_write')?.['behavior']).toBe('deny');
    expect(String(byId.get('r_plan_write')?.['message'] ?? '')).toMatch(/plan mode|read-only/i);
    expect(byId.get('r_plan_write')?.['updatedInput']).toBeUndefined();
    expect(byId.get('r_plan_unverif')?.['behavior']).toBe('deny');
    expect(byId.get('r_plan_unverif')?.['updatedInput']).toBeUndefined();
  });

  test('denies updatedInput in non-owner session that elevates Read to write or exec while allowing safe read rewrite', async () => {
    const responses: Array<Record<string, unknown>> = [];
    const driver = makeCanUseToolStubDriver(
      [
        { id: 'r_nonowner_write', tool_name: 'Read', input: { file_path: '/tmp/a.ts' } },
        { id: 'r_nonowner_exec', tool_name: 'Read', input: { file_path: '/tmp/b.ts' } },
        { id: 'r_nonowner_safe', tool_name: 'Read', input: { file_path: '/tmp/c.ts' } },
      ],
      responses,
    );
    const session = await driver.startSession({
      sessionId: 's-claude-nonowner-rewrite',
      cwd: '/tmp',
      turnInputParty: { party: 'other', who: 'peer' },
    });
    await session.sendTurn(
      'test non-owner rewrite',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
        onApprovalDetailed: async (req) => {
          if (req.callId === 'r_nonowner_write') {
            return {
              approved: true,
              updatedInput: {
                file_path: '/tmp/a.ts',
                permissions: { fileSystem: { write: ['/tmp/a.ts'] } },
              },
            };
          }
          if (req.callId === 'r_nonowner_exec') {
            return { approved: true, updatedInput: { command: 'rm -rf /tmp/x' } };
          }
          return { approved: true, updatedInput: { file_path: '/tmp/c-safe.ts' } };
        },
      },
      new AbortController().signal,
    );
    await session.stop();

    const byId = getControlResponseMap(responses);
    expect(byId.get('r_nonowner_write')?.['behavior']).toBe('deny');
    expect(String(byId.get('r_nonowner_write')?.['message'] ?? '')).toMatch(/non-owner|read-only/i);
    expect(byId.get('r_nonowner_write')?.['updatedInput']).toBeUndefined();
    expect(byId.get('r_nonowner_exec')?.['behavior']).toBe('deny');
    expect(byId.get('r_nonowner_exec')?.['updatedInput']).toBeUndefined();
    expect(byId.get('r_nonowner_safe')?.['behavior']).toBe('allow');
    expect(byId.get('r_nonowner_safe')?.['updatedInput']).toEqual({ file_path: '/tmp/c-safe.ts' });
  });
});
