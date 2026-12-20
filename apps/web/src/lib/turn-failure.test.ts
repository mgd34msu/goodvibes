import { describe, expect, test } from 'bun:test';
import { classifyTurnFailure } from './turn-failure.ts';

describe('classifyTurnFailure', () => {
  test('classifies authentication errors with sign-in recovery', () => {
    const res = classifyTurnFailure('HTTP 401 Unauthorized: invalid_api_key');
    expect(res.category).toBe('auth');
    expect(res.canSignIn).toBe(true);
    expect(res.canSwitchModel).toBe(true);
  });

  test('classifies rate limit, context length, policy, network, model, and unknown errors', () => {
    expect(classifyTurnFailure('429 Too Many Requests: rate_limit exceeded').category).toBe('rate-limit');
    expect(classifyTurnFailure('context_length_exceeded: maximum context length is 128000 tokens').category).toBe('context-length');

    const pol = classifyTurnFailure('Action denied by Never-Run safety rail');
    expect(pol.category).toBe('policy');
    expect(pol.canRetry).toBe(false);

    expect(classifyTurnFailure('ECONNREFUSED 127.0.0.1:11434').category).toBe('network');

    const mod = classifyTurnFailure('404 model not found: nonexistent-v9');
    expect(mod.category).toBe('model');
    expect(mod.canSwitchModel).toBe(true);
    expect(mod.canRetry).toBe(false);

    expect(classifyTurnFailure('Unexpected internal failure').category).toBe('unknown');
  });

  test('classifies missing API key messages without quadratic backtracking on large failed assistant payloads', () => {
    expect(classifyTurnFailure('Error: Missing OpenAI API key for provider').category).toBe('auth');
    expect(classifyTurnFailure('missing ANTHROPIC_API_KEY').category).toBe('auth');

    const pathological = 'missing '.repeat(30_000);
    const t0 = performance.now();
    const res = classifyTurnFailure(pathological);
    const elapsedMs = performance.now() - t0;
    expect(res.category).toBe('unknown');
    expect(elapsedMs).toBeLessThan(100);
  });
});
