import type { Database } from 'bun:sqlite';
import type { SchemaMigrationSpec } from './migrations.ts';

/**
 * Up to 4.3.0, each Claude Code turn was stored with the running total of its conversation as its
 * cost. Given oldest first per session, a total that is not smaller than the one before belongs to
 * the same conversation and the turn cost the difference; a smaller one starts a new conversation.
 */
export function costsFromRunningTotals(
  rows: ReadonlyArray<{ readonly sessionId: string; readonly total: number }>,
): number[] {
  const lastTotal = new Map<string, number>();
  return rows.map(({ sessionId, total }) => {
    if (!(total > 0)) return total;
    const previous = lastTotal.get(sessionId);
    lastTotal.set(sessionId, total);
    return previous !== undefined && total >= previous ? total - previous : total;
  });
}

function parseUsage(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function correctStoredReplyCosts(db: Database): void {
  const stored = db.query<{ id: string; session_id: string; turn_id: string | null; usage_json: string }, []>(
    `SELECT id, session_id, turn_id, usage_json FROM messages
     WHERE driver_id = 'claude-code' AND role = 'assistant' AND usage_json IS NOT NULL
     ORDER BY session_id, created_at, rowid`,
  ).all();
  // One turn's usage is written to every reply row of that turn, so a turn is counted once.
  const turns = new Map<string, { sessionId: string; total: number; rows: Array<{ id: string; usage: Record<string, unknown> }> }>();
  for (const row of stored) {
    const usage = parseUsage(row.usage_json);
    const total = usage?.['costUsd'];
    if (!usage || typeof total !== 'number') continue;
    const key = JSON.stringify([row.session_id, row.turn_id ?? row.id]);
    const turn = turns.get(key) ?? { sessionId: row.session_id, total, rows: [] };
    turn.rows.push({ id: row.id, usage });
    turns.set(key, turn);
  }
  const ordered = [...turns.values()];
  const costs = costsFromRunningTotals(ordered);
  const updateReply = db.query('UPDATE messages SET usage_json = ? WHERE id = ?');
  ordered.forEach((turn, index) => {
    for (const row of turn.rows) updateReply.run(JSON.stringify({ ...row.usage, costUsd: costs[index] }), row.id);
  });

  // The session's last usage repeats its newest reply's.
  const updateSession = db.query('UPDATE sessions SET last_usage_json = ? WHERE id = ?');
  for (const sessionId of new Set(ordered.map((turn) => turn.sessionId))) {
    const newest = db.query<{ driver_id: string | null; usage_json: string }, [string]>(
      `SELECT driver_id, usage_json FROM messages
       WHERE session_id = ? AND role = 'assistant' AND usage_json IS NOT NULL
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).get(sessionId);
    if (newest?.driver_id !== 'claude-code') continue;
    const session = db.query<{ last_usage_json: string | null }, [string]>(
      'SELECT last_usage_json FROM sessions WHERE id = ?',
    ).get(sessionId);
    const last = session?.last_usage_json ? parseUsage(session.last_usage_json) : undefined;
    if (!last) continue;
    const corrected = parseUsage(newest.usage_json)?.['costUsd'];
    if (typeof corrected === 'number') last['costUsd'] = corrected;
    else delete last['costUsd'];
    updateSession.run(JSON.stringify(last), sessionId);
  }
}

/** A namespace of its own: this corrects stored values once and changes no table. */
export const CLAUDE_COST_MIGRATIONS_NAMESPACE = 'core-claude-costs';

export const CLAUDE_COST_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'claude_code_cost_per_turn',
    checksumSource: '-- data-v1:messages(usage_json),sessions(last_usage_json)',
    up: correctStoredReplyCosts,
  },
];
