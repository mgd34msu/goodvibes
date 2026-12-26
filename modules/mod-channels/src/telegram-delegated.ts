import { Database } from 'bun:sqlite';
import { firstChars } from '@goodvibes/contracts';
import { randomUUID } from 'node:crypto';
import { runStatements } from '@goodvibes/kernel';

/**
 * Durable Telegram update offset store + delegated third-party message review queue
 * lifted from v3 `platform/channels/telegram.ts` & `delegated-review.ts`:
 * - `mod_channel_offsets`: persists per-channel `last_offset` in SQLite so restarts never replay old Telegram updates.
 * - `mod_channel_delegated_reviews`: holds non-owner/third-party inbound messages unread in quarantine until the owner
 *   explicitly approves (`release`) or denies (`discard`) them.
 */

const INVISIBLE_FORMAT_CHARS_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

/** The name of a sender as one short line, without characters that show nothing or turn the line around. */
export function senderLine(rawSender: string, maxChars: number): string {
  const name = rawSender
    .replace(INVISIBLE_FORMAT_CHARS_RE, '')
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return firstChars(name, maxChars).trim() || 'unknown-sender';
}

export type DelegatedReviewState = 'pending' | 'approved' | 'denied';

export interface DelegatedReviewRecord {
  readonly id: string;
  readonly channelId: string;
  readonly sender: string;
  readonly content: string;
  readonly state: DelegatedReviewState;
  readonly createdAt: number;
  readonly resolvedAt?: number | undefined;
  /** Not from an unknown sender: it was waiting for the agent when the backup this home comes from was made. */
  readonly isFromBackup?: true | undefined;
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

  deleteOffset(channelId: string): void {
    this.db.query('DELETE FROM mod_channel_offsets WHERE channel_id = ?').run(channelId);
  }

  /** Where the updates of a bot go on. All its chats arrive together, and every bot counts its own updates. */
  getBotOffset(botId: string, channelId: string): number {
    const offset = this.getOffset(`bot:${botId}`);
    if (offset > 0) return offset;
    const hasOther = this.db.query<{ found: number }, []>("SELECT 1 AS found FROM mod_channel_offsets WHERE channel_id >= 'bot:' AND channel_id < 'bot;' LIMIT 1").get();
    return hasOther ? 0 : this.getOffset(channelId);
  }

  saveBotOffset(botId: string, channelId: string, nextOffset: number): void {
    this.saveOffset(`bot:${botId}`, nextOffset);
    this.saveOffset(channelId, nextOffset);
  }
}

const MAX_DELEGATED_REVIEW_ROWS = 1_000;
const MAX_DELEGATED_SENDER_CHARS = 128;
const MAX_DELEGATED_CONTENT_CHARS = 32_768;

export class DelegatedTelegramReviewQueue {
  constructor(private readonly db: Database) {
    runStatements(this.db, `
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
    const sender = senderLine(input.sender, MAX_DELEGATED_SENDER_CHARS);
    const content = firstChars(input.content, MAX_DELEGATED_CONTENT_CHARS);
    const createdAt = Date.now();
    this.db.query(
      "INSERT INTO mod_channel_delegated_reviews (id, channel_id, sender, content, state, created_at) VALUES (?, ?, ?, ?, 'pending', ?)",
    ).run(id, input.channelId, sender, content, createdAt);
    this.pruneOverflow();
    return { id, channelId: input.channelId, sender, content, state: 'pending', createdAt };
  }

  private pruneOverflow(): void {
    const total = this.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_channel_delegated_reviews').get()?.c ?? 0;
    if (total <= MAX_DELEGATED_REVIEW_ROWS) return;
    const excess = total - MAX_DELEGATED_REVIEW_ROWS;
    // Prefer pruning resolved reviews first, then oldest pending rows to prevent unbounded growth
    this.db.query(
      `DELETE FROM mod_channel_delegated_reviews WHERE id IN (
         SELECT id FROM mod_channel_delegated_reviews
         ORDER BY CASE WHEN state = 'pending' THEN 1 ELSE 0 END ASC, created_at ASC, rowid ASC
         LIMIT ?
       )`,
    ).run(excess);
  }

  deleteByChannel(channelId: string): void {
    this.db.query('DELETE FROM mod_channel_delegated_reviews WHERE channel_id = ?').run(channelId);
  }

  count(state?: DelegatedReviewState, channelId?: string): number {
    return this.db.query<{ total: number }, [string | null, string | null]>(
      'SELECT COUNT(*) AS total FROM mod_channel_delegated_reviews WHERE state = COALESCE(?, state) AND channel_id = COALESCE(?, channel_id)',
    ).get(state ?? null, channelId ?? null)?.total ?? 0;
  }

  /** The newest first, of all channels or of one. */
  list(state?: DelegatedReviewState, channelId?: string, limit = 100, offset = 0): DelegatedReviewRecord[] {
    const rows = this.db.query<
      { id: string; channel_id: string; sender: string; content: string; state: string; created_at: number; resolved_at: number | null },
      [string | null, string | null, number, number]
    >(
      `SELECT * FROM mod_channel_delegated_reviews WHERE state = COALESCE(?, state) AND channel_id = COALESCE(?, channel_id)
       ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
    ).all(state ?? null, channelId ?? null, limit, offset);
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

  get(id: string): DelegatedReviewRecord | null {
    const row = this.db.query<
      { id: string; channel_id: string; sender: string; content: string; state: string; created_at: number; resolved_at: number | null },
      [string]
    >('SELECT * FROM mod_channel_delegated_reviews WHERE id = ?').get(id);
    if (!row) return null;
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

  resolve(id: string, decision: 'approved' | 'denied'): DelegatedReviewRecord {
    const now = Date.now();
    const res = this.db.query(
      "UPDATE mod_channel_delegated_reviews SET state = ?, resolved_at = ? WHERE id = ? AND state = 'pending'",
    ).run(decision, now, id);
    if (res.changes === 0) {
      throw new Error('This message was already approved or rejected.');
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
