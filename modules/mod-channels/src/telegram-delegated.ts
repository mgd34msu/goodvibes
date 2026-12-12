import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { redactLocalText } from '@goodvibes/redaction';

/**
 * Durable Telegram update offset store + delegated third-party message review queue
 * lifted from v3 `platform/channels/telegram.ts` & `delegated-review.ts`:
 * - `mod_channel_offsets`: persists per-channel `last_offset` in SQLite so restarts never replay old Telegram updates.
 * - `mod_channel_delegated_reviews`: holds non-owner/third-party inbound messages unread in quarantine until the owner
 *   explicitly approves (`release`) or denies (`discard`) them.
 */

export type DelegatedReviewState = 'pending' | 'approved' | 'denied';

export interface DelegatedReviewRecord {
  readonly id: string;
  readonly channelId: string;
  readonly sender: string;
  readonly content: string;
  readonly state: DelegatedReviewState;
  readonly createdAt: number;
  readonly resolvedAt?: number | undefined;
}

export class DurableChannelOffsetStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_channel_offsets (
        channel_id TEXT PRIMARY KEY,
        last_offset INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  getOffset(channelId: string): number {
    const row = this.db.query<{ last_offset: number }, [string]>(
      'SELECT last_offset FROM mod_channel_offsets WHERE channel_id = ?',
    ).get(channelId);
    return row?.last_offset ?? 0;
  }

  saveOffset(channelId: string, nextOffset: number): void {
    this.db.query(
      `INSERT INTO mod_channel_offsets (channel_id, last_offset, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(channel_id) DO UPDATE SET
         last_offset = MAX(mod_channel_offsets.last_offset, excluded.last_offset),
         updated_at = excluded.updated_at`,
    ).run(channelId, nextOffset, Date.now());
  }
}

export class DelegatedTelegramReviewQueue {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_channel_delegated_reviews (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        content TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_delegated_reviews_state ON mod_channel_delegated_reviews(state, created_at DESC);
    `);
  }

  enqueue(input: { readonly channelId: string; readonly sender: string; readonly content: string }): DelegatedReviewRecord {
    const id = `drev_${randomUUID().slice(0, 10)}`;
    const sender = redactLocalText(input.sender.trim());
    const content = redactLocalText(input.content);
    const createdAt = Date.now();
    this.db.query(
      "INSERT INTO mod_channel_delegated_reviews (id, channel_id, sender, content, state, created_at) VALUES (?, ?, ?, ?, 'pending', ?)",
    ).run(id, input.channelId, sender, content, createdAt);
    return { id, channelId: input.channelId, sender, content, state: 'pending', createdAt };
  }

  list(state?: DelegatedReviewState): DelegatedReviewRecord[] {
    const rows = state
      ? this.db.query<
          { id: string; channel_id: string; sender: string; content: string; state: string; created_at: number; resolved_at: number | null },
          [string]
        >('SELECT * FROM mod_channel_delegated_reviews WHERE state = ? ORDER BY created_at DESC LIMIT 100').all(state)
      : this.db.query<
          { id: string; channel_id: string; sender: string; content: string; state: string; created_at: number; resolved_at: number | null },
          []
        >('SELECT * FROM mod_channel_delegated_reviews ORDER BY created_at DESC LIMIT 100').all();
    return rows.map((r) => ({
      id: r.id,
      channelId: r.channel_id,
      sender: r.sender,
      content: r.content,
      state: r.state as DelegatedReviewState,
      createdAt: r.created_at,
      ...(r.resolved_at !== null ? { resolvedAt: r.resolved_at } : {}),
    }));
  }

  resolve(id: string, decision: 'approved' | 'denied'): DelegatedReviewRecord {
    const now = Date.now();
    const res = this.db.query(
      "UPDATE mod_channel_delegated_reviews SET state = ?, resolved_at = ? WHERE id = ? AND state = 'pending'",
    ).run(decision, now, id);
    if (res.changes === 0) {
      throw new Error(`Delegated review "${id}" not found or already resolved`);
    }
    const row = this.db.query<
      { id: string; channel_id: string; sender: string; content: string; state: string; created_at: number; resolved_at: number | null },
      [string]
    >('SELECT * FROM mod_channel_delegated_reviews WHERE id = ?').get(id)!;
    return {
      id: row.id,
      channelId: row.channel_id,
      sender: row.sender,
      content: row.content,
      state: row.state as DelegatedReviewState,
      createdAt: row.created_at,
      ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at } : {}),
    };
  }
}
