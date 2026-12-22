import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { ModuleContext } from '@goodvibes/contracts';
import {
  createWorkflowsModule,
  MAX_WORKFLOW_STEP_TIMEOUT_MS,
  MIN_WORKFLOW_STEP_TIMEOUT_MS,
  WorkflowEngine,
  WorkflowStepSchema,
} from './index.ts';

describe('mod-workflows configurable per-step timeoutMs', () => {
  test('WorkflowStepSchema validates optional timeoutMs bounds and integer constraints', () => {
    const omitted = WorkflowStepSchema.safeParse({
      id: 's1',
      name: 'Default timeout',
      prompt: 'Run check',
    });
    expect(omitted.success).toBe(true);
    if (omitted.success) {
      expect(omitted.data.timeoutMs).toBeUndefined();
    }

    const minOk = WorkflowStepSchema.safeParse({
      id: 's2',
      name: 'Min timeout',
      prompt: 'Run check',
      timeoutMs: MIN_WORKFLOW_STEP_TIMEOUT_MS,
    });
    expect(minOk.success).toBe(true);

    const maxOk = WorkflowStepSchema.safeParse({
      id: 's3',
      name: 'Max timeout',
      prompt: 'Run check',
      timeoutMs: MAX_WORKFLOW_STEP_TIMEOUT_MS,
    });
    expect(maxOk.success).toBe(true);

    expect(
      WorkflowStepSchema.safeParse({ id: 's4', name: 'Too small', prompt: 'x', timeoutMs: 999 }).success,
    ).toBe(false);
    expect(
      WorkflowStepSchema.safeParse({ id: 's5', name: 'Too large', prompt: 'x', timeoutMs: MAX_WORKFLOW_STEP_TIMEOUT_MS + 1 }).success,
    ).toBe(false);
    expect(
      WorkflowStepSchema.safeParse({ id: 's6', name: 'Float', prompt: 'x', timeoutMs: 5_000.5 }).success,
    ).toBe(false);
    expect(
      WorkflowStepSchema.safeParse({ id: 's7', name: 'Negative', prompt: 'x', timeoutMs: -1_000 }).success,
    ).toBe(false);
  });

  test('WorkflowEngine persists step timeoutMs in SQLite and forwards it to step & tool runners and workflows.executeStep', async () => {
    const db = new Database(':memory:');
    try {
      const engine1 = new WorkflowEngine(db);
      expect(() =>
        engine1.define({
          id: 'wf_bad_timeout',
          name: 'Bad Timeout',
          steps: [{ id: 's1', name: 'S1', prompt: 'p', timeoutMs: 500 }],
        }),
      ).toThrow(/timeoutMs/i);

      engine1.define({
        id: 'wf_timed',
        name: 'Timed Workflow',
        steps: [
          { id: 'prompt_step', name: 'Prompt Step', kind: 'prompt', prompt: 'Analyze repo', timeoutMs: 180_000 },
          {
            id: 'tool_step',
            name: 'Tool Step',
            kind: 'tool',
            prompt: 'Read status',
            toolName: 'read_file',
            toolInput: { path: 'README.md' },
            dependsOn: ['prompt_step'],
            timeoutMs: 45_000,
          },
          {
            id: 'default_step',
            name: 'Default Step',
            kind: 'prompt',
            prompt: 'Wrap up',
            dependsOn: ['tool_step'],
          },
        ],
      });
      engine1.dispose();

      // Reload from SQLite in a fresh engine instance
      const engine2 = new WorkflowEngine(db);
      const seenPromptTimeouts: Array<{ stepId: string; stepTimeout?: number | undefined; ctxTimeout?: number | undefined }> = [];
      const seenToolTimeouts: Array<{ stepId: string; stepTimeout?: number | undefined; ctxTimeout?: number | undefined }> = [];

      const run = await engine2.run(
        'wf_timed',
        async (step, _prior, _sig, ctx) => {
          seenPromptTimeouts.push({ stepId: step.id, stepTimeout: step.timeoutMs, ctxTimeout: ctx?.timeoutMs });
          return `ok:${step.id}`;
        },
        {
          toolRunner: async (step, ctx) => {
            seenToolTimeouts.push({ stepId: step.id, stepTimeout: step.timeoutMs, ctxTimeout: ctx.timeoutMs });
            return `tool-ok:${step.id}`;
          },
        },
      );
      expect(run.status).toBe('completed');
      expect(seenPromptTimeouts).toEqual([
        { stepId: 'prompt_step', stepTimeout: 180_000, ctxTimeout: 180_000 },
        { stepId: 'default_step', stepTimeout: undefined, ctxTimeout: undefined },
      ]);
      expect(seenToolTimeouts).toEqual([
        { stepId: 'tool_step', stepTimeout: 45_000, ctxTimeout: 45_000 },
      ]);
      engine2.dispose();

      // Verify workflows.executeStep RPC forwards timeoutMs & projectId
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      let execSeenTimeout: number | undefined;
      let execSeenProjectId: string | undefined;
      const mod = createWorkflowsModule(db, async (step, _prior, _sig, ctx) => {
        execSeenTimeout = step.timeoutMs ?? ctx?.timeoutMs;
        execSeenProjectId = ctx?.projectId;
        return 'remote-done';
      });
      const ctx: ModuleContext = {
        registerRpc: (reg) => {
          rpcs.set(reg.method, async (input) => reg.handler(reg.inputSchema.parse(input)));
        },
        publishEvent: (event, sessionId) => ({ seq: 1, eventId: 'ev_1', ts: Date.now(), ...(sessionId ? { sessionId } : {}), event }),
      };
      await mod.setup(ctx);
      try {
        const res = await rpcs.get('workflows.executeStep')!({
          runId: 'wfrun_t1',
          projectId: 'proj_remote_1',
          stepId: 's_remote',
          prompt: 'Do remote work',
          timeoutMs: 900_000,
        });
        expect(res).toBe('remote-done');
        expect(execSeenTimeout).toBe(900_000);
        expect(execSeenProjectId).toBe('proj_remote_1');
      } finally {
        await mod.dispose?.();
      }
    } finally {
      db.close();
    }
  });
});
