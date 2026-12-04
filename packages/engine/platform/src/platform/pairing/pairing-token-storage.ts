/**
 * pairing/pairing-token-storage.ts
 *
 * Disk snapshot validation, atomic durable persistence, cross-process owner
 * lock, last-seen flushing, and strict settings-authority custody for the
 * pairing token store.
 */
import { lstatSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { assertSynchronousJudgmentGuard, drainOwned } from '@goodvibes/judgment/decisions';
import {
  describeOwnerLock,
  reclaimDeadOwnerLock,
  recordOwnerLockHolder,
  removeOwnerLockDirectory,
  waitWhileLockIsBeingTaken,
} from '../config/durable-policy-epoch.js';
import type { NativeDataWriteOwner } from '../runtime/native-reader-compatibility.js';
import type { CredentialRefusal } from '../security/http-auth.js';
import { SettingsAuthorityUnavailableError, runSynchronousSettingsOperation } from '../security/settings-authority.js';
import { confirmFileDurable, readJsonFileOrQuarantine, writeJsonFileAtomic } from '../utils/atomic-json-store.js';
import { fileObservationIdentity } from '../utils/file-observation.js';
import { logger } from '../utils/logger.js';
import {
  ABSENT_FILE,
  LAST_SEEN_FLUSH_INTERVAL_MS,
  LOCAL_OWNER_ID_PATTERN,
  OWNER_LOCK_NAMESPACE_VERSION,
  PAIRING_ATTEMPT_ID_PATTERN,
  PAIRING_ID_PATTERN,
  UnsupportedNativeSourceBindingError,
  hashToken,
  isPairingMaker,
  isPairingTokenShape,
  type PairingOwnerLock,
  type PairingTokenSnapshot,
  type SettingsPairingAuthority,
  type SettingsPairingAuthorityRecord,
  type StoredPairingToken,
} from './pairing-token-types.js';

/**
 * Whether the pairing store at `filePath` records the shared operator token as
 * revoked, read without opening the store: no lock, no write, no directory. A
 * missing or unreadable file reads as not revoked; the daemon that owns the
 * store is still the authority on every request.
 */
export function readLegacySharedRevoked(filePath: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf-8'));
    return typeof parsed === 'object' && parsed !== null && (parsed as { legacyRevoked?: unknown }).legacyRevoked === true;
  } catch {
    return false;
  }
}

export function validateSnapshot(parsed: unknown): PairingTokenSnapshot {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('pairing token store is not a JSON object');
  }
  const snapshot = parsed as Partial<PairingTokenSnapshot>;
  if (Array.isArray(snapshot.continuations) && snapshot.continuations.some(grant => grant
    && Object.hasOwn(grant, 'sourceBindingVersion') && grant.sourceBindingVersion !== 2)) {
    throw new UnsupportedNativeSourceBindingError('Unsupported native source binding');
  }
  if (!Array.isArray(snapshot.tokens)) throw new Error('pairing token store is missing its tokens array');
  if (snapshot.legacyRevoked !== undefined && typeof snapshot.legacyRevoked !== 'boolean') {
    throw new Error('pairing token store has an invalid legacy revocation flag');
  }
  if (snapshot.localSharedHash !== undefined && (typeof snapshot.localSharedHash !== 'string' || !/^[0-9a-f]{64}$/.test(snapshot.localSharedHash))) {
    throw new Error('pairing token store has an invalid replacement shared token');
  }
  const ids = new Set<string>(), hashes = new Set<string>();
  for (const record of snapshot.tokens) {
    if (!record || typeof record !== 'object' || Array.isArray(record)
      || typeof record.id !== 'string' || !PAIRING_ID_PATTERN.test(record.id)
      || typeof record.tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(record.tokenHash)
      || typeof record.name !== 'string' || !record.name.trim()
      || typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)
      || (record.offeredUntil !== undefined && (typeof record.offeredUntil !== 'number' || !Number.isFinite(record.offeredUntil)))
      || (record.lastSeenAt !== undefined && (typeof record.lastSeenAt !== 'number' || !Number.isFinite(record.lastSeenAt)))
      || (record.mintedBy !== undefined && (typeof record.mintedBy !== 'string' || !PAIRING_ID_PATTERN.test(record.mintedBy)))
      || (record.attemptId !== undefined && (typeof record.attemptId !== 'string' || !PAIRING_ATTEMPT_ID_PATTERN.test(record.attemptId)))
      || (record.client !== undefined && record.client !== 'agent')
      || (record.origin !== undefined && record.origin !== 'owner-pairing')
      || (record.madeBy !== undefined && !isPairingMaker(record.madeBy))
      || (record.scopes !== undefined && (!Array.isArray(record.scopes) || record.scopes.some(scope => typeof scope !== 'string' || !scope)))
      || ids.has(record.id) || hashes.has(record.tokenHash)) {
      throw new Error('pairing token store has an invalid or duplicate record');
    }
    ids.add(record.id); hashes.add(record.tokenHash);
    const revision = record.nativeContinuationRevision;
    if (revision !== undefined && (!revision || typeof revision !== 'object' || Array.isArray(revision)
      || Object.keys(revision).length !== 3 || typeof revision.id !== 'string' || !/^[0-9a-f]{64}$/.test(revision.id)
      || typeof revision.tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(revision.tokenHash)
      || typeof revision.createdAt !== 'number' || !Number.isFinite(revision.createdAt))) {
      throw new Error('Invalid native credential incarnation');
    }
  }
  const local = snapshot.localOwner;
  if (local !== undefined && (!local || typeof local !== 'object' || Array.isArray(local)
    || typeof local.id !== 'string' || !LOCAL_OWNER_ID_PATTERN.test(local.id)
    || typeof local.tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(local.tokenHash) || hashes.has(local.tokenHash)
    || typeof local.createdAt !== 'number' || !Number.isFinite(local.createdAt)
    || (local.nativeContinuationRevision !== undefined && (!local.nativeContinuationRevision || typeof local.nativeContinuationRevision !== 'object'
      || typeof local.nativeContinuationRevision.id !== 'string' || !/^[0-9a-f]{64}$/.test(local.nativeContinuationRevision.id)
      || local.nativeContinuationRevision.tokenHash !== local.tokenHash || local.nativeContinuationRevision.createdAt !== local.createdAt)))) {
    throw new Error('pairing token store has an invalid local owner record');
  }
  // Published reader width; newly issued values are ordinary opaque IDs.
  const isStoredBinding = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  if (snapshot.revokedNativeSources !== undefined && (!Array.isArray(snapshot.revokedNativeSources)
    || snapshot.revokedNativeSources.some(value => !isStoredBinding(value))
    || new Set(snapshot.revokedNativeSources).size !== snapshot.revokedNativeSources.length)) {
    throw new Error('Invalid native source tombstones');
  }
  if (snapshot.continuations !== undefined) {
    if (!Array.isArray(snapshot.continuations)) throw new Error('Invalid native continuation grants');
    const grants = new Set<string>();
    for (const grant of snapshot.continuations) {
      if (!grant || Object.keys(grant).length !== (grant.sourceBindingVersion === 2 ? 14 : 13) || typeof grant.id !== 'string' || !/^continuation-[0-9a-f-]{36}$/.test(grant.id)
        || !isStoredBinding(grant.binding) || !isStoredBinding(grant.sourceBinding)
        || (grant.successorSourceBinding !== null && !isStoredBinding(grant.successorSourceBinding))
        || ((grant.consumption === null) !== (grant.successorSourceBinding === null)) || !isStoredBinding(grant.tokenRevision)
        || !isStoredBinding(grant.ownerRoot) || (grant.watchBinding !== null && !isStoredBinding(grant.watchBinding)) || typeof grant.tokenId !== 'string'
        || !Array.isArray(grant.scopes) || !grant.scopes.length || grant.scopes.some(scope => typeof scope !== 'string' || !scope)
        || new Set(grant.scopes).size !== grant.scopes.length || typeof grant.revoked !== 'boolean'
        || !Number.isFinite(grant.createdAt) || (grant.consumption !== null && !isStoredBinding(grant.consumption))
        || (grant.parent !== null && (!grant.parent || Object.keys(grant.parent).length !== 3 || typeof grant.parent.id !== 'string'
          || !isStoredBinding(grant.parent.binding) || !isStoredBinding(grant.parent.consumption)))
        || grants.has(grant.id)) {
        throw new Error('Invalid native continuation grant');
      }
      grants.add(grant.id);
    }
  }
  return {
    tokens: snapshot.tokens,
    legacyRevoked: snapshot.legacyRevoked === true,
    ...(snapshot.legacyRevoked === true && snapshot.localSharedHash !== undefined ? { localSharedHash: snapshot.localSharedHash } : {}),
    ...(local ? { localOwner: local } : {}),
    ...(snapshot.continuations ? { continuations: snapshot.continuations } : {}),
    ...(snapshot.revokedNativeSources ? { revokedNativeSources: snapshot.revokedNativeSources } : {}),
  };
}

/** The pairing file's identity now: ABSENT_FILE when missing, undefined when it cannot be stated. */
export function statPairingFileIdentity(filePath: string): string | undefined {
  try {
    return fileObservationIdentity(filePath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? ABSENT_FILE : undefined;
  }
}

export function loadPairingSnapshotWithQuarantine(filePath: string, onReadFault: () => void): PairingTokenSnapshot {
  // A corrupt file must not brick auth: start clean rather than throw. The
  // unreadable file is quarantined (moved aside with a receipt) instead of
  // being silently overwritten by the next flush, so the operator can see
  // which device tokens were lost and re-pair those devices.
  try {
    return (
      readJsonFileOrQuarantine<PairingTokenSnapshot>(filePath, {
        label: 'pairing/pairing-token-store',
        recovery: 'Every previously paired device must pair again; no device keeps access on a token this store can no longer verify.',
        validate: validateSnapshot,
      }) ?? { tokens: [] }
    );
  } catch {
    onReadFault();
    return { tokens: [] };
  }
}

/**
 * One owner lock for EVERY writer and the native launch boundary, including
 * other managers/processes. Acquisition never waits on the JS thread. No
 * age-based stealing: a suspended live owner is still an owner. A crash leaves
 * a fail-closed lock requiring explicit recovery, never guessed authority.
 */
export function acquirePairingOwnerLock(filePath: string, createBusyError: (detail?: string) => Error): PairingOwnerLock {
  mkdirSync(dirname(filePath), { recursive: true });
  // Initialize once, before any native request captures its target ancestry.
  // The permanent marker fences older mkdir-based writers without changing
  // the target directory's revision for every final publication lease.
  const markerPath = `${filePath}.owner-lock`;
  try { writeFileSync(markerPath, OWNER_LOCK_NAMESPACE_VERSION, { flag: 'wx', mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const marker = lstatSync(markerPath);
  if (!marker.isFile() || marker.isSymbolicLink() || marker.nlink !== 1 || (marker.mode & 0o077) !== 0
    || readFileSync(markerPath, 'utf8') !== OWNER_LOCK_NAMESPACE_VERSION) throw createBusyError();
  const namespacePath = join(dirname(filePath), '.pairing-owner-locks');
  try { mkdirSync(namespacePath, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const namespace = lstatSync(namespacePath);
  if (!namespace.isDirectory() || namespace.isSymbolicLink() || (namespace.mode & 0o077) !== 0) throw createBusyError();
  const lockPath = join(namespacePath, `${basename(filePath)}.lock`);
  for (let attempt = 0;; attempt++) {
    try { mkdirSync(lockPath); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // A lock left by a crash is reclaimed only when its recorded holder is proven dead.
      if (reclaimDeadOwnerLock(lockPath)) continue;
      // A holder still writing its record is taking the lock right now, not a crash leftover: wait for it.
      if (waitWhileLockIsBeingTaken(lockPath, attempt)) continue;
      throw createBusyError(describeOwnerLock(lockPath));
    }
  }
  const owned = lstatSync(lockPath);
  try { recordOwnerLockHolder(lockPath); }
  catch (error) { rmdirSync(lockPath); throw error; }
  const assertOwned = () => {
    let current;
    try { current = lstatSync(lockPath); } catch { throw createBusyError(); }
    const currentMarker = lstatSync(markerPath), currentNamespace = lstatSync(namespacePath);
    if (!current.isDirectory() || current.dev !== owned.dev || current.ino !== owned.ino
      || current.birthtimeMs !== owned.birthtimeMs || currentMarker.dev !== marker.dev || currentMarker.ino !== marker.ino
      || currentMarker.ctimeMs !== marker.ctimeMs || currentMarker.size !== marker.size
      || !currentMarker.isFile() || currentMarker.isSymbolicLink() || currentMarker.nlink !== 1 || (currentMarker.mode & 0o077) !== 0
      || readFileSync(markerPath, 'utf8') !== OWNER_LOCK_NAMESPACE_VERSION
      || !currentNamespace.isDirectory() || currentNamespace.isSymbolicLink()
      || (currentNamespace.mode & 0o077) !== 0
      || currentNamespace.dev !== namespace.dev || currentNamespace.ino !== namespace.ino) throw createBusyError();
  };
  return { assertOwned, release: () => { assertOwned(); removeOwnerLockDirectory(lockPath); } };
}

export function persistPairingSnapshotAtomic(
  filePath: string,
  snapshot: PairingTokenSnapshot,
  nativeDataWriter: NativeDataWriteOwner | undefined,
  lock: PairingOwnerLock,
): void {
  if (snapshot.continuations?.some(grant => grant.sourceBindingVersion === 2)) {
    try {
      assertSynchronousJudgmentGuard(
        () => nativeDataWriter?.declare('pairing-native-source-bindings-v2'),
        () => new Error('Native source binding declaration must be synchronous'),
      );
    } catch (error) {
      drainOwned(error);
      throw error;
    }
    lock.assertOwned();
  }
  writeJsonFileAtomic(filePath, snapshot, { mode: 0o600, trailingNewline: false, durable: true });
}

/**
 * In-memory last-seen timestamps that ride on the next write or flush on a timer.
 */
export class PairingLastSeenTracker {
  readonly #filePath: string;
  readonly #flushMutate: (apply: (snapshot: PairingTokenSnapshot) => boolean) => void;
  readonly #pending = new Map<string, number>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #failureLogged = false;

  constructor(filePath: string, flushMutate: (apply: (snapshot: PairingTokenSnapshot) => boolean) => void) {
    this.#filePath = filePath;
    this.#flushMutate = flushMutate;
  }

  get(id: string): number | undefined {
    return this.#pending.get(id);
  }

  clear(): void {
    this.#pending.clear();
  }

  /** Take in the last-seen times stamped since the last write; true when a record moved. */
  applyTo(snapshot: PairingTokenSnapshot): boolean {
    let moved = false;
    for (const record of snapshot.tokens) {
      const seen = this.#pending.get(record.id);
      if (seen !== undefined && (record.lastSeenAt ?? 0) < seen) {
        record.lastSeenAt = seen;
        moved = true;
      }
    }
    return moved;
  }

  stamp(record: StoredPairingToken, now: number): void {
    record.lastSeenAt = now;
    this.#pending.set(record.id, now);
    if (this.#timer !== undefined) return;
    this.#timer = setTimeout(() => { this.#timer = undefined; this.flush(); }, LAST_SEEN_FLUSH_INTERVAL_MS);
    this.#timer.unref?.();
  }

  flush(): void {
    if (this.#pending.size === 0) return;
    try {
      this.#flushMutate(current => this.applyTo(current));
      this.#pending.clear();
      this.#failureLogged = false;
    } catch (error) {
      if (!this.#failureLogged) {
        logger.warn('Pairing token last-seen update failed', { path: this.#filePath, error: String(error) });
        this.#failureLogged = true;
      }
      if (this.#timer === undefined) {
        this.#timer = setTimeout(() => { this.#timer = undefined; this.flush(); }, LAST_SEEN_FLUSH_INTERVAL_MS);
        this.#timer.unref?.();
      }
    }
  }
}

/**
 * Same-serving-owner evidence and fail-closed verification for settings authority.
 * Never reconstructs prior process history and never weakens ordinary/manual
 * authentication or native behavior.
 */
export class PairingSettingsAuthorityController {
  // A read fault, or a start that could not take the lock, is re-checked under
  // the owner lock at the next settings capture, so a transient cause recovers
  // without a restart. A failed owner write (a revoke that may not have landed)
  // or a lost owner lock stays a hold for this serving owner. An observed store
  // or legacy revocation never un-happens, and an unverified start never
  // certifies an absent store as fresh.
  private initializationVerified = false;
  private cleanInitialAbsence = false;
  private observedStore = false;
  private observedLegacyRevocation = false;
  private faultState: false | 'read' | 'owner' = false;
  private readonly authorities = new WeakMap<SettingsPairingAuthority, SettingsPairingAuthorityRecord>();
  readonly #filePath: string;
  readonly #acquireOwnerLock: () => PairingOwnerLock;

  constructor(filePath: string, acquireOwnerLock: () => PairingOwnerLock) {
    this.#filePath = filePath;
    this.#acquireOwnerLock = acquireOwnerLock;
  }

  /** True while settings authority is held by a read or owner-write fault. */
  get faulted(): boolean {
    return this.faultState !== false;
  }

  /** A failed owner write or a lost lock outranks a read fault; nothing downgrades it. */
  fault(kind: 'read' | 'owner'): void {
    if (this.faultState !== 'owner') this.faultState = kind;
  }

  markObservedStore(): void {
    this.observedStore = true;
  }

  observePublished(snapshot: PairingTokenSnapshot): void {
    if (snapshot.legacyRevoked === true) this.observedLegacyRevocation = true;
  }

  recordVerifiedInitialization(observed: PairingTokenSnapshot | null): void {
    this.cleanInitialAbsence = observed === null;
    this.initializationVerified = true;
  }

  /** Never quarantine or repair as a side effect of authenticating a request. */
  readPersisted(): PairingTokenSnapshot | null {
    try {
      const raw = readFileSync(this.#filePath, 'utf8');
      this.observedStore = true;
      const snapshot = validateSnapshot(JSON.parse(raw));
      if (snapshot.legacyRevoked === true) this.observedLegacyRevocation = true;
      return snapshot;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      // Something is there, even if unreadable: a later absence is not a clean one.
      this.observedStore = true;
      this.fault('read');
      throw error;
    }
  }

  /**
   * Read without fallback, repair, telemetry, or native-only substitution.
   * Called only under the owner lock. A read fault, or a start that could not
   * take the lock, is re-verified here: a valid, durably confirmed snapshot
   * clears it. An owner-write fault is never cleared here.
   */
  private readSettingsSnapshot(): PairingTokenSnapshot | null {
    if (this.faultState === 'owner') throw new SettingsAuthorityUnavailableError();
    const recovering = this.faultState !== false || !this.initializationVerified;
    const recovered = () => {
      if (recovering) logger.info('Pairing settings authority verified under the owner lock', { path: this.#filePath });
      this.initializationVerified = true;
      this.faultState = false;
    };
    try {
      const snapshot = this.readPersisted();
      if (snapshot === null) {
        // Only a start verified under the lock can certify a fresh absence.
        if (!this.initializationVerified || !this.cleanInitialAbsence || this.observedStore) throw new SettingsAuthorityUnavailableError();
        recovered();
        return null;
      }
      confirmFileDurable(this.#filePath);
      // The owner lock fences supported pairing writers. This re-read also
      // rejects a publication changed during durability confirmation.
      const confirmed = this.readPersisted();
      if (!confirmed || JSON.stringify(confirmed) !== JSON.stringify(snapshot)) throw new SettingsAuthorityUnavailableError();
      recovered();
      return confirmed;
    } catch {
      this.fault('read');
      throw new SettingsAuthorityUnavailableError();
    }
  }

  /**
   * Whether the shared token value hashing to `hash` may hold settings
   * authority in `snapshot`: never revoked (and no revocation was ever seen
   * here), or revoked and `hash` names its replacement.
   */
  private sharedSettingsAllowed(snapshot: PairingTokenSnapshot | null, hash: string): boolean {
    if (snapshot?.legacyRevoked === true) return snapshot.localSharedHash === hash;
    return !this.observedLegacyRevocation;
  }

  capture(
    input: { readonly kind: 'shared-token'; readonly token: string } | { readonly kind: 'pairing-token'; readonly token: string },
    refusalOf: (record: StoredPairingToken, now: number) => CredentialRefusal | null,
  ): SettingsPairingAuthority | null {
    if (input.kind === 'pairing-token' && !isPairingTokenShape(input.token)) return null;
    let lock: PairingOwnerLock | undefined;
    try {
      lock = this.#acquireOwnerLock();
      const snapshot = this.readSettingsSnapshot();
      let record: SettingsPairingAuthorityRecord;
      if (input.kind === 'shared-token') {
        const hash = hashToken(input.token.trim());
        if (!this.sharedSettingsAllowed(snapshot, hash)) return null;
        record = { kind: 'shared-token', hash };
      } else {
        if (!snapshot?.tokens.length) return null;
        const hash = hashToken(input.token.trim());
        const paired = snapshot.tokens.find(item => item.tokenHash === hash);
        if (!paired || refusalOf(paired, Date.now())) return null;
        record = { kind: 'pairing-token', hash, id: paired.id, createdAt: paired.createdAt };
      }
      lock.assertOwned();
      const handle = Object.freeze({ kind: record.kind }) as SettingsPairingAuthority;
      this.authorities.set(handle, record);
      return handle;
    } catch {
      return null;
    } finally {
      lock?.release();
    }
  }

  /**
   * One-use, synchronous current-auth boundary. The effect owner MUST call the
   * supplied check after its reentrant preparation and immediately before its
   * effect. No post-effect check may misreport an already committed operation.
   */
  withAuthority<T>(authority: SettingsPairingAuthority, operation: (assertCurrent: () => void) => T): T {
    const expected = this.authorities.get(authority);
    this.authorities.delete(authority);
    if (!expected) throw new SettingsAuthorityUnavailableError();
    const lock = this.#acquireOwnerLock();
    let active = true;
    let completed = false;
    try {
      const assertCurrent = () => {
        if (!active) throw new SettingsAuthorityUnavailableError();
        lock.assertOwned();
        const current = this.readSettingsSnapshot();
        if (expected.kind === 'shared-token') {
          if (expected.hash === undefined || !this.sharedSettingsAllowed(current, expected.hash)) {
            throw new SettingsAuthorityUnavailableError();
          }
        } else if (!current?.tokens.some(item => item.tokenHash === expected.hash
          && item.id === expected.id && item.createdAt === expected.createdAt)) {
          throw new SettingsAuthorityUnavailableError();
        }
      };
      assertCurrent();
      const result = runSynchronousSettingsOperation(operation, assertCurrent);
      completed = true;
      return result;
    } finally {
      active = false;
      try {
        lock.release();
      } catch (error) {
        this.fault('owner');
        // Cleanup cannot undo an effect or replace its truthful receipt with a
        // refusal. A leftover/lost lock and this owner fault block later work.
        if (!completed) throw error;
      }
    }
  }
}
