import { describe, expect, test } from 'bun:test';
import { sortWorkflowSteps, WorkflowEngine } from './index.ts';

describe('mod-workflows', () => {
  test('executes DAG steps in topological order, detects cycles, and skips downstream on failure', async () => {
    expect(() => sortWorkflowSteps([
      { id: 'a', name: 'A', prompt: 'a', dependsOn: ['b'] },
      { id: 'b', name: 'B', prompt: 'b', dependsOn: ['a'] },
    ])).toThrow(/cycle/i);

    const eng = new WorkflowEngine();
    eng.define({
      id: 'ci-fix',
      name: 'CI Fix',
      steps: [
        { id: 'verify', name: 'Verify', prompt: 'v', dependsOn: ['fix'] },
        { id: 'fix', name: 'Fix', prompt: 'f' },
      ],
    });
    const order: string[] = [];
    const run = await eng.run('ci-fix', async (step) => {
      order.push(step.id);
      return `ok:${step.id}`;
    });
    expect(order).toEqual(['fix', 'verify']);
    expect(run.status).toBe('completed');

    const failedRun = await eng.run('ci-fix', async (step) => {
      if (step.id === 'fix') throw new Error('boom');
      return 'never';
    });
    expect(failedRun.status).toBe('failed');
    expect(failedRun.results[1]?.status).toBe('skipped');
  });
});
