import type { Database } from 'bun:sqlite';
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
  private readonly db?: Database | undefined;

  constructor(db?: Database) {
    this.db = db;
    if (db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS mod_workflows (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT NOT NULL,
          steps_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      this.loadFromDb();
    }
  }

  private loadFromDb(): void {
    if (!this.db) return;
    const rows = this.db.query<{ id: string; name: string; steps_json: string }, []>(
      'SELECT id, name, steps_json FROM mod_workflows ORDER BY updated_at DESC',
    ).all();
    for (const r of rows) {
      if (this.defs.has(r.id)) continue;
      try {
        const steps = JSON.parse(r.steps_json) as WorkflowStepDef[];
        if (Array.isArray(steps) && steps.length > 0) {
          sortWorkflowSteps(steps);
          this.defs.set(r.id, { id: r.id, name: r.name, steps });
        }
      } catch {
        // Ignore malformed legacy row
      }
    }
  }

  define(def: WorkflowDefinition): WorkflowDefinition {
    sortWorkflowSteps(def.steps); // validate DAG upfront
    this.defs.set(def.id, def);
    this.db?.query(
      'INSERT OR REPLACE INTO mod_workflows (id, name, description, steps_json, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(def.id, def.name, '', JSON.stringify(def.steps), Date.now());
    return def;
  }

  list(): WorkflowDefinition[] {
    this.loadFromDb();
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
    this.loadFromDb();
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
  engineOrDb?: WorkflowEngine | Database,
  defaultRunner: WorkflowStepRunner = async (step) => `Completed: ${step.name}`,
): GoodVibesModule {
  let engine: WorkflowEngine | undefined = engineOrDb instanceof WorkflowEngine ? engineOrDb : undefined;
  const db = engineOrDb && !(engineOrDb instanceof WorkflowEngine) ? engineOrDb : undefined;
  const getEngine = (): WorkflowEngine => {
    engine ??= new WorkflowEngine(db);
    return engine;
  };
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
      const eng = getEngine();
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
        handler: async (p) => eng.define(p),
      });
      ctx.registerRpc({
        method: 'workflows.list',
        riskClass: 'read',
        description: 'List defined workflows',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ workflows: eng.list() }),
      });
      ctx.registerRpc({
        method: 'workflows.run',
        riskClass: 'exec',
        description: 'Execute a defined workflow',
        inputSchema: z.object({ workflowId: z.string().min(1) }),
        handler: async (p) => eng.run(p.workflowId, defaultRunner),
      });
      ctx.registerRpc({
        method: 'workflows.runs',
        riskClass: 'read',
        description: 'List recent workflow run records',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ runs: eng.listRuns() }),
      });
      ctx.registerTool?.({
        name: 'workflows_run',
        description: 'Run a registered multi-step DAG workflow by ID.',
        riskClass: 'exec',
        inputSchema: z.object({ workflowId: z.string().min(1) }),
        activityLabel: (i) => `Running workflow ${(i as { workflowId?: string }).workflowId ?? ''}`,
        execute: async (i) => {
          const run = await eng.run((i as { workflowId: string }).workflowId, defaultRunner);
          return { output: `Workflow ${run.workflowId} ${run.status} (${run.results.length} steps)`, detail: run.runId, isError: run.status === 'failed' };
        },
      });
    },
    dispose() {
      engine?.clear();
    },
  });
}
