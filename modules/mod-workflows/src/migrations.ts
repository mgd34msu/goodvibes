import type { Database } from 'bun:sqlite';
import { MOD_WORKFLOWS_DDL } from '@goodvibes/contracts';
import type { SchemaMigrationSpec } from '@goodvibes/kernel';

const MOD_WORKFLOWS_V1_DDL = `
  ${MOD_WORKFLOWS_DDL}
  CREATE TABLE IF NOT EXISTS mod_workflow_runs (
    run_id TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL,
    project_id TEXT,
    caller_session_id TEXT,
    parent_run_id TEXT,
    status TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    results_json TEXT NOT NULL,
    context_json TEXT NOT NULL,
    pending_approvals_json TEXT,
    max_concurrency INTEGER,
    definition_json TEXT
  );
  CREATE TABLE IF NOT EXISTS mod_workflow_step_runs (
    run_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    output TEXT,
    error TEXT,
    started_at INTEGER,
    finished_at INTEGER,
    PRIMARY KEY (run_id, step_id)
  );
  CREATE TABLE IF NOT EXISTS mod_workflow_step_checkpoints (
    run_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    status TEXT NOT NULL,
    output_json TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, step_id)
  );
  CREATE INDEX IF NOT EXISTS idx_workflow_runs_wf_started ON mod_workflow_runs(workflow_id, started_at DESC);
  CREATE INDEX IF NOT EXISTS idx_workflow_checkpoints_run ON mod_workflow_step_checkpoints(run_id, updated_at DESC);
`;

const WORKFLOW_RUN_ADDITIVE_COLS: readonly (readonly [string, string])[] = [
  ['project_id', 'TEXT'],
  ['pending_approvals_json', 'TEXT'],
  ['max_concurrency', 'INTEGER'],
  ['definition_json', 'TEXT'],
  ['caller_session_id', 'TEXT'],
  ['parent_run_id', 'TEXT'],
];

export const MOD_WORKFLOWS_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_workflows_v1_baseline',
    checksumSource: `${MOD_WORKFLOWS_V1_DDL}\n-- additive-v1:max_concurrency,${WORKFLOW_RUN_ADDITIVE_COLS.map(([c]) => c).join(',')}`,
    up(db: Database): void {
      db.exec(MOD_WORKFLOWS_V1_DDL);
      const wfCols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_workflows)').all().map((c) => c.name));
      if (!wfCols.has('max_concurrency')) {
        db.exec('ALTER TABLE mod_workflows ADD COLUMN max_concurrency INTEGER');
      }
      const runCols = new Set(
        db.query<{ name: string }, []>('PRAGMA table_info(mod_workflow_runs)').all().map((c) => c.name),
      );
      for (const [col, def] of WORKFLOW_RUN_ADDITIVE_COLS) {
        if (!runCols.has(col)) db.exec(`ALTER TABLE mod_workflow_runs ADD COLUMN ${col} ${def}`);
      }
    },
  },
];
