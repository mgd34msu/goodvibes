import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  RemoteWorkerDisconnectedError,
  WorkflowEngine,
  type WorkflowRemoteStepExecutor,
  type WorkflowStepDef,
  type WorkflowStepRunContext,
} from './index.ts';

describe('Workflow DAG Step Placement & Failover Persistence', () => {
  test('persists executedOnNodeId and fencingToken to mod_workflow_step_runs and reloads cleanly from SQLite', async () => {
    const db = new Database(':memory:');
    try {
      const remoteExecutor: WorkflowRemoteStepExecutor<WorkflowStepDef, WorkflowStepRunContext> = {
        selectNode: ({ placement, minFencingToken }) => {
          if (placement.requiredCapabilities?.includes('gpu')) {
            return { nodeId: 'worker-gpu-1', fencingToken: Math.max(minFencingToken, 7) };
          }
          return null;
        },
        executeRemoteStep: async ({ step, nodeId, fencingToken }) =>
          `remote:${nodeId}:epoch=${fencingToken}:${step.id}`,
      };

      const engine = new WorkflowEngine(db, { remoteExecutor });
      engine.define({
        id: 'wf-placed',
        name: 'Placed Workflow',
        steps: [
          {
            id: 'local-prep',
            name: 'Local Prep',
            prompt: 'prepare workspace',
            placement: { affinity: 'local' },
          },
          {
            id: 'gpu-train',
            name: 'GPU Train',
            prompt: 'run training',
            dependsOn: ['local-prep'],
            placement: {
              affinity: 'prefer-remote',
              requiredCapabilities: ['gpu'],
            },
          },
        ],
      });

      const run = await engine.run('wf-placed', async (step) => `local:${step.id}`);
      expect(run.status).toBe('completed');

      const localStep = run.results.find((r) => r.stepId === 'local-prep')!;
      const gpuStep = run.results.find((r) => r.stepId === 'gpu-train')!;
      expect(localStep.executedOnNodeId).toBeUndefined();
      expect(localStep.fencingToken).toBeUndefined();
      expect(gpuStep.executedOnNodeId).toBe('worker-gpu-1');
      expect(gpuStep.fencingToken).toBe(7);
      expect(gpuStep.output).toBe('remote:worker-gpu-1:epoch=7:gpu-train');

      // Verify raw SQLite columns `node_id` and `fencing_token` in mod_workflow_step_runs
      const row = db
        .query<{ node_id: string | null; fencing_token: number | null }, [string, string]>(
          'SELECT node_id, fencing_token FROM mod_workflow_step_runs WHERE run_id = ? AND step_id = ?',
        )
        .get(run.runId, 'gpu-train');
      expect(row?.node_id).toBe('worker-gpu-1');
      expect(row?.fencing_token).toBe(7);

      // Fresh engine instance loading from same SQLite DB preserves placement fields
      const reloaded = new WorkflowEngine(db);
      const detail = reloaded.getRunDetail(run.runId);
      const reloadedGpu = detail?.results.find((r) => r.stepId === 'gpu-train');
      expect(reloadedGpu?.executedOnNodeId).toBe('worker-gpu-1');
      expect(reloadedGpu?.fencingToken).toBe(7);
    } finally {
      db.close();
    }
  });

  test('fails over to an alternate remote worker with strictly higher fencingToken on worker disconnect', async () => {
    const db = new Database(':memory:');
    try {
      const releases: Array<{ readonly nodeId: string; readonly fencingToken: number }> = [];
      const observedRunningRows: Array<{ readonly nodeId: string | null; readonly token: number | null }> = [];
      let activeRunId = '';

      const remoteExecutor: WorkflowRemoteStepExecutor<WorkflowStepDef, WorkflowStepRunContext> = {
        selectNode: ({ excludeNodeIds, minFencingToken }) => {
          if (!excludeNodeIds.includes('worker-a')) {
            return { nodeId: 'worker-a', fencingToken: minFencingToken };
          }
          if (!excludeNodeIds.includes('worker-b')) {
            return { nodeId: 'worker-b', fencingToken: minFencingToken };
          }
          return null;
        },
        executeRemoteStep: async ({ runId, step, nodeId, fencingToken }) => {
          activeRunId = runId;
          const row = db
            .query<{ node_id: string | null; fencing_token: number | null }, [string, string]>(
              'SELECT node_id, fencing_token FROM mod_workflow_step_runs WHERE run_id = ? AND step_id = ?',
            )
            .get(runId, step.id);
          observedRunningRows.push({ nodeId: row?.node_id ?? null, token: row?.fencing_token ?? null });
          if (nodeId === 'worker-a') {
            throw new RemoteWorkerDisconnectedError('worker-a', fencingToken, 'mesh socket dropped');
          }
          return `recovered-on:${nodeId}:epoch=${fencingToken}`;
        },
        releaseNode: ({ nodeId, fencingToken }) => {
          releases.push({ nodeId, fencingToken });
        },
      };

      const engine = new WorkflowEngine(db, { remoteExecutor });
      engine.define({
        id: 'wf-failover',
        name: 'Failover Workflow',
        steps: [
          {
            id: 'build',
            name: 'Build',
            prompt: 'build project',
            placement: { affinity: 'require-remote', requiredCapabilities: ['linux'] },
          },
        ],
      });

      const run = await engine.run('wf-failover', async () => 'should-not-run-locally');
      expect(run.status).toBe('completed');
      expect(activeRunId).toBe(run.runId);
      // Persisted worker-a epoch 1 before disconnect, then worker-b epoch 2 on failover!
      expect(observedRunningRows).toEqual([
        { nodeId: 'worker-a', token: 1 },
        { nodeId: 'worker-b', token: 2 },
      ]);
      expect(releases).toEqual([{ nodeId: 'worker-a', fencingToken: 1 }]);
      expect(run.results[0]!.executedOnNodeId).toBe('worker-b');
      expect(run.results[0]!.fencingToken).toBe(2);
      expect(run.results[0]!.output).toBe('recovered-on:worker-b:epoch=2');
    } finally {
      db.close();
    }
  });

  test('honors prefer-remote local fallback and require-remote fail-closed semantics', async () => {
    const db = new Database(':memory:');
    try {
      const alwaysDisconnected: WorkflowRemoteStepExecutor<WorkflowStepDef, WorkflowStepRunContext> = {
        selectNode: ({ excludeNodeIds, minFencingToken }) =>
          excludeNodeIds.includes('worker-a') ? null : { nodeId: 'worker-a', fencingToken: minFencingToken },
        executeRemoteStep: async ({ nodeId, fencingToken }) => {
          throw new RemoteWorkerDisconnectedError(nodeId, fencingToken, 'power loss');
        },
      };

      const engine = new WorkflowEngine(db, { remoteExecutor: alwaysDisconnected });
      engine.define({
        id: 'wf-prefer-fallback',
        name: 'Prefer Remote Fallback',
        steps: [
          {
            id: 'step-prefer',
            name: 'Prefer Remote',
            prompt: 'do work',
            placement: { affinity: 'prefer-remote', fallbackLocal: true },
          },
        ],
      });
      engine.define({
        id: 'wf-require-strict',
        name: 'Require Remote Strict',
        steps: [
          {
            id: 'step-require',
            name: 'Require Remote',
            prompt: 'must run remote',
            placement: { affinity: 'require-remote', fallbackLocal: false },
          },
        ],
      });

      const fallbackRun = await engine.run('wf-prefer-fallback', async () => 'ran-locally-after-failover');
      expect(fallbackRun.status).toBe('completed');
      expect(fallbackRun.results[0]!.output).toBe('ran-locally-after-failover');
      expect(fallbackRun.results[0]!.executedOnNodeId).toBeUndefined();

      let localInvoked = false;
      const strictRun = await engine.run('wf-require-strict', async () => {
        localInvoked = true;
        return 'should-never-run';
      });
      expect(strictRun.status).toBe('failed');
      expect(localInvoked).toBe(false);
      expect(strictRun.results[0]!.error).toMatch(/disconnected/i);
    } finally {
      db.close();
    }
  });

  test('a step that had begun on another machine before a restart is not run a second time', async () => {
    const db = new Database(':memory:');
    try {
      const before = new WorkflowEngine(db);
      before.define({
        id: 'wf-resume',
        name: 'Resume After Restart',
        steps: [
          { id: 'finished-there', name: 'Finished There', prompt: 'deploy', placement: { affinity: 'prefer-remote' } },
          {
            id: 'lost-there',
            name: 'Lost There',
            prompt: 'migrate',
            dependsOn: ['finished-there'],
            retry: { maxAttempts: 3 },
            placement: { affinity: 'prefer-remote' },
          },
        ],
      });
      const now = Date.now();
      db.query(`
        INSERT INTO mod_workflow_runs (run_id, workflow_id, status, started_at, finished_at, results_json, context_json, definition_json)
        VALUES ('run-1', 'wf-resume', 'running', ?, NULL, '[]', '{}', ?)
      `).run(now, JSON.stringify(before.list().find((d) => d.id === 'wf-resume')));
      db.query(`
        INSERT INTO mod_workflow_step_runs (run_id, step_id, status, attempts, started_at, node_id, fencing_token)
        VALUES ('run-1', 'finished-there', 'running', 1, ?, 'worker-a', 4)
      `).run(now);

      const begun: string[] = [];
      const after = new WorkflowEngine(db, {
        remoteExecutor: {
          selectNode: ({ minFencingToken }) => ({ nodeId: 'worker-a', fencingToken: minFencingToken }),
          executeRemoteStep: async ({ step }) => {
            begun.push(step.id);
            throw Object.assign(new Error('worker-a is gone'), { code: 'REMOTE_STEP_LOST' });
          },
          resumeRemoteStep: async ({ stepId, nodeId, fencingToken }) => `${stepId}:${nodeId}:${fencingToken}`,
        },
      });
      const [run] = await after.resumeInterruptedRuns(async (step) => {
        begun.push(`here:${step.id}`);
        return 'ran here';
      });
      expect(run?.results.find((r) => r.stepId === 'finished-there')?.output).toBe('finished-there:worker-a:4');
      expect(run?.status).toBe('failed');
      expect(begun).toEqual(['lost-there']);
    } finally {
      db.close();
    }
  });
});
