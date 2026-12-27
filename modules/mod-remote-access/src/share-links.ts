import { Database } from 'bun:sqlite';
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { runSchemaMigrations, runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';

export type ShareLinkRole = 'view' | 'comment' | 'participate';

export const SHARE_LINK_ROLES: readonly ShareLinkRole[] = ['view', 'comment', 'participate'] as const;

export const MAX_SHARE_LINK_TTL_MS = 30 * 24 * 60 * 60_000; // 30 days
export const DEFAULT_SHARE_LINK_TTL_MS = 24 * 60 * 60_000; // 24 hours
export const MIN_SHARE_LINK_TTL_MS = 60_000; // 1 minute
export const MAX_SHARE_LINK_USES = 10_000;

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;

const MOD_SHARE_LINKS_V1_DDL = `
  CREATE TABLE IF NOT EXISTS mod_share_links (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL,
    room_id TEXT,
    role TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    max_uses INTEGER NOT NULL,
    uses_count INTEGER NOT NULL DEFAULT 0,
    passcode_hash TEXT,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
  );
`;

const MOD_SHARE_LINKS_V1_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_mod_share_links_session_created
    ON mod_share_links(session_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_mod_share_links_room_created
    ON mod_share_links(room_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_mod_share_links_expires
    ON mod_share_links(expires_at);
`;

/** The browsers a link has let in. Each stays in until the link ends, also when the service is started again. */
const MOD_SHARE_LINKS_V2_DDL = `
  CREATE TABLE IF NOT EXISTS mod_share_link_sign_ins (
    cookie_hash TEXT PRIMARY KEY,
    share_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  ) WITHOUT ROWID;
`;

/** Each time a link was opened. A browser that got no answer asks again, and that is the same opening. */
const MOD_SHARE_LINKS_V3_DDL = `
  CREATE TABLE IF NOT EXISTS mod_share_link_openings (
    opening_hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  ) WITHOUT ROWID;
`;

const MOD_SHARE_LINKS_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_share_links_v1_baseline',
    checksumSource: `${MOD_SHARE_LINKS_V1_DDL}\n${MOD_SHARE_LINKS_V1_INDEXES}`,
    up(db: Database): void {
      db.exec(MOD_SHARE_LINKS_V1_DDL);
      runStatements(db, MOD_SHARE_LINKS_V1_INDEXES);
    },
  },
  {
    version: 2,
    name: 'mod_share_links_v2_sign_ins',
    checksumSource: MOD_SHARE_LINKS_V2_DDL,
    up(db: Database): void {
      db.exec(MOD_SHARE_LINKS_V2_DDL);
    },
  },
  {
    version: 3,
    name: 'mod_share_links_v3_openings',
    checksumSource: MOD_SHARE_LINKS_V3_DDL,
    up(db: Database): void {
      db.exec(MOD_SHARE_LINKS_V3_DDL);
    },
  },
];

export interface ShareLinkRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly roomId?: string | undefined;
  readonly role: ShareLinkRole;
  readonly expiresAt: number;
  readonly maxUses: number;
  readonly usesCount: number;
  readonly hasPasscode: boolean;
  readonly createdBy: string;
  readonly createdAt: number;
  readonly revokedAt?: number | undefined;
}

export interface CreateShareLinkInput {
  readonly sessionId: string;
  readonly roomId?: string | undefined;
  readonly role?: ShareLinkRole | undefined;
  readonly ttlMs?: number | undefined;
  readonly expiresAt?: number | undefined;
  readonly maxUses?: number | undefined;
  readonly passcode?: string | undefined;
  readonly createdBy: string;
}

export interface CreateShareLinkResult {
  readonly link: ShareLinkRecord;
  readonly token: string;
}

export type ShareLinkRejectReason =
  | 'not_found'
  | 'revoked'
  | 'expired'
  | 'exhausted'
  | 'passcode_required'
  | 'invalid_passcode';

export type ShareLinkVerifyResult =
  | { readonly valid: true; readonly link: ShareLinkRecord }
  | { readonly valid: false; readonly reason: ShareLinkRejectReason };

export type ShareLinkRedeemResult =
  | { readonly ok: true; readonly link: ShareLinkRecord }
  | { readonly ok: false; readonly reason: ShareLinkRejectReason };

interface ShareLinkRow {
  id: string;
  token_hash: string;
  session_id: string;
  room_id: string | null;
  role: string;
  expires_at: number;
  max_uses: number;
  uses_count: number;
  passcode_hash: string | null;
  created_by: string;
  created_at: number;
  revoked_at: number | null;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function constantTimeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function hashPasscodeScrypt(passcode: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(passcode, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `scrypt:${SCRYPT_N}:${SCRYPT_R}:${SCRYPT_P}:${salt.toString('base64url')}:${derived.toString('base64url')}`;
}

function verifyPasscodeScrypt(passcode: string, encoded: string): boolean {
  const parts = encoded.split(':');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const n = Number.parseInt(parts[1]!, 10);
  const r = Number.parseInt(parts[2]!, 10);
  const p = Number.parseInt(parts[3]!, 10);
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p) || n < 1024 || r < 1 || p < 1) {
    return false;
  }
  let salt: Buffer;
  let expected: Buffer;
  try {
    salt = Buffer.from(parts[4]!, 'base64url');
    expected = Buffer.from(parts[5]!, 'base64url');
  } catch {
    return false;
  }
  if (salt.length < 8 || expected.length < 16) return false;
  const derived = scryptSync(passcode, salt, expected.length, { N: n, r, p });
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

function isShareLinkRole(raw: string): raw is ShareLinkRole {
  return raw === 'view' || raw === 'comment' || raw === 'participate';
}

function mapShareLinkRow(row: ShareLinkRow): ShareLinkRecord {
  const role: ShareLinkRole = isShareLinkRole(row.role) ? row.role : 'view';
  return {
    id: row.id,
    sessionId: row.session_id,
    ...(row.room_id !== null ? { roomId: row.room_id } : {}),
    role,
    expiresAt: row.expires_at,
    maxUses: row.max_uses,
    usesCount: row.uses_count,
    hasPasscode: row.passcode_hash !== null,
    createdBy: row.created_by,
    createdAt: row.created_at,
    ...(row.revoked_at !== null ? { revokedAt: row.revoked_at } : {}),
  };
}

export class ShareLinkStore {
  constructor(
    private readonly db: Database,
    private readonly nowFn: () => number = () => Date.now(),
  ) {
    runSchemaMigrations(this.db, 'mod-remote-access-share-links', MOD_SHARE_LINKS_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
  }

  createShareLink(input: CreateShareLinkInput): CreateShareLinkResult {
    const now = this.nowFn();
    const sessionId = input.sessionId.trim();
    if (!sessionId || sessionId.length > 256) {
      throw new Error('Share link sessionId must be 1..256 characters');
    }
    const roomId = input.roomId?.trim() || undefined;
    if (roomId && roomId.length > 256) {
      throw new Error('Share link roomId must be at most 256 characters');
    }
    const role: ShareLinkRole = input.role ?? 'view';
    if (!isShareLinkRole(role)) {
      throw new Error(`Invalid share link role: ${String(role)}`);
    }
    const createdBy = input.createdBy.trim();
    if (!createdBy || createdBy.length > 256) {
      throw new Error('Share link createdBy must be 1..256 characters');
    }
    let expiresAt: number;
    if (input.expiresAt !== undefined) {
      if (!Number.isFinite(input.expiresAt) || input.expiresAt <= now) {
        throw new Error('The link would have ended already. Choose a later time.');
      }
      expiresAt = Math.min(Math.floor(input.expiresAt), now + MAX_SHARE_LINK_TTL_MS);
    } else {
      const rawTtl = input.ttlMs ?? DEFAULT_SHARE_LINK_TTL_MS;
      if (!Number.isFinite(rawTtl) || rawTtl <= 0) {
        throw new Error('Share link ttlMs must be a positive number');
      }
      const clampedTtl = Math.max(MIN_SHARE_LINK_TTL_MS, Math.min(MAX_SHARE_LINK_TTL_MS, Math.floor(rawTtl)));
      expiresAt = now + clampedTtl;
    }
    const rawMaxUses = input.maxUses ?? 1;
    if (!Number.isInteger(rawMaxUses) || rawMaxUses < 1 || rawMaxUses > MAX_SHARE_LINK_USES) {
      throw new Error(`A link can be opened between 1 and ${MAX_SHARE_LINK_USES.toLocaleString('en-US')} times.`);
    }
    let passcodeHash: string | null = null;
    if (input.passcode !== undefined) {
      const trimmedPasscode = input.passcode.trim();
      if (trimmedPasscode.length > 0) {
        if (trimmedPasscode.length > 128) {
          throw new Error('The passcode of a link has at most 128 characters.');
        }
        passcodeHash = hashPasscodeScrypt(trimmedPasscode);
      }
    }

    const id = `share_${randomUUID().slice(0, 12)}`;
    const token = `gvshare_${randomBytes(24).toString('base64url')}`;
    const tokenHash = sha256Hex(token);

    this.db.query(
      `INSERT INTO mod_share_links (
        id, token_hash, session_id, room_id, role, expires_at, max_uses, uses_count,
        passcode_hash, created_by, created_at, revoked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, NULL)`,
    ).run(
      id,
      tokenHash,
      sessionId,
      roomId ?? null,
      role,
      expiresAt,
      rawMaxUses,
      passcodeHash,
      createdBy,
      now,
    );

    return {
      link: {
        id,
        sessionId,
        ...(roomId !== undefined ? { roomId } : {}),
        role,
        expiresAt,
        maxUses: rawMaxUses,
        usesCount: 0,
        hasPasscode: passcodeHash !== null,
        createdBy,
        createdAt: now,
      },
      token,
    };
  }

  private checkRowEligibility(
    row: ShareLinkRow | null,
    presentedHash: string,
    passcode: string | undefined,
    now: number,
    isCounted = false,
  ): ShareLinkRejectReason | null {
    if (!row || !constantTimeEqualHex(presentedHash, row.token_hash)) {
      return 'not_found';
    }
    if (row.revoked_at !== null) {
      return 'revoked';
    }
    if (row.expires_at <= now) {
      return 'expired';
    }
    if (!isCounted && row.uses_count >= row.max_uses) {
      return 'exhausted';
    }
    if (row.passcode_hash !== null) {
      const candidate = passcode?.trim();
      if (!candidate) return 'passcode_required';
      if (!verifyPasscodeScrypt(candidate, row.passcode_hash)) {
        return 'invalid_passcode';
      }
    }
    return null;
  }

  verifyShareLink(token: string, passcode?: string): ShareLinkVerifyResult {
    const trimmed = token.trim();
    if (!trimmed) return { valid: false, reason: 'not_found' };
    const now = this.nowFn();
    const presentedHash = sha256Hex(trimmed);
    const row = this.db.query<ShareLinkRow, [string]>(
      `SELECT id, token_hash, session_id, room_id, role, expires_at, max_uses, uses_count,
              passcode_hash, created_by, created_at, revoked_at
       FROM mod_share_links
       WHERE token_hash = ?
       LIMIT 1`,
    ).get(presentedHash);
    const rejectReason = this.checkRowEligibility(row ?? null, presentedHash, passcode, now);
    if (rejectReason !== null || !row) {
      return { valid: false, reason: rejectReason ?? 'not_found' };
    }
    return { valid: true, link: mapShareLinkRow(row) };
  }

  redeemShareLink(input: {
    readonly token: string;
    readonly passcode?: string | undefined;
    /** Made by the browser, and the same when it asks again for want of an answer. Then the link counts as opened once. */
    readonly openingId?: string | undefined;
  }): ShareLinkRedeemResult {
    const trimmed = input.token.trim();
    if (!trimmed) return { ok: false, reason: 'not_found' };
    const presentedHash = sha256Hex(trimmed);

    return this.db.transaction((): ShareLinkRedeemResult => {
      const now = this.nowFn();
      const row = this.db.query<ShareLinkRow, [string]>(
        `SELECT id, token_hash, session_id, room_id, role, expires_at, max_uses, uses_count,
                passcode_hash, created_by, created_at, revoked_at
         FROM mod_share_links
         WHERE token_hash = ?
         LIMIT 1`,
      ).get(presentedHash);
      const opening = row && input.openingId ? sha256Hex(`${row.id} ${input.openingId}`) : undefined;
      const isCounted = opening !== undefined
        && this.db.query('SELECT 1 FROM mod_share_link_openings WHERE opening_hash = ?').get(opening) !== null;
      const rejectReason = this.checkRowEligibility(row ?? null, presentedHash, input.passcode, now, isCounted);
      if (rejectReason !== null || !row) {
        return { ok: false, reason: rejectReason ?? 'not_found' };
      }
      if (isCounted) return { ok: true, link: mapShareLinkRow(row) };

      const updated = this.db.query<ShareLinkRow, [string, number]>(
        `UPDATE mod_share_links
         SET uses_count = uses_count + 1
         WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND uses_count < max_uses
         RETURNING id, token_hash, session_id, room_id, role, expires_at, max_uses, uses_count,
                   passcode_hash, created_by, created_at, revoked_at`,
      ).get(row.id, now);
      if (!updated) {
        return { ok: false, reason: 'exhausted' };
      }
      if (opening !== undefined) {
        this.db.query('DELETE FROM mod_share_link_openings WHERE expires_at <= ?').run(now);
        this.db.query('INSERT INTO mod_share_link_openings (opening_hash, expires_at) VALUES (?, ?)').run(opening, updated.expires_at);
      }
      return { ok: true, link: mapShareLinkRow(updated) };
    })();
  }

  listShareLinks(options?: {
    readonly sessionId?: string | undefined;
    readonly roomId?: string | undefined;
    readonly includeRevoked?: boolean | undefined;
  }): ShareLinkRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];

    if (options?.sessionId?.trim()) {
      clauses.push('session_id = ?');
      params.push(options.sessionId.trim());
    }
    if (options?.roomId?.trim()) {
      clauses.push('room_id = ?');
      params.push(options.roomId.trim());
    }
    if (options?.includeRevoked !== true) {
      clauses.push('revoked_at IS NULL');
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.query<ShareLinkRow, string[]>(
      `SELECT id, token_hash, session_id, room_id, role, expires_at, max_uses, uses_count,
              passcode_hash, created_by, created_at, revoked_at
       FROM mod_share_links
       ${where}
       ORDER BY created_at DESC, rowid DESC`,
    ).all(...params);
    return rows.map(mapShareLinkRow);
  }

  revokeShareLink(id: string): boolean {
    const trimmed = id.trim();
    if (!trimmed) return false;
    return this.db.query(
      'UPDATE mod_share_links SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
    ).run(this.nowFn(), trimmed).changes > 0;
  }

  /** Lets the browser with this cookie in again after a restart. */
  keepSignIn(cookie: string, shareId: string, expiresAt: number): void {
    this.db.query('DELETE FROM mod_share_link_sign_ins WHERE expires_at <= ?').run(this.nowFn());
    this.db.query('INSERT INTO mod_share_link_sign_ins (cookie_hash, share_id, expires_at) VALUES (?, ?, ?)')
      .run(sha256Hex(cookie), shareId, expiresAt);
  }
}
