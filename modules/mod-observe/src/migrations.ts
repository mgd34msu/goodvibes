import type { Database } from 'bun:sqlite';
import { costsFromRunningTotals, runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';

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

/** `UsageLedger` keeps the ledger now, for every user, and has taken over what was in this one. */
const DROP_LEDGER = 'DROP TABLE mod_usage_ledger';

/** The measurements that wait to be sent. */
export const MOD_OBSERVE_WAITING_DDL = `
  CREATE TABLE mod_observe_waiting (
    id INTEGER PRIMARY KEY,
    signal TEXT NOT NULL,
    payload TEXT NOT NULL
  );
  CREATE INDEX idx_observe_waiting ON mod_observe_waiting(signal, id);
`;
/** 200 was there by itself: neither app lets anybody set it. A program that is away for a day misses more than that. */
const ROOM_FOR_MORE = 'UPDATE mod_observe_otlp_config SET max_queue_size = 100000 WHERE max_queue_size = 200';

export const MOD_OBSERVE_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_observe_v1_baseline',
    checksumSource: MOD_OBSERVE_V1_DDL,
    up(db: Database): void {
      runStatements(db, MOD_OBSERVE_V1_DDL);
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
    name: 'mod_observe_v3_ledger_moved',
    checksumSource: DROP_LEDGER,
    up(db: Database): void {
      db.exec(DROP_LEDGER);
    },
  },
  {
    version: 4,
    name: 'mod_observe_v4_waiting_measurements',
    checksumSource: `${MOD_OBSERVE_WAITING_DDL}\n${ROOM_FOR_MORE}`,
    up(db: Database): void {
      runStatements(db, MOD_OBSERVE_WAITING_DDL);
      db.exec(ROOM_FOR_MORE);
    },
  },
];
