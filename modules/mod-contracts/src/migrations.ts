import type { Database } from 'bun:sqlite';
import { runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';

const MOD_CONTRACTS_V1_DDL = `
  CREATE TABLE IF NOT EXISTS mod_contracts (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    goal TEXT NOT NULL,
    criteria_json TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_contract_tasks (
    id TEXT PRIMARY KEY,
    contract_id TEXT NOT NULL,
    title TEXT NOT NULL,
    depends_on_json TEXT NOT NULL,
    status TEXT NOT NULL,
    session_id TEXT,
    evidence TEXT,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_contract_attempts (
    id TEXT PRIMARY KEY,
    contract_id TEXT NOT NULL,
    label TEXT NOT NULL,
    driver_id TEXT NOT NULL,
    model TEXT,
    summary TEXT NOT NULL,
    score REAL,
    winner INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_contract_checks (
    id TEXT PRIMARY KEY,
    contract_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    target_id TEXT NOT NULL,
    result TEXT NOT NULL,
    policy_json TEXT NOT NULL,
    decision_ids_json TEXT NOT NULL,
    evidence_digest TEXT,
    receipt_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_contract_amendments (
    id TEXT PRIMARY KEY,
    contract_id TEXT NOT NULL,
    instruction TEXT NOT NULL,
    notes_json TEXT NOT NULL,
    before_criteria_json TEXT NOT NULL,
    after_criteria_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_contract_proofs (
    id TEXT PRIMARY KEY,
    contract_id TEXT NOT NULL,
    attempt_id TEXT,
    workspace_root TEXT NOT NULL,
    artifacts_json TEXT NOT NULL,
    decision_ids_json TEXT NOT NULL,
    verified INTEGER NOT NULL,
    failure_code TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_contract_checks_ctr ON mod_contract_checks(contract_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_contract_proofs_ctr ON mod_contract_proofs(contract_id, created_at DESC);
`;

const MOD_CONTRACTS_V2_KANBAN_DDL = `
  CREATE TABLE IF NOT EXISTS mod_kanban_cards (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    contract_id TEXT,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'backlog',
    priority INTEGER NOT NULL DEFAULT 0,
    wip_group TEXT NOT NULL DEFAULT 'default',
    lease_owner TEXT,
    lease_token TEXT,
    lease_expires_at INTEGER,
    version INTEGER NOT NULL DEFAULT 1,
    source_ref TEXT,
    tainted INTEGER NOT NULL DEFAULT 0,
    quarantined INTEGER NOT NULL DEFAULT 0,
    quarantine_reason TEXT,
    exposed INTEGER NOT NULL DEFAULT 0,
    turn_input_party TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_kanban_cards_project_status
    ON mod_kanban_cards(project_id, status, priority DESC, created_at ASC);
  CREATE INDEX IF NOT EXISTS idx_kanban_cards_wip_lease
    ON mod_kanban_cards(project_id, wip_group, status, lease_expires_at);
  CREATE INDEX IF NOT EXISTS idx_kanban_cards_source_ref
    ON mod_kanban_cards(project_id, source_ref)
    WHERE source_ref IS NOT NULL;
`;

const MOD_CONTRACTS_V3_PROJECT_FOLDER_DDL = 'ALTER TABLE mod_contract_attempts ADD COLUMN project_folder TEXT';

/** Whether the attempt goes on after a restart. The ones made before this did not, and may have been left for weeks. */
const MOD_CONTRACTS_V4_GOES_ON_DDL = 'ALTER TABLE mod_contract_attempts ADD COLUMN goes_on INTEGER NOT NULL DEFAULT 0;';

/** Before this, the reason stood behind the start of the answer in `summary`, and only when there was room for it. */
const MOD_CONTRACTS_V5_FAILURE_REASON_DDL = 'ALTER TABLE mod_contract_attempts ADD COLUMN failure_reason TEXT;';

/** Before this, a contract stayed "running" when all of its attempts had stopped or failed. */
const MOD_CONTRACTS_V6_STOPPED_SQL = `
  UPDATE mod_contracts SET status = CASE WHEN fix_rounds >= max_fix_rounds AND fix_rounds > 0 THEN 'failed' ELSE 'stopped' END
  WHERE status IN ('running', 'verifying')
    AND EXISTS (SELECT 1 FROM mod_contract_attempts a WHERE a.contract_id = mod_contracts.id)
    AND NOT EXISTS (SELECT 1 FROM mod_contract_attempts a WHERE a.contract_id = mod_contracts.id AND a.verification_status != 'failed');
`;

/** A page of contracts, or of one contract's attempts, is read without going through all of them. */
const MOD_CONTRACTS_V7_PAGES_DDL = `
  CREATE INDEX IF NOT EXISTS idx_contracts_updated ON mod_contracts(updated_at);
  CREATE INDEX IF NOT EXISTS idx_contract_attempts_ctr ON mod_contract_attempts(contract_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_contract_tasks_ctr ON mod_contract_tasks(contract_id, updated_at);
`;

/** Whether the decision model failed to check the text of a card. */
const MOD_CONTRACTS_V8_UNCHECKED_DDL = 'ALTER TABLE mod_kanban_cards ADD COLUMN unchecked INTEGER NOT NULL DEFAULT 0;';

/** How an attempt stands with the criteria. Before this, one counted as passed without a look at them. */
const MOD_CONTRACTS_V9_CRITERIA_SQL = `
  ALTER TABLE mod_contract_attempts ADD COLUMN criteria_check TEXT;
  ALTER TABLE mod_contract_attempts ADD COLUMN criteria_error TEXT;
  UPDATE mod_contract_attempts SET criteria_check = 'met'
  WHERE verification_status = 'passed' AND contract_id IN (SELECT id FROM mod_contracts WHERE criteria_json = '[]');
`;

export const MOD_CONTRACTS_OWNED_TABLES = [
  'mod_contracts',
  'mod_contract_tasks',
  'mod_contract_attempts',
  'mod_contract_checks',
  'mod_contract_amendments',
  'mod_contract_proofs',
  'mod_kanban_cards',
] as const;

export const MOD_CONTRACTS_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_contracts_v1_baseline',
    checksumSource: `${MOD_CONTRACTS_V1_DDL}\n-- additive-v1:mod_contracts,mod_contract_attempts,mod_contract_proofs,idx_contract_attempts_session_id`,
    up(db: Database): void {
      runStatements(db, MOD_CONTRACTS_V1_DDL);
      const cCols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_contracts)').all().map((c) => c.name));
      const cMigrations: ReadonlyArray<readonly [string, string]> = [
        ['stakes', "TEXT NOT NULL DEFAULT 'high'"],
        ['locked', 'INTEGER NOT NULL DEFAULT 0'],
        ['fix_rounds', 'INTEGER NOT NULL DEFAULT 0'],
        ['max_fix_rounds', 'INTEGER NOT NULL DEFAULT 3'],
        ['criteria_structured_json', 'TEXT'],
        ['expected_artifacts_json', 'TEXT'],
      ];
      for (const [col, def] of cMigrations) {
        if (!cCols.has(col)) db.exec(`ALTER TABLE mod_contracts ADD COLUMN ${col} ${def}`);
      }

      const aCols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_contract_attempts)').all().map((c) => c.name));
      const aMigrations: ReadonlyArray<readonly [string, string]> = [
        ['session_id', 'TEXT'],
        ['worktree_path', 'TEXT'],
        ['branch_name', 'TEXT'],
        ['answer', 'TEXT'],
        ['diff_stat', 'TEXT'],
        ['unified_diff', 'TEXT'],
        ['verification_status', "TEXT NOT NULL DEFAULT 'pending'"],
        ['decision_id', 'TEXT'],
        ['verified_head_sha', 'TEXT'],
      ];
      for (const [col, def] of aMigrations) {
        if (!aCols.has(col)) db.exec(`ALTER TABLE mod_contract_attempts ADD COLUMN ${col} ${def}`);
      }

      const pCols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_contract_proofs)').all().map((c) => c.name));
      if (!pCols.has('verified_head_sha')) {
        db.exec('ALTER TABLE mod_contract_proofs ADD COLUMN verified_head_sha TEXT');
      }

      // Deduplicate any legacy duplicate session_id rows before enforcing atomic uniqueness via partial UNIQUE index
      runStatements(db, `
        UPDATE mod_contract_attempts
        SET session_id = NULL
        WHERE session_id IS NOT NULL
          AND rowid NOT IN (
            SELECT MIN(rowid) FROM mod_contract_attempts WHERE session_id IS NOT NULL GROUP BY session_id
          );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_contract_attempts_session_id
          ON mod_contract_attempts(session_id)
          WHERE session_id IS NOT NULL;
      `);
    },
  },
  {
    version: 2,
    name: 'mod_contracts_v2_kanban_cards',
    checksumSource: MOD_CONTRACTS_V2_KANBAN_DDL,
    up(db: Database): void {
      runStatements(db, MOD_CONTRACTS_V2_KANBAN_DDL);
    },
  },
  {
    // Attempts from before stay without a folder: they work from the top of their worktree.
    version: 3,
    name: 'mod_contracts_v3_project_folder',
    checksumSource: MOD_CONTRACTS_V3_PROJECT_FOLDER_DDL,
    up(db: Database): void {
      db.exec(MOD_CONTRACTS_V3_PROJECT_FOLDER_DDL);
    },
  },
  {
    version: 4,
    name: 'mod_contracts_v4_goes_on',
    checksumSource: MOD_CONTRACTS_V4_GOES_ON_DDL,
    up(db: Database): void {
      db.exec(MOD_CONTRACTS_V4_GOES_ON_DDL);
    },
  },
  {
    version: 5,
    name: 'mod_contracts_v5_failure_reason',
    checksumSource: MOD_CONTRACTS_V5_FAILURE_REASON_DDL,
    up(db: Database): void {
      db.exec(MOD_CONTRACTS_V5_FAILURE_REASON_DDL);
    },
  },
  {
    version: 6,
    name: 'mod_contracts_v6_stopped',
    checksumSource: MOD_CONTRACTS_V6_STOPPED_SQL,
    up(db: Database): void {
      runStatements(db, MOD_CONTRACTS_V6_STOPPED_SQL);
    },
  },
  {
    version: 7,
    name: 'mod_contracts_v7_pages',
    checksumSource: MOD_CONTRACTS_V7_PAGES_DDL,
    up(db: Database): void {
      runStatements(db, MOD_CONTRACTS_V7_PAGES_DDL);
    },
  },
  {
    version: 8,
    name: 'mod_contracts_v8_unchecked',
    checksumSource: MOD_CONTRACTS_V8_UNCHECKED_DDL,
    up(db: Database): void {
      db.exec(MOD_CONTRACTS_V8_UNCHECKED_DDL);
    },
  },
  {
    version: 9,
    name: 'mod_contracts_v9_criteria',
    checksumSource: MOD_CONTRACTS_V9_CRITERIA_SQL,
    up(db: Database): void {
      runStatements(db, MOD_CONTRACTS_V9_CRITERIA_SQL);
    },
  },
];
