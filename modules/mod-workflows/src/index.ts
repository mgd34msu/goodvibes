import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';

export interface WorkflowStepDef {
  readonly id: string;
  readonly name: string;
  readonly prompt: string;
  readonly dependsOn?: readonly string[] | undefined;
}

export interface WorkflowDefinition {
  readonly id: string;
  readonly name: string;
  readonly steps: readonly WorkflowStepDef[];
}

export interface WorkflowStepResult {
  readonly stepId: string;
  readonly status: 'done' | 'failed' | 'skipped';
  readonly output?: string | undefined;
  readonly error?: string | undefined;
}

export interface WorkflowRunRecord {
  readonly runId: string;
  readonly workflowId: string;
  readonly status: 'completed' | 'failed';
  readonly results: readonly WorkflowStepResult[];
  readonly finishedAt: number;
}

/** Topological sort with strict non-empty, duplicate-ID, cycle, and unknown-dependency validation. */
export function sortWorkflowSteps(steps: readonly WorkflowStepDef[]): WorkflowStepDef[] {
  if (steps.length === 0) {
    throw new Error('Workflow must contain at least one step');
  }
  const byId = new Map<string, WorkflowStepDef>();
  for (const s of steps) {
    if (!s.id.trim()) {
      throw new Error('Workflow step id cannot be empty');
    }
    if (byId.has(s.id)) {
      throw new Error(`Duplicate workflow step id: "${s.id}"`);
    }
    byId.set(s.id, s);
  }
  const state = new Map<string, 'visiting' | 'visited'>();
  const ordered: WorkflowStepDef[] = [];

  const visit = (step: WorkflowStepDef): void => {
    const st = state.get(step.id);
    if (st === 'visited') return;
    if (st === 'visiting') throw new Error(`Workflow cycle detected at step "${step.id}"`);
    state.set(step.id, 'visiting');
    for (const depId of step.dependsOn ?? []) {
      const dep = byId.get(depId);
      if (!dep) throw new Error(`Workflow step "${step.id}" depends on unknown step "${depId}"`);
      visit(dep);
    }
    state.set(step.id, 'visited');
    ordered.push(step);
  };

  for (const s of steps) visit(s);
  return ordered;
}

export type WorkflowStepRunner = (step: WorkflowStepDef, priorOutputs: Readonly<Record<string, string>>) => Promise<string>;

const MAX_RETAINED_RUNS = 100;

export class WorkflowEngine {
  private readonly defs = new Map<string, WorkflowDefinition>();
  private readonly runs: WorkflowRunRecord[] = [];

  define(def: WorkflowDefinition): WorkflowDefinition {
    sortWorkflowSteps(def.steps); // validate DAG upfront
    this.defs.set(def.id, def);
    return def;
  }

  list(): WorkflowDefinition[] {
    return [...this.defs.values()];
  }

  listRuns(): WorkflowRunRecord[] {
    return [...this.runs];
  }

  clear(): void {
    this.defs.clear();
    this.runs.length = 0;
  }

  async run(workflowId: string, runner: WorkflowStepRunner): Promise<WorkflowRunRecord> {
    const def = this.defs.get(workflowId);
    if (!def) throw new Error(`Unknown workflow: ${workflowId}`);
    const ordered = sortWorkflowSteps(def.steps);
    const outputs = Object.create(null) as Record<string, string>;
    const results: WorkflowStepResult[] = [];
    const failed = new Set<string>();

    for (const step of ordered) {
      const blocked = (step.dependsOn ?? []).some((d) => failed.has(d));
      if (blocked) {
        failed.add(step.id);
        results.push({ stepId: step.id, status: 'skipped', error: 'Upstream dependency failed' });
        continue;
      }
      try {
        const out = await runner(step, outputs);
        Object.defineProperty(outputs, step.id, { value: out, enumerable: true, writable: true, configurable: true });
        results.push({ stepId: step.id, status: 'done', output: out });
      } catch (err) {
        failed.add(step.id);
        results.push({ stepId: step.id, status: 'failed', error: err instanceof Error ? err.message : String(err) });
      }
    }

    const record: WorkflowRunRecord = {
      runId: `wfrun_${randomUUID().slice(0, 10)}`,
      workflowId,
      status: failed.size > 0 ? 'failed' : 'completed',
      results,
      finishedAt: Date.now(),
    };
    this.runs.unshift(record);
    if (this.runs.length > MAX_RETAINED_RUNS) {
      this.runs.length = MAX_RETAINED_RUNS;
    }
    return record;
  }
}

export function createWorkflowsModule(
  engine = new WorkflowEngine(),
  defaultRunner: WorkflowStepRunner = async (step) => `Completed: ${step.name}`,
): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'mod-workflows',
      name: 'DAG Workflows',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Multi-step DAG workflow definitions with topological execution and dependency propagation',
      capabilities: ['workflows.define', 'workflows.list', 'workflows.run', 'workflows.runs'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'workflows.define',
        riskClass: 'write',
        description: 'Define or update a DAG workflow',
        inputSchema: z.object({
          id: z.string().trim().min(1),
          name: z.string().trim().min(1),
          steps: z.array(z.object({
            id: z.string().trim().min(1),
            name: z.string().trim().min(1),
            prompt: z.string().trim().min(1),
            dependsOn: z.array(z.string()).optional(),
          })).min(1),
        }),
        handler: async (p) => engine.define(p),
      });
      ctx.registerRpc({
        method: 'workflows.list',
        riskClass: 'read',
        description: 'List defined workflows',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ workflows: engine.list() }),
      });
      ctx.registerRpc({
        method: 'workflows.run',
        riskClass: 'exec',
        description: 'Execute a defined workflow',
        inputSchema: z.object({ workflowId: z.string().min(1) }),
        handler: async (p) => engine.run(p.workflowId, defaultRunner),
      });
      ctx.registerRpc({
        method: 'workflows.runs',
        riskClass: 'read',
        description: 'List recent workflow run records',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ runs: engine.listRuns() }),
      });
    },
    dispose() {
      engine.clear();
    },
  });
}
