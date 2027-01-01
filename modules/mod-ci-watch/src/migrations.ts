import type { Database } from 'bun:sqlite';
import { runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';

const MOD_CI_WATCH_V1_DDL = `
  CREATE TABLE IF NOT EXISTS mod_ci_watch_targets (
    id TEXT PRIMARY KEY,
    forge TEXT NOT NULL DEFAULT 'github',
    project_id TEXT,
    owner TEXT NOT NULL,
    repo TEXT NOT NULL,
    ref TEXT NOT NULL,
    last_status TEXT NOT NULL,
    failing_checks_json TEXT NOT NULL,
    last_job_log_excerpt TEXT,
    contract_id TEXT,
    pr_number INTEGER,
    auto_retire INTEGER NOT NULL DEFAULT 1,
    retired_at INTEGER,
    policy_revision TEXT NOT NULL DEFAULT 'v1',
    policy_revoked_at INTEGER,
    max_repairs INTEGER NOT NULL DEFAULT 3,
    repair_attempts INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_ci_continuations (
    id TEXT PRIMARY KEY,
    watch_id TEXT NOT NULL,
    contract_id TEXT,
    repo TEXT NOT NULL,
    ref TEXT NOT NULL,
    failing_checks_json TEXT NOT NULL,
    session_id TEXT,
    attempt_number INTEGER NOT NULL,
    max_attempts INTEGER NOT NULL,
    policy_revision TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_ci_cont_watch ON mod_ci_continuations(watch_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_ci_watch_targets_retired ON mod_ci_watch_targets(retired_at, updated_at);
  CREATE INDEX IF NOT EXISTS idx_ci_watch_targets_lookup ON mod_ci_watch_targets(forge, owner, repo, ref);
`;

const MOD_CI_WATCH_V2_DDL = `
  CREATE TABLE IF NOT EXISTS mod_ci_known_failures (
    run TEXT PRIMARY KEY,
    taken_by TEXT NOT NULL,
    noted_at INTEGER NOT NULL
  );
`;

/** It failed again while an agent still repaired the branch. */
const MOD_CI_WATCH_V3_DDL = 'ALTER TABLE mod_ci_watch_targets ADD COLUMN failure_waits INTEGER NOT NULL DEFAULT 0';

/** The newest GitLab pipeline of the branch and of each merge request. Watches from before learn it with the next answer. */
const MOD_CI_WATCH_V4_DDL = 'ALTER TABLE mod_ci_watch_targets ADD COLUMN newest_pipelines_json TEXT;';

/** The runs whose failure is known. A watch from before that is failing learns the present one with the next answer. */
const MOD_CI_WATCH_V5_DDL = 'ALTER TABLE mod_ci_watch_targets ADD COLUMN failed_runs_json TEXT;';

/** Since when there have been no checks, whether the branch was seen there, and why the watch has ended without everything having passed. */
const MOD_CI_WATCH_V6_DDL = `
  ALTER TABLE mod_ci_watch_targets ADD COLUMN waits_since INTEGER;
  ALTER TABLE mod_ci_watch_targets ADD COLUMN was_there INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE mod_ci_watch_targets ADD COLUMN ended_by TEXT;
  UPDATE mod_ci_watch_targets SET was_there = 1 WHERE last_status != 'pending';
`;

/** What the forge has shown of a branch that failed or has no checks, and since when it is the same; and the forges that answer again only later. */
const MOD_CI_WATCH_V7_DDL = `
  ALTER TABLE mod_ci_watch_targets ADD COLUMN quiet_since INTEGER;
  ALTER TABLE mod_ci_watch_targets ADD COLUMN quiet_seen TEXT;
  CREATE TABLE mod_ci_watch_pauses (
    asker TEXT PRIMARY KEY,
    why TEXT NOT NULL,
    since INTEGER NOT NULL,
    until INTEGER NOT NULL,
    own_ms INTEGER,
    is_for_token INTEGER NOT NULL
  );
`;

/** When a failure was found that the user has not been told of yet. */
const MOD_CI_WATCH_V8_DDL = 'ALTER TABLE mod_ci_watch_targets ADD COLUMN untold_since INTEGER;';

/**
 * The commit where everything had passed, as long as nothing has failed since: the repairs of the next one count anew. And
 * whether the project is known to be the right one: a watch from before can have the one that was open when it was made.
 */
const MOD_CI_WATCH_V9_DDL = `
  ALTER TABLE mod_ci_watch_targets ADD COLUMN passed_commit TEXT;
  ALTER TABLE mod_ci_watch_targets ADD COLUMN is_project_right INTEGER NOT NULL DEFAULT 0;
`;

const CI_WATCH_ADDITIVE_COLS: readonly (readonly [string, string])[] = [
  ['forge', "TEXT NOT NULL DEFAULT 'github'"],
  ['project_id', 'TEXT'],
  ['last_job_log_excerpt', 'TEXT'],
  ['contract_id', 'TEXT'],
  ['pr_number', 'INTEGER'],
  ['auto_retire', 'INTEGER NOT NULL DEFAULT 1'],
  ['retired_at', 'INTEGER'],
  ['policy_revision', "TEXT NOT NULL DEFAULT 'v1'"],
  ['policy_revoked_at', 'INTEGER'],
  ['max_repairs', 'INTEGER NOT NULL DEFAULT 3'],
  ['repair_attempts', 'INTEGER NOT NULL DEFAULT 0'],
];

export const MOD_CI_WATCH_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_ci_watch_v1_baseline',
    checksumSource: `${MOD_CI_WATCH_V1_DDL}\n-- additive-v1:${CI_WATCH_ADDITIVE_COLS.map(([c]) => c).join(',')}`,
    up(db: Database): void {
      runStatements(db, MOD_CI_WATCH_V1_DDL);
      const cols = new Set(
        db.query<{ name: string }, []>('PRAGMA table_info(mod_ci_watch_targets)').all().map((c) => c.name),
      );
      for (const [col, def] of CI_WATCH_ADDITIVE_COLS) {
        if (!cols.has(col)) db.exec(`ALTER TABLE mod_ci_watch_targets ADD COLUMN ${col} ${def}`);
      }
    },
  },
  {
    version: 2,
    name: 'mod_ci_watch_v2_known_failures',
    checksumSource: MOD_CI_WATCH_V2_DDL,
    up(db: Database): void {
      db.exec(MOD_CI_WATCH_V2_DDL);
    },
  },
  {
    version: 3,
    name: 'mod_ci_watch_v3_failure_waits',
    checksumSource: MOD_CI_WATCH_V3_DDL,
    up(db: Database): void {
      const cols = db.query<{ name: string }, []>('PRAGMA table_info(mod_ci_watch_targets)').all();
      if (!cols.some((c) => c.name === 'failure_waits')) db.exec(MOD_CI_WATCH_V3_DDL);
    },
  },
  {
    version: 4,
    name: 'mod_ci_watch_v4_newest_pipelines',
    checksumSource: MOD_CI_WATCH_V4_DDL,
    up(db: Database): void {
      db.exec(MOD_CI_WATCH_V4_DDL);
    },
  },
  {
    version: 5,
    name: 'mod_ci_watch_v5_failed_runs',
    checksumSource: MOD_CI_WATCH_V5_DDL,
    up(db: Database): void {
      db.exec(MOD_CI_WATCH_V5_DDL);
    },
  },
  {
    version: 6,
    name: 'mod_ci_watch_v6_ends_by_itself',
    checksumSource: MOD_CI_WATCH_V6_DDL,
    up(db: Database): void {
      runStatements(db, MOD_CI_WATCH_V6_DDL);
    },
  },
  {
    version: 7,
    name: 'mod_ci_watch_v7_asks_less_often',
    checksumSource: MOD_CI_WATCH_V7_DDL,
    up(db: Database): void {
      runStatements(db, MOD_CI_WATCH_V7_DDL);
    },
  },
  {
    version: 8,
    name: 'mod_ci_watch_v8_untold_since',
    checksumSource: MOD_CI_WATCH_V8_DDL,
    up(db: Database): void {
      db.exec(MOD_CI_WATCH_V8_DDL);
    },
  },
  {
    version: 9,
    name: 'mod_ci_watch_v9_goes_on_after_passing',
    checksumSource: MOD_CI_WATCH_V9_DDL,
    up(db: Database): void {
      runStatements(db, MOD_CI_WATCH_V9_DDL);
    },
  },
];
