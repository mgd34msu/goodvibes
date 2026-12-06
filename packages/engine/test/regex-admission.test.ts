// Proves: A pattern in an untrusted schema (an MCP tool, a contract response) stalls the thread that every message runs on; a deny rule with a pattern stops applying when no decision model is reachable.
// Red when: A pattern with nested or adjacent repeats is handed to the native engine on the calling thread, or a deny rule's pattern matcher needs a judgment service and stops matching without one.
/**
 * A regular expression that can stall the thread is never run natively.
 *
 * Schema patterns (tool arguments, contract responses) run on the calling
 * thread only when `isLinearSchemaPattern` proves them linear; anything else
 * is refused by the synchronous validator and evaluated by the asynchronous
 * one in the isolated executor. The shipped contract patterns stay on the fast
 * path and give exactly the native verdict; validation cannot be bypassed by a
 * deep or cyclic schema; and an owner's deny rule with a pattern matcher denies
 * without any judgment service.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { admitRegex, createSharedRegexTester, installJudgmentPort, RegexAdmissionError } from '@goodvibes/engine/errors';
import { firstJsonSchemaFailure, firstJsonSchemaFailureAsync } from '../transport-http/src/client-plumbing.ts';
import { LayeredPolicyEvaluator } from '../platform/src/platform/runtime/permissions/evaluator.ts';

let previous: ReturnType<typeof installJudgmentPort>;
beforeEach(() => { previous = installJudgmentPort(undefined); });
afterEach(() => { installJudgmentPort(previous); });

describe('a stalling pattern does not run on the calling thread', () => {
  test('the synchronous validator refuses a stalling pattern instead of running it; the isolated one evaluates it', async () => {
    // The values match, so a native run would report no failure.
    for (const [source, value] of [['^(a+)+$', 'aaaa'], ['^a{0,255}a{0,255}$', 'aaaa'], ['^\\w{1,100}\\d{1,100}$', 'ab12']] as const) {
      const schema = { type: 'string', pattern: source };
      expect(firstJsonSchemaFailure(schema, value), source).toBeDefined();
      expect(await firstJsonSchemaFailureAsync(schema, value), source).toBeUndefined();
      expect(await firstJsonSchemaFailureAsync(schema, `${value}!`), source).toBeDefined();
    }
  });
});

test('an owner deny rule with a pattern matcher denies with no judgment service', async () => {
  const rule = { type: 'arg-shape' as const, id: 'deny', origin: 'user' as const, effect: 'deny' as const, toolPattern: 'read', argMatchers: { path: '/private/' } };
  const evaluator = new LayeredPolicyEvaluator({ mode: 'default', rules: [rule], defaultEffect: 'allow' });
  expect((await evaluator.evaluateAsync('read', { path: 'private' }, 'read')).allowed).toBe(false);
  expect((await evaluator.evaluateAsync('read', { path: 'public' }, 'read')).allowed).toBe(true);
});

/** Runs `fn` while `new Worker(...)` spawns a real Bun Worker that exits cleanly (`close` without `error`) on its first message. */
async function withSilentCloseWorker<T>(fn: () => Promise<T>): Promise<T> {
  const RealWorker = globalThis.Worker;
  const exitingUrl = URL.createObjectURL(new Blob(['onmessage = () => process.exit(0);'], { type: 'text/javascript' }));
  class SilentCloseWorker extends RealWorker {
    constructor(_scriptURL: string | URL, options?: WorkerOptions) {
      super(exitingUrl, options);
    }
  }
  globalThis.Worker = SilentCloseWorker as typeof Worker;
  try {
    return await fn();
  } finally {
    globalThis.Worker = RealWorker;
    URL.revokeObjectURL(exitingUrl);
  }
}

describe('isolated regex worker lifecycle and concurrency', () => {
  test('admitRegex and createSharedRegexTester reject on silent Worker close without hanging', async () => {
    await withSilentCloseWorker(async () => {
      await using regex = await admitRegex('hello', '', { operation: 'silent-close-admit' });
      const [first, second] = await Promise.allSettled([regex.test('hello'), regex.test('hello')]);
      expect(first.status).toBe('rejected');
      expect(second.status).toBe('rejected');
      if (first.status === 'rejected') expect(first.reason).toBeInstanceOf(RegexAdmissionError);
      if (second.status === 'rejected') expect(second.reason).toBeInstanceOf(RegexAdmissionError);
    });

    await using shared = createSharedRegexTester({ operation: 'silent-close-shared' });
    await withSilentCloseWorker(async () => {
      await expect(shared.test('hello', 'hello')).rejects.toBeInstanceOf(RegexAdmissionError);
    });
    // Once workers are healthy again, the shared tester recovers on the next call.
    expect(await shared.test('hello', 'hello')).toBe(true);
    expect(await shared.test('hello', 'world')).toBe(false);
  });

  test('admitRegex and createSharedRegexTester enforce timeoutMs on catastrophic patterns', async () => {
    const catastrophicInput = `${'a'.repeat(35)}!`;
    await using regex = await admitRegex('^(a+)+$', '', { operation: 'catastrophic-admit', timeoutMs: 120 });
    await expect(regex.test(catastrophicInput)).rejects.toBeInstanceOf(RegexAdmissionError);

    await using shared = createSharedRegexTester({ operation: 'catastrophic-shared', timeoutMs: 120 });
    await expect(shared.test('^(a+)+$', catastrophicInput)).rejects.toBeInstanceOf(RegexAdmissionError);

    // Separate recovery check with a one-shot wedged worker and generous timeout so cold Bun Worker respawn never races 120ms under CI load.
    const RealWorker = globalThis.Worker;
    const wedgedUrl = URL.createObjectURL(new Blob(['onmessage = () => {};'], { type: 'text/javascript' }));
    let wedgedOnce = false;
    class OneShotWedgedWorker extends RealWorker {
      constructor(scriptURL: string | URL, options?: WorkerOptions) {
        if (!wedgedOnce) {
          wedgedOnce = true;
          super(wedgedUrl, options);
        } else {
          super(scriptURL, options);
        }
      }
    }
    globalThis.Worker = OneShotWedgedWorker as typeof Worker;
    try {
      await using recovery = createSharedRegexTester({ operation: 'catastrophic-shared-recovery', timeoutMs: 1_000 });
      await expect(recovery.test('^wedged$', 'wedged')).rejects.toBeInstanceOf(RegexAdmissionError);
      // Shared tester starts a fresh healthy worker after terminating the wedged one.
      expect(await recovery.test('^ok$', 'ok')).toBe(true);
    } finally {
      globalThis.Worker = RealWorker;
      URL.revokeObjectURL(wedgedUrl);
    }
  });

  test('ten concurrent admitRegex instances resolve cleanly in parallel', async () => {
    const verdicts = await Promise.all(
      Array.from({ length: 10 }, async (_, index) => {
        await using regex = await admitRegex(`^item-${index}$`, '', { operation: `concurrent-${index}`, timeoutMs: 5_000 });
        const matched = await regex.test(`item-${index}`);
        const missed = await regex.test(`other-${index}`);
        return matched && !missed;
      }),
    );
    expect(verdicts).toEqual(Array.from({ length: 10 }, () => true));
  });

  test('aborting call #1 while call #2 awaits createSharedRegexTester does not prematurely unref the worker', async () => {
    const RealWorker = globalThis.Worker;
    const events: string[] = [];
    let secondId: number | undefined;
    let onFirstPost: (() => void) | undefined;

    class TrackedWorker extends RealWorker {
      constructor(scriptURL: string | URL, options?: WorkerOptions) {
        super(scriptURL, options);
        this.addEventListener('message', (event: MessageEvent) => {
          const data = event.data as { id?: number } | null;
          if (typeof data?.id === 'number') events.push(`reply:${data.id}`);
        });
      }
      override postMessage(message: unknown): void {
        const req = message as { id?: number; source?: string } | null;
        if (req?.source === '^first$') {
          events.push('post:first');
          onFirstPost?.();
        } else if (req?.source === '^second$') {
          secondId = req.id;
          events.push('post:second');
        }
        super.postMessage(message);
      }
      ref(): void {
        events.push('ref');
        (RealWorker.prototype as unknown as { ref?: () => void }).ref?.call(this);
      }
      unref(): void {
        events.push('unref');
        (RealWorker.prototype as unknown as { unref?: () => void }).unref?.call(this);
      }
    }

    globalThis.Worker = TrackedWorker as typeof Worker;
    try {
      await using shared = createSharedRegexTester({ operation: 'abort-race-shared', timeoutMs: 5_000 });
      // Warm up the worker so `currentWorker` is already resolved for both concurrent calls.
      expect(await shared.test('^warm$', 'warm')).toBe(true);
      events.length = 0;

      const abortFirst = new AbortController();
      onFirstPost = () => abortFirst.abort();
      const firstPromise = shared.test('^first$', 'first', abortFirst.signal);
      const secondPromise = shared.test('^second$', 'second');

      await expect(firstPromise).rejects.toBeInstanceOf(RegexAdmissionError);
      expect(await secondPromise).toBe(true);
      expect(secondId).toBeDefined();

      const postSecondIdx = events.indexOf('post:second');
      const replySecondIdx = events.indexOf(`reply:${secondId!}`);
      expect(postSecondIdx).toBeGreaterThanOrEqual(0);
      expect(replySecondIdx).toBeGreaterThan(postSecondIdx);
      const between = events.slice(postSecondIdx + 1, replySecondIdx);
      expect(between).not.toContain('unref');
    } finally {
      globalThis.Worker = RealWorker;
    }
  });
});
