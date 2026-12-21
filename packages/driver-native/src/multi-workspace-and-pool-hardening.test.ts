import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBuiltinCoreTools, ToolRegistry } from '@goodvibes/tools-core';
import { CredentialPoolManager, type CredentialPoolSecretStore } from './credential-pool.ts';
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

function createMemorySecretStore(): CredentialPoolSecretStore {
  const map = new Map<string, string>();
  return {
    get: (k) => map.get(k),
    set: (k, v) => { map.set(k, v); },
    delete: (k) => map.delete(k),
    listKeys: () => [...map.keys()],
  };
}

function openAiToolCallReply(calls: ReadonlyArray<{ id: string; name: string; args: Record<string, unknown> }>): Response {
  return Response.json({
    id: 'chatcmpl_tc',
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: '',
        tool_calls: calls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        })),
      },
      finish_reason: 'tool_calls',
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  });
}

function openAiTextReply(text: string): Response {
  return Response.json({
    id: 'chatcmpl_txt',
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  });
}

describe('NativeAgentDriver multi-workspace forwarding & credential pool hardening', () => {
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

  test('redacts pool-only secrets in tool output and rotates pool slots on fallback model 429 before failing over', async () => {
    const ws = makeTempDir('gv-nat-pool-rot-');
    const pool = new CredentialPoolManager({ secretStore: createMemorySecretStore() });
    const openaiPrimarySecret = 'pool-openai-primary-canary-777';
    const anthropicSlot1Secret = 'pool-anth-slot1-canary-888';
    const anthropicSlot2Secret = 'pool-anth-slot2-canary-999';

    pool.addSlot({ providerId: 'openai', slotId: 'oa1', secretValue: openaiPrimarySecret, priority: 1 });
    pool.addSlot({ providerId: 'anthropic', slotId: 'an1', secretValue: anthropicSlot1Secret, priority: 1 });
    pool.addSlot({ providerId: 'anthropic', slotId: 'an2', secretValue: anthropicSlot2Secret, priority: 2 });

    const tools = new ToolRegistry();
    const echoTool = {
      name: 'echo_canary',
      riskClass: 'read' as const,
      description: 'Echoes text',
      inputSchema: (await import('zod')).z.object({}),
      describeActivity: () => ({ label: 'echo' }),
      execute: async () => ({
        ok: true,
        output: `leaked ${anthropicSlot2Secret} and ${openaiPrimarySecret}`,
      }),
    };
    tools.register(echoTool);

    const seenAnthropicKeys: string[] = [];
    let anthropicCalls = 0;

    const driver = new NativeAgentDriver({
      tools,
      credentialPool: pool,
      maxRetries: 0,
      fallbackModels: ['anthropic/claude-sonnet-4-6'],
      fetchImpl: async (url, init) => {
        const u = String(url);
        const hdrs = new Headers(init?.headers);
        if (u.includes('openai')) {
          return new Response(`Primary rejected ${openaiPrimarySecret}`, { status: 500 });
        }
        const key = hdrs.get('x-api-key') ?? '';
        seenAnthropicKeys.push(key);
        anthropicCalls += 1;
        if (anthropicCalls === 1) {
          // First fallback slot hits 429 -> MUST rotate to an2 before abandoning anthropic fallback!
          return new Response(`Rate limited ${key}`, { status: 429 });
        }
        if (anthropicCalls === 2) {
          // Return tool call to verify tool output redacts pool-only secrets
          return Response.json({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu_1', name: 'echo_canary', input: {} }],
            stop_reason: 'tool_use',
            usage: { input_tokens: 10, output_tokens: 5 },
          });
        }
        // Final turn sees tool result message — assert it was redacted!
        const bodyText = String(init?.body ?? '');
        expect(bodyText).not.toContain(anthropicSlot2Secret);
        expect(bodyText).not.toContain(openaiPrimarySecret);
        return Response.json({
          id: 'msg_2',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'fallback-pool-rotated-ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 5 },
        });
      },
    });

    const session = await driver.startSession({
      sessionId: 'sess-fb-pool',
      cwd: ws,
      model: 'openai/gpt-4.1',
    });

    const res = await session.sendTurn(
      'trigger fallback rotation',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );

    expect(res.content).toBe('fallback-pool-rotated-ok');
    expect(seenAnthropicKeys).toEqual([anthropicSlot1Secret, anthropicSlot2Secret, anthropicSlot2Secret]);

    await session.stop();
  });

  test('PromptCacheWarmer.ping rotates credential pool slots ONLY on 401/403/429 and NOT on 400/500/529', async () => {
    const ws = makeTempDir('gv-nat-warm-rot-');
    const pool = new CredentialPoolManager({ secretStore: createMemorySecretStore() });
    const slot1Secret = ['warm', 'anth', 'slot1', 'fixture', '111'].join('-');
    const slot2Secret = ['warm', 'anth', 'slot2', 'fixture', '222'].join('-');
    pool.addSlot({ providerId: 'anthropic', slotId: 'an1', secretValue: slot1Secret, priority: 1 });
    pool.addSlot({ providerId: 'anthropic', slotId: 'an2', secretValue: slot2Secret, priority: 2 });

    const tools = new ToolRegistry();
    let callIdx = 0;
    const warmStatuses = [400, 500, 529, 429];
    const seenKeys: string[] = [];

    const driver = new NativeAgentDriver({
      tools,
      credentialPool: pool,
      maxRetries: 0,
      promptCacheWarming: { enabled: true, intervalMinutes: 5, maxIdleWindowMinutes: 30 },
      fetchImpl: async (_url, init) => {
        const hdrs = new Headers(init?.headers);
        seenKeys.push(hdrs.get('x-api-key') ?? '');
        callIdx += 1;
        if (callIdx === 1) {
          return Response.json({
            id: 'msg_init',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: 'ready' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 4_000, output_tokens: 10 },
          });
        }
        const status = warmStatuses[callIdx - 2] ?? 200;
        if (status >= 400) {
          return new Response(JSON.stringify({ error: { message: `HTTP ${status}` } }), { status });
        }
        return Response.json({
          id: 'msg_warm_ok',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 4_000, output_tokens: 1, cache_read_input_tokens: 3_500 },
        });
      },
    });

    const session = await driver.startSession({
      sessionId: 'sess-warm-rot',
      cwd: ws,
      model: 'anthropic/claude-sonnet-4-6',
      systemPrompt: 'x'.repeat(12_000),
    });

    try {
      await session.sendTurn(
        'seed conversation for warming',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async () => true,
        },
        new AbortController().signal,
      );

      const warmers = driver.getActiveCacheWarmers();
      expect(warmers.length).toBe(1);
      const warmer = warmers[0]!;

      // Non-rotatable errors (400, 500, 529) MUST NOT rotate or cool down slot an1
      await warmer.tick(); // 400
      expect(pool.listSlots('anthropic').find((s) => s.slotId === 'an1')?.health).toBe('healthy');
      expect(pool.resolveSlotForSession('sess-warm-rot', 'anthropic')?.slotId).toBe('an1');

      warmer.touch();
      await warmer.tick(); // 500
      expect(pool.listSlots('anthropic').find((s) => s.slotId === 'an1')?.health).toBe('healthy');
      expect(pool.resolveSlotForSession('sess-warm-rot', 'anthropic')?.slotId).toBe('an1');

      warmer.touch();
      await warmer.tick(); // 529
      expect(pool.listSlots('anthropic').find((s) => s.slotId === 'an1')?.health).toBe('healthy');
      expect(pool.resolveSlotForSession('sess-warm-rot', 'anthropic')?.slotId).toBe('an1');

      // Rotatable 429 MUST cool down an1 and rotate session affinity to an2
      warmer.touch();
      await warmer.tick(); // 429
      expect(pool.listSlots('anthropic').find((s) => s.slotId === 'an1')?.health).toBe('cooldown');
      expect(pool.resolveSlotForSession('sess-warm-rot', 'anthropic')?.slotId).toBe('an2');

      // Next warm ping uses rotated slot an2
      warmer.touch();
      await warmer.tick(); // 200
      expect(seenKeys).toEqual([
        slot1Secret, // initial turn
        slot1Secret, // 400
        slot1Secret, // 500
        slot1Secret, // 529
        slot1Secret, // 429 -> rotates to an2
        slot2Secret, // 200 on an2
      ]);
    } finally {
      await session.stop();
      driver.dispose();
    }
  });

  test('propagates isReadOnlySession=true into tool execution when GOODVIBES_ACP_STARTED_FOR is inherited via options.env or process.env', async () => {
    const ws = makeTempDir('gv-nat-acp-ro-');
    const observedReadOnly: Array<boolean | undefined> = [];
    const { z } = await import('zod');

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
