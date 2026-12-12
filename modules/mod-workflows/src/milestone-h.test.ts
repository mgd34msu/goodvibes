import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { WorkflowEngine } from './index.ts';

describe('Milestone H: mod-workflows SQLite persistence, parallel DAG, file serialization, conditionals, retries & cancel', () => {
  test('executes independent DAG branches in parallel while serializing overlapping file targets', async () => {
    const db = new Database(':memory:');
    const engine = new WorkflowEngine(db);
    const wf = engine.define({
      id: 'wf_parallel',
      name: 'Parallel + File-Locked DAG',
      maxConcurrency: 4,
      steps: [
        { id: 'root', name: 'Root', prompt: 'Init' },
        { id: 'p1', name: 'Parallel A', prompt: 'Work A', dependsOn: ['root'], files: ['src/a.ts'] },
        { id: 'p2', name: 'Parallel B', prompt: 'Work B', dependsOn: ['root'], files: ['src/b.ts'] },
        { id: 'c1', name: 'Conflict 1', prompt: 'Edit shared 1', dependsOn: ['root'], files: ['src/shared.ts'] },
        { id: 'c2', name: 'Conflict 2', prompt: 'Edit shared 2', dependsOn: ['root'], files: ['src/shared.ts'] },
        { id: 'join', name: 'Join', prompt: 'Finish', dependsOn: ['p1', 'p2', 'c1', 'c2'] },
      ],
    });

    let activeShared = 0;
    let maxSharedOverlap = 0;
    let p1Started = false;
    let p2Started = false;
    let parallelOverlapObserved = false;
    let releaseP1!: () => void;
    let releaseP2!: () => void;
    const p1Gate = new Promise<void>((r) => { releaseP1 = r; });
    const p2Gate = new Promise<void>((r) => { releaseP2 = r; });

    const run = await engine.run(wf.id, async (step) => {
      if (step.id === 'p1') {
        p1Started = true;
        if (p2Started) {
          parallelOverlapObserved = true;
          releaseP2();
          releaseP1();
        } else {
          await p1Gate;
        }
        return 'p1-done';
      }
      if (step.id === 'p2') {
        p2Started = true;
        if (p1Started) {
          parallelOverlapObserved = true;
          releaseP1();
          releaseP2();
        } else {
          await p2Gate;
        }
        return 'p2-done';
      }
      if (step.id === 'c1' || step.id === 'c2') {
        activeShared += 1;
        maxSharedOverlap = Math.max(maxSharedOverlap, activeShared);
        await Promise.resolve();
        activeShared -= 1;
        return `${step.id}-done`;
      }
      return `${step.id}-ok`;
    });

    expect(run.status).toBe('completed');
    expect(parallelOverlapObserved).toBe(true);
    expect(maxSharedOverlap).toBe(1);
    expect(run.results.length).toBe(6);

    const persisted = engine.getRunDetail(run.runId)!;
    expect(persisted.status).toBe('completed');
    expect(persisted.results.every((s) => s.status === 'done')).toBe(true);
    db.close();
  });

  test('supports deterministic conditional branching, retries with backoff, and onDependencyFailure', async () => {
    const db = new Database(':memory:');
    const engine = new WorkflowEngine(db);
    const wf = engine.define({
      id: 'wf_cond_retry',
      name: 'Conditional + Retry DAG',
      steps: [
        {
          id: 'flaky',
          name: 'Flaky check',
          prompt: 'Run check',
          retry: { maxAttempts: 3, backoffMs: 10 },
        },
        {
          id: 'on_ok',
          name: 'Deploy branch',
          prompt: 'Deploy',
          dependsOn: ['flaky'],
          when: { stepId: 'flaky', op: 'contains', value: 'READY' },
        },
        {
          id: 'on_skip',
          name: 'Skipped branch',
          prompt: 'Should skip',
          dependsOn: ['flaky'],
          when: { stepId: 'flaky', op: 'equals', value: 'NEVER' },
        },
      ],
    });

    let attempts = 0;
    const sleepCalls: number[] = [];
    const run = await engine.run(
      wf.id,
      async (step) => {
        if (step.id === 'flaky') {
          attempts += 1;
          if (attempts < 3) throw new Error(`transient error ${attempts}`);
          return 'BUILD_READY';
        }
        return `ran-${step.id}`;
      },
      {
        sleep: async (ms) => { sleepCalls.push(ms); },
      },
    );

    expect(run.status).toBe('completed');
    expect(attempts).toBe(3);
    expect(sleepCalls).toEqual([10, 20]);
    const byId = new Map(run.results.map((s) => [s.stepId, s]));
    expect(byId.get('flaky')!.attempts).toBe(3);
    expect(byId.get('on_ok')!.status).toBe('done');
    expect(byId.get('on_skip')!.status).toBe('skipped');
    db.close();
  });

  test('recovers orphaned running workflow runs on startup and supports live cancellation', async () => {
    const db = new Database(':memory:');
    const engine1 = new WorkflowEngine(db);
    const wf = engine1.define({
      id: 'wf_cancel',
      name: 'Cancellable workflow',
      steps: [
        { id: 's1', name: 'Step 1', prompt: 'Wait' },
        { id: 's2', name: 'Step 2', prompt: 'After', dependsOn: ['s1'] },
      ],
    });

    // Simulate an orphaned in-flight run persisted before a crash
    db.query(`
      INSERT INTO mod_workflow_runs (run_id, workflow_id, status, started_at, finished_at, results_json, context_json)
      VALUES ('wfr_orphan', ?, 'running', ?, 0, '[]', '{}')
    `).run(wf.id, Date.now() - 10_000);

    const engine2 = new WorkflowEngine(db);
    const recovered = engine2.getRunDetail('wfr_orphan')!;
    expect(recovered.status).toBe('failed');

    // Live cancellation aborts active step via AbortSignal
    let sawAbort = false;
    const runPromise = engine2.run(wf.id, async (_step, _prior, signal) => {
      return new Promise<string>((_res, rej) => {
        signal?.addEventListener('abort', () => {
          sawAbort = true;
          rej(new Error('Aborted cleanly'));
        }, { once: true });
      });
    });

    await Promise.resolve();
    const activeRuns = engine2.listRuns(wf.id).filter((r) => r.status === 'running');
    expect(activeRuns.length).toBe(1);
    expect(engine2.cancelRun(activeRuns[0]!.runId)).toBe(true);

    const finished = await runPromise;
    expect(sawAbort).toBe(true);
    expect(finished.status).toBe('cancelled');

    // Non-regular regexes & giant NFA expansions are rejected at define() time; hostile backtracking patterns execute in O(N) linear time
    for (const badPattern of ['(a)\\1', '(?=foo)bar', '(?i:foo)', 'a{0,50}'.repeat(15) + '!']) {
      expect(() => engine2.define({
        id: 'wf_redos',
        name: 'Unsafe regex workflow',
        steps: [
          { id: 'a', name: 'A', prompt: 'a' },
          { id: 'b', name: 'B', prompt: 'b', dependsOn: ['a'], when: { stepId: 'a', op: 'matches', value: badPattern } },
        ],
      })).toThrow();
    }
    const wfHostile = engine2.define({
      id: 'wf_linear_regex',
      name: 'Linear NFA regex workflow',
      steps: [
        { id: 'a', name: 'A', prompt: 'a' },
        { id: 'b', name: 'B', prompt: 'b', dependsOn: ['a'], when: { stepId: 'a', op: 'matches', value: '(a+)+$' } },
      ],
    });
    const t0 = performance.now();
    const linRun = await engine2.run(wfHostile.id, async (step) => (step.id === 'a' ? `${'a'.repeat(4000)}!` : 'ran'));
    expect(performance.now() - t0).toBeLessThan(500);
    expect(linRun.results.find((r) => r.stepId === 'b')!.status).toBe('skipped');

    // Failure-handler step with `when: { op: 'failed' }` runs cleanly without explicit onDependencyFailure:'run', and getRunDetail returns inputs
    const wfFail = engine2.define({
      id: 'wf_fail_handler',
      name: 'Failure handler',
      steps: [
        { id: 'boom', name: 'Boom', prompt: 'Fail' },
        { id: 'recover', name: 'Recover', prompt: 'Handle failure', dependsOn: ['boom'], when: { stepId: 'boom', op: 'failed' } },
      ],
    });
    const failRun = await engine2.run(
      wfFail.id,
      async (step) => {
        if (step.id === 'boom') throw new Error('expected boom');
        return 'recovered-ok';
      },
      { inputs: { env: 'staging' } },
    );
    const recoverStep = failRun.results.find((r) => r.stepId === 'recover')!;
    expect(recoverStep.status).toBe('done');
    expect(recoverStep.output).toBe('recovered-ok');
    expect(engine2.getRunDetail(failRun.runId)?.inputs).toEqual({ env: 'staging' });
    db.close();
  });
});
