import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { redactLocalText } from '@goodvibes/redaction';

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

export class ChannelDeadLetterStore {
  constructor(
    private readonly db: Database,
    private readonly getExtraSecrets?: (() => readonly string[]) | undefined,
  ) {
    this.db.exec(`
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
    `);
    const cols = new Set(this.db.query<{ name: string }, []>('PRAGMA table_info(mod_channel_dlq)').all().map((c) => c.name));
    if (!cols.has('original_target_hash')) {
      this.db.exec('ALTER TABLE mod_channel_dlq ADD COLUMN original_target_hash TEXT');
    }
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
    const extra = this.getExtraSecrets?.();
    const safeText = redactLocalText(input.text, extra);
    const safeErr = redactLocalText(input.errorReason, extra).slice(0, 500);
    const targetHash = hashChannelTarget(input.rawTarget);
    this.db.query(
      `INSERT INTO mod_channel_dlq (id, channel_id, original_target, original_target_hash, text, error_reason, attempts, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 'queued', ?, ?)`,
    ).run(id, input.channelId, input.maskedTarget, targetHash, safeText, safeErr, now, now);
    return {
      id,
      channelId: input.channelId,
      originalTarget: input.maskedTarget,
      originalTargetHash: targetHash,
      text: safeText,
      errorReason: safeErr,
      attempts: 1,
      status: 'queued',
      createdAt: now,
      updatedAt: now,
    };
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
      .run(redactLocalText(reason, this.getExtraSecrets?.()).slice(0, 500), Date.now(), id);
  }

  discard(id: string): boolean {
    return this.db.query("UPDATE mod_channel_dlq SET status = 'discarded', updated_at = ? WHERE id = ? AND status = 'queued'")
      .run(Date.now(), id).changes > 0;
  }
}

/**
 * Bounded LRU + TTL inbound message deduplicator with explicit `release()` on failure
 * so a transient handler crash never permanently drops an inbound message.
 */
export class InboundMessageDedup {
  private readonly entries = new Map<string, number>();

  constructor(
    private readonly ttlMs = 10 * 60_000,
    private readonly maxEntries = 2_000,
  ) {}

  claim(key: string, nowMs = Date.now()): boolean {
    const prev = this.entries.get(key);
    if (prev !== undefined && nowMs - prev < this.ttlMs) {
      return false;
    }
    this.entries.delete(key);
    this.entries.set(key, nowMs);
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    return true;
  }

  release(key: string): void {
    this.entries.delete(key);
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

const HEALTH_ALERT_REPEAT_MS = 6 * 60 * 60_000;

/**
 * Per-channel health tracker lifted from v3:
 * - Announces degradation ONLY over a DIFFERENT healthy channel (never shouting into the broken channel).
 * - Announces recovery once a previously failing channel succeeds again.
 * - Suppresses repeat alerts for 6 hours per degraded channel.
 */
export class ChannelHealthWatcher {
  constructor(
    private readonly db: Database,
    private readonly getExtraSecrets?: (() => readonly string[]) | undefined,
  ) {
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
    channelId: string,
    errorReason: string,
    otherHealthyChannelIds: readonly string[],
    nowMs = Date.now(),
  ): ChannelHealthAnnouncement | null {
    const prev = this.get(channelId);
    const failures = (prev?.consecutiveFailures ?? 0) + 1;
    const safeErr = redactLocalText(errorReason, this.getExtraSecrets?.()).slice(0, 300);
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
    ).run(channelId, failures, safeErr, newAlertedAt, nowMs);

    if (shouldAlert && fallbackChannel) {
      return {
        failedChannelId: channelId,
        notifyChannelId: fallbackChannel,
        kind: 'degraded',
        message: `Channel "${channelId}" failed (${failures}×): ${safeErr}`,
      };
    }
    return null;
  }

  recordSuccess(
    channelId: string,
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
        message: `Channel "${channelId}" recovered after ${prev.consecutiveFailures} failure(s).`,
      };
    }
    return null;
  }
}
