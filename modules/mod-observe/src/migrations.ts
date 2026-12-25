import type { Database } from 'bun:sqlite';
import { costsFromRunningTotals, rebuildTableSafely, type SchemaMigrationSpec } from '@goodvibes/kernel';

const MOD_OBSERVE_V1_DDL = `
  CREATE TABLE IF NOT EXISTS mod_usage_ledger (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    driver_id TEXT NOT NULL,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    recorded_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_usage_recorded ON mod_usage_ledger(recorded_at);
  CREATE TABLE IF NOT EXISTS mod_observe_spans (
    id TEXT PRIMARY KEY,
    trace_id TEXT NOT NULL,
    span_id TEXT NOT NULL,
    parent_span_id TEXT,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    start_time_ms INTEGER NOT NULL,
    end_time_ms INTEGER NOT NULL,
    status TEXT NOT NULL,
    attributes_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_observe_spans_time ON mod_observe_spans(start_time_ms);
  CREATE TABLE IF NOT EXISTS mod_observe_otlp_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL DEFAULT 0,
    endpoint TEXT NOT NULL DEFAULT '',
    service_name TEXT NOT NULL DEFAULT 'goodvibes-daemon',
    export_interval_ms INTEGER NOT NULL DEFAULT 30000,
    timeout_ms INTEGER NOT NULL DEFAULT 10000,
    max_queue_size INTEGER NOT NULL DEFAULT 200,
    max_retries INTEGER NOT NULL DEFAULT 2
  );
  CREATE TABLE IF NOT EXISTS mod_observe_volume_budgets (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL DEFAULT 0,
    budgets_json TEXT NOT NULL DEFAULT '[]',
    interval_ms INTEGER NOT NULL DEFAULT 60000,
    window_ms INTEGER NOT NULL DEFAULT 3600000,
    row_limit INTEGER NOT NULL DEFAULT 10000
  );
`;

/** Up to 4.3.0 the ledger recorded the running total of a Claude Code conversation on each turn. */
function correctClaudeCodeCosts(db: Database): void {
  const rows = db.query<{ id: string; sessionId: string; total: number }, []>(
    `SELECT id, session_id AS sessionId, cost_usd AS total FROM mod_usage_ledger
     WHERE driver_id = 'claude-code'
     ORDER BY session_id, recorded_at, rowid`,
  ).all();
  const costs = costsFromRunningTotals(rows);
  const update = db.query('UPDATE mod_usage_ledger SET cost_usd = ? WHERE id = ?');
  rows.forEach((row, index) => {
    update.run(costs[index] ?? row.total, row.id);
  });
}

const LEDGER_V3_DDL = `
  CREATE TABLE mod_usage_ledger_v3 (
    place INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL,
    driver_id TEXT NOT NULL,
    agent TEXT,
    folder TEXT,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    thinking_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL,
    recorded_at INTEGER NOT NULL
  )
`;

/**
 * Up to 4.3.0 a cost nobody had named was recorded as 0. Only Claude Code and OpenCode name one for every
 * reply, so only their 0 stands for a reply that cost nothing.
 */
const LEDGER_V3_COPY = `
  INSERT INTO mod_usage_ledger_v3 (id, session_id, driver_id, model, input_tokens, output_tokens, cache_read_tokens, cost_usd, recorded_at)
  SELECT id, session_id, driver_id, model, input_tokens, output_tokens, cache_read_tokens,
    CASE WHEN cost_usd = 0 AND driver_id NOT IN ('claude-code', 'opencode') THEN NULL ELSE cost_usd END, recorded_at
  FROM mod_usage_ledger ORDER BY recorded_at, rowid
`;

export const MOD_OBSERVE_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_observe_v1_baseline',
    checksumSource: MOD_OBSERVE_V1_DDL,
    up(db: Database): void {
      db.exec(MOD_OBSERVE_V1_DDL);
    },
  },
  {
    version: 2,
    name: 'mod_observe_v2_claude_code_cost_per_turn',
    checksumSource: '-- data-v2:mod_usage_ledger(cost_usd)',
    up: correctClaudeCodeCosts,
  },
  {
    version: 3,
    name: 'mod_observe_v3_unknown_costs_and_all_tokens',
    checksumSource: LEDGER_V3_DDL + LEDGER_V3_COPY,
    up(db: Database): void {
      rebuildTableSafely(db, {
        tableName: 'mod_usage_ledger',
        tempTableName: 'mod_usage_ledger_v3',
        createTempSql: LEDGER_V3_DDL,
        copySql: LEDGER_V3_COPY,
        recreateIndexesSql: 'CREATE INDEX idx_usage_recorded ON mod_usage_ledger(recorded_at)',
      });
    },
  },
];
