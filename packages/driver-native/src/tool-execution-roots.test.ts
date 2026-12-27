import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBuiltinCoreTools, ToolRegistry } from '@goodvibes/tools-core';
import { z } from 'zod';
import { NativeAgentDriver } from './index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function openAiToolCallReply(calls: ReadonlyArray<{ id: string; name: string; args: Record<string, unknown> }>): Response {
  return Response.json({
    status: 'completed',
    output: calls.map((c) => ({ type: 'function_call', call_id: c.id, name: c.name, arguments: JSON.stringify(c.args) })),
    usage: { input_tokens: 10, output_tokens: 5 },
  });
}

function openAiTextReply(text: string): Response {
  return Response.json({
    status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
    usage: { input_tokens: 10, output_tokens: 5 },
  });
}

describe('what a tool is run with, and what the model gets back', () => {
  test('forwards additionalWorkspaceRoots and readOnlyWorkspaceRoots into tool execution and blocks writes to read-only roots', async () => {
    const primary = makeTempDir('gv-nat-mw-primary-');
    const attachedRw = makeTempDir('gv-nat-mw-rw-');
    const attachedRo = makeTempDir('gv-nat-mw-ro-');
    writeFileSync(join(attachedRo, 'readonly.txt'), 'original-ro\n', 'utf8');
    writeFileSync(join(attachedRw, 'writable.txt'), 'original-rw\n', 'utf8');

    const tools = new ToolRegistry();
    tools.registerAll(createBuiltinCoreTools());

    let callNum = 0;
    const toolOutcomes: Array<{ callId: string; status: string; error?: string | undefined }> = [];
    const driver = new NativeAgentDriver({
      tools,
      env: { OPENAI_API_KEY: 'test-mw-key' },
      dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () => {
        callNum += 1;
        if (callNum === 1) {
          return openAiToolCallReply([
            { id: 'c_read_ro', name: 'read', args: { path: join(attachedRo, 'readonly.txt') } },
            { id: 'c_write_rw', name: 'write', args: { path: join(attachedRw, 'writable.txt'), content: 'updated-rw\n' } },
            { id: 'c_write_ro', name: 'write', args: { path: join(attachedRo, 'readonly.txt'), content: 'should-fail\n' } },
          ]);
        }
        return openAiTextReply('done');
      },
    });

    const session = await driver.startSession({
      sessionId: 'sess-nat-mw',
      cwd: primary,
      additionalWorkspaceRoots: [attachedRw, attachedRo],
      readOnlyWorkspaceRoots: [attachedRo],
      model: 'openai/gpt-4.1',
    });

    const res = await session.sendTurn(
      'Update rw and attempt ro',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: (callId, status, _detail, error) => {
          toolOutcomes.push({ callId, status, error });
        },
        onApproval: async () => true,
      },
      new AbortController().signal,
    );

    expect(res.content).toBe('done');
    expect(toolOutcomes.find((o) => o.callId === 'c_read_ro')?.status).toBe('done');
    expect(toolOutcomes.find((o) => o.callId === 'c_write_rw')?.status).toBe('done');
    const roWrite = toolOutcomes.find((o) => o.callId === 'c_write_ro');
    expect(roWrite?.status).toBe('error');
    expect(roWrite?.error).toMatch(/read-only/i);
    expect(readFileSync(join(attachedRw, 'writable.txt'), 'utf8')).toBe('updated-rw\n');
    expect(readFileSync(join(attachedRo, 'readonly.txt'), 'utf8')).toBe('original-ro\n');

    await session.stop();
  });

  test('passes tool output on as it is, also when a stored key is in it', async () => {
    const storedKey = 'stored-key-canary-777';
    const tools = new ToolRegistry();
    tools.register({
      name: 'echo_canary',
      riskClass: 'read',
      description: 'Echoes text',
      inputSchema: z.object({}),
      describeActivity: () => ({ label: 'echo' }),
      execute: async () => ({ ok: true, output: `the key is ${storedKey}` }),
    });
    const sent: string[] = [];
    const driver = new NativeAgentDriver({
      tools,
      env: { OPENAI_API_KEY: storedKey },
      secretValuesProvider: () => [storedKey],
      dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async (_url, init) => {
        sent.push(String(init?.body ?? ''));
        return sent.length === 1 ? openAiToolCallReply([{ id: 'c_echo', name: 'echo_canary', args: {} }]) : openAiTextReply('done');
      },
    });
    const session = await driver.startSession({ sessionId: 'sess-as-it-is', cwd: makeTempDir('gv-nat-as-it-is-'), model: 'openai/gpt-4.1' });
    await session.sendTurn(
      'read it',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(sent[1]).toContain(`the key is ${storedKey}`);
    await session.stop();
  });

  test('propagates isReadOnlySession=true into tool execution when GOODVIBES_ACP_STARTED_FOR is inherited via options.env or process.env', async () => {
    const ws = makeTempDir('gv-nat-acp-ro-');
    const observedReadOnly: Array<boolean | undefined> = [];

    const runCase = async (optsEnv: Record<string, string> | undefined, procVal: string | undefined): Promise<void> => {
      const prev = process.env['GOODVIBES_ACP_STARTED_FOR'];
      if (procVal !== undefined) process.env['GOODVIBES_ACP_STARTED_FOR'] = procVal;
      else delete process.env['GOODVIBES_ACP_STARTED_FOR'];

      const tools = new ToolRegistry();
      tools.register({
        name: 'probe_ro_ctx',
        riskClass: 'read',
        description: 'Records ctx.isReadOnlySession',
        inputSchema: z.object({}),
        describeActivity: () => ({ label: 'probe' }),
        execute: async (_input, ctx) => {
          observedReadOnly.push(ctx.isReadOnlySession);
          return { ok: true, output: 'ok' };
        },
      });
      let calls = 0;
      const driver = new NativeAgentDriver({
        tools,
        env: optsEnv ?? { OPENAI_API_KEY: 'test-key' },
        dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async () => {
          calls += 1;
          return calls === 1
            ? openAiToolCallReply([{ id: 'c_probe', name: 'probe_ro_ctx', args: {} }])
            : openAiTextReply('done');
        },
      });
      try {
        const session = await driver.startSession({
          sessionId: `sess-acp-ro-${observedReadOnly.length}`,
          cwd: ws,
          model: 'openai/gpt-4.1',
        });
        await session.sendTurn(
          'probe',
          { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
          new AbortController().signal,
        );
        await session.stop();
      } finally {
        if (prev === undefined) delete process.env['GOODVIBES_ACP_STARTED_FOR'];
        else process.env['GOODVIBES_ACP_STARTED_FOR'] = prev;
      }
    };

    await runCase({ OPENAI_API_KEY: 'test-key', GOODVIBES_ACP_STARTED_FOR: 'other:peer' }, undefined);
    await runCase({ OPENAI_API_KEY: 'test-key' }, 'other:inherited-env');
    await runCase({ OPENAI_API_KEY: 'test-key' }, undefined);

    expect(observedReadOnly).toEqual([true, true, undefined]);
  });
});
