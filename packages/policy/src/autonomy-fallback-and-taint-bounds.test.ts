import { describe, expect, test } from 'bun:test';
import { JudgmentError, type JudgmentPort } from '@goodvibes/judgment';
import {
  createJudgmentPolicyEvaluator,
  PolicyGate,
  type JevEvaluator,
  type PolicyRequest,
} from './index.ts';

function makeBaseReq(overrides: Partial<PolicyRequest> = {}): PolicyRequest {
  return {
    sessionId: 'sess-k-fallback',
    workspaceRoot: '/tmp/ws-k',
    toolName: 'write',
    riskClass: 'write',
    summary: 'Update src/app.ts',
    targetPaths: ['/tmp/ws-k/src/app.ts'],
    mode: 'jev-decides',
    ...overrides,
  };
}

describe('& Graceful Model-Free Autonomy Fallback', () => {
  test('an admin tool the user allowed by name runs, and a deny rule wins over it', async () => {
    const gate = new PolicyGate();
    gate.remember({
      scope: 'always',
      sessionId: 'sess-admin',
      workspaceRoot: '/tmp/ws-k',
      toolName: 'admin_config_tool',
      action: 'allow',
    });
    const allowRes = await gate.evaluate({
      sessionId: 'sess-admin',
      workspaceRoot: '/tmp/ws-k',
      toolName: 'admin_config_tool',
      riskClass: 'admin',
      summary: 'Modify system daemon config',
      mode: 'ask',
    });
    expect(allowRes.action).toBe('allow');

    gate.remember({
      scope: 'always',
      sessionId: 'sess-admin',
      workspaceRoot: '/tmp/ws-k',
      toolName: 'admin_config_tool',
      action: 'deny',
    });
    const denyRes = await gate.evaluate({
      sessionId: 'sess-admin',
      workspaceRoot: '/tmp/ws-k',
      toolName: 'admin_config_tool',
      riskClass: 'admin',
      summary: 'Modify system daemon config',
      mode: 'ask',
    });
    expect(denyRes.action).toBe('deny');
  });

  test('however the decision model is missing or fails, Medium asks and High acts like Max, but for work of which nothing says whose it is', async () => {
    const unknown = makeBaseReq({ mode: 'jev-decides' });
    const medium = makeBaseReq({ mode: 'jev-decides', turnInputParty: { party: 'owner' }, autonomyLevel: 'medium' });
    const high = makeBaseReq({ mode: 'jev-decides', turnInputParty: { party: 'owner' }, autonomyLevel: 'high' });
    const expectFallback = async (gate: PolicyGate, label: string, reason: string): Promise<void> => {
      expect(await gate.evaluate(medium), `${label} medium`).toMatchObject({ action: 'ask', modelUnavailableReason: reason });
      expect(await gate.evaluate(high), `${label} high`).toMatchObject({ action: 'allow', modelUnavailableReason: reason });
      expect(await gate.evaluate(unknown), `${label} unknown`).toMatchObject({ action: 'ask', modelUnavailableReason: reason });
    };

    // 1. Unconfigured evaluator (`jev: undefined`)
    await expectFallback(new PolicyGate(), 'unconfigured', 'unconfigured');

    // 2. All JudgmentPort failure modes via createJudgmentPolicyEvaluator -> readGateAction -> PolicyGate
    const failureCases: ReadonlyArray<{ readonly label: string; readonly port: JudgmentPort; readonly expectedReason: string }> = [
      {
        label: 'offline / network error',
        port: {
          model: 'offline-stub',
          async ask() {
            throw new JudgmentError('unavailable', 'ECONNREFUSED 127.0.0.1:11434', { reason: 'unreachable' });
          },
        },
        expectedReason: 'unreachable',
      },
      {
        label: 'timeout',
        port: {
          model: 'timeout-stub',
          async ask() {
            throw new JudgmentError('unavailable', 'Request timed out', { reason: 'endpoint-timeout' });
          },
        },
        expectedReason: 'endpoint-timeout',
      },
      {
        label: 'HTTP 401 rejected',
        port: {
          model: 'http401-stub',
          async ask() {
            throw new JudgmentError('rejected', 'Unauthorized', { status: 401 });
          },
        },
        expectedReason: 'rejected:http-401',
      },
      {
        label: 'HTTP 503 server error',
        port: {
          model: 'http503-stub',
          async ask() {
            throw new JudgmentError('unavailable', 'Service Unavailable', { status: 503 });
          },
        },
        expectedReason: 'unavailable:http-503',
      },
      {
        label: 'HTTP 429 rate limit',
        port: {
          model: 'http429-stub',
          async ask() {
            throw new JudgmentError('unavailable', 'Too Many Requests', { status: 429, reason: 'rate-limited', retryAfterMs: 30_000 });
          },
        },
        expectedReason: 'rate-limited',
      },
      {
        label: 'circuit breaker / cooldown open',
        port: {
          model: 'circuit-stub',
          async ask() {
            throw new JudgmentError('unavailable', 'Targets cooling down', { reason: 'targets-slow' });
          },
        },
        expectedReason: 'targets-slow',
      },
      {
        label: 'aborted judgment call',
        port: {
          model: 'abort-stub',
          async ask() {
            throw new JudgmentError('aborted', 'Judgment aborted');
          },
        },
        expectedReason: 'aborted',
      },
      {
        label: 'malformed response error',
        port: {
          model: 'malformed-err-stub',
          async ask() {
            throw new JudgmentError('invalid-response', 'Malformed JSON body', { reason: 'malformed-response' });
          },
        },
        expectedReason: 'malformed-response',
      },
      {
        label: 'malformed probability (NaN) resolved by broken port',
        port: {
          model: 'nan-prob-stub',
          async ask(askReq) {
            const answers: Record<string, unknown> = {};
            for (const k of Object.keys(askReq.questions)) {
              answers[k] = { type: 'yes_no', answer: 'no', yes: Number.NaN, no: Number.NaN };
            }
            return { model: 'nan-prob-stub', answers, usage: { input_tokens: 1, output_tokens: 1 } } as never;
          },
        },
        expectedReason: 'invalid-response',
      },
      {
        label: 'raw synchronous throw from port.ask',
        port: {
          model: 'throw-stub',
          ask() {
            throw new Error('unexpected transport crash');
          },
        },
        expectedReason: 'unexpected transport crash',
      },
    ];

    for (const fc of failureCases) {
      const gate = new PolicyGate({ jev: createJudgmentPolicyEvaluator(fc.port) });
      await expectFallback(gate, fc.label, fc.expectedReason);
      expect(gate.isModelFailing(), fc.label).toBe(true);
    }

    // 3. Faulty custom JevEvaluator returning malformed verdict or throwing directly
    const malformedJev: JevEvaluator = {
      async evaluate() {
        return { verdict: 'allow-everything-invalid' as 'allow', reason: 'bogus' };
      },
    };
    await expectFallback(new PolicyGate({ jev: malformedJev }), 'malformed verdict', 'malformed-response');

    const throwingJev: JevEvaluator = {
      async evaluate() {
        throw new Error('custom evaluator exploded');
      },
    };
    await expectFallback(new PolicyGate({ jev: throwingJev }), 'throwing evaluator', 'custom evaluator exploded');
  });

  test('Model-free autonomy modes (off/plan, low/ask, max/just-vibes, yolo) NEVER call JevEvaluator', async () => {
    let jevCalls = 0;
    const spyJev: JevEvaluator = {
      async evaluate() {
        jevCalls += 1;
        return { verdict: 'allow', reason: 'spy' };
      },
    };
    const gate = new PolicyGate({ jev: spyJev });

    const planRes = await gate.evaluate(makeBaseReq({ mode: 'plan' }));
    expect(planRes.action).toBe('deny');

    const askRes = await gate.evaluate(makeBaseReq({ mode: 'ask' }));
    expect(askRes.action).toBe('ask');

    const maxRes = await gate.evaluate(makeBaseReq({ mode: 'just-vibes' }));
    expect(maxRes.action).toBe('allow');

    const yoloRes = await gate.evaluate(makeBaseReq({ mode: 'yolo' }));
    expect(yoloRes.action).toBe('allow');

    expect(jevCalls).toBe(0);
  });
});
