import type { Database } from 'bun:sqlite';
import { MOD_WORKFLOWS_DDL } from '@goodvibes/contracts';
import { runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';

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

const MOD_WORKFLOWS_V2_PLACEMENT_CHECKSUM = `
  ALTER TABLE mod_workflow_step_runs ADD COLUMN node_id TEXT;
  ALTER TABLE mod_workflow_step_runs ADD COLUMN fencing_token INTEGER;
  CREATE INDEX IF NOT EXISTS idx_workflow_step_runs_node ON mod_workflow_step_runs(node_id, status);
`;

/** Workflows did not note where they were made. With a single project there is no doubt; the others run where they are started. */
const ONLY_PROJECT_SQL = `
  UPDATE mod_workflows SET project_id = (SELECT id FROM projects)
  WHERE project_id IS NULL AND (SELECT COUNT(*) FROM projects) = 1
`;

/** A run that is not finished goes on in the project its first step worked in. */
const UNFINISHED_RUN_PROJECTS_SQL = `
  UPDATE mod_workflow_runs SET project_id = (
    SELECT s.project_id FROM daemon_workflow_run_sessions l JOIN sessions s ON s.id = l.session_id
    WHERE l.run_id = mod_workflow_runs.run_id ORDER BY l.created_at ASC LIMIT 1
  ) WHERE project_id IS NULL AND status NOT IN ('completed', 'failed', 'cancelled')
`;

const MOD_WORKFLOWS_V3_PROJECT_CHECKSUM = `
  ALTER TABLE mod_workflows ADD COLUMN project_id TEXT;
  ${ONLY_PROJECT_SQL}
  ${UNFINISHED_RUN_PROJECTS_SQL}
`;

/**
 * Whether the call of a run is still open. Up to version 4.4.0 it was over as soon as the run waited for an answer, so
 * nobody waits for those.
 */
const MOD_WORKFLOWS_V4_AWAITED_SQL = `
  ALTER TABLE mod_workflow_runs ADD COLUMN awaited INTEGER NOT NULL DEFAULT 0;
  UPDATE mod_workflow_runs SET awaited = 1
  WHERE status IN ('running', 'interrupted') AND (parent_run_id IS NOT NULL OR caller_session_id IS NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_workflow_runs_awaited ON mod_workflow_runs(caller_session_id) WHERE awaited = 1;
`;

/** The tool `channel_send` takes the channel as `channel` since version 4.5.0, and an ID there still names it. */
function withChannelNamed(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withChannelNamed);
  if (typeof value !== 'object' || value === null) return value;
  const own = Object.fromEntries(Object.entries(value).map(([key, each]) => [key, withChannelNamed(each)]));
  const input = own['toolInput'];
  if (own['toolName'] !== 'channel_send' || typeof input !== 'object' || input === null || !('channelId' in input)) return own;
  const { channelId, ...rest } = input as Record<string, unknown>;
  return { ...own, toolInput: { channel: channelId, ...rest } };
}

const STEPS_WITH_CHANNEL = [
  { read: "SELECT id, steps_json AS json FROM mod_workflows WHERE steps_json LIKE '%channel_send%'", write: 'UPDATE mod_workflows SET steps_json = ? WHERE id = ?' },
  {
    read: "SELECT run_id AS id, definition_json AS json FROM mod_workflow_runs WHERE definition_json LIKE '%channel_send%' AND status NOT IN ('completed', 'failed', 'cancelled')",
    write: 'UPDATE mod_workflow_runs SET definition_json = ? WHERE run_id = ?',
  },
] as const;

export const MOD_WORKFLOWS_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_workflows_v1_baseline',
    checksumSource: `${MOD_WORKFLOWS_V1_DDL}\n-- additive-v1:max_concurrency,${WORKFLOW_RUN_ADDITIVE_COLS.map(([c]) => c).join(',')}`,
    up(db: Database): void {
      runStatements(db, MOD_WORKFLOWS_V1_DDL);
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
  {
    version: 2,
    name: 'mod_workflows_v2_step_placement',
    checksumSource: MOD_WORKFLOWS_V2_PLACEMENT_CHECKSUM,
    up(db: Database): void {
      const stepCols = new Set(
        db.query<{ name: string }, []>('PRAGMA table_info(mod_workflow_step_runs)').all().map((c) => c.name),
      );
      if (!stepCols.has('node_id')) {
        db.exec('ALTER TABLE mod_workflow_step_runs ADD COLUMN node_id TEXT');
      }
      if (!stepCols.has('fencing_token')) {
        db.exec('ALTER TABLE mod_workflow_step_runs ADD COLUMN fencing_token INTEGER');
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_workflow_step_runs_node ON mod_workflow_step_runs(node_id, status)');
    },
  },
  {
    version: 3,
    name: 'mod_workflows_v3_project',
    checksumSource: MOD_WORKFLOWS_V3_PROJECT_CHECKSUM,
    up(db: Database): void {
      const wfCols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_workflows)').all().map((c) => c.name));
      if (!wfCols.has('project_id')) db.exec('ALTER TABLE mod_workflows ADD COLUMN project_id TEXT');
      const known = new Set(
        db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name),
      );
      if (known.has('projects')) db.exec(ONLY_PROJECT_SQL);
      if (known.has('sessions') && known.has('daemon_workflow_run_sessions')) db.exec(UNFINISHED_RUN_PROJECTS_SQL);
    },
  },
  {
    version: 4,
    name: 'mod_workflows_v4_awaited',
    checksumSource: MOD_WORKFLOWS_V4_AWAITED_SQL,
    up(db: Database): void {
      runStatements(db, MOD_WORKFLOWS_V4_AWAITED_SQL);
    },
  },
  {
    version: 5,
    name: 'mod_workflows_v5_channel_named',
    checksumSource: `${JSON.stringify(STEPS_WITH_CHANNEL)}\n-- channel_send: toolInput.channelId is toolInput.channel`,
    up(db: Database): void {
      for (const { read, write } of STEPS_WITH_CHANNEL) {
        for (const { id, json } of db.query<{ id: string; json: string }, []>(read).all()) {
          let steps: unknown;
          try {
            steps = JSON.parse(json);
          } catch {
            continue; // It can't be read as it is, and stays so.
          }
          db.query(write).run(JSON.stringify(withChannelNamed(steps)), id);
        }
      }
    },
  },
];
