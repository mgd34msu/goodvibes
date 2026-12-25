/** What every reply in GoodVibes used. It is written whether or not the observability module is on. */
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { runSchemaMigrations } from '@goodvibes/kernel';
import { redactLocalText } from '@goodvibes/redaction';
import { MOD_OBSERVE_MIGRATIONS } from './migrations.ts';

export const MAX_RECORDED_TOKENS_PER_TURN = 1_000_000_000;
export const MAX_RECORDED_COST_USD = 1_000_000;

export interface ReplyUsage {
  readonly sessionId: string;
  readonly driverId: string;
  /** Which agent it was, for the driver that runs any ACP agent. */
  readonly agent?: string | undefined;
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
  constructor(private readonly db: Database, private readonly getExtraSecrets?: (() => readonly string[]) | undefined) {
    runSchemaMigrations(db, 'mod-observe', MOD_OBSERVE_MIGRATIONS, { allowBaselineChecksumAdoption: true });
  }

  recordUsage(used: ReplyUsage): { readonly id: string; readonly recordedAt: number } {
    const id = `usg_${randomUUID().slice(0, 10)}`;
    const recordedAt = Date.now();
    const extra = this.getExtraSecrets?.();
    const named = (text: string, length: number): string => redactLocalText(text.trim(), extra).slice(0, length);
    this.db.query(`
      INSERT INTO mod_usage_ledger (id, session_id, driver_id, agent, folder, model, input_tokens, output_tokens,
        cache_read_tokens, cache_write_tokens, thinking_tokens, cost_usd, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      named(used.sessionId, 256) || 'unknown',
      named(used.driverId, 128) || 'unknown',
      used.agent ?? null,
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

  /** The rows of these drivers that stand after `place`, oldest first. */
  rowsAfter(place: number, driverIds: readonly string[], limit: number): LedgerRow[] {
    return this.db.query<LedgerRow, [number, string, number]>(`
      SELECT place, id, session_id AS sessionId, driver_id AS driverId, agent, folder, model, input_tokens AS inputTokens,
        output_tokens AS outputTokens, cache_read_tokens AS cacheReadTokens, cache_write_tokens AS cacheWriteTokens,
        thinking_tokens AS thinkingTokens, cost_usd AS costUsd, recorded_at AS recordedAt
      FROM mod_usage_ledger
      WHERE place > ? AND driver_id IN (SELECT value FROM json_each(?))
      ORDER BY place LIMIT ?
    `).all(place, JSON.stringify(driverIds), limit);
  }
}
