import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  createWorkflowsModule,
  MAX_CONCURRENT_WORKFLOW_RUNS,
  MAX_WORKFLOW_RECURSION_DEPTH,
  MAX_WORKFLOW_STEPS,
  sortWorkflowSteps,
  WorkflowEngine,
} from './index.ts';

describe('mod-workflows SQLite persistence, parallel DAG, file serialization, conditionals, retries & cancel', () => {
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
    expect(recovered.status).toBe('interrupted');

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

  test('redacts persisted secrets, enforces skipped explicit deps despite unrelated when, normalizes file locks, interpolates inputs, and guards malformed results_json', async () => {
    const db = new Database(':memory:');
    try {
      const engine = new WorkflowEngine(db);
      const syntheticSecret = ['pass', 'word', '=', 'wf_secret_9911'].join('');

      // 1. Secrets in workflow name, prompts, inputs, outputs, and errors are redacted before SQLite persistence
      const wfSec = engine.define({
        id: 'wf_redact',
        name: `Deploy with ${syntheticSecret}`,
        steps: [
          { id: 's_ok', name: 'Ok step', prompt: `Use {{inputs.target}} and ${syntheticSecret}` },
          { id: 's_err', name: 'Err step', prompt: 'Fail with secret', dependsOn: ['s_ok'] },
        ],
      });
      const seenPrompts: string[] = [];
      const secRun = await engine.run(
        wfSec.id,
        async (step) => {
          seenPrompts.push(step.prompt);
          if (step.id === 's_ok') return `done ${syntheticSecret}`;
          throw new Error(`failed ${syntheticSecret}`);
        },
        { inputs: { target: 'prod-cluster', secret: syntheticSecret } },
      );
      expect(seenPrompts[0]).toContain('prod-cluster');
      expect(seenPrompts[0]).not.toContain('wf_secret_9911');

      const wfRow = db.query<{ name: string; steps_json: string }, [string]>('SELECT name, steps_json FROM mod_workflows WHERE id = ?').get(wfSec.id)!;
      expect(wfRow.name).not.toContain('wf_secret_9911');
      expect(wfRow.steps_json).not.toContain('wf_secret_9911');

      const runRow = db.query<{ results_json: string; context_json: string }, [string]>('SELECT results_json, context_json FROM mod_workflow_runs WHERE run_id = ?').get(secRun.runId)!;
      expect(runRow.results_json).not.toContain('wf_secret_9911');
      expect(runRow.context_json).not.toContain('wf_secret_9911');

      const stepRows = db.query<{ output: string | null; error: string | null }, [string]>('SELECT output, error FROM mod_workflow_step_runs WHERE run_id = ?').all(secRun.runId);
      for (const sr of stepRows) {
        expect(sr.output ?? '').not.toContain('wf_secret_9911');
        expect(sr.error ?? '').not.toContain('wf_secret_9911');
      }

      // 2. Skipped explicit dependency skips downstream even if step has an unrelated `when` condition (Finding #15)
      const wfSkip = engine.define({
        id: 'wf_skip_when',
        name: 'Skipped dep with unrelated when',
        steps: [
          { id: 'x', name: 'X', prompt: 'Run X' },
          { id: 'a', name: 'A', prompt: 'Skip A', dependsOn: ['x'], when: { stepId: 'x', op: 'equals', value: 'NEVER' } },
          {
            id: 'b',
            name: 'B',
            prompt: 'Depends on A with unrelated when on X',
            dependsOn: ['a'],
            when: { stepId: 'x', op: 'equals', value: 'MATCH' },
          },
          {
            id: 'c',
            name: 'C',
            prompt: 'Explicitly opts into running after skipped dep',
            dependsOn: ['a'],
            onDependencyFailure: 'run',
            when: { stepId: 'x', op: 'equals', value: 'MATCH' },
          },
        ],
      });
      const skipRun = await engine.run(wfSkip.id, async (step) => (step.id === 'x' ? 'MATCH' : `ran-${step.id}`));
      const byId = new Map(skipRun.results.map((r) => [r.stepId, r]));
      expect(byId.get('a')!.status).toBe('skipped');
      expect(byId.get('b')!.status).toBe('skipped');
      expect(byId.get('c')!.status).toBe('done');

      // 3. Equivalent file paths (`./src/a.ts`, `src/a.ts`, `src\\a.ts`) serialize cleanly
      const wfFiles = engine.define({
        id: 'wf_norm_files',
        name: 'Normalized file locks',
        maxConcurrency: 4,
        steps: [
          { id: 'f1', name: 'F1', prompt: 'edit 1', files: ['./src/a.ts'] },
          { id: 'f2', name: 'F2', prompt: 'edit 2', files: ['src/a.ts'] },
          { id: 'f3', name: 'F3', prompt: 'edit 3', files: ['src\\a.ts'] },
        ],
      });
      let active = 0;
      let maxOverlap = 0;
      const order: string[] = [];
      await engine.run(wfFiles.id, async (step) => {
        active += 1;
        maxOverlap = Math.max(maxOverlap, active);
        order.push(step.id);
        await Promise.resolve();
        active -= 1;
        return step.id;
      });
      expect(maxOverlap).toBe(1);
      expect(order).toEqual(['f1', 'f2', 'f3']);

      // 4. Corrupted results_json in mod_workflow_runs does not crash listRuns / getRunDetail (Finding #17)
      db.query('DELETE FROM mod_workflow_step_runs WHERE run_id = ?').run(secRun.runId);
      db.query('DELETE FROM mod_workflow_step_checkpoints WHERE run_id = ?').run(secRun.runId);
      db.query('UPDATE mod_workflow_runs SET results_json = ? WHERE run_id = ?').run('{broken-json', secRun.runId);
      const detail = engine.getRunDetail(secRun.runId)!;
      expect(detail.results).toEqual([]);
      expect(() => engine.listRuns(wfSec.id)).not.toThrow();
    } finally {
      db.close();
    }
  });

  test('Round-2 audit regressions: listRuns() hydrates live & crash-recovered step runs and in-memory redaction covers step.when.value and record.inputs', async () => {
    const db = new Database(':memory:');
    try {
      const engine = new WorkflowEngine(db);

      // 1. In-memory redaction covers step.when.value AND returned/in-memory record.inputs
      const fakeSecret = ['wf', 'live', 'tok', '8844'].join('_');
      const memOnly = new WorkflowEngine();
      const memDef = memOnly.define({
        id: 'wf_mem_redact',
        name: `Check password=${fakeSecret}`,
        steps: [
          { id: 's1', name: 'S1', prompt: 'Emit output' },
          {
            id: 's2',
            name: 'S2',
            prompt: 'Match value',
            dependsOn: ['s1'],
            when: { stepId: 's1', op: 'contains', value: `password=${fakeSecret}` },
          },
        ],
      });
      expect(memDef.steps[1]!.when?.value).not.toContain(fakeSecret);
      const memRun = await memOnly.run(
        memDef.id,
        async () => 'ok',
        { inputs: { password: fakeSecret, safe: 'hello' } },
      );
      expect(memRun.inputs?.password).not.toContain(fakeSecret);
      expect(memOnly.listRuns(memDef.id)[0]!.inputs?.password).not.toContain(fakeSecret);

      // 2. Live listRuns() reflects real-time mod_workflow_step_runs progress (not stale initial 'pending')
      engine.define({
        id: 'wf_live_hydrate',
        name: 'Live hydration test',
        steps: [
          { id: 'step_a', name: 'A', prompt: 'Run A' },
          { id: 'step_b', name: 'B', prompt: 'Run B', dependsOn: ['step_a'] },
        ],
      });
      let releaseB: (() => void) | null = null;
      const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
      let stepBStartedResolve: (() => void) | null = null;
      const stepBStarted = new Promise<void>((resolve) => { stepBStartedResolve = resolve; });

      const runPromise = engine.run('wf_live_hydrate', async (step) => {
        if (step.id === 'step_a') return 'alpha-done';
        stepBStartedResolve?.();
        await gateB;
        return 'beta-done';
      });
      await stepBStarted;

      const liveListed = engine.listRuns('wf_live_hydrate')[0]!;
      const liveDetail = engine.getRunDetail(liveListed.runId)!;
      expect(liveListed.results).toEqual(liveDetail.results);
      expect(liveListed.results.find((r) => r.stepId === 'step_a')?.status).toBe('done');
      expect(liveListed.results.find((r) => r.stepId === 'step_b')?.status).toBe('running');

      releaseB!();
      await runPromise;

      // 3. Crash recovery: orphaned 'running' run + step rows match identically between listRuns() and getRunDetail()
      const crashRunId = 'wfrun_crash_r2';
      const now = Date.now();
      db.query(`
        INSERT INTO mod_workflow_runs (run_id, workflow_id, status, started_at, finished_at, results_json, context_json)
        VALUES (?, ?, 'running', ?, NULL, ?, '{}')
      `).run(
        crashRunId,
        'wf_live_hydrate',
        now,
        JSON.stringify([
          { stepId: 'step_a', status: 'pending', attempts: 0 },
          { stepId: 'step_b', status: 'pending', attempts: 0 },
        ]),
      );
      db.query(`
        INSERT INTO mod_workflow_step_runs (run_id, step_id, status, attempts, output, error, started_at, finished_at)
        VALUES (?, 'step_a', 'done', 1, 'ok-a', NULL, ?, ?),
               (?, 'step_b', 'running', 1, NULL, NULL, ?, NULL)
      `).run(crashRunId, now, now + 10, crashRunId, now + 10);

      const recoveredEngine = new WorkflowEngine(db);
      const recDetail = recoveredEngine.getRunDetail(crashRunId)!;
      const recList = recoveredEngine.listRuns('wf_live_hydrate').find((r) => r.runId === crashRunId)!;
      expect(recDetail.status).toBe('interrupted');
      expect(recList.status).toBe('interrupted');
      expect(recList.results).toEqual(recDetail.results);
      expect(recList.results.find((r) => r.stepId === 'step_a')?.status).toBe('done');
      expect(recList.results.find((r) => r.stepId === 'step_b')?.status).toBe('pending');
    } finally {
      db.close();
    }
  });

  test('Closure Audit R2 regression: workflows_run refuses non-owner sessions fail-closed without invoking defaultRunner while allowing owner runs', async () => {
    const db = new Database(':memory:');
    try {
      const engine = new WorkflowEngine(db);
      engine.define({
        id: 'wf_owner_deploy',
        name: 'Owner Production Deploy',
        steps: [
          { id: 'build', name: 'Build', prompt: 'Build release' },
          { id: 'ship', name: 'Ship', prompt: 'Ship release', dependsOn: ['build'] },
        ],
      });

      const runnerCalls: string[] = [];
      const mod = createWorkflowsModule(
        engine,
        async (step) => {
          runnerCalls.push(step.id);
          return `ran:${step.id}`;
        },
        {
          isNonOwnerSession: (sid) => sid === 'sess_ext_1',
        },
      );

      const tools = new Map<
        string,
        (input: unknown, ctx: { readonly cwd: string; readonly workspaceRoot: string; readonly sessionId: string }) => Promise<{ output: string; isError?: boolean; detail?: string }>
      >();
      mod.setup({
        registerRpc: () => {},
        registerTool: (t) => {
          tools.set(t.name, (input, ctx) => t.execute(input, ctx));
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const runTool = tools.get('workflows_run')!;
      expect(runTool).toBeDefined();

      // Non-owner session MUST fail closed without running steps or persisting a run
      const denied = await runTool(
        { workflowId: 'wf_owner_deploy' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_1' },
      );
      expect(denied.isError).toBe(true);
      expect(denied.output).toBe('Non-owner session cannot run owner workflows.');
      expect(runnerCalls).toEqual([]);
      expect(engine.listRuns('wf_owner_deploy')).toHaveLength(0);

      // Owner session executes normally
      const allowed = await runTool(
        { workflowId: 'wf_owner_deploy' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_owner_1' },
      );
      expect(allowed.isError).toBe(false);
      expect(allowed.output).toContain('wf_owner_deploy completed');
      expect(runnerCalls).toEqual(['build', 'ship']);
      expect(engine.listRuns('wf_owner_deploy')).toHaveLength(1);

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('regressions: interpolateWorkflowPrompt caps amplified prompts and same-ms listRuns tie-breaks by rowid DESC', async () => {
    const db = new Database(':memory:');
    try {
      const engine = new WorkflowEngine(db);
      engine.define({
        id: 'wf_prompt_cap',
        name: 'Prompt Cap Workflow',
        steps: [{ id: 's1', name: 'Amplified step', prompt: '{{x}}'.repeat(60) }],
      });

      // 1. Input amplification exceeding 262_144 chars fails cleanly without invoking runner
      let runnerInvoked = false;
      const failedRun = await engine.run(
        'wf_prompt_cap',
        async () => {
          runnerInvoked = true;
          return 'unexpected';
        },
        { inputs: { x: 'a'.repeat(5_000) } },
      );
      expect(runnerInvoked).toBe(false);
      expect(failedRun.status).toBe('failed');
      expect(failedRun.results[0]!.status).toBe('failed');
      expect(failedRun.results[0]!.error).toMatch(/maximum size/i);

      // 2. Within-cap interpolation succeeds cleanly
      let receivedLen = 0;
      const okRun = await engine.run(
        'wf_prompt_cap',
        async (step) => {
          receivedLen = step.prompt.length;
          return 'ok';
        },
        { inputs: { x: 'b'.repeat(4_000) } },
      );
      expect(okRun.status).toBe('completed');
      expect(receivedLen).toBe(240_000);

      // 3. Same-millisecond started_at tie-breaker returns later-inserted run first
      db.query('UPDATE mod_workflow_runs SET started_at = ? WHERE run_id IN (?, ?)').run(
        1_700_000_000_000,
        failedRun.runId,
        okRun.runId,
      );
      const byWf = engine.listRuns('wf_prompt_cap', 10);
      expect(byWf[0]!.runId).toBe(okRun.runId);
      expect(byWf[1]!.runId).toBe(failedRun.runId);
      const allRuns = engine.listRuns(undefined, 10);
      expect(allRuns[0]!.runId).toBe(okRun.runId);
    } finally {
      db.close();
    }
  });

  test('regression: WorkflowEngine.define() and workflows.define RPC reject step prompt exceeding MAX_WORKFLOW_PROMPT_CHARS', async () => {
    const db = new Database(':memory:');
    try {
      const engine = new WorkflowEngine(db);
      const oversizedPrompt = 'x'.repeat(262_145);
      const maxPrompt = 'x'.repeat(262_144);

      // 1. Direct define() rejects oversized raw prompt
      expect(() =>
        engine.define({
          id: 'wf_too_big_raw',
          name: 'Oversized Raw Prompt',
          steps: [{ id: 's1', name: 'S1', prompt: oversizedPrompt }],
        }),
      ).toThrow(/maximum size/i);
      expect(engine.list().some((w) => w.id === 'wf_too_big_raw')).toBe(false);

      // 2. Direct define() rejects prompt that crosses cap after redaction expansion
      const secretToken = ['pw', 'r11', 'tok', '1'].join('');
      const secretAssign = `password=${secretToken}`;
      const padLen = 262_144 - secretAssign.length;
      const expandedPrompt = `${'a'.repeat(padLen)}${secretAssign}`;
      expect(expandedPrompt.length).toBe(262_144);
      expect(() =>
        engine.define({
          id: 'wf_too_big_redacted',
          name: 'Oversized Redacted Prompt',
          steps: [{ id: 's1', name: 'S1', prompt: expandedPrompt }],
        }),
      ).toThrow(/maximum size/i);
      expect(engine.list().some((w) => w.id === 'wf_too_big_redacted')).toBe(false);

      // 3. Direct define() accepts exact 262,144-char prompt
      const okDef = engine.define({
        id: 'wf_exact_cap',
        name: 'Exact Cap Prompt',
        steps: [{ id: 's1', name: 'S1', prompt: maxPrompt }],
      });
      expect(okDef.steps[0]!.prompt.length).toBe(262_144);

      // 4. workflows.define RPC inputSchema rejects > 262,144 chars and accepts 262,144 chars
      const rpcSchemas = new Map<string, { safeParse: (input: unknown) => { success: boolean } }>();
      const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>();
      const mod = createWorkflowsModule(engine);
      mod.setup({
        registerRpc: (def) => {
          if (def.inputSchema) {
            rpcSchemas.set(def.method, def.inputSchema);
          }
          rpcHandlers.set(def.method, def.handler as (input: unknown) => Promise<unknown>);
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const defineSchema = rpcSchemas.get('workflows.define')!;
      expect(defineSchema).toBeDefined();
      const rejectedParse = defineSchema.safeParse({
        id: 'wf_rpc_oversized',
        name: 'RPC Oversized',
        steps: [{ id: 's1', name: 'S1', prompt: oversizedPrompt }],
      });
      expect(rejectedParse.success).toBe(false);

      const acceptedParse = defineSchema.safeParse({
        id: 'wf_rpc_ok',
        name: 'RPC Exact Cap',
        steps: [{ id: 's1', name: 'S1', prompt: maxPrompt }],
      });
      expect(acceptedParse.success).toBe(true);

      await expect(
        rpcHandlers.get('workflows.define')!({
          id: 'wf_rpc_oversized_handler',
          name: 'RPC Oversized Handler',
          steps: [{ id: 's1', name: 'S1', prompt: oversizedPrompt }],
        }),
      ).rejects.toThrow(/maximum size/i);

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('regression: dispose() prevents post-dispose SQLite writes, in-memory resurrection, and UnhandledPromiseRejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      // 1. In-flight run disposed + DB closed while runner ignores AbortSignal -> zero closed-DB error & zero UnhandledPromiseRejection
      const db1 = new Database(':memory:');
      try {
        const eng1 = new WorkflowEngine(db1);
        eng1.define({
          id: 'wf_r15_closed',
          name: 'R15 Closed DB',
          steps: [
            { id: 's1', name: 'Step 1', prompt: 'Do step 1' },
            { id: 's2', name: 'Step 2', prompt: 'Do step 2', dependsOn: ['s1'] },
          ],
        });
        let enteredStep1!: () => void;
        const step1Started = new Promise<void>((r) => { enteredStep1 = r; });
        let releaseStep1!: (v: string) => void;
        const step1Gate = new Promise<string>((r) => { releaseStep1 = r; });
        let s2Calls = 0;

        const runPromise = eng1.run('wf_r15_closed', async (step) => {
          if (step.id === 's1') {
            enteredStep1();
            return step1Gate;
          }
          s2Calls += 1;
          return 's2-out';
        });

        await step1Started;
        eng1.dispose();
        db1.close();
        releaseStep1('late-step1-output');

        const res = await runPromise;
        expect(res.status).toBe('cancelled');
        expect(s2Calls).toBe(0);
        expect(eng1.list()).toEqual([]);
        expect(eng1.listRuns()).toEqual([]);
        expect(() => eng1.define({
          id: 'wf_after_dispose',
          name: 'After Dispose',
          steps: [{ id: 's1', name: 'S1', prompt: 'p' }],
        })).toThrow(/disposed/i);
      } finally {
        try { db1.close(); } catch { /* already closed */ }
      }

      // 2. Open DB: dispose() during in-flight run prevents ANY post-dispose SQLite write to runs or step_runs
      const db2 = new Database(':memory:');
      try {
        const eng2 = new WorkflowEngine(db2);
        eng2.define({
          id: 'wf_r15_open',
          name: 'R15 Open DB',
          steps: [{ id: 's1', name: 'Step 1', prompt: 'Do step 1' }],
        });
        let entered!: () => void;
        const started = new Promise<void>((r) => { entered = r; });
        let release!: (v: string) => void;
        const gate = new Promise<string>((r) => { release = r; });

        const runPromise = eng2.run('wf_r15_open', async () => {
          entered();
          return gate;
        });

        await started;
        const beforeRun = db2.query<{ status: string; finished_at: number | null }, []>(
          'SELECT status, finished_at FROM mod_workflow_runs',
        ).get()!;
        const beforeStep = db2.query<{ status: string; output: string | null }, [string]>(
          'SELECT status, output FROM mod_workflow_step_runs WHERE step_id = ?',
        ).get('s1')!;
        expect(beforeRun.status).toBe('running');
        expect(beforeStep.status).toBe('running');

        eng2.dispose();
        release('must-not-be-persisted');
        await runPromise;

        const afterRun = db2.query<{ status: string; finished_at: number | null }, []>(
          'SELECT status, finished_at FROM mod_workflow_runs',
        ).get()!;
        const afterStep = db2.query<{ status: string; output: string | null }, [string]>(
          'SELECT status, output FROM mod_workflow_step_runs WHERE step_id = ?',
        ).get('s1')!;
        expect(afterRun).toEqual(beforeRun);
        expect(afterStep).toEqual(beforeStep);
      } finally {
        db2.close();
      }

      // 3. In-memory engine: clear() prevents in-memory resurrection in this.runs, and cancelRun() marks late-resolving step as skipped
      const memEng = new WorkflowEngine();
      memEng.define({
        id: 'wf_r15_mem',
        name: 'R15 Mem',
        steps: [{ id: 's1', name: 'S1', prompt: 'p' }],
      });
      let memEntered!: () => void;
      const memStarted = new Promise<void>((r) => { memEntered = r; });
      let memRelease!: (v: string) => void;
      const memGate = new Promise<string>((r) => { memRelease = r; });
      const memPromise = memEng.run('wf_r15_mem', async () => {
        memEntered();
        return memGate;
      });
      await memStarted;
      memEng.clear();
      memRelease('late-mem-output');
      await memPromise;
      expect(memEng.listRuns()).toEqual([]);

      // 4. cancelRun() on active engine while runner ignores AbortSignal records 'skipped', never 'done'
      const cancelEng = new WorkflowEngine();
      cancelEng.define({
        id: 'wf_r15_cancel',
        name: 'R15 Cancel',
        steps: [{ id: 's1', name: 'S1', prompt: 'p' }],
      });
      let cancelEntered!: () => void;
      const cancelStarted = new Promise<void>((r) => { cancelEntered = r; });
      let cancelRelease!: (v: string) => void;
      const cancelGate = new Promise<string>((r) => { cancelRelease = r; });
      const ac = new AbortController();
      const cancelPromise = cancelEng.run(
        'wf_r15_cancel',
        async () => {
          cancelEntered();
          return cancelGate;
        },
        { signal: ac.signal },
      );
      await cancelStarted;
      ac.abort(new Error('operator cancelled'));
      cancelRelease('ignored-output');
      const cancelledRec = await cancelPromise;
      expect(cancelledRec.status).toBe('cancelled');
      expect(cancelledRec.results[0]!.status).toBe('skipped');
      expect(cancelledRec.results[0]!.output).toBeUndefined();

      await Promise.resolve();
      await new Promise<void>((r) => { setImmediate(r); });
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('6 regression: createWorkflowsModule guards all 6 RPCs and workflows_run tool with disposed + generation assertActive()', async () => {
    const db = new Database(':memory:');
    try {
      let runnerGate: Promise<string> | null = null;
      let releaseRunner: ((v: string) => void) | null = null;
      let runnerEntered: (() => void) | null = null;

      const mod = createWorkflowsModule(db, async (step) => {
        if (runnerGate) {
          runnerEntered?.();
          return runnerGate;
        }
        return `ok:${step.id}`;
      });

      const mount = () => {
        const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
        const tools = new Map<string, (p: unknown, ctx?: { cwd: string; workspaceRoot: string; sessionId: string }) => Promise<unknown>>();
        mod.setup({
          registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
          registerTool: (t) => { tools.set(t.name, (p, ctx) => t.execute(p, ctx ?? { cwd: '.', workspaceRoot: '.', sessionId: 'owner' })); },
          publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
        });
        return { rpcs, tools };
      };

      const gen1 = mount();
      await gen1.rpcs.get('workflows.define')!({
        id: 'wf_r19_6',
        name: 'R19-6 Flow',
        steps: [{ id: 's1', name: 'Step 1', prompt: 'run step 1' }],
      });
      const initialRun = (await gen1.rpcs.get('workflows.run')!({ workflowId: 'wf_r19_6' })) as { runId: string };

      // 1. Dispose during in-flight workflows.run rejects post-await assertActive()
      const entered = new Promise<void>((r) => { runnerEntered = r; });
      runnerGate = new Promise<string>((r) => { releaseRunner = r; });
      const inFlight = gen1.rpcs.get('workflows.run')!({ workflowId: 'wf_r19_6' });
      await entered;
      mod.dispose?.();
      releaseRunner!('late');
      runnerGate = null;
      await expect(inFlight).rejects.toThrow(/disposed/i);

      // 2. Post-dispose: all 9 RPCs + workflows_run tool reject with /disposed/i
      expect(gen1.rpcs.size).toBe(9);
      const rpcCalls: Array<[string, unknown]> = [
        ['workflows.define', { id: 'wf_post', name: 'Post', steps: [{ id: 's1', name: 'S', prompt: 'p' }] }],
        ['workflows.list', {}],
        ['workflows.run', { workflowId: 'wf_r19_6' }],
        ['workflows.start', { workflowId: 'wf_r19_6' }],
        ['workflows.approveStep', { runId: initialRun.runId, stepId: 's1', decision: 'approve' }],
        ['workflows.runs', {}],
        ['workflows.runDetail', { runId: initialRun.runId }],
        ['workflows.cancel', { runId: initialRun.runId }],
        ['workflows.executeStep', { runId: initialRun.runId, stepId: 's1', prompt: 'p' }],
      ];
      for (const [method, input] of rpcCalls) {
        await expect(gen1.rpcs.get(method)!(input)).rejects.toThrow(/disposed/i);
      }
      await expect(gen1.tools.get('workflows_run')!({ workflowId: 'wf_r19_6' })).rejects.toThrow(/disposed/i);

      // 3. Re-setup creates gen-2: gen-2 works, stale gen-1 handlers STILL reject with /disposed/i!
      const gen2 = mount();
      const listed = (await gen2.rpcs.get('workflows.list')!({})) as { workflows: Array<{ id: string }> };
      expect(listed.workflows.some((w) => w.id === 'wf_r19_6')).toBe(true);
      for (const [method, input] of rpcCalls) {
        await expect(gen1.rpcs.get(method)!(input)).rejects.toThrow(/disposed/i);
      }
      await expect(gen1.tools.get('workflows_run')!({ workflowId: 'wf_r19_6' })).rejects.toThrow(/disposed/i);

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('supports tool steps, durable approval pause/resume across restarts, checkpoint resumeInterruptedRuns, non-blocking start, and explicit projectId', async () => {
    const db = new Database(':memory:');
    try {
      const observedProjectIds: Array<string | undefined> = [];
      const executedSteps: string[] = [];

      const mod = createWorkflowsModule(
        db,
        async (step, prior, _sig, ctx) => {
          executedSteps.push(`prompt:${step.id}`);
          observedProjectIds.push(ctx?.projectId);
          return `prompt-out:${step.id}:${prior.gate ?? prior.tool_step ?? ''}`;
        },
        {
          toolRunner: async (step, ctx) => {
            executedSteps.push(`tool:${step.id}:${step.toolName ?? ''}`);
            observedProjectIds.push(ctx.projectId);
            return `tool-ok:${step.toolName ?? 'none'}`;
          },
        },
      );

      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      mod.setup({
        registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        registerTool: () => {},
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      await rpcs.get('workflows.define')!({
        id: 'wf_durable_tools',
        name: 'Deploy with Tool & Approval',
        steps: [
          { id: 'tool_step', name: 'Run Build Tool', kind: 'tool', toolName: 'run_tests', prompt: 'Execute tests' },
          {
            id: 'gate',
            name: 'Production Approval',
            kind: 'approval',
            prompt: 'Approve deployment for {{env}}?',
            choices: ['deploy-canary', 'deploy-full'],
            dependsOn: ['tool_step'],
          },
          { id: 'deploy', name: 'Deploy Release', kind: 'prompt', prompt: 'Ship release', dependsOn: ['gate'] },
        ],
      });

      // 1. Run pauses durably at 'gate' approval step with explicit projectId
      const paused = (await rpcs.get('workflows.run')!({
        workflowId: 'wf_durable_tools',
        projectId: 'proj_alpha',
        inputs: { env: 'prod' },
      })) as {
        runId: string;
        projectId?: string;
        status: string;
        pendingApprovals?: Array<{ stepId: string; prompt: string; choices?: string[] }>;
      };

      expect(paused.status).toBe('waiting_approval');
      expect(paused.projectId).toBe('proj_alpha');
      expect(paused.pendingApprovals).toHaveLength(1);
      expect(paused.pendingApprovals![0]!.stepId).toBe('gate');
      expect(paused.pendingApprovals![0]!.prompt).toBe('Approve deployment for prod?');
      expect(paused.pendingApprovals![0]!.choices).toEqual(['deploy-canary', 'deploy-full']);
      expect(executedSteps).toEqual(['tool:tool_step:run_tests']);
      expect(observedProjectIds).toEqual(['proj_alpha']);

      // Simulate daemon restart — new module instance loads waiting_approval run and resumes via workflows.approveStep
      mod.dispose?.();
      const mod2 = createWorkflowsModule(
        db,
        async (step, prior, _sig, ctx) => {
          executedSteps.push(`prompt:${step.id}`);
          observedProjectIds.push(ctx?.projectId);
          return `shipped:${prior.gate ?? ''}`;
        },
        {
          toolRunner: async (step) => {
            executedSteps.push(`tool-rerun:${step.id}`);
            return 'unexpected';
          },
        },
      );
      const rpcs2 = new Map<string, (p: unknown) => Promise<unknown>>();
      let eng2: WorkflowEngine | null = null;
      mod2.setup({
        registerRpc: (spec) => { rpcs2.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        registerTool: () => {},
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const approved = (await rpcs2.get('workflows.approveStep')!({
        runId: paused.runId,
        stepId: 'gate',
        decision: 'approve',
        choice: 'deploy-canary',
        note: 'Looks good',
      })) as { status: string; projectId?: string; results: Array<{ stepId: string; status: string; output?: string }> };

      expect(approved.status).toBe('completed');
      expect(approved.projectId).toBe('proj_alpha');
      // tool_step MUST NOT re-execute on resume!
      expect(executedSteps).toEqual(['tool:tool_step:run_tests', 'prompt:deploy']);
      expect(approved.results.find((r) => r.stepId === 'deploy')?.output).toBe('shipped:deploy-canary');
      expect(observedProjectIds).toEqual(['proj_alpha', 'proj_alpha']);

      // 2. Non-blocking workflows.start returns immediately while DAG executes asynchronously
      let releaseAsync!: (v: string) => void;
      let asyncStarted!: () => void;
      const startedGate = new Promise<void>((r) => { asyncStarted = r; });
      const asyncStepPromise = new Promise<string>((r) => { releaseAsync = r; });

      mod2.dispose?.();
      const mod3 = createWorkflowsModule(
        db,
        async (step) => {
          if (step.id === 'a1') {
            asyncStarted();
            return asyncStepPromise;
          }
          return `done:${step.id}`;
        },
        { onReady: (e) => { eng2 = e; } },
      );
      const rpcs3 = new Map<string, (p: unknown) => Promise<unknown>>();
      mod3.setup({
        registerRpc: (spec) => { rpcs3.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        registerTool: () => {},
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });
      await rpcs3.get('workflows.define')!({
        id: 'wf_async_start',
        name: 'Async Start',
        steps: [
          { id: 'a1', name: 'Async 1', prompt: 'run a1' },
          { id: 'a2', name: 'Async 2', prompt: 'run a2', dependsOn: ['a1'] },
        ],
      });
      const started = (await rpcs3.get('workflows.start')!({
        workflowId: 'wf_async_start',
        projectId: 'proj_bg',
      })) as { runId: string; status: string; projectId?: string };
      expect(started.status).toBe('running');
      expect(started.projectId).toBe('proj_bg');
      await startedGate;
      releaseAsync('a1-result');
      const finishedAsync = await eng2!.waitForRun(started.runId);
      expect(finishedAsync?.status).toBe('completed');
      expect(finishedAsync?.results.find((r) => r.stepId === 'a2')?.output).toBe('done:a2');

      // 3. Checkpoint-backed resumeInterruptedRuns() resumes from first unfinished DAG frontier
      const interruptedRunId = 'wfrun_interrupted_5b';
      const now = Date.now();
      db.query(`
        INSERT INTO mod_workflow_runs (run_id, workflow_id, project_id, status, started_at, finished_at, results_json, context_json)
        VALUES (?, 'wf_async_start', 'proj_resume', 'running', ?, NULL, '[]', '{}')
      `).run(interruptedRunId, now);
      db.query(`
        INSERT INTO mod_workflow_step_runs (run_id, step_id, status, attempts, output, error, started_at, finished_at)
        VALUES (?, 'a1', 'done', 1, 'checkpointed-a1', NULL, ?, ?),
               (?, 'a2', 'running', 1, NULL, NULL, ?, NULL)
      `).run(interruptedRunId, now, now + 5, interruptedRunId, now + 5);
      db.query(`
        INSERT INTO mod_workflow_step_checkpoints (run_id, step_id, status, output_json, updated_at)
        VALUES (?, 'a1', 'done', ?, ?),
               (?, 'a2', 'running', ?, ?)
      `).run(interruptedRunId, JSON.stringify({ output: 'checkpointed-a1', attempts: 1 }), now + 5, interruptedRunId, JSON.stringify({ attempts: 1 }), now + 5);

      const resumedSteps: string[] = [];
      const resumedEngine = new WorkflowEngine(db);
      expect(resumedEngine.getRunDetail(interruptedRunId)?.status).toBe('interrupted');
      const resumedRuns = await resumedEngine.resumeInterruptedRuns(async (step, prior, _sig, ctx) => {
        resumedSteps.push(`${step.id}:${prior.a1 ?? ''}:${ctx?.projectId ?? ''}`);
        return `resumed-${step.id}`;
      });
      expect(resumedRuns).toHaveLength(1);
      expect(resumedRuns[0]!.runId).toBe(interruptedRunId);
      expect(resumedRuns[0]!.status).toBe('completed');
      // Only unfinished frontier step 'a2' ran — 'a1' was hydrated from checkpoint!
      expect(resumedSteps).toEqual(['a2:checkpointed-a1:proj_resume']);

      mod3.dispose?.();
    } finally {
      db.close();
    }
  });

  test('C8 #11 & #27: workflows.define requires admin riskClass, caps steps at MAX_WORKFLOW_STEPS, sortWorkflowSteps is iterative on deep chains, and cancelling a queued interrupted run preserves cancelled status', async () => {
    const db = new Database(':memory:');
    try {
      // 1. Finding #11: workflows.define MUST have riskClass === 'admin' (not 'write')
      const riskByMethod = new Map<string, string>();
      const schemaByMethod = new Map<string, { safeParse: (v: unknown) => { success: boolean } }>();
      const mod = createWorkflowsModule(db);
      await mod.setup({
        registerRpc: (spec) => {
          riskByMethod.set(spec.method, spec.riskClass);
          schemaByMethod.set(spec.method, spec.inputSchema);
        },
        registerTool: () => {},
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      });
      expect(riskByMethod.get('workflows.define')).toBe('admin');
      expect(riskByMethod.get('workflows.approveStep')).toBe('admin');

      // 2. Finding #27: workflows.define Zod schema & WorkflowEngine.define reject > MAX_WORKFLOW_STEPS
      const tooManySteps = Array.from({ length: MAX_WORKFLOW_STEPS + 1 }, (_, i) => ({
        id: `s${i}`,
        name: `Step ${i}`,
        prompt: `Do ${i}`,
        ...(i > 0 ? { dependsOn: [`s${i - 1}`] } : {}),
      }));
      expect(schemaByMethod.get('workflows.define')!.safeParse({
        id: 'wf_too_many',
        name: 'Too Many',
        steps: tooManySteps,
      }).success).toBe(false);

      const eng = new WorkflowEngine(db);
      expect(() => eng.define({ id: 'wf_too_many', name: 'Too Many', steps: tooManySteps })).toThrow(/maximum allowed steps/i);

      // 3. Finding #27: iterative Kahn sortWorkflowSteps handles a 10,000-step chain without stack overflow
      const deepChain = Array.from({ length: 10_000 }, (_, i) => ({
        id: `n${i}`,
        name: `Node ${i}`,
        prompt: 'p',
        ...(i > 0 ? { dependsOn: [`n${i - 1}`] } : {}),
      }));
      const sorted = sortWorkflowSteps(deepChain);
      expect(sorted.length).toBe(10_000);
      expect(sorted[0]!.id).toBe('n0');
      expect(sorted[9_999]!.id).toBe('n9999');

      // 4. Finding #27: cancelling queued interrupted run R2 while R1 is awaiting during resumeInterruptedRuns
      //    preserves status='cancelled' in both SQLite and in-memory state (never corrupted to 'failed')
      eng.define({
        id: 'wf_cancel_race',
        name: 'Cancel Race',
        steps: [{ id: 's1', name: 'Step 1', prompt: 'run' }],
      });
      const now = Date.now();
      for (const rid of ['wfrun_r1', 'wfrun_r2']) {
        db.query(`
          INSERT INTO mod_workflow_runs (run_id, workflow_id, status, started_at, finished_at, results_json, context_json)
          VALUES (?, 'wf_cancel_race', 'running', ?, NULL, '[]', '{}')
        `).run(rid, now);
        db.query(`
          INSERT INTO mod_workflow_step_runs (run_id, step_id, status, attempts, output, error, started_at, finished_at)
          VALUES (?, 's1', 'running', 1, NULL, NULL, ?, NULL)
        `).run(rid, now);
      }

      const restarted = new WorkflowEngine(db);
      expect(restarted.getRunDetail('wfrun_r1')?.status).toBe('interrupted');
      expect(restarted.getRunDetail('wfrun_r2')?.status).toBe('interrupted');

      const resumed = await restarted.resumeInterruptedRuns(async (_step, _prior, _sig, ctx) => {
        if (ctx?.runId === 'wfrun_r1') {
          // Cancel queued wfrun_r2 while wfrun_r1 is running!
          expect(restarted.cancelRun('wfrun_r2')).toBe(true);
        }
        return 'ok';
      });
      expect(resumed.map((r) => r.runId)).toEqual(['wfrun_r1']);
      expect(restarted.getRunDetail('wfrun_r1')?.status).toBe('completed');
      expect(restarted.getRunDetail('wfrun_r2')?.status).toBe('cancelled');
      // Verify in-memory list also agrees (not corrupted to 'failed')
      const memR2 = restarted.listRuns('wf_cancel_race', 10).find((r) => r.runId === 'wfrun_r2');
      expect(memR2?.status).toBe('cancelled');

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('enforces workflow recursion depth, ancestor cycle guard, and concurrent run ceiling across workflows_run and start', async () => {
    const db = new Database(':memory:');
    try {
      const tools = new Map<string, (input: unknown, ctx: { cwd: string; workspaceRoot: string; sessionId: string }) => Promise<{ output: string; isError?: boolean; detail?: string }>>();
      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const mod = createWorkflowsModule(
        db,
        async (step) => `done:${step.id}`,
        {
          toolRunner: async (step) => {
            const tool = tools.get(step.toolName ?? '');
            if (!tool) throw new Error(`Unknown tool ${step.toolName}`);
            const res = await tool(step.toolInput ?? {}, { cwd: '.', workspaceRoot: '.', sessionId: 'sess_owner' });
            if (res.isError) throw new Error(res.output);
            return res.output;
          },
        },
      );
      mod.setup({
        registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        registerTool: (t) => { tools.set(t.name, t.execute); },
        publishEvent: () => ({ seq: 0, eventId: 'e0', ts: Date.now(), event: { type: 'project.deleted', projectId: 'p' } }),
      });

      // 1. Direct self-recursion cycle via workflows_run is rejected
      await rpcs.get('workflows.define')!({
        id: 'wf_self_loop',
        name: 'Self Loop',
        steps: [
          {
            id: 'loop',
            name: 'Loop Self',
            kind: 'tool',
            prompt: 'Invoke self',
            toolName: 'workflows_run',
            toolInput: { workflowId: 'wf_self_loop' },
          },
        ],
      });
      const selfRes = (await rpcs.get('workflows.run')!({ workflowId: 'wf_self_loop' })) as {
        status: string;
        results: Array<{ stepId: string; status: string; error?: string }>;
      };
      expect(selfRes.status).toBe('failed');
      expect(selfRes.results[0]!.error).toMatch(/cycle/i);

      // 2. Mutual recursion A -> B -> A is rejected
      await rpcs.get('workflows.define')!({
        id: 'wf_mutual_a',
        name: 'Mutual A',
        steps: [
          {
            id: 'call_b',
            name: 'Call B',
            kind: 'tool',
            prompt: 'Call B',
            toolName: 'workflows_run',
            toolInput: { workflowId: 'wf_mutual_b' },
          },
        ],
      });
      await rpcs.get('workflows.define')!({
        id: 'wf_mutual_b',
        name: 'Mutual B',
        steps: [
          {
            id: 'call_a',
            name: 'Call A',
            kind: 'tool',
            prompt: 'Call A',
            toolName: 'workflows_run',
            toolInput: { workflowId: 'wf_mutual_a' },
          },
        ],
      });
      const mutualRes = (await rpcs.get('workflows.run')!({ workflowId: 'wf_mutual_a' })) as {
        status: string;
        results: Array<{ stepId: string; status: string; error?: string }>;
      };
      expect(mutualRes.status).toBe('failed');
      expect(mutualRes.results[0]!.status).toBe('failed');

      // 3. Linear chain succeeds up to MAX_WORKFLOW_RECURSION_DEPTH (4) and rejects depth 5
      expect(MAX_WORKFLOW_RECURSION_DEPTH).toBe(4);
      await rpcs.get('workflows.define')!({
        id: 'wf_chain_leaf',
        name: 'Chain Leaf',
        steps: [{ id: 'leaf', name: 'Leaf', prompt: 'finish' }],
      });
      await rpcs.get('workflows.define')!({
        id: 'wf_chain_4',
        name: 'Chain 4',
        steps: [{ id: 's4', name: 'S4', kind: 'tool', prompt: 'call leaf', toolName: 'workflows_run', toolInput: { workflowId: 'wf_chain_leaf' } }],
      });
      await rpcs.get('workflows.define')!({
        id: 'wf_chain_3',
        name: 'Chain 3',
        steps: [{ id: 's3', name: 'S3', kind: 'tool', prompt: 'call 4', toolName: 'workflows_run', toolInput: { workflowId: 'wf_chain_4' } }],
      });
      await rpcs.get('workflows.define')!({
        id: 'wf_chain_2',
        name: 'Chain 2',
        steps: [{ id: 's2', name: 'S2', kind: 'tool', prompt: 'call 3', toolName: 'workflows_run', toolInput: { workflowId: 'wf_chain_3' } }],
      });
      await rpcs.get('workflows.define')!({
        id: 'wf_chain_1',
        name: 'Chain 1',
        steps: [{ id: 's1', name: 'S1', kind: 'tool', prompt: 'call 2', toolName: 'workflows_run', toolInput: { workflowId: 'wf_chain_2' } }],
      });
      // Depth 4: wf_chain_2 (1) -> wf_chain_3 (2) -> wf_chain_4 (3) -> wf_chain_leaf (4) succeeds!
      const okDepth = (await rpcs.get('workflows.run')!({ workflowId: 'wf_chain_2' })) as { status: string };
      expect(okDepth.status).toBe('completed');
      // Depth 5: wf_chain_1 (1) -> wf_chain_2 (2) -> wf_chain_3 (3) -> wf_chain_4 (4) -> wf_chain_leaf (5) fails!
      const tooDeep = (await rpcs.get('workflows.run')!({ workflowId: 'wf_chain_1' })) as { status: string };
      expect(tooDeep.status).toBe('failed');

      // 4. Concurrent run ceiling blocks launches beyond capacity and recovers once runs finish
      expect(MAX_CONCURRENT_WORKFLOW_RUNS).toBe(32);
      const boundedEng = new WorkflowEngine(db, { maxConcurrentRuns: 2 });
      boundedEng.define({
        id: 'wf_gate',
        name: 'Gate',
        steps: [{ id: 'hold', name: 'Hold', prompt: 'wait' }],
      });
      const releases: Array<() => void> = [];
      const gatedRunner = async (): Promise<string> => new Promise<string>((resolve) => {
        releases.push(() => resolve('ok'));
      });
      const r1 = boundedEng.start('wf_gate', gatedRunner);
      const r2 = boundedEng.start('wf_gate', gatedRunner);
      expect(() => boundedEng.start('wf_gate', gatedRunner)).toThrow(/maximum concurrent workflow runs/i);
      await expect(boundedEng.run('wf_gate', gatedRunner)).rejects.toThrow(/maximum concurrent workflow runs/i);
      releases.shift()?.();
      await boundedEng.waitForRun(r1.runId);
      const r3 = boundedEng.start('wf_gate', gatedRunner);
      while (releases.length > 0) releases.shift()?.();
      await Promise.all([boundedEng.waitForRun(r2.runId), boundedEng.waitForRun(r3.runId)]);

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('markInterruptedRunFailed and missing-definition orphan recovery atomically fail waiting_approval/pending steps and never expose pendingApprovals on terminal runs', async () => {
    const db = new Database(':memory:');
    try {
      const eng = new WorkflowEngine(db);
      eng.define({
        id: 'wf_parallel_approval',
        name: 'Parallel Approval Crash',
        steps: [
          { id: 'approve_a', name: 'Approve A', kind: 'approval', prompt: 'Approve A?', choices: ['yes', 'no'] },
          { id: 'work_b', name: 'Work B', kind: 'prompt', prompt: 'Do work B' },
          { id: 'finish', name: 'Finish', kind: 'prompt', prompt: 'Done', dependsOn: ['approve_a', 'work_b'] },
        ],
      });

      // Start run where work_b blocks while approve_a enters waiting_approval
      let workStarted!: () => void;
      const workEntered = new Promise<void>((r) => { workStarted = r; });
      const started = eng.start('wf_parallel_approval', async () => {
        workStarted();
        return new Promise<string>(() => { /* simulate crash before completion */ });
      });
      await workEntered;
      // Wait a microtask tick for approve_a to persist waiting_approval
      await Promise.resolve();

      // Simulate unclean daemon crash + corrupt definition_json so resumeRun fails and triggers markInterruptedRunFailed
      eng.dispose();
      db.query('UPDATE mod_workflow_runs SET definition_json = ? WHERE run_id = ?').run('{corrupt', started.runId);

      // Re-instantiate engine: missing/corrupt definition on restart MUST transition waiting_approval/pending steps to failed and clear pendingApprovals
      const restartedMissing = new WorkflowEngine(db);
      const orphanDetail = restartedMissing.getRunDetail(started.runId)!;
      expect(orphanDetail.status).toBe('failed');
      expect(orphanDetail.pendingApprovals).toBeUndefined();
      expect(orphanDetail.results.some((r) => r.status === 'waiting_approval' || r.status === 'pending' || r.status === 'running')).toBe(false);

      // Now explicitly test the interrupted -> resumeInterruptedRuns -> markInterruptedRunFailed DB branch
      const run2Id = 'wfrun_interrupted_fail';
      const now = Date.now();
      db.query(`
        INSERT INTO mod_workflow_runs (run_id, workflow_id, status, started_at, finished_at, results_json, context_json, pending_approvals_json, definition_json)
        VALUES (?, 'wf_parallel_approval', 'interrupted', ?, NULL, ?, '{}', ?, ?)
      `).run(
        run2Id,
        now,
        JSON.stringify([
          { stepId: 'approve_a', status: 'waiting_approval', attempts: 1, startedAt: now },
          { stepId: 'work_b', status: 'pending', attempts: 1 },
          { stepId: 'finish', status: 'pending', attempts: 0 },
        ]),
        JSON.stringify([{ stepId: 'approve_a', stepName: 'Approve A', prompt: 'Approve A?', choices: ['yes', 'no'], requestedAt: now }]),
        '{corrupt_snapshot',
      );
      db.query(`
        INSERT INTO mod_workflow_step_runs (run_id, step_id, status, attempts, started_at)
        VALUES (?, 'approve_a', 'waiting_approval', 1, ?), (?, 'work_b', 'pending', 1, ?), (?, 'finish', 'pending', 0, NULL)
      `).run(run2Id, now, run2Id, now, run2Id);
      db.query(`
        INSERT INTO mod_workflow_step_checkpoints (run_id, step_id, status, output_json, updated_at)
        VALUES (?, 'approve_a', 'waiting_approval', ?, ?), (?, 'work_b', 'pending', '{}', ?)
      `).run(
        run2Id,
        JSON.stringify({ pendingApproval: { stepId: 'approve_a', stepName: 'Approve A', prompt: 'Approve A?', requestedAt: now } }),
        now,
        run2Id,
        now,
      );

      await restartedMissing.resumeInterruptedRuns(async () => 'never');

      const detail2 = restartedMissing.getRunDetail(run2Id)!;
      expect(detail2.status).toBe('failed');
      expect(detail2.pendingApprovals).toBeUndefined();
      expect(detail2.results.every((r) => r.status === 'failed')).toBe(true);

      const listMatch = restartedMissing.listRuns('wf_parallel_approval', 20).find((r) => r.runId === run2Id)!;
      expect(listMatch.status).toBe('failed');
      expect(listMatch.pendingApprovals).toBeUndefined();

      const nonTerminalStepRows = db.query<{ c: number }, [string]>(
        "SELECT COUNT(*) AS c FROM mod_workflow_step_runs WHERE run_id = ? AND status IN ('waiting_approval', 'pending', 'running')",
      ).get(run2Id)!;
      expect(nonTerminalStepRows.c).toBe(0);

      const nonTerminalCheckpoints = db.query<{ c: number }, [string]>(
        "SELECT COUNT(*) AS c FROM mod_workflow_step_checkpoints WHERE run_id = ? AND status IN ('waiting_approval', 'pending', 'running')",
      ).get(run2Id)!;
      expect(nonTerminalCheckpoints.c).toBe(0);
    } finally {
      db.close();
    }
  });

  test('approveStep validates input.choice against declared step.choices without corrupting paused run state', async () => {
    const db = new Database(':memory:');
    try {
      const eng = new WorkflowEngine(db);
      eng.define({
        id: 'wf_choices',
        name: 'Choices Validation',
        steps: [
          {
            id: 'gate',
            name: 'Release Track',
            kind: 'approval',
            prompt: 'Select release track',
            choices: ['canary', 'full'],
          },
          {
            id: 'ship_canary',
            name: 'Ship Canary',
            prompt: 'ship canary',
            dependsOn: ['gate'],
            when: { stepId: 'gate', op: 'equals', value: 'canary' },
          },
          {
            id: 'ship_full',
            name: 'Ship Full',
            prompt: 'ship full',
            dependsOn: ['gate'],
            when: { stepId: 'gate', op: 'equals', value: 'full' },
          },
        ],
      });

      const paused = await eng.run('wf_choices', async (step) => `ran:${step.id}`);
      expect(paused.status).toBe('waiting_approval');

      // Unknown choice on approve MUST reject and keep run in waiting_approval
      await expect(
        eng.approveStep({ runId: paused.runId, stepId: 'gate', decision: 'approve', choice: 'canry-typo' }, async (s) => `ran:${s.id}`),
      ).rejects.toThrow(/invalid choice/i);
      expect(eng.getRunDetail(paused.runId)?.status).toBe('waiting_approval');

      // Missing/empty choice when choices are declared MUST reject
      await expect(
        eng.approveStep({ runId: paused.runId, stepId: 'gate', decision: 'approve' }, async (s) => `ran:${s.id}`),
      ).rejects.toThrow(/invalid choice/i);

      // Unknown choice on reject MUST also reject
      await expect(
        eng.approveStep({ runId: paused.runId, stepId: 'gate', decision: 'reject', choice: 'bogus' }, async (s) => `ran:${s.id}`),
      ).rejects.toThrow(/invalid choice/i);

      // Valid declared choice succeeds and routes downstream conditional step accurately
      const completed = await eng.approveStep(
        { runId: paused.runId, stepId: 'gate', decision: 'approve', choice: 'full' },
        async (s) => `ran:${s.id}`,
      );
      expect(completed.status).toBe('completed');
      expect(completed.results.find((r) => r.stepId === 'ship_canary')?.status).toBe('skipped');
      expect(completed.results.find((r) => r.stepId === 'ship_full')?.status).toBe('done');
    } finally {
      db.close();
    }
  });

  test('propagates callerSessionId, parentRunId, and ancestorRunIds across workflows_run, nested sub-workflows, approval resumes, and interrupted restarts', async () => {
    const db = new Database(':memory:');
    try {
      const observedSteps: Array<{
        workflowId: string;
        stepId: string;
        runId: string;
        callerSessionId?: string | undefined;
        parentRunId?: string | undefined;
        ancestorRunIds?: readonly string[] | undefined;
      }> = [];
      const tools = new Map<string, (input: unknown, ctx: { cwd: string; workspaceRoot: string; sessionId: string }) => Promise<{ output: string; isError?: boolean; detail?: string }>>();
      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      let engineRef: WorkflowEngine | null = null;

      const mod = createWorkflowsModule(
        db,
        async (step, _prior, _sig, ctx) => {
          observedSteps.push({
            workflowId: ctx?.workflowId ?? '',
            stepId: step.id,
            runId: ctx?.runId ?? '',
            callerSessionId: ctx?.callerSessionId,
            parentRunId: ctx?.parentRunId,
            ancestorRunIds: ctx?.ancestorRunIds,
          });
          if (step.id === 'invoke_grandchild') {
            const subRes = await tools.get('workflows_run')!(
              { workflowId: 'wf_grandchild' },
              { cwd: '.', workspaceRoot: '.', sessionId: 'sess_child_step' },
            );
            if (subRes.isError) throw new Error(subRes.output);
            return subRes.detail ?? subRes.output;
          }
          return `ok:${step.id}`;
        },
        {
          onReady: (e) => { engineRef = e; },
          toolRunner: async (step, ctx) => {
            observedSteps.push({
              workflowId: ctx.workflowId,
              stepId: step.id,
              runId: ctx.runId,
              callerSessionId: ctx.callerSessionId,
              parentRunId: ctx.parentRunId,
              ancestorRunIds: ctx.ancestorRunIds,
            });
            const tool = tools.get(step.toolName ?? '');
            if (!tool) throw new Error(`Unknown tool ${step.toolName}`);
            const res = await tool(step.toolInput ?? {}, { cwd: '.', workspaceRoot: '.', sessionId: 'sess_parent_tool_step' });
            if (res.isError) throw new Error(res.output);
            return res.detail ?? res.output;
          },
        },
      );
      mod.setup({
        registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        registerTool: (t) => { tools.set(t.name, t.execute); },
        publishEvent: () => ({ seq: 0, eventId: 'e0', ts: Date.now(), event: { type: 'project.deleted', projectId: 'p' } }),
      });

      await rpcs.get('workflows.define')!({
        id: 'wf_grandchild',
        name: 'Grandchild',
        steps: [
          { id: 'gc_gate', name: 'Approve GC', kind: 'approval', prompt: 'Approve grandchild' },
          { id: 'gc_after', name: 'After GC', prompt: 'finish gc', dependsOn: ['gc_gate'] },
        ],
      });
      await rpcs.get('workflows.define')!({
        id: 'wf_child',
        name: 'Child',
        steps: [
          { id: 'invoke_grandchild', name: 'Run GC', prompt: 'run gc' },
        ],
      });
      await rpcs.get('workflows.define')!({
        id: 'wf_parent',
        name: 'Parent',
        steps: [
          {
            id: 'call_child',
            name: 'Call Child',
            kind: 'tool',
            prompt: 'call child',
            toolName: 'workflows_run',
            toolInput: { workflowId: 'wf_child' },
          },
        ],
      });

      // Trigger parent via workflows_run from an exposed owner session
      const topToolRes = await tools.get('workflows_run')!(
        { workflowId: 'wf_parent' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_exposed_owner' },
      );
      expect(topToolRes.isError).toBeFalsy();
      const parentRunId = topToolRes.detail!;
      const parentRun = engineRef!.getRunDetail(parentRunId)!;
      expect(parentRun.callerSessionId).toBe('sess_exposed_owner');

      // Parent tool step saw callerSessionId='sess_exposed_owner'
      const parentStepObs = observedSteps.find((o) => o.workflowId === 'wf_parent' && o.stepId === 'call_child')!;
      expect(parentStepObs.callerSessionId).toBe('sess_exposed_owner');
      expect(parentStepObs.parentRunId).toBeUndefined();

      // Child prompt step saw callerSessionId='sess_parent_tool_step', parentRunId=parentRunId, ancestorRunIds=[parentRunId]
      const childStepObs = observedSteps.find((o) => o.workflowId === 'wf_child' && o.stepId === 'invoke_grandchild')!;
      expect(childStepObs.callerSessionId).toBe('sess_parent_tool_step');
      expect(childStepObs.parentRunId).toBe(parentRunId);
      expect(childStepObs.ancestorRunIds).toEqual([parentRunId]);
      const childRunId = childStepObs.runId;

      // Grandchild paused at waiting_approval; reload on a fresh WorkflowEngine (simulating daemon restart)
      // and approve -> downstream step MUST still receive persisted callerSessionId, parentRunId, and full ancestorRunIds!
      const gcRun = engineRef!.listRuns('wf_grandchild', 5)[0]!;
      expect(gcRun.status).toBe('waiting_approval');
      expect(gcRun.callerSessionId).toBe('sess_child_step');
      expect(gcRun.parentRunId).toBe(childRunId);

      const restarted = new WorkflowEngine(db);
      const resumedObserved: Array<{
        callerSessionId?: string | undefined;
        parentRunId?: string | undefined;
        ancestorRunIds?: readonly string[] | undefined;
      }> = [];
      const approvedGc = await restarted.approveStep(
        { runId: gcRun.runId, stepId: 'gc_gate', decision: 'approve' },
        async (_step, _prior, _sig, ctx) => {
          resumedObserved.push({
            callerSessionId: ctx?.callerSessionId,
            parentRunId: ctx?.parentRunId,
            ancestorRunIds: ctx?.ancestorRunIds,
          });
          return 'gc-done';
        },
      );
      expect(approvedGc.status).toBe('completed');
      expect(approvedGc.callerSessionId).toBe('sess_child_step');
      expect(approvedGc.parentRunId).toBe(childRunId);
      expect(resumedObserved).toEqual([
        {
          callerSessionId: 'sess_child_step',
          parentRunId: childRunId,
          ancestorRunIds: [parentRunId, childRunId],
        },
      ]);

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('retention pruning never deletes active waiting_approval or interrupted runs or evicts their immutable snapshots after 500+ terminal runs', async () => {
    const db = new Database(':memory:');
    try {
      const eng = new WorkflowEngine(db);
      eng.define({
        id: 'wf_retain_active',
        name: 'Retention Safety',
        steps: [
          { id: 'gate', name: 'Approval Gate', kind: 'approval', prompt: 'Original v1 approval prompt' },
          { id: 'after', name: 'After Gate', prompt: 'Original v1 downstream step', dependsOn: ['gate'] },
        ],
      });

      // 1. Create a paused waiting_approval run with v1 snapshot
      const paused = await eng.run('wf_retain_active', async (s) => `v1:${s.id}`);
      expect(paused.status).toBe('waiting_approval');

      // 2. Also insert an interrupted run
      const interruptedRunId = 'wfrun_keep_interrupted';
      const oldTs = Date.now() - 10_000;
      db.query(`
        INSERT INTO mod_workflow_runs (run_id, workflow_id, status, started_at, finished_at, results_json, context_json)
        VALUES (?, 'wf_retain_active', 'interrupted', ?, NULL, '[]', '{}')
      `).run(interruptedRunId, oldTs);

      // 3. Mutate the live workflow definition to v2 (fast single-step completed runs)
      eng.define({
        id: 'wf_retain_active',
        name: 'Retention Safety v2',
        steps: [{ id: 'fast', name: 'Fast v2', prompt: 'v2 fast step' }],
      });

      // 4. Bulk-insert 505 completed runs and execute 2 more to trigger SQLite + in-memory pruning past MAX_RETAINED_RUNS (500)
      const insertTx = db.transaction(() => {
        for (let i = 0; i < 505; i += 1) {
          const rid = `wfrun_term_${i}`;
          const ts = oldTs + 100 + i;
          db.query(`
            INSERT INTO mod_workflow_runs (run_id, workflow_id, status, started_at, finished_at, results_json, context_json)
            VALUES (?, 'wf_retain_active', 'completed', ?, ?, '[]', '{}')
          `).run(rid, ts, ts + 1);
        }
      });
      insertTx();
      for (let i = 0; i < 2; i += 1) {
        const res = await eng.run('wf_retain_active', async () => 'ok');
        expect(res.status).toBe('completed');
      }

      // Active waiting_approval run and interrupted run MUST still exist intact!
      const stillPaused = eng.getRunDetail(paused.runId);
      expect(stillPaused).not.toBeNull();
      expect(stillPaused?.status).toBe('waiting_approval');
      expect(stillPaused?.pendingApprovals?.length).toBe(1);
      expect(eng.getRunDetail(interruptedRunId)?.status).toBe('interrupted');

      // Terminal runs are bounded at 500
      const terminalCount = db.query<{ c: number }, []>(
        "SELECT COUNT(*) AS c FROM mod_workflow_runs WHERE workflow_id = 'wf_retain_active' AND status IN ('completed', 'failed', 'cancelled')",
      ).get()!.c;
      expect(terminalCount).toBe(500);

      // Approving the old waiting_approval run STILL executes its original v1 immutable snapshot (NOT v2!)
      const executedStepIds: string[] = [];
      const approved = await eng.approveStep(
        { runId: paused.runId, stepId: 'gate', decision: 'approve' },
        async (step) => {
          executedStepIds.push(step.id);
          return `ran:${step.prompt}`;
        },
      );
      expect(approved.status).toBe('completed');
      expect(executedStepIds).toEqual(['after']);
      expect(approved.results.find((r) => r.stepId === 'after')?.output).toBe('ran:Original v1 downstream step');
    } finally {
      db.close();
    }
  });

  test('enforces recursion cycle, depth, and parent abort across approveStep, resumeRun, parentRunId, and cross-session resolveParentRunId isolation', async () => {
    const db = new Database(':memory:');
    try {
      const sessionToRun = new Map<string, string>();
      const eng = new WorkflowEngine(db, {
        maxRecursionDepth: 3,
        resolveParentRunId: (sid) => sessionToRun.get(sid),
      });
      eng.define({
        id: 'wf_a',
        name: 'Workflow A',
        steps: [{ id: 'a1', name: 'Call B', prompt: 'call b' }],
      });
      eng.define({
        id: 'wf_b',
        name: 'Workflow B',
        steps: [
          { id: 'b_gate', name: 'Pause', kind: 'approval', prompt: 'Approve B' },
          { id: 'b2', name: 'Call A or C', prompt: 'continue b', dependsOn: ['b_gate'] },
        ],
      });
      eng.define({
        id: 'wf_c',
        name: 'Workflow C',
        steps: [{ id: 'c1', name: 'Call D', prompt: 'call d' }],
      });
      eng.define({
        id: 'wf_d',
        name: 'Workflow D',
        steps: [{ id: 'd1', name: 'Leaf D', prompt: 'leaf' }],
      });

      // 1. wf_a -> wf_b (pauses on approval), then approveStep(runB) attempts to invoke wf_a -> MUST fail cycle check!
      let runBId = '';
      const runA = await eng.run('wf_a', async () => {
        const b = await eng.run('wf_b', async () => 'unused');
        runBId = b.runId;
        return `paused:${b.runId}`;
      });
      expect(runA.status).toBe('completed');
      expect(runBId).toBeTruthy();

      // Simulate approving runB out-of-band (no ALS parent frame!) where step b2 invokes wf_a
      let cycleErr: Error | undefined;
      const resumedCycle = await eng.approveStep(
        { runId: runBId, stepId: 'b_gate', decision: 'approve' },
        async () => {
          try {
            await eng.run('wf_a', async () => 'should not run');
          } catch (e) {
            cycleErr = e as Error;
            throw e;
          }
          return 'bad';
        },
      );
      expect(resumedCycle.status).toBe('failed');
      expect(cycleErr?.message).toMatch(/Recursive workflow cycle detected.*wf_a/i);

      // 2. Depth limit enforced persistently via parentRunId / resolveParentRunId across async boundaries (depth max = 3)
      // Chain: runA (wf_a, depth 1) -> runB (wf_b, depth 2) -> runC (wf_c, depth 3) -> wf_d (depth 4 > 3 -> REJECTED!)
      const runC = await eng.run(
        'wf_c',
        async (_step, _prior, _sig, ctx) => {
          sessionToRun.set('sess_wf_c_step', ctx!.runId);
          // Detached invocation simulating SessionEngine.drainOutbox losing ALS: callerSessionId maps to runC!
          await expect(
            eng.run('wf_d', async () => 'should not run', { callerSessionId: 'sess_wf_c_step' }),
          ).rejects.toThrow(/recursion depth limit \(3\) exceeded/i);
          return 'depth-checked';
        },
        { parentRunId: runBId },
      );
      expect(runC.status).toBe('completed');

      // 3. Cross-session ALS isolation: unrelated owner session invoked while wf_a is active MUST NOT inherit wf_a's ALS frame
      // (so calling wf_a from unrelated owner session succeeds instead of false-cycle error!)
      let unrelatedSucceeded = false;
      const outerA = await eng.run('wf_a', async () => {
        // Inside wf_a's ALS frame, simulate SessionEngine.drainOutbox running an unrelated session 'sess_unrelated_owner'
        // which is NOT in sessionToRun!
        const unrelatedRun = await eng.run(
          'wf_a',
          async () => {
            unrelatedSucceeded = true;
            return 'unrelated-ok';
          },
          { callerSessionId: 'sess_unrelated_owner' },
        );
        expect(unrelatedRun.status).toBe('completed');
        return 'outer-ok';
      });
      expect(outerA.status).toBe('completed');
      expect(unrelatedSucceeded).toBe(true);

      // 4. Active parent cancellation cascades to child run started via parentRunId without ALS
      let childEntered!: () => void;
      const childEnteredP = new Promise<void>((r) => { childEntered = r; });
      let childSawAbort = false;
      let parentRunId = '';
      const parentP = eng.run('wf_a', async (_s, _p, sig, ctx) => {
        parentRunId = ctx!.runId;
        await new Promise<void>((resolve) => {
          sig?.addEventListener('abort', () => resolve(), { once: true });
        });
        return 'aborted';
      });
      // Wait for parent run to register its active controller
      while (!parentRunId) {
        await Promise.resolve();
      }
      const childP = eng.run(
        'wf_c',
        async (_s, _p, sig) => {
          childEntered();
          await new Promise<void>((resolve) => {
            if (sig?.aborted) {
              childSawAbort = true;
              resolve();
              return;
            }
            sig?.addEventListener('abort', () => {
              childSawAbort = true;
              resolve();
            }, { once: true });
          });
          return 'child-ended';
        },
        { parentRunId },
      );
      await childEnteredP;
      expect(eng.cancelRun(parentRunId)).toBe(true);
      const [parentFinal, childFinal] = await Promise.all([parentP, childP]);
      expect(parentFinal.status).toBe('cancelled');
      expect(childFinal.status).toBe('cancelled');
      expect(childSawAbort).toBe(true);
    } finally {
      db.close();
    }
  });

  test('threads getExtraSecrets across all persisted/read workflow surfaces and redacts live inputs and outputs between steps', async () => {
    const db = new Database(':memory:');
    const opaqueVaultSecret = ['opaque', 'vault', 'tok', 'wf', '774411', 'xyz'].join('_');
    const lateAddedSecret = ['late', 'vault', 'secret', 'wf', '992288', 'abc'].join('_');
    const extraSecrets = [opaqueVaultSecret];
    try {
      const eng = new WorkflowEngine(db, {
        getExtraSecrets: () => extraSecrets,
      });

      eng.define({
        id: 'wf_secret_scrub',
        name: `Deploy with ${opaqueVaultSecret}`,
        steps: [
          { id: 's1', name: 'Step 1', prompt: `Use {{token}} and ${opaqueVaultSecret}` },
          { id: 's2', name: 'Step 2', prompt: 'Consume step 1 output with {{token}}', dependsOn: ['s1'] },
        ],
      });

      // 1. Definition persisted & listed must never contain the opaque vault secret
      const listedDefs = eng.list();
      expect(JSON.stringify(listedDefs)).not.toContain(opaqueVaultSecret);
      const rawDefRow = db.query<{ name: string; steps_json: string }, [string]>(
        'SELECT name, steps_json FROM mod_workflows WHERE id = ?',
      ).get('wf_secret_scrub')!;
      expect(rawDefRow.name).not.toContain(opaqueVaultSecret);
      expect(rawDefRow.steps_json).not.toContain(opaqueVaultSecret);

      // 2. Live execution must scrub inputs AND step 1 outputs before propagating to step 2 AND before persisting
      const observedPrompts: string[] = [];
      const observedPriorOutputs: Array<Record<string, string>> = [];
      const observedInputs: Array<Record<string, string> | undefined> = [];
      const run = await eng.run(
        'wf_secret_scrub',
        async (step, prior, _sig, ctx) => {
          observedPrompts.push(step.prompt);
          observedPriorOutputs.push({ ...prior });
          observedInputs.push(ctx?.inputs ? { ...ctx.inputs } : undefined);
          if (step.id === 's1') {
            return `Step1 produced ${opaqueVaultSecret} and ${lateAddedSecret}`;
          }
          return 'Step2 done';
        },
        { inputs: { token: opaqueVaultSecret } },
      );

      expect(run.status).toBe('completed');
      expect(JSON.stringify(observedPrompts)).not.toContain(opaqueVaultSecret);
      expect(JSON.stringify(observedPriorOutputs)).not.toContain(opaqueVaultSecret);
      expect(JSON.stringify(observedInputs)).not.toContain(opaqueVaultSecret);
      expect(JSON.stringify(run)).not.toContain(opaqueVaultSecret);

      // Raw SQLite tables must not contain opaqueVaultSecret
      const runRow = db.query<{ results_json: string; context_json: string }, [string]>(
        'SELECT results_json, context_json FROM mod_workflow_runs WHERE run_id = ?',
      ).get(run.runId)!;
      expect(runRow.results_json).not.toContain(opaqueVaultSecret);
      expect(runRow.context_json).not.toContain(opaqueVaultSecret);

      // 3. Even a secret added to the vault AFTER persistence is scrubbed on read surfaces (listRuns / getRunDetail)
      extraSecrets.push(lateAddedSecret);
      const detail = eng.getRunDetail(run.runId);
      const runs = eng.listRuns('wf_secret_scrub');
      expect(JSON.stringify(detail)).not.toContain(lateAddedSecret);
      expect(JSON.stringify(runs)).not.toContain(lateAddedSecret);
    } finally {
      db.close();
    }
  });

  test('workflows_run honors caller AbortSignal for pre-aborted and mid-flight cancellation without leaking concurrency slots', async () => {
    const db = new Database(':memory:');
    try {
      const eng = new WorkflowEngine(db, { maxConcurrentRuns: 1 });
      eng.define({
        id: 'wf_abort_tool',
        name: 'Abortable Tool Workflow',
        steps: [
          { id: 's1', name: 'Wait Step', prompt: 'Block until aborted' },
          { id: 's2', name: 'Downstream Step', prompt: 'Never runs on cancel', dependsOn: ['s1'] },
        ],
      });

      let runnerInvocations = 0;
      let stepStarted!: () => void;
      const stepStartedP = new Promise<void>((r) => { stepStarted = r; });
      let stepSignalAborted = false;

      const tools = new Map<
        string,
        (
          input: unknown,
          ctx?: { readonly cwd: string; readonly workspaceRoot: string; readonly sessionId: string; readonly signal?: AbortSignal },
        ) => Promise<{ readonly output: string; readonly isError?: boolean; readonly detail?: string }>
      >();
      const mod = createWorkflowsModule(
        eng,
        async (step, _prior, signal) => {
          runnerInvocations += 1;
          if (step.id === 's1' && runnerInvocations === 1) {
            stepStarted();
            return new Promise<string>((_resolve, reject) => {
              signal?.addEventListener('abort', () => {
                stepSignalAborted = true;
                reject(new Error('step aborted'));
              }, { once: true });
            });
          }
          return `done:${step.id}`;
        },
      );
      await mod.setup({
        registerRpc: () => {},
        registerTool: (spec) => {
          tools.set(spec.name, async (input, ctx) =>
            spec.execute(
              spec.inputSchema.parse(input),
              (ctx ?? { cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess_owner' }) as {
                readonly cwd: string;
                readonly workspaceRoot: string;
                readonly sessionId: string;
              },
            ),
          );
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const workflowsRun = tools.get('workflows_run')!;

      // 1. Pre-aborted caller signal fails immediately without invoking runner or persisting a run
      const preAborted = new AbortController();
      preAborted.abort(new Error('turn already cancelled'));
      const preRes = await workflowsRun(
        { workflowId: 'wf_abort_tool' },
        { cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess_owner', signal: preAborted.signal },
      );
      expect(preRes.isError).toBe(true);
      expect(preRes.output).toMatch(/cancelled/i);
      expect(runnerInvocations).toBe(0);
      expect(eng.listRuns('wf_abort_tool')).toHaveLength(0);

      // 2. Mid-flight caller signal abort cancels active DAG, aborts running step, and releases maxConcurrentRuns slot
      const liveAbort = new AbortController();
      const pendingP = workflowsRun(
        { workflowId: 'wf_abort_tool' },
        { cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess_owner', signal: liveAbort.signal },
      );
      await stepStartedP;
      liveAbort.abort(new Error('turn cancelled'));
      const cancelledRes = await pendingP;
      expect(stepSignalAborted).toBe(true);
      expect(cancelledRes.isError).toBe(true);
      expect(cancelledRes.output).toMatch(/cancelled/i);
      expect(cancelledRes.detail).toBeTruthy();
      const cancelledRun = eng.getRunDetail(cancelledRes.detail!);
      expect(cancelledRun?.status).toBe('cancelled');
      expect(cancelledRun?.results.find((r) => r.stepId === 's2')?.status).toBe('skipped');

      // 3. Concurrency slot (maxConcurrentRuns=1) was cleanly released — a subsequent run succeeds
      const followUp = await workflowsRun(
        { workflowId: 'wf_abort_tool' },
        { cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess_owner' },
      );
      expect(followUp.isError).toBe(false);
      expect(followUp.output).toMatch(/completed/i);

      mod.dispose?.();
    } finally {
      db.close();
    }
  });
});
