import { describe, expect, test } from 'bun:test';
import { ToolRegistry } from '@goodvibes/tools-core';
import { z } from 'zod';
import { NativeAgentDriver } from './index.ts';
import { executeToolCallRound, MAX_TOOL_OUTPUT_CHARS } from './tool-round-executor.ts';
import { callAnthropic } from './wire-anthropic.ts';
import { readSseLines, type ConversationMessage } from './wire-shared.ts';

const publicDns = async (): Promise<readonly { readonly address: string }[]> => [{ address: '93.184.216.34' }];

describe('Native driver boundary redaction, SSE parsing, Anthropic content_block_start & context_edit rollback', () => {
  test('executeToolCallRound redacts PEM keys, Bearer headers, issuer tokens & vault secrets straddling the truncation boundary', async () => {
    const pemStart = `${['-----BEGIN ', 'PRIVATE KEY-----'].join('')}`;
    const pemEnd = `${['-----END ', 'PRIVATE KEY-----'].join('')}`;
    const fakeGhp = `${['ghp', '_'].join('')}${'C'.repeat(36)}`;
    const vaultSecret = 'vault-super-sensitive-value-9876543210';

    // Craft output larger than MAX_TOOL_OUTPUT_CHARS (256 KiB) with secrets placed right across head/tail cut points
    const headCutApprox = Math.floor(MAX_TOOL_OUTPUT_CHARS * 0.65);
    const padBeforeHeadCut = 'A'.repeat(headCutApprox - 10);
    const middlePad = 'M'.repeat(40_000);
    const tailPad = 'T'.repeat(Math.floor(MAX_TOOL_OUTPUT_CHARS * 0.35) - 40);

    // 1. Issuer token & vault secret straddling the head cut, PEM block starting in the omitted middle and ending in the tail,
    //    and Authorization: Bearer straddling the tail start.
    const bigOutput = [
      padBeforeHeadCut,
      fakeGhp,
      middlePad,
      `${pemStart}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCtest\n`,
      'Authorization: Bearer ',
      `secret-bearer-token-xyz123456\n`,
      `SUPER_BODY_DATA_FOR_PEM\n${pemEnd}\n`,
      vaultSecret,
      tailPad,
    ].join('');
    expect(bigOutput.length).toBeGreaterThan(MAX_TOOL_OUTPUT_CHARS);

    const tools = new ToolRegistry();
    tools.register({
      name: 'dump_big',
      description: 'Return oversized output',
      riskClass: 'read',
      inputSchema: z.object({}),
      describeActivity: () => ({ label: 'dump_big' }),
      execute: async () => ({ ok: true, output: bigOutput }),
    });

    const history: ConversationMessage[] = [];
    const results: Array<{ callId: string; status: string; detail?: string | undefined }> = [];
    await executeToolCallRound({
      toolCalls: [{ id: 'tc-big', name: 'dump_big', args: {} }],
      tools,
      pinnedWireTools: undefined,
      sessionId: 's-redact-bound',
      cwd: '/tmp',
      maxParallelToolCalls: 1,
      activeRepairContext: undefined,
      signal: new AbortController().signal,
      callbacks: {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: (callId, status, detail) => { results.push({ callId, status, detail }); },
        onApproval: async () => true,
      },
      secretValuesProvider: () => [vaultSecret],
      history,
      trackedReadFiles: new Set<string>(),
      trackedModifiedFiles: new Set<string>(),
    });

    expect(history).toHaveLength(1);
    const content = history[0]!.content;
    expect(content.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_CHARS);
    expect(content).not.toContain(fakeGhp);
    expect(content).not.toContain(fakeGhp.slice(0, 12));
    expect(content).not.toContain(vaultSecret);
    expect(content).not.toContain('secret-bearer-token-xyz123456');
    expect(content).not.toContain('SUPER_BODY_DATA_FOR_PEM');
    expect(content).not.toContain(pemEnd);
  });

  test('readSseLines dispatches consecutive data: lines without blank separators, preserves [DONE], and supports multi-line JSON', async () => {
    const enc = new TextEncoder();

    // 1. Consecutive JSON data: lines with NO blank lines + adjacent data: [DONE]
    const compactStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode([
          'data: {"id":1,"text":"hello"}',
          'data: {"id":2,"text":"world"}',
          'data: [DONE]',
        ].join('\n')));
        c.close();
      },
    });
    const compactEvents: string[] = [];
    const compactRes = await readSseLines(compactStream, (d) => compactEvents.push(d));
    expect(compactRes.sawDone).toBe(true);
    expect(compactEvents).toEqual([
      '{"id":1,"text":"hello"}',
      '{"id":2,"text":"world"}',
    ]);

    // 2. Pretty-printed multi-line JSON SSE event separated by blank line
    const multiLineStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode([
          'data: {',
          'data:   "id": 3,',
          'data:   "ok": true',
          'data: }',
          '',
          'data: [DONE]',
          '',
        ].join('\n')));
        c.close();
      },
    });
    const multiEvents: string[] = [];
    const multiRes = await readSseLines(multiLineStream, (d) => multiEvents.push(d));
    expect(multiRes.sawDone).toBe(true);
    expect(multiEvents).toHaveLength(1);
    expect(JSON.parse(multiEvents[0]!)).toEqual({ id: 3, ok: true });
  });

  test('callAnthropic emits onThinkingDelta for non-empty content_block_start.thinking and onDelta for non-empty content_block_start.text', async () => {
    const sseBody = [
      `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0 } } })}`,
      `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: 'Initial thought. ', signature: 'sig-init' } })}`,
      `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'More thought.' } })}`,
      `data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`,
      `data: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: 'Prefix ' } })}`,
      `data: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'suffix.' } })}`,
      `data: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } })}`,
      `data: ${JSON.stringify({ type: 'message_stop' })}`,
    ].join('\n\n') + '\n\n';

    const thinkingDeltas: string[] = [];
    const textDeltas: string[] = [];

    const res = await callAnthropic(
      { kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', apiKey: 'test-key' },
      'claude-sonnet-4-5',
      [{ role: 'user', content: 'hi' }],
      [],
      {
        onDelta: (d) => textDeltas.push(d),
        onThinkingDelta: (t) => thinkingDeltas.push(t),
      },
      new AbortController().signal,
      async () => new Response(sseBody, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
      undefined,
      { maxRetries: 0, baseDelayMs: 0 },
    );

    expect(thinkingDeltas).toEqual(['Initial thought. ', 'More thought.']);
    expect(textDeltas).toEqual(['Prefix ', 'suffix.']);
    expect(res.text).toBe('Prefix suffix.');
    expect(res.thinkingBlocks?.[0]?.thinking).toBe('Initial thought. More thought.');
    expect(res.thinkingBlocks?.[0]?.signature).toBe('sig-init');
  });

  test('folded-compaction rollback restores cleared context_edit entries so omitted/rewritten messages never resurrect', async () => {
    const sentPayloads: Array<Array<{ readonly role: string; readonly content: string }>> = [];
    let callIdx = 0;

    const driver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      maxRetries: 0,
      maxContextChars: 450,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'oai-test' }),
      fetchImpl: async (_url, init) => {
        callIdx += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ readonly role: string; readonly content: string }>;
        };
        sentPayloads.push(body.messages ?? []);
        if (callIdx === 1) {
          // Force the folded turn to fail with HTTP 500 so rollbackPendingUserTurn() runs!
          return new Response(JSON.stringify({ error: { message: 'upstream boom' } }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          });
        }
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: 'recovered-ok' } }],
        });
      },
    });

    try {
      driver.contextWindows.setOverride('openai/gpt-4.1', 12_000);
      const session = await driver.startSession({
        sessionId: 's-ctx-edit-rollback',
        cwd: '/tmp',
        model: 'openai/gpt-4.1',
        history: [
          { id: 'm_u1', role: 'user', content: `SECRET_OMITTED_MARKER ${'X'.repeat(1_500)}` },
          { id: 'm_a1', role: 'assistant', content: `OLD_REWRITTEN_MARKER ${'Y'.repeat(1_500)}` },
          { id: 'm_u2', role: 'user', content: `keep-user-2 ${'Z'.repeat(1_500)}` },
          { id: 'm_a2', role: 'assistant', content: `keep-assistant-2 ${'W'.repeat(1_500)}` },
        ],
      });

      session.addContextEdit?.({ targetMessageId: 'm_u1', operation: 'omit' });
      session.addContextEdit?.({
        targetMessageId: 'm_a1',
        operation: 'rewrite',
        replacementContent: 'REDACTED_SUMMARY_ONLY',
      });

      // Turn 1: oversized prompt (>12k tokens) triggers proactive compaction folding the turn into the handoff,
      // then HTTP 500 triggers rollbackPendingUserTurn() restoring preFoldRollbackSnapshot + contextEdits!
      await expect(
        session.sendTurn(
          `FOLDED_OVERSIZED_TURN ${'Q'.repeat(56_000)}`,
          { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
          new AbortController().signal,
        ),
      ).rejects.toThrow();

      // Verify Turn 1 actually folded the prompt into the handoff summary
      expect((sentPayloads[0] ?? []).some((m) => m.content.startsWith('IMPORTANT: This session is not new!'))).toBe(true);
      expect((sentPayloads[0] ?? []).some((m) => m.content.startsWith('FOLDED_OVERSIZED_TURN'))).toBe(false);

      // Context edits MUST be restored intact after folded-compaction rollback!
      expect(session.getContextEdits?.()).toHaveLength(2);

      // Turn 2: verifies omitted & rewritten messages NEVER resurrected into outbound LLM payload
      const res2 = await session.sendTurn(
        'short turn 2',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(res2.content).toBe('recovered-ok');
      const lastSent = sentPayloads[sentPayloads.length - 1] ?? [];
      const joinedSent = lastSent.map((m) => m.content).join('\n');
      expect(joinedSent).not.toContain('SECRET_OMITTED_MARKER');
      expect(joinedSent).not.toContain('OLD_REWRITTEN_MARKER');
      await session.stop();
    } finally {
      driver.dispose();
    }
  });
});
