import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { ModuleContext } from '@goodvibes/contracts';
import { createWorkflowsModule } from './index.ts';

describe('mod-workflows workflows.executeStep RPC', () => {
  test('executes prompt and tool workflow steps cleanly and redacts secrets', async () => {
    const db = new Database(':memory:');
    const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
    const secretVal = 'wf_secret_token_987654321';

    const mod = createWorkflowsModule(
      db,
      async (step, priorOutputs) => `prompt:${step.id}:${step.prompt}:prev=${priorOutputs['s1'] ?? 'none'}:${secretVal}`,
      {
        getExtraSecrets: () => [secretVal],
        toolRunner: async (step) => `tool:${step.toolName}:${JSON.stringify(step.toolInput ?? {})}`,
      },
    );
    const ctx: ModuleContext = {
      registerRpc: (reg) => {
        rpcs.set(reg.method, async (input) => reg.handler(reg.inputSchema.parse(input)));
      },
      publishEvent: (event, sessionId) => ({ seq: 1, eventId: 'ev_1', ts: Date.now(), ...(sessionId ? { sessionId } : {}), event }),
    };
    await mod.setup(ctx);

    try {
      const execStep = rpcs.get('workflows.executeStep');
      expect(execStep).toBeDefined();

      const promptOut = await execStep!({
        runId: 'wfrun_1',
        workflowId: 'wf_deploy',
        stepId: 's2',
        stepName: 'Summarize',
        kind: 'prompt',
        prompt: 'Summarize checks',
        priorOutputs: { s1: 'passed' },
      });
      expect(typeof promptOut).toBe('string');
      expect(promptOut as string).toContain('prompt:s2:Summarize checks:prev=passed');
      expect(promptOut as string).not.toContain(secretVal);

      const toolOut = await execStep!({
        runId: 'wfrun_1',
        stepId: 's3',
        stepName: 'Run Tool',
        kind: 'tool',
        prompt: 'Invoke test tool',
        toolName: 'read_file',
        toolInput: { path: 'README.md' },
      });
      expect(toolOut).toBe('tool:read_file:{"path":"README.md"}');

      await expect(
        execStep!({
          runId: 'wfrun_1',
          stepId: 's4',
          kind: 'tool',
          prompt: 'Missing toolName',
        }),
      ).rejects.toThrow(/missing toolName/i);
    } finally {
      await mod.dispose?.();
      db.close();
    }
  });
});
