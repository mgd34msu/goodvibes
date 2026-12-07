/**
 * pairing/pairing-native-continuations.ts
 *
 * Native authority verification, local native owner lifecycle, serialized
 * in-process native authority holds, and durable continuation grant custody.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { drainOwned } from '@goodvibes/judgment/decisions';
import type { CredentialRefusal } from '../security/http-auth.js';
import { logger } from '../utils/logger.js';
import { NativeContinuationOwner, nativeContinuationParents, type NativeContinuationParents } from './native-continuation-owner.js';
import { LOCAL_OWNER_PRINCIPAL, pairingPrincipalId } from './principal-ids.js';
import {
  LOCAL_OWNER_CREDENTIAL,
  TOKEN_PREFIX,
  custodianOf,
  hashToken,
  nativeIdentityOf,
  sharedTokenUsable,
  type AuthenticatedNativePairingToken,
  type NativeContinuationAuthority,
  type NativeContinuationGrant,
  type NativeCredential,
  type NativeCustodian,
  type PairingOwnerLock,
  type PairingTokenSnapshot,
  type StoredNativeContinuationGrant,
  type StoredPairingToken,
} from './pairing-token-types.js';

/**
 * Active native ownership lock hold in the current async context. Storing a
 * per-hold `{ owner, active }` token (flipped to `active = false` when the hold
 * releases) guarantees that true nested re-entrancy inside a live hold is still
 * refused immediately, while detached background work spawned inside a hold
 * (such as `launchDurable` starting a contract's background run) stops looking
 * re-entrant the instant the hold exits and queues normally on `nativeAuthorityTail`.
 */
interface ActiveNativeAuthorityHold {
  readonly owner: object;
  active: boolean;
}
const insideNativeAuthority = new AsyncLocalStorage<ActiveNativeAuthorityHold>();

/**
 * Run `fn` outside any active `insideNativeAuthority` AsyncLocalStorage scope.
 * Used when starting detached background work from inside a native authority
 * launch boundary so that background work queues normally on `nativeAuthorityTail`
 * instead of falsely looking like synchronous re-entrancy.
 */
export function exitNativeAuthorityScope<T>(fn: () => T): T {
  return insideNativeAuthority.exit(fn);
}

export interface PairingNativeAuthorityHost {
  readonly filePath: string;
  isNativePersistenceFailed(): boolean;
  markNativeOwnerPersistenceFailed(): void;
  ensureNativeSnapshotCurrent(): boolean;
  getSnapshot(): PairingTokenSnapshot;
  getTokenByHash(hash: string): StoredPairingToken | undefined;
  getIndexSize(): number;
  refusalOf(record: StoredPairingToken, now: number): CredentialRefusal | null;
  acquireOwnerLock(): PairingOwnerLock;
  mutate<T>(
    operation: (snapshot: PairingTokenSnapshot) => { readonly value: T; readonly changed: boolean },
    nativeRecovery?: boolean,
    additiveOnly?: () => boolean,
  ): T;
}

export class PairingNativeAuthority {
  private readonly host: PairingNativeAuthorityHost;
  private readonly continuationOwner: NativeContinuationOwner;
  // Read-only compatibility with actually issued v1 grants. Cache the exact
  // published inputs; normal native reads/issuance do not enter this path.
  private readonly publishedTokenRevisions = new Map<string, { createdAt: number; tokenHash: string; digest: string }>();
  private publishedRoot: { parents: NativeContinuationParents; digest: string } | undefined;
  /** Earlier callers' holds of the native ownership lock in this process, in the order they asked. */
  private nativeAuthorityTail: Promise<void> = Promise.resolve();

  constructor(host: PairingNativeAuthorityHost) {
    this.host = host;
    this.continuationOwner = new NativeContinuationOwner(host.filePath);
  }

  prunePublishedTokenRevisions(liveIds: ReadonlySet<string>): void {
    for (const id of this.publishedTokenRevisions.keys()) {
      if (!liveIds.has(id)) this.publishedTokenRevisions.delete(id);
    }
  }

  /**
   * The native identity of a pairing token, or of the owner's own machine
   * ({@link LOCAL_OWNER_CREDENTIAL}, which the transport passes only after it
   * established that credential). Never writes and never stamps last-seen.
   */
  authenticateNative(credential: NativeCredential): AuthenticatedNativePairingToken | null {
    if (this.host.isNativePersistenceFailed()) return null;
    if (credential === LOCAL_OWNER_CREDENTIAL) {
      if (!this.host.ensureNativeSnapshotCurrent()) return null;
      const snapshot = this.host.getSnapshot();
      const owner = snapshot.localOwner;
      return owner && sharedTokenUsable(snapshot) ? nativeIdentityOf(owner) : null;
    }
    const normalized = credential.trim();
    if (!normalized.startsWith(TOKEN_PREFIX) || !this.host.ensureNativeSnapshotCurrent() || this.host.getIndexSize() === 0) return null;
    const live = this.host.getTokenByHash(hashToken(normalized));
    if (!live || this.host.refusalOf(live, Date.now())) return null;
    return nativeIdentityOf(live);
  }

  /**
   * Whether a native principal can still act here: the owner's own machine
   * always can (its principal id outlives a replaced shared token), and a
   * pairing's principal can while its pairing is listed. A pairing that was
   * revoked or replaced by a re-pair is gone for good, since a new pairing
   * gets a new principal. A snapshot that cannot be read answers true, so
   * nothing is treated as gone on missing evidence. Never writes.
   */
  nativePrincipalCurrent(principalId: string): boolean {
    if (principalId === LOCAL_OWNER_PRINCIPAL) return true;
    if (this.host.isNativePersistenceFailed() || !this.host.ensureNativeSnapshotCurrent()) return true;
    return this.host.getSnapshot().tokens.some(token => pairingPrincipalId(token.id) === principalId);
  }

  /**
   * The owner's own machine's native identity, made the first time one of its
   * apps uses native work (one durable write, once) and read after that. A
   * revocation of the shared token ends it, and the next use after the
   * replacement makes a new one. Null while the shared token is revoked and
   * not yet replaced, or when the record cannot be written; the refusal the
   * caller gives then names pairing as the way on.
   */
  ensureLocalNativeOwner(): AuthenticatedNativePairingToken | null {
    const current = this.authenticateNative(LOCAL_OWNER_CREDENTIAL);
    if (current || this.host.isNativePersistenceFailed() || !sharedTokenUsable(this.host.getSnapshot())) return current;
    try {
      const made = this.host.mutate(snapshot => {
        if (!sharedTokenUsable(snapshot)) return { value: false, changed: false };
        if (snapshot.localOwner) return { value: true, changed: false };
        snapshot.localOwner = { id: `local-${randomUUID()}`, createdAt: Date.now(), tokenHash: randomBytes(32).toString('hex') };
        return { value: true, changed: true };
      }, true, () => true);
      return made ? this.authenticateNative(LOCAL_OWNER_CREDENTIAL) : null;
    } catch (error) {
      logger.warn('The local native owner could not be recorded; native work from this machine is refused until it can be', {
        path: this.host.filePath,
        error: String(error),
      });
      return null;
    }
  }

  /**
   * Serialize in-process callers of `acquireOwnerLock()` (both `withNativeAuthority`
   * and `withNativeContinuation`) so concurrent submissions or parallel contract
   * units in the same daemon wait their turn instead of colliding on the process's
   * own directory lock. A nested call inside an active hold still runs immediately
   * and is refused by the lock rather than deadlocking the queue.
   */
  private async serializeNativeAuthority<T>(run: (lock: PairingOwnerLock) => Promise<T>): Promise<T> {
    const current = insideNativeAuthority.getStore();
    if (current?.owner === this && current.active) {
      const lock = this.host.acquireOwnerLock();
      try {
        return await run(lock);
      } finally {
        lock.release();
      }
    }
    const previous = this.nativeAuthorityTail;
    let release!: () => void;
    const turn = new Promise<void>((resolve) => { release = resolve; });
    this.nativeAuthorityTail = previous.then(() => turn);
    await previous;
    const hold: ActiveNativeAuthorityHold = { owner: this, active: true };
    let lock: PairingOwnerLock | undefined;
    try {
      return await insideNativeAuthority.run(hold, async () => {
        lock = this.host.acquireOwnerLock();
        return await run(lock);
      });
    } finally {
      hold.active = false;
      try {
        lock?.release();
      } finally {
        release();
      }
    }
  }

  /** Hold native ownership through the caller's workspace/ledger/launch boundary. */
  async withNativeAuthority<T>(
    credential: NativeCredential,
    expected: AuthenticatedNativePairingToken,
    operation: (assertCurrent: () => AuthenticatedNativePairingToken) => T | Promise<T>,
  ): Promise<T> {
    return this.serializeNativeAuthority((lock) => this.holdNativeAuthority(lock, credential, expected, operation));
  }

  private async holdNativeAuthority<T>(
    lock: PairingOwnerLock,
    credential: NativeCredential,
    expected: AuthenticatedNativePairingToken,
    operation: (assertCurrent: () => AuthenticatedNativePairingToken) => T | Promise<T>,
  ): Promise<T> {
    let active = true;
    try {
      const assertCurrent = () => {
        lock.assertOwned();
        const current = active ? this.authenticateNative(credential) : null;
        if (!current || current.kind !== expected.kind || current.tokenId !== expected.tokenId
          || current.principalId !== expected.principalId || current.authorityId !== expected.authorityId
          || current.authorityRevision !== expected.authorityRevision) {
          throw new Error('Persisted native authority is no longer valid');
        }
        return current;
      };
      assertCurrent();
      return await operation(assertCurrent);
    } finally {
      active = false;
    }
  }

  private continuationCustodyMatches(grant: StoredNativeContinuationGrant, token: NativeCustodian): boolean {
    const revision = token.nativeContinuationRevision;
    if (revision?.id === grant.tokenRevision) {
      return revision.createdAt === token.createdAt && revision.tokenHash === token.tokenHash
        && this.continuationOwner.current() === grant.ownerRoot;
    }
    // Existing v1 bytes are verified against their original representation,
    // never rewritten as newly issued authority. New grants use random IDs.
    let published = this.publishedTokenRevisions.get(token.id);
    if (!published || published.createdAt !== token.createdAt || published.tokenHash !== token.tokenHash) {
      published = {
        createdAt: token.createdAt,
        tokenHash: token.tokenHash,
        digest: hashToken(JSON.stringify([token.createdAt, token.tokenHash])),
      };
      this.publishedTokenRevisions.set(token.id, published);
    }
    if (grant.tokenRevision !== published.digest) return false;
    const parents = nativeContinuationParents(this.host.filePath);
    if (!this.publishedRoot || !isDeepStrictEqual(this.publishedRoot.parents, parents)) {
      this.publishedRoot = { parents, digest: hashToken(JSON.stringify(parents)) };
    }
    return grant.ownerRoot === this.publishedRoot.digest;
  }

  /**
   * Issue under the authenticating owner's private lock. The caller supplies its
   * exact source/scope/policy validator; persistence precedes any successful receipt.
   * No plaintext credential or signing material enters the issued record.
   */
  issueNativeContinuation(
    credential: NativeCredential,
    expected: NativeContinuationAuthority,
    binding: string,
    assertCurrent: () => void,
    sourceBinding = binding,
  ): NativeContinuationGrant {
    if (typeof sourceBinding !== 'string' || !/^[0-9a-f]{64}$/.test(sourceBinding) || !/^[0-9a-f]{64}$/.test(binding) || !Array.isArray(expected.scopes) || !expected.scopes.length
      || expected.scopes.some(scope => typeof scope !== 'string' || !scope) || new Set(expected.scopes).size !== expected.scopes.length) {
      throw new Error('Invalid continuation binding');
    }
    return this.host.mutate(snapshot => {
      const current = this.authenticateNative(credential);
      if (!current || current.kind !== expected.kind || current.authorityId !== expected.authorityId || current.tokenId !== expected.tokenId || current.principalId !== expected.principalId
        || current.authorityRevision !== expected.authorityRevision) {
        throw new Error('Native continuation owner is no longer current');
      }
      assertCurrent();
      return this.appendNativeContinuation(snapshot, expected, binding, null, assertCurrent, sourceBinding);
    });
  }

  /** A consumed successor may transfer only its own current native source. */
  issueNativeContinuationFromGrant(
    parent: NativeContinuationGrant,
    consumption: string,
    expected: NativeContinuationAuthority,
    binding: string,
    assertCurrent: () => void,
    sourceBinding?: string,
  ): NativeContinuationGrant {
    if ((sourceBinding !== undefined && (typeof sourceBinding !== 'string' || !/^[0-9a-f]{64}$/.test(sourceBinding)))
      || !/^[0-9a-f]{64}$/.test(binding) || !/^[0-9a-f]{64}$/.test(consumption)) {
      throw new Error('Invalid continuation lineage');
    }
    return this.host.mutate(snapshot => {
      const current = this.readNativeContinuation(parent, consumption);
      if (!current || JSON.stringify(current) !== JSON.stringify(expected)) throw new Error('Native continuation parent is no longer current');
      const consumedSource = snapshot.continuations?.find(item => item.id === parent.id && item.binding === parent.binding)?.successorSourceBinding;
      if (!consumedSource || (sourceBinding !== undefined && sourceBinding !== consumedSource)) {
        throw new Error('Native continuation child source differs from consumed successor');
      }
      assertCurrent();
      return this.appendNativeContinuation(snapshot, expected, binding, { ...parent, consumption }, assertCurrent, consumedSource);
    });
  }

  private appendNativeContinuation(
    snapshot: PairingTokenSnapshot,
    expected: NativeContinuationAuthority,
    binding: string,
    parent: StoredNativeContinuationGrant['parent'],
    assertCurrent: () => void,
    sourceBinding: string,
  ): { changed: boolean; value: NativeContinuationGrant } {
    if (snapshot.revokedNativeSources?.includes(sourceBinding)) throw new Error('Native continuation source was cancelled');
    const tokenRecord = custodianOf(snapshot, expected.tokenId);
    if (!tokenRecord) throw new Error('Native continuation pairing is unavailable');
    const previous = snapshot.continuations?.find(item => item.tokenId === expected.tokenId && item.binding === binding);
    if (previous) {
      if (previous.sourceBinding !== sourceBinding || previous.revoked || !this.continuationCustodyMatches(previous, tokenRecord)
        || JSON.stringify(previous.parent) !== JSON.stringify(parent)
        || JSON.stringify(previous.scopes) !== JSON.stringify([...expected.scopes].sort())) {
        throw new Error('Native continuation issuance was revoked or changed');
      }
      assertCurrent();
      return { changed: false, value: Object.freeze({ id: previous.id, binding: previous.binding }) };
    }
    let tokenRevision: string, ownerRoot: string;
    if (parent) {
      // A descendant retains its validated parent's exact credential/root
      // incarnation, including an existing v1 lineage. No new digest is made.
      const ancestor = snapshot.continuations?.find(item => item.id === parent.id && item.binding === parent.binding && item.consumption === parent.consumption);
      if (!ancestor || !this.continuationCustodyMatches(ancestor, tokenRecord)) throw new Error('Native continuation parent custody changed');
      tokenRevision = ancestor.tokenRevision; ownerRoot = ancestor.ownerRoot;
    } else {
      if (!tokenRecord.nativeContinuationRevision || tokenRecord.nativeContinuationRevision.createdAt !== tokenRecord.createdAt
        || tokenRecord.nativeContinuationRevision.tokenHash !== tokenRecord.tokenHash) {
        tokenRecord.nativeContinuationRevision = { id: randomBytes(32).toString('hex'), createdAt: tokenRecord.createdAt, tokenHash: tokenRecord.tokenHash };
      }
      tokenRevision = tokenRecord.nativeContinuationRevision.id;
      try {
        ownerRoot = this.continuationOwner.ensure();
      } catch (error) {
        this.host.markNativeOwnerPersistenceFailed();
        throw error;
      }
    }
    const grant: StoredNativeContinuationGrant = {
      id: `continuation-${randomUUID()}`,
      binding,
      sourceBindingVersion: 2,
      sourceBinding,
      successorSourceBinding: null,
      parent,
      tokenId: expected.tokenId,
      tokenRevision,
      ownerRoot,
      watchBinding: null,
      scopes: [...expected.scopes].sort(),
      createdAt: Date.now(),
      consumption: null,
      revoked: false,
    };
    (snapshot.continuations ??= []).push(grant);
    assertCurrent();
    return { changed: true, value: Object.freeze({ id: grant.id, binding: grant.binding }) };
  }

  /**
   * Strict restart lookup of an actually issued grant, never adoption by token
   * ID. Reads the published snapshot once its file is known durable (one
   * `lstat` per lookup; the file is read again only when it changed).
   */
  readNativeContinuation(grant: NativeContinuationGrant, consumption?: string, watchBinding?: string): NativeContinuationAuthority | null {
    if (this.host.isNativePersistenceFailed()) return null;
    try {
      if (!this.host.ensureNativeSnapshotCurrent()) return null;
      const snapshot = this.host.getSnapshot();
      const issued = snapshot.continuations?.find(item => item.id === grant.id && item.binding === grant.binding);
      const token = issued && custodianOf(snapshot, issued.tokenId);
      if (!issued || !token || !this.continuationCustodyMatches(issued, token)
        || (watchBinding !== undefined && issued.watchBinding !== watchBinding)
        || snapshot.revokedNativeSources?.includes(issued.sourceBinding)
        || (issued.successorSourceBinding !== null && snapshot.revokedNativeSources?.includes(issued.successorSourceBinding))
        || issued.revoked || (consumption !== undefined && issued.consumption !== consumption)) return null;
      const visited = new Set<string>([issued.id]);
      let child = issued;
      while (child.parent) {
        const parent = snapshot.continuations?.find(item => item.id === child.parent!.id && item.binding === child.parent!.binding);
        if (!parent || visited.has(parent.id) || parent.revoked
          || snapshot.revokedNativeSources?.includes(parent.sourceBinding)
          || (parent.successorSourceBinding !== null && snapshot.revokedNativeSources?.includes(parent.successorSourceBinding))
          || parent.consumption !== child.parent.consumption
          || parent.tokenId !== issued.tokenId || parent.tokenRevision !== issued.tokenRevision || parent.ownerRoot !== issued.ownerRoot
          || JSON.stringify(parent.scopes) !== JSON.stringify(issued.scopes)) return null;
        visited.add(parent.id);
        child = parent;
      }
      return Object.freeze({ ...nativeIdentityOf(token), scopes: Object.freeze([...issued.scopes]) });
    } catch {
      return null;
    }
  }

  async withNativeContinuation<T>(
    grant: NativeContinuationGrant,
    expected: NativeContinuationAuthority,
    operation: (assertCurrent: () => NativeContinuationAuthority) => T | Promise<T>,
  ): Promise<T> {
    return this.serializeNativeAuthority((lock) => this.holdNativeContinuation(lock, grant, expected, operation));
  }

  private async holdNativeContinuation<T>(
    lock: PairingOwnerLock,
    grant: NativeContinuationGrant,
    expected: NativeContinuationAuthority,
    operation: (assertCurrent: () => NativeContinuationAuthority) => T | Promise<T>,
  ): Promise<T> {
    let active = true;
    try {
      const assertCurrent = () => {
        lock.assertOwned();
        const current = active ? this.readNativeContinuation(grant) : null;
        if (!current || JSON.stringify(current) !== JSON.stringify(expected)) throw new Error('Native continuation authority is no longer current');
        return current;
      };
      assertCurrent();
      return await operation(assertCurrent);
    } finally {
      active = false;
    }
  }

  /** The exact resolved watch is independently retained by the issuing owner. */
  bindNativeContinuationWatch(grant: NativeContinuationGrant, watchBinding: string, assertCurrent: () => void): void {
    if (!/^[0-9a-f]{64}$/.test(watchBinding)) throw new Error('Invalid continuation watch binding');
    this.host.mutate(snapshot => {
      const issued = snapshot.continuations?.find(item => item.id === grant.id && item.binding === grant.binding);
      if (!issued || issued.revoked
        || !custodianOf(snapshot, issued.tokenId)
        || (issued.watchBinding !== null && issued.watchBinding !== watchBinding)) {
        throw new Error('Native continuation watch is unavailable or already bound');
      }
      if (!this.readNativeContinuation(grant)) throw new Error('Native continuation lineage is unavailable');
      assertCurrent();
      const changed = issued.watchBinding === null;
      if (changed) snapshot.continuations![snapshot.continuations!.indexOf(issued)] = { ...issued, watchBinding };
      assertCurrent();
      return { changed, value: undefined };
    });
  }

  /** One immutable successor binding. Repeated delivery can only reconcile it. */
  consumeNativeContinuation(grant: NativeContinuationGrant, consumption: string, assertCurrent: () => void, successorSourceBinding = consumption): void {
    if (typeof successorSourceBinding !== 'string' || !/^[0-9a-f]{64}$/.test(successorSourceBinding) || !/^[0-9a-f]{64}$/.test(consumption)) {
      throw new Error('Invalid continuation consumption');
    }
    this.host.mutate(snapshot => {
      const issued = snapshot.continuations?.find(item => item.id === grant.id && item.binding === grant.binding);
      if (!issued || issued.revoked || !custodianOf(snapshot, issued.tokenId)
        || snapshot.revokedNativeSources?.includes(successorSourceBinding)
        || (issued.consumption !== null && (issued.consumption !== consumption || issued.successorSourceBinding !== successorSourceBinding))) {
        throw new Error('Native continuation is unavailable or already consumed');
      }
      assertCurrent();
      if (!this.readNativeContinuation(grant)) throw new Error('Native continuation lineage is unavailable');
      const changed = issued.consumption === null;
      if (changed) snapshot.continuations![snapshot.continuations!.indexOf(issued)] = { ...issued, consumption, successorSourceBinding };
      assertCurrent();
      return { changed, value: undefined };
    });
  }

  /** Only an authenticated native owner supplies the exact source-incarnation guard. */
  revokeNativeContinuationsForSource(
    sourceBinding: string,
    assertCurrent: () => void,
    compatibility?: {
      readonly authority: NativeContinuationAuthority;
      readonly legacyBinding: () => string;
    },
  ): void {
    if (typeof sourceBinding !== 'string' || !/^[0-9a-f]{64}$/.test(sourceBinding)) throw new Error('Invalid native source binding');
    this.host.mutate(snapshot => {
      assertCurrent();
      const bindings = new Set([sourceBinding]);
      if (compatibility) {
        const expected = compatibility.authority;
        const token = custodianOf(snapshot, expected.tokenId);
        const identity = token && nativeIdentityOf(token);
        if (!token || !identity || expected.kind !== identity.kind || expected.authorityId !== expected.principalId
          || expected.principalId !== identity.principalId || expected.authorityRevision !== token.id) {
          throw new Error('Native source owner changed');
        }
        // Only actual pre-marker root grants can have the earlier producer bug.
        // A current marked grant never causes a historical recipe calculation.
        const candidates = snapshot.continuations?.filter(grant => !grant.revoked && grant.parent === null
          && grant.sourceBindingVersion === undefined && grant.tokenId === token.id
          && grant.sourceBinding !== sourceBinding && grant.successorSourceBinding !== sourceBinding
          && JSON.stringify(grant.scopes) === JSON.stringify([...expected.scopes].sort())
          && this.continuationCustodyMatches(grant, token)) ?? [];
        if (candidates.length) {
          let legacy: unknown;
          try { legacy = compatibility.legacyBinding(); } catch (error) { drainOwned(error); throw error; }
          if (typeof legacy !== 'string' || !/^[0-9a-f]{64}$/.test(legacy)) { drainOwned(legacy); throw new Error('Invalid historical native source binding'); }
          assertCurrent();
          if (candidates.some(grant => grant.sourceBinding === legacy)) bindings.add(legacy);
        }
      }
      const sources = snapshot.revokedNativeSources ??= [];
      let changed = false;
      for (const binding of bindings) if (!sources.includes(binding)) { sources.push(binding); changed = true; }
      if (snapshot.continuations) {
        snapshot.continuations = snapshot.continuations.map(grant =>
          bindings.has(grant.sourceBinding) || (grant.successorSourceBinding !== null && bindings.has(grant.successorSourceBinding))
            ? { ...grant, revoked: true }
            : grant);
      }
      assertCurrent();
      return { changed, value: undefined };
    });
  }

  revokeNativeContinuation(grant: NativeContinuationGrant, watchBinding?: string): void {
    this.host.mutate(snapshot => {
      const issued = snapshot.continuations?.find(item => item.id === grant.id && item.binding === grant.binding);
      if (!issued || issued.revoked) return { changed: false, value: undefined };
      if (watchBinding !== undefined && issued.watchBinding !== watchBinding) throw new Error('Native continuation revocation watch changed');
      snapshot.continuations![snapshot.continuations!.indexOf(issued)] = { ...issued, revoked: true };
      return { changed: true, value: undefined };
    });
  }
}
