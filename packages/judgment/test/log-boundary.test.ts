// Proves: Whatever the port underneath throws, its text, cause and extra properties never reach the decision log on disk or the error shown.
// Red when: An exception's message, cause or properties are written into the decision log or kept on the error returned.
import { describe, expect, test } from 'bun:test';
import {
  defineBattery,
  judge,
  JudgmentError,
  SqliteDecisionLog,
  STAKES_BANDS,
  withDecisionLog,
  yesNo,
  type JudgmentPort,
} from '../src/index.ts';

const SECRET = 'Bearer sk-secret-provider-body';
const request = { state: 'private state', questions: { q: { type: 'noul', instructions: 'Q?' } } } as const;
const rejecting = (error: unknown): JudgmentPort => ({ model: 'jev-1.13.0', async ask() { throw error; } });
const exposedError = (error: unknown) => {
  expect(error).toBeInstanceOf(JudgmentError);
  const failure = error as JudgmentError;
  expect(failure.cause).toBeUndefined();
  expect(`${failure.message}\n${failure.stack}\n${JSON.stringify(failure)}`).not.toContain(SECRET);
  return failure;
};

describe('recording port trust boundary', () => {
  test.each([
    new Error(SECRET, { cause: new Error(SECRET) }),
    SECRET,
    { toString() { throw new Error(SECRET); }, rawBody: SECRET },
    new JudgmentError('rejected', SECRET, { cause: new Error(SECRET), status: 403, requestId: 'req-rejected' }),
  ])('replaces all upstream failure text without retaining causes or coercing thrown values', async (upstream) => {
    using log = new SqliteDecisionLog(':memory:');
    const error = exposedError(await withDecisionLog(rejecting(upstream), log).ask(request).catch((e: unknown) => e));
    expect(error.kind).toBe(upstream instanceof JudgmentError ? 'rejected' : 'internal');
    if (upstream instanceof JudgmentError) {
      expect(error.status).toBe(403);
      expect(error.requestId).toBe('req-rejected');
    }
    expect(log.query({ status: 'failed' })).toHaveLength(1);
    expect(JSON.stringify(log.query())).not.toContain(SECRET);
  });

  test('SqliteDecisionLog exposes idempotent close() alias for Symbol.dispose', () => {
    const log = new SqliteDecisionLog(':memory:');
    expect(typeof log.close).toBe('function');
    log.close();
    // Second close / dispose must be a safe no-op
    expect(() => log.close()).not.toThrow();
    expect(() => log[Symbol.dispose]()).not.toThrow();
  });

  test('withDecisionLog preserves reason: deadline-missed on TimeoutError, judge deadlineMs, and unavailable timeout errors without leaking on manual aborts', async () => {
    using log = new SqliteDecisionLog(':memory:');

    // 1. Pre-aborted DOMException('TimeoutError') signal (same reason produced by AbortSignal.timeout / judge deadlineMs)
    const timedOutController = new AbortController();
    timedOutController.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    const preTimedOutErr = await withDecisionLog(rejecting(new Error('should not run')), log)
      .ask({ ...request, signal: timedOutController.signal })
      .catch((e: unknown) => e);
    expect(preTimedOutErr).toBeInstanceOf(JudgmentError);
    expect((preTimedOutErr as JudgmentError).kind).toBe('unavailable');
    expect((preTimedOutErr as JudgmentError).reason).toBe('deadline-missed');

    // 2. In-flight inner.ask rejecting with JudgmentError('unavailable', ..., { reason: 'deadline-missed' }) while signal timed out
    const deadlineController = new AbortController();
    const slowPort: JudgmentPort = {
      model: 'jev-1.13.0',
      async ask(req) {
        deadlineController.abort(new DOMException('The decision deadline passed.', 'TimeoutError'));
        if (req.signal?.aborted) {
          throw new JudgmentError('unavailable', 'upstream timeout text', { reason: 'deadline-missed' });
        }
        throw new Error('unreachable');
      },
    };
    const inFlightErr = await withDecisionLog(slowPort, log)
      .ask({ ...request, signal: deadlineController.signal })
      .catch((e: unknown) => e);
    expect(inFlightErr).toBeInstanceOf(JudgmentError);
    expect((inFlightErr as JudgmentError).kind).toBe('unavailable');
    expect((inFlightErr as JudgmentError).reason).toBe('deadline-missed');
    expect((inFlightErr as JudgmentError).message).not.toContain('upstream timeout text');

    // 3. In-flight inner.ask rejecting with generic AbortError while signal timed out via DOMException('TimeoutError')
    const abortOnTimeoutController = new AbortController();
    const abortingOnTimeoutPort: JudgmentPort = {
      model: 'jev-1.13.0',
      async ask() {
        abortOnTimeoutController.abort(new DOMException('Timed out.', 'TimeoutError'));
        throw new JudgmentError('aborted', 'cancelled');
      },
    };
    const abortTimeoutErr = await withDecisionLog(abortingOnTimeoutPort, log)
      .ask({ ...request, signal: abortOnTimeoutController.signal })
      .catch((e: unknown) => e);
    expect(abortTimeoutErr).toBeInstanceOf(JudgmentError);
    expect((abortTimeoutErr as JudgmentError).kind).toBe('unavailable');
    expect((abortTimeoutErr as JudgmentError).reason).toBe('deadline-missed');

    // 4. End-to-end judge({ deadlineMs }) hitting deadline against a withDecisionLog-wrapped port
    const testBattery = defineBattery({
      name: 'test.deadline-battery',
      version: 1,
      description: 'Test deadline battery',
      accuracyFloor: 0.8,
      items: { q: yesNo('Q?', STAKES_BANDS.medium.yesNo) },
      fixtures: [{ name: 'ok', state: { v: 1 }, expect: { q: 'yes' } }],
    });
    const hangingPort: JudgmentPort = {
      model: 'jev-1.13.0',
      ask(req) {
        return new Promise((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => {
            reject(new JudgmentError('unavailable', 'timed out', { reason: 'deadline-missed' }));
          }, { once: true });
        });
      },
    };
    const logged = withDecisionLog(hangingPort, log);
    const judgeOutcome = await judge({
      port: logged,
      site: 'test.deadline',
      battery: testBattery,
      deadlineMs: 5,
      state: { v: 1 },
      settle: () => 'ok',
      fallback: () => 'fallback',
    });
    expect(judgeOutcome.source).toBe('fallback');
    expect(judgeOutcome.why).toBe('deadline');
    const judgeEntry = log.query({ status: 'failed' }).find((e) => e.context?.['site'] === 'test.deadline');
    expect(judgeEntry?.status).toBe('failed');
    if (judgeEntry?.status === 'failed') {
      expect(judgeEntry.error.kind).toBe('unavailable');
      expect(judgeEntry.error.reason).toBe('deadline-missed');
    }

    // 5. Manual non-timeout abort MUST stay kind: 'aborted' with reason: undefined (never inherits rate-limited)
    const manualController = new AbortController();
    const manualPort: JudgmentPort = {
      model: 'jev-1.13.0',
      async ask() {
        manualController.abort(new Error('user cancelled'));
        throw new JudgmentError('unavailable', 'rate limited', { reason: 'rate-limited' });
      },
    };
    const manualErr = await withDecisionLog(manualPort, log)
      .ask({ ...request, signal: manualController.signal })
      .catch((e: unknown) => e);
    expect(manualErr).toBeInstanceOf(JudgmentError);
    expect((manualErr as JudgmentError).kind).toBe('aborted');
    expect((manualErr as JudgmentError).reason).toBeUndefined();

    // Persisted SQLite log entries retain reason: 'deadline-missed' for the 4 timeout failures
    const failedEntries = log.query({ status: 'failed' });
    const deadlineEntries = failedEntries.filter((e) => e.status === 'failed' && e.error.reason === 'deadline-missed');
    expect(deadlineEntries.length).toBeGreaterThanOrEqual(4);
  });
});
