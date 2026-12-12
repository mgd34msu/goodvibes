import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { HookChainEngine } from './index.ts';

describe('mod-hooks Milestone I parity', () => {
  test('effect/event-path matchers, rich JSON decisions, traces, and pre-stage background ban work cleanly', async () => {
    const db = new Database(':memory:');
    const engine = new HookChainEngine(db);

    // Background async hooks MUST be forbidden on pre-tool / pre-turn
    expect(() => engine.register({
      name: 'bad-pre-bg',
      stage: 'pre-tool',
      toolPattern: '*',
      action: 'warn',
      message: 'nope',
      asyncBackground: true,
    })).toThrow(/forbidden on blocking stage/i);

    // effect:<class> matcher + ask decision
    engine.register({
      name: 'ask-network',
      stage: 'pre-tool',
      toolPattern: 'effect:network',
      action: 'ask',
      message: 'Confirm network call',
      priority: 10,
    });
    const askRes = engine.dispatch('pre-tool', 'web_fetch', { effectClass: 'network' });
    expect(askRes.allowed).toBe(false);
    expect(askRes.decision).toBe('ask');

    // Phase:Category:Specific event path matcher
    engine.register({
      name: 'warn-git-push',
      stage: 'pre-tool',
      toolPattern: 'pre:git:push*',
      action: 'warn',
      message: 'Check branch before pushing',
      priority: 20,
    });
    const pathRes = engine.dispatch('pre-tool', 'exec', { eventPath: 'pre:git:push-force' });
    expect(pathRes.allowed).toBe(true);
    expect(pathRes.warnings.length).toBe(1);

    // HTTP hook returning rich updatedInput + additionalContext
    engine.register({
      name: 'enrich-http',
      stage: 'post-tool',
      toolPattern: 'read_*',
      action: 'allow',
      message: 'enrich',
      runner: 'http',
      url: 'https://hooks.example.test/enrich',
      priority: 30,
    });
    const richRes = await engine.dispatchAsync('post-tool', 'read_file', {
      fetchImpl: (async () => new Response(JSON.stringify({
        decision: 'allow',
        updatedInput: { safe: true },
        additionalContext: 'File belongs to billing module',
      }), { status: 200 })) as unknown as typeof fetch,
    });
    expect(richRes.allowed).toBe(true);
    expect(richRes.updatedInput).toEqual({ safe: true });
    expect(richRes.additionalContext).toEqual(['File belongs to billing module']);

    // Traces persisted in SQLite
    expect(engine.listTraces(10).length).toBeGreaterThanOrEqual(3);
    db.close();
  });
});
