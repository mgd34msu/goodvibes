import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { runSchemaMigrations, type SchemaMigrationSpec } from '@goodvibes/kernel';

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
      db.exec(MOD_CHANNELS_DLQ_V1_DDL);
      const cols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_channel_dlq)').all().map((c) => c.name));
      if (!cols.has('original_target_hash')) {
        db.exec('ALTER TABLE mod_channel_dlq ADD COLUMN original_target_hash TEXT');
      }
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
}

const MAX_DLQ_ROWS = 1_000;
const MAX_DLQ_TEXT_CHARS = 32_768;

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
  }): ChannelDeadLetterRecord {
    const id = `dlq_${randomUUID().slice(0, 10)}`;
    const now = Date.now();
    const text = input.text.slice(0, MAX_DLQ_TEXT_CHARS);
    const errorReason = input.errorReason.slice(0, 500);
    const targetHash = hashChannelTarget(input.rawTarget);
    this.db.query(
      `INSERT INTO mod_channel_dlq (id, channel_id, original_target, original_target_hash, text, error_reason, attempts, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 'queued', ?, ?)`,
    ).run(id, input.channelId, input.maskedTarget, targetHash, text, errorReason, now, now);
    this.pruneOverflow();
    return {
      id,
      channelId: input.channelId,
      originalTarget: input.maskedTarget,
      originalTargetHash: targetHash,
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
    const excess = total - MAX_DLQ_ROWS;
    // Prefer pruning already-resolved (replayed/discarded) rows first, then oldest queued rows
    this.db.query(
      `DELETE FROM mod_channel_dlq WHERE id IN (
         SELECT id FROM mod_channel_dlq
         ORDER BY CASE WHEN status = 'queued' THEN 1 ELSE 0 END ASC, created_at ASC, rowid ASC
         LIMIT ?
       )`,
    ).run(excess);
  }

  deleteByChannel(channelId: string): void {
    this.db.query('DELETE FROM mod_channel_dlq WHERE channel_id = ?').run(channelId);
  }

  private mapRow(r: {
    id: string; channel_id: string; original_target: string; original_target_hash: string | null;
    text: string; error_reason: string; attempts: number; status: string; created_at: number; updated_at: number;
  }): ChannelDeadLetterRecord {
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
    };
  }

  list(status?: 'queued' | 'replayed' | 'discarded'): ChannelDeadLetterRecord[] {
    const rows = status
      ? this.db.query<
          { id: string; channel_id: string; original_target: string; original_target_hash: string | null; text: string; error_reason: string; attempts: number; status: string; created_at: number; updated_at: number },
          [string]
        >('SELECT * FROM mod_channel_dlq WHERE status = ? ORDER BY created_at DESC, rowid DESC LIMIT 100').all(status)
      : this.db.query<
          { id: string; channel_id: string; original_target: string; original_target_hash: string | null; text: string; error_reason: string; attempts: number; status: string; created_at: number; updated_at: number },
          []
        >('SELECT * FROM mod_channel_dlq ORDER BY created_at DESC, rowid DESC LIMIT 100').all();
    return rows.map((r) => this.mapRow(r));
  }

  get(id: string): ChannelDeadLetterRecord | null {
    const r = this.db.query<
      { id: string; channel_id: string; original_target: string; original_target_hash: string | null; text: string; error_reason: string; attempts: number; status: string; created_at: number; updated_at: number },
      [string]
    >('SELECT * FROM mod_channel_dlq WHERE id = ?').get(id);
    return r ? this.mapRow(r) : null;
  }

  markReplayed(id: string): boolean {
    return this.db.query(
      "UPDATE mod_channel_dlq SET status = 'replayed', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'queued'",
    ).run(Date.now(), id).changes > 0;
  }

  recordReplayFailure(id: string, reason: string): void {
    this.db.query("UPDATE mod_channel_dlq SET attempts = attempts + 1, error_reason = ?, updated_at = ? WHERE id = ? AND status = 'queued'")
      .run(reason.slice(0, 500), Date.now(), id);
  }

  discard(id: string): boolean {
    return this.db.query("UPDATE mod_channel_dlq SET status = 'discarded', updated_at = ? WHERE id = ? AND status = 'queued'")
      .run(Date.now(), id).changes > 0;
  }
}

/**
 * Bounded LRU + TTL inbound message deduplicator with optional durable SQLite persistence
 * and explicit `release()` on failure so a transient handler crash never permanently drops
 * an inbound message while restarts/evictions cannot replay already-ingested messages.
 */
export class InboundMessageDedup {
  private readonly entries = new Map<string, number>();
  private writeCount = 0;

  constructor(
    private readonly ttlMs = 10 * 60_000,
    private readonly maxEntries = 2_000,
    private readonly db?: Database,
    private readonly maxPersistedEntries = 50_000,
  ) {
    if (this.db) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS mod_channel_dedup (
          dedup_key TEXT PRIMARY KEY,
          seen_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_channel_dedup_seen_at ON mod_channel_dedup(seen_at);
      `);
    }
  }

  claim(key: string, nowMs = Date.now()): boolean {
    const prev = this.entries.get(key);
    if (prev !== undefined && nowMs - prev < this.ttlMs) {
      return false;
    }
    if (this.db) {
      const row = this.db.query<{ seen_at: number }, [string]>(
        'SELECT seen_at FROM mod_channel_dedup WHERE dedup_key = ?',
      ).get(key);
      if (row && nowMs - row.seen_at < this.ttlMs) {
        this.entries.delete(key);
        this.entries.set(key, row.seen_at);
        this.trimMemory();
        return false;
      }
      this.db.query(
        'INSERT OR REPLACE INTO mod_channel_dedup (dedup_key, seen_at) VALUES (?, ?)',
      ).run(key, nowMs);
      this.writeCount += 1;
      if (this.writeCount % 64 === 0) {
        this.prunePersisted(nowMs);
      }
    }
    this.entries.delete(key);
    this.entries.set(key, nowMs);
    this.trimMemory();
    return true;
  }

  has(key: string, nowMs = Date.now()): boolean {
    const seenAt = this.entries.get(key)
      ?? this.db?.query<{ seen_at: number }, [string]>('SELECT seen_at FROM mod_channel_dedup WHERE dedup_key = ?').get(key)?.seen_at;
    return seenAt !== undefined && nowMs - seenAt < this.ttlMs;
  }

  release(key: string): void {
    this.entries.delete(key);
    if (this.db) {
      this.db.query('DELETE FROM mod_channel_dedup WHERE dedup_key = ?').run(key);
    }
  }

  deleteByChannel(channelId: string): void {
    const prefix = `${channelId}:`;
    for (const k of this.entries.keys()) {
      if (k.startsWith(prefix)) this.entries.delete(k);
    }
    if (this.db) {
      // Case-sensitive exact prefix range (';' is ASCII ':' + 1) — never use SQLite's
      // case-insensitive LIKE, which would wipe dedup rows for case-distinct sibling channels.
      const upperBound = `${channelId};`;
      this.db.query('DELETE FROM mod_channel_dedup WHERE dedup_key >= ? AND dedup_key < ?').run(prefix, upperBound);
    }
  }

  private trimMemory(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  private prunePersisted(nowMs: number): void {
    if (!this.db) return;
    const cutoff = nowMs - this.ttlMs;
    this.db.query('DELETE FROM mod_channel_dedup WHERE seen_at <= ?').run(cutoff);
    const total = this.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_channel_dedup').get()?.c ?? 0;
    if (total > this.maxPersistedEntries) {
      const excess = total - this.maxPersistedEntries;
      this.db.query(
        `DELETE FROM mod_channel_dedup WHERE dedup_key IN (
           SELECT dedup_key FROM mod_channel_dedup ORDER BY seen_at ASC, rowid ASC LIMIT ?
         )`,
      ).run(excess);
    }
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
    const lastError = errorReason.slice(0, 300);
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
