import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { runSchemaMigrations, runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';
import {
  MAX_RELAY_CODES,
  RELAY_CODE_ID_PREFIX,
  constantTimeEqualHex,
  generateRelayCode,
  hashRelayCode,
  type RelayCodeRecord,
} from '@goodvibes/relay-protocol';
import { ToldRows } from './observable-rows.ts';

export {
  MAX_RELAY_CODES,
  RELAY_CODE_ID_PREFIX,
  RELAY_CODE_PREFIX,
  constantTimeEqualHex,
  generateRelayCode,
  hashRelayCode,
  isValidRelayCodeFormat,
  markOfSignIn,
  type RelayCodeRecord,
} from '@goodvibes/relay-protocol';

/**
 * Per-device revocable relay code registry backed by SQLite.
 * Stores ONLY SHA-256 hashes of codes (via `@goodvibes/relay-protocol`), caps active codes at 64,
 * tracks `lastSeenAt`, and supports cascade revocation when the parent paired device is revoked.
 */

const WHERE_A_CODE_LEADS_DDL = `
  ALTER TABLE mod_relay_codes ADD COLUMN relay_url TEXT;
  ALTER TABLE mod_relay_codes ADD COLUMN is_by_itself INTEGER NOT NULL DEFAULT 0;
`;

const RELAY_CODES_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'where_a_relay_code_leads_v1',
    checksumSource: WHERE_A_CODE_LEADS_DDL,
    up(db: Database): void {
      runStatements(db, WHERE_A_CODE_LEADS_DDL);
    },
  },
];

export interface RelayCodeStoreOptions {
  readonly beforeQuery?: ((now: number) => void) | undefined;
}

interface RelayCodeRow {
  readonly id: string;
  readonly device_id: string;
  readonly name: string;
  readonly created_at: number;
  readonly last_seen_at: number | null;
  readonly revoked_at: number | null;
  readonly relay_url: string | null;
  readonly is_by_itself: number;
}

export class RelayCodeStore {
  private readonly beforeQuery?: ((now: number) => void) | undefined;
  /** Tells when a code was made or ended. */
  readonly changes: ToldRows;

  constructor(
    private readonly db: Database,
    private readonly nowFn: () => number = () => Date.now(),
    options?: RelayCodeStoreOptions,
  ) {
    this.beforeQuery = options?.beforeQuery;
    runStatements(this.db, `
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
    runSchemaMigrations(this.db, 'mod-remote-access-relay-codes', RELAY_CODES_MIGRATIONS);
    this.changes = new ToldRows(this.db, 'mod_relay_codes');
  }

  /**
   * An earlier code of the device that was never used ends with it. One that the device got by itself counts apart from
   * those that were asked for: it keeps the first, and may not have used it so far.
   */
  mint({ deviceId, relayUrl, isByItself = false, ...input }: {
    readonly deviceId: string;
    readonly name: string;
    readonly relayUrl?: string | undefined;
    readonly isByItself?: boolean | undefined;
  }): { readonly record: RelayCodeRecord; readonly code: string } {
    const now = this.nowFn();
    this.beforeQuery?.(now);
    const id = `${RELAY_CODE_ID_PREFIX}${randomUUID().slice(0, 10)}`;
    const name = input.name.trim() || 'Remote Device';
    const code = generateRelayCode();
    this.db.transaction(() => {
      this.db.query('UPDATE mod_relay_codes SET revoked_at = ? WHERE device_id = ? AND is_by_itself = ? AND last_seen_at IS NULL AND revoked_at IS NULL')
        .run(now, deviceId, isByItself ? 1 : 0);
      const activeCount = this.db.query<{ c: number }, []>(
        'SELECT COUNT(*) AS c FROM mod_relay_codes WHERE revoked_at IS NULL',
      ).get()?.c ?? 0;
      if (activeCount >= MAX_RELAY_CODES) {
        throw new Error(`There can't be more than ${MAX_RELAY_CODES} codes for the relay. End one that isn't used any more under Remote Access.`);
      }
      this.db.query(
        'INSERT INTO mod_relay_codes (id, device_id, name, code_hash, created_at, relay_url, is_by_itself) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(id, deviceId, name, hashRelayCode(code), now, relayUrl ?? null, isByItself ? 1 : 0);
    })();
    this.changes.look();
    return {
      record: { id, deviceId, name, createdAt: now, ...(relayUrl === undefined ? {} : { relayUrl }), ...(isByItself ? { isByItself } : {}) },
      code,
    };
  }

  /** Constant-time read-only check whether a presented relay code is currently active (unrevoked). */
  isCodeActive(rawCode: string): boolean {
    const trimmed = rawCode.trim();
    if (!trimmed) return false;
    this.beforeQuery?.(this.nowFn());
    const candidateHash = hashRelayCode(trimmed);
    const rows = this.db.query<{ code_hash: string }, []>(
      'SELECT code_hash FROM mod_relay_codes WHERE revoked_at IS NULL',
    ).all();
    for (const r of rows) {
      if (constantTimeEqualHex(r.code_hash, candidateHash)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Constant-time read-only check whether a presented relay code is currently active (unrevoked)
   * and bound specifically to an unredeemed pairing handoff (`pair_*`).
   */
  isPairingCodeActive(rawCode: string): boolean {
    const trimmed = rawCode.trim();
    if (!trimmed) return false;
    this.beforeQuery?.(this.nowFn());
    const candidateHash = hashRelayCode(trimmed);
    const rows = this.db.query<{ code_hash: string; device_id: string }, []>(
      'SELECT code_hash, device_id FROM mod_relay_codes WHERE revoked_at IS NULL',
    ).all();
    for (const r of rows) {
      if (constantTimeEqualHex(r.code_hash, candidateHash)) {
        return r.device_id.startsWith('pair_');
      }
    }
    return false;
  }

  /** The device a code was made for, also when it is not accepted any more. */
  deviceOf(rawCode: string): string | undefined {
    return this.db.query<{ device_id: string }, [string]>('SELECT device_id FROM mod_relay_codes WHERE code_hash = ?')
      .get(hashRelayCode(rawCode.trim()))?.device_id;
  }

  verify(rawCode: string): { readonly valid: boolean; readonly record?: RelayCodeRecord | undefined } {
    const trimmed = rawCode.trim();
    if (!trimmed) return { valid: false };
    const now = this.nowFn();
    this.beforeQuery?.(now);
    const candidateHash = hashRelayCode(trimmed);
    const rows = this.db.query<
      { id: string; device_id: string; name: string; code_hash: string; created_at: number; last_seen_at: number | null; revoked_at: number | null },
      []
    >('SELECT * FROM mod_relay_codes WHERE revoked_at IS NULL').all();

    for (const r of rows) {
      if (constantTimeEqualHex(r.code_hash, candidateHash)) {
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
    const COLUMNS = 'id, device_id, name, created_at, last_seen_at, revoked_at, relay_url, is_by_itself';
    const rows = this.db.query<RelayCodeRow, []>(
      `SELECT ${COLUMNS} FROM mod_relay_codes ${includeRevoked ? '' : 'WHERE revoked_at IS NULL'} ORDER BY created_at DESC`,
    ).all();
    return rows.map((r) => ({
      id: r.id,
      deviceId: r.device_id,
      name: r.name,
      createdAt: r.created_at,
      ...(r.last_seen_at !== null ? { lastSeenAt: r.last_seen_at } : {}),
      ...(r.revoked_at !== null ? { revokedAt: r.revoked_at } : {}),
      ...(r.relay_url !== null ? { relayUrl: r.relay_url } : {}),
      ...(r.is_by_itself === 1 ? { isByItself: true } : {}),
    }));
  }

  revoke(id: string): boolean {
    const { changes } = this.db.query('UPDATE mod_relay_codes SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(this.nowFn(), id);
    if (changes > 0) this.changes.look();
    return changes > 0;
  }

  revokeByDevice(deviceId: string): number {
    const { changes } = this.db.query('UPDATE mod_relay_codes SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL').run(this.nowFn(), deviceId);
    if (changes > 0) this.changes.look();
    return changes;
  }
}
