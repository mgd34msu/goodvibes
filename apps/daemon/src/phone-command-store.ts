import type { Database } from 'bun:sqlite';
import type { PhoneCommandResultRecord } from './daemon-context.ts';

export type PhoneCommandStatus = 'pending' | 'completed' | 'failed' | 'expired';

export interface StoredPhoneCommand {
  readonly commandId: string;
  readonly deviceId: string;
  readonly command: string;
  readonly args?: Readonly<Record<string, unknown>> | undefined;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly status: PhoneCommandStatus;
  readonly result?: unknown;
  readonly error?: string | undefined;
  readonly updatedAtMs: number;
}

interface PhoneCommandRow {
  command_id: string;
  device_id: string;
  command: string;
  args_json: string;
  issued_at_ms: number;
  expires_at_ms: number;
  status: string;
  result_json: string | null;
  error: string | null;
  updated_at_ms: number;
}

const DEFAULT_TIMEOUT_ERROR = 'Phone command timed out waiting for device result';
const MAX_RETAINED_TERMINAL_ROWS = 256;

function normalizeStatus(raw: string): PhoneCommandStatus {
  if (raw === 'pending' || raw === 'completed' || raw === 'failed' || raw === 'expired') {
    return raw;
  }
  return 'failed';
}

function parseArgsJson(raw: string): Readonly<Record<string, unknown>> | undefined {
  if (!raw || raw === '{}') return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      return Object.keys(rec).length > 0 ? rec : undefined;
    }
  } catch {
    // ignore malformed args_json
  }
  return undefined;
}

function parseResultJson(raw: string | null): unknown {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function rowToStoredCommand(row: PhoneCommandRow): StoredPhoneCommand {
  const args = parseArgsJson(row.args_json);
  const result = parseResultJson(row.result_json);
  return {
    commandId: row.command_id,
    deviceId: row.device_id,
    command: row.command,
    ...(args !== undefined ? { args } : {}),
    issuedAtMs: row.issued_at_ms,
    expiresAtMs: row.expires_at_ms,
    status: normalizeStatus(row.status),
    ...(result !== undefined ? { result } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    updatedAtMs: row.updated_at_ms,
  };
}

/**
 * Durable SQLite-backed store for dispatched phone/device commands so pending
 * commands and their execution results survive daemon restarts.
 */
export class PhoneCommandStore {
  private readonly db: Database;
  private readonly now: () => number;

  constructor(db: Database, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS daemon_phone_commands (
        command_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        command TEXT NOT NULL,
        args_json TEXT NOT NULL,
        issued_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        status TEXT NOT NULL,
        result_json TEXT,
        error TEXT,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_daemon_phone_commands_device_status
        ON daemon_phone_commands (device_id, status, issued_at_ms);
      CREATE INDEX IF NOT EXISTS idx_daemon_phone_commands_expires
        ON daemon_phone_commands (status, expires_at_ms);
    `);
  }

  /** Transition overdue `pending` commands to `expired` and cap retained terminal history. */
  pruneExpired(nowMs: number = this.now()): number {
    const expired = this.db
      .query(
        `UPDATE daemon_phone_commands
         SET status = 'expired',
             error = COALESCE(error, ?),
             updated_at_ms = ?
         WHERE status = 'pending' AND expires_at_ms <= ?`,
      )
      .run(DEFAULT_TIMEOUT_ERROR, nowMs, nowMs).changes;

    // Bound terminal history so long-lived daemons do not grow unboundedly
    this.db
      .query(
        `DELETE FROM daemon_phone_commands
         WHERE status != 'pending'
           AND command_id NOT IN (
             SELECT command_id FROM daemon_phone_commands
             WHERE status != 'pending'
             ORDER BY updated_at_ms DESC, issued_at_ms DESC
             LIMIT ?
           )`,
      )
      .run(MAX_RETAINED_TERMINAL_ROWS);

    return expired;
  }

  insertPending(input: {
    readonly commandId: string;
    readonly deviceId: string;
    readonly command: string;
    readonly args?: Readonly<Record<string, unknown>> | undefined;
    readonly issuedAtMs: number;
    readonly expiresAtMs: number;
  }): StoredPhoneCommand {
    this.pruneExpired(input.issuedAtMs);
    const argsJson = JSON.stringify(input.args ?? {});
    this.db
      .query(
        `INSERT INTO daemon_phone_commands (
          command_id, device_id, command, args_json, issued_at_ms, expires_at_ms,
          status, result_json, error, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?)`,
      )
      .run(
        input.commandId,
        input.deviceId,
        input.command,
        argsJson,
        input.issuedAtMs,
        input.expiresAtMs,
        input.issuedAtMs,
      );
    return {
      commandId: input.commandId,
      deviceId: input.deviceId,
      command: input.command,
      ...(input.args && Object.keys(input.args).length > 0 ? { args: input.args } : {}),
      issuedAtMs: input.issuedAtMs,
      expiresAtMs: input.expiresAtMs,
      status: 'pending',
      updatedAtMs: input.issuedAtMs,
    };
  }

  get(commandId: string, nowMs: number = this.now()): StoredPhoneCommand | undefined {
    this.pruneExpired(nowMs);
    const row = this.db
      .query<PhoneCommandRow, [string]>(
        `SELECT command_id, device_id, command, args_json, issued_at_ms, expires_at_ms,
                status, result_json, error, updated_at_ms
         FROM daemon_phone_commands
         WHERE command_id = ?`,
      )
      .get(commandId);
    return row ? rowToStoredCommand(row) : undefined;
  }

  listPending(deviceId?: string, nowMs: number = this.now()): StoredPhoneCommand[] {
    this.pruneExpired(nowMs);
    const rows = deviceId
      ? this.db
          .query<PhoneCommandRow, [string, number]>(
            `SELECT command_id, device_id, command, args_json, issued_at_ms, expires_at_ms,
                    status, result_json, error, updated_at_ms
             FROM daemon_phone_commands
             WHERE status = 'pending' AND device_id = ? AND expires_at_ms > ?
             ORDER BY issued_at_ms ASC`,
          )
          .all(deviceId, nowMs)
      : this.db
          .query<PhoneCommandRow, [number]>(
            `SELECT command_id, device_id, command, args_json, issued_at_ms, expires_at_ms,
                    status, result_json, error, updated_at_ms
             FROM daemon_phone_commands
             WHERE status = 'pending' AND expires_at_ms > ?
             ORDER BY issued_at_ms ASC`,
          )
          .all(nowMs);
    return rows.map(rowToStoredCommand);
  }

  list(
    filter: {
      readonly deviceId?: string | undefined;
      readonly status?: PhoneCommandStatus | undefined;
      readonly limit?: number | undefined;
    } = {},
    nowMs: number = this.now(),
  ): StoredPhoneCommand[] {
    this.pruneExpired(nowMs);
    const cap = Math.max(1, Math.min(256, Math.floor(filter.limit ?? 100)));
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (filter.deviceId) {
      conditions.push('device_id = ?');
      params.push(filter.deviceId);
    }
    if (filter.status) {
      conditions.push('status = ?');
      params.push(filter.status);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(cap);
    const rows = this.db
      .query<PhoneCommandRow, Array<string | number>>(
        `SELECT command_id, device_id, command, args_json, issued_at_ms, expires_at_ms,
                status, result_json, error, updated_at_ms
         FROM daemon_phone_commands
         ${whereClause}
         ORDER BY issued_at_ms DESC, updated_at_ms DESC
         LIMIT ?`,
      )
      .all(...params);
    return rows.map(rowToStoredCommand);
  }

  markExpired(commandId: string, nowMs: number = this.now(), error: string = DEFAULT_TIMEOUT_ERROR): boolean {
    const changes = this.db
      .query(
        `UPDATE daemon_phone_commands
         SET status = 'expired',
             error = COALESCE(error, ?),
             updated_at_ms = ?
         WHERE command_id = ? AND status = 'pending'`,
      )
      .run(error, nowMs, commandId).changes;
    return changes > 0;
  }

  recordResult(input: {
    readonly commandId: string;
    readonly deviceId: string;
    readonly command: string;
    readonly ok: boolean;
    readonly output?: unknown;
    readonly error?: string | undefined;
    readonly completedAt: number;
  }): { readonly resolvedPending: boolean; readonly record: PhoneCommandResultRecord } {
    this.pruneExpired(input.completedAt);
    const existing = this.db
      .query<PhoneCommandRow, [string]>(
        `SELECT command_id, device_id, command, args_json, issued_at_ms, expires_at_ms,
                status, result_json, error, updated_at_ms
         FROM daemon_phone_commands
         WHERE command_id = ?`,
      )
      .get(input.commandId);

    if (!existing) {
      throw new Error(`Unknown phone command "${input.commandId}": cannot record result for an unissued command`);
    }

    if (existing.device_id !== input.deviceId) {
      throw new Error(
        `Forbidden: device "${input.deviceId}" cannot record result for command "${input.commandId}" owned by "${existing.device_id}"`,
      );
    }

    if (existing.status !== 'pending') {
      throw new Error(
        `Phone command "${input.commandId}" is already ${existing.status} and cannot be overwritten`,
      );
    }

    const nextStatus: PhoneCommandStatus = input.ok ? 'completed' : 'failed';
    const resultJson = input.output !== undefined ? JSON.stringify(input.output) : null;
    const errorText = input.error ?? null;
    const effectiveDeviceId = existing.device_id;
    const effectiveCommand = existing.command;

    const updated = this.db
      .query(
        `UPDATE daemon_phone_commands
         SET status = ?,
             result_json = ?,
             error = ?,
             updated_at_ms = ?
         WHERE command_id = ? AND device_id = ? AND status = 'pending'`,
      )
      .run(nextStatus, resultJson, errorText, input.completedAt, input.commandId, existing.device_id).changes;
    if (updated === 0) {
      throw new Error(
        `Phone command "${input.commandId}" is no longer pending and cannot be overwritten`,
      );
    }

    this.pruneExpired(input.completedAt);

    return {
      resolvedPending: true,
      record: {
        commandId: input.commandId,
        deviceId: effectiveDeviceId,
        command: effectiveCommand,
        ok: input.ok,
        ...(input.output !== undefined ? { output: input.output } : {}),
        ...(input.error !== undefined ? { error: input.error } : {}),
        completedAt: input.completedAt,
      },
    };
  }
}
