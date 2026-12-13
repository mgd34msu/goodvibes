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

const RAW_PAN_GLOBAL_RE = /\d(?:[\s\u00A0.\-\u2010-\u2015\u2212_]{0,3}\d){11,18}/g;
const IPV4_QUAD_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const STANDALONE_CVV_RE = /^\d{3,4}[.!?]*$/;
const LABELED_CVV_RE =
  /\b(?:cvv2?|cvc2?|csc|cid|security\s*code)\b[\s\S]*\b\d{3,4}\b|\b\d{3,4}\b[\s\S]*\b(?:cvv2?|cvc2?|csc|cid|security\s*code)\b/i;

function hasRawPan(text: string): boolean {
  for (const m of text.matchAll(RAW_PAN_GLOBAL_RE)) {
    if (!IPV4_QUAD_RE.test(m[0])) return true;
  }
  return false;
}

/** Detect raw 12–19 digit PANs (excluding IPv4 dotted quads), standalone 3–4 digit security codes, or labeled CVV/CVC/CSC/CID patterns. */
export function containsSensitivePaymentMaterial(text: string): boolean {
  const trimmed = text.trim();
  return STANDALONE_CVV_RE.test(trimmed) || LABELED_CVV_RE.test(trimmed) || hasRawPan(trimmed);
}

/**
 * Scrub raw 12–19 digit PANs (excluding IPv4 dotted quads) and labeled CVV/CVC/CSC/CID/security-code
 * patterns across general remote messaging channels, while preserving benign standalone 3–4 digit
 * numbers (e.g. years, ports) that carry no CVV label.
 */
export function scrubLabeledPaymentMaterial(text: string): string {
  let out = text.replace(RAW_PAN_GLOBAL_RE, (m) => (IPV4_QUAD_RE.test(m) ? m : '[REDACTED_CARD]'));
  if (LABELED_CVV_RE.test(out)) {
    out = out
      .replace(/\b(?:cvv2?|cvc2?|csc|cid|security\s*code)\b/gi, '[REDACTED_CODE]')
      .replace(/\b\d{3,4}\b/g, '[REDACTED_CODE]');
  }
  return out;
}

/** Scrub raw 12–19 digit PANs (excluding IPv4 dotted quads) and standalone/labeled CVV patterns before SQLite persistence. */
export function scrubSensitivePaymentMaterial(text: string): string {
  const trimmed = text.trim();
  if (STANDALONE_CVV_RE.test(trimmed)) return '[REDACTED_CODE]';
  return scrubLabeledPaymentMaterial(text);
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
  constructor(
    private readonly db: Database,
    private readonly getExtraSecrets?: () => readonly string[],
  ) {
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
    const extra = this.getExtraSecrets?.();
    const sender = redactLocalText(input.sender.trim(), extra);
    const content = scrubSensitivePaymentMaterial(redactLocalText(input.content, extra));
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
