import { describe, expect, test } from 'bun:test';
import { DEFAULT_FALLBACK_CONTEXT_WINDOW } from './catalog.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBuiltinCoreTools, ToolRegistry } from '@goodvibes/tools-core';
import {
  compactConversationHistory,
  GitHubCopilotSessionManager,
  GoogleVertexAuthManager,
  listBedrockModels,
  listVertexAnthropicModels,
  NativeAgentDriver,
  pollCopilotDeviceAuth,
  pollDeviceCodeOAuth,
  ProviderHealthTracker,
  ProviderHttpError,
  startCopilotDeviceAuth,
  startDeviceCodeOAuth,
  type FetchLike,
  type NativeProviderEndpoint,
} from './index.ts';
import { resolveModelPricing } from './catalog.ts';
import { getCacheCapability } from './prompt-cache.ts';

describe('driver-native', () => {
  test('streams SSE deltas, executes gated tool calls, and supports rollback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-native-'));
    try {
      writeFileSync(join(root, 'hello.txt'), 'world-from-file\n', 'utf8');
      const tools = new ToolRegistry();
      tools.registerAll(createBuiltinCoreTools());

      let callNum = 0;
      const seenModels: unknown[] = [];
      const fakeFetch: FetchLike = async (_url, init) => {
        callNum += 1;
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        seenModels.push(parsed['model']);
        const encoder = new TextEncoder();
        if (callNum === 1) {
          const sse = [
            `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc-1', function: { name: 'read', arguments: '{"path":"hello.txt"}' } }] } }] })}\n\n`,
            `data: ${JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`,
            'data: [DONE]\n\n',
          ].join('');
          return new Response(new ReadableStream({
            start(c) { c.enqueue(encoder.encode(sse)); c.close(); },
          }), { headers: { 'content-type': 'text/event-stream' } });
        }
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'Read ' } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'world-from-file!' } }] })}\n\n`,
          `data: ${JSON.stringify({ usage: { prompt_tokens: 20, completion_tokens: 8 } })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(new ReadableStream({
          start(c) { c.enqueue(encoder.encode(sse)); c.close(); },
        }), { headers: { 'content-type': 'text/event-stream' } });
      };

      const driver = new NativeAgentDriver({
        tools,
        fetchImpl: fakeFetch,
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'http://127.0.0.1:9999/v1', apiKey: 'test-key' }),
      });
      const session = await driver.startSession({ sessionId: 's1', cwd: root, model: 'openai/gpt-4.1' });

      const deltas: string[] = [];
      const toolLabels: string[] = [];
      const approvalTools: string[] = [];
      const res = await session.sendTurn(
        'Read hello.txt',
        {
          onDelta: (d) => deltas.push(d),
          onToolCall: (t) => toolLabels.push(t.label),
          onToolResult: () => {},
          onApproval: async (req) => {
            approvalTools.push(req.toolName);
            return true;
          },
        },
        new AbortController().signal,
      );

      expect(seenModels).toEqual(['gpt-4.1', 'gpt-4.1']);
      expect(deltas.join('')).toBe('Read world-from-file!');
      expect(res.content).toBe('Read world-from-file!');
      expect(toolLabels).toEqual(['Reading hello.txt']);
      expect(approvalTools).toEqual(['read']);
      expect(await session.rollback?.(1)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('compacts older conversation turns when character budget is exceeded', () => {
    const msgs = [
      { role: 'system' as const, content: 'sys' },
      ...Array.from({ length: 10 }, (_, i) => ({
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `message-${i}-` + 'x'.repeat(200),
      })),
    ];
    const compacted = compactConversationHistory(msgs, 500);
    expect(compacted.length).toBeLessThan(msgs.length);
    expect(compacted[0]?.role).toBe('system');
    expect(compacted[1]?.role).toBe('user');
    expect(compacted[1]?.content).toContain('Earlier conversation summary');
    expect(compacted[2]?.role).toBe('assistant');
    expect(compacted.filter((m) => m.role === 'system').length).toBe(1);
  });

  test('preserves Anthropic extended thinking + signature blocks across tool-call turns and streams OpenAI Responses API', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-native-m10-'));
    try {
      writeFileSync(join(root, 'note.txt'), 'secret-free-note', 'utf8');
      const tools = new ToolRegistry();
      tools.registerAll(createBuiltinCoreTools());

      const capturedAnthropicBodies: Array<Record<string, unknown>> = [];
      let anthCall = 0;
      const anthDriver = new NativeAgentDriver({
        tools,
        dnsLookupFn: async () => [{ address: '93.184.216.34' }],
        resolveEndpoint: () => ({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-key' }),
        fetchImpl: async (_url, init) => {
          anthCall += 1;
          capturedAnthropicBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          if (anthCall === 1) {
            return new Response(
              JSON.stringify({
                content: [
                  { type: 'thinking', thinking: 'Let me inspect note.txt', signature: 'sig_abc_123' },
                  { type: 'tool_use', id: 'tu_1', name: 'read', input: { path: 'note.txt' } },
                ],
                usage: { input_tokens: 10, output_tokens: 20 },
              }),
              { headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({
              content: [{ type: 'text', text: 'Found note!' }],
              usage: { input_tokens: 30, output_tokens: 15 },
            }),
            { headers: { 'content-type': 'application/json' } },
          );
        },
      });

      const thinkingDeltas: string[] = [];
      const anthSess = await anthDriver.startSession({ sessionId: 's-anth', cwd: root, model: 'anthropic/claude-sonnet-4', reasoningEffort: 'low' });
      const anthRes = await anthSess.sendTurn(
        'Read note.txt',
        {
          onDelta: () => {},
          onThinkingDelta: (d) => thinkingDeltas.push(d),
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async () => true,
        },
        new AbortController().signal,
      );
      expect(anthRes.content).toBe('Found note!');
      expect(thinkingDeltas).toEqual(['Let me inspect note.txt']);
      // Second Anthropic call MUST preserve the signed thinking block on the prior assistant turn!
      const secondMsgs = capturedAnthropicBodies[1]?.['messages'] as Array<{ role: string; content: Array<Record<string, unknown>> }>;
      const assistantTurn = secondMsgs.find((m) => m.role === 'assistant');
      expect(assistantTurn?.content[0]).toEqual({ type: 'thinking', thinking: 'Let me inspect note.txt', signature: 'sig_abc_123' });

      // OpenAI Codex Responses API (/responses) SSE streaming
      let seenUrl = '';
      const codexDriver = new NativeAgentDriver({
        tools,
        dnsLookupFn: async () => [{ address: '93.184.216.34' }],
        resolveEndpoint: () => ({ kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key' }),
        fetchImpl: async (url) => {
          seenUrl = String(url);
          const sse = [
            `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Codex ' })}\n\n`,
            `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'works!' })}\n\n`,
            `data: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 5, output_tokens: 7 } } })}\n\n`,
          ].join('');
          return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const codexSess = await codexDriver.startSession({ sessionId: 's-codex', cwd: root, model: 'openai-codex/gpt-5-codex' });
      const codexRes = await codexSess.sendTurn(
        'hi',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(seenUrl).toBe('https://api.openai.com/v1/responses');
      expect(codexRes.content).toBe('Codex works!');
      expect(codexRes.usage?.outputTokens).toBe(7);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('NativeDriverSession rejects post-stop calls and concurrent overlapping turns without clobbering state', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-native-guards-'));
    try {
      const tools = new ToolRegistry();
      let fetchCalls = 0;
      let releaseFirstFetch!: () => void;
      const firstFetchGate = new Promise<void>((r) => {
        releaseFirstFetch = r;
      });
      let notifyFirstFetchStarted!: () => void;
      const firstFetchStarted = new Promise<void>((r) => {
        notifyFirstFetchStarted = r;
      });
      const capturedUserMessages: string[][] = [];
      const capturedFirstRoles: Array<string | undefined> = [];

      const driver = new NativeAgentDriver({
        tools,
        dnsLookupFn: async () => [{ address: '93.184.216.34' }],
        resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key' }),
        fetchImpl: async (_url, init) => {
          fetchCalls += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            messages?: Array<{ role: string; content: string }>;
          };
          capturedFirstRoles.push(body.messages?.[0]?.role);
          capturedUserMessages.push((body.messages ?? []).filter((m) => m.role === 'user').map((m) => m.content));
          if (fetchCalls === 1) {
            notifyFirstFetchStarted();
            await firstFetchGate;
            return new Response(JSON.stringify({
              choices: [{ message: { content: 'first-ok' } }],
              usage: { prompt_tokens: 4, completion_tokens: 2 },
            }), { headers: { 'content-type': 'application/json' } });
          }
          return new Response(JSON.stringify({
            choices: [{ message: { content: 'second-ok' } }],
            usage: { prompt_tokens: 6, completion_tokens: 3 },
          }), { headers: { 'content-type': 'application/json' } });
        },
      });

      const sess = await driver.startSession({
        sessionId: 's-guards',
        cwd: root,
        model: 'openai/gpt-4.1',
        systemPrompt: 'keep-system-intact',
      });
      const callbacks = {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      };

      const turn1Promise = sess.sendTurn('first prompt', callbacks, new AbortController().signal);
      await firstFetchStarted;

      // Overlapping concurrent sendTurn MUST reject immediately without fetching or mutating history
      await expect(
        sess.sendTurn('overlapping prompt', callbacks, new AbortController().signal),
      ).rejects.toThrow(/already has a turn in flight/i);
      // Mid-turn rollback MUST reject without mutating history
      await expect(sess.rollback!(1)).rejects.toThrow(/cannot roll back while a turn is in flight/i);
      expect(fetchCalls).toBe(1);

      releaseFirstFetch();
      const res1 = await turn1Promise;
      expect(res1.content).toBe('first-ok');

      // Non-finite rollback turn counts MUST throw; fractional < 1 and negative turn counts MUST be no-ops preserving system + prior history
      await expect(sess.rollback!(Number.NaN)).rejects.toThrow(/Invalid rollback turn count/);
      await expect(sess.rollback!(Number.POSITIVE_INFINITY)).rejects.toThrow(/Invalid rollback turn count/);
      expect(await sess.rollback!(0.5)).toBe(true);
      expect(await sess.rollback!(-1)).toBe(true);

      // After turn1 completes, turnInFlight is reset and history contains ONLY 'first prompt' + 'second prompt' (plus intact system prompt)
      const res2 = await sess.sendTurn('second prompt', callbacks, new AbortController().signal);
      expect(res2.content).toBe('second-ok');
      expect(fetchCalls).toBe(2);
      expect(capturedUserMessages[1]).toEqual(['first prompt', 'second prompt']);

      // Fractional > 1 rolls back floor(turns) turns without wiping system prompt or earlier turns
      expect(await sess.rollback!(1.9)).toBe(true);
      const res3 = await sess.sendTurn('third prompt', callbacks, new AbortController().signal);
      expect(res3.content).toBe('second-ok');
      expect(capturedUserMessages[2]).toEqual(['first prompt', 'third prompt']);
      expect(capturedFirstRoles).toEqual(['system', 'system', 'system']);

      // After stop(), all mutating/turn methods throw immediately without fetching
      await sess.stop();
      await expect(sess.sendTurn('after stop', callbacks, new AbortController().signal)).rejects.toThrow(/closed/i);
      await expect(sess.setModel!('openai/gpt-4.1-mini')).rejects.toThrow(/closed/i);
      await expect(sess.rollback!(1)).rejects.toThrow(/closed/i);
      await expect(sess.steer!('late steer')).rejects.toThrow(/closed/i);
      expect(() => sess.setReasoningEffort('high')).toThrow(/closed/i);
      expect(fetchCalls).toBe(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('guards prototype-key lookups in getCacheCapability and resolveModelPricing', () => {
    for (const protoKey of ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty']) {
      const cap = getCacheCapability(protoKey);
      expect(cap.type).toBe('none');
      expect(cap.maxBreakpoints).toBe(0);
      expect(cap.provider).toBe(protoKey.toLowerCase());
      expect(typeof cap).toBe('object');

      const pricing = resolveModelPricing(`custom/${protoKey}`, {
        userOverrides: {},
        providerServedPricing: {},
      });
      expect(pricing).toEqual({ status: 'unknown' });
    }
  });

  test('skips null/primitive/array SSE frames and rejects non-object non-SSE JSON with 502 across all 4 native protocols', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-native-nonobj-'));
    try {
      const tools = new ToolRegistry();
      const encoder = new TextEncoder();
      const callbacks = {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      };

      const sseStream = (frames: readonly string[]): Response => new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(encoder.encode(frames.join('')));
            c.close();
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );

      const sseCases: Array<{
        readonly label: string;
        readonly model: string;
        readonly endpoint: NativeProviderEndpoint;
        readonly frames: readonly string[];
        readonly expectedText: string;
      }> = [
        {
          label: 'openai-compatible',
          model: 'openai/gpt-4.1',
          endpoint: { kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key' },
          frames: [
            'data: null\n\n',
            'data: 123\n\n',
            'data: []\n\n',
            `data: ${JSON.stringify({ choices: [{ delta: { content: 'openai-ok' }, finish_reason: 'stop' }] })}\n\n`,
            'data: [DONE]\n\n',
          ],
          expectedText: 'openai-ok',
        },
        {
          label: 'anthropic',
          model: 'anthropic/claude-sonnet-4',
          endpoint: { kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', apiKey: 'test-key' },
          frames: [
            'data: null\n\n',
            'data: 456\n\n',
            'data: []\n\n',
            `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'anthropic-ok' } })}\n\n`,
            `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })}\n\n`,
            `data: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
          ],
          expectedText: 'anthropic-ok',
        },
        {
          label: 'openai-responses',
          model: 'openai/gpt-5',
          endpoint: { kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key' },
          frames: [
            'data: null\n\n',
            'data: 789\n\n',
            'data: []\n\n',
            `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'responses-ok' })}\n\n`,
            `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`,
          ],
          expectedText: 'responses-ok',
        },
        {
          label: 'gemini',
          model: 'google/gemini-2.5-pro',
          endpoint: { kind: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'test-key' },
          frames: [
            'data: null\n\n',
            'data: 321\n\n',
            'data: []\n\n',
            `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'gemini-ok' }] }, finishReason: 'STOP' }] })}\n\n`,
          ],
          expectedText: 'gemini-ok',
        },
      ];

      for (const tc of sseCases) {
        const driver = new NativeAgentDriver({
          tools,
          maxRetries: 0,
          dnsLookupFn: async () => [{ address: '93.184.216.34' }],
          resolveEndpoint: () => tc.endpoint,
          fetchImpl: async () => sseStream(tc.frames),
        });
        const session = await driver.startSession({ sessionId: `s-sse-${tc.label}`, cwd: root, model: tc.model });
        const res = await session.sendTurn('hello', callbacks, new AbortController().signal);
        expect(res.content).toBe(tc.expectedText);
        await session.stop();
      }

      // Non-SSE responses returning null, primitive, or invalid array MUST throw ProviderHttpError with statusCode 502
      const badBodies = ['null', '123', '[]'];
      for (const tc of sseCases) {
        for (const badBody of badBodies) {
          const driver = new NativeAgentDriver({
            tools,
            maxRetries: 0,
            dnsLookupFn: async () => [{ address: '93.184.216.34' }],
            resolveEndpoint: () => tc.endpoint,
            fetchImpl: async () => new Response(badBody, { headers: { 'content-type': 'application/json' } }),
          });
          const session = await driver.startSession({ sessionId: `s-nonsse-${tc.label}-${badBody}`, cwd: root, model: tc.model });
          let caught: unknown;
          try {
            await session.sendTurn('hello', callbacks, new AbortController().signal);
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeInstanceOf(ProviderHttpError);
          expect((caught as ProviderHttpError).statusCode).toBe(502);
          await session.stop();
        }
      }

      // Gemini non-SSE array containing null chunk MUST also reject with ProviderHttpError 502
      const geminiBadArrayDriver = new NativeAgentDriver({
        tools,
        maxRetries: 0,
        dnsLookupFn: async () => [{ address: '93.184.216.34' }],
        resolveEndpoint: () => ({ kind: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'test-key' }),
        fetchImpl: async () => new Response('[null]', { headers: { 'content-type': 'application/json' } }),
      });
      const geminiSession = await geminiBadArrayDriver.startSession({ sessionId: 's-gemini-arr-null', cwd: root, model: 'google/gemini-2.5-pro' });
      let geminiCaught: unknown;
      try {
        await geminiSession.sendTurn('hello', callbacks, new AbortController().signal);
      } catch (err) {
        geminiCaught = err;
      }
      expect(geminiCaught).toBeInstanceOf(ProviderHttpError);
      expect((geminiCaught as ProviderHttpError).statusCode).toBe(502);
      await geminiSession.stop();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('ProviderHealthTracker.readHealth returns null-prototype map and handles "__proto__" safely', () => {
    const tracker = new ProviderHealthTracker();
    const now = 1_700_000_000_000;
    tracker.recordUnreachable('__proto__', 'unreachable', now);
    tracker.recordUnreachable('openai', 'timeout', now);

    const health = tracker.readHealth(now + 100);
    expect(Object.getPrototypeOf(health)).toBeNull();
    expect(Object.hasOwn(health, '__proto__')).toBe(true);
    expect(health['__proto__']?.provider).toBe('__proto__');
    expect(health['__proto__']?.status).toBe('unavailable');
    expect(health['openai']?.provider).toBe('openai');
    expect(JSON.stringify(health)).toContain('"__proto__":{');
    expect(({} as Record<string, unknown>)['provider']).toBeUndefined();
  });

  test('validates JSON object shapes across Bedrock, Vertex, Copilot, and OAuth device-code endpoints and rejects userinfo in Copilot verification_uri', async () => {
    const publicDns = async () => [{ address: '93.184.216.34' }];
    const expect502 = async (p: Promise<unknown>): Promise<void> => {
      let caught: unknown;
      try {
        await p;
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ProviderHttpError);
      expect((caught as ProviderHttpError).statusCode).toBe(502);
    };

    // 1. listBedrockModels rejects non-object JSON and non-array modelSummaries with 502; skips malformed items
    for (const bad of ['null', '[]', JSON.stringify({ modelSummaries: 'bad' })]) {
      await expect502(listBedrockModels({
        region: 'us-east-1',
        bearerToken: 'test-bearer',
        dnsLookupFn: publicDns,
        fetchImpl: async () => new Response(bad, { status: 200, headers: { 'content-type': 'application/json' } }),
      }));
    }
    const bedrockValid = await listBedrockModels({
      region: 'us-east-1',
      bearerToken: 'test-bearer',
      dnsLookupFn: publicDns,
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.includes('/foundation-models')) {
          return Response.json({
            modelSummaries: [
              null,
              123,
              { modelId: 'anthropic.claude-3-5-sonnet-20241022-v2:0', providerName: 'Anthropic', outputModalities: ['TEXT'], responseStreamingSupported: true },
            ],
          });
        }
        return new Response('null', { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    expect(bedrockValid).toHaveLength(1);
    expect(bedrockValid[0]?.invocationId).toBe('anthropic.claude-3-5-sonnet-20241022-v2:0');

    // 2. GoogleVertexAuthManager rejects non-object ADC file and non-object OAuth token JSON
    const tmpDir = mkdtempSync(join(tmpdir(), 'gv-native-r7-'));
    try {
      const badAdcPath = join(tmpDir, 'bad-adc.json');
      writeFileSync(badAdcPath, 'null', 'utf8');
      const badAdcMgr = new GoogleVertexAuthManager({ adcPath: badAdcPath, dnsLookupFn: publicDns });
      await expect(badAdcMgr.getAccessToken()).rejects.toThrow(/JSON object/i);

      const okAdcPath = join(tmpDir, 'ok-adc.json');
      writeFileSync(okAdcPath, JSON.stringify({
        type: 'authorized_user',
        client_id: 'cid',
        client_secret: 'csec',
        refresh_token: 'rtok',
      }), 'utf8');
      for (const bad of ['null', '[]']) {
        const mgr = new GoogleVertexAuthManager({
          adcPath: okAdcPath,
          tokenEndpoint: 'http://127.0.0.1:19999/token',
          fetchImpl: async () => new Response(bad, { status: 200, headers: { 'content-type': 'application/json' } }),
        });
        await expect502(mgr.getAccessToken());
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    // 3. listVertexAnthropicModels rejects non-object JSON and non-array publisherModels with 502
    for (const bad of ['null', '[]', JSON.stringify({ publisherModels: 'bad' })]) {
      await expect502(listVertexAnthropicModels({
        region: 'us-east5',
        accessToken: 'tok',
        dnsLookupFn: publicDns,
        fetchImpl: async () => new Response(bad, { status: 200, headers: { 'content-type': 'application/json' } }),
      }));
    }

    // 4. GitHubCopilotSessionManager rejects non-object JSON on both token exchange and direct account check
    for (const bad of ['null', '[]']) {
      const mgr1 = new GitHubCopilotSessionManager({
        dnsLookupFn: publicDns,
        fetchImpl: async () => new Response(bad, { status: 200, headers: { 'content-type': 'application/json' } }),
      });
      await expect502(mgr1.resolveSession('copilot-src-tok'));

      const mgr2 = new GitHubCopilotSessionManager({
        dnsLookupFn: publicDns,
        fetchImpl: async (input) => {
          if (String(input).includes('/copilot_internal/v2/token')) {
            return new Response('', { status: 403 });
          }
          return new Response(bad, { status: 200, headers: { 'content-type': 'application/json' } });
        },
      });
      await expect502(mgr2.resolveSession('copilot-src-tok'));
    }

    // 5. startCopilotDeviceAuth rejects non-object JSON, non-string fields, and userinfo in verification_uri; normalizes bad interval/expires_in
    for (const bad of ['null', '[]']) {
      await expect502(startCopilotDeviceAuth({
        dnsLookupFn: publicDns,
        fetchImpl: async () => new Response(bad, { status: 200, headers: { 'content-type': 'application/json' } }),
      }));
    }
    await expect(startCopilotDeviceAuth({
      dnsLookupFn: publicDns,
      fetchImpl: async () => Response.json({
        device_code: 'dc-1',
        user_code: 'UC-1',
        verification_uri: 'https://user:pass@github.com/login/device',
      }),
    })).rejects.toThrow(/credentials/i);
    await expect(startCopilotDeviceAuth({
      dnsLookupFn: publicDns,
      fetchImpl: async () => Response.json({
        device_code: 123,
        user_code: 'UC-1',
        verification_uri: 'https://github.com/login/device',
      }),
    })).rejects.toThrow(/missing required fields/i);
    const copilotStart = await startCopilotDeviceAuth({
      dnsLookupFn: publicDns,
      fetchImpl: async () => Response.json({
        device_code: 'dc-ok',
        user_code: 'UC-OK',
        verification_uri: 'https://github.com/login/device',
        interval: 'bad',
        expires_in: null,
      }),
    });
    expect(copilotStart.intervalSec).toBe(5);
    expect(copilotStart.expiresInSec).toBe(900);

    // 6. pollCopilotDeviceAuth rejects non-object JSON and non-string access_token with 502
    for (const bad of ['null', '[]', JSON.stringify({ access_token: 42 })]) {
      await expect502(pollCopilotDeviceAuth({
        deviceCode: 'dc-ok',
        dnsLookupFn: publicDns,
        fetchImpl: async () => new Response(bad, { status: 200, headers: { 'content-type': 'application/json' } }),
      }));
    }

    // 7. startDeviceCodeOAuth & pollDeviceCodeOAuth validate object shape and field types
    for (const bad of ['null', '[]']) {
      await expect502(startDeviceCodeOAuth(
        { deviceAuthUrl: 'https://auth.example.com/device/code', clientId: 'cid', dnsLookupFn: publicDns },
        async () => new Response(bad, { status: 200, headers: { 'content-type': 'application/json' } }),
      ));
      await expect502(pollDeviceCodeOAuth(
        { tokenUrl: 'https://auth.example.com/oauth/token', clientId: 'cid', deviceCode: 'dc', dnsLookupFn: publicDns },
        async () => new Response(bad, { status: 200, headers: { 'content-type': 'application/json' } }),
      ));
    }
    await expect502(pollDeviceCodeOAuth(
      { tokenUrl: 'https://auth.example.com/oauth/token', clientId: 'cid', deviceCode: 'dc', dnsLookupFn: publicDns },
      async () => Response.json({ access_token: 999 }),
    ));
    await expect(startDeviceCodeOAuth(
      { deviceAuthUrl: 'https://auth.example.com/device/code', clientId: 'cid', dnsLookupFn: publicDns },
      async () => Response.json({ device_code: 'dc', user_code: 123, verification_uri: 'https://auth.example.com/verify' }),
    )).rejects.toThrow(/missing required fields/i);
    const oauthStart = await startDeviceCodeOAuth(
      { deviceAuthUrl: 'https://auth.example.com/device/code', clientId: 'cid', dnsLookupFn: publicDns },
      async () => Response.json({
        device_code: 'dc',
        user_code: 'UC',
        verification_uri: 'https://auth.example.com/verify',
        interval: 'not-a-number',
        expires_in: false,
      }),
    );
    expect(oauthStart.intervalSec).toBe(5);
    expect(oauthStart.expiresInSec).toBe(900);
  });

  test('R8: guards malformed nested JSON fields across all 4 adapters and gates pollDeviceCodeOAuth authorized status on resp.ok', async () => {
    const publicDns = async () => [{ address: '93.184.216.34' }];
    const expect502 = async (p: Promise<unknown>): Promise<void> => {
      let caught: unknown;
      try {
        await p;
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ProviderHttpError);
      expect((caught as ProviderHttpError).statusCode).toBe(502);
    };

    // 1. pollDeviceCodeOAuth HTTP 400 with authorization_pending + bogus access_token returns 'pending', NEVER 'authorized'
    const pendingRes = await pollDeviceCodeOAuth(
      { tokenUrl: 'https://auth.example.com/oauth/token', clientId: 'cid', deviceCode: 'dc', dnsLookupFn: publicDns },
      async () => new Response(
        JSON.stringify({ error: 'authorization_pending', access_token: 'bogus-token-should-be-ignored' }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      ),
    );
    expect(pendingRes).toEqual({ status: 'pending' });
    await expect(pollDeviceCodeOAuth(
      { tokenUrl: 'https://auth.example.com/oauth/token', clientId: 'cid', deviceCode: 'dc', dnsLookupFn: publicDns },
      async () => new Response(
        JSON.stringify({ access_token: 'bogus-without-error' }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      ),
    )).rejects.toThrow(/HTTP 400/);

    const tools = new ToolRegistry();
    const runNative = async (
      endpoint: NativeProviderEndpoint,
      model: string,
      fetchImpl: FetchLike,
    ): Promise<{ readonly content: string; readonly toolCallsCount: number }> => {
      const driver = new NativeAgentDriver({
        tools,
        dnsLookupFn: publicDns,
        resolveEndpoint: () => endpoint,
        fetchImpl,
      });
      const session = await driver.startSession({ sessionId: `s-r8-${endpoint.kind}`, cwd: '/tmp', model });
      let toolCallsCount = 0;
      try {
        const res = await session.sendTurn(
          'hello',
          {
            onDelta: () => {},
            onToolCall: () => { toolCallsCount += 1; },
            onToolResult: () => {},
            onApproval: async () => true,
          },
          new AbortController().signal,
        );
        return { content: res.content, toolCallsCount };
      } finally {
        await session.stop();
      }
    };

    // 2. OpenAI-compatible non-SSE: non-array tool_calls throws 502; SSE non-array / null tool_calls skips cleanly
    await expect502(runNative(
      { kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key-r8' },
      'openai/gpt-4o',
      async () => Response.json({ choices: [{ message: { content: 'hi', tool_calls: 'not-an-array' } }] }),
    ));
    const enc = new TextEncoder();
    const oaiSse = [
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: 'bad-string' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [null, 42] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'oai-sse-ok' }, finish_reason: 'stop' }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');
    const oaiSseRes = await runNative(
      { kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key-r8' },
      'openai/gpt-4o',
      async () => new Response(new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(enc.encode(oaiSse)); c.close(); },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );
    expect(oaiSseRes.content).toBe('oai-sse-ok');

    // 3. Anthropic non-SSE: non-array content throws 502; non-object block.input marks malformedArgs & triggers completion repair without executing tool
    await expect502(runNative(
      { kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-key-r8' },
      'anthropic/claude-sonnet-4',
      async () => Response.json({ content: 'not-an-array', stop_reason: 'end_turn' }),
    ));
    const anthBodies: string[] = [];
    const anthMalformedRes = await runNative(
      { kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-key-r8' },
      'anthropic/claude-sonnet-4',
      async (_url, init) => {
        anthBodies.push(String(init?.body ?? ''));
        if (anthBodies.length === 1) {
          return Response.json({
            content: [null, { type: 'tool_use', id: 'tu-bad', name: 'read', input: 'not-an-object' }],
            stop_reason: 'tool_use',
          });
        }
        return Response.json({
          content: [{ type: 'text', text: 'anth-recovered' }],
          stop_reason: 'end_turn',
        });
      },
    );
    expect(anthMalformedRes.content).toBe('anth-recovered');
    expect(anthMalformedRes.toolCallsCount).toBe(0);
    expect(anthBodies).toHaveLength(2);
    expect(anthBodies[1]).toContain('[Completion Repair]');

    // 4. OpenAI Responses non-SSE: non-array output and non-array message.content throw 502
    await expect502(runNative(
      { kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key-r8' },
      'openai/gpt-5',
      async () => Response.json({ status: 'completed', output: 'not-an-array' }),
    ));
    await expect502(runNative(
      { kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key-r8' },
      'openai/gpt-5',
      async () => Response.json({ status: 'completed', output: [{ type: 'message', content: 'not-an-array' }] }),
    ));

    // 5. Gemini non-SSE & SSE: non-SSE non-array parts throws 502; SSE non-array parts & null entries skip cleanly; non-object functionCall.args marks malformedArgs
    await expect502(runNative(
      { kind: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'test-key-r8' },
      'google/gemini-2.5-pro',
      async () => Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: 'not-an-array' } }] }),
    ));
    const gemSse = [
      `data: ${JSON.stringify({ candidates: [{ content: { parts: 'not-an-array' } }] })}\n\n`,
      `data: ${JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [null, 99, { text: 'gem-sse-ok' }] } }] })}\n\n`,
    ].join('');
    const gemSseRes = await runNative(
      { kind: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'test-key-r8' },
      'google/gemini-2.5-pro',
      async () => new Response(new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(enc.encode(gemSse)); c.close(); },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );
    expect(gemSseRes.content).toBe('gem-sse-ok');

    const gemBodies: string[] = [];
    const gemMalformedRes = await runNative(
      { kind: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'test-key-r8' },
      'google/gemini-2.5-pro',
      async (_url, init) => {
        gemBodies.push(String(init?.body ?? ''));
        if (gemBodies.length === 1) {
          return Response.json({
            candidates: [{ finishReason: 'STOP', content: { parts: [{ functionCall: { name: 'read', args: ['not-an-object'] } }] } }],
          });
        }
        return Response.json({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'gem-recovered' }] } }],
        });
      },
    );
    expect(gemMalformedRes.content).toBe('gem-recovered');
    expect(gemMalformedRes.toolCallsCount).toBe(0);
    expect(gemBodies).toHaveLength(2);
    expect(gemBodies[1]).toContain('[Completion Repair]');
  });

  test('R9: guards non-string error/usage/SSE fields and malformed discoverProviderModels catalogs', async () => {
    const publicDns = async () => [{ address: '93.184.216.34', family: 4 as const }];
    const tools = new ToolRegistry();
    const enc = new TextEncoder();
    const sseResp = (chunks: string[]): Response =>
      new Response(new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode(chunks.join('')));
          c.close();
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });

    const runNative = async (
      endpoint: NativeProviderEndpoint,
      model: string,
      fetchImpl: FetchLike,
    ) => {
      const driver = new NativeAgentDriver({
        tools,
        dnsLookupFn: publicDns,
        maxRetries: 0,
        resolveEndpoint: () => endpoint,
        fetchImpl,
      });
      const session = await driver.startSession({ sessionId: `s-r9-${endpoint.kind}`, cwd: '/tmp', model });
      const deltas: string[] = [];
      const thinkingDeltas: string[] = [];
      try {
        const res = await session.sendTurn(
          'hello',
          {
            onDelta: (d) => { deltas.push(d); },
            onThinkingDelta: (t) => { thinkingDeltas.push(t); },
            onToolCall: () => {},
            onToolResult: () => {},
            onApproval: async () => true,
          },
          new AbortController().signal,
        );
        return { res, deltas, thinkingDeltas };
      } finally {
        await session.stop();
      }
    };

    const expectProvider429 = async (p: Promise<unknown>, expectedCode: string): Promise<void> => {
      let caught: unknown;
      try {
        await p;
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ProviderHttpError);
      expect((caught as ProviderHttpError).statusCode).toBe(429);
      expect((caught as ProviderHttpError).errorCode).toBe(expectedCode);
    };

    // 1. Non-string error.message across all 6 OpenAI / Anthropic / Responses error sites throws ProviderHttpError 429 (not TypeError)
    await expectProvider429(runNative(
      { kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key-r9' },
      'openai/gpt-4o',
      async () => Response.json({ error: { code: 'rate_limit_exceeded', message: { detail: 'slow down' } } }),
    ), 'rate_limit_exceeded');
    await expectProvider429(runNative(
      { kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key-r9' },
      'openai/gpt-4o',
      async () => sseResp([
        `data: ${JSON.stringify({ error: { type: 'rate_limit_exceeded', message: ['burst', 429] } })}\n\n`,
      ]),
    ), 'rate_limit_exceeded');
    await expectProvider429(runNative(
      { kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-key-r9' },
      'anthropic/claude-sonnet-4',
      async () => Response.json({ type: 'error', error: { type: 'rate_limit_error', message: { detail: 'too fast' } } }),
    ), 'rate_limit_error');
    await expectProvider429(runNative(
      { kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-key-r9' },
      'anthropic/claude-sonnet-4',
      async () => sseResp([
        `data: ${JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 12345 } })}\n\n`,
      ]),
    ), 'rate_limit_error');
    await expectProvider429(runNative(
      { kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key-r9' },
      'openai/gpt-5',
      async () => Response.json({ status: 'failed', error: { code: 'rate_limit_exceeded', message: { quota: true } } }),
    ), 'rate_limit_exceeded');
    await expectProvider429(runNative(
      { kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key-r9' },
      'openai/gpt-5',
      async () => sseResp([
        `data: ${JSON.stringify({ type: 'response.failed', response: { error: { code: 'rate_limit_exceeded', message: { nested: 1 } } } })}\n\n`,
      ]),
    ), 'rate_limit_exceeded');

    // 2. Primitive/string usage fields ignored without corrupting numeric totals
    const oaiPrimUsage = await runNative(
      { kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key-r9' },
      'openai/gpt-4o',
      async () => Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: 'not-an-object' }),
    );
    expect(oaiPrimUsage.res.content).toBe('ok');
    expect(oaiPrimUsage.res.usage).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 });

    const oaiSseUsage = await runNative(
      { kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key-r9' },
      'openai/gpt-4o',
      async () => sseResp([
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'ok-sse' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`,
        `data: ${JSON.stringify({ usage: 'not-an-object' })}\n\n`,
        'data: [DONE]\n\n',
      ]),
    );
    expect(oaiSseUsage.res.content).toBe('ok-sse');
    expect(oaiSseUsage.res.usage?.inputTokens).toBe(10);
    expect(oaiSseUsage.res.usage?.outputTokens).toBe(5);

    const oaiStrUsage = await runNative(
      { kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key-r9' },
      'openai/gpt-4o',
      async () => Response.json({
        choices: [{ message: { content: 'ok2' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: '100', completion_tokens: null, prompt_tokens_details: 'bad' },
      }),
    );
    expect(oaiStrUsage.res.usage?.inputTokens).toBe(0);
    expect(oaiStrUsage.res.usage?.outputTokens).toBe(0);

    // 3. Anthropic SSE: non-string delta/content_block and corrupt usage safely ignored
    const anthSse = await runNative(
      { kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-key-r9' },
      'anthropic/claude-sonnet-4',
      async () => sseResp([
        `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 12, output_tokens: 3 } } })}\n\n`,
        `data: ${JSON.stringify({ type: 'content_block_start', index: 'bad', content_block: 'not-an-obj' })}\n\n`,
        `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: { bad: 1 }, signature: 42 } })}\n\n`,
        `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: { obj: 1 } } })}\n\n`,
        `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 99 } })}\n\n`,
        `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: { obj: 2 } } })}\n\n`,
        `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'anth-clean' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 123, name: { bad: 1 } } })}\n\n`,
        `data: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: ['not-str'] } })}\n\n`,
        `data: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}\n\n`,
        `data: ${JSON.stringify({ type: 'message_delta', usage: 'corrupt', delta: { stop_reason: 999 } })}\n\n`,
        `data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: '999', cache_creation: 'bad' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
      ]),
    );
    expect(anthSse.res.content).toBe('anth-clean');
    expect(anthSse.thinkingDeltas.join('')).not.toContain('[object Object]');
    expect(anthSse.res.usage?.inputTokens).toBe(12);
    expect(anthSse.res.usage?.outputTokens).toBe(3);

    // 4. OpenAI Responses SSE: non-string delta/item/item_id and corrupt usage safely ignored
    const respSse = await runNative(
      { kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key-r9' },
      'openai/gpt-5',
      async () => sseResp([
        `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: { bad: 1 } })}\n\n`,
        `data: ${JSON.stringify({ type: 'response.reasoning_text.delta', delta: [1, 2] })}\n\n`,
        `data: ${JSON.stringify({ type: 'response.output_item.added', item: { type: 'function_call', id: 123, call_id: { a: 1 }, name: { b: 2 }, arguments: { c: 3 } } })}\n\n`,
        `data: ${JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: 123, delta: { d: 4 } })}\n\n`,
        `data: ${JSON.stringify({ type: 'response.output_item.done', item: 'not-an-obj' })}\n\n`,
        `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'resp-clean' })}\n\n`,
        `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 'bad', output_tokens: 7, input_tokens_details: 'bad' } } })}\n\n`,
      ]),
    );
    expect(respSse.res.content).toBe('resp-clean');
    expect(respSse.thinkingDeltas).toEqual([]);
    expect(respSse.res.usage?.inputTokens).toBe(0);
    expect(respSse.res.usage?.outputTokens).toBe(7);

    // 5. discoverProviderModels tolerates null entries, non-object capabilities, and non-array `models` fallback to `data`
    const discoveryDriver = new NativeAgentDriver({
      tools,
      dnsLookupFn: publicDns,
      env: {
        OPENAI_CODEX_ACCESS_TOKEN: 'codex-test-token-r9',
        ANTHROPIC_API_KEY: 'anth-test-token-r9',
        GEMINI_API_KEY: 'gem-test-token-r9',
        GITHUB_COPILOT_TOKEN: 'copilot-test-token-r9',
      },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('chatgpt.com')) {
          return Response.json({
            models: 'not-an-array',
            data: [null, 42, { slug: 'codex-hidden', visibility: 'hidden' }, { slug: 'codex-live-r9' }],
          });
        }
        if (url.includes('api.anthropic.com')) {
          return Response.json({
            data: [null, 'bad', { id: 'claude-live-r9' }],
          });
        }
        if (url.includes('generativelanguage.googleapis.com')) {
          return Response.json({
            models: [null, 7, { name: 'models/embedding-001' }, { name: 'models/gemini-live-r9' }],
          });
        }
        if (url.includes('copilot_internal/v2/token')) {
          return Response.json({
            token: 'copilot-session-tok-r9',
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            endpoints: { api: 'https://api.individual.githubcopilot.com' },
          });
        }
        if (url.includes('githubcopilot.com/models')) {
          return Response.json({
            data: [
              null,
              { id: 'copilot-nonobj-caps', capabilities: 'not-an-obj' },
              { id: 'copilot-embed', capabilities: { type: 'embeddings' } },
              { id: 'copilot-chat-r9', capabilities: { type: 'chat' } },
            ],
          });
        }
        return new Response('not found', { status: 404 });
      },
    });
    expect(await discoveryDriver.discoverProviderModels('openai-codex')).toEqual(['openai-codex/codex-live-r9']);
    expect(await discoveryDriver.discoverProviderModels('anthropic')).toEqual(['anthropic/claude-live-r9']);
    expect(await discoveryDriver.discoverProviderModels('google')).toEqual(['google/gemini-live-r9']);
    expect(await discoveryDriver.discoverProviderModels('github-copilot')).toEqual([
      'github-copilot/copilot-nonobj-caps',
      'github-copilot/copilot-chat-r9',
    ]);
  });

  test('R10: Gemini error/usageMetadata guards and OpenAI Chat Completions empty-name tool_calls filtering', async () => {
    const publicDns = async () => [{ address: '93.184.216.34', family: 4 as const }];
    const tools = new ToolRegistry();
    const enc = new TextEncoder();
    const sseResp = (chunks: string[]): Response =>
      new Response(new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode(chunks.join('')));
          c.close();
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });

    const runNative = async (
      endpoint: NativeProviderEndpoint,
      model: string,
      fetchImpl: FetchLike,
    ) => {
      const driver = new NativeAgentDriver({
        tools,
        dnsLookupFn: publicDns,
        maxRetries: 0,
        resolveEndpoint: () => endpoint,
        fetchImpl,
      });
      const session = await driver.startSession({ sessionId: `s-r10-${endpoint.kind}`, cwd: '/tmp', model });
      const toolCallsSeen: string[] = [];
      const toolResultsSeen: string[] = [];
      try {
        const res = await session.sendTurn(
          'hello',
          {
            onDelta: () => {},
            onToolCall: (tc) => { toolCallsSeen.push(tc.toolName); },
            onToolResult: (callId) => { toolResultsSeen.push(callId); },
            onApproval: async () => true,
          },
          new AbortController().signal,
        );
        return { res, toolCallsSeen, toolResultsSeen };
      } finally {
        await session.stop();
      }
    };

    const expectProviderError = async (
      p: Promise<unknown>,
      expectedStatus: number,
      expectedMsgPattern: RegExp,
      expectedCode?: string,
    ): Promise<void> => {
      let caught: unknown;
      try {
        await p;
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ProviderHttpError);
      const pe = caught as ProviderHttpError;
      expect(pe.statusCode).toBe(expectedStatus);
      expect(pe.message).toMatch(expectedMsgPattern);
      if (expectedCode !== undefined) {
        expect(pe.errorCode).toBe(expectedCode);
      }
    };

    const geminiEndpoint: NativeProviderEndpoint = {
      kind: 'google',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'test-key-r10',
    };

    // 1. Gemini non-SSE & SSE non-object error ("API key expired")
    await expectProviderError(
      runNative(geminiEndpoint, 'google/gemini-2.5-pro', async () => Response.json({ error: 'API key expired' })),
      500,
      /Gemini stream error: API key expired/,
    );
    await expectProviderError(
      runNative(geminiEndpoint, 'google/gemini-2.5-pro', async () => sseResp([
        `data: ${JSON.stringify({ error: 'API key expired' })}\n\n`,
      ])),
      500,
      /Gemini stream error: API key expired/,
    );

    // 2. Gemini empty error.message (falls back to status or safeBody, never empty)
    await expectProviderError(
      runNative(geminiEndpoint, 'google/gemini-2.5-pro', async () => Response.json({
        error: { status: 'RESOURCE_EXHAUSTED', message: '' },
      })),
      429,
      /Gemini stream error: RESOURCE_EXHAUSTED/,
      'RESOURCE_EXHAUSTED',
    );
    await expectProviderError(
      runNative(geminiEndpoint, 'google/gemini-2.5-pro', async () => sseResp([
        `data: ${JSON.stringify({ error: { code: 429, message: '' } })}\n\n`,
      ])),
      429,
      /Gemini stream error: .*"code":429/,
    );

    // 3. Gemini non-string error.message object (falls back cleanly to status or safeBody, never TypeError)
    await expectProviderError(
      runNative(geminiEndpoint, 'google/gemini-2.5-pro', async () => Response.json({
        error: { code: 400, message: { detail: 'bad payload' } },
      })),
      400,
      /Gemini stream error: .*bad payload/,
    );
    await expectProviderError(
      runNative(geminiEndpoint, 'google/gemini-2.5-pro', async () => sseResp([
        `data: ${JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: { retry: true } } })}\n\n`,
      ])),
      429,
      /Gemini stream error: RESOURCE_EXHAUSTED/,
      'RESOURCE_EXHAUSTED',
    );

    // 4. Gemini string usageMetadata fields ignored via finiteNumber (non-SSE & SSE)
    const gemStrUsageNonSse = await runNative(
      geminiEndpoint,
      'google/gemini-2.5-pro',
      async () => Response.json({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'gem-usage-ok' }] } }],
        usageMetadata: {
          promptTokenCount: '100',
          candidatesTokenCount: '50',
          thoughtsTokenCount: null,
          cachedContentTokenCount: '25',
        },
      }),
    );
    expect(gemStrUsageNonSse.res.content).toBe('gem-usage-ok');
    expect(gemStrUsageNonSse.res.usage?.inputTokens).toBe(0);
    expect(gemStrUsageNonSse.res.usage?.outputTokens).toBe(0);
    expect(gemStrUsageNonSse.res.usage?.cacheReadTokens).toBe(0);

    const gemStrUsageSse = await runNative(
      geminiEndpoint,
      'google/gemini-2.5-pro',
      async () => sseResp([
        `data: ${JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'gem-sse-usage' }] } }],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8, thoughtsTokenCount: 2, cachedContentTokenCount: 4 },
        })}\n\n`,
        `data: ${JSON.stringify({
          candidates: [{ finishReason: 'STOP', content: { parts: [] } }],
          usageMetadata: { promptTokenCount: '999', candidatesTokenCount: '888', thoughtsTokenCount: '777', cachedContentTokenCount: '666' },
        })}\n\n`,
      ]),
    );
    expect(gemStrUsageSse.res.content).toBe('gem-sse-usage');
    expect(gemStrUsageSse.res.usage?.inputTokens).toBe(20);
    expect(gemStrUsageSse.res.usage?.outputTokens).toBe(10);
    expect(gemStrUsageSse.res.usage?.cacheReadTokens).toBe(4);

    // 5. OpenAI Chat Completions non-SSE & SSE nameless / non-string-name tool_calls cleanly ignored
    const oaiEndpoint: NativeProviderEndpoint = {
      kind: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'test-key-r10',
    };

    let oaiNonSseCalls = 0;
    const oaiNonSse = await runNative(
      oaiEndpoint,
      'openai/gpt-4o',
      async () => {
        oaiNonSseCalls += 1;
        return Response.json({
          choices: [{
            message: {
              content: 'oai-non-sse-text',
              tool_calls: [
                { id: 'tc-empty', function: { name: '', arguments: '{}' } },
                { id: 'tc-num', function: { name: 42, arguments: '{}' } },
                { id: 'tc-missing', function: { arguments: '{}' } },
              ],
            },
            finish_reason: 'stop',
          }],
        });
      },
    );
    expect(oaiNonSseCalls).toBe(1);
    expect(oaiNonSse.res.content).toBe('oai-non-sse-text');
    expect(oaiNonSse.toolCallsSeen).toEqual([]);
    expect(oaiNonSse.toolResultsSeen).toEqual([]);

    let oaiSseCalls = 0;
    const oaiSse = await runNative(
      oaiEndpoint,
      'openai/gpt-4o',
      async () => {
        oaiSseCalls += 1;
        return sseResp([
          `data: ${JSON.stringify({
            choices: [{
              delta: {
                content: 'oai-sse-text',
                tool_calls: [
                  { index: 0, id: 'tc-sse-empty', function: { name: '', arguments: '{"a":1}' } },
                  { index: 1, id: 'tc-sse-obj', function: { name: { bad: 1 }, arguments: '{}' } },
                ],
              },
            }],
          })}\n\n`,
          `data: ${JSON.stringify({
            choices: [{
              delta: { tool_calls: [{ index: 0, function: { arguments: '' } }] },
              finish_reason: 'stop',
            }],
          })}\n\n`,
          'data: [DONE]\n\n',
        ]);
      },
    );
    expect(oaiSseCalls).toBe(1);
    expect(oaiSse.res.content).toBe('oai-sse-text');
    expect(oaiSse.toolCallsSeen).toEqual([]);
    expect(oaiSse.toolResultsSeen).toEqual([]);

    // R11 P3: OpenAI Responses SSE response.output_item.done with empty name "" must NOT clobber accumulated tool name
    let respDoneTurn = 0;
    const executedTools: string[] = [];
    const respTools = new ToolRegistry();
    respTools.registerAll(createBuiltinCoreTools());
    const respDriver = new NativeAgentDriver({
      dnsLookupFn: publicDns,
      maxRetries: 0,
      resolveEndpoint: () => ({ kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key-r11' }),
      fetchImpl: async () => {
        respDoneTurn += 1;
        if (respDoneTurn === 1) {
          return sseResp([
            `data: ${JSON.stringify({ type: 'response.output_item.added', item: { id: 'fc_1', call_id: 'call_1', type: 'function_call', name: 'read', arguments: '' } })}\n\n`,
            `data: ${JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"path":"a.ts"}' })}\n\n`,
            `data: ${JSON.stringify({ type: 'response.output_item.done', item: { id: 'fc_1', call_id: 'call_1', type: 'function_call', name: '', arguments: '' } })}\n\n`,
            `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`,
          ]);
        }
        return sseResp([
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'done-after-read' })}\n\n`,
          `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`,
        ]);
      },
      tools: respTools,
    });
    const respSess = await respDriver.startSession({ sessionId: 'r11-resp-done', cwd: '/tmp', model: 'openai/gpt-5' });
    const respRes = await respSess.sendTurn(
      'read a.ts',
      {
        onDelta: () => {},
        onToolCall: (tc) => { executedTools.push(tc.toolName); },
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(executedTools).toEqual(['read']);
    expect(respRes.content).toBe('done-after-read');
    await respSess.stop();
    respDriver.dispose();
  });

  test('R12: partial resolveEndpoint does not mark unauthenticated fallback models as ready, and Responses output_item.done reconciles fnAccum keys without duplicating tool calls', async () => {
    const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
    const localResolver = (m: string): NativeProviderEndpoint | undefined =>
      m.startsWith('my-local/')
        ? { kind: 'openai', baseUrl: 'http://127.0.0.1:11434/v1' }
        : undefined;

    // 1a. Primary openai/gpt-4.1 with empty env + partial resolveEndpoint skips directly to ready fallback my-local/qwen without hitting api.openai.com
    const seenUrlsSkip: string[] = [];
    const skipDriver = new NativeAgentDriver({
      env: {},
      dnsLookupFn: publicDns,
      maxRetries: 0,
      resolveEndpoint: localResolver,
      fallbackModels: ['my-local/qwen'],
      fetchImpl: async (url) => {
        seenUrlsSkip.push(String(url));
        return Response.json({
          choices: [{ message: { content: 'from-local-qwen' }, finish_reason: 'stop' }],
        });
      },
      tools: new ToolRegistry(),
    });
    const skipSess = await skipDriver.startSession({ sessionId: 'r12-skip-unauth', cwd: '/tmp', model: 'openai/gpt-4.1' });
    const skipRes = await skipSess.sendTurn(
      'hello',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(skipRes.content).toBe('from-local-qwen');
    expect(seenUrlsSkip).toEqual(['http://127.0.0.1:11434/v1/chat/completions']);
    await skipSess.stop();
    skipDriver.dispose();

    // 1b. Primary openai/gpt-4.1 with empty env + partial resolveEndpoint and NO fallback throws credentials error without calling fetch
    const seenUrlsNoFb: string[] = [];
    const noFbDriver = new NativeAgentDriver({
      env: {},
      dnsLookupFn: publicDns,
      maxRetries: 0,
      resolveEndpoint: localResolver,
      fetchImpl: async (url) => {
        seenUrlsNoFb.push(String(url));
        return Response.json({ choices: [{ message: { content: 'should-not-happen' }, finish_reason: 'stop' }] });
      },
      tools: new ToolRegistry(),
    });
    const noFbSess = await noFbDriver.startSession({ sessionId: 'r12-nofb-unauth', cwd: '/tmp', model: 'openai/gpt-4.1' });
    await expect(noFbSess.sendTurn(
      'hello',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    )).rejects.toThrow(/OpenAI credentials not configured/);
    expect(seenUrlsNoFb).toEqual([]);
    await noFbSess.stop();
    noFbDriver.dispose();

    // 1c. Runtime fallback loop also checks fromCustomResolver: primary my-local/primary 500s -> skips unauthenticated openai/gpt-4.1 -> recovers on my-local/backup
    const seenUrlsFbLoop: string[] = [];
    let fbLoopCalls = 0;
    const fbLoopDriver = new NativeAgentDriver({
      env: {},
      dnsLookupFn: publicDns,
      maxRetries: 0,
      resolveEndpoint: localResolver,
      fallbackModels: ['openai/gpt-4.1', 'my-local/backup'],
      fetchImpl: async (url) => {
        seenUrlsFbLoop.push(String(url));
        fbLoopCalls += 1;
        if (fbLoopCalls === 1) {
          return new Response(JSON.stringify({ error: { message: 'primary down' } }), { status: 500 });
        }
        return Response.json({
          choices: [{ message: { content: 'from-local-backup' }, finish_reason: 'stop' }],
        });
      },
      tools: new ToolRegistry(),
    });
    const fbLoopSess = await fbLoopDriver.startSession({ sessionId: 'r12-fbloop-unauth', cwd: '/tmp', model: 'my-local/primary' });
    const fbLoopRes = await fbLoopSess.sendTurn(
      'hello',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(fbLoopRes.content).toBe('from-local-backup');
    expect(seenUrlsFbLoop).toEqual([
      'http://127.0.0.1:11434/v1/chat/completions',
      'http://127.0.0.1:11434/v1/chat/completions',
    ]);
    await fbLoopSess.stop();
    fbLoopDriver.dispose();

    // 2. OpenAI Responses SSE response.output_item.done reconciles fnAccum keys in both directions without emitting duplicate tool calls
    const encoder = new TextEncoder();
    const sseResp = (chunks: readonly string[]): Response => new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          for (const ch of chunks) c.enqueue(encoder.encode(ch));
          c.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );

    // 2a. added has id + call_id, done omits id and provides call_id
    let turnA = 0;
    const callsA: Array<{ callId: string; toolName: string }> = [];
    const toolsA = new ToolRegistry();
    toolsA.registerAll(createBuiltinCoreTools());
    const driverA = new NativeAgentDriver({
      dnsLookupFn: publicDns,
      maxRetries: 0,
      resolveEndpoint: () => ({ kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key-r12' }),
      fetchImpl: async () => {
        turnA += 1;
        if (turnA === 1) {
          return sseResp([
            `data: ${JSON.stringify({ type: 'response.output_item.added', item: { id: 'fc_1', call_id: 'call_1', type: 'function_call', name: 'read', arguments: '' } })}\n\n`,
            `data: ${JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"path":"a.ts"}' })}\n\n`,
            `data: ${JSON.stringify({ type: 'response.output_item.done', item: { call_id: 'call_1', type: 'function_call', name: 'read', arguments: '{"path":"a.ts"}' } })}\n\n`,
            `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`,
          ]);
        }
        return sseResp([
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'done-a' })}\n\n`,
          `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`,
        ]);
      },
      tools: toolsA,
    });
    const sessA = await driverA.startSession({ sessionId: 'r12-fn-reconcile-a', cwd: '/tmp', model: 'openai/gpt-5' });
    const resA = await sessA.sendTurn(
      'read a',
      {
        onDelta: () => {},
        onToolCall: (tc) => { callsA.push({ callId: tc.callId, toolName: tc.toolName }); },
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(callsA).toEqual([{ callId: 'call_1', toolName: 'read' }]);
    expect(resA.content).toBe('done-a');
    await sessA.stop();
    driverA.dispose();

    // 2b. added omits id (has call_id only), done provides both id and call_id
    let turnB = 0;
    const callsB: Array<{ callId: string; toolName: string }> = [];
    const toolsB = new ToolRegistry();
    toolsB.registerAll(createBuiltinCoreTools());
    const driverB = new NativeAgentDriver({
      dnsLookupFn: publicDns,
      maxRetries: 0,
      resolveEndpoint: () => ({ kind: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKey: 'test-key-r12' }),
      fetchImpl: async () => {
        turnB += 1;
        if (turnB === 1) {
          return sseResp([
            `data: ${JSON.stringify({ type: 'response.output_item.added', item: { call_id: 'call_2', type: 'function_call', name: 'read', arguments: '' } })}\n\n`,
            `data: ${JSON.stringify({ type: 'response.output_item.done', item: { id: 'fc_2', call_id: 'call_2', type: 'function_call', name: 'read', arguments: '{"path":"b.ts"}' } })}\n\n`,
            `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`,
          ]);
        }
        return sseResp([
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'done-b' })}\n\n`,
          `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`,
        ]);
      },
      tools: toolsB,
    });
    const sessB = await driverB.startSession({ sessionId: 'r12-fn-reconcile-b', cwd: '/tmp', model: 'openai/gpt-5' });
    const resB = await sessB.sendTurn(
      'read b',
      {
        onDelta: () => {},
        onToolCall: (tc) => { callsB.push({ callId: tc.callId, toolName: tc.toolName }); },
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );
    expect(callsB).toEqual([{ callId: 'call_2', toolName: 'read' }]);
    expect(resB.content).toBe('done-b');
    await sessB.stop();
    driverB.dispose();
  });

  test('R14: regional anthropic-vertex and enterprise GHE github-copilot do not prematurely DNS-resolve global/public default hosts', async () => {
    const queriedHosts: string[] = [];
    const regionalDns = async (hostname: string): Promise<Array<{ address: string }>> => {
      queriedHosts.push(hostname.toLowerCase());
      if (hostname.toLowerCase() === 'aiplatform.googleapis.com' || hostname.toLowerCase() === 'api.githubcopilot.com') {
        const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`) as Error & { code?: string };
        err.code = 'ENOTFOUND';
        throw err;
      }
      return [{ address: '93.184.216.34' }];
    };

    // 1. Regional anthropic-vertex (GOOGLE_CLOUD_LOCATION=us-east5): both sendTurn and discoverProviderModels succeed
    const emptyTools = new ToolRegistry();
    const vertexUrls: string[] = [];
    const vertexDriver = new NativeAgentDriver({
      tools: emptyTools,
      dnsLookupFn: regionalDns,
      maxRetries: 0,
      env: {
        GOOGLE_CLOUD_LOCATION: 'us-east5',
        GOOGLE_CLOUD_PROJECT: 'proj-regional-1',
        GOOGLE_VERTEX_ACCESS_TOKEN: 'test-vertex-access-token-r14',
      },
      fetchImpl: async (input) => {
        const url = String(input);
        vertexUrls.push(url);
        if (url.endsWith('/publishers/anthropic/models')) {
          return Response.json({
            publisherModels: [{ name: 'publishers/anthropic/models/claude-sonnet-4@20250514' }],
          });
        }
        return Response.json({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'vertex-regional-ok' }],
          usage: { input_tokens: 12, output_tokens: 4 },
        });
      },
    });
    const discoveredVertex = await vertexDriver.discoverProviderModels('anthropic-vertex');
    expect(discoveredVertex).toEqual(['anthropic-vertex/claude-sonnet-4']);

    const vertexSess = await vertexDriver.startSession({
      sessionId: 'r14-vertex-regional',
      cwd: '/tmp',
      model: 'anthropic-vertex/claude-sonnet-4',
    });
    const vertexRes = await vertexSess.sendTurn(
      'hello regional vertex',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(vertexRes.content).toBe('vertex-regional-ok');
    expect(vertexUrls).toEqual([
      'https://us-east5-aiplatform.googleapis.com/v1/publishers/anthropic/models',
      'https://us-east5-aiplatform.googleapis.com/v1/projects/proj-regional-1/locations/us-east5/publishers/anthropic/models/claude-sonnet-4:streamRawPredict',
    ]);
    await vertexSess.stop();
    vertexDriver.dispose();

    // 2. Enterprise GHE github-copilot (domain: "acme.ghe.com"): both sendTurn and discoverProviderModels succeed
    const gheUrls: string[] = [];
    const gheDriver = new NativeAgentDriver({
      tools: emptyTools,
      dnsLookupFn: regionalDns,
      maxRetries: 0,
      env: {
        GITHUB_COPILOT_TOKEN: JSON.stringify({ token: 'test-ghe-oauth-token-r14', domain: 'acme.ghe.com' }),
      },
      fetchImpl: async (input) => {
        const url = String(input);
        gheUrls.push(url);
        if (url === 'https://api.acme.ghe.com/copilot_internal/v2/token') {
          return Response.json({
            token: 'tid=ghe14;exp=2099999999',
            expires_at: 2_099_999_999,
            endpoints: { api: 'https://copilot-api.acme.ghe.com' },
          });
        }
        if (url === 'https://copilot-api.acme.ghe.com/models') {
          return Response.json({
            data: [{ id: 'gpt-4.1', capabilities: { type: 'chat' }, model_picker_enabled: true }],
          });
        }
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: 'ghe-copilot-ok' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
      },
    });
    const discoveredGhe = await gheDriver.discoverProviderModels('github-copilot');
    expect(discoveredGhe).toEqual(['github-copilot/gpt-4.1']);

    const gheSess = await gheDriver.startSession({
      sessionId: 'r14-ghe-copilot',
      cwd: '/tmp',
      model: 'github-copilot/gpt-4.1',
    });
    const gheRes = await gheSess.sendTurn(
      'hello ghe copilot',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(gheRes.content).toBe('ghe-copilot-ok');
    expect(gheUrls).toEqual([
      'https://api.acme.ghe.com/copilot_internal/v2/token',
      'https://copilot-api.acme.ghe.com/models',
      'https://copilot-api.acme.ghe.com/chat/completions',
    ]);
    await gheSess.stop();
    gheDriver.dispose();

    // Neither global default host was ever DNS-resolved, while the real derived hosts WERE validated
    expect(queriedHosts).not.toContain('aiplatform.googleapis.com');
    expect(queriedHosts).not.toContain('api.githubcopilot.com');
    expect(queriedHosts).toContain('us-east5-aiplatform.googleapis.com');
    expect(queriedHosts).toContain('api.acme.ghe.com');
    expect(queriedHosts).toContain('copilot-api.acme.ghe.com');

    // 3. SSRF safety invariant: unsafe derived/override URLs for anthropic-vertex & github-copilot are still rejected
    const ssrfVertexDriver = new NativeAgentDriver({
      tools: emptyTools,
      dnsLookupFn: regionalDns,
      maxRetries: 0,
      env: {
        GOOGLE_CLOUD_LOCATION: 'us-east5',
        GOOGLE_CLOUD_PROJECT: 'proj-regional-1',
        GOOGLE_VERTEX_ACCESS_TOKEN: 'test-vertex-access-token-r14',
        ANTHROPIC_VERTEX_BASE_URL: 'http://169.254.169.254/v1',
      },
      fetchImpl: async () => {
        throw new Error('fetch should not be called for blocked metadata URL');
      },
    });
    const ssrfVertexSess = await ssrfVertexDriver.startSession({
      sessionId: 'r14-vertex-ssrf',
      cwd: '/tmp',
      model: 'anthropic-vertex/claude-sonnet-4',
    });
    await expect(
      ssrfVertexSess.sendTurn(
        'blocked',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    await ssrfVertexSess.stop();
    ssrfVertexDriver.dispose();

    const privateGheDriver = new NativeAgentDriver({
      tools: emptyTools,
      dnsLookupFn: async (hostname) => (
        hostname.toLowerCase() === 'copilot-api.acme.ghe.com'
          ? [{ address: '169.254.169.254' }]
          : [{ address: '93.184.216.34' }]
      ),
      maxRetries: 0,
      env: {
        GITHUB_COPILOT_TOKEN: JSON.stringify({ token: 'test-ghe-oauth-token-r14', domain: 'acme.ghe.com' }),
      },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url === 'https://api.acme.ghe.com/copilot_internal/v2/token') {
          return Response.json({
            token: 'tid=ghe14;exp=2099999999',
            expires_at: 2_099_999_999,
            endpoints: { api: 'https://copilot-api.acme.ghe.com' },
          });
        }
        throw new Error('fetch should not be called for metadata-resolving Copilot API host');
      },
    });
    const privateGheSess = await privateGheDriver.startSession({
      sessionId: 'r14-ghe-ssrf',
      cwd: '/tmp',
      model: 'github-copilot/gpt-4.1',
    });
    await expect(
      privateGheSess.sendTurn(
        'blocked',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    await privateGheSess.stop();
    privateGheDriver.dispose();
  });

  test('Milestone K A4-R18-1: pre-aborted sendTurn short-circuits cleanly without DNS/fetch I/O or history mutation, and exports DEFAULT_FALLBACK_CONTEXT_WINDOW', async () => {
    expect(DEFAULT_FALLBACK_CONTEXT_WINDOW).toBe(8_192);
    const emptyTools = new ToolRegistry();
    let dnsCalls = 0;
    let fetchCalls = 0;
    const driver = new NativeAgentDriver({
      tools: emptyTools,
      dnsLookupFn: async () => {
        dnsCalls += 1;
        return [{ address: '93.184.216.34' }];
      },
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(
          'data: {"choices":[{"delta":{"content":"live-ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      },
      env: { OPENAI_API_KEY: ['sk', 'test', 'preabort1234567890'].join('-') },
      maxRetries: 0,
    });
    const sess = await driver.startSession({
      sessionId: 'k-preabort',
      cwd: '/tmp',
      model: 'openai/gpt-5',
    });
    const preAborted = new AbortController();
    preAborted.abort(new Error('already cancelled'));
    const res = await sess.sendTurn(
      'should not hit network',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      preAborted.signal,
    );
    expect(res).toEqual({ content: '', cancelled: true });
    expect(dnsCalls).toBe(0);
    expect(fetchCalls).toBe(0);
    // Subsequent non-aborted turn still works (turnInFlight was not stuck, history was not polluted)
    const followUp = await sess.sendTurn(
      'hello',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    expect(followUp.content).toBe('live-ok');
    expect(fetchCalls).toBe(1);
    await sess.stop();
    driver.dispose();
  });
});
