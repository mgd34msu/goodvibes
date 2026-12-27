/** What every reply in GoodVibes used, as the program that gave it said. */
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { costsFromRunningTotals, runSchemaMigrations, runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';

export const MAX_RECORDED_TOKENS_PER_TURN = 1_000_000_000;
export const MAX_RECORDED_COST_USD = 1_000_000;

const LEDGER_DDL = `
  CREATE TABLE usage_ledger (
    place INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL,
    driver_id TEXT NOT NULL,
    agent TEXT,
    conversation TEXT,
    folder TEXT,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    thinking_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL,
    recorded_at INTEGER NOT NULL
  );
  CREATE INDEX idx_usage_ledger_recorded ON usage_ledger(recorded_at);
  CREATE INDEX idx_usage_ledger_session ON usage_ledger(session_id);
  CREATE INDEX idx_usage_ledger_conversation ON usage_ledger(conversation) WHERE conversation IS NOT NULL;
`;

/**
 * Up to 4.3.0 the observability module kept the ledger, while it was on, and recorded a cost nobody had named as 0.
 * Only Claude Code and OpenCode name one for every reply, so only their 0 stands for a reply that cost nothing.
 */
const CARRY_FORWARD = `
  INSERT INTO usage_ledger (id, session_id, driver_id, model, input_tokens, output_tokens, cache_read_tokens, cost_usd, recorded_at)
  SELECT id, session_id, driver_id, model, input_tokens, output_tokens, cache_read_tokens,
    CASE WHEN cost_usd = 0 AND driver_id NOT IN ('claude-code', 'opencode') THEN NULL ELSE cost_usd END, recorded_at
  FROM mod_usage_ledger ORDER BY recorded_at, rowid
`;

/** The module recorded the running total of a Claude Code conversation on each turn; its second migration corrects that. */
function correctClaudeCodeCosts(db: Database): void {
  const isCorrected = db.query("SELECT 1 FROM schema_migrations WHERE namespace = 'mod-observe' AND version = 2").get() !== null;
  if (isCorrected) return;
  const rows = db.query<{ place: number; sessionId: string; total: number }, []>(
    "SELECT place, session_id AS sessionId, cost_usd AS total FROM usage_ledger WHERE driver_id = 'claude-code' ORDER BY session_id, place",
  ).all();
  const costs = costsFromRunningTotals(rows);
  const update = db.query('UPDATE usage_ledger SET cost_usd = ? WHERE place = ?');
  rows.forEach((row, index) => update.run(costs[index] ?? row.total, row.place));
}

const MIGRATIONS: readonly SchemaMigrationSpec[] = [{
  version: 1,
  name: 'usage_ledger_v1',
  checksumSource: LEDGER_DDL + CARRY_FORWARD,
  up(db) {
    runStatements(db, LEDGER_DDL);
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mod_usage_ledger'").get()) return;
    db.exec(CARRY_FORWARD);
    correctClaudeCodeCosts(db);
  },
}];

export interface ReplyUsage {
  readonly sessionId: string;
  readonly driverId: string;
  /** Which agent it was, for the driver that runs any ACP agent. */
  readonly agent?: string | undefined;
  /** The program's own id of the conversation, by which its records name it. */
  readonly conversation?: string | undefined;
  readonly folder?: string | undefined;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number | undefined;
  readonly cacheWriteTokens?: number | undefined;
  readonly thinkingTokens?: number | undefined;
  /** Missing when it is not known. */
  readonly costUsd?: number | undefined;
}

export interface LedgerRow {
  /** Where the row stands in the ledger; later rows stand further on. */
  readonly place: number;
  readonly id: string;
  readonly sessionId: string;
  readonly driverId: string;
  readonly agent: string | null;
  readonly folder: string | null;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly thinkingTokens: number;
  readonly costUsd: number | null;
  readonly recordedAt: number;
}

export function clampTokenCount(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(MAX_RECORDED_TOKENS_PER_TURN, Math.floor(value)));
}

export function recordedCost(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, Math.min(MAX_RECORDED_COST_USD, value)) : undefined;
}

export class UsageLedger {
  constructor(private readonly db: Database) {
    runSchemaMigrations(db, 'usage-ledger', MIGRATIONS);
  }

  recordUsage(used: ReplyUsage): { readonly id: string; readonly recordedAt: number } {
    const id = `usg_${randomUUID().slice(0, 10)}`;
    const recordedAt = Date.now();
    const named = (text: string, length: number): string => text.trim().slice(0, length);
    this.db.query(`
      INSERT INTO usage_ledger (id, session_id, driver_id, agent, conversation, folder, model, input_tokens, output_tokens,
        cache_read_tokens, cache_write_tokens, thinking_tokens, cost_usd, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      named(used.sessionId, 256) || 'unknown',
      named(used.driverId, 128) || 'unknown',
      used.agent ?? null,
      used.conversation ?? null,
      used.folder ?? null,
      named(used.model, 256) || 'unknown',
      clampTokenCount(used.inputTokens),
      clampTokenCount(used.outputTokens),
      clampTokenCount(used.cacheReadTokens ?? 0),
      clampTokenCount(used.cacheWriteTokens ?? 0),
      clampTokenCount(used.thinkingTokens ?? 0),
      recordedCost(used.costUsd) ?? null,
      recordedAt,
    );
    return { id, recordedAt };
  }

  /** What a reply has cost, known only after it was recorded. The answer is what was recorded of its cost until then. */
  recordCost(id: string, costUsd: number): number {
    const row = this.db.query<{ cost: number | null }, [string]>('SELECT cost_usd AS cost FROM usage_ledger WHERE id = ?').get(id);
    this.db.query('UPDATE usage_ledger SET cost_usd = ? WHERE id = ?').run(recordedCost(costUsd) ?? null, id);
    return row?.cost ?? 0;
  }

  /** The rows of these drivers that stand after `place`, oldest first. */
  rowsAfter(place: number, driverIds: readonly string[], limit: number): LedgerRow[] {
    return this.db.query<LedgerRow, [number, string, number]>(`
      SELECT place, id, session_id AS sessionId, driver_id AS driverId, agent, folder, model, input_tokens AS inputTokens,
        output_tokens AS outputTokens, cache_read_tokens AS cacheReadTokens, cache_write_tokens AS cacheWriteTokens,
        thinking_tokens AS thinkingTokens, cost_usd AS costUsd, recorded_at AS recordedAt
      FROM usage_ledger
      WHERE place > ? AND driver_id IN (SELECT value FROM json_each(?))
      ORDER BY place LIMIT ?
    `).all(place, JSON.stringify(driverIds), limit);
  }

  lastPlace(): number {
    return this.db.query<{ place: number | null }, []>('SELECT max(place) AS place FROM usage_ledger').get()?.place ?? 0;
  }

  /** The programs a session used, each with the conversations it had with them. */
  programsOf(sessionId: string): ReadonlyArray<{ readonly driverId: string; readonly agent: string | null; readonly conversation: string | null }> {
    return this.db.query<{ driverId: string; agent: string | null; conversation: string | null }, [string]>(
      'SELECT DISTINCT driver_id AS driverId, agent, conversation FROM usage_ledger WHERE session_id = ?',
    ).all(sessionId);
  }

  /** The session a conversation of a program was held in. */
  sessionOf(conversation: string): string | undefined {
    return this.db.query<{ sessionId: string }, [string]>(
      'SELECT session_id AS sessionId FROM usage_ledger WHERE conversation = ? ORDER BY place DESC LIMIT 1',
    ).get(conversation)?.sessionId;
  }

  /** Those of these sessions in which a reply was given, also when they have been deleted since. */
  withReplies(sessionIds: readonly string[]): string[] {
    return this.db.query<{ id: string }, [string]>(
      'SELECT value AS id FROM json_each(?) WHERE EXISTS (SELECT 1 FROM usage_ledger WHERE session_id = value)',
    ).all(JSON.stringify(sessionIds)).map(({ id }) => id);
  }
}
