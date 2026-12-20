import { Database } from 'bun:sqlite';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { redactLocalText } from '@goodvibes/redaction';

/**
 * Pairing Authority Sync (versioned device & revocation snapshots with integrity digest &
 * monotonic revocation-wins CRDT merge), Companion Operator Tokens, and Native Continuation
 * Handoffs lifted from v3 `platform/pairing/{pairing-authority-sync,pairing-snapshot-store,companion-token,pairing-native-continuations}.ts`.
 */

export interface AuthorityDeviceEntry {
  readonly id: string;
  readonly name: string;
  readonly principalId: string;
  readonly scopes: readonly string[];
  readonly tokenHash?: string | undefined;
  readonly mintedBy?: string | undefined;
  readonly createdAt: number;
  readonly revokedAt?: number | undefined;
  readonly revokedReason?: string | undefined;
}

export interface AuthorityRevocationEntry {
  readonly deviceId: string;
  readonly revokedAt: number;
  readonly reason: string;
  readonly cascadeFrom?: string | undefined;
}

export interface AuthorityRelayCodeRevocationEntry {
  readonly id: string;
  readonly deviceId: string;
  readonly revokedAt: number;
}

export interface PairingAuthoritySnapshot {
  readonly version: 1;
  readonly authorityId: string;
  readonly revision: number;
  readonly updatedAt: number;
  readonly devices: readonly AuthorityDeviceEntry[];
  readonly revocations: readonly AuthorityRevocationEntry[];
  readonly relayCodeRevocations: readonly AuthorityRelayCodeRevocationEntry[];
  readonly digest: string;
  readonly signature?: string | undefined;
}

export interface PairingAuthoritySyncResult {
  readonly applied: boolean;
  readonly revision: number;
  readonly devicesMerged: number;
  readonly revocationsPropagated: readonly string[];
  readonly relayCodesRevoked: number;
}

export interface CompanionTokenRecord {
  readonly id: string;
  readonly peerId: string;
  readonly surface: string;
  readonly createdAt: number;
  readonly revokedAt?: number | undefined;
}

export interface NativeContinuationRecord {
  readonly id: string;
  readonly deviceId: string;
  readonly principalId: string;
  readonly targetSurface: string;
  readonly sessionId?: string | undefined;
  readonly scopes: readonly string[];
  readonly expiresAt: number;
  readonly createdAt: number;
}

export interface NativeContinuationRedemptionResult extends NativeContinuationRecord {
  readonly ok: true;
  readonly consumedAt: number;
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJsonStringify(item))).join(',')}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort(compareCodeUnits);
  const parts: string[] = [];
  for (const k of keys) {
    const v = rec[k];
    if (v === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${canonicalJsonStringify(v)}`);
  }
  return `{${parts.join(',')}}`;
}

const MAX_SAFE_AUTHORITY_REVISION = Number.MAX_SAFE_INTEGER - 1024;

function canonicalSnapshotPayload(body: Omit<PairingAuthoritySnapshot, 'digest' | 'signature'>): string {
  // Locale-independent, recursive key-sorted canonical JSON serialization so digest & HMAC are deterministic across nodes
  const canonical = canonicalJsonStringify({
    version: body.version,
    authorityId: body.authorityId,
    revision: body.revision,
    updatedAt: body.updatedAt,
    devices: [...body.devices].sort((a, b) => compareCodeUnits(a.id, b.id)),
    revocations: [...body.revocations].sort((a, b) => compareCodeUnits(a.deviceId, b.deviceId)),
    relayCodeRevocations: [...body.relayCodeRevocations].sort((a, b) => compareCodeUnits(a.id, b.id)),
  });
  return `goodvibes-pairing-authority-v1\n${canonical}`;
}

function computeSnapshotDigest(body: Omit<PairingAuthoritySnapshot, 'digest' | 'signature'>): string {
  return sha256Hex(canonicalSnapshotPayload(body));
}

function computeSnapshotSignature(
  body: Omit<PairingAuthoritySnapshot, 'digest' | 'signature'>,
  signingKey: Uint8Array | string,
): string {
  return createHmac('sha256', signingKey).update(canonicalSnapshotPayload(body)).digest('hex');
}

export function verifyAuthoritySnapshotDigest(
  snapshot: PairingAuthoritySnapshot,
  signingKey?: Uint8Array | string | undefined,
): boolean {
  if (
    snapshot.version !== 1
    || !Number.isSafeInteger(snapshot.revision)
    || snapshot.revision < 0
    || snapshot.revision > MAX_SAFE_AUTHORITY_REVISION
    || typeof snapshot.digest !== 'string'
    || snapshot.digest.length !== 64
  ) {
    return false;
  }
  const body: Omit<PairingAuthoritySnapshot, 'digest' | 'signature'> = {
    version: snapshot.version,
    authorityId: snapshot.authorityId,
    revision: snapshot.revision,
    updatedAt: snapshot.updatedAt,
    devices: snapshot.devices,
    revocations: snapshot.revocations,
    relayCodeRevocations: snapshot.relayCodeRevocations,
  };
  const expected = computeSnapshotDigest(body);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(snapshot.digest, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return false;
  }
  if (signingKey !== undefined) {
    if (typeof snapshot.signature !== 'string' || snapshot.signature.length !== 64) {
      return false;
    }
    const expectedSig = computeSnapshotSignature(body, signingKey);
    const sigA = Buffer.from(expectedSig, 'utf8');
    const sigB = Buffer.from(snapshot.signature, 'utf8');
    return sigA.length === sigB.length && timingSafeEqual(sigA, sigB);
  }
  return true;
}

/**
 * Versioned pairing authority snapshot & revocation-propagation coordinator.
 * Guarantees monotonic revocation-wins convergence across cluster / companion nodes.
 */
export class PairingAuthorityStore {
  private readonly revocationListeners = new Set<(event: { readonly deviceIds: readonly string[]; readonly principalIds: readonly string[] }) => void>();
  private readonly changeListeners = new Set<(revision: number) => void>();
  private readonly pairingInvalidationListeners = new Set<(event: { readonly codeIds: readonly string[]; readonly attemptIds: readonly string[]; readonly minterIds: readonly string[] }) => void>();

  constructor(
    private readonly db: Database,
    private readonly nowFn: () => number = () => Date.now(),
    private readonly getExtraSecrets?: (() => readonly string[]) | undefined,
    private readonly signingKey?: Uint8Array | string | undefined,
  ) {
    this.db.exec(`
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
    const existingId = this.db.query<{ value: string }, []>(
      "SELECT value FROM mod_pairing_authority_meta WHERE key = 'authority_id'",
    ).get();
    if (!existingId) {
      this.db.query(
        "INSERT OR IGNORE INTO mod_pairing_authority_meta (key, value) VALUES ('authority_id', ?)",
      ).run(`auth_${randomUUID().slice(0, 12)}`);
    }
    this.db.query(
      "INSERT OR IGNORE INTO mod_pairing_authority_meta (key, value) VALUES ('revision', '0')",
    ).run();
  }

  onRevoked(listener: (event: { readonly deviceIds: readonly string[]; readonly principalIds: readonly string[] }) => void): () => void {
    this.revocationListeners.add(listener);
    return () => { this.revocationListeners.delete(listener); };
  }

  onChange(listener: (revision: number) => void): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }

  onPairingCodesInvalidated(
    listener: (event: { readonly codeIds: readonly string[]; readonly attemptIds: readonly string[]; readonly minterIds: readonly string[] }) => void,
  ): () => void {
    this.pairingInvalidationListeners.add(listener);
    return () => { this.pairingInvalidationListeners.delete(listener); };
  }

  dispose(): void {
    this.revocationListeners.clear();
    this.changeListeners.clear();
    this.pairingInvalidationListeners.clear();
  }

  getAuthorityId(): string {
    return this.db.query<{ value: string }, []>(
      "SELECT value FROM mod_pairing_authority_meta WHERE key = 'authority_id'",
    ).get()?.value ?? 'auth_unknown';
  }

  getRevision(): number {
    const raw = this.db.query<{ value: string }, []>(
      "SELECT value FROM mod_pairing_authority_meta WHERE key = 'revision'",
    ).get()?.value;
    const parsed = raw ? Number.parseInt(raw, 10) : 0;
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  }

  bumpRevision(minRevision?: number): number {
    const current = this.getRevision();
    const next = Math.max(current + 1, minRevision ?? 0);
    this.db.query(
      "INSERT OR REPLACE INTO mod_pairing_authority_meta (key, value) VALUES ('revision', ?)",
    ).run(String(next));
    for (const cb of [...this.changeListeners]) {
      try { cb(next); } catch { /* observer never breaks mutation */ }
    }
    return next;
  }

  recordRevocation(deviceId: string, reason: string, cascadeFrom?: string): void {
    const now = this.nowFn();
    this.db.query(
      'INSERT OR IGNORE INTO mod_pairing_revocations (device_id, revoked_at, reason, cascade_from) VALUES (?, ?, ?, ?)',
    ).run(deviceId, now, redactLocalText(reason.trim(), this.getExtraSecrets?.()) || 'revoked', cascadeFrom ?? null);
  }

  notifyRevocations(deviceIds: readonly string[], principalIds: readonly string[]): void {
    if (deviceIds.length === 0) return;
    for (const cb of [...this.revocationListeners]) {
      try { cb({ deviceIds, principalIds }); } catch { /* observer never breaks revocation */ }
    }
  }

  exportSnapshot(options?: {
    readonly includeTokenHashes?: boolean | undefined;
    readonly signingKey?: Uint8Array | string | undefined;
  }): PairingAuthoritySnapshot {
    const includeHashes = options?.includeTokenHashes === true;
    const devRows = this.db.query<
      {
        id: string;
        name: string;
        principal_id: string;
        scopes_json: string;
        token_hash: string;
        minted_by: string | null;
        created_at: number;
        revoked_at: number | null;
      },
      []
    >('SELECT id, name, principal_id, scopes_json, token_hash, minted_by, created_at, revoked_at FROM mod_paired_devices ORDER BY id ASC').all();

    const revRows = this.db.query<
      { device_id: string; revoked_at: number; reason: string; cascade_from: string | null },
      []
    >('SELECT device_id, revoked_at, reason, cascade_from FROM mod_pairing_revocations ORDER BY device_id ASC').all();
    const revMap = new Map(revRows.map((r) => [r.device_id, r]));

    const devices: AuthorityDeviceEntry[] = devRows.map((r) => {
      const rev = revMap.get(r.id);
      return {
        id: r.id,
        name: r.name,
        principalId: r.principal_id,
        scopes: JSON.parse(r.scopes_json) as string[],
        ...(includeHashes ? { tokenHash: r.token_hash } : {}),
        ...(r.minted_by ? { mintedBy: r.minted_by } : {}),
        createdAt: r.created_at,
        ...(r.revoked_at !== null ? { revokedAt: r.revoked_at } : {}),
        ...(rev?.reason ? { revokedReason: rev.reason } : {}),
      };
    });

    // Ensure every revoked device appears in revocations even if revoked before tombstone table existed
    const revocationsMap = new Map<string, AuthorityRevocationEntry>();
    for (const r of revRows) {
      revocationsMap.set(r.device_id, {
        deviceId: r.device_id,
        revokedAt: r.revoked_at,
        reason: r.reason,
        ...(r.cascade_from ? { cascadeFrom: r.cascade_from } : {}),
      });
    }
    for (const d of devices) {
      if (d.revokedAt !== undefined && !revocationsMap.has(d.id)) {
        revocationsMap.set(d.id, {
          deviceId: d.id,
          revokedAt: d.revokedAt,
          reason: d.revokedReason ?? 'revoked',
        });
      }
    }
    const revocations = [...revocationsMap.values()].sort((a, b) => compareCodeUnits(a.deviceId, b.deviceId));

    const relayRevRows = this.db.query<
      { id: string; device_id: string; revoked_at: number },
      []
    >('SELECT id, device_id, revoked_at FROM mod_relay_codes WHERE revoked_at IS NOT NULL ORDER BY id ASC').all();
    const relayCodeRevocations: AuthorityRelayCodeRevocationEntry[] = relayRevRows.map((r) => ({
      id: r.id,
      deviceId: r.device_id,
      revokedAt: r.revoked_at,
    }));

    const body: Omit<PairingAuthoritySnapshot, 'digest' | 'signature'> = {
      version: 1,
      authorityId: this.getAuthorityId(),
      revision: this.getRevision(),
      updatedAt: this.nowFn(),
      devices,
      revocations,
      relayCodeRevocations,
    };
    const effectiveSigningKey = options?.signingKey ?? this.signingKey;
    return {
      ...body,
      digest: computeSnapshotDigest(body),
      ...(effectiveSigningKey !== undefined ? { signature: computeSnapshotSignature(body, effectiveSigningKey) } : {}),
    };
  }

  /**
   * Apply a pairing authority snapshot from another node / primary authority.
   * Security invariants:
   * - Verifies SHA-256 snapshot digest (and HMAC-SHA256 signature whenever a signingKey is configured)
   * - Monotonic revocation-wins merge: a locally or remotely revoked device is NEVER un-revoked
   * - Even stale revisions STILL propagate any new revocations they carry
   * - Propagated revocations cascade to child devices, push subscriptions, relay codes, step-up passkeys, and continuations
   */
  applySnapshot(
    snapshot: PairingAuthoritySnapshot,
    hooks?: {
      readonly onDeviceRevoked?: ((deviceId: string) => void) | undefined;
      readonly signingKey?: Uint8Array | string | undefined;
      readonly trustedAuthorityIds?: readonly string[] | undefined;
    },
  ): PairingAuthoritySyncResult {
    const effectiveSigningKey = hooks?.signingKey ?? this.signingKey;
    if (!verifyAuthoritySnapshotDigest(snapshot, effectiveSigningKey)) {
      throw new Error(
        effectiveSigningKey !== undefined
          ? 'Rejected pairing authority snapshot: integrity digest or cryptographic signature mismatch'
          : 'Rejected pairing authority snapshot: integrity digest mismatch',
      );
    }
    if (hooks?.trustedAuthorityIds && !hooks.trustedAuthorityIds.includes(snapshot.authorityId)) {
      throw new Error(`Rejected pairing authority snapshot from untrusted authority "${snapshot.authorityId}"`);
    }
    const localRev = this.getRevision();
    const isNewer = snapshot.revision > localRev;
    let devicesMerged = 0;
    const revocationsPropagated: string[] = [];
    const revokedPrincipals: string[] = [];
    const invalidatedPairingCodeIds: string[] = [];
    const invalidatedAttemptIds: string[] = [];
    const invalidatedMinterIds = new Set<string>();
    let relayCodesRevoked = 0;
    let tombstonesInserted = 0;

    // Collect all revocations from both `revocations` tombstones and `devices[].revokedAt`
    const incomingRevocations = new Map<string, AuthorityRevocationEntry>();
    for (const r of snapshot.revocations) {
      incomingRevocations.set(r.deviceId, r);
    }
    for (const d of snapshot.devices) {
      if (d.revokedAt !== undefined && !incomingRevocations.has(d.id)) {
        incomingRevocations.set(d.id, {
          deviceId: d.id,
          revokedAt: d.revokedAt,
          reason: d.revokedReason ?? 'synced-revocation',
        });
      }
    }

    const resultRevision = this.db.transaction(() => {
      // 1. Merge active devices ONLY when snapshot revision advances (and NEVER resurrect a revoked device!)
      if (isNewer) {
        for (const d of snapshot.devices) {
          const existing = this.db.query<{ id: string; revoked_at: number | null }, [string]>(
            'SELECT id, revoked_at FROM mod_paired_devices WHERE id = ?',
          ).get(d.id);
          const tombstone = this.db.query<{ device_id: string }, [string]>(
            'SELECT device_id FROM mod_pairing_revocations WHERE device_id = ?',
          ).get(d.id);
          const extraSecrets = this.getExtraSecrets?.();
          const cleanName = redactLocalText(d.name.trim(), extraSecrets) || 'Remote Device';
          const cleanPrincipal = redactLocalText(d.principalId.trim(), extraSecrets) || 'owner';
          if (existing) {
            if (existing.revoked_at === null && !tombstone && d.revokedAt === undefined) {
              this.db.query(
                'UPDATE mod_paired_devices SET name = ?, scopes_json = ? WHERE id = ? AND revoked_at IS NULL',
              ).run(cleanName, JSON.stringify(d.scopes), d.id);
              devicesMerged += 1;
            }
          } else if (d.tokenHash && !tombstone) {
            const effectiveRevokedAt = incomingRevocations.get(d.id)?.revokedAt ?? d.revokedAt ?? null;
            this.db.query(
              'INSERT INTO mod_paired_devices (id, name, principal_id, scopes_json, token_hash, revoked_at, created_at, minted_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            ).run(
              d.id,
              cleanName,
              cleanPrincipal,
              JSON.stringify(d.scopes),
              d.tokenHash,
              effectiveRevokedAt,
              d.createdAt,
              d.mintedBy ?? null,
            );
            devicesMerged += 1;
          }
        }
      }

      // 2. Always propagate revocations (monotonic revocation-wins!), ALWAYS running artifact cleanup
      // regardless of whether the device existed locally or was inserted pre-revoked in Step 1.
      for (const rev of incomingRevocations.values()) {
        const reason = redactLocalText(rev.reason.trim(), this.getExtraSecrets?.()) || 'synced-revocation';
        const tombstoneAdded = this.db.query(
          'INSERT OR IGNORE INTO mod_pairing_revocations (device_id, revoked_at, reason, cascade_from) VALUES (?, ?, ?, ?)',
        ).run(rev.deviceId, rev.revokedAt, reason, rev.cascadeFrom ?? null).changes;
        tombstonesInserted += tombstoneAdded;

        const row = this.db.query<{ principal_id: string; revoked_at: number | null }, [string]>(
          'SELECT principal_id, revoked_at FROM mod_paired_devices WHERE id = ?',
        ).get(rev.deviceId);
        let deviceRevoked = 0;
        if (row && row.revoked_at === null) {
          deviceRevoked = this.db.query(
            'UPDATE mod_paired_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
          ).run(rev.revokedAt, rev.deviceId).changes;
        }
        const pushDeleted = this.db.query('DELETE FROM mod_push_subscriptions WHERE device_id = ?').run(rev.deviceId).changes;
        const relayRevokedForDevice = this.db.query(
          'UPDATE mod_relay_codes SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL',
        ).run(rev.revokedAt, rev.deviceId).changes;
        relayCodesRevoked += relayRevokedForDevice;
        const continuationsDeleted = this.db.query(
          'DELETE FROM mod_native_continuations WHERE device_id = ? AND consumed_at IS NULL',
        ).run(rev.deviceId).changes;
        let offersDeleted = 0;
        try {
          offersDeleted = this.db.query('DELETE FROM mod_stepup_reg_offers WHERE principal_id = ?').run(rev.deviceId).changes;
        } catch { /* table may not exist in standalone authority tests */ }
        let passkeysRevoked = 0;
        if (rev.deviceId !== 'owner') {
          try {
            passkeysRevoked = this.db.query(
              'UPDATE mod_stepup_credentials SET revoked_at = ? WHERE (device_id = ? OR principal_id = ?) AND revoked_at IS NULL',
            ).run(rev.revokedAt, rev.deviceId, rev.deviceId).changes;
          } catch { /* table may not exist in standalone authority tests */ }
        }

        if (
          tombstoneAdded > 0
          || deviceRevoked > 0
          || pushDeleted > 0
          || relayRevokedForDevice > 0
          || continuationsDeleted > 0
          || offersDeleted > 0
          || passkeysRevoked > 0
        ) {
          revocationsPropagated.push(rev.deviceId);
          if (row?.principal_id) {
            revokedPrincipals.push(row.principal_id);
          }
        }
      }

      // 2b. Full multi-level BFS cascade revocation over `minted_by` starting from EVERY known revoked device
      // (both incoming revocations AND already-revoked local devices/tombstones, catching newly merged children
      // whose parent was already revoked locally!).
      const seedParents = new Map<string, number>();
      for (const rev of incomingRevocations.values()) {
        seedParents.set(rev.deviceId, rev.revokedAt);
      }
      const allLocalTombstones = this.db.query<{ device_id: string; revoked_at: number }, []>(
        'SELECT device_id, revoked_at FROM mod_pairing_revocations',
      ).all();
      for (const r of allLocalTombstones) {
        if (!seedParents.has(r.device_id)) seedParents.set(r.device_id, r.revoked_at);
      }
      const allLocalRevokedDevs = this.db.query<{ id: string; revoked_at: number }, []>(
        'SELECT id, revoked_at FROM mod_paired_devices WHERE revoked_at IS NOT NULL',
      ).all();
      for (const d of allLocalRevokedDevs) {
        if (!seedParents.has(d.id)) seedParents.set(d.id, d.revoked_at);
      }

      const cascadeQueue: Array<{ readonly parentId: string; readonly revokedAt: number }> = [
        ...[...seedParents.entries()].map(([parentId, revokedAt]) => ({ parentId, revokedAt })),
      ];
      const visitedParents = new Set<string>();
      while (cascadeQueue.length > 0) {
        const { parentId, revokedAt } = cascadeQueue.shift()!;
        if (visitedParents.has(parentId)) continue;
        visitedParents.add(parentId);
        const children = this.db.query<{ id: string; principal_id: string }, [string]>(
          'SELECT id, principal_id FROM mod_paired_devices WHERE minted_by = ? AND revoked_at IS NULL',
        ).all(parentId);
        for (const ch of children) {
          this.db.query(
            'INSERT OR IGNORE INTO mod_pairing_revocations (device_id, revoked_at, reason, cascade_from) VALUES (?, ?, ?, ?)',
          ).run(ch.id, revokedAt, 'cascade-revoked', parentId);
          this.db.query(
            'UPDATE mod_paired_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
          ).run(revokedAt, ch.id);
          this.db.query('DELETE FROM mod_push_subscriptions WHERE device_id = ?').run(ch.id);
          relayCodesRevoked += this.db.query(
            'UPDATE mod_relay_codes SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL',
          ).run(revokedAt, ch.id).changes;
          this.db.query(
            'DELETE FROM mod_native_continuations WHERE device_id = ? AND consumed_at IS NULL',
          ).run(ch.id);
          try {
            this.db.query('DELETE FROM mod_stepup_reg_offers WHERE principal_id = ?').run(ch.id);
          } catch { /* table may not exist in standalone authority tests */ }
          if (ch.id !== 'owner') {
            try {
              this.db.query(
                'UPDATE mod_stepup_credentials SET revoked_at = ? WHERE (device_id = ? OR principal_id = ?) AND revoked_at IS NULL',
              ).run(revokedAt, ch.id, ch.id);
            } catch { /* table may not exist in standalone authority tests */ }
          }
          revocationsPropagated.push(ch.id);
          revokedPrincipals.push(ch.principal_id);
          cascadeQueue.push({ parentId: ch.id, revokedAt });
        }
      }

      // 2c. Invalidate all unconsumed `mod_pairing_codes` minted by any revoked device (or tombstone)
      // and revoke any `pair_...` relay codes bound to those invalidated pairing codes.
      for (const revokedMinterId of visitedParents) {
        const revokedAt = seedParents.get(revokedMinterId) ?? this.nowFn();
        const pendingCodes = this.db.query<{ id: string; attempt_id: string | null }, [string]>(
          'SELECT id, attempt_id FROM mod_pairing_codes WHERE minted_by = ? AND consumed_at IS NULL',
        ).all(revokedMinterId);
        if (pendingCodes.length > 0) {
          this.db.query(
            'UPDATE mod_pairing_codes SET consumed_at = ? WHERE minted_by = ? AND consumed_at IS NULL',
          ).run(revokedAt, revokedMinterId);
          invalidatedMinterIds.add(revokedMinterId);
          for (const pc of pendingCodes) {
            invalidatedPairingCodeIds.push(pc.id);
            if (pc.attempt_id) invalidatedAttemptIds.push(pc.attempt_id);
            relayCodesRevoked += this.db.query(
              'UPDATE mod_relay_codes SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL',
            ).run(revokedAt, pc.id).changes;
          }
        }
      }
      for (const rev of incomingRevocations.values()) {
        invalidatedMinterIds.add(rev.deviceId);
      }

      // 3. Propagate explicit relay code revocations
      for (const rc of snapshot.relayCodeRevocations) {
        relayCodesRevoked += this.db.query(
          'UPDATE mod_relay_codes SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
        ).run(rc.revokedAt, rc.id).changes;
      }

      const changed = isNewer
        || revocationsPropagated.length > 0
        || relayCodesRevoked > 0
        || invalidatedPairingCodeIds.length > 0
        || tombstonesInserted > 0;
      if (changed) {
        return this.bumpRevision(snapshot.revision);
      }
      return localRev;
    })();

    for (const devId of revocationsPropagated) {
      try {
        hooks?.onDeviceRevoked?.(devId);
      } catch {
        /* observer never breaks sync or invalidation listeners */
      }
    }
    if (invalidatedPairingCodeIds.length > 0 || invalidatedMinterIds.size > 0) {
      const event = {
        codeIds: invalidatedPairingCodeIds,
        attemptIds: invalidatedAttemptIds,
        minterIds: [...invalidatedMinterIds],
      };
      for (const cb of [...this.pairingInvalidationListeners]) {
        try { cb(event); } catch { /* observer never breaks sync */ }
      }
    }
    if (revocationsPropagated.length > 0) {
      this.notifyRevocations(revocationsPropagated, [...new Set(revokedPrincipals)]);
    }

    return {
      applied: isNewer
        || revocationsPropagated.length > 0
        || relayCodesRevoked > 0
        || invalidatedPairingCodeIds.length > 0
        || tombstonesInserted > 0,
      revision: resultRevision,
      devicesMerged,
      revocationsPropagated,
      relayCodesRevoked,
    };
  }
}

/**
 * Companion operator token manager (`gv_...`) lifted from v3 `platform/pairing/companion-token.ts`.
 * Stores ONLY SHA-256 hashes, supports atomic rotation & revocation, and verifies in constant time.
 */
export class CompanionTokenManager {
  private readonly revokeListeners = new Set<
    (event: { readonly id: string; readonly deviceId: string; readonly reason: 'revoked' | 'rotated' }) => void
  >();

  constructor(
    private readonly db: Database,
    private readonly nowFn: () => number = () => Date.now(),
    private readonly getExtraSecrets?: (() => readonly string[]) | undefined,
  ) {
    this.db.exec(`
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
    const extraSecrets = this.getExtraSecrets?.();
    const surface = redactLocalText(input.surface.trim(), extraSecrets) || 'companion';
    const rawPeerId = input.peerId?.trim();
    const peerId = (rawPeerId ? redactLocalText(rawPeerId, extraSecrets) : '') || randomBytes(12).toString('hex');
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
        throw new Error(`Active companion token not found: ${id}`);
      }
      const updated = this.db.query(
        'UPDATE mod_companion_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
      ).run(this.nowFn(), id);
      if (updated.changes !== 1) {
        throw new Error(`Active companion token not found: ${id}`);
      }
      return this.mint({ surface: existing.surface, peerId: existing.peer_id });
    })();
    this.notifyRevoked(id, 'rotated');
    return minted;
  }

  revoke(id: string): boolean {
    const revoked = this.db.query('UPDATE mod_companion_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(this.nowFn(), id).changes > 0;
    if (revoked) {
      this.notifyRevoked(id, 'revoked');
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

/**
 * Narrow an existing scope list against a caller's effective scope set without ever widening
 * `'*'` beyond `{ 'session:read', 'session:write', '*' }`.
 */
function intersectScopesWithEffectiveSet(
  candidateScopes: readonly string[],
  effectiveAllowed: ReadonlySet<string>,
): readonly string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const add = (scope: string): void => {
    if (!seen.has(scope)) {
      seen.add(scope);
      result.push(scope);
    }
  };
  for (const raw of candidateScopes) {
    const scope = raw.trim();
    if (!scope) continue;
    if (effectiveAllowed.has(scope)) {
      add(scope);
    } else if (scope === '*') {
      // If parent held '*' and caller narrowed to concrete session scopes (e.g. ['session:read']),
      // preserve only the caller-permitted concrete subset rather than dropping to empty.
      for (const implied of WILDCARD_IMPLIED_SCOPES) {
        if (effectiveAllowed.has(implied)) {
          add(implied);
        }
      }
    }
  }
  return result;
}

/**
 * Native Continuation Handoff store lifted from v3 `platform/pairing/pairing-native-continuations.ts`.
 * Mints short-lived, single-use, scope-narrowed continuation tokens (`gvcont_...`) bound to a
 * paired device or local owner, automatically invalidated when the parent device is revoked.
 */
export class NativeContinuationStore {
  constructor(
    private readonly db: Database,
    private readonly nowFn: () => number = () => Date.now(),
    private readonly getExtraSecrets?: (() => readonly string[]) | undefined,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_native_continuations (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        device_id TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        target_surface TEXT NOT NULL,
        session_id TEXT,
        scopes_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_native_cont_device ON mod_native_continuations(device_id);
    `);
  }

  mint(input: {
    readonly deviceId: string;
    readonly principalId: string;
    readonly targetSurface: string;
    readonly sessionId?: string | undefined;
    readonly scopes?: readonly string[] | undefined;
    readonly ttlMs?: number | undefined;
    readonly isOwnerCaller?: boolean | undefined;
    readonly callerScopes?: readonly string[] | undefined;
    readonly maxExpiresAt?: number | undefined;
  }): { readonly record: NativeContinuationRecord; readonly continuationToken: string } {
    const deviceId = input.deviceId.trim();
    const extraSecrets = this.getExtraSecrets?.();
    const targetSurface = redactLocalText(input.targetSurface.trim(), extraSecrets) || 'desktop';
    let allowedScopes: readonly string[];
    let principalId = redactLocalText(input.principalId.trim(), extraSecrets);
    if (deviceId !== 'local-owner') {
      const dev = this.db.query<{ principal_id: string; scopes_json: string; revoked_at: number | null }, [string]>(
        'SELECT principal_id, scopes_json, revoked_at FROM mod_paired_devices WHERE id = ?',
      ).get(deviceId);
      if (!dev || dev.revoked_at !== null) {
        throw new Error(`Active paired device not found for continuation: ${deviceId}`);
      }
      principalId = dev.principal_id;
      const parentScopes = [...new Set((JSON.parse(dev.scopes_json) as string[]).map((s) => s.trim()).filter(Boolean))];
      const effectiveParentScopes = expandEffectiveScopeSet(parentScopes);
      if (input.scopes && input.scopes.length > 0) {
        // Strict scope narrowing: continuation can NEVER exceed parent device's effective scopes.
        // Wildcard '*' only permits 'session:read', 'session:write', and '*' — never elevated scopes.
        const requested = [...new Set(input.scopes.map((s) => s.trim()).filter(Boolean))];
        const disallowed = requested.filter((s) => !effectiveParentScopes.has(s));
        if (disallowed.length > 0) {
          throw new Error(`Continuation scopes exceed parent device scopes: ${disallowed.join(', ')}`);
        }
        allowedScopes = requested;
      } else {
        allowedScopes = parentScopes;
      }
    } else {
      if (input.isOwnerCaller === false) {
        throw new Error('Forbidden: only the local owner may mint local-owner continuation tokens');
      }
      allowedScopes = input.scopes && input.scopes.length > 0
        ? [...new Set(input.scopes.map((s) => s.trim()).filter(Boolean))]
        : ['session:read', 'session:write'];
    }
    if (input.callerScopes !== undefined) {
      const effectiveCallerScopes = expandEffectiveScopeSet(input.callerScopes);
      if (input.scopes && input.scopes.length > 0) {
        const disallowed = allowedScopes.filter((s) => !effectiveCallerScopes.has(s));
        if (disallowed.length > 0) {
          throw new Error(`Continuation scopes exceed caller scopes: ${disallowed.join(', ')}`);
        }
      } else {
        allowedScopes = intersectScopesWithEffectiveSet(allowedScopes, effectiveCallerScopes);
      }
    }
    if (!principalId) throw new Error('principalId cannot be empty');
    if (allowedScopes.length === 0) throw new Error('Continuation must specify at least one scope');

    const now = this.nowFn();
    const ttlMs = Math.max(15_000, Math.min(300_000, Math.floor(input.ttlMs ?? 120_000)));
    let expiresAt = now + ttlMs;
    if (input.maxExpiresAt !== undefined) {
      expiresAt = Math.min(expiresAt, Math.floor(input.maxExpiresAt));
      if (expiresAt <= now) {
        throw new Error('Continuation token cannot extend past caller credential expiry');
      }
    }
    const id = `cont_${randomUUID().slice(0, 10)}`;
    const continuationToken = `gvcont_${randomBytes(24).toString('base64url')}`;
    const sessionId = input.sessionId?.trim();

    this.db.query(
      'INSERT INTO mod_native_continuations (id, token_hash, device_id, principal_id, target_surface, session_id, scopes_json, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)',
    ).run(id, sha256Hex(continuationToken), deviceId, principalId, targetSurface, sessionId ?? null, JSON.stringify(allowedScopes), expiresAt, now);

    return {
      record: {
        id,
        deviceId,
        principalId,
        targetSurface,
        ...(sessionId ? { sessionId } : {}),
        scopes: allowedScopes,
        expiresAt,
        createdAt: now,
      },
      continuationToken,
    };
  }

  redeem(continuationToken: string): NativeContinuationRedemptionResult {
    const trimmed = continuationToken.trim();
    if (!trimmed.startsWith('gvcont_')) {
      throw new Error('Invalid continuation token format');
    }
    const now = this.nowFn();
    const tokenHash = sha256Hex(trimmed);
    return this.db.transaction(() => {
      const row = this.db.query<
        {
          id: string;
          device_id: string;
          principal_id: string;
          target_surface: string;
          session_id: string | null;
          scopes_json: string;
          expires_at: number;
          created_at: number;
        },
        [number, string, number]
      >(
        'UPDATE mod_native_continuations SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL AND expires_at > ? RETURNING id, device_id, principal_id, target_surface, session_id, scopes_json, expires_at, created_at',
      ).get(now, tokenHash, now);
      if (!row) {
        throw new Error('Continuation token is invalid, expired, or already used');
      }
      if (row.device_id !== 'local-owner') {
        const dev = this.db.query<{ revoked_at: number | null }, [string]>(
          'SELECT revoked_at FROM mod_paired_devices WHERE id = ?',
        ).get(row.device_id);
        if (!dev || dev.revoked_at !== null) {
          throw new Error('Parent paired device has been revoked; continuation denied');
        }
      }
      return {
        ok: true as const,
        id: row.id,
        deviceId: row.device_id,
        principalId: row.principal_id,
        targetSurface: row.target_surface,
        ...(row.session_id ? { sessionId: row.session_id } : {}),
        scopes: JSON.parse(row.scopes_json) as string[],
        expiresAt: row.expires_at,
        consumedAt: now,
        createdAt: row.created_at,
      };
    })();
  }

  revokeByDevice(deviceId: string): number {
    return this.db.query('DELETE FROM mod_native_continuations WHERE device_id = ? AND consumed_at IS NULL')
      .run(deviceId).changes;
  }
}

export const MOD_REMOTE_ACCESS_OWNED_TABLES = [
  'mod_pairing_codes',
  'mod_paired_devices',
  'mod_push_subscriptions',
  'mod_vapid_keys',
  'mod_pairing_authority_meta',
  'mod_pairing_revocations',
  'mod_companion_tokens',
  'mod_native_continuations',
  'mod_relay_codes',
  'mod_stepup_credentials',
  'mod_stepup_reg_offers',
  'mod_share_links',
] as const;
