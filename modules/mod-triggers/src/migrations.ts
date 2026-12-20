import type { Database } from 'bun:sqlite';
import type { SchemaMigrationSpec } from '@goodvibes/kernel';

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

export const MOD_TRIGGERS_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_triggers_v1_baseline',
    checksumSource: `${MOD_TRIGGERS_V1_DDL}\n-- additive-v1:${TRIGGER_ADDITIVE_COLS.map(([c]) => c).join(',')}`,
    up(db: Database): void {
      db.exec(MOD_TRIGGERS_V1_DDL);
      const cols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_triggers)').all().map((c) => c.name));
      for (const [col, def] of TRIGGER_ADDITIVE_COLS) {
        if (!cols.has(col)) db.exec(`ALTER TABLE mod_triggers ADD COLUMN ${col} ${def}`);
      }
    },
  },
];
