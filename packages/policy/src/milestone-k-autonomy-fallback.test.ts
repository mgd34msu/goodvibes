import { describe, expect, test } from 'bun:test';
import { JudgmentError, type JudgmentPort } from '@goodvibes/judgment';
import { hasSensitiveStructuredRawInput } from './gate-reading.ts';
import {
  createJudgmentPolicyEvaluator,
  findContentTaint,
  judgmentInputProblem,
  PolicyGate,
  readGateAction,
  resolveAutonomousAction,
  type JevEvaluator,
  type PolicyDecision,
  type PolicyRequest,
  type TaintSource,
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

describe('Milestone K Area 7 Burndown & Graceful Model-Free Autonomy Fallback', () => {
  test('A7-R17-1: judgmentInputProblem and hasSensitiveStructuredRawInput enforce O(1) node budget, skip sparse holes, and reject index getters without invoking them', () => {
    // 1. Huge sparse array rejected O(1)
    const hugeSparse = new Array<unknown>(10_000_000);
    expect(judgmentInputProblem(hugeSparse)).toMatch(/exceeds 512 elements/);
    expect(hasSensitiveStructuredRawInput(hugeSparse, '[]', [])).toBe(true);

    // 2. Huge plain object (>512 keys) rejected before reading descriptors
    const hugeObj: Record<string, number> = {};
    for (let i = 0; i < 600; i += 1) hugeObj[`k${i}`] = i;
    expect(judgmentInputProblem(hugeObj)).toMatch(/exceeds 512 keys/);

    // 3. Own array index getter rejected without invoking getter
    let getterHits = 0;
    const arrWithGetter: unknown[] = [];
    Object.defineProperty(arrWithGetter, 0, {
      enumerable: true,
      configurable: true,
      get() {
        getterHits += 1;
        return 'boom';
      },
    });
    expect(judgmentInputProblem(arrWithGetter)).toMatch(/no getters/);
    expect(hasSensitiveStructuredRawInput(arrWithGetter, '["boom"]', [])).toBe(true);
    expect(getterHits).toBe(0);

    // 4. Sparse hole does NOT invoke prototype getter
    let protoHits = 0;
    Object.defineProperty(Array.prototype, 0, {
      configurable: true,
      get() {
        protoHits += 1;
        return 'proto-leak';
      },
    });
    try {
      const sparse: unknown[] = [];
      sparse[1] = 'safe';
      expect(judgmentInputProblem(sparse)).toMatch(/sparse holes/);
      expect(hasSensitiveStructuredRawInput(sparse, '[null,"safe"]', [])).toBe(false);
      expect(protoHits).toBe(0);
    } finally {
      delete (Array.prototype as unknown as Record<number, unknown>)[0];
    }
  });

  test('A7-R17-3: content-taint clearedSourceMemo hashes tuples and caps per-source entries at 256 FIFO', async () => {
    let askCalls = 0;
    const cleanPort: JudgmentPort = {
      model: 'stub-taint',
      async ask(req) {
        askCalls += 1;
        const answers: Record<string, unknown> = {};
        for (const key of Object.keys(req.questions)) {
          answers[key] = { type: 'noul', noul: 0.02 };
        }
        return { model: 'stub-taint', answers, usage: { input_tokens: 10, output_tokens: 2 } } as never;
      },
    };
    const source: TaintSource = {
      surface: 'web',
      origin: 'https://example.test/doc',
      text: 'External untrusted page text about completely unrelated weather forecasts in Antarctica.',
    };

    // Fill 260 distinct clean field values -> exceeds 256 cap so item #0 is evicted FIFO while item #259 remains cached
    for (let i = 0; i < 260; i += 1) {
      const findings = await findContentTaint({ body: `clean local report #${i}` }, [source], { port: cleanPort });
      expect(findings).toEqual([]);
    }
    expect(askCalls).toBe(260);

    // Recent entry (#259) is still memoized -> 0 additional calls
    const recentHit = await findContentTaint({ body: 'clean local report #259' }, [source], { port: cleanPort });
    expect(recentHit).toEqual([]);
    expect(askCalls).toBe(260);

    // Oldest entry (#0) was evicted FIFO -> triggers 1 fresh call
    const evictedMiss = await findContentTaint({ body: 'clean local report #0' }, [source], { port: cleanPort });
    expect(evictedMiss).toEqual([]);
    expect(askCalls).toBe(261);
  });

  test('A7-R17-4: PolicyGate.matchMemory never honors remembered allow rules for riskClass=admin while preserving deny rules', async () => {
    const gate = new PolicyGate();
    gate.remember({
      scope: 'always',
      sessionId: 'sess-admin',
      workspaceRoot: '/tmp/ws-k',
      toolName: 'admin_config_tool',
      action: 'allow',
    });
    const askRes = await gate.evaluate({
      sessionId: 'sess-admin',
      workspaceRoot: '/tmp/ws-k',
      toolName: 'admin_config_tool',
      riskClass: 'admin',
      summary: 'Modify system daemon config',
      mode: 'ask',
    });
    expect(askRes.action).toBe('ask');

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

  test('Graceful model-free fallback: medium (jev-decides) falls back to low autonomy (ask) on EVERY model failure mode without crashing or failing open', async () => {
    const req = makeBaseReq({ mode: 'jev-decides' });

    // 1. Unconfigured evaluator (`jev: undefined`)
    const unconfiguredGate = new PolicyGate();
    const unconfRes = await unconfiguredGate.evaluate(req);
    expect(unconfRes.action).toBe('ask');
    if (unconfRes.action === 'ask') {
      expect(unconfRes.fallbackAutonomyLevel).toBe('low');
      expect(unconfRes.modelUnavailableReason).toBe('unconfigured');
    }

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
      const res = await gate.evaluate(req);
      expect(res.action, `case ${fc.label}`).toBe('ask');
      if (res.action === 'ask') {
        expect(res.fallbackAutonomyLevel, `case ${fc.label}`).toBe('low');
        expect(res.modelUnavailableReason, `case ${fc.label}`).toBe(fc.expectedReason);
        expect(res.hardBoundary, `case ${fc.label}`).toBe(true);
      }

      // Direct readGateAction also reports clean fallback metadata
      const summary = await readGateAction(fc.port, req);
      expect(summary.verdict, `readGateAction ${fc.label}`).toBe('ask');
      expect(summary.fallbackAutonomyLevel, `readGateAction ${fc.label}`).toBe('low');
      expect(summary.modelUnavailableReason, `readGateAction ${fc.label}`).toBe(fc.expectedReason);
    }

    // 3. Faulty custom JevEvaluator returning malformed verdict or throwing directly
    const malformedJev: JevEvaluator = {
      async evaluate() {
        return { verdict: 'allow-everything-invalid' as 'allow', reason: 'bogus' };
      },
    };
    const malformedGate = new PolicyGate({ jev: malformedJev });
    const malformedRes = await malformedGate.evaluate(req);
    expect(malformedRes.action).toBe('ask');
    if (malformedRes.action === 'ask') {
      expect(malformedRes.fallbackAutonomyLevel).toBe('low');
      expect(malformedRes.modelUnavailableReason).toBe('malformed-response');
    }

    const throwingJev: JevEvaluator = {
      async evaluate() {
        throw new Error('custom evaluator exploded');
      },
    };
    const throwingGate = new PolicyGate({ jev: throwingJev });
    const throwingRes = await throwingGate.evaluate(req);
    expect(throwingRes.action).toBe('ask');
    if (throwingRes.action === 'ask') {
      expect(throwingRes.fallbackAutonomyLevel).toBe('low');
      expect(throwingRes.modelUnavailableReason).toBe('custom evaluator exploded');
    }
  });

  test('Graceful model-free fallback: high (resolveAutonomousAction profile=autonomous) falls back cleanly to defer + low autonomy on EVERY model failure mode', async () => {
    const req = makeBaseReq({ mode: 'jev-decides' });
    const softAsk: PolicyDecision = {
      action: 'ask',
      reason: 'Confirm workspace write.',
      decidedBy: 'jev',
    };

    // 1. Unconfigured port (`undefined`)
    const noPortRes = await resolveAutonomousAction(req, softAsk, { profile: 'autonomous', port: undefined });
    expect(noPortRes.kind).toBe('defer');
    if (noPortRes.kind === 'defer') {
      expect(noPortRes.requiresOwnerApproval).toBe(true);
      expect(noPortRes.fallbackAutonomyLevel).toBe('low');
      expect(noPortRes.modelUnavailableReason).toBe('unconfigured');
    }

    // 2. Failing / throwing / 429 / 500 / timeout / circuit-open / malformed ports
    const failingPorts: ReadonlyArray<{ readonly label: string; readonly port: JudgmentPort; readonly expectedReason: string }> = [
      {
        label: 'offline',
        port: { model: 'm', async ask() { throw new JudgmentError('unavailable', 'offline', { reason: 'unreachable' }); } },
        expectedReason: 'unreachable',
      },
      {
        label: '429 rate limit',
        port: { model: 'm', async ask() { throw new JudgmentError('unavailable', '429', { status: 429, reason: 'rate-limited' }); } },
        expectedReason: 'rate-limited',
      },
      {
        label: '500 internal error',
        port: { model: 'm', async ask() { throw new JudgmentError('unavailable', '500', { status: 500 }); } },
        expectedReason: 'unavailable:http-500',
      },
      {
        label: 'timeout',
        port: { model: 'm', async ask() { throw new JudgmentError('unavailable', 'timeout', { reason: 'endpoint-timeout' }); } },
        expectedReason: 'endpoint-timeout',
      },
      {
        label: 'circuit open',
        port: { model: 'm', async ask() { throw new JudgmentError('unavailable', 'cooldown', { reason: 'targets-slow' }); } },
        expectedReason: 'targets-slow',
      },
      {
        label: 'aborted',
        port: { model: 'm', async ask() { throw new JudgmentError('aborted', 'cancelled'); } },
        expectedReason: 'aborted',
      },
      {
        label: 'malformed NaN confidence/probability',
        port: {
          model: 'm',
          async ask(askReq) {
            const answers: Record<string, unknown> = {};
            for (const [k, q] of Object.entries(askReq.questions)) {
              if (q.type === 'choice') {
                answers[k] = { type: 'choice', choice: 'proceed', confidence: Number.NaN, probabilities: { proceed: Number.NaN, ask_owner: 0, refuse: 0 } };
              } else {
                answers[k] = { type: 'yes_no', answer: 'no', yes: Number.NaN, no: Number.NaN };
              }
            }
            return { model: 'm', answers, usage: { input_tokens: 1, output_tokens: 1 } } as never;
          },
        },
        expectedReason: 'invalid-response',
      },
    ];

    for (const fp of failingPorts) {
      const res = await resolveAutonomousAction(req, softAsk, { profile: 'autonomous', port: fp.port });
      expect(res.kind, `autonomous ${fp.label}`).toBe('defer');
      if (res.kind === 'defer') {
        expect(res.requiresOwnerApproval, `autonomous ${fp.label}`).toBe(true);
        expect(res.fallbackAutonomyLevel, `autonomous ${fp.label}`).toBe('low');
        expect(res.modelUnavailableReason, `autonomous ${fp.label}`).toBe(fp.expectedReason);
      }
    }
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
