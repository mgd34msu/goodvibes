import { Database } from 'bun:sqlite';
import { firstChars } from '@goodvibes/contracts';
import { createHash, randomUUID } from 'node:crypto';
import { runSchemaMigrations, runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';

const MOD_CHANNELS_DLQ_V1_DDL = `
  CREATE TABLE IF NOT EXISTS mod_channel_dlq (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    original_target TEXT NOT NULL,
    original_target_hash TEXT,
    text TEXT NOT NULL,
    error_reason TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'queued',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_channel_dlq_status ON mod_channel_dlq(status, created_at DESC);
`;

const MOD_CHANNELS_DLQ_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_channels_dlq_v1_baseline',
    checksumSource: `${MOD_CHANNELS_DLQ_V1_DDL}\n-- additive-v1:original_target_hash`,
    up(db: Database): void {
      runStatements(db, MOD_CHANNELS_DLQ_V1_DDL);
      const cols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_channel_dlq)').all().map((c) => c.name));
      if (!cols.has('original_target_hash')) {
        db.exec('ALTER TABLE mod_channel_dlq ADD COLUMN original_target_hash TEXT');
      }
    },
  },
  {
    version: 2,
    name: 'mod_channels_dlq_v2_once',
    checksumSource: 'A message keeps the number it was sent with, and since when it may have arrived.',
    up(db: Database): void {
      db.exec('ALTER TABLE mod_channel_dlq ADD COLUMN once_id TEXT');
      db.exec('ALTER TABLE mod_channel_dlq ADD COLUMN tried_at INTEGER');
    },
  },
];

export function hashChannelTarget(rawTarget: string): string {
  return createHash('sha256').update(rawTarget).digest('hex');
}

export interface ChannelDeadLetterRecord {
  readonly id: string;
  readonly channelId: string;
  readonly originalTarget: string;
  readonly originalTargetHash: string;
  readonly text: string;
  readonly errorReason: string;
  readonly attempts: number;
  readonly status: 'queued' | 'replayed' | 'discarded';
  readonly createdAt: number;
  readonly updatedAt: number;
  /** The number it was sent with; 4.4.0 kept none. */
  readonly onceId?: string | undefined;
  /** Since when its beginning may have arrived; without it, it surely has not, or nobody knows since when. */
  readonly triedAt?: number | undefined;
}

interface DeadLetterRow {
  readonly id: string;
  readonly channel_id: string;
  readonly original_target: string;
  readonly original_target_hash: string | null;
  readonly text: string;
  readonly error_reason: string;
  readonly attempts: number;
  readonly status: string;
  readonly created_at: number;
  readonly updated_at: number;
  readonly once_id: string | null;
  readonly tried_at: number | null;
}

/** With more than these, those that were sent or discarded are forgotten. One that waits stays until the user decides on it. */
const MAX_DLQ_ROWS = 1_000;

export class ChannelDeadLetterStore {
  constructor(private readonly db: Database) {
    runSchemaMigrations(this.db, 'mod-channels-dlq', MOD_CHANNELS_DLQ_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
  }

  enqueue(input: {
    readonly channelId: string;
    readonly maskedTarget: string;
    readonly rawTarget: string;
    readonly text: string;
    readonly errorReason: string;
    readonly onceId?: string | undefined;
    readonly triedAt?: number | undefined;
  }): ChannelDeadLetterRecord {
    const id = `dlq_${randomUUID().slice(0, 10)}`;
    const now = Date.now();
    const { text, onceId, triedAt } = input;
    const errorReason = firstChars(input.errorReason, 500);
    const targetHash = hashChannelTarget(input.rawTarget);
    this.db.query(
      `INSERT INTO mod_channel_dlq (id, channel_id, original_target, original_target_hash, text, error_reason, attempts, status, created_at, updated_at, once_id, tried_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 'queued', ?, ?, ?, ?)`,
    ).run(id, input.channelId, input.maskedTarget, targetHash, text, errorReason, now, now, onceId ?? null, triedAt ?? null);
    this.pruneOverflow();
    return {
      id,
      channelId: input.channelId,
      originalTarget: input.maskedTarget,
      originalTargetHash: targetHash,
      onceId,
      triedAt,
      text,
      errorReason,
      attempts: 1,
      status: 'queued',
      createdAt: now,
      updatedAt: now,
    };
  }

  private pruneOverflow(): void {
    const total = this.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_channel_dlq').get()?.c ?? 0;
    if (total <= MAX_DLQ_ROWS) return;
    this.db.query(
      `DELETE FROM mod_channel_dlq WHERE id IN (
         SELECT id FROM mod_channel_dlq WHERE status <> 'queued' ORDER BY created_at ASC, rowid ASC LIMIT ?
       )`,
    ).run(total - MAX_DLQ_ROWS);
  }

  deleteByChannel(channelId: string): void {
    this.db.query('DELETE FROM mod_channel_dlq WHERE channel_id = ?').run(channelId);
  }

  private mapRow(r: DeadLetterRow): ChannelDeadLetterRecord {
    return {
      id: r.id,
      channelId: r.channel_id,
      originalTarget: r.original_target,
      originalTargetHash: r.original_target_hash ?? hashChannelTarget(r.original_target),
      text: r.text,
      errorReason: r.error_reason,
      attempts: r.attempts,
      status: r.status as 'queued' | 'replayed' | 'discarded',
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      onceId: r.once_id ?? undefined,
      triedAt: r.tried_at ?? undefined,
    };
  }

  /** The newest first, of all channels or of one. */
  list(status?: 'queued' | 'replayed' | 'discarded', channelId?: string, limit = 100, offset = 0): ChannelDeadLetterRecord[] {
    return this.db.query<DeadLetterRow, [string | null, string | null, number, number]>(
      `SELECT * FROM mod_channel_dlq WHERE status = COALESCE(?, status) AND channel_id = COALESCE(?, channel_id)
       ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
    ).all(status ?? null, channelId ?? null, limit, offset).map((r) => this.mapRow(r));
  }

  count(status?: 'queued' | 'replayed' | 'discarded', channelId?: string): number {
    return this.db.query<{ total: number }, [string | null, string | null]>(
      'SELECT COUNT(*) AS total FROM mod_channel_dlq WHERE status = COALESCE(?, status) AND channel_id = COALESCE(?, channel_id)',
    ).get(status ?? null, channelId ?? null)?.total ?? 0;
  }

  get(id: string): ChannelDeadLetterRecord | null {
    const r = this.db.query<DeadLetterRow, [string]>('SELECT * FROM mod_channel_dlq WHERE id = ?').get(id);
    return r ? this.mapRow(r) : null;
  }

  markReplayed(id: string): boolean {
    return this.db.query(
      "UPDATE mod_channel_dlq SET status = 'replayed', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'queued'",
    ).run(Date.now(), id).changes > 0;
  }

  /** What is left of it while it is sent, and since when the beginning of that may have arrived. */
  keepRest(id: string, text: string, triedAt: number | undefined): void {
    this.db.query('UPDATE mod_channel_dlq SET text = ?, tried_at = ? WHERE id = ?').run(text, triedAt ?? null, id);
  }

  recordReplayFailure(id: string, reason: string): void {
    this.db.query("UPDATE mod_channel_dlq SET attempts = attempts + 1, error_reason = ?, updated_at = ? WHERE id = ? AND status = 'queued'")
      .run(firstChars(reason, 500), Date.now(), id);
  }

  discard(id: string): boolean {
    return this.db.query("UPDATE mod_channel_dlq SET status = 'discarded', updated_at = ? WHERE id = ? AND status = 'queued'")
      .run(Date.now(), id).changes > 0;
  }
}

/**
 * The numbers of the messages that were taken, for as long as their channel exists: WhatsApp sends one again for 7 days,
 * Slack and Discord show it for years, and another machine may have been off for longer. `release()` gives one back
 * that could not be kept.
 */
export class InboundMessageDedup {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_channel_dedup (
        dedup_key TEXT PRIMARY KEY,
        seen_at INTEGER NOT NULL
      );
    `);
  }

  /** False when it was taken before. */
  claim(key: string): boolean {
    return this.db.query('INSERT OR IGNORE INTO mod_channel_dedup (dedup_key, seen_at) VALUES (?, ?)').run(key, Date.now()).changes > 0;
  }

  has(key: string): boolean {
    return this.db.query<{ found: number }, [string]>('SELECT 1 AS found FROM mod_channel_dedup WHERE dedup_key = ?').get(key) !== null;
  }

  /** It has been answered now, whenever it came. */
  note(key: string): void {
    this.db.query('INSERT OR REPLACE INTO mod_channel_dedup (dedup_key, seen_at) VALUES (?, ?)').run(key, Date.now());
  }

  /** Whether it was taken before that time, and not noted as answered since. */
  isFromBefore(key: string, time: number): boolean {
    return this.db.query<{ found: number }, [string, number]>('SELECT 1 AS found FROM mod_channel_dedup WHERE dedup_key = ? AND seen_at < ?').get(key, time) !== null;
  }

  release(key: string): void {
    this.db.query('DELETE FROM mod_channel_dedup WHERE dedup_key = ?').run(key);
  }

  deleteByChannel(channelId: string): void {
    // Case-sensitive exact prefix range (';' is ASCII ':' + 1) — never use SQLite's
    // case-insensitive LIKE, which would wipe dedup rows for case-distinct sibling channels.
    this.db.query('DELETE FROM mod_channel_dedup WHERE dedup_key >= ? AND dedup_key < ?').run(`${channelId}:`, `${channelId};`);
  }
}

export interface ChannelHealthRecord {
  readonly channelId: string;
  readonly healthy: boolean;
  readonly consecutiveFailures: number;
  readonly lastError?: string | undefined;
  readonly lastAlertedAt?: number | undefined;
  readonly updatedAt: number;
}

export interface ChannelHealthAnnouncement {
  readonly failedChannelId: string;
  readonly notifyChannelId: string;
  readonly kind: 'degraded' | 'recovered';
  readonly message: string;
}

/** A channel, and its name as the apps show it. */
interface WatchedChannel {
  readonly id: string;
  readonly label: string;
}

const HEALTH_ALERT_REPEAT_MS = 6 * 60 * 60_000;

/**
 * Per-channel health tracker lifted from v3:
 * - Announces degradation ONLY over a DIFFERENT healthy channel (never shouting into the broken channel).
 * - Announces recovery once a previously failing channel succeeds again.
 * - Suppresses repeat alerts for 6 hours per degraded channel.
 */
export class ChannelHealthWatcher {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_channel_health (
        channel_id TEXT PRIMARY KEY,
        healthy INTEGER NOT NULL DEFAULT 1,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        last_alerted_at INTEGER,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  get(channelId: string): ChannelHealthRecord | null {
    const r = this.db.query<
      { channel_id: string; healthy: number; consecutive_failures: number; last_error: string | null; last_alerted_at: number | null; updated_at: number },
      [string]
    >('SELECT * FROM mod_channel_health WHERE channel_id = ?').get(channelId);
    if (!r) return null;
    return {
      channelId: r.channel_id,
      healthy: r.healthy === 1,
      consecutiveFailures: r.consecutive_failures,
      ...(r.last_error ? { lastError: r.last_error } : {}),
      ...(r.last_alerted_at !== null ? { lastAlertedAt: r.last_alerted_at } : {}),
      updatedAt: r.updated_at,
    };
  }

  listAll(): ChannelHealthRecord[] {
    return this.db.query<
      { channel_id: string; healthy: number; consecutive_failures: number; last_error: string | null; last_alerted_at: number | null; updated_at: number },
      []
    >('SELECT * FROM mod_channel_health ORDER BY updated_at DESC').all().map((r) => ({
      channelId: r.channel_id,
      healthy: r.healthy === 1,
      consecutiveFailures: r.consecutive_failures,
      ...(r.last_error ? { lastError: r.last_error } : {}),
      ...(r.last_alerted_at !== null ? { lastAlertedAt: r.last_alerted_at } : {}),
      updatedAt: r.updated_at,
    }));
  }

  recordFailure(
    { id: channelId, label }: WatchedChannel,
    errorReason: string,
    otherHealthyChannelIds: readonly string[],
    nowMs = Date.now(),
  ): ChannelHealthAnnouncement | null {
    const prev = this.get(channelId);
    const failures = (prev?.consecutiveFailures ?? 0) + 1;
    const lastError = firstChars(errorReason, 300);
    const shouldAlert = !prev?.lastAlertedAt || (nowMs - prev.lastAlertedAt >= HEALTH_ALERT_REPEAT_MS);
    const fallbackChannel = otherHealthyChannelIds.find((id) => id !== channelId);

    const newAlertedAt = shouldAlert && fallbackChannel ? nowMs : (prev?.lastAlertedAt ?? null);
    this.db.query(
      `INSERT INTO mod_channel_health (channel_id, healthy, consecutive_failures, last_error, last_alerted_at, updated_at)
       VALUES (?, 0, ?, ?, ?, ?)
       ON CONFLICT(channel_id) DO UPDATE SET
         healthy = 0,
         consecutive_failures = excluded.consecutive_failures,
         last_error = excluded.last_error,
         last_alerted_at = excluded.last_alerted_at,
         updated_at = excluded.updated_at`,
    ).run(channelId, failures, lastError, newAlertedAt, nowMs);

    if (shouldAlert && fallbackChannel) {
      return {
        failedChannelId: channelId,
        notifyChannelId: fallbackChannel,
        kind: 'degraded',
        message: failures === 1
          ? `The channel "${label}" doesn't work: ${lastError}`
          : `The channel "${label}" doesn't work after ${failures} tries. The last time: ${lastError}`,
      };
    }
    return null;
  }

  recordSuccess(
    { id: channelId, label }: WatchedChannel,
    otherHealthyChannelIds: readonly string[],
    nowMs = Date.now(),
  ): ChannelHealthAnnouncement | null {
    const prev = this.get(channelId);
    const wasUnhealthy = prev !== null && !prev.healthy;
    this.db.query(
      `INSERT INTO mod_channel_health (channel_id, healthy, consecutive_failures, last_error, last_alerted_at, updated_at)
       VALUES (?, 1, 0, NULL, NULL, ?)
       ON CONFLICT(channel_id) DO UPDATE SET
         healthy = 1,
         consecutive_failures = 0,
         last_error = NULL,
         last_alerted_at = NULL,
         updated_at = excluded.updated_at`,
    ).run(channelId, nowMs);

    if (wasUnhealthy) {
      const fallbackChannel = otherHealthyChannelIds.find((id) => id !== channelId) ?? channelId;
      return {
        failedChannelId: channelId,
        notifyChannelId: fallbackChannel,
        kind: 'recovered',
        message: `The channel "${label}" works again after ${prev.consecutiveFailures} failed ${prev.consecutiveFailures === 1 ? 'try' : 'tries'}.`,
      };
    }
    return null;
  }

  deleteByChannel(channelId: string): void {
    this.db.query('DELETE FROM mod_channel_health WHERE channel_id = ?').run(channelId);
  }
}
