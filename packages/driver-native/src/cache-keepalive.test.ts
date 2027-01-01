import { describe, expect, test } from 'bun:test';
import type { DriverSessionOptions, DriverTurnUsage } from '@goodvibes/driver-core';
import { ToolRegistry } from '@goodvibes/tools-core';
import { CacheKeepalive, keepingOf, type KeptRequest } from './cache-keepalive.ts';
import { NativeAgentDriver } from './index.ts';
import { ProviderHttpError } from './retry.ts';

const MINUTE = 60_000;
const callbacks = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true };

function keptFor(readAgain: KeptRequest['readAgain'], startedAt = 0): KeptRequest {
  return { keeping: { lifetimeMs: 5 * MINUTE, everyMs: 4 * MINUTE, leastTokens: 512 }, startedAt, readCost: 1, storeCost: 12.5, readAgain };
}

describe('A chat is kept at its provider', () => {
  test('for as long as that is cheaper than to store it again', async () => {
    let now = 0;
    let reads = 0;
    const keepalive = new CacheKeepalive(() => ({ isOn: false }), () => now);
    keepalive.keep(keptFor(async () => { reads += 1; return 1; }));
    for (let i = 0; i < 20; i += 1) {
      now += 4 * MINUTE;
      await keepalive.read();
    }
    // The next message reads it once more.
    expect(reads).toBe(11);
  });

  test('and not once the provider has forgotten it, refuses it, or another request is on its way', async () => {
    let now = 0;
    let reads = 0;
    const keepalive = new CacheKeepalive(() => ({ isOn: false }), () => now);
    keepalive.keep(keptFor(async () => { reads += 1; return 1; }));
    now = 5 * MINUTE;
    await keepalive.read();
    expect(reads).toBe(0);

    keepalive.keep(keptFor(async () => { reads += 1; throw new ProviderHttpError('refused', { statusCode: 400 }); }, now));
    await keepalive.read();
    await keepalive.read();
    expect(reads).toBe(1);

    const wasStopped = Promise.withResolvers<boolean>();
    keepalive.keep(keptFor((signal) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => { wasStopped.resolve(true); reject(signal.reason as Error); });
    }), now));
    const reading = keepalive.read();
    keepalive.pause();
    expect(await wasStopped.promise).toBe(true);
    await reading;
  });

  test('only by the providers that keep it longer when it is read', () => {
    const before = Date.UTC(2026, 11, 31);
    const after = Date.UTC(2027, 1, 1);
    expect(keepingOf('anthropic', 'anthropic/claude-opus-5-6', before)?.everyMs).toBe(4 * MINUTE);
    expect(keepingOf('openai', 'openai/gpt-5.6', before)?.everyMs).toBe(25 * MINUTE);
    expect(keepingOf('openai-codex', 'openai-codex/gpt-6.2-sol', before)?.everyMs).toBe(25 * MINUTE);
    expect(keepingOf('openai', 'openai/gpt-5.5', before)).toBeUndefined();
    expect(keepingOf('google', 'google/gemini-4-pro', before)).toBeUndefined();
    expect(keepingOf('google', 'google/gemini-4-pro', after)?.everyMs).toBe(4 * MINUTE);
    expect(keepingOf('deepseek', 'deepseek/deepseek-v4', before)).toBeUndefined();
  });
});

describe("GoodVibes' own agent", () => {
  const start = async (options: Partial<DriverSessionOptions> = {}) => {
    const sent: Array<Record<string, unknown>> = [];
    const told: DriverTurnUsage[] = [];
    const state: { key: string | undefined } = { key: 'made-up-key' };
    const driver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      env: {},
      maxRetries: 0,
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
      secretResolver: (name) => (name === 'ANTHROPIC_API_KEY' ? state.key : undefined),
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        sent.push(body);
        return body['max_tokens'] === 0
          ? Response.json({ stop_reason: 'max_tokens', content: [], usage: { input_tokens: 5, output_tokens: 0, cache_read_input_tokens: 4_000 } })
          : Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Hello.' }], usage: { input_tokens: 5, output_tokens: 4, cache_creation_input_tokens: 4_000 } });
      },
    });
    const session = await driver.startSession({
      sessionId: 's_kept', cwd: '/tmp', model: 'anthropic/claude-opus-5-6', systemPrompt: 'S'.repeat(9_000),
      onUsageOutsideTurn: (usage) => { told.push(usage); }, ...options,
    });
    const [keepalive] = (driver as unknown as { readonly keepalives: ReadonlySet<CacheKeepalive> }).keepalives;
    return { driver, session, sent, told, state, keepalive: keepalive! };
  };
  const say = (session: Awaited<ReturnType<typeof start>>['session']) => session.sendTurn('Hi', callbacks, new AbortController().signal);

  test('sends the same request without asking for an answer, and counts what it used', async () => {
    const { driver, session, sent, told, keepalive } = await start();
    await say(session);
    await keepalive.read();
    expect(sent).toHaveLength(2);
    const [asked, again] = sent as [Record<string, unknown>, Record<string, unknown>];
    expect(again['max_tokens']).toBe(0);
    expect(again['stream']).toBeUndefined();
    for (const part of ['model', 'system', 'tools', 'messages', 'thinking', 'output_config']) expect(again[part]).toEqual(asked[part]);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ inputTokens: 4_005, outputTokens: 0, cacheReadTokens: 4_000, model: 'anthropic/claude-opus-5-6' });
    await session.stop();
    driver.dispose();
  });

  test('sends nothing once the key is gone, the model is another one, or the chat is over', async () => {
    const withoutKey = await start();
    await say(withoutKey.session);
    withoutKey.state.key = undefined;
    await withoutKey.keepalive.read();

    const withOtherModel = await start();
    await say(withOtherModel.session);
    await withOtherModel.session.setModel!('anthropic/claude-sonnet-5-6');
    await withOtherModel.keepalive.read();

    const over = await start({ isGoneOnWith: () => false });
    await say(over.session);
    await over.keepalive.read();

    for (const { driver, session, sent } of [withoutKey, withOtherModel, over]) {
      expect(sent).toHaveLength(1);
      await session.stop();
      driver.dispose();
    }
  });
});
