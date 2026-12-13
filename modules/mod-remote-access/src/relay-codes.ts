import { Database } from 'bun:sqlite';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { redactLocalText } from '@goodvibes/redaction';

/**
 * Per-device revocable relay code registry lifted from v3 `platform/relay/relay-codes.ts`.
 * Stores ONLY SHA-256 hashes of codes, caps active codes at 64, tracks `lastSeenAt`,
 * and supports cascade revocation when the parent paired device is revoked.
 */

export const MAX_RELAY_CODES = 64;

export interface RelayCodeRecord {
  readonly id: string;
  readonly deviceId: string;
  readonly name: string;
  readonly createdAt: number;
  readonly lastSeenAt?: number | undefined;
  readonly revokedAt?: number | undefined;
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

export interface RelayCodeStoreOptions {
  readonly beforeQuery?: ((now: number) => void) | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
}

export class RelayCodeStore {
  private readonly beforeQuery?: ((now: number) => void) | undefined;
  private readonly getExtraSecrets?: (() => readonly string[]) | undefined;

  constructor(
    private readonly db: Database,
    private readonly nowFn: () => number = () => Date.now(),
    options?: RelayCodeStoreOptions,
  ) {
    this.beforeQuery = options?.beforeQuery;
    this.getExtraSecrets = options?.getExtraSecrets;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_relay_codes (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        name TEXT NOT NULL,
        code_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_relay_codes_device ON mod_relay_codes(device_id);
    `);
  }

  mint(input: { readonly deviceId: string; readonly name: string }): { readonly record: RelayCodeRecord; readonly code: string } {
    const now = this.nowFn();
    this.beforeQuery?.(now);
    const activeCount = this.db.query<{ c: number }, []>(
      'SELECT COUNT(*) AS c FROM mod_relay_codes WHERE revoked_at IS NULL',
    ).get()?.c ?? 0;
    if (activeCount >= MAX_RELAY_CODES) {
      throw new Error(`Maximum active relay codes reached (${MAX_RELAY_CODES}); revoke an unused code first.`);
    }
    const id = `rc_${randomUUID().slice(0, 10)}`;
    const name = redactLocalText(input.name.trim(), this.getExtraSecrets?.()) || 'Remote Device';
    const code = `gvrc_${randomBytes(24).toString('base64url')}`;
    this.db.query(
      'INSERT INTO mod_relay_codes (id, device_id, name, code_hash, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(id, input.deviceId, name, sha256Hex(code), now);
    return {
      record: { id, deviceId: input.deviceId, name, createdAt: now },
      code,
    };
  }

  /** Constant-time read-only check whether a presented relay code is currently active (unrevoked). */
  isCodeActive(rawCode: string): boolean {
    const trimmed = rawCode.trim();
    if (!trimmed) return false;
    this.beforeQuery?.(this.nowFn());
    const candidateHash = sha256Hex(trimmed);
    const rows = this.db.query<{ code_hash: string }, []>(
      'SELECT code_hash FROM mod_relay_codes WHERE revoked_at IS NULL',
    ).all();
    const candBuf = Buffer.from(candidateHash, 'utf8');
    for (const r of rows) {
      const storedBuf = Buffer.from(r.code_hash, 'utf8');
      if (storedBuf.length === candBuf.length && timingSafeEqual(storedBuf, candBuf)) {
        return true;
      }
    }
    return false;
  }

  verify(rawCode: string): { readonly valid: boolean; readonly record?: RelayCodeRecord | undefined } {
    const trimmed = rawCode.trim();
    if (!trimmed) return { valid: false };
    const now = this.nowFn();
    this.beforeQuery?.(now);
    const candidateHash = sha256Hex(trimmed);
    const rows = this.db.query<
      { id: string; device_id: string; name: string; code_hash: string; created_at: number; last_seen_at: number | null; revoked_at: number | null },
      []
    >('SELECT * FROM mod_relay_codes WHERE revoked_at IS NULL').all();

    const candBuf = Buffer.from(candidateHash, 'utf8');
    for (const r of rows) {
      const storedBuf = Buffer.from(r.code_hash, 'utf8');
      if (storedBuf.length === candBuf.length && timingSafeEqual(storedBuf, candBuf)) {
        this.db.query('UPDATE mod_relay_codes SET last_seen_at = ? WHERE id = ?').run(now, r.id);
        return {
          valid: true,
          record: {
            id: r.id,
            deviceId: r.device_id,
            name: r.name,
            createdAt: r.created_at,
            lastSeenAt: now,
          },
        };
      }
    }
    return { valid: false };
  }

  list(includeRevoked = false): RelayCodeRecord[] {
    this.beforeQuery?.(this.nowFn());
    const rows = this.db.query<
      { id: string; device_id: string; name: string; created_at: number; last_seen_at: number | null; revoked_at: number | null },
      []
    >(includeRevoked
      ? 'SELECT id, device_id, name, created_at, last_seen_at, revoked_at FROM mod_relay_codes ORDER BY created_at DESC'
      : 'SELECT id, device_id, name, created_at, last_seen_at, revoked_at FROM mod_relay_codes WHERE revoked_at IS NULL ORDER BY created_at DESC').all();
    return rows.map((r) => ({
      id: r.id,
      deviceId: r.device_id,
      name: r.name,
      createdAt: r.created_at,
      ...(r.last_seen_at !== null ? { lastSeenAt: r.last_seen_at } : {}),
      ...(r.revoked_at !== null ? { revokedAt: r.revoked_at } : {}),
    }));
  }

  revoke(id: string): boolean {
    return this.db.query('UPDATE mod_relay_codes SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(this.nowFn(), id).changes > 0;
  }

  revokeByDevice(deviceId: string): number {
    return this.db.query('UPDATE mod_relay_codes SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL')
      .run(this.nowFn(), deviceId).changes;
  }
}
