import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { ToolRegistry } from '@goodvibes/tools-core';
import {
  DEFAULT_MAX_TOOL_ROUNDS,
  MAX_CONFIGURABLE_TOOL_ROUNDS,
  NativeAgentDriver,
  normalizeMaxToolRounds,
} from './index.ts';

function makeStepTools(executedSteps: number[]): ToolRegistry {
  const stepSchema = z.object({ step: z.number().int() });
  const tools = new ToolRegistry();
  tools.register({
    name: 'step_tool',
    riskClass: 'read',
    description: 'Records sequential step numbers',
    inputSchema: stepSchema,
    describeActivity: (input) => {
      const parsed = stepSchema.parse(input);
      return { label: `step ${parsed.step}` };
    },
    execute: async (input) => {
      const parsed = stepSchema.parse(input);
      executedSteps.push(parsed.step);
      return { ok: true, output: `done step ${parsed.step}` };
    },
  });
  return tools;
}

function makeToolCallResponse(step: number, preamble = ''): Response {
  return Response.json({
    id: `chatcmpl-step-${step}`,
    object: 'chat.completion',
    choices: [
      {
        index: 0,
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: preamble,
          tool_calls: [
            {
              id: `call_step_${step}`,
              type: 'function',
              function: {
                name: 'step_tool',
                arguments: JSON.stringify({ step }),
              },
            },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 50, completion_tokens: 10 },
  });
}

function makeFinalResponse(content: string): Response {
  return Response.json({
    id: 'chatcmpl-final',
    object: 'chat.completion',
    choices: [
      {
        index: 0,
        finish_reason: 'stop',
        message: { role: 'assistant', content },
      },
    ],
    usage: { prompt_tokens: 50, completion_tokens: 10 },
  });
}

const publicDns = async (): Promise<Array<{ address: string; family: 4 }>> => [
  { address: '93.184.216.34', family: 4 },
];

describe('NativeAgentDriver configurable maxToolRounds & limit notice', () => {
  test('DEFAULT_MAX_TOOL_ROUNDS is 200 (not 24) and normalizeMaxToolRounds validates bounds', () => {
    expect(DEFAULT_MAX_TOOL_ROUNDS).toBe(200);
    expect(MAX_CONFIGURABLE_TOOL_ROUNDS).toBe(1000);

    expect(normalizeMaxToolRounds(undefined)).toBe(200);
    expect(normalizeMaxToolRounds(null)).toBe(200);
    expect(normalizeMaxToolRounds('')).toBe(200);
    expect(normalizeMaxToolRounds('not-a-number')).toBe(200);
    expect(normalizeMaxToolRounds(-5)).toBe(200);
    expect(normalizeMaxToolRounds(Number.NaN)).toBe(200);
    expect(normalizeMaxToolRounds(Number.POSITIVE_INFINITY)).toBe(200);

    expect(normalizeMaxToolRounds(0)).toBe(Number.POSITIVE_INFINITY);
    expect(normalizeMaxToolRounds('0')).toBe(Number.POSITIVE_INFINITY);

    expect(normalizeMaxToolRounds(0.5)).toBe(1);
    expect(normalizeMaxToolRounds(1)).toBe(1);
    expect(normalizeMaxToolRounds(200)).toBe(200);
    expect(normalizeMaxToolRounds('350')).toBe(350);
    expect(normalizeMaxToolRounds(1000)).toBe(1000);
    expect(normalizeMaxToolRounds(5000)).toBe(1000);
  });

  test('default limit exceeds the old 24-round cap and completes 26 tool rounds cleanly', async () => {
    const executedSteps: number[] = [];
    let callCount = 0;

    const driver = new NativeAgentDriver({
      tools: makeStepTools(executedSteps),
      maxRetries: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({
        kind: 'openai',
        baseUrl: 'https://api.example.test/v1',
        apiKey: 'test-key-not-real',
      }),
      fetchImpl: async () => {
        callCount += 1;
        if (callCount <= 26) {
          return makeToolCallResponse(callCount);
        }
        return makeFinalResponse('Completed all 26 steps.');
      },
    });

    const session = await driver.startSession({
      sessionId: 'sess-default-200',
      cwd: process.cwd(),
      model: 'openai/gpt-4.1',
    });

    const res = await session.sendTurn(
      'Run 26 steps',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );

    expect(executedSteps).toHaveLength(26);
    expect(callCount).toBe(27);
    expect(res.hitToolRoundLimit).toBe(false);
    expect(res.toolRoundsExecuted).toBe(26);
    expect(res.content).toBe('Completed all 26 steps.');

    await session.stop();
    driver.dispose();
  });

  test('custom limit stops after N rounds, sets hitToolRoundLimit, streams notice, and persists it in history', async () => {
    const executedSteps: number[] = [];
    const seenMessagesPerCall: Array<Array<{ readonly role: string; readonly content: unknown }>> = [];
    let callCount = 0;

    const driver = new NativeAgentDriver({
      tools: makeStepTools(executedSteps),
      maxRetries: 0,
      maxToolRounds: 2,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({
        kind: 'openai',
        baseUrl: 'https://api.example.test/v1',
        apiKey: 'test-key-not-real',
      }),
      fetchImpl: async (_url, init) => {
        callCount += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages: Array<{ readonly role: string; readonly content: unknown }>;
        };
        seenMessagesPerCall.push(body.messages);
        if (callCount <= 2) {
          return makeToolCallResponse(callCount, callCount === 1 ? 'Working...' : '');
        }
        return makeFinalResponse('Continued and finished.');
      },
    });

    const session = await driver.startSession({
      sessionId: 'sess-limit-2',
      cwd: process.cwd(),
      model: 'openai/gpt-4.1',
    });

    const streamedDeltas: string[] = [];
    const turn1 = await session.sendTurn(
      'Do many tool steps',
      {
        onDelta: (d) => streamedDeltas.push(d),
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );

    expect(executedSteps).toEqual([1, 2]);
    expect(turn1.hitToolRoundLimit).toBe(true);
    expect(turn1.toolRoundsExecuted).toBe(2);
    expect(turn1.content).toContain('Working...');
    expect(turn1.content).toContain('[Reached the tool-call round limit (2 rounds) before completing the task.');
    expect(turn1.content).toContain('agent.maxToolRounds');
    expect(streamedDeltas.join('')).toContain('[Reached the tool-call round limit (2 rounds) before completing the task.');

    // Follow-up turn sees the persisted assistant notice in wire history and completes cleanly
    const turn2 = await session.sendTurn(
      'continue',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );

    expect(turn2.hitToolRoundLimit).toBe(false);
    expect(turn2.toolRoundsExecuted).toBe(0);
    expect(turn2.content).toBe('Continued and finished.');
    const turn2WireMessages = seenMessagesPerCall[2] ?? [];
    expect(
      turn2WireMessages.some(
        (m) =>
          m.role === 'assistant'
          && typeof m.content === 'string'
          && m.content.includes('[Reached the tool-call round limit (2 rounds)'),
      ),
    ).toBe(true);

    await session.stop();
    driver.dispose();
  });

  test('live maxToolRounds resolver updates between turns without recreating driver or session', async () => {
    let liveLimit: number | undefined = 2;
    const executedSteps: number[] = [];
    let turnPhase = 1;
    let phaseCalls = 0;

    const driver = new NativeAgentDriver({
      tools: makeStepTools(executedSteps),
      maxRetries: 0,
      maxToolRounds: () => liveLimit,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({
        kind: 'openai',
        baseUrl: 'https://api.example.test/v1',
        apiKey: 'test-key-not-real',
      }),
      fetchImpl: async () => {
        phaseCalls += 1;
        if (turnPhase === 1) {
          return makeToolCallResponse(phaseCalls);
        }
        // Turn 2 needs 4 tool rounds then finishes on the 5th LLM call
        if (phaseCalls <= 4) {
          return makeToolCallResponse(100 + phaseCalls);
        }
        return makeFinalResponse('Finished after raising live limit.');
      },
    });

    const session = await driver.startSession({
      sessionId: 'sess-live-resolver',
      cwd: process.cwd(),
      model: 'openai/gpt-4.1',
    });

    const callbacks = {
      onDelta: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      onApproval: async () => true,
    };

    const r1 = await session.sendTurn('Turn 1 with limit 2', callbacks, new AbortController().signal);
    expect(r1.hitToolRoundLimit).toBe(true);
    expect(r1.toolRoundsExecuted).toBe(2);

    // Raise limit live via getter without recreating driver or session
    liveLimit = 5;
    turnPhase = 2;
    phaseCalls = 0;

    const r2 = await session.sendTurn('Turn 2 with limit 5', callbacks, new AbortController().signal);
    expect(r2.hitToolRoundLimit).toBe(false);
    expect(r2.toolRoundsExecuted).toBe(4);
    expect(r2.content).toBe('Finished after raising live limit.');

    await session.stop();
    driver.dispose();
  });

  test('maxToolRounds: 0 (unlimited) allows 26 tool rounds to complete cleanly', async () => {
    const executedSteps: number[] = [];
    let callCount = 0;

    const driver = new NativeAgentDriver({
      tools: makeStepTools(executedSteps),
      maxRetries: 0,
      maxToolRounds: 0,
      dnsLookupFn: publicDns,
      resolveEndpoint: () => ({
        kind: 'openai',
        baseUrl: 'https://api.example.test/v1',
        apiKey: 'test-key-not-real',
      }),
      fetchImpl: async () => {
        callCount += 1;
        if (callCount <= 26) {
          return makeToolCallResponse(callCount);
        }
        return makeFinalResponse('Unlimited mode completed all 26 rounds.');
      },
    });

    const session = await driver.startSession({
      sessionId: 'sess-unlimited',
      cwd: process.cwd(),
      model: 'openai/gpt-4.1',
    });

    const res = await session.sendTurn(
      'Run 26 rounds unlimited',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => true,
      },
      new AbortController().signal,
    );

    expect(executedSteps).toHaveLength(26);
    expect(res.hitToolRoundLimit).toBe(false);
    expect(res.toolRoundsExecuted).toBe(26);
    expect(res.content).toBe('Unlimited mode completed all 26 rounds.');

    await session.stop();
    driver.dispose();
  });
});
