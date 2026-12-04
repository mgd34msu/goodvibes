/**
 * pairing/pairing-snapshot-store.ts
 *
 * Stateful snapshot cache, file-identity observation, atomic mutation engine,
 * revision tracking, and change/revocation listener dispatch for the pairing
 * token store.
 */
import type { NativeDataWriteOwner } from '../runtime/native-reader-compatibility.js';
import { AtomicWriteDurabilityError, confirmFileDurable } from '../utils/atomic-json-store.js';
import { logger } from '../utils/logger.js';
import { revisionSource, type RevisionSource } from '../utils/revision.js';
import {
  PairingLastSeenTracker,
  PairingSettingsAuthorityController,
  acquirePairingOwnerLock,
  loadPairingSnapshotWithQuarantine,
  persistPairingSnapshotAtomic,
  statPairingFileIdentity,
} from './pairing-token-storage.js';
import {
  ABSENT_FILE,
  UnsupportedNativeSourceBindingError,
  authorityText,
  dropExpiredOffers,
  pruneUnpresentableContinuations,
  revokedPrincipals,
  type PairingOwnerLock,
  type PairingTokenSnapshot,
  type StoredPairingToken,
} from './pairing-token-types.js';

export interface PairingSnapshotStoreOptions {
  readonly filePath: string;
  readonly nativeDataWriter: NativeDataWriteOwner | undefined;
  readonly createBusyError: (detail?: string) => Error;
}

export class PairingSnapshotStore {
  readonly filePath: string;
  readonly settingsAuthority: PairingSettingsAuthorityController;
  readonly lastSeen: PairingLastSeenTracker;
  snapshot: PairingTokenSnapshot = { tokens: [] };
  /** Live hash -> identity index, paired with fresh disk proof for native auth. */
  index = new Map<string, StoredPairingToken>();
  /**
   * Any failed write blocks native admission. A failed owner write (revoke,
   * mint, rename, native grants) or an unconfirmed native read clears only on
   * a later successful owner mutation; a failed last-seen stamp, which changes
   * no authority, also clears on the next stamp that writes durably.
   */
  nativePersistenceFailed: false | 'owner' | 'last-seen' = false;
  /** Moves when the published pairings, grants or legacy revocation change, by this process or another one it read. */
  #authorityRevision = 0;
  #publishedAuthority = '';
  readonly #revisionSource = revisionSource('device pairings', () => this.#authorityRevision);
  /** The file identity the published snapshot was read from or written as; undefined forces the next read. */
  #observedIdentity: string | undefined;
  /** The last read of a changed file failed: pairing tokens do not authenticate until a read succeeds. */
  #readFaulted = false;
  /** The file identity native authority last confirmed durable; native reads confirm a new identity once. */
  #durableIdentity: string | undefined;
  readonly revocationListeners = new Set<(principalIds: readonly string[]) => void>();
  readonly #changeListeners = new Set<() => void>();
  readonly #nativeDataWriter: NativeDataWriteOwner | undefined;
  readonly #createBusyError: (detail?: string) => Error;
  #onPublishLiveIds: ((liveIds: ReadonlySet<string>) => void) | undefined;

  constructor(options: PairingSnapshotStoreOptions) {
    this.filePath = options.filePath;
    this.#nativeDataWriter = options.nativeDataWriter;
    this.#createBusyError = options.createBusyError;
    this.settingsAuthority = new PairingSettingsAuthorityController(options.filePath, () => this.acquireOwnerLock());
    this.lastSeen = new PairingLastSeenTracker(options.filePath, (apply) => {
      this.mutate(current => ({ value: undefined, changed: apply(current) }), false);
    });
  }

  get revisionSource(): RevisionSource {
    return this.#revisionSource;
  }

  setPublishListener(listener: (liveIds: ReadonlySet<string>) => void): void {
    this.#onPublishLiveIds = listener;
  }

  onRevoked(listener: (principalIds: readonly string[]) => void): () => void {
    this.revocationListeners.add(listener);
    return () => { this.revocationListeners.delete(listener); };
  }

  onChange(listener: () => void): () => void {
    this.#changeListeners.add(listener);
    return () => { this.#changeListeners.delete(listener); };
  }

  /** Load the initial snapshot under the owner lock (with read-only startup fallback). */
  initialize(): void {
    let lock: PairingOwnerLock | undefined;
    try {
      lock = this.acquireOwnerLock();
      // Use the strict observed snapshot itself. A second recovery-capable read
      // could observe different bytes and manufacture fresh absence after recovery.
      try {
        const observed = this.settingsAuthority.readPersisted();
        this.settingsAuthority.recordVerifiedInitialization(observed);
        this.snapshot = observed ?? { tokens: [] };
      } catch (error) {
        this.settingsAuthority.fault('read');
        // Retain ordinary recovery, with the observed strict failure recorded.
        if (!(error instanceof UnsupportedNativeSourceBindingError)) {
          this.snapshot = loadPairingSnapshotWithQuarantine(this.filePath, () => this.settingsAuthority.fault('read'));
        }
      }
    } catch {
      // A live owner may be launching, or this process may lack write access.
      // Reading a complete file is safe; quarantining/repairing it without
      // ownership is not. Ordinary auth retains its read-only startup behavior.
      // Settings authority stays unverified until a capture verifies it under the lock.
      try { this.snapshot = this.settingsAuthority.readPersisted() ?? { tokens: [] }; } catch { /* fail closed */ }
    } finally {
      lock?.release();
    }
    this.reindex();
    this.#publishedAuthority = authorityText(this.snapshot);
  }

  acquireOwnerLock(): PairingOwnerLock {
    return acquirePairingOwnerLock(this.filePath, this.#createBusyError);
  }

  markNativeOwnerPersistenceFailed(): void {
    this.nativePersistenceFailed = 'owner';
    this.settingsAuthority.fault('owner');
  }

  /**
   * One lstat on the request path. The file is read and published again only
   * when its identity (inode, size, times) moved since this owner last read or
   * wrote it, so another process's mint or revoke is still taken in on the
   * next request. False while the last read failed: pairing tokens then fail
   * closed until a read succeeds.
   */
  refreshIfChanged(): boolean {
    const identity = statPairingFileIdentity(this.filePath);
    if (identity !== undefined && identity === this.#observedIdentity) return !this.#readFaulted;
    try {
      const snapshot = this.settingsAuthority.readPersisted();
      // A missing file holds no pairings; a legacy revocation already seen stays
      // revoked, and the replacement this machine's apps hold stays theirs.
      const seen = this.snapshot;
      this.publish(snapshot ?? {
        tokens: [],
        ...(seen.legacyRevoked === true ? {
          legacyRevoked: true,
          ...(seen.localSharedHash !== undefined ? { localSharedHash: seen.localSharedHash } : {}),
        } : {}),
      });
      this.#readFaulted = false;
      this.#observedIdentity = identity;
    } catch {
      this.#readFaulted = true;
      this.#observedIdentity = undefined;
    }
    return !this.#readFaulted;
  }

  /**
   * Native authority reads the published snapshot once the file it came from
   * is known durable: one `lstat` per check (the file is read again only when
   * its identity moved), and one durability confirmation per new identity.
   * Last-seen and labels are not authority generations. A failed confirmation
   * never grants authority.
   */
  nativeSnapshotCurrent(): boolean {
    if (!this.refreshIfChanged()) return false;
    const identity = this.#observedIdentity;
    if (identity === undefined || identity === ABSENT_FILE) return false;
    if (identity === this.#durableIdentity) return true;
    try {
      // A fresh manager cannot treat post-rename, unconfirmed bytes as durable
      // authority. Confirmation also makes recovery after restart explicit.
      confirmFileDurable(this.filePath);
    } catch (error) {
      if (error instanceof AtomicWriteDurabilityError) this.nativePersistenceFailed = 'owner';
      this.settingsAuthority.fault('read');
      return false;
    }
    // Replaced while it was confirmed: the next check reads the new file.
    if (statPairingFileIdentity(this.filePath) !== identity) return false;
    this.#durableIdentity = identity;
    return true;
  }

  /** Reload under ownership, persist, THEN expose a successful mutation. */
  mutate<T>(
    operation: (snapshot: PairingTokenSnapshot) => { readonly value: T; readonly changed: boolean },
    nativeRecovery = true,
    /**
     * True when the operation only ADDED authority (a new pairing replacing nothing). A write that
     * fails then cannot have left a revocation unrecorded, so the settings fault is the re-verifiable
     * kind: the next capture re-reads the disk under the lock. A revoke, rename or grant that fails
     * to persist keeps the strict hold until restart.
     */
    additiveOnly: () => boolean = () => false,
  ): T {
    const lock = this.acquireOwnerLock();
    let durable = false;
    try {
      const persisted = this.settingsAuthority.readPersisted();
      const snapshot = persisted ?? { tokens: [] };
      const result = operation(snapshot);
      // Rides on a write that is happening anyway; a read never rewrites the file.
      if (result.changed) {
        pruneUnpresentableContinuations(snapshot);
        dropExpiredOffers(snapshot, Date.now());
        this.lastSeen.applyTo(snapshot);
      }
      try {
        lock.assertOwned();
        if (result.changed) {
          persistPairingSnapshotAtomic(this.filePath, snapshot, this.#nativeDataWriter, lock);
          this.settingsAuthority.markObservedStore();
          this.lastSeen.clear();
          durable = true;
        } else if (nativeRecovery && persisted !== null) {
          // Retrying an indeterminate revoke can find the record already absent.
          // Readable bytes alone do not clear uncertainty; confirm the full
          // publication even when the retry has no new bytes to write.
          confirmFileDurable(this.filePath);
          durable = true;
        }
      } catch (error) {
        this.nativePersistenceFailed = nativeRecovery || this.nativePersistenceFailed === 'owner' ? 'owner' : 'last-seen';
        // A last-seen stamp changes no authority, so its failure is re-verifiable like an additive write.
        this.settingsAuthority.fault(additiveOnly() || !nativeRecovery ? 'read' : 'owner');
        throw error;
      }
      if (nativeRecovery ? result.changed || persisted !== null : result.changed && this.nativePersistenceFailed === 'last-seen') {
        this.nativePersistenceFailed = false;
      }
      lock.assertOwned();
      // Read or written under the owner lock, so this is the identity of what is published.
      this.#observedIdentity = statPairingFileIdentity(this.filePath);
      if (durable) this.#durableIdentity = this.#observedIdentity;
      this.#readFaulted = false;
      this.publish(snapshot);
      return result.value;
    } finally {
      lock.release();
    }
  }

  private reindex(): void {
    this.index = new Map(this.snapshot.tokens.map((t) => [t.tokenHash, t]));
  }

  private publish(snapshot: PairingTokenSnapshot): void {
    const authority = authorityText(snapshot);
    const moved = authority !== this.#publishedAuthority;
    const revoked = moved && this.revocationListeners.size > 0 ? revokedPrincipals(this.snapshot, snapshot) : [];
    if (moved) {
      this.#publishedAuthority = authority;
      this.#authorityRevision++;
    }
    this.snapshot = snapshot;
    this.settingsAuthority.observePublished(snapshot);
    this.reindex();
    this.#onPublishLiveIds?.(new Set(snapshot.tokens.map(token => token.id)));
    // Deferred: publish runs inside a write that still holds the owner lock.
    if (moved && this.#changeListeners.size > 0) {
      const listeners = [...this.#changeListeners];
      queueMicrotask(() => {
        for (const listener of listeners) {
          try { listener(); }
          catch (error) { logger.warn('Pairing change listener failed', { error: String(error) }); }
        }
      });
    }
    if (revoked.length === 0) return;
    for (const listener of [...this.revocationListeners]) {
      try { listener(revoked); }
      catch (error) { logger.warn('Pairing revocation listener failed', { error: String(error) }); }
    }
  }
}
