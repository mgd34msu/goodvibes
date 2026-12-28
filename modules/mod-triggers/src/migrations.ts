import type { Database } from 'bun:sqlite';
import { runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';

const MOD_TRIGGERS_V1_DDL = `
  CREATE TABLE IF NOT EXISTS mod_triggers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    event_type TEXT NOT NULL,
    operator TEXT NOT NULL DEFAULT 'contains',
    contains TEXT,
    target_value TEXT,
    from_value TEXT,
    extractor_json TEXT,
    action_prompt TEXT NOT NULL,
    grant_id TEXT,
    grant_digest TEXT,
    grant_approved_action_json TEXT,
    cooldown_ms INTEGER NOT NULL DEFAULT 0,
    max_per_hour INTEGER,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_fired_at INTEGER,
    last_observation_json TEXT
  );
  CREATE TABLE IF NOT EXISTS mod_trigger_grants (
    id TEXT PRIMARY KEY,
    description TEXT NOT NULL,
    command TEXT NOT NULL,
    args_json TEXT NOT NULL,
    cwd TEXT,
    created_at INTEGER NOT NULL,
    confirmed_at INTEGER NOT NULL,
    confirmed_by TEXT NOT NULL,
    digest TEXT NOT NULL,
    approved_action_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_trigger_firings (
    id TEXT PRIMARY KEY,
    trigger_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    observation_hash TEXT NOT NULL,
    observation_sample TEXT NOT NULL,
    grant_id TEXT,
    status TEXT NOT NULL,
    detail TEXT,
    fired_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_trigger_origin_sessions (
    session_id TEXT PRIMARY KEY,
    trigger_id TEXT,
    parent_session_id TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_trigger_rate_overflow (
    trigger_id TEXT NOT NULL,
    bucket_ms INTEGER NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY (trigger_id, bucket_ms)
  );
  CREATE INDEX IF NOT EXISTS idx_trigger_firings_trig ON mod_trigger_firings(trigger_id, fired_at);
  CREATE INDEX IF NOT EXISTS idx_trigger_origin_sessions_exp ON mod_trigger_origin_sessions(expires_at);
  CREATE INDEX IF NOT EXISTS idx_trigger_rate_overflow_bucket ON mod_trigger_rate_overflow(bucket_ms);
`;

const TRIGGER_ADDITIVE_COLS: readonly (readonly [string, string])[] = [
  ['operator', "TEXT NOT NULL DEFAULT 'contains'"],
  ['target_value', 'TEXT'],
  ['from_value', 'TEXT'],
  ['extractor_json', 'TEXT'],
  ['grant_id', 'TEXT'],
  ['grant_digest', 'TEXT'],
  ['grant_approved_action_json', 'TEXT'],
  ['max_per_hour', 'INTEGER'],
  ['last_observation_json', 'TEXT'],
];

/** Triggers did not note where they were made. With a single project there is no doubt; the others go on where their event comes from. */
const ONLY_PROJECT_SQL = `
  UPDATE mod_triggers SET project_id = (SELECT id FROM projects)
  WHERE project_id IS NULL AND (SELECT COUNT(*) FROM projects) = 1
`;

const WAITING_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_trigger_firings_waiting ON mod_trigger_firings(trigger_id, fired_at) WHERE status = 'waiting'
`;

/** Up to version 4.4.0 a backslash in the quoted value of a condition stood for itself. Now it takes one before it, as in jq. */
const QUOTED_CONDITION_RE = /(select\(\s*\.[A-Za-z0-9_.[\]'"]+\s*(?:==|!=|>=|<=|>|<)\s*)("(?:[^"\\)]|\\[^)])*"|'(?:[^'\\)]|\\[^)])*')(?=\s*\))/g;
const withBackslashesKept = (expr: string): string => expr.replace(QUOTED_CONDITION_RE, (whole, before: string, quoted: string) => (
  quoted.includes('\\') ? `${before}${quoted[0]}${quoted.slice(1, -1).replace(/["'\\]/g, '\\$&')}${quoted[0]}` : whole));

const CONDITIONS_SQL = "SELECT id, extractor_json AS json FROM mod_triggers WHERE extractor_json LIKE '%select(%' AND instr(extractor_json, char(92)) > 0";

export const MOD_TRIGGERS_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_triggers_v1_baseline',
    checksumSource: `${MOD_TRIGGERS_V1_DDL}\n-- additive-v1:${TRIGGER_ADDITIVE_COLS.map(([c]) => c).join(',')}`,
    up(db: Database): void {
      runStatements(db, MOD_TRIGGERS_V1_DDL);
      const cols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_triggers)').all().map((c) => c.name));
      for (const [col, def] of TRIGGER_ADDITIVE_COLS) {
        if (!cols.has(col)) db.exec(`ALTER TABLE mod_triggers ADD COLUMN ${col} ${def}`);
      }
    },
  },
  {
    version: 2,
    name: 'mod_triggers_v2_project',
    checksumSource: `ALTER TABLE mod_triggers ADD COLUMN project_id TEXT;\n${ONLY_PROJECT_SQL}`,
    up(db: Database): void {
      const cols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_triggers)').all().map((c) => c.name));
      if (!cols.has('project_id')) db.exec('ALTER TABLE mod_triggers ADD COLUMN project_id TEXT');
      if (db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'projects'").get()) db.exec(ONLY_PROJECT_SQL);
    },
  },
  {
    version: 3,
    name: 'mod_triggers_v3_waiting',
    checksumSource: `ALTER TABLE mod_trigger_firings ADD COLUMN source_json TEXT;\n${WAITING_INDEX_SQL}`,
    up(db: Database): void {
      const cols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_trigger_firings)').all().map((c) => c.name));
      if (!cols.has('source_json')) db.exec('ALTER TABLE mod_trigger_firings ADD COLUMN source_json TEXT');
      db.exec(WAITING_INDEX_SQL);
    },
  },
  {
    version: 4,
    name: 'mod_triggers_v4_backslashes',
    checksumSource: `${CONDITIONS_SQL}\n${QUOTED_CONDITION_RE.source}`,
    up(db: Database): void {
      for (const { id, json } of db.query<{ id: string; json: string }, []>(CONDITIONS_SQL).all()) {
        let extractor: { readonly kind?: unknown; readonly expr?: unknown };
        try {
          extractor = JSON.parse(json) as typeof extractor;
        } catch {
          continue; // It can't be read as it is, and stays so.
        }
        if (extractor.kind !== 'jq' || typeof extractor.expr !== 'string') continue;
        db.query('UPDATE mod_triggers SET extractor_json = ? WHERE id = ?').run(JSON.stringify({ ...extractor, expr: withBackslashesKept(extractor.expr) }), id);
      }
    },
  },
];
