import { Database } from 'bun:sqlite';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { runStatements } from '@goodvibes/kernel';

export const NOT_MORE_THAN_IT_HAS = 'A device can\'t give more rights than it has itself.';
const KEY_NO_LONGER_WORKS = 'This key no longer works. It was ended or replaced meanwhile. Make a new one instead.';

/** Which pairings have ended and why, and the access keys for apps of your own. */

export interface CompanionTokenRecord {
  readonly id: string;
  readonly peerId: string;
  readonly surface: string;
  readonly createdAt: number;
  readonly revokedAt?: number | undefined;
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/** Keeps which pairings have ended, and tells whoever listens when a device has changed or ended. */
export class PairingAuthorityStore {
  private readonly revocationListeners = new Set<(event: { readonly deviceIds: readonly string[]; readonly principalIds: readonly string[] }) => void>();
  private readonly changeListeners = new Set<() => void>();

  constructor(
    private readonly db: Database,
    private readonly nowFn: () => number = () => Date.now(),
  ) {
    runStatements(this.db, `
      CREATE TABLE IF NOT EXISTS mod_pairing_authority_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_pairing_revocations (
        device_id TEXT PRIMARY KEY,
        revoked_at INTEGER NOT NULL,
        reason TEXT NOT NULL,
        cascade_from TEXT
      );
    `);
  }

  onRevoked(listener: (event: { readonly deviceIds: readonly string[]; readonly principalIds: readonly string[] }) => void): () => void {
    this.revocationListeners.add(listener);
    return () => { this.revocationListeners.delete(listener); };
  }

  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }

  dispose(): void {
    this.revocationListeners.clear();
    this.changeListeners.clear();
  }

  /** A device, or something that belongs to one, is another now. */
  changed(): void {
    for (const cb of [...this.changeListeners]) {
      try { cb(); } catch { /* observer never breaks mutation */ }
    }
  }

  recordRevocation(deviceId: string, reason: string, cascadeFrom?: string): void {
    const now = this.nowFn();
    this.db.query(
      'INSERT OR IGNORE INTO mod_pairing_revocations (device_id, revoked_at, reason, cascade_from) VALUES (?, ?, ?, ?)',
    ).run(deviceId, now, reason.trim() || 'revoked', cascadeFrom ?? null);
  }

  notifyRevocations(deviceIds: readonly string[], principalIds: readonly string[]): void {
    if (deviceIds.length === 0) return;
    for (const cb of [...this.revocationListeners]) {
      try { cb({ deviceIds, principalIds }); } catch { /* observer never breaks revocation */ }
    }
  }
}

/**
 * Companion operator token manager (`gv_...`).
 * Stores ONLY SHA-256 hashes, supports atomic rotation & revocation, and verifies in constant time.
 */
export class CompanionTokenManager {
  private readonly revokeListeners = new Set<
    (event: { readonly id: string; readonly deviceId: string; readonly reason: 'revoked' | 'rotated' }) => void
  >();
  /** Called when a token is made, rotated or revoked. */
  onListChanged: (() => void) | undefined;

  constructor(
    private readonly db: Database,
    private readonly nowFn: () => number = () => Date.now(),
  ) {
    runStatements(this.db, `
      CREATE TABLE IF NOT EXISTS mod_companion_tokens (
        id TEXT PRIMARY KEY,
        peer_id TEXT NOT NULL,
        surface TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_companion_tokens_peer ON mod_companion_tokens(peer_id);
    `);
  }

  onRevoked(
    listener: (event: { readonly id: string; readonly deviceId: string; readonly reason: 'revoked' | 'rotated' }) => void,
  ): () => void {
    this.revokeListeners.add(listener);
    return () => {
      this.revokeListeners.delete(listener);
    };
  }

  private notifyRevoked(id: string, reason: 'revoked' | 'rotated'): void {
    const event = { id, deviceId: `companion:${id}`, reason } as const;
    for (const listener of this.revokeListeners) {
      try {
        listener(event);
      } catch {
        /* observer error never aborts companion token revocation/rotation */
      }
    }
  }

  mint(input: { readonly surface: string; readonly peerId?: string | undefined }): { readonly record: CompanionTokenRecord; readonly token: string } {
    const minted = this.insert(input);
    this.onListChanged?.();
    return minted;
  }

  private insert(input: { readonly surface: string; readonly peerId?: string | undefined }): { readonly record: CompanionTokenRecord; readonly token: string } {
    const surface = input.surface.trim() || 'companion';
    const peerId = input.peerId?.trim() || randomBytes(12).toString('hex');
    const id = `cmp_${randomUUID().slice(0, 10)}`;
    const token = `gv_${randomBytes(24).toString('base64url')}`;
    const now = this.nowFn();
    this.db.query(
      'INSERT INTO mod_companion_tokens (id, peer_id, surface, token_hash, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL)',
    ).run(id, peerId, surface, sha256Hex(token), now);
    return {
      record: { id, peerId, surface, createdAt: now },
      token,
    };
  }

  verify(rawToken: string): { readonly valid: boolean; readonly record?: CompanionTokenRecord | undefined } {
    const trimmed = rawToken.trim();
    if (!trimmed.startsWith('gv_')) return { valid: false };
    const candidate = Buffer.from(sha256Hex(trimmed), 'utf8');
    const rows = this.db.query<
      { id: string; peer_id: string; surface: string; token_hash: string; created_at: number },
      []
    >('SELECT id, peer_id, surface, token_hash, created_at FROM mod_companion_tokens WHERE revoked_at IS NULL').all();
    for (const row of rows) {
      const expected = Buffer.from(row.token_hash, 'utf8');
      if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
        return {
          valid: true,
          record: { id: row.id, peerId: row.peer_id, surface: row.surface, createdAt: row.created_at },
        };
      }
    }
    return { valid: false };
  }

  rotate(id: string): { readonly record: CompanionTokenRecord; readonly token: string } {
    const minted = this.db.transaction(() => {
      const existing = this.db.query<{ peer_id: string; surface: string; revoked_at: number | null }, [string]>(
        'SELECT peer_id, surface, revoked_at FROM mod_companion_tokens WHERE id = ?',
      ).get(id);
      if (!existing || existing.revoked_at !== null) {
        throw new Error(KEY_NO_LONGER_WORKS);
      }
      const updated = this.db.query(
        'UPDATE mod_companion_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
      ).run(this.nowFn(), id);
      if (updated.changes !== 1) {
        throw new Error(KEY_NO_LONGER_WORKS);
      }
      return this.insert({ surface: existing.surface, peerId: existing.peer_id });
    })();
    this.notifyRevoked(id, 'rotated');
    this.onListChanged?.();
    return minted;
  }

  revoke(id: string): boolean {
    const revoked = this.db.query('UPDATE mod_companion_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(this.nowFn(), id).changes > 0;
    if (revoked) {
      this.notifyRevoked(id, 'revoked');
      this.onListChanged?.();
    }
    return revoked;
  }

  list(includeRevoked = false): CompanionTokenRecord[] {
    const rows = this.db.query<
      { id: string; peer_id: string; surface: string; created_at: number; revoked_at: number | null },
      []
    >(includeRevoked
      ? 'SELECT id, peer_id, surface, created_at, revoked_at FROM mod_companion_tokens ORDER BY created_at DESC'
      : 'SELECT id, peer_id, surface, created_at, revoked_at FROM mod_companion_tokens WHERE revoked_at IS NULL ORDER BY created_at DESC').all();
    return rows.map((r) => ({
      id: r.id,
      peerId: r.peer_id,
      surface: r.surface,
      createdAt: r.created_at,
      ...(r.revoked_at !== null ? { revokedAt: r.revoked_at } : {}),
    }));
  }
}

/**
 * Scopes implied by the session-level `'*'` wildcard, aligned strictly with `authorizePrincipalRpc`
 * (`apps/daemon/src/auth-principals.ts`). `'*'` ONLY grants session read/write — NEVER `admin`,
 * `exec`, `network`, `terminal:operate`, or arbitrary elevated scopes.
 */
const WILDCARD_IMPLIED_SCOPES: readonly string[] = ['session:read', 'session:write'];

/**
 * Expand a scope list to the exact set of scopes it authorizes for delegation/narrowing checks.
 * `'*'` expands strictly to `{ 'session:read', 'session:write', '*' }`.
 */
export function expandEffectiveScopeSet(scopes: readonly string[]): Set<string> {
  const expanded = new Set<string>();
  for (const raw of scopes) {
    const scope = raw.trim();
    if (!scope) continue;
    expanded.add(scope);
    if (scope === '*') {
      for (const implied of WILDCARD_IMPLIED_SCOPES) {
        expanded.add(implied);
      }
    }
  }
  return expanded;
}

export const MOD_REMOTE_ACCESS_OWNED_TABLES = [
  'mod_pairing_codes',
  'mod_paired_devices',
  'mod_push_subscriptions',
  'mod_waiting_pushes',
  'mod_vapid_keys',
  'mod_pairing_authority_meta',
  'mod_pairing_revocations',
  'mod_companion_tokens',
  'mod_relay_codes',
  'mod_stepup_credentials',
  'mod_stepup_reg_offers',
  'mod_share_links',
] as const;
