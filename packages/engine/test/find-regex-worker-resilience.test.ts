// Proves: `find` content, files and symbols searches cannot hang forever on a wedged/catastrophic regex or a silently exiting Bun Worker, and honour time-budget checks before ripgrep and batch regex flushes.
// Red when: `find` omits a finite regex timeout, ignores `timeout_ms` during regex execution, hangs on a Worker `close` event, or starts a new regex batch after `shouldContinue()` turns false.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RegexAdmissionError } from '@goodvibes/engine/errors';
import { createFindTool } from '../platform/src/platform/tools/find/executor.ts';
import { executeContentQuery } from '../platform/src/platform/tools/find/content.ts';
import {
  DEFAULT_FIND_REGEX_TIMEOUT_MS,
  FindRuntimeService,
  resolveFindRegexTimeoutMs,
} from '../platform/src/platform/tools/find/shared.ts';

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gv-find-regex-resilience-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function withWorkerScript<T>(script: string, fn: () => Promise<T>): Promise<T> {
  const RealWorker = globalThis.Worker;
  const workerUrl = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
  class CustomWorker extends RealWorker {
    constructor(_scriptURL: string | URL, options?: WorkerOptions) {
      super(workerUrl, options);
    }
  }
  globalThis.Worker = CustomWorker as typeof Worker;
  try {
    return await fn();
  } finally {
    globalThis.Worker = RealWorker;
    URL.revokeObjectURL(workerUrl);
  }
}

async function withSilentCloseWorker<T>(fn: () => Promise<T>): Promise<T> {
  return withWorkerScript('onmessage = () => process.exit(0);', fn);
}

async function withWedgedWorker<T>(fn: () => Promise<T>): Promise<T> {
  return withWorkerScript('onmessage = () => {};', fn);
}

describe('find bounded regex timeouts and worker resilience', () => {
  test('resolveFindRegexTimeoutMs defaults to a finite ceiling and honours caller budget', () => {
    expect(resolveFindRegexTimeoutMs({})).toBe(DEFAULT_FIND_REGEX_TIMEOUT_MS);
    expect(resolveFindRegexTimeoutMs({ remainingBudgetMs: () => 250 })).toBe(250);
    expect(resolveFindRegexTimeoutMs({ remainingBudgetMs: () => 5 })).toBe(100);
    expect(resolveFindRegexTimeoutMs({ remainingBudgetMs: () => 60_000 })).toBe(60_000);
    expect(resolveFindRegexTimeoutMs({ regexTimeoutMs: 400 })).toBe(400);
    expect(resolveFindRegexTimeoutMs({ regexTimeoutMs: 400, remainingBudgetMs: () => 150 })).toBe(150);
  });

  test('find content enforces a bounded regex deadline on wedged workers with or without timeout_ms', async () => {
    const root = makeTempProject();
    writeFileSync(join(root, 'trap.txt'), 'wedged-pattern line\n', 'utf8');

    // Direct content query with explicit regexTimeoutMs (and no timeout_ms) fails cleanly instead of hanging.
    const runtime = new FindRuntimeService({ ripgrep: null });
    await withWedgedWorker(async () => {
      await expect(
        executeContentQuery(
          { id: 'q1', mode: 'content', pattern: 'wedged-pattern' },
          {},
          runtime,
          root,
          undefined,
          { regexTimeoutMs: 120 },
        ),
      ).rejects.toBeInstanceOf(RegexAdmissionError);
    });

    // Through createFindTool with low timeout_ms, a wedged regex worker fails cleanly instead of hanging.
    const findTool = createFindTool(root, null, runtime);
    const timedOut = await withWedgedWorker(() =>
      findTool.execute({
        queries: [{ id: 'q1', mode: 'content', pattern: 'wedged-pattern' }],
        timeout_ms: 500,
      }),
    );
    expect(timedOut.success).toBe(false);
    expect(timedOut.error ?? '').toContain('find content regex held');
    expect(timedOut.error ?? '').toContain('exceeded its deadline');

    // Through createFindTool with NO timeout_ms, a silently closing Worker fails cleanly instead of hanging.
    writeFileSync(join(root, 'ok.txt'), 'needle line\n', 'utf8');
    const closedResult = await withSilentCloseWorker(() =>
      findTool.execute({
        queries: [{ id: 'q2', mode: 'content', pattern: 'needle' }],
      }),
    );
    expect(closedResult.success).toBe(false);
    expect(closedResult.error ?? '').toContain('find content regex held');

    // Control: normal content search succeeds after recovery.
    const okResult = await findTool.execute({
      queries: [{ id: 'q3', mode: 'content', pattern: 'needle' }],
    });
    expect(okResult.success).toBe(true);
    const parsed = JSON.parse(okResult.output ?? '{}') as { q3?: { count?: number } };
    expect(parsed.q3?.count).toBe(1);
  });

  test('find files has_content and symbols query enforce bounded regex deadlines under timeout_ms', async () => {
    const root = makeTempProject();
    writeFileSync(join(root, 'trap.txt'), 'needle line\n', 'utf8');
    writeFileSync(join(root, 'sample.ts'), 'export function sampleNeedle() { return 1; }\n', 'utf8');

    const findTool = createFindTool(root, null, new FindRuntimeService({ ripgrep: null }));

    // Warm code intelligence once so cold tree-sitter WASM init on CI cannot exhaust timeout_ms before queryRegex.test().
    const warmRes = await findTool.execute({
      queries: [{ id: 'warm', mode: 'symbols' }],
    });
    expect(warmRes.success).toBe(true);

    const filesRes = await withWedgedWorker(() =>
      findTool.execute({
        queries: [{ id: 'f1', mode: 'files', patterns: ['trap.txt'], has_content: 'needle' }],
        timeout_ms: 500,
      }),
    );
    expect(filesRes.success).toBe(false);
    expect(filesRes.error ?? '').toContain('find files has_content regex held');
    expect(filesRes.error ?? '').toContain('exceeded its deadline');

    const symbolsRes = await withWedgedWorker(() =>
      findTool.execute({
        queries: [{ id: 's1', mode: 'symbols', query: 'sampleNeedle' }],
        timeout_ms: 500,
      }),
    );
    expect(symbolsRes.success).toBe(false);
    expect(symbolsRes.error ?? '').toContain('find symbols query regex held');
    expect(symbolsRes.error ?? '').toContain('exceeded its deadline');
  });

  test('find content checks shouldContinue before scan.finish without falsely reporting unchecked negate files', async () => {
    const root = makeTempProject();
    writeFileSync(join(root, 'trap.txt'), `${'a'.repeat(42)}!\n`, 'utf8');
    const runtime = new FindRuntimeService({ ripgrep: null });

    // Budget expires right before scan.finish(): the pathological pattern is never dispatched to the worker.
    let checks = 0;
    const contentResult = await executeContentQuery(
      { id: 'c1', mode: 'content', pattern: '^(a+)+$' },
      {},
      runtime,
      root,
      undefined,
      {
        // Let file discovery and chunk entry pass, then report budget expired before scan.finish().
        shouldContinue: () => ++checks <= 3,
      },
    );
    expect(contentResult.count).toBe(0);
    expect(Array.isArray(contentResult.warnings)).toBe(true);
    expect((contentResult.warnings as string[]).some((w) => w.includes('Stopped at the time budget'))).toBe(true);

    // Same in negate mode: an unchecked buffered file must NOT be reported as non-matching.
    let negateChecks = 0;
    const negateResult = await executeContentQuery(
      { id: 'n1', mode: 'content', pattern: '^(a+)+$', negate: true },
      {},
      runtime,
      root,
      undefined,
      {
        shouldContinue: () => ++negateChecks <= 3,
      },
    );
    expect(negateResult.files).toEqual([]);
    expect(Array.isArray(negateResult.warnings)).toBe(true);
    expect((negateResult.warnings as string[]).some((w) => w.includes('Stopped at the time budget'))).toBe(true);
  });
});
