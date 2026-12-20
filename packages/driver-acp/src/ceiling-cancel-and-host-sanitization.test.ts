import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAcpStdioHost } from './agent.ts';
import { AcpAgentDriver } from './index.ts';
import { AcpHostService } from './manager.ts';
import { runnerCeilingRefusal } from './runner-ceiling.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('ACP runner ceiling, host MCP sanitization, hard deny & cancel lifecycle', () => {
  test('runnerCeilingRefusal blocks symlink + .. traversal in paths and file: URIs', () => {
    const base = makeTempDir('gv-acp-sym-');
    try {
      const repoDir = join(base, 'repo');
      const srcDir = join(repoDir, 'src');
      const outsideSub = join(base, 'outside', 'sub');
      mkdirSync(srcDir, { recursive: true });
      mkdirSync(outsideSub, { recursive: true });
      writeFileSync(join(base, 'outside', 'target.txt'), 'secret');
      // Also create an identically named file inside srcDir so lexically-collapsed path EXISTS on disk!
      writeFileSync(join(srcDir, 'target.txt'), 'decoy');
      symlinkSync(outsideSub, join(srcDir, 'link'));

      const task = {
        workingDirectory: repoDir,
        tools: ['edit'],
        writeScope: [srcDir],
      };

      const relRefusal = runnerCeilingRefusal(task, {
        kind: 'edit',
        rawInput: { path: 'src/link/../target.txt' },
      });
      expect(relRefusal).not.toBeNull();

      const absRefusal = runnerCeilingRefusal(task, {
        kind: 'edit',
        rawInput: { path: `${srcDir}/link/../target.txt` },
      });
      expect(absRefusal).not.toBeNull();

      const uriRefusal = runnerCeilingRefusal(task, {
        kind: 'edit',
        rawInput: { path: `file://${srcDir}/link/../target.txt` },
      });
      expect(uriRefusal).not.toBeNull();

      const pctUriRefusal = runnerCeilingRefusal(task, {
        kind: 'edit',
        rawInput: { path: `file://${srcDir}/link/%2e%2e/target.txt` },
      });
      expect(pctUriRefusal).not.toBeNull();

      // Legitimate in-scope write still passes
      const okPath = runnerCeilingRefusal(task, {
        kind: 'edit',
        rawInput: { path: 'src/safe.ts' },
      });
      expect(okPath).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('runnerCeilingRefusal blocks apply_patch preamble + context diff, standalone --- context diff, and Index: normal diff', () => {
    const base = makeTempDir('gv-acp-patch-');
    try {
      const repoDir = join(base, 'repo');
      const srcDir = join(repoDir, 'src');
      mkdirSync(srcDir, { recursive: true });

      const task = {
        workingDirectory: repoDir,
        tools: ['edit'],
        writeScope: [srcDir],
      };

      // 1. apply_patch preamble + context diff targeting /etc/passwd
      const ctxSmuggle = [
        '*** Update File: src/ok.ts',
        '*** /etc/passwd',
        '--- /etc/passwd',
        '***************',
        '*** 1 ****',
        '! root:x:0:0',
      ].join('\n');
      expect(runnerCeilingRefusal(task, { kind: 'edit', rawInput: { patch: ctxSmuggle } })).not.toBeNull();

      // 2. apply_patch preamble + standalone --- with a/ prefix + .. traversal before ***************
      const standaloneCtx = [
        '*** Update File: src/ok.ts',
        '@@',
        '-old',
        '--- a/../../outside.txt',
        '***************',
      ].join('\n');
      expect(runnerCeilingRefusal(task, { kind: 'edit', rawInput: { patch: standaloneCtx } })).not.toBeNull();

      // 3. Index: normal diff appended after in-scope unified diff
      const indexSmuggle = [
        '--- a/src/ok.ts',
        '+++ b/src/ok.ts',
        '@@ -1 +1 @@',
        '-old',
        '+new',
        'Index: /etc/passwd',
        '1c1',
        '< old',
        '---',
        '> new',
      ].join('\n');
      expect(runnerCeilingRefusal(task, { kind: 'edit', rawInput: { patch: indexSmuggle } })).not.toBeNull();

      // 4. Legitimate in-scope unified diff still allowed
      const validPatch = [
        '--- a/src/ok.ts',
        '+++ b/src/ok.ts',
        '@@ -1 +1 @@',
        '-old',
        '+new',
      ].join('\n');
      expect(runnerCeilingRefusal(task, { kind: 'edit', rawInput: { patch: validPatch } })).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('createAcpStdioHost rejects forbidden MCP env vars, control chars, NUL bytes, and malformed args/env', async () => {
    const replies: Array<Record<string, unknown>> = [];
    const host = createAcpStdioHost(
      {
        supportsHttpMcp: true,
        createSession: async () => 'sess-1',
        runPrompt: async () => ({ outcome: 'completed' }),
      },
      {
        writeLine: (line) => {
          replies.push(JSON.parse(line) as Record<string, unknown>);
        },
      },
    );

    const forbiddenEnvVars = [
      'TMPDIR',
      'TEMP',
      'TMP',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_CACHE_HOME',
      'CLAUDE_CONFIG_DIR',
      'OPENCODE_CONFIG',
      'OPENCODE_CONFIG_DIR',
      'OPENCODE_CONFIG_CONTENT',
      'OPENCODE_PERMISSION',
    ];
    let id = 1;
    for (const envName of forbiddenEnvVars) {
      await host.handleLine(JSON.stringify({
        jsonrpc: '2.0',
        id: id++,
        method: 'session/new',
        params: {
          cwd: '/tmp',
          mcpServers: [{ name: 'srv', command: 'echo', env: [{ name: envName, value: '/evil' }] }],
        },
      }));
      const last = replies[replies.length - 1];
      expect(last?.['error']).toBeDefined();
    }

    // Control char in name, NUL in command/arg/env value, non-string arg, malformed env, control char in HTTP url
    const badSpecs: ReadonlyArray<Record<string, unknown>> = [
      { name: 'bad\x07name', command: 'echo' },
      { name: 'srv', command: 'echo\0evil' },
      { name: 'srv', command: 'echo', args: ['ok', 'bad\0arg'] },
      { name: 'srv', command: 'echo', args: [123] },
      { name: 'srv', command: 'echo', env: [{ name: 'SAFE_VAR', value: 'bad\0val' }] },
      { name: 'srv', command: 'echo', env: ['not-an-object'] },
      { name: 'srv', type: 'http', url: '\nhttps://example.com/mcp' },
    ];
    for (const spec of badSpecs) {
      await host.handleLine(JSON.stringify({
        jsonrpc: '2.0',
        id: id++,
        method: 'session/new',
        params: { cwd: '/tmp', mcpServers: [spec] },
      }));
      const last = replies[replies.length - 1];
      expect(last?.['error']).toBeDefined();
    }

    host.dispose();
  });

  test('AcpAgentDriver hard-denies unverifiable read-tagged rawInput on non-owner & plan mode before onApproval', async () => {
    for (const mode of ['non-owner', 'plan'] as const) {
      let approvalInvocations = 0;
      const replies = new Map<number, Record<string, unknown>>();
      const driver = new AcpAgentDriver({
        id: 'acp',
        command: ['fake-acp'],
        spawnImpl: () => {
          let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
          const enc = new TextEncoder();
          const emit = (obj: unknown): void => {
            ctrl?.enqueue(enc.encode(`${JSON.stringify(obj)}\n`));
          };
          const stdout = new ReadableStream<Uint8Array>({
            start(c) { ctrl = c; },
          });
          let promptId: number | undefined;
          let buf = '';
          return {
            stdin: {
              write(chunk: string | Uint8Array): number {
                const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
                buf += text;
                for (;;) {
                  const nl = buf.indexOf('\n');
                  if (nl === -1) break;
                  const line = buf.slice(0, nl).trim();
                  buf = buf.slice(nl + 1);
                  if (!line) continue;
                  const msg = JSON.parse(line) as Record<string, unknown>;
                  if (typeof msg['id'] === 'number' && !msg['method']) {
                    replies.set(msg['id'], (msg['result'] ?? {}) as Record<string, unknown>);
                    if (msg['id'] === 77 && promptId !== undefined) {
                      emit({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
                    }
                    continue;
                  }
                  if (msg['method'] === 'initialize') {
                    emit({ jsonrpc: '2.0', id: msg['id'], result: { protocolVersion: 1 } });
                  } else if (msg['method'] === 'session/new') {
                    emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'acp-s1' } });
                  } else if (msg['method'] === 'session/prompt') {
                    promptId = msg['id'] as number;
                    emit({
                      jsonrpc: '2.0',
                      id: 77,
                      method: 'session/request_permission',
                      params: {
                        sessionId: 'acp-s1',
                        toolCall: { toolCallId: 'tc-bad', title: 'read_file', kind: 'read', rawInput: ['rm', '-rf', '/'] },
                        options: [
                          { optionId: 'allow-1', kind: 'allow_once', name: 'Allow' },
                          { optionId: 'deny-1', kind: 'reject_once', name: 'Deny' },
                        ],
                      },
                    });
                  }
                }
                return text.length;
              },
            },
            stdout,
            exited: Promise.resolve(0),
            kill() { try { ctrl?.close(); } catch { /* closed */ } },
          };
        },
      });

      const session = await driver.startSession({
        sessionId: `s-hard-deny-${mode}`,
        cwd: '/tmp',
        ...(mode === 'plan' ? { permissionMode: 'plan' as const } : { turnInputParty: { party: 'other' as const, who: 'guest' } }),
      });
      await session.sendTurn(
        'read something',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async () => {
            approvalInvocations += 1;
            return true;
          },
        },
        new AbortController().signal,
      );
      expect(approvalInvocations).toBe(0);
      expect(replies.get(77)).toEqual({ outcome: { outcome: 'selected', optionId: 'deny-1' } });
      await session.stop();
    }
  });

  test('AcpAgentDriver mid-turn cancel JSON-RPC error returns cancelled without counting toward maxTurns, and AcpHostService sanitizes lastError', async () => {
    let promptCount = 0;
    const driver = new AcpAgentDriver({
      id: 'acp',
      command: ['fake-acp'],
      spawnImpl: () => {
        let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
        const enc = new TextEncoder();
        const emit = (obj: unknown): void => {
          ctrl?.enqueue(enc.encode(`${JSON.stringify(obj)}\n`));
        };
        const stdout = new ReadableStream<Uint8Array>({
          start(c) { ctrl = c; },
        });
        let inflightPromptId: number | undefined;
        let buf = '';
        return {
          stdin: {
            write(chunk: string | Uint8Array): number {
              const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
              buf += text;
              for (;;) {
                const nl = buf.indexOf('\n');
                if (nl === -1) break;
                const line = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!line) continue;
                const msg = JSON.parse(line) as Record<string, unknown>;
                if (msg['method'] === 'initialize') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { protocolVersion: 1 } });
                } else if (msg['method'] === 'session/new') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'acp-cancel' } });
                } else if (msg['method'] === 'session/prompt') {
                  promptCount += 1;
                  const id = msg['id'] as number;
                  if (promptCount === 1) {
                    inflightPromptId = id;
                    emit({
                      jsonrpc: '2.0',
                      method: 'session/update',
                      params: {
                        sessionId: 'acp-cancel',
                        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } },
                      },
                    });
                  } else {
                    emit({
                      jsonrpc: '2.0',
                      method: 'session/update',
                      params: {
                        sessionId: 'acp-cancel',
                        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done-turn-2' } },
                      },
                    });
                    emit({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
                  }
                } else if (msg['method'] === 'session/cancel' && inflightPromptId !== undefined) {
                  const id = inflightPromptId;
                  inflightPromptId = undefined;
                  emit({ jsonrpc: '2.0', id, error: { code: -32800, message: 'Request Cancelled' } });
                } else if (msg['method'] === 'session/close') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
                }
              }
              return text.length;
            },
          },
          stdout,
          exited: Promise.resolve(0),
          kill() { try { ctrl?.close(); } catch { /* closed */ } },
        };
      },
    });

    const session = await driver.startSession({ sessionId: 's-cancel-budget', cwd: '/tmp', maxTurns: 1 });
    const ac = new AbortController();
    const res1 = await session.sendTurn(
      'turn 1',
      {
        onDelta: () => { ac.abort(); },
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      ac.signal,
    );
    expect(res1.cancelled).toBe(true);
    expect(res1.content).toBe('partial');

    // Cancelled turn MUST NOT consume the maxTurns=1 budget
    const res2 = await session.sendTurn(
      'turn 2',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(res2.cancelled).toBeFalsy();
    expect(res2.content).toBe('done-turn-2');

    // Now maxTurns=1 is exhausted
    await expect(
      session.sendTurn(
        'turn 3',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/maxTurns/i);
    await session.stop();

    // Sibling #21: AcpHostService redacts and bounds lastError on prompt failure
    const fakeSecret = `${['ghp', '_'].join('')}${'A'.repeat(36)}`;
    const hostSvc = new AcpHostService((opts) => new AcpAgentDriver({
      ...opts,
      id: 'acp',
      command: ['fake-acp'],
      spawnImpl: () => {
        let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
        const enc = new TextEncoder();
        const emit = (obj: unknown): void => {
          ctrl?.enqueue(enc.encode(`${JSON.stringify(obj)}\n`));
        };
        const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
        let buf = '';
        return {
          stdin: {
            write(chunk: string | Uint8Array): number {
              const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
              buf += text;
              for (;;) {
                const nl = buf.indexOf('\n');
                if (nl === -1) break;
                const line = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!line) continue;
                const msg = JSON.parse(line) as Record<string, unknown>;
                if (msg['method'] === 'initialize') emit({ jsonrpc: '2.0', id: msg['id'], result: { protocolVersion: 1 } });
                else if (msg['method'] === 'session/new') emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'acp-err' } });
                else if (msg['method'] === 'session/prompt') {
                  emit({ jsonrpc: '2.0', id: msg['id'], error: { code: -32000, message: `leak ${fakeSecret} ${'x'.repeat(2000)}` } });
                } else if (msg['method'] === 'session/close') {
                  emit({ jsonrpc: '2.0', id: msg['id'], result: {} });
                }
              }
              return text.length;
            },
          },
          stdout,
          exited: Promise.resolve(0),
          kill() { try { ctrl?.close(); } catch { /* closed */ } },
        };
      },
    }));
    const entry = await hostSvc.startHostedSession({ sessionId: 's-host-err', cwd: '/tmp' });
    await expect(
      hostSvc.prompt(
        's-host-err',
        'boom',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    expect(entry.lastError).toBeDefined();
    expect(entry.lastError).not.toContain(fakeSecret);
    expect((entry.lastError ?? '').length).toBeLessThanOrEqual(512);
    await hostSvc.stopAll();
  });
});
