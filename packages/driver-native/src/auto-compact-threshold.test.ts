import { describe, expect, test } from 'bun:test';
import { ToolRegistry } from '@goodvibes/tools-core';
import { NativeAgentDriver, normalizeAutoCompactThresholdPercent } from './index.ts';

describe('NativeAgentDriver autoCompactThresholdPercent wiring', () => {
  test('normalizeAutoCompactThresholdPercent normalizes percentages, fractions, strings, and clamps bounds', () => {
    expect(normalizeAutoCompactThresholdPercent(undefined)).toBeUndefined();
    expect(normalizeAutoCompactThresholdPercent(null)).toBeUndefined();
    expect(normalizeAutoCompactThresholdPercent('')).toBeUndefined();
    expect(normalizeAutoCompactThresholdPercent('not-a-number')).toBeUndefined();
    expect(normalizeAutoCompactThresholdPercent(0)).toBeUndefined();
    expect(normalizeAutoCompactThresholdPercent(-10)).toBeUndefined();

    expect(normalizeAutoCompactThresholdPercent(65)).toBe(65);
    expect(normalizeAutoCompactThresholdPercent('75')).toBe(75);
    expect(normalizeAutoCompactThresholdPercent(0.5)).toBe(50);
    expect(normalizeAutoCompactThresholdPercent(0.85)).toBe(85);
    expect(normalizeAutoCompactThresholdPercent(5)).toBe(10);
    expect(normalizeAutoCompactThresholdPercent(99)).toBe(95);
  });

  test('proactive auto-compaction respects live autoCompactThresholdPercent getter', async () => {
    const compactedTriggers: string[] = [];
    let currentThreshold: number | undefined = 80;

    const mockFetch = async (): Promise<Response> =>
      Response.json({
        id: 'chatcmpl-threshold-test',
        object: 'chat.completion',
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: { role: 'assistant', content: 'acknowledged' },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      });

    const driver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      fetchImpl: mockFetch,
      dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      resolveEndpoint: () => ({
        kind: 'openai',
        baseUrl: 'https://api.example.test/v1',
        apiKey: 'test-key-not-real',
      }),
      autoCompactThresholdPercent: () => currentThreshold,
      preferDistillerCompaction: false,
      onPostCompact: (ctx) => {
        compactedTriggers.push(`${ctx.strategy}:${ctx.trigger}`);
      },
    });
    // Use a small known window (10,000 tokens) so ~3,500 tokens is 35% (below 80%, above 20%)
    driver.contextWindows.setOverride('test-small-window', 10_000);

    // Seed ~3,500 tokens (~14,000 chars) of prior history across 12 messages
    const mediumChunk = 'x'.repeat(1_200);
    const priorHistory = Array.from({ length: 12 }, (_, idx) => ({
      id: `m-${idx}`,
      role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `Turn ${idx}: ${mediumChunk}`,
    }));

    const noopCallbacks = {
      onDelta: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      onApproval: async () => false,
    };

    // At threshold=80%, ~35% fill must NOT trigger proactive compaction
    const sessHigh = await driver.startSession({
      sessionId: 'sess-high',
      cwd: process.cwd(),
      model: 'openai/test-small-window',
      history: priorHistory,
    });
    await sessHigh.sendTurn('short follow-up', noopCallbacks, new AbortController().signal);
    expect(compactedTriggers).toHaveLength(0);
    await sessHigh.stop();

    // Lowering threshold to 20% via the live getter triggers proactive compaction on the next turn
    currentThreshold = 20;
    const sessLow = await driver.startSession({
      sessionId: 'sess-low',
      cwd: process.cwd(),
      model: 'openai/test-small-window',
      history: priorHistory,
    });
    await sessLow.sendTurn('short follow-up', noopCallbacks, new AbortController().signal);
    expect(compactedTriggers.length).toBeGreaterThan(0);
    await sessLow.stop();
    driver.dispose();
  });
});
